import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { get } from 'node:https';
import { chromium, expect } from '@playwright/test';

// This public example is usable only inside the disposable local demo server.
const demoCode = 'DEMO_KEIN_ECHTER_ZUGANG_'.padEnd(43, '0');
const origin = 'https://einkaufsliste.example.invalid:8790';
const output = resolve('docs/screenshots');
const fixture = resolve('.wrangler/demo-camera.y4m');
const barcode = '04006381333931';
let server;
let browser;

function run(file, args) {
  execFileSync(process.execPath, [file, ...args], { stdio: 'inherit', windowsHide: true });
}
async function ready() {
  for (let attempt = 0; attempt < 160; attempt++) {
    const available = await new Promise((done) => {
      // Only the loopback readiness probe accepts Wrangler's local TLS certificate.
      const request = get('https://localhost:8790', { rejectUnauthorized: false }, (response) => {
        response.resume();
        done(response.statusCode === 200);
      });
      request.on('error', () => done(false));
      request.setTimeout(500, () => request.destroy());
    });
    if (available) return;
    if (server.exitCode !== null) throw new Error('Demo server stopped before startup');
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error('Local demo server did not start');
}

try {
  await mkdir(output, { recursive: true });
  await mkdir('.wrangler', { recursive: true });
  // Never reuse an already listening server, even if it happens to answer HTTP.
  const { createServer } = await import('node:net');
  await new Promise((done, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(8790, 'localhost', () => probe.close(done));
  });
  run(resolve('node_modules/vite/bin/vite.js'), ['build']);
  run('scripts/barcode-fixture.mjs', [fixture]);
  const source = await readFile(fixture);
  const headerEnd = source.indexOf(10) + 1;
  const frame = source.subarray(headerEnd);
  // An incomplete code keeps the camera view visible before the decodable frames.
  const previewFrame = Buffer.from(frame);
  for (let row = 0; row < 480; row++)
    previewFrame.fill(235, 6 + row * 640 + 285, 6 + row * 640 + 355);
  await writeFile(
    fixture,
    Buffer.concat([
      source.subarray(0, headerEnd),
      ...Array(90).fill(previewFrame),
      ...Array(180).fill(frame),
    ]),
  );
  const environment = {
    ...process.env,
    E2E_SHARED_ACCESS_TOKEN: demoCode,
    XDG_CONFIG_HOME: resolve('.wrangler/demo-config'),
  };
  server = spawn(process.execPath, ['scripts/e2e-server.mjs', '--demo', '--skip-build'], {
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  server.stdout.resume();
  server.stderr.resume();
  await ready();
  browser = await chromium.launch({
    args: [
      '--no-proxy-server',
      '--host-resolver-rules=MAP einkaufsliste.example.invalid 127.0.0.1',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-video-capture=${fixture}`,
    ],
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
    ignoreHTTPSErrors: true,
    colorScheme: 'light',
  });
  // Demo requests must never reach real product providers or a production host.
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const api = (path, body) =>
    page.evaluate(
      async ({ path, body }) => {
        const response = await fetch(path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (!response.ok) throw new Error(`Demo API failed: ${response.status}`);
        return response.json();
      },
      { path, body },
    );
  await page.goto(`${origin}/#access=${demoCode}`);
  await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
  const initial = await api('/api/sync');
  const generation = initial.generation;
  const operations = [
    {
      id: crypto.randomUUID(),
      entity: 'product',
      itemId: `gtin:${barcode}`,
      kind: 'create',
      generation,
      baseVersion: 0,
      product: {
        barcode,
        barcodeFormat: 'EAN_13',
        name: 'Haferdrink Natur',
        brand: '',
        packageSize: '1 l',
        categoryId: 'drinks',
      },
    },
  ];
  const entries = [
    ['Äpfel', '1 kg', 'fruit', false],
    ['Tomaten', '500 g', 'fruit', false],
    ['Avocado', '2 Stück', 'fruit', true],
    ['Vollkornbrot', '1 Laib', 'bread', false],
    ['Naturjoghurt', '500 g', 'dairy', false],
    ['Milch', '1 l', 'dairy', true],
    ['Haferdrink Natur', '1 l', 'drinks', false],
    ['Kaffeebohnen', '500 g', 'pantry', false],
    ['Nudeln', '500 g', 'pantry', false],
    ['Spülmittel', '1 Flasche', 'household', false],
  ];
  entries.forEach(([name, quantity, categoryId, completed], index) =>
    operations.push({
      id: crypto.randomUUID(),
      itemId: crypto.randomUUID(),
      kind: 'create',
      generation,
      patch: {
        name,
        quantity,
        categoryId,
        completed,
        sortOrder: index,
        ...(name === 'Haferdrink Natur' ? { barcode, productId: `gtin:${barcode}` } : {}),
      },
    }),
  );
  for (let index = 0; index < operations.length; index += 5) {
    await api('/api/sync', { protocolVersion: 2, operations: operations.slice(index, index + 5) });
  }
  await page.reload();
  await expect(page.getByRole('checkbox', { name: 'Äpfel abhaken', exact: true })).toBeVisible();
  const capture = async (name) => {
    await page.evaluate(() => document.fonts.ready);
    const png = await page.screenshot({ animations: 'disabled' });
    const webp = await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext('2d').drawImage(image, 0, 0);
      return canvas.toDataURL('image/webp', 0.86).split(',')[1];
    }, png.toString('base64'));
    await writeFile(join(output, `${name}.webp`), Buffer.from(webp, 'base64'));
    console.log(`Captured ${name}.webp (390 × 844)`);
  };
  await capture('shopping-list');
  await page.getByPlaceholder('Was brauchen wir?').fill('Kaffe');
  await expect(page.locator('.quick-suggestions')).toBeVisible();
  await page.getByPlaceholder('Was brauchen wir?').blur();
  await capture('add-item');
  await page.getByPlaceholder('Was brauchen wir?').fill('');
  await page.getByRole('button', { name: 'Einkaufsmodus', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Einkaufsmodus', exact: true })).toBeVisible();
  await capture('shopping-mode');
  await page.getByRole('button', { name: 'Einkaufsmodus beenden', exact: true }).click();
  await page.getByRole('button', { name: 'Barcode scannen', exact: true }).click();
  await expect(
    page.getByLabel('Kameravorschau für den Barcode-Scanner', { exact: true }),
  ).toBeVisible();
  await expect(page.locator('.scanner-state')).toHaveText('Barcode in den Rahmen halten');
  await capture('barcode-scanner');
  const product = page.getByRole('dialog', { name: 'Produkt hinzufügen', exact: true });
  await expect(product).toBeVisible({ timeout: 35000 });
  await expect(product.getByLabel('Produktname', { exact: true })).toHaveValue('Haferdrink Natur');
  await capture('product-recognition');
  await product.getByRole('button', { name: 'Schließen', exact: true }).click();
  await page.getByRole('button', { name: 'Einstellungen', exact: true }).click();
  await page.getByRole('button', { name: 'Zugang teilen', exact: true }).click();
  await expect(page.getByRole('img', { name: 'Zugangs-QR-Code', exact: true })).toBeVisible();
  await expect(page.getByLabel('Zugangslink zum Teilen', { exact: true })).toHaveValue(
    `${origin}/#access=${demoCode}`,
  );
  await page
    .locator('#private-access-share-heading')
    .evaluate((heading) => window.scrollBy(0, heading.getBoundingClientRect().top - 16));
  await capture('share-link');
  await page.getByRole('button', { name: 'Schließen', exact: true }).click();
  await page.locator('#appearance').selectOption('dark');
  await page.getByRole('button', { name: 'Liste', exact: true }).click();
  await page.evaluate(() => window.scrollTo(0, 0));
  await capture('dark-mode');
} finally {
  await browser?.close();
  if (server?.pid) {
    if (process.platform === 'win32')
      spawnSync('taskkill.exe', ['/PID', String(server.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    else process.kill(-server.pid, 'SIGTERM');
  }
}
