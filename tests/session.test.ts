import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { MAX_RECENT, rememberDevice, renameDevice } from '../src/main/recent.ts';
import { SessionManager, type Consent, type SessionDeps, type SessionEvent } from '../src/main/session.ts';
import { SignalingClient, parseServerUrl } from '../src/main/signaling.ts';
import {
  clientKey, createIceServers, createSignalingServer, type SignalingOptions,
} from '../src/server/server.ts';
import { createIdentity, hashText, openMessage, sealMessage, signChallenge } from '../src/shared/crypto.ts';
import { inputEventSchema, normalizeDeviceId, type PeerMessage } from '../src/shared/protocol.ts';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

async function waitFor<T>(get: () => T | undefined | false, ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = get();
    if (value) return value;
    if (Date.now() > end) throw new Error('waitFor: zaman aşımı');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function startServer(
  allowed: Set<string> | null = null, options: Partial<SignalingOptions> = {},
) {
  const server = createSignalingServer({ allowedDevices: allowed, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => { server.close(); server.closeAllConnections(); });
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
}

async function device(url: string, overrides: Partial<SessionDeps> = {}) {
  const identity = createIdentity();
  const events: SessionEvent[] = [];
  let online = false;
  let asked = 0;
  const client: SignalingClient = new SignalingClient(identity, {
    onStatus: (s) => { online = s.state === 'online'; },
    onRelay: (from, payload) => sessions.handleRelay(from, payload),
    onUnreachable: (id) => sessions.handleUnreachable(id),
  });
  const { askConsent, ...rest } = overrides;
  const sessions: SessionManager = new SessionManager({
    identity, name: 'Test', platform: 'darwin',
    send: (to, payload) => client.send({ t: 'relay', to, payload }),
    getIceServers: () => client.getIceServers(),
    getUnattendedAccess: () => null,
    askConsent: (peer, signal) => {
      asked++;
      return askConsent ? askConsent(peer, signal) : Promise.resolve<Consent>('control');
    },
    emit: (event) => events.push(event),
    ...rest,
  });
  cleanups.push(() => { sessions.end(); client.close(); });
  client.connect(url);
  await waitFor(() => online);
  const event = <T extends SessionEvent['type']>(type: T) =>
    waitFor(() => events.find((e): e is Extract<SessionEvent, { type: T }> => e.type === type));
  return { identity, id: identity.deviceId, client, sessions, events, event, asked: () => asked };
}

type Device = Awaited<ReturnType<typeof device>>;

async function establish(host: Device, controller: Device) {
  const id = await controller.sessions.connect(host.id);
  await host.event('host-start');
  host.sessions.submitOffer(id, 'offer-sdp');
  await controller.event('offer');
  controller.sessions.submitAnswer(id, 'answer-sdp');
  assert.equal((await host.event('answer')).sdp, 'answer-sdp');
  host.sessions.markConnected(id);
  controller.sessions.markConnected(id);
  return id;
}

test('onaylı oturum kurulur, kontrol yalnızca bağlıyken açıktır, kapanış iletilir', async () => {
  const url = await startServer();
  const [host, controller] = [await device(url), await device(url)];
  const id = await controller.sessions.connect(host.id);
  await host.event('host-start');
  assert.equal(host.sessions.canCapture, true);
  assert.equal(host.sessions.canInject(id), false);
  host.sessions.markConnected(id); // yanıt doğrulanmadan bağlı sayılmamalı
  assert.equal(host.sessions.canInject(id), false);

  host.sessions.submitOffer(id, 'offer-sdp');
  await controller.event('offer');
  controller.sessions.submitAnswer(id, 'answer-sdp');
  await host.event('answer');
  host.sessions.markConnected(id);
  assert.equal(host.sessions.canInject(id), true);
  assert.equal(host.sessions.canInject('baska-oturum'), false);
  controller.sessions.markConnected(id);
  assert.equal(host.sessions.canShareClipboard(id), true);
  assert.equal(controller.sessions.canShareClipboard(id), true);
  assert.equal(host.sessions.canShareClipboard('baska-oturum'), false);

  controller.sessions.end();
  assert.equal((await host.event('ended')).reason, 'closed');
  assert.equal(host.sessions.canInject(id), false);
  assert.equal(host.sessions.canShareClipboard(id), false);
});

test('yalnızca izleme onayında fare ve klavye kapalıdır', async () => {
  const url = await startServer();
  const host = await device(url, { askConsent: async () => 'view' });
  const controller = await device(url);
  const id = await establish(host, controller);
  assert.equal(host.sessions.canInject(id), false);
  controller.sessions.markConnected(id);
  assert.equal(host.sessions.canShareClipboard(id), false, 'izlemede pano paylaşılmamalı');
  assert.equal(controller.sessions.canShareClipboard(id), false);
});

test('reddedilen istek ekranı yakalamaz ve tekrarında yeni pencere açmaz', async () => {
  const url = await startServer();
  const host = await device(url, { askConsent: async () => 'deny' });
  const controller = await device(url);
  for (let i = 1; i <= 2; i++) {
    await controller.sessions.connect(host.id);
    await waitFor(() => controller.events.filter((e) => e.type === 'ended').length === i);
  }
  assert.equal(host.asked(), 1);
  assert.equal(host.events.some((e) => e.type === 'host-start'), false);
});

test('onay süresi dolunca pencere kapatılır', async () => {
  const url = await startServer();
  let aborted = false;
  const host = await device(url, {
    timeouts: { consent: 40 },
    askConsent: (_peer, signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { aborted = true; resolve('control'); });
    }),
  });
  const controller = await device(url);
  await controller.sessions.connect(host.id);
  assert.equal((await controller.event('ended')).reason, 'timeout');
  assert.equal(aborted, true);
  assert.equal(host.sessions.canCapture, false);
});

test('güvenilen cihaz sormadan bağlanır, diğerleri için onay gerekir', async () => {
  const url = await startServer();
  const trusted = await device(url);
  const stranger = await device(url);
  const host = await device(url, {
    getUnattendedAccess: (id) => (id === trusted.id ? 'control' : null),
    askConsent: async () => 'deny',
  });
  await establish(host, trusted);
  assert.equal(host.asked(), 0);
  trusted.sessions.end();
  await host.event('ended');
  await stranger.sessions.connect(host.id);
  assert.equal((await stranger.event('ended')).reason, 'denied');
  assert.equal(host.asked(), 1);
});

test('meşgul cihaz ikinci isteği reddeder, çevrimdışı cihaz bildirilir', async () => {
  const url = await startServer();
  const [host, first, second] = [await device(url), await device(url), await device(url)];
  await establish(host, first);
  await second.sessions.connect(host.id);
  assert.equal((await second.event('ended')).reason, 'busy');
  second.events.length = 0;
  await second.sessions.connect(createIdentity().deviceId);
  assert.equal((await second.event('ended')).reason, 'unreachable');
});

test('başka bir teklife ait (tekrar oynatılan) yanıt kabul edilmez', async () => {
  const url = await startServer();
  const [host, controller] = [await device(url), await device(url)];
  const id = await controller.sessions.connect(host.id);
  await host.event('host-start');
  host.sessions.submitOffer(id, 'yeni-teklif');
  host.sessions.handleRelay(controller.id, sealMessage(controller.identity, {
    kind: 'answer', sessionId: id, from: controller.id, to: host.id,
    sdp: 'eski-yanit', offerHash: hashText('eski-teklif'),
  }));
  host.sessions.markConnected(id);
  assert.equal(host.events.some((e) => e.type === 'answer'), false);
  assert.equal(host.sessions.canInject(id), false);
});

test('zarf: değiştirilen içerik, sahte gönderen ve yanlış alıcı reddedilir', () => {
  const [a, b, mallory] = [createIdentity(), createIdentity(), createIdentity()];
  const message: PeerMessage = {
    kind: 'bye', sessionId: crypto.randomUUID(), from: a.deviceId, to: b.deviceId,
  };
  const sealed = sealMessage(a, message);
  assert.deepEqual(openMessage(sealed, b.deviceId, a.deviceId), message);
  assert.equal(openMessage({ ...sealed, body: sealed.body + ' ' }, b.deviceId, a.deviceId), null);
  assert.equal(openMessage(sealMessage(mallory, message), b.deviceId, a.deviceId), null);
  assert.equal(openMessage(sealed, mallory.deviceId, a.deviceId), null);
  assert.equal(openMessage({ ...sealed, publicKey: mallory.publicKey }, b.deviceId, a.deviceId), null);
});

test('sunucu: izin listesi ve hatalı imza bağlantıyı kapatır', async () => {
  const [allowed, other] = [createIdentity(), createIdentity()];
  const url = await startServer(new Set([allowed.deviceId]));
  const attempt = async (publicKey: string, signer: typeof allowed) => {
    const ws = new WebSocket(url);
    cleanups.push(() => ws.terminate());
    const [raw] = await once(ws, 'message');
    ws.send(JSON.stringify({
      t: 'auth', publicKey, signature: signChallenge(signer, JSON.parse(String(raw)).nonce),
    }));
    return Promise.race([
      once(ws, 'close').then(([code]) => code as number),
      once(ws, 'message').then(([m]) => JSON.parse(String(m)).t as string),
    ]);
  };
  assert.equal(await attempt(allowed.publicKey, allowed), 'ready');
  assert.equal(await attempt(other.publicKey, other), 4004);
  assert.equal(await attempt(allowed.publicKey, other), 4003);
});

test('sunucu adresi, cihaz kimliği, TURN ve girdi doğrulaması', () => {
  assert.equal(parseServerUrl('wss://ornek.com'), 'wss://ornek.com/ws');
  assert.equal(parseServerUrl('ws://localhost:8080'), 'ws://localhost:8080/ws');
  assert.equal(parseServerUrl('ws://ornek.com'), null);
  assert.equal(parseServerUrl('file:///etc/passwd'), null);
  assert.equal(normalizeDeviceId('abcd efgh-jklm npqr'), 'ABCD-EFGH-JKLM-NPQR');
  assert.equal(normalizeDeviceId('ABCD'), null);
  const [turn] = createIceServers(
    { allowedDevices: null, turnUrls: ['turn:t.example'], turnSecret: 'x'.repeat(32) }, 'ID');
  assert.match(turn!.username!, /^\d+:ID$/);
  assert.equal(inputEventSchema.safeParse({ k: 'move', x: 1.2, y: 0 }).success, false);
  assert.equal(inputEventSchema.safeParse({ k: 'button', button: 9, down: true, x: 0, y: 0, clicks: 1 }).success, false);
});

/** Bağlantı açılırsa soketi, reddedilirse HTTP kodunu döndürür. */
function open(url: string, headers: Record<string, string> = {}): Promise<WebSocket | number> {
  const ws = new WebSocket(url, { headers });
  cleanups.push(() => ws.terminate());
  ws.on('error', () => {});
  return new Promise((resolve) => {
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode!); });
  });
}

test('sunucu: tarayıcıdan gelen bağlantı reddedilir', async () => {
  assert.equal(await open(await startServer(), { origin: 'https://ornek.com' }), 403);
});

test('sunucu: istemci başına sınır Cloudflare adresine göre uygulanır', async () => {
  const url = await startServer(null, { maxPendingPerClient: 1, trustCloudflare: true });
  const from = (ip: string) => open(url, { 'cf-connecting-ip': ip });
  assert.ok((await from('203.0.113.1')) instanceof WebSocket);
  assert.equal(await from('203.0.113.1'), 429);
  assert.ok((await from('203.0.113.2')) instanceof WebSocket);
});

test('sunucu: güvenilmeyen Cloudflare başlığı sınırı aşmak için kullanılamaz', async () => {
  const url = await startServer(null, { maxPendingPerClient: 1 });
  assert.ok((await open(url, { 'cf-connecting-ip': '203.0.113.1' })) instanceof WebSocket);
  assert.equal(await open(url, { 'cf-connecting-ip': '203.0.113.2' }), 429);
});

test('sunucu: yer dolunca en eski bekleyen kapanır, doğrulanmış cihaz korunur', async () => {
  const url = await startServer(null, { maxPending: 1 });
  const member = await device(url);
  const first = await open(url);
  assert.ok(first instanceof WebSocket);
  const closed = once(first, 'close');
  const second = await device(url);
  await closed;
  await establish(member, second);
});

test('IPv6 adresleri /64 bloğuna göre gruplanır', () => {
  assert.equal(clientKey('2001:db8::1'), clientKey('2001:0db8:0:0:ffff::2'));
  assert.notEqual(clientKey('2001:db8:0:1::1'), clientKey('2001:db8:0:2::1'));
  assert.equal(clientKey('::ffff:192.0.2.1'), '192.0.2.1');
});

async function rawClient(url: string, identity = createIdentity()) {
  const socket = new WebSocket(url);
  cleanups.push(() => socket.terminate());
  const next = async () => JSON.parse(String((await once(socket, 'message'))[0]));
  const { nonce } = await next();
  const auth = { t: 'auth', publicKey: identity.publicKey, signature: signChallenge(identity, nonce) };
  const ask = (message: unknown) => {
    const reply = next();
    socket.send(JSON.stringify(message));
    return reply;
  };
  return { socket, id: identity.deviceId, auth, ask };
}

test('çevrimiçi sorgusu yalnızca sorulan ve bağlı cihazları döndürür', async () => {
  const url = await startServer();
  const [a, b, hidden] = [await rawClient(url), await rawClient(url), await rawClient(url)];
  for (const c of [a, b, hidden]) assert.equal((await c.ask(c.auth)).presence, true);
  const offline = createIdentity().deviceId;
  assert.deepEqual(await a.ask({ t: 'presence', ids: [b.id, offline] }), { t: 'presence', online: [b.id] });
  b.socket.close();
  await once(b.socket, 'close');
  assert.deepEqual(await a.ask({ t: 'presence', ids: [b.id] }), { t: 'presence', online: [] });
});

test('çevrimiçi sorgusu giriş yapmadan veya sınırı aşarak kullanılamaz', async () => {
  const url = await startServer();
  const id = createIdentity().deviceId;
  const guest = await rawClient(url);
  guest.socket.send(JSON.stringify({ t: 'presence', ids: [id] }));
  assert.equal((await once(guest.socket, 'close'))[0], 4003);
  for (const ids of [[], Array(MAX_RECENT + 1).fill(id), ['kod-degil']]) {
    const member = await rawClient(url);
    await member.ask(member.auth);
    member.socket.send(JSON.stringify({ t: 'presence', ids }));
    assert.equal((await once(member.socket, 'close'))[0], 1008);
  }
});

test('istemci, desteklemeyen eski sunucuya çevrimiçi sorgusu göndermez', async () => {
  for (const supported of [false, true]) {
    const received: string[] = [];
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    cleanups.push(() => { for (const c of server.clients) c.terminate(); server.close(); });
    await once(server, 'listening');
    const identity = createIdentity();
    server.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const { t } = JSON.parse(String(raw));
        received.push(t);
        if (t === 'auth') {
          socket.send(JSON.stringify({
            t: 'ready', deviceId: identity.deviceId, ...(supported && { presence: true }),
          }));
        }
        if (t === 'ice') socket.send(JSON.stringify({ t: 'ice', iceServers: [] }));
      });
      socket.send(JSON.stringify({ t: 'challenge', nonce: 'AAAA' }));
    });
    let online = false;
    const client = new SignalingClient(identity, {
      onStatus: (s) => { online = s.state === 'online'; }, onRelay: () => {}, onUnreachable: () => {},
    });
    cleanups.push(() => client.close());
    client.connect(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`);
    await waitFor(() => online);
    client.requestPresence([]);
    client.requestPresence([createIdentity().deviceId]);
    await client.getIceServers(); // sıradaki yanıt: önceki mesajlar işlendi
    assert.deepEqual(received, supported ? ['auth', 'presence', 'ice'] : ['auth', 'ice']);
  }
});

test('son cihaz olayı yalnızca bağlantı gerçekten kurulunca ve kontrol eden tarafta oluşur', async () => {
  const url = await startServer();
  const [host, controller] = [await device(url), await device(url)];
  const connected = (d: Device) => d.events.filter((e) => e.type === 'controller-connected');
  const id = await controller.sessions.connect(host.id);
  controller.sessions.markConnected(id); // teklif gelmeden sayılmaz
  await host.event('host-start');
  host.sessions.submitOffer(id, 'offer-sdp');
  await controller.event('offer');
  assert.equal(connected(controller).length, 0);
  controller.sessions.markConnected(id);
  controller.sessions.markConnected(id); // tekrar gelirse ikinci kez sayılmaz
  assert.deepEqual(connected(controller), [
    { type: 'controller-connected', sessionId: id, peerId: host.id, peerName: 'Test', control: true },
  ]);
  assert.equal(connected(host).length, 0);
});

test('son cihazlar: en yeni üstte, verilen ad korunur, liste sınırlı kalır', () => {
  const ids = Array.from({ length: MAX_RECENT + 1 }, () => createIdentity().deviceId);
  const [first, second] = [ids[0]!, ids[1]!];
  let list = rememberDevice([], { id: first, name: ' PC ' }, 1);
  assert.deepEqual(list, [{ id: first, name: 'PC', label: '', lastAt: 1 }]);
  list = renameDevice(rememberDevice(list, { id: second, name: 'Mac' }, 2), first, 'Ofis');
  assert.deepEqual(list.map((d) => d.id), [second, first]);
  list = rememberDevice(list, { id: first, name: 'Yeni ad' }, 3);
  assert.deepEqual(list[0], { id: first, name: 'Yeni ad', label: 'Ofis', lastAt: 3 });
  assert.equal(list.length, 2);
  for (const id of ids) list = rememberDevice(list, { id, name: '' }, 4);
  assert.equal(list.length, MAX_RECENT);
  assert.equal(list.some((d) => d.id === first), false);
});
