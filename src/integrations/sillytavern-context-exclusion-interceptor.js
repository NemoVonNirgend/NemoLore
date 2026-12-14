export function createSillyTavernContextExclusionInterceptor({
    policy,
    contextBridge,
    summaryStore,
    getChatId,
    getContext,
    next,
    logger,
} = {}) {
    if (!policy?.apply) throw new TypeError('Context exclusion interceptor requires a policy.');

    return async function intercept(chat, contextSize, abort, type, contextPackage) {
        const chatId = getChatId?.();
        const summary = chatId ? summaryStore?.get?.(chatId) : null;
        const selected = contextPackage?.selected?.find(item => item.id === `summary:${chatId}`);
        const current = selected && summary?.text
            && selected.metadata?.summaryUpdatedAt === (summary.updatedAt ?? null)
            && selected.content === `## Conversation Summary\n\n${summary.text}`.trim()
            && (!contextBridge || contextBridge.inspect() === contextPackage);
        const end = current ? selected.metadata.coveredThrough : -1;
        const messages = Array.isArray(chat) ? chat : [];
        const context = getContext?.();
        const live = context?.chat;
        // A truncated or filtered generation transcript may have different indexes.
        let covered = 0;
        if (Number.isInteger(end) && end >= 0) {
            const limit = Math.min(messages.length, end + 1);
            while (covered < limit) {
                const message = messages[covered];
                const original = live?.[covered];
                if (live && (!original || original.mes !== message.mes || original.send_date !== message.send_date)) break;
                covered++;
            }
        }
        const result = policy.apply(messages, { summaryAvailable: covered > 0, covered });
        contextBridge?.recordWindow?.(contextPackage, {
            covered, hidden: result.hiddenCount, visible: result.visibleCount,
            canMark: Boolean(context?.symbols?.ignore || next),
        });

        logger?.debug('Applied modular summary context window.', {
            chatId,
            hiddenCount: result.hiddenCount,
            visibleCount: result.visibleCount,
        });
        const ignoreSymbol = context?.symbols?.ignore;
        if (ignoreSymbol && Array.isArray(chat)) {
            for (let index = 0; index < result.hiddenCount; index += 1) {
                chat[index] = structuredClone(chat[index]);
                chat[index].extra ??= {};
                chat[index].extra[ignoreSymbol] = true;
            }
            return typeof next === 'function' ? next(chat, contextSize, abort, type) : undefined;
        }
        return typeof next === 'function' ? next(result.visible, contextSize, abort, type) : undefined;
    };
}
