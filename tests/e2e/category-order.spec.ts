import { test, expect, type Page, type Locator, type BrowserContext } from '@playwright/test';
import type { CatalogEntry, SyncResponse } from '../../src/shared/model';

const origin = 'http://localhost:8789';
test.use({ baseURL: origin, viewport: { width: 390, height: 844 }, hasTouch: true });
async function api<T>(page: Page, path: string, body?: unknown): Promise<T> {
  return page.evaluate(
    async ({ path, body }) => {
      const r = await fetch(path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!r.ok) throw Error(`HTTP ${r.status}`);
      return r.json();
    },
    { path, body },
  );
}
async function login(page: Page) {
  await page.setExtraHTTPHeaders({ 'CF-Connecting-IP': '192.0.2.202' });
  await page.goto(`${origin}/#access=${process.env.E2E_SHARED_ACCESS_TOKEN}`);
  await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
}
const card = (page: Page, id: string) =>
  page.locator(`.list-view .category-card[data-category-id="${id}"]`);
const listIds = (page: Page) =>
  page
    .locator('.list-view .category-card[data-category-id]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-category-id')));
async function seed(page: Page) {
  const suffix = crypto.randomUUID().slice(0, 7);
  const state = await api<SyncResponse>(page, '/api/sync');
  const categories = state.categories!.slice(0, 3);
  const shop = await api<CatalogEntry>(page, '/api/stores', { name: `Sortiert A ${suffix}` });
  const otherShop = await api<CatalogEntry>(page, '/api/stores', { name: `Sortiert B ${suffix}` });
  const entries = [
    { name: `Erster ${suffix}`, categoryId: categories[0].id, storeId: shop.id, sortOrder: 10 },
    { name: `Zweiter ${suffix}`, categoryId: categories[0].id, storeId: shop.id, sortOrder: 30 },
    { name: `Brot ${suffix}`, categoryId: categories[1].id, storeId: shop.id, sortOrder: 5 },
    { name: `Milch ${suffix}`, categoryId: categories[2].id, storeId: shop.id, sortOrder: 1 },
    { name: `Erledigt ${suffix}`, categoryId: categories[0].id, storeId: shop.id, completed: true },
    ...categories.map((category, index) => ({
      name: `Anderer Markt ${index} ${suffix}`,
      categoryId: category.id,
      storeId: otherShop.id,
      sortOrder: index,
    })),
    { name: `Unsortiert ${suffix}`, categoryId: null, storeId: shop.id },
  ];
  for (let i = 0; i < entries.length; i += 5)
    await api(page, '/api/sync', {
      protocolVersion: 2,
      operations: entries.slice(i, i + 5).map((patch) => ({
        id: crypto.randomUUID(),
        itemId: crypto.randomUUID(),
        kind: 'create',
        generation: state.generation,
        patch,
      })),
    });
  await page.reload();
  await page
    .locator('.store-filters')
    .getByRole('button', { name: shop.name, exact: true })
    .click();
  await expect(card(page, categories[2].id)).toBeVisible();
  return { categories, shop, otherShop, entries };
}
async function mouseDrag(page: Page, from: Locator, to: Locator) {
  const source = (await from.boundingBox())!,
    target = (await to.boundingBox())!;
  const handle = (await from.locator('.category-drag-handle').boundingBox())!;
  const x = handle.x + handle.width / 2,
    y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 7, y, { steps: 2 });
  const delta = target.y + target.height / 2 - source.y - source.height / 2;
  for (let step = 1; step <= 12; step++) {
    await page.mouse.move(x, y + (delta * step) / 12);
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
  }
  const sourceName = await from.locator('h2').textContent();
  const targetName = await to.locator('h2').textContent();
  await expect(page.getByText(`${sourceName} bei ${targetName}.`, { exact: true })).toBeAttached();
  await page.mouse.up();
}
async function touchDrag(
  page: Page,
  context: BrowserContext,
  browserName: string,
  from: Locator,
  to: Locator,
  cancel = false,
) {
  const source = (await from.boundingBox())!,
    target = (await to.boundingBox())!;
  const handle = from.locator('.category-drag-handle');
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  const destination = y + target.y + target.height / 2 - source.y - source.height / 2;
  const cdp = browserName === 'chromium' ? await context.newCDPSession(page) : null;
  async function touch(
    type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
    currentY: number,
  ) {
    if (cdp)
      await cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x, y: currentY }],
      });
    else
      await handle.evaluate(
        (element, { type, x, y }) => {
          const ending = type === 'touchEnd' || type === 'touchCancel';
          const touch = {
            identifier: 1,
            target: element,
            clientX: x,
            clientY: y,
            pageX: x + scrollX,
            pageY: y + scrollY,
          };
          // WebKit on Windows does not expose a constructible Touch. Feed the
          // sensor equivalent touch lists; Chromium uses trusted CDP input.
          const event = document.createEvent('TouchEvent');
          event.initEvent(type.toLowerCase(), true, true);
          Object.defineProperties(event, {
            touches: { value: ending ? [] : [touch] },
            targetTouches: { value: ending ? [] : [touch] },
            changedTouches: { value: [touch] },
          });
          element.dispatchEvent(event);
        },
        { type, x, y: currentY },
      );
  }
  try {
    await touch('touchStart', y);
    await page.waitForTimeout(220); // Touch sensor deliberately requires a short hold.
    await expect(page.locator('.category-dragging')).toBeVisible();
    for (let i = 1; i <= 8; i++) {
      await touch('touchMove', y + ((destination - y) * i) / 8);
      await page.evaluate(() => new Promise(requestAnimationFrame));
    }
    await touch(cancel ? 'touchCancel' : 'touchEnd', destination);
    await expect(page.locator('.category-dragging')).toHaveCount(0);
    await expect(from).toHaveCSS('transform', 'none');
    await expect(to).toHaveCSS('transform', 'none');
  } finally {
    await cdp?.detach();
  }
}

test('Kategorie-Drag ist geschäftsübergreifend, synchronisiert zwei Geräte und erhält Artikel sowie Erledigt', async ({
  page,
  browser,
}) => {
  await login(page);
  const fixture = await seed(page);
  const [a, b, c] = fixture.categories;
  const before = (await api<SyncResponse>(page, '/api/sync')).items;
  const second = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const other = await second.newPage();
    await login(other);
    await other
      .locator('.store-filters')
      .getByRole('button', { name: fixture.otherShop.name, exact: true })
      .click();
    await page.bringToFront();
    await mouseDrag(page, card(page, b.id), card(page, a.id));
    await expect.poll(() => listIds(page)).toEqual([b.id, a.id, c.id, '']);
    await other.bringToFront();
    await expect.poll(() => listIds(other), { timeout: 15000 }).toEqual([b.id, a.id, c.id]);
    await page.bringToFront();
    await expect(card(page, a.id).locator('.item-content strong')).toHaveText([
      fixture.entries[0].name,
      fixture.entries[1].name,
    ]);
    await page.getByRole('button', { name: 'Sortierung ändern', exact: true }).click();
    await expect.poll(() => listIds(page)).toEqual([b.id, a.id, c.id, '']);
    expect(await page.locator('.completed-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(
      await page
        .locator('.completed-section')
        .evaluate((node) =>
          [...document.querySelectorAll('.list-view .category-card[data-category-id]')].every(
            (category) =>
              Boolean(category.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING),
          ),
        ),
    ).toBe(true);
    expect((await api<SyncResponse>(page, '/api/sync')).items).toEqual(before);
    await page
      .getByRole('button', { name: `${fixture.entries[0].name} verschieben`, exact: true })
      .focus();
    await page.keyboard.press('Space', { delay: 50 });
    await expect(card(page, a.id).locator('.item-row.dragging')).toBeVisible();
    await page.keyboard.press('ArrowDown', { delay: 50 });
    const activeId = before.find((item) => item.name === fixture.entries[0].name)!.id;
    const overId = before.find((item) => item.name === fixture.entries[1].name)!.id;
    await expect(
      page.getByText(`Draggable item ${activeId} was moved over droppable area ${overId}.`, {
        exact: true,
      }),
    ).toBeAttached();
    await page.keyboard.press('Space', { delay: 50 });
    await expect(card(page, a.id).locator('.item-content strong')).toHaveText([
      fixture.entries[1].name,
      fixture.entries[0].name,
    ]);
    await expect.poll(() => listIds(page)).toEqual([b.id, a.id, c.id, '']);
    await page.reload();
    await page
      .locator('.store-filters')
      .getByRole('button', { name: fixture.shop.name, exact: true })
      .click();
    await expect.poll(() => listIds(page)).toEqual([b.id, a.id, c.id, '']);
    await page.screenshot({ path: test.info().outputPath('categories-mobile.png') });
  } finally {
    await second.close();
  }
});

test('Touch am Handle lässt sich abbrechen und bleibt offline nach Neuladen bis zur Synchronisierung erhalten', async ({
  page,
  context,
  browserName,
}) => {
  await login(page);
  const fixture = await seed(page);
  const [a, b, c] = fixture.categories;
  await context.setOffline(true);
  await touchDrag(page, context, browserName, card(page, b.id), card(page, a.id), true);
  await expect.poll(() => listIds(page)).toEqual([a.id, b.id, c.id, '']);
  await touchDrag(page, context, browserName, card(page, b.id), card(page, a.id));
  await expect.poll(() => listIds(page)).toEqual([b.id, a.id, c.id, '']);
  await page.reload();
  await page
    .locator('.store-filters')
    .getByRole('button', { name: fixture.shop.name, exact: true })
    .click();
  await expect.poll(() => listIds(page)).toEqual([b.id, a.id, c.id, '']);
  await context.setOffline(false);
  await expect
    .poll(async () =>
      (await api<SyncResponse>(page, '/api/sync'))
        .categories!.filter((category) => fixture.categories.some((c) => c.id === category.id))
        .map((c) => c.id),
    )
    .toEqual([b.id, a.id, c.id]);
  await expect(page.getByText('Alles synchronisiert', { exact: true })).toBeVisible();
});

test('bestehender Kategorienbereich unterstützt Tastatur, Abbruch und neue Kategorien am Ende', async ({
  page,
}) => {
  await login(page);
  const original = (await api<SyncResponse>(page, '/api/sync')).categories!;
  const [a, b] = original;
  await page.getByRole('button', { name: 'Kategorien', exact: true }).click();
  const handle = page.getByRole('button', { name: `Kategorie ${a.name} verschieben`, exact: true });
  await handle.focus();
  await page.keyboard.press('Space', { delay: 50 });
  await page.keyboard.press('ArrowDown', { delay: 50 });
  await page.keyboard.press('Escape', { delay: 50 });
  await expect(page.locator('.category-dragging')).toHaveCount(0);
  await expect(page.locator('.categories-management [data-category-id]').nth(1)).toHaveCSS(
    'transform',
    'none',
  );
  await expect(page.locator('.categories-management .catalog-name').first()).toHaveText(a.name);
  await handle.focus();
  await page.keyboard.press('Space', { delay: 50 });
  await page.keyboard.press('ArrowDown', { delay: 50 });
  await page.keyboard.press('Space', { delay: 50 });
  await expect(page.locator('.categories-management .catalog-name').first()).toHaveText(b.name);
  const name = `Neue Kategorie ${crypto.randomUUID().slice(0, 7)}`;
  await page.getByLabel('Neue Kategorie', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Kategorie hinzufügen', exact: true }).click();
  await expect(page.locator('.categories-management .catalog-name').last()).toHaveText(name);
  await expect
    .poll(async () => (await api<SyncResponse>(page, '/api/sync')).categories!.map((c) => c.name))
    .toEqual([b.name, a.name, ...original.slice(2).map((c) => c.name), name]);
});

test('ein kurzer Zug am Griff sortiert auch eine Kategorie mit vielen Artikeln', async ({
  page,
}) => {
  await login(page);
  const fixture = await seed(page);
  const [a, b, c] = fixture.categories;
  const state = await api<SyncResponse>(page, '/api/sync');
  for (let batch = 0; batch < 2; batch++)
    await api(page, '/api/sync', {
      protocolVersion: 2,
      operations: Array.from({ length: 5 }, (_, i) => ({
        id: crypto.randomUUID(),
        itemId: crypto.randomUUID(),
        kind: 'create',
        generation: state.generation,
        patch: {
          name: `Lange Kategorie ${batch}-${i} ${fixture.shop.id.slice(0, 6)}`,
          categoryId: b.id,
          storeId: fixture.shop.id,
        },
      })),
    });
  await page.reload();
  await page
    .locator('.store-filters')
    .getByRole('button', { name: fixture.shop.name, exact: true })
    .click();
  const from = (await card(page, a.id).locator('.category-drag-handle').boundingBox())!;
  const to = (await card(page, b.id).locator('.category-drag-handle').boundingBox())!;
  await page.mouse.move(from.x + 22, from.y + 22);
  await page.mouse.down();
  await page.mouse.move(from.x + 30, from.y + 22);
  await expect(page.locator('.category-dragging')).toBeVisible();
  for (let step = 1; step <= 12; step++) {
    await page.mouse.move(from.x + 22, from.y + 22 + ((to.y - from.y) * step) / 12);
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
  }
  await expect(page.getByText(`${a.name} bei ${b.name}.`, { exact: true })).toBeAttached();
  await page.mouse.up();
  await expect.poll(() => listIds(page)).toEqual([b.id, a.id, c.id, '']);
});
