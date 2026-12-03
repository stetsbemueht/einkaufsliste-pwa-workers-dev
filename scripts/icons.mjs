import { mkdir, writeFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';

// Reproducible PNG icons without fonts, image dependencies or external services.
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(name, data) {
  const type = Buffer.from(name);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
  return Buffer.concat([length, type, data, crc]);
}

function segmentDistance(x, y, ax, ay, bx, by) {
  const t = Math.max(
    0,
    Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)),
  );
  return Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay));
}

function png(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const lines = [
    [27, 33, 36, 33],
    [36, 33, 44, 64],
    [44, 64, 71, 64],
    [40, 44, 76, 44],
    [76, 44, 71, 58],
    [71, 58, 43, 58],
  ];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const colors = [0, 0, 0];
      for (let sy = 0; sy < 2; sy++)
        for (let sx = 0; sx < 2; sx++) {
          const nx = ((x + (sx + 0.5) / 2) / size) * 100;
          const ny = ((y + (sy + 0.5) / 2) / size) * 100;
          const white =
            lines.some(([ax, ay, bx, by]) => segmentDistance(nx, ny, ax, ay, bx, by) < 2.2) ||
            Math.hypot(nx - 47, ny - 73) < 3.1 ||
            Math.hypot(nx - 68, ny - 73) < 3.1;
          const rgb = white
            ? [255, 255, 255]
            : [7 + Math.round(10 * (1 - ny / 100)), 93 + Math.round(46 * (1 - ny / 100)), 255];
          for (let c = 0; c < 3; c++) colors[c] += rgb[c] / 4;
        }
      const offset = y * (size * 4 + 1) + 1 + x * 4;
      for (let c = 0; c < 3; c++) raw[offset + c] = Math.round(colors[c]);
      raw[offset + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

await mkdir('public/icons', { recursive: true });
for (const [size, filename] of [
  [192, 'icon-192.png'],
  [512, 'icon-512.png'],
  [180, 'apple-touch-icon.png'],
]) {
  await writeFile(`public/icons/${filename}`, png(size));
}
process.stdout.write('PWA-Icons (192, 512, Apple 180) erzeugt.\n');
