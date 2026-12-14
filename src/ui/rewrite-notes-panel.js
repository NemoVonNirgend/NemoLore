export function mountRewriteNotes(body, { rewriteNotes, getChatId, eventSource, chatChangedEvent, chatLoadedEvent, logger }) {
    const panel = document.createElement('details');
    const title = document.createElement('summary');
    const list = document.createElement('ol');
    const hint = document.createElement('p');
    hint.textContent = 'Approval copies a note to global preferences. Enable “Inject reviewed cross-chat preferences” to use approved notes in prompts. Removing a chat note does not revoke an approved copy.';
    const accepted = document.createElement('ul');
    panel.append(title, hint, list, accepted);
    body.append(panel);
    function refresh() {
        const chatId = getChatId();
        const notes = rewriteNotes.list();
        const preferences = rewriteNotes.approved();
        title.textContent = `Rewrite notes · ${notes.length} in this chat · ${preferences.length} global preferences`;
        accepted.replaceChildren();
        for (const preference of preferences) {
            const row = document.createElement('li');
            row.textContent = `Global · ${preference.content} `;
            const disable = document.createElement('button');
            disable.type = 'button';
            disable.className = 'menu_button';
            disable.textContent = 'Disable preference';
            disable.addEventListener('click', () => rewriteNotes.disable(preference.id));
            row.append(disable);
            accepted.append(row);
        }
        list.replaceChildren();
        for (const [index, entry] of notes.entries()) {
            if (typeof entry?.note !== 'string') continue;
            const item = document.createElement('li');
            item.textContent = `#${entry.messageId} · ${entry.action} — ${entry.note} `;
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'menu_button';
            remove.textContent = 'Remove';
            remove.addEventListener('click', async () => {
                try {
                    await rewriteNotes.remove(chatId, index, entry.timestamp);
                } catch (error) {
                    logger?.warn('Could not remove rewrite note', error);
                }
            });
            const approve = document.createElement('button');
            approve.type = 'button';
            approve.className = 'menu_button';
            approve.textContent = 'Approve for all chats';
            approve.disabled = preferences.some(pref => pref.content === entry.note);
            approve.addEventListener('click', () => rewriteNotes.approve(chatId, index, entry.note));
            item.append(remove, approve);
            list.append(item);
        }
    }
    const events = new Set([chatChangedEvent, chatLoadedEvent].filter(Boolean));
    for (const event of events) eventSource.on(event, refresh);
    const unsubscribe = rewriteNotes.subscribe(refresh);
    refresh();
    return () => {
        unsubscribe();
        for (const event of events) eventSource.removeListener(event, refresh);
        panel.remove();
    };
}
