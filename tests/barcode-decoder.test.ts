import { beforeAll, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { normalizeDecodedBarcode, type BarcodeFormat } from '../src/shared/product';
beforeAll(async () => {
  const bytes = await readFile(
    new URL('../node_modules/zxing-wasm/dist/reader/zxing_reader.wasm', import.meta.url),
  );
  await prepareZXingModule({
    overrides: { wasmBinary: new Uint8Array(bytes).buffer },
    fireImmediately: true,
  });
});

// Independent pixel fixtures exercise the actual decoder, not just checksum validation.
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
const right = left.map((bits) => bits.replace(/[01]/gu, (bit) => (bit === '0' ? '1' : '0')));
function bitmap(bits: string) {
  const width = 640,
    height = 240,
    scale = 4,
    start = Math.floor((width - bits.length * scale) / 2);
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 30; y < 210; y++)
    for (let i = 0; i < bits.length; i++)
      if (bits[i] === '1')
        for (let x = 0; x < scale; x++) {
          const offset = (y * width + start + i * scale + x) * 4;
          pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = 0;
        }
  return { data: pixels, width, height, colorSpace: 'srgb' } as ImageData;
}
function ean13(code: string) {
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
  ][Number(code[0])];
  return (
    '101' +
    [...code.slice(1, 7)]
      .map((digit, index) => (parity[index] === 'L' ? left : even)[Number(digit)])
      .join('') +
    '01010' +
    [...code.slice(7)].map((digit) => right[Number(digit)]).join('') +
    '101'
  );
}
describe('echte ZXing-Bilddekodierung aller Produktformate', () => {
  const upce =
    '101' +
    [...'123455']
      .map((digit, index) => ('GLGLLG'[index] === 'L' ? left : even)[Number(digit)])
      .join('') +
    '010101';
  const ean8 =
    '101' +
    [...'9638'].map((digit) => left[Number(digit)]).join('') +
    '01010' +
    [...'5074'].map((digit) => right[Number(digit)]).join('') +
    '101';
  it.each([
    ['4006381333931', 'EAN13', ean13('4006381333931')],
    ['96385074', 'EAN8', ean8],
    ['036000291452', 'UPCA', ean13('0036000291452')],
    ['01234558', 'UPCE', upce],
  ] as const)('liest %s aus Pixeln', async (code, format, bits) => {
    const results = await readBarcodes(bitmap(bits), { formats: [format], tryHarder: false });
    const mapping: Record<string, BarcodeFormat> = {
      EAN13: 'EAN_13',
      EAN8: 'EAN_8',
      UPCA: 'UPC_A',
      UPCE: 'UPC_E',
    };
    expect(results[0]?.format).toBe(format);
    expect(results[0]?.isValid).toBe(true);
    expect(normalizeDecodedBarcode(results[0].text, mapping[format]).displayCode).toBe(code);
  });
});
