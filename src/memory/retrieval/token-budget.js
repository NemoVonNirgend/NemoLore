import { createContextComposer } from './context-composer.js';

function defaultEstimate(text) {
    return Math.ceil(String(text ?? '').length / 4);
}

export function createTokenBudget({ estimateTokens = defaultEstimate } = {}) {
    const defaultComposer = createContextComposer();
    function allocate(scoredRecords, { maxTokens = 1200, reserveTokens = 0, heading, composer = defaultComposer } = {}) {
        const available = Math.max(0, maxTokens - reserveTokens);
        const selected = [];
        const omitted = [];
        let usedTokens = 0;

        for (const candidate of scoredRecords) {
            // Charge for group headings once, plus each title, bullet and separator.
            const { text } = composer.compose([...selected, candidate], { heading });
            const total = Math.max(1, estimateTokens(text));
            const estimatedTokens = total - usedTokens;
            if (total <= available) {
                selected.push({ ...candidate, estimatedTokens });
                usedTokens += estimatedTokens;
            } else {
                omitted.push({ ...candidate, estimatedTokens, omissionReason: 'token-budget' });
            }
        }

        return { selected, omitted, usedTokens, availableTokens: available };
    }

    return Object.freeze({ allocate });
}
