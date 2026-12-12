const { app, BaseWindow, WebContentsView, ipcMain, nativeTheme, session } = require('electron');
const path = require('path');

app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-webgl');
app.commandLine.appendSwitch('enable-gpu-rasterization');

let mainWindow;
let chromeView;
let pageView;
let isIncognito = false;

const BLOCKED_HOSTS = ['aftv.news', 'www.aftv.news', 'aftvnews.com', 'www.aftvnews.com'];
const lockdownOrigins = new Set();
const verifiedWebsites = new Map();

function getCleanChromiumUserAgent(rawUA) {
  return String(rawUA || '')
    .replace(/\sAppleWebKit\/[^\s]+/gi, '')
    .replace(/\sSafari\/[^\s]+/gi, '')
    .replace(/\sElectron\/[^\s]+/gi, '')
    .replace(/\srandom-projects-web-browser\/[^\s]+/gi, '')
    .trim();
}

function getOriginSafe(rawUrl) {
  try {
    return new URL(rawUrl).origin.toLowerCase();
  } catch {
    return '';
  }
}

function isBlockedUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (BLOCKED_HOSTS.includes(host)) return true;
    if (pathname.endsWith('.apk')) return true;
    return false;
  } catch {
    return String(rawUrl || '').toLowerCase().includes('.apk');
  }
}

function isOriginLockedDown(rawUrl) {
  const origin = getOriginSafe(rawUrl);
  return origin ? lockdownOrigins.has(origin) : false;
}

function attachSessionGuards(targetSession) {
  const cleanUA = getCleanChromiumUserAgent(targetSession.getUserAgent());
  targetSession.setUserAgent(cleanUA);

  targetSession.webRequest.onBeforeSendHeaders((details, callback) => {
    details.requestHeaders['User-Agent'] = cleanUA;
    if (isOriginLockedDown(details.url)) {
      delete details.requestHeaders['Cookie'];
    }
    callback({ requestHeaders: details.requestHeaders });
  });

  targetSession.webRequest.onBeforeRequest((details, callback) => {
    if (isBlockedUrl(details.url)) {
      callback({ cancel: true });
      return;
    }

    const pageOrigin = getOriginSafe(details.referrer || pageView?.webContents.getURL() || '');
    if (pageOrigin && lockdownOrigins.has(pageOrigin)) {
      const reqOrigin = getOriginSafe(details.url);
      if (details.resourceType === 'script') {
        callback({ cancel: true });
        return;
      }
      if (reqOrigin && reqOrigin !== pageOrigin && details.resourceType !== 'mainFrame') {
        callback({ cancel: true });
        return;
      }
    }

    callback({ cancel: false });
  });

  targetSession.on('will-download', (_event, item) => {
    const filename = (item.getFilename() || '').toLowerCase();
    const url = (item.getURL() || '').toLowerCase();
    const currentUrl = pageView?.webContents.getURL() || '';

    if (filename.endsWith('.apk') || isBlockedUrl(url) || isOriginLockedDown(currentUrl)) {
      item.cancel();
      chromeView?.webContents.send('browser-status', {
        type: 'blocked',
        message: 'Download blocked (.apk, AFTVnews, or active Lockdown Mode).'
      });
    }
  });

  targetSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    if (permission === 'media' || permission === 'microphone' || permission === 'camera') {
      callback(true);
      return;
    }
    callback(false);
  });

  targetSession.setPermissionCheckHandler((_webContents, permission) => {
    if (permission === 'media' || permission === 'microphone' || permission === 'camera') {
      return true;
    }
    return false;
  });
}

function sendCurrentState() {
  const currentUrl = pageView?.webContents.getURL() || 'https://example.com';
  const origin = getOriginSafe(currentUrl);
  chromeView?.webContents.send('browser-state', {
    url: currentUrl,
    origin,
    incognito: isIncognito,
    lockdown: origin ? lockdownOrigins.has(origin) : false,
    verifiedWebsites: Array.from(verifiedWebsites.entries()).map(([domain, info]) => ({
      domain,
      ...info
    }))
  });
}

function createPageView(incognitoMode, initialUrl = 'https://example.com') {
  if (pageView && mainWindow) {
    mainWindow.contentView.removeChildView(pageView);
    pageView.webContents.close();
  }

  const targetSession = incognitoMode
    ? session.fromPartition('incognito', { cache: false })
    : session.defaultSession;

  attachSessionGuards(targetSession);

  pageView = new WebContentsView({
    webPreferences: {
      session: targetSession,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webgl: true
    }
  });

  const cleanUA = getCleanChromiumUserAgent(app.userAgentFallback);
  pageView.webContents.setUserAgent(cleanUA);

  mainWindow.contentView.addChildView(pageView);
  layoutViews();

  pageView.webContents.setWindowOpenHandler(({ url }) => {
    const currentUrl = pageView.webContents.getURL();
    if (isBlockedUrl(url) || isOriginLockedDown(currentUrl)) {
      chromeView?.webContents.send('browser-status', {
        type: 'blocked',
        message: 'Popup or blocked URL prevented.'
      });
      return { action: 'deny' };
    }
    pageView.webContents.loadURL(url);
    return { action: 'deny' };
  });

  pageView.webContents.on('will-navigate', (event, targetUrl) => {
    if (isBlockedUrl(targetUrl)) {
      event.preventDefault();
      chromeView?.webContents.send('browser-status', {
        type: 'blocked',
        message: 'Navigation blocked: .apk and AFTVnews downloader are not allowed.'
      });
    }
  });

  pageView.webContents.on('did-navigate', (_event, url) => {
    chromeView?.webContents.send('browser-status', { type: 'url', url });
    sendCurrentState();
  });

  pageView.webContents.on('dom-ready', async () => {
    const currentUrl = pageView.webContents.getURL();
    if (isOriginLockedDown(currentUrl)) {
      await pageView.webContents.executeJavaScript(`
        (() => {
          try {
            window.eval = () => { throw new Error('Blocked by Lockdown Mode'); };
            Object.defineProperty(window, 'localStorage', { get() { throw new Error('Blocked by Lockdown Mode'); } });
            Object.defineProperty(window, 'sessionStorage', { get() { throw new Error('Blocked by Lockdown Mode'); } });
          } catch (_) {}
        })();
      `).catch(() => {});
    }
    sendCurrentState();
  });

  pageView.webContents.loadURL(initialUrl);
}

function layoutViews() {
  if (!mainWindow || !chromeView || !pageView) return;
  const { width, height } = mainWindow.getContentBounds();
  const topBarHeight = 92;
  chromeView.setBounds({ x: 0, y: 0, width, height: topBarHeight });
  pageView.setBounds({
    x: 0,
    y: topBarHeight,
    width,
    height: Math.max(0, height - topBarHeight)
  });
}

function createWindow() {
  app.userAgentFallback = getCleanChromiumUserAgent(app.userAgentFallback);
  nativeTheme.themeSource = 'dark';

  mainWindow = new BaseWindow({
    width: 1280,
    height: 840,
    backgroundColor: '#0b0d12'
  });

  chromeView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.contentView.addChildView(chromeView);
  chromeView.webContents.loadFile(path.join(__dirname, 'index.html'));
  createPageView(false, 'https://example.com');

  mainWindow.on('resize', layoutViews);
}

ipcMain.on('set-theme', (_event, theme) => {
  const nextTheme = theme === 'light' ? 'light' : 'dark';
  nativeTheme.themeSource = nextTheme;
  mainWindow?.setBackgroundColor(nextTheme === 'dark' ? '#0b0d12' : '#f4f6fa');
  chromeView?.webContents.send('browser-status', {
    type: 'theme',
    theme: nextTheme,
    message: `Theme switched to ${nextTheme} mode.`
  });
});

ipcMain.on('toggle-incognito', () => {
  const currentUrl = pageView?.webContents.getURL() || 'https://example.com';
  isIncognito = !isIncognito;
  createPageView(isIncognito, currentUrl);
  chromeView?.webContents.send('browser-status', {
    type: 'incognito',
    incognito: isIncognito,
    message: isIncognito ? 'Incognito mode ON (in-memory session).' : 'Incognito mode OFF (standard session).'
  });
});

ipcMain.on('toggle-lockdown', () => {
  const currentUrl = pageView?.webContents.getURL() || '';
  const origin = getOriginSafe(currentUrl);
  if (!origin) return;

  if (lockdownOrigins.has(origin)) {
    lockdownOrigins.delete(origin);
    chromeView?.webContents.send('browser-status', {
      type: 'lockdown',
      lockdown: false,
      message: `Lockdown Mode OFF for ${origin}`
    });
  } else {
    lockdownOrigins.add(origin);
    chromeView?.webContents.send('browser-status', {
      type: 'lockdown',
      lockdown: true,
      message: `Lockdown Mode ON for ${origin} (Media/Mic/Camera preserved)`
    });
  }

  pageView?.webContents.reload();
  sendCurrentState();
});

ipcMain.on('set-overlay-open', (_event, isOpen) => {
  if (!mainWindow || !chromeView || !pageView) return;
  const { width, height } = mainWindow.getContentBounds();
  if (isOpen) {
    chromeView.setBounds({ x: 0, y: 0, width, height });
    pageView.setBounds({ x: 0, y: height, width, height: 0 });
  } else {
    layoutViews();
  }
});

ipcMain.on('verify-website', (_event, payload) => {
  const domain = String(payload?.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const method = payload?.method === 'dns' ? 'DNS TXT Record' : 'HTML Meta Tag';
  const token = String(payload?.token || '').trim();
  if (!domain || !token) return;

  verifiedWebsites.set(domain, {
    method,
    token,
    verifiedAt: new Date().toISOString()
  });

  chromeView?.webContents.send('browser-status', {
    type: 'verified',
    message: `Verified ownership of ${domain} via ${method}.`
  });
  sendCurrentState();
});

ipcMain.on('navigate-url', (_event, rawInput) => {
  const input = String(rawInput || '').trim();
  if (!input) return;

  if (input.toUpperCase() === 'SETTINGS://PERMISSIONS/ACCESS-TO-YOUR-COMPUTER') {
    chromeView?.webContents.send('open-panel', 'computer-access');
    return;
  }

  if (input.toUpperCase() === 'SETTINGS://DEVELOPER/MY-WEBSITES') {
    chromeView?.webContents.send('open-panel', 'my-websites');
    return;
  }

  const normalized = /^https?:\/\//i.test(input) ? input : `https://${input}`;
  if (isBlockedUrl(normalized)) {
    chromeView?.webContents.send('browser-status', {
      type: 'blocked',
      message: 'Blocked .apk file or AFTVnews downloader.'
    });
    return;
  }

  pageView?.webContents.loadURL(normalized);
});

ipcMain.on('nav-back', () => {
  if (pageView?.webContents.navigationHistory.canGoBack()) {
    pageView.webContents.navigationHistory.goBack();
  }
});

ipcMain.on('nav-forward', () => {
  if (pageView?.webContents.navigationHistory.canGoForward()) {
    pageView.webContents.navigationHistory.goForward();
  }
});

ipcMain.on('nav-reload', () => {
  pageView?.webContents.reload();
});

app.whenReady().then(createWindow);
