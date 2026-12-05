import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { isIP } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import { deviceIdFromPublicKey, verifyChallenge } from '../shared/crypto.ts';
import {
  MAX_MESSAGE_BYTES, clientMessageSchema, type IceServer, type ServerMessage,
} from '../shared/protocol.ts';

export interface SignalingOptions {
  /** Boş liste hiçbir cihaza izin vermez; null herkese açıktır (yalnızca geliştirme). */
  allowedDevices: { has(id: string): boolean } | null;
  /** Bağlı cihazlar. Yönetim sayfası durumu göstermek ve bağlantı kesmek için paylaşır. */
  online?: Map<string, WebSocket>;
  onRejected?: (deviceId: string) => void;
  stunUrls?: string[];
  turnUrls?: string[];
  turnSecret?: string;
  /** Kimliği doğrulanmamış bağlantı sınırları */
  maxPending?: number;
  maxPendingPerClient?: number;
  /** Yalnızca sunucuya tek giriş yolu cloudflared ise açılmalı; yoksa başlık taklit edilebilir. */
  trustCloudflare?: boolean;
  log?: (message: string) => void;
}

const AUTH_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 25_000;
const TURN_TTL_SECONDS = 12 * 60 * 60;
const RATE_PER_SECOND = 40;
const RATE_BURST = 200;

export function createIceServers(options: SignalingOptions, deviceId: string): IceServer[] {
  const servers: IceServer[] = [];
  if (options.stunUrls?.length) servers.push({ urls: options.stunUrls });
  if (options.turnUrls?.length && options.turnSecret) {
    // coturn "use-auth-secret": kısa ömürlü kullanıcı adı ve HMAC parola
    const username = `${Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS}:${deviceId}`;
    const credential = createHmac('sha1', options.turnSecret).update(username).digest('base64');
    servers.push({ urls: options.turnUrls, username, credential });
  }
  return servers;
}

/** IPv6'da tek kullanıcı bütün bir /64 bloğuna sahip olabilir, bu yüzden blok esas alınır. */
export function clientKey(address: string): string {
  const ip = address.replace(/^::ffff:(?=\d+\.)/i, '');
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined
    ? left
    : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':');
}

export function createSignalingServer(options: SignalingOptions): Server {
  const log = options.log ?? (() => {});
  const online = options.online ?? new Map<string, WebSocket>();
  // Map ekleme sırasını korur: ilk kayıt en eski bekleyen bağlantıdır.
  const pending = new Map<WebSocket, string>();
  const maxPending = options.maxPending ?? 40;
  const maxPerClient = options.maxPendingPerClient ?? 5;

  const keyOf = (req: IncomingMessage) => {
    const header = options.trustCloudflare ? req.headers['cf-connecting-ip'] : undefined;
    return clientKey(typeof header === 'string' && isIP(header) ? header : req.socket.remoteAddress ?? '');
  };
  const pendingFor = (key: string) => {
    let count = 0;
    for (const value of pending.values()) if (value === key) count++;
    return count;
  };

  const http = createServer((req, res) => {
    const ok = req.method === 'GET' && req.url === '/health';
    res.writeHead(ok ? 200 : 404, { 'content-type': 'text/plain' }).end(ok ? 'ok' : 'not found');
  });
  const wss = new WebSocketServer({
    server: http, path: '/ws', maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false,
    verifyClient: ({ req }, done) => {
      // Masaüstü uygulaması Origin göndermez; gönderen bir tarayıcıdır.
      if (req.headers.origin !== undefined) return done(false, 403);
      if (pendingFor(keyOf(req)) >= maxPerClient) return done(false, 429);
      done(true);
    },
  });

  wss.on('connection', (socket, req) => {
    socket.on('error', () => socket.terminate());
    if (pending.size >= maxPending) {
      const oldest = pending.keys().next().value;
      if (oldest) {
        pending.delete(oldest);
        oldest.terminate();
      }
    }
    pending.set(socket, keyOf(req));

    const nonce = randomBytes(32).toString('base64');
    let deviceId: string | null = null;
    let alive = true;
    let tokens = RATE_BURST;
    let refilledAt = Date.now();

    const send = (target: WebSocket, message: ServerMessage) => {
      if (target.readyState === WebSocket.OPEN) target.send(JSON.stringify(message));
    };

    const authTimer = setTimeout(() => socket.close(4001, 'auth timeout'), AUTH_TIMEOUT_MS);
    const heartbeat = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, HEARTBEAT_MS);
    socket.on('pong', () => { alive = true; });

    socket.on('close', () => {
      clearTimeout(authTimer);
      clearInterval(heartbeat);
      pending.delete(socket);
      if (deviceId && online.get(deviceId) === socket) {
        online.delete(deviceId);
        log(`offline ${deviceId}`);
      }
    });

    socket.on('message', (data, isBinary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      tokens = Math.min(RATE_BURST, tokens + ((now - refilledAt) / 1000) * RATE_PER_SECOND);
      refilledAt = now;
      if (--tokens < 0) return socket.close(1008, 'rate limit');
      if (isBinary) return socket.close(1003, 'text only');

      let json: unknown;
      try { json = JSON.parse(data.toString()); } catch { return socket.close(1007, 'bad json'); }
      const parsed = clientMessageSchema.safeParse(json);
      if (!parsed.success) return socket.close(1008, 'bad message');
      const message = parsed.data;

      if (!deviceId) {
        if (message.t !== 'auth' || !verifyChallenge(message.publicKey, nonce, message.signature)) {
          return socket.close(4003, 'auth failed');
        }
        const id = deviceIdFromPublicKey(message.publicKey);
        if (options.allowedDevices && !options.allowedDevices.has(id)) {
          log(`not allowed ${id}`);
          options.onRejected?.(id);
          return socket.close(4004, 'device not allowed');
        }
        clearTimeout(authTimer);
        pending.delete(socket);
        deviceId = id;
        online.get(id)?.close(4005, 'replaced');
        online.set(id, socket);
        log(`online ${id}`);
        return send(socket, { t: 'ready', deviceId: id, presence: true });
      }

      switch (message.t) {
        case 'auth':
          return socket.close(1008, 'already authenticated');
        case 'ice':
          return send(socket, { t: 'ice', iceServers: createIceServers(options, deviceId) });
        case 'presence':
          return send(socket, {
            t: 'presence',
            online: message.ids.filter((id) => online.get(id)?.readyState === WebSocket.OPEN),
          });
        case 'relay': {
          const target = online.get(message.to);
          if (!target || target.readyState !== WebSocket.OPEN) {
            return send(socket, { t: 'unreachable', to: message.to });
          }
          return send(target, { t: 'relay', from: deviceId, payload: message.payload });
        }
      }
    });

    send(socket, { t: 'challenge', nonce });
  });

  http.on('close', () => wss.close());
  return http;
}
