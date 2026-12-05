import { WebSocket } from 'ws';
import { deviceIdSchema } from '../shared/protocol.ts';
import { createAdminServer, type AdminServer } from './admin.ts';
import { DeviceStore } from './devices.ts';
import { createSignalingServer } from './server.ts';

const list = (value?: string) => (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 8080);
const devices = list(process.env.ALLOWED_DEVICES);
const open = process.env.ALLOW_ANY_DEVICE === '1';
const turnUrls = list(process.env.TURN_URLS);
const turnSecret = process.env.TURN_SECRET;
const devicesFile = process.env.DEVICES_FILE;
const adminPort = Number(process.env.ADMIN_PORT ?? 0);
const adminHash = process.env.ADMIN_PASSWORD_SHA256 ?? '';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

for (const id of devices) {
  if (!deviceIdSchema.safeParse(id).success) fail(`ALLOWED_DEVICES içinde geçersiz kimlik: ${id}`);
}
if (turnUrls.length && (turnSecret?.length ?? 0) < 32) {
  fail('TURN_URLS kullanılıyorsa TURN_SECRET en az 32 karakter olmalı.');
}
if (adminPort && open) fail('ALLOW_ANY_DEVICE açıkken yönetim sayfası kullanılamaz.');
if (adminPort && !devicesFile) fail('ADMIN_PORT için DEVICES_FILE gerekli.');
if (adminPort && !/^[0-9a-f]{64}$/.test(adminHash)) {
  fail('ADMIN_PASSWORD_SHA256 eksik veya geçersiz. Önce şunu çalıştır: node scripts/admin-password.mjs');
}

let store: DeviceStore | null = null;
if (devicesFile) {
  try {
    store = new DeviceStore(devicesFile, devices);
  } catch (error) {
    fail(`Cihaz listesi okunamadı veya yazılamadı (${devicesFile}): ${(error as Error).message}`);
  }
}
if (!open && !(store ? store.list().length : devices.length)) {
  console.warn('İzin listesi boş: hiçbir cihaz bağlanamaz. Reddedilen kimlikler aşağıda görünecek.');
}

const log = (message: string) => console.log(new Date().toISOString(), message);
const online = new Map<string, WebSocket>();
let admin: AdminServer | null = null;
if (store && adminPort) {
  admin = createAdminServer({
    passwordSha256: adminHash,
    devices: store,
    isOnline: (id) => online.get(id)?.readyState === WebSocket.OPEN,
    disconnect: (id) => online.get(id)?.close(4004, 'device not allowed'),
    log,
  });
  admin.http.listen(adminPort, host, () => console.log(`Yönetim sayfası: ${host}:${adminPort}`));
}

const server = createSignalingServer({
  allowedDevices: open ? null : store ?? new Set(devices),
  online,
  onRejected: (id) => admin?.recordRejected(id),
  stunUrls: list(process.env.STUN_URLS),
  turnUrls,
  turnSecret,
  trustCloudflare: process.env.TRUST_CLOUDFLARE === '1',
  log,
});

server.listen(port, host, () => console.log(`Sinyal sunucusu: ${host}:${port}/ws`));
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0));
