'use strict';
/* Vercel serverless entry: every /api/* request is handled by the one
   canonical backend (server.js). Static files (index.html, assets, ...)
   are served by Vercel directly from the repo root (see vercel.json).
   The store lives in Supabase when SUPABASE_URL + a key (or POSTGRES_*)
   are configured in the dashboard — see lib/supabase.js — with the
   local JSON file in BLUBRANDS_DATA_DIR (/tmp on Vercel) as cache.
   supabaseState.mode in GET /health reports which one is active.

   Routing note: this project's catch-all only matches SINGLE-segment
   paths at the Vercel edge (/api/usage works, /api/auth/login 404s
   NOT_FOUND before reaching the function). vercel.json therefore rewrites
   multi-segment /api/* requests to /api/__fn?p=<path>; below we restore
   the original /api/<path> URL before delegating, so server.js routing
   sees exactly the path it would locally.
   The catch-all param is named `rest`, NOT `path`: Vercel injects the
   captured segment as a query param literally named after it, and our
   /api/ai endpoint uses ?path= for the upstream path — a `[...path]`
   file would collide (Vercel's path=ai arrived first and shadowed it). */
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
        const rawUrl = String(req.url || '');
        const qi = rawUrl.indexOf('?');
        const rawPath = qi >= 0 ? rawUrl.slice(0, qi) : rawUrl;
        if (rawPath.indexOf('/api/__') === 0) {
            // Restore the pre-rewrite pathname. Prefer Vercel's own
            // x-matched-path header; fall back to the ?p= capture (only
            // when it is a plain segment). The query string is carried
            // over BYTE-IDENTICAL (string surgery, no decode/re-encode
            // round-trip — that round-trip corrupted nested params like
            // /api/ai?path=%2Fimage%2F... on this runtime).
            const u = new URL(rawUrl, 'http://localhost');
            const mp = String((req.headers && req.headers['x-matched-path']) || '');
            let targetPath = '';
            if (mp.indexOf('/api/') === 0 && mp.indexOf('/api/__') !== 0) targetPath = mp;
            else {
                const p = u.searchParams.get('p') || '';
                if (/^[\w-]+$/.test(p)) targetPath = '/api/' + p;
                else if (mp.indexOf('/api/') === 0) targetPath = mp;
            }
            if (targetPath) {
                const rawQuery = qi >= 0 ? rawUrl.slice(qi + 1) : '';
                const kept = rawQuery ? rawQuery.split('&').filter(seg => seg !== 'p' && seg.indexOf('p=') !== 0) : [];
                req.url = targetPath + (kept.length ? '?' + kept.join('&') : '');
            }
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
