// AAVORAA Lead Agent - Windows desktop shell.
const { app, BrowserWindow, Tray, Menu, shell, nativeImage, dialog, Notification, ipcMain, powerMonitor } = require('electron');
const path = require('path');

// ---- business account (workspace): --workspace=<id>. Each account has its own data folder, port and single-instance lock,
// so AAVORAA and every other business run side by side and never share data.
const WS = require('./server/workspaces');
const BASE = app.getPath('userData');
const wsArg = (process.argv.find(a => a.startsWith('--workspace=')) || '').split('=')[1] || 'main';
const ws = WS.get(BASE, wsArg) || WS.get(BASE, 'main');
if (ws.id !== 'main') { require('fs').mkdirSync(ws.dir, { recursive: true }); app.setPath('userData', ws.dir); }
process.env.AAVORAA_PORT = String(ws.port || 4780);
global.__AAV_WS__ = { id: ws.id, name: ws.name, port: ws.port, base: BASE };
const APPNAME = ws.id === 'main' ? 'LeadPilot AI' : ws.name + ' - LeadPilot AI';
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
global.__AAV_USERDATA__ = app.getPath('userData');
// open (or bring forward) another business account: its own app window and agent
function openWorkspace(id, hidden = false) {
  const w = WS.get(BASE, id); if (!w) throw new Error('Unknown business account');
  const args = [...(app.isPackaged ? [] : [app.getAppPath()]), '--workspace=' + w.id, ...(hidden ? ['--hidden'] : [])];
  require('child_process').spawn(process.execPath, args, { detached: true, stdio: 'ignore' }).unref();
}

let win = null, tray = null, quitting = false, url = '';

global.desktop = {
  workspace: () => global.__AAV_WS__,
  openWorkspace: (id, hidden) => { openWorkspace(id, hidden); if (!hidden && win && id !== ws.id) setTimeout(() => win.hide(), 1500); },
  openPath: p => shell.openPath(p),
  getAutoStart: () => app.getLoginItemSettings().openAtLogin,
  setAutoStart: on => app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] }),
};

function createWindow(show = true) {
  win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 980, minHeight: 640, show: false, backgroundColor: '#f4f4f0',
    title: APPNAME, icon: path.join(__dirname, 'assets', 'icon.png'), autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
  });
  win.on('focus', () => win.flashFrame(false));
  // the page crashed or froze (out of memory, a GPU problem): load it again instead of leaving a blank window
  win.webContents.on('render-process-gone', (e, d) => { appLog(`The app page stopped (${d.reason}); reloading it.`); setTimeout(() => { try { if (!win.isDestroyed()) win.loadURL(url); } catch (x) {} }, 1500); });
  win.on('unresponsive', () => { appLog('The app page is not responding; reloading it.'); setTimeout(() => { try { if (!win.isDestroyed()) win.webContents.reload(); } catch (x) {} }, 8000); });
  win.loadURL(url);
  win.once('ready-to-show', () => { if (show) win.show(); });
  // LinkedIn links open in the app's own signed-in LinkedIn window (the account that sends the requests); everything else in the browser
  // LinkedIn links: in the Chrome profile set in Settings (LINKEDIN_CHROME_PROFILE, e.g. the profile signed in to your LinkedIn),
  // else in the app's own signed-in LinkedIn window; everything else in the default browser
  const chromeExe = () => [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).map(d => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe')).find(f => require('fs').existsSync(f));
  const ext = async u => {
    if (/^https:\/\/([\w-]+\.)?linkedin\.com\//i.test(u)) {
      try {
        const prof = String((await require('./server/store').settings()).LINKEDIN_CHROME_PROFILE || '').trim(), exe = prof && chromeExe();
        if (exe) { require('child_process').spawn(exe, ['--profile-directory=' + prof, u], { detached: true, stdio: 'ignore' }).unref(); return; }
      } catch (e) {}
      if (global.liBot && global.liBot.openPage) { try { if (global.liBot.openPage(u)) return; } catch (e) {} }
    }
    shell.openExternal(u);
  };
  win.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https?:/.test(u)) ext(u); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, u) => { if (!u.startsWith(url)) { e.preventDefault(); ext(u); } });
  win.on('close', e => {
    if (quitting) return;
    e.preventDefault(); win.hide();
    if (!global.__trayTold) {
      global.__trayTold = true;
      try { new Notification({ title: APPNAME + ' is still working', body: 'The agent keeps running in the background. Right-click the gold "A" icon near the clock to open or quit.' }).show(); } catch (err) {}
    }
  });
}

function createTray() {
  trayPlain = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'));
  tray = new Tray(trayPlain);
  tray.setToolTip(APPNAME + ' - running');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open ' + APPNAME, click: () => { win.show(); win.focus(); } },
    ...WS.read(BASE).filter(w => w.id !== ws.id).map(w => ({ label: 'Switch to ' + w.name, click: () => global.desktop.openWorkspace(w.id) })),
    { label: 'Open in browser', click: () => shell.openExternal(url) },
    { type: 'separator' },
    { label: 'Quit (stops the agent)', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('double-click', () => { win.show(); win.focus(); });
}

// ---- notifications: red circle on the taskbar and tray icons, Windows pop-up for each new client reply / qualified lead
// Paint a round red dot (white rim) into the top-right corner of an image (or a plain dot when no image is given).
function redDot(base, size = 16) {
  let w = size, h = size, buf;
  if (base && !base.isEmpty()) { ({ width: w, height: h } = base.getSize()); buf = Buffer.from(base.toBitmap()); } else buf = Buffer.alloc(w * h * 4);
  const r = base ? Math.max(3, Math.round(w * 0.3)) : w / 2 - 0.5, cx = base ? w - r - 0.5 : w / 2 - 0.5, cy = base ? r - 0.5 : h / 2 - 0.5;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = Math.hypot(x - cx, y - cy); if (d > r + 0.5) continue;
    const i = (y * w + x) * 4, rim = d > r - 1.2; // BGRA
    buf[i] = rim ? 255 : 59; buf[i + 1] = rim ? 255 : 56; buf[i + 2] = rim ? 255 : 229; buf[i + 3] = 255;
  }
  return nativeImage.createFromBitmap(buf, { width: w, height: h });
}
let trayPlain = null, trayDot = null, overlayDot = null, lastBadge = 0;
ipcMain.on('aav-badge', (e, n) => {
  n = Math.max(0, Number(n) || 0);
  try {
    overlayDot = overlayDot || redDot(null, 16);
    if (win) win.setOverlayIcon(n ? overlayDot : null, n ? `${n} new` : '');
    if (tray) { trayDot = trayDot || redDot(trayPlain); tray.setImage(n ? trayDot : trayPlain); tray.setToolTip(n ? `${APPNAME} - ${n} new` : APPNAME + ' - running'); }
    if (win && n > lastBadge && !win.isFocused()) win.flashFrame(true);
  } catch (err) {}
  lastBadge = n;
});
const PAGES = ['replies', 'qualified', 'interested', 'linkedin', 'dashboard', 'leads'];
ipcMain.on('aav-notify', (e, o) => {
  try {
    const n = new Notification({ title: (ws.id === 'main' ? '' : ws.name + ': ') + (o.title || 'LeadPilot AI'), body: o.body || '', silent: true, icon: path.join(__dirname, 'assets', 'icon.png') });
    n.on('click', () => { if (!win) return; win.show(); win.focus(); if (PAGES.includes(o.page)) win.webContents.send('aav-open', { page: o.page, src: ['gmail', 'linkedin', 'qualified', 'accepted'].includes(o.src) ? o.src : '' }); });
    n.show();
  } catch (err) {}
});

// one bad email, page or network answer must never close the app: log it and keep working
function appLog(msg) { try { require('./server/engine').log('agent', msg, 'warn'); } catch (e) { console.error(msg); } }
process.on('uncaughtException', e => appLog('Unexpected error (the app kept running): ' + String(e && e.stack || e).slice(0, 300)));
process.on('unhandledRejection', e => appLog('Unexpected error (the app kept running): ' + String(e && e.stack || e).slice(0, 300)));
app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', e => e.preventDefault());

app.whenReady().then(async () => {
  try {
    const server = require('./server/index.js');
    const { port } = await server.listen();
    url = `http://127.0.0.1:${port}/`;
  } catch (e) {
    dialog.showErrorBox('LeadPilot AI', e.code === 'EADDRINUSE'
      ? `Port ${ws.port} is already in use. Is ${APPNAME} already open? Check the icons near the clock.`
      : 'Could not start: ' + e.message);
    app.exit(1); return;
  }
  app.setAppUserModelId('com.aavoraa.leadagent' + (ws.id === 'main' ? '' : '.' + ws.id));
  createTray();
  // the main business opens its window when Windows starts it (people expect to see the app); other businesses started with it stay in the tray
  createWindow(!process.argv.includes('--hidden') || ws.id === 'main');
  require('./search-window').start();
  require('./linkedin-bot').start({ parent: () => win });
  // after the laptop sleeps, the network comes back slowly: re-check replies and sending a minute after waking
  powerMonitor.on('resume', () => { appLog('The computer woke up from sleep; the agent carries on.'); setTimeout(() => { try { const en = require('./server/engine'); en.run('replies').catch(() => {}); } catch (e) {} }, 60e3); });
  // the first account also starts the other business accounts (in the background), so every business keeps working
  if (ws.id === 'main') WS.read(BASE).filter(w => w.id !== 'main' && w.autoOpen !== false).forEach((w, i) => setTimeout(() => { try { openWorkspace(w.id, true); } catch (e) {} }, 8000 + i * 4000));
});
