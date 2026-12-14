import { createContextContribution } from './context-contribution.js';
import { createContextPackage } from './context-package.js';

function normalizeOutput(value) {
    if (!value) return [];
    return (Array.isArray(value) ? value : [value]).map(createContextContribution);
}

export function createContextInjector({ registry, countTokens, logger } = {}) {
    if (!registry) throw new TypeError('Context injector requires a contributor registry.');

    async function build(request = {}, options = {}) {
        const maxTokens = Math.max(0, Number(options.maxTokens ?? request.maxTokens ?? 2000));
        const requested = [...(options.contributors ?? registry.list())];
        // Retrieve memory after the other contributors so individual facts can fit
        // around higher-priority material instead of losing the entire block.
        requested.sort((a, b) => Number(a === 'memory') - Number(b === 'memory'));
        let recall = [];
        const produced = [];
        const errors = [];

        for (const name of requested) {
            const contributor = registry.get(name);
            if (!contributor) {
                errors.push({ contributor: name, error: 'unknown-contributor' });
                continue;
            }

            try {
                let settings = options;
                if (name === 'memory') {
                    let remainingTokens = maxTokens;
                    for (const item of produced.slice().sort(compare)) {
                        if (item.required || (item.priority > (options.priority ?? 70) && item.estimatedTokens <= remainingTokens)) {
                            remainingTokens = Math.max(0, remainingTokens - item.estimatedTokens);
                        }
                    }
                    settings = { ...options, remainingTokens, recordRecall: rows => { recall = rows; } };
                }
                const output = await contributor.contribute(request, settings);
                for (const item of normalizeOutput(output)) {
                    let tokens;
                    if (countTokens) {
                        try { tokens = await countTokens(item.content); }
                        catch (error) { logger?.debug('Using token estimate.', error); }
                    }
                    produced.push(Number.isFinite(tokens) && tokens > 0
                        ? Object.freeze({ ...item, estimatedTokens: Math.ceil(tokens) }) : item);
                }
            } catch (error) {
                errors.push({ contributor: name, error });
                logger?.error('Context contributor failed.', { contributor: name, error });
                if (options.failFast) throw error;
            }
        }

        function compare(a, b) {
            if (a.required !== b.required) return a.required ? -1 : 1;
            if (a.priority !== b.priority) return b.priority - a.priority;
            return a.id.localeCompare(b.id);
        }
        produced.sort(compare);

        const selected = [];
        const omitted = [];
        let usedTokens = 0;

        for (const contribution of produced) {
            const fits = usedTokens + contribution.estimatedTokens <= maxTokens;
            if (fits || contribution.required) {
                selected.push(contribution);
                usedTokens += contribution.estimatedTokens;
            } else {
                omitted.push({ ...contribution, omissionReason: 'token-budget' });
            }
        }

        const grouped = Object.groupBy
            ? Object.groupBy(selected, item => item.position)
            : selected.reduce((groups, item) => {
                (groups[item.position] ??= []).push(item);
                return groups;
            }, {});

        if (!selected.some(item => item.id === 'memory:retrieved')) {
            const reason = errors.some(item => item.contributor === 'memory') ? 'retrieval-error' : 'token-budget';
            for (const item of recall) item.omissionReason ??= reason;
        }
        return Object.freeze({
            chatId: request.chatId,
            recall,
            selected,
            omitted,
            errors,
            grouped,
            usedTokens,
            maxTokens,
        });
    }

    function render(result, { separator = '\n\n' } = {}) {
        return result.selected.map(item => item.content).filter(Boolean).join(separator);
    }

    async function inject(request = {}, options = {}) {
        return createContextPackage(await build(request, options));
    }

    return Object.freeze({ build, render, inject });
}
