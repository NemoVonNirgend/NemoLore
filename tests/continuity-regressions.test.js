import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/memory/memory-store.js';
import { createSourceLedger } from '../src/memory/source-ledger.js';
import { createMemoryPersistence } from '../src/memory/memory-persistence.js';
import { createSillyTavernMemoryLifecycle } from '../src/integrations/sillytavern-memory-lifecycle.js';
import { createSillyTavernContextBridge } from '../src/integrations/sillytavern-context-bridge.js';
import { createSillyTavernGenerationOrchestrator } from '../src/integrations/sillytavern-generation-orchestrator.js';
import { createSillyTavernContextExclusionInterceptor } from '../src/integrations/sillytavern-context-exclusion-interceptor.js';
import { createContextInjector } from '../src/context/context-injector.js';
import { createContextExclusionPolicy } from '../src/context/context-exclusion-policy.js';
import { createSummaryContextContributor } from '../src/summary/summary-context-contributor.js';
import { createSummaryService } from '../src/summary/summary-service.js';
import { createSummaryStore } from '../src/summary/summary-store.js';
import { createMemoryContextContributor } from '../src/context/contributors/memory-context-contributor.js';
import { createHelperAgentRuntime } from '../src/agents/helper-agent-runtime.js';
import { createObservabilityService } from '../src/observability/observability-service.js';

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

test('returning during migration reloads A before reusing it', async () => {
    let id = 'A';
    const metadata = { A: {}, B: {} };
    const store = createMemoryStore();
    const persistence = createMemoryPersistence({ store, getMetadata: () => metadata[id], saveMetadata: async () => {} });
    const lifecycle = createSillyTavernMemoryLifecycle({
        eventSource: { on() {} }, getChatId: () => id, persistence,
        migrator: { async migrate(chat) { if (chat === 'B') id = 'A'; } },
    });
    await lifecycle.activate();
    store.save({ type: 'atomic', content: 'Only A' });
    id = 'B';
    assert.equal((await lifecycle.activate()).reason, 'stale-chat');
    await lifecycle.activate();
    assert.equal(persistence.activeChatId, 'A');
    assert.equal(lifecycle.currentChatId, 'A');
    assert.equal(store.list()[0].content, 'Only A');
    id = null;
    await lifecycle.activate();
    assert.equal(persistence.activeChatId, null);
});

test('failed writes release the queue without rejecting later edits', async () => {
    const gate = deferred();
    const store = createMemoryStore();
    let saves = 0;
    const persistence = createMemoryPersistence({
        store, metadata: {}, saveMetadata: async () => {
            if (++saves === 1) {
                await gate.promise;
                throw Error('offline');
            }
        },
    });
    persistence.start('A');
    store.save({ type: 'atomic', id: 'm', content: 'first' });
    const first = persistence.schedule();
    const write = persistence.flush();
    store.update('m', { content: 'second' });
    const second = persistence.schedule();
    const retry = persistence.flush();
    assert.notEqual(first, second);
    gate.resolve();
    await Promise.all([assert.rejects(write, /offline/), assert.rejects(first, /offline/), retry]);
    assert.equal((await second).records[0].content, 'second');
    persistence.stop();
});

test('rejected links preserve the original record, indexes, provenance and events', () => {
    const sourceLedger = createSourceLedger();
    const store = createMemoryStore({ sourceLedger });
    const { id } = sourceLedger.register({ chatId: 'A', messageId: '1' });
    const input = { id: 'm', type: 'atomic', tags: ['old'], content: 'original', sourceIds: [id] };
    let events = 0;
    store.subscribe(() => events++);
    assert.throws(() => store.save({ ...input, sourceIds: ['missing'] }), /unknown source/);
    assert.equal(store.list().length, 0);
    store.save(input);
    assert.throws(() => store.update('m', { tags: ['new'], sourceIds: [id, 'missing'] }), /unknown source/);
    assert.equal(store.query({ tag: 'old' }).length, 1);
    assert.equal(store.query({ tag: 'new' }).length, 0);
    assert.deepEqual(sourceLedger.memoriesForSource(id), ['m']);
    assert.equal(events, 1);
});

function makeBridge(injector) {
    const slots = new Map();
    const bridge = createSillyTavernContextBridge({
        injector, promptAdapter: { write: (id, text) => slots.set(id, text), clear: id => slots.delete(id) },
    });
    return { bridge, slots };
}

test('clearing and refreshing supersedes old slot writes and failed refreshes clear stale slots', async () => {
    const gate = deferred();
    const { bridge, slots } = makeBridge({ async inject({ chatId }) {
        if (chatId === 'A') await gate.promise;
        if (chatId === 'C') throw Error('failed refresh');
        return { byPosition: { 'after-system': chatId } };
    } });
    const pending = bridge.refresh({ chatId: 'A' });
    bridge.clear();
    await bridge.refresh({ chatId: 'B' });
    gate.resolve();
    assert.equal(await pending, null);
    assert.equal(slots.get('nemolore:after-system'), 'B');
    await assert.rejects(bridge.refresh({ chatId: 'C' }), /failed refresh/);
    assert.equal(slots.size, 0);
});

test('summary coverage extends across overlapping chunks but cannot jump a gap', async () => {
    const store = createSummaryStore({ metadata: {}, saveMetadata: async () => {} });
    const service = createSummaryService({ store, generation: { generate: async () => ({ text: 'Scene' }) } });
    const summarize = async indexes => (await service.summarize({
        chatId: 'A', messages: indexes.map(index => ({ index, text: 'turn ' + index })),
    })).record.metadata.coveredThrough;
    assert.equal(await summarize([0, 1]), 1);
    assert.equal(await summarize([1, 2, 3]), 3);
    assert.equal(await summarize([5, 6]), 3);
});

for (const [mode, expected] of [['disabled', 0], ['over budget', 0], ['partial', 1], ['unknown', 0]]) {
    test('summary exclusion respects ' + mode + ' coverage', async () => {
        const settings = { runningMemorySize: 2, hideMessagesWhenThreshold: true, enableSummaryContext: mode !== 'disabled' };
        const summaryStore = { get: () => ({
            text: mode === 'over budget' ? 'x'.repeat(500) : 'Scene',
            metadata: mode === 'unknown' ? {} : { coveredThrough: 0 },
        }) };
        const contributor = createSummaryContextContributor({ settings, summaryStore });
        const { bridge } = makeBridge(createContextInjector({ registry: { list: () => ['summary'], get: () => contributor } }));
        const ignore = Symbol('ignore');
        const run = createSillyTavernGenerationOrchestrator({
            contextBridge: bridge, requestFactory: () => ({ chatId: 'A', maxTokens: 100 }),
            next: createSillyTavernContextExclusionInterceptor({
                contextBridge: bridge, policy: createContextExclusionPolicy({ settings }), summaryStore,
                getChatId: () => 'A', getContext: () => ({ symbols: { ignore } }),
            }),
        });
        const chat = Array.from({ length: 6 }, (_, index) => ({ mes: String(index) }));
        await run(chat);
        assert.equal(chat.filter(message => message.extra?.[ignore]).length, expected);
        assert.equal(bridge.inspectWindow().hidden, expected);
    });
}

test('inspector preserves source and score even when host token counting rejects a memory block', async () => {
    const sourceLedger = createSourceLedger();
    const source = sourceLedger.register({ chatId: 'A', messageId: 'turn', messageIndex: 4 });
    sourceLedger.link('fact', [source.id]);
    const registry = new Map();
    registry.set('memory', createMemoryContextContributor({ sourceLedger, retrieval: {
        retrieve(query, options) {
            assert.equal(options.maxTokens, 5);
            return { text: 'Fact', selected: [{ record: { id: 'fact', content: 'Fact' }, score: 0.8 }] };
        },
    } }));
    registry.set('summary', { contribute: () => ({ id: 'summary', priority: 80, content: 'Summary' }) });
    registry.list = () => [...registry.keys()];
    const injector = createContextInjector({ registry, countTokens: text => text === 'Fact' ? 8 : 15 });
    const pkg = await injector.inject({ chatId: 'A', maxTokens: 20 });
    assert.equal(pkg.recall[0].sources[0].messageIndex, 4);
    assert.equal(pkg.recall[0].score, 0.8);
    assert.equal(pkg.recall[0].omissionReason, 'token-budget');
    const service = createObservabilityService({ contextBridge: { inspect: () => pkg } });
    assert.equal(service.snapshot('B').context, null);
});

test('helper snapshots and event history drop the chat while preserving replay identity', async () => {
    const registry = new Map([['memory', { run: job => job.payload.context.chat }]]);
    const runtime = createHelperAgentRuntime({ registry });
    const service = createObservabilityService({ helperRuntime: runtime });
    const input = { agent: 'memory', dedupeKey: 'once', payload: {
        chatId: 'A', context: { chat: [{ mes: 'private chat text' }], assistantIndex: 7 },
    } };
    const job = runtime.enqueue(input);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runtime.get(job.id).status, 'succeeded');
    assert.equal(runtime.enqueue(input).id, job.id);
    assert.equal(runtime.get(job.id).payload.context.assistantIndex, 7);
    assert.doesNotMatch(JSON.stringify([runtime.list(), service.snapshot()]), /private chat text/);
});

test('a forced same-chat reload waits for a debounced edit', async () => {
    const store = createMemoryStore();
    const persistence = createMemoryPersistence({ store, metadata: {}, saveMetadata: async () => {} });
    const lifecycle = createSillyTavernMemoryLifecycle({
        eventSource: { on() {} }, getChatId: () => 'A', persistence,
    });
    await lifecycle.activate();
    store.save({ type: 'atomic', content: 'Keep this edit' });
    await lifecycle.activate('A', { force: true });
    assert.equal(store.list()[0].content, 'Keep this edit');
    persistence.stop();
});
