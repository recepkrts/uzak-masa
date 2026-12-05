// Kullanım: node scripts/package.mjs mac-arm64 | mac-x64 | win-x64
import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { Arch, Platform, build } from 'electron-builder';
import { hasSigningIdentity, signApp } from './signing.mjs';

const TARGETS = {
  'mac-arm64': { os: 'darwin', cpu: 'arm64', platform: Platform.MAC, format: 'dmg' },
  'mac-x64': { os: 'darwin', cpu: 'x64', platform: Platform.MAC, format: 'dmg' },
  'win-x64': { os: 'win32', cpu: 'x64', platform: Platform.WINDOWS, format: 'nsis' },
};
const name = process.argv[2];
const target = Object.hasOwn(TARGETS, name ?? '') ? TARGETS[name] : null;
if (!target) {
  console.error(`Hedef seç: ${Object.keys(TARGETS).join(', ')}`);
  process.exit(1);
}

const root = resolve(import.meta.dirname, '..');
// Ad-hoc imza her sürümde değişir ve macOS izinleri kaybolur; bu yüzden zorunlu.
if (target.os === 'darwin' && !hasSigningIdentity()) {
  console.error('Mac paketi için kalıcı imza gerekli. Önce: node scripts/signing.mjs olustur');
  process.exit(1);
}
process.chdir(root);
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const stage = join(root, 'release', `stage-${name}`);
const node = (script) => execFileSync(process.execPath, [script], { stdio: 'inherit' });

node('scripts/build.mjs');
node('scripts/icon.mjs');

// koffi'nin yerel dosyası işletim sistemine özeldir. Her hedef için kilit dosyasından,
// bütünlüğü doğrulanarak ayrı kurulur; bu bilgisayarın node_modules klasörü kullanılmaz.
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync('package.json', join(stage, 'package.json'));
cpSync('package-lock.json', join(stage, 'package-lock.json'));
cpSync('dist', join(stage, 'dist'), { recursive: true, filter: (f) => !f.endsWith('.map') });
const npmArgs = [
  'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund',
  `--os=${target.os}`, `--cpu=${target.cpu}`,
];
if (process.platform === 'win32') {
  execFileSync('npm.cmd', npmArgs, { cwd: stage, stdio: 'inherit', shell: true });
} else {
  execFileSync('npm', npmArgs, { cwd: stage, stdio: 'inherit' });
}
const nativePackage = `koffi-${target.os}-${target.cpu}`;
const native = join(
  stage, 'node_modules', '@koromix', nativePackage,
  `${target.os}_${target.cpu}`, 'koffi.node',
);
if (!existsSync(native)) throw new Error(`koffi dosyası eksik: ${native}`);

// Paketlenen uygulamanın yalnızca çalışma zamanında gereken bağımlılığı koffi'dir.
const { name: id, productName, version, main } = pkg;
writeFileSync(join(stage, 'package.json'), JSON.stringify({
  name: id, productName, version, main, description: 'Kişisel uzak masaüstü',
  author: 'Uzak Masa', type: 'module', dependencies: { koffi: pkg.dependencies.koffi },
}, null, 2));
for (const extra of ['ws', 'zod']) rmSync(join(stage, 'node_modules', extra), { recursive: true, force: true });
rmSync(join(stage, 'package-lock.json'));

await build({
  projectDir: root,
  publish: 'never',
  targets: target.platform.createTarget(target.format, Arch[target.cpu]),
  config: {
    appId: 'app.uzakmasa.desktop',
    productName,
    electronVersion: pkg.devDependencies.electron,
    directories: { app: stage, output: join(root, 'release', name), buildResources: join(root, 'build') },
    files: [
      'dist/**', 'package.json',
      'node_modules/koffi/{package.json,LICENSE.txt,*.js,*.cjs}',
      'node_modules/koffi/src/**/*.{js,cjs}',
      'node_modules/@koromix/**',
      `!node_modules/@koromix/!(${nativePackage})/**`,
      '!node_modules/koffi/cnoke.cjs',
    ],
    asar: true,
    asarUnpack: ['**/*.node'],
    npmRebuild: false,
    // Pakette yalnızca hedef sistemin koffi dosyası bulunmalı.
    afterPack: ({ appOutDir }) => {
      const found = readdirSync(appOutDir, { recursive: true })
        .map(String).filter((file) => file.endsWith('.node'));
      if (found.length !== 1 || !found[0].includes(nativePackage)) {
        throw new Error(`Beklenmeyen yerel dosyalar: ${found.join(', ') || 'yok'}`);
      }
    },
    // electron-builder'ın ad-hoc imzasından sonra, DMG oluşturulmadan önce kalıcı sertifikayla imzalanır.
    afterSign: ({ appOutDir, packager, electronPlatformName }) => {
      if (electronPlatformName !== 'darwin') return;
      signApp(join(appOutDir, `${packager.appInfo.productFilename}.app`));
    },
    artifactName: 'Uzak-Masa-${version}-${os}-${arch}.${ext}',
    // İzin verilmiş uygulama, başka programlarca Node yorumlayıcısı gibi kullanılamasın.
    electronFuses: {
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
      resetAdHocDarwinSignature: target.os === 'darwin',
    },
    mac: {
      icon: 'icon.png', category: 'public.app-category.utilities',
      // Önce ad-hoc imzalanır, afterSign kalıcı sertifikayla yeniden imzalar (scripts/signing.mjs).
      // Apple sertifikası olmadığı için Hardened Runtime ve notarization kapalı.
      identity: '-', hardenedRuntime: false, gatekeeperAssess: false, notarize: false,
    },
    dmg: { title: '${productName} ${version}', sign: false },
    win: { icon: 'icon.png' },
    nsis: {
      oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true,
      installerLanguages: ['tr_TR'], language: '1055', deleteAppDataOnUninstall: false,
    },
  },
});
