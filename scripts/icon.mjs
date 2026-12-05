// Uygulama simgesini (1024x1024 PNG) ek araç kullanmadan üretir.
import { mkdirSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';

const SIZE = 1024;
const box = (x, y, cx, cy, hw, hh, r) => {
  const dx = Math.abs(x - cx) - hw + r;
  const dy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
};
const shapes = [
  [[11, 110, 88], (x, y) => box(x, y, 512, 512, 412, 412, 185)],
  [[255, 255, 255], (x, y) => box(x, y, 512, 455, 270, 185, 36)],
  [[17, 35, 30], (x, y) => box(x, y, 512, 455, 238, 153, 14)],
  [[255, 255, 255], (x, y) => box(x, y, 512, 675, 34, 50, 4)],
  [[255, 255, 255], (x, y) => box(x, y, 512, 722, 125, 20, 20)],
  [[88, 199, 168], (x, y) => Math.abs(Math.hypot(x - 512, y - 455) - 78) - 13],
  [[88, 199, 168], (x, y) => Math.hypot(x - 512, y - 455) - 30],
];

const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let color = [0, 0, 0];
    let alpha = 0;
    for (const [fill, distance] of shapes) {
      const cover = Math.min(1, Math.max(0, 0.5 - distance(x + 0.5, y + 0.5)));
      if (!cover) continue;
      color = alpha ? color.map((c, i) => c + (fill[i] - c) * cover) : fill;
      alpha = Math.max(alpha, cover);
    }
    raw.set([...color.map(Math.round), Math.round(alpha * 255)], y * (SIZE * 4 + 1) + 1 + x * 4);
  }
}

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
};
const header = Buffer.alloc(13);
header.writeUInt32BE(SIZE, 0);
header.writeUInt32BE(SIZE, 4);
header.set([8, 6, 0, 0, 0], 8);

mkdirSync('build', { recursive: true });
writeFileSync('build/icon.png', Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
]));
