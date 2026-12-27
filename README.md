# Minimalist Web Notepad — Cloudflare Worker Edition

[English](README.md) | [简体中文](README.zh-CN.md)

A single-worker, encrypted, versioned rewrite of the classic minimalist web notepad. It keeps the original URL and CLI semantics while running entirely on Cloudflare Workers, D1 and Workers Static Assets.

Browser access uses **Cloudflare Access**; scripts use **Bearer API tokens**; read-only or editable sharing uses revocable links.

## Features

| Feature | Details |
| --- | --- |
| One Worker, one D1, one runtime dependency (`diff` for history diffs) | Static assets under `/assets/` are served by Workers Static Assets |
| Browser authentication | Cloudflare Access; the Worker also verifies JWT signature, issuer, audience, expiry and allowed email (fail closed) |
| CLI/API authentication | `nk_` Bearer tokens managed at `/_/tokens`, stored as SHA-256 hashes |
| Share links | 256-bit tokens, `read` or `readwrite` (legacy `append` accepted and migrated), optional expiry, revocable |
| Encryption at rest | AES-256-GCM for note bodies and every snapshot; versioned key map in Worker secrets |
| Version history | Last 10 snapshots per note (including current), kept indefinitely; soft delete and restore preserve text |
| Optimistic concurrency | `base=<version>` rejects stale writes with `409` |
| Editor sync | Serialized saves, backoff retries, metadata polling, conflict bar, page-hide flush, share read-only handling, draft recovery |
| Parameter compatibility | `?raw` (note and share routes), `?note=`, `/?trash=1`, `append`, empty delete, curl/wget auto-raw, `#md`, `#offline`, original name rules; notes named `temp*` keep no history |

## Architecture

```
Browser ──▶ Cloudflare Access (Allow: owner email)
             └─▶ Worker: verify Cf-Access-Jwt-Assertion (RS256/JWKS)
CLI/API ───▶ /api/* (Access Bypass) ─▶ Worker: verify Authorization: Bearer ***
Share ─────▶ /s/<token> (Access Bypass) ─▶ Worker: verify share token hash
Assets ────▶ /assets/* (Access Bypass) ─▶ Workers Static Assets
Worker ────▶ D1: notes / revisions / shares / api_tokens
```

Only note contents are encrypted; names, sizes, timestamps and token hashes are plaintext metadata. No R2, Cron Triggers or export backups are required; D1 Time Travel is an optional platform safety net.

## Deploy

Requirements: a Cloudflare account with a custom domain, Workers + D1 enabled, Cloudflare Zero Trust (Access), and Bun (recommended) or npm with Node.js 20+.

Default path: **fork → connect the fork to Workers Builds → fill `D1_DATABASE_ID` as a build variable**. The database id is never committed; `scripts/generate-deploy-config.mjs` reads it and generates a temporary, gitignored `wrangler.deploy.jsonc`. `npm run deploy` generates that config, **applies D1 migrations automatically**, then deploys the Worker and assets — no manual schema initialization.

### 1. Create D1 and connect the Worker

1. Fork this repository on GitHub and keep the `main` branch.
2. In **Storage & Databases → D1 SQL Database**, create a database (any name works) and copy its **Database ID** (UUID).
3. In **Workers & Pages → Create application → Import a repository**, select your fork and configure:

| Setting | Value |
| --- | --- |
| Project name | `minimalist-web-notepad` (or set `WORKER_NAME` below) |
| Build command | leave empty |
| Deploy command | `npm run deploy` — not the default `npx wrangler deploy` |

Build variables (production; repeat for preview if enabled):

| Variable | Required | Notes |
| --- | --- | --- |
| `D1_DATABASE_ID` | yes | D1 database UUID |
| `D1_DATABASE_NAME` | no | optional label in the generated config; the database ID is what identifies it |
| `WORKER_NAME` | no | overrides Worker `name` from `wrangler.jsonc` |

4. Save and Deploy. The first build runs every file in `migrations/` via `wrangler d1 migrations apply` and creates/updates the tables automatically.

Editing an existing Worker? Set the same values under **Settings → Build**. If your Workers Builds token cannot edit D1, run `D1_DATABASE_ID=<uuid> bun run db:migrate:remote` once from a machine with a Wrangler login (or execute the SQL files in `migrations/` in the D1 Console), then set Deploy command to `npm run deploy:worker`.

Local CLI alternative: export `D1_DATABASE_ID=<uuid>`, run `bun install`, set secrets with `bunx wrangler secret put <NAME>`, then `bun run deploy`.

### 2. Add runtime variables and secrets

Configure under Worker **Settings → Variables and Secrets**. `keep_vars: true` preserves them across deployments. Generate a key:

```bash
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'
```

| Variable | Required | Value |
| --- | --- | --- |
| `NOTE_DATA_KEYS` | yes (secret) | JSON key map, e.g. `{"k1":"<43-character key>"}` |
| `NOTE_ACTIVE_KEY` | yes | active key id, e.g. `k1` |
| `ACCESS_TEAM_DOMAIN` | yes | `https://<team>.cloudflareaccess.com` |
| `ACCESS_AUD` | yes | Access application's Application Audience (AUD) tag |
| `ACCESS_ALLOWED_EMAIL` | yes | allowed email(s), comma-separated |
| `ACCESS_JWKS_JSON` | no | pinned Access JWKS JSON (`{"keys":[...]}`) instead of fetching certs |
| `ENABLE_IMPORT` | no | set to `1` only during migration |

> **Back up `NOTE_DATA_KEYS` offline.** Without these keys, note bodies cannot be decrypted. To rotate, add `k2`, set `NOTE_ACTIVE_KEY=k2`, and keep old keys until notes are re-saved; decryption selects the key by the ciphertext prefix.

If saving variables does not trigger a deployment automatically, start one manually.

### 3. Custom domain and Cloudflare Access

1. Add your custom domain under **Settings → Domains & Routes**. Keep `workers_dev` and `preview_urls` off (already `false` in `wrangler.jsonc`).
2. Create a **Zero Trust → Access → Applications** self-hosted **Allow** app for that hostname, with only your email and a One-time PIN or GitHub identity provider. Copy its AUD tag into `ACCESS_AUD` and set `ACCESS_TEAM_DOMAIN`.
3. Add path-specific **Bypass** apps for the same hostname:

| Path | Purpose |
| --- | --- |
| `/api/*` | Bearer-authenticated API |
| `/s/*` | share tokens |
| `/assets/*` | static CSS/JS/fonts/favicon for share pages |

The parent Allow app still protects `/`, `/{note}`, `/_/tokens` and `/_/import`. The Worker also verifies the Access JWT on browser routes, so a wrong bypass fails closed.

### 4. Verify

```bash
# 302 to your Access login domain
curl -sI https://notes.example.com/some-note | grep -iE '^(HTTP|location)'

# 401 JSON without a Bearer token; no Access redirect
curl -s -o /dev/null -w '%{http_code}\n' https://notes.example.com/api/some-note

# 404 or 403 from the Worker; no Access redirect
curl -s -o /dev/null -w '%{http_code}\n' https://notes.example.com/s/test

# 200 with text/css
curl -sI https://notes.example.com/assets/styles.css | head -1
```

Open `https://notes.example.com/`, complete Access login, and you will land on the note directory. Open `/_/tokens` to create an API token (shown once).

## Usage

### Browser

| Route | Behavior |
| --- | --- |
| `/` | Note directory; `?trash=1` includes soft-deleted notes and a 清空已删除 (purge) button |
| `/{note}` | Editor; note is created on first save. `dir` is now an ordinary note name |
| `?raw` | Plain-text response on `/<note>` and `/s/<token>` (no revision needed); `curl`/`wget` get raw automatically |
| Markdown toolbar link | Toggle Markdown preview and editing; `#md` enables preview on load (`Esc` no longer toggles) |
| `?history` | Last 10 snapshots; times open a snapshot, 改变行 (+adds/-dels vs previous) opens a diff below the table; delete rows are 0 B and have no restore button; `temp*` notes always show an empty history |
| `?rev=<hash>` | Read-only snapshot by 7-character revision hash; add `&raw` for plain text |
| `?shares` | Create, list and revoke share links |
| `#offline` | Stop metadata polling and page-hide flush (typing still triggers autosave) |
| `?note=<name>` | Legacy query form, redirected to `/<name>` |
| `/_/tokens` | API token management (Access protected) |
| `/_/import` | Import endpoint, available only while `ENABLE_IMPORT=1` |

The editor saves 2 seconds after typing stops and retries failures with exponential backoff. If another device updates or deletes the note while you have local edits, saving stops and a bar offers **Load remote** or **Overwrite with local**. Page hide/close flushes small edits with `keepalive`. On load the page prints a short parameter guide in the browser console.

### Editor sync

The editor is a single static script with no WebSocket or SSE connection.

- **Autosave**: 2 seconds after the last input, a save is sent as `POST <saveUrl>` (`application/x-www-form-urlencoded`) with `text` and `base=<serverVersion>`, timeout 10 s. Saves are serialized: edits made while a save is in flight are queued and saved immediately afterward. A successful response updates `serverVersion`, `serverRev` and `serverDeleted` from the `X-Note-*` headers, removes the local draft and flashes. Network/HTTP errors retry with exponential backoff (2 s, 4 s, … capped at 30 s); a successful save resets the delay.
- **Remote checks**: every **20 seconds** the page sends a lightweight `GET <saveUrl>?meta&_=<timestamp>` (`Accept: application/json`, `cache: no-store`, timeout 6 s), which returns `{version, rev, bytes, updated_at, deleted}`. It checks immediately when the tab becomes visible and on window `focus`, throttled to at most once per 5 s. Polling is skipped while the document is hidden, a sync is running, the editor is in conflict, or the URL has `#offline`. Metadata is not content: full text is fetched with `?raw` only when adopting a remote version.
- **Adopting remote changes**: when `meta.version > serverVersion` and there are no unsaved local edits and no save in flight, the script silently fetches `?raw` and replaces the textarea. It does the same when `version` matches but the `deleted` flag changed while clean.
- **When conflicts appear**: (a) a save returns **409** because its `base=<version>` no longer matches the server version — another tab, device or API write/delete happened since this page last synced; (b) a metadata poll sees a newer `version` while this page has unsaved edits (`textarea.value !== serverText`) or a save in flight. While conflicted, autosave and polling stop; the bar offers **Load remote** (fetch latest metadata and `?raw`) or **Overwrite with local** (backs up local text to `localStorage`, adopts the conflict metadata's version as the new `base`, then saves local text; another remote write can cause a new 409).
- **Page hide and draft**: `pagehide` flushes unsaved small edits with `fetch(..., {keepalive: true})` when the encoded body is at most 60,000 characters; `#offline` disables this listener. Before an overwrite in a conflict, local text is stored under `localStorage['note-draft:<name>']`; if the page later loads with a different stored draft, the notice bar offers **Restore draft** or **Ignore**.

### CLI and API

Create a token at `/_/tokens`. Every `/api/*` request needs `Authorization: Bearer nk_...`.

```bash
export NOTEPAD_URL=https://notes.example.com
export NOTEPAD_TOKEN=nk_...
AUTH="Authorization: Bearer $NOTEPAD_TOKEN"

curl -H "$AUTH" "$NOTEPAD_URL/api/foo"
curl -H "$AUTH" --data-urlencode 'text=hello' --data 'base=0' "$NOTEPAD_URL/api/foo"
curl -H "$AUTH" -d 'append=one more line' "$NOTEPAD_URL/api/foo"
```

| Request | Action |
| --- | --- |
| `GET /api/{note}` | Raw text (API GET returns raw by default) |
| `POST /api/{note}` with `text=...` | Create or replace; optional `base=<version>` |
| `POST /api/{note}` with `append=...` | Append value plus newline |
| `POST /api/{note}` with raw body | Replace with the whole request body |
| `POST /api/{note}` with empty `text=` or empty body | Soft-delete the note |
| `GET /api/{note}?meta` | JSON metadata |
| `GET /api/{note}?history` | Revision list with 7-character `rev` hashes |
| `GET /api/{note}?rev=<hash>&raw` | Plain-text snapshot |
| `GET /api/` | JSON note list (`?trash=1` includes tombstones) |
| `POST /api/?purge=1` | Permanently delete all soft-deleted notes |
| `POST /api/{note}?restore=<last|hash>` | Restore a previous snapshot by 7-character hash or `last` (accepts `base`) |

Write responses include `X-Note-Version` (use as the next `base`), `X-Note-Rev` (7-character revision hash), and `X-Note-Deleted` (`1` when soft-deleted).

`base` is optional. Without it, writes use last-writer-wins semantics; with it, a stale version returns `409` and JSON metadata `{version, rev, bytes, updated_at, deleted}` without modifying data. `append` always uses read/decrypt/append/encrypt with CAS retries, so concurrent appends do not lose lines.

Form fields follow the original semantics: `text` takes precedence; otherwise `append` appends value plus newline; other content types treat the body as text; empty `text` or an empty body soft-deletes. The legacy `readonly` parameter is no longer used; write permission is enforced by Access, Bearer tokens and share permissions.

### Share links

Create links from `/{note}?shares` or `POST /api/{note}?shares` with `permission=read|readwrite` (legacy `append` is accepted and existing rows are migrated to `readwrite`) and `expires=1|7|30|never` (default `read`, 7 days). The shares table shows the last 7 characters of each token as its ID (older shares created before this column existed show `-`), the validity period, and the latest visitor IP with the timestamp in the `title` attribute.

| Request | Behavior |
| --- | --- |
| `GET /s/<token>` | Read-only page for `read` and legacy `append`; editable editor page for `readwrite`; `?meta` works |
| `GET /s/<token>?raw` | Plain-text content (no Access; same as `/{note}?raw` for owners) |
| `POST /s/<token>` with a `readwrite` link | Owner-style form or raw write (`text`, `append`, optional `base`); empty `text` stores an empty live note instead of soft-deleting |
| `POST /s/<token>` with a legacy `append` link | Appends the body plus newline; `read` links return `403` |

Share tokens cannot access history, share management, restore, trash or admin routes. They are stored as SHA-256 hashes, shown once at creation, revocable immediately, and expired/revoked entries remain listed for audit. Responses send `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow` and `Cache-Control: no-store`.

### Compatibility notes

- Note names match `^[\w~-]+(\.\w+)?$`, at most 64 bytes. Reserved: `api`, `s`, `assets` and static asset filenames. `dir` is no longer reserved.
- `?raw` or a `curl`/`wget` User-Agent returns `text/plain`; missing or deleted notes return `404`.
- All HTML/API responses send `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`, `X-Content-Type-Options: nosniff`.
- `/` (not `/dir`) lists active notes newest first, sizes in binary units, times in `Asia/Shanghai`. Static assets live under `/assets/` and load without Access so share pages render.
- Notes whose name starts with `temp` retain no revision history; their history list is always empty and the API rejects `?rev=` snapshots for them.

## Data, encryption and history

- Ciphertext format: `<key-id>.<iv>.<ciphertext>` (base64url), AES-256-GCM with a random 12-byte IV per write and `additionalData = note name` to prevent cross-note ciphertext reuse.
- Per-note limit: **512 KiB** of plaintext; larger writes return `413`.
- Each revision carries a 7-character lowercase hex `rev` hash (git-style short hash); URLs, `X-Note-Rev` and API history use it instead of database sequence ids.
- Each create/update/append/delete/restore/import stores a full ciphertext snapshot; each note keeps at most **10 snapshots including the current one**. Consecutive `update`/`append` snapshots from the same actor within **120 seconds** are coalesced; `delete` and `restore` never coalesce. Notes named `temp*` skip snapshot storage entirely (existing `temp*` revisions were removed by `migrations/0003_shares_and_temp.sql`).
- History compares each snapshot with the previous one and shows `+adds -dels` line counts; clicking them renders the diff below the table. `delete` rows display `0 B` and never render a restore button.
- Delete sets a tombstone and clears visible content but keeps the text internally and a `delete` snapshot. `?restore=last` (or restoring a revision hash) writes a `restore` snapshot and clears the tombstone. Writing non-empty text to a deleted note also clears it.
- `/?trash=1` / `/api/?trash=1` lists tombstones. `POST /?purge=1` (or the 清空已删除 button, or `POST /api/?purge=1`) permanently deletes all soft-deleted notes together with their revisions and shares; they are not purged automatically otherwise.
- API and share tokens are stored as SHA-256 hashes; `last_used_at` updates are throttled to once per minute per token. For shares, the latest visitor IP (`CF-Connecting-IP`, fallback first `X-Forwarded-For`) is stored as `last_used_ip` and update is throttled/recorded on use; the token tail (last 7 characters) is stored for display.

## Migration and rollback

Import and export helpers print only counts, never note contents or tokens.

### Import from a file-based install

1. Freeze writes on the old site and copy its note directory to a local folder (for example `legacy-notes/`); keep the old site in place until cutover is confirmed.
2. Create an API token at `/_/tokens`.
3. Temporarily add `ENABLE_IMPORT=1` under **Settings → Variables and Secrets** and trigger a new deployment.
4. Import (existing notes are never overwritten; invalid and oversized files are counted and skipped; imports are marked `import` revisions):

```bash
NOTEPAD_URL=https://notes.example.com NOTEPAD_TOKEN=nk_... \
  node scripts/import-legacy.mjs --dir ./legacy-notes
```

5. Verify per-note SHA-256 without printing contents, then remove `ENABLE_IMPORT` and redeploy. Without `ENABLE_IMPORT=1`, both `POST /_/import` and `POST /api/_/import` return `404`.

### Rollback

Export active notes, copy them into the old site's note directory, restore the old deployment and DNS/Access settings. The export helper checks byte sizes against the API listing and exits non-zero on mismatch:

```bash
NOTEPAD_URL=https://notes.example.com NOTEPAD_TOKEN=nk_... \
  node scripts/export-notes.mjs --out ./rollback-notes
```

Changes made on the Worker after the export are not included automatically; export again before switching.

## Development

```bash
bun install
bun run typecheck
bun run test
bun run db:migrate:local
bun run dev
```

- `bun run test` runs the integration suite in the Workers runtime with a local D1 database, a test RSA key/JWKS and a test-only AES key. `test/fixtures/access-key.json` and keys in `vitest.config.ts` are **test-only**; never use them in production.
- Copy `.dev.vars.example` to `.dev.vars` for local development; never commit it. Local dev and tests need no `D1_DATABASE_ID` because `wrangler.jsonc` declares a local `DB` binding without a remote id.
- `bun run build`, `bun run deploy` and `bun run db:migrate:remote` require `D1_DATABASE_ID`; `bun run deploy` applies remote migrations before deploying, and `bun run deploy:worker` deploys without migrations.
- Worker bindings and secrets (`DB`, `ASSETS`, `NOTE_*`, `ACCESS_*`, `ENABLE_IMPORT`) are listed in [Deploy](#deploy). Build-time variables are `D1_DATABASE_ID`, `D1_DATABASE_NAME` and `WORKER_NAME`.

```
src/            Worker source (routing, Access, crypto, D1, handlers, HTML, HTTP helpers)
migrations/     D1 schema
public/assets/  static front-end assets
scripts/        deploy config generator, legacy import and rollback export helpers
test/           integration tests and test-only fixtures
```

## License and attribution

Original concept and front-end style based on the open-source minimal-web-notepad project. This version is a Cloudflare Worker rewrite; see the archived PHP branch for the previous implementation.
