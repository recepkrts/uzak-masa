// Sunucu imajını sahte kimliklerle, geçici bir konteynerde dener. Çalışan sunucuya dokunmaz.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createIdentity, signChallenge } from '../src/shared/crypto.ts';

const [allowed, stranger] = [createIdentity(), createIdentity()];
const name = `uzak-masa-deneme-${process.pid}`;
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

async function attempt(url, identity) {
  const ws = new WebSocket(url);
  try {
    const [raw] = await once(ws, 'message');
    const { nonce } = JSON.parse(String(raw));
    ws.send(JSON.stringify({
      t: 'auth', publicKey: identity.publicKey, signature: signChallenge(identity, nonce),
    }));
    return await Promise.race([
      once(ws, 'message').then(([m]) => {
        const message = JSON.parse(String(m));
        assert.equal(message.presence, true, 'sunucu çevrimiçi sorgusunu desteklemeli');
        return message.t;
      }),
      once(ws, 'close').then(([code]) => code),
    ]);
  } finally {
    ws.terminate();
  }
}

const image = process.argv[2] ?? 'uzak-masa-signaling:0.3.0';
const password = randomBytes(16).toString('hex'); // yalnızca bu deneme için
const address = (port) => docker('port', name, `${port}/tcp`).split('\n')[0];

async function waitReady() {
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`http://${address(8080)}/health`)).ok) return;
    } catch { /* henüz açılmadı */ }
    if (i > 50) throw new Error('Geçici sunucu açılmadı');
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function admin(path, body, token) {
  const response = await fetch(`http://${address(8091)}/api/${path}`, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
  });
  return { status: response.status, ...(await response.json()) };
}
const login = async () => (await admin('login', { password })).token;

try {
  docker('volume', 'create', name);
  docker('run', '-d', '--name', name, '--read-only', '--cap-drop=ALL',
    '--security-opt', 'no-new-privileges:true', '--memory', '256m', '--pids-limit', '100',
    '-v', `${name}:/data`, '-p', '127.0.0.1::8080', '-p', '127.0.0.1::8091',
    '-e', 'HOST=0.0.0.0', '-e', `ALLOWED_DEVICES=${allowed.deviceId}`,
    '-e', 'DEVICES_FILE=/data/devices.json', '-e', 'ADMIN_PORT=8091',
    '-e', `ADMIN_PASSWORD_SHA256=${createHash('sha256').update(password).digest('hex')}`, image);
  await waitReady();
  const connect = (identity) => attempt(`ws://${address(8080)}/ws`, identity);
  assert.equal(await connect(allowed), 'ready');
  console.log('✔ izin verilen cihaz bağlandı');
  assert.equal(await connect(stranger), 4004);
  console.log('✔ listede olmayan cihaz reddedildi');

  assert.equal((await admin('state')).status, 401);
  let token = await login();
  assert.equal((await admin('state', undefined, token)).rejected[0].id, stranger.deviceId);
  await admin('devices', { id: stranger.deviceId, name: 'Deneme' }, token);
  await admin('devices/remove', { id: allowed.deviceId }, token);
  assert.equal(await connect(stranger), 'ready');
  assert.equal(await connect(allowed), 4004);
  console.log('✔ yönetim sayfasından izin verildi ve kaldırıldı');

  docker('restart', name);
  await waitReady();
  assert.equal((await admin('state', undefined, token)).status, 401);
  token = await login();
  assert.deepEqual((await admin('state', undefined, token)).devices.map((d) => [d.id, d.name]),
    [[stranger.deviceId, 'Deneme']]);
  assert.equal(await connect(allowed), 4004);
  console.log('✔ liste yeniden başlatmada korundu, kaldırılan izin geri gelmedi');
} finally {
  for (const args of [['rm', '-f', name], ['volume', 'rm', name]]) {
    try { docker(...args); } catch { /* zaten silinmiş */ }
  }
}
