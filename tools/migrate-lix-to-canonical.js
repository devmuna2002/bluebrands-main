'use strict';
/* One-time migration: merge every existing account store into the ONE
   canonical database (data/db.json used by server.js for website + desktop
   + mobile app):
     1. data/db.json                    (root server — website)
     2. %APPDATA%/blubrands-ai/data/db.json (old embedded desktop copy)
     3. lix-app/backend/data/lix.sqlite (legacy LIX/SixMinds backend)
   Run once:  node tools/migrate-lix-to-canonical.js
   Idempotent: refuses to run twice unless --force reopens it. A timestamped
   backup of data/db.json is written next to it before any change.
   Requires Node >= 22.5 (built-in node:sqlite, read-only access only). */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DB_FILE = path.join(ROOT, 'data', 'db.json');
const DESKTOP_DB = path.join(process.env.APPDATA || '', 'blubrands-ai', 'data', 'db.json');
const LIX_SQLITE = path.join(ROOT, 'lix-app', 'backend', 'data', 'lix.sqlite');
const LIX_STORAGE = path.join(ROOT, 'lix-app', 'backend', 'storage');
const FORCE = process.argv.includes('--force');

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const PLAN_MAP = { starter: 'starter', pro: 'pro', premium: 'premium', free: 'free', creator: 'pro', studio: 'premium' };
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } }

const db = readJson(DB_FILE) || { users: {}, sessions: {}, usage: {}, payments: [] };
db.meta = db.meta || {};
if (db.meta.lixImportedAt && !FORCE) {
  console.log('[migrate] already imported at', new Date(db.meta.lixImportedAt).toISOString(), '— nothing to do (use --force to re-run).');
  process.exit(0);
}
const backup = DB_FILE + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-');
fs.writeFileSync(backup, JSON.stringify(db, null, 1));
console.log('[migrate] backup:', backup);

const stats = { users: 0, sessions: 0, payments: 0, conversations: 0, notebooks: 0, preferences: 0, artifacts: 0, usageDays: 0 };
db.users = db.users || {}; db.sessions = db.sessions || {}; db.usage = db.usage || {}; db.payments = db.payments || [];
db.conversations = db.conversations || {}; db.notebooks = db.notebooks || {}; db.scheduled = db.scheduled || {};
db.preferences = db.preferences || {}; db.library = db.library || {}; db.userTokens = db.userTokens || {};
db.knowledge = db.knowledge || []; db.feedback = db.feedback || []; db.connectors = db.connectors || {};
db.artifacts = db.artifacts || {}; db.eduCountries = db.eduCountries || []; db.eduTopics = db.eduTopics || [];

/* ---- 1) canonical plan names for pre-existing root users ----
   On the old root server 'starter' was the FREE tier and 'paid' the top tier.
   Canonical (shared with the mobile app): free / starter / pro / premium. */
for (const u of Object.values(db.users)) {
  if (u.plan === 'starter') u.plan = 'free';
  else if (u.plan === 'paid') u.plan = 'premium';
  u.hashKind = u.hashKind || 'scrypt';
}
/* ---- hash session tokens (LIX stored sha256 hashes; root stored raw) ---- */
{
  const next = {};
  for (const [tok, s] of Object.entries(db.sessions)) {
    const key = /^[0-9a-f]{64}$/i.test(tok) ? tok : sha256(tok);
    if (s && s.exp > Date.now()) { next[key] = s; stats.sessions++; }
  }
  db.sessions = next;
}

/* ---- 2) union the old embedded-desktop copy (same format) ---- */
const desk = fs.existsSync(DESKTOP_DB) ? readJson(DESKTOP_DB) : null;
if (desk) {
  for (const [email, u] of Object.entries(desk.users || {})) {
    if (!db.users[email]) { db.users[email] = Object.assign({}, u, { plan: u.plan === 'starter' ? 'free' : u.plan === 'paid' ? 'premium' : u.plan, hashKind: u.hashKind || 'scrypt' }); stats.users++; }
  }
  for (const p of desk.payments || []) {
    if (!db.payments.some((x) => x.reference === p.reference)) { db.payments.push(p); stats.payments++; }
  }
  for (const [day, users] of Object.entries(desk.usage || {})) {
    db.usage[day] = db.usage[day] || {};
    for (const [email, counters] of Object.entries(users || {})) if (!db.usage[day][email]) db.usage[day][email] = counters;
  }
  for (const [tok, s] of Object.entries(desk.sessions || {})) {
    const key = /^[0-9a-f]{64}$/i.test(tok) ? tok : sha256(tok);
    if (s && s.exp > Date.now() && !db.sessions[key]) { db.sessions[key] = s; stats.sessions++; }
  }
  console.log('[migrate] desktop copy merged:', DESKTOP_DB);
} else console.log('[migrate] no desktop userData copy found — skipped');

/* ---- 3) import the LIX SQLite database ---- */
if (fs.existsSync(LIX_SQLITE)) {
  const { DatabaseSync } = require('node:sqlite');
  const sq = new DatabaseSync(LIX_SQLITE, { readOnly: true });
  const emailOf = new Map(); // lix numeric id -> email
  for (const r of sq.prepare('SELECT * FROM users').all()) {
    emailOf.set(r.id, r.email);
    if (db.users[r.email]) continue; // same person already in canonical store (root hash wins)
    const plan = PLAN_MAP[r.plan] || 'free';
    const exp = r.plan_expires_at ? Date.parse(r.plan_expires_at) : null;
    db.users[r.email] = {
      id: r.id, name: r.name, email: r.email,
      hashKind: 'bcrypt', hash: r.password_hash,
      plan: plan === 'free' ? 'free' : plan,
      paidUntil: plan === 'free' ? null : (Number.isFinite(exp) ? exp : null),
      planExpiresAt: plan === 'free' ? null : (r.plan_expires_at || null),
      avatarData: r.avatar_data || null,
      createdAt: r.created_at ? (Date.parse(r.created_at) || Date.now()) : Date.now(),
      importedFrom: 'lix-sqlite'
    };
    stats.users++;
  }
  for (const r of sq.prepare('SELECT * FROM sessions').all()) {
    const email = emailOf.get(r.user_id);
    const exp = Date.parse(r.expires_at);
    if (email && Number.isFinite(exp) && exp > Date.now() && !db.sessions[r.token_hash]) {
      db.sessions[r.token_hash] = { userId: email, exp }; stats.sessions++;
    }
  }
  for (const r of sq.prepare('SELECT * FROM usage').all()) {
    const email = emailOf.get(r.user_id);
    if (!email) continue;
    db.usage[r.day] = db.usage[r.day] || {};
    if (!db.usage[r.day][email]) { db.usage[r.day][email] = { chat: 0, image: 0, video: 0 }; stats.usageDays++; }
    const cur = db.usage[r.day][email];
    cur[r.kind] = Math.max(cur[r.kind] || 0, Number(r.count) || 0);
  }
  for (const r of sq.prepare('SELECT * FROM conversations').all()) {
    const email = emailOf.get(r.user_id); if (!email) continue;
    let messages = [];
    try { const p = JSON.parse(r.messages_json || '[]'); if (Array.isArray(p)) messages = p; } catch (e) {}
    db.conversations[email] = db.conversations[email] || {};
    if (!db.conversations[email][r.id]) {
      db.conversations[email][r.id] = { id: r.id, title: r.title || 'New session', messages, pinned: !!r.pinned, archived: !!r.archived, createdAt: Number(r.created_at) || Date.now(), updatedAt: Number(r.updated_at) || Date.now() };
      stats.conversations++;
    }
  }
  for (const r of sq.prepare('SELECT * FROM notebooks').all()) {
    const email = emailOf.get(r.user_id); if (!email) continue;
    let sources = [];
    try { const p = JSON.parse(r.sources_json || '[]'); if (Array.isArray(p)) sources = p; } catch (e) {}
    db.notebooks[email] = db.notebooks[email] || {};
    if (!db.notebooks[email][r.id]) {
      db.notebooks[email][r.id] = { id: r.id, title: r.title, template: r.template || 'organise', instructions: r.instructions || '', sources, pinned: !!r.pinned, createdAt: r.created_at ? (Date.parse(r.created_at) || Date.now()) : Date.now() };
      stats.notebooks++;
    }
  }
  for (const r of sq.prepare('SELECT * FROM scheduled_tasks').all()) {
    const email = emailOf.get(r.user_id); if (!email) continue;
    db.scheduled[email] = db.scheduled[email] || [];
    if (!db.scheduled[email].some((t) => t.id === r.id)) db.scheduled[email].push({ id: r.id, title: r.title, prompt: r.prompt, schedule_label: r.schedule_label, created_at: r.created_at });
  }
  for (const r of sq.prepare('SELECT * FROM user_preferences').all()) {
    const email = emailOf.get(r.user_id); if (!email) continue;
    db.preferences[email] = {
      themePref: r.theme_pref, notificationsEnabled: !!r.notifications_enabled, customPersona: r.custom_persona,
      avatarColor: r.avatar_color, avatarUri: r.avatar_uri || null, defaultTaskMode: r.default_task_mode,
      autoSpeakReplies: !!r.auto_speak_replies, speechRate: r.speech_rate, mediaAspect: r.media_aspect
    };
    stats.preferences++;
  }
  for (const r of sq.prepare('SELECT * FROM paynow_orders').all()) {
    const email = emailOf.get(r.user_id) || r.email;
    if (!db.payments.some((x) => x.reference === r.reference)) {
      db.payments.push({ reference: r.reference, userId: email, email, plan: PLAN_MAP[r.plan] || r.plan, amount: Number(r.amount_usd), amountUsd: Number(r.amount_usd), method: r.method, phone: r.phone || '', status: r.status || 'pending', applied: !!r.applied, paynowRef: r.paynow_reference || '', pollurl: r.poll_url || '', createdAt: r.created_at ? (Date.parse(r.created_at) || Date.now()) : Date.now(), updatedAt: r.updated_at ? (Date.parse(r.updated_at) || Date.now()) : Date.now(), lastPolledAt: Number(r.last_polled_at) || 0 });
      stats.payments++;
    }
  }
  try {
    for (const r of sq.prepare("SELECT user_id, substr(created_at,1,7) AS m, SUM(input_tokens) AS i, SUM(cached_input_tokens) AS c, SUM(output_tokens) AS o, SUM(cost_usd) AS usd FROM token_ledger GROUP BY user_id, m").all()) {
      const email = emailOf.get(r.user_id); if (!email) continue;
      db.userTokens[email] = db.userTokens[email] || {};
      db.userTokens[email][r.m] = { inputTokens: Number(r.i) || 0, cachedInputTokens: Number(r.c) || 0, outputTokens: Number(r.o) || 0, costUsd: Number((Number(r.usd) || 0).toFixed(6)) };
    }
  } catch (e) { console.log('[migrate] token_ledger skipped:', e.message); }
  try {
    for (const r of sq.prepare('SELECT * FROM artifacts').all()) {
      const email = emailOf.get(r.user_id); if (!email || db.artifacts[r.id]) continue;
      let contentB64 = '';
      const files = r.storage_path ? [r.storage_path, path.join(LIX_STORAGE, 'generated', String(r.user_id), path.basename(String(r.storage_path)))] : [];
      for (const f of files) { try { contentB64 = fs.readFileSync(f).toString('base64'); break; } catch (e) {} }
      db.artifacts[r.id] = { id: r.id, userId: email, email, filename: r.filename, format: r.format, mime: r.mime_type, size: Number(r.file_size) || (contentB64 ? Buffer.from(contentB64, 'base64').length : 0), contentB64, createdAt: r.created_at ? (Date.parse(r.created_at) || Date.now()) : Date.now(), importedFrom: 'lix-sqlite' };
      stats.artifacts++;
    }
  } catch (e) { console.log('[migrate] artifacts skipped:', e.message); }
  try { db.eduCountries = sq.prepare('SELECT name, framework, authority, verification_status FROM edu_countries ORDER BY name').all().map((r) => ({ name: r.name, framework: r.framework, authority: r.authority, verification_status: r.verification_status })); } catch (e) {}
  try { db.eduTopics = sq.prepare('SELECT * FROM edu_topics').all(); } catch (e) {}
  sq.close();
  console.log('[migrate] LIX SQLite imported:', LIX_SQLITE);
} else console.log('[migrate] no LIX SQLite found — skipped');

db.meta.lixImportedAt = Date.now();
db.meta.canonicalPlansV1 = Date.now();
db.meta.sessionsHashed = true;
db.meta.killSwitch = db.meta.killSwitch === true;
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 1));
fs.renameSync(DB_FILE + '.tmp', DB_FILE);
console.log('[migrate] done:', JSON.stringify(stats));
console.log('[migrate] canonical users:', Object.keys(db.users).length, '| conversations:', Object.values(db.conversations).reduce((n, m) => n + Object.keys(m).length, 0), '| payments:', db.payments.length);
