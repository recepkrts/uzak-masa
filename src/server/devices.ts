import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { deviceIdSchema } from '../shared/protocol.ts';

export const MAX_DEVICES = 50;
export const deviceNameSchema = z.string().trim().max(40);

const fileSchema = z.object({
  version: z.literal(1),
  devices: z.array(z.object({ id: deviceIdSchema, name: deviceNameSchema })).max(MAX_DEVICES),
});

/**
 * İzinli cihazların kalıcı listesi. `initial` yalnızca dosya hiç yokken kullanılır.
 * Bozuk dosyada hata verir: ilk listeye dönmek, kaldırılmış izinleri geri getirirdi.
 */
export class DeviceStore {
  private devices = new Map<string, string>();
  private readonly file: string;

  constructor(file: string, initial: readonly string[]) {
    this.file = file;
    let text: string | null = null;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (text === null) {
      mkdirSync(dirname(file), { recursive: true });
      this.save(new Map(initial.map((id) => [id, ''])));
    } else {
      this.devices = new Map(fileSchema.parse(JSON.parse(text)).devices.map((d) => [d.id, d.name]));
    }
  }

  has(id: string): boolean { return this.devices.has(id); }

  list(): Array<{ id: string; name: string }> {
    return [...this.devices].map(([id, name]) => ({ id, name }));
  }

  /** Cihazı ekler ya da adını değiştirir. Liste doluysa false döner. */
  set(id: string, name: string): boolean {
    if (!this.devices.has(id) && this.devices.size >= MAX_DEVICES) return false;
    this.save(new Map(this.devices).set(id, name));
    return true;
  }

  delete(id: string): boolean {
    const next = new Map(this.devices);
    if (!next.delete(id)) return false;
    this.save(next);
    return true;
  }

  /** Önce diske yazar; yazılamazsa bellekteki liste değişmez. */
  private save(next: Map<string, string>): void {
    const data = fileSchema.parse({
      version: 1, devices: [...next].map(([id, name]) => ({ id, name })),
    });
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flush: true });
    renameSync(temp, this.file);
    this.devices = next;
  }
}
