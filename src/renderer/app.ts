import type { Access, AppState, DesktopApi } from '../shared/api.ts';
import { normalizeDeviceId, type InputEvent } from '../shared/protocol.ts';
import type { EndReason, SessionEvent } from '../main/session.ts';
import { captureInput } from './remote-input.ts';

const { desktop } = window as unknown as { desktop: DesktopApi };
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const video = $<HTMLVideoElement>('screen');
let state: AppState;
let requesting = false;
let shownRecent = '';
let renaming = '';

interface Rtc {
  id: string;
  pc: RTCPeerConnection;
  stream?: MediaStream;
  stopInput?: () => void;
  clipboard?: RTCDataChannel;
}

// ---- Pano kanalı: metin doğrudan iki cihaz arasında, şifreli gider ----
const MAX_CLIPBOARD_MESSAGE = 240_000;
type ClipboardMessage = { t: 'text'; text: string } | { t: 'enabled'; value: boolean };
let clipboardOn = true;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

function clipboardNotice(text: string): void {
  clearTimeout(noticeTimer);
  $('clipboard-notice').textContent = text;
  noticeTimer = setTimeout(() => { $('clipboard-notice').textContent = ''; }, 4000);
}

function sendClipboard(current: Rtc, message: ClipboardMessage): void {
  const data = JSON.stringify(message);
  if (current.clipboard?.readyState !== 'open') return;
  if (data.length > MAX_CLIPBOARD_MESSAGE) return clipboardNotice('Metin çok uzun, aktarılmadı.');
  current.clipboard.send(data);
}

function attachClipboard(current: Rtc, channel: RTCDataChannel): void {
  current.clipboard = channel;
  channel.onopen = () => {
    // Kontrol eden taraf tercihini bildirir; bağlanılan taraf her zaman açık başlar.
    if (rtc === current && !$('clipboard-toggle').hidden) sendClipboard(current, { t: 'enabled', value: clipboardOn });
  };
  channel.onmessage = ({ data }) => {
    if (rtc !== current || typeof data !== 'string' || data.length > MAX_CLIPBOARD_MESSAGE) return;
    let message: ClipboardMessage;
    try { message = JSON.parse(data) as ClipboardMessage; } catch { return; }
    if (message.t === 'text' && typeof message.text === 'string') {
      desktop.clipboardIn(current.id, message.text);
      if (!$('viewer').hidden) clipboardNotice('Karşıdan kopyalanan metin panoya alındı.');
    } else if (message.t === 'enabled' && typeof message.value === 'boolean') {
      void desktop.setClipboard(current.id, 'remote', message.value);
    }
  };
}

function showClipboardToggle(visible: boolean): void {
  clipboardOn = true;
  const toggle = $('clipboard-toggle');
  toggle.hidden = !visible;
  toggle.textContent = 'Pano paylaşımı: açık';
  toggle.ariaPressed = 'true';
  $('clipboard-notice').textContent = '';
}
let rtc: Rtc | null = null;

// ---- Arayüz ----
const REASONS: Record<EndReason, string> = {
  closed: 'Bağlantı kapatıldı.',
  denied: 'Bağlantı isteği reddedildi.',
  busy: 'Karşı cihaz şu anda başka bir oturumda.',
  timeout: 'İstek zaman aşımına uğradı.',
  'capture-failed': 'Ekran paylaşılamadı. Karşı cihaz Mac ise Ekran Kaydı iznini kontrol et.',
  unreachable: 'Karşı cihaz çevrimdışı ya da kimlik yanlış.',
  failed: 'Cihazlar arasında bağlantı kurulamadı veya koptu. Farklı ağlarda TURN sunucusu gerekebilir.',
  offline: 'Sinyal sunucusuna bağlantı yok.',
};

function notify(text: string): void {
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

function attempt(run: () => Promise<unknown>): void {
  notify('');
  run().catch((error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    notify(text.replace(/^Error invoking remote method '.*?': (\w*Error: )?/, ''));
  });
}

function setRequesting(value: boolean): void {
  requesting = value;
  const disabled = value || state?.status.state !== 'online';
  $<HTMLButtonElement>('connect').disabled = disabled;
  for (const button of document.querySelectorAll<HTMLButtonElement>('#recent [data-connect]')) {
    button.disabled = disabled;
  }
  $('connect').textContent = value ? 'Yanıt bekleniyor…' : 'Bağlan';
  $('cancel').hidden = !value;
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp);
  const time = date.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
  const day = new Date();
  if (date.toDateString() === day.toDateString()) return `Bugün ${time}`;
  day.setDate(day.getDate() - 1);
  if (date.toDateString() === day.toDateString()) return `Dün ${time}`;
  return `${date.toLocaleDateString('tr-TR')} ${time}`;
}

function renderRecent(): void {
  const rows = state.recent.map((d) => ({
    ...d, title: d.label || d.name || 'Adsız cihaz', time: formatTime(d.lastAt),
  }));
  // Durum sık yenilenir; değişiklik yoksa düğmeler ve klavye odağı yerinde kalsın.
  const next = JSON.stringify([rows, state.locked]);
  if (next === shownRecent) return;
  shownRecent = next;
  const focused = (document.activeElement as HTMLElement | null)?.dataset.key;

  $('recent-section').hidden = !rows.length;
  $('recent').replaceChildren(...rows.map((device) => {
    const item = document.createElement('li');
    const text = document.createElement('div');
    const title = document.createElement('b');
    const code = document.createElement('code');
    const detail = document.createElement('small');
    title.textContent = device.title;
    code.textContent = device.id;
    detail.className = `state${device.online ? ' online' : ''}`;
    const presence = device.online === null ? 'Durum bilinmiyor' : device.online ? 'Çevrimiçi' : 'Çevrimdışı';
    detail.textContent = `${presence} · Son bağlantı: ${device.time}`;
    text.append(title, code, detail);

    const actions = document.createElement('div');
    actions.className = 'row wrap';
    const add = (label: string, kind: string, quiet: boolean, onClick: () => void) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.ariaLabel = `${device.title}: ${label}`;
      button.dataset.key = `${kind} ${device.id}`;
      if (quiet) {
        button.className = 'quiet';
        button.disabled = state.locked;
      } else {
        button.dataset.connect = device.id;
      }
      button.addEventListener('click', onClick);
      actions.append(button);
    };
    add('Bağlan', 'connect', false, () => attempt(() => connectTo(device.id)));
    add('Adı değiştir', 'rename', true, () => {
      renaming = device.id;
      $('rename-id').textContent = device.id;
      $<HTMLInputElement>('rename-label').value = device.label;
      $<HTMLInputElement>('rename-label').placeholder = device.name;
      $<HTMLDialogElement>('rename').showModal();
      $('rename-label').focus();
    });
    add('Listeden çıkar', 'remove', true, () => attempt(() => desktop.removeRecent(device.id)));
    item.append(text, actions);
    return item;
  }));
  if (focused) document.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus();
}

function render(next: AppState): void {
  state = next;
  const { status } = state;
  $('status').dataset.state = status.state;
  $('status').textContent =
    status.state === 'online' ? 'Çevrimiçi'
    : status.state === 'connecting' ? 'Sunucuya bağlanıyor…'
    : status.state === 'offline' ? `Çevrimdışı: ${status.detail}`
    : 'Sunucu adresi gerekli';
  $('device-id').textContent = state.deviceId;
  $<HTMLFieldSetElement>('settings').disabled = state.locked;
  $<HTMLInputElement>('unattended').checked = state.unattended;
  const server = $<HTMLInputElement>('server-url');
  if (document.activeElement !== server) server.value = state.serverUrl;

  $('permissions').hidden = !state.permissions;
  if (state.permissions) {
    $('perm-screen').textContent = state.permissions.screen ? 'verildi' : 'verilmedi';
    $('perm-accessibility').textContent = state.permissions.accessibility ? 'verildi' : 'verilmedi';
  }

  $('trusted').replaceChildren(...state.trusted.map((device) => {
    const item = document.createElement('li');
    const text = document.createElement('div');
    const label = document.createElement('b');
    const detail = document.createElement('small');
    const remove = document.createElement('button');
    label.textContent = device.label;
    detail.textContent = `${device.id}, ${device.access === 'control' ? 'kontrol' : 'yalnızca izleme'}`;
    text.append(label, detail);
    remove.textContent = 'Kaldır';
    remove.className = 'quiet';
    remove.type = 'button';
    remove.addEventListener('click', () => attempt(() => desktop.removeTrusted(device.id)));
    item.append(text, remove);
    return item;
  }));
  renderRecent();
  setRequesting(requesting);
}

function onSubmit(id: string, run: () => Promise<unknown>): void {
  $(id).addEventListener('submit', (event) => {
    event.preventDefault();
    attempt(run);
  });
}

function readId(inputId: string): string {
  const id = normalizeDeviceId($<HTMLInputElement>(inputId).value);
  if (!id) throw new Error('Cihaz kimliği 16 karakter olmalı (A-Z ve 2-7)');
  return id;
}

async function connectTo(id: string): Promise<void> {
  if (requesting) return;
  setRequesting(true);
  try {
    await desktop.connect(id);
  } catch (error) {
    setRequesting(false);
    throw error;
  }
}

onSubmit('connect-form', async () => connectTo(readId('peer-id')));
onSubmit('rename-form', async () => {
  $<HTMLDialogElement>('rename').close();
  await desktop.renameRecent(renaming, $<HTMLInputElement>('rename-label').value);
});
$('rename-cancel').addEventListener('click', () => $<HTMLDialogElement>('rename').close());
onSubmit('trust-form', async () => {
  await desktop.addTrusted({
    id: readId('trust-id'),
    label: $<HTMLInputElement>('trust-label').value,
    access: $<HTMLSelectElement>('trust-access').value as Access,
  });
  $<HTMLFormElement>('trust-form').reset();
});
onSubmit('server-form', () => desktop.setServerUrl($<HTMLInputElement>('server-url').value));

$('cancel').addEventListener('click', () => attempt(() => desktop.end()));
$('disconnect').addEventListener('click', () => attempt(() => desktop.end()));
$('clipboard-toggle').addEventListener('click', () => attempt(async () => {
  const current = rtc;
  if (!current) return;
  clipboardOn = !clipboardOn;
  $('clipboard-toggle').textContent = `Pano paylaşımı: ${clipboardOn ? 'açık' : 'kapalı'}`;
  $('clipboard-toggle').ariaPressed = String(clipboardOn);
  sendClipboard(current, { t: 'enabled', value: clipboardOn });
  await desktop.setClipboard(current.id, 'local', clipboardOn);
}));
desktop.onClipboard((sessionId, text) => {
  if (rtc?.id === sessionId) sendClipboard(rtc, { t: 'text', text });
});
desktop.onClipboardNotice(clipboardNotice);
$('fullscreen').addEventListener('click', () => attempt(() =>
  document.fullscreenElement ? document.exitFullscreen() : $('viewer').requestFullscreen()));
$('unattended').addEventListener('change', () => attempt(async () => {
  try {
    await desktop.setUnattended($<HTMLInputElement>('unattended').checked);
  } finally {
    render(await desktop.getState());
  }
}));
$('copy').addEventListener('click', () => {
  // Pano izni istemeden kopyalar.
  getSelection()?.selectAllChildren($('device-id'));
  document.execCommand('copy');
  getSelection()?.removeAllRanges();
  $('copy').textContent = 'Kopyalandı';
  setTimeout(() => { $('copy').textContent = 'Kimliği kopyala'; }, 1500);
});
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-permission]')) {
  button.addEventListener('click', () =>
    attempt(() => desktop.openPermission(button.dataset.permission as 'screen' | 'accessibility')));
}

// ---- WebRTC ----
function createPeer(id: string, iceServers: RTCIceServer[]): Rtc {
  closePeer();
  const pc = new RTCPeerConnection({ iceServers });
  const current: Rtc = { id, pc };
  rtc = current;
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) void desktop.submitCandidate(id, candidate.toJSON() as { candidate: string });
  };
  pc.onconnectionstatechange = () => {
    if (rtc !== current) return;
    if (pc.connectionState === 'connected') void desktop.connected(id);
    if (pc.connectionState === 'disconnected') desktop.input(id, { k: 'release' });
    if (pc.connectionState === 'failed') void desktop.end(id);
  };
  return current;
}

function closePeer(): void {
  const old = rtc;
  rtc = null;
  if (!old) return;
  old.stopInput?.();
  old.stream?.getTracks().forEach((track) => track.stop());
  old.pc.close();
  video.srcObject = null;
  showClipboardToggle(false);
  $('viewer').hidden = true;
  $('home').hidden = false;
  if (document.fullscreenElement) void document.exitFullscreen();
}

async function startHost(event: Extract<SessionEvent, { type: 'host-start' }>): Promise<void> {
  const current = createPeer(event.sessionId, event.iceServers);
  const { pc, id } = current;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
  } catch (error) {
    console.error('Ekran yakalanamadı:', error);
    await desktop.captureFailed(id);
    return;
  }
  if (rtc !== current) {
    stream.getTracks().forEach((track) => track.stop());
    return;
  }
  current.stream = stream;
  const track = stream.getVideoTracks()[0]!;
  track.contentHint = 'detail';
  track.onended = () => { if (rtc === current) void desktop.end(id); };
  const sender = pc.addTrack(track, stream);

  if (event.control) {
    const channel = pc.createDataChannel('input', { ordered: true });
    channel.onmessage = ({ data }) => {
      if (rtc !== current || typeof data !== 'string' || data.length > 512) return;
      try { desktop.input(id, JSON.parse(data) as InputEvent); } catch { /* geçersiz veri */ }
    };
    channel.onclose = () => desktop.input(id, { k: 'release' });
    attachClipboard(current, pc.createDataChannel('clipboard', { ordered: true }));
  }

  await pc.setLocalDescription(await pc.createOffer());
  await desktop.submitOffer(id, pc.localDescription!.sdp);
  const parameters = sender.getParameters();
  for (const encoding of parameters.encodings) {
    encoding.maxBitrate = 8_000_000;
    encoding.maxFramerate = 30;
  }
  await sender.setParameters(parameters).catch(() => {});
}

async function startController(event: Extract<SessionEvent, { type: 'offer' }>): Promise<void> {
  const current = createPeer(event.sessionId, event.iceServers);
  const { pc, id } = current;
  setRequesting(false);
  $('viewer-title').textContent = `${event.name}: ${event.control ? 'kontrol' : 'yalnızca izleme'}`;
  showClipboardToggle(event.control);
  if ($<HTMLDialogElement>('rename').open) $<HTMLDialogElement>('rename').close();
  $('home').hidden = true;
  $('viewer').hidden = false;

  pc.ontrack = ({ track }) => {
    video.srcObject = new MediaStream([track]);
    void video.play().catch(() => {});
  };
  pc.ondatachannel = ({ channel }) => {
    if (event.control && channel.label === 'clipboard') return attachClipboard(current, channel);
    if (!event.control || channel.label !== 'input') return;
    channel.onopen = () => {
      if (rtc !== current) return;
      current.stopInput = captureInput({
        video, local: state.platform, remote: event.platform,
        send: (input) => {
          if (channel.readyState !== 'open') return;
          // Ağ yavaşsa eski fare hareketlerini biriktirme.
          if (input.k === 'move' && channel.bufferedAmount > 16_384) return;
          channel.send(JSON.stringify(input));
        },
      });
    };
  };

  await pc.setRemoteDescription({ type: 'offer', sdp: event.sdp });
  await pc.setLocalDescription(await pc.createAnswer());
  await desktop.submitAnswer(id, pc.localDescription!.sdp);
}

function run(id: string, task: Promise<void>): void {
  task.catch((error: unknown) => {
    console.error('WebRTC hatası:', error);
    if (rtc?.id === id) void desktop.end(id);
  });
}

desktop.onSession((event) => {
  switch (event.type) {
    case 'host-start': return run(event.sessionId, startHost(event));
    case 'offer': return run(event.sessionId, startController(event));
    case 'answer':
      if (rtc?.id === event.sessionId) {
        run(event.sessionId, rtc.pc.setRemoteDescription({ type: 'answer', sdp: event.sdp }));
      }
      return;
    case 'candidate':
      if (rtc?.id === event.sessionId) {
        rtc.pc.addIceCandidate(event.candidate).catch((e: unknown) => console.warn('ICE adayı:', e));
      }
      return;
    case 'host-connected':
    case 'controller-connected':
      return;
    case 'ended':
      if (rtc?.id === event.sessionId) closePeer();
      if (event.role === 'controller') setRequesting(false);
      notify(REASONS[event.reason]);
      return;
  }
});
desktop.onState(render);
void desktop.getState().then(render);
