const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fileflyDesktop', {
  isDesktop: true,
  platform: process.platform,
  
  // File dialogs
  openFileDialog: () => ipcRenderer.invoke('dialog:openFile'),
  openFolderDialog: () => ipcRenderer.invoke('dialog:openFolder'),
  
  // Window controls
  minimizeWindow: () => ipcRenderer.send('window:minimize'),
  revealWindow: () => ipcRenderer.send('window:reveal'),
  closeWindow: () => ipcRenderer.send('window:close'),
  quitApp: () => ipcRenderer.send('window:quit'),
  
  // OS Integrations
  openFile: (filePath) => ipcRenderer.invoke('shell:openFile', filePath),
  showInFolder: (filePath) => ipcRenderer.invoke('shell:showInFolder', filePath),
  showNotification: (title, body) => ipcRenderer.send('notify', { title, body }),
  startDrag: (filePath) => ipcRenderer.send('ondragstart', filePath),

  // In-app Updater (GitHub Releases)
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  downloadAndInstallUpdate: (payload) => ipcRenderer.invoke('updater:install', payload),
  openExternalUrl: (url) => ipcRenderer.invoke('shell:openExternal', url),
  onUpdateProgress: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('updater:progress', handler);
    return () => ipcRenderer.removeListener('updater:progress', handler);
  },
});
