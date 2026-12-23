'use strict';
/* ============================================================
   Blubrands Ai backend — zero dependencies (plain Node)
   • Static hosting for the site (index.html, services.html, assets, downloads)
   • Account auth (register / login / logout) with scrypt-hashed passwords
   • AI usage backend: every AI call is proxied here, counted per account
     and limited per plan  (starter = free, paid = after Paynow checkout)
   • Paynow billing confirm → upgrades an account to the paid plan
   Run:  node server.js   →  http://localhost:3001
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

/* ---------- plan definitions (daily limits per account) ---------- */
const PLANS = {
    starter: { label: 'Starter', chat: 30, image: 8, video: 3 },
    paid: { label: 'Paid', chat: 600, image: 150, video: 40 }
};
const BILLING_PLANS = { Creator: 9, Studio: 19 };
const PAID_TERM_MS = 30 * 864e5;
const PAYNOW = {
    id: process.env.PAYNOW_INTEGRATION_ID || '',
    key: process.env.PAYNOW_INTEGRATION_KEY || '',
    endpoint: process.env.PAYNOW_ENDPOINT || 'https://www.paynow.co.zw/Interface/InitiateTransaction',
    returnUrl: process.env.PAYNOW_RETURN_URL || '',
    resultUrl: process.env.PAYNOW_RESULT_URL || '',
    statusUrl: process.env.PAYNOW_STATUS_URL || ''
};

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

/* ================= tiny JSON store ================= */
let db = { users: {}, sessions: {}, usage: {}, payments: [] };
try { Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) {}

let saveTimer = null;
function saveDb() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        try {
            fs.mkdirSync(DATA_DIR, { recursive: true });
            fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 1));
            fs.renameSync(DB_FILE + '.tmp', DB_FILE);
        } catch (e) { console.error('[db] save failed:', e.message); }
    }, 200);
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
    if (!user || user.plan !== 'paid' || !Number.isFinite(Number(user.paidUntil)) || Number(user.paidUntil) <= Date.now()) return 'starter';
    return 'paid';
}
function usageSnapshot(user) {
    const plan = planOf(user);
    return {
        plan,
        planLabel: PLANS[plan].label,
        paidUntil: plan === 'paid' ? Number(user.paidUntil) : null,
        date: today(),
        used: { chat: usageOf(user.id, 'chat'), image: usageOf(user.id, 'image'), video: usageOf(user.id, 'video') },
        limits: { chat: PLANS[plan].chat, image: PLANS[plan].image, video: PLANS[plan].video }
    };
}

/* ================= auth ================= */
function hashPassword(pass, salt) {
    return crypto.scryptSync(String(pass), salt, 64).toString('hex');
}
function createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    db.sessions[token] = { userId, exp: Date.now() + SESSION_DAYS * 864e5 };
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
    const s = db.sessions[tok];
    if (!s || s.exp < Date.now()) return null;
    return db.users[s.userId] || null;
}
/* Shareable customer id — BB-XXXX-XXXX-XXXX-XXXX derived from the account id,
   shown in the Account modal so users can quote it for support / referrals */
function customerIdOf(uid) {
    const hex = String(uid || '').replace(/^u_/, '').toUpperCase().padEnd(16, '0').slice(0, 16);
    return 'BB-' + hex.slice(0, 4) + '-' + hex.slice(4, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16);
}
function publicUser(u) {
    const plan = planOf(u);
    return { id: u.id, customerId: customerIdOf(u.id), email: u.email, name: u.name, plan, paidUntil: plan === 'paid' ? Number(u.paidUntil) : null, createdAt: u.createdAt };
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
const OPENAI_BASE = String(process.env.OPENAI_BASE_URL || 'https://api.openai.com').replace(/\/+$/, '');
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
    return planOf(user) === 'paid' ? 8192 : 2048;
}
function aiSpend() {
    const m = today().slice(0, 7);
    if (!db.aiSpend || db.aiSpend.month !== m) {
        db.aiSpend = { month: m, usd: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, requests: 0, alerts: [] };
    }
    if (!Array.isArray(db.aiSpend.alerts)) db.aiSpend.alerts = [];
    return db.aiSpend;
}
function recordTokenUsage({ provider, model, inputTokens, cachedInputTokens, outputTokens }) {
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
    let imgRes = await tryImage({ model: OPENAI_IMAGE_MODEL, prompt, size, output_format: fmt });
    if (imgRes.status === 400) {
        const firstErr = await imgRes.text().catch(() => '');
        console.warn('[luna-image] retrying square gpt-image-2:', firstErr.slice(0, 200));
        imgRes = await tryImage({ model: 'gpt-image-2', prompt, size: '1024x1024' });
    }
    if (!imgRes.ok) {
        console.error('[luna-image] OpenAI HTTP', imgRes.status, (await imgRes.text().catch(() => '')).slice(0, 300));
        return null;
    }
    const data = await imgRes.json().catch(() => null);
    const item = data && data.data && data.data[0];
    if (!item) return null;
    if (item.b64_json) return { data: Buffer.from(item.b64_json, 'base64'), type: fmt === 'png' ? 'image/png' : 'image/jpeg' };
    if (item.url) {
        const dl = await fetch(item.url, { signal: AbortSignal.timeout(30000) });
        if (dl.ok) return { data: Buffer.from(await dl.arrayBuffer()), type: dl.headers.get('content-type') || (fmt === 'png' ? 'image/png' : 'image/jpeg') };
    }
    return null;
}

async function proxyAi(req, res, url) {
    const target = url.searchParams.get('target') || 'gen';
    let p = url.searchParams.get('path') || '/';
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
        if (AI_KILL_SWITCH) {
            return json(res, 503, { error: 'AI requests are temporarily paused by administrator spending controls.' });
        }
        if (GLOBAL_BUDGET_USD > 0 && aiSpend().usd >= GLOBAL_BUDGET_USD) {
            return json(res, 503, { error: 'Platform monthly AI budget limit reached. Please contact support.' });
        }
        const plan = planOf(user);
        const used = usageOf(user.id, kind);
        const limit = PLANS[plan][kind];
        if (used >= limit) {
            return json(res, 429, {
                error: 'limit',
                plan,
                planLabel: PLANS[plan].label,
                kind,
                used,
                limit,
                resetAt: 'midnight'
            }, { 'X-Usage-Limit': '1', 'X-Usage-Plan': plan });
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
                provider, model: model || activeModel || LUNA_MODEL,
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
                if (up.ok || (up.status !== 401 && up.status !== 402 && up.status !== 429 && up.status < 500)) {
                    await streamUp(up, 'openai', LUNA_MODEL);
                    return;
                }
                console.warn('[luna] primary HTTP', up.status, '— falling back to Pollinations');
                try { if (up.body) await up.body.cancel(); } catch (e) {}
            } catch (e) {
                if (done) return;
                console.warn('[luna] primary unreachable — falling back to Pollinations:', e.message);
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
            await streamUp(up, 'pollinations', activeModel);
            return;
        }
    } finally {
        clearTimeout(timer);
    }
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
            plan: 'starter',
            createdAt: Date.now()
        };
        db.users[email] = user;
        const token = createSession(email);
        saveDb();
        console.log('[auth] registered', email);
        return json(res, 201, { token, user: publicUser(user) });
    }

    if (route === '/api/auth/login' && method === 'POST') {
        const b = parseJson(await readBody(req));
        const email = String(b.email || '').trim().toLowerCase();
        const pass = String(b.password || '');
        const user = db.users[email];
        if (!user) return json(res, 401, { error: 'No account found for that email.' });
        const given = Buffer.from(hashPassword(pass, user.salt), 'hex');
        const stored = Buffer.from(user.hash, 'hex');
        if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) {
            return json(res, 401, { error: 'Incorrect password — try again.' });
        }
        const token = createSession(email);
        console.log('[auth] login', email);
        return json(res, 200, { token, user: publicUser(user) });
    }

    if (route === '/api/auth/logout' && method === 'POST') {
        const tok = req.headers['x-auth-token'];
        if (tok && db.sessions[tok]) { delete db.sessions[tok]; saveDb(); }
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

    /* ---- database connections (v0-style: connect → introspect → generate with real queries) ---- */
    if (route === '/api/db/connect' && method === 'POST') {
        const user = getUser(req);
        if (!user) return json(res, 401, { error: 'Sign in to connect a database.' }, { 'X-Auth-Required': '1' });
        const b = parseJson(await readBody(req));
        const provider = b.provider === 'custom' || b.provider === 'manual' ? b.provider : 'supabase';
        const dbUrl = String(b.url || '').trim().replace(/\/+$/, '');
        const key = String(b.key || '').trim();
        const name = String(b.name || '').trim().slice(0, 60);
        const manual = String(b.schema || '').slice(0, 8000);
        if (provider === 'manual' && !manual) return json(res, 400, { error: 'Paste your schema so the AI can use it.' });
        if (provider !== 'manual' && !/^https?:\/\/.+/.test(dbUrl)) return json(res, 400, { error: 'Enter a valid project URL (https://…).' });

        let schema = [], note = '';
        if (provider !== 'manual') {
            try {
                const r = await fetch(dbUrl + '/rest/v1/', {
                    headers: { apikey: key, Authorization: 'Bearer ' + key, Accept: 'application/openapi+json' },
                    signal: AbortSignal.timeout(10000)
                });
                if (!r.ok) return json(res, 502, { error: 'Database replied ' + r.status + ' — check the URL and anon key.' });
                const spec = await r.json();
                const defs = spec.definitions || (spec.components && spec.components.schemas) || {};
                schema = Object.keys(defs)
                    .filter(t => !/^rpc_/.test(t))
                    .map(t => {
                        const props = (defs[t] && defs[t].properties) || {};
                        return {
                            table: t,
                            columns: Object.keys(props).slice(0, 40).map(c => ({ name: c, type: (props[c] && props[c].type) || 'text' }))
                        };
                    })
                    .filter(t => t.columns.length);
                if (!schema.length) note = 'Connected, but no tables are exposed yet — enable RLS policies or paste the schema manually.';
            } catch (e) {
                return json(res, 502, { error: 'Could not reach that database: ' + (e.message || 'network error') });
            }
        }
        user.db = {
            provider,
            name: name || (provider === 'supabase' ? 'Supabase' : provider === 'custom' ? 'REST database' : 'Manual schema'),
            url: dbUrl, key, schema, manual, note, connectedAt: Date.now()
        };
        saveDb();
        console.log('[db]', user.email, 'connected', provider, '·', schema.length, 'tables');
        return json(res, 200, { ok: true, db: user.db });
    }

    if (route === '/api/db' && method === 'GET') {
        const user = getUser(req);
        if (!user) return json(res, 401, { error: 'Not signed in.' });
        return json(res, 200, { db: user.db || null });
    }

    if (route === '/api/db/disconnect' && method === 'POST') {
        const user = getUser(req);
        if (!user) return json(res, 401, { error: 'Not signed in.' });
        delete user.db;
        saveDb();
        console.log('[db]', user.email, 'disconnected');
        return json(res, 200, { ok: true });
    }

    /* ---- AI proxy (GET = quick checks like /v1/models, POST = generation) ---- */
    if (route === '/api/ai' && (method === 'GET' || method === 'POST')) {
        return proxyAi(req, res, url);
    }

    /* ---- Paynow checkout start (secret/hash remain server-side) ---- */
    if (route === '/api/billing/start' && method === 'POST') {
        const user = getUser(req);
        if (!user) return json(res, 401, { error: 'Sign in before checkout.' }, { 'X-Auth-Required': '1' });
        const isLocalUrl = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(PAYNOW.returnUrl);
        if (!PAYNOW.id || !PAYNOW.key || (!/^https:\/\//i.test(PAYNOW.returnUrl) && !isLocalUrl)) return json(res, 503, { error: 'Paynow checkout is not configured yet. Set the server-only Paynow integration ID, key, and public HTTPS return URL before enabling Paid access.' });
        const b = parseJson(await readBody(req));
        const plan = String(b.plan || '');
        if (!BILLING_PLANS[plan]) return json(res, 400, { error: 'Choose a valid paid plan.' });
        const email = String(b.email || user.email).trim();
        const phone = String(b.phone || '').trim();
        const method = ['ecocash', 'zipit', 'onewallet'].includes(String(b.method || '').toLowerCase()) ? String(b.method).toLowerCase() : 'ecocash';
        if (!isEmail(email) || phone.replace(/\D/g, '').length < 9) return json(res, 400, { error: 'Enter a valid payment email and phone number.' });
        const amount = BILLING_PLANS[plan];
        const reference = 'BB' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(4).toString('hex').toUpperCase();
        const fields = [
            ['id', PAYNOW.id], ['reference', reference], ['amount', amount.toFixed(2)],
            ['return_url', PAYNOW.returnUrl]
        ];
        if (PAYNOW.resultUrl) fields.push(['result_url', PAYNOW.resultUrl]);
        if (PAYNOW.statusUrl) fields.push(['status_url', PAYNOW.statusUrl]);
        fields.push(['currency', 'USD'], ['type', 'WEB'], ['email', email], ['phone', phone], ['method', method]);
        const hash = crypto.createHash('sha512').update(fields.map(f => f[1]).join('') + PAYNOW.key, 'utf8').digest('hex').toUpperCase();
        const payFields = Object.fromEntries(fields); payFields.hash = hash;
        db.payments.unshift({ userId: user.id, reference, paynowRef: '', plan, amount, method, status: 'PENDING', at: Date.now(), expiresAt: Date.now() + 2 * 864e5 });
        if (db.payments.length > 200) db.payments.length = 200;
        saveDb();
        return json(res, 200, { endpoint: PAYNOW.endpoint, fields: payFields, reference, plan, amount, method });
    }

    /* ---- Activate/renew only after a real, signed Paynow success return ---- */
    if (route === '/api/billing/confirm' && method === 'POST') {
        const user = getUser(req);
        if (!user) return json(res, 401, { error: 'Sign in to activate a plan.' }, { 'X-Auth-Required': '1' });
        if (!PAYNOW.id || !PAYNOW.key) return json(res, 503, { error: 'Paynow verification is not configured. Paid access stays locked.' });
        const b = parseJson(await readBody(req));
        const reference = String(b.reference || '').slice(0, 80);
        const payment = db.payments.find(p => p.reference === reference && p.userId === user.id);
        if (!payment || payment.expiresAt < Date.now()) return json(res, 404, { error: 'No active checkout found for this account.' });
        if (payment.status === 'PAID' && payment.confirmedAt) return json(res, 200, { ok: true, paid: true, plan: planOf(user), paidUntil: user.paidUntil });
        const status = String(b.status || '').toUpperCase();
        if (status !== 'SUCCESS' && status !== 'PAID') {
            payment.status = status || 'UNKNOWN'; saveDb();
            return json(res, 200, { ok: true, paid: false, plan: planOf(user), status });
        }
        const id = String(b.id || '');
        const paynowRef = String(b.paynowRef || b.paynowreference || '');
        const amount = String(b.amount || '');
        const pollurl = String(b.pollurl || '');
        if (id !== PAYNOW.id || Number(amount).toFixed(2) !== Number(payment.amount).toFixed(2)) return json(res, 403, { error: 'Paynow details do not match this checkout.' });
        const candidates = [
            [status, id, reference, paynowRef, amount, pollurl],
            [reference, paynowRef, amount, status, pollurl]
        ];
        const supplied = Buffer.from(String(b.hash || '').toUpperCase());
        let verified = false;
        for (const parts of candidates) {
            const expected = Buffer.from(crypto.createHash('sha512').update(parts.join('') + PAYNOW.key, 'utf8').digest('hex').toUpperCase());
            if (supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected)) { verified = true; break; }
        }
        if (!verified) return json(res, 403, { error: 'Paynow confirmation signature is invalid. No plan was activated.' });
        const now = Date.now();
        user.plan = 'paid'; user.paidUntil = Math.max(now, Number(user.paidUntil) || 0) + PAID_TERM_MS;
        payment.status = 'PAID'; payment.paynowRef = paynowRef; payment.confirmedAt = now; payment.paidUntil = user.paidUntil;
        saveDb();
        console.log('[billing] verified payment', reference, user.email, payment.plan, 'until', new Date(user.paidUntil).toISOString());
        return json(res, 200, { ok: true, paid: true, plan: planOf(user), paidUntil: user.paidUntil });
    }

    /* ---- Paynow return_url handler: receives Paynow's POST with payment status ---- */
    if (route === '/api/paynow/return' && method === 'POST') {
        const body = await readBody(req);
        console.log('[paynow] return POST body:', body.toString('utf8'));
        const params = new URLSearchParams(body.toString('utf8'));
        const status = (params.get('status') || '').toUpperCase();
        const reference = (params.get('reference') || '').slice(0, 80);
        const id = params.get('id') || '';
        const paynowRef = params.get('paynowreference') || params.get('paynowRef') || '';
        const amount = params.get('amount') || '';
        const pollurl = params.get('pollurl') || '';
        const hash = (params.get('hash') || '').toUpperCase();
        console.log('[paynow] parsed status:', status, 'reference:', reference, 'id:', id);
        console.log('[paynow] all params:', Object.fromEntries(params.entries()));

        if (!PAYNOW.id || !PAYNOW.key) {
            return json(res, 503, { error: 'Paynow verification is not configured.' });
        }

        if (!reference) {
            return json(res, 400, { error: 'Payment reference missing. Payment may have been cancelled or failed.', redirect: '/index.html' });
        }

        const payment = db.payments.find(p => p.reference === reference);
        if (!payment) {
            return json(res, 404, { error: 'Payment not found.' });
        }

        if (payment.status === 'PAID' && payment.confirmedAt) {
            const user = db.users[payment.userId];
            if (user) {
                return json(res, 200, { ok: true, paid: true, plan: planOf(user), paidUntil: user.paidUntil, redirect: '/index.html' });
            }
        }

        if (status !== 'SUCCESS' && status !== 'PAID') {
            payment.status = status || 'UNKNOWN';
            saveDb();
            return json(res, 200, { ok: true, paid: false, status, redirect: '/index.html' });
        }

        if (id !== PAYNOW.id || Number(amount).toFixed(2) !== Number(payment.amount).toFixed(2)) {
            return json(res, 403, { error: 'Paynow details do not match this checkout.' });
        }

        const candidates = [
            [status, id, reference, paynowRef, amount, pollurl],
            [reference, paynowRef, amount, status, pollurl]
        ];
        const supplied = Buffer.from(hash);
        let verified = false;
        for (const parts of candidates) {
            const expected = Buffer.from(crypto.createHash('sha512').update(parts.join('') + PAYNOW.key, 'utf8').digest('hex').toUpperCase());
            if (supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected)) {
                verified = true;
                break;
            }
        }

        if (!verified) {
            return json(res, 403, { error: 'Paynow confirmation signature is invalid. No plan was activated.' });
        }

        const user = Object.values(db.users).find(u => u.id === payment.userId);
        if (!user) {
            return json(res, 404, { error: 'User not found.' });
        }

        const now = Date.now();
        user.plan = 'paid';
        user.paidUntil = Math.max(now, Number(user.paidUntil) || 0) + PAID_TERM_MS;
        payment.status = 'PAID';
        payment.paynowRef = paynowRef;
        payment.confirmedAt = now;
        payment.paidUntil = user.paidUntil;
        saveDb();

        console.log('[billing] verified payment via return_url', reference, user.email, payment.plan, 'until', new Date(user.paidUntil).toISOString());
        return json(res, 200, { ok: true, paid: true, plan: planOf(user), paidUntil: user.paidUntil, redirect: '/index.html' });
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
        if (url.pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
            return json(res, 200, { ok: true, service: 'blubrands', time: new Date().toISOString(), primaryProvider: OPENAI_KEY ? 'openai' : (polliEnvKeys().length ? 'pollinations' : 'none'), lunaConfigured: !!OPENAI_KEY, lunaModel: LUNA_MODEL, providerConfigured: !!(OPENAI_KEY || polliEnvKeys().length), killSwitchActive: AI_KILL_SWITCH, budgetStatus: GLOBAL_BUDGET_USD > 0 ? (aiSpend().usd >= GLOBAL_BUDGET_USD ? 'exhausted' : 'ok') : 'unbounded' });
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

/* legacy alias: old tabs on the live-server port (8080) hit the real backend too */
const LEGACY_PORT = process.env.LEGACY_PORT === '0' ? 0 : (Number(process.env.LEGACY_PORT) || 8080);
if (LEGACY_PORT && LEGACY_PORT !== PORT) {
    const legacy = http.createServer(handler);
    legacy.on('error', (e) => console.error('[legacy :' + LEGACY_PORT + '] not bound:', e.message));
    legacy.listen(LEGACY_PORT, () => console.log('Legacy alias → http://localhost:' + LEGACY_PORT));
}

server.listen(PORT, '0.0.0.0', () => {
    console.log('Blubrands Ai backend running → http://0.0.0.0:' + PORT);
    console.log('Plans: starter ' + PLANS.starter.chat + ' msgs / ' + PLANS.starter.image + ' images / ' + PLANS.starter.video + ' videos per day · paid ' +
        PLANS.paid.chat + ' msgs / ' + PLANS.paid.image + ' images / ' + PLANS.paid.video + ' videos per day');
});
