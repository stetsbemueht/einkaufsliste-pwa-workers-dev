import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/client/api';
import {
  acceptSync,
  cacheLookup,
  enqueue,
  enqueueMany,
  readState,
  visibleItems,
  visibleProducts,
} from '../src/client/offline';
import { lookupProduct } from '../src/client/productLookup';
import type { Product, ProductLookup } from '../src/shared/product';
import { normalizeBarcode } from '../src/shared/product';
import type { SyncOperation, SyncResponse } from '../src/shared/model';

const generation = 'products-test-generation';
const rawBarcode = '4006381333931';
const barcode = normalizeBarcode(rawBarcode).barcode;
const now = Date.parse('2026-11-17T10:00:00.000Z');
const date = '2026-11-17T10:00:00.000Z';
function product(changes: Partial<Product> = {}): Product {
  return {
    id: `gtin:${barcode}`,
    barcode,
    barcodeFormat: 'EAN_13',
    name: 'Vollmilch 3,5 %',
    brand: 'Testmarke',
    packageSize: '1 l',
    categoryId: null,
    storeId: null,
    imageUrl: null,
    source: 'manual',
    sourceProductId: null,
    manuallyVerified: true,
    version: 1,
    createdAt: date,
    updatedAt: date,
    lastLookupAt: null,
    expiresAt: null,
    generation,
    ...changes,
  };
}
function snapshot(products: Product[] = [], changes: Partial<SyncResponse> = {}): SyncResponse {
  return { generation, cursor: 1, reset: true, items: [], products, hasMore: false, ...changes };
}
function productOperation(changes: Partial<SyncOperation> = {}): SyncOperation {
  return {
    id: crypto.randomUUID(),
    itemId: `gtin:${barcode}`,
    kind: 'create',
    entity: 'product',
    generation,
    baseVersion: 0,
    product: { barcode, barcodeFormat: 'EAN_13', name: 'Meine Milch', packageSize: '1 l' },
    ...changes,
  };
}
function itemOperation(): SyncOperation {
  return {
    id: crypto.randomUUID(),
    itemId: crypto.randomUUID(),
    kind: 'create',
    generation,
    patch: { name: 'Meine Milch', quantity: '1 l', barcode, productId: `gtin:${barcode}` },
  };
}
async function userWith(products: Product[] = []) {
  const user = crypto.randomUUID();
  await acceptSync(user, snapshot(products));
  return user;
}
afterEach(() => vi.restoreAllMocks());

describe('Produktinformationen und Offline-Warteschlange', () => {
  it('verwendet einen eigenen Produktdatensatz lokal ohne externen oder eigenen API-Aufruf', async () => {
    const milk = product();
    const user = await userWith([milk]);
    const request = vi.fn(async (): Promise<ProductLookup> => {
      throw new Error('API darf nicht aufgerufen werden');
    });
    const result = await lookupProduct(user, rawBarcode, undefined, true, request);
    expect(result.product).toEqual(milk);
    expect(result.cached).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });

  it('speichert eine Online-Erkennung und findet sie nach erneutem Öffnen auch offline', async () => {
    const user = await userWith();
    const milk = product({
      source: 'openfoodfacts',
      manuallyVerified: false,
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    });
    const request = vi.fn(async (): Promise<ProductLookup> => ({
      barcode,
      product: milk,
      cached: false,
    }));
    expect((await lookupProduct(user, rawBarcode, undefined, true, request)).product?.id).toBe(
      milk.id,
    );
    expect(request).toHaveBeenCalledExactlyOnceWith({ barcode: rawBarcode, format: 'EAN_13' });
    vi.resetModules();
    const reopened = await import('../src/client/productLookup');
    const offline = await reopened.lookupProduct(user, rawBarcode, undefined, false, request);
    expect(offline.product?.name).toBe(milk.name);
    expect(request).toHaveBeenCalledOnce();
  });

  it('findet eine noch nicht synchronisierte manuelle Zuordnung offline und kennt unbekannte Codes als manuellen Fallback', async () => {
    const user = await userWith();
    await enqueue(user, productOperation());
    const request = vi.fn(async (): Promise<ProductLookup> => {
      throw new Error('offline');
    });
    const known = await lookupProduct(user, rawBarcode, undefined, false, request);
    expect(known.product?.name).toBe('Meine Milch');
    expect(known.product?.manuallyVerified).toBe(true);
    const unknown = await lookupProduct(user, '96385074', 'EAN_8', false, request);
    expect(unknown.product).toBeNull();
    expect(unknown.message).toContain('selbst zuordnen');
    expect(request).not.toHaveBeenCalled();
  });

  it('behält abgelaufene externe Informationen offline als erkennbar veralteten Fallback', async () => {
    const milk = product({
      source: 'openfoodfacts',
      manuallyVerified: false,
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    const user = await userWith([milk]);
    const request = vi.fn();
    const result = await lookupProduct(user, rawBarcode, undefined, false, request);
    expect(result.product?.name).toBe(milk.name);
    expect(result.stale).toBe(true);
    expect(result.message).toContain('Offline');
    expect(request).not.toHaveBeenCalled();
  });

  it('begrenzt negative Suchergebnisse auf eine Stunde statt sie bei jedem Scan erneut anzufragen', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const user = await userWith();
    const request = vi.fn(async (): Promise<ProductLookup> => ({
      barcode,
      product: null,
      cached: false,
      reason: 'not_found',
    }));
    await lookupProduct(user, rawBarcode, undefined, true, request);
    clock.mockReturnValue(now + 59 * 60_000);
    const cached = await lookupProduct(user, rawBarcode, undefined, true, request);
    expect(cached.product).toBeNull();
    expect(cached.cached).toBe(true);
    expect(request).toHaveBeenCalledOnce();
    clock.mockReturnValue(now + 60 * 60_000 + 1);
    await lookupProduct(user, rawBarcode, undefined, true, request);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('speichert Produktzuordnung und zugehörigen Artikel gemeinsam oder bei falscher Generation gar nicht', async () => {
    const user = await userWith();
    const manual = productOperation();
    const item = itemOperation();
    await expect(
      enqueueMany(user, [manual, { ...item, generation: 'alte-generation' }]),
    ).rejects.toThrow(/wiederhergestellt/);
    expect((await readState(user)).queue).toEqual([]);
    await enqueueMany(user, [manual, item]);
    const state = await readState(user);
    expect(state.queue).toEqual([manual, item]);
    expect(visibleProducts(state)[0].barcode).toBe(barcode);
    expect(visibleItems(state)).toHaveLength(1);
    expect(visibleItems(state)[0]).toMatchObject({
      id: item.itemId,
      barcode,
      productId: manual.itemId,
    });
  });

  it('erhält beim CAS-Konflikt den vollständigen Entwurf trotz quittierter Operation', async () => {
    const user = await userWith();
    const operation = productOperation();
    await enqueue(user, operation);
    const published = product({ name: 'Anderswo bestätigte Milch', version: 2 });
    const response = snapshot([published], {
      cursor: 2,
      reset: false,
      acknowledged: [operation.id],
      conflicts: [
        {
          operationId: operation.id,
          barcode,
          message: 'Zuordnung wurde auf einem anderen Gerät geändert.',
          current: published,
        },
      ],
    });
    await acceptSync(user, response, generation);
    await acceptSync(user, response, generation);
    const state = await readState(user);
    expect(state.queue).toEqual([]);
    expect(state.productConflicts).toHaveLength(1);
    expect(state.productConflicts[0].operation.product?.name).toBe('Meine Milch');
    expect(state.productConflicts[0].current?.version).toBe(2);
    expect(visibleProducts(state)[0].name).toBe('Anderswo bestätigte Milch');
  });

  it('überlagert eine neuere bestätigte Zuordnung nicht mit einem Entwurf zu einer alten Version', async () => {
    const user = await userWith([product({ name: 'Bestätigte neue Milch', version: 3 })]);
    await enqueue(user, productOperation({ kind: 'patch', baseVersion: 1 }));
    const state = await readState(user);
    expect(visibleProducts(state)[0].name).toBe('Bestätigte neue Milch');
    expect(state.queue[0].product?.name).toBe('Meine Milch');
  });

  it('quarantänisiert Produkt- und Artikeloperationen nach Import und entfernt den Lookupcache', async () => {
    const user = await userWith();
    await cacheLookup(
      user,
      { barcode, product: null, cached: false, reason: 'not_found' },
      generation,
    );
    const operations = [productOperation(), itemOperation()];
    await enqueueMany(user, operations);
    await acceptSync(
      user,
      snapshot([], { generation: 'restored-generation', cursor: 10 }),
      generation,
    );
    const state = await readState(user);
    expect(state.queue).toEqual([]);
    expect(state.quarantined).toEqual(operations);
    expect(state.productCache).toEqual([]);
    expect(state.products).toEqual([]);
    expect(state.generation).toBe('restored-generation');
  });

  it('übernimmt kein verspätetes Lookup-Ergebnis aus der Generation vor einer Wiederherstellung', async () => {
    const user = await userWith();
    await acceptSync(
      user,
      snapshot([], { generation: 'restored-generation', cursor: 10 }),
      generation,
    );
    await cacheLookup(user, { barcode, product: product(), cached: false }, generation);
    expect((await readState(user)).productCache).toEqual([]);
    expect((await readState(user)).products).toEqual([]);
  });

  it('behält lokale Entwürfe bei Sessionablauf und meldet nötige erneute Anmeldung', async () => {
    const user = await userWith();
    const pending = productOperation();
    await enqueue(user, pending);
    const request = vi.fn(async (): Promise<ProductLookup> => {
      throw new ApiError(401, 'Bitte erneut anmelden.');
    });
    const result = await lookupProduct(user, '96385074', 'EAN_8', true, request);
    expect(result.requiresAuth).toBe(true);
    expect(result.message).toContain('Eingaben bleiben erhalten');
    expect((await readState(user)).queue).toEqual([pending]);
    expect(visibleProducts(await readState(user))[0].name).toBe('Meine Milch');
  });

  it('erhält bekannte Produktdaten bei Lookup-Timeout und exponiert keinen technischen Fehler', async () => {
    const milk = product({
      source: 'openfoodfacts',
      manuallyVerified: false,
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    const user = await userWith([milk]);
    const request = vi.fn(async (): Promise<ProductLookup> => ({
      barcode,
      product: null,
      cached: false,
      reason: 'timeout',
      message: 'Die Produktdatenbank antwortet gerade nicht.',
    }));
    const result = await lookupProduct(user, rawBarcode, undefined, true, request);
    // A failed refresh should not remove useful data from the local catalog.
    expect((await readState(user)).products[0]).toEqual(milk);
    expect(result.reason).toBe('timeout');
  });

  it('lädt ältere IndexedDB-Datensätze ohne Produktfelder ohne Verlust vorhandener Artikeloperationen', async () => {
    const user = crypto.randomUUID();
    // Simulate a persisted v1 application state, not a new product-aware snapshot.
    const db = await openDB('einkaufsliste-offline-v1', 1);
    const operation = itemOperation();
    await db.put('users', {
      userId: user,
      generation,
      cursor: 4,
      items: [],
      categories: [],
      stores: [],
      suggestions: [],
      queue: [operation],
      quarantined: [],
    });
    db.close();
    const state = await readState(user);
    expect(state.products).toEqual([]);
    expect(state.productCache).toEqual([]);
    expect(state.productConflicts).toEqual([]);
    expect(state.queue).toEqual([operation]);
    await enqueue(user, productOperation());
    expect((await readState(user)).queue).toHaveLength(2);
  });

  it('lässt ein externes Lookup keine bestätigte manuelle Zuordnung ersetzen', async () => {
    const manual = product({ name: 'Unsere bewusst bestätigte Milch', version: 4 });
    const user = await userWith([manual]);
    const external = product({
      name: 'Falscher externer Name',
      source: 'openfoodfacts',
      manuallyVerified: false,
      version: 4,
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    });
    await cacheLookup(user, { barcode, product: external, cached: false }, generation);
    expect(visibleProducts(await readState(user))[0].name).toBe(manual.name);
    const request = vi.fn();
    expect((await lookupProduct(user, rawBarcode, undefined, true, request)).product?.name).toBe(
      manual.name,
    );
    expect(request).not.toHaveBeenCalled();
  });
});
