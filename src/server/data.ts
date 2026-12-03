import type { AuthUser, Env } from './env';
import { hashToken, HttpError, json, readJson } from './security';
import { barcodeInput, productFromRow, safeImageUrl, validateProductPatch } from './products';
import type { Product, ProductConflict } from '../shared/product';
import {
  normalizeName,
  type Backup,
  type CatalogEntry,
  type DuplicateConflict,
  type ItemConflict,
  type ItemPatch,
  type ShoppingItem,
  type Store,
  type Suggestion,
  type SyncOperation,
  type SyncResponse,
} from '../shared/model';

type Row = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const ITEM_FIELDS = new Set([
  'name',
  'quantity',
  'categoryId',
  'storeId',
  'completed',
  'sortOrder',
  'productId',
  'barcode',
  'classification',
]);
const now = () => new Date().toISOString();

function record(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, 'Ein JSON-Objekt wird erwartet.');
  return value as Row;
}
function string(value: unknown, max: number, empty = false): string {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.trim()))
    throw new HttpError(400, 'Ungültiger Textwert.');
  return value.trim();
}
function finite(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e12)
    throw new HttpError(400, 'Ungültige Sortierreihenfolge.');
  return value;
}
function nullableId(value: unknown): string | null {
  return value === null ? null : string(value, 100);
}
function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new HttpError(400, 'Ein Wahrheitswert wird erwartet.');
  return value;
}
function admin(user: AuthUser): void {
  if (user.role !== 'admin')
    throw new HttpError(403, 'Nur Administratoren dürfen diese Aktion ausführen.');
}
function validatePatch(value: unknown, create: boolean): ItemPatch & { normalizedName?: string } {
  const input = record(value ?? {});
  if (Object.keys(input).some((key) => !ITEM_FIELDS.has(key)))
    throw new HttpError(400, 'Unbekanntes Artikelfeld.');
  const patch: ItemPatch & { normalizedName?: string } = {};
  if ('name' in input || create) {
    patch.name = string(input.name, 160);
    patch.normalizedName = normalizeName(patch.name);
  }
  if ('quantity' in input) patch.quantity = string(input.quantity, 80, true);
  if ('classification' in input) {
    const c = record(input.classification);
    if (
      !['general', 'specific'].includes(String(c.mode)) ||
      typeof c.categoryConfirmed !== 'boolean' ||
      !Array.isArray(c.acceptedBarcodes) ||
      c.acceptedBarcodes.length > 30
    )
      throw new HttpError(400, 'Ungültige Produktzuordnung.');
    patch.classification = {
      ...(c.confirmed === undefined ? {} : { confirmed: bool(c.confirmed) }),
      mode: c.mode as 'general' | 'specific',
      categoryConfirmed: c.categoryConfirmed,
      acceptedBarcodes: [...new Set(c.acceptedBarcodes.map((code) => barcodeInput(code).barcode))],
    };
  }
  if ('categoryId' in input) patch.categoryId = nullableId(input.categoryId);
  if ('storeId' in input) patch.storeId = nullableId(input.storeId);
  if ('completed' in input) patch.completed = bool(input.completed);
  if ('sortOrder' in input) patch.sortOrder = finite(input.sortOrder);
  if ('productId' in input) {
    patch.productId = nullableId(input.productId);
    if (patch.productId && !/^gtin:\d{14}$/u.test(patch.productId))
      throw new HttpError(400, 'Ungültige Produktreferenz.');
  }
  if ('barcode' in input)
    patch.barcode = input.barcode === null ? null : barcodeInput(input.barcode).barcode;
  return patch;
}
export function validateOperation(
  value: unknown,
): SyncOperation & { patch: ItemPatch & { normalizedName?: string } } {
  const input = record(value);
  if (input.entity === 'category') {
    const allowed = new Set(['id', 'itemId', 'entity', 'kind', 'generation', 'categoryIds']);
    if (
      Object.keys(input).some((key) => !allowed.has(key)) ||
      typeof input.id !== 'string' ||
      !UUID.test(input.id) ||
      input.itemId !== '*' ||
      input.kind !== 'patch' ||
      !Array.isArray(input.categoryIds) ||
      input.categoryIds.length > 500 ||
      input.categoryIds.some((id) => typeof id !== 'string' || !id.trim() || id.length > 100) ||
      new Set(input.categoryIds).size !== input.categoryIds.length
    )
      throw new HttpError(400, 'Ungültige Kategorienreihenfolge.');
    return {
      id: input.id,
      itemId: '*',
      entity: 'category',
      kind: 'patch',
      generation: string(input.generation, 100),
      categoryIds: input.categoryIds as string[],
      patch: {},
    };
  }
  if (input.entity === 'history' || input.entity === 'suggestion') {
    if (
      typeof input.id !== 'string' ||
      !UUID.test(input.id) ||
      input.kind !== 'delete' ||
      typeof input.itemId !== 'string' ||
      (input.entity === 'history' &&
        (!UUID.test(input.itemId) ||
          !Number.isSafeInteger(input.baseVersion) ||
          Number(input.baseVersion) < 1))
    )
      throw new HttpError(400, 'Ungültige Verlaufsoperation.');
    return {
      id: input.id,
      itemId: string(input.itemId, 160),
      kind: 'delete',
      entity: input.entity,
      generation: string(input.generation, 100),
      ...(input.entity === 'history' ? { baseVersion: Number(input.baseVersion) } : {}),
      patch: {},
    };
  }
  if (input.entity === 'product') {
    if (
      typeof input.id !== 'string' ||
      !UUID.test(input.id) ||
      !['create', 'patch'].includes(String(input.kind)) ||
      !Number.isSafeInteger(input.baseVersion) ||
      Number(input.baseVersion) < 0
    )
      throw new HttpError(400, 'Ungültige Produktoperation.');
    const product = validateProductPatch(input.product, input.baseVersion === 0);
    if (input.itemId !== `gtin:${product.barcode}`)
      throw new HttpError(400, 'Produktreferenz und Barcode passen nicht zusammen.');
    return {
      id: input.id,
      itemId: String(input.itemId),
      kind: input.kind as 'create' | 'patch',
      generation: string(input.generation, 100),
      baseVersion: Number(input.baseVersion),
      entity: 'product',
      product,
      patch: {},
    };
  }
  if ('entity' in input && input.entity !== undefined)
    throw new HttpError(400, 'Unbekannter Operationstyp.');
  if (
    typeof input.id !== 'string' ||
    !UUID.test(input.id) ||
    typeof input.itemId !== 'string' ||
    !UUID.test(input.itemId)
  )
    throw new HttpError(400, 'Operations- und Artikel-ID müssen UUIDs sein.');
  if (!['create', 'patch', 'delete', 'restore'].includes(String(input.kind)))
    throw new HttpError(400, 'Unbekannte Operation.');
  const kind = input.kind as SyncOperation['kind'];
  if (
    kind === 'patch' &&
    record(input.patch ?? {}).classification !== undefined &&
    input.baseVersion === undefined
  )
    throw new HttpError(400, 'Bestätigte Zuordnungen benötigen die aktuelle Artikelversion.');
  if (
    (kind === 'restore' || input.baseVersion !== undefined) &&
    (!Number.isSafeInteger(input.baseVersion) || Number(input.baseVersion) < 1)
  )
    throw new HttpError(400, 'Die Operation benötigt eine gültige Artikelversion.');
  const allowDuplicate =
    input.allowDuplicate === undefined ? undefined : bool(input.allowDuplicate);
  const completedOnly = input.completedOnly === undefined ? undefined : bool(input.completedOnly);
  if (allowDuplicate !== undefined && kind !== 'create')
    throw new HttpError(400, 'Nur das Hinzufügen kann als Dublette bestätigt werden.');
  if (completedOnly !== undefined && (kind !== 'delete' || input.baseVersion === undefined))
    throw new HttpError(
      400,
      'Erledigte Artikel müssen mit ihrer aktuellen Version gelöscht werden.',
    );
  if (
    input.undoOf !== undefined &&
    (typeof input.undoOf !== 'string' ||
      !UUID.test(input.undoOf) ||
      !['patch', 'restore'].includes(kind) ||
      input.baseVersion === undefined)
  )
    throw new HttpError(400, 'Rückgängig benötigt die ursprüngliche Operation und Artikelversion.');
  return {
    id: input.id,
    itemId: input.itemId,
    kind,
    generation: string(input.generation, 100),
    baseVersion: input.baseVersion as number | undefined,
    patch: validatePatch(input.patch, kind === 'create'),
    ...(allowDuplicate === undefined ? {} : { allowDuplicate }),
    ...(completedOnly === undefined ? {} : { completedOnly }),
    ...(input.undoOf === undefined ? {} : { undoOf: String(input.undoOf) }),
  };
}
function item(row: Row): ShoppingItem {
  return {
    id: String(row.id),
    name: String(row.name),
    quantity: String(row.quantity),
    categoryId: row.category_id as string | null,
    storeId: row.store_id as string | null,
    completed: Boolean(row.completed),
    sortOrder: Number(row.sort_order),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    createdBy: String(row.created_by),
    updatedBy: String(row.updated_by),
    version: Number(row.version),
    deleted: Boolean(row.deleted),
    historyHidden: Boolean(row.history_hidden),
    lastOperationId: row.last_operation_id as string | null,
    productId: row.product_id as string | null,
    barcode: row.barcode as string | null,
    classification:
      row.classification && String(row.classification) !== '{}'
        ? JSON.parse(String(row.classification))
        : undefined,
  };
}
function category(row: Row): CatalogEntry {
  return {
    id: String(row.id),
    name: String(row.name),
    sortOrder: Number(row.sort_order),
    icon: String(row.icon),
  };
}
function store(row: Row): Store {
  return { ...category(row), isDefault: Boolean(row.is_default) };
}
function suggestion(row: Row): Suggestion {
  return {
    id: String(row.id),
    name: String(row.name),
    normalizedName: String(row.normalized_name),
    quantity: String(row.quantity),
    categoryId: row.category_id as string | null,
    storeId: row.store_id as string | null,
    useCount: Number(row.use_count),
    lastUsedAt: String(row.last_used_at),
  };
}
const generationSQL = "SELECT value FROM application_settings WHERE key='generation'";

async function fullSnapshot(env: Env): Promise<SyncResponse> {
  const result = await env.DB.batch<Row>([
    env.DB.prepare(generationSQL),
    env.DB.prepare('SELECT COALESCE(MAX(seq),0) AS cursor FROM sync_changes'),
    env.DB.prepare('SELECT * FROM shopping_items ORDER BY sort_order,id'),
    env.DB.prepare('SELECT * FROM categories ORDER BY sort_order,id'),
    env.DB.prepare('SELECT * FROM stores ORDER BY sort_order,id'),
    env.DB.prepare('SELECT * FROM item_suggestions ORDER BY last_used_at DESC LIMIT 500'),
    env.DB.prepare('SELECT * FROM products ORDER BY updated_at DESC'),
  ]);
  return {
    generation: String(result[0].results[0].value),
    cursor: Number(result[1].results[0].cursor),
    reset: true,
    items: result[2].results.map(item),
    categories: result[3].results.map(category),
    stores: result[4].results.map(store),
    suggestions: result[5].results.map(suggestion),
    products: result[6].results.map(productFromRow),
    hasMore: false,
  };
}
async function pull(
  env: Env,
  since: number,
  clientGeneration: string | null,
  includeCategories = false,
  includeSuggestions = false,
): Promise<SyncResponse> {
  if (!clientGeneration || since === 0) return fullSnapshot(env);
  const result = await env.DB.batch<Row>([
    env.DB.prepare(generationSQL),
    env.DB.prepare(
      `SELECT seq,entity_type,entity_id,payload FROM sync_changes WHERE generation=(${generationSQL}) AND seq>? ORDER BY seq LIMIT 101`,
    ).bind(since),
  ]);
  const generation = String(result[0].results[0].value);
  if (generation !== clientGeneration) return fullSnapshot(env);
  const log = result[1].results;
  const page = log.slice(0, 100);
  const items = new Map<string, ShoppingItem>();
  for (const change of page)
    if (change.entity_type === 'item')
      items.set(String(change.entity_id), JSON.parse(String(change.payload)) as ShoppingItem);
  const response: SyncResponse = {
    generation,
    cursor: page.length ? Number(page[page.length - 1].seq) : since,
    reset: false,
    items: [...items.values()],
    hasMore: log.length > 100,
  };
  // An unchanged poll touches only generation + the indexed change-log cursor.
  // Read a complete catalog only when its change event appears on this page.
  const needed = new Set(page.map((entry) => String(entry.entity_type)));
  if (includeCategories) needed.add('category');
  if (includeSuggestions) needed.add('suggestion');
  if (
    needed.has('category') ||
    needed.has('store') ||
    needed.has('suggestion') ||
    needed.has('product')
  ) {
    const queries = [env.DB.prepare(generationSQL)];
    if (needed.has('category'))
      queries.push(env.DB.prepare('SELECT * FROM categories ORDER BY sort_order,id'));
    if (needed.has('store'))
      queries.push(env.DB.prepare('SELECT * FROM stores ORDER BY sort_order,id'));
    if (needed.has('suggestion'))
      queries.push(
        env.DB.prepare('SELECT * FROM item_suggestions ORDER BY last_used_at DESC LIMIT 500'),
      );
    if (needed.has('product'))
      queries.push(env.DB.prepare('SELECT * FROM products ORDER BY updated_at DESC'));
    const catalogs = await env.DB.batch<Row>(queries);
    // A restore between both batches must not mix data from two generations.
    if (String(catalogs[0].results[0].value) !== generation) return fullSnapshot(env);
    let index = 1;
    // Presence is significant: [] authoritatively removes the last entry.
    if (needed.has('category')) response.categories = catalogs[index++].results.map(category);
    if (needed.has('store')) response.stores = catalogs[index++].results.map(store);
    if (needed.has('suggestion')) response.suggestions = catalogs[index++].results.map(suggestion);
    if (needed.has('product')) response.products = catalogs[index].results.map(productFromRow);
  }
  return response;
}

function cleanReceipt(raw: string) {
  const result = JSON.parse(raw);
  if (result.existingItem?.classification && !result.existingItem.classification.mode)
    delete result.existingItem.classification;
  return result;
}

async function sync(request: Request, env: Env, user: AuthUser): Promise<Response> {
  const url = new URL(request.url);
  const rawSince = url.searchParams.get('since') ?? '0';
  if (!/^\d{1,16}$/u.test(rawSince) || !Number.isSafeInteger(Number(rawSince)))
    throw new HttpError(400, 'Ungültiger Synchronisierungsstand.');
  const since = Number(rawSince);
  if (request.method === 'GET')
    return json(await pull(env, since, url.searchParams.get('generation')));
  if (request.method !== 'POST') throw new HttpError(405, 'Methode nicht erlaubt.');
  const body = record(await readJson(request));
  if (!Array.isArray(body.operations) || body.operations.length > 5)
    throw new HttpError(400, 'Maximal fünf Operationen pro Anfrage.');
  const operations = body.operations.map(validateOperation);
  if (body.protocolVersion !== 2 && operations.some((operation) => operation.kind === 'restore'))
    throw new HttpError(
      426,
      'Bitte die App aktualisieren, bevor du Artikel wiederherstellst. Deine lokalen Änderungen bleiben gespeichert.',
    );
  const generation = (await env.DB.prepare(generationSQL).first<{ value: string }>())!.value;
  if (operations.some((operation) => operation.generation !== generation))
    throw new HttpError(
      409,
      'Die Liste wurde wiederhergestellt. Lokale Änderungen bleiben erhalten und müssen überprüft werden.',
    );
  const statements = operations.map((operation) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO sync_operations(id,actor_id,item_id,kind,patch,base_version,generation,created_at,entity,allow_duplicate,completed_only,undo_of,worker_protocol)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,2 WHERE ?=(${generationSQL})`,
    ).bind(
      operation.id,
      user.id,
      operation.itemId,
      operation.kind,
      JSON.stringify(
        operation.entity === 'product'
          ? operation.product
          : operation.entity === 'category'
            ? { categoryIds: operation.categoryIds }
            : operation.patch,
      ),
      operation.baseVersion ?? null,
      operation.generation,
      now(),
      operation.entity ?? 'item',
      Number(operation.allowDuplicate ?? false),
      Number(operation.completedOnly ?? false),
      operation.undoOf ?? null,
      generation,
    ),
  );
  const placeholders = operations.map(() => '?').join(',');
  statements.push(env.DB.prepare(generationSQL));
  if (operations.length)
    statements.push(
      env.DB.prepare(
        `SELECT o.id,o.item_id,o.entity,o.conflict,o.duplicate,o.item_conflict FROM sync_operations o WHERE actor_id=? AND generation=? AND o.id IN (${placeholders})`,
      ).bind(user.id, generation, ...operations.map((operation) => operation.id)),
    );
  const result = await env.DB.batch<Row>(statements);
  if (String(result[operations.length].results[0].value) !== generation)
    throw new HttpError(409, 'Die Datensatzgeneration wurde geändert.');
  const acknowledged = operations.length
    ? result[operations.length + 1].results.map((row) => String(row.id))
    : [];
  const conflicts: ProductConflict[] = [];
  const duplicates: DuplicateConflict[] = [];
  const itemConflicts: ItemConflict[] = [];
  if (operations.length)
    for (const row of result[operations.length + 1].results) {
      if (row.duplicate)
        duplicates.push({ operationId: String(row.id), ...cleanReceipt(String(row.duplicate)) });
      if (row.item_conflict)
        itemConflicts.push({
          operationId: String(row.id),
          ...cleanReceipt(String(row.item_conflict)),
        });
      if (!row.conflict || row.entity !== 'product') continue;
      const current = await env.DB.prepare('SELECT * FROM products WHERE id=?')
        .bind(row.item_id)
        .first<Row>();
      conflicts.push({
        operationId: String(row.id),
        barcode: String(row.item_id).slice(5),
        message: String(row.conflict),
        current: current ? productFromRow(current) : undefined,
      });
    }
  if (duplicates.length && body.protocolVersion !== 2)
    throw new HttpError(
      426,
      'Bitte die App aktualisieren, um doppelte Artikel zu prüfen. Deine lokalen Änderungen bleiben gespeichert.',
    );
  if (itemConflicts.length && body.protocolVersion !== 2)
    throw new HttpError(
      426,
      'Bitte die App aktualisieren, um geänderte Artikel zu prüfen. Deine lokalen Änderungen bleiben gespeichert.',
    );
  return json({
    ...(await pull(
      env,
      since,
      url.searchParams.get('generation') ?? generation,
      operations.some((operation) => operation.entity === 'category'),
      operations.some((operation) => operation.entity === 'suggestion'),
    )),
    acknowledged,
    conflicts,
    duplicates,
    itemConflicts,
  });
}

async function catalog(
  request: Request,
  env: Env,
  user: AuthUser,
  kind: 'categories' | 'stores',
  id: string | undefined,
): Promise<Response> {
  const isStore = kind === 'stores';
  if (request.method === 'GET')
    return json(
      (await env.DB.prepare(`SELECT * FROM ${kind} ORDER BY sort_order,id`).all()).results.map(
        isStore ? store : category,
      ),
    );
  if (request.method === 'DELETE' && id) {
    const field = isStore ? 'store_id' : 'category_id';
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE shopping_items SET ${field}=NULL,version=version+1,updated_at=?,updated_by=? WHERE ${field}=?`,
      ).bind(now(), user.id, id),
      env.DB.prepare(
        `UPDATE products SET ${field}=NULL,version=version+1,updated_at=? WHERE ${field}=?`,
      ).bind(now(), id),
      env.DB.prepare(`DELETE FROM ${kind} WHERE id=?`).bind(id),
    ]);
    return json({ ok: true });
  }
  if ((request.method !== 'POST' || id) && (request.method !== 'PATCH' || !id))
    throw new HttpError(405, 'Methode nicht erlaubt.');
  const body = record(await readJson(request));
  const name = request.method === 'POST' || 'name' in body ? string(body.name, 80) : undefined;
  const sortOrder = 'sortOrder' in body ? finite(body.sortOrder) : undefined;
  const icon = 'icon' in body ? string(body.icon, 12, true) : '🛒';
  const isDefault = isStore && 'isDefault' in body ? bool(body.isDefault) : false;
  const entryId = id ?? crypto.randomUUID();
  const statements: D1PreparedStatement[] = [];
  if (isDefault)
    statements.push(
      id
        ? env.DB.prepare(
            'UPDATE stores SET is_default=0 WHERE is_default=1 AND EXISTS(SELECT 1 FROM stores WHERE id=?)',
          ).bind(id)
        : env.DB.prepare('UPDATE stores SET is_default=0 WHERE is_default=1'),
    );
  if (request.method === 'POST')
    statements.push(
      env.DB.prepare(
        `INSERT INTO ${kind}(id,name,sort_order,icon${isStore ? ',is_default' : ''}) VALUES(?,?,${sortOrder === undefined ? `(SELECT COALESCE(MAX(sort_order),-1)+1 FROM ${kind})` : '?'},?${isStore ? ',?' : ''})`,
      ).bind(
        ...[
          entryId,
          name,
          ...(sortOrder === undefined ? [] : [sortOrder]),
          icon,
          ...(isStore ? [Number(isDefault)] : []),
        ],
      ),
    );
  else {
    // PATCH preserves fields that were not supplied by the editor.
    const sets: string[] = [];
    const values: (string | number)[] = [];
    if (name !== undefined) {
      sets.push('name=?');
      values.push(name);
    }
    if ('sortOrder' in body) {
      sets.push('sort_order=?');
      values.push(sortOrder!);
    }
    if ('icon' in body) {
      sets.push('icon=?');
      values.push(icon);
    }
    if (isStore && 'isDefault' in body) {
      sets.push('is_default=?');
      values.push(Number(isDefault));
    }
    if (!sets.length) throw new HttpError(400, 'Keine Änderungen angegeben.');
    statements.push(
      env.DB.prepare(`UPDATE ${kind} SET ${sets.join(',')} WHERE id=?`).bind(...values, entryId),
    );
  }
  try {
    await env.DB.batch(statements);
  } catch (error) {
    if (error instanceof Error && error.message.includes('UNIQUE constraint failed'))
      throw new HttpError(409, 'Dieser Name wird bereits verwendet.');
    throw error;
  }
  const saved = await env.DB.prepare(`SELECT * FROM ${kind} WHERE id=?`).bind(entryId).first();
  if (!saved) throw new HttpError(404, 'Eintrag nicht gefunden.');
  return json(isStore ? store(saved) : category(saved), request.method === 'POST' ? 201 : 200);
}

export function validateBackup(value: unknown): Backup {
  const input = record(value);
  if (input.schemaVersion !== 1 && input.schemaVersion !== 2)
    throw new HttpError(400, 'Nicht unterstützte Backup-Schemaversion.');
  for (const [key, limit] of [
    ['items', 1000],
    ['categories', 100],
    ['stores', 100],
    ['suggestions', 5000],
  ] as const) {
    if (!Array.isArray(input[key]) || input[key].length > limit)
      throw new HttpError(400, `Ungültige oder zu große Backup-Tabelle: ${key}.`);
  }
  const categories = (input.categories as unknown[]).map((entry) => {
    const row = record(entry);
    return {
      id: string(row.id, 100),
      name: string(row.name, 80),
      sortOrder: finite(row.sortOrder),
      icon: row.icon === undefined ? '🛒' : string(row.icon, 12, true),
    };
  });
  const stores = (input.stores as unknown[]).map((entry) => {
    const row = record(entry);
    return {
      id: string(row.id, 100),
      name: string(row.name, 80),
      sortOrder: finite(row.sortOrder),
      icon: row.icon === undefined ? '🛒' : string(row.icon, 12, true),
      isDefault: bool(row.isDefault),
    };
  });
  if (stores.filter((entry) => entry.isDefault).length > 1)
    throw new HttpError(400, 'Mehrere Standardgeschäfte im Backup.');
  const categoryIds = new Set(categories.map((entry) => entry.id));
  const storeIds = new Set(stores.map((entry) => entry.id));
  const ref = (value: unknown, ids: Set<string>) => {
    const id = nullableId(value);
    if (id !== null && !ids.has(id))
      throw new HttpError(400, 'Unbekannter Kategorie- oder Geschäftsverweis.');
    return id;
  };
  const date = (value: unknown) => {
    const text = string(value, 40);
    if (!Number.isFinite(Date.parse(text))) throw new HttpError(400, 'Ungültiger Zeitstempel.');
    return text;
  };
  const rawProducts = input.schemaVersion === 1 ? [] : input.products;
  if (!Array.isArray(rawProducts) || rawProducts.length > 5000)
    throw new HttpError(400, 'Ungültiger oder zu großer Produktkatalog.');
  const products = rawProducts.map((entry): Product => {
    const row = record(entry);
    const code = barcodeInput(row.barcode, 'GTIN_14');
    if (
      row.id !== `gtin:${code.barcode}` ||
      !['EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'GTIN_14'].includes(String(row.barcodeFormat))
    )
      throw new HttpError(400, 'Ungültiger Produktbarcode.');
    if (
      !['manual', 'openfoodfacts', 'openbeautyfacts', 'openproductsfacts'].includes(
        String(row.source),
      )
    )
      throw new HttpError(400, 'Ungültige Produktquelle.');
    if (!Number.isSafeInteger(row.version) || Number(row.version) < 1)
      throw new HttpError(400, 'Ungültige Produktversion.');
    return {
      id: String(row.id),
      barcode: code.barcode,
      barcodeFormat: row.barcodeFormat as Product['barcodeFormat'],
      name: string(row.name, 160),
      brand: string(row.brand, 100, true),
      packageSize: string(row.packageSize, 80, true),
      categoryId: ref(row.categoryId, categoryIds),
      storeId: ref(row.storeId ?? null, storeIds),
      imageUrl: row.imageUrl === null ? null : safeImageUrl(row.imageUrl),
      source: row.source as Product['source'],
      sourceProductId: row.sourceProductId === null ? null : string(row.sourceProductId, 100),
      manuallyVerified: bool(row.manuallyVerified),
      version: Number(row.version),
      createdAt: date(row.createdAt),
      updatedAt: date(row.updatedAt),
      lastLookupAt: row.lastLookupAt === null ? null : date(row.lastLookupAt),
      expiresAt: row.expiresAt === null ? null : date(row.expiresAt),
      generation: string(row.generation, 100),
    };
  });
  const productIds = new Set(products.map((product) => product.id));
  const items = (input.items as unknown[]).map((entry): ShoppingItem => {
    const row = record(entry);
    const id = string(row.id, 100);
    if (!UUID.test(id)) throw new HttpError(400, 'Ungültige Artikel-ID.');
    const version = Number(row.version);
    if (!Number.isSafeInteger(version) || version < 1)
      throw new HttpError(400, 'Ungültige Artikelversion.');
    return {
      id,
      name: string(row.name, 160, Boolean(row.deleted)),
      quantity: string(row.quantity, 80, true),
      categoryId: ref(row.categoryId, categoryIds),
      storeId: ref(row.storeId, storeIds),
      completed: bool(row.completed),
      sortOrder: finite(row.sortOrder),
      createdAt: date(row.createdAt),
      updatedAt: date(row.updatedAt),
      createdBy: string(row.createdBy, 100),
      updatedBy: string(row.updatedBy, 100),
      version,
      deleted: bool(row.deleted),
      historyHidden: row.historyHidden === undefined ? false : bool(row.historyHidden),
      // Operation receipts belong to the source generation and cannot authorize an undo after import.
      lastOperationId: null,
      ...(row.classification === undefined
        ? {}
        : {
            classification: validatePatch({ classification: row.classification }, false)
              .classification,
          }),
      productId:
        row.productId === undefined || row.productId === null
          ? null
          : ref(row.productId, productIds),
      barcode:
        row.barcode === undefined || row.barcode === null
          ? null
          : barcodeInput(row.barcode).barcode,
    };
  });
  const suggestions = (input.suggestions as unknown[]).map((entry): Suggestion => {
    const row = record(entry);
    const name = string(row.name, 160);
    const normalizedName = normalizeName(name);
    if (
      !Number.isSafeInteger(row.useCount) ||
      Number(row.useCount) < 1 ||
      Number(row.useCount) > 1e9
    )
      throw new HttpError(400, 'Ungültige Nutzungshäufigkeit.');
    return {
      id: normalizedName,
      name,
      normalizedName,
      quantity: string(row.quantity, 80, true),
      categoryId: ref(row.categoryId, categoryIds),
      storeId: ref(row.storeId, storeIds),
      useCount: Number(row.useCount),
      lastUsedAt: date(row.lastUsedAt),
    };
  });
  for (const list of [categories, stores, items, suggestions, products])
    if (new Set(list.map((entry) => entry.id)).size !== list.length)
      throw new HttpError(400, 'Doppelte IDs oder Vorschläge im Backup.');
  for (const list of [categories, stores])
    if (new Set(list.map((entry) => entry.name.toLowerCase())).size !== list.length)
      throw new HttpError(400, 'Doppelte Kategorie- oder Geschäftsnamen im Backup.');
  return {
    schemaVersion: 2,
    exportedAt: date(input.exportedAt),
    generation: string(input.generation, 100),
    items,
    categories,
    stores,
    suggestions,
    products,
  };
}

async function backup(request: Request, env: Env, user: AuthUser, path: string): Promise<Response> {
  if (request.method === 'GET' && path === '/api/backup') {
    // Import always creates a new generation, so historic tombstones are neither
    // necessary nor useful in a backup. Retain the complete suggestion history.
    const result = await env.DB.batch<Row>([
      env.DB.prepare(generationSQL),
      env.DB.prepare(
        `SELECT * FROM shopping_items s WHERE deleted=0 OR ((json_extract(s.classification,'$.confirmed')=1 OR json_extract(s.classification,'$.categoryConfirmed')=1 OR json_array_length(json_extract(s.classification,'$.acceptedBarcodes'))>0) AND s.id=(SELECT l.id FROM shopping_items l WHERE l.normalized_name=s.normalized_name AND (json_extract(l.classification,'$.confirmed')=1 OR json_extract(l.classification,'$.categoryConfirmed')=1 OR json_array_length(json_extract(l.classification,'$.acceptedBarcodes'))>0) ORDER BY l.updated_at DESC,l.version DESC,l.id DESC LIMIT 1)) ORDER BY sort_order,id`,
      ),
      env.DB.prepare('SELECT * FROM categories ORDER BY sort_order,id'),
      env.DB.prepare('SELECT * FROM stores ORDER BY sort_order,id'),
      env.DB.prepare('SELECT * FROM item_suggestions ORDER BY last_used_at DESC'),
      env.DB.prepare('SELECT * FROM products ORDER BY updated_at DESC'),
    ]);
    return json(
      {
        schemaVersion: 2,
        exportedAt: now(),
        generation: String(result[0].results[0].value),
        items: result[1].results.map(item),
        categories: result[2].results.map(category),
        stores: result[3].results.map(store),
        suggestions: result[4].results.map(suggestion),
        products: result[5].results.map(productFromRow),
      },
      200,
      { 'Content-Disposition': 'attachment; filename="einkaufsliste-backup.json"' },
    );
  }
  admin(user);
  if (request.method !== 'POST') throw new HttpError(405, 'Methode nicht erlaubt.');
  const body = record(await readJson(request, 3_000_000));
  const validated = validateBackup(body.backup);
  const digest = await hashToken(JSON.stringify(validated));
  const generation = (await env.DB.prepare(generationSQL).first<{ value: string }>())!.value;
  if (path === '/api/backup/preview')
    return json({
      digest,
      expectedGeneration: generation,
      counts: {
        items: validated.items.filter((entry) => !entry.deleted).length,
        categories: validated.categories.length,
        stores: validated.stores.length,
        suggestions: validated.suggestions.length,
        products: validated.products?.length ?? 0,
      },
    });
  if (path !== '/api/backup/import') return nullResponse();
  if (body.confirm !== true || body.digest !== digest || body.expectedGeneration !== generation)
    throw new HttpError(409, 'Importvorschau erneut prüfen und ausdrücklich bestätigen.');
  const nextGeneration = crypto.randomUUID();
  const suggestionChunks: Suggestion[][] = [];
  for (let start = 0; start < validated.suggestions.length; start += 500)
    suggestionChunks.push(validated.suggestions.slice(start, start + 500));
  const productChunks: Product[][] = [];
  for (let start = 0; start < (validated.products?.length ?? 0); start += 500)
    productChunks.push(validated.products!.slice(start, start + 500));
  // A temporary CAS guard causes the entire D1 batch to roll back if another
  // import won since preview. No destructive statement can run on a stale generation.
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO import_guards(id,valid) VALUES(?,CASE WHEN (${generationSQL})=? THEN 1 ELSE 0 END)`,
      ).bind(nextGeneration, generation),
      env.DB.prepare("UPDATE application_settings SET value=? WHERE key='generation'").bind(
        nextGeneration,
      ),
      env.DB.prepare('DELETE FROM shopping_items'),
      env.DB.prepare('DELETE FROM item_suggestions'),
      env.DB.prepare('DELETE FROM products'),
      env.DB.prepare('DELETE FROM product_lookup_cache'),
      env.DB.prepare('DELETE FROM categories'),
      env.DB.prepare('DELETE FROM stores'),
      env.DB.prepare(
        `INSERT INTO categories(id,name,sort_order,icon) SELECT json_extract(value,'$.id'),json_extract(value,'$.name'),json_extract(value,'$.sortOrder'),json_extract(value,'$.icon') FROM json_each(?)`,
      ).bind(JSON.stringify(validated.categories)),
      env.DB.prepare(
        `INSERT INTO stores(id,name,sort_order,icon,is_default) SELECT json_extract(value,'$.id'),json_extract(value,'$.name'),json_extract(value,'$.sortOrder'),json_extract(value,'$.icon'),json_extract(value,'$.isDefault') FROM json_each(?)`,
      ).bind(JSON.stringify(validated.stores)),
      ...productChunks.map((chunk) =>
        env.DB.prepare(
          `INSERT INTO products(id,barcode,barcode_format,name,brand,package_size,category_id,store_id,image_url,source,source_product_id,manually_verified,version,created_at,updated_at,last_lookup_at,expires_at,generation)
        SELECT json_extract(value,'$.id'),json_extract(value,'$.barcode'),json_extract(value,'$.barcodeFormat'),json_extract(value,'$.name'),json_extract(value,'$.brand'),json_extract(value,'$.packageSize'),json_extract(value,'$.categoryId'),json_extract(value,'$.storeId'),json_extract(value,'$.imageUrl'),json_extract(value,'$.source'),json_extract(value,'$.sourceProductId'),json_extract(value,'$.manuallyVerified'),json_extract(value,'$.version'),json_extract(value,'$.createdAt'),json_extract(value,'$.updatedAt'),json_extract(value,'$.lastLookupAt'),json_extract(value,'$.expiresAt'),? FROM json_each(?)`,
        ).bind(nextGeneration, JSON.stringify(chunk)),
      ),
      env.DB.prepare(
        `INSERT INTO shopping_items(id,name,normalized_name,quantity,category_id,store_id,completed,sort_order,created_at,updated_at,created_by,updated_by,version,deleted,generation,product_id,barcode,history_hidden,classification)
      SELECT json_extract(value,'$.id'),json_extract(value,'$.name'),json_extract(value,'$.normalizedName'),json_extract(value,'$.quantity'),json_extract(value,'$.categoryId'),json_extract(value,'$.storeId'),json_extract(value,'$.completed'),json_extract(value,'$.sortOrder'),json_extract(value,'$.createdAt'),?, ?, ?,json_extract(value,'$.version'),json_extract(value,'$.deleted'),?,json_extract(value,'$.productId'),json_extract(value,'$.barcode'),COALESCE(json_extract(value,'$.historyHidden'),0),COALESCE(json_extract(value,'$.classification'),'{}') FROM json_each(?)`,
      ).bind(
        now(),
        user.id,
        user.id,
        nextGeneration,
        JSON.stringify(
          validated.items.map((entry) => ({ ...entry, normalizedName: normalizeName(entry.name) })),
        ),
      ),
      env.DB.prepare('DELETE FROM item_suggestions'),
      ...suggestionChunks.map((chunk) =>
        env.DB.prepare(
          `INSERT INTO item_suggestions(id,normalized_name,name,quantity,category_id,store_id,use_count,last_used_at)
      SELECT json_extract(value,'$.id'),json_extract(value,'$.normalizedName'),json_extract(value,'$.name'),json_extract(value,'$.quantity'),json_extract(value,'$.categoryId'),json_extract(value,'$.storeId'),json_extract(value,'$.useCount'),json_extract(value,'$.lastUsedAt') FROM json_each(?)`,
        ).bind(JSON.stringify(chunk)),
      ),
      env.DB.prepare('DELETE FROM import_guards WHERE id=?').bind(nextGeneration),
    ]);
  } catch (error) {
    const current = (await env.DB.prepare(generationSQL).first<{ value: string }>())?.value;
    if (current !== generation)
      throw new HttpError(
        409,
        'Ein anderer Import hat die Liste geändert. Vorschau erneut prüfen.',
      );
    throw error;
  }
  return json({ ok: true, generation: nextGeneration });
}
function nullResponse(): never {
  throw new HttpError(404, 'Endpunkt nicht gefunden.');
}

export async function handleData(
  request: Request,
  env: Env,
  user: AuthUser,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path === '/api/sync') return sync(request, env, user);
  const match = /^\/api\/(categories|stores)(?:\/([^/]+))?$/u.exec(path);
  if (match)
    return catalog(
      request,
      env,
      user,
      match[1] as 'categories' | 'stores',
      match[2] ? decodeURIComponent(match[2]) : undefined,
    );
  if (path === '/api/backup' || path === '/api/backup/preview' || path === '/api/backup/import')
    return backup(request, env, user, path);
  return null;
}
