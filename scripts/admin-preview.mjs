// Yönetim sayfasını sahte cihazlarla açar: http://127.0.0.1:8093, parola "deneme".
// Yalnızca bu bilgisayarda çalışır; gerçek sunucuya ve listeye dokunmaz.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createIdentity, signChallenge } from '../src/shared/crypto.ts';

const dir = mkdtempSync(join(tmpdir(), 'uzak-masa-onizleme-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const [mac, windows, waiting] = [createIdentity(), createIdentity(), createIdentity()];

Object.assign(process.env, {
  HOST: '127.0.0.1', PORT: '8092', ADMIN_PORT: '8093', ALLOW_ANY_DEVICE: '',
  DEVICES_FILE: join(dir, 'devices.json'),
  ALLOWED_DEVICES: `${mac.deviceId},${windows.deviceId}`,
  ADMIN_PASSWORD_SHA256: createHash('sha256').update('deneme').digest('hex'),
});
await import('../src/server/index.ts');

async function connect(identity) {
  const ws = new WebSocket('ws://127.0.0.1:8092/ws');
  ws.on('error', () => {});
  const [raw] = await once(ws, 'message');
  ws.send(JSON.stringify({
    t: 'auth', publicKey: identity.publicKey,
    signature: signChallenge(identity, JSON.parse(String(raw)).nonce),
  }));
}
await new Promise((r) => setTimeout(r, 300));
await connect(mac);
await connect(waiting);
