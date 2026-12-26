'use strict';
/* ============================================================
   Blubrands / SixMinds — ONE canonical backend for website,
   CODEXIS desktop app, and the LIX/SixMinds mobile app.
   • Static hosting (index.html, services.html, assets, downloads)
   • Accounts (register / login / logout) — X-Auth-Token sessions,
     scrypt passwords + bcrypt for accounts migrated from the old
     LIX SQLite database (see tools/migrate-lix-to-canonical.js)
   • Single database — Supabase Postgres (public.blubrands_store,
     one JSONB row, via lib/supabase.js) when SUPABASE_URL + a key are
     configured, with the JSON file (data/db.json, or
     BLUBRANDS_DATA_DIR) kept as local cache/fallback:
     users, sessions, usage, payments (Paynow), conversations,
     notebooks, scheduled tasks, preferences, library, artifacts,
     knowledge/feedback, connectors, token spend. The desktop app
     connects to this same server (shared 3001) whenever it is
     running; the mobile app auto-discovers it on the Wi-Fi.
   • AI proxy: GPT-6 Luna forced server-side (OPENAI_*), Pollinations
     fallback with server-side key pool, budget guard + kill-switch.
   • Paynow (Zimbabwe): one catalog + one method set for every
     client — EcoCash / OneMoney / InnBucks / Card / Zimswitch.
   Run:  node server.js   ->  http://localhost:3001
   The old Express backend in lix-app/backend is RETIRED — do not
   run it (it has a separate database). This file is the backend.
   ============================================================ */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* Zero-dependency .env loading: use dotenv when installed, otherwise parse
   .env by hand. The deployed zip must run with plain `node server.js`
   (no `npm install`, no node_modules — e.g. inside the Electron asar),
   so a missing dotenv module must never crash startup. Existing
   environment variables (set by the host / Electron main) always win. */
try { require('dotenv').config(); } catch (e) {
    try {
        fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach(line => {
            const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?$/);
            if (!m) return;
            const v = (m[2] || '').trim().replace(/^['"]|['"]$/g, '');
            if (!(m[1] in process.env)) process.env[m[1]] = v;
        });
    } catch (e2) { /* no .env file — host environment is enough */ }
}

/* ---------- crash guards: never die silently ---------- */
process.on('uncaughtException', (e) => console.error('[fatal] uncaught:', e && e.stack || e));
process.on('unhandledRejection', (e) => console.error('[fatal] rejection:', e && e.stack || e));

const PORT = Number(process.env.PORT) || 3001;
const ROOT = __dirname;
const DATA_DIR = process.env.BLUBRANDS_DATA_DIR ? path.resolve(process.env.BLUBRANDS_DATA_DIR) : path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SESSION_DAYS = 30;

/* ---------- plan definitions — ONE catalog shared by website, desktop
   and mobile (same limits, same prices, same Paynow methods everywhere) ---------- */
const PLAN_LIMITS = {
    free:     { chat: 20,  image: 3,   video: 0,  monthlyInputTokens: 300000,   monthlyOutputTokens: 60000,
                maxOutputTokensPerRequest: 1024 },
    starter:  { chat: 60,  image: 10,  video: 1,  monthlyInputTokens: 2000000,  monthlyOutputTokens: 500000,
                maxOutputTokensPerRequest: 2048 },
    pro:      { chat: 250, image: 50,  video: 10, monthlyInputTokens: 8000000,  monthlyOutputTokens: 2000000,
                maxOutputTokensPerRequest: 4096 },
    premium:  { chat: 600, image: 150, video: 40, monthlyInputTokens: 20000000, monthlyOutputTokens: 5000000,
                maxOutputTokensPerRequest: 8192 }
};
const PLAN_LABELS = { free: 'Free', starter: 'Starter', pro: 'Pro', premium: 'Premium' };
/* Legacy names from older builds map onto the canonical tiers. */
const PLAN_ALIASES = { paid: 'premium', creator: 'pro', studio: 'premium' };
const PLAN_RANK = { free: 0, starter: 1, pro: 2, premium: 3 };
const PLAN_CATALOG = [
    { id: 'free', name: 'Free', priceUsd: 0, annualPriceUsd: 0, period: 'forever', badge: 'Free',
      features: ['20 standard messages / day', 'Basic Blubrands AI access', '300K in / 60K out tokens per month', 'Limited file analysis'] },
    { id: 'starter', name: 'Starter', priceUsd: 4.99, annualPriceUsd: 49.90, period: 'month', badge: 'Entry',
      features: ['60 messages + 10 images / day', '2M input / 500K output tokens per month', 'Coding and debugging', 'File and document analysis', 'Usage dashboard'] },
    { id: 'pro', name: 'Pro', priceUsd: 9.99, annualPriceUsd: 99.90, period: 'month', badge: 'Recommended',
      features: ['250 messages + 50 images / day', '8M input / 2M output tokens per month', 'Advanced coding workflows', 'Larger file-analysis allowance', 'Connected integrations'] },
    { id: 'premium', name: 'Premium', priceUsd: 19.99, annualPriceUsd: 199.90, period: 'month', badge: 'Power Users',
      features: ['600 messages + 150 images / day', '20M input / 5M output tokens per month', 'Advanced project workflows', 'Expanded creative credits', 'Priority support'] }
];
const MOBILE_MONEY_METHODS = ['ecocash', 'onemoney', 'innbucks'];
const WEB_METHODS = ['card', 'zimswitch'];
const PAYMENT_METHODS = [...MOBILE_MONEY_METHODS, ...WEB_METHODS];
const PAID_TERM_MS = 30 * 864e5;
const PAYNOW = {
    id: (process.env.PAYNOW_INTEGRATION_ID || '').trim(),
    key: (process.env.PAYNOW_INTEGRATION_KEY || '').trim(),
    endpoint: process.env.PAYNOW_ENDPOINT || 'https://www.paynow.co.zw/Interface/InitiateTransaction',
    returnUrl: process.env.PAYNOW_RETURN_URL || `http://localhost:${PORT}/api/payments/paynow/return`,
    resultUrl: process.env.PAYNOW_RESULT_URL || `http://localhost:${PORT}/api/payments/paynow/webhook`,
    statusUrl: process.env.PAYNOW_STATUS_URL || '',
    authEmail: (process.env.PAYNOW_AUTH_EMAIL || '').trim()
};
const paynowReady = () => !!PAYNOW.id && !!PAYNOW.key && !/^your_/i.test(PAYNOW.id) && !/^your_/i.test(PAYNOW.key);
/* Paynow API base (override only for sandbox/self-hosted testing via PAYNOW_BASE_URL). */
const PAYNOW_BASE = String(process.env.PAYNOW_BASE_URL || 'https://www.paynow.co.zw').replace(/\/+$/, '');

/* ---------- upstream AI providers (transparent proxy targets) ---------- */
const TARGETS = {
    gen: 'https://gen.pollinations.ai',
    text: 'https://text.pollinations.ai',
    image: 'https://image.pollinations.ai'
};

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon',
    '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
    '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
    '.pdf': 'application/pdf', '.exe': 'application/x-msdos-program', '.zip': 'application/zip'
};

/* ================= tiny JSON store (local file cache + optional Supabase) =================
   When SUPABASE_URL + a Supabase key are configured (see lib/supabase.js),
   the same store document is loaded from / saved to Supabase Postgres
   (public.blubrands_store, row id='main') — that is what makes accounts
   survive redeploys on Vercel, where the local file lives in ephemeral
   /tmp. The local JSON file is still written on every save as an offline
   cache/fallback, and is the ONLY store when Supabase is not configured.
   Awaited once via ensureSupabaseReady() (first request) before any API
   route runs, so a cold start never serves stale file data over Supabase. */
let supabase = null;
try { supabase = require('./lib/supabase'); } catch (e) { supabase = null; }
const SUPABASE_ON = !!(supabase && supabase.isConfigured());
const supabaseState = {
    mode: SUPABASE_ON ? 'supabase' : 'file',
    ready: !SUPABASE_ON,
    lastSyncAt: null,
    lastError: null,
    lastPayload: null,
    projectRef: SUPABASE_ON ? (supabase.config().projectRef || null) : null,
    keyKind: SUPABASE_ON ? (supabase.config().keyKind || null) : null
};
let db = { users: {}, sessions: {}, usage: {}, payments: [], meta: {}, conversations: {}, notebooks: {}, scheduled: {}, preferences: {}, library: {}, userTokens: {}, knowledge: [], feedback: [], connectors: {}, artifacts: {}, eduCountries: [], eduTopics: [], evalTasks: [] };
try { Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) {}
const sha256hex = s => crypto.createHash('sha256').update(String(s)).digest('hex');
/* Idempotent store heal/defaults — runs for the file store at boot and
   again after a Supabase load replaces `db`. One-time heal for databases
   written by the pre-unification server: old root 'starter' meant FREE
   and 'paid' meant top tier; old session tokens were stored raw.
   Canonical DBs (tools/migrate-lix-to-canonical.js) already carry the
   flags and skip this. */
function healDb() {
    db.meta = db.meta || {};
    for (const k of ['users', 'sessions', 'usage', 'conversations', 'notebooks', 'scheduled', 'preferences', 'library', 'userTokens', 'connectors', 'artifacts']) if (!db[k] || typeof db[k] !== 'object') db[k] = {};
    for (const k of ['payments', 'knowledge', 'feedback', 'eduCountries', 'eduTopics', 'evalTasks']) if (!Array.isArray(db[k])) db[k] = [];
    if (!db.meta.canonicalPlansV1) {
        for (const u of Object.values(db.users)) {
            if (u.plan === 'starter') u.plan = 'free';
            else if (u.plan === 'paid') u.plan = 'premium';
            else if (u.plan === 'creator') u.plan = 'pro';
            else if (u.plan === 'studio') u.plan = 'premium';
        }
        db.meta.canonicalPlansV1 = Date.now();
    }
    if (!db.meta.sessionsHashed) {
        const hashed = {};
        for (const [tok, s] of Object.entries(db.sessions)) hashed[/^[0-9a-f]{64}$/i.test(tok) ? tok : sha256hex(tok)] = s;
        db.sessions = hashed;
        db.meta.sessionsHashed = true;
    }
    db.meta.killSwitch = db.meta.killSwitch === true;
}
healDb();
setTimeout(() => { try { saveDb(); } catch (e) {} }, 0); // persist heal on next tick (saveTimer is live by then)

let saveTimer = null;
function saveDb() {
    sbDirty = true; // mark synchronously: a serverless freeze must not strand the flag (flushSupabasePush checks it)
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        try {
            fs.mkdirSync(DATA_DIR, { recursive: true });
            fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 1));
            fs.renameSync(DB_FILE + '.tmp', DB_FILE);
        } catch (e) { console.error('[db] save failed:', e.message); }
        queueSupabasePush();
    }, 200);
}

/* ---------- Supabase sync (debounced, coalesced, fire-and-forget) ---------- */
function localStoreHasData() {
    return !!(Object.keys(db.users || {}).length || (db.payments || []).length
        || Object.keys(db.conversations || {}).length || Object.keys(db.sessions || {}).length);
}
function remoteStoreHasData(data) {
    return !!(data && (Object.keys(data.users || {}).length || (data.payments || []).length
        || Object.keys(data.conversations || {}).length || Object.keys(data.sessions || {}).length));
}
function replaceDbWith(data) {
    for (const k of Object.keys(db)) delete db[k];
    Object.assign(db, data);
    healDb();
}
async function pushStoreToSupabase(force) {
    if (!SUPABASE_ON || sbInFlight) { if (sbInFlight) sbDirty = true; return false; }
    let payload;
    try { payload = JSON.stringify(db); } catch (e) { return false; }
    if (!force && payload === supabaseState.lastPayload) { sbDirty = false; return true; }
    sbInFlight = true;
    try {
        await supabase.saveStore(db);
        supabaseState.lastPayload = payload;
        supabaseState.lastSyncAt = new Date().toISOString();
        supabaseState.lastError = null;
        supabaseState.mode = 'supabase';
        console.log('[supabase] store synced (' + payload.length + ' bytes)');
        return true;
    } catch (e) {
        supabaseState.lastError = e.message;
        supabaseState.mode = 'file-fallback';
        console.error('[supabase] save failed (local file cache still updated):', e.message);
        return false;
    } finally {
        sbInFlight = false;
        if (sbDirty) { sbDirty = false; queueSupabasePush(); }
    }
}
let sbTimer = null, sbInFlight = false, sbDirty = false;
function queueSupabasePush() {
    if (!SUPABASE_ON || !supabaseState.ready) return;
    sbDirty = true;
    clearTimeout(sbTimer);
    sbTimer = setTimeout(() => { pushStoreToSupabase(false).catch(() => {}); }, 1200);
}
/* Serverless (Vercel) instances freeze once the response is sent, which
   would strand the debounced push above. The api/[...path].js wrapper
   awaits this before returning, keeping the invocation alive until the
   store is actually saved. No-op locally (process stays up anyway).
   Safe to call on every request: exits immediately when nothing changed. */
async function flushSupabasePush() {
    if (!SUPABASE_ON || !supabaseState.ready) return false;
    clearTimeout(sbTimer);
    for (let i = 0; i < 10; i++) {
        if (sbInFlight) { await new Promise(r => setTimeout(r, 50)); continue; }
        if (!sbDirty) return true; // nothing changed since last push (payload compare inside is the second guard)
        sbDirty = false;
        const ok = await pushStoreToSupabase(false);
        if (!sbDirty) return ok;
    }
    return !sbDirty;
}
let supabaseReadyPromise = null;
function ensureSupabaseReady() {
    if (!SUPABASE_ON) return Promise.resolve(false);
    if (!supabaseReadyPromise) {
        supabaseReadyPromise = (async () => {
            try {
                const remote = await supabase.loadStore();
                const remoteData = remote && remote.data && typeof remote.data === 'object' ? remote.data : null;
                if (remoteStoreHasData(remoteData)) {
                    replaceDbWith(remoteData);
                    supabaseState.lastPayload = JSON.stringify(db);
                    supabaseState.mode = 'supabase';
                    console.log('[supabase] connected — loaded store from Supabase (project ' + supabaseState.projectRef + ')');
                    saveDb(); // refresh the local file cache (re-upload skipped: payload unchanged)
                } else if (localStoreHasData()) {
                    console.log('[supabase] connected — migrating local store to Supabase');
                    await pushStoreToSupabase(true);
                } else {
                    supabaseState.mode = 'supabase';
                    console.log('[supabase] connected — empty store, starting fresh');
                }
            } catch (e) {
                supabaseState.lastError = e.message;
                supabaseState.mode = 'file-fallback';
                console.error('[supabase] load failed — using local file store:', e.message);
            } finally {
                supabaseState.ready = true;
            }
            return supabaseState.ready;
        })();
    }
    return supabaseReadyPromise;
}

// keep only the last 7 days of usage counters
(function pruneUsage() {
    const keys = Object.keys(db.usage).sort();
    keys.slice(0, Math.max(0, keys.length - 7)).forEach(k => delete db.usage[k]);
})();

function today() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function usageOf(userId, kind) {
    const day = db.usage[today()];
    return day && day[userId] ? (day[userId][kind] || 0) : 0;
}
function bumpUsage(userId, kind) {
    const day = today();
    if (!db.usage[day]) db.usage[day] = {};
    if (!db.usage[day][userId]) db.usage[day][userId] = { chat: 0, image: 0, video: 0 };
    db.usage[day][userId][kind] = (db.usage[day][userId][kind] || 0) + 1;
    saveDb();
}
function planOf(user) {
    if (!user) return 'free';
    let p = PLAN_ALIASES[user.plan] || user.plan;
    if (!PLAN_LIMITS[p]) p = 'free';
    const exp = Number(user.paidUntil) || (user.planExpiresAt ? Date.parse(user.planExpiresAt) : 0);
    if (p !== 'free' && exp && exp <= Date.now()) return 'free';
    return p;
}
function planExpiryMs(user) {
    const plan = planOf(user);
    if (plan === 'free') return null;
    const exp = Number(user.paidUntil) || (user.planExpiresAt ? Date.parse(user.planExpiresAt) : 0);
    return exp || null;
}
function userMonthTokens(email, monthKey) {
    const m = monthKey || today().slice(0, 7);
    const rec = (db.userTokens && db.userTokens[email] && db.userTokens[email][m]) || {};
    return {
        inputTokens: Number(rec.inputTokens) || 0,
        cachedInputTokens: Number(rec.cachedInputTokens) || 0,
        outputTokens: Number(rec.outputTokens) || 0,
        costUsd: Number(rec.costUsd) || 0
    };
}
function usageSnapshot(user) {
    const plan = planOf(user);
    const limits = PLAN_LIMITS[plan];
    const used = { chat: usageOf(user.id, 'chat'), image: usageOf(user.id, 'image'), video: usageOf(user.id, 'video') };
    const pctOf = (u, l) => (l > 0 ? Math.min(100, Math.round((u / l) * 100)) : 100);
    const exp = planExpiryMs(user);
    return {
        plan,
        planLabel: PLAN_LABELS[plan],
        planExpiresAt: exp ? new Date(exp).toISOString() : null,
        paidUntil: exp,
        date: today(),
        used,
        limits: Object.assign({}, limits),
        percent: { chat: pctOf(used.chat, limits.chat), image: pctOf(used.image, limits.image), video: pctOf(used.video, limits.video) },
        remainingPercent: {
            chat: Math.max(0, 100 - pctOf(used.chat, limits.chat)),
            image: Math.max(0, 100 - pctOf(used.image, limits.image)),
            video: Math.max(0, 100 - pctOf(used.video, limits.video))
        },
        monthlyTokens: userMonthTokens(user.email),
        monthlyLimits: { inputTokens: limits.monthlyInputTokens, outputTokens: limits.monthlyOutputTokens, maxOutputTokensPerRequest: limits.maxOutputTokensPerRequest }
    };
}

/* ================= auth ================= */
function hashPassword(pass, salt) {
    return crypto.scryptSync(String(pass), salt, 64).toString('hex');
}
function createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    db.sessions[sha256hex(token)] = { userId, exp: Date.now() + SESSION_DAYS * 864e5 };
    // opportunistic cleanup of expired sessions
    for (const t of Object.keys(db.sessions)) {
        if (db.sessions[t].exp < Date.now()) delete db.sessions[t];
    }
    saveDb();
    return token;
}
// NOTE: only the X-Auth-Token header identifies a Blubrands account.
// Authorization stays free for upstream provider keys on the AI proxy.
function getUser(req) {
    const tok = req.headers['x-auth-token'];
    if (!tok) return null;
    const s = db.sessions[sha256hex(tok)] || db.sessions[tok];
    if (!s || s.exp < Date.now()) return null;
    return db.users[s.userId] || null;
}
/* Passwords: new accounts use scrypt; accounts migrated from the old LIX
   SQLite database carry bcrypt hashes (pure-JS lib/bcryptjs, vendored so
   plain `node server.js` keeps working with no npm install). */
let bcryptLib = null;
try { bcryptLib = require('./lib/bcryptjs'); } catch (e) { try { bcryptLib = require('bcryptjs'); } catch (e2) { bcryptLib = null; } }
function verifyPassword(user, pass) {
    if (!user) return false;
    if (user.hashKind === 'bcrypt') {
        if (!bcryptLib) return 'unavailable';
        try { return !!bcryptLib.compareSync(String(pass), String(user.hash || '')); } catch (e) { return false; }
    }
    if (!user.salt || !user.hash) return false;
    const given = Buffer.from(hashPassword(pass, user.salt), 'hex');
    const stored = Buffer.from(user.hash, 'hex');
    return given.length === stored.length && crypto.timingSafeEqual(given, stored);
}
const ADMIN_EMAILS = new Set(String(process.env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
const isAdminFor = (u) => !!u && ADMIN_EMAILS.has(String(u.email || '').toLowerCase());
/* Shareable customer id — BB-XXXX-XXXX-XXXX-XXXX derived from the account id,
   shown in the Account modal so users can quote it for support / referrals */
function customerIdOf(uid) {
    const hex = String(uid || '').replace(/^u_/, '').toUpperCase().padEnd(16, '0').slice(0, 16);
    return 'BB-' + hex.slice(0, 4) + '-' + hex.slice(4, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16);
}
function publicUser(u) {
    const plan = planOf(u);
    const exp = planExpiryMs(u);
    return {
        id: u.id, customerId: customerIdOf(u.id), email: u.email, name: u.name, plan,
        planExpiresAt: exp ? new Date(exp).toISOString() : null,
        paidUntil: exp,
        avatarData: u.avatarData || null,
        createdAt: u.createdAt,
        isAdmin: isAdminFor(u)
    };
}

/* ================= helpers ================= */
function json(res, code, obj, extraHeaders) {
    const body = JSON.stringify(obj);
    res.writeHead(code, Object.assign({
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    }, extraHeaders || {}));
    res.end(body);
}
function readBody(req, limit) {
    limit = limit || 8 * 1024 * 1024;
    return new Promise((resolve, reject) => {
        const chunks = []; let size = 0;
        req.on('data', c => {
            size += c.length;
            if (size > limit) { reject(new Error('Payload too large')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}
function parseJson(buf) {
    try { return JSON.parse(buf.toString('utf8') || '{}'); } catch (e) { return {}; }
}
const isEmail = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(e || ''));

/* Which daily counter an AI request belongs to (null = not counted) */
function classify(target, p) {
    if (p.indexOf('/v1/chat/completions') > -1) return 'chat';
    if (p.indexOf('/image/') === 0) return 'image';
    if (p.indexOf('/v1/images/') === 0) return 'image';   // OpenAI-compatible generations + edits
    if (p.indexOf('/video/') === 0) return 'video';
    if (p.indexOf('/v1/models') > -1) return null; // read-only discovery, no generation
    if (target === 'text') return 'chat';
    if (target === 'image') return 'image';
    // Fail closed: unknown generation routes are still authenticated and quota-counted.
    if (target === 'gen') return 'chat';
    return null;
}

/* ================= AI proxy — SixMinds/LIX protocol (GPT-6 Luna primary) =================
   Imported from lix-app/backend/server.js and adapted to this zero-dependency server:
   • Primary text provider: OpenAI with LUNA_MODEL forced server-side (client model
     choices are never trusted), output tokens capped per plan, streaming usage on.
   • Classic text route (target=text / path=/openai) normalizes to chat completions.
   • GET /image/<prompt> renders via OpenAI Images (key present) with Pollinations fallback.
   • Pollinations remains the fallback everywhere: server-side key pool from
     POLLINATIONS_API_KEY, rotated on upstream 401/402/429 (moved server-side).
   • Guards: AI_KILL_SWITCH and AI_GLOBAL_BUDGET_USD (token spend ledger in db.json,
     Luna pricing input $0.10 / cached $0.01 / output $0.50 per 1M tokens).
   • Quota is reserved before forwarding and refunded on upstream failure (LIX semantics). */
const cleanKey = v => {
    const s = String(v || '').trim();
    return (!s || /replace_with|your[-_]|placeholder/i.test(s)) ? '' : s;
};
const OPENAI_KEY = cleanKey(process.env.OPENAI_API_KEY);
const OPENAI_BASE = String(process.env.OPENAI_BASE_URL || 'https://api.openai.com').replace(/\/+$/, '').replace(/\/v1$/, '');
/* Last upstream attempt outcomes (status codes + model ids only), surfaced
   on /health to debug provider routing without log access. */
const aiProbe = { lunaStatus: null, lunaModel: null, fallbackStatus: null, fallbackModel: null, at: null, p: null, target: null, isChatPath: null, useOpenAIChat: null };
const LUNA_MODEL = process.env.LUNA_MODEL || 'gpt-6-luna';
const OPENAI_IMAGE_MODEL = process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2';
const PRIMARY_AI_PROVIDER = String(process.env.PRIMARY_AI_PROVIDER || (OPENAI_KEY ? 'openai' : 'pollinations')).toLowerCase();
const GLOBAL_BUDGET_USD = Number(process.env.AI_GLOBAL_BUDGET_USD || 5.0);
const AI_KILL_SWITCH = /^(1|true|yes)$/i.test(String(process.env.AI_KILL_SWITCH || 'false'));
const TOKEN_PRICING_PER_M = {
    input: Number(process.env.LUNA_INPUT_PRICE_PER_M || 0.10),
    cachedInput: Number(process.env.LUNA_CACHED_INPUT_PRICE_PER_M || 0.01),
    output: Number(process.env.LUNA_OUTPUT_PRICE_PER_M || 0.50)
};
function polliEnvKeys() {
    return String(process.env.POLLINATIONS_API_KEY || process.env.POLLINATIONS_API_KEYS || '')
        .split(/[\s,;]+/).map(s => s.trim()).filter(Boolean)
        .filter(k => !/replace_with|your[-_]|placeholder/i.test(k));
}
function pollinationsCandidates(req) {
    const keys = polliEnvKeys();
    if (keys.length) return keys.map(k => /^Bearer\s+/i.test(k) ? k : 'Bearer ' + k);
    // Fallback for old clients: a client-sent Authorization header (BYOK) only.
    return (req.headers.authorization && !/server-managed/i.test(req.headers.authorization)) ? [req.headers.authorization] : [null];
}
function maxOutFor(user) {
    const envCap = Number(process.env.LUNA_MAX_OUTPUT_TOKENS || 0);
    if (envCap > 0) return envCap;
    return PLAN_LIMITS[planOf(user)].maxOutputTokensPerRequest;
}
function aiSpend() {
    const m = today().slice(0, 7);
    if (!db.aiSpend || db.aiSpend.month !== m) {
        db.aiSpend = { month: m, usd: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, requests: 0, alerts: [] };
    }
    if (!Array.isArray(db.aiSpend.alerts)) db.aiSpend.alerts = [];
    return db.aiSpend;
}
function recordTokenUsage({ provider, model, inputTokens, cachedInputTokens, outputTokens, userEmail }) {
    const billable = Math.max(0, (inputTokens || 0) - (cachedInputTokens || 0));
    const cost = (billable / 1e6) * TOKEN_PRICING_PER_M.input
        + ((cachedInputTokens || 0) / 1e6) * TOKEN_PRICING_PER_M.cachedInput
        + ((outputTokens || 0) / 1e6) * TOKEN_PRICING_PER_M.output;
    const s = aiSpend();
    s.usd = Number(((s.usd || 0) + cost).toFixed(6));
    s.inputTokens = (s.inputTokens || 0) + (inputTokens || 0);
    s.cachedInputTokens = (s.cachedInputTokens || 0) + (cachedInputTokens || 0);
    s.outputTokens = (s.outputTokens || 0) + (outputTokens || 0);
    s.requests = (s.requests || 0) + 1;
    if (userEmail) {
        const mk = today().slice(0, 7);
        db.userTokens[userEmail] = db.userTokens[userEmail] || {};
        const ut = db.userTokens[userEmail][mk] = db.userTokens[userEmail][mk] || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0 };
        ut.inputTokens += (inputTokens || 0); ut.cachedInputTokens += (cachedInputTokens || 0);
        ut.outputTokens += (outputTokens || 0); ut.costUsd = Number(((ut.costUsd || 0) + cost).toFixed(6));
    }
    if (GLOBAL_BUDGET_USD > 0) {
        const pct = (s.usd / GLOBAL_BUDGET_USD) * 100;
        for (const t of [50, 75, 90, 100]) {
            if (pct >= t && s.alerts.indexOf(t) === -1) {
                s.alerts.push(t);
                console.warn('[Blubrands Budget Alert] Reached ' + t + '% of $' + GLOBAL_BUDGET_USD.toFixed(2) + ' monthly budget ($' + s.usd.toFixed(4) + ' spent).');
            }
        }
    }
    saveDb();
    return cost;
}
function parseUsageFromPayload(raw) {
    if (!raw) return null;
    try {
        const d = JSON.parse(raw);
        const u = d && d.usage;
        if (u) return {
            inputTokens: Number(u.prompt_tokens || u.input_tokens || 0),
            cachedInputTokens: Number((u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || (u.input_tokens_details && u.input_tokens_details.cached_tokens) || 0),
            outputTokens: Number(u.completion_tokens || u.output_tokens || 0)
        };
    } catch (e) { /* streaming SSE — scan below */ }
    const text = String(raw);
    const seg = (text.match(/"usage"\s*:\s*\{([^}]*)\}/g) || []).pop() || '';
    if (!seg) return null;
    const num = re => { const m = seg.match(re); return m ? Number(m[1]) : 0; };
    const cachedAll = [...text.matchAll(/"cached_tokens"\s*:\s*(\d+)/g)];
    return {
        inputTokens: num(/"(?:prompt_tokens|input_tokens)"\s*:\s*(\d+)/),
        cachedInputTokens: cachedAll.length ? Number(cachedAll[cachedAll.length - 1][1]) : 0,
        outputTokens: num(/"(?:completion_tokens|output_tokens)"\s*:\s*(\d+)/)
    };
}
function estimateTokens(text) {
    return Math.max(1, Math.ceil(String(text || '').length / 4));
}
function refundUsage(userId, kind) {
    const day = db.usage[today()];
    if (day && day[userId] && day[userId][kind] > 0) { day[userId][kind]--; saveDb(); }
}
async function fetchOpenAIImage(upstreamPath, signal) {
    const rawPromptPart = upstreamPath.slice('/image/'.length).split('?')[0];
    let prompt = '';
    try { prompt = decodeURIComponent(rawPromptPart || '').trim(); } catch (e) { prompt = rawPromptPart || ''; }
    const qs = new URL(upstreamPath, 'http://localhost').searchParams;
    const fmt = qs.get('format') === 'png' ? 'png' : 'jpeg';
    const w = Number(qs.get('width') || 1024), h = Number(qs.get('height') || 1024);
    const size = h > w ? '1024x1536' : w > h ? '1536x1024' : '1024x1024';
    const tryImage = payload => fetch(OPENAI_BASE + '/v1/images/generations', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + OPENAI_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal
    });
    // Luna first (the platform model everywhere), then the configured
    // image model, then the square gpt-image-2 shape that older
    // OpenAI-compatible endpoints accept. Providers without Luna image
    // support 400/404 the first attempt and we fall through cleanly.
    const imageModels = [...new Set([LUNA_MODEL, OPENAI_IMAGE_MODEL, 'gpt-image-2'])];
    for (let i = 0; i < imageModels.length; i++) {
        const model = imageModels[i];
        const last = i === imageModels.length - 1;
        const payload = last && model === 'gpt-image-2'
            ? { model, prompt, size: '1024x1024' }
            : { model, prompt, size, output_format: fmt };
        let imgRes;
        try { imgRes = await tryImage(payload); }
        catch (e) { console.warn('[luna-image] ' + model + ' unreachable:', e.message); continue; }
        if (!imgRes.ok) {
            const errText = await imgRes.text().catch(() => '');
            console.warn('[luna-image] ' + model + ' HTTP ' + imgRes.status + ':', errText.slice(0, 200));
            continue;
        }
        const data = await imgRes.json().catch(() => null);
        const item = data && data.data && data.data[0];
        if (!item) continue;
        console.log('[luna-image] generated with ' + model);
        const sniffType = (buf, fallback) => (buf && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
            ? 'image/png'
            : (buf && buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg' : fallback);
        const wantType = fmt === 'png' ? 'image/png' : 'image/jpeg';
        if (item.b64_json) { const buf = Buffer.from(item.b64_json, 'base64'); return { data: buf, type: sniffType(buf, wantType), model }; }
        if (item.url) {
            const dl = await fetch(item.url, { signal: AbortSignal.timeout(30000) });
            if (dl.ok) { const buf = Buffer.from(await dl.arrayBuffer()); return { data: buf, type: sniffType(buf, dl.headers.get('content-type') || wantType), model }; }
        }
    }
    return null;
}

async function proxyAi(req, res, url) {
    const target = url.searchParams.get('target') || 'gen';
    // Clients send the upstream path as ?up= (preferred) — Vercel's
    // catch-all injection overwrites any ?path= param with the captured
    // segment (path=ai shadowed ours and broke /api/ai on prod). Legacy
    // ?path= still accepted (local server has no injection). Prefer the
    // first value that decodes to a path containing a slash.
    const pathVals = url.searchParams.getAll('up').concat(url.searchParams.getAll('path'));
    let p = pathVals.find(v => { try { return decodeURIComponent(String(v).replace(/\+/g, ' ')).indexOf('/') > -1; } catch (e) { return false; } }) || pathVals[0] || '/';
    // The Vercel rewrite layer (vercel.json /api/:path* -> /api/__fn?p=...)
    // double-encodes the nested path param (%252Fimage%2Fcat) and/or strips
    // its leading slash (v1/models). Decode until absolute, then restore a
    // missing leading slash. Scheme-bearing values still fail validation.
    for (let i = 0; i < 3 && p.charAt(0) !== '/'; i++) {
        try { const d = decodeURIComponent(p.replace(/\+/g, ' ')); if (d === p) break; p = d; } catch (e) { break; }
    }
    if (p.charAt(0) !== '/' && !/^[a-z][a-z0-9+.-]*:/i.test(p)) p = '/' + p;
    if (!TARGETS[target]) return json(res, 400, { error: 'Unknown AI target.' });
    if (p.charAt(0) !== '/' || p.indexOf('//') === 0 || /^https?:/i.test(p)) {
        return json(res, 400, { error: 'Invalid AI path.' });
    }

    // Node.js default header limit ~8KB — trim if needed
    const MAX_PATH = 6000;
    if (p.length > MAX_PATH) {
        p = p.slice(0, MAX_PATH - 1) + '…';
        console.log('[proxy] trimmed path from', url.searchParams.get('path').length, 'to', p.length, 'chars');
    }

    // LIX route normalization: classic text endpoint is a chat completion.
    if (target === 'text' || p.indexOf('/openai') === 0) p = '/v1/chat/completions';

    const kind = classify(target, p);
    const user = getUser(req);
    let usageHeaders = { 'X-Usage-Plan': user ? planOf(user) : 'signed-out' };
    const isChatPath = p.indexOf('/v1/chat/completions') > -1;
    const useOpenAIChat = isChatPath && req.method === 'POST' && !!OPENAI_KEY;
    aiProbe.p = String(p).slice(0, 140); aiProbe.target = target; aiProbe.isChatPath = isChatPath; aiProbe.useOpenAIChat = useOpenAIChat; aiProbe.at = new Date().toISOString();
    aiProbe.rawUrl = String(req.url || '').slice(0, 220); aiProbe.matchedPath = String((req.headers && req.headers['x-matched-path']) || '').slice(0, 80); aiProbe.pathname = String(url.pathname || '').slice(0, 80);

    if (kind) {
        if (!user) {
            return json(res, 401, { error: 'Sign in to use the AI studio.' }, { 'X-Auth-Required': '1' });
        }
        // LIX requireConfiguredKey + spending guards (before quota reserve)
        const clientAuth = req.headers.authorization && !/server-managed/i.test(req.headers.authorization);
        if (!OPENAI_KEY && !polliEnvKeys().length && !clientAuth) {
            return json(res, 503, { error: kind === 'image'
                ? 'Image generation is not configured yet. Add OPENAI_API_KEY (or POLLINATIONS_API_KEY) to .env and restart the server.'
                : 'AI provider is not configured. Add OPENAI_API_KEY to .env and restart the server.' });
        }
        if (AI_KILL_SWITCH || (db.meta && db.meta.killSwitch === true)) {
            return json(res, 503, { error: 'AI requests are temporarily paused by administrator spending controls.' });
        }
        if (GLOBAL_BUDGET_USD > 0 && aiSpend().usd >= GLOBAL_BUDGET_USD) {
            return json(res, 503, { error: 'Platform monthly AI budget limit reached. Please contact support.' });
        }
        const plan = planOf(user);
        const used = usageOf(user.id, kind);
        const limit = PLAN_LIMITS[plan][kind];
        if (used >= limit) {
            return json(res, 429, {
                error: 'limit',
                plan,
                planLabel: PLAN_LABELS[plan],
                kind,
                used,
                limit,
                resetAt: 'midnight'
            }, { 'X-Usage-Limit': '1', 'X-Usage-Plan': plan });
        }
        { // monthly Luna token allowance (same guard the mobile app was built against)
            const mt = userMonthTokens(user.email); const limM = PLAN_LIMITS[plan];
            if (mt.inputTokens >= limM.monthlyInputTokens || mt.outputTokens >= limM.monthlyOutputTokens) {
                return json(res, 429, { error: 'Monthly token allowance reached. Upgrade your plan or purchase additional credits.', plan, planLabel: PLAN_LABELS[plan], monthlyTokens: mt, monthlyLimits: { inputTokens: limM.monthlyInputTokens, outputTokens: limM.monthlyOutputTokens } }, { 'X-Usage-Limit': '1', 'X-Usage-Plan': plan });
            }
        }
        bumpUsage(user.id, kind); // reserve before forwarding (LIX reserveUsage)
        const now = usageOf(user.id, kind);
        usageHeaders['X-Usage-' + kind.charAt(0).toUpperCase() + kind.slice(1)] = now + '/' + limit;
    }
    let refunded = false;
    const failRefund = () => { if (kind && user && !refunded) { refunded = true; refundUsage(user.id, kind); } };

    let body = null;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        try { body = await readBody(req); } catch (e) { failRefund(); return json(res, 413, { error: 'Payload too large.' }); }
    }

    // Chat body variants: Luna (OpenAI) vs Pollinations fallback (LIX model rules).
    let lunaBody = body, polliBody = body, activeModel = null, approxInputTokens = 0;
    if (isChatPath && body && body.length) {
        let j = null;
        try { j = JSON.parse(body.toString('utf8')); } catch (e) { j = null; }
        if (j && typeof j === 'object') {
            approxInputTokens = estimateTokens(JSON.stringify(j.messages || ''));
            const cap = maxOutFor(user);
            const pj = Object.assign({}, j);
            if (!pj.model || pj.model === 'openai-fast' || pj.model === LUNA_MODEL) {
                pj.model = process.env.POLLINATIONS_CHAT_MODEL || 'openai/gpt-6.2-sol';
            }
            const rm = Number(pj.max_tokens || pj.max_completion_tokens || cap);
            pj.max_tokens = Math.min(Math.max(1, rm || cap), cap);
            delete pj.max_completion_tokens;
            polliBody = Buffer.from(JSON.stringify(pj));
            activeModel = pj.model;
            if (useOpenAIChat) {
                const lj = Object.assign({}, j);
                const reqMax = Number(lj.max_completion_tokens || lj.max_tokens || cap);
                lj.model = LUNA_MODEL;
                lj.max_completion_tokens = Math.min(Math.max(1, reqMax || cap), cap);
                delete lj.max_tokens;
                if (lj.stream && !lj.stream_options) lj.stream_options = { include_usage: true };
                lunaBody = Buffer.from(JSON.stringify(lj));
                activeModel = LUNA_MODEL;
            }
        }
    }

    // Image-generation body variants (POST /v1/images/generations):
    // GPT-6 Luna first, configured image model second — same Luna-first
    // policy as fetchOpenAIImage for the classic GET /image/ path.
    const isImageGenPath = p.indexOf('/v1/images/generations') > -1;
    const useOpenAIImages = isImageGenPath && req.method === 'POST' && !!OPENAI_KEY;
    let lunaImageBody = null, cfgImageBody = null;
    if (useOpenAIImages && body && body.length) {
        try {
            const j = JSON.parse(body.toString('utf8'));
            if (j && typeof j === 'object' && j.prompt) {
                const mk = m => { const v = Object.assign({}, j, { model: m }); delete v.response_format; return Buffer.from(JSON.stringify(v)); };
                lunaImageBody = mk(LUNA_MODEL);
                cfgImageBody = mk(OPENAI_IMAGE_MODEL);
            }
        } catch (e) { /* fall through to Pollinations with the original body */ }
    }

    const timeoutMs = kind === 'image'
        ? Number(process.env.IMAGE_TIMEOUT_MS || 90000)
        : Number(process.env.CHAT_TIMEOUT_MS || 90000);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let done = false;
    res.on('close', () => { if (!done) ac.abort(); });

    async function streamUp(up, provider, model) {
        if (up.status >= 400) failRefund();
        res.writeHead(up.status, Object.assign(
            { 'Content-Type': up.headers.get('content-type') || 'application/octet-stream', 'Cache-Control': 'no-store' },
            usageHeaders
        ));
        if (!up.body) { done = true; res.end(); return; }
        let captured = '';
        const dec = new TextDecoder();
        try {
            for await (const chunk of up.body) {
                if (kind === 'chat' && captured.length < 200000) captured += dec.decode(chunk, { stream: true });
                if (!res.write(chunk)) await new Promise(r => res.once('drain', r));
            }
        } catch (e) { /* client went away mid-stream */ }
        done = true;
        res.end();
        if (kind === 'chat' && user) {
            const parsed = parseUsageFromPayload(captured);
            const usage = parsed || {
                inputTokens: approxInputTokens,
                cachedInputTokens: 0,
                outputTokens: estimateTokens(captured)
            };
            recordTokenUsage({
                provider, model: model || activeModel || LUNA_MODEL, userEmail: user && user.email,
                inputTokens: usage.inputTokens, cachedInputTokens: usage.cachedInputTokens, outputTokens: usage.outputTokens
            });
        }
    }

    try {
        // 1) OpenAI Images for classic image prompts (LIX), Pollinations fallback below.
        if (kind === 'image' && req.method === 'GET' && p.indexOf('/image/') === 0 && OPENAI_KEY) {
            try {
                const img = await fetchOpenAIImage(p, ac.signal);
                if (img) {
                    done = true;
                    res.writeHead(200, Object.assign({ 'Content-Type': img.type, 'Content-Length': img.data.length, 'Cache-Control': 'no-store' }, usageHeaders));
                    return res.end(img.data);
                }
                console.warn('[luna-image] falling back to Pollinations');
            } catch (e) { console.warn('[luna-image] failed, falling back to Pollinations:', e.message); }
        }

        // 2) GPT-6 Luna primary (OpenAI). Fall through on auth/rate/server/network failure.
        if (useOpenAIChat) {
            try {
                const up = await fetch(OPENAI_BASE + '/v1/chat/completions', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + OPENAI_KEY, Accept: req.headers.accept || 'application/json' },
                    body: lunaBody && lunaBody.length ? lunaBody : undefined,
                    signal: ac.signal
                });
                if (up.ok || (up.status !== 401 && up.status !== 402 && up.status !== 404 && up.status !== 429 && up.status < 500)) {
                    await streamUp(up, 'openai', LUNA_MODEL);
                    return;
                }
                console.warn('[luna] primary HTTP', up.status, '— falling back to Pollinations');
                aiProbe.lunaStatus = up.status; aiProbe.lunaModel = LUNA_MODEL; aiProbe.at = new Date().toISOString();
                try { if (up.body) await up.body.cancel(); } catch (e) {}
            } catch (e) {
                if (done) return;
                aiProbe.lunaStatus = 'network:' + ((e && e.message) || 'error').slice(0, 80); aiProbe.lunaModel = LUNA_MODEL; aiProbe.at = new Date().toISOString();
                console.warn('[luna] primary unreachable — falling back to Pollinations:', e.message);
            }
        }

        // 2b) GPT-6 Luna image generations primary (POST), configured image
        // model second. Fall through to Pollinations on model/auth/rate/
        // server/network failure.
        if (useOpenAIImages && (lunaImageBody || cfgImageBody)) {
            const attempts = [];
            if (lunaImageBody) attempts.push({ body: lunaImageBody, model: LUNA_MODEL });
            if (cfgImageBody && OPENAI_IMAGE_MODEL !== LUNA_MODEL) attempts.push({ body: cfgImageBody, model: OPENAI_IMAGE_MODEL });
            for (const att of attempts) {
                try {
                    const up = await fetch(OPENAI_BASE + '/v1/images/generations', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + OPENAI_KEY, Accept: req.headers.accept || 'application/json' },
                        body: att.body,
                        signal: ac.signal
                    });
                    if (up.ok || (up.status !== 400 && up.status !== 404 && up.status !== 401 && up.status !== 402 && up.status !== 429 && up.status < 500)) {
                        await streamUp(up, 'openai', att.model);
                        return;
                    }
                    console.warn('[luna-image] ' + att.model + ' generations HTTP ' + up.status + ' — trying next');
                    try { if (up.body) await up.body.cancel(); } catch (e) {}
                } catch (e) {
                    if (done) return;
                    console.warn('[luna-image] ' + att.model + ' generations unreachable:', e.message);
                }
            }
        }

        // 3) Pollinations candidates (key pool rotation), LIX fallback.
        const upPath = (target === 'text' && isChatPath) ? '/openai' : p;
        const upBase = TARGETS[target];
        const candidates = pollinationsCandidates(req);
        const useBody = isChatPath ? polliBody : body;
        for (let attempt = 0; attempt < candidates.length; attempt++) {
            const fwd = { 'Content-Type': req.headers['content-type'] || 'application/json' };
            if (candidates[attempt]) fwd['Authorization'] = candidates[attempt];
            if (req.headers.accept) fwd['Accept'] = req.headers.accept;
            let up;
            try {
                up = await fetch(upBase + upPath, {
                    method: req.method,
                    headers: fwd,
                    body: useBody && useBody.length ? useBody : undefined,
                    signal: ac.signal
                });
            } catch (e) {
                if (done) return;
                if (attempt < candidates.length - 1) continue;
                failRefund();
                return json(res, 502, { error: 'AI service unreachable right now — try again shortly.' }, usageHeaders);
            }
            if ((up.status === 401 || up.status === 402 || up.status === 429) && attempt < candidates.length - 1) {
                try { if (up.body) await up.body.cancel(); } catch (e) {}
                continue;
            }
            aiProbe.fallbackStatus = up.status; aiProbe.fallbackModel = activeModel; aiProbe.at = new Date().toISOString();
            await streamUp(up, 'pollinations', activeModel);
            return;
        }
    } finally {
        clearTimeout(timer);
    }
}



/* ================= canonical shared backend (website + desktop + mobile) =================
   Everything below serves all three clients from the one JSON database:
   plans/payments (Paynow), synced conversations/notebooks/scheduled/
   preferences/library/avatar, artifacts + file generation, file text
   extraction, web search/site fetch, transcription, knowledge/feedback,
   eval console, admin spend controls, and connectors. */
function mustAuth(req, res) {
    const u = getUser(req);
    if (!u) { json(res, 401, { error: 'Sign in required.' }, { 'X-Auth-Required': '1' }); return null; }
    return u;
}
function spendBlocked() {
    return AI_KILL_SWITCH || (db.meta && db.meta.killSwitch === true)
        || (GLOBAL_BUDGET_USD > 0 && aiSpend().usd >= GLOBAL_BUDGET_USD);
}
const ADMIN_API_KEY = (process.env.ADMIN_API_KEY || '').trim();
function adminGuard(req, res) {
    const key = String(req.headers['x-admin-key'] || '');
    if (ADMIN_API_KEY && key && key === ADMIN_API_KEY) return true;
    const u = getUser(req);
    if (u && isAdminFor(u)) return true;
    json(res, 403, { error: 'Administrator access required.' });
    return false;
}
const escHtml = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- Paynow (one catalog, one method set, hash-verified settle) ---------- */
const PAID_STATUSES = new Set(['paid', 'awaiting delivery', 'delivered']);
const FAILED_STATUSES = new Set(['cancelled', 'refunded', 'disputed', 'error', 'amount mismatch']);
const isGuestEmail = (email) => /@(blubrands|6minds)\.local$/i.test(String(email || ''));
function canonicalPlanId(raw) {
    const s = String(raw || '').toLowerCase().trim();
    return PLAN_ALIASES[s] || s;
}
function paynowHash(values, integrationKey) {
    return crypto.createHash('sha512').update(values.map(v => String(v == null ? '' : v)).join('') + integrationKey, 'utf8').digest('hex').toUpperCase();
}
function parsePaynowPairs(text) {
    const dec = (s) => { try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch (e) { return String(s); } };
    const pairs = [];
    for (const part of String(text || '').trim().split('&')) {
        if (!part) continue;
        const i = part.indexOf('=');
        pairs.push([dec(i < 0 ? part : part.slice(0, i)).toLowerCase(), i < 0 ? '' : dec(part.slice(i + 1))]);
    }
    return pairs;
}
function paynowHashValid(pairs) {
    const given = pairs.find(([k]) => k === 'hash');
    if (!given || !PAYNOW.key) return false;
    const expected = Buffer.from(paynowHash(pairs.filter(([k]) => k !== 'hash').map(([, v]) => v), PAYNOW.key));
    const actual = Buffer.from(String(given[1]));
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}
function assertPaynowUrl(raw) {
    let u;
    try { u = new URL(String(raw)); } catch (e) { throw new Error('Invalid Paynow URL.'); }
    if (process.env.PAYNOW_BASE_URL) {
        try { if (u.origin === new URL(PAYNOW_BASE).origin) return u.toString(); } catch (e) {}
    }
    if (u.protocol !== 'https:' || !(u.hostname === 'paynow.co.zw' || u.hostname.endsWith('.paynow.co.zw'))) throw new Error('Refusing to call a non-Paynow URL.');
    return u.toString();
}
async function paynowPoll(pollUrl) {
    const r = await fetch(assertPaynowUrl(pollUrl), { method: 'POST', signal: AbortSignal.timeout(20000) });
    const pairs = parsePaynowPairs(await r.text());
    const m = Object.fromEntries(pairs);
    if (!pairs.length || String(m.status || '').toLowerCase() === 'error') throw new Error('Paynow status check failed' + (m.error ? ': ' + m.error : ''));
    if (!paynowHashValid(pairs)) throw new Error('Paynow status failed the security check.');
    return m;
}
function normalizeZwPhone(raw) {
    let p = String(raw || '').replace(/[\s\-()]/g, '');
    if (p.startsWith('+263')) p = '0' + p.slice(4); else if (p.startsWith('263')) p = '0' + p.slice(3);
    return /^07\d{8}$/.test(p) ? p : null;
}
function paynowOrderState(o) {
    return o.applied ? 'paid' : FAILED_STATUSES.has(String(o.status || '').toLowerCase()) ? 'failed' : 'pending';
}
function settlePaynowOrder(reference, statusText, paynowRef, amountText) {
    const order = db.payments.find(x => x.reference === reference);
    if (!order) return null;
    let status = String(statusText || order.status).toLowerCase();
    const amount = Number(order.amount != null ? order.amount : order.amountUsd);
    if (PAID_STATUSES.has(status) && !order.applied && amountText != null && Math.abs(Number(amountText) - amount) > 0.001) {
        console.error('[paynow] amount mismatch on ' + reference + ': expected ' + amount + ', Paynow says ' + amountText);
        status = 'amount mismatch';
    }
    order.status = status;
    if (paynowRef) order.paynowRef = paynowRef;
    order.updatedAt = Date.now();
    if (!PAID_STATUSES.has(status) || order.applied) { saveDb(); return order; }
    const user = db.users[order.email];
    const target = canonicalPlanId(order.plan);
    if (user && PLAN_LIMITS[target]) {
        const current = planOf(user);
        if (current !== 'free' && current !== target && (PLAN_RANK[current] || 0) > (PLAN_RANK[target] || 0)) {
            console.error('[paynow] ' + reference + ' is paid but the user already has a higher active plan (' + current + '); needs manual review.');
        } else {
            const now = Date.now();
            const exp = planExpiryMs(user);
            const from = (current === target && exp && exp > now) ? exp : now;
            user.plan = target;
            user.paidUntil = from + PAID_TERM_MS;
            user.planExpiresAt = new Date(user.paidUntil).toISOString();
            order.applied = true;
        }
    }
    saveDb();
    return order;
}
function paymentView(o) {
    const plan = canonicalPlanId(o.plan);
    return {
        reference: o.reference, plan, planLabel: PLAN_LABELS[plan] || plan,
        amountUsd: Number(o.amount != null ? o.amount : o.amountUsd) || 0,
        method: o.method, status: o.applied ? 'paid' : o.status, state: paynowOrderState(o),
        paid: !!o.applied, createdAt: o.createdAt, updatedAt: o.updatedAt
    };
}
const paynowHits = new Map();
async function paynowInitiateCore(user, opts) {
    const planId = canonicalPlanId(opts.plan);
    let method = String(opts.method || 'ecocash').toLowerCase();
    // Legacy website labels -> canonical methods (ZIPIT was a web-checkout label).
    if (method === 'zipit') method = 'card';
    if (method === 'onewallet') method = 'onemoney';
    const pkg = PLAN_CATALOG.find(x => x.id === planId && x.priceUsd > 0);
    if (!pkg) return { code: 400, body: { error: 'Select a valid paid package.' } };
    if (!PAYMENT_METHODS.includes(method)) return { code: 400, body: { error: 'Unsupported payment method. Use EcoCash, OneMoney, InnBucks, Card or Zimswitch.' } };
    const isMobileMoney = MOBILE_MONEY_METHODS.includes(method);
    let phone = null;
    if (isMobileMoney) {
        phone = normalizeZwPhone(opts.phone);
        if (!phone) return { code: 400, body: { error: 'Enter a valid Zimbabwe mobile number (e.g. 0771234567).' } };
    }
    const receiptEmail = String(opts.email || user.email || '').trim();
    if (!isEmail(receiptEmail)) return { code: 400, body: { error: 'Enter a valid email for your receipt.' } };
    if (isGuestEmail(user.email)) return { code: 400, body: { code: 'ACCOUNT_REQUIRED', error: 'Create a free account first, so the plan you pay for is saved to your email and never lost.' } };
    const current = planOf(user);
    if (current !== 'free' && current !== pkg.id && (PLAN_RANK[current] || 0) >= (PLAN_RANK[pkg.id] || 0)) {
        return { code: 400, body: { error: 'You already have an active ' + PLAN_LABELS[current] + ' plan.' } };
    }
    const nowHits = (paynowHits.get(user.email) || []).filter(ts => ts > Date.now() - 600000);
    if (nowHits.length >= 12) return { code: 429, body: { error: 'Too many checkout attempts. Try again in a few minutes.' } };
    if (!paynowReady()) return { code: 503, body: { error: 'Checkout is not configured on the server yet.', paynowConfigured: false } };
    nowHits.push(Date.now()); paynowHits.set(user.email, nowHits);
    const reference = 'BB-' + pkg.id.toUpperCase() + '-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    try {
        const pairs = [
            ['id', PAYNOW.id],
            ['reference', reference],
            ['amount', pkg.priceUsd.toFixed(2)],
            ['additionalinfo', `Blubrands ${pkg.name} - 30 days`],
            ['returnurl', PAYNOW.returnUrl],
            ['resulturl', PAYNOW.resultUrl],
            ['authemail', PAYNOW.authEmail || receiptEmail]
        ];
        if (isMobileMoney) pairs.push(['phone', phone], ['method', method]);
        pairs.push(['status', 'Message']);
        pairs.push(['hash', paynowHash(pairs.map(([, v]) => v), PAYNOW.key)]);
        const r = await fetch(isMobileMoney ? PAYNOW_BASE + '/interface/remotetransaction' : PAYNOW_BASE + '/interface/initiatetransaction', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams(pairs),
            signal: AbortSignal.timeout(25000)
        });
        const replyPairs = parsePaynowPairs(await r.text());
        const parsed = Object.fromEntries(replyPairs);
        if (String(parsed.status || '').toLowerCase() !== 'ok') {
            console.error('[paynow initiate]', reference, parsed.error || 'no error text');
            return { code: 400, body: { error: 'Could not start checkout right now. Please check your details and try again.' } };
        }
        if (!paynowHashValid(replyPairs) || !parsed.pollurl) {
            console.error('[paynow initiate]', reference, 'reply failed the security check');
            return { code: 502, body: { error: 'Payment service returned an unexpected response. Please try again.' } };
        }
        const pollUrl = assertPaynowUrl(parsed.pollurl);
        db.payments.unshift({
            reference, userId: user.email, email: receiptEmail, plan: pkg.id,
            amount: pkg.priceUsd, amountUsd: pkg.priceUsd, method, phone: phone || '',
            pollurl: pollUrl, redirectUrl: parsed.browserurl || '', status: 'pending',
            applied: false, paynowRef: parsed.paynowreference || '',
            createdAt: Date.now(), updatedAt: Date.now(), lastPolledAt: 0
        });
        if (db.payments.length > 500) db.payments.length = 500;
        saveDb();
        return {
            code: 201,
            body: {
                reference, plan: pkg.id, planLabel: pkg.name, amountUsd: pkg.priceUsd, amount: pkg.priceUsd,
                method, status: 'pending', redirectUrl: parsed.browserurl || null,
                instructions: parsed.instructions || (isMobileMoney ? `Check ${phone} and enter your PIN to approve $${pkg.priceUsd.toFixed(2)}.` : 'Complete your payment in the browser, then come back to Blubrands Ai.'),
                innbucks: method === 'innbucks' && parsed.authorizationcode
                    ? { code: parsed.authorizationcode, expires: parsed.authorizationexpires || null, deepLink: `com.innbucks.customer://purchase?paymentToken=${encodeURIComponent(parsed.authorizationcode)}` }
                    : null
            }
        };
    } catch (e) {
        console.error('[paynow initiate]', e.message);
        return { code: 502, body: { error: 'Could not reach the payment service right now. Please try again.' } };
    }
}

/* ---------- synced user stores (conversations, notebooks, ...) ---------- */
const STORAGE_LIMITS_BYTES = { free: 2 * 1024 ** 3, starter: 2 * 1024 ** 3, pro: 20 * 1024 ** 3, premium: 100 * 1024 ** 3 };
function storageStats(user) {
    const email = user.email;
    const convs = Object.values(db.conversations[email] || {});
    const nbs = Object.values(db.notebooks[email] || {});
    const libs = db.library[email] || [];
    const convBytes = convs.reduce((n, c) => n + Buffer.byteLength(JSON.stringify(c.messages || [])) + Buffer.byteLength(c.title || ''), 0);
    const nbBytes = nbs.reduce((n, c) => n + Buffer.byteLength(JSON.stringify(c.sources || [])), 0);
    const libBytes = libs.reduce((n, c) => n + Buffer.byteLength(String(c.content || '')), 0) + Buffer.byteLength(JSON.stringify(db.preferences[email] || ''));
    const usedBytes = convBytes + nbBytes + libBytes;
    const limitBytes = STORAGE_LIMITS_BYTES[planOf(user)] || STORAGE_LIMITS_BYTES.free;
    return {
        usedBytes, limitBytes, limitGb: Math.round(limitBytes / (1024 ** 3)),
        pct: Math.min(100, Math.round((usedBytes / limitBytes) * 1000) / 10),
        breakdown: {
            conversations: { bytes: convBytes, count: convs.length },
            notebooks: { bytes: nbBytes, count: nbs.length },
            media: { bytes: libBytes, count: libs.length }
        }
    };
}
const PREF_DEFAULTS = { themePref: 'Midnight Blue', notificationsEnabled: true, customPersona: '', avatarColor: '#1f3b8f', avatarUri: null, defaultTaskMode: 'ideas', autoSpeakReplies: false, speechRate: 1.0, mediaAspect: 'Square (1:1)' };
function prefView(email) {
    const p = Object.assign({}, PREF_DEFAULTS, db.preferences[email] || {});
    return {
        themePref: p.themePref, theme_pref: p.themePref,
        notificationsEnabled: !!p.notificationsEnabled, notifications_enabled: p.notificationsEnabled ? 1 : 0,
        customPersona: p.customPersona || '', custom_persona: p.customPersona || '',
        avatarColor: p.avatarColor, avatar_color: p.avatarColor,
        avatarUri: p.avatarUri || null, avatar_uri: p.avatarUri || null,
        defaultTaskMode: p.defaultTaskMode, default_task_mode: p.defaultTaskMode,
        autoSpeakReplies: !!p.autoSpeakReplies, auto_speak_replies: p.autoSpeakReplies ? 1 : 0,
        speechRate: p.speechRate, speech_rate: p.speechRate,
        mediaAspect: p.mediaAspect, media_aspect: p.mediaAspect
    };
}

/* ---------- internal Luna calls (file/edu generation) ---------- */
async function callLunaRaw(messages, maxTokens, user) {
    let up = null, provider = 'openai', model = LUNA_MODEL;
    if (OPENAI_KEY) {
        up = await fetch(OPENAI_BASE + '/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + OPENAI_KEY },
            body: JSON.stringify({ model: LUNA_MODEL, messages, max_completion_tokens: Math.max(256, maxTokens || 1024) }),
            signal: AbortSignal.timeout(120000)
        });
        if (!up.ok && (up.status === 401 || up.status === 402 || up.status === 429 || up.status >= 500)) { try { await up.body.cancel(); } catch (e) {} up = null; }
    }
    if (!up) {
        provider = 'pollinations'; model = process.env.POLLINATIONS_CHAT_MODEL || 'openai/gpt-6.2-sol';
        const fwd = { 'Content-Type': 'application/json' };
        const keys = polliEnvKeys();
        if (keys.length) fwd.Authorization = /^Bearer\s+/i.test(keys[0]) ? keys[0] : 'Bearer ' + keys[0];
        up = await fetch(TARGETS.text + '/openai', {
            method: 'POST', headers: fwd,
            body: JSON.stringify({ model, messages, max_tokens: Math.max(256, maxTokens || 1024) }),
            signal: AbortSignal.timeout(120000)
        });
    }
    const data = await up.json().catch(() => null);
    if (!up.ok || !data) throw Object.assign(new Error('AI provider returned HTTP ' + up.status + '.'), { statusCode: 502 });
    const usage = data.usage || {};
    recordTokenUsage({
        provider, model, userEmail: user && user.email,
        inputTokens: Number(usage.prompt_tokens || usage.input_tokens) || estimateTokens(JSON.stringify(messages)),
        cachedInputTokens: Number((usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) || (usage.input_tokens_details && usage.input_tokens_details.cached_tokens)) || 0,
        outputTokens: Number(usage.completion_tokens || usage.output_tokens) || 0
    });
    const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (typeof content !== 'string' || !content.trim()) throw Object.assign(new Error('AI provider returned empty content.'), { statusCode: 502 });
    return content;
}
function stripJsonFences(s) {
    const t = String(s || '').trim();
    const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const body = fenced ? fenced[1].trim() : t;
    const a = body.indexOf('{'), b = body.lastIndexOf('}');
    return a >= 0 && b > a ? body.slice(a, b + 1) : body;
}
async function callLunaJson(system, userMsg, maxTokens, user) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        const msg = attempt === 0 ? userMsg : userMsg + '\n\nIMPORTANT: Reply with ONLY one valid JSON object. No markdown fences, no commentary.';
        const raw = await callLunaRaw([{ role: 'system', content: system }, { role: 'user', content: msg }], maxTokens, user);
        try { return JSON.parse(stripJsonFences(raw)); } catch (e) { lastErr = e; }
    }
    throw Object.assign(new Error('Generated content was not valid JSON (' + (lastErr && lastErr.message) + ').'), { statusCode: 502 });
}
async function callLunaText(system, userMsg, maxTokens, user) {
    return callLunaRaw([{ role: 'system', content: system }, { role: 'user', content: userMsg }], maxTokens, user);
}

/* ---------- zero-dependency zip writer/reader + file builders ---------- */
const zlib = require('zlib');
const xmlEsc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function buildStoreZip(entries) {
    const chunks = [], central = [];
    let offset = 0;
    const now = new Date();
    const { dosDate, dosTime } = dosDateTime(now);
    for (const e of entries) {
        const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
        const nameBuf = Buffer.from(e.name, 'utf8');
        const crc = crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(0, 8); local.writeUInt16LE(dosTime, 10); local.writeUInt16LE(dosDate, 12);
        local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        chunks.push(local, nameBuf, data);
        const cen = Buffer.alloc(46);
        cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
        cen.writeUInt16LE(0, 10); cen.writeUInt16LE(dosTime, 12); cen.writeUInt16LE(dosDate, 14); cen.writeUInt32LE(crc, 16);
        cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
        cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
        central.push(cen, nameBuf);
        offset += 30 + nameBuf.length + data.length;
    }
    const centralBuf = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...chunks, centralBuf, end]);
}
function unzipEntries(buf) {
    const out = new Map();
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a ZIP archive.');
    const count = buf.readUInt16LE(eocd + 10);
    let off = buf.readUInt32LE(eocd + 16);
    for (let n = 0; n < count; n++) {
        if (buf.readUInt32LE(off) !== 0x02014b50) break;
        const method = buf.readUInt16LE(off + 10);
        const compSize = buf.readUInt32LE(off + 20);
        const nameLen = buf.readUInt16LE(off + 28);
        const extraLen = buf.readUInt16LE(off + 30);
        const commentLen = buf.readUInt16LE(off + 32);
        const localOff = buf.readUInt32LE(off + 42);
        const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
        const lNameLen = buf.readUInt16LE(localOff + 26);
        const lExtraLen = buf.readUInt16LE(localOff + 28);
        const dataStart = localOff + 30 + lNameLen + lExtraLen;
        const raw = buf.subarray(dataStart, dataStart + compSize);
        try {
            const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
            if (data.length <= 8 * 1024 * 1024) out.set(name, data);
        } catch (e) { /* skip damaged entry */ }
        off += 46 + nameLen + extraLen + commentLen;
    }
    return out;
}
function genSlug(s) {
    return String(s || 'document').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'document';
}
function docSections(content) {
    const secs = (content && Array.isArray(content.sections) && content.sections.length) ? content.sections
        : (content && Array.isArray(content.slides) ? content.slides.map(s => ({ heading: s.heading || s.title || '', paragraphs: s.paragraphs || [], bullets: s.bullets || (Array.isArray(s.points) ? s.points : []) }))
        : [{ heading: '', paragraphs: [String((content && (content.text || content.body)) || '')] }]);
    return secs.map(s => ({
        heading: String(s.heading || s.title || ''),
        paragraphs: (Array.isArray(s.paragraphs) ? s.paragraphs : (s.paragraph ? [s.paragraph] : [])).map(x => String(x)),
        bullets: (Array.isArray(s.bullets) ? s.bullets : []).map(x => String(x)),
        table: (s.table && Array.isArray(s.table.headers)) ? { headers: s.table.headers.map(x => String(x)), rows: (s.table.rows || []).map(r => (Array.isArray(r) ? r : [r]).map(x => String(x == null ? '' : x))) } : null
    }));
}
function markdownFromContent(content) {
    const out = [];
    if (content && content.title) out.push('# ' + content.title, '');
    for (const s of docSections(content)) {
        if (s.heading) out.push('## ' + s.heading, '');
        s.paragraphs.filter(Boolean).forEach(p => out.push(p, ''));
        s.bullets.filter(Boolean).forEach(b => out.push('- ' + b));
        if (s.bullets.length) out.push('');
        if (s.table) {
            out.push('| ' + s.table.headers.join(' | ') + ' |');
            out.push('| ' + s.table.headers.map(() => '---').join(' | ') + ' |');
            s.table.rows.forEach(r => out.push('| ' + r.join(' | ') + ' |'));
            out.push('');
        }
    }
    return out.join('\n');
}
function buildDocx(content) {
    const para = (text, style) => '<w:p>' + (style ? '<w:pPr><w:pStyle w:val="' + style + '"/></w:pPr>' : '') + '<w:r><w:t xml:space="preserve">' + xmlEsc(text) + '</w:t></w:r></w:p>';
    const bulletPara = (text) => '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t xml:space="preserve">' + xmlEsc(text) + '</w:t></w:r></w:p>';
    let body = '';
    if (content && content.title) body += para(content.title, 'Title');
    for (const s of docSections(content)) {
        if (s.heading) body += para(s.heading, 'Heading1');
        s.paragraphs.filter(Boolean).forEach(p => { body += para(p); });
        s.bullets.filter(Boolean).forEach(b => { body += bulletPara(b); });
        if (s.table) {
            body += '<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>';
            const row = (cells) => '<w:tr>' + cells.map(c => '<w:tc><w:p><w:r><w:t xml:space="preserve">' + xmlEsc(c) + '</w:t></w:r></w:p></w:tc>').join('') + '</w:tr>';
            body += '<w:tblGrid>' + s.table.headers.map(() => '<w:gridCol w:w="2400"/>').join('') + '</w:tblGrid>' + row(s.table.headers) + s.table.rows.map(row).join('') + '</w:tbl>';
        }
    }
    const documentXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + body + '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>';
    const numbering = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="&#8226;"/><w:lvlPicBulletId w:val="0"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>';
    return buildStoreZip([
        { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>' },
        { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
        { name: 'word/document.xml', data: documentXml },
        { name: 'word/numbering.xml', data: numbering },
        { name: 'word/_rels/document.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/></Relationships>' }
    ]);
}
function pdfEscape(s) { return String(s || '').replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)').replace(/[^\x20-\x7E]/g, '?'); }
function buildPdf(content) {
    const rawLines = [];
    if (content && content.title) rawLines.push({ t: content.title, h: true });
    for (const s of docSections(content)) {
        if (s.heading) rawLines.push({ t: s.heading, h: true });
        s.paragraphs.filter(Boolean).forEach(p => rawLines.push({ t: p }));
        s.bullets.filter(Boolean).forEach(b => rawLines.push({ t: '- ' + b }));
        if (s.table) {
            rawLines.push({ t: s.table.headers.join(' | '), h: true });
            s.table.rows.forEach(r => rawLines.push({ t: r.join(' | ') }));
        }
        rawLines.push({ t: '' });
    }
    const lines = [];
    for (const l of rawLines) {
        let text = String(l.t || '');
        if (!text) { lines.push(''); continue; }
        while (text.length > 92) { lines.push(text.slice(0, 92)); text = text.slice(92); }
        lines.push(text);
    }
    if (!lines.length) lines.push('(empty)');
    const perPage = 44, pages = [];
    for (let i = 0; i < lines.length; i += perPage) pages.push(lines.slice(i, i + perPage));
    const objects = []; // index 1-based content
    const fontObj = 3;
    const pageObjNums = pages.map((_, i) => 4 + i * 2);
    const contentObjNums = pages.map((_, i) => 5 + i * 2);
    objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
    objects[2] = '<< /Type /Pages /Kids [' + pageObjNums.map(n => n + ' 0 R').join(' ') + '] /Count ' + pages.length + ' >>';
    objects[fontObj] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
    pages.forEach((plines, i) => {
        objects[pageObjNums[i]] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ' + contentObjNums[i] + ' 0 R /Resources << /Font << /F1 ' + fontObj + ' 0 R >> >> >>';
        let stream = 'BT /F1 11 Tf 44 790 Td 16 TL\n';
        for (const ln of plines) stream += '(' + pdfEscape(ln) + ') Tj T*\n';
        stream += 'ET';
        objects[contentObjNums[i]] = '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + '\nendstream';
    });
    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (let n = 1; n < objects.length; n++) {
        if (!objects[n]) continue;
        offsets[n] = Buffer.byteLength(pdf);
        pdf += n + ' 0 obj\n' + objects[n] + '\nendobj\n';
    }
    const xrefPos = Buffer.byteLength(pdf);
    const maxObj = objects.length - 1;
    pdf += 'xref\n0 ' + (maxObj + 1) + '\n0000000000 65535 f \n';
    for (let n = 1; n <= maxObj; n++) pdf += String(offsets[n] || 0).padStart(10, '0') + ' 00000 n \n';
    pdf += 'trailer\n<< /Size ' + (maxObj + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
    return Buffer.from(pdf, 'latin1');
}
function colLetter(i) { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; }
function buildXlsx(content) {
    let headers = [], rows = [];
    if (content && Array.isArray(content.headers)) { headers = content.headers.map(String); rows = content.rows || []; }
    else { const t = docSections(content).find(s => s.table); if (t) { headers = t.table.headers; rows = t.table.rows; } }
    if (!headers.length) { headers = ['Title', 'Content']; rows = docSections(content).map(s => [s.heading, (s.paragraphs[0] || s.bullets[0] || '')]); }
    const cell = (v, r, c) => '<c r="' + colLetter(c) + (r + 1) + '" t="inlineStr"><is><t xml:space="preserve">' + xmlEsc(v == null ? '' : v) + '</t></is></c>';
    const rowXml = (vals, r) => '<row r="' + (r + 1) + '">' + vals.map((v, c) => cell(v, r, c)).join('') + '</row>';
    const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + rowXml(headers, 0) + rows.map((r, i) => rowXml(Array.isArray(r) ? r : [r], i + 1)).join('') + '</sheetData></worksheet>';
    return buildStoreZip([
        { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>' },
        { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
        { name: 'xl/workbook.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>' },
        { name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>' },
        { name: 'xl/worksheets/sheet1.xml', data: sheet }
    ]);
}
function buildHtmlDoc(content) {
    const title = xmlEsc((content && content.title) || 'Document');
    let body = '<h1>' + title + '</h1>';
    for (const s of docSections(content)) {
        if (s.heading) body += '<h2>' + xmlEsc(s.heading) + '</h2>';
        s.paragraphs.filter(Boolean).forEach(p => { body += '<p>' + xmlEsc(p) + '</p>'; });
        if (s.bullets.length) body += '<ul>' + s.bullets.filter(Boolean).map(b => '<li>' + xmlEsc(b) + '</li>').join('') + '</ul>';
        if (s.table) body += '<table border="1" cellspacing="0" cellpadding="6"><thead><tr>' + s.table.headers.map(h => '<th>' + xmlEsc(h) + '</th>').join('') + '</tr></thead><tbody>' + s.table.rows.map(r => '<tr>' + r.map(c => '<td>' + xmlEsc(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
    }
    return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>' + title + '</title><style>body{font-family:system-ui,sans-serif;max-width:820px;margin:40px auto;padding:0 20px;line-height:1.55;color:#111}table{border-collapse:collapse}th,td{border:1px solid #999;padding:6px 10px}</style></head><body>' + body + '</body></html>';
}
function buildPptx(content) {
    const slides = [];
    const secs = docSections(content);
    slides.push({ heading: String((content && content.title) || 'Presentation'), bullets: secs.length ? [secs[0].heading || ''] : [] });
    for (const s of secs) slides.push({ heading: s.heading || (content && content.title) || 'Slide', bullets: [...s.paragraphs.filter(Boolean), ...s.bullets.filter(Boolean)] });
    const slideXml = (s) => {
        const paras = (s.bullets.length ? s.bullets : ['']).map(b => '<a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:t>' + xmlEsc(b) + '</a:t></a:r></a:p>').join('');
        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'
            + '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="274638"/><a:ext cx="10972800" cy="228600"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>' + xmlEsc(s.heading) + '</a:t></a:r></a:p></p:txBody></p:sp>'
            + '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="1600200"/><a:ext cx="10972800" cy="4525963"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>' + paras + '</p:txBody></p:sp>'
            + '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>';
    };
    const NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';
    const presSlides = slides.map((_, i) => '<p:sldId id="' + (256 + i) + '" r:id="rId' + (i + 2) + '"/>').join('');
    const presRels = '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>'
        + slides.map((_, i) => '<Relationship Id="rId' + (i + 2) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide' + (i + 1) + '.xml"/>').join('');
    const entries = [
        { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' + slides.map((_, i) => '<Override PartName="/ppt/slides/slide' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>').join('') + '</Types>' },
        { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>' },
        { name: 'ppt/presentation.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:p="' + NS + '" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>' + presSlides + '</p:sldIdLst><p:sldSz cx="12192000" cy="6858000" type="screen16x9"/></p:presentation>' },
        { name: 'ppt/_rels/presentation.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + presRels + '</Relationships>' },
        { name: 'ppt/slideMasters/slideMaster1.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:p="' + NS + '" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>' },
        { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>' },
        { name: 'ppt/slideLayouts/slideLayout1.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:p="' + NS + '" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>' },
        { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>' },
        { name: 'ppt/theme/theme1.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Blubrands"><a:themeElements><a:clrScheme name="Blubrands"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F2A44"/></a:dk2><a:lt2><a:srgbClr val="EEEFF3"/></a:lt2><a:accent1><a:srgbClr val="2A12CF"/></a:accent1><a:accent2><a:srgbClr val="3D2BD6"/></a:accent2><a:accent3><a:srgbClr val="38BDF8"/></a:accent3><a:accent4><a:srgbClr val="22C55E"/></a:accent4><a:accent5><a:srgbClr val="F59E0B"/></a:accent5><a:accent6><a:srgbClr val="EF4444"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="Blubrands"><a:majorFont><a:latin typeface="Calibri"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme><a:fmtScheme name="Blubrands"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>' }
    ];
    slides.forEach((s, i) => {
        entries.push({ name: 'ppt/slides/slide' + (i + 1) + '.xml', data: slideXml(s) });
        entries.push({ name: 'ppt/slides/_rels/slide' + (i + 1) + '.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>' });
    });
    return buildStoreZip(entries);
}
function genExtMime(kind) {
    switch (kind) {
        case 'document': return ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'];
        case 'pdf': return ['pdf', 'application/pdf'];
        case 'spreadsheet': return ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'];
        case 'presentation': return ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'];
        case 'zip': return ['zip', 'application/zip'];
        case 'html': return ['html', 'text/html'];
        case 'diagram': case 'chart': return ['svg', 'image/svg+xml'];
        default: return ['txt', 'text/plain'];
    }
}
function artifactView(a) {
    return { id: a.id, filename: a.filename, type: a.kind || a.format, format: a.format, mime: a.mime, size: a.size, validation: 'passed', download_url: '/api/artifacts/' + a.id + '/download' };
}

/* ---------- file text extraction (attached documents) ---------- */
function xmlToTextXml(xml) {
    return String(xml || '')
        .replace(/<\/w:p>/gi, '\n').replace(/<\/a:p>/gi, '\n').replace(/<w:tab[^>]*>/gi, '\t')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCharCode(Number(n)); } catch (e) { return ''; } })
        .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}
function pdfTextFromBuf(buf) {
    const all = buf.toString('latin1');
    const streams = all.match(/stream\r?\n([\s\S]*?)\r?\nendstream/g) || [];
    const unesc = (s) => s.replace(/\\n/g, '\n').replace(/\\r/g, '').replace(/\\t/g, '\t').replace(/\\\(/g, '(').replace(/\\\)/g, ')').replace(/\\\\/g, '\\');
    let text = '';
    for (const chunk of streams) {
        const body = chunk.replace(/^stream\r?\n/, '').replace(/\r?\nendstream$/, '');
        let decoded = null;
        try { decoded = zlib.inflateSync(Buffer.from(body, 'latin1')).toString('latin1'); } catch (e) { decoded = body; }
        const parts = [];
        const re = /\((?:\\.|[^()\\])*\)\s*(?:Tj|'|")|\[(?:[^\[\]]|\([^()]*\))*\]\s*TJ/g;
        let m;
        while ((m = re.exec(decoded)) !== null) {
            const seg = m[0];
            const lits = seg.match(/\((?:\\.|[^()\\])*\)/g) || [];
            for (const lit of lits) parts.push(unesc(lit.slice(1, -1)));
        }
        if (parts.length) text += parts.join(' ') + '\n';
        if (text.length > 16000) break;
    }
    return text.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim().slice(0, 16000);
}
function extractUploaded(filename, buf) {
    const ext = (String(filename || '').match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || '';
    if (ext === 'docx') {
        const entries = unzipEntries(buf);
        const xml = entries.get('word/document.xml');
        if (!xml) throw new Error('That DOCX has no readable document content.');
        return { type: 'docx', text: xmlToTextXml(xml.toString('utf8')).slice(0, 16000) };
    }
    if (ext === 'pptx') {
        const entries = unzipEntries(buf);
        const names = [...entries.keys()].filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort();
        const text = names.map(n => xmlToTextXml(entries.get(n).toString('utf8'))).join('\n').slice(0, 16000);
        return { type: 'pptx', slides: names.length, text };
    }
    if (ext === 'xlsx' || ext === 'xls') {
        const entries = unzipEntries(buf);
        let shared = [];
        const ss = entries.get('xl/sharedStrings.xml');
        if (ss) shared = [...ss.toString('utf8').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => xmlToTextXml(m[1]));
        const sheetNames = [...entries.keys()].filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort();
        const sheets = sheetNames.map((n, idx) => {
            const xml = entries.get(n).toString('utf8');
            const lines = [...xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].slice(0, 200).map(rm => {
                const vals = [...rm[1].matchAll(/<c[^>]*?(?:\st="(\w+)")?[^>]*>(?:<is>([\s\S]*?)<\/is>|<v>([\s\S]*?)<\/v>)?<\/c>/g)].map(cm => {
                    if (cm[2] != null) return xmlToTextXml(cm[2]);
                    if (cm[3] != null) { const v = String(cm[3]).trim(); return cm[1] === 's' ? (shared[Number(v)] || '') : v; }
                    return '';
                });
                return vals.join(' | ');
            });
            return { name: 'Sheet' + (idx + 1), text: lines.join('\n').slice(0, 6000) };
        });
        return { type: ext, sheets, text: sheets.map(s => `Sheet "${s.name}":\n${s.text}`).join('\n\n').slice(0, 16000) };
    }
    if (ext === 'zip') {
        const entries = unzipEntries(buf);
        const textExts = /\.(txt|md|csv|json|html?|svg|sql|js|ts|py|css|xml)$/i;
        let text = '';
        for (const [name, data] of entries) {
            if (textExts.test(name) && data.length <= 512 * 1024) text += '\n--- ' + name + ' ---\n' + data.toString('utf8').slice(0, 8000);
            if (text.length > 16000) break;
        }
        if (!text.trim()) throw new Error('No readable text files inside that ZIP.');
        return { type: 'zip', text: text.slice(0, 16000) };
    }
    if (ext === 'pdf') return { type: 'pdf', text: pdfTextFromBuf(buf) };
    if (['txt', 'md', 'csv', 'json', 'html', 'htm', 'svg', 'sql', 'js', 'ts', 'py', 'css', 'xml'].includes(ext)) {
        let text = buf.toString('utf8');
        if (ext === 'html' || ext === 'htm') text = xmlToTextXml(text);
        return { type: ext, text: text.slice(0, 16000) };
    }
    throw Object.assign(new Error('Unsupported file type "' + (ext || 'unknown') + '". Supported: pdf, docx, xlsx, pptx, zip, csv, txt, md, html and code/text files.'), { unsupported: true });
}

/* ---------- site fetch + web search ---------- */
function assertPublicHttpUrl(u) {
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http(s) URLs can be fetched.');
    if (u.username || u.password) throw new Error('URLs with embedded credentials are not allowed.');
    const h = u.hostname.toLowerCase();
    if (h === 'localhost' || h.endsWith('.local') || h === '::1' || h === '[::1]') throw new Error('Local addresses cannot be fetched.');
    if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
        const [a, b] = h.split('.').map(Number);
        if (a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) throw new Error('Private IP addresses cannot be fetched.');
    }
    return u;
}
function htmlToText(html) {
    let s = String(html || '');
    const title = ((s.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    s = s
        .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<!--[\sS]*?-->/g, ' ')
        .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer)>/gi, '\n')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, n) => { try { return String.fromCharCode(Number(n)); } catch (e) { return ''; } })
        .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
    return { title, text: s };
}
const SEARCH_TRUSTED_HOSTS = ['wikipedia.org', 'bbc.com', 'reuters.com', 'apnews.com', 'theguardian.com', 'herald.co.zw', 'newsday.co.zw', 'chronicle.co.zw', 'techzim.co.zw', 'zimlive.com', 'itweb.co.za', 'techcentral.co.za'];
function decodeSearchEntities(s) {
    return String(s || '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, n) => { try { return String.fromCharCode(Number(n)); } catch (e) { return ''; } });
}
function searchTrust(urlStr) {
    let host = '';
    try { host = new URL(urlStr).hostname.toLowerCase().replace(/^www\./, ''); } catch (e) { return false; }
    if (host.endsWith('.gov.zw') || host.endsWith('.gov') || host.includes('.gov.')) return true;
    return SEARCH_TRUSTED_HOSTS.some(d => host === d || host.endsWith('.' + d));
}

/* ---------- connectors + knowledge helpers ---------- */
const CONNECTOR_CATALOG = [
    { id: 'figma', name: 'Figma', icon: 'color-palette', env: 'FIGMA' },
    { id: 'canva', name: 'Canva', icon: 'brush', env: 'CANVA' },
    { id: 'google-drive', name: 'Google Drive', icon: 'logo-google', env: 'GOOGLE' },
    { id: 'github', name: 'GitHub', icon: 'logo-github', env: 'GITHUB' },
    { id: 'notion', name: 'Notion', icon: 'document-text', env: 'NOTION' },
    { id: 'slack', name: 'Slack', icon: 'chatbubbles', env: 'SLACK' },
    { id: 'microsoft', name: 'Microsoft 365', icon: 'logo-microsoft', env: 'MICROSOFT' },
    { id: 'linear', name: 'Linear', icon: 'git-branch', env: 'LINEAR' },
    { id: 'dropbox', name: 'Dropbox', icon: 'cloud', env: 'DROPBOX' },
    { id: 'asana', name: 'Asana', icon: 'checkmark-done', env: 'ASANA' }
];
const connectorConfigured = (c) => !!(process.env[c.env + '_CLIENT_ID'] && process.env[c.env + '_CLIENT_SECRET'] && process.env.PUBLIC_BASE_URL && /^[0-9a-f]{64}$/i.test(process.env.CONNECTOR_ENCRYPTION_KEY || ''));
function encryptSecret(obj) {
    const key = Buffer.from(process.env.CONNECTOR_ENCRYPTION_KEY, 'hex');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
    return [iv.toString('hex'), cipher.getAuthTag().toString('hex'), enc.toString('hex')].join(':');
}
const KNOWLEDGE_STOPWORDS = new Set('the a an and or of to in is it its this that these those i you he she we they my your his her our their me him them us be are was were been being have has had do does did will would shall should can could may might must not no yes if then else when while at by for with about as into through after over between out against during without before under around among please tell give make know think want like just really very so such than too also'.split(' '));
const normalizeKnowledgeText = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1000);
const knowledgeTokens = (n) => String(n || '').split(' ').filter(w => w.length > 2 && !KNOWLEDGE_STOPWORDS.has(w));
const knowledgeTopicKey = (n) => [...new Set(knowledgeTokens(n))].slice(0, 4).join('-');
function knowledgeView(it, viewerEmail) {
    return {
        id: it.id, scope: it.scope, category: it.category,
        text: it.originalText || it.text || '', topic: it.topicKey || '',
        verificationStatus: it.verification_status || 'unverified',
        useCount: it.useCount || 0, createdAt: it.createdAt || it.created_at || null,
        mine: it.userId === viewerEmail
    };
}

/* ================= API routes ================= */
async function handleApi(req, res, url) {
    const route = url.pathname;
    const method = req.method;
    console.log('[api]', method, route);

    /* ---- auth ---- */
    if (route === '/api/auth/register' && method === 'POST') {
        const b = parseJson(await readBody(req));
        const email = String(b.email || '').trim().toLowerCase();
        const pass = String(b.password || '');
        if (!isEmail(email)) return json(res, 400, { error: 'Enter a valid email address.' });
        if (pass.length < 6) return json(res, 400, { error: 'Password must be at least 6 characters.' });
        if (db.users[email]) return json(res, 409, { error: 'An account with that email already exists — sign in instead.' });
        const salt = crypto.randomBytes(16).toString('hex');
        const user = {
            id: 'u_' + crypto.randomBytes(8).toString('hex'),
            email,
            name: String(b.name || email.split('@')[0]).slice(0, 60),
            salt,
            hash: hashPassword(pass, salt),
            hashKind: 'scrypt',
            plan: 'free',
            createdAt: Date.now()
        };
        db.users[email] = user;
        const token = createSession(email);
        saveDb();
        console.log('[auth] registered', email);
        return json(res, 201, { token, user: publicUser(user), usage: usageSnapshot(user) });
    }

    if (route === '/api/auth/login' && method === 'POST') {
        const b = parseJson(await readBody(req));
        const email = String(b.email || '').trim().toLowerCase();
        const pass = String(b.password || '');
        const user = db.users[email];
        if (!user) return json(res, 401, { error: 'No account found for that email.' });
        const given = Buffer.from(hashPassword(pass, user.salt || ''), 'hex');
        const stored = Buffer.from(user.hash || '', 'hex');
        const scryptOk = given.length === stored.length && given.length > 0 && crypto.timingSafeEqual(given, stored);
        const pw = verifyPassword(user, pass);
        if (pw === 'unavailable') return json(res, 503, { error: 'Password verification is unavailable on this server. Contact support.' });
        if (!pw && !scryptOk) {
            return json(res, 401, { error: 'Incorrect password — try again.' });
        }
        const token = createSession(email);
        console.log('[auth] login', email);
        return json(res, 200, { token, user: publicUser(user), usage: usageSnapshot(user) });
    }

    if (route === '/api/auth/logout' && method === 'POST') {
        const tok = req.headers['x-auth-token'];
        if (tok && db.sessions[sha256hex(tok)]) { delete db.sessions[sha256hex(tok)]; saveDb(); }
        return json(res, 200, { ok: true });
    }

    if (route === '/api/auth/me' && method === 'GET') {
        const user = getUser(req);
        if (!user) return json(res, 401, { error: 'Not signed in.' }, { 'X-Auth-Required': '1' });
        return json(res, 200, { user: publicUser(user), usage: usageSnapshot(user) });
    }

    /* ---- usage ---- */
    if (route === '/api/usage' && method === 'GET') {
        const user = getUser(req);
        if (!user) return json(res, 401, { error: 'Not signed in.' }, { 'X-Auth-Required': '1' });
        return json(res, 200, usageSnapshot(user));
    }

    /* ---- AI proxy (GET = quick checks like /v1/models, POST = generation) ---- */
    if (route === '/api/ai' && (method === 'GET' || method === 'POST')) {
        return proxyAi(req, res, url);
    }

    /* ---- Paynow checkout (canonical) — legacy website routes kept as
       compatible shims over the same orders/plans/methods ---- */
    if (route === '/api/billing/start' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const email = String(b.email || user.email || '').trim();
        if (!isEmail(email)) return json(res, 400, { error: 'Enter a valid email for your receipt.' });
        const out = await paynowInitiateCore(user, { plan: b.plan, method: b.method, phone: b.phone, email });
        return json(res, out.code, out.body);
    }

    if (route === '/api/billing/confirm' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const reference = String(b.reference || '').slice(0, 120);
        const order = db.payments.find(p => p.reference === reference && p.email === user.email);
        if (!order) return json(res, 404, { error: 'No active checkout found for this account.' });
        if (order.applied) return json(res, 200, { ok: true, paid: true, plan: planOf(user), planExpiresAt: planExpiryMs(user) ? new Date(planExpiryMs(user)).toISOString() : null, paidUntil: planExpiryMs(user) });
        if (order.pollurl) {
            try { const m = await paynowPoll(order.pollurl); settlePaynowOrder(order.reference, m.status, m.paynowreference, m.amount); }
            catch (e) { console.error('[billing confirm poll]', order.reference, e.message); }
        }
        const fresh = db.payments.find(p => p.reference === reference);
        return json(res, 200, { ok: true, paid: !!fresh.applied, plan: planOf(user), planExpiresAt: planExpiryMs(user) ? new Date(planExpiryMs(user)).toISOString() : null, paidUntil: planExpiryMs(user), status: fresh.status });
    }

    /* ---- legacy root Paynow return (signed POST -> poll + settle) ---- */
    if (route === '/api/paynow/return' && method === 'POST') {
        const text = (await readBody(req)).toString('utf8');
        const pairs = parsePaynowPairs(text);
        if (!paynowReady() || !paynowHashValid(pairs)) return json(res, 403, { error: 'Paynow confirmation signature is invalid. No plan was activated.' });
        const m = Object.fromEntries(pairs);
        const order = db.payments.find(p => p.reference === String(m.reference || ''));
        if (!order) return json(res, 404, { error: 'Payment not found.' });
        try {
            const confirmed = await paynowPoll(order.pollurl || m.pollurl);
            settlePaynowOrder(order.reference, confirmed.status, confirmed.paynowreference, confirmed.amount);
        } catch (e) { return json(res, 502, { error: 'Could not confirm with Paynow yet.' }); }
        const fresh = db.payments.find(p => p.reference === order.reference);
        const owner = db.users[fresh.email];
        return json(res, 200, { ok: true, paid: !!fresh.applied, plan: owner ? planOf(owner) : canonicalPlanId(fresh.plan), paidUntil: owner ? planExpiryMs(owner) : null, redirect: '/index.html' });
    }


    /* ================= canonical routes: plans / payments / sync / generation ================= */
    const reserveChatOrReply = (user) => {
        if (!OPENAI_KEY && !polliEnvKeys().length) { json(res, 503, { error: 'AI provider is not configured. Add OPENAI_API_KEY to .env and restart the server.' }); return false; }
        if (spendBlocked()) { json(res, 503, { error: 'AI requests are temporarily paused by administrator spending controls.' }); return false; }
        const plan = planOf(user); const lim = PLAN_LIMITS[plan];
        const mt = userMonthTokens(user.email);
        if (mt.inputTokens >= lim.monthlyInputTokens || mt.outputTokens >= lim.monthlyOutputTokens) {
            json(res, 429, { success: false, error: 'Monthly token allowance reached. Upgrade your plan.', planLabel: PLAN_LABELS[plan] }, { 'X-Usage-Limit': '1' }); return false;
        }
        const used = usageOf(user.id, 'chat');
        if (used >= lim.chat) { json(res, 429, { success: false, error: 'Daily limit reached. Upgrade your plan for more generations.', limit: lim.chat, planLabel: PLAN_LABELS[plan], plan }, { 'X-Usage-Limit': '1', 'X-Usage-Plan': plan }); return false; }
        bumpUsage(user.id, 'chat');
        return true;
    };

    /* ---- plans catalog (same for every client) ---- */
    if (route === '/api/plans' && method === 'GET') {
        return json(res, 200, {
            plans: PLAN_CATALOG.map(pl => Object.assign({}, pl, { limits: PLAN_LIMITS[pl.id] })),
            paynowConfigured: paynowReady(),
            planDays: 30,
            methods: PAYMENT_METHODS.slice()
        });
    }

    /* ---- Paynow: initiate / status / history / webhook / return ---- */
    if (route === '/api/payments/paynow/initiate' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const out = await paynowInitiateCore(user, { plan: b.plan, method: b.method, phone: b.phone, email: user.email });
        return json(res, out.code, out.body);
    }
    if (route.indexOf('/api/payments/paynow/status/') === 0 && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        const reference = decodeURIComponent(route.slice('/api/payments/paynow/status/'.length)).slice(0, 120);
        const order = db.payments.find(x => x.reference === reference && x.email === user.email);
        if (!order) return json(res, 404, { error: 'Payment order not found.' });
        if (!order.applied && paynowOrderState(order) === 'pending' && order.pollurl && Date.now() - Number(order.lastPolledAt || 0) > 3500) {
            order.lastPolledAt = Date.now(); saveDb();
            try { const m = await paynowPoll(order.pollurl); settlePaynowOrder(order.reference, m.status, m.paynowreference, m.amount); }
            catch (e) { console.error('[paynow poll]', order.reference, e.message); }
        }
        const fresh = db.payments.find(x => x.reference === reference);
        const freshUser = db.users[user.email];
        return json(res, 200, {
            reference: fresh.reference, status: fresh.applied ? 'paid' : fresh.status, state: paynowOrderState(fresh),
            paid: !!fresh.applied, plan: canonicalPlanId(fresh.plan), planLabel: PLAN_LABELS[canonicalPlanId(fresh.plan)] || canonicalPlanId(fresh.plan),
            amountUsd: Number(fresh.amount != null ? fresh.amount : fresh.amountUsd),
            user: publicUser(freshUser), usage: usageSnapshot(freshUser)
        });
    }
    if (route === '/api/payments/history' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        const history = db.payments.filter(x => x.email === user.email).slice(0, 50).map(paymentView);
        return json(res, 200, { history });
    }
    if (route === '/api/payments/paynow/webhook' && method === 'POST') {
        const text = (await readBody(req)).toString('utf8');
        const pairs = parsePaynowPairs(text);
        if (!paynowReady() || !paynowHashValid(pairs)) { res.writeHead(401, { 'Content-Type': 'text/plain' }); return res.end('Invalid hash'); }
        const m = Object.fromEntries(pairs);
        const order = db.payments.find(x => x.reference === String(m.reference || ''));
        if (!order) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Order not found'); }
        try {
            const confirmed = await paynowPoll(order.pollurl || m.pollurl);
            settlePaynowOrder(order.reference, confirmed.status, confirmed.paynowreference, confirmed.amount);
        } catch (e) { console.error('[paynow webhook]', order.reference, e.message); res.writeHead(502, { 'Content-Type': 'text/plain' }); return res.end('Retry'); }
        res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('OK');
    }
    if (route === '/api/payments/paynow/return' && method === 'GET') {
        const ref = escHtml(String(url.searchParams.get('ref') || '').slice(0, 80));
        const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Blubrands payment</title></head>'
            + '<body style="margin:0;background:#000;color:#fff;font-family:system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center;padding:24px">'
            + '<div><h1 style="font-size:22px;margin:0 0 12px">Thanks — we\'re confirming your payment</h1>'
            + '<p style="color:#bbb;line-height:1.5;margin:0 0 24px">Go back to the Blubrands app. Your plan switches on as soon as Paynow confirms the payment, usually within a minute.</p>'
            + '<a href="sixminds://paynow-return?ref=' + ref + '" style="display:inline-block;background:#fff;color:#000;border-radius:999px;padding:14px 26px;font-weight:700;text-decoration:none;margin-right:8px">Open SixMinds app</a>'
            + '<a href="/" style="display:inline-block;background:#2a12cf;color:#fff;border-radius:999px;padding:14px 26px;font-weight:700;text-decoration:none">Back to Blubrands Ai</a></div></body></html>';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(html);
    }

    /* ---- conversations (synced per account; desktop + mobile shapes are
       stored with mirrored role/text/images fields by each client) ---- */
    if (route === '/api/conversations' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        const conversations = Object.values(db.conversations[user.email] || {})
            .sort((a, b) => ((b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
        return json(res, 200, { conversations });
    }
    if (route === '/api/conversations' && method === 'DELETE') {
        const user = mustAuth(req, res); if (!user) return;
        db.conversations[user.email] = {}; saveDb();
        return json(res, 200, { ok: true });
    }
    if (route.indexOf('/api/conversations/') === 0 && (method === 'PUT' || method === 'DELETE')) {
        const user = mustAuth(req, res); if (!user) return;
        const id = decodeURIComponent(route.slice('/api/conversations/'.length)).slice(0, 120);
        if (!id) return json(res, 400, { error: 'Conversation id is required.' });
        const store = db.conversations[user.email] = db.conversations[user.email] || {};
        if (method === 'DELETE') { delete store[id]; saveDb(); return json(res, 200, { ok: true }); }
        const b = parseJson(await readBody(req, 20 * 1024 * 1024));
        const existing = store[id];
        const messages = (Array.isArray(b.messages) ? b.messages.slice(-200) : []);
        const messagesJson = JSON.stringify(messages);
        if (Buffer.byteLength(messagesJson, 'utf8') > 8 * 1024 * 1024) return json(res, 413, { error: 'That conversation is too large to sync (max 8 MB).' });
        const stats = storageStats(user);
        if (!existing && stats.usedBytes + Buffer.byteLength(messagesJson, 'utf8') > stats.limitBytes) {
            return json(res, 413, { error: 'Storage limit reached (' + stats.limitGb + ' GB). Upgrade for more storage.', storageLimit: true, storage: stats });
        }
        const now = Date.now();
        store[id] = {
            id, title: String(b.title || 'New session').trim().slice(0, 140) || 'New session', messages,
            pinned: !!b.pinned, archived: !!b.archived,
            createdAt: Number(b.createdAt) || (existing && existing.createdAt) || now,
            updatedAt: Number(b.updatedAt) || now
        };
        saveDb();
        return json(res, 200, { ok: true, id, pinned: !!b.pinned, archived: !!b.archived, updatedAt: store[id].updatedAt });
    }

    /* ---- notebooks ---- */
    const notebookView = (n) => ({ id: n.id, title: n.title, template: n.template || 'organise', instructions: n.instructions || '', sources: n.sources || [], pinned: !!n.pinned, createdAt: n.createdAt || null });
    if (route === '/api/notebooks' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        const notebooks = Object.values(db.notebooks[user.email] || {}).sort((a, b) => ((b.pinned ? 1 : 0) - (a.pinned ? 1 : 0))).map(notebookView);
        return json(res, 200, { notebooks });
    }
    if (route === '/api/notebooks' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const title = String(b.title || '').trim().slice(0, 80);
        if (!title) return json(res, 400, { error: 'Notebook title is required.' });
        const id = String(b.id || ('nb_' + crypto.randomBytes(6).toString('hex'))).slice(0, 80);
        const store = db.notebooks[user.email] = db.notebooks[user.email] || {};
        store[id] = {
            id, title,
            template: String(b.template || 'organise').slice(0, 40),
            instructions: String(b.instructions || '').slice(0, 2000),
            sources: Array.isArray(b.sources) ? b.sources.slice(0, 50) : [],
            pinned: !!b.pinned, createdAt: Number(b.createdAt) || Date.now()
        };
        saveDb();
        return json(res, 201, { notebook: notebookView(store[id]) });
    }
    if (route.indexOf('/api/notebooks/') === 0 && (method === 'PUT' || method === 'DELETE')) {
        const user = mustAuth(req, res); if (!user) return;
        const id = decodeURIComponent(route.slice('/api/notebooks/'.length)).slice(0, 80);
        const store = db.notebooks[user.email] = db.notebooks[user.email] || {};
        if (method === 'DELETE') { delete store[id]; saveDb(); return json(res, 200, { ok: true }); }
        const existing = store[id];
        if (!existing) return json(res, 404, { error: 'Notebook not found.' });
        const b = parseJson(await readBody(req));
        if (b.title !== undefined) existing.title = String(b.title).trim().slice(0, 80) || existing.title;
        if (b.template !== undefined) existing.template = String(b.template).slice(0, 40);
        if (b.instructions !== undefined) existing.instructions = String(b.instructions).slice(0, 2000);
        if (Array.isArray(b.sources)) existing.sources = b.sources.slice(0, 50);
        if (b.pinned !== undefined) existing.pinned = !!b.pinned;
        saveDb();
        return json(res, 200, { ok: true, notebook: notebookView(existing) });
    }

    /* ---- scheduled tasks ---- */
    if (route === '/api/scheduled' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        return json(res, 200, { tasks: db.scheduled[user.email] || [] });
    }
    if (route === '/api/scheduled' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const title = String(b.title || '').trim().slice(0, 100);
        if (!title) return json(res, 400, { error: 'Task title is required.' });
        const task = { id: String(b.id || ('sch_' + crypto.randomBytes(6).toString('hex'))), title, prompt: String(b.prompt || title).trim().slice(0, 1000), schedule_label: String(b.scheduleLabel || b.schedule_label || 'Daily · 09:00').slice(0, 60), created_at: new Date().toISOString() };
        db.scheduled[user.email] = db.scheduled[user.email] || [];
        db.scheduled[user.email].unshift(task);
        saveDb();
        return json(res, 201, { task });
    }
    if (route.indexOf('/api/scheduled/') === 0 && method === 'DELETE') {
        const user = mustAuth(req, res); if (!user) return;
        const id = decodeURIComponent(route.slice('/api/scheduled/'.length));
        db.scheduled[user.email] = (db.scheduled[user.email] || []).filter(x => x.id !== id);
        saveDb();
        return json(res, 200, { ok: true });
    }

    /* ---- preferences + storage + library + avatar ---- */
    if (route === '/api/preferences' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        if (!db.preferences[user.email]) return json(res, 200, { preferences: null });
        return json(res, 200, { preferences: prefView(user.email) });
    }
    if (route === '/api/preferences' && method === 'PUT') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const cur = Object.assign({}, PREF_DEFAULTS, db.preferences[user.email] || {});
        const pick = (camel, snake) => (b[camel] !== undefined ? b[camel] : b[snake]);
        const theme = pick('themePref', 'theme_pref'); if (theme !== undefined) cur.themePref = String(theme).slice(0, 40);
        const notif = pick('notificationsEnabled', 'notifications_enabled'); if (notif !== undefined) cur.notificationsEnabled = !!notif;
        const persona = pick('customPersona', 'custom_persona'); if (persona !== undefined) cur.customPersona = String(persona).slice(0, 2000);
        const color = pick('avatarColor', 'avatar_color'); if (color !== undefined) cur.avatarColor = String(color).slice(0, 20);
        const avatar = pick('avatarUri', 'avatar_uri');
        if (avatar !== undefined) cur.avatarUri = (typeof avatar === 'string' && avatar.length <= 2800000) ? avatar : (avatar ? cur.avatarUri : null);
        const mode = pick('defaultTaskMode', 'default_task_mode'); if (mode !== undefined) cur.defaultTaskMode = String(mode).slice(0, 20);
        const speak = pick('autoSpeakReplies', 'auto_speak_replies'); if (speak !== undefined) cur.autoSpeakReplies = !!speak;
        const rate = pick('speechRate', 'speech_rate'); if (rate !== undefined) cur.speechRate = Math.max(0.5, Math.min(2.0, Number(rate) || 1.0));
        const aspect = pick('mediaAspect', 'media_aspect'); if (aspect !== undefined) cur.mediaAspect = String(aspect).slice(0, 40);
        db.preferences[user.email] = cur;
        saveDb();
        return json(res, 200, { ok: true, preferences: prefView(user.email) });
    }
    if (route === '/api/storage' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        return json(res, 200, { storage: storageStats(user), plan: planOf(user) });
    }
    if (route === '/api/library' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        return json(res, 200, { items: (db.library[user.email] || []).slice(0, 200) });
    }
    if (route === '/api/library' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const kind = String(b.kind || 'doc');
        if (!['doc', 'style', 'media'].includes(kind)) return json(res, 400, { error: 'Invalid library item kind.' });
        // Media items carry data-URL images (~1-3 MB chars) — the old 20k cap
        // decapitated every synced image. Docs/styles keep the tighter cap.
        const contentCap = kind === 'media' ? 3500000 : 20000;
        const item = { id: 'lib_' + crypto.randomBytes(6).toString('hex'), kind, title: String(b.title || 'Untitled').trim().slice(0, 120), content: String(b.content || '').slice(0, contentCap), created_at: new Date().toISOString() };
        db.library[user.email] = db.library[user.email] || [];
        db.library[user.email].unshift(item);
        saveDb();
        return json(res, 201, { item });
    }
    if (route.indexOf('/api/library/') === 0 && method === 'DELETE') {
        const user = mustAuth(req, res); if (!user) return;
        const id = decodeURIComponent(route.slice('/api/library/'.length));
        db.library[user.email] = (db.library[user.email] || []).filter(x => x.id !== id);
        saveDb();
        return json(res, 200, { ok: true });
    }
    if (route === '/api/user/avatar' && method === 'PUT') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const raw = String(b.imageData || b.avatarData || '').trim();
        const m = raw.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i);
        if (!m) return json(res, 400, { error: 'Unsupported image format. Use JPEG, PNG, or WebP.' });
        if (raw.length > 2800000) return json(res, 413, { error: 'Avatar image is too large (max ~2 MB).' });
        user.avatarData = raw;
        const p = db.preferences[user.email] = Object.assign({}, PREF_DEFAULTS, db.preferences[user.email] || {});
        p.avatarUri = raw;
        saveDb();
        return json(res, 200, { ok: true, avatarData: raw, user: publicUser(user) });
    }
    if (route === '/api/user/avatar' && method === 'DELETE') {
        const user = mustAuth(req, res); if (!user) return;
        user.avatarData = null;
        if (db.preferences[user.email]) db.preferences[user.email].avatarUri = null;
        saveDb();
        return json(res, 200, { ok: true, avatarData: null, user: publicUser(user) });
    }

    /* ---- knowledge / feedback / eval (learning engine, simplified) ---- */
    if (route === '/api/knowledge/learn' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const text = String(b.text || '').trim().slice(0, 1000);
        if (text.length < 3) return json(res, 400, { error: 'Nothing to learn from that text.' });
        const normalized = normalizeKnowledgeText(text);
        if (db.knowledge.some(k => k.userId === user.email && k.scope === 'personal' && k.normalized === normalized)) return json(res, 200, { ok: true, deduped: true });
        const item = { id: 'k_' + crypto.randomBytes(6).toString('hex'), userId: user.email, scope: 'personal', category: 'fact', originalText: text, normalized, topicKey: knowledgeTopicKey(normalized), verification_status: 'unverified', useCount: 0, createdAt: Date.now() };
        db.knowledge.push(item); saveDb();
        return json(res, 200, { ok: true, item: knowledgeView(item, user.email) });
    }
    if (route === '/api/knowledge' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const text = String(b.text || '').trim().slice(0, 1000);
        if (text.length < 3) return json(res, 400, { error: 'Knowledge text is too short.' });
        const scope = ['personal', 'shared', 'system'].includes(b.scope) ? b.scope : 'personal';
        const normalized = normalizeKnowledgeText(text);
        const item = { id: 'k_' + crypto.randomBytes(6).toString('hex'), userId: user.email, scope, category: String(b.category || 'fact').slice(0, 40), originalText: text, normalized, topicKey: knowledgeTopicKey(normalized), verification_status: scope === 'shared' ? 'pending_review' : 'unverified', useCount: 0, createdAt: Date.now() };
        db.knowledge.push(item); saveDb();
        return json(res, 201, { ok: true, item: knowledgeView(item, user.email) });
    }
    if (route === '/api/knowledge/relevant' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        const q = normalizeKnowledgeText(url.searchParams.get('q') || '');
        const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit')) || 6));
        const qtokens = new Set(knowledgeTokens(q));
        const scored = db.knowledge
            .filter(k => k.userId === user.email || k.scope === 'system' || (k.scope === 'shared' && k.verification_status === 'verified'))
            .map(k => ({ k, score: knowledgeTokens(k.normalized).reduce((n, w) => n + (qtokens.has(w) ? 1 : 0), 0) }))
            .filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
        scored.forEach(x => { x.k.useCount = (x.k.useCount || 0) + 1; });
        if (scored.length) saveDb();
        return json(res, 200, { items: scored.map(x => knowledgeView(x.k, user.email)) });
    }
    if (route === '/api/knowledge' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        const scope = url.searchParams.get('scope') || 'all';
        const status = url.searchParams.get('status') || '';
        let items = db.knowledge.filter(k => k.userId === user.email || k.scope === 'system' || (k.scope === 'shared' && k.verification_status === 'verified'));
        if (scope !== 'all') items = items.filter(k => k.scope === scope);
        if (status) items = items.filter(k => k.verification_status === status);
        items = items.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 200);
        return json(res, 200, { items: items.map(k => knowledgeView(k, user.email)) });
    }
    if (route.indexOf('/api/knowledge/') === 0 && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const rest = route.slice('/api/knowledge/'.length);
        const mCorrect = rest.match(/^([^/]+)\/correct$/);
        const mVerify = rest.match(/^([^/]+)\/verify$/);
        const b = parseJson(await readBody(req));
        if (mCorrect) {
            const old = db.knowledge.find(k => k.id === decodeURIComponent(mCorrect[1]));
            if (!old || old.userId !== user.email) return json(res, 404, { error: 'Knowledge entry not found.' });
            const text = String(b.correction || '').trim().slice(0, 1000);
            if (text.length < 3) return json(res, 400, { error: 'Correction is too short.' });
            old.verification_status = 'superseded';
            const normalized = normalizeKnowledgeText(text);
            const item = { id: 'k_' + crypto.randomBytes(6).toString('hex'), userId: user.email, scope: old.scope, category: 'correction', originalText: text, normalized, topicKey: knowledgeTopicKey(normalized), verification_status: old.scope === 'shared' ? 'pending_review' : 'unverified', useCount: 0, createdAt: Date.now() };
            db.knowledge.push(item); saveDb();
            return json(res, 200, { ok: true, item: knowledgeView(item, user.email) });
        }
        if (mVerify) {
            const item = db.knowledge.find(k => k.id === decodeURIComponent(mVerify[1]));
            if (!item) return json(res, 404, { error: 'Knowledge entry not found.' });
            if (item.userId !== user.email && !isAdminFor(user)) return json(res, 403, { error: 'Only the owner or an admin can verify this entry.' });
            item.verification_status = 'verified'; saveDb();
            return json(res, 200, { ok: true, item: knowledgeView(item, user.email) });
        }
        return json(res, 404, { error: 'Unknown knowledge action.' });
    }
    if (route.indexOf('/api/knowledge/') === 0 && method === 'DELETE') {
        const user = mustAuth(req, res); if (!user) return;
        const id = decodeURIComponent(route.slice('/api/knowledge/'.length));
        const idx = db.knowledge.findIndex(k => k.id === id && k.userId === user.email);
        if (idx < 0) return json(res, 404, { error: 'Knowledge entry not found.' });
        db.knowledge.splice(idx, 1); saveDb();
        return json(res, 200, { ok: true });
    }
    if (route === '/api/feedback' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const ev = {
            id: 'fb_' + crypto.randomBytes(6).toString('hex'), userId: user.email,
            kind: String(b.kind || 'rating').slice(0, 40), rating: Number(b.rating) || 0,
            explanation: String(b.explanation || '').slice(0, 2000),
            conversationId: b.conversationId ? String(b.conversationId).slice(0, 120) : null,
            messageId: b.messageId ? String(b.messageId).slice(0, 120) : null,
            createdAt: Date.now()
        };
        db.feedback.push(ev);
        const teachText = String(b.teachText || '').trim().slice(0, 1000);
        if (teachText.length >= 3) {
            const normalized = normalizeKnowledgeText(teachText);
            if (!db.knowledge.some(k => k.userId === user.email && k.scope === 'personal' && k.normalized === normalized)) {
                db.knowledge.push({ id: 'k_' + crypto.randomBytes(6).toString('hex'), userId: user.email, scope: 'personal', category: 'instruction', originalText: teachText, normalized, topicKey: knowledgeTopicKey(normalized), verification_status: 'unverified', useCount: 0, createdAt: Date.now() });
            }
        }
        saveDb();
        return json(res, 200, { ok: true });
    }
    if (route === '/api/eval/report' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        const byScope = { personal: 0, shared: 0, system: 0 };
        db.knowledge.forEach(k => { if (byScope[k.scope] !== undefined) byScope[k.scope]++; });
        const fb = db.feedback;
        const byKind = {};
        fb.forEach(f => { byKind[f.kind] = (byKind[f.kind] || 0) + 1; });
        const tasksByStatus = { proposed: 0, approved: 0, done: 0, rejected: 0 };
        db.evalTasks.forEach(tk => { if (tasksByStatus[tk.status] !== undefined) tasksByStatus[tk.status]++; });
        const weaknesses = Object.entries(byKind).filter(([, n]) => n >= 3).map(([kind, n]) => ({
            key: kind, label: 'Repeated ' + kind + ' feedback', evidenceCount: n,
            likelyCause: 'Multiple users reported the same issue (' + kind + ').',
            proposedImprovement: 'Review recent ' + kind + ' reports and ship a targeted fix.',
            testingRequirements: 'Reproduce the reported pattern, apply the fix, and verify with a follow-up eval session.',
            examples: fb.filter(f => f.kind === kind && f.explanation).slice(0, 3).map(f => f.explanation)
        }));
        return json(res, 200, {
            counts: {
                knowledgeByScope: byScope,
                corrections: db.knowledge.filter(k => k.category === 'correction').length + (byKind.correct || 0),
                pendingShared: db.knowledge.filter(k => k.scope === 'shared' && k.verification_status === 'pending_review').length,
                feedbackPositive: fb.filter(f => f.rating > 0).length,
                feedbackNegative: fb.filter(f => f.rating < 0).length,
                feedbackProblems: byKind.report_problem || 0,
                feedbackTotal: fb.length,
                tasksByStatus
            },
            weaknesses
        });
    }
    if (route === '/api/eval/session' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        await readBody(req).catch(() => Buffer.alloc(0));
        const byKind = {};
        db.feedback.forEach(f => { byKind[f.kind] = (byKind[f.kind] || 0) + 1; });
        const created = [];
        for (const [kind, n] of Object.entries(byKind)) {
            if (n >= 3 && !db.evalTasks.some(tk => tk.weakness_key === kind && tk.status === 'proposed')) {
                const task = { id: 'task_' + crypto.randomBytes(6).toString('hex'), weakness_key: kind, title: 'Address repeated ' + kind + ' feedback', evidence: n + ' event(s)', status: 'proposed', created_at: new Date().toISOString() };
                db.evalTasks.push(task); created.push(task);
            }
        }
        if (created.length) saveDb();
        return json(res, 200, { ok: true, created });
    }
    if (route === '/api/eval/tasks' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        return json(res, 200, { tasks: db.evalTasks.map(tk => ({ id: tk.id, weaknessKey: tk.weakness_key, title: tk.title, evidence: tk.evidence || '', status: tk.status, createdAt: tk.created_at })) });
    }
    if (route.indexOf('/api/eval/tasks/') === 0 && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const rest = route.slice('/api/eval/tasks/'.length);
        const m = rest.match(/^([^/]+)\/status$/);
        if (!m) return json(res, 404, { error: 'Unknown task action.' });
        const b = parseJson(await readBody(req));
        const task = db.evalTasks.find(tk => tk.id === decodeURIComponent(m[1]));
        if (!task) return json(res, 404, { error: 'Task not found.' });
        if (['proposed', 'approved', 'done', 'rejected'].includes(b.status)) task.status = b.status;
        saveDb();
        return json(res, 200, { ok: true, task: { id: task.id, weaknessKey: task.weakness_key, title: task.title, status: task.status } });
    }

    /* ---- admin spend controls ---- */
    if (route === '/api/admin/overview' && method === 'GET') {
        if (!adminGuard(req, res)) return;
        const mk = today().slice(0, 7);
        let tokensMonth = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0, requests: 0 };
        for (const per of Object.values(db.userTokens || {})) {
            const r = per[mk]; if (!r) continue;
            tokensMonth.inputTokens += r.inputTokens || 0; tokensMonth.cachedInputTokens += r.cachedInputTokens || 0;
            tokensMonth.outputTokens += r.outputTokens || 0; tokensMonth.costUsd += r.costUsd || 0; tokensMonth.requests += 1;
        }
        tokensMonth.costUsd = Number(tokensMonth.costUsd.toFixed(6));
        const spend = aiSpend();
        let requestsToday = 0;
        const dayUse = db.usage[today()] || {};
        for (const counters of Object.values(dayUse)) requestsToday += (counters.chat || 0) + (counters.image || 0) + (counters.video || 0);
        return json(res, 200, {
            totalUsers: Object.keys(db.users).length,
            requestsToday,
            monthKey: mk,
            tokensMonth: Object.assign({}, tokensMonth, { requests: spend.requests || tokensMonth.requests }),
            budget: {
                spentMonthUsd: spend.usd || 0, globalBudgetUsd: GLOBAL_BUDGET_USD,
                budgetUsedPercent: GLOBAL_BUDGET_USD > 0 ? Math.round(((spend.usd || 0) / GLOBAL_BUDGET_USD) * 100) : 0,
                killSwitchActive: spendBlocked()
            }
        });
    }
    if (route === '/api/admin/alerts' && method === 'GET') {
        if (!adminGuard(req, res)) return;
        const spend = aiSpend();
        const alerts = (spend.alerts || []).slice().sort((a, b) => b - a).map(t => ({ threshold_pct: t, spent_usd: spend.usd || 0, budget_usd: GLOBAL_BUDGET_USD, month_key: spend.month, created_at: null }));
        return json(res, 200, { alerts });
    }
    if (route === '/api/admin/kill-switch' && method === 'POST') {
        if (!adminGuard(req, res)) return;
        const b = parseJson(await readBody(req));
        db.meta.killSwitch = !!b.active;
        saveDb();
        return json(res, 200, { ok: true, killSwitchActive: spendBlocked() });
    }

    /* ---- connectors (catalog + custom + credential vault) ---- */
    if (route === '/api/connectors' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        const box = db.connectors[user.email] = db.connectors[user.email] || { custom: [], providers: {} };
        const connectors = CONNECTOR_CATALOG.map(c => Object.assign({}, c, { configured: connectorConfigured(c), connected: !!box.providers[c.id], type: 'oauth' }));
        box.custom.forEach(c => connectors.push({ id: c.id, name: c.name, type: 'custom', connected: true, configured: true, serverUrl: c.server_url || undefined }));
        return json(res, 200, { connectors });
    }
    if (route === '/api/connectors/custom' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const name = String(b.name || '').trim().slice(0, 80);
        const surl = String(b.url || '').trim();
        let parsed = null;
        try { parsed = new URL(surl); } catch (e) {}
        if (name.length < 2 || !parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) return json(res, 400, { error: 'Enter a name and a valid HTTPS server URL.' });
        const id = 'custom:' + crypto.createHash('sha256').update(surl).digest('hex').slice(0, 24);
        const box = db.connectors[user.email] = db.connectors[user.email] || { custom: [], providers: {} };
        box.custom = box.custom.filter(c => c.id !== id);
        box.custom.push({ id, name, server_url: surl });
        saveDb();
        return json(res, 201, { ok: true, id });
    }
    if (route.indexOf('/api/connectors/') === 0 && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const rest = route.slice('/api/connectors/'.length);
        const b = parseJson(await readBody(req));
        if (rest.endsWith('/credentials')) {
            const provider = decodeURIComponent(rest.slice(0, -'/credentials'.length)).trim().toLowerCase().replace(/[^a-z0-9:_-]/g, '').slice(0, 64);
            if (!provider) return json(res, 400, { error: 'Invalid connector provider.' });
            const displayName = String(b.displayName || provider).trim().slice(0, 80);
            const account = String(b.account || '').trim().slice(0, 160);
            const secret = String(b.secret || '').trim().slice(0, 512);
            if (!account || secret.length < 4) return json(res, 400, { error: 'Enter your account email/username and a valid access token, API key, or app password.' });
            if (!/^[0-9a-f]{64}$/i.test(process.env.CONNECTOR_ENCRYPTION_KEY || '')) {
                return json(res, 503, { error: 'Secure credential storage requires CONNECTOR_ENCRYPTION_KEY (64 hex chars) in .env. Restart the server after adding it.' });
            }
            const box = db.connectors[user.email] = db.connectors[user.email] || { custom: [], providers: {} };
            box.providers[provider] = { displayName, account, encrypted: encryptSecret({ method: 'credentials', account, secret, linkedAt: new Date().toISOString() }), linkedAt: Date.now() };
            saveDb();
            return json(res, 200, { ok: true, provider, displayName, account, connected: true });
        }
        if (rest.endsWith('/connect')) {
            const provider = decodeURIComponent(rest.slice(0, -'/connect'.length));
            const cat = CONNECTOR_CATALOG.find(c => c.id === provider);
            if (!cat) return json(res, 404, { error: 'Unknown connector.' });
            if (!connectorConfigured(cat)) return json(res, 503, { error: cat.name + ' is not configured yet. Add ' + cat.env + '_CLIENT_ID, ' + cat.env + '_CLIENT_SECRET, PUBLIC_BASE_URL and CONNECTOR_ENCRYPTION_KEY to .env.' });
            return json(res, 503, { error: 'OAuth connect is not enabled on this backend build yet. Use credentials or a custom HTTPS connector instead.' });
        }
        return json(res, 404, { error: 'Unknown connector action.' });
    }
    if (route.indexOf('/api/connectors/') === 0 && method === 'DELETE') {
        const user = mustAuth(req, res); if (!user) return;
        const id = decodeURIComponent(route.slice('/api/connectors/'.length));
        const box = db.connectors[user.email] = db.connectors[user.email] || { custom: [], providers: {} };
        box.custom = box.custom.filter(c => c.id !== id);
        delete box.providers[id];
        saveDb();
        return json(res, 200, { ok: true });
    }

    /* ---- site fetch / web search / file extract / transcribe ---- */
    if (route === '/api/site-info' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const rawUrls = Array.isArray(b.urls) ? b.urls : (b.url ? [b.url] : []);
        const results = [];
        for (const raw of rawUrls.slice(0, 3)) {
            let u;
            try { u = assertPublicHttpUrl(new URL(/^https?:\/\//i.test(String(raw)) ? String(raw) : 'https://' + String(raw))); } catch (e) { continue; }
            try {
                const r = await fetch(u.toString(), { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BlubrandsBot/1.0)' }, signal: AbortSignal.timeout(15000) });
                if (!r.ok) continue;
                const html = await r.text();
                const conv = htmlToText(html);
                results.push({ url: u.toString(), finalUrl: r.url || u.toString(), title: conv.title, text: conv.text.slice(0, 12000) });
            } catch (e) { /* skip failed fetch */ }
        }
        return json(res, 200, { results });
    }
    if (route === '/api/web-search' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        const query = String(b.query || '').trim().slice(0, 200);
        if (query.length < 2) return json(res, 400, { error: 'Provide a search query.' });
        const results = [];
        const seen = new Set();
        const push = (item) => {
            if (!item || !/^https?:\/\//i.test(item.url || '')) return;
            const key = item.url.toLowerCase();
            if (seen.has(key)) return;
            seen.add(key);
            results.push(Object.assign({}, item, { trusted: searchTrust(item.url) }));
        };
        const stripTags = (s) => decodeSearchEntities(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
        const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36';
        try {
            const r = await fetch('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query), { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': UA } });
            if (r.ok) {
                const html = await r.text();
                for (const chunk of html.split('result__a').slice(1, 11)) {
                    const hrefMatch = chunk.match(/href="[^"]*?[?&]uddg=([^&"]+)/);
                    if (!hrefMatch) continue;
                    let realUrl = '';
                    try { realUrl = decodeSearchEntities(decodeURIComponent(hrefMatch[1])); } catch (e) { continue; }
                    const titleMatch = chunk.match(/>([\s\S]*?)<\/a>/);
                    const snipMatch = chunk.match(/result__snippet[^>]*>([\s\S]*?)<\/a>/);
                    push({ title: stripTags(titleMatch && titleMatch[1] ? titleMatch[1] : '').slice(0, 160) || realUrl, url: realUrl, snippet: stripTags(snipMatch && snipMatch[1] ? snipMatch[1] : '').slice(0, 400), source: '' });
                }
            }
        } catch (e) { /* next source */ }
        if (!results.length) {
            try {
                const r = await fetch('https://api.duckduckgo.com/?q=' + encodeURIComponent(query) + '&format=json&no_html=1&skip_disambig=1', { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BlubrandsBot/1.0)' } });
                if (r.ok) {
                    const d = await r.json().catch(() => ({}));
                    if (d.AbstractText && d.AbstractURL) push({ title: String(d.Heading || 'Summary'), url: String(d.AbstractURL), snippet: String(d.AbstractText).slice(0, 400), source: String(d.AbstractSource || '') });
                    (d.RelatedTopics || []).slice(0, 6).forEach(rel => { if (rel && rel.FirstURL) push({ title: String(rel.Text || '').slice(0, 120), url: String(rel.FirstURL), snippet: String(rel.Text || '').slice(0, 400), source: '' }); });
                }
            } catch (e) { /* no results */ }
        }
        results.sort((a, b) => (b.trusted ? 1 : 0) - (a.trusted ? 1 : 0));
        return json(res, 200, { results: results.slice(0, 8) });
    }
    if (route === '/api/files/extract' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req, 20 * 1024 * 1024));
        if (!b || typeof b !== 'object') return json(res, 400, { error: 'Invalid request payload.' });
        const filename = (path.basename(String(b.filename || 'file')).replace(/[\x00-\x1f<>:"/\\|?*]+/g, '_') || 'file').slice(0, 200);
        if (typeof b.dataUri !== 'string' || !b.dataUri) return json(res, 400, { error: 'Expected base64 file content (data URI).' });
        if (b.dataUri.length > 17 * 1024 * 1024) return json(res, 413, { error: 'File is too large (max 12 MB).' });
        const m = b.dataUri.match(/^data:[^;,]+;base64,([A-Za-z0-9+/=\s]+)$/);
        if (!m) return json(res, 400, { error: 'Expected base64 file content (data URI).' });
        const buf = Buffer.from(m[1], 'base64');
        if (!buf.length) return json(res, 400, { error: 'The attached file is empty.' });
        if (buf.length > 12 * 1024 * 1024) return json(res, 413, { error: 'File is too large (max 12 MB).' });
        try {
            const out = extractUploaded(filename, buf);
            return json(res, 200, Object.assign({ filename, size: buf.length }, out));
        } catch (e) {
            return json(res, e.unsupported ? 415 : 422, { error: String(e.message || 'Could not read that file.') });
        }
    }
    if (route === '/api/transcribe' && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        if (spendBlocked()) return json(res, 503, { error: 'AI requests are temporarily paused by administrator spending controls.' });
        if (!OPENAI_KEY) return json(res, 503, { error: 'Voice transcription is not configured on the server (needs OPENAI_API_KEY).' });
        const ctype = String(req.headers['content-type'] || '');
        try {
            if (ctype.includes('multipart/form-data')) {
                const raw = await readBody(req, 25 * 1024 * 1024);
                const up = await fetch(OPENAI_BASE + '/v1/audio/transcriptions', {
                    method: 'POST',
                    headers: { Authorization: 'Bearer ' + OPENAI_KEY, 'Content-Type': ctype },
                    body: raw, signal: AbortSignal.timeout(120000)
                });
                const d = await up.json().catch(() => ({}));
                if (!up.ok) return json(res, 502, { error: (d.error && d.error.message) || ('Transcription provider returned HTTP ' + up.status + '.') });
                return json(res, 200, { text: String(d.text || '').trim() });
            }
            const b = parseJson(await readBody(req, 30 * 1024 * 1024));
            const mm = String(b.dataUri || '').match(/^data:([^;]+);base64,([\s\S]*)$/);
            if (!mm) return json(res, 400, { error: 'Expected base64 audio data.' });
            const audioBuf = Buffer.from(mm[2], 'base64');
            if (!audioBuf.length) return json(res, 400, { error: 'No audio file received.' });
            if (audioBuf.length > 25 * 1024 * 1024) return json(res, 413, { error: 'Recording too large (max 25 MB).' });
            const audioName = String(b.filename || 'voice-note.m4a');
            const audioMime = mm[1] || 'audio/m4a';
            const primaryModel = process.env.TRANSCRIBE_MODEL || 'gpt-4o-mini-transcribe';
            const mkForm = (model) => { const f = new FormData(); f.append('file', new Blob([audioBuf], { type: audioMime }), audioName); f.append('model', model); return f; };
            let r = await fetch(OPENAI_BASE + '/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + OPENAI_KEY }, body: mkForm(primaryModel), signal: AbortSignal.timeout(120000) });
            if (!r.ok && primaryModel !== 'whisper-1') {
                r = await fetch(OPENAI_BASE + '/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + OPENAI_KEY }, body: mkForm('whisper-1'), signal: AbortSignal.timeout(120000) });
            }
            const d = await r.json().catch(() => ({}));
            if (!r.ok) return json(res, 502, { error: (d.error && d.error.message) || ('Transcription provider returned HTTP ' + r.status + '.') });
            return json(res, 200, { text: String(d.text || '').trim() });
        } catch (e) {
            return json(res, 502, { error: 'Transcription failed: ' + (e && e.message ? e.message : 'network error') });
        }
    }

    /* ---- file generation + artifacts ---- */
    if (route.indexOf('/api/generate/') === 0 && method === 'POST') {
        const user = mustAuth(req, res); if (!user) return;
        const kind = decodeURIComponent(route.slice('/api/generate/'.length)).toLowerCase();
        const KINDS = ['document', 'pdf', 'spreadsheet', 'presentation', 'zip', 'html', 'diagram', 'chart'];
        if (!KINDS.includes(kind)) return json(res, 404, { success: false, error: 'Unknown generation kind.' });
        const b = parseJson(await readBody(req));
        const prompt = String(b.prompt || '').trim().slice(0, 4000);
        const context = String(b.context || '').slice(0, 6000);
        if (prompt.length < 3) return json(res, 400, { success: false, error: 'Describe what file to create.' });
        if (!reserveChatOrReply(user)) return;
        const refund = () => refundUsage(user.id, 'chat');
        const jobId = 'job_' + crypto.randomBytes(6).toString('hex');
        try {
            const userMsg = 'Request: ' + prompt + '\n\nConversation context (use established facts; do not invent missing contact details):\n' + (context || '(none)');
            let buf = null, titleForName = prompt;
            if (kind === 'diagram' || kind === 'chart') {
                const sys = kind === 'diagram'
                    ? 'You create clean technical diagrams. Reply with ONLY a complete valid SVG document (no markdown fences, no commentary). Dark background, clear labels, arrows showing flow.'
                    : 'You create data charts as SVG. Reply with ONLY a complete valid SVG document (no markdown fences, no commentary) with axes, labels and a title. Use values from the request/context only.';
                const rawSvg = await callLunaText(sys, userMsg, 4096, user);
                const a = rawSvg.indexOf('<svg'), z = rawSvg.lastIndexOf('</svg>');
                if (a < 0 || z < 0) throw new Error('Diagram generation did not return SVG.');
                buf = Buffer.from(rawSvg.slice(a, z + 6), 'utf8');
            } else {
                const systems = {
                    document: 'You generate structured document content. Reply with ONLY JSON: {"title":string,"sections":[{"heading":string,"paragraphs":[string],"bullets":[string],"table":{"headers":[string],"rows":[[string]]}}]}. Omit fields you do not need. Complete professional content, no placeholders. Use facts from the supplied context; never invent contact details that were not provided — omit them. At least two sections with full paragraphs.',
                    pdf: 'You generate structured document content. Reply with ONLY JSON: {"title":string,"sections":[{"heading":string,"paragraphs":[string],"bullets":[string],"table":{"headers":[string],"rows":[[string]]}}]}. Complete professional content, no placeholders.',
                    spreadsheet: 'You generate spreadsheet data. Reply with ONLY JSON: {"title":string,"headers":[string],"rows":[[string]]}. Fill every cell with realistic complete values from the request/context. No placeholders.',
                    presentation: 'You generate slide decks. Reply with ONLY JSON: {"title":string,"slides":[{"heading":string,"bullets":[string]}]}. 6-12 slides, concise complete bullets, no placeholders.',
                    html: 'You generate web page content. Reply with ONLY JSON: {"title":string,"sections":[{"heading":string,"paragraphs":[string],"bullets":[string]}]}. Complete copy, no placeholders.',
                    zip: 'You generate a small project package. Reply with ONLY JSON: {"title":string,"files":[{"name":string,"content":string}]}. Each file content complete and usable. Safe relative file names only.'
                };
                const tokCap = kind === 'zip' ? 8192 : 4096;
                const content = await callLunaJson(systems[kind], userMsg, tokCap, user);
                titleForName = content.title || prompt;
                if (kind === 'document' || kind === 'pdf' && false) { /* handled below */ }
                if (kind === 'document') buf = buildDocx(content);
                else if (kind === 'pdf') buf = buildPdf(content);
                else if (kind === 'spreadsheet') buf = buildXlsx(content);
                else if (kind === 'presentation') buf = buildPptx(content);
                else if (kind === 'html') buf = Buffer.from(buildHtmlDoc(content), 'utf8');
                else if (kind === 'zip') {
                    const files = (Array.isArray(content.files) && content.files.length)
                        ? content.files.map(f => ({ name: String(f.name || 'file.txt').replace(/[^a-zA-Z0-9._/-]/g, '_').replace(/^\.+/g, '').slice(0, 120) || 'file.txt', data: String(f.content || '') }))
                        : [{ name: genSlug(titleForName) + '.md', data: markdownFromContent(content) }];
                    buf = buildStoreZip(files);
                }
            }
            if (!buf || buf.length < 64) throw new Error('Generated file was empty.');
            const [ext, mime] = genExtMime(kind);
            const filename = genSlug(titleForName) + '.' + ext;
            const artId = 'art_' + crypto.randomBytes(6).toString('hex');
            const art = { id: artId, userId: user.email, email: user.email, kind, filename, format: ext, mime, size: buf.length, contentB64: buf.toString('base64'), createdAt: Date.now() };
            db.artifacts[artId] = art;
            saveDb();
            return json(res, 200, { success: true, job_id: jobId, status: 'completed', message: 'Your file is ready.', artifacts: [artifactView(art)] });
        } catch (e) {
            refund();
            console.error('[generate]', kind, e.message);
            return json(res, e.statusCode === 503 ? 503 : 502, { success: false, job_id: jobId, status: 'failed', error: 'File generation failed.' });
        }
    }
    if (route === '/api/artifacts' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        const artifacts = Object.values(db.artifacts || {}).filter(a => a.email === user.email).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 50).map(artifactView);
        return json(res, 200, { artifacts });
    }
    if (route.indexOf('/api/artifacts/') === 0 && (method === 'GET' || method === 'DELETE')) {
        const user = mustAuth(req, res); if (!user) return;
        const rest = route.slice('/api/artifacts/'.length);
        if (method === 'GET' && !rest.endsWith('/download')) return json(res, 404, { error: 'Unknown artifact route.' });
        const id = decodeURIComponent(method === 'GET' ? rest.slice(0, -'/download'.length) : rest).slice(0, 120);
        const art = db.artifacts[id];
        if (!art || art.email !== user.email) return json(res, 404, { error: 'File not found.' });
        if (method === 'DELETE') { delete db.artifacts[id]; saveDb(); return json(res, 200, { ok: true }); }
        if (!art.contentB64) return json(res, 404, { error: 'File data is no longer available.' });
        const data = Buffer.from(art.contentB64, 'base64');
        const inline = String(url.searchParams.get('inline') || '') === '1';
        res.writeHead(200, {
            'Content-Type': art.mime || 'application/octet-stream',
            'Content-Length': data.length,
            'Content-Disposition': (inline ? 'inline' : 'attachment') + '; filename="' + String(art.filename || 'file').replace(/"/g, '') + '"',
            'Cache-Control': 'no-store'
        });
        return res.end(data);
    }

    /* ---- edu resources + curricula ---- */
    if (route === '/api/edu/curricula' && method === 'GET') {
        const user = mustAuth(req, res); if (!user) return;
        const countries = (db.eduCountries && db.eduCountries.length) ? db.eduCountries : [
            { name: 'Zimbabwe', framework: 'ZIMSEC / Ministry of Primary and Secondary Education', authority: 'Ministry of Primary and Secondary Education', verification_status: 'unverified' },
            { name: 'South Africa', framework: 'CAPS', authority: 'Department of Basic Education', verification_status: 'unverified' },
            { name: 'Zambia', framework: 'Zambia Education Curriculum Framework', authority: 'Ministry of Education', verification_status: 'unverified' },
            { name: 'Botswana', framework: 'Botswana National Curriculum', authority: 'Ministry of Education and Skills Development', verification_status: 'unverified' },
            { name: 'Kenya', framework: 'CBC', authority: 'Kenya Institute of Curriculum Development', verification_status: 'unverified' }
        ];
        const country = String(url.searchParams.get('country') || 'Zimbabwe');
        const grade = String(url.searchParams.get('grade') || '');
        const subject = String(url.searchParams.get('subject') || '');
        const topics = (db.eduTopics || []).filter(tp => tp.country === country && (!grade || tp.grade === grade) && (!subject || tp.subject === subject)).slice(0, 100);
        return json(res, 200, {
            countries,
            levels: ['ECD', 'Primary', 'Secondary'],
            gradesByLevel: { ECD: ['ECD A', 'ECD B'], Primary: ['Grade 1', 'Grade 2', 'Grade 3', 'Grade 4', 'Grade 5', 'Grade 6', 'Grade 7'], Secondary: ['Form 1', 'Form 2', 'Form 3', 'Form 4', 'Form 5', 'Form 6'] },
            subjects: ['Mathematics', 'English Language', 'Shona', 'Ndebele', 'Science', 'Social Studies', 'Heritage Studies', 'Agriculture', 'ICT', 'Physics', 'Chemistry', 'Biology', 'Geography', 'History', 'Business Studies'],
            terms: [1, 2, 3],
            topics
        });
    }
    const EDU_ROUTES = { schemes: 'scheme', 'lesson-plans': 'lesson-plan', exams: 'exam', 'revision-packs': 'revision', textbooks: 'textbook', worksheets: 'worksheet' };
    if (route.indexOf('/api/edu/') === 0 && method === 'POST') {
        const eduKind = EDU_ROUTES[route.slice('/api/edu/'.length)];
        if (!eduKind) return json(res, 404, { success: false, error: 'Unknown education resource kind.' });
        const user = mustAuth(req, res); if (!user) return;
        const b = parseJson(await readBody(req));
        if (!reserveChatOrReply(user)) return;
        const refund = () => refundUsage(user.id, 'chat');
        const jobId = 'job_' + crypto.randomBytes(6).toString('hex');
        try {
            const edu = (b.edu && typeof b.edu === 'object') ? b.edu : {};
            const kindLabel = { scheme: 'scheme of work', 'lesson-plan': 'lesson plan', exam: 'practice examination', revision: 'revision pack', textbook: 'textbook chapter', worksheet: 'worksheet' }[eduKind] || eduKind;
            const userMsg = 'Create a complete ' + kindLabel + '.\nCountry: ' + (edu.country || 'Zimbabwe') + '\nLevel: ' + (edu.level || '') + '\nGrade: ' + (edu.grade || '') + '\nSubject: ' + (edu.subject || '') + '\nTerm: ' + (edu.term || '') + '\nWeeks: ' + (edu.weeks || '') + '\nTopic: ' + (edu.topic || '') + '\n\nTeacher request: ' + String(b.prompt || '').slice(0, 3000) + '\n\nContext:\n' + String(b.context || '').slice(0, 4000)
                + '\n\nWrite in Markdown with a clear title, objectives, sequenced sections, activities and a short assessment. Question marks in an exam must sum to the requested total if one was given.';
            const text = await callLunaText('You are an experienced curriculum-aligned teacher. Produce complete, classroom-ready resources in Markdown. Never claim official syllabus alignment; mark content provisional.', userMsg, 8192, user);
            const md = String(text || '').trim();
            if (md.length < 100) throw new Error('Generated resource was too short.');
            const firstLine = md.replace(/^#+\s*/, '').split('\n')[0] || (edu.subject || eduKind);
            const filename = genSlug(firstLine) + '.md';
            const artId = 'art_' + crypto.randomBytes(6).toString('hex');
            const art = { id: artId, userId: user.email, email: user.email, kind: eduKind, filename, format: 'md', mime: 'text/markdown', size: Buffer.byteLength(md), contentB64: Buffer.from(md, 'utf8').toString('base64'), createdAt: Date.now() };
            db.artifacts[artId] = art;
            saveDb();
            return json(res, 200, {
                success: true, job_id: jobId, status: 'completed', message: 'Your teaching resource is ready.',
                artifacts: [artifactView(art)],
                qa: {
                    country: edu.country || '', level: edu.level || '', grade: edu.grade || '', subject: edu.subject || '', term: edu.term || '',
                    verificationStatus: 'provisional', topicsOnFile: 0,
                    warnings: ['AI-generated teaching resource — verify content and syllabus alignment before classroom use.']
                }
            });
        } catch (e) {
            refund();
            console.error('[edu]', eduKind, e.message);
            return json(res, 502, { success: false, job_id: jobId, status: 'failed', error: 'Resource generation failed.' });
        }
    }

    return json(res, 404, { error: 'Unknown API route.' });
}

/* ================= full-website .zip download (generated on the fly) =================
   GET /website.zip packs the deployable site exactly as it sits on disk
   (forward-slash paths, STORE method) so the in-site "Download full website"
   button works on every fresh deploy — no prebuilt zip file needs to ship
   inside itself. Secrets and junk are excluded: .env, node_modules, .git,
   logs, sqlite WAL files, nested zips, Electron unpacked builds. */
const CRC_TABLE = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c;
    }
    return t;
})();
function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}
function dosDateTime(d) {
    const y = Math.min(2107, Math.max(1980, d.getFullYear()));
    const dosDate = ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
    return { dosDate, dosTime };
}
const ZIP_SKIP_DIRS = new Set(['node_modules', '.git', 'win-unpacked', '__pycache__']);
function zipExcluded(rel) {
    const parts = rel.split('/');
    const base = parts[parts.length - 1];
    if (parts.some(p => ZIP_SKIP_DIRS.has(p))) return true;
    if (parts[0] === 'lix-app' && parts.some(p => /^dist-/.test(p))) return true;
    if (base === '.env' || base === 'nul') return true;
    if (/\.zip$/i.test(base)) return true;
    if (/\.(log|sqlite-wal|sqlite-shm|sqlite-journal)$/i.test(base)) return true;
    if (base === 'db.json.tmp' || base.endsWith('.tmp')) return true;
    if (/\.bak-/.test(base) || /\.sqlite/i.test(base)) return true; // migration backups + retired LIX SQLite
    if (rel.startsWith('lix-app/backend/storage/') || rel.startsWith('lix-app/backend/data/')) return true;
    return false;
}
function collectZipFiles(dir, relBase, out) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
        const rel = relBase ? relBase + '/' + ent.name : ent.name; // forward slashes always
        if (zipExcluded(rel)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) collectZipFiles(full, rel, out);
        else if (ent.isFile()) out.push({ full, rel });
    }
}
function serveWebsiteZip(req, res) {
    const files = [];
    collectZipFiles(ROOT, '', files);
    const chunks = [], central = [];
    let offset = 0;
    for (const f of files) {
        let data;
        try { data = fs.readFileSync(f.full); } catch (e) { continue; }
        let mtime = new Date();
        try { mtime = fs.statSync(f.full).mtime; } catch (e) {}
        const { dosDate, dosTime } = dosDateTime(mtime);
        const nameBuf = Buffer.from(f.rel, 'utf8');
        const crc = crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
        local.writeUInt16LE(0, 8); // STORE
        local.writeUInt16LE(dosTime, 10); local.writeUInt16LE(dosDate, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
        chunks.push(local, nameBuf, data);
        const cen = Buffer.alloc(46);
        cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6);
        cen.writeUInt16LE(0x0800, 8); cen.writeUInt16LE(0, 10);
        cen.writeUInt16LE(dosTime, 12); cen.writeUInt16LE(dosDate, 14);
        cen.writeUInt32LE(crc, 16);
        cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
        cen.writeUInt16LE(nameBuf.length, 28);
        cen.writeUInt32LE(offset, 42);
        central.push(cen, nameBuf);
        offset += 30 + nameBuf.length + data.length;
    }
    const centralBuf = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
    const body = Buffer.concat([...chunks, centralBuf, end]);
    res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': body.length,
        'Content-Disposition': 'attachment; filename="bluebrands-website.zip"',
        'Cache-Control': 'no-store'
    });
    if (req.method === 'HEAD') return res.end();
    res.end(body);
}

/* ================= static files ================= */
function serveStatic(req, res, url) {
    let p;
    try { p = decodeURIComponent(url.pathname); } catch (e) { p = url.pathname; }
    if (p.endsWith('/')) p += 'index.html';
    const file = path.normalize(path.join(ROOT, p));
    if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
        res.writeHead(403); return res.end('Forbidden');
    }
    fs.stat(file, (err, st) => {
        if (err || !st.isFile()) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('Not found');
        }
        const ext = path.extname(file).toLowerCase();
        res.writeHead(200, {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Content-Length': st.size,
            'Cache-Control': 'no-store'
        });
        fs.createReadStream(file).pipe(res);
    });
}

/* ================= server ================= */
const handler = async (req, res) => {
    try {
        const url = new URL(req.url, 'http://localhost');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Auth-Token, Authorization, Accept, X-Admin-Key');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        res.setHeader('Access-Control-Expose-Headers', 'X-Usage-Limit, X-Auth-Required, X-Usage-Plan, X-Request-Id');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        await ensureSupabaseReady(); // one-time Supabase load/migrate before serving (no-op when unconfigured)
        if ((url.pathname === '/health' || url.pathname === '/api/__health') && (req.method === 'GET' || req.method === 'HEAD')) {
            return json(res, 200, { ok: true, service: 'blubrands', time: new Date().toISOString(), primaryProvider: OPENAI_KEY ? 'openai' : (polliEnvKeys().length ? 'pollinations' : 'none'), lunaConfigured: !!OPENAI_KEY, lunaModel: LUNA_MODEL, providerConfigured: !!(OPENAI_KEY || polliEnvKeys().length), killSwitchActive: (AI_KILL_SWITCH || !!(db.meta && db.meta.killSwitch)), canonical: true, budgetStatus: GLOBAL_BUDGET_USD > 0 ? (aiSpend().usd >= GLOBAL_BUDGET_USD ? 'exhausted' : 'ok') : 'unbounded', ai: { lunaModel: LUNA_MODEL, openaiBaseHost: (() => { try { return new URL(OPENAI_BASE).host; } catch (e) { return OPENAI_BASE; } })(), lastAttempt: aiProbe }, database: supabaseState.mode, supabase: { configured: SUPABASE_ON, ready: supabaseState.ready, projectRef: supabaseState.projectRef, keyKind: supabaseState.keyKind, transport: SUPABASE_ON && supabase ? supabase.transport() : null, table: supabase ? supabase.TABLE : null, lastSyncAt: supabaseState.lastSyncAt, lastError: supabaseState.lastError } });
        }
        if (url.pathname === '/website.zip' && (req.method === 'GET' || req.method === 'HEAD')) {
            return serveWebsiteZip(req, res);
        }
        if (url.pathname.indexOf('/api/') === 0) return await handleApi(req, res, url);
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
        return serveStatic(req, res, url);
    } catch (e) {
        console.error('[server]', e);
        try { json(res, 500, { error: 'Server error.' }); } catch (e2) {}
    }
};
const server = http.createServer(handler);

/* Listen only when run as a long-lived server (local / desktop embedded).
   On Vercel (VERCEL=1) this module is imported as a serverless function
   via api/[...path].js — exporting the handler is enough there. */
if (!process.env.VERCEL) {
    /* legacy alias: old tabs on the live-server port (8080) hit the real backend too */
    const LEGACY_PORT = process.env.LEGACY_PORT === '0' ? 0 : (Number(process.env.LEGACY_PORT) || 8080);
    if (LEGACY_PORT && LEGACY_PORT !== PORT) {
        const legacy = http.createServer(handler);
        legacy.on('error', (e) => console.error('[legacy :' + LEGACY_PORT + '] not bound:', e.message));
        legacy.listen(LEGACY_PORT, () => console.log('Legacy alias → http://localhost:' + LEGACY_PORT));
    }

    server.listen(PORT, '0.0.0.0', () => {
        console.log('Blubrands Ai backend running → http://0.0.0.0:' + PORT);
        console.log('Plans: free ' + PLAN_LIMITS.free.chat + ' msgs / ' + PLAN_LIMITS.free.image + ' images per day · premium ' +
            PLAN_LIMITS.premium.chat + ' msgs / ' + PLAN_LIMITS.premium.image + ' images per day · one database for website + desktop + mobile');
    });
}
handler.flushSupabasePush = flushSupabasePush;
module.exports = handler;
