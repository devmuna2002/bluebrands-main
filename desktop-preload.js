'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('CODEXISDesktop', {
    platform: process.platform,
    isDesktop: true,
    version: '1.0.0',
    openFolder: () => ipcRenderer.invoke('codexis:open-folder'),
    openFiles: () => ipcRenderer.invoke('codexis:open-files'),
    readProjectFile: filePath => ipcRenderer.invoke('codexis:read-project-file', filePath)
});
