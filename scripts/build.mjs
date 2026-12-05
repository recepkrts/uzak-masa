import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { build } from 'esbuild';
import { parseServerUrl } from '../src/main/signaling.ts';

// package.json > defaultServerUrl: kullanıcı adres girmediyse kullanılır.
const { defaultServerUrl = '' } = JSON.parse(readFileSync('package.json', 'utf8'));
const serverUrl = defaultServerUrl && parseServerUrl(defaultServerUrl);
if (serverUrl === null) throw new Error(`Geçersiz defaultServerUrl: ${defaultServerUrl}`);

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist');
const common = { bundle: true, logLevel: 'warning', sourcemap: true };

await Promise.all([
  build({
    ...common, entryPoints: { main: 'src/main/main.ts', preload: 'src/main/preload.ts' },
    outdir: 'dist', outExtension: { '.js': '.cjs' }, format: 'cjs', platform: 'node',
    target: 'node22', define: { __DEFAULT_SERVER_URL__: JSON.stringify(serverUrl) },
    external: ['electron', 'koffi', 'bufferutil', 'utf-8-validate'],
  }),
  build({
    ...common, entryPoints: ['src/renderer/app.ts', 'src/renderer/indicator.ts'],
    outdir: 'dist', format: 'iife', platform: 'browser', target: 'chrome130',
  }),
]);
for (const file of ['index.html', 'indicator.html', 'style.css']) {
  cpSync(`src/renderer/${file}`, `dist/${file}`);
}
