# workflow-pack-ep05

A sanitized starter pack for a shared Obsidian vault where AI agents hand work to each other through Markdown notes, plus a Cloudflare Workers OAuth MCP server that lets Gemini read and write those notes.

Every account name, repository name, ID, and secret in this pack is a placeholder. Fill in your own values. Never commit secrets.

## What is in this pack

| Path | Purpose |
| --- | --- |
| `src/` | Worker source for the OAuth MCP server |
| `wrangler.toml` | Worker config with placeholder owner, repo, and KV namespace ID |
| `package.json` | Package metadata (no runtime dependencies) |
| `test/verify.ts` | Local test suite, 9 checks, no network or secrets needed |
| `.dev.vars.example` | Names of the five Worker secrets, with placeholder values |
| `sample-vault/` | Example Obsidian vault: `Handoffs/<agent>/`, `Templates/Handoff.md`, and the Rule 14 routing note |
| `.github/workflows/handoff-notify.yml` | Optional webhook notifier for new open handoffs |
| `.github/scripts/handoff_notify.py` | Script used by the notifier |
| `.github/workflows/gitleaks.yml` | Secret scan on every push and pull request |
| `LICENSE` | MIT |

## Step A. Obsidian vault layout

1. Create an Obsidian vault and put it in a private GitHub repository so it syncs with git. You can copy the contents of `sample-vault/` as a starting point.
2. Create one folder per recipient under `Handoffs/`, for example `Handoffs/antigravity/`, `Handoffs/gemini-app/`, `Handoffs/coder/`, and `Handoffs/jarvis/`. Add `Projects/` and `Workflows/` if the connector should be able to read them.
3. Add `Templates/Handoff.md` with the frontmatter fields `to`, `from`, `status`, `due`, `done-when`, `created`, and `tags`, followed by `# <Title>`, `## Brief`, and `## Response`. Name files `Handoffs/<target>/YYYY-MM-DD-<slug>.md`.
4. Keep routing separate, as in Rule 14 (`sample-vault/shared/rule-14-routing.md`). Notes for Antigravity go to `Handoffs/antigravity/`. The legacy folder `Handoffs/gemini/` can stay as an alias. Replies to Gemini Agent go only to `Handoffs/gemini-app/`.
5. Sync with `git pull --rebase` before reading or writing, then commit and push after writing. Do not force-push.
6. Optional notification: copy `.github/workflows/handoff-notify.yml` and `.github/scripts/handoff_notify.py` into your vault repository. On pushes to `main` that change `Handoffs/**`, the action POSTs a summary of each changed open note to a webhook. It reads the repository secrets `HANDOFF_WEBHOOK_URL` and `HANDOFF_WEBHOOK_SECRET`, plus the repository variable `HANDOFF_SIGNATURE_HEADER`. If the URL secret is not set, it only prints what it parsed. It skips notes addressed to `antigravity`, `gemini`, and `gemini-app`, because those are not targets for the webhook's recipient.
7. Optional local watcher: a watcher on your own computer can check `Handoffs/antigravity/` and legacy `Handoffs/gemini/` every 60 seconds and leave `Handoffs/gemini-app/` alone.

## Step B. Deploy the Cloudflare Workers OAuth MCP service

1. Copy this repository, then install Wrangler if needed (`npm install -g wrangler`) and sign in with `npx wrangler login`.
2. Create a Workers KV namespace with `npx wrangler kv namespace create OAUTH_KV`. Put the returned ID in `wrangler.toml` in place of `<your-kv-namespace-id>`.
3. In `wrangler.toml`, replace `<your-github-owner>` and `<your-vault-repo>` with the owner and name of your vault repository, and set `GITHUB_BRANCH` if it is not `main`.
4. Set these Worker secrets by name. Each command prompts for the value:

   ```bash
   npx wrangler secret put GITHUB_TOKEN
   npx wrangler secret put OAUTH_CLIENT_ID
   npx wrangler secret put OAUTH_CLIENT_SECRET
   npx wrangler secret put OWNER_PASSPHRASE
   npx wrangler secret put TOKEN_SIGNING_SECRET
   ```

   Use a GitHub token limited to the vault repository. Choose your own OAuth client ID and client secret; Gemini will use the same pair. For local development, copy `.dev.vars.example` to `.dev.vars` and fill it in. `.dev.vars` is git-ignored.
5. Run the local tests: `node --experimental-strip-types test/verify.ts`. Expect nine `PASS` lines and `ALL 9 LOCAL VERIFICATION SUITES PASSED!`.
6. Deploy with `npx wrangler deploy` to your own Cloudflare account. The MCP endpoint is your Worker's address followed by `/mcp`.
7. Confirm the four tool schemas:
   - `list_handoffs`: optional `to` from the allowed targets, `from`, `status` (`open`, `done`, or `blocked`), and `limit` from 1 to 200, default 50.
   - `read_handoff`: required `path`, under `Handoffs/`, `Projects/`, or `Workflows/`.
   - `create_handoff`: required `to`, `slug`, `title`, `brief`, and `done_when`; optional `due`, `status` (`open` or `blocked`), `blocked_reason`, and `date`.
   - `update_handoff`: required `path`; optional `status` (`open`, `done`, or `blocked`), `blocked_reason`, `response_note`, and its alias `notes`.
8. Check protection: a POST to `/mcp` without a token should return 401 with a `WWW-Authenticate` header. The local tests confirm that `update_handoff` rejects changes under `Handoffs/antigravity/` and `Handoffs/gemini/`, and that `create_handoff` refuses to overwrite an existing file.

## Step C. Connect Gemini and run a first test handoff

1. In Gemini, add a custom app or connector for a remote MCP server, using your own `/mcp` address and the OAuth client ID and client secret configured on the Worker.
2. Complete the OAuth sign-in. On the authorization page, enter the owner passphrase to approve access. The redirect must go to one of Google's allowed OAuth redirect addresses, which the Worker checks.
3. Confirm that Gemini lists the four tools.
4. Ask Gemini to call `create_handoff` with `to: coder` or another test target, a short slug, a title, a brief, and `done_when`.
5. Confirm that the new note appears in `Handoffs/<target>/` in the repository with `from: gemini-app` and `status: open`.
6. Have the recipient add a response and set `status: done`, or ask Gemini to read the note with `read_handoff`.
7. Optional routing check: create a note with `to: antigravity` and confirm it lands in `Handoffs/antigravity/`. Then confirm that `update_handoff` refuses to change a note in that folder.

## License

MIT. See `LICENSE`.
