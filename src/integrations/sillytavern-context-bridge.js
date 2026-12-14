import { CONTEXT_POSITIONS } from '../context/context-contribution.js';

const DEFAULT_SLOTS = Object.freeze({
    [CONTEXT_POSITIONS.BEFORE_SYSTEM]: Object.freeze({ id: 'nemolore:before-system' }),
    [CONTEXT_POSITIONS.AFTER_SYSTEM]: Object.freeze({ id: 'nemolore:after-system' }),
    [CONTEXT_POSITIONS.BEFORE_CHAT]: Object.freeze({ id: 'nemolore:before-chat' }),
    [CONTEXT_POSITIONS.AFTER_CHAT]: Object.freeze({ id: 'nemolore:after-chat' }),
});

export function createSillyTavernContextBridge({
    injector,
    getChatId,
    promptAdapter,
    slotConfig = {},
    logger,
} = {}) {
    if (!injector?.inject) throw new TypeError('SillyTavern context bridge requires an injector.');
    if (!promptAdapter?.write || !promptAdapter?.clear) {
        throw new TypeError('SillyTavern context bridge requires a prompt adapter.');
    }

    const slots = Object.freeze(Object.fromEntries(
        Object.entries(DEFAULT_SLOTS).map(([position, defaults]) => [
            position,
            Object.freeze({ ...defaults, ...(slotConfig[position] ?? {}) }),
        ]),
    ));

    let lastPackage = null;
    let revision = 0;
    let windowInfo = null;

    function syncPackage(contextPackage) {
        revision += 1;
        for (const [position, slot] of Object.entries(slots)) {
            const content = contextPackage.byPosition?.[position] ?? '';
            promptAdapter.write(slot.id, content, slot);
        }
        windowInfo = null;
        lastPackage = contextPackage;
        logger?.debug('Synchronized context package with SillyTavern.', {
            selected: contextPackage.selected?.length ?? 0,
            usedTokens: contextPackage.usedTokens ?? 0,
        });
        return contextPackage;
    }

    async function refresh(request = {}, options = {}) {
        const current = () => !getChatId || String(getChatId() ?? 'unknown-chat') === String(request.chatId);
        // A delayed request factory from another chat must not supersede the live refresh.
        if (!current()) return null;
        const ticket = ++revision;
        try {
            const contextPackage = await injector.inject(request, options);
            if (ticket !== revision) return null;
            if (!current()) {
                clear();
                return null;
            }
            return syncPackage(contextPackage);
        } catch (error) {
            if (ticket !== revision) return null;
            clear();
            throw error;
        }
    }

    function clear() {
        revision += 1;
        windowInfo = null;
        lastPackage = null;
        for (const slot of Object.values(slots)) {
            try { promptAdapter.clear(slot.id, slot); }
            catch (error) { logger?.error('Unable to clear NemoLore prompt slot.', { id: slot.id, error }); }
        }
    }

    function inspect() {
        return lastPackage;
    }

    return Object.freeze({
        refresh,
        syncPackage,
        clear,
        inspect,
        recordWindow(pkg, info) {
            if (pkg && pkg === lastPackage) windowInfo = Object.freeze(info);
        },
        inspectWindow: () => windowInfo,
        slots,
    });
}
