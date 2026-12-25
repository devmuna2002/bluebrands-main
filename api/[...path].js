'use strict';
/* Vercel serverless entry: every /api/* request is handled by the one
   canonical backend (server.js). Static files (index.html, assets, ...)
   are served by Vercel directly from the repo root (see vercel.json).
   The store lives in Supabase when SUPABASE_URL + a key (or POSTGRES_*)
   are configured in the dashboard — see lib/supabase.js — with the
   local JSON file in BLUBRANDS_DATA_DIR (/tmp on Vercel) as cache.
   supabaseState.mode in GET /health reports which one is active.

   Routing note: this project's `api/[...path].js` catch-all only matches
   SINGLE-segment paths at the Vercel edge (/api/usage works,
   /api/auth/login 404s NOT_FOUND before reaching the function). vercel.json
   therefore rewrites multi-segment /api/* requests to /api/__fn?p=<path>;
   below we restore the original /api/<path> URL before delegating, so
   server.js routing sees exactly the path it would locally. */
if (!process.env.BLUBRANDS_DATA_DIR) process.env.BLUBRANDS_DATA_DIR = '/tmp/blubrands-data';
const handler = require('../server.js');
let vercelWaitUntil = null;
try { vercelWaitUntil = require('@vercel/functions').waitUntil; } catch (e) { vercelWaitUntil = null; }
module.exports = async (req, res) => {
    // Register the post-response Supabase flush with waitUntil FIRST,
    // while the request context is definitely alive — registering after
    // res.end() is too late on this runtime. The deferred promise settles
    // once flushSupabasePush() below completes, keeping the invocation
    // alive until the store is saved.
    let settleFlush = () => {};
    const flushPromise = new Promise(r => { settleFlush = r; });
    if (vercelWaitUntil) { try { vercelWaitUntil(flushPromise); } catch (e) {} }
    try {
        const u = new URL(req.url, 'http://localhost');
        let p = u.searchParams.get('p') || '';
        if (!p) {
            const mp = String((req.headers && req.headers['x-matched-path']) || '');
            if (mp.indexOf('/api/') === 0 && mp.indexOf('/api/__') !== 0) p = mp.slice('/api/'.length);
        }
        if (p && u.pathname.indexOf('/api/__') === 0) {
            const rest = new URLSearchParams(u.searchParams);
            rest.delete('p');
            const qs = rest.toString();
            req.url = '/api/' + String(p).replace(/^\/+/, '') + (qs ? '?' + qs : '');
        }
    } catch (e) { /* keep original URL */ }
    try {
        await handler(req, res);
    } finally {
        // Keep this invocation alive until any queued Supabase save lands —
        // a frozen-after-response instance would otherwise strand it.
        try { if (handler.flushSupabasePush) await handler.flushSupabasePush(); } catch (e) { /* already logged in server.js */ }
        settleFlush();
    }
};
