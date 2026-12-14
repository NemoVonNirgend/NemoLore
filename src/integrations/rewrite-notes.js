// Chat notes stay separate from prompt context until explicitly approved.
const key = 'nemoLoreRewriteNotes';

export function createRewriteNotes({ getChatId, getMetadata, saveMetadata, store, management }) {
    const listeners = new Set();
    function list() {
        const notes = getChatId() && getMetadata()?.[key];
        return Array.isArray(notes) ? structuredClone(notes) : [];
    }
    async function update(chatId, notes) {
        const metadata = getMetadata();
        if (!metadata || !chatId || chatId !== getChatId()) return false;
        const previous = metadata[key];
        metadata[key] = notes;
        try {
            await saveMetadata();
        } catch (error) {
            if (metadata[key] === notes) metadata[key] = previous;
            throw error;
        }
        for (const refresh of listeners) refresh();
        return true;
    }
    function approved() {
        return store.list().filter(item => item.metadata?.source === 'NemoRewrite' && item.status === 'accepted');
    }
    return Object.freeze({
        list,
        approved,
        approve(chatId, index, note) {
            const current = list()[index];
            if (!chatId || chatId !== getChatId() || !current || current.note !== note || !note?.trim()) return false;
            if (approved().some(item => item.content === note.trim())) return false;
            const evidence = store.addEvidence({
                source: 'edit', summary: note, chatId, messageId: current.messageId,
            });
            const candidate = store.save({
                content: note, scope: 'global', evidenceIds: [evidence.id], metadata: { source: 'NemoRewrite' },
            });
            return management.accept(candidate.id);
        },
        disable(id) {
            if (!approved().some(item => item.id === id)) return false;
            return management.disable(id);
        },
        recordRewriteNote({ chatId, note, action, messageId }) {
            if (typeof note !== 'string' || !note.trim()) return false;
            const entry = { note: note.trim().slice(0, 2000), action: String(action ?? '').slice(0, 40),
                messageId: String(messageId ?? '').slice(0, 20), timestamp: Date.now() };
            return update(chatId, [entry, ...list().slice(0, 49)]);
        },
        remove(chatId, index, timestamp) {
            const notes = list();
            if (!notes[index] || notes[index].timestamp !== timestamp) return false;
            notes.splice(index, 1);
            return update(chatId, notes);
        },
        subscribe(refresh) {
            listeners.add(refresh);
            const unsubscribe = store.subscribe(refresh);
            return () => { unsubscribe(); listeners.delete(refresh); };
        },
    });
}
