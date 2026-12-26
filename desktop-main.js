'use strict';
const { app, BrowserWindow, shell, ipcMain, dialog, Menu } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const ICON = path.join(ROOT, 'assets', 'icons', 'bluebrands-codexis-512.png');
const DESKTOP_PORT = 3010;
const DESKTOP_PAGE = `http://127.0.0.1:${DESKTOP_PORT}/index.html?desktop=1`;
let mainWindow = null;
const approvedProjectRoots = new Set();
const TEXT_EXTS = new Set(['.js','.jsx','.ts','.tsx','.json','.html','.css','.scss','.md','.txt','.py','.java','.go','.rs','.cs','.php','.sql','.yaml','.yml','.toml','.xml','.svg','.sh','.ps1']);
const IMAGE_MIME = { '.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp' };
const SKIP_DIRS = new Set(['node_modules','.git','.next','dist','build','coverage','.cache','.venv','vendor']);

function isInside(root, target) {
    const rel = path.relative(root, target);
    return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
function readApprovedFile(target) {
    let real;
    try { real = fs.realpathSync(target); } catch (e) { throw new Error('File no longer exists.'); }
    const root = [...approvedProjectRoots].find(r => isInside(r, real));
    if (!root || !isInside(root, real)) throw new Error('Choose a file inside an opened project folder.');
    const ext = path.extname(real).toLowerCase();
    const stat = fs.statSync(real);
    if (!stat.isFile()) throw new Error('Select a file, not a folder.');
    if (IMAGE_MIME[ext]) {
        if (stat.size > 4 * 1024 * 1024) throw new Error('Image files must be under 4 MB.');
        return { name: path.basename(real), path: real, kind: 'image', data: 'data:' + IMAGE_MIME[ext] + ';base64,' + fs.readFileSync(real).toString('base64') };
    }
    if (!TEXT_EXTS.has(ext)) throw new Error('This file type is not supported as prompt context.');
    if (stat.size > 1024 * 1024) throw new Error('Text/code files must be under 1 MB.');
    return { name: path.basename(real), path: real, kind: 'text', text: fs.readFileSync(real, 'utf8') };
}
function listProjectFiles(root) {
    const out = []; let truncated = false;
    function walk(dir, depth) {
        if (depth > 5 || out.length >= 400) { truncated = true; return; }
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
        for (const ent of entries) {
            if (out.length >= 400) { truncated = true; break; }
            if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
            const full = path.join(dir, ent.name);
            try {
                if (ent.isSymbolicLink()) continue;
                if (ent.isDirectory()) walk(full, depth + 1);
                else if (ent.isFile() && (TEXT_EXTS.has(path.extname(ent.name).toLowerCase()) || IMAGE_MIME[path.extname(ent.name).toLowerCase()])) {
                    const st = fs.statSync(full); if (st.size <= 4 * 1024 * 1024) out.push({ name: path.relative(root, full), path: full, kind: IMAGE_MIME[path.extname(ent.name).toLowerCase()] ? 'image' : 'text', size: st.size });
                }
            } catch (e) {}
        }
    }
    walk(root, 0); return { files: out, truncated };
}
function showNativeOpenDialog(options) {
    return mainWindow ? dialog.showOpenDialog(mainWindow, options) : dialog.showOpenDialog(options);
}
function authTokenFile() { return path.join(app.getPath('userData'), 'auth-token.json'); }
function installAuthIPC() {
    ipcMain.handle('codexis:auth-get', async () => {
        try {
            const d = JSON.parse(fs.readFileSync(authTokenFile(), 'utf8'));
            const t = d && typeof d.token === 'string' ? d.token : '';
            return /^[A-Za-z0-9_-]{16,200}$/.test(t) ? t : '';
        } catch (e) { return ''; }
    });
    ipcMain.handle('codexis:auth-set', async (_event, token) => {
        try {
            const t = typeof token === 'string' ? token : '';
            if (!t) { try { fs.rmSync(authTokenFile(), { force: true }); } catch (e) {} return false; }
            if (!/^[A-Za-z0-9_-]{16,200}$/.test(t)) return false;
            fs.mkdirSync(path.dirname(authTokenFile()), { recursive: true });
            fs.writeFileSync(authTokenFile(), JSON.stringify({ token: t, savedAt: Date.now() }));
            return true;
        } catch (e) { return false; }
    });
}
function installDesktopFileIPC() {
    ipcMain.handle('codexis:open-folder', async () => {
        const result = await showNativeOpenDialog({ title: 'Open project folder', properties: ['openDirectory'] });
        if (result.canceled || !result.filePaths[0]) return null;
        const root = fs.realpathSync(result.filePaths[0]); approvedProjectRoots.add(root);
        return Object.assign({ name: path.basename(root), path: root }, listProjectFiles(root));
    });
    ipcMain.handle('codexis:open-files', async () => {
        const result = await showNativeOpenDialog({ title: 'Open files', properties: ['openFile','multiSelections'], filters: [{ name: 'Code, text and images', extensions: [...TEXT_EXTS].map(x => x.slice(1)).concat(['png','jpg','jpeg','webp']) }] });
        if (result.canceled) return [];
        return result.filePaths.slice(0, 5).map(file => {
            const real = fs.realpathSync(file); approvedProjectRoots.add(path.dirname(real)); return readApprovedFile(real);
        });
    });
    ipcMain.handle('codexis:read-project-file', async (_event, target) => {
        if (typeof target !== 'string' || target.length > 2048) throw new Error('Invalid project file path.');
        return readApprovedFile(target);
    });
}

// ONE canonical backend (server.js) serves website + desktop + mobile
// from ONE database (Supabase Postgres — see lib/supabase.js). Probe order:
//   1. $CODEXIS_SERVER_URL (explicit override)
//   2. http://127.0.0.1:3001 — `node server.js` running on this PC
//   3. the hosted canonical server (Vercel) — same Supabase database, so a
//      packaged CODEXIS install is on the same accounts/plans/chats as the
//      website and mobile app with no local server at all.
// Only when none of them answer does the embedded fallback (port 3010,
// local file store) start, so the app still works fully offline.
const CLOUD_SERVER_URL = 'https://bluebrands-vercel-fixed.vercel.app';
async function probeSharedServer() {
    const candidates = [];
    if (process.env.CODEXIS_SERVER_URL) candidates.push({ base: String(process.env.CODEXIS_SERVER_URL).replace(/\/+$/, ''), timeout: 2500 });
    candidates.push({ base: 'http://127.0.0.1:3001', timeout: 900 });
    candidates.push({ base: CLOUD_SERVER_URL, timeout: 3000 });
    for (const { base, timeout } of candidates) {
        try {
            const r = await fetch(base + '/health', { signal: AbortSignal.timeout(timeout) });
            if (!r.ok) continue;
            const d = await r.json().catch(() => null);
            if (d && d.ok && (d.service === 'blubrands' || d.service === '6minds-api')) return base;
        } catch (e) { /* not running / unreachable — try the next candidate */ }
    }
    return null;
}

function startBackend() {
    // Embedded fallback (shared server not running): host the same
    // zero-dependency API in Electron's main process.
    // - Unpackaged (electron . from the repo): use the repo's own
    //   data/ directory — literally the same db.json as `node server.js`.
    // - Packaged install: app.asar is read-only, so keep data in
    //   userData (survives upgrades), seeded from data/seed.json.
    process.env.PORT = String(DESKTOP_PORT);
    process.env.LEGACY_PORT = '0';
    const dataDir = app.isPackaged
        ? path.join(app.getPath('userData'), 'data')
        : path.join(app.getAppPath(), 'data');
    const dbFile = path.join(dataDir, 'db.json');
    fs.mkdirSync(dataDir, { recursive: true });
    if (!fs.existsSync(dbFile)) {
        let seeded = false;
        for (const seedName of ['seed.json', 'db.json']) {
            try { fs.copyFileSync(path.join(app.getAppPath(), 'data', seedName), dbFile); seeded = true; break; } catch (e) {}
        }
        if (!seeded) fs.writeFileSync(dbFile, JSON.stringify({ users: {}, sessions: {}, usage: {}, payments: [] }, null, 2));
    }
    process.env.BLUBRANDS_DATA_DIR = dataDir;
    try { require(path.join(app.getAppPath(), 'server.js')); }
    catch (e) { console.error('[backend] cannot start:', e && e.stack || e); }
}

function waitForServer(url, attempts = 60) {
    return new Promise((resolve, reject) => {
        const check = () => {
            fetch(url).then(r => r.ok ? resolve() : (attempts-- > 0 ? setTimeout(check, 200) : reject(new Error('Server unavailable'))))
                .catch(() => attempts-- > 0 ? setTimeout(check, 200) : reject(new Error('Server unavailable')));
        };
        check();
    });
}

async function createWindow() {
    const shared = await probeSharedServer().catch(() => null);
    let pageUrl = DESKTOP_PAGE;
    if (shared) {
        pageUrl = shared + '/index.html?desktop=1';
        console.log('[backend] using shared canonical server at ' + shared + ' (same database as website + mobile app)');
    } else {
        startBackend();
        await waitForServer(DESKTOP_PAGE).catch(e => console.error('[backend] startup timeout:', e.message));
    }

    mainWindow = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 390,
        minHeight: 540,
        fullscreen: false,
        fullscreenable: false,
        title: 'CODEXIS · Blubrands AI',
        icon: ICON,
        backgroundColor: '#050507',
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'desktop-preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            devTools: !app.isPackaged
        }
    });

    mainWindow.maximize();
    console.log('[app] window created', new Date().toISOString());
    mainWindow.loadURL(pageUrl);
    mainWindow.webContents.on('did-finish-load', () => console.log('[app] page loaded', new Date().toISOString()));

    // Never leave a blank window: if the page itself fails to load (local
    // backend down), show a readable error page instead of a black screen.
    let showedErrorPage = false;
    mainWindow.webContents.on('did-fail-load', (_e, code, desc, failedUrl, isMainFrame) => {
        if (!isMainFrame || showedErrorPage) return;
        showedErrorPage = true;
        console.error('[app] page failed to load:', code, desc, failedUrl);
        const html = '<!doctype html><meta charset="utf-8"><title>CODEXIS — starting problem</title>' +
            '<body style="margin:0;font:16px/1.5 system-ui,Segoe UI,Arial,sans-serif;background:#08080b;color:#f5f5f7;display:grid;place-items:center;min-height:100vh">' +
            '<div style="max-width:520px;padding:32px;text-align:center"><h1 style="font-size:24px;margin:0 0 12px">CODEXIS could not start its local server</h1>' +
            '<p style="color:#a1a1aa">The Blubrands backend did not answer.<br>Start the shared server with <b>node server.js</b> (port 3001) so desktop, website and mobile use the same database — or close CODEXIS, make sure no other copy is running, then open it again. If it keeps happening, reinstall CODEXIS.</p>' +
            '<p style="color:#71717a;font-size:13px">Error ' + code + ': ' + desc + '</p></div></body>';
        mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
    });

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//i.test(url)) shell.openExternal(url);
        return { action: 'deny' };
    });

    mainWindow.on('closed', () => { mainWindow = null; });

    // Diagnostics: surface renderer console errors and the exact crash reason.
    mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
        const isErr = level === 'error' || level === 'warning' || level >= 3;
        if (isErr) console.error('[renderer]', String(level), message, '(' + sourceId + ':' + line + ')');
    });
    mainWindow.webContents.on('render-process-gone', (_e, details) => {
        console.error('[renderer-gone]', new Date().toISOString(), JSON.stringify(details));
    });
}

app.whenReady().then(() => {
    Menu.setApplicationMenu(null); // no File/Edit/View/Window/Help menu bar
    installDesktopFileIPC();
    installAuthIPC();
    return createWindow();
});
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
    // The local API server shares this process and exits with the desktop app.
});
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
