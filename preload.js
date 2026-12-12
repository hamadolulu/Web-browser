const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('browserAPI', {
  navigate: (url) => ipcRenderer.send('navigate-url', url),
  goBack: () => ipcRenderer.send('nav-back'),
  goForward: () => ipcRenderer.send('nav-forward'),
  reload: () => ipcRenderer.send('nav-reload'),
  setTheme: (theme) => ipcRenderer.send('set-theme', theme),
  toggleIncognito: () => ipcRenderer.send('toggle-incognito'),
  toggleLockdown: () => ipcRenderer.send('toggle-lockdown'),
  setOverlayOpen: (isOpen) => ipcRenderer.send('set-overlay-open', Boolean(isOpen)),
  verifyWebsite: (data) => ipcRenderer.send('verify-website', data),
  onStatus: (callback) => ipcRenderer.on('browser-status', (_event, data) => callback(data)),
  onState: (callback) => ipcRenderer.on('browser-state', (_event, data) => callback(data)),
  onOpenPanel: (callback) => ipcRenderer.on('open-panel', (_event, panel) => callback(panel))
});
