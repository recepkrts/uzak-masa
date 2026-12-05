import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeStorage } from 'electron';
import { z } from 'zod';
import { createIdentity, deviceIdFromPublicKey, type Identity } from '../shared/crypto.ts';
import { deviceIdSchema } from '../shared/protocol.ts';
import { MAX_RECENT, recentDeviceSchema } from './recent.ts';

export const trustedDeviceSchema = z.object({
  id: deviceIdSchema,
  label: z.string().trim().min(1).max(60),
  access: z.enum(['view', 'control']),
});

const settingsSchema = z.object({
  serverUrl: z.string().max(500).default(''),
  unattended: z.boolean().default(false),
  trusted: z.array(trustedDeviceSchema).max(20).default([]),
  // Yalnızca kısayol listesi: bozulursa uygulamanın açılmasını engellemesin.
  recent: z.array(recentDeviceSchema).max(MAX_RECENT).catch([]),
});
export type Settings = z.infer<typeof settingsSchema>;

const identitySchema = z.object({
  deviceId: deviceIdSchema, publicKey: z.string(), privateKey: z.string(),
});

function writeAtomic(path: string, data: string | Buffer): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, data, { mode: 0o600 });
  renameSync(temp, path);
}

/** Gizli anahtar Keychain / DPAPI ile şifrelenir; şifreleme yoksa diske yazılmaz. */
async function loadIdentity(path: string): Promise<Identity> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error('İşletim sisteminin güvenli anahtar deposu kullanılamıyor.');
  }
  const save = async (identity: Identity) =>
    writeAtomic(path, await safeStorage.encryptStringAsync(JSON.stringify(identity)));

  if (existsSync(path)) {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(readFileSync(path));
    const identity = identitySchema.parse(JSON.parse(result));
    if (deviceIdFromPublicKey(identity.publicKey) !== identity.deviceId) {
      throw new Error('Cihaz kimliği dosyası bozuk.');
    }
    if (shouldReEncrypt) await save(identity);
    return identity;
  }
  const identity = createIdentity();
  await save(identity);
  return identity;
}

export class Store {
  readonly identity: Identity;
  settings: Settings;
  private readonly settingsPath: string;

  private constructor(directory: string, identity: Identity) {
    this.identity = identity;
    this.settingsPath = join(directory, 'settings.json');
    this.settings = settingsSchema.parse(
      existsSync(this.settingsPath) ? JSON.parse(readFileSync(this.settingsPath, 'utf8')) : {},
    );
  }

  static async open(directory: string): Promise<Store> {
    mkdirSync(directory, { recursive: true });
    return new Store(directory, await loadIdentity(join(directory, 'identity.bin')));
  }

  update(patch: Partial<Settings>): void {
    const next = settingsSchema.parse({ ...this.settings, ...patch });
    writeAtomic(this.settingsPath, JSON.stringify(next, null, 2));
    this.settings = next;
  }
}
