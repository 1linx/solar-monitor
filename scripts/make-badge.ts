/**
 * Draw the notification badge: the app's sun, white on transparent, 96×96 PNG.
 * Android draws the status-bar icon from the badge's transparency alone (colour is ignored), so an
 * opaque icon shows as a solid square. Same geometry as static/icons/icon.svg, scaled to fill the badge.
 *
 *   npx tsx scripts/make-badge.ts   → static/icons/badge-96.png
 */
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const SIZE = 96;
const C = SIZE / 2;
const S = 40 / 158; // icon.svg rays end 158 px from the centre; make them end 40 px out here (a little margin)
const R = 84 * S; // sun disc
const RAY_IN = 118 * S;
const RAY_OUT = 158 * S;
const HALF_W = Math.max(3.6, (26 * S) / 2) + 0.4; // a touch bolder than scaled, for 24 dp

const rays = Array.from({ length: 8 }, (_, i) => {
  const a = (i * Math.PI) / 4;
  return [C + RAY_IN * Math.cos(a), C + RAY_IN * Math.sin(a), C + RAY_OUT * Math.cos(a), C + RAY_OUT * Math.sin(a)] as const;
});
function distToSeg(px: number, py: number, [x1, y1, x2, y2]: readonly [number, number, number, number]) {
  const dx = x2 - x1, dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}
const inside = (x: number, y: number) => Math.hypot(x - C, y - C) <= R || rays.some((r) => distToSeg(x, y, r) <= HALF_W);

// RGBA rows, each prefixed with filter byte 0. 4×4 supersampling for smooth edges.
const N = 4;
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0;
  for (let x = 0; x < SIZE; x++) {
    let hit = 0;
    for (let sy = 0; sy < N; sy++) for (let sx = 0; sx < N; sx++) if (inside(x + (sx + 0.5) / N, y + (sy + 0.5) / N)) hit++;
    const o = y * (SIZE * 4 + 1) + 1 + x * 4;
    raw[o] = raw[o + 1] = raw[o + 2] = 255;
    raw[o + 3] = Math.round((255 * hit) / (N * N));
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b: Buffer) => {
  let c = 0xffffffff;
  for (const v of b) c = crcTable[(c ^ v) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
writeFileSync('static/icons/badge-96.png', png);
console.log(`static/icons/badge-96.png: ${png.length} bytes`);
