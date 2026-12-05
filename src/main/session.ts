import { randomUUID } from 'node:crypto';
import { hashText, openMessage, sealMessage, type Identity } from '../shared/crypto.ts';
import type {
  Candidate, Envelope, IceServer, PeerMessage, Platform, RejectReason,
} from '../shared/protocol.ts';

export type Consent = 'deny' | 'view' | 'control';
export type EndReason = RejectReason | 'closed' | 'unreachable' | 'failed' | 'offline';

interface HostSession {
  role: 'host';
  id: string;
  peerId: string;
  peerName: string;
  phase: 'consent' | 'negotiating' | 'connected';
  control: boolean;
  unattended: boolean;
  offerHash: string | null;
  answered: boolean;
  abort: AbortController;
  timer?: NodeJS.Timeout;
}

interface ControllerSession {
  role: 'controller';
  id: string;
  peerId: string;
  peerName: string;
  control: boolean;
  phase: 'requesting' | 'negotiating' | 'connected';
  iceServers: IceServer[];
  offerHash: string | null;
  timer?: NodeJS.Timeout;
}

export type Session = HostSession | ControllerSession;

export type SessionEvent =
  | { type: 'host-start'; sessionId: string; iceServers: IceServer[]; control: boolean }
  | { type: 'host-connected'; sessionId: string; peerId: string; peerName: string; control: boolean; unattended: boolean }
  | { type: 'controller-connected'; sessionId: string; peerId: string; peerName: string; control: boolean }
  | { type: 'offer'; sessionId: string; sdp: string; iceServers: IceServer[]; control: boolean; name: string; platform: Platform }
  | { type: 'answer'; sessionId: string; sdp: string }
  | { type: 'candidate'; sessionId: string; candidate: Candidate }
  | { type: 'ended'; sessionId: string; role: Session['role']; reason: EndReason };

export interface SessionDeps {
  identity: Identity;
  name: string;
  platform: Platform;
  send(to: string, payload: Envelope): boolean;
  getIceServers(): Promise<IceServer[]>;
  /** Yalnızca gözetimsiz erişim açıkken ve cihaz güvenilirse izin döner. */
  getUnattendedAccess(deviceId: string): 'view' | 'control' | null;
  askConsent(peer: { id: string; name: string }, signal: AbortSignal): Promise<Consent>;
  emit(event: SessionEvent): void;
  timeouts?: Partial<typeof DEFAULT_TIMEOUTS>;
}

const DEFAULT_TIMEOUTS = { consent: 30_000, request: 45_000, negotiate: 25_000, denyCooldown: 30_000 };

type Body = PeerMessage extends infer M
  ? M extends PeerMessage ? Omit<M, 'sessionId' | 'from' | 'to'> : never
  : never;

/** Aynı anda tek oturum yönetir. Yetki kararlarının tamamı ana süreçte, burada verilir. */
export class SessionManager {
  private current: Session | null = null;
  private connecting = false;
  private readonly deniedAt = new Map<string, number>();
  private readonly deps: SessionDeps;
  private readonly timeouts: typeof DEFAULT_TIMEOUTS;

  constructor(deps: SessionDeps) {
    this.deps = deps;
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...deps.timeouts };
  }

  get isHosting(): boolean { return this.current?.role === 'host'; }

  /** Ekran yakalamaya yalnızca onaylanmış ve kurulmakta olan oturumda izin verilir. */
  get canCapture(): boolean {
    return this.current?.role === 'host' && this.current.phase === 'negotiating';
  }

  canInject(sessionId: string): boolean {
    const s = this.current;
    return s?.role === 'host' && s.id === sessionId && s.phase === 'connected' && s.control;
  }

  /** Pano yalnızca kurulmuş ve kontrol izni verilmiş oturumda iki yönde paylaşılır. */
  canShareClipboard(sessionId: string): boolean {
    const s = this.current;
    return !!s && s.id === sessionId && s.phase === 'connected' && s.control;
  }

  // ---- Kontrol eden taraf ----
  async connect(peerId: string): Promise<string> {
    if (this.current || this.connecting) throw new Error('Zaten açık bir oturum var');
    if (peerId === this.deps.identity.deviceId) throw new Error('Bu, bu cihazın kendi kimliği');
    this.connecting = true;
    try {
      const iceServers = await this.deps.getIceServers();
      if (this.current) throw new Error('Zaten açık bir oturum var');
      const session: ControllerSession = {
        role: 'controller', id: randomUUID(), peerId, peerName: '', control: false, phase: 'requesting',
        iceServers, offerHash: null,
      };
      this.current = session;
      this.arm(session, this.timeouts.request, 'timeout');
      if (!this.post(session, { kind: 'request', name: this.deps.name })) {
        this.finish(session, 'offline', false);
        throw new Error('Sunucu bağlantısı yok');
      }
      return session.id;
    } finally {
      this.connecting = false;
    }
  }

  // ---- Arayüzden gelen çağrılar ----
  submitOffer(sessionId: string, sdp: string): void {
    const s = this.current;
    if (s?.role !== 'host' || s.id !== sessionId || s.phase !== 'negotiating' || s.offerHash) return;
    s.offerHash = hashText(sdp);
    const sent = this.post(s, {
      kind: 'offer', sdp, control: s.control, name: this.deps.name, platform: this.deps.platform,
    });
    if (!sent) this.finish(s, 'offline', false);
  }

  submitAnswer(sessionId: string, sdp: string): void {
    const s = this.current;
    if (s?.role !== 'controller' || s.id !== sessionId || s.phase !== 'negotiating' || !s.offerHash) return;
    if (!this.post(s, { kind: 'answer', sdp, offerHash: s.offerHash })) this.finish(s, 'offline', false);
  }

  submitCandidate(sessionId: string, candidate: Candidate): void {
    const s = this.current;
    if (s?.id === sessionId && s.phase !== 'consent' && s.phase !== 'requesting') {
      this.post(s, { kind: 'candidate', candidate });
    }
  }

  markConnected(sessionId: string): void {
    const s = this.current;
    if (!s || s.id !== sessionId || s.phase !== 'negotiating') return;
    if (s.role === 'host' && !s.answered) return;
    clearTimeout(s.timer);
    s.phase = 'connected';
    if (s.role === 'host') {
      this.deps.emit({
        type: 'host-connected', sessionId: s.id, peerId: s.peerId, peerName: s.peerName,
        control: s.control, unattended: s.unattended,
      });
    } else {
      this.deps.emit({
        type: 'controller-connected', sessionId: s.id, peerId: s.peerId, peerName: s.peerName,
        control: s.control,
      });
    }
  }

  captureFailed(sessionId: string): void {
    const s = this.current;
    if (s?.role !== 'host' || s.id !== sessionId) return;
    this.post(s, { kind: 'reject', reason: 'capture-failed' });
    this.finish(s, 'capture-failed', false);
  }

  end(reason: EndReason = 'closed', sessionId = this.current?.id): void {
    if (this.current && this.current.id === sessionId) this.finish(this.current, reason, true);
  }

  // ---- Sinyal sunucusundan gelenler ----
  handleUnreachable(deviceId: string): void {
    const s = this.current;
    // Kurulmuş P2P bağlantı, karşı taraf sunucudan kopsa da sürebilir.
    if (s?.peerId === deviceId && s.phase !== 'connected') this.finish(s, 'unreachable', false);
  }

  handleRelay(from: string, payload: Envelope): void {
    const message = openMessage(payload, this.deps.identity.deviceId, from);
    if (!message) return;
    if (message.kind === 'request') {
      void this.handleRequest(message);
      return;
    }
    const s = this.current;
    if (!s || s.id !== message.sessionId || s.peerId !== from) return;

    switch (message.kind) {
      case 'offer':
        if (s.role !== 'controller' || s.phase !== 'requesting') return;
        s.phase = 'negotiating';
        s.offerHash = hashText(message.sdp);
        s.peerName = message.name;
        s.control = message.control;
        this.arm(s, this.timeouts.negotiate, 'failed');
        this.deps.emit({
          type: 'offer', sessionId: s.id, sdp: message.sdp, iceServers: s.iceServers,
          control: message.control, name: message.name, platform: message.platform,
        });
        return;
      case 'answer':
        if (s.role !== 'host' || s.phase !== 'negotiating' || s.answered) return;
        if (!s.offerHash || message.offerHash !== s.offerHash) return;
        s.answered = true;
        this.deps.emit({ type: 'answer', sessionId: s.id, sdp: message.sdp });
        return;
      case 'candidate':
        if (s.phase === 'consent' || s.phase === 'requesting') return;
        this.deps.emit({ type: 'candidate', sessionId: s.id, candidate: message.candidate });
        return;
      case 'reject':
        if (s.role === 'controller' && s.phase !== 'connected') this.finish(s, message.reason, false);
        return;
      case 'bye':
        this.finish(s, 'closed', false);
        return;
    }
  }

  private async handleRequest(request: Extract<PeerMessage, { kind: 'request' }>): Promise<void> {
    const peerId = request.from;
    const target = { id: request.sessionId, peerId };
    if (this.current || this.connecting) {
      if (this.current?.id !== request.sessionId) this.post(target, { kind: 'reject', reason: 'busy' });
      return;
    }
    const access = this.deps.getUnattendedAccess(peerId);
    const deniedAt = this.deniedAt.get(peerId);
    if (!access && deniedAt && Date.now() - deniedAt < this.timeouts.denyCooldown) {
      this.post(target, { kind: 'reject', reason: 'denied' });
      return;
    }

    const session: HostSession = {
      role: 'host', id: request.sessionId, peerId, peerName: request.name, phase: 'consent',
      control: false, unattended: access !== null, offerHash: null, answered: false,
      abort: new AbortController(),
    };
    this.current = session;

    let consent: Consent;
    if (access) {
      consent = access;
    } else {
      session.timer = setTimeout(() => {
        this.post(session, { kind: 'reject', reason: 'timeout' });
        this.rememberDenial(peerId);
        this.finish(session, 'timeout', false);
      }, this.timeouts.consent);
      consent = await this.deps
        .askConsent({ id: peerId, name: request.name }, session.abort.signal)
        .catch((): Consent => 'deny');
      if (this.current !== session) return;
      clearTimeout(session.timer);
    }

    if (consent === 'deny') {
      this.rememberDenial(peerId);
      this.post(session, { kind: 'reject', reason: 'denied' });
      this.finish(session, 'denied', false);
      return;
    }

    const iceServers = await this.deps.getIceServers().catch(() => null);
    if (this.current !== session) return;
    if (!iceServers) {
      this.finish(session, 'offline', true);
      return;
    }
    session.control = consent === 'control';
    session.phase = 'negotiating';
    this.arm(session, this.timeouts.negotiate, 'failed');
    this.deps.emit({
      type: 'host-start', sessionId: session.id, iceServers, control: session.control,
    });
  }

  private rememberDenial(peerId: string): void {
    if (this.deniedAt.size > 200) this.deniedAt.clear();
    this.deniedAt.set(peerId, Date.now());
  }

  private arm(session: Session, ms: number, reason: EndReason): void {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => this.finish(session, reason, true), ms);
  }

  private post(target: { id: string; peerId: string }, body: Body): boolean {
    const { identity } = this.deps;
    const message = {
      ...body, sessionId: target.id, from: identity.deviceId, to: target.peerId,
    } as PeerMessage;
    return this.deps.send(target.peerId, sealMessage(identity, message));
  }

  private finish(session: Session, reason: EndReason, notify: boolean): void {
    if (this.current !== session) return;
    clearTimeout(session.timer);
    this.current = null;
    if (session.role === 'host') session.abort.abort();
    if (notify) this.post(session, { kind: 'bye' });
    this.deps.emit({ type: 'ended', sessionId: session.id, role: session.role, reason });
  }
}
