'use strict';
// Temporary: capture the desktop welcome + chat screens as PNGs for visual QA.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const OUT = process.env.SHOT_DIR || __dirname;
const url = process.env.SHOT_URL || 'http://127.0.0.1:3010/index.html?desktop=1';

process.env.PORT = '3010';
process.env.LEGACY_PORT = '0';
process.env.BLUBRANDS_DATA_DIR = process.env.BLUBRANDS_DATA_DIR || path.join(app.getPath('userData'), 'shot-data');
fs.mkdirSync(process.env.BLUBRANDS_DATA_DIR, { recursive: true });
try { require(path.join(__dirname, 'server.js')); } catch (e) { console.error('backend:', e.message); }

const wait = ms => new Promise(r => setTimeout(r, ms));

app.whenReady().then(async () => {
    const win = new BrowserWindow({
        width: 1440, height: 900, show: true, backgroundColor: '#050507',
        webPreferences: { preload: path.join(__dirname, 'desktop-preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
    });
    win.webContents.on('console-message', (_e, level, message, line, src) => {
        if (level === 'error' || level >= 3) console.log('[console]', message, src + ':' + line);
    });
    win.webContents.on('render-process-gone', (_e, d) => console.log('[gone]', JSON.stringify(d)));
    await win.loadURL(url);
    await wait(4500);
    if (process.env.SHOT_EVAL) {
        let code = process.env.SHOT_EVAL;
        if (code.startsWith('@')) code = fs.readFileSync(code.slice(1), 'utf8');
        try { const r = await win.webContents.executeJavaScript(code); console.log('EVAL RESULT', JSON.stringify(r)); }
        catch (e) { console.error('EVAL failed:', e.message); }
        await wait(2500);
    }
    const png = await win.webContents.capturePage();
    const file = path.join(OUT, process.env.SHOT_NAME || 'welcome.png');
    fs.writeFileSync(file, png.toPNG());
    console.log('SAVED', file, png.getSize().width + 'x' + png.getSize().height);
    app.quit();
}).catch(e => { console.error('FATAL', e); app.exit(1); });
