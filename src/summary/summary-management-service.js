import { assertActiveChat } from '../core/active-chat-guard.js';

export function createSummaryManagementService({ store, summary, settings, saveSettings, getChatId, getContext, logger } = {}) {
    if (!store?.get || !store?.save) throw new TypeError('Summary management requires a summary store.');

    function current(chatId = getChatId?.()) {
        return chatId ? store.get(chatId) : null;
    }

    async function edit(text, { chatId = getChatId?.(), metadata = {} } = {}) {
        if (!chatId) throw new TypeError('Summary edit requires chatId.');
        assertActiveChat(getChatId, chatId);
        const existing = store.get(chatId);
        assertActiveChat(getChatId, chatId);
        const record = await store.save(chatId, {
            ...(existing ?? {}),
            text,
            metadata: {
                ...(existing?.metadata ?? {}),
                ...metadata,
                manuallyEdited: true,
                editedAt: new Date().toISOString(),
            },
        });
        assertActiveChat(getChatId, chatId);
        return record;
    }

    async function regenerate({ chatId = getChatId?.(), provider, messages, sourceRange } = {}) {
        if (!summary?.summarize) throw new Error('Summary generation is unavailable.');
        if (!chatId) throw new TypeError('Summary regeneration requires chatId.');
        assertActiveChat(getChatId, chatId);
        const context = getContext?.() ?? {};
        const selected = messages ?? context.chat ?? [];
        assertActiveChat(getChatId, chatId);
        const result = await summary.summarize({
            chatId,
            provider,
            messages: messages ?? selected.map((message, index) => ({ ...message, index })),
            sourceRange: sourceRange ?? (!messages && selected.length ? { start: 0, end: selected.length - 1 } : null),
            previousSummary: store.get(chatId)?.text ?? '',
            metadata: { manualRegeneration: true },
        });
        assertActiveChat(getChatId, chatId);
        return result;
    }

    function lineage(chatId = getChatId?.()) {
        const record = current(chatId);
        return record ? Object.freeze({
            chatId: record.chatId,
            sourceRange: record.sourceRange,
            sourceMessageIds: record.sourceMessageIds,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
            metadata: structuredClone(record.metadata ?? {}),
        }) : null;
    }

    return Object.freeze({ current, edit, regenerate, lineage });
}
