import { test, expect, type Page } from '@playwright/test';
import type { SyncResponse } from '../../src/shared/model';
const origin = 'http://localhost:8789';
test.use({
  baseURL: origin,
  viewport: { width: 390, height: 844 },
  extraHTTPHeaders: { 'CF-Connecting-IP': '192.0.2.201' },
});
async function api<T = Record<string, string>>(
  page: Page,
  path: string,
  body?: unknown,
): Promise<T> {
  return page.evaluate(
    async ({ path, body }) => {
      const r = await fetch(path, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!r.ok) throw Error(`HTTP ${r.status}`);
      return r.json();
    },
    { path, body },
  ) as Promise<T>;
}
async function login(page: Page) {
  await page.goto(`${origin}/#access=${process.env.E2E_SHARED_ACCESS_TOKEN}`);
  await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
}

test('zurückgesetzte Vorschläge bleiben trotz Artikelhistorie nach Offline-Neuladen und auf zweitem Gerät entfernt', async ({
  page,
  context,
  browser,
}) => {
  await login(page);
  const initial = await api<SyncResponse>(page, '/api/sync');
  const itemId = crypto.randomUUID();
  const name = 'Nudeln Testmix';
  await api(page, '/api/sync', {
    protocolVersion: 2,
    operations: [
      {
        id: crypto.randomUUID(),
        itemId,
        kind: 'create',
        generation: initial.generation,
        patch: { name, quantity: '3 Packungen', categoryId: 'pantry' },
      },
    ],
  });
  await api(page, '/api/sync', {
    protocolVersion: 2,
    operations: [
      { id: crypto.randomUUID(), itemId, kind: 'delete', generation: initial.generation },
    ],
  });
  await page.reload();
  const input = page.getByPlaceholder('Was brauchen wir?');
  await input.fill('Nudeln');
  await expect(
    page.locator('.quick-suggestions').getByRole('button', { name, exact: true }),
  ).toBeVisible();
  await input.fill('');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  const otherContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    extraHTTPHeaders: { 'CF-Connecting-IP': '192.0.2.201' },
  });
  try {
    const other = await otherContext.newPage();
    await login(other);
    const beforeReset = await api<SyncResponse>(page, '/api/sync');
    await context.setOffline(true);
    await page.getByRole('button', { name: 'Einstellungen', exact: true }).click();
    await page.getByRole('button', { name: 'Artikelvorschläge zurücksetzen', exact: true }).click();
    await page
      .getByRole('region', { name: 'Artikelvorschläge zurücksetzen bestätigen', exact: true })
      .getByRole('button', { name: 'Vorschläge löschen', exact: true })
      .click();
    await page.getByRole('button', { name: 'Liste', exact: true }).click();
    await input.fill('Nudeln');
    await expect(
      page.locator('.quick-suggestions').getByRole('button', { name, exact: true }),
    ).toHaveCount(0);
    await expect(
      page.locator('.quick-suggestions').getByRole('button', { name: 'Nudeln', exact: true }),
    ).toBeVisible();
    await page.reload();
    await input.fill('Nudeln');
    await expect(
      page.locator('.quick-suggestions').getByRole('button', { name, exact: true }),
    ).toHaveCount(0);
    await context.setOffline(false);
    await expect
      .poll(async () => (await api<SyncResponse>(page, '/api/sync')).suggestions)
      .toEqual([]);
    await other.reload();
    await other.getByPlaceholder('Was brauchen wir?').fill('Nudeln');
    await expect(
      other.locator('.quick-suggestions').getByRole('button', { name, exact: true }),
    ).toHaveCount(0);
    const afterReset = await api<SyncResponse>(page, '/api/sync');
    expect(afterReset.items).toEqual(beforeReset.items);
    expect(afterReset.products).toEqual(beforeReset.products);
    await input.fill(name);
    await page.getByRole('button', { name: 'Artikel hinzufügen', exact: true }).click();
    await expect(input).toHaveValue('');
    await input.fill('Nudeln');
    await expect(
      page.locator('.quick-suggestions').getByRole('button', { name, exact: true }),
    ).toBeVisible();
    await expect
      .poll(
        async () =>
          (await api<SyncResponse>(page, '/api/sync')).suggestions?.find((s) => s.name === name)
            ?.useCount,
      )
      .toBe(1);
  } finally {
    await otherContext.close();
  }
});

test('allgemeine Vorschläge für Kaffee und geläufige Namen funktionieren offline ohne vorzeitiges Speichern', async ({
  page,
  context,
}) => {
  await login(page);
  const before = await api<SyncResponse>(page, '/api/sync');
  const input = page.getByPlaceholder('Was brauchen wir?');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await context.setOffline(true);
  await page.reload();
  await input.fill('kaffe');
  for (const name of ['Kaffee', 'Kaffeebohnen', 'Gemahlener Kaffee', 'Kaffeefilter']) {
    await expect(
      page.locator('.quick-suggestions').getByRole('button', { name, exact: true }),
    ).toBeVisible();
  }
  await page
    .locator('.quick-suggestions')
    .getByRole('button', { name: 'Kaffeefilter', exact: true })
    .click();
  await expect(input).toHaveValue('Kaffeefilter');
  await expect(page.locator('.quick-details select').first()).toHaveValue('household');
  await input.fill('nutella');
  await expect(
    page
      .locator('.quick-suggestions')
      .getByRole('button', { name: 'Nuss-Nougat-Creme', exact: true }),
  ).toBeVisible();
  await page
    .locator('.quick-suggestions')
    .getByRole('button', { name: 'Nutella', exact: true })
    .click();
  await expect(input).toHaveValue('Nutella');
  await expect(page.locator('.quick-details select').first()).toHaveValue('pantry');
  await input.fill('tempo');
  await expect(
    page.locator('.quick-suggestions').getByRole('button', { name: 'Taschentücher', exact: true }),
  ).toBeVisible();
  await page
    .locator('.quick-suggestions')
    .getByRole('button', { name: 'Tempo', exact: true })
    .click();
  await expect(input).toHaveValue('Tempo');
  await expect(page.locator('.quick-details select').first()).toHaveValue('drugstore');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('generic-suggestions.png') });
  await input.fill('');
  await context.setOffline(false);
  const after = await api<SyncResponse>(page, '/api/sync');
  expect(after.items).toEqual(before.items);
  expect(after.categories).toEqual(before.categories);
});
test('Kategorie wird beim Tippen erkannt; Vorschlag bleibt vor Speichern editierbar und manuelle Korrektur übersteht Offline-Neuladen', async ({
  page,
  context,
}) => {
  await login(page);
  const cat = await api(page, '/api/categories', {
    name: `Eigene Pflege ${crypto.randomUUID().slice(0, 6)}`,
  });
  await page.reload();
  const field = page.getByPlaceholder('Was brauchen wir?');
  await field.fill('Zahnp');
  const details = page.getByRole('generic', { name: 'Artikeldetails vor dem Hinzufügen' });
  void details;
  const category = page
    .locator('select')
    .filter({ has: page.locator('option[value="drugstore"]') })
    .first();
  await expect(category).toHaveValue('drugstore');
  await page
    .locator('.quick-suggestions')
    .getByRole('button', { name: 'Zahnpasta', exact: true })
    .click();
  await expect(field).toHaveValue('Zahnpasta');
  expect(
    ((await api(page, '/api/sync')) as SyncResponse).items.some((i) => i.name === 'Zahnpasta'),
  ).toBe(false);
  await category.selectOption(cat.id);
  await page.getByLabel('Menge beim schnellen Hinzufügen').fill('2 Tuben');
  await context.setOffline(true);
  await page.getByRole('button', { name: 'Artikel hinzufügen', exact: true }).click();
  await expect(
    page.getByRole('checkbox', { name: 'Zahnpasta abhaken', exact: true }),
  ).toBeVisible();
  await page.reload();
  await field.fill('Zahnpasta');
  await expect(category).toHaveValue(cat.id);
  await context.setOffline(false);
  await expect
    .poll(async () => {
      const state = (await api(page, '/api/sync')) as SyncResponse;
      return state.items.find((i) => i.name === 'Zahnpasta')?.classification?.categoryConfirmed;
    })
    .toBe(true);
});
test('andere Marke verlangt Bestätigung, gemerkte Alternative hakt nach Neuladen offline ab ohne Namen oder Barcodeidentität zu ändern', async ({
  page,
  context,
}) => {
  await login(page);
  const shop = await api(page, '/api/stores', {
    name: `Joghurt Test ${crypto.randomUUID().slice(0, 6)}`,
  });
  const state = (await api(page, '/api/sync')) as SyncResponse;
  const code = '04006381333931',
    id = crypto.randomUUID();
  const previous = state.products?.find((p) => p.barcode === code);
  await api(page, '/api/sync', {
    protocolVersion: 2,
    operations: [
      {
        id: crypto.randomUUID(),
        itemId: `gtin:${code}`,
        entity: 'product',
        kind: previous ? 'patch' : 'create',
        baseVersion: previous?.version ?? 0,
        generation: state.generation,
        product: {
          barcode: code,
          barcodeFormat: 'EAN_13',
          name: 'Naturjoghurt',
          brand: 'Andere Marke',
          packageSize: '500 g',
        },
      },
      {
        id: crypto.randomUUID(),
        itemId: id,
        kind: 'create',
        generation: state.generation,
        patch: {
          name: 'Joghurt',
          storeId: shop.id,
          classification: { mode: 'general', categoryConfirmed: false, acceptedBarcodes: [] },
        },
      },
    ],
  });
  await page.reload();
  await page.getByRole('button', { name: shop.name, exact: true }).click();
  await page.getByRole('button', { name: 'Einkaufsmodus', exact: true }).click();
  const mode = page.getByRole('dialog', { name: 'Einkaufsmodus', exact: true });
  await mode.getByRole('button', { name: 'Barcode scannen', exact: true }).click();
  const scanner = page.getByRole('dialog', { name: 'Einkauf scannen', exact: true });
  await expect(scanner.getByText('Mögliche Zuordnung:', { exact: false })).toBeVisible();
  expect(
    ((await api(page, '/api/sync')) as SyncResponse).items.find((i) => i.id === id)?.completed,
  ).toBe(false);
  await scanner.getByLabel('Diese Alternative für diesen Artikel merken').check();
  await scanner.getByRole('button', { name: 'Zuordnen & abhaken', exact: true }).click();
  await expect
    .poll(async () => {
      const i = ((await api(page, '/api/sync')) as SyncResponse).items.find((i) => i.id === id);
      return {
        name: i?.name,
        barcode: i?.barcode,
        done: i?.completed,
        accepted: i?.classification?.acceptedBarcodes,
      };
    })
    .toEqual({ name: 'Joghurt', barcode: null, done: true, accepted: [code] });
  await scanner.getByRole('button', { name: 'Scanner schließen', exact: true }).click();
  await mode.getByRole('button', { name: 'Einkaufsmodus beenden', exact: true }).click();
  await api(page, '/api/sync', {
    protocolVersion: 2,
    operations: [
      {
        id: crypto.randomUUID(),
        itemId: id,
        kind: 'patch',
        generation: state.generation,
        patch: { completed: false },
      },
    ],
  });
  await page.reload();
  await page.getByRole('button', { name: shop.name, exact: true }).click();
  await context.setOffline(true);
  await page.getByRole('button', { name: 'Einkaufsmodus', exact: true }).click();
  await mode.getByRole('button', { name: 'Barcode scannen', exact: true }).click();
  await expect(scanner.getByRole('status').filter({ hasText: 'Joghurt erledigt' })).toBeVisible();
  await expect(scanner.getByText('Mögliche Zuordnung:', { exact: false })).toHaveCount(0);
  await scanner.getByRole('button', { name: 'Gleichen Code erneut scannen', exact: true }).click();
  await expect(scanner.getByRole('status').filter({ hasText: 'Bereits erledigt' })).toBeVisible();
  await scanner.getByRole('button', { name: 'Scanner schließen', exact: true }).click();
  await mode.getByRole('button', { name: 'Einkaufsmodus beenden', exact: true }).click();
  await context.setOffline(false);
  await expect
    .poll(
      async () =>
        (await api<SyncResponse>(page, '/api/sync')).items.find((i) => i.id === id)?.completed,
    )
    .toBe(true);
  await page.getByRole('button', { name: /^Erledigt\s/ }).click();
  await page.getByRole('button', { name: 'Joghurt bearbeiten', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Artikel bearbeiten', exact: true });
  await editor.getByRole('button', { name: 'Alternative entfernen', exact: true }).click();
  await editor.getByRole('button', { name: 'Änderungen speichern', exact: true }).click();
  await expect
    .poll(
      async () =>
        (await api<SyncResponse>(page, '/api/sync')).items.find((i) => i.id === id)?.classification
          ?.acceptedBarcodes,
    )
    .toEqual([]);
  expect(
    (await api<SyncResponse>(page, '/api/sync')).products?.find((p) => p.barcode === code)?.name,
  ).toBe('Naturjoghurt');
});
