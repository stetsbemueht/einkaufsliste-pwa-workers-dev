import { expect, test, type Page } from '@playwright/test';
import type { LocalState } from '../../src/client/offline';
import type { ShoppingItem, Store, SyncOperation, SyncResponse } from '../../src/shared/model';

const origin = 'http://localhost:8789';
const knownCode = '04006381333931';
test.use({ baseURL: origin, viewport: { width: 390, height: 844 } });

async function api<T = Record<string, unknown>>(
  page: Page,
  path: string,
  body?: unknown,
  method?: string,
) {
  return page.evaluate(
    async ({ path, body, method }) => {
      const response = await fetch(path, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as T };
    },
    { path, body, method },
  );
}

async function openPrivateList(page: Page) {
  const token = process.env.E2E_SHARED_ACCESS_TOKEN;
  if (!token) throw new Error('E2E_SHARED_ACCESS_TOKEN fehlt.');
  await page.goto(`${origin}/#access=${token}`);
  await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await expect
    .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
    .toBe(true);
}

async function seed(page: Page, prefix: string, scanned = false) {
  const suffix = crypto.randomUUID().slice(0, 8);
  const store = await api<Store>(page, '/api/stores', { name: `${prefix} ${suffix}` });
  expect(store.status).toBe(201);
  const snapshot = (await api<SyncResponse>(page, '/api/sync')).body;
  const names = [`${prefix} Milch ${suffix}`, `${prefix} Brot ${suffix}`];
  const ids = names.map(() => crypto.randomUUID());
  const operations: SyncOperation[] = [];
  if (scanned) {
    const previous = snapshot.products?.find((entry) => entry.barcode === knownCode);
    operations.push({
      id: crypto.randomUUID(),
      itemId: `gtin:${knownCode}`,
      entity: 'product',
      kind: previous ? 'patch' : 'create',
      baseVersion: previous?.version ?? 0,
      generation: snapshot.generation,
      product: {
        barcode: knownCode,
        barcodeFormat: 'EAN_13',
        name: names[0],
        categoryId: null,
        storeId: store.body.id,
      },
    });
  }
  names.forEach((name, index) =>
    operations.push({
      id: crypto.randomUUID(),
      itemId: ids[index],
      kind: 'create',
      generation: snapshot.generation,
      patch: {
        name,
        quantity: index ? '1 Packung' : '1 l',
        storeId: store.body.id,
        sortOrder: index,
        ...(scanned && index === 0 ? { barcode: knownCode, productId: `gtin:${knownCode}` } : {}),
      },
    }),
  );
  const result = await api<SyncResponse>(page, '/api/sync', { protocolVersion: 2, operations });
  expect(result.status).toBe(200);
  expect(result.body.acknowledged).toEqual(
    expect.arrayContaining(operations.map((entry) => entry.id)),
  );
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
  return { store: store.body, names, ids };
}

async function readLocalState(page: Page, userId: string): Promise<LocalState> {
  return page.evaluate(async (userId) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('einkaufsliste-offline-v1');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<LocalState>((resolve, reject) => {
        const request = db.transaction('users').objectStore('users').get(userId);
        request.onsuccess = () => resolve(request.result as LocalState);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  }, userId);
}

async function enterMode(page: Page, storeId: string) {
  await page.getByRole('button', { name: 'Einkaufsmodus', exact: true }).click();
  const mode = page.getByRole('dialog', { name: 'Einkaufsmodus', exact: true });
  await expect(mode).toBeVisible();
  await mode
    .getByRole('combobox', { name: 'Geschäft im Einkaufsmodus', exact: true })
    .selectOption(storeId);
  return mode;
}

async function assertInputSizes(page: Page) {
  const fields = await page
    .locator('input:not([type=checkbox]):not([type=radio]):not([type=hidden]),select,textarea')
    .evaluateAll((elements) =>
      elements
        .filter((element) => (element as HTMLElement).offsetParent !== null)
        .map((element) => ({
          label: element.getAttribute('aria-label') ?? element.tagName,
          size: parseFloat(getComputedStyle(element).fontSize),
        })),
    );
  expect(fields.length).toBeGreaterThan(0);
  expect(fields.filter((field) => field.size < 16)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test('Einkaufsmodus zeigt Geschäftsfortschritt, große Checkboxen und erhält frei zoombare Eingabefelder', async ({
  page,
}) => {
  await openPrivateList(page);
  const fixture = await seed(page, 'Einkauf manuell');
  const viewport = await page.locator('meta[name=viewport]').getAttribute('content');
  expect(viewport).not.toMatch(/user-scalable\s*=\s*(?:no|0)|maximum-scale\s*=\s*1(?:[,\s]|$)/i);
  await assertInputSizes(page);
  const scale = await page.evaluate(() => visualViewport?.scale ?? 1);
  await page.getByPlaceholder('Was brauchen wir?').focus();
  expect(await page.evaluate(() => visualViewport?.scale ?? 1)).toBe(scale);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    .toBe(true);
  await page.getByRole('button', { name: `${fixture.names[0]} bearbeiten`, exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Artikel bearbeiten', exact: true });
  await expect(editor).toBeVisible();
  await assertInputSizes(page);
  // This checks a reduced visual viewport, not a real iPhone software keyboard.
  await page.setViewportSize({ width: 390, height: 500 });
  await editor.getByLabel('Menge', { exact: true }).focus();
  await assertInputSizes(page);
  await expect
    .poll(async () => {
      const box = await editor.boundingBox();
      return box ? box.y + box.height <= 501 : false;
    })
    .toBe(true);
  expect(await page.evaluate(() => visualViewport?.scale ?? 1)).toBe(scale);
  await page.setViewportSize({ width: 390, height: 844 });
  await editor.getByRole('button', { name: 'Schließen', exact: true }).click();

  const mode = await enterMode(page, fixture.store.id);
  const progress = mode.getByRole('progressbar', { name: 'Einkaufsfortschritt', exact: true });
  expect(
    await progress.evaluate((element) => ({
      value: (element as HTMLProgressElement).value,
      max: (element as HTMLProgressElement).max,
    })),
  ).toEqual({ value: 0, max: 2 });
  await assertInputSizes(page);
  const checkbox = mode.getByRole('checkbox', {
    name: `${fixture.names[0]} im Einkaufsmodus abhaken`,
    exact: true,
  });
  const box = await checkbox.boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(44);
  expect(box?.height).toBeGreaterThanOrEqual(44);
  await checkbox.click();
  await expect
    .poll(() => progress.evaluate((element) => (element as HTMLProgressElement).value))
    .toBe(1);
  await mode
    .getByRole('combobox', { name: 'Geschäft im Einkaufsmodus', exact: true })
    .selectOption('all');
  expect(
    await progress.evaluate((element) => (element as HTMLProgressElement).max),
  ).toBeGreaterThanOrEqual(2);
  await mode
    .getByRole('combobox', { name: 'Geschäft im Einkaufsmodus', exact: true })
    .selectOption(fixture.store.id);
  expect(await progress.evaluate((element) => (element as HTMLProgressElement).max)).toBe(2);
  await page.screenshot({
    path: test.info().outputPath('einkaufsmodus-mobil.png'),
    fullPage: true,
  });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await page.screenshot({
    path: test.info().outputPath('einkaufsmodus-dunkel.png'),
    fullPage: true,
  });
  await page.evaluate(() => {
    delete document.documentElement.dataset.theme;
  });
  await mode.getByRole('button', { name: 'Einkaufsmodus beenden', exact: true }).click();
  await expect(mode).toHaveCount(0);
  await expect
    .poll(
      async () =>
        (await api<SyncResponse>(page, '/api/sync')).body.items.find(
          (item) => item.id === fixture.ids[0],
        )?.completed,
    )
    .toBe(true);
});

test('kontinuierlicher Kamerascan hakt offline ab und ein gehaltener oder bewusst erneut gescannter Code erzeugt keine zweite Änderung', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const tracks: MediaStreamTrack[] = [];
    (window as unknown as { shoppingCameraTracks: MediaStreamTrack[] }).shoppingCameraTracks =
      tracks;
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await original(constraints);
      tracks.push(...stream.getTracks());
      return stream;
    };
  });
  await openPrivateList(page);
  const fixture = await seed(page, 'Einkauf Kamera', true);
  const userId = (await api<{ user: { id: string } }>(page, '/api/me')).body.user.id;
  await context.setOffline(true);
  const mode = await enterMode(page, fixture.store.id);
  await mode.getByRole('button', { name: 'Barcode scannen', exact: true }).click();
  const scanner = page.getByRole('dialog', { name: 'Einkauf scannen', exact: true });
  await expect(scanner).toBeVisible();
  await expect(
    scanner.getByRole('status').filter({ hasText: `${fixture.names[0]} erledigt` }),
  ).toBeVisible({ timeout: 30_000 });
  const queuedChecks = async () =>
    (await readLocalState(page, userId)).queue.filter(
      (operation) => operation.itemId === fixture.ids[0] && operation.patch?.completed === true,
    ).length;
  expect(await queuedChecks()).toBe(1);
  // This deliberate delay crosses the decoder cooldown while one barcode stays in view.
  await page.waitForTimeout(2200);
  expect(await queuedChecks()).toBe(1);
  const activeTracks = await page.evaluate(() =>
    (window as unknown as { shoppingCameraTracks: MediaStreamTrack[] }).shoppingCameraTracks.map(
      (track) => track.readyState,
    ),
  );
  expect(activeTracks.length).toBeGreaterThan(0);
  expect(activeTracks.every((state) => state === 'live')).toBe(true);
  await scanner.getByRole('button', { name: 'Gleichen Code erneut scannen', exact: true }).click();
  await expect(scanner.getByRole('status').filter({ hasText: 'Bereits erledigt' })).toBeVisible();
  expect(await queuedChecks()).toBe(1);
  await scanner.getByRole('button', { name: 'Scanner schließen', exact: true }).click();
  await expect(scanner).toHaveCount(0);
  expect(
    await page.evaluate(() =>
      (
        window as unknown as { shoppingCameraTracks: MediaStreamTrack[] }
      ).shoppingCameraTracks.every((track) => track.readyState === 'ended'),
    ),
  ).toBe(true);
  await mode
    .getByRole('checkbox', { name: `${fixture.names[1]} im Einkaufsmodus abhaken`, exact: true })
    .click();
  await expect(
    mode.getByRole('heading', { name: 'Keine offenen Artikel', exact: true }),
  ).toBeVisible();
  const progress = mode.getByRole('progressbar', { name: 'Einkaufsfortschritt', exact: true });
  expect(
    await progress.evaluate((element) => ({
      value: (element as HTMLProgressElement).value,
      max: (element as HTMLProgressElement).max,
    })),
  ).toEqual({ value: 2, max: 2 });
  await mode.screenshot({ path: test.info().outputPath('einkaufsmodus-offline-erledigt.png') });
  await mode.getByRole('button', { name: 'Einkaufsmodus beenden', exact: true }).click();
  await context.setOffline(false);
  await expect
    .poll(async () => {
      const state = (await api<SyncResponse>(page, '/api/sync')).body;
      return fixture.ids.every((id) => state.items.find((item) => item.id === id)?.completed);
    })
    .toBe(true);
  const confirmed = (await api<SyncResponse>(page, '/api/sync')).body.items.find(
    (item) => item.id === fixture.ids[0],
  );
  expect(confirmed?.version).toBe(2);
});

test('unbekannter Barcode lässt sich offline zuordnen, nachladen, synchronisieren und später getrennt vom Produktkatalog entfernen', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      throw new DOMException('test permission denied', 'NotAllowedError');
    };
  });
  await openPrivateList(page);
  const fixture = await seed(page, 'Einkauf Zuordnung');
  const userId = (await api<{ user: { id: string } }>(page, '/api/me')).body.user.id;
  const body = `29${String(Math.floor(Math.random() * 10_000_000_000)).padStart(10, '0')}`;
  const sum = [...body].reduce(
    (total, digit, index) => total + Number(digit) * (index % 2 ? 3 : 1),
    0,
  );
  const raw = `${body}${(10 - (sum % 10)) % 10}`;
  const canonical = raw.padStart(14, '0');
  await context.setOffline(true);
  const mode = await enterMode(page, fixture.store.id);
  await mode.getByRole('button', { name: 'Barcode scannen', exact: true }).click();
  const scanner = page.getByRole('dialog', { name: 'Einkauf scannen', exact: true });
  await expect(scanner.getByRole('alert')).toContainText('Kamerazugriff wurde nicht erlaubt');
  await scanner.getByRole('button', { name: 'Barcode eingeben', exact: true }).click();
  await assertInputSizes(page);
  await scanner.getByLabel('Barcode', { exact: true }).fill(raw);
  await scanner.getByRole('button', { name: 'Code prüfen', exact: true }).click();
  await expect(
    scanner.getByRole('combobox', { name: 'Vorhandener Artikel', exact: true }),
  ).toBeVisible();
  await assertInputSizes(page);
  await scanner
    .getByRole('combobox', { name: 'Vorhandener Artikel', exact: true })
    .selectOption(fixture.ids[0]);
  await scanner.getByRole('button', { name: 'Zuordnen & abhaken', exact: true }).click();
  await expect(
    scanner.getByRole('status').filter({ hasText: 'Barcode-Zuordnung gespeichert.' }),
  ).toBeVisible();
  const persisted = await readLocalState(page, userId);
  expect(
    persisted.queue.some(
      (operation) => operation.entity === 'product' && operation.product?.barcode === canonical,
    ),
  ).toBe(true);
  expect(
    persisted.queue.some(
      (operation) =>
        operation.itemId === fixture.ids[0] &&
        operation.patch?.barcode === canonical &&
        operation.patch.completed === true,
    ),
  ).toBe(true);
  await scanner.getByRole('button', { name: 'Scanner schließen', exact: true }).click();
  await mode.getByRole('button', { name: 'Einkaufsmodus beenden', exact: true }).click();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
  expect(
    (await readLocalState(page, userId)).queue.some(
      (operation) => operation.entity === 'product' && operation.product?.barcode === canonical,
    ),
  ).toBe(true);
  await context.setOffline(false);
  await expect
    .poll(async () => {
      const state = (await api<SyncResponse>(page, '/api/sync')).body;
      return {
        completed: state.items.find((item) => item.id === fixture.ids[0])?.completed,
        barcode: state.items.find((item) => item.id === fixture.ids[0])?.barcode,
        product: state.products?.find((product) => product.barcode === canonical)?.name,
      };
    })
    .toEqual({ completed: true, barcode: canonical, product: fixture.names[0] });

  await page.locator('.completed-toggle').click();
  await page.getByRole('button', { name: `${fixture.names[0]} bearbeiten`, exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Artikel bearbeiten', exact: true });
  await expect(editor.getByLabel('Artikel-Barcode', { exact: true })).toHaveValue(canonical);
  await editor.getByRole('button', { name: 'Barcode-Zuordnung entfernen', exact: true }).click();
  await expect(editor.getByLabel('Artikel-Barcode', { exact: true })).toHaveValue('');
  await editor.getByRole('button', { name: 'Änderungen speichern', exact: true }).click();
  await expect
    .poll(async () => {
      const state = (await api<SyncResponse>(page, '/api/sync')).body;
      const item: ShoppingItem | undefined = state.items.find((item) => item.id === fixture.ids[0]);
      return {
        barcode: item?.barcode,
        productId: item?.productId,
        catalogKept: state.products?.some((product) => product.barcode === canonical),
      };
    })
    .toEqual({ barcode: null, productId: null, catalogKept: true });
  await page
    .getByRole('checkbox', { name: `${fixture.names[0]} wieder aktivieren`, exact: true })
    .click();
  await page.getByRole('button', { name: `${fixture.names[0]} bearbeiten`, exact: true }).click();
  await editor.getByLabel('Artikel-Barcode', { exact: true }).fill('5901234123457');
  await editor.getByRole('button', { name: 'Änderungen speichern', exact: true }).click();
  await expect
    .poll(async () => {
      const state = (await api<SyncResponse>(page, '/api/sync')).body;
      const current = state.items.find((item) => item.id === fixture.ids[0]);
      return {
        barcode: current?.barcode,
        completed: current?.completed,
        mapped: state.products?.find((product) => product.barcode === '05901234123457')?.name,
      };
    })
    .toEqual({ barcode: '05901234123457', completed: false, mapped: fixture.names[0] });

  // Older imports may link only by product ID; ordinary edits must retain that link.
  const beforeLegacyEdit = (await api<SyncResponse>(page, '/api/sync')).body;
  expect(
    (
      await api(page, '/api/sync', {
        protocolVersion: 2,
        operations: [
          {
            id: crypto.randomUUID(),
            itemId: fixture.ids[0],
            kind: 'patch',
            patch: { barcode: null },
            generation: beforeLegacyEdit.generation,
          },
        ],
      })
    ).status,
  ).toBe(200);
  await page.reload();
  await page.getByRole('button', { name: `${fixture.names[0]} bearbeiten`, exact: true }).click();
  await expect(editor.getByLabel('Artikel-Barcode', { exact: true })).toHaveValue('05901234123457');
  await editor.getByLabel('Menge', { exact: true }).fill('2 Packungen');
  await editor.getByRole('button', { name: 'Änderungen speichern', exact: true }).click();
  await expect
    .poll(async () => {
      const current = (await api<SyncResponse>(page, '/api/sync')).body.items.find(
        (item) => item.id === fixture.ids[0],
      );
      return {
        productId: current?.productId,
        barcode: current?.barcode,
        quantity: current?.quantity,
      };
    })
    .toEqual({
      productId: 'gtin:05901234123457',
      barcode: '05901234123457',
      quantity: '2 Packungen',
    });
});

test('lokale Dubletten lassen Mengenänderung, bewusstes erneutes Hinzufügen und Abbrechen ohne Datenverlust zu', async ({
  page,
}) => {
  await openPrivateList(page);
  const fixture = await seed(page, 'Dublette');
  const mode = await enterMode(page, fixture.store.id);
  await mode.getByRole('button', { name: 'Einkaufsmodus beenden', exact: true }).click();
  const normalized = (value: string) =>
    value.normalize('NFKC').trim().toLocaleLowerCase('de-DE').replace(/\s+/gu, ' ');
  const expectedName = normalized(fixture.names[0]);
  const variant = `  ${fixture.names[0].toUpperCase().replaceAll(' ', '   ')}  `;
  const matching = async () =>
    (await api<SyncResponse>(page, '/api/sync')).body.items.filter(
      (item) =>
        !item.deleted &&
        item.storeId === fixture.store.id &&
        normalized(item.name) === expectedName,
    );
  const quickAdd = async () => {
    await page.getByPlaceholder('Was brauchen wir?').fill(variant);
    await page.getByRole('button', { name: 'Artikel hinzufügen', exact: true }).click();
  };
  const dialog = page.getByRole('dialog', { name: 'Artikel bereits vorhanden', exact: true });
  await quickAdd();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Menge des vorhandenen Artikels', { exact: true }).fill('3 Packungen');
  await dialog.getByRole('button', { name: 'Menge speichern', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(async () => (await matching()).map((item) => item.quantity))
    .toEqual(['3 Packungen']);

  await quickAdd();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Trotzdem erneut hinzufügen', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await matching()).length).toBe(2);
  const beforeCancel = (await matching()).map((item) => ({ id: item.id, quantity: item.quantity }));

  await quickAdd();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Abbrechen', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect((await matching()).map((item) => ({ id: item.id, quantity: item.quantity }))).toEqual(
    beforeCancel,
  );

  await quickAdd();
  await dialog.getByRole('button', { name: 'Vorhandenen Artikel bearbeiten', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Artikel bearbeiten', exact: true });
  await expect(editor).toBeVisible();
  await editor.getByLabel('Menge', { exact: true }).fill('4 Packungen');
  await editor.getByRole('button', { name: 'Änderungen speichern', exact: true }).click();
  await expect
    .poll(async () => (await matching()).find((item) => item.id === fixture.ids[0])?.quantity)
    .toBe('4 Packungen');
  expect(await matching()).toHaveLength(2);

  // Replace two stacked sheets with a new editor; scrolling must unlock afterwards.
  const beforePanel = (await api<SyncResponse>(page, '/api/sync')).body;
  const knownProduct = beforePanel.products?.find((product) => product.barcode === knownCode);
  expect(
    (
      await api(page, '/api/sync', {
        protocolVersion: 2,
        operations: [
          {
            id: crypto.randomUUID(),
            itemId: `gtin:${knownCode}`,
            entity: 'product',
            kind: knownProduct ? 'patch' : 'create',
            baseVersion: knownProduct?.version ?? 0,
            generation: beforePanel.generation,
            product: {
              barcode: knownCode,
              barcodeFormat: 'EAN_13',
              name: fixture.names[0],
              categoryId: null,
              storeId: fixture.store.id,
            },
          },
        ],
      })
    ).status,
  ).toBe(200);
  await page.getByRole('button', { name: 'Barcode scannen', exact: true }).click();
  const productPanel = page.getByRole('dialog', { name: 'Produkt hinzufügen', exact: true });
  await expect(productPanel).toBeVisible();
  await productPanel.getByLabel('Produktname', { exact: true }).fill(variant);
  await productPanel.getByLabel('Geschäft', { exact: true }).selectOption(fixture.store.id);
  await productPanel
    .getByRole('button', { name: 'Zur Einkaufsliste hinzufügen', exact: true })
    .click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Vorhandenen Artikel bearbeiten', exact: true }).click();
  await expect(editor).toBeVisible();
  await expect(productPanel).toHaveCount(0);
  await editor.getByRole('button', { name: 'Schließen', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe('');

  const differentStore = await enterMode(page, 'edeka');
  await differentStore.getByRole('button', { name: 'Einkaufsmodus beenden', exact: true }).click();
  await quickAdd();
  await expect
    .poll(
      async () =>
        (await api<SyncResponse>(page, '/api/sync')).body.items.filter(
          (item) =>
            !item.deleted && item.storeId === 'edeka' && normalized(item.name) === expectedName,
        ).length,
    )
    .toBe(1);
  await expect(dialog).toHaveCount(0);
  expect(await matching()).toHaveLength(2);
});

test('eine konkurrierende Mengenänderung erhält den Offline-Entwurf bis zur ausdrücklichen Konfliktauflösung', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(120_000);
  await openPrivateList(page);
  const fixture = await seed(page, 'Mengenabgleich');
  const mode = await enterMode(page, fixture.store.id);
  await mode.getByRole('button', { name: 'Einkaufsmodus beenden', exact: true }).click();
  const userId = (await api<{ user: { id: string } }>(page, '/api/me')).body.user.id;
  const desiredQuantity = '5 Flaschen';
  const remoteQuantity = '2 Flaschen';
  const otherContext = await browser.newContext({ baseURL: origin });
  try {
    const otherPage = await otherContext.newPage();
    await openPrivateList(otherPage);
    await context.setOffline(true);
    await page.getByPlaceholder('Was brauchen wir?').fill(fixture.names[0]);
    await page.getByRole('button', { name: 'Artikel hinzufügen', exact: true }).click();
    const duplicate = page.getByRole('dialog', { name: 'Artikel bereits vorhanden', exact: true });
    await expect(duplicate).toBeVisible();
    await duplicate
      .getByLabel('Menge des vorhandenen Artikels', { exact: true })
      .fill(desiredQuantity);

    // The first browser cannot know this newer version while offline.
    const remoteState = (await api<SyncResponse>(otherPage, '/api/sync')).body;
    expect(
      (
        await api(otherPage, '/api/sync', {
          protocolVersion: 2,
          operations: [
            {
              id: crypto.randomUUID(),
              itemId: fixture.ids[0],
              kind: 'patch',
              patch: { quantity: remoteQuantity },
              generation: remoteState.generation,
            },
          ],
        })
      ).status,
    ).toBe(200);
    await duplicate.getByRole('button', { name: 'Menge speichern', exact: true }).click();
    await expect(duplicate).toHaveCount(0);
    expect(
      (await readLocalState(page, userId)).queue.some(
        (operation) =>
          operation.itemId === fixture.ids[0] && operation.patch?.quantity === desiredQuantity,
      ),
    ).toBe(true);

    await context.setOffline(false);
    const conflict = page.getByText('Ein Artikel wurde inzwischen geändert.', { exact: true });
    await expect(conflict).toBeVisible();
    await expect(
      page.getByText(`Gewünschte Menge: ${desiredQuantity}`, { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(`Aktuelle Menge: ${remoteQuantity}`, { exact: true }),
    ).toBeVisible();
    expect(
      (await api<SyncResponse>(otherPage, '/api/sync')).body.items.find(
        (item) => item.id === fixture.ids[0],
      )?.quantity,
    ).toBe(remoteQuantity);

    await page.reload();
    await expect(conflict).toBeVisible();
    await expect(
      page.getByText(`Gewünschte Menge: ${desiredQuantity}`, { exact: true }),
    ).toBeVisible();
    const retained = (await readLocalState(page, userId)) as LocalState & {
      itemConflicts?: unknown[];
    };
    expect(retained.itemConflicts).toHaveLength(1);
    await page.getByRole('button', { name: 'Entwurf erneut anwenden', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await api<SyncResponse>(otherPage, '/api/sync')).body.items.find(
            (item) => item.id === fixture.ids[0],
          )?.quantity,
      )
      .toBe(desiredQuantity);
    await expect(conflict).toHaveCount(0);
    await expect
      .poll(async () => {
        const state = (await readLocalState(page, userId)) as LocalState & {
          itemConflicts?: unknown[];
        };
        return { queued: state.queue.length, conflicts: state.itemConflicts?.length };
      })
      .toEqual({ queued: 0, conflicts: 0 });
    const finalItems = (await api<SyncResponse>(otherPage, '/api/sync')).body.items.filter(
      (item) => !item.deleted && item.storeId === fixture.store.id,
    );
    expect(finalItems.map((item) => item.id).sort()).toEqual([...fixture.ids].sort());
  } finally {
    await otherContext.close();
  }
});

test('Erledigte löschen und Undo funktionieren offline; Verlauf und Vorschläge lassen sich getrennt vom Produktkatalog zurücksetzen', async ({
  page,
  context,
}) => {
  test.setTimeout(150_000);
  await openPrivateList(page);
  const fixture = await seed(page, 'Bereinigung', true);
  const initial = (await api<SyncResponse>(page, '/api/sync')).body;
  const survivorId = crypto.randomUUID();
  const survivorName = `Bleibt offen ${crypto.randomUUID().slice(0, 8)}`;
  expect(
    (
      await api(page, '/api/sync', {
        protocolVersion: 2,
        operations: [
          {
            id: crypto.randomUUID(),
            itemId: survivorId,
            kind: 'create',
            generation: initial.generation,
            patch: { name: survivorName, quantity: '2', storeId: fixture.store.id, sortOrder: 9 },
          },
        ],
      })
    ).status,
  ).toBe(200);
  await page.reload();
  const mode = await enterMode(page, fixture.store.id);
  await mode.getByRole('button', { name: 'Einkaufsmodus beenden', exact: true }).click();
  await expect(
    page.getByRole('checkbox', { name: `${survivorName} abhaken`, exact: true }),
  ).toBeVisible();
  await page.getByRole('checkbox', { name: `${fixture.names[0]} abhaken`, exact: true }).click();
  await expect
    .poll(
      async () =>
        (await api<SyncResponse>(page, '/api/sync')).body.items.find(
          (item) => item.id === fixture.ids[0],
        )?.completed,
    )
    .toBe(true);
  const userId = (await api<{ user: { id: string } }>(page, '/api/me')).body.user.id;
  await expect(page.locator('.completed-toggle')).toHaveAttribute('aria-expanded', 'false');
  await context.setOffline(true);
  const clear = page.getByRole('button', { name: 'Erledigte löschen', exact: true });
  await clear.click();
  const confirmation = page.getByRole('dialog', {
    name: 'Erledigte Artikel löschen?',
    exact: true,
  });
  await expect(confirmation).toContainText('1 erledigte Artikel');
  await confirmation.getByRole('button', { name: 'Jetzt löschen', exact: true }).click();
  await expect(clear).toHaveCount(0);
  await expect(
    page.getByRole('checkbox', { name: `${survivorName} abhaken`, exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Rückgängig', exact: true }).click();
  await expect(clear).toBeVisible();
  await page.reload();
  await expect(clear).toBeVisible();
  expect(
    (await readLocalState(page, userId)).queue.some(
      (operation) => operation.kind === 'restore' && operation.itemId === fixture.ids[0],
    ),
  ).toBe(true);
  await clear.click();
  await confirmation.getByRole('button', { name: 'Jetzt löschen', exact: true }).click();
  await expect(clear).toHaveCount(0);

  await page.getByRole('button', { name: `${fixture.names[1]} bearbeiten`, exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Artikel bearbeiten', exact: true })
    .getByRole('button', { name: 'Artikel entfernen', exact: true })
    .click();
  await page.getByRole('button', { name: 'Verlauf', exact: true }).click();
  await expect(
    page.getByRole('button', { name: `${fixture.names[0]} aus Verlauf löschen`, exact: true }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: `${fixture.names[1]} aus Verlauf löschen`, exact: true })
    .click();
  const historyConfirmation = page.getByRole('dialog', { name: 'Verlauf löschen?', exact: true });
  await historyConfirmation
    .getByRole('button', { name: 'Verlauf endgültig löschen', exact: true })
    .click();
  await expect(
    page.getByRole('button', { name: `${fixture.names[1]} aus Verlauf löschen`, exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: `${fixture.names[0]} aus Verlauf löschen`, exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Verlauf löschen', exact: true }).click();
  await historyConfirmation
    .getByRole('button', { name: 'Verlauf endgültig löschen', exact: true })
    .click();
  await expect(page.getByRole('heading', { name: 'Noch kein Verlauf', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Einstellungen', exact: true }).click();
  await page.getByRole('button', { name: 'Artikelvorschläge zurücksetzen', exact: true }).click();
  const reset = page.getByRole('region', {
    name: 'Artikelvorschläge zurücksetzen bestätigen',
    exact: true,
  });
  await reset.getByRole('button', { name: 'Vorschläge löschen', exact: true }).click();
  await expect(reset).toHaveCount(0);
  await page.getByRole('button', { name: 'Liste', exact: true }).click();
  await expect(
    page.getByRole('checkbox', { name: `${survivorName} abhaken`, exact: true }),
  ).toBeVisible();
  await context.setOffline(false);
  await expect
    .poll(async () => {
      const state = (await api<SyncResponse>(page, '/api/sync')).body;
      return {
        removed: fixture.ids.every((id) => state.items.find((item) => item.id === id)?.deleted),
        historyHidden: state.items
          .filter((item) => item.deleted)
          .every((item) => item.historyHidden),
        survivorOpen:
          state.items.find((item) => item.id === survivorId)?.completed === false &&
          state.items.find((item) => item.id === survivorId)?.deleted === false,
        catalogPreserved: state.products?.some(
          (product) => product.barcode === knownCode && product.name === fixture.names[0],
        ),
        suggestions: state.suggestions?.length,
      };
    })
    .toEqual({
      removed: true,
      historyHidden: true,
      survivorOpen: true,
      catalogPreserved: true,
      suggestions: 0,
    });
});
