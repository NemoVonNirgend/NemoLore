import test from 'node:test';
import assert from 'node:assert/strict';
import { createRewriteNotes } from '../src/integrations/rewrite-notes.js';

test('review notes are bounded and stale writes and removals cannot cross chats', async () => {
    const chats = { A: {}, B: {} };
    let id = 'A';
    const notes = createRewriteNotes({ getChatId: () => id, getMetadata: () => chats[id], saveMetadata: async () => {} });
    for (let i = 0; i < 51; i++) await notes.recordRewriteNote({ chatId: id, note: String(i), selectedText: 'private' });
    assert.equal(notes.list().length, 50);
    const first = notes.list()[0];
    assert.equal(first.note, '50');
    assert.equal(first.selectedText, undefined);
    id = 'B';
    assert.equal(await notes.recordRewriteNote({ chatId: 'A', note: 'wrong' }), false);
    assert.equal(await notes.remove('A', 0, first.timestamp), false);
    assert.deepEqual(chats.B, {});
    id = 'A';
    await notes.remove(id, 0, first.timestamp);
    assert.equal(notes.list().length, 49);
});

test('failed metadata save rolls back the in-memory addition', async () => {
    const data = {};
    const notes = createRewriteNotes({ getChatId: () => 'A', getMetadata: () => data, saveMetadata: async () => { throw Error('offline'); } });
    await assert.rejects(notes.recordRewriteNote({ chatId: 'A', note: 'test' }), /offline/);
    assert.deepEqual(notes.list(), []);
});

test('explicit approval uses edit evidence and disabling removes global prompt content', async () => {
    const { createPreferenceStore } = await import('../src/preferences/preference-store.js');
    const { createPreferenceManagementService } = await import('../src/preferences/preference-management-service.js');
    const { createPreferenceContextContributor } = await import('../src/preferences/preference-context-contributor.js');
    const settings = { enablePreferenceMemory: true };
    const store = createPreferenceStore({ settings });
    const management = createPreferenceManagementService({ store });
    const context = createPreferenceContextContributor({ store, settings });
    const data = {};
    const notes = createRewriteNotes({ getChatId: () => 'A', getMetadata: () => data, saveMetadata: async () => {}, store, management });
    await notes.recordRewriteNote({ chatId: 'A', note: 'Keep dialogue terse', messageId: 1 });
    assert.deepEqual(await context.contribute(), []);
    assert.equal(notes.approve('B', 0, 'Keep dialogue terse'), false);
    const pref = notes.approve('A', 0, 'Keep dialogue terse');
    assert.equal(notes.approve('A', 0, 'Keep dialogue terse'), false);
    assert.equal(store.getEvidence(pref.evidenceIds[0]).source, 'edit');
    assert.match((await context.contribute()).content, /Keep dialogue terse/);
    notes.disable(pref.id);
    assert.deepEqual(await context.contribute(), []);
});
