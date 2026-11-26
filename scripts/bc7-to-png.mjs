// Decodes BC7 texture blocks into PNG files. Used by extract-art.py:
//   node scripts/bc7-to-png.mjs blocks.bin list.json outDir
// list.json: [{ name, width, height, offset }], each image a row-major run of 16-byte BC7 blocks in blocks.bin.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

const bits = (rows) => rows.trim().split(/\s+/).map((r) => [...r].map(Number));
// Which of two / three colour sets each of the 16 pixels uses, for each of the 64 shapes
export const SHAPES2 = bits(`
0011001100110011 0001000100010001 0111011101110111 0001001100110111 0000000100010011 0011011101111111 0001001101111111 0000000100110111
0000000000010011 0011011111111111 0000000101111111 0000000000010111 0001011111111111 0000000011111111 0000111111111111 0000000000001111
0000100011101111 0111000100000000 0000000010001110 0111001100010000 0011000100000000 0000100011001110 0000000010001100 0111001100110001
0011000100010000 0000100010001100 0110011001100110 0011011001101100 0001011111101000 0000111111110000 0111000110001110 0011100110011100
0101010101010101 0000111100001111 0101101001011010 0011001111001100 0011110000111100 0101010110101010 0110100101101001 0101101010100101
0111001111001110 0001001111001000 0011001001001100 0011101111011100 0110100110010110 0011110011000011 0110011010011001 0000011001100000
0100111001000000 0010011100100000 0000001001110010 0000010011100100 0110110010010011 0011011011001001 0110001110011100 0011100111000110
0110110011001001 0110001100111001 0111111010000001 0001100011100111 0000111100110011 0011001111110000 0010001011101110 0100010001110111`);
export const SHAPES3 = bits(`
0011001102212222 0001001122112221 0000200122112211 0222002200110111 0000000011221122 0011001100220022 0022002211111111 0011001122112211
0000000011112222 0000111111112222 0000111122222222 0012001200120012 0112011201120112 0122012201220122 0011011211221222 0011200122002220
0001001101121122 0111001120012200 0000112211221122 0022002200221111 0111011102220222 0001000122212221 0000001101220122 0000110022102210
0122012200110000 0012001211222222 0110122112210110 0000011012211221 0022110211020022 0110011020022222 0011012201220011 0000200022112221
0000000211221222 0222002200120011 0011001200220222 0120012001200120 0000111122220000 0120120120120120 0120201212010120 0011220011220011
0011112222000011 0101010122222222 0000000021212121 0022112200221122 0022001100220011 0220122102201221 0101222222220101 0000212121212121
0101010101012222 0222011102220111 0002111200021112 0000211221122112 0222011101110222 0002111211120002 0110011001102222 0000000021122112
0110011022222222 0022001100110022 0022112211220022 0000000000002112 0002000100020001 0222122202221222 0101222222222222 0111201122012220`);
// The pixel of each further set whose index has its top bit left out
const list = (s) => s.trim().split(/\s+/).map(Number);
export const ANCHOR2 = list(`15 15 15 15 15 15 15 15 15 15 15 15 15 15 15 15 15 2 8 2 2 8 8 15 2 8 2 2 8 8 2 2
15 15 6 8 2 8 15 15 2 8 2 2 2 15 15 6 6 2 6 8 15 15 2 2 15 15 15 15 15 2 2 15`);
export const ANCHOR3A = list(`3 3 15 15 8 3 15 15 8 8 6 6 6 5 3 3 3 3 8 15 3 3 6 10 5 8 8 6 8 5 15 15
8 15 3 5 6 10 8 15 15 3 15 5 15 15 15 15 3 15 5 5 5 8 5 10 5 10 8 13 15 12 3 3`);
export const ANCHOR3B = list(`15 8 8 3 15 15 3 8 15 15 15 15 15 15 15 8 15 8 15 3 15 8 15 8 3 15 6 10 15 15 10 8
15 3 15 10 10 8 9 10 6 15 8 15 3 6 6 8 15 3 15 15 15 15 15 15 15 15 15 15 3 15 15 8`);

// Per mode: sets, shape bits, rotation bits, index-select bits, colour bits, alpha bits, p-bits per endpoint, shared p-bits, index bits, second index bits
const MODES = [
  [3, 4, 0, 0, 4, 0, 1, 0, 3, 0], [2, 6, 0, 0, 6, 0, 0, 1, 3, 0], [3, 6, 0, 0, 5, 0, 0, 0, 2, 0], [2, 6, 0, 0, 7, 0, 1, 0, 2, 0],
  [1, 0, 2, 1, 5, 6, 0, 0, 2, 3], [1, 0, 2, 0, 7, 8, 0, 0, 2, 2], [1, 0, 0, 0, 7, 7, 1, 0, 4, 0], [2, 6, 0, 0, 5, 5, 1, 0, 2, 0],
];
const WEIGHTS = { 2: [0, 21, 43, 64], 3: [0, 9, 18, 27, 37, 46, 55, 64], 4: [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64] };

/** Decodes the 16-byte block at `at` into 16 RGBA pixels (row-major) in `out`. */
export function decodeBlock(src, at, out) {
  let pos = 0;
  const read = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++, pos++) v |= ((src[at + (pos >> 3)] >> (pos & 7)) & 1) << i;
    return v;
  };
  let mode = 0;
  while (mode < 8 && read(1) === 0) mode++;
  if (mode === 8) return out.fill(0, 0, 64);
  const [sets, shapeBits, rotBits, selBits, cBits, aBits, pBits, sharedBits, iBits, iBits2] = MODES[mode];
  const shape = read(shapeBits), rotation = read(rotBits), select = read(selBits);
  const ends = Array.from({ length: sets * 2 }, () => [0, 0, 0, 255]);
  for (let c = 0; c < 3; c++) for (const e of ends) e[c] = read(cBits);
  if (aBits) for (const e of ends) e[3] = read(aBits);
  let cWidth = cBits, aWidth = aBits;
  if (pBits || sharedBits) {
    const p = [];
    for (let i = 0; i < (pBits ? sets * 2 : sets); i++) p.push(read(1));
    ends.forEach((e, i) => {
      const b = p[pBits ? i : i >> 1];
      for (let c = 0; c < (aBits ? 4 : 3); c++) e[c] = (e[c] << 1) | b;
    });
    cWidth++;
    if (aBits) aWidth++;
  }
  const widen = (v, n) => { v <<= 8 - n; return v | (v >> n); };
  for (const e of ends) {
    for (let c = 0; c < 3; c++) e[c] = widen(e[c], cWidth);
    e[3] = aBits ? widen(e[3], aWidth) : 255;
  }
  const setOf = (i) => (sets === 1 ? 0 : sets === 2 ? SHAPES2[shape][i] : SHAPES3[shape][i]);
  const isAnchor = (i) => i === 0 || (sets === 2 && i === ANCHOR2[shape]) || (sets === 3 && (i === ANCHOR3A[shape] || i === ANCHOR3B[shape]));
  const first = [], second = [];
  for (let i = 0; i < 16; i++) first.push(read(iBits - (isAnchor(i) ? 1 : 0)));
  if (iBits2) for (let i = 0; i < 16; i++) second.push(read(iBits2 - (i === 0 ? 1 : 0)));
  const mix = (a, b, w) => ((64 - w) * a + w * b + 32) >> 6;
  for (let i = 0; i < 16; i++) {
    const s = setOf(i), a = ends[s * 2], b = ends[s * 2 + 1];
    let cw = WEIGHTS[iBits][first[i]], aw = cw;
    if (iBits2) {
      const w2 = WEIGHTS[iBits2][second[i]];
      if (select) cw = w2; else aw = w2;
    }
    const px = [mix(a[0], b[0], cw), mix(a[1], b[1], cw), mix(a[2], b[2], cw), mix(a[3], b[3], aw)];
    if (rotation) [px[3], px[rotation - 1]] = [px[rotation - 1], px[3]];
    out.set(px, i * 4);
  }
  return out;
}

function png(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) Buffer.from(rgba.buffer, y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 6], 8); // 8-bit RGBA
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

function main([blocksFile, listFile, outDir]) {
  const src = readFileSync(blocksFile);
  const images = JSON.parse(readFileSync(listFile, "utf8"));
  mkdirSync(outDir, { recursive: true });
  const block = new Uint8Array(64);
  for (const { name, width, height, offset } of images) {
    const rgba = new Uint8Array(width * height * 4);
    const across = width / 4;
    for (let by = 0; by < height / 4; by++) {
      for (let bx = 0; bx < across; bx++) {
        decodeBlock(src, offset + (by * across + bx) * 16, block);
        for (let y = 0; y < 4; y++) rgba.set(block.subarray(y * 16, y * 16 + 16), ((by * 4 + y) * width + bx * 4) * 4);
      }
    }
    writeFileSync(join(outDir, `${name}.png`), png(width, height, rgba));
  }
  console.log(`${images.length} images -> ${outDir}`);
}

if (process.argv.length === 5 && process.argv[1].endsWith("bc7-to-png.mjs")) main(process.argv.slice(2));
