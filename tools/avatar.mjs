// Custom avatar: a lantern glow with a theta ring, drawn pixel by pixel
// and encoded as a PNG with only node:zlib. Usage: node tools/avatar.mjs out.png
import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";

const S = 512;
const px = new Uint8Array(S * S * 4);
for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const dx = (x - S / 2) / (S / 2), dy = (y - S / 2) / (S / 2);
    const r = Math.sqrt(dx * dx + dy * dy);
    // Deep navy sky, warm lantern core.
    let red = 10 + 30 * Math.max(0, 1 - r), green = 14 + 22 * Math.max(0, 1 - r), blue = 38 + 40 * Math.max(0, 1 - r);
    const glow = Math.exp(-r * r * 4.5);
    red += 235 * glow; green += 150 * glow; blue += 45 * glow;
    // Theta ring around the flame.
    const ring = Math.abs(r - 0.62);
    if (ring < 0.045) { red = 245; green = 190; blue = 80; }
    if (Math.abs(dy) < 0.035 && Math.abs(dx) < 0.62) { red = 245; green = 190; blue = 80; }
    const i = (y * S + x) * 4;
    px[i] = Math.min(255, red); px[i + 1] = Math.min(255, green); px[i + 2] = Math.min(255, blue); px[i + 3] = 255;
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4);
ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
const raw = Buffer.alloc(S * (S * 4 + 1));
for (let y = 0; y < S; y++) {
  raw[y * (S * 4 + 1)] = 0;
  Buffer.from(px.buffer, y * S * 4, S * 4).copy(raw, y * (S * 4 + 1) + 1);
}
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
]);
writeFileSync(process.argv[2] || "avatar.png", png);
console.log("avatar bytes", png.length);
