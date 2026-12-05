import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { WebSocket } from 'ws';
import { createAdminServer } from '../src/server/admin.ts';
import { DeviceStore, MAX_DEVICES } from '../src/server/devices.ts';
import { createSignalingServer } from '../src/server/server.ts';
import { createIdentity, signChallenge, type Identity } from '../src/shared/crypto.ts';

const PASSWORD = 'yalnizca-test-parolasi';
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), 'uzak-masa-test-'));
  cleanups.push(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true }); });
  return { dir, file: join(dir, 'devices.json') };
}

async function start(initial: string[] = []) {
  const { dir, file } = tempFile();
  const devices = new DeviceStore(file, initial);
  const online = new Map<string, WebSocket>();
  const logs: string[] = [];
  const log = (message: string) => { logs.push(message); };
  const admin = createAdminServer({
    passwordSha256: createHash('sha256').update(PASSWORD).digest('hex'),
    devices, log,
    isOnline: (id) => online.get(id)?.readyState === WebSocket.OPEN,
    disconnect: (id) => online.get(id)?.close(4004, 'device not allowed'),
  });
  const signaling = createSignalingServer({
    allowedDevices: devices, online, log, onRejected: (id) => admin.recordRejected(id),
  });
  const ports: number[] = [];
  for (const server of [admin.http, signaling]) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => { server.close(); server.closeAllConnections(); });
    ports.push((server.address() as AddressInfo).port);
  }
  const base = `http://127.0.0.1:${ports[0]}`;
  const post = (path: string, body: unknown, token = '') => fetch(`${base}/api/${path}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
  });
  const login = async () =>
    ((await (await post('login', { password: PASSWORD })).json()) as { token: string }).token;
  const state = async (token: string) => (await fetch(`${base}/api/state`, {
    headers: { authorization: `Bearer ${token}` },
  })).json() as Promise<{
    devices: Array<{ id: string; name: string; online: boolean }>;
    rejected: Array<{ id: string; count: number }>;
  }>;
  return { admin, base, port: ports[0]!, ws: `ws://127.0.0.1:${ports[1]}/ws`, dir, file, devices, logs, post, login, state };
}

async function connect(url: string, identity: Identity) {
  const socket = new WebSocket(url);
  cleanups.push(() => socket.terminate());
  const closed = once(socket, 'close').then(([code]) => code as number);
  const [raw] = await once(socket, 'message');
  const { nonce } = JSON.parse(String(raw));
  socket.send(JSON.stringify({
    t: 'auth', publicKey: identity.publicKey, signature: signChallenge(identity, nonce),
  }));
  const ready = once(socket, 'message').then(([m]) => JSON.parse(String(m)).t as string);
  return { closed, result: await Promise.race([ready, closed]) };
}

test('yönetim: girişsiz veya yanlış parolayla hiçbir işlem yapılamaz', async () => {
  const id = createIdentity().deviceId;
  const s = await start([id]);
  assert.equal((await fetch(`${s.base}/api/state`)).status, 401);
  for (const path of ['devices', 'devices/rename', 'devices/remove', 'logout']) {
    assert.equal((await s.post(path, { id })).status, 401, path);
    assert.equal((await s.post(path, { id }, 'A'.repeat(43))).status, 401, path);
  }
  assert.equal((await s.post('login', { password: 'yanlis' })).status, 401);
  assert.deepEqual(s.devices.list(), [{ id, name: '' }]);
  assert.equal(s.logs.some((l) => l.includes('yanlis')), false);
});

test('yönetim: çıkış yapılınca oturum anahtarı geçersiz olur', async () => {
  const s = await start();
  const token = await s.login();
  assert.equal((await s.post('logout', {}, token)).status, 200);
  assert.equal((await s.post('logout', {}, token)).status, 401);
  assert.equal(s.logs.some((l) => l.includes(token) || l.includes(PASSWORD)), false);
});

test('yönetim: reddedilen cihaz görünür, izin verilince bağlanır, kaldırılınca hemen kesilir', async () => {
  const s = await start();
  const identity = createIdentity();
  const id = identity.deviceId;
  assert.equal((await connect(s.ws, identity)).result, 4004);
  const token = await s.login();
  assert.deepEqual((await s.state(token)).rejected.map((r) => [r.id, r.count]), [[id, 1]]);

  // Küçük harf ve boşlukla yazılan kod da kabul edilir.
  const typed = ` ${id.toLowerCase().replaceAll('-', ' ')} `;
  assert.equal((await s.post('devices', { id: typed, name: ' Ofis ' }, token)).status, 200);
  const live = await connect(s.ws, identity);
  assert.equal(live.result, 'ready');
  assert.deepEqual(await s.state(token), { devices: [{ id, name: 'Ofis', online: true }], rejected: [] });

  assert.equal((await s.post('devices/remove', { id }, token)).status, 200);
  assert.equal(await live.closed, 4004);
  assert.equal((await connect(s.ws, identity)).result, 4004);
  // Yeniden başlatma, ilk listedeki kaldırılmış cihazı geri getirmez.
  assert.equal(new DeviceStore(s.file, [id]).has(id), false);
});

test('yönetim: ad değiştirme kaldırılmış izni geri getirmez', async () => {
  const id = createIdentity().deviceId;
  const s = await start([id]);
  const token = await s.login();
  assert.equal((await s.post('devices/rename', { id, name: 'Ev' }, token)).status, 200);
  assert.equal(new DeviceStore(s.file, []).list()[0]?.name, 'Ev');
  assert.equal((await s.post('devices', { id, name: 'Başka' }, token)).status, 409);
  await s.post('devices/remove', { id }, token);
  assert.equal((await s.post('devices/rename', { id, name: 'Ev' }, token)).status, 404);
  assert.equal(s.devices.has(id), false);
});

test('yönetim: hatalı, büyük ve JSON olmayan istekler reddedilir', async () => {
  const s = await start();
  const token = await s.login();
  const id = createIdentity().deviceId;
  assert.equal((await s.post('devices', { id: 'kod-degil' }, token)).status, 400);
  assert.equal((await s.post('devices', { id, name: 'x'.repeat(41) }, token)).status, 400);
  assert.equal((await s.post('login', { password: 'x'.repeat(5000) })).status, 413);
  const form = await fetch(`${s.base}/api/login`, { method: 'POST', body: 'password=x' });
  assert.equal(form.status, 415);
  assert.equal((await fetch(`${s.base}/../devices.json`)).status, 401);
  assert.equal(s.devices.list().length, 0);
});

test('yönetim: başka alan adıyla gelen istek reddedilir, sayfa güvenlik başlıkları taşır', async () => {
  const s = await start();
  const status = (host: string) => new Promise<number>((resolve, reject) => {
    request({ host: '127.0.0.1', port: s.port, path: '/', headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    }).on('error', reject).end();
  });
  assert.equal(await status('saldirgan.example'), 403);
  assert.equal(await status('127.0.0.1.saldirgan.example'), 403);
  assert.equal(await status('uzak-masa:8091'), 403);
  assert.equal(await status('localhost:8091'), 200);

  const page = await fetch(s.base);
  assert.match(page.headers.get('content-security-policy')!, /default-src 'none'.*frame-ancestors 'none'/);
  assert.equal(page.headers.get('access-control-allow-origin'), null);
  assert.doesNotMatch(await page.text(), /<script>|style=|onclick=/);
});

test('yönetim: bekleyen cihaz listesi sınırsız büyümez', async () => {
  const s = await start();
  const ids = Array.from({ length: 25 }, () => createIdentity().deviceId);
  for (const id of ids) s.admin.recordRejected(id);
  const { rejected } = await s.state(await s.login());
  assert.equal(rejected.length, 20);
  assert.equal(rejected.some((r) => r.id === ids[0]), false);
  assert.equal(rejected.some((r) => r.id === ids[24]), true);
});

test('cihaz listesi: bozuk dosyada ilk listeye dönülmez, dosya yalnızca sahibine açıktır', () => {
  const { file } = tempFile();
  const id = createIdentity().deviceId;
  new DeviceStore(file, [id]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const broken of ['', '{"version":1', '{"version":1,"devices":[{"id":"x","name":""}]}']) {
    writeFileSync(file, broken);
    assert.throws(() => new DeviceStore(file, [id]));
    assert.equal(readFileSync(file, 'utf8'), broken);
  }
});

test('cihaz listesi: diske yazılamayan değişiklik uygulanmaz, sınır aşılmaz', { skip: process.getuid?.() === 0 }, () => {
  const { dir, file } = tempFile();
  const ids = Array.from({ length: MAX_DEVICES + 1 }, () => createIdentity().deviceId);
  const store = new DeviceStore(file, ids.slice(0, MAX_DEVICES));
  assert.equal(store.set(ids[MAX_DEVICES]!, ''), false);
  chmodSync(dir, 0o500);
  assert.throws(() => store.delete(ids[0]!));
  assert.equal(store.has(ids[0]!), true);
});
