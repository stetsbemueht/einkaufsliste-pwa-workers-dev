import { readFile } from 'node:fs/promises';
import { prepareZXingModule } from 'zxing-wasm/reader';

export async function prepareQrDecoder() {
  const bytes = await readFile(
    new URL('../../node_modules/zxing-wasm/dist/reader/zxing_reader.wasm', import.meta.url),
  );
  await prepareZXingModule({
    overrides: { wasmBinary: new Uint8Array(bytes).buffer },
    fireImmediately: true,
  });
}

/** Rasterize the actual rendered QR foreground without obtaining its payload or
 * matrix from the encoder. Each SVG run is one module high; retain the quiet zone. */
export function pixelsFromQrSvg(markup: string): ImageData {
  const viewBox = markup.match(/<svg\b[^>]*viewBox="0 0 (\d+) (\d+)"/u);
  const foreground = [...markup.matchAll(/<path\b[^>]*>/gu)]
    .map(([path]) => path)
    .find((path) => /fill="#000000"/u.test(path));
  const path = foreground?.match(/\bd="([^"]+)"/u)?.[1];
  if (!viewBox || !path) throw new Error('Gerenderte QR-Matrix fehlt.');
  const scale = 6;
  const width = Number(viewBox[1]) * scale;
  const height = Number(viewBox[2]) * scale;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const segments = [...path.matchAll(/M(\d+)[ ,]+(\d+)\s*h(\d+)v1H(\d+)z/gu)];
  if (!segments.length || segments.map(([segment]) => segment).join('') !== path)
    throw new Error('Unbekanntes SVG-Pfadformat der QR-Matrix.');
  for (const [, startX, startY, length, closeX] of segments) {
    if (startX !== closeX) throw new Error('Ungültige QR-Zeile.');
    for (let y = Number(startY) * scale; y < (Number(startY) + 1) * scale; y++) {
      for (let x = Number(startX) * scale; x < (Number(startX) + Number(length)) * scale; x++) {
        const offset = (y * width + x) * 4;
        data[offset] = data[offset + 1] = data[offset + 2] = 0;
      }
    }
  }
  return { data, width, height, colorSpace: 'srgb' } as ImageData;
}
