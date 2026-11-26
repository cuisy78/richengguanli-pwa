// 生成 PWA 图标（纯 Node，无依赖）：node dev/make-icons.mjs
// 图案：深色底上三条"任务行"——满格、部分完成（带橙色进度边）、少量完成。
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'frontend', 'icons');
mkdirSync(OUT, { recursive: true });

const BG = [13, 13, 13], LIGHT = [241, 240, 235], TRACK = [43, 43, 42], SIG = [255, 79, 0];

// 以 0–1 坐标描述图形；inset 为内容区相对边长的留白（maskable 需要更大留白）
function shapes(inset) {
  const x0 = inset, w = 1 - inset * 2;
  const h = w * 0.2, gap = w * 0.1, y0 = 0.5 - (h * 3 + gap * 2) / 2;
  const rows = [1, 0.62, 0.28];
  const out = [];
  rows.forEach((f, i) => {
    const y = y0 + i * (h + gap);
    out.push([x0, y, w, h, TRACK]);
    out.push([x0, y, w * f, h, LIGHT]);
    if (f < 1) out.push([x0 + w * f - w * 0.03, y, w * 0.03, h, SIG]);
  });
  return out;
}

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
}

function png(size, inset) {
  const px = Buffer.alloc(size * size * 3);
  for (let i = 0; i < size * size; i++) BG.forEach((v, k) => { px[i * 3 + k] = v; });
  for (const [x, y, w, h, col] of shapes(inset)) {
    const xa = Math.round(x * size), ya = Math.round(y * size), xb = Math.round((x + w) * size), yb = Math.round((y + h) * size);
    for (let yy = ya; yy < yb; yy++) for (let xx = xa; xx < xb; xx++) col.forEach((v, k) => { px[(yy * size + xx) * 3 + k] = v; });
  }
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) { raw[y * (size * 3 + 1)] = 0; px.copy(raw, y * (size * 3 + 1) + 1, y * size * 3, (y + 1) * size * 3); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function svg(inset) {
  const hex = (c) => '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
  const r = shapes(inset).map(([x, y, w, h, c]) => `<rect x="${(x * 64).toFixed(2)}" y="${(y * 64).toFixed(2)}" width="${(w * 64).toFixed(2)}" height="${(h * 64).toFixed(2)}" fill="${hex(c)}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="${hex(BG)}"/>${r}</svg>\n`;
}

writeFileSync(path.join(OUT, 'icon-192.png'), png(192, 0.18));
writeFileSync(path.join(OUT, 'icon-512.png'), png(512, 0.18));
writeFileSync(path.join(OUT, 'maskable-512.png'), png(512, 0.26));
writeFileSync(path.join(OUT, 'apple-touch-icon.png'), png(180, 0.18));
writeFileSync(path.join(OUT, 'favicon.svg'), svg(0.16));
console.log('icons written to', OUT);
