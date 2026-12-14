import { createChatMetadataAccessor } from '../core/chat-metadata-accessor.js';

const SCHEMA_VERSION = 2;

export function createMemoryPersistence({
    store,
    sourceLedger,
    metadata,
    getMetadata,
    saveMetadata,
    logger,
    clock = Date,
    debounceMs = 250,
} = {}) {
    if (!store?.exportRecords || !store?.importRecords) throw new TypeError('Memory persistence requires a serializable store.');
    if (sourceLedger && (!sourceLedger.list || !sourceLedger.register || !sourceLedger.has)) {
        throw new TypeError('Memory persistence requires a serializable source ledger.');
    }
    const currentMetadata = createChatMetadataAccessor({ metadata, getMetadata }, 'Memory persistence');
    if (typeof saveMetadata !== 'function') throw new TypeError('Memory persistence requires saveMetadata().');

    let timer = null;
    let pending = null;
    let resolvePending = null;
    let rejectPending = null;
    let unsubscribe = null;
    let activeChatId = null;
    let activeMetadata = null;

    function container(metadata = activeMetadata ?? currentMetadata()) {
        metadata.nemolore ??= {};
        metadata.nemolore.memory ??= {};
        return metadata.nemolore.memory;
    }

    let writes = Promise.resolve();

    async function persist(chatId = activeChatId) {
        if (!chatId || chatId !== activeChatId) return null;
        // Capture owner and records together, even when a previous write is still pending.
        const target = container();
        const records = store.exportRecords();
        const referenced = new Set(records.flatMap(record => record.sourceIds ?? []));
        const snapshot = {
            schemaVersion: SCHEMA_VERSION,
            chatId: String(chatId),
            updatedAt: clock.now(),
            records,
            sources: sourceLedger?.list().filter(source => referenced.has(source.id)) ?? [],
        };
        const write = writes.then(async () => {
            Object.assign(target, snapshot);
            await saveMetadata();
            logger?.debug('Persisted NemoLore memory.', { chatId, count: records.length });
            return structuredClone(snapshot);
        });
        writes = write.catch(() => {});
        return write;
    }

    function runScheduled(chatId = activeChatId) {
        clearTimeout(timer);
        timer = null;
        // Detach this batch before any asynchronous work can schedule another edit.
        const resolve = resolvePending;
        const reject = rejectPending;
        pending = resolvePending = rejectPending = null;
        const write = persist(chatId);
        if (resolve) void write.then(resolve, reject);
        return write;
    }

    function schedule(chatId = activeChatId) {
        if (!chatId || chatId !== activeChatId) return Promise.resolve(null);
        if (!pending) {
            pending = new Promise((resolve, reject) => {
                resolvePending = resolve;
                rejectPending = reject;
            });
            // Detached store subscriptions must not produce an unhandled
            // rejection. The original promise still rejects for callers that
            // explicitly await schedule() or flush().
            void pending.catch(() => {});
        }
        clearTimeout(timer);
        timer = setTimeout(() => {
            void runScheduled(chatId).catch(error => {
                logger?.error('Scheduled NemoLore memory persistence failed.', error);
            });
        }, debounceMs);
        return pending;
    }

    function load(chatId) {
        // Drain an edit made during a switch before the store changes owners.
        if (pending) void runScheduled().catch(error => logger?.error('Memory save before load failed.', error));
        activeChatId = chatId ? String(chatId) : null;
        activeMetadata = currentMetadata();
        const metadata = activeMetadata;
        const saved = metadata.nemolore?.memory;
        if (!saved || saved.chatId !== activeChatId || !Array.isArray(saved.records)) {
            store.clear({ silent: true });
            return [];
        }

        store.clear({ silent: true });
        if (sourceLedger) {
            for (const source of saved.sources ?? []) sourceLedger.register(source);

            // Schema v1 persisted source IDs on memories but not the source ledger itself.
            // Preserve those links with explicit recovery records so old chats remain loadable.
            for (const record of saved.records) {
                for (const sourceId of record.sourceIds ?? []) {
                    if (sourceLedger.has(sourceId)) continue;
                    const prefix = `${activeChatId}:`;
                    sourceLedger.register({
                        id: sourceId,
                        chatId: activeChatId,
                        messageId: String(sourceId).startsWith(prefix)
                            ? String(sourceId).slice(prefix.length)
                            : String(sourceId),
                        metadata: { recoveredFromMemorySchemaVersion: saved.schemaVersion ?? 1 },
                    });
                }
            }
        }
        return store.importRecords(saved.records, { replace: false, silent: true });
    }

    async function flush() {
        if (pending) return runScheduled();
        return persist();
    }

    async function drain() {
        // A same-chat reload must not reimport old metadata while a save is pending.
        do {
            if (pending) await runScheduled();
            else await writes;
        } while (pending);
    }

    function start(chatId) {
        if (!unsubscribe) unsubscribe = store.subscribe(() => { void schedule(); });
        return load(chatId ?? activeChatId);
    }

    function stop({ deactivate = false } = {}) {
        unsubscribe?.();
        unsubscribe = null;
        clearTimeout(timer);
        timer = null;
        resolvePending?.(null);
        pending = null;
        resolvePending = null;
        rejectPending = null;
        activeMetadata = null;
        if (deactivate) activeChatId = null;
    }

    return Object.freeze({
        start,
        stop,
        load,
        persist,
        schedule,
        flush,
        drain,
        get activeChatId() { return activeChatId; },
        schemaVersion: SCHEMA_VERSION,
    });
}
