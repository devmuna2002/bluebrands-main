# Blubrands AI — full deploy package

Everything for the BlueBrands / Blubrands AI website in one zip:

| Path | What it is |
| --- | --- |
| `index.html` | Main site + AI Studio (chat, image, video, Paynow plans) |
| `services.html` | Services page |
| `codexis-download.html` | CODEXIS desktop download page |
| `codexis-desktop.html` / `.js` | Standalone CODEXIS desktop chat page |
| `server.js` | Zero-dependency backend: static site, auth, AI proxy, Paynow, downloads |
| `data/db.json` | Database (clean, empty, ready to deploy — see below) |
| `dist/*.exe` | CODEXIS Windows installer + portable app (what the download buttons serve) |
| `desktop-main.js` / `desktop-preload.js` | Electron shell for CODEXIS |
| `assets/` | Logos and images |
| `lix-app/` | SixMinds / LIX mobile app + its backend (source; see its own READMEs) |
| `package.json`, `.env.example` | Project config + server env template (no secrets) |

## Run the website (no install needed)

```bash
node server.js
# → http://localhost:3001   (PORT env var overrides the port)
```

`server.js` has **zero runtime dependencies** — it runs straight from the
extracted zip with plain Node 18+, no `npm install` required
(`dotenv` is used only if present; `.env` is parsed by hand otherwise).

Copy `.env.example` to `.env` and fill in server secrets before going live:

- **GPT-6 Luna (primary text AI)** — same protocol as `lix-app/backend`:
  set `OPENAI_API_KEY` (with `OPENAI_BASE_URL`, `LUNA_MODEL=gpt-6-luna`) and
  the backend forces chat completions to Luna server-side, caps output
  tokens per plan, tracks spend against `AI_GLOBAL_BUDGET_USD`, and honours
  `AI_KILL_SWITCH`. Clients (website, CODEXIS desktop, LIX app) all use the
  same `/api/ai?target=…&path=…` protocol and send no provider key.
- `POLLINATIONS_API_KEY` — server-side only fallback. The backend injects it
  and rotates a comma-separated pool on upstream 401/402/429 when Luna is
  unavailable, and uses it for image/video/models. Without any key configured,
  AI calls run anonymously and may be rate-limited by the provider.
  `GET /health` reports `primaryProvider`, `lunaConfigured`, `lunaModel`,
  `killSwitchActive` and `budgetStatus`.
- `PAYNOW_INTEGRATION_ID` / `PAYNOW_INTEGRATION_KEY` / `PAYNOW_RETURN_URL` —
  enables paid plans (EcoCash/ZIPIT/OneWallet). `PAYNOW_RETURN_URL` must be a
  public HTTPS URL on your domain, e.g. `https://your-domain.com/api/paynow/return`.

Health check: `GET /health` → `{"ok":true,...}`.

## Database

Accounts, sessions, usage counters and payments live in **Supabase Postgres**
(project `qdihnbshzxwsjaacjxbl`): the whole store is one JSONB row
(`public.blubrands_store`, id `main`) — see `supabase/schema.sql` and
`lib/supabase.js`. The local `data/db.json` file is kept as an offline
cache/fallback and is used only when no Supabase env is configured.
Migrate an existing file with `node tools/migrate-json-to-supabase.js`.

> ⚠️ Without Supabase env, the JSON store is a file. On hosts with an
> ephemeral disk, set `BLUBRANDS_DATA_DIR` to a persistent volume or back up
> `data/db.json` regularly, otherwise accounts reset on redeploy.

The LIX backend (`lix-app/backend/`) uses its own SQLite database
(`lix-app/backend/data/lix.sqlite`), also auto-created on first start.

## Downloads served by the site

- **CODEXIS app** — `codexis-download.html` and the in-site buttons serve
  `dist/CODEXIS-Blubrands-AI-Setup-1.0.11.exe` (installer) and
  `dist/CODEXIS-Blubrands-AI-Portable-1.0.11.exe` (portable).
- **Full website (.zip)** — `GET /website.zip` generates a fresh zip of the
  whole deployable site on the fly (forward-slash paths; `.env`, secrets,
  `node_modules` and logs excluded), so the "Download full website (.zip)"
  button works on every deploy.

## Rebuild CODEXIS desktop (Windows)

```bash
npm install                 # dev only: electron + electron-builder
npm run dist                # → dist/CODEXIS-Blubrands-AI-Setup-<version>.exe + Portable
npm run desktop             # run the app unpacked for testing
```

The Electron app hosts the same `server.js` backend on port 3010 inside the
app (data stored under the OS user-data folder, `data/db.json` copied on
first run). It loads `index.html?desktop=1` — the full AI Studio — and, if
the page cannot load, shows a readable error page instead of a blank window.

## Security notes

- Never add a real `.env` (Paynow key, AI key) to a zip or repo — the old
  `website.zip` accidentally contained a live Paynow key; rotate that key.
- No API keys are embedded in `index.html`, `codexis-desktop.js` or the LIX
  app anymore; keys live only in the server environment.

## One backend, one database (website + desktop + mobile)

`server.js` at the repo root is the single canonical backend for all
three clients. It serves the website, the CODEXIS desktop app, and the
LIX/SixMinds mobile app from one database (Supabase Postgres, with
`data/db.json` as local cache/fallback):

- **Same accounts/plans/payments everywhere.** One catalog
  (Free / Starter $4.99 / Pro $9.99 / Premium $19.99), one Paynow method
  set (EcoCash, OneMoney, InnBucks, Card, Zimswitch), one usage ledger.
  A plan bought in the mobile app is active on desktop, and vice versa.
- **Synced chats.** Signed-in conversations sync to
  `/api/conversations` (desktop records are mirrored to the mobile
  message shape on push and translated back on pull), plus notebooks,
  scheduled tasks, preferences, storage and avatar.
- **Desktop behaviour.** On launch CODEXIS probes, in order:
  `$CODEXIS_SERVER_URL`, `http://127.0.0.1:3001` (a local `node server.js`),
  then the hosted canonical server
  (`https://bluebrands-vercel-fixed.vercel.app`). Any of them is the same
  Supabase-backed database. Only if none answer does it start the embedded
  fallback on port 3010 (local file store, works offline): unpackaged runs
  use the repo `data/` folder, packaged installs use the OS user-data
  folder seeded from `data/seed.json`.
- **Mobile behaviour.** The app auto-discovers port 3001 on the Wi-Fi
  (Expo dev host / subnet scan); when no local server answers it falls back
  to the hosted canonical server above — same database either way. Force
  an address with `EXPO_PUBLIC_API_URL` (see `lix-app/.env.example`).
- **Retired:** `lix-app/backend` (Express + SQLite) is deprecated — do
  not run it. Its accounts, conversations, artifacts and curricula were
  merged into `data/db.json` by `tools/migrate-lix-to-canonical.js`
  (one-time, backs up first). Passwords migrated from bcrypt are
  verified with the vendored pure-JS `lib/bcryptjs`, so plain
  `node server.js` still needs no `npm install`.

Run it: `node server.js` → http://localhost:3001 (health at `/health`).
