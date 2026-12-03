import { readFile } from 'node:fs/promises';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, migrationStatements } from './helpers/migrations';
import { handleData, validateBackup } from '../src/server/data';
import { HttpError } from '../src/server/security';
import type { AuthUser, Env } from '../src/server/env';
import {
  findSuggestions,
  normalizeName,
  sortItems,
  type Backup,
  type ShoppingItem,
  type SyncOperation,
  type SyncResponse,
} from '../src/shared/model';

let mf: Miniflare;
let env: Env;
let generation: string;
const alice: AuthUser = { id: 'alice', name: 'Alex', role: 'admin', sessionId: 'session-alice' };
const bob: AuthUser = { id: 'bob', name: 'Sam', role: 'member', sessionId: 'session-bob' };
const origin = 'http://localhost:8787';

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {fetch(){return new Response("ok")}}',
      d1Databases: ['DB'],
    }),
  );
  env = {
    DB: (await mf.getD1Database('DB')) as unknown as D1Database,
    ASSETS: {} as Fetcher,
    RP_ID: 'localhost',
    ORIGIN: origin,
  };
  await applyMigrations(env.DB);
  expect(
    (await env.DB.prepare('SELECT COUNT(*) AS n FROM categories').first<{ n: number }>())?.n,
  ).toBe(11);
});
afterAll(async () => {
  await mf?.dispose();
});
beforeEach(async () => {
  for (const table of [
    'sync_operations',
    'shopping_items',
    'item_suggestions',
    'products',
    'product_lookup_cache',
    'categories',
    'stores',
    'sync_changes',
    'import_guards',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  generation = crypto.randomUUID();
  await env.DB.prepare("UPDATE application_settings SET value=? WHERE key='generation'")
    .bind(generation)
    .run();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users VALUES('alice','Alex','admin',1,0),('bob','Sam','member',1,0)",
    ),
    env.DB.prepare(
      "INSERT INTO categories(id,name,sort_order,icon) VALUES('fruit','Obst und Gemüse',0,'🥕'),('dairy','Milchprodukte',1,'🥛')",
    ),
    env.DB.prepare(
      "INSERT INTO stores(id,name,sort_order,is_default) VALUES('edeka','Edeka',0,1),('rewe','Rewe',1,0)",
    ),
  ]);
});

async function call(
  path: string,
  body?: unknown,
  user = alice,
  method = body === undefined ? 'GET' : 'POST',
): Promise<Response> {
  try {
    return (
      (await handleData(
        new Request(`${origin}${path}`, {
          method,
          headers: { 'Content-Type': 'application/json', Origin: origin },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        env,
        user,
      )) ?? new Response('', { status: 404 })
    );
  } catch (error) {
    if (error instanceof HttpError) return new Response(error.message, { status: error.status });
    throw error;
  }
}
function operation(
  itemId: string,
  kind: SyncOperation['kind'],
  patch?: SyncOperation['patch'],
  baseVersion?: number,
): SyncOperation {
  return {
    id: crypto.randomUUID(),
    itemId,
    kind,
    patch,
    generation,
    ...(baseVersion === undefined ? {} : { baseVersion }),
  };
}
async function send(operations: SyncOperation[], user = alice, cursor = 0): Promise<SyncResponse> {
  const response = await call(
    `/api/sync?generation=${generation}&since=${cursor}`,
    { operations, protocolVersion: 2 },
    user,
  );
  expect(response.status).toBe(200);
  return response.json() as Promise<SyncResponse>;
}
async function getItem(id: string): Promise<ShoppingItem> {
  const snapshot = (await (await call('/api/sync')).json()) as SyncResponse;
  return snapshot.items.find((entry) => entry.id === id)!;
}

describe('globale Kategorieoperationen', () => {
  it('erhält bei Migration 0007 vorhandene Belege, Konflikte, Artikel und Änderungsstände', async () => {
    const isolated = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: 'export default {fetch(){return new Response("ok")}}',
        d1Databases: ['DB'],
      }),
    );
    try {
      const DB = (await isolated.getD1Database('DB')) as unknown as D1Database;
      for (const migration of [
        '0001_initial.sql',
        '0002_products.sql',
        '0003_auth_modes.sql',
        '0004_shopping_features.sql',
        '0005_item_conflicts.sql',
        '0006_product_classification.sql',
      ]) {
        const sql = await readFile(new URL(`../migrations/${migration}`, import.meta.url), 'utf8');
        await DB.batch(migrationStatements(sql).map((statement) => DB.prepare(statement)));
      }
      await DB.prepare("INSERT INTO users VALUES('migration-user','Test','admin',1,0)").run();
      const gen = (await DB.prepare(
        "SELECT value FROM application_settings WHERE key='generation'",
      ).first<{ value: string }>())!.value;
      const receipt = crypto.randomUUID();
      await DB.prepare(
        "INSERT INTO sync_operations(id,actor_id,item_id,kind,patch,generation,created_at,worker_protocol) VALUES(?,'migration-user',?,'create',?,?,'2026-12-03T00:00:00Z',2)",
      )
        .bind(
          receipt,
          crypto.randomUUID(),
          JSON.stringify({ name: 'Migration', normalizedName: 'migration' }),
          gen,
        )
        .run();
      await DB.prepare(
        "UPDATE sync_operations SET conflict='product-conflict',duplicate='{}',item_conflict='{}',allow_duplicate=1,completed_only=1,undo_of='historic-undo',base_version=7 WHERE id=?",
      )
        .bind(receipt)
        .run();
      const tables = ['sync_operations', 'shopping_items', 'sync_changes', 'categories'];
      const before = await Promise.all(
        tables.map((table) => DB.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()),
      );
      const sql = await readFile(
        new URL('../migrations/0007_category_order.sql', import.meta.url),
        'utf8',
      );
      await DB.batch(migrationStatements(sql).map((statement) => DB.prepare(statement)));
      const after = await Promise.all(
        tables.map((table) => DB.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()),
      );
      expect(after.map((result) => result.results)).toEqual(before.map((result) => result.results));
      expect((await DB.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
      expect(
        (
          await DB.prepare(
            "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='sync_operations'",
          ).all()
        ).results,
      ).toHaveLength(6);
    } finally {
      await isolated.dispose();
    }
  });
  function reorder(categoryIds = ['dairy', 'fruit']): SyncOperation {
    return {
      id: crypto.randomUUID(),
      itemId: '*',
      entity: 'category',
      kind: 'patch',
      generation,
      categoryIds,
    };
  }
  it('speichert global für alle Benutzer und überträgt den Katalog per Delta ohne Artikeländerung', async () => {
    const id = await create('Apfel', { categoryId: 'fruit', storeId: 'edeka', sortOrder: 71 });
    const before = await getItem(id);
    const initial = await send([]);
    const change = reorder();
    const result = await send([change], bob, initial.cursor);
    expect(result.acknowledged).toEqual([change.id]);
    expect(result.categories?.map((c) => c.id)).toEqual(['dairy', 'fruit']);
    expect(result.items).toEqual([]);
    expect(await getItem(id)).toEqual(before);
    const other = await send([], alice, initial.cursor);
    expect(other.categories).toEqual(result.categories);
    const backup = (await (await call('/api/backup')).json()) as Backup;
    expect(backup.categories.map((c) => c.id)).toEqual(['dairy', 'fruit']);
  });
  it('wendet Wiederholungen nicht erneut an, auch nach einer späteren fremden Umordnung', async () => {
    const first = reorder();
    await send([first]);
    await send([reorder(['fruit', 'dairy'])], bob);
    const current = await send([]);
    const retry = await send([first], alice, current.cursor);
    expect(retry.acknowledged).toEqual([first.id]);
    expect(retry.cursor).toBe(current.cursor);
    expect(retry.categories?.map((c) => c.id)).toEqual(['fruit', 'dairy']);
    expect((await send([])).categories?.map((c) => c.id)).toEqual(['fruit', 'dairy']);
  });
  it('ignoriert gelöschte IDs, hängt unbekannte Kategorien an und legt neue Kategorien ans Ende', async () => {
    await call('/api/categories', { name: 'Zwischenzeitlich neu', sortOrder: -100 });
    const result = await send([reorder(['deleted', 'dairy', 'fruit'])]);
    expect(result.categories?.map((c) => c.name)).toEqual([
      'Milchprodukte',
      'Obst und Gemüse',
      'Zwischenzeitlich neu',
    ]);
    expect(result.categories?.map((c) => c.sortOrder)).toEqual([0, 1, 2]);
    await call('/api/categories', { name: 'Ganz neu' });
    const final = await send([]);
    expect(final.categories?.map((c) => c.name)).toEqual([
      'Milchprodukte',
      'Obst und Gemüse',
      'Zwischenzeitlich neu',
      'Ganz neu',
    ]);
  });
  it('behält eine vollständige Reihenfolge bei mehreren konkurrierenden Operationen', async () => {
    await send([reorder(), reorder(['fruit', 'dairy']), reorder()], bob);
    const categories = (await send([])).categories!;
    expect(categories.map((c) => c.id)).toEqual(['dairy', 'fruit']);
    expect(categories.map((c) => c.sortOrder)).toEqual([0, 1]);
  });
  it.each([
    { categoryIds: ['fruit', 'fruit'] },
    { categoryIds: [''] },
    { categoryIds: [null] },
    { categoryIds: Array.from({ length: 501 }, (_, i) => String(i)) },
    { storeId: 'edeka' },
    { patch: { sortOrder: 1 } },
    { kind: 'delete' },
    { itemId: 'fruit' },
  ])('weist ungültige oder geschäftsbezogene Reihenfolgen zurück: %j', async (patch) => {
    expect(
      (await call('/api/sync', { protocolVersion: 2, operations: [{ ...reorder(), ...patch }] }))
        .status,
    ).toBe(400);
    expect((await send([])).categories?.map((c) => c.id)).toEqual(['fruit', 'dairy']);
  });
  it('weist alte Generationen ohne Quittierung zurück', async () => {
    const pending = { ...reorder(), generation: 'previous-generation' };
    expect((await call('/api/sync', { protocolVersion: 2, operations: [pending] })).status).toBe(
      409,
    );
    expect(
      await env.DB.prepare('SELECT id FROM sync_operations WHERE id=?').bind(pending.id).first(),
    ).toBeNull();
  });
  it('liefert bei Quittierung auch über mehrere Delta-Seiten die aktuelle Reihenfolge', async () => {
    const id = await create('Delta Brot');
    const initial = await send([]);
    const item = await getItem(id);
    await env.DB.batch(
      Array.from({ length: 101 }, () =>
        env.DB.prepare(
          "INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('item',?,?,?)",
        ).bind(id, JSON.stringify(item), generation),
      ),
    );
    const change = reorder();
    const result = await send([change], alice, initial.cursor);
    expect(result.hasMore).toBe(true);
    expect(result.acknowledged).toEqual([change.id]);
    expect(result.categories?.map((c) => c.id)).toEqual(['dairy', 'fruit']);
  });
  it('liefert beim Vorschlagsreset trotz Delta-Seitengrenze sofort die leere Vorschlagsliste', async () => {
    const id = await create('Nudeln Testmix');
    const initial = await send([]);
    const old = await getItem(id);
    await env.DB.batch(
      Array.from({ length: 101 }, () =>
        env.DB.prepare(
          "INSERT INTO sync_changes(entity_type,entity_id,payload,generation) VALUES('item',?,?,?)",
        ).bind(id, JSON.stringify(old), generation),
      ),
    );
    const reset: SyncOperation = {
      id: crypto.randomUUID(),
      entity: 'suggestion',
      itemId: '*',
      kind: 'delete',
      generation,
    };
    const result = await send([reset], alice, initial.cursor);
    expect(result.hasMore).toBe(true);
    expect(result.acknowledged).toEqual([reset.id]);
    expect(result.suggestions).toEqual([]);
    expect(await getItem(id)).toEqual(old);
    const otherFirstPage = await send([], bob, initial.cursor);
    expect(otherFirstPage.hasMore).toBe(true);
    expect((await send([], bob, otherFirstPage.cursor)).suggestions).toEqual([]);
    await create('Nach dem Reset');
    const retry = await send([reset], alice, result.cursor);
    expect(retry.suggestions?.map((s) => s.name)).toEqual(['Nach dem Reset']);
  });
});
async function create(name = 'Milch', patch: SyncOperation['patch'] = {}): Promise<string> {
  const id = crypto.randomUUID();
  await send([
    operation(id, 'create', {
      name,
      quantity: '1 l',
      categoryId: 'dairy',
      storeId: 'edeka',
      ...patch,
    }),
  ]);
  return id;
}

describe('gelernte Klassifikation in D1', () => {
  it('exportiert die letzte bestätigte Regel einschließlich entfernter Alternativen statt alter gelöschter Lernkopien', async () => {
    const a = await create('Joghurt', {
      classification: {
        mode: 'general',
        confirmed: true,
        categoryConfirmed: false,
        acceptedBarcodes: ['04006381333931'],
      },
    });
    await send([operation(a, 'delete', undefined, (await getItem(a)).version)]);
    const b = await create('Joghurt', {
      classification: {
        mode: 'specific',
        confirmed: true,
        categoryConfirmed: false,
        acceptedBarcodes: [],
      },
    });
    await send([operation(b, 'delete', undefined, (await getItem(b)).version)]);
    const backup = (await (await call('/api/backup')).json()) as Backup;
    expect(backup.items.filter((i) => i.name === 'Joghurt').map((i) => i.id)).toEqual([b]);
    expect(validateBackup(backup).items[0].classification?.acceptedBarcodes).toEqual([]);
  });
  it('synchronisiert bestätigte Kategorien und Alternativen auch als Delta, idempotent', async () => {
    const classification = {
      mode: 'general' as const,
      categoryConfirmed: true,
      acceptedBarcodes: ['04006381333931'],
    };
    const id = await create('Joghurt', { classification });
    const first = await getItem(id);
    expect(first.classification).toEqual(classification);
    const cursor = (await send([])).cursor;
    const edit = operation(
      id,
      'patch',
      { classification: { ...classification, acceptedBarcodes: [] } },
      first.version,
    );
    await send([edit]);
    await send([edit]);
    const delta = await send([], bob, cursor);
    expect(delta.items.find((i) => i.id === id)?.classification?.acceptedBarcodes).toEqual([]);
    expect((await getItem(id)).version).toBe(first.version + 1);
  });
  it('bewahrt konkurrierende Korrekturen als Entwurf statt manuelle Zuordnungen zu überschreiben', async () => {
    const c = { mode: 'general' as const, categoryConfirmed: true, acceptedBarcodes: [] };
    const id = await create('Milch', { classification: c });
    const v = (await getItem(id)).version;
    await send([operation(id, 'patch', { classification: { ...c, mode: 'specific' } }, v)]);
    const rejected = await send(
      [
        operation(
          id,
          'patch',
          { classification: { ...c, acceptedBarcodes: ['04006381333931'] } },
          v,
        ),
      ],
      bob,
    );
    expect(rejected.itemConflicts).toHaveLength(1);
    expect((await getItem(id)).classification?.mode).toBe('specific');
  });
  it('erhält Lerninformationen im Backup und nach Import ohne alte Undo-Rechte', async () => {
    const id = await create('Milch', {
      classification: {
        mode: 'general',
        categoryConfirmed: true,
        acceptedBarcodes: ['04006381333931'],
      },
    });
    await send([operation(id, 'delete', undefined, (await getItem(id)).version)]);
    const backup = (await (await call('/api/backup')).json()) as Backup;
    expect(backup.items.find((i) => i.id === id)?.classification?.acceptedBarcodes).toEqual([
      '04006381333931',
    ]);
    expect(
      validateBackup(backup).items.find((i) => i.id === id)?.classification?.categoryConfirmed,
    ).toBe(true);
    const preview = (await (await call('/api/backup/preview', { backup })).json()) as {
      digest: string;
      expectedGeneration: string;
    };
    expect((await call('/api/backup/import', { backup, ...preview, confirm: true })).status).toBe(
      200,
    );
    expect((await getItem(id)).classification?.acceptedBarcodes).toEqual(['04006381333931']);
    expect((await getItem(id)).lastOperationId).toBeNull();
  });
  it('verweigert ungültige Zuordnungen und unversionierte Korrekturen', async () => {
    const id = await create();
    expect(
      (
        await call('/api/sync', {
          protocolVersion: 2,
          operations: [
            operation(id, 'patch', {
              classification: { mode: 'general', categoryConfirmed: true, acceptedBarcodes: [] },
            }),
          ],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call('/api/sync', {
          protocolVersion: 2,
          operations: [
            operation(
              id,
              'patch',
              {
                classification: {
                  mode: 'general',
                  categoryConfirmed: true,
                  acceptedBarcodes: ['invalid'],
                },
              },
              1,
            ),
          ],
        })
      ).status,
    ).toBe(400);
  });
});

describe('atomare D1-Synchronisierung und Konfliktfälle', () => {
  it('1: Zwei Benutzer können gleichzeitig unterschiedliche Artikel hinzufügen', async () => {
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await Promise.all([
      send([operation(first, 'create', { name: 'Milch' })]),
      send([operation(second, 'create', { name: 'Äpfel' })], bob),
    ]);
    const snapshot = (await (await call('/api/sync')).json()) as SyncResponse;
    expect(snapshot.items.map((entry) => entry.id).sort()).toEqual([first, second].sort());
    expect(snapshot.items.find((entry) => entry.id === second)?.createdBy).toBe('bob');
  });

  it('2: Eine offline vorbereitete Feldänderung wird beim Wiederverbinden angewendet', async () => {
    const id = await create();
    const offline = operation(id, 'patch', { quantity: '3 Packungen' });
    await send([operation(id, 'patch', { name: 'Hafermilch' })], bob);
    await send([offline]);
    expect(await getItem(id)).toMatchObject({
      name: 'Hafermilch',
      quantity: '3 Packungen',
      version: 3,
    });
  });

  it('3: Löschen gewinnt gegen ältere Offline-Änderungen und Wiederherstellen ist explizit versioniert', async () => {
    const id = await create();
    const stale = operation(id, 'patch', { name: 'Alte Milch' });
    await send([operation(id, 'delete')], bob);
    await send([stale]);
    let value = await getItem(id);
    expect(value.deleted).toBe(true);
    expect(value.name).toBe('Milch');
    await send([operation(id, 'restore', {}, 1)]);
    expect((await getItem(id)).deleted).toBe(true);
    await send([operation(id, 'restore', {}, value.version)]);
    value = await getItem(id);
    expect(value.deleted).toBe(false);
    await send([operation(id, 'delete')]);
    await send([operation(id, 'restore', {}, value.version)]);
    expect((await getItem(id)).deleted).toBe(true);
  });

  it('4: Abhaken und Mengenänderung werden unabhängig zusammengeführt', async () => {
    const id = await create();
    await Promise.all([
      send([operation(id, 'patch', { completed: true })]),
      send([operation(id, 'patch', { quantity: '500 g' })], bob),
    ]);
    expect(await getItem(id)).toMatchObject({ completed: true, quantity: '500 g', version: 3 });
  });

  it('5: Mehrfach übertragene Operationen erzeugen weder Artikel- noch Vorschlagsduplikate', async () => {
    const id = crypto.randomUUID();
    const change = operation(id, 'create', { name: '  MILCH  ', quantity: '2 l' });
    const results = await Promise.all([send([change]), send([change]), send([change])]);
    expect(results.every((result) => result.acknowledged?.includes(change.id))).toBe(true);
    expect((await getItem(id)).version).toBe(1);
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM sync_operations').first<{ n: number }>())?.n,
    ).toBe(1);
    const suggestions = results[results.length - 1].suggestions!;
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({ normalizedName: 'milch', useCount: 1 });
  });

  it('6: Auch nach mehreren Tagen bleiben Deltas und Tombstones abrufbar', async () => {
    const id = await create();
    const first = (await (await call('/api/sync')).json()) as SyncResponse;
    await send([operation(id, 'delete')], bob);
    await env.DB.prepare("UPDATE sync_operations SET created_at='2026-01-01T00:00:00.000Z'").run();
    const delta = (await (
      await call(`/api/sync?since=${first.cursor}&generation=${generation}`)
    ).json()) as SyncResponse;
    expect(delta.reset).toBe(false);
    expect(delta.items).toHaveLength(1);
    expect(delta.items[0].deleted).toBe(true);
    expect(delta.cursor).toBeGreaterThan(first.cursor);
  });

  it('7: Verlorene Antwort nach Commit wird durch Wiederholung sicher bestätigt', async () => {
    const id = await create();
    const change = operation(id, 'patch', { quantity: '7' });
    await send([change]); // The server commits; simulate a dropped acknowledgement.
    const retry = await send([change]);
    expect(retry.acknowledged).toEqual([change.id]);
    expect(await getItem(id)).toMatchObject({ quantity: '7', version: 2 });
  });

  it('8: Sortierkonflikte folgen Serverreihenfolge; gleiche Werte werden mit ID sortiert', async () => {
    const a = await create('Äpfel');
    const b = await create('Bananen');
    await send([
      operation(a, 'patch', { sortOrder: 100 }),
      operation(b, 'patch', { sortOrder: 0 }),
    ]);
    await send(
      [operation(a, 'patch', { sortOrder: 0 }), operation(b, 'patch', { sortOrder: 100 })],
      bob,
    );
    expect(sortItems([await getItem(b), await getItem(a)]).map((entry) => entry.id)).toEqual([
      a,
      b,
    ]);
    await send([operation(b, 'patch', { sortOrder: 0 })]);
    expect(sortItems([await getItem(b), await getItem(a)]).map((entry) => entry.id)).toEqual(
      [a, b].sort(),
    );
  });

  it('erstellt auch für ein unbekanntes gelöschtes Objekt einen dauerhaften Tombstone', async () => {
    const id = crypto.randomUUID();
    await send([operation(id, 'delete')]);
    await send([operation(id, 'create', { name: 'Veralteter Offline-Artikel' })]);
    expect((await getItem(id)).deleted).toBe(true);
  });

  it('pollt unveränderte Listen ohne vollständige Katalog- und Vorschlagsdaten', async () => {
    const initial = (await (await call('/api/sync')).json()) as SyncResponse;
    const queriedSQL: string[] = [];
    const countedEnv: Env = {
      ...env,
      DB: {
        prepare(sql: string) {
          queriedSQL.push(sql);
          return env.DB.prepare(sql);
        },
        batch(statements: D1PreparedStatement[]) {
          return env.DB.batch(statements);
        },
      } as unknown as D1Database,
    };
    const response = await handleData(
      new Request(`${origin}/api/sync?since=${initial.cursor}&generation=${generation}`),
      countedEnv,
      alice,
    );
    const delta = (await response!.json()) as SyncResponse;
    expect(delta).toMatchObject({
      reset: false,
      items: [],
      hasMore: false,
      cursor: initial.cursor,
    });
    expect(delta.categories).toBeUndefined();
    expect(delta.stores).toBeUndefined();
    expect(delta.suggestions).toBeUndefined();
    expect(queriedSQL).toHaveLength(2);
    expect(
      queriedSQL.some((sql) => /FROM (?:categories|stores|item_suggestions)\b/iu.test(sql)),
    ).toBe(false);
  });

  it('validiert IDs, Feldtypen, Operationsnamen und kleine Batchgrößen', async () => {
    const id = crypto.randomUUID();
    for (const invalid of [
      { ...operation(id, 'patch'), id: 'bad' },
      { ...operation(id, 'patch'), patch: { completed: 'true' } },
      { ...operation(id, 'patch'), patch: { name: '' } },
      { ...operation(id, 'patch'), kind: 'nonsense' },
    ]) {
      expect((await call('/api/sync', { operations: [invalid] })).status).toBe(400);
    }
    expect(
      (
        await call('/api/sync', {
          operations: Array.from({ length: 6 }, () => operation(id, 'delete')),
        })
      ).status,
    ).toBe(400);
  });

  it('entscheidet dasselbe Feld nach Servereingang und lässt nullable Felder explizit leeren', async () => {
    const id = await create();
    await send([operation(id, 'patch', { quantity: '2 l' })]);
    await send([operation(id, 'patch', { quantity: '3 l', categoryId: null, storeId: null })], bob);
    expect(await getItem(id)).toMatchObject({
      quantity: '3 l',
      categoryId: null,
      storeId: null,
      updatedBy: 'bob',
      version: 3,
    });
  });

  it('liefert große Änderungsmengen in lückenlosen monotonen Seiten', async () => {
    const id = await create();
    const initial = (await (await call('/api/sync')).json()) as SyncResponse;
    for (let batch = 0; batch < 21; batch++)
      await send(
        Array.from({ length: 5 }, (_, index) =>
          operation(id, 'patch', { completed: (batch * 5 + index) % 2 === 0 }),
        ),
      );
    const first = (await (
      await call(`/api/sync?generation=${generation}&since=${initial.cursor}`)
    ).json()) as SyncResponse;
    expect(first.hasMore).toBe(true);
    expect(first.items[0].version).toBe(101);
    const second = (await (
      await call(`/api/sync?generation=${generation}&since=${first.cursor}`)
    ).json()) as SyncResponse;
    expect(second.hasMore).toBe(false);
    expect(second.items[0].version).toBe(106);
    expect(second.cursor).toBeGreaterThan(first.cursor);
  });
});

describe('Kategorien, Geschäfte und lokale Vorschläge', () => {
  it('unterstützt Katalog-CRUD, Umbenennen, Sortierung und Standardgeschäft', async () => {
    const response = await call('/api/categories', { name: 'Garten', icon: '🌿', sortOrder: 20 });
    expect(response.status).toBe(201);
    const entry = (await response.json()) as { id: string };
    expect(
      (await call(`/api/categories/${entry.id}`, { name: 'Balkon', sortOrder: 1 }, alice, 'PATCH'))
        .status,
    ).toBe(200);
    expect((await call('/api/stores/rewe', { isDefault: true }, alice, 'PATCH')).status).toBe(200);
    const stores = (await (await call('/api/stores')).json()) as {
      id: string;
      isDefault: boolean;
    }[];
    expect(stores.filter((entry) => entry.isDefault).map((entry) => entry.id)).toEqual(['rewe']);
    expect((await call('/api/stores/missing', { isDefault: true }, alice, 'PATCH')).status).toBe(
      404,
    );
    expect(
      ((await (await call('/api/stores')).json()) as { id: string; isDefault: boolean }[])
        .filter((entry) => entry.isDefault)
        .map((entry) => entry.id),
    ).toEqual(['rewe']);
    expect((await call('/api/stores', { name: 'REWE' })).status).toBe(409);
  });

  it('löscht Kategorien und Geschäfte ohne Artikelverlust und synchronisiert neue Versionen', async () => {
    const id = await create();
    const first = (await (await call('/api/sync')).json()) as SyncResponse;
    await call('/api/categories/dairy', undefined, bob, 'DELETE');
    await call('/api/stores/edeka', undefined, bob, 'DELETE');
    expect(await getItem(id)).toMatchObject({
      deleted: false,
      categoryId: null,
      storeId: null,
      version: 3,
      updatedBy: 'bob',
    });
    const delta = (await (
      await call(`/api/sync?generation=${generation}&since=${first.cursor}`)
    ).json()) as SyncResponse;
    expect(delta.categories?.map((entry) => entry.id)).toEqual(['fruit']);
    expect(delta.stores?.map((entry) => entry.id)).toEqual(['rewe']);
    const newId = await create('Neu', { categoryId: 'dairy', storeId: 'edeka' });
    expect(await getItem(newId)).toMatchObject({ categoryId: null, storeId: null });
  });

  it('dedupliziert normalisierte Vorschläge und merkt Menge, Kategorie und Geschäft', async () => {
    await create('Milch');
    await create(' MILCH ', { quantity: '3 l', storeId: 'rewe' });
    const snapshot = (await (await call('/api/sync')).json()) as SyncResponse;
    expect(snapshot.suggestions).toHaveLength(1);
    expect(findSuggestions(snapshot.suggestions!, 'il')).toEqual(snapshot.suggestions);
    expect(snapshot.suggestions![0]).toMatchObject({
      normalizedName: 'milch',
      useCount: 2,
      quantity: '3 l',
      storeId: 'rewe',
      categoryId: 'dairy',
    });
    expect(normalizeName('  Crème   FRAÎCHE ')).toBe('crème fraîche');
  });
});

describe('validierte Backups und Datensatzgenerationen', () => {
  async function exported(): Promise<Backup> {
    return (await call('/api/backup')).json() as Promise<Backup>;
  }
  it('exportiert ausschließlich Anwendungsdaten und benötigt eine bestätigte Admin-Vorschau', async () => {
    await create();
    const backup = await exported();
    expect(backup.schemaVersion).toBe(2);
    expect(backup.items).toHaveLength(1);
    expect(Object.keys(backup).sort()).toEqual([
      'categories',
      'exportedAt',
      'generation',
      'items',
      'products',
      'schemaVersion',
      'stores',
      'suggestions',
    ]);
    expect((await call('/api/backup/preview', { backup }, bob)).status).toBe(403);
    expect((await call('/api/backup/import', { backup })).status).toBe(409);
    const preview = (await (await call('/api/backup/preview', { backup })).json()) as {
      digest: string;
      expectedGeneration: string;
      counts: { items: number };
    };
    expect(preview.counts.items).toBe(1);
    expect((await call('/api/backup/import', { backup, ...preview, confirm: true })).status).toBe(
      200,
    );
    const restored = await exported();
    expect(restored.generation).not.toBe(generation);
    expect(restored.items[0].name).toBe('Milch');
    expect(restored.suggestions[0].useCount).toBe(1);
    expect(
      (
        await call('/api/sync', {
          operations: [operation(backup.items[0].id, 'patch', { name: 'Veraltet' })],
        })
      ).status,
    ).toBe(409);
    const reset = (await (
      await call(`/api/sync?since=123&generation=${generation}`)
    ).json()) as SyncResponse;
    expect(reset.reset).toBe(true);
    expect(reset.generation).toBe(restored.generation);
    expect((await call('/api/backup/import', { backup, ...preview, confirm: true })).status).toBe(
      409,
    );
  });

  it('weist falsche Schema-Versionen, Duplikate, unbekannte Verweise und ungültige Typen zurück', async () => {
    await create();
    const backup = await exported();
    expect(() => validateBackup({ ...backup, schemaVersion: 99 })).toThrow(HttpError);
    expect(() => validateBackup({ ...backup, items: [backup.items[0], backup.items[0]] })).toThrow(
      HttpError,
    );
    expect(() =>
      validateBackup({ ...backup, items: [{ ...backup.items[0], categoryId: 'missing' }] }),
    ).toThrow(HttpError);
    expect(() =>
      validateBackup({ ...backup, items: [{ ...backup.items[0], completed: 'false' }] }),
    ).toThrow(HttpError);
    expect(() =>
      validateBackup({
        ...backup,
        categories: Array.from({ length: 101 }, () => backup.categories[0]),
      }),
    ).toThrow(HttpError);
  });

  it('lässt nur einen von zwei konkurrierenden Imports derselben Generation zu', async () => {
    await create();
    const backup = await exported();
    const preview = (await (await call('/api/backup/preview', { backup })).json()) as {
      digest: string;
      expectedGeneration: string;
    };
    const results = await Promise.all([
      call('/api/backup/import', { backup, ...preview, confirm: true }),
      call('/api/backup/import', { backup, ...preview, confirm: true }),
    ]);
    expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
    expect((await exported()).items).toHaveLength(1);
  });

  it('exportiert nach mehr als 1000 historischen Löschungen ein vollständig importierbares Backup', async () => {
    const activeId = await create('Aktueller Artikel', { completed: true });
    const tombstones = Array.from({ length: 1001 }, () => crypto.randomUUID());
    await env.DB.prepare(
      `INSERT INTO shopping_items(id,name,normalized_name,quantity,completed,sort_order,created_at,updated_at,created_by,updated_by,version,deleted,generation)
      SELECT value,'Historisch','historisch','',0,0,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','alice','alice',2,1,? FROM json_each(?)`,
    )
      .bind(generation, JSON.stringify(tombstones))
      .run();
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM shopping_items').first<{ n: number }>())?.n,
    ).toBe(1002);
    const backup = await exported();
    expect(backup.items).toHaveLength(1);
    expect(backup.items[0]).toMatchObject({ id: activeId, completed: true });
    const preview = (await (await call('/api/backup/preview', { backup })).json()) as {
      digest: string;
      expectedGeneration: string;
    };
    expect((await call('/api/backup/import', { backup, ...preview, confirm: true })).status).toBe(
      200,
    );
    expect((await exported()).items).toMatchObject([
      { id: activeId, name: 'Aktueller Artikel', completed: true },
    ]);
    expect(
      (
        await call('/api/sync', {
          operations: [operation(tombstones[0], 'create', { name: 'Alte Wiederholung' })],
        })
      ).status,
    ).toBe(409);
  });

  it('sichert die gesamte Vorschlagshistorie über die Grenze des normalen Sync-Caches hinaus', async () => {
    await create();
    const historic = Array.from({ length: 501 }, (_, index) => ({
      name: `Produkt ${index}`,
      normalizedName: `produkt ${index}`,
    }));
    await env.DB.prepare(
      `INSERT INTO item_suggestions(id,normalized_name,name,quantity,use_count,last_used_at)
      SELECT json_extract(value,'$.normalizedName'),json_extract(value,'$.normalizedName'),json_extract(value,'$.name'),'1',2,'2026-01-01T00:00:00.000Z' FROM json_each(?)`,
    )
      .bind(JSON.stringify(historic))
      .run();
    const snapshot = (await (await call('/api/sync')).json()) as SyncResponse;
    expect(snapshot.suggestions).toHaveLength(500);
    const backup = await exported();
    expect(backup.suggestions).toHaveLength(502);
    const preview = (await (await call('/api/backup/preview', { backup })).json()) as {
      digest: string;
      expectedGeneration: string;
    };
    expect((await call('/api/backup/import', { backup, ...preview, confirm: true })).status).toBe(
      200,
    );
    expect((await exported()).suggestions).toHaveLength(502);
  });
});

describe('Dubletten, Verlauf und bedingte Sammellöschungen', () => {
  const barcode = '04006381333931';

  async function product() {
    await send([
      {
        id: crypto.randomUUID(),
        itemId: `gtin:${barcode}`,
        entity: 'product',
        kind: 'create',
        generation,
        baseVersion: 0,
        product: { barcode, barcodeFormat: 'GTIN_14', name: 'Produkt', brand: '', packageSize: '' },
      },
    ]);
    return `gtin:${barcode}`;
  }

  it('erkennt normalisierte Namen einschließlich Unicode, Leerzeichen und Großschreibung ohne Mengenverlust', async () => {
    const existingId = await create('Milch  frisch', { quantity: '2 l' });
    const draft = operation(crypto.randomUUID(), 'create', {
      name: '  ＭＩＬＣＨ   FRISCH  ',
      quantity: '7 Packungen',
      storeId: 'edeka',
      categoryId: 'fruit',
    });
    const result = await send([draft], bob);
    expect(result.acknowledged).toEqual([draft.id]);
    expect(result.duplicates).toEqual([
      {
        operationId: draft.id,
        existingItem: await getItem(existingId),
        matchedBy: 'name',
      },
    ]);
    expect(await getItem(draft.itemId)).toBeUndefined();
    expect((await getItem(existingId)).quantity).toBe('2 l');
    const receipt = await env.DB.prepare('SELECT patch,duplicate FROM sync_operations WHERE id=?')
      .bind(draft.id)
      .first<{ patch: string; duplicate: string }>();
    expect(JSON.parse(receipt!.patch)).toMatchObject({
      name: 'ＭＩＬＣＨ   FRISCH',
      quantity: '7 Packungen',
      categoryId: 'fruit',
    });
    expect(JSON.parse(receipt!.duplicate).existingItem.id).toBe(existingId);
  });

  it('entscheidet parallele Creates atomar und nimmt eine Dublette ausschließlich nach ausdrücklicher Bestätigung an', async () => {
    const first = operation(crypto.randomUUID(), 'create', {
      name: 'Crème fraîche',
      quantity: '1',
      storeId: null,
    });
    const second = operation(crypto.randomUUID(), 'create', {
      name: 'CRÈME   FRAÎCHE',
      quantity: '5',
      storeId: null,
    });
    const responses = await Promise.all([send([first]), send([second], bob)]);
    const collisions = responses.flatMap((response) => response.duplicates ?? []);
    expect(collisions).toHaveLength(1);
    const blocked = collisions[0].operationId === first.id ? first : second;
    const owner = blocked === first ? alice : bob;
    const before = (await (await call('/api/sync')).json()) as SyncResponse;
    expect(before.items).toHaveLength(1);
    expect(before.suggestions?.[0].useCount).toBe(1);
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM sync_operations').first<{ n: number }>())?.n,
    ).toBe(2);
    // Mutating a committed receipt cannot turn a retry into consent.
    expect((await send([{ ...blocked, allowDuplicate: true }], owner)).duplicates).toEqual(
      collisions,
    );
    expect(((await (await call('/api/sync')).json()) as SyncResponse).items).toHaveLength(1);
    const confirmed = { ...blocked, id: crypto.randomUUID(), allowDuplicate: true };
    const accepted = await send([confirmed], owner);
    expect(accepted.duplicates).toEqual([]);
    expect(accepted.items).toHaveLength(2);
    expect(accepted.items.find((entry) => entry.id === blocked.itemId)?.quantity).toBe(
      blocked.patch!.quantity,
    );
    expect(accepted.suggestions?.[0].useCount).toBe(2);
  });

  it('erkennt Barcodes und Produktreferenzen auch bei verschiedenen Namen und gemischten Altformaten', async () => {
    const productId = await product();
    const first = await create('Lose Ware', { productId, barcode: null, storeId: null });
    const byReference = operation(crypto.randomUUID(), 'create', {
      name: 'Anderer Name',
      productId,
      storeId: null,
    });
    expect((await send([byReference])).duplicates?.[0]).toMatchObject({
      matchedBy: 'productId',
      existingItem: { id: first },
    });
    const byBarcode = operation(crypto.randomUUID(), 'create', {
      name: 'Scanname',
      barcode: '4006381333931',
      storeId: null,
    });
    expect((await send([byBarcode])).duplicates?.[0].existingItem.id).toBe(first);
    await send([operation(first, 'delete')]);
    const barcodeOnly = await create('Nur Barcode', { barcode, storeId: null });
    const crossField = await send([{ ...byReference, id: crypto.randomUUID() }]);
    expect(crossField.duplicates?.[0]).toMatchObject({
      matchedBy: 'barcode',
      existingItem: { id: barcodeOnly },
    });
  });

  it('trennt Geschäfte und erkennt gleiche namenlose Geschäftszuordnungen sowie erledigte Artikel', async () => {
    const unassigned = await create('Milch', { storeId: null });
    const edeka = await create('Milch', { storeId: 'edeka', completed: true });
    const rewe = await create('Milch', { storeId: 'rewe' });
    expect(new Set([unassigned, edeka, rewe]).size).toBe(3);
    const completedMatch = await send([
      operation(crypto.randomUUID(), 'create', { name: ' MILCH ', storeId: 'edeka' }),
    ]);
    expect(completedMatch.duplicates?.[0].existingItem).toMatchObject({
      id: edeka,
      completed: true,
    });
    // A removed/missing store is actually stored as null, so detection must use that same resolved value.
    const missingStore = await send([
      operation(crypto.randomUUID(), 'create', { name: 'Milch', storeId: 'removed-store' }),
    ]);
    expect(missingStore.duplicates?.[0].existingItem.id).toBe(unassigned);
    await send([operation(edeka, 'delete')]);
    const replacement = await send([
      operation(crypto.randomUUID(), 'create', { name: 'Milch', storeId: 'edeka' }),
    ]);
    expect(replacement.duplicates).toEqual([]);
    expect(replacement.items.filter((entry) => !entry.deleted)).toHaveLength(3);
  });

  it('liefert nach verlorener Antwort denselben Konflikt auch nach Änderung und Löschung des Treffers', async () => {
    const existing = await create();
    const draft = operation(crypto.randomUUID(), 'create', { name: 'Milch', storeId: 'edeka' });
    const original = await send([draft]);
    await send([operation(existing, 'patch', { name: 'Hafermilch', quantity: '4 l' })], bob);
    await send([operation(existing, 'delete')], bob);
    const retry = await send([draft]);
    expect(retry.duplicates).toEqual(original.duplicates);
    expect(retry.acknowledged).toEqual([draft.id]);
    expect(await getItem(draft.itemId)).toBeUndefined();
  });

  it('schützt alte Clients vor verlorenen Dublettenentwürfen und hält andere Batchoperationen idempotent', async () => {
    const existing = await create();
    const collision = operation(crypto.randomUUID(), 'create', { name: 'Milch', storeId: 'edeka' });
    const unique = operation(crypto.randomUUID(), 'create', { name: 'Brot' });
    const response = await call('/api/sync', { operations: [collision, unique] });
    expect(response.status).toBe(426);
    expect(await response.text()).toContain('lokalen Änderungen bleiben gespeichert');
    expect(await getItem(collision.itemId)).toBeUndefined();
    expect((await getItem(unique.itemId)).version).toBe(1);
    const retry = await send([collision, unique]);
    expect(retry.acknowledged?.sort()).toEqual([collision.id, unique.id].sort());
    expect(retry.duplicates?.[0].existingItem.id).toBe(existing);
    expect((await getItem(unique.itemId)).version).toBe(1);
    const oldClient = await call('/api/sync', {
      operations: [operation(unique.itemId, 'patch', { quantity: '2' })],
    });
    expect(oldClient.status).toBe(200);
    expect((await getItem(unique.itemId)).quantity).toBe('2');
  });

  it('blendet Verlaufseinträge versionsicher aus und behält Tombstones gegen alte Clients', async () => {
    const id = await create();
    const deletion = operation(id, 'delete');
    await send([deletion]);
    const initial = await getItem(id);
    const hide: SyncOperation = {
      id: crypto.randomUUID(),
      itemId: id,
      entity: 'history',
      kind: 'delete',
      baseVersion: initial.version,
      generation,
    };
    const snapshot = (await (await call('/api/sync')).json()) as SyncResponse;
    const result = await send([hide], bob, snapshot.cursor);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      id,
      deleted: true,
      historyHidden: true,
      version: initial.version + 1,
      lastOperationId: hide.id,
    });
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM shopping_items').first<{ n: number }>())?.n,
    ).toBe(1);
    await send([
      operation(id, 'create', { name: 'Veraltete Kopie' }),
      operation(id, 'patch', { name: 'Veraltet' }),
      operation(id, 'restore', {}, initial.version),
    ]);
    expect(await getItem(id)).toMatchObject({
      deleted: true,
      historyHidden: true,
      name: 'Milch',
      version: initial.version + 1,
    });
    const count = (await env.DB.prepare('SELECT COUNT(*) AS n FROM sync_changes').first<{
      n: number;
    }>())!.n;
    await send([hide], bob);
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM sync_changes').first<{ n: number }>())?.n,
    ).toBe(count);
    await send([operation(id, 'restore', {}, initial.version + 1)]);
    expect(await getItem(id)).toMatchObject({ deleted: false, historyHidden: false });
  });

  it('verlangt vor alten Undo-Vorgängen ein Update und unterstützt neue bewusste Wiederherstellung', async () => {
    const id = await create();
    await send([operation(id, 'delete')], bob);
    const legacyUndo = operation(id, 'restore', {}, 2);
    const denied = await call('/api/sync', { operations: [legacyUndo] });
    expect(denied.status).toBe(426);
    expect(await denied.text()).toContain('lokalen Änderungen bleiben gespeichert');
    expect(await getItem(id)).toMatchObject({ deleted: true, version: 2 });
    expect(
      await env.DB.prepare('SELECT id FROM sync_operations WHERE id=?').bind(legacyUndo.id).first(),
    ).toBeNull();
    const explicitRestore = await send([legacyUndo]);
    expect(explicitRestore.acknowledged).toEqual([legacyUndo.id]);
    expect(await getItem(id)).toMatchObject({ deleted: false, version: 3 });
  });

  it('ändert bei ungültiger oder veralteter Verlaufslöschung weder offene noch zwischenzeitlich geänderte Artikel', async () => {
    const id = await create();
    const hide = {
      id: crypto.randomUUID(),
      itemId: id,
      entity: 'history' as const,
      kind: 'delete' as const,
      baseVersion: 1,
      generation,
    };
    await send([hide]);
    expect(await getItem(id)).toMatchObject({ deleted: false, historyHidden: false, version: 1 });
    await send([operation(id, 'delete')]);
    await send([{ ...hide, id: crypto.randomUUID() }]);
    expect(await getItem(id)).toMatchObject({ deleted: true, historyHidden: false, version: 2 });
    expect(
      (await call('/api/sync', { operations: [{ ...hide, baseVersion: undefined }] })).status,
    ).toBe(400);
  });

  it('löscht einzelne Vorschläge oder setzt sie auf allen Clients zurück ohne Liste und Produktkatalog zu ändern', async () => {
    await product();
    const first = await create();
    const second = await create('Brot');
    const initial = (await (await call('/api/sync')).json()) as SyncResponse;
    const single: SyncOperation = {
      id: crypto.randomUUID(),
      itemId: 'milch',
      entity: 'suggestion',
      kind: 'delete',
      generation,
    };
    const firstResult = await send([single], bob, initial.cursor);
    expect(firstResult.suggestions?.map((entry) => entry.id)).toEqual(['brot']);
    const reset: SyncOperation = { ...single, id: crypto.randomUUID(), itemId: '*' };
    const resetResult = await send([reset], bob, firstResult.cursor);
    expect(resetResult.suggestions).toEqual([]);
    const delta = (await (
      await call(`/api/sync?since=${firstResult.cursor}&generation=${generation}`)
    ).json()) as SyncResponse;
    expect(delta.suggestions).toEqual([]);
    const snapshot = (await (await call('/api/sync')).json()) as SyncResponse;
    expect(snapshot.items.map((entry) => entry.id).sort()).toEqual([first, second].sort());
    expect(snapshot.products).toHaveLength(1);
    expect(snapshot.items.every((entry) => entry.version === 1 && !entry.deleted)).toBe(true);
    const repeated = await send([reset], bob, snapshot.cursor);
    expect(repeated.cursor).toBe(snapshot.cursor);
    expect(repeated.suggestions).toEqual([]);
    const emptyReset = await send([{ ...reset, id: crypto.randomUUID() }], bob, snapshot.cursor);
    expect(emptyReset.cursor).toBeGreaterThan(snapshot.cursor);
    expect(emptyReset.suggestions).toEqual([]);
  });

  it('löscht ausschließlich unverändert erledigte Artikel und stellt die eigene Löschung per Undo wieder her', async () => {
    const completed = await create('Milch', { completed: true });
    const reopened = await create('Brot', { completed: true });
    const open = await create('Äpfel');
    await send([operation(reopened, 'patch', { completed: false })], bob);
    const deletions = [completed, reopened, open].map((id) => ({
      ...operation(id, 'delete', undefined, 1),
      completedOnly: true,
    }));
    await send(deletions);
    expect(await getItem(completed)).toMatchObject({
      deleted: true,
      version: 2,
      lastOperationId: deletions[0].id,
    });
    expect(await getItem(reopened)).toMatchObject({ deleted: false, completed: false, version: 2 });
    expect(await getItem(open)).toMatchObject({ deleted: false, version: 1 });
    await send([{ ...operation(completed, 'restore', {}, 2), undoOf: deletions[0].id }]);
    expect(await getItem(completed)).toMatchObject({ deleted: false, completed: true, version: 3 });
  });

  it('verhindert ein Undo fremder Löschungen nach abgewiesener eigener Sammellöschung', async () => {
    const id = await create('Milch', { completed: true });
    const foreignDeletion = operation(id, 'delete', undefined, 1);
    await send([foreignDeletion], bob);
    const skipped = { ...operation(id, 'delete', undefined, 1), completedOnly: true };
    await send([skipped]);
    await send([{ ...operation(id, 'restore', {}, 2), undoOf: skipped.id }]);
    expect(await getItem(id)).toMatchObject({
      deleted: true,
      version: 2,
      lastOperationId: foreignDeletion.id,
    });
    await send([{ ...operation(id, 'restore', {}, 2), undoOf: foreignDeletion.id }], bob);
    const laterDeletion = operation(id, 'delete', undefined, 3);
    await send([laterDeletion], bob);
    await send([{ ...operation(id, 'restore', {}, 2), undoOf: foreignDeletion.id }]);
    expect(await getItem(id)).toMatchObject({
      deleted: true,
      version: 4,
      lastOperationId: laterDeletion.id,
    });
  });

  it('verhindert verspätetes Toggle-Undo und Undo nach ausgeblendeter Historie', async () => {
    const id = await create();
    const check = operation(id, 'patch', { completed: true }, 1);
    await send([check]);
    await send([operation(id, 'patch', { quantity: '4 l' })], bob);
    await send([{ ...operation(id, 'patch', { completed: false }, 2), undoOf: check.id }]);
    expect(await getItem(id)).toMatchObject({ completed: true, quantity: '4 l', version: 3 });
    const deletion = operation(id, 'delete', undefined, 3);
    await send([deletion]);
    await send(
      [
        {
          id: crypto.randomUUID(),
          itemId: id,
          entity: 'history',
          kind: 'delete',
          baseVersion: 4,
          generation,
        },
      ],
      bob,
    );
    await send([{ ...operation(id, 'restore', {}, 4), undoOf: deletion.id }]);
    expect(await getItem(id)).toMatchObject({ deleted: true, historyHidden: true, version: 5 });
    const other = await create('Brot');
    const foreignCheck = operation(other, 'patch', { completed: true }, 1);
    await send([foreignCheck], bob);
    const skipped = operation(other, 'patch', { completed: true }, 1);
    await send([skipped]);
    await send([{ ...operation(other, 'patch', { completed: false }, 2), undoOf: skipped.id }]);
    expect(await getItem(other)).toMatchObject({
      completed: true,
      version: 2,
      lastOperationId: foreignCheck.id,
    });
  });

  it('validiert Schutzflags und erhält alte unbekannte Tombstone-Löschungen', async () => {
    const id = crypto.randomUUID();
    for (const invalid of [
      { ...operation(id, 'create', { name: 'Milch' }), allowDuplicate: 'yes' },
      { ...operation(id, 'patch'), allowDuplicate: true },
      { ...operation(id, 'delete'), completedOnly: true },
      { ...operation(id, 'delete', undefined, 1), completedOnly: 'yes' },
      { ...operation(id, 'patch'), baseVersion: 1.5 },
      { ...operation(id, 'restore', {}, 1), undoOf: 'invalid' },
      { ...operation(id, 'patch'), undoOf: crypto.randomUUID() },
      {
        id: crypto.randomUUID(),
        itemId: id,
        entity: 'history',
        kind: 'patch',
        generation,
        baseVersion: 1,
      },
    ])
      expect((await call('/api/sync', { operations: [invalid], protocolVersion: 2 })).status).toBe(
        400,
      );
    await send([{ ...operation(id, 'delete', undefined, 1), completedOnly: true }]);
    expect(await getItem(id)).toBeUndefined();
    const legacy = operation(id, 'delete');
    expect((await call('/api/sync', { operations: [legacy] })).status).toBe(200);
    await send([operation(id, 'create', { name: 'Verspätete Kopie' })]);
    expect(await getItem(id)).toMatchObject({ deleted: true, name: '', version: 1 });
  });

  it('liest alte Backups ohne neue Metadaten und importiert ausgeblendete Historie ohne alte Undo-Berechtigung', async () => {
    const id = await create();
    const backup = (await (await call('/api/backup')).json()) as Backup;
    const legacy: Backup = { ...backup, schemaVersion: 1 };
    delete legacy.products;
    delete legacy.items[0].historyHidden;
    delete legacy.items[0].lastOperationId;
    expect(validateBackup(legacy).items[0]).toMatchObject({
      historyHidden: false,
      lastOperationId: null,
    });
    const hidden = {
      ...backup,
      items: [
        {
          ...backup.items[0],
          deleted: true,
          historyHidden: true,
          lastOperationId: crypto.randomUUID(),
        },
      ],
    };
    const preview = (await (await call('/api/backup/preview', { backup: hidden })).json()) as {
      digest: string;
      expectedGeneration: string;
    };
    expect(
      (await call('/api/backup/import', { backup: hidden, ...preview, confirm: true })).status,
    ).toBe(200);
    const restored = (await (await call('/api/sync')).json()) as SyncResponse;
    expect(restored.items.find((entry) => entry.id === id)).toMatchObject({
      deleted: true,
      historyHidden: true,
      lastOperationId: null,
    });
    expect(() =>
      validateBackup({ ...backup, items: [{ ...backup.items[0], historyHidden: 'yes' }] }),
    ).toThrow(HttpError);
  });
});

it('übernimmt vorhandene Operationsbelege bei der Migration ohne erneute Anwendung und ohne Authdatenverlust', async () => {
  const upgrade = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {fetch(){return new Response("ok")}}',
      d1Databases: ['DB'],
    }),
  );
  try {
    const DB = (await upgrade.getD1Database('DB')) as unknown as D1Database;
    for (const name of ['0001_initial.sql', '0002_products.sql', '0003_auth_modes.sql']) {
      const sql = await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
      for (const statement of migrationStatements(sql)) await DB.prepare(statement).run();
    }
    await DB.prepare("INSERT INTO users VALUES('alice','Alex','admin',1,0)").run();
    const previousGeneration = (await DB.prepare(
      "SELECT value FROM application_settings WHERE key='generation'",
    ).first<{ value: string }>())!.value;
    const previousItem = crypto.randomUUID();
    const receiptId = crypto.randomUUID();
    const productReceipt = crypto.randomUUID();
    await DB.batch([
      DB.prepare(
        "INSERT INTO sessions(id,token_hash,user_id,created_at,expires_at,user_agent) VALUES('kept-session','hash','alice',0,9999999999999,'Test')",
      ),
      DB.prepare(
        "INSERT INTO sync_operations(id,actor_id,item_id,kind,patch,generation,created_at) VALUES(?,'alice',?,'create',?,?,?)",
      ).bind(
        receiptId,
        previousItem,
        JSON.stringify({ name: 'Upgrade Milch', normalizedName: 'upgrade milch' }),
        previousGeneration,
        '2026-11-18T00:00:00.000Z',
      ),
      DB.prepare(
        "INSERT INTO sync_operations(id,actor_id,item_id,kind,patch,base_version,generation,created_at,entity) VALUES(?,'alice','gtin:04006381333931','patch',?,5,?,?,'product')",
      ).bind(
        productReceipt,
        JSON.stringify({ barcode: '04006381333931' }),
        previousGeneration,
        '2026-11-18T00:00:00.000Z',
      ),
    ]);
    const originalConflict = await DB.prepare('SELECT conflict FROM sync_operations WHERE id=?')
      .bind(productReceipt)
      .first();
    const originalCursor = await DB.prepare('SELECT MAX(seq) AS n FROM sync_changes').first();
    const migration = await readFile(
      new URL('../migrations/0004_shopping_features.sql', import.meta.url),
      'utf8',
    );
    await DB.batch(migrationStatements(migration).map((statement) => DB.prepare(statement)));
    expect(
      await DB.prepare('SELECT conflict FROM sync_operations WHERE id=?')
        .bind(productReceipt)
        .first(),
    ).toEqual(originalConflict);
    expect(await DB.prepare('SELECT MAX(seq) AS n FROM sync_changes').first()).toEqual(
      originalCursor,
    );
    expect(
      await DB.prepare(
        'SELECT version,history_hidden,last_operation_id FROM shopping_items WHERE id=?',
      )
        .bind(previousItem)
        .first(),
    ).toEqual({ version: 1, history_hidden: 0, last_operation_id: null });
    expect(
      (await DB.prepare('SELECT COUNT(*) AS n FROM sync_operations').first<{ n: number }>())?.n,
    ).toBe(2);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM sessions').first<{ n: number }>())?.n).toBe(
      1,
    );
    // The still-deployed legacy Worker uses exactly this INSERT after migration.
    // It cannot present duplicate conflicts, so its draft must remain a real row.
    const legacyReceipt = crypto.randomUUID();
    const legacyItem = crypto.randomUUID();
    const legacyInsert = DB.prepare(
      `INSERT OR IGNORE INTO sync_operations(id,actor_id,item_id,kind,patch,base_version,generation,created_at,entity)
       SELECT ?,?,?,?,?,?,?,?,? WHERE ?=(SELECT value FROM application_settings WHERE key='generation')`,
    ).bind(
      legacyReceipt,
      'alice',
      legacyItem,
      'create',
      JSON.stringify({ name: 'UPGRADE MILCH', normalizedName: 'upgrade milch', quantity: '7 l' }),
      null,
      previousGeneration,
      '2026-11-18T00:00:01.000Z',
      'item',
      previousGeneration,
    );
    await legacyInsert.run();
    await legacyInsert.run();
    expect(
      await DB.prepare('SELECT worker_protocol,duplicate FROM sync_operations WHERE id=?')
        .bind(legacyReceipt)
        .first(),
    ).toEqual({ worker_protocol: 1, duplicate: null });
    expect(
      await DB.prepare('SELECT quantity,version FROM shopping_items WHERE id=?')
        .bind(legacyItem)
        .first(),
    ).toEqual({ quantity: '7 l', version: 1 });
    expect(
      (await DB.prepare('SELECT COUNT(*) AS n FROM shopping_items').first<{ n: number }>())?.n,
    ).toBe(2);

    const itemConflictMigration = await readFile(
      new URL('../migrations/0005_item_conflicts.sql', import.meta.url),
      'utf8',
    );
    await DB.batch(
      migrationStatements(itemConflictMigration).map((statement) => DB.prepare(statement)),
    );
    const learningMigration = await readFile(
      new URL('../migrations/0006_product_classification.sql', import.meta.url),
      'utf8',
    );
    await DB.batch(
      migrationStatements(learningMigration).map((statement) => DB.prepare(statement)),
    );
    // Once the new Worker is active it tags receipts itself, independently of
    // browser protocolVersion, and can safely return or reject a duplicate draft.
    const draft = {
      id: crypto.randomUUID(),
      itemId: crypto.randomUUID(),
      kind: 'create',
      generation: previousGeneration,
      patch: { name: 'Upgrade Milch', quantity: '9 l' },
    };
    async function upgradedRequest(protocolVersion?: number) {
      return handleData(
        new Request(`${origin}/api/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: origin },
          body: JSON.stringify({
            operations: [draft],
            ...(protocolVersion === undefined ? {} : { protocolVersion }),
          }),
        }),
        { ...env, DB },
        alice,
      );
    }
    await expect(upgradedRequest()).rejects.toMatchObject({ status: 426 });
    expect(
      await DB.prepare('SELECT worker_protocol FROM sync_operations WHERE id=?')
        .bind(draft.id)
        .first(),
    ).toEqual({ worker_protocol: 2 });
    const response = await upgradedRequest(2);
    expect(response!.status).toBe(200);
    const synced = (await response!.json()) as SyncResponse;
    expect(synced.acknowledged).toEqual([draft.id]);
    expect(synced.duplicates).toHaveLength(1);
    expect([previousItem, legacyItem]).toContain(synced.duplicates![0].existingItem.id);
    expect(
      await DB.prepare('SELECT id FROM shopping_items WHERE id=?').bind(draft.itemId).first(),
    ).toBeNull();
    expect(
      (await DB.prepare('SELECT COUNT(*) AS n FROM shopping_items').first<{ n: number }>())?.n,
    ).toBe(2);
  } finally {
    await upgrade.dispose();
  }
});

it('hält alte Worker-Restore-Batches nach der Migration ohne Quittierung an', async () => {
  const id = crypto.randomUUID();
  await send([operation(id, 'create', { name: 'Rollout Brot' })]);
  await send([operation(id, 'delete')]);
  const tombstone = await getItem(id);
  const legacyId = crypto.randomUUID();
  await expect(
    env.DB.prepare(
      `INSERT OR IGNORE INTO sync_operations(id,actor_id,item_id,kind,patch,base_version,generation,created_at,entity)
    VALUES(?,'alice',?,'restore','{}',?,?,?,'item')`,
    )
      .bind(legacyId, id, tombstone.version, generation, new Date().toISOString())
      .run(),
  ).rejects.toThrow(/UPDATE_REQUIRED_FOR_RESTORE/);
  expect(
    await env.DB.prepare('SELECT id FROM sync_operations WHERE id=?').bind(legacyId).first(),
  ).toBeNull();
  expect(await getItem(id)).toMatchObject({ deleted: true, version: tombstone.version });
  await send([operation(id, 'restore', {}, tombstone.version)]);
  expect(await getItem(id)).toMatchObject({ deleted: false, version: tombstone.version + 1 });
});

describe('dauerhafte Konfliktbelege für bedingte Artikel-Patches', () => {
  it('erhält die Mengenänderung bei einer Remote-Race und liefert bei Replay denselben Snapshot', async () => {
    const id = await create('Milch Mengen-Race');
    const current = await getItem(id);
    const mine = operation(id, 'patch', { quantity: '3 l' }, current.version);
    await send([operation(id, 'patch', { quantity: '2 l' })], bob);
    const first = await send([mine]);
    expect(first.acknowledged).toEqual([mine.id]);
    expect(first.itemConflicts).toEqual([
      {
        operationId: mine.id,
        existingItem: expect.objectContaining({ id, quantity: '2 l', version: 2, deleted: false }),
      },
    ]);
    expect(await getItem(id)).toMatchObject({ quantity: '2 l', version: 2 });
    await send([operation(id, 'patch', { quantity: '5 l', name: 'Andere Milch' })], bob);
    const replay = await send([mine]);
    expect(replay.itemConflicts).toEqual(first.itemConflicts);
    expect(replay.acknowledged).toEqual([mine.id]);
    expect(await getItem(id)).toMatchObject({ quantity: '5 l', version: 3 });
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM sync_operations WHERE id=?')
        .bind(mine.id)
        .first(),
    ).toEqual({ n: 1 });
  });

  it('meldet gelöschte und fehlende Zielartikel, während ein passender Patch normal gespeichert wird', async () => {
    const id = await create('Brot Bedingungen');
    const correct = operation(id, 'patch', { quantity: '2' }, 1);
    const success = await send([correct]);
    expect(success.itemConflicts ?? []).toEqual([]);
    expect(await getItem(id)).toMatchObject({ quantity: '2', version: 2 });
    await send([operation(id, 'delete')], bob);
    const tombstone = await getItem(id);
    // Even a matching version must not turn a tombstone into a live item.
    const deleted = operation(id, 'patch', { quantity: '4' }, tombstone.version);
    const missing = operation(crypto.randomUUID(), 'patch', { quantity: '8' }, 1);
    const result = await send([deleted, missing]);
    expect(result.itemConflicts).toEqual(
      expect.arrayContaining([
        {
          operationId: deleted.id,
          existingItem: expect.objectContaining({ id, deleted: true, version: tombstone.version }),
        },
        { operationId: missing.id, existingItem: null },
      ]),
    );
    expect(await getItem(id)).toMatchObject({
      quantity: '2',
      deleted: true,
      version: tombstone.version,
    });
    const replay = await send([missing]);
    expect(replay.itemConflicts).toEqual([{ operationId: missing.id, existingItem: null }]);
  });

  it('verweigert alten Frontends die unsichtbare Konfliktquittung und erlaubt den belegtreuen Replay nach Update', async () => {
    const id = await create('Alte Mengenmaske');
    const mine = operation(id, 'patch', { quantity: '6 l' }, 1);
    await send([operation(id, 'patch', { quantity: '2 l' })], bob);
    const legacy = await call('/api/sync', { operations: [mine] });
    expect(legacy.status).toBe(426);
    expect(await getItem(id)).toMatchObject({ quantity: '2 l', version: 2 });
    const updated = await send([mine]);
    expect(updated.acknowledged).toEqual([mine.id]);
    expect(updated.itemConflicts).toEqual([
      {
        operationId: mine.id,
        existingItem: expect.objectContaining({ quantity: '2 l', version: 2 }),
      },
    ]);
  });

  it('bewahrt absichtliche Guard-no-ops von Undo, Delete und Restore ohne zusätzliche Patch-Konflikte', async () => {
    const id = await create('Undo Regeln');
    const guardedUndo = {
      ...operation(id, 'patch', { quantity: '9 l' }, 99),
      undoOf: crypto.randomUUID(),
    };
    const staleDelete = operation(id, 'delete', undefined, 99);
    const staleRestore = operation(id, 'restore', {}, 99);
    const result = await send([guardedUndo, staleDelete, staleRestore]);
    expect(result.acknowledged).toEqual(
      expect.arrayContaining([guardedUndo.id, staleDelete.id, staleRestore.id]),
    );
    expect(result.itemConflicts ?? []).toEqual([]);
    expect(await getItem(id)).toMatchObject({ quantity: '1 l', deleted: false, version: 1 });
  });
});
