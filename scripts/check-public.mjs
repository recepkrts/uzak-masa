// Sunucuyu internet adresinden, geçici bir kimlikle dener.
// Kimlik izin listesinde olmadığı için beklenen sonuç 4004 (reddedildi) kodudur.
import { Resolver } from 'node:dns';
import { WebSocket } from 'ws';
import { parseServerUrl } from '../src/main/signaling.ts';
import { createIdentity, signChallenge } from '../src/shared/crypto.ts';

const url = parseServerUrl(process.argv[2] ?? '');
if (!url) {
  console.error('Kullanım: node scripts/check-public.mjs wss://adres');
  process.exit(1);
}
const identity = createIdentity();
console.log(`geçici kimlik: ${identity.deviceId}`);
const fail = (text) => { console.error(`✖ ${text}`); process.exit(1); };
// Bu bilgisayarın DNS önbelleğini atlar. TLS sertifikası yine alan adına göre doğrulanır.
const resolver = new Resolver();
resolver.setServers(['1.1.1.1']);
const lookup = (host, options, done) => resolver.resolve4(host, (error, addresses) => {
  if (error) return done(error);
  if (options.all) return done(null, addresses.map((address) => ({ address, family: 4 })));
  done(null, addresses[0], 4);
});
const ws = new WebSocket(url, { handshakeTimeout: 10_000, lookup });
setTimeout(() => fail('zaman aşımı'), 15_000);
ws.on('unexpected-response', (_req, res) => fail(`WebSocket açılamadı: HTTP ${res.statusCode}`));
ws.on('error', (error) => fail(error.message));
ws.on('message', (raw) => {
  const message = JSON.parse(String(raw));
  if (message.t === 'ready') fail('listede olmayan cihaz kabul edildi');
  if (message.t !== 'challenge') return;
  console.log('✔ WebSocket açıldı');
  ws.send(JSON.stringify({
    t: 'auth', publicKey: identity.publicKey, signature: signChallenge(identity, message.nonce),
  }));
});
ws.on('close', (code) => {
  if (code !== 4004) fail(`beklenmeyen kapanış kodu: ${code}`);
  console.log('✔ listede olmayan cihaz reddedildi (4004)');
  process.exit(0);
});
