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

require('dotenv').config();

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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

/* ================= AI proxy ================= */
async function proxyAi(req, res, url) {
    const target = url.searchParams.get('target') || 'gen';
    const p = url.searchParams.get('path') || '/';
    const base = TARGETS[target];
    if (!base) return json(res, 400, { error: 'Unknown AI target.' });
    if (p.charAt(0) !== '/' || p.indexOf('//') === 0 || /^https?:/i.test(p)) {
        return json(res, 400, { error: 'Invalid AI path.' });
    }

    // Node.js default header limit ~8KB — trim if needed
    const MAX_PATH = 6000;
    if (p.length > MAX_PATH) {
        p = p.slice(0, MAX_PATH - 1) + '…';
        console.log('[proxy] trimmed path from', url.searchParams.get('path').length, 'to', p.length, 'chars');
    }

    const kind = classify(target, p);
    const user = getUser(req);
    let usageHeaders = { 'X-Usage-Plan': user ? planOf(user) : 'signed-out' };

    if (kind) {
        if (!user) {
            return json(res, 401, { error: 'Sign in to use the AI studio.' }, { 'X-Auth-Required': '1' });
        }
        const plan = planOf(user);
        const used = usageOf(user.id, kind);
        const limit = PLANS[plan][kind];
        if (used >= limit) {
            // Friendly, machine-readable quota response — the site shows an upgrade prompt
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
        bumpUsage(user.id, kind); // count before forwarding (abuse-safe)
        const now = usageOf(user.id, kind);
        usageHeaders['X-Usage-' + kind.charAt(0).toUpperCase() + kind.slice(1)] = now + '/' + limit;
    }

    // forward the request upstream
    let body = null;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        try { body = await readBody(req); } catch (e) { return json(res, 413, { error: 'Payload too large.' }); }
    }
    const fwd = { 'Content-Type': req.headers['content-type'] || 'application/json' };
    if (req.headers.authorization) fwd['Authorization'] = req.headers.authorization;
    if (req.headers.accept) fwd['Accept'] = req.headers.accept;

    const ac = new AbortController();
    let done = false;
    res.on('close', () => { if (!done) ac.abort(); });

    let up;
    try {
        up = await fetch(base + p, {
            method: req.method,
            headers: fwd,
            body: body && body.length ? body : undefined,
            signal: ac.signal
        });
    } catch (e) {
        if (done) return;
        return json(res, 502, { error: 'AI service unreachable right now — try again shortly.' }, usageHeaders);
    }

    res.writeHead(up.status, Object.assign(
        { 'Content-Type': up.headers.get('content-type') || 'application/octet-stream', 'Cache-Control': 'no-store' },
        usageHeaders
    ));
    if (!up.body) { done = true; return res.end(); }
    try {
        for await (const chunk of up.body) { if (!res.write(chunk)) await new Promise(r => res.once('drain', r)); }
    } catch (e) { /* client went away mid-stream */ }
    done = true;
    res.end();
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
