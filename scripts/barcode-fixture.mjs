import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// A generated camera fixture, not a remote product image. The digits encode a
// valid EAN-13. Chromium loops the single YUV420 frame as a fake camera stream.
const code = '4006381333931';
const left = [
  '0001101',
  '0011001',
  '0010011',
  '0111101',
  '0100011',
  '0110001',
  '0101111',
  '0111011',
  '0110111',
  '0001011',
];
const even = [
  '0100111',
  '0110011',
  '0011011',
  '0100001',
  '0011101',
  '0111001',
  '0000101',
  '0010001',
  '0001001',
  '0010111',
];
const right = left.map((bits) => bits.replace(/[01]/g, (bit) => (bit === '0' ? '1' : '0')));
const parity = [
  'LLLLLL',
  'LLGLGG',
  'LLGGLG',
  'LLGGGL',
  'LGLLGG',
  'LGGLLG',
  'LGGGLL',
  'LGLGLG',
  'LGLGGL',
  'LGGLGL',
];
let bits = '101';
for (let index = 1; index <= 6; index++)
  bits += (parity[Number(code[0])][index - 1] === 'L' ? left : even)[Number(code[index])];
bits += '01010';
for (let index = 7; index < 13; index++) bits += right[Number(code[index])];
bits += '101';

const width = 640;
const height = 480;
const scale = 4;
const xStart = Math.floor((width - bits.length * scale) / 2);
const luminance = Buffer.alloc(width * height, 235);
for (let y = 125; y < 355; y++) {
  for (let index = 0; index < bits.length; index++) {
    if (bits[index] !== '1') continue;
    for (let x = 0; x < scale; x++) luminance[y * width + xStart + index * scale + x] = 16;
  }
}
const chroma = Buffer.alloc((width * height) / 2, 128);
const target = resolve(process.argv[2] ?? 'tests/fixtures/barcode.y4m');
mkdirSync(dirname(target), { recursive: true });
const fixture = Buffer.concat([
  Buffer.from(`YUV4MPEG2 W${width} H${height} F30:1 Ip A1:1 C420jpeg\nFRAME\n`),
  luminance,
  chroma,
]);
// Playwright evaluates its configuration in the main and worker processes. Keep
// an unchanged fixture intact while Chromium may already be reading from it.
if (!existsSync(target) || !readFileSync(target).equals(fixture)) writeFileSync(target, fixture);
