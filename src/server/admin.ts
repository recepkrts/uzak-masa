import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { normalizeDeviceId } from '../shared/protocol.ts';
import { deviceNameSchema, type DeviceStore } from './devices.ts';

export interface AdminOptions {
  /** scripts/admin-password.mjs ile üretilen rastgele parolanın SHA-256 özeti (hex) */
  passwordSha256: string;
  devices: DeviceStore;
  isOnline(id: string): boolean;
  disconnect(id: string): void;
  log?: (message: string) => void;
}

export interface AdminServer {
  http: Server;
  /** İzin listesinde olmayan bir cihaz bağlanmayı denedi. */
  recordRejected(id: string): void;
}

const SESSION_MS = 8 * 60 * 60 * 1000;
const MAX_SESSIONS = 10;
const MAX_REJECTED = 20;
const MAX_BODY_BYTES = 4096;

const loginSchema = z.object({ password: z.string().max(200) });
const deviceSchema = z.object({ id: z.string().max(64), name: deviceNameSchema.default('') });
const removeSchema = z.object({ id: z.string().max(64) });

const asset = (name: string, type: string) => ({
  type: `${type}; charset=utf-8`,
  body: readFileSync(new URL(`./admin-ui/${name}`, import.meta.url)),
});

const sha256 = (value: string) => createHash('sha256').update(value).digest();

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJson<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, 'JSON bekleniyor');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'İstek çok büyük');
    chunks.push(chunk);
  }
  let json: unknown;
  try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { json = undefined; }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new HttpError(400, 'Geçersiz bilgi. Ad en fazla 40 karakter olabilir.');
  return parsed.data;
}

function deviceId(input: string): string {
  const id = normalizeDeviceId(input);
  if (!id) throw new HttpError(400, 'Kod geçersiz. Örnek biçim: ABCD-EFGH-JKLM-NPQR');
  return id;
}

export function createAdminServer(options: AdminOptions): AdminServer {
  if (!/^[0-9a-f]{64}$/.test(options.passwordSha256)) throw new Error('Geçersiz yönetim parolası özeti');
  const log = options.log ?? (() => {});
  const password = Buffer.from(options.passwordSha256, 'hex');
  const assets = new Map([
    ['/', asset('index.html', 'text/html')],
    ['/admin.js', asset('admin.js', 'text/javascript')],
    ['/admin.css', asset('admin.css', 'text/css')],
  ]);
  // Oturum anahtarının kendisi değil özeti tutulur: özet -> bitiş zamanı
  const sessions = new Map<string, number>();
  const rejected = new Map<string, { count: number; lastAt: number }>();

  const tokenKey = (req: IncomingMessage) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    return token ? sha256(token).toString('hex') : null;
  };

  async function handleApi(req: IncomingMessage, path: string): Promise<unknown> {
    if (path === 'POST /api/login') {
      const body = await readJson(req, loginSchema);
      // Parola rastgele (yaklaşık 99 bit) olduğundan kaba kuvvet pratik değil; kilitleme ise
      // Docker ağındaki başka bir konteynerin sahibini dışarıda bırakmasına yarardı.
      if (!timingSafeEqual(sha256(body.password.trim()), password)) {
        log('admin login failed');
        throw new HttpError(401, 'Parola yanlış');
      }
      const now = Date.now();
      for (const [key, expires] of sessions) if (expires <= now) sessions.delete(key);
      while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
      const token = randomBytes(32).toString('base64url');
      sessions.set(sha256(token).toString('hex'), now + SESSION_MS);
      log('admin login');
      return { token };
    }

    const key = tokenKey(req);
    if (!key || (sessions.get(key) ?? 0) <= Date.now()) throw new HttpError(401, 'Giriş gerekli');

    switch (path) {
      case 'GET /api/state':
        return {
          devices: options.devices.list().map((d) => ({ ...d, online: options.isOnline(d.id) })),
          rejected: [...rejected].map(([id, r]) => ({ id, ...r })).sort((a, b) => b.lastAt - a.lastAt),
        };
      case 'POST /api/devices': {
        const body = await readJson(req, deviceSchema);
        const id = deviceId(body.id);
        if (options.devices.has(id)) throw new HttpError(409, 'Bu cihaz zaten listede');
        if (!options.devices.set(id, body.name)) throw new HttpError(409, 'Cihaz listesi dolu');
        rejected.delete(id);
        log(`allowed ${id}`);
        return {};
      }
      case 'POST /api/devices/rename': {
        // Ayrı işlem: eski bir sekmede ad değiştirmek, kaldırılmış izni geri getirmemeli.
        const body = await readJson(req, deviceSchema);
        const id = deviceId(body.id);
        if (!options.devices.has(id)) throw new HttpError(404, 'Cihaz listede yok');
        options.devices.set(id, body.name);
        return {};
      }
      case 'POST /api/devices/remove': {
        const id = deviceId((await readJson(req, removeSchema)).id);
        if (!options.devices.delete(id)) throw new HttpError(404, 'Cihaz listede yok');
        log(`removed ${id}`);
        options.disconnect(id);
        return {};
      }
      case 'POST /api/logout':
        sessions.delete(key);
        return {};
      default:
        throw new HttpError(404, 'Bulunamadı');
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; "
      + "connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-content-type-options', 'nosniff');

    const reply = (status: number, type: string, body: string | Buffer) => {
      // Okunmamış gövde kaldıysa bağlantı yeniden kullanılmasın.
      if (!req.complete) res.setHeader('connection', 'close');
      res.writeHead(status, { 'content-type': type }).end(body);
    };
    const json = (status: number, value: unknown) =>
      reply(status, 'application/json; charset=utf-8', JSON.stringify(value));

    // Başka bir alan adının 127.0.0.1'e yönlendirilmesini (DNS rebinding) engeller.
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host ?? '')) {
      return json(403, { error: 'Bu sayfa yalnızca sunucunun çalıştığı bilgisayarda açılır' });
    }
    const path = (req.url ?? '/').split('?', 1)[0]!;
    const file = req.method === 'GET' ? assets.get(path) : undefined;
    if (file) return reply(200, file.type, file.body);
    try {
      json(200, await handleApi(req, `${req.method} ${path}`));
    } catch (error) {
      if (error instanceof HttpError) return json(error.status, { error: error.message });
      log(`admin error ${(error as NodeJS.ErrnoException).code ?? (error as Error).name}`);
      json(500, { error: 'İşlem tamamlanamadı. Sunucu günlüğüne bak.' });
    }
  }

  const http = createServer((req, res) => {
    handle(req, res).catch(() => res.destroy());
  });
  http.requestTimeout = 10_000;
  http.headersTimeout = 10_000;
  http.maxConnections = 50;

  return {
    http,
    recordRejected(id) {
      const count = (rejected.get(id)?.count ?? 0) + 1;
      rejected.delete(id); // en son deneyen sona geçsin
      rejected.set(id, { count, lastAt: Date.now() });
      if (rejected.size > MAX_REJECTED) rejected.delete(rejected.keys().next().value!);
    },
  };
}
