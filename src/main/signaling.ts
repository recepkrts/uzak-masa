import { WebSocket } from 'ws';
import { signChallenge, type Identity } from '../shared/crypto.ts';
import {
  MAX_MESSAGE_BYTES, serverMessageSchema,
  type ClientMessage, type Envelope, type IceServer,
} from '../shared/protocol.ts';

export type SignalingStatus =
  | { state: 'idle' | 'connecting' | 'online' }
  | { state: 'offline'; detail: string };

export interface SignalingHandlers {
  onStatus(status: SignalingStatus): void;
  onRelay(from: string, payload: Envelope): void;
  onUnreachable(deviceId: string): void;
  /** Sorulan cihazlardan çevrimiçi olanlar */
  onPresence?(online: string[]): void;
}

/** wss:// zorunludur; şifresiz ws:// yalnızca bu bilgisayardaki sunucu için kabul edilir. */
export function parseServerUrl(input: string): string | null {
  try {
    const url = new URL(input.trim());
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && local)) return null;
    if (url.username || url.password) return null;
    if (url.pathname === '/') url.pathname = '/ws';
    return url.toString();
  } catch {
    return null;
  }
}

const CLOSE_REASONS: Record<number, string> = {
  4003: 'Kimlik doğrulanamadı',
  4004: 'Bu cihaz sunucunun izin listesinde değil',
  4005: 'Aynı kimlikle başka bir bağlantı açıldı',
};

export class SignalingClient {
  private socket: WebSocket | null = null;
  private url = '';
  private ready = false;
  private presenceSupported = false;
  private attempts = 0;
  private retryTimer: NodeJS.Timeout | undefined;
  private iceWaiters: Array<(servers: IceServer[] | null) => void> = [];
  private readonly identity: Identity;
  private readonly handlers: SignalingHandlers;

  constructor(identity: Identity, handlers: SignalingHandlers) {
    this.identity = identity;
    this.handlers = handlers;
  }

  connect(url: string): void {
    this.close();
    this.url = url;
    this.open();
  }

  close(): void {
    clearTimeout(this.retryTimer);
    this.url = '';
    this.attempts = 0;
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    this.flushIce(null);
    socket?.terminate();
    this.handlers.onStatus({ state: 'idle' });
  }

  send(message: ClientMessage): boolean {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  /** Yanıt onPresence ile gelir. Sunucu desteklemiyorsa hiçbir şey göndermez. */
  requestPresence(ids: string[]): void {
    if (this.presenceSupported && ids.length) this.send({ t: 'presence', ids });
  }

  getIceServers(): Promise<IceServer[]> {
    return new Promise((resolve, reject) => {
      const waiter = (servers: IceServer[] | null) => {
        clearTimeout(timer);
        if (servers) resolve(servers);
        else reject(new Error('Sunucu bağlantısı yok'));
      };
      const timer = setTimeout(() => {
        this.iceWaiters = this.iceWaiters.filter((w) => w !== waiter);
        waiter(null);
      }, 5000);
      this.iceWaiters.push(waiter);
      if (!this.send({ t: 'ice' })) {
        this.iceWaiters = this.iceWaiters.filter((w) => w !== waiter);
        waiter(null);
      }
    });
  }

  private flushIce(servers: IceServer[] | null): void {
    const waiters = this.iceWaiters;
    this.iceWaiters = [];
    for (const waiter of waiters) waiter(servers);
  }

  private open(): void {
    this.handlers.onStatus({ state: 'connecting' });
    const socket = new WebSocket(this.url, {
      maxPayload: MAX_MESSAGE_BYTES, handshakeTimeout: 10_000,
    });
    this.socket = socket;
    let detail = '';
    let watchdog: NodeJS.Timeout | undefined;
    // Sunucu 25 saniyede bir ping yollar; uyku/ağ değişiminde kopuk soketi yakalar.
    const touch = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => socket.terminate(), 60_000);
    };
    touch();
    socket.on('ping', touch);
    socket.on('error', (error) => { detail = error.message; });

    socket.on('message', (data) => {
      if (this.socket !== socket) return;
      touch();
      let json: unknown;
      try { json = JSON.parse(data.toString()); } catch { return; }
      const parsed = serverMessageSchema.safeParse(json);
      if (!parsed.success) return;
      const message = parsed.data;
      switch (message.t) {
        case 'challenge':
          if (this.ready) return;
          socket.send(JSON.stringify({
            t: 'auth',
            publicKey: this.identity.publicKey,
            signature: signChallenge(this.identity, message.nonce),
          } satisfies ClientMessage));
          return;
        case 'ready':
          this.ready = true;
          this.presenceSupported = message.presence === true;
          this.attempts = 0;
          this.handlers.onStatus({ state: 'online' });
          return;
        case 'ice': return this.flushIce(message.iceServers);
        case 'presence': return this.handlers.onPresence?.(message.online);
        case 'relay': return this.handlers.onRelay(message.from, message.payload);
        case 'unreachable': return this.handlers.onUnreachable(message.to);
      }
    });

    socket.on('close', (code) => {
      clearTimeout(watchdog);
      if (this.socket !== socket) return;
      this.socket = null;
      this.ready = false;
      this.flushIce(null);
      this.handlers.onStatus({
        state: 'offline', detail: CLOSE_REASONS[code] ?? (detail || 'Sunucuya ulaşılamıyor'),
      });
      const delay = code >= 4003 && code <= 4005
        ? 30_000
        : Math.min(30_000, 1000 * 2 ** this.attempts++);
      this.retryTimer = setTimeout(() => this.open(), delay);
    });
  }
}
