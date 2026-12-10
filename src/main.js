'use strict';

const { app, BrowserWindow, Menu, Notification, screen, shell, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const HOME_URL = 'https://medal.tv/';
const APP_ID = 'tv.medal.desktop';
const STATE_FILE = () => path.join(app.getPath('userData'), 'window-state.json');

// Present as plain Chrome so login flows (Google, Steam, Discord, ...) treat
// this window like a regular browser instead of an embedded webview.
const CHROME_VERSION = process.versions.chrome || '120.0.0.0';
const USER_AGENT =
  `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ` +
  `(KHTML, like Gecko) Chrome/${CHROME_VERSION} Safari/537.36`;

// Hosts that are allowed to navigate/open a window inside the app.
// Everything else is handed off to the system browser.
const IN_APP_HOSTS = [
  'medal.tv',
  'accounts.google.com',
  'accounts.youtube.com',
  'discord.com',
  'discordapp.com',
  'discordapp.net',
  'steamcommunity.com',
  'checkout.stripe.com',
  'login.microsoftonline.com',
  'appleid.apple.com',
  'idmsa.apple.com',
  'x.com',
  'twitter.com'
];

const ALLOWED_PERMISSIONS = new Set([
  'notifications',
  'fullscreen',
  'media',
  'display-capture',
  'clipboard-sanitized-write',
  'pointerLock'
]);

let mainWindow = null;
let saveStateTimer = null;

function isInAppUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol === 'about:') return true;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  return IN_APP_HOSTS.some(
    (host) => url.hostname === host || url.hostname.endsWith(`.${host}`)
  );
}

function openExternal(rawUrl) {
  if (/^(https?:|mailto:)/i.test(rawUrl)) {
    shell.openExternal(rawUrl).catch(() => {});
  }
}

function loadWindowState() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8'));
    if (
      Number.isFinite(state.width) &&
      Number.isFinite(state.height) &&
      state.width >= 800 &&
      state.height >= 600
    ) {
      return state;
    }
  } catch {
    // First run, or a corrupt state file: use defaults.
  }
  return { width: 1280, height: 820, maximized: false };
}

function saveWindowState(win) {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
  const bounds = win.getNormalBounds();
  try {
    fs.mkdirSync(path.dirname(STATE_FILE()), { recursive: true });
    fs.writeFileSync(
      STATE_FILE(),
      JSON.stringify(
        {
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          maximized: win.isMaximized()
        },
        null,
        2
      )
    );
  } catch {
    // Not being able to remember the window position is not fatal.
  }
}

function scheduleSaveState(win) {
  clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => saveWindowState(win), 500);
}

function stateIsOnScreen(bounds) {
  return screen.getAllDisplays().some(({ workArea }) => {
    const overlapX = Math.min(bounds.x + bounds.width, workArea.x + workArea.width) - Math.max(bounds.x, workArea.x);
    const overlapY = Math.min(bounds.y + bounds.height, workArea.y + workArea.height) - Math.max(bounds.y, workArea.y);
    return overlapX > 120 && overlapY > 120;
  });
}

function reloadContents(webContents, force = false) {
  if (webContents.getURL().startsWith('data:')) {
    webContents.loadURL(HOME_URL).catch(() => {});
  } else if (force) {
    webContents.reloadIgnoringCache();
  } else {
    webContents.reload();
  }
}

function securePopupOptions(parent) {
  return {
    parent,
    width: 560,
    height: 760,
    autoHideMenuBar: true,
    backgroundColor: '#0b0f0a',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true
    }
  };
}

function attachContextMenu(webContents) {
  webContents.on('context-menu', (_event, params) => {
    const template = [];

    if (params.linkURL) {
      template.push({
        label: 'Open Link in Browser',
        click: () => openExternal(params.linkURL)
      });
      template.push({ type: 'separator' });
    }

    if (params.isEditable) {
      template.push(
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { role: 'selectAll', enabled: params.editFlags.canSelectAll }
      );
    } else if (params.selectionText.trim()) {
      template.push({ role: 'copy' });
    }

    if (template.length > 0) template.push({ type: 'separator' });

    template.push(
      {
        label: 'Back',
        enabled: webContents.navigationHistory.canGoBack(),
        click: () => webContents.navigationHistory.goBack()
      },
      {
        label: 'Forward',
        enabled: webContents.navigationHistory.canGoForward(),
        click: () => webContents.navigationHistory.goForward()
      },
      { label: 'Reload', click: () => reloadContents(webContents) },
      { type: 'separator' },
      {
        label: 'Inspect Element',
        click: () => webContents.inspectElement(params.x, params.y)
      }
    );

    const menu = Menu.buildFromTemplate(template);
    const ownerWindow = BrowserWindow.fromWebContents(webContents);
    if (ownerWindow) {
      menu.popup({ window: ownerWindow });
    } else {
      menu.popup();
    }
  });
}

function wireWebContents(webContents, win) {
  webContents.setWindowOpenHandler(({ url }) => {
    if (isInAppUrl(url)) {
      return { action: 'allow', overrideBrowserWindowOptions: securePopupOptions(win) };
    }
    openExternal(url);
    return { action: 'deny' };
  });

  webContents.on('will-navigate', (event, url) => {
    if (!isInAppUrl(url)) {
      event.preventDefault();
      openExternal(url);
    }
  });

  webContents.on('did-create-window', (child) => {
    child.setMenu(null);
    wireWebContents(child.webContents, child);
  });

  attachContextMenu(webContents);
}

function createWindow() {
  const state = loadWindowState();

  const win = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: 860,
    minHeight: 600,
    title: 'Medal',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    backgroundColor: '#0b0f0a',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      backgroundThrottling: false
    }
  });

  if (state.maximized) win.maximize();
  if (Number.isFinite(state.x) && Number.isFinite(state.y) && !stateIsOnScreen(win.getBounds())) {
    win.center();
  }

  win.once('ready-to-show', () => {
    win.show();
    win.focus();
  });

  win.on('resize', () => scheduleSaveState(win));
  win.on('move', () => scheduleSaveState(win));
  win.on('close', () => saveWindowState(win));

  wireWebContents(win.webContents, win);

  win.loadURL(HOME_URL).catch(() => {
    // Offline / DNS failure: show a retry page instead of a blank window.
    win.loadURL(
      'data:text/html;charset=utf-8,' +
        encodeURIComponent(
          `<html><body style="background:#0b0f0a;color:#e8e8e8;font:16px system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center">` +
            `<div><h2>Could not reach medal.tv</h2><p>Check your internet connection, then press <b>Ctrl+R</b> to retry.</p></div>` +
          `</body></html>`
        )
    );
  });

  mainWindow = win;
  return win;
}

function buildMenu() {
  const template = [
    {
      label: 'Medal',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: 'Open Current Page in Browser',
          click: () => {
            if (mainWindow) openExternal(mainWindow.webContents.getURL());
          }
        },
        { type: 'separator' },
        { role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Reload',
          accelerator: 'CmdOrCtrl+R',
          click: () => {
            if (mainWindow) reloadContents(mainWindow.webContents);
          }
        },
        {
          label: 'Force Reload',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: () => {
            if (mainWindow) reloadContents(mainWindow.webContents, true);
          }
        },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function setupSession() {
  const ses = session.defaultSession;
  ses.setUserAgent(USER_AGENT);

  ses.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });

  ses.setPermissionCheckHandler((_webContents, permission) => {
    return ALLOWED_PERMISSIONS.has(permission);
  });

  // Downloads use Electron's built-in save dialog by default.
  ses.on('will-download', (_event, item) => {
    item.once('done', (_e, state) => {
      if (state !== 'completed' || !Notification.isSupported()) return;
      try {
        new Notification({
          title: 'Download complete',
          body: item.getFilename()
        }).show();
      } catch {
        // Notification daemons are optional; ignore failures.
      }
    });
  });
}

// Media playback and screen sharing on Wayland.
app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer');

// The AppImage cannot ship a setuid sandbox helper. Chromium falls back to
// user namespaces, but some distributions disable them; in that case the
// app would refuse to start unless the sandbox is turned off.
if (process.platform === 'linux' && process.env.APPIMAGE) {
  try {
    const userns = fs.readFileSync('/proc/sys/kernel/unprivileged_userns_clone', 'utf8').trim();
    if (userns === '0') {
      app.commandLine.appendSwitch('no-sandbox');
    }
  } catch {
    // Kernel does not expose the knob; Chromium's own detection is used.
  }
}

app.setAppUserModelId(APP_ID);
app.setName('Medal');
app.userAgentFallback = USER_AGENT;
if (process.platform === 'linux') app.setDesktopName('medal.desktop');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else {
      createWindow();
    }
  });

  app.whenReady().then(() => {
    app.setAboutPanelOptions({
      applicationName: 'Medal',
      applicationVersion: app.getVersion(),
      copyright: 'Unofficial Medal.tv client for Linux. Not affiliated with Medal.'
    });

    setupSession();
    buildMenu();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
