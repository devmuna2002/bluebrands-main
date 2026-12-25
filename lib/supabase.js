'use strict';
/* ============================================================
   Supabase client for the Blubrands canonical backend (server.js).

   Storage model: ONE row (id='main') in public.blubrands_store whose
   `data` JSONB column holds the entire backend store — the exact same
   document server.js persists to data/db.json (users, sessions, usage,
   payments, conversations, notebooks, scheduled tasks, preferences,
   library, artifacts, connectors, token spend). See supabase/schema.sql.

   Transports (first available wins):
   1. Direct Postgres via the OPTIONAL `pg` driver (npm dependency,
      required lazily — absent module just means "use REST"). This is
      the primary path whenever POSTGRES_PASSWORD + pooler host are set:
      a full-store upsert is ~14 MB, which exceeds PostgREST's server-side
      statement timeout, while the same upsert over pg takes seconds.
      Uses the SESSION pooler (port 5432) when components are given.
   2. PostgREST (HTTPS + built-in fetch, zero dependencies) — works with
      only SUPABASE_URL + a key, and is the fallback in the packaged
      desktop build (which bundles no node_modules).

   Config (first non-empty, non-placeholder wins):
     URL:  SUPABASE_URL                       -> NEXT_PUBLIC_SUPABASE_URL
     Key:  SUPABASE_SECRET_KEY                -> SUPABASE_SERVICE_ROLE_KEY
           -> SUPABASE_PUBLISHABLE_KEY        -> SUPABASE_ANON_KEY
           -> NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
           -> NEXT_PUBLIC_SUPABASE_ANON_KEY
     PG:   POSTGRES_PASSWORD + POSTGRES_POOLER_HOST/SUPABASE_PROJECT_REF,
           else POSTGRES_URL_NON_POOLING, else POSTGRES_URL.
   Secret/service-role keys bypass RLS server-side; publishable/anon
   keys rely on the policies in supabase/schema.sql. When nothing is
   configured, isConfigured() is false and server.js keeps using the
   local JSON file exactly as before.
   ============================================================ */

const TABLE = 'blubrands_store';
const ROW_ID = 'main';

function clean(v) {
    const s = String(v == null ? '' : v).trim().replace(/^['"]|['"]$/g, '');
    return (!s || /replace_with|your[-_.]|placeholder|CHANGE_ME/i.test(s)) ? '' : s;
}

function pickKey() {
    const ordered = [
        ['SUPABASE_SECRET_KEY', 'secret'],
        ['SUPABASE_SERVICE_ROLE_KEY', 'secret'],
        ['SUPABASE_PUBLISHABLE_KEY', 'publishable'],
        ['SUPABASE_ANON_KEY', 'publishable'],
        ['NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'publishable'],
        ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'publishable']
    ];
    for (const [name, kind] of ordered) {
        const key = clean(process.env[name]);
        if (key) return { key, kind, source: name };
    }
    return { key: '', kind: '', source: '' };
}

function projectRefOf(url) {
    let ref = clean(process.env.SUPABASE_PROJECT_REF);
    if (!ref && url) {
        try { ref = new URL(url).hostname.split('.')[0] || ''; } catch (e) { ref = ''; }
    }
    return ref;
}

function config() {
    const url = clean(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL).replace(/\/+$/, '');
    const { key, kind, source } = pickKey();
    const projectRef = projectRefOf(url);
    return { url, key, keyKind: kind, keySource: source, projectRef, configured: !!(url && key) || !!pgConnectionString() };
}

/* ---------- direct Postgres (optional `pg` driver) ---------- */
let pgModule = null, pgTried = false, pgClientPromise = null;
function loadPgModule() {
    if (!pgTried) {
        pgTried = true;
        try { pgModule = require('pg'); } catch (e) { pgModule = null; }
    }
    return pgModule;
}

function pgConnectionString() {
    const password = clean(process.env.POSTGRES_PASSWORD);
    const ref = projectRefOf(clean(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL));
    const poolerHost = clean(process.env.POSTGRES_POOLER_HOST);
    if (password && poolerHost && ref) {
        // Session pooler (5432): supports prepared statements + long upserts.
        const user = 'postgres.' + ref;
        return 'postgresql://' + encodeURIComponent(user) + ':' + encodeURIComponent(password)
            + '@' + poolerHost + ':5432/postgres';
    }
    // Pooler URL (6543) BEFORE the direct URL: db.<ref>.supabase.co is
    // IPv6-only, which serverless egress may not reach; the pooler is IPv4.
    // Strip Prisma-only params (pg would send them as startup GUCs -> error).
    // Force the SESSION pooler port (5432): node-postgres `query()` with
    // parameters hangs against the 6543 transaction pooler (verified
    // locally) — same host/user, session mode works for long upserts.
    for (const raw of [clean(process.env.POSTGRES_URL), clean(process.env.POSTGRES_PRISMA_URL), clean(process.env.POSTGRES_URL_NON_POOLING)]) {
        if (!raw) continue;
        try {
            const u = new URL(raw);
            u.searchParams.delete('pgbouncer');
            u.searchParams.delete('connection_limit');
            if (u.hostname.indexOf('.pooler.supabase.com') > -1) u.port = '5432';
            return u.toString();
        } catch (e) { return raw; }
    }
    return '';
}

function pgAvailable() {
    return !!pgConnectionString() && !!loadPgModule();
}

async function pgClient() {
    const pg = loadPgModule();
    if (!pg || !pgConnectionString()) return null;
    if (!pgClientPromise) {
        pgClientPromise = (async () => {
            const client = new pg.Client({
                connectionString: pgConnectionString(),
                keepAlive: true,
                connectionTimeoutMillis: 15000,
                query_timeout: 120000,
                statement_timeout: 120000
            });
            client.on('error', () => { pgClientPromise = null; });
            await client.connect();
            try { await client.query("SET statement_timeout = '120s'"); } catch (e) { /* role default still applies */ }
            return client;
        })().catch(e => { pgClientPromise = null; throw e; });
    }
    return pgClientPromise;
}

async function pgLoadStore() {
    const client = await pgClient();
    if (!client) return null;
    const r = await client.query('SELECT data, updated_at FROM public.' + TABLE + ' WHERE id = $1 LIMIT 1', [ROW_ID]);
    if (!r.rows.length) return null;
    const row = r.rows[0];
    return { data: typeof row.data === 'string' ? JSON.parse(row.data) : row.data, updated_at: row.updated_at };
}

async function pgSaveStore(data) {
    const client = await pgClient();
    if (!client) throw new Error('pg driver / POSTGRES_* connection not available.');
    await client.query(
        'INSERT INTO public.' + TABLE + ' (id, data, updated_at) VALUES ($1, $2::jsonb, now()) '
        + 'ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
        [ROW_ID, JSON.stringify(data)]
    );
    return { savedAt: new Date().toISOString() };
}

/* ---------- PostgREST (HTTPS, zero dependencies) ---------- */
function restHeaders(cfg, extra) {
    return Object.assign({ apikey: cfg.key, Authorization: 'Bearer ' + cfg.key }, extra || {});
}

async function restRequest(cfg, pathAndQuery, init) {
    const res = await fetch(cfg.url + pathAndQuery, Object.assign({}, init, {
        headers: restHeaders(cfg, init && init.headers),
        signal: AbortSignal.timeout(120000)
    }));
    const text = await res.text().catch(() => '');
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch (e) { body = null; }
    if (!res.ok) {
        const msg = (body && (body.message || body.error_description || body.hint)) || ('HTTP ' + res.status);
        const err = new Error('Supabase ' + ((init && init.method) || 'GET') + ' ' + pathAndQuery.split('?')[0] + ' failed: ' + msg);
        err.status = res.status;
        err.code = body && body.code;
        err.body = body;
        throw err;
    }
    return body;
}

function restConfigured(cfg) {
    return !!(cfg.url && cfg.key);
}

async function restTestConnection(cfg) {
    const rows = await restRequest(cfg, '/rest/v1/' + TABLE + '?select=id&id=eq.' + ROW_ID + '&limit=1');
    return { ok: true, transport: 'rest', rowFound: !!(rows && rows.length) };
}

async function restLoadStore(cfg) {
    const rows = await restRequest(cfg, '/rest/v1/' + TABLE + '?select=data,updated_at&id=eq.' + ROW_ID + '&limit=1');
    if (!rows || !rows.length) return null;
    return rows[0];
}

async function restSaveStore(cfg, data) {
    await restRequest(cfg, '/rest/v1/' + TABLE + '?on_conflict=id', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify([{ id: ROW_ID, data, updated_at: new Date().toISOString() }])
    });
    return { savedAt: new Date().toISOString() };
}

/* ---------- public API (used by server.js + tools/) ---------- */
function isConfigured() {
    return config().configured;
}

function transport() {
    return pgAvailable() ? 'pg' : 'rest';
}

/* Probe the store table. Returns { ok, tableMissing, transport, ... } instead of throwing. */
async function testConnection() {
    const cfg = config();
    if (!cfg.configured) return { ok: false, configured: false, reason: 'SUPABASE_URL / key / POSTGRES_* not set' };
    const base = { configured: true, projectRef: cfg.projectRef, keyKind: cfg.keyKind, keySource: cfg.keySource, transport: transport() };
    try {
        if (pgAvailable()) {
            const row = await pgLoadStore();
            return Object.assign(base, { ok: true, rowFound: !!row });
        }
        if (!restConfigured(cfg)) return Object.assign(base, { ok: false, error: 'pg driver unavailable and SUPABASE_URL/key not set' });
        return Object.assign(base, await restTestConnection(cfg));
    } catch (e) {
        const missing = /blubrands_store|does not exist|PGRST205/i.test(e.message || '');
        return Object.assign(base, { ok: false, status: e.status || 0, code: e.code || null, tableMissing: missing, error: e.message });
    }
}

/* Load the store row. Returns { data, updated_at } or null when no row exists yet. */
async function loadStore() {
    const cfg = config();
    if (pgAvailable()) {
        try {
            const row = await pgLoadStore();
            if (row) return row;
        } catch (e) { /* fall through to REST; the error is surfaced by save/test paths */ }
    }
    if (!restConfigured(cfg)) return null;
    return restLoadStore(cfg);
}

/* On Vercel, keep the invocation alive until a post-response save lands
   (@vercel/functions waitUntil). No-op elsewhere / when dep is absent. */
let waitUntilFn = null, waitUntilTried = false;
function registerWaitUntil(promise) {
    if (!process.env.VERCEL) return promise;
    if (!waitUntilTried) {
        waitUntilTried = true;
        try { waitUntilFn = require('@vercel/functions').waitUntil; } catch (e) { waitUntilFn = null; }
    }
    if (waitUntilFn) { try { waitUntilFn(promise); } catch (e) {} }
    return promise;
}

/* Upsert the store row. Prefers direct Postgres; falls back to PostgREST. */
async function saveStore(data) {
    const cfg = config();
    if (pgAvailable()) {
        try { return await registerWaitUntil(pgSaveStore(data)); }
        catch (e) {
            pgClientPromise = null;
            if (!restConfigured(cfg)) throw e;
            console.error('[supabase] pg save failed, retrying via PostgREST:', e.message);
        }
    }
    if (!restConfigured(cfg)) throw new Error('Supabase is not configured (SUPABASE_URL/key or POSTGRES_* missing, pg driver unavailable).');
    return registerWaitUntil(restSaveStore(cfg, data));
}

module.exports = {
    TABLE, ROW_ID,
    config, isConfigured, transport, pgAvailable,
    testConnection, loadStore, saveStore
};
