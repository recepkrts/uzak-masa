import { hostname } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BrowserWindow, Menu, Tray, app, desktopCapturer, dialog, ipcMain, nativeImage,
  powerSaveBlocker, screen, session as electronSession, shell, systemPreferences,
  type IpcMainEvent, type IpcMainInvokeEvent,
} from 'electron';
import { z } from 'zod';
import type { AppState } from '../shared/api.ts';
import {
  candidateSchema, deviceIdSchema, inputEventSchema, type Platform,
} from '../shared/protocol.ts';
import { InputController, type NativeInput, type Point } from './input/index.ts';
import { createMacInput } from './input/mac.ts';
import { createWindowsInput } from './input/windows.ts';
import { CLIPBOARD_POLL_MS, ClipboardSync } from './clipboard.ts';
import { createClipboardBackend, createFileClipboard } from './clipboard-native.ts';
import { recentLabelSchema, rememberDevice, renameDevice } from './recent.ts';
import { SessionManager, type Consent, type SessionEvent } from './session.ts';
import { SignalingClient, parseServerUrl, type SignalingStatus } from './signaling.ts';
import { Store, trustedDeviceSchema } from './store.ts';

declare const __dirname: string;
declare const __DEFAULT_SERVER_URL__: string;

const isMac = process.platform === 'darwin';
const platform = process.platform as Platform;
// Yalnızca geliştirme: ayrı profil ve gerçek ekran yerine uygulama penceresini paylaşma.
const devProfile = app.isPackaged ? undefined : process.env.UZAK_MASA_PROFILE;
const testPattern = !app.isPackaged && process.env.UZAK_MASA_TEST_PATTERN === '1';
// Yalnızca geliştirme testleri: sistem panosu yerine dosya
const testClipboard = app.isPackaged ? undefined : process.env.UZAK_MASA_TEST_CLIPBOARD;
if (devProfile) app.setPath('userData', devProfile);
// Chromium yerel IP'leri .local adlarıyla gizler; bu adlar çözülemeyince doğrudan bağlantı
// kurulamaz. Yalnızca kendi arayüzümüz yüklenir, adresler ancak onaydan sonra paylaşılır.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

let store: Store;
let signaling: SignalingClient;
let sessions: SessionManager;
let input: InputController | null = null;
let mainWindow: BrowserWindow | null = null;
let indicator: BrowserWindow | null = null;
let tray: Tray | null = null;
let status: SignalingStatus = { state: 'idle' };
/** Son cihazlardan çevrimiçi olanlar; sunucudan yanıt gelmediyse null */
let presence: ReadonlySet<string> | null = null;
let powerBlocker: number | null = null;
let clipboardSync: ClipboardSync | null = null;
let clipboardTimer: NodeJS.Timeout | undefined;
/** Bu oturumdaki pano tercihleri: biri kapatırsa paylaşım iki yönde de durur. */
let clipboardSession: { id: string; local: boolean; remote: boolean } | null = null;
let quitting = false;

const PRESENCE_INTERVAL_MS = 15_000;

const page = (name: string) => join(__dirname, name);

function createNativeInput(): NativeInput | null {
  if (isMac) return createMacInput();
  if (process.platform === 'win32') return createWindowsInput();
  return null;
}

function mapPoint(x: number, y: number): Point {
  const { bounds } = screen.getPrimaryDisplay();
  // macOS nokta, Windows fiziksel piksel kullanır.
  const area = process.platform === 'win32' ? screen.dipToScreenRect(null, bounds) : bounds;
  return {
    x: area.x + Math.round(x * (area.width - 1)),
    y: area.y + Math.round(y * (area.height - 1)),
  };
}

// Geliştirme profilleri gerçek sunucuya kendiliğinden bağlanmaz.
const currentServerUrl = () =>
  store.settings.serverUrl || (devProfile ? '' : __DEFAULT_SERVER_URL__);

function getState(): AppState {
  return {
    deviceId: store.identity.deviceId,
    platform,
    ...store.settings,
    recent: store.settings.recent.map((d) => ({ ...d, online: presence ? presence.has(d.id) : null })),
    serverUrl: currentServerUrl(),
    status,
    locked: sessions.isHosting,
    permissions: isMac
      ? {
          screen: systemPreferences.getMediaAccessStatus('screen') === 'granted',
          accessibility: systemPreferences.isTrustedAccessibilityClient(false),
        }
      : null,
  };
}

function pushState(): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('state', getState());
}

function refreshPresence(): void {
  signaling.requestPresence(store.settings.recent.map((d) => d.id));
}

function showMain(): void {
  mainWindow?.show();
  mainWindow?.focus();
}

// ---- Pencereler ----
function hardened(width: number, height: number, extra: Electron.BrowserWindowConstructorOptions) {
  const win = new BrowserWindow({
    width, height, show: false, ...extra,
    webPreferences: {
      preload: page('preload.cjs'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: false, devTools: !app.isPackaged,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  return win;
}

function createMainWindow(hidden: boolean): void {
  const win = hardened(980, 720, { minWidth: 420, minHeight: 520, title: 'Uzak Masa' });
  mainWindow = win;
  void win.loadFile(page('index.html'));
  if (!hidden) win.once('ready-to-show', () => win.show());
  win.on('focus', pushState);
  win.on('show', refreshPresence);
  win.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    if (!sessions.isHosting) sessions.end();
    win.hide();
  });
  win.webContents.on('render-process-gone', () => {
    sessions.end('failed');
    if (!quitting) win.reload();
  });
}

function showIndicator(event: Extract<SessionEvent, { type: 'host-connected' }>): void {
  hideIndicator();
  const { workArea } = screen.getPrimaryDisplay();
  const [width, height] = [380, 76];
  const win = hardened(width, height, {
    x: workArea.x + Math.round((workArea.width - width) / 2), y: workArea.y + 8,
    frame: false, resizable: false, minimizable: false, maximizable: false, closable: false,
    fullscreenable: false, skipTaskbar: true, alwaysOnTop: true,
  });
  indicator = win;
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  void win.loadFile(page('indicator.html'), {
    query: { name: event.peerName, id: event.peerId, access: event.control ? 'control' : 'view' },
  });
  win.once('ready-to-show', () => win.showInactive());
}

function hideIndicator(): void {
  indicator?.destroy();
  indicator = null;
}

function createTray(): void {
  // 16x16 basit ekran simgesi (BGRA)
  const size = 16;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const frame = y >= 2 && y <= 11 && x >= 1 && x <= 14 && (y === 2 || y === 11 || x === 1 || x === 14);
      const stand = (y === 12 || y === 13) && x >= 6 && x <= 9;
      if (frame || stand) pixels.set(isMac ? [0, 0, 0, 255] : [230, 140, 50, 255], (y * size + x) * 4);
    }
  }
  const icon = nativeImage.createFromBitmap(pixels, { width: size, height: size });
  if (isMac) icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('Uzak Masa');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Uzak Masa’yı aç', click: showMain },
    { label: 'Bağlantıyı kes', click: () => sessions.end() },
    { type: 'separator' },
    { label: 'Çık', click: () => app.quit() },
  ]));
}

// ---- Onay: işletim sisteminin kendi penceresi ----
async function askConsent(peer: { id: string; name: string }, signal: AbortSignal): Promise<Consent> {
  app.focus({ steal: true });
  const { response } = await dialog.showMessageBox({
    type: 'question',
    title: 'Uzak Masa',
    message: 'Uzak bağlantı isteği',
    detail:
      `Cihaz kimliği: ${peer.id}\nKendini tanıttığı ad: ${peer.name}\n\n` +
      'Ad doğrulanmaz. Kimliği karşıdaki kişiyle karşılaştır, tanımıyorsan reddet.',
    buttons: ['Reddet', 'Yalnızca izlesin', 'Kontrol etsin'],
    defaultId: 0, cancelId: 0, noLink: true, signal,
  });
  return (['deny', 'view', 'control'] as const)[response] ?? 'deny';
}

// ---- Pano ----
function updateClipboard(): void {
  const s = clipboardSession;
  const on = !!clipboardSync && !!s && s.local && s.remote && sessions.canShareClipboard(s.id);
  if (on && !clipboardSync!.isActive) {
    const fail = (error: unknown) => console.error('Pano okunamadı:', error);
    clipboardSync!.start().catch(fail);
    clipboardTimer = setInterval(() => { clipboardSync?.poll().catch(fail); }, CLIPBOARD_POLL_MS);
  } else if (!on && clipboardSync?.isActive) {
    clipboardSync.stop();
    clearInterval(clipboardTimer);
  }
}

function startClipboard(sessionId: string, control: boolean): void {
  clipboardSession = control ? { id: sessionId, local: true, remote: true } : null;
  updateClipboard();
}

function stopClipboard(): void {
  clipboardSession = null;
  updateClipboard();
}

function createClipboard(): ClipboardSync | null {
  const send = (channel: string, ...args: unknown[]) => {
    const contents = mainWindow?.webContents;
    if (contents && !contents.isDestroyed()) contents.send(channel, ...args);
  };
  try {
    return new ClipboardSync({
      backend: testClipboard ? createFileClipboard(testClipboard) : createClipboardBackend(),
      platform: process.platform,
      send: (text) => { if (clipboardSession) send('clipboard', clipboardSession.id, text); },
      skipped: () => {
        if (!sessions.isHosting) send('clipboard-notice', 'Kopyalanan metin çok uzun (100 KB üstü), aktarılmadı.');
      },
    });
  } catch (error) {
    console.error('Pano kullanılamıyor:', error);
    return null;
  }
}

// ---- Oturum olayları ----
async function onSessionEvent(event: SessionEvent): Promise<void> {
  const contents = mainWindow?.webContents;
  if (event.type === 'host-start') {
    // Ekran yakalama kullanıcı hareketi ister; yetki zaten SessionManager'da verildi.
    await contents?.executeJavaScript('0', true).catch(() => {});
  } else if (event.type === 'host-connected') {
    showIndicator(event);
    startClipboard(event.sessionId, event.control);
    powerBlocker ??= powerSaveBlocker.start('prevent-display-sleep');
  } else if (event.type === 'controller-connected') {
    startClipboard(event.sessionId, event.control);
    try {
      const device = { id: event.peerId, name: event.peerName };
      store.update({ recent: rememberDevice(store.settings.recent, device, Date.now()) });
      refreshPresence();
    } catch (error) {
      // Liste yazılamasa da bağlantı sürmeli.
      console.error('Son cihazlar kaydedilemedi:', error);
    }
  } else if (event.type === 'offer') {
    contents?.setIgnoreMenuShortcuts(event.control);
  } else if (event.type === 'ended') {
    stopClipboard();
    input?.release();
    hideIndicator();
    contents?.setIgnoreMenuShortcuts(false);
    if (powerBlocker !== null) powerSaveBlocker.stop(powerBlocker);
    powerBlocker = null;
  }
  if (contents && !contents.isDestroyed()) contents.send('session', event);
  pushState();
}

// ---- IPC ----
function isFrom(event: IpcMainInvokeEvent | IpcMainEvent, win: BrowserWindow | null): boolean {
  return !!win && !win.isDestroyed() && event.senderFrame === win.webContents.mainFrame;
}

function handle<T extends z.ZodTuple>(
  name: string, args: T, run: (...args: z.infer<T>) => unknown, allowIndicator = false,
): void {
  ipcMain.handle(name, (event, ...raw) => {
    if (!isFrom(event, mainWindow) && !(allowIndicator && isFrom(event, indicator))) {
      throw new Error('Yetkisiz çağrı');
    }
    return run(...(args.parse(raw) as z.infer<T>));
  });
}

function assertUnlocked(): void {
  if (sessions.isHosting) throw new Error('Bu cihaza bağlanılmışken ayarlar değiştirilemez');
}

function applyLoginItem(): void {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: store.settings.unattended, args: ['--hidden'] });
}

function registerIpc(): void {
  const id = z.uuid();
  const sdp = z.string().min(1).max(150_000);

  handle('getState', z.tuple([]), getState);
  handle('setServerUrl', z.tuple([z.string().max(500)]), (value) => {
    assertUnlocked();
    const url = parseServerUrl(value);
    if (!url) throw new Error('Adres wss:// ile başlamalı (bu bilgisayar için ws://localhost olabilir)');
    sessions.end();
    store.update({ serverUrl: url });
    signaling.connect(url);
    pushState();
  });
  handle('setUnattended', z.tuple([z.boolean()]), async (enabled) => {
    assertUnlocked();
    if (enabled) {
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        message: 'Gözetimsiz erişim açılsın mı?',
        detail:
          'Güvenilen cihazlar listesindekiler, bu bilgisayarın başında kimse yokken onay ' +
          'beklemeden bağlanabilir. Kurulu sürümde uygulama oturum açıldığında başlar.',
        buttons: ['Vazgeç', 'Aç'], defaultId: 0, cancelId: 0, noLink: true,
      });
      // Pencere açıkken bir oturum başlamış olabilir.
      assertUnlocked();
      if (response !== 1) return pushState();
    }
    store.update({ unattended: enabled });
    applyLoginItem();
    pushState();
  });
  handle('addTrusted', z.tuple([trustedDeviceSchema]), (device) => {
    assertUnlocked();
    if (device.id === store.identity.deviceId) throw new Error('Bu, bu cihazın kendi kimliği');
    const others = store.settings.trusted.filter((d) => d.id !== device.id);
    store.update({ trusted: [...others, device] });
    pushState();
  });
  handle('removeTrusted', z.tuple([deviceIdSchema]), (deviceId) => {
    assertUnlocked();
    store.update({ trusted: store.settings.trusted.filter((d) => d.id !== deviceId) });
    pushState();
  });
  handle('renameRecent', z.tuple([deviceIdSchema, recentLabelSchema]), (deviceId, label) => {
    assertUnlocked();
    store.update({ recent: renameDevice(store.settings.recent, deviceId, label) });
    pushState();
  });
  handle('removeRecent', z.tuple([deviceIdSchema]), (deviceId) => {
    assertUnlocked();
    store.update({ recent: store.settings.recent.filter((d) => d.id !== deviceId) });
    pushState();
  });
  handle('openPermission', z.tuple([z.enum(['screen', 'accessibility'])]), async (kind) => {
    if (!isMac) return;
    if (kind === 'accessibility') {
      systemPreferences.isTrustedAccessibilityClient(true);
      return;
    }
    // İlk deneme, uygulamayı macOS'un Ekran Kaydı listesine ekler.
    await desktopCapturer
      .getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
      .catch(() => []);
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  });

  handle('connect', z.tuple([deviceIdSchema]), (peerId) => sessions.connect(peerId));
  handle('end', z.tuple([id.optional()]), (sessionId) => sessions.end('closed', sessionId), true);
  handle('submitOffer', z.tuple([id, sdp]), (s, value) => sessions.submitOffer(s, value));
  handle('submitAnswer', z.tuple([id, sdp]), (s, value) => sessions.submitAnswer(s, value));
  handle('submitCandidate', z.tuple([id, candidateSchema]), (s, value) => sessions.submitCandidate(s, value));
  handle('connected', z.tuple([id]), (s) => sessions.markConnected(s));
  handle('captureFailed', z.tuple([id]), (s) => sessions.captureFailed(s));

  handle('setClipboard', z.tuple([id, z.enum(['local', 'remote']), z.boolean()]), (s, side, enabled) => {
    if (clipboardSession?.id !== s) return;
    clipboardSession[side] = enabled;
    updateClipboard();
  });
  ipcMain.on('clipboardIn', (event, sessionId: unknown, text: unknown) => {
    if (!isFrom(event, mainWindow) || typeof sessionId !== 'string' || typeof text !== 'string') return;
    // Ana süreç karar verir: kontrol izni olan, kurulmuş ve paylaşımı açık oturum.
    if (clipboardSession?.id !== sessionId || !sessions.canShareClipboard(sessionId)) return;
    clipboardSync?.apply(text).catch((error: unknown) => console.error('Panoya yazılamadı:', error));
  });

  ipcMain.on('input', (event, sessionId: unknown, raw: unknown) => {
    if (!isFrom(event, mainWindow) || typeof sessionId !== 'string') return;
    if (!sessions.canInject(sessionId)) return;
    const parsed = inputEventSchema.safeParse(raw);
    if (parsed.success) input?.handle(parsed.data);
  });
}

function configureWebSession(): void {
  const web = electronSession.defaultSession;
  const indexUrl = pathToFileURL(page('index.html')).toString();
  const allowed = new Set(['display-capture', 'fullscreen']);
  web.setPermissionCheckHandler((contents, permission) =>
    contents === mainWindow?.webContents && allowed.has(permission));
  web.setPermissionRequestHandler((contents, permission, callback) =>
    callback(contents === mainWindow?.webContents && allowed.has(permission)));

  web.setDisplayMediaRequestHandler(async (request, callback) => {
    const deny = () => { try { callback({}); } catch { /* istek reddedildi */ } };
    const frame = request.frame;
    const permitted = () =>
      sessions.canCapture && !!frame && frame === mainWindow?.webContents.mainFrame &&
      frame.url === indexUrl;
    if (!permitted()) return deny();
    if (testPattern) return callback({ video: frame! });
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen'], thumbnailSize: { width: 0, height: 0 },
      });
      const primary = String(screen.getPrimaryDisplay().id);
      const source = sources.find((s) => s.display_id === primary)
        ?? (sources.length === 1 ? sources[0] : undefined);
      if (!source || !permitted()) return deny();
      callback({ video: source });
    } catch {
      deny();
    }
  });
}

// ---- Başlangıç ----
async function start(): Promise<void> {
  store = await Store.open(app.getPath('userData'));
  const native = createNativeInput();
  input = native && new InputController(native, mapPoint);

  signaling = new SignalingClient(store.identity, {
    onStatus: (next) => {
      status = next;
      presence = null;
      if (next.state === 'online') refreshPresence();
      pushState();
    },
    onRelay: (from, payload) => sessions.handleRelay(from, payload),
    onUnreachable: (id) => sessions.handleUnreachable(id),
    onPresence: (online) => {
      presence = new Set(online);
      pushState();
    },
  });
  sessions = new SessionManager({
    identity: store.identity,
    name: hostname().slice(0, 60) || 'Bilgisayar',
    platform,
    send: (to, payload) => signaling.send({ t: 'relay', to, payload }),
    getIceServers: () => signaling.getIceServers(),
    getUnattendedAccess: (id) =>
      store.settings.unattended
        ? store.settings.trusted.find((d) => d.id === id)?.access ?? null
        : null,
    askConsent,
    emit: (event) => { void onSessionEvent(event); },
  });

  clipboardSync = createClipboard();
  configureWebSession();
  registerIpc();
  const autoStarted = process.argv.includes('--hidden')
    || (isMac && app.getLoginItemSettings().wasOpenedAtLogin);
  createMainWindow(autoStarted);
  createTray();
  setInterval(() => { if (mainWindow?.isVisible()) refreshPresence(); }, PRESENCE_INTERVAL_MS);
  mainWindow!.webContents.once('did-finish-load', () => {
    const url = currentServerUrl();
    if (url) signaling.connect(url);
  });
}

// Paketlenmiş sürümde hata ayıklama kapısı, arayüz yetkilerini başka programlara açardı.
const debugRequested = app.isPackaged
  && ['remote-debugging-port', 'remote-debugging-pipe'].some((s) => app.commandLine.hasSwitch(s));

if (debugRequested) {
  app.exit(1);
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showMain);
  app.on('activate', showMain);
  app.on('window-all-closed', () => {});
  app.on('before-quit', () => {
    quitting = true;
    sessions?.end();
    signaling?.close();
  });
  void app.whenReady().then(async () => {
    try {
      await start();
    } catch (error) {
      dialog.showErrorBox('Uzak Masa başlatılamadı', error instanceof Error ? error.message : String(error));
      app.exit(1);
    }
  });
}
