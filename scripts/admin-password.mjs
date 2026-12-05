// Yönetim sayfası için rastgele bir parola üretir. Parolayı ekrana yazmaz.
// Parola: deploy/tunnel/yonetim-parolasi.txt (yalnızca bu kullanıcı okuyabilir)
// SHA-256 özeti: deploy/tunnel/.env. Sunucuya yalnızca özet verilir.
import { createHash, randomInt } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const envFile = new URL('../deploy/tunnel/.env', import.meta.url);
const passwordFile = new URL('../deploy/tunnel/yonetim-parolasi.txt', import.meta.url);
const exampleFile = new URL('../deploy/tunnel/.env.example', import.meta.url);

if (existsSync(passwordFile) && !process.argv.includes('--yenile')) {
  console.error('Parola zaten var. Değiştirmek için --yenile ekle.');
  process.exit(1);
}

// Karıştırılabilecek karakterler (i, l, o, 0, 1) yok. 20 karakter yaklaşık 99 bit eder.
const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
const password = Array.from({ length: 20 }, () => alphabet[randomInt(alphabet.length)])
  .join('').replace(/.{5}(?=.)/g, '$&-');
const hash = createHash('sha256').update(password).digest('hex');

const replace = (file, text) => {
  const temp = new URL(`${file.href}.tmp`);
  writeFileSync(temp, text, { mode: 0o600, flush: true });
  renameSync(temp, file);
};
// .env yoksa örnek dosyadan başlanır.
const lines = readFileSync(existsSync(envFile) ? envFile : exampleFile, 'utf8').split('\n')
  .filter((line) => !line.startsWith('ADMIN_PASSWORD_SHA256='));
while (lines.at(-1) === '') lines.pop();
replace(passwordFile, `${password}\n`);
replace(envFile, `${[...lines, `ADMIN_PASSWORD_SHA256=${hash}`].join('\n')}\n`);
console.log('Parola deploy/tunnel/yonetim-parolasi.txt dosyasına yazıldı.');
console.log('Uygulamak için: docker compose -f deploy/tunnel/docker-compose.yml up -d --build');
