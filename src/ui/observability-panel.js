function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = String(text);
    return element;
}

function addDefinition(list, label, value) {
    list.append(makeElement('dt', '', label), makeElement('dd', '', value));
}

const factors = {
    lexical: 'word match', entity: 'character match', tag: 'tag match', semantic: 'semantic match',
    importance: 'importance', confidence: 'confidence', recency: 'recency', type: 'memory type',
    unresolved: 'open thread', contradictionPenalty: 'needs review',
};

function explainRecall(context) {
    const section = makeElement('section', 'nemolore-inspector-section');
    section.append(makeElement('h3', '', 'Why did NemoLore remember this?'));
    const window = context.window;
    const hidden = window?.canMark ? window.hidden : 0;
    const range = count => count === 1 ? 'message 1' : `messages 1–${count}`;
    if (window) {
        const coverage = window.covered ? `Summary covers ${range(window.covered)}.` : 'No verified summary coverage.';
        const replaced = hidden ? `Replaced ${range(hidden)}.` : 'No messages hidden by NemoLore.';
        section.append(makeElement('p', '', `${coverage} ${replaced}`));
    }
    const rows = context.recall ?? [];
    const included = rows.filter(row => !row.omissionReason).length;
    section.append(makeElement('p', '', rows.length
        ? `${included} included · ${rows.length - included} omitted · Expand a fact for its sources and ranking.`
        : 'No ranked memories for this generation.'));
    for (const row of rows) {
        const reason = {
            'token-budget': 'Over budget',
            redundant: 'Duplicate',
            'retrieval-error': 'Retrieval failed',
        }[row.omissionReason] ?? row.omissionReason;
        const details = makeElement('details', 'nemolore-recall');
        const summary = makeElement('summary');
        const status = makeElement('span', reason ? 'nemolore-inspector-omitted' : 'nemolore-included', reason ?? 'Included');
        const label = row.title || row.content || row.id;
        summary.append(status, document.createTextNode(' ' + (label.length > 90 ? label.slice(0, 89) + '…' : label)));
        details.append(summary);
        if (row.content) details.append(makeElement('p', '', row.content));
        if (row.redundantWith) {
            const match = rows.find(item => item.id === row.redundantWith);
            details.append(makeElement('p', '', 'Similar to ' + (match?.title || match?.content || row.redundantWith)));
        }
        const sources = row.sources.map(source => {
            const turn = Number.isInteger(source.messageIndex) ? `Message ${source.messageIndex + 1}` : `ID ${source.messageId}`;
            return source.role ? `${turn} (${source.role})` : turn;
        });
        details.append(makeElement('p', 'nemolore-sources', sources.join(' · ') || 'No linked source messages.'));
        const weights = Object.entries(row.components ?? {}).filter(([, value]) => Number.isFinite(value) && value !== 0)
            .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
            .map(([key, value]) => key === 'aging' ? `aging ×${(1 + value).toFixed(2)}`
                : `${factors[key] ?? key} ${value > 0 ? '+' : ''}${value.toFixed(2)}`);
        if (Number.isFinite(row.score)) {
            details.append(makeElement('p', 'nemolore-ranking', [`Score ${row.score.toFixed(2)}`, ...weights].join(' · ')));
        }
        section.append(details);
    }
    return section;
}

export function createObservabilityPanel({ observability, logger } = {}) {
    if (!observability?.snapshot) throw new TypeError('Observability panel requires an observability service.');
    let root = null;

    function render() {
        if (!root) return null;
        const data = observability.snapshot();
        root.replaceChildren();

        const header = makeElement('header', 'nemolore-inspector-header');
        const closeButton = makeElement('button', 'menu_button', 'Close');
        closeButton.addEventListener('click', close);
        const refresh = makeElement('button', 'menu_button', 'Refresh');
        refresh.addEventListener('click', render);
        header.append(makeElement('h2', '', 'NemoLore Inspector'), refresh, closeButton);
        root.append(header);

        const overview = makeElement('dl', 'nemolore-inspector-overview');
        addDefinition(overview, 'Chat', data.chatId ?? '(none)');
        addDefinition(overview, 'Context', data.context ? `${data.context.usedTokens}/${data.context.maxTokens} tokens` : 'Not yet built');
        addDefinition(overview, 'Memories', `${data.memory.active} active / ${data.memory.total} total`);
        if (data.semanticMemory) {
            const semantic = data.semanticMemory;
            const status = !semantic.enabled ? 'Disabled by profile'
                : !semantic.available ? `Unavailable: ${semantic.unavailableReason ?? 'configure Vector Storage'}`
                    : `${semantic.indexedCount}/${semantic.activeMemoryCount} indexed${semantic.dirtyCount ? `, ${semantic.dirtyCount} pending` : ''}`;
            addDefinition(overview, 'Semantic memory', status);
            addDefinition(overview, 'Embedding source', semantic.source ? `${semantic.source}${semantic.model ? ` · ${semantic.model}` : ''}` : 'None');
            if (semantic.lastError) addDefinition(overview, 'Semantic error', semantic.lastError);
            const rebuild = makeElement('button', 'menu_button', semantic.syncing ? 'Rebuilding…' : 'Rebuild Semantic Index');
            rebuild.disabled = semantic.syncing || !semantic.enabled || !semantic.available || !semantic.activeChatId;
            rebuild.addEventListener('click', async () => {
                rebuild.disabled = true;
                rebuild.textContent = 'Rebuilding…';
                await observability.rebuildSemanticIndex?.();
                render();
            });
            overview.append(makeElement('dt', '', 'Recovery'), makeElement('dd', '', ''));
            overview.lastElementChild.append(rebuild);
        }
        addDefinition(overview, 'Summary', data.summary?.text ? 'Available' : 'None');
        addDefinition(overview, 'Lorebook', data.lorebook ?? 'None');
        addDefinition(overview, 'Helpers', `${data.helpers.runtime?.running ?? 0} running, ${data.helpers.runtime?.queued ?? 0} queued`);
        if (data.ownership) {
            addDefinition(overview, 'Engine owners', [
                `summary: ${data.ownership.summaryOwner}`,
                `lore: ${data.ownership.loreOwner}`,
                `memory: ${data.ownership.memoryOwner}`,
            ].join(', '));
        }
        if (data.host) {
            const ledger = data.host.contextLedger;
            const total = ledger?.total ?? ledger?.usedTokens ?? ledger?.injection?.tokens;
            const maximum = ledger?.max ?? ledger?.maxTokens;
            const nativeMemory = data.host.memory;
            const counts = [
                `${nativeMemory?.summaries?.length ?? 0} summaries`,
                `${nativeMemory?.chunks?.length ?? 0} chunks`,
            ].join(', ');
            addDefinition(overview, 'NemoTavern ledger', total == null
                ? `Available (${counts})`
                : `${total}${maximum == null ? '' : ` / ${maximum}`} tokens (${counts})`);
            const provenanceRecords = data.host.provenance?.records ?? [];
            const latestProvenance = provenanceRecords[provenanceRecords.length - 1];
            const promptHash = data.host.provenance?.promptHash
                ?? data.host.provenance?.latest?.promptHash
                ?? latestProvenance?.promptHash;
            addDefinition(overview, 'NemoTavern provenance', promptHash ? `Prompt ${promptHash}` : 'Available; no prompt captured');
        }
        root.append(overview);

        const contributions = makeElement('section', 'nemolore-inspector-section');
        contributions.append(makeElement('h3', '', 'Context Contributions'));
        for (const item of data.context?.selected ?? []) {
            contributions.append(makeElement('div', 'nemolore-inspector-item', `${item.source}: ${item.title || item.id} (${item.estimatedTokens ?? '?'} tokens)`));
        }
        for (const item of data.context?.omitted ?? []) {
            contributions.append(makeElement('div', 'nemolore-inspector-item nemolore-inspector-omitted', `Omitted ${item.source}: ${item.title || item.id} · ${item.omissionReason ?? 'unknown'}`));
        }
        if (!(data.context?.selected?.length || data.context?.omitted?.length)) contributions.append(makeElement('p', '', 'No context package has been built yet.'));
        root.append(contributions);
        if (data.context) root.append(explainRecall(data.context));

        const jobs = makeElement('section', 'nemolore-inspector-section');
        jobs.append(makeElement('h3', '', 'Helper Jobs'));
        for (const job of data.helpers.jobs.slice(-20).reverse()) jobs.append(makeElement('div', 'nemolore-inspector-item', `${job.agent}: ${job.status}`));
        if (!data.helpers.jobs.length) jobs.append(makeElement('p', '', 'No helper jobs recorded.'));
        root.append(jobs);
        return data;
    }

    function open() {
        if (root) {
            render();
            return root;
        }
        root = makeElement('aside', 'nemolore-inspector-panel');
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-label', 'NemoLore Inspector');
        document.body.append(root);
        render();
        logger?.debug('Opened NemoLore inspector.');
        return root;
    }

    function close() {
        root?.remove();
        root = null;
    }

    return Object.freeze({ open, close, render, get isOpen() { return Boolean(root); } });
}
