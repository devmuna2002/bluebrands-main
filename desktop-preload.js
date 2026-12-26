'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('CODEXISDesktop', {
    platform: process.platform,
    isDesktop: true,
    version: '1.0.0',
    openFolder: () => ipcRenderer.invoke('codexis:open-folder'),
    openFiles: () => ipcRenderer.invoke('codexis:open-files'),
    readProjectFile: filePath => ipcRenderer.invoke('codexis:read-project-file', filePath),
    // Shared sign-in token across origins (localhost server vs cloud):
    // localStorage is per-origin, so without this the desktop app asks
    // for sign-in again whenever the loaded server origin changes.
    authGet: () => ipcRenderer.invoke('codexis:auth-get'),
    authSet: token => ipcRenderer.invoke('codexis:auth-set', token)
});
