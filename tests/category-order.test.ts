import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { moveCategory, orderCategories, sortItemsByCategory } from '../src/shared/categoryOrder';
import {
  acceptSync,
  queueCategoryOrder,
  readState,
  visibleCategories,
  visibleItems,
} from '../src/client/offline';
import type { CatalogEntry, ShoppingItem, SyncResponse } from '../src/shared/model';

const categories: CatalogEntry[] = [
  { id: 'a', name: 'Obst', sortOrder: 10 },
  { id: 'b', name: 'Brot', sortOrder: 20 },
  { id: 'c', name: 'Milchprodukte', sortOrder: 30 },
];
const ids = (entries: CatalogEntry[]) => entries.map((entry) => entry.id);
function snapshot(extra: Partial<SyncResponse> = {}): SyncResponse {
  return {
    generation: 'categories-v1',
    cursor: 1,
    reset: true,
    hasMore: false,
    items: [],
    categories,
    ...extra,
  };
}
async function local() {
  const user = crypto.randomUUID();
  await acceptSync(user, snapshot());
  return user;
}

describe('globale Kategorienreihenfolge', () => {
  it('sortiert deterministisch ohne den Katalog zu verändern und hängt neue Kategorien an', () => {
    expect(ids(orderCategories([...categories].reverse()))).toEqual(['a', 'b', 'c']);
    expect(ids(orderCategories(categories, ['deleted', 'c', 'a']))).toEqual(['c', 'a', 'b']);
    expect(categories.map((c) => c.sortOrder)).toEqual([10, 20, 30]);
    expect(
      ids(
        orderCategories([
          { id: 'a', name: 'A', sortOrder: 1 },
          { id: 'Z', name: 'Z', sortOrder: 1 },
        ]),
      ),
    ).toEqual(['Z', 'a']);
    expect(
      ids(
        orderCategories([
          { ...categories[1], sortOrder: 1 },
          { ...categories[0], sortOrder: 1 },
        ]),
      ),
    ).toEqual(['a', 'b']);
  });
  it('verschiebt im gesamten Katalog einschließlich ausgeblendeter Kategorien', () => {
    expect(moveCategory(categories, 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(moveCategory(categories, 'a', 'c')).toEqual(['b', 'c', 'a']);
    expect(moveCategory(categories, 'deleted', 'a')).toEqual(['a', 'b', 'c']);
  });
  it('erhält Artikelreihenfolge und Daten innerhalb jeder Kategorie, ohne Geschäftspriorität', () => {
    const items = [
      { id: 'a2', categoryId: 'a', sortOrder: 30, storeId: 'shop2' },
      { id: 'c1', categoryId: 'c', sortOrder: 2, storeId: 'shop1' },
      { id: 'a1', categoryId: 'a', sortOrder: 10, storeId: 'shop1' },
      { id: 'other', categoryId: null, sortOrder: 0 },
    ] as ShoppingItem[];
    const before = structuredClone(items);
    expect(
      sortItemsByCategory(items, orderCategories(categories, ['c', 'a', 'b'])).map(
        (item) => item.id,
      ),
    ).toEqual(['c1', 'a1', 'a2', 'other']);
    expect(items).toEqual(before);
  });
});

describe('Kategorien in der bestehenden Offline-Warteschlange', () => {
  it('speichert eine ganze Umordnung atomar und erhält sie nach erneutem Öffnen', async () => {
    const user = await local();
    const state = await queueCategoryOrder(user, 'c', 'a');
    expect(state.queue).toHaveLength(1);
    expect(state.queue[0]).toMatchObject({
      entity: 'category',
      itemId: '*',
      kind: 'patch',
      categoryIds: ['c', 'a', 'b'],
      generation: 'categories-v1',
    });
    expect(ids(visibleCategories(state))).toEqual(['c', 'a', 'b']);
    expect(state.categories).toEqual(categories);
    expect(visibleItems(state)).toEqual([]);
    vi.resetModules();
    const reopened = await import('../src/client/offline');
    expect(ids(reopened.visibleCategories(await reopened.readState(user)))).toEqual([
      'c',
      'a',
      'b',
    ]);
  });
  it('verliert bei parallelen lokalen Umordnungen keine Operation', async () => {
    const user = await local();
    await Promise.all([queueCategoryOrder(user, 'c', 'a'), queueCategoryOrder(user, 'b', 'c')]);
    const state = await readState(user);
    expect(state.queue).toHaveLength(2);
    expect(ids(visibleCategories(state))).toEqual(state.queue.at(-1)?.categoryIds);
  });
  it('bewahrt den lokalen Entwurf bei entfernten Katalogänderungen und hängt neue Kategorien an', async () => {
    const user = await local();
    await queueCategoryOrder(user, 'c', 'a');
    const state = await acceptSync(
      user,
      snapshot({
        reset: false,
        cursor: 2,
        categories: [categories[0], categories[2], { id: 'd', name: 'Neu', sortOrder: 99 }],
      }),
    );
    expect(ids(visibleCategories(state))).toEqual(['c', 'a', 'd']);
    expect(state.queue).toHaveLength(1);
  });
  it('entfernt nur quittierte Reihenfolgen und behält später angefügte Änderungen', async () => {
    const user = await local();
    const sent = await queueCategoryOrder(user, 'c', 'a');
    await queueCategoryOrder(user, 'b', 'c');
    const state = await acceptSync(
      user,
      snapshot({
        reset: false,
        cursor: 3,
        categories: orderCategories(categories, ['c', 'a', 'b']),
        acknowledged: [sent.queue[0].id],
      }),
    );
    expect(state.queue).toHaveLength(1);
    expect(ids(visibleCategories(state))).toEqual(['b', 'c', 'a']);
    const final = await acceptSync(
      user,
      snapshot({
        reset: false,
        cursor: 4,
        categories: orderCategories(categories, ['b', 'c', 'a']),
        acknowledged: [state.queue[0].id],
      }),
    );
    expect(final.queue).toEqual([]);
    expect(ids(visibleCategories(final))).toEqual(['b', 'c', 'a']);
  });
  it('verwirft verspätete Katalogantworten und isoliert alte Generationen', async () => {
    const user = await local();
    await queueCategoryOrder(user, 'c', 'a');
    await acceptSync(user, snapshot({ reset: false, cursor: 10 }));
    const stale = await acceptSync(user, snapshot({ reset: false, cursor: 2, categories: [] }));
    expect(ids(visibleCategories(stale))).toEqual(['c', 'a', 'b']);
    const restored = await acceptSync(user, snapshot({ generation: 'restored', cursor: 12 }));
    expect(restored.queue).toEqual([]);
    expect(restored.quarantined).toHaveLength(1);
    expect(ids(visibleCategories(restored))).toEqual(['a', 'b', 'c']);
  });
  it('trennt Offline-Entwürfe verschiedener Benutzer', async () => {
    const first = await local(),
      second = await local();
    await queueCategoryOrder(first, 'c', 'a');
    expect(ids(visibleCategories(await readState(second)))).toEqual(['a', 'b', 'c']);
    await queueCategoryOrder(first, 'deleted', 'a');
    expect((await readState(first)).queue).toHaveLength(1);
  });
});
