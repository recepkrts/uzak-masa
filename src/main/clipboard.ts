/** Metin panosu eşitlemesi. Hangi oturumda çalışacağına SessionManager karar verir. */

export const MAX_CLIPBOARD_BYTES = 100_000;
export const CLIPBOARD_POLL_MS = 500;

export interface ClipboardBackend {
  /** Pano her değiştiğinde değişen değer. İçeriği okumaz. */
  sequence(): number | string | Promise<number | string>;
  readText(): Promise<string>;
  writeText(text: string): Promise<void>;
}

export type SkipReason = 'too-large';

export const fitsClipboard = (text: string) => Buffer.byteLength(text, 'utf8') <= MAX_CLIPBOARD_BYTES;

/** Satır sonlarını bu sistemin alışkanlığına çevirir. */
export function normalizeLineEndings(text: string, platform: NodeJS.Platform): string {
  const unix = text.replace(/\r\n?/g, '\n');
  return platform === 'win32' ? unix.replace(/\n/g, '\r\n') : unix;
}

export class ClipboardSync {
  private active = false;
  private seq: number | string | null = null;
  /** En son gönderilen ya da yazılan metin: kendi yazdığımızı geri göndermemek için */
  private last = '';
  /** Oturum başına artar; eski bir okuma yeni oturuma metin göndermesin. */
  private generation = 0;
  private polling = false;
  private readonly backend: ClipboardBackend;
  private readonly platform: NodeJS.Platform;
  private readonly send: (text: string) => void;
  private readonly skipped: (reason: SkipReason) => void;

  constructor(options: {
    backend: ClipboardBackend;
    platform: NodeJS.Platform;
    send(text: string): void;
    skipped?(reason: SkipReason): void;
  }) {
    this.backend = options.backend;
    this.platform = options.platform;
    this.send = options.send;
    this.skipped = options.skipped ?? (() => {});
  }

  get isActive(): boolean { return this.active; }

  /** Paylaşım başlamadan önce kopyalanan metin gönderilmez; yalnızca sonraki değişiklikler. */
  async start(): Promise<void> {
    if (this.active) return;
    const generation = ++this.generation;
    this.active = true;
    this.last = '';
    this.seq = null;
    const seq = await this.backend.sequence();
    if (generation === this.generation && this.seq === null) this.seq = seq;
  }

  stop(): void {
    this.generation++;
    this.active = false;
    this.last = '';
  }

  async poll(): Promise<void> {
    if (!this.active || this.polling || this.seq === null) return;
    const generation = this.generation;
    this.polling = true;
    try {
      const seq = await this.backend.sequence();
      if (generation !== this.generation || seq === this.seq) return;
      this.seq = seq;
      const text = await this.backend.readText();
      if (generation !== this.generation || !text || text === this.last) return;
      if (!fitsClipboard(text)) return this.skipped('too-large');
      this.last = text;
      this.send(text);
    } finally {
      this.polling = false;
    }
  }

  /** Karşıdan gelen metni yazar. Paylaşım kapalıysa veya metin geçersizse false döner. */
  async apply(text: string): Promise<boolean> {
    if (!this.active || typeof text !== 'string' || !text || !fitsClipboard(text)) return false;
    const generation = this.generation;
    const local = normalizeLineEndings(text, this.platform);
    // Yazmadan önce: aradaki bir okuma bu metni görürse geri göndermesin.
    this.last = local;
    await this.backend.writeText(local);
    if (generation !== this.generation) return false;
    this.seq = await this.backend.sequence();
    return true;
  }
}
