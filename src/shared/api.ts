import type { Candidate, InputEvent, Platform } from './protocol.ts';
import type { SignalingStatus } from '../main/signaling.ts';
import type { RecentDevice } from '../main/recent.ts';
import type { SessionEvent } from '../main/session.ts';

export type Access = 'view' | 'control';
export interface TrustedDevice { id: string; label: string; access: Access }

export interface AppState {
  deviceId: string;
  platform: Platform;
  serverUrl: string;
  status: SignalingStatus;
  unattended: boolean;
  trusted: TrustedDevice[];
  /** En son bağlanılan en üstte. online: null ise durum bilinmiyor. */
  recent: Array<RecentDevice & { online: boolean | null }>;
  /** Cihaz kontrol edilirken ayarlar değiştirilemez. */
  locked: boolean;
  /** Yalnızca macOS; diğer sistemlerde null. */
  permissions: { screen: boolean; accessibility: boolean } | null;
}

export interface DesktopApi {
  getState(): Promise<AppState>;
  setServerUrl(url: string): Promise<void>;
  setUnattended(enabled: boolean): Promise<void>;
  addTrusted(device: TrustedDevice): Promise<void>;
  removeTrusted(id: string): Promise<void>;
  renameRecent(id: string, label: string): Promise<void>;
  removeRecent(id: string): Promise<void>;
  openPermission(kind: 'screen' | 'accessibility'): Promise<void>;
  connect(deviceId: string): Promise<string>;
  end(sessionId?: string): Promise<void>;
  submitOffer(sessionId: string, sdp: string): Promise<void>;
  submitAnswer(sessionId: string, sdp: string): Promise<void>;
  submitCandidate(sessionId: string, candidate: Candidate): Promise<void>;
  connected(sessionId: string): Promise<void>;
  captureFailed(sessionId: string): Promise<void>;
  input(sessionId: string, event: InputEvent): void;
  /** Karşı cihazdan gelen metni bu bilgisayarın panosuna yazar. */
  clipboardIn(sessionId: string, text: string): void;
  /** Bu oturumda pano paylaşımını açar/kapatır. Karşı tarafın tercihi de ayrıca bildirilir. */
  setClipboard(sessionId: string, side: 'local' | 'remote', enabled: boolean): Promise<void>;
  onClipboard(callback: (sessionId: string, text: string) => void): void;
  onClipboardNotice(callback: (text: string) => void): void;
  onState(callback: (state: AppState) => void): void;
  onSession(callback: (event: SessionEvent) => void): void;
}
