'use strict';
/* Push the local JSON store (data/db.json, or $BLUBRANDS_DATA_DIR/db.json)
   into Supabase (public.blubrands_store, row id='main').

   Run once after configuring .env (SUPABASE_URL + a Supabase key) and
   applying supabase/schema.sql:
       node tools/migrate-json-to-supabase.js
   Server startup (server.js ensureSupabaseReady) also migrates
   automatically when the remote store is still empty, so this script
   is mainly for an explicit one-off sync / verification. It never
   touches the local file. */
const fs = require('fs');
const path = require('path');

try { require('dotenv').config(); } catch (e) {
    try {
        fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/).forEach(line => {
            const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?$/);
            if (!m) return;
            const v = (m[2] || '').trim().replace(/^['"]|['"]$/g, '');
            if (!(m[1] in process.env)) process.env[m[1]] = v;
        });
    } catch (e2) { /* host environment is enough */ }
}

const supabase = require('../lib/supabase');
const dataDir = process.env.BLUBRANDS_DATA_DIR
    ? path.resolve(process.env.BLUBRANDS_DATA_DIR)
    : path.join(__dirname, '..', 'data');
const dbFile = path.join(dataDir, 'db.json');

(async () => {
    if (!supabase.isConfigured()) {
        console.error('Supabase is not configured — set SUPABASE_URL and a key in .env first.');
        process.exit(1);
    }
    const test = await supabase.testConnection();
    console.log('connection:', JSON.stringify(test));
    if (!test.ok) {
        console.error('Aborting: Supabase probe failed' + (test.tableMissing ? ' (table missing — apply supabase/schema.sql first)' : '') + '.');
        process.exit(1);
    }
    const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    const bytes = JSON.stringify(db).length;
    console.log('uploading ' + dbFile + ' (' + bytes + ' bytes, '
        + Object.keys(db.users || {}).length + ' users, '
        + (db.payments || []).length + ' payments) ...');
    const r = await supabase.saveStore(db);
    const remote = await supabase.loadStore();
    // Canonical (key-sorted) compare: JSONB does not preserve key order.
    const canonDeep = v => {
        if (Array.isArray(v)) return '[' + v.map(canonDeep).join(',') + ']';
        if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonDeep(v[k])).join(',') + '}';
        return JSON.stringify(v);
    };
    const ok = remote && canonDeep(remote.data) === canonDeep(db);
    console.log('saved at ' + r.savedAt + ' — read-back ' + (ok ? 'MATCHES local file ✓' : 'DIFFERS (check Supabase dashboard)') + '.');
    process.exit(ok ? 0 : 2);
})().catch(e => { console.error(e.message || e); process.exit(1); });
