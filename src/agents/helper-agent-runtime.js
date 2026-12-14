import { createHelperJob, HELPER_JOB_STATUS } from './helper-job.js';

export function createHelperAgentRuntime({ registry, logger, concurrency = 2, contextFactory, historyLimit = 128, replayLimit = 2048 } = {}) {
    if (!registry) throw new TypeError('Helper agent runtime requires a registry.');

    const jobs = new Map();
    const queue = [];
    const dedupeKeys = new Map();
    const listeners = new Map();
    let running = 0;
    const completed = [];
    const replay = new Map();
    const fullLimit = Number.isSafeInteger(historyLimit) && historyLimit >= 0 ? historyLimit : 128;
    const keyLimit = Number.isSafeInteger(replayLimit) && replayLimit >= 0 ? replayLimit : 2048;

    // Retain recent results for inspection. Older successes only need enough
    // identity to suppress replays and invalidate an edited message range.
    function retire(job) {
        if (job.payload?.context?.chat || job.metadata.trigger === 'post-reply') {
            job.payload = {
                chatId: job.payload.chatId,
                messageId: job.payload.messageId,
                context: { assistantIndex: job.payload.context?.assistantIndex },
            };
            job.result = { skipped: Boolean(job.result?.skipped), memoryCount: job.result?.memoryIds?.length ?? 0 };
        }
        completed.push(job);
        if (completed.length <= fullLimit) return;
        const old = completed.shift();
        if (jobs.get(old.id) !== old) return;
        jobs.delete(old.id);
        const key = old.dedupeKey;
        if (!key || dedupeKeys.get(key) !== old.id) return;
        dedupeKeys.delete(key);
        if (old.status !== HELPER_JOB_STATUS.SUCCEEDED) return;
        replay.set(key, {
            id: old.id, agent: old.agent, dedupeKey: key, status: old.status,
            completedAt: old.completedAt, archived: true,
            metadata: { trigger: old.metadata.trigger },
            payload: { chatId: old.payload?.chatId, context: { assistantIndex: old.payload?.context?.assistantIndex } },
        });
        if (replay.size > keyLimit) replay.delete(replay.keys().next().value);
    }

    function concurrencyLimit() {
        const value = typeof concurrency === 'function' ? concurrency() : concurrency;
        return Math.max(1, Number(value) || 1);
    }

    function describe({ id, agent, status, createdAt, startedAt, completedAt, payload }) {
        return { id, agent, status, createdAt, startedAt, completedAt, chatId: payload.chatId };
    }

    function emit(event, job) {
        for (const [listener, compact] of listeners) {
            try { listener(event, compact ? describe(job) : snapshot(job)); } catch (error) { logger?.error('Helper listener failed.', error); }
        }
    }

    function snapshot(job) {
        if (!job) return null;
        const { controller, ...safe } = job;
        return Object.freeze(structuredClone(safe));
    }

    function sortQueue() {
        queue.sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));
    }

    async function execute(job) {
        const agent = registry.get(job.agent);
        job.status = HELPER_JOB_STATUS.RUNNING;
        job.startedAt = new Date().toISOString();
        running += 1;
        emit('started', job);

        try {
            const context = (await contextFactory?.(job)) ?? {};
            job.controller.signal.throwIfAborted();
            job.result = await agent.run(snapshot(job), {
                ...context,
                signal: job.controller.signal,
            });
            job.controller.signal.throwIfAborted();
            job.status = HELPER_JOB_STATUS.SUCCEEDED;
            emit('succeeded', job);
        } catch (error) {
            job.error = { name: error?.name ?? 'Error', message: error?.message ?? String(error) };
            job.status = job.controller.signal.aborted
                ? HELPER_JOB_STATUS.CANCELLED
                : HELPER_JOB_STATUS.FAILED;
            emit(job.status, job);
            logger?.error('Helper agent job failed.', { id: job.id, agent: job.agent, error });
        } finally {
            job.completedAt = new Date().toISOString();
            running -= 1;
            if (job.dedupeKey && job.status !== HELPER_JOB_STATUS.SUCCEEDED) {
                if (dedupeKeys.get(job.dedupeKey) === job.id) dedupeKeys.delete(job.dedupeKey);
            }
            retire(job);
            drain();
        }
    }

    function drain() {
        while (running < concurrencyLimit() && queue.length) {
            const job = queue.shift();
            if (job.status === HELPER_JOB_STATUS.CANCELLED) continue;
            void execute(job);
        }
    }

    function prepare(input) {
        if (!registry.has(input?.agent)) throw new Error(`Unknown helper agent: ${input?.agent}`);
        if (input.dedupeKey && dedupeKeys.has(input.dedupeKey)) {
            return { snapshot: snapshot(jobs.get(dedupeKeys.get(input.dedupeKey))) };
        }

        if (replay.has(input.dedupeKey)) return { snapshot: snapshot(replay.get(input.dedupeKey)) };
        const job = createHelperJob(input);
        jobs.set(job.id, job);
        if (job.dedupeKey) dedupeKeys.set(job.dedupeKey, job.id);
        queue.push(job);
        emit('queued', job);
        return { job, snapshot: snapshot(job) };
    }

    function enqueue(input) {
        const prepared = prepare(input);
        if (prepared.job) sortQueue();
        queueMicrotask(drain);
        return prepared.snapshot;
    }

    function enqueueMany(inputs = []) {
        const snapshots = [];
        let added = false;

        for (const input of inputs) {
            const prepared = prepare(input);
            snapshots.push(prepared.snapshot);
            added ||= Boolean(prepared.job);
        }

        if (added) sortQueue();
        queueMicrotask(drain);
        logger?.debug('Queued helper job batch.', { count: snapshots.length, concurrency: concurrencyLimit() });
        return Object.freeze(snapshots);
    }

    function cancel(id, reason = 'cancelled') {
        const job = jobs.get(id);
        if (!job || [HELPER_JOB_STATUS.SUCCEEDED, HELPER_JOB_STATUS.FAILED, HELPER_JOB_STATUS.CANCELLED].includes(job.status)) return false;
        job.metadata.cancelReason = reason;
        job.controller.abort(reason);
        if (job.status === HELPER_JOB_STATUS.QUEUED) {
            job.status = HELPER_JOB_STATUS.CANCELLED;
            job.completedAt = new Date().toISOString();
            if (job.dedupeKey) dedupeKeys.delete(job.dedupeKey);
            emit('cancelled', job);
            const index = queue.indexOf(job);
            if (index >= 0) queue.splice(index, 1);
            retire(job);
        }
        return true;
    }

    function subscribe(listener, { compact = false } = {}) {
        listeners.set(listener, compact);
        return () => listeners.delete(listener);
    }

    function invalidate(predicate, reason = 'source-changed') {
        const affected = [];
        for (const [key, record] of replay) {
            if (!predicate(snapshot(record))) continue;
            replay.delete(key);
            affected.push(record.id);
        }
        for (const job of [...jobs.values()]) {
            if (!predicate(snapshot(job))) continue;
            cancel(job.id, reason);
            job.metadata.invalidationReason = reason;
            if (dedupeKeys.get(job.dedupeKey) === job.id) dedupeKeys.delete(job.dedupeKey);
            affected.push(job.id);
        }
        return affected;
    }

    return Object.freeze({
        enqueue,
        enqueueMany,
        cancel,
        invalidate,
        subscribe,
        get: id => snapshot(jobs.get(id)),
        list: () => [...jobs.values()].map(snapshot),
        describeJobs: () => [...jobs.values()].map(describe),
        inspect: () => Object.freeze({ running, queued: queue.length, concurrency: concurrencyLimit() }),
    });
}
