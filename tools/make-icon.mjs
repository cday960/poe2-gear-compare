// Writes app/build/icon.png (256x256 gold diamond, same look as the tray icon).
// Run once: node tools/make-icon.mjs. No image libraries needed.
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const S = 256, c = (S - 1) / 2;
const raw = Buffer.alloc(S * (S * 4 + 1));
for (let y = 0; y < S; y++) {
  raw[y * (S * 4 + 1)] = 0; // filter: none
  for (let x = 0; x < S; x++) {
    const d = Math.abs(x - c) + Math.abs(y - c);
    const i = y * (S * 4 + 1) + 1 + x * 4;
    const a = Math.max(0, Math.min(1, 120 - d)); // 1px anti-aliased outer edge
    if (a <= 0) continue;
    const edge = d > 96;
    raw[i] = edge ? 170 : 215;     // R
    raw[i + 1] = edge ? 120 : 170; // G
    raw[i + 2] = edge ? 40 : 70;   // B
    raw[i + 3] = Math.round(a * 255);
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const cr = Buffer.alloc(4); cr.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, cr]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4);
ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
]);
writeFileSync(new URL("../app/build/icon.png", import.meta.url), png);
console.log("wrote app/build/icon.png");
