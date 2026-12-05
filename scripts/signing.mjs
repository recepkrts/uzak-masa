// Mac paketleri için kalıcı imza. Sertifika her sürümde aynı kaldığı için macOS,
// güncellemeden sonra Ekran Kaydı ve Erişilebilirlik izinlerini korur.
// Anahtar, oturum açma anahtar zincirinde değil, ayrı bir anahtar zincirinde durur:
//   ~/.uzak-masa-imza/imza.keychain-db  (parolası: ~/.uzak-masa-imza/parola)
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SIGNING_NAME = 'Uzak Masa Imza';
const dir = join(homedir(), '.uzak-masa-imza');
const keychain = join(dir, 'imza.keychain-db');
const passwordFile = join(dir, 'parola');

const run = (cmd, args, options = {}) => execFileSync(cmd, args, { encoding: 'utf8', ...options });
const security = (...args) => run('/usr/bin/security', args);

export const hasSigningIdentity = () => existsSync(keychain) && existsSync(passwordFile);

/** Anahtar zincirini açar, işi yapar, sonra yeniden kilitler. */
export function withSigningKeychain(work) {
  if (!hasSigningIdentity()) {
    throw new Error('Kalıcı imza yok. Önce şunu çalıştır: node scripts/signing.mjs olustur');
  }
  security('unlock-keychain', '-p', readFileSync(passwordFile, 'utf8').trim(), keychain);
  try {
    return work(keychain);
  } finally {
    security('lock-keychain', keychain);
  }
}

/** Paketlenmiş .app'i kalıcı sertifikayla yeniden imzalar ve doğrular. */
export function signApp(appPath) {
  withSigningKeychain((kc) => {
    // Hardened Runtime kapalı: ad-hoc imzadaki davranışla aynı.
    run('/usr/bin/codesign', ['--force', '--deep', '--sign', SIGNING_NAME, '--keychain', kc, appPath],
      { stdio: 'inherit' });
  });
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath]);
  const requirement = run('/usr/bin/codesign', ['-d', '-r-', appPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  if (!/certificate leaf = H"[0-9a-f]{40}"/.test(requirement)) {
    throw new Error(`İmza kalıcı sertifikaya bağlı değil:\n${requirement}`);
  }
}

function create() {
  if (existsSync(keychain)) {
    console.error(`Kalıcı imza zaten var: ${keychain}`);
    process.exit(1);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const password = randomBytes(24).toString('hex');
  writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 });

  const work = mkdtempSync(join(tmpdir(), 'uzak-masa-imza-'));
  try {
    const key = join(work, 'key.pem');
    const cert = join(work, 'cert.pem');
    run('openssl', [
      'req', '-x509', '-newkey', 'rsa:3072', '-sha256', '-days', '3650', '-nodes',
      '-keyout', key, '-out', cert, '-subj', `/CN=${SIGNING_NAME}`,
      '-addext', 'basicConstraints=critical,CA:false',
      '-addext', 'keyUsage=critical,digitalSignature',
      '-addext', 'extendedKeyUsage=critical,codeSigning',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    security('create-keychain', '-p', password, keychain);
    // Kendiliğinden kilitlenmeyi kapatır; her imzadan sonra betik kendisi kilitler.
    security('set-keychain-settings', keychain);
    security('unlock-keychain', '-p', password, keychain);
    security('import', key, '-k', keychain, '-T', '/usr/bin/codesign');
    security('import', cert, '-k', keychain);
    security('set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', password, keychain);
    security('lock-keychain', keychain);
    // Özel anahtarın düz kopyası kalmaz; yalnızca anahtar zincirinde durur.
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(`Kalıcı imza oluşturuldu: ${keychain}`);
  console.log('Bu klasörü yedekle. Kaybolursa macOS izinleri bir kez daha verilmelidir.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'olustur') create();
  else {
    console.log(hasSigningIdentity() ? `Kalıcı imza hazır: ${keychain}` : 'Kalıcı imza yok.');
    if (hasSigningIdentity()) withSigningKeychain((kc) => console.log(security('find-identity', '-p', 'codesigning', kc)));
  }
}
