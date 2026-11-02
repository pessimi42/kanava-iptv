'use strict';

const { app, BrowserWindow, ipcMain, session, safeStorage, dialog, shell } = require('electron');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { JsonStore, FileCache } = require('./lib/store');
const { Library } = require('./lib/library');
const { DEFAULT_UA } = require('./lib/net');

app.setName('Kanava');

let win;
let store;
let library;
// Headers to use for media requests made by the player (per-stream UA/referer).
let playHeaders = { userAgent: DEFAULT_UA, referer: null };

// --- secrets -------------------------------------------------------------

function encryptSecret(plain) {
  if (!plain) return '';
  if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(plain).toString('base64');
  return 'b64:' + Buffer.from(plain, 'utf8').toString('base64');
}

function decryptSecret(value) {
  if (!value) return '';
  if (value.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'));
  if (value.startsWith('b64:')) return Buffer.from(value.slice(4), 'base64').toString('utf8');
  return value;
}

const sha = (s) => crypto.createHash('sha256').update('kanava:' + s).digest('hex');

function publicSource(s) {
  const { password, ...rest } = s;
  return { ...rest, hasPassword: Boolean(password) };
}

function findSource(id) {
  const s = store.get('sources').find((x) => x.id === id);
  if (!s) throw new Error('Lähdettä ei löydy');
  return s;
}

// --- window --------------------------------------------------------------

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 860,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#0d0f12',
    title: 'Kanava',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

// Streams are served without CORS headers; the player (hls.js / mpegts.js)
// fetches them from the renderer, so we add permissive CORS headers and set
// the User-Agent the provider expects.
function setupNetwork() {
  const filter = { urls: ['http://*/*', 'https://*/*'] };
  session.defaultSession.webRequest.onBeforeSendHeaders(filter, (details, cb) => {
    const h = details.requestHeaders;
    h['User-Agent'] = playHeaders.userAgent || DEFAULT_UA;
    if (playHeaders.referer) h['Referer'] = playHeaders.referer;
    delete h['Origin'];
    cb({ requestHeaders: h });
  });
  session.defaultSession.webRequest.onHeadersReceived(filter, (details, cb) => {
    const h = details.responseHeaders || {};
    for (const k of Object.keys(h)) if (/^access-control-allow-/i.test(k)) delete h[k];
    h['Access-Control-Allow-Origin'] = ['*'];
    h['Access-Control-Allow-Headers'] = ['*'];
    h['Access-Control-Expose-Headers'] = ['*'];
    cb({ responseHeaders: h });
  });
}

// --- IPC -----------------------------------------------------------------

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, value: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });
}

function registerIpc() {
  handle('state:get', () => {
    const d = store.get();
    return {
      sources: d.sources.map(publicSource),
      activeSourceId: d.activeSourceId,
      favorites: d.favorites,
      progress: d.progress,
      recent: d.recent,
      parental: { hasPin: Boolean(d.parental.pinHash), lockedGroups: d.parental.lockedGroups, autoLockAdult: d.parental.autoLockAdult },
      player: d.player,
      ui: d.ui,
      version: app.getVersion(),
    };
  });

  handle('sources:save', async (src) => {
    const sources = store.get('sources');
    const existing = sources.find((s) => s.id === src.id);
    const next = {
      id: src.id || 'src' + crypto.randomBytes(4).toString('hex'),
      name: (src.name || '').trim() || 'Soittolista',
      type: src.type === 'xtream' ? 'xtream' : 'm3u',
      url: src.url?.trim() || '',
      filePath: src.filePath || '',
      server: src.server?.trim() || '',
      username: src.username?.trim() || '',
      password: src.password ? encryptSecret(src.password) : existing?.password || '',
      epgUrl: src.epgUrl?.trim() || '',
      userAgent: src.userAgent?.trim() || '',
      outputFormat: src.outputFormat || 'auto',
    };
    // Verify before saving.
    await library.test({ ...next, password: next.password });
    if (existing) {
      Object.assign(existing, next);
      library.forget(next.id);
    } else {
      sources.push(next);
    }
    store.set('sources', sources);
    if (!store.get('activeSourceId')) store.set('activeSourceId', next.id);
    return publicSource(next);
  });

  handle('sources:remove', (id) => {
    store.set('sources', store.get('sources').filter((s) => s.id !== id));
    library.forget(id);
    if (store.get('activeSourceId') === id) store.set('activeSourceId', store.get('sources')[0]?.id || null);
    return true;
  });

  handle('sources:setActive', (id) => {
    store.set('activeSourceId', id);
    return true;
  });

  handle('sources:pickFile', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Soittolistat', extensions: ['m3u', 'm3u8', 'txt'] }] });
    return r.canceled ? null : r.filePaths[0];
  });

  handle('library:load', (id, force) => library.load(findSource(id), { force }));
  handle('epg:load', (id, force) => library.loadEpg(findSource(id), { force }));
  handle('epg:for', (id, channels, from, to) => library.epgFor(id, channels, from, to));
  handle('series:info', (id, seriesId) => library.seriesInfo(findSource(id), seriesId));
  handle('movie:info', (id, streamId) => library.movieInfo(findSource(id), streamId));
  handle('catchup:url', (id, item, start, stop) => library.catchupUrl(findSource(id), item, start, stop));

  handle('player:headers', (item) => {
    const src = item?.sourceId ? store.get('sources').find((s) => s.id === item.sourceId) : null;
    playHeaders = { userAgent: item?.userAgent || src?.userAgent || DEFAULT_UA, referer: item?.referer || null };
    return true;
  });

  handle('player:external', (url, title) => {
    const exe = store.get('player').externalPath;
    if (!exe) throw new Error('Ulkoista soitinta ei ole asetettu (Asetukset → Soitin)');
    const args = /mpv/i.test(path.basename(exe))
      ? [`--user-agent=${playHeaders.userAgent}`, `--force-media-title=${title || ''}`, url]
      : [`--http-user-agent=${playHeaders.userAgent}`, `--meta-title=${title || ''}`, url];
    const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  });

  handle('player:pickExternal', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'] });
    return r.canceled ? null : r.filePaths[0];
  });

  handle('user:set', (key, value) => {
    if (!['favorites', 'progress', 'recent', 'ui', 'player'].includes(key)) throw new Error('Tuntematon avain');
    store.set(key, value);
    return true;
  });

  // Parental lock
  handle('pin:check', (pin) => {
    const h = store.get('parental').pinHash;
    return !h || h === sha(pin);
  });
  handle('pin:set', (oldPin, newPin) => {
    const p = store.get('parental');
    if (p.pinHash && p.pinHash !== sha(oldPin || '')) throw new Error('Väärä nykyinen PIN');
    if (newPin && !/^\d{4,8}$/.test(newPin)) throw new Error('PIN: 4–8 numeroa');
    p.pinHash = newPin ? sha(newPin) : '';
    store.set('parental', p);
    return true;
  });
  handle('parental:set', (pin, patch) => {
    const p = store.get('parental');
    if (p.pinHash && p.pinHash !== sha(pin || '')) throw new Error('Väärä PIN');
    if (Array.isArray(patch.lockedGroups)) p.lockedGroups = patch.lockedGroups;
    if (typeof patch.autoLockAdult === 'boolean') p.autoLockAdult = patch.autoLockAdult;
    store.set('parental', p);
    return true;
  });

  handle('win:fullscreen', (on) => {
    win.setFullScreen(on == null ? !win.isFullScreen() : Boolean(on));
    return win.isFullScreen();
  });
}

app.whenReady().then(() => {
  store = new JsonStore(path.join(app.getPath('userData'), 'kanava.json'));
  library = new Library({
    cache: new FileCache(path.join(app.getPath('userData'), 'cache')),
    getSecret: (s) => decryptSecret(s.password),
  });
  setupNetwork();
  registerIpc();
  createWindow();
  app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow());
});

app.on('window-all-closed', () => {
  store?.saveNow();
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => store?.saveNow());
