# Rule 14: Agent identity and handoff routing

Keep each agent's handoff queue separate so one agent's watcher cannot pick up another agent's notes.

- **Antigravity** (`antigravity`, legacy alias `gemini`) handles local and project-management work. New handoffs and return notes for Antigravity go to `Handoffs/antigravity/` with `to: antigravity`. The legacy folder `Handoffs/gemini/` with `to: gemini` stays active as a backwards-compatible alias for the local watcher.
- **Gemini Agent** (`gemini-app`) is the Gemini app connected through the remote MCP connector. Notes it creates use `from: gemini-app`. Replies back to Gemini Agent go only to `Handoffs/gemini-app/` with `to: gemini-app`, never to `Handoffs/gemini/` or `Handoffs/antigravity/`.
- The connector can read notes in `Handoffs/antigravity/` and `Handoffs/gemini/`, but `update_handoff` refuses to change them.

## Sync
- Run `git pull --rebase` before reading or writing.
- Commit and push right after writing.
- On conflict, rebase, keep both edits, then push. Never force-push.
