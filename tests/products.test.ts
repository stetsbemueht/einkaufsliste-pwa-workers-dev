import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations } from './helpers/migrations';
import { handleProducts, safeImageUrl } from '../src/server/products';
import { handleData, validateBackup } from '../src/server/data';
import { HttpError } from '../src/server/security';
import type { AuthUser, Env } from '../src/server/env';
import type { ProductPatch, ProductLookup } from '../src/shared/product';
import type { Backup, SyncOperation, SyncResponse } from '../src/shared/model';

let mf: Miniflare;
let env: Env;
let generation: string;
const user: AuthUser = { id: 'test-admin', name: 'Test', role: 'admin', sessionId: 'test-session' };
const barcode = '04006381333931';
const productId = `gtin:${barcode}`;
beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default{fetch(){return new Response("ok")}}',
      d1Databases: ['DB'],
    }),
  );
  env = {
    DB: (await mf.getD1Database('DB')) as unknown as D1Database,
    ASSETS: {} as Fetcher,
    ORIGIN: 'http://localhost:8787',
    RP_ID: 'localhost',
  };
  await applyMigrations(env.DB);
});
afterAll(async () => {
  await mf?.dispose();
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const table of [
    'sync_operations',
    'shopping_items',
    'item_suggestions',
    'products',
    'product_lookup_cache',
    'categories',
    'stores',
    'sync_changes',
    'rate_limits',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  generation = crypto.randomUUID();
  await env.DB.prepare("UPDATE application_settings SET value=? WHERE key='generation'")
    .bind(generation)
    .run();
  await env.DB.prepare('INSERT INTO users VALUES(?,?,?,1,0)')
    .bind(user.id, user.name, user.role)
    .run();
  await env.DB.prepare(
    "INSERT INTO categories(id,name,sort_order) VALUES('dairy','Milchprodukte',0)",
  ).run();
});
async function call(path: string, body?: unknown): Promise<Response> {
  const request = new Request(`${env.ORIGIN}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', Origin: env.ORIGIN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    return (
      (await handleProducts(request, env, user)) ??
      (await handleData(request, env, user)) ??
      new Response('', { status: 404 })
    );
  } catch (error) {
    if (error instanceof HttpError)
      return new Response(JSON.stringify({ error: error.message }), { status: error.status });
    throw error;
  }
}
function operation(patch: Partial<ProductPatch> = {}, baseVersion = 0): SyncOperation {
  return {
    id: crypto.randomUUID(),
    itemId: productId,
    entity: 'product',
    kind: baseVersion ? 'patch' : 'create',
    generation,
    baseVersion,
    product: {
      barcode,
      barcodeFormat: 'EAN_13',
      name: 'Vollmilch 3,5 %',
      brand: 'Hersteller',
      packageSize: '1 l',
      categoryId: 'dairy',
      ...patch,
    },
  };
}
async function sync(operations: SyncOperation[]) {
  const result = await call('/api/sync', { operations });
  expect(result.status).toBe(200);
  return (await result.json()) as SyncResponse;
}
function upstream(name = 'Hersteller Vollmilch 3,5 %') {
  return new Response(
    JSON.stringify({
      status: 'success',
      product: {
        code: '4006381333931',
        product_name_de: name,
        brands: 'Hersteller',
        quantity: '1 l',
        categories_tags: ['en:milk'],
        image_front_small_url:
          'https://images.openfoodfacts.org/images/products/400/638/133/3931/front_de.1.200.jpg',
      },
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );
}

describe('Produktkatalog und atomare Offline-Operationen', () => {
  it('synchronisiert eine offline angelegte manuelle Zuordnung und gibt sie anderen Benutzern zurück', async () => {
    const op = operation();
    const result = await sync([op]);
    expect(result.acknowledged).toContain(op.id);
    expect(result.products?.[0]).toMatchObject({
      id: productId,
      barcode,
      name: 'Vollmilch 3,5 %',
      manuallyVerified: true,
      source: 'manual',
      version: 1,
    });
    const fetched = await call('/api/products/lookup', {
      barcode: '4006381333931',
      format: 'EAN_13',
    });
    expect(((await fetched.json()) as ProductLookup).product?.name).toBe('Vollmilch 3,5 %');
  });
  it('verarbeitet dieselbe Produktoperation nur einmal', async () => {
    const op = operation();
    await sync([op]);
    await sync([op]);
    const row = await env.DB.prepare(
      'SELECT count(*) n,max(version) version FROM products',
    ).first();
    expect(row).toEqual({ n: 1, version: 1 });
  });
  it('meldet konkurrierende Zuordnungen statt einen manuellen Entwurf still zu überschreiben', async () => {
    await sync([operation()]);
    const first = operation({ name: 'Erster Entwurf' }, 1);
    const second = operation({ name: 'Zweiter Entwurf' }, 1);
    const results = await Promise.all([sync([first]), sync([second])]);
    expect(results.flatMap((result) => result.conflicts ?? [])).toHaveLength(1);
    const conflict = results.flatMap((result) => result.conflicts ?? [])[0];
    expect(conflict.current?.name).toBe('Erster Entwurf');
    expect(results.flatMap((result) => result.acknowledged ?? [])).toContain(second.id);
  });
  it('verknüpft Barcode und Produkt mit normalen Einkaufsartikeln und erhält diese im Delta', async () => {
    const op = operation();
    const itemId = crypto.randomUUID();
    const initial = await sync([
      op,
      {
        id: crypto.randomUUID(),
        itemId,
        kind: 'create',
        generation,
        patch: { name: 'Milch', productId, barcode },
      },
    ]);
    expect(initial.items[0]).toMatchObject({ productId, barcode });
    const changed = await sync([operation({ name: 'Frische Milch' }, 1)]);
    expect(changed.products?.[0].name).toBe('Frische Milch');
    const delta = await call(`/api/sync?generation=${generation}&since=${initial.cursor}`);
    expect(((await delta.json()) as SyncResponse).products?.[0].name).toBe('Frische Milch');
  });
  it('lehnt eine Zuordnung aus einer früheren Generation ab', async () => {
    const op = operation();
    op.generation = 'old';
    expect((await call('/api/sync', { operations: [op] })).status).toBe(409);
  });
  it('validiert Prüfziffer und Operationsfelder auf dem Server', async () => {
    expect((await call('/api/products/lookup', { barcode: '4006381333932' })).status).toBe(400);
    const op = operation();
    op.product = { ...op.product!, name: '<img src=x onerror=alert(1)>' };
    await sync([op]);
    expect((await env.DB.prepare('SELECT name FROM products').first())?.name).toContain('<img');
    const bad = {
      ...operation(),
      product: { ...operation().product, imageUrl: 'https://evil.example/image' },
    };
    expect((await call('/api/sync', { operations: [bad] })).status).toBe(400);
  });
});

describe('Externe Produkterkennung und Cache', () => {
  it('lässt ein verspätetes externes Ergebnis eine inzwischen manuell gespeicherte Zuordnung nicht überschreiben', async () => {
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        started?.();
        await waiting;
        return upstream();
      }),
    );
    const lookup = call('/api/products/lookup', { barcode });
    await ready;
    await sync([operation({ name: 'Bewusste eigene Zuordnung' })]);
    release?.();
    const response = (await (await lookup).json()) as ProductLookup;
    expect(response.product).toMatchObject({
      name: 'Bewusste eigene Zuordnung',
      manuallyVerified: true,
      source: 'manual',
    });
  });
  it('findet ein Produkt über die dokumentierte API und überträgt nur App-Identifikation', async () => {
    const fetcher = vi.fn(async () => upstream());
    vi.stubGlobal('fetch', fetcher);
    const result = (await (
      await call('/api/products/lookup', { barcode: '4006381333931', format: 'EAN_13' })
    ).json()) as ProductLookup;
    expect(result.product).toMatchObject({
      name: 'Vollmilch 3,5 %',
      packageSize: '1 l',
      categoryId: 'dairy',
      source: 'openfoodfacts',
      manuallyVerified: false,
    });
    const [url, options] = fetcher.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.hostname).toBe('world.openfoodfacts.org');
    expect(url.pathname).toContain('/api/v3/product/');
    expect(options.headers).toEqual({
      'User-Agent': `Einkaufsliste/1.1 (${env.ORIGIN})`,
      Accept: 'application/json',
    });
    expect(options.redirect).toBe('manual');
    await call('/api/products/lookup', { barcode });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('fragt nach einem unbekannten Barcode Beauty und Products als kostenlose Quellen ab', async () => {
    const hosts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL) => {
        hosts.push(input.hostname);
        return input.hostname === 'world.openproductsfacts.org'
          ? upstream('Allzweckreiniger')
          : new Response(JSON.stringify({ status: 0 }));
      }),
    );
    const result = (await (
      await call('/api/products/lookup', { barcode })
    ).json()) as ProductLookup;
    expect(result.product?.source).toBe('openproductsfacts');
    expect(hosts).toEqual([
      'world.openfoodfacts.org',
      'world.openbeautyfacts.org',
      'world.openproductsfacts.org',
    ]);
  });
  it('cached ein echtes negatives Ergebnis und vermeidet wiederholte externe Requests', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ status: 0 })));
    vi.stubGlobal('fetch', fetcher);
    const first = (await (await call('/api/products/lookup', { barcode })).json()) as ProductLookup;
    expect(first.reason).toBe('not_found');
    const second = (await (
      await call('/api/products/lookup', { barcode })
    ).json()) as ProductLookup;
    expect(second.cached).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('überschreibt manuelle Korrekturen nicht und behält die externe Lizenzprovenienz', async () => {
    const fetcher = vi.fn(async () => upstream());
    vi.stubGlobal('fetch', fetcher);
    await call('/api/products/lookup', { barcode });
    await sync([operation({ name: 'Meine Vollmilch' }, 1)]);
    await env.DB.prepare('UPDATE products SET expires_at=?').bind('2000-01-01T00:00:00.000Z').run();
    const result = (await (
      await call('/api/products/lookup', { barcode })
    ).json()) as ProductLookup;
    expect(result.product).toMatchObject({
      name: 'Meine Vollmilch',
      source: 'openfoodfacts',
      manuallyVerified: true,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('behält einen veralteten Katalogeintrag bei API-Ausfall', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => upstream()),
    );
    await call('/api/products/lookup', { barcode });
    await env.DB.prepare('UPDATE products SET expires_at=?').bind('2000-01-01T00:00:00.000Z').run();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network');
      }),
    );
    const result = (await (
      await call('/api/products/lookup', { barcode })
    ).json()) as ProductLookup;
    expect(result.stale).toBe(true);
    expect(result.product?.name).toBe('Vollmilch 3,5 %');
    expect(result.reason).toBe('unavailable');
  });
  it('begrenzt die externe Rate persistent und cachet Rate-Limits nicht als nicht gefunden', async () => {
    await env.DB.prepare('INSERT INTO rate_limits VALUES(?,12,?)')
      .bind('product:upstream:shared', Date.now() + 60_000)
      .run();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const result = (await (
      await call('/api/products/lookup', { barcode })
    ).json()) as ProductLookup;
    expect(result.reason).toBe('rate_limited');
    expect(fetcher).not.toHaveBeenCalled();
    expect((await env.DB.prepare('SELECT count(*) n FROM product_lookup_cache').first())?.n).toBe(
      0,
    );
  });
  it('begrenzt die Lookup-API pro angemeldetem Benutzer', async () => {
    await env.DB.prepare('INSERT INTO rate_limits VALUES(?,30,?)')
      .bind(`product:user:${user.id}`, Date.now() + 60_000)
      .run();
    expect((await call('/api/products/lookup', { barcode })).status).toBe(429);
  });
  it('meldet Timeouts ohne unvollständige negative Cache-Einträge', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: URL, options: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            options.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
          }),
      ),
    );
    const response = (await (
      await call('/api/products/lookup', { barcode })
    ).json()) as ProductLookup;
    expect(response.reason).toBe('timeout');
    expect(response.product).toBeNull();
    expect((await env.DB.prepare('SELECT count(*) n FROM product_lookup_cache').first())?.n).toBe(
      0,
    );
  }, 15000);
  it('verwirft zu große oder widersprüchliche externe Antworten', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(' '.repeat(262145))),
    );
    expect(
      ((await (await call('/api/products/lookup', { barcode })).json()) as ProductLookup).reason,
    ).toBe('invalid_data');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              status: 1,
              product: { code: '3017620422003', product_name: 'Falscher Barcode' },
            }),
          ),
      ),
    );
    expect(
      ((await (await call('/api/products/lookup', { barcode })).json()) as ProductLookup).product,
    ).toBeNull();
  });
  it('folgt keinen fremden Redirect-Zielen und erlaubt ausschließlich bekannte Bild-CDNs', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { Location: 'https://evil.example/internal' } }),
    );
    vi.stubGlobal('fetch', fetcher);
    await call('/api/products/lookup', { barcode });
    expect(fetcher.mock.calls).toHaveLength(3);
    expect(safeImageUrl('https://evil.example/images/products/123/front.jpg')).toBeNull();
    expect(
      safeImageUrl('https://images.openfoodfacts.org@evil.example/images/products/123/front.jpg'),
    ).toBeNull();
    expect(
      safeImageUrl('https://images.openfoodfacts.org/images/products/123/front.1.jpg'),
    ).toBeTruthy();
  });
});

describe('Produktdaten in Datensicherungen', () => {
  it('exportiert und importiert Katalog und Artikelreferenzen gemeinsam in einer neuen Generation', async () => {
    await sync([
      operation(),
      {
        id: crypto.randomUUID(),
        itemId: crypto.randomUUID(),
        kind: 'create',
        generation,
        patch: { name: 'Milch', barcode, productId },
      },
    ]);
    const backup = (await (await call('/api/backup')).json()) as Backup;
    expect(backup.schemaVersion).toBe(2);
    expect(backup.products).toHaveLength(1);
    const preview = (await (await call('/api/backup/preview', { backup })).json()) as object;
    const imported = await call('/api/backup/import', { backup, ...preview, confirm: true });
    expect(imported.status).toBe(200);
    const snapshot = (await (await call('/api/sync')).json()) as SyncResponse;
    expect(snapshot.products?.[0].generation).not.toBe(generation);
    expect(snapshot.items[0]).toMatchObject({ barcode, productId });
  });
  it('akzeptiert ältere Backups ohne Produktkatalog und prüft neue Referenzen', async () => {
    const backup = (await (await call('/api/backup')).json()) as Backup;
    const legacy = { ...backup, schemaVersion: 1 };
    delete legacy.products;
    expect(validateBackup(legacy).products).toEqual([]);
    const invalid = { ...backup, products: [{ id: productId, barcode: 'invalid' }] };
    expect(() => validateBackup(invalid)).toThrow(HttpError);
  });
  it('löscht Katalogreferenzen beim Kategorie-Löschen ohne Produkte oder Artikel zu verlieren', async () => {
    await sync([operation()]);
    const response = await handleData(
      new Request(`${env.ORIGIN}/api/categories/dairy`, { method: 'DELETE' }),
      env,
      user,
    );
    expect(response?.status).toBe(200);
    expect(
      (await env.DB.prepare('SELECT category_id FROM products').first())?.category_id,
    ).toBeNull();
  });
});
