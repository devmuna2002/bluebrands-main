// ============================================================
// LIX -> "our AI system" (the Blubrands backend in ../server.js)
//   • Auth:      POST /api/auth/login | /register, GET /api/auth/me, /api/usage
//                (X-Auth-Token header, same token the website stores)
//   • AI proxy:  /api/ai?target=gen&path=<upstream path>
//                - chat:  POST /v1/chat/completions  (model openai/gpt-6.2-sol)
//                         fallback target=text /openai (openai-fast)
//                - image: GET  /image/<prompt>?model=...&width=..&height=..&seed=..
//                - edit:  POST /v1/images/edits (FLUX Kontext Pro, base64 data URI)
//   • The server counts usage per account/plan and answers
//     429 + X-Usage-Limit: 1 when a daily limit is hit, 401 + X-Auth-Required: 1
//     when signed out. Pollinations keys rotate on upstream 401/402/429 —
//     exactly like aiFetch() in index.html.
// ============================================================
import { Platform } from 'react-native';
// SDK 58: the classic downloadAsync/readAsStringAsync API lives in /legacy.
import * as FileSystem from 'expo-file-system/legacy';
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';

export const CHAT_MODEL = 'gpt-6-luna';
// No keys in the app bundle (SixMinds/LIX pattern): backend injects its
// server-side POLLINATIONS_API_KEY; a user custom key still overrides.
const BUILT_IN_KEYS = [];

const SERVER_PORT = 3001;

function cleanUrl(u) { return String(u || '').trim().replace(/\/+$/, ''); }

function expoConstants() {
  try { return require('expo-constants').default; } catch (e) { return null; }
}

// When the app runs through Expo Go / a dev build, Expo knows your computer's
// Wi-Fi address (it's where the JS bundle came from). Our backend runs on that
// same computer, so use it instead of "localhost" (which on a phone is the
// phone itself).
function autoDetectDevBase() {
  if (Platform.OS === 'web') return null;
  const C = expoConstants();
  if (!C) return null;
  const raw =
    (C.expoConfig && C.expoConfig.hostUri) ||
    (C.expoGoConfig && C.expoGoConfig.debuggerHost) ||
    (C.manifest2 && C.manifest2.extra && C.manifest2.extra.expoGo && C.manifest2.extra.expoGo.debuggerHost) ||
    (C.manifest && C.manifest.debuggerHost) ||
    '';
  const host = String(raw).split('/')[0].replace(/:\d+$/, '');
  if (!host || /^(localhost|127\.|0\.0\.0\.0)/.test(host)) return null;
  if (/exp\.direct|ngrok|\.expo\./i.test(host)) return null; // tunnel mode: port 3001 is not exposed
  return `http://${host}:${SERVER_PORT}`;
}

// Where is the LIX backend (server.js)? In order:
//   1. EXPO_PUBLIC_API_URL            (.env file)
//   2. expo.extra.apiUrl in app.json  (put your hosted HTTPS server here)
//   3. auto-detected computer address (Expo Go / dev build on the same Wi-Fi)
//   4. emulator / web defaults
// Anything typed in Settings -> Server address overrides all of these.
export function defaultBaseUrl() {
  if (process.env.EXPO_PUBLIC_API_URL) return cleanUrl(process.env.EXPO_PUBLIC_API_URL);
  const C = expoConstants();
  const fromConfig = C && C.expoConfig && C.expoConfig.extra && C.expoConfig.extra.apiUrl;
  if (fromConfig) return cleanUrl(fromConfig);
  const dev = autoDetectDevBase();
  if (dev) return dev;
  return Platform.OS === 'android' ? `http://10.0.2.2:${SERVER_PORT}` : `http://localhost:${SERVER_PORT}`;
}

const state = {
  base: defaultBaseUrl(),
  token: null,
  customKey: '',
  keyIndex: 0,
};

// ======================================================================
// AUTO-CONNECT
// LIX finds its own server — no address typing:
//   1. tries the address it already has / used last time / Expo's dev host
//   2. otherwise scans your Wi-Fi (the phone's /24 network) for the server on
//      port 3001 and remembers where it was found
//   3. re-checks whenever the app comes back to the foreground, the Wi-Fi
//      changes, or a request fails — and retries that request automatically.
// ======================================================================
const NO_SERVER_HINT =
  'LIX looked for its server on your Wi-Fi but could not find it. Start server.js on your computer (it must listen on 0.0.0.0, port 3001) and keep your phone and computer on the same Wi-Fi.';
const LAST_KEY = 'lix_last_server';
const listeners = new Set();
const net = { status: 'idle' }; // idle | searching | online | offline

function setStatus(status) {
  net.status = status;
  const snap = { status, base: state.base };
  listeners.forEach((cb) => { try { cb(snap); } catch (e) {} });
}
export function onServerChange(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; }
export function getServerStatus() { return { status: net.status, base: state.base }; }

function networkError(e) {
  const err = new Error(`Can't reach the LIX server (${state.base}). ${NO_SERVER_HINT}`);
  err.network = true;
  err.cause = e;
  return err;
}

// Is there a LIX server at `base`?
//   lenient: any HTTP answer below 500 counts (used for addresses we already know)
//   strict : must look like our JSON API (used when scanning unknown hosts)
async function probe(base, timeoutMs, strict) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => { if (ctrl) ctrl.abort(); }, timeoutMs || 1500);
  try {
    const r = await fetch(base + '/api/usage', { headers: { Accept: 'application/json' }, signal: ctrl ? ctrl.signal : undefined });
    if (r.status >= 500) return false;
    if (!strict) return true;
    const ct = String((r.headers && r.headers.get && r.headers.get('content-type')) || '');
    if (/json/i.test(ct)) return true;
    if (r.headers && r.headers.get && r.headers.get('x-auth-required')) return true;
    try { JSON.parse(await r.text()); return true; } catch (e) { return false; }
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function readLastKnown() {
  try { return cleanUrl(await AsyncStorage.getItem(LAST_KEY)); } catch (e) { return ''; }
}
async function rememberServer(base) {
  try { await AsyncStorage.setItem(LAST_KEY, base); } catch (e) {}
}

async function phoneIp() {
  try {
    const Network = require('expo-network');
    const ip = await Network.getIpAddressAsync();
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip || '') && ip !== '0.0.0.0' ? ip : null;
  } catch (e) {
    return null;
  }
}

// Probe every address on the phone's /24 network, nearest numbers first.
async function scanSubnet(ip) {
  const parts = ip.split('.');
  const prefix = parts.slice(0, 3).join('.');
  const self = Number(parts[3]);
  const hosts = [];
  for (let i = 1; i <= 254; i++) if (i !== self) hosts.push(i);
  hosts.sort((x, y) => Math.abs(x - self) - Math.abs(y - self));
  let found = null;
  let next = 0;
  const worker = async () => {
    while (!found && next < hosts.length) {
      const base = `http://${prefix}.${hosts[next++]}:${SERVER_PORT}`;
      if (await probe(base, 900, true)) found = found || base;
    }
  };
  await Promise.all(Array.from({ length: 40 }, worker));
  return found;
}

async function runDiscovery() {
  const seen = new Set();
  const list = [];
  const add = (u) => { u = cleanUrl(u); if (u && !seen.has(u)) { seen.add(u); list.push(u); } };
  add(state.base);
  add(await readLastKnown());
  add(process.env.EXPO_PUBLIC_API_URL);
  const C = expoConstants();
  add(C && C.expoConfig && C.expoConfig.extra && C.expoConfig.extra.apiUrl);
  add(autoDetectDevBase());
  if (Platform.OS === 'android') add(`http://10.0.2.2:${SERVER_PORT}`);
  add(`http://localhost:${SERVER_PORT}`);

  const hits = await Promise.all(list.map((u) => probe(u, 1500, false)));
  const i = hits.findIndex(Boolean);
  if (i >= 0) return list[i];

  if (Platform.OS === 'web') return null;
  if (/^https:/i.test(state.base)) return null; // hosted server: nothing to scan for
  const ip = await phoneIp();
  return ip ? scanSubnet(ip) : null;
}

let discovering = null;
let lastMiss = 0;
export function discoverServer(opts) {
  if (discovering) return discovering;
  if (!(opts && opts.force) && Date.now() - lastMiss < 15000) return Promise.resolve(null);
  discovering = (async () => {
    setStatus('searching');
    try {
      const found = await runDiscovery();
      if (found) {
        state.base = found;
        lastMiss = 0;
        rememberServer(found);
        setStatus('online');
        return found;
      }
      lastMiss = Date.now();
      setStatus('offline');
      return null;
    } catch (e) {
      lastMiss = Date.now();
      setStatus('offline');
      return null;
    } finally {
      discovering = null;
    }
  })();
  return discovering;
}

// Call on startup, when the app returns to the foreground and when the Wi-Fi
// changes: keeps the current server if it still answers, otherwise searches.
export async function connect() {
  if (discovering) return !!(await discovering);
  if (await probe(state.base, 2500, false)) {
    rememberServer(state.base);
    setStatus('online');
    return true;
  }
  return !!(await discoverServer({ force: true }));
}

// fetch() that heals itself: if the server can't be reached, search the
// network, then retry the same request against the address it was found at.
async function request(url, options) {
  const usedBase = state.base;
  try {
    return await fetch(url, options);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    if (url.indexOf(usedBase) === 0) {
      const found = await discoverServer();
      if (found) {
        try {
          return await fetch(found + url.slice(usedBase.length), options);
        } catch (e2) {
          if (e2 && e2.name === 'AbortError') throw e2;
          throw networkError(e2);
        }
      }
    }
    throw networkError(e);
  }
}

// Quick reachability check for Settings -> Test connection.
export async function pingServer(timeoutMs) {
  const ok = await probe(state.base, timeoutMs || 6000, false);
  return ok ? { ok: true } : { ok: false, hint: NO_SERVER_HINT };
}

export function setBaseUrl(url) {
  state.base = String(url || defaultBaseUrl()).trim().replace(/\/+$/, '');
}
export function getBaseUrl() { return state.base; }
export function setCustomKey(k) { state.customKey = String(k || '').trim(); }
export function getToken() { return state.token; }

// ---- token storage (SecureStore on native, localStorage on web) ----
const TOKEN_KEY = 'lix_auth_token';
export async function loadToken() {
  try {
    if (Platform.OS === 'web') {
      state.token = globalThis.localStorage ? globalThis.localStorage.getItem(TOKEN_KEY) : null;
    } else {
      state.token = await SecureStore.getItemAsync(TOKEN_KEY);
    }
  } catch (e) { state.token = null; }
  return state.token;
}
export async function saveToken(token) {
  state.token = token || null;
  try {
    if (Platform.OS === 'web') {
      if (globalThis.localStorage) {
        if (token) globalThis.localStorage.setItem(TOKEN_KEY, token);
        else globalThis.localStorage.removeItem(TOKEN_KEY);
      }
    } else if (token) await SecureStore.setItemAsync(TOKEN_KEY, token);
    else await SecureStore.deleteItemAsync(TOKEN_KEY);
  } catch (e) { /* storage unavailable — keep token in memory */ }
}

// Generic secure key-value (used for the auto-login device credentials).
export async function getSecure(key) {
  try {
    if (Platform.OS === 'web') return globalThis.localStorage ? globalThis.localStorage.getItem(key) : null;
    return await SecureStore.getItemAsync(key);
  } catch (e) { return null; }
}
export async function setSecure(key, value) {
  try {
    if (Platform.OS === 'web') {
      if (globalThis.localStorage) globalThis.localStorage.setItem(key, value);
    } else {
      await SecureStore.setItemAsync(key, value);
    }
  } catch (e) { /* storage unavailable */ }
}

function keyPool() {
  const pool = [];
  if (state.customKey) pool.push(state.customKey);
  return pool.concat(BUILT_IN_KEYS);
}
function authHeaders(extra) {
  const h = Object.assign({}, extra || {});
  if (state.token) h['X-Auth-Token'] = state.token;
  return h;
}

// ---- our backend's friendly error signals ----
function headerOf(res, name) {
  try {
    if (!res || !res.headers) return null;
    if (typeof res.headers.get === 'function') return res.headers.get(name);
    return res.headers[name] || res.headers[name.toLowerCase()] || null;
  } catch (e) { return null; }
}
const isUsageLimitRes = (res) => !!res && res.status === 429 && headerOf(res, 'X-Usage-Limit') === '1';
const isAuthRequiredRes = (res) => !!res && res.status === 401 && headerOf(res, 'X-Auth-Required') === '1';

async function throwForLimit(res, kind) {
  let info = null;
  try { info = await res.clone().json(); } catch (e) {}
  const limit = (info && info.limit) || (kind === 'image' ? 8 : kind === 'video' ? 3 : 30);
  const label = (info && info.planLabel) || 'Starter';
  const err = new Error(
    kind === 'image'
      ? `Daily image limit reached (${limit} on ${label}). Upgrade to Pro for 150 images a day.`
      : kind === 'video'
        ? `Daily video limit reached (${limit} on ${label}). Upgrade to Pro for 40 videos a day.`
        : `Daily message limit reached (${limit} on ${label}). Upgrade to Pro for 600 messages a day.`
  );
  err.usageLimit = true;
  throw err;
}
async function checkLimit(res, kind) {
  if (isUsageLimitRes(res)) await throwForLimit(res, kind);
  if (isAuthRequiredRes(res)) {
    const err = new Error('Your session expired — sign in again to keep using LIX.');
    err.authExpired = true;
    throw err;
  }
}

// Same rotation as the website's aiFetch(): upstream key failures rotate,
// but our backend's own limit/auth answers are final (never rotate past them).
export async function aiFetch(path, options, target) {
  options = options || {};
  const pool = keyPool();
  let res = null;
  // Server-managed key (default): single attempt, no Authorization header —
  // the backend injects its key and rotates server-side, like SixMinds.
  const attempts = pool.length ? pool.map((_, i) => pool[(state.keyIndex + i) % pool.length]) : [null];
  for (let i = 0; i < attempts.length; i++) {
    const proxyUrl = `${state.base}/api/ai?target=${target || 'gen'}&path=${encodeURIComponent(path)}`;
    const key = attempts[i];
    const headers = authHeaders(Object.assign({}, options.headers || {}, key ? { Authorization: 'Bearer ' + key } : {}));
    try {
      res = await request(proxyUrl, Object.assign({}, options, { headers }));
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.network)) throw e;
      res = null;
      continue;
    }
    if (isUsageLimitRes(res) || isAuthRequiredRes(res)) return res;
    if (res.status === 401 || res.status === 402 || res.status === 429) {
      if (pool.length) state.keyIndex = (state.keyIndex + i + 1) % pool.length;
      if (attempts.length > 1) continue; else return res;
    }
    return res;
  }
  if (!res) throw new Error(`Could not reach the AI server at ${state.base}. Check Settings → Server URL.`);
  return res;
}

// ---- account API ----
async function authApi(pathname, body) {
  const r = await request(state.base + pathname, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body || {}),
  });
  let d = {};
  try { d = await r.json(); } catch (e) {}
  if (!r.ok) throw new Error(d.error || `Request failed (${r.status}) — is the server running?`);
  return d;
}
export const apiLogin = (email, password) => authApi('/api/auth/login', { email, password });
export const apiRegister = (name, email, password) => authApi('/api/auth/register', { name, email, password });
export async function apiLogout() {
  try { await request(state.base + '/api/auth/logout', { method: 'POST', headers: authHeaders() }); } catch (e) {}
  await saveToken(null);
}
export async function apiMe() {
  const r = await request(state.base + '/api/auth/me', { headers: authHeaders() });
  if (r.status === 401) { const e = new Error('Not signed in.'); e.authExpired = true; throw e; }
  if (!r.ok) throw new Error('Could not reach the server.');
  return r.json(); // { user, usage }
}
export async function apiUsage() {
  const r = await request(state.base + '/api/usage', { headers: authHeaders() });
  if (!r.ok) throw new Error('Usage unavailable.');
  return r.json(); // { plan, used:{chat,image,video}, limits:{...} }
}
export async function apiModelsCount() {
  const r = await aiFetch('/v1/models', { method: 'GET' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const data = await r.json();
  return Array.isArray(data.data) ? data.data.length : Array.isArray(data) ? data.length : 0;
}

// ---- LIX personality (our BASE_SYSTEM, trimmed for mobile) ----
export const BASE_SYSTEM =
  'You are LIX — the friendly, sharp creative sidekick of Blubrands Ai, a digital studio in Harare, Zimbabwe.\n\n' +
  'Personality: warm, upbeat and genuinely human — like a helpful friend, never a corporate robot. ' +
  'Be catchy and encouraging, love the user\'s idea first, then deliver the goods.\n\n' +
  'Rules:\n' +
  '- Do precisely what was asked (5 points = 5 points; code/table/lists in that exact format).\n' +
  '- Structure answers clearly with short paragraphs, **bold**, lists and headings where they help.\n' +
  '- Be accurate and practical; if unsure, say so honestly.\n' +
  '- Concise by default: usually 2–5 sentences or a few bullets. Expand only when asked for depth.\n' +
  '- Use the conversation memory naturally ("building on that…").';

const MODE_SYSTEMS = {
  chat: BASE_SYSTEM,
  summarise:
    BASE_SYSTEM +
    '\n\nYou are now in SUMMARISE mode. If the user has not pasted text yet, politely ask them to paste the text (or a link title + text) to summarise. Once they do, give: a one-line TL;DR, then 3–5 key points, then anything they should act on.',
  ideas:
    BASE_SYSTEM +
    '\n\nYou are now in IDEAS mode. Brainstorm bold, original concepts — names, features, campaigns or stories. Give each idea a short punchy title plus one line of why it works. Finish by recommending your top pick.',
  image:
    BASE_SYSTEM +
    '\n\nHelpful note: the user is in IMAGE mode, so their next message will be turned into a picture by the image studio. If they ask for a write-up, write it — otherwise just confirm the visual brief in one line.',
};

// ---- chat (non-streaming on mobile; same model + fallback as the web studio) ----
export async function chat(messages, mode, signal) {
  const system = MODE_SYSTEMS[mode] || MODE_SYSTEMS.chat;
  const full = [{ role: 'system', content: system }].concat(messages);
  let lastErr = null;
  try {
    const res = await aiFetch('/v1/chat/completions', {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: CHAT_MODEL, messages: full }),
    }, 'gen');
    await checkLimit(res, 'chat');
    if (res.ok) {
      const d = await res.json();
      const t = d && d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
      if (t && String(t).trim()) return String(t);
      lastErr = new Error('Empty AI response');
    } else lastErr = new Error('API ' + res.status);
  } catch (e) {
    if (e && (e.name === 'AbortError' || e.usageLimit || e.authExpired || e.network)) throw e;
    lastErr = e;
  }
  // Fallback — classic text endpoint, same as the website uses.
  const plain = messages
    .map((m) => (m.role === 'user' ? 'User: ' : 'LIX: ') + (typeof m.content === 'string' ? m.content : '[attachment]'))
    .join('\n\n');
  const res2 = await request(`${state.base}/api/ai?target=text&path=${encodeURIComponent('/openai')}`, {
    method: 'POST',
    signal,
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      model: 'openai-fast',
      messages: [{ role: 'user', content: system + '\n\nRecent conversation:\n' + plain.slice(-5000) }],
    }),
  });
  await checkLimit(res2, 'chat');
  if (res2.ok) {
    const d = await res2.json();
    const t = d && d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
    if (t && String(t).trim()) return String(t);
  }
  throw lastErr || new Error('Text generation failed — try again shortly.');
}

// ---- image model routing (same task table as the website studio) ----
const DEFAULT_IMAGE_MODEL = 'google/gemini-nano-banana-3';
const IMAGE_MODEL_NAMES = {
  'openai/gpt-image-2': 'GPT Image 2',
  'bytedance/seedream-5.0-pro': 'Seedream 5 Pro',
  'ideogram-ai/ideogram-v4-quality': 'Ideogram V4',
  'black-forest-labs/flux.2-max': 'FLUX.2 Max',
  'recraft/recraft-v4.1-vector': 'Recraft V4.1',
  'black-forest-labs/flux.1-kontext-pro': 'FLUX Kontext Pro',
  'google/gemini-nano-banana-3': 'Nano Banana 3',
};
const IMAGE_TASK_RULES = [
  { id: 'recraft/recraft-v4.1-vector', re: /\b(logo|vector|icon|emblem|monogram|badge|svg)\b/i },
  { id: 'openai/gpt-image-2', re: /\b(church|gospel|worship|sermon|congregation|bible|choir|pastor|prayer|fellowship)\b/i },
  { id: 'ideogram-ai/ideogram-v4-quality', re: /\b(poster|typography|lettering|slogan|headline|caption|quote|text-heavy|print-ready)\b/i },
  { id: 'bytedance/seedream-5.0-pro', re: /\b(advert|advertisement|advertising|ads?|promo|promotion|sale|marketing|campaign|discount|launch|banner|commercial|clearance)\b/i },
  { id: 'openai/gpt-image-2', re: /\b(corporate|business|company|conference|seminar|workshop|webinar|expo|agency|enterprise|flyer|flier)\b/i },
  { id: 'black-forest-labs/flux.2-max', re: /\b(background|backdrop|landscape|scenery|wallpaper|horizon|skyline|texture)\b/i },
];
export function pickImageModel(text) {
  const t = String(text || '');
  for (const r of IMAGE_TASK_RULES) if (r.re.test(t)) return r.id;
  return DEFAULT_IMAGE_MODEL;
}
export const imageModelName = (id) => IMAGE_MODEL_NAMES[id] || id;

// Download one generated image through our proxy (auth + key headers ride along).
// Native: expo-file-system downloadAsync -> local file URI.
// Web: fetch blob -> object URL.
async function downloadImage(path, headers, fileName) {
  if (Platform.OS === 'web') {
    const r = await request(`${state.base}/api/ai?target=gen&path=${encodeURIComponent(path)}`, { headers });
    if (isUsageLimitRes(r)) { const e = new Error('Daily image limit reached. Upgrade to Pro for 150 images a day.'); e.usageLimit = true; throw e; }
    if (isAuthRequiredRes(r)) { const e = new Error('Your session expired — sign in again to keep generating.'); e.authExpired = true; throw e; }
    if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
    const blob = await r.blob();
    if (!blob.type || !blob.type.startsWith('image')) throw new Error('The image service returned a non-image response.');
    return { uri: URL.createObjectURL(blob), status: 200, headers: {} };
  }
  const dir = FileSystem.cacheDirectory + 'lix/';
  try { await FileSystem.makeDirectoryAsync(dir, { intermediates: true }); } catch (e) {}
  const dest = dir + fileName;
  const download = () =>
    FileSystem.downloadAsync(`${state.base}/api/ai?target=gen&path=${encodeURIComponent(path)}`, dest, { headers });
  let result;
  try {
    result = await download();
  } catch (e) {
    const found = await discoverServer();
    if (!found) throw networkError(e);
    try { result = await download(); } catch (e2) { throw networkError(e2); }
  }
  return { uri: dest, status: result.status, headers: result.headers || {}, mimeType: result.mimeType };
}

export async function generateImage(prompt, opts) {
  opts = opts || {};
  const w = opts.width || 1024;
  const h = opts.height || 1024;
  const seed = opts.seed != null ? opts.seed : Math.floor(Math.random() * 999999);
  const model = opts.model || pickImageModel(prompt);
  const pathFor = (m) =>
    '/image/' + encodeURIComponent(prompt) +
    `?model=${encodeURIComponent(m)}&width=${w}&height=${h}&seed=${seed}&nologo=true`;

  const attempt = async (modelId) => {
    const pool = keyPool();
    let lastStatus = null;
    for (let i = 0; i < pool.length; i++) {
      const key = pool[(state.keyIndex + i) % pool.length];
      const headers = authHeaders({ Authorization: 'Bearer ' + key });
      let out;
      try {
        out = await downloadImage(pathFor(modelId), headers, `lix_${seed}_${i}.jpg`);
      } catch (e) {
        if (e && (e.usageLimit || e.authExpired)) throw e;
        lastStatus = e.status || lastStatus;
        continue;
      }
      const hMap = out.headers || {};
      const usageLimited = out.status === 429 && (hMap['X-Usage-Limit'] === '1' || hMap['x-usage-limit'] === '1');
      const authReq = out.status === 401 && (hMap['X-Auth-Required'] === '1' || hMap['x-auth-required'] === '1');
      if (usageLimited) {
        const err = new Error(`Daily image limit reached. Upgrade to Pro for 150 images a day.`);
        err.usageLimit = true;
        throw err;
      }
      if (authReq) {
        const err = new Error('Your session expired — sign in again to keep generating.');
        err.authExpired = true;
        throw err;
      }
      if (out.status >= 200 && out.status < 300) return { uri: out.uri, model: modelId, name: imageModelName(modelId), seed };
      lastStatus = out.status;
      if (out.status === 401 || out.status === 402 || out.status === 429) {
        state.keyIndex = (state.keyIndex + i + 1) % pool.length;
        continue; // upstream key problem — rotate
      }
      const err = new Error(`${imageModelName(modelId)} returned HTTP ${out.status}.`);
      err.status = out.status;
      throw err;
    }
    const err = new Error(`${imageModelName(modelId)} is unavailable right now (HTTP ${lastStatus || 'network'}).`);
    err.status = lastStatus;
    throw err;
  };

  try {
    return await attempt(model);
  } catch (e) {
    if (e && (e.usageLimit || e.authExpired)) throw e;
    // One retry with a backup model — same resilience as the web studio.
    const backup = model === 'openai/gpt-image-2' ? 'google/gemini-nano-banana-3' : 'bytedance/seedream-5.0-pro';
    const canRetry = !e.status || [400, 408, 422, 429].indexOf(e.status) > -1 || e.status >= 500;
    if (canRetry && backup !== model) {
      try { return await attempt(backup); } catch (e2) {
        if (e2 && (e2.usageLimit || e2.authExpired)) throw e2;
        throw new Error(`Image generation failed with ${imageModelName(model)} and ${imageModelName(backup)}. Please retry shortly.`);
      }
    }
    throw e;
  }
}

// Edit an attached design with FLUX Kontext Pro (base64 data URI in JSON body).
export async function editImage(prompt, dataUri) {
  const res = await aiFetch('/v1/images/edits', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'black-forest-labs/flux.1-kontext-pro',
      prompt: String(prompt || 'edit the image'),
      image: dataUri,
      response_format: 'url',
    }),
  }, 'gen');
  await checkLimit(res, 'image');
  if (res.ok) {
    const d = await res.json().catch(() => null);
    const item = d && d.data && d.data[0];
    const u = item && (item.url || (item.b64_json ? 'data:image/png;base64,' + item.b64_json : null));
    if (u) return { uri: u, model: 'black-forest-labs/flux.1-kontext-pro', name: imageModelName('black-forest-labs/flux.1-kontext-pro') };
  }
  throw new Error('Design editing is unavailable right now — try again shortly.');
}

// Read a picked photo as a base64 data URI for the edit endpoint.
export async function fileToDataUri(uri) {
  const b64 = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });
  return 'data:image/jpeg;base64,' + b64;
}

export { isUsageLimitRes, isAuthRequiredRes };
