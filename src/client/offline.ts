import { openDB, type IDBPDatabase } from 'idb';
import type {
  CatalogEntry,
  DuplicateConflict,
  ItemConflict,
  ShoppingItem,
  Store,
  Suggestion,
  SyncOperation,
  SyncResponse,
} from '../shared/model';
import { normalizeName, sortItems } from '../shared/model';
import { moveCategory, orderCategories } from '../shared/categoryOrder';
import type { Product, ProductConflict, ProductLookup } from '../shared/product';
import { duplicateMatch, findDuplicates, matchesStore, type StoreFilter } from '../shared/shopping';

export interface BulkDeleteUndo {
  generation: string;
  items: { itemId: string; baseVersion: number; deleteOperationId: string }[];
}

export interface LocalState {
  syncProtocol: 2;
  userId: string;
  generation: string;
  cursor: number;
  items: ShoppingItem[];
  categories: CatalogEntry[];
  stores: Store[];
  suggestions: Suggestion[];
  queue: SyncOperation[];
  quarantined: SyncOperation[];
  products: Product[];
  productCache: { barcode: string; result: ProductLookup; expiresAt: number }[];
  productConflicts: (ProductConflict & { operation: SyncOperation })[];
  duplicateConflicts: (DuplicateConflict & { operation: SyncOperation })[];
  itemConflicts: (ItemConflict & { operation: SyncOperation })[];
}

let connection: Promise<IDBPDatabase> | undefined;
function database() {
  return (connection ??= openDB('einkaufsliste-offline-v1', 1, {
    upgrade(db) {
      db.createObjectStore('users', { keyPath: 'userId' });
    },
  }));
}
export function emptyState(userId: string): LocalState {
  return {
    syncProtocol: 2,
    userId,
    generation: '',
    cursor: 0,
    items: [],
    categories: [],
    stores: [],
    suggestions: [],
    queue: [],
    quarantined: [],
    products: [],
    productCache: [],
    productConflicts: [],
    duplicateConflicts: [],
    itemConflicts: [],
  };
}
export async function readState(userId: string): Promise<LocalState> {
  return hydrate(userId, await (await database()).get('users', userId));
}
function hydrate(userId: string, stored: Partial<LocalState> | undefined): LocalState {
  const state = { ...emptyState(userId), ...stored };
  if (stored && stored.syncProtocol !== 2) {
    // Earlier versions generated Undo restores from freshly loaded versions.
    // Keep those drafts for review; an upgrade must not authorize them silently.
    const unsafeRestores = state.queue.filter(
      (operation) => !operation.entity && operation.kind === 'restore' && !operation.undoOf,
    );
    const unsafeIds = new Set(unsafeRestores.map((operation) => operation.id));
    const quarantinedIds = new Set(state.quarantined.map((operation) => operation.id));
    state.quarantined.push(
      ...unsafeRestores.filter((operation) => !quarantinedIds.has(operation.id)),
    );
    state.queue = state.queue.filter((operation) => !unsafeIds.has(operation.id));
  }
  state.syncProtocol = 2;
  return state;
}
// Every read/modify/write happens inside a single IndexedDB transaction, including across tabs.
async function updateState(
  userId: string,
  change: (state: LocalState) => void,
): Promise<LocalState> {
  const db = await database();
  const tx = db.transaction('users', 'readwrite');
  const state = hydrate(userId, await tx.store.get(userId));
  change(state);
  await tx.store.put(state);
  await tx.done;
  return state;
}
export function enqueue(userId: string, operation: SyncOperation) {
  return enqueueMany(userId, [operation]);
}
export function enqueueMany(userId: string, operations: SyncOperation[]) {
  return updateState(userId, (state) => appendOperations(state, operations));
}
function appendOperations(state: LocalState, operations: SyncOperation[]): void {
  if (!state.generation) throw new Error('Bitte die Liste einmal online öffnen.');
  if (operations.some((operation) => operation.generation !== state.generation))
    throw new Error('Die Liste wurde wiederhergestellt. Bitte die Änderung erneut prüfen.');
  if (state.queue.length + operations.length > 5000)
    throw new Error('Bitte zuerst ausstehende Änderungen synchronisieren.');
  for (const operation of operations) {
    if (
      state.queue.some((entry) => entry.id === operation.id) ||
      state.duplicateConflicts.some((entry) => entry.operationId === operation.id) ||
      state.itemConflicts.some((entry) => entry.operationId === operation.id)
    )
      continue;
    if (
      !operation.entity &&
      operation.kind === 'create' &&
      operation.patch &&
      !operation.allowDuplicate
    ) {
      const candidate = { ...operation.patch, id: operation.itemId };
      const existingItem = findDuplicates(visibleItems(state), candidate)[0];
      if (existingItem) {
        state.duplicateConflicts.push({
          operationId: operation.id,
          existingItem,
          matchedBy: duplicateMatch(existingItem, candidate) ?? 'name',
          operation,
        });
        continue;
      }
    }
    state.queue.push(operation);
  }
}
/** Persist conflict drafts before removing receipts so retries cannot lose the user's input. */
export function acceptSync(
  userId: string,
  result: SyncResponse,
  requestedGeneration?: string,
): Promise<LocalState> {
  return updateState(userId, (state) => {
    // A response from another tab's previous generation must never undo a restore.
    if (
      requestedGeneration !== undefined &&
      state.generation !== requestedGeneration &&
      state.generation !== result.generation
    )
      return;
    const ack = new Set(result.acknowledged ?? []);
    const rejectedItems = new Set((result.itemConflicts ?? []).map((entry) => entry.operationId));
    for (const conflict of result.itemConflicts ?? []) {
      const operation = state.queue.find((entry) => entry.id === conflict.operationId);
      if (!operation) continue;
      if (!state.itemConflicts.some((entry) => entry.operationId === conflict.operationId))
        state.itemConflicts.push({ ...conflict, operation });
      const duplicate = state.duplicateConflicts.find(
        (entry) => entry.operationId === operation.resolvesDuplicate,
      );
      if (
        duplicate &&
        conflict.existingItem &&
        duplicateMatch(conflict.existingItem, {
          ...duplicate.operation.patch,
          id: duplicate.operation.itemId,
        })
      ) {
        duplicate.existingItem = conflict.existingItem;
        duplicate.matchedBy =
          duplicateMatch(conflict.existingItem, {
            ...duplicate.operation.patch,
            id: duplicate.operation.itemId,
          }) ?? duplicate.matchedBy;
      }
    }
    for (const operation of state.queue) {
      if (!ack.has(operation.id) || rejectedItems.has(operation.id) || !operation.resolvesDuplicate)
        continue;
      state.duplicateConflicts = state.duplicateConflicts.filter(
        (entry) => entry.operationId !== operation.resolvesDuplicate,
      );
      state.itemConflicts = state.itemConflicts.filter(
        (entry) => entry.operation.resolvesDuplicate !== operation.resolvesDuplicate,
      );
    }
    for (const conflict of result.duplicates ?? []) {
      const operation = state.queue.find((entry) => entry.id === conflict.operationId);
      if (
        operation &&
        !state.duplicateConflicts.some((entry) => entry.operationId === conflict.operationId)
      )
        state.duplicateConflicts.push({ ...conflict, operation });
    }
    for (const conflict of result.conflicts ?? []) {
      const operation = state.queue.find((op) => op.id === conflict.operationId);
      if (
        operation &&
        !state.productConflicts.some((entry) => entry.operationId === conflict.operationId)
      )
        state.productConflicts.push({ ...conflict, operation });
    }
    state.queue = state.queue.filter((op) => !ack.has(op.id));
    // Network responses may complete out of order across tabs.
    if (state.generation === result.generation && result.cursor < state.cursor) return;
    if (state.generation && state.generation !== result.generation) {
      state.quarantined.push(...state.queue);
      state.queue = [];
      state.productCache = [];
      // Keep conflict drafts visible across restores, but never replay them automatically.
    }
    const items = new Map((result.reset ? [] : state.items).map((item) => [item.id, item]));
    for (const item of result.items) items.set(item.id, item);
    state.items = [...items.values()];
    state.generation = result.generation;
    state.cursor = result.cursor;
    if (result.categories) state.categories = result.categories;
    if (result.stores) state.stores = result.stores;
    if (result.suggestions) state.suggestions = result.suggestions;
    if (result.products) {
      state.products = result.products;
    } else if (result.reset) state.products = [];
  });
}
export function clearQuarantine(userId: string) {
  return updateState(userId, (state) => {
    state.quarantined = [];
  });
}

export function visibleItems(state: LocalState): ShoppingItem[] {
  const items = new Map(state.items.map((item) => [item.id, { ...item }]));
  for (const op of state.queue) {
    if (op.entity === 'product' || op.entity === 'suggestion' || op.entity === 'category') continue;
    const item = items.get(op.itemId);
    if (op.entity === 'history') {
      if (item?.deleted && !item.historyHidden && item.version === op.baseVersion) {
        item.historyHidden = true;
        item.version += 1;
        item.lastOperationId = op.id;
      }
      continue;
    }
    if (op.kind === 'create' && !item) {
      const now = new Date().toISOString();
      items.set(op.itemId, {
        id: op.itemId,
        name: '',
        quantity: '',
        categoryId: null,
        storeId: null,
        completed: false,
        sortOrder: 0,
        createdAt: now,
        updatedAt: now,
        createdBy: state.userId,
        updatedBy: state.userId,
        version: 1,
        deleted: false,
        ...op.patch,
        lastOperationId: op.id,
      });
    } else if (item) {
      const matchesVersion = op.baseVersion === undefined || op.baseVersion === item.version;
      const matchesUndo = !op.undoOf || op.undoOf === item.lastOperationId;
      if (
        op.kind === 'delete' &&
        !item.deleted &&
        matchesVersion &&
        (!op.completedOnly || item.completed)
      ) {
        item.deleted = true;
        item.version += 1;
        item.lastOperationId = op.id;
      } else if (
        op.kind === 'restore' &&
        item.deleted &&
        op.baseVersion === item.version &&
        matchesUndo
      ) {
        item.deleted = false;
        item.historyHidden = false;
        Object.assign(item, op.patch);
        item.version += 1;
        item.lastOperationId = op.id;
      } else if (op.kind === 'patch' && !item.deleted && matchesUndo && matchesVersion) {
        Object.assign(item, op.patch);
        if (op.patch?.classification) item.updatedAt = new Date().toISOString();
        item.version += 1;
        item.lastOperationId = op.id;
      }
    }
  }
  return sortItems([...items.values()]);
}

export function visibleCategories(state: LocalState): CatalogEntry[] {
  let categories = orderCategories(state.categories);
  for (const operation of state.queue) {
    if (operation.entity === 'category' && operation.categoryIds)
      categories = orderCategories(categories, operation.categoryIds);
  }
  return categories;
}

/** Read the projected order inside the write transaction to preserve concurrent tab changes. */
export function queueCategoryOrder(userId: string, activeId: string, overId: string) {
  return updateState(userId, (state) => {
    const categories = visibleCategories(state);
    const ids = categories.map((category) => category.id);
    const from = ids.indexOf(activeId);
    const to = ids.indexOf(overId);
    if (from < 0 || to < 0 || from === to) return;
    if (ids.length > 500) throw new Error('Maximal 500 Kategorien können sortiert werden.');
    appendOperations(state, [
      {
        id: crypto.randomUUID(),
        itemId: '*',
        entity: 'category',
        kind: 'patch',
        categoryIds: moveCategory(categories, activeId, overId),
        generation: state.generation,
      },
    ]);
  });
}

export function localSuggestions(state: LocalState): Suggestion[] {
  const suggestions = new Map(state.suggestions.map((s) => [s.normalizedName, s]));
  for (const op of state.queue) {
    if (op.entity === 'suggestion' && op.kind === 'delete' && op.itemId === '*') {
      suggestions.clear();
      continue;
    }
    if (op.entity) continue;
    if (op.kind !== 'create' || !op.patch?.name) continue;
    const key = normalizeName(op.patch.name);
    const old = suggestions.get(key);
    suggestions.set(key, {
      id: old?.id ?? op.itemId,
      name: op.patch.name,
      normalizedName: key,
      quantity: op.patch.quantity ?? '',
      categoryId: op.patch.categoryId ?? null,
      storeId: op.patch.storeId ?? null,
      useCount: (old?.useCount ?? 0) + 1,
      lastUsedAt: new Date().toISOString(),
    });
  }
  return [...suggestions.values()];
}

export function visibleProducts(state: LocalState): Product[] {
  const products = new Map((state.products ?? []).map((product) => [product.id, { ...product }]));
  for (const op of state.queue) {
    if (op.entity !== 'product' || !op.product) continue;
    const old = products.get(op.itemId);
    if (old && op.baseVersion !== old.version) continue;
    const now = new Date().toISOString();
    products.set(op.itemId, {
      id: op.itemId,
      name: '',
      brand: '',
      packageSize: '',
      categoryId: null,
      storeId: null,
      imageUrl: null,
      source: 'manual',
      sourceProductId: null,
      createdAt: now,
      updatedAt: now,
      lastLookupAt: null,
      expiresAt: null,
      generation: state.generation,
      ...old,
      ...op.product,
      version: (old?.version ?? 0) + 1,
      manuallyVerified: true,
    });
  }
  return [...products.values()];
}

export function cacheLookup(
  userId: string,
  result: ProductLookup,
  requestedGeneration: string,
): Promise<LocalState> {
  return updateState(userId, (state) => {
    if (
      state.generation !== requestedGeneration ||
      (result.product && result.product.generation !== state.generation)
    )
      return;
    const confirmed = visibleProducts(state).find((product) => product.barcode === result.barcode);
    if (confirmed?.manuallyVerified && !result.product?.manuallyVerified) return;
    if (result.product || result.reason === 'not_found') {
      const expiry = result.product?.manuallyVerified
        ? Number.MAX_SAFE_INTEGER
        : result.product?.expiresAt
          ? Date.parse(result.product.expiresAt)
          : Date.now() + (result.product ? 30 * 86400000 : 3600000);
      state.productCache = state.productCache.filter((entry) => entry.barcode !== result.barcode);
      state.productCache.push({ barcode: result.barcode, result, expiresAt: expiry });
      // Bound the lookup cache; manually verified shared products live separately.
      state.productCache = state.productCache.slice(-500);
      if (result.product) {
        const index = state.products.findIndex((p) => p.id === result.product!.id);
        if (index < 0) state.products.push(result.product);
        else if (state.products[index].version <= result.product.version)
          state.products[index] = result.product;
      }
    }
  });
}
export function dismissProductConflict(userId: string, operationId: string) {
  return updateState(userId, (state) => {
    state.productConflicts = state.productConflicts.filter(
      (entry) => entry.operationId !== operationId,
    );
  });
}

/** Explicit resolution uses a fresh receipt ID; a rejected server receipt is immutable. */
export function resolveDuplicate(
  userId: string,
  operationId: string,
  resolution: 'keep' | 'discard',
) {
  return updateState(userId, (state) => {
    const conflict = state.duplicateConflicts.find((entry) => entry.operationId === operationId);
    if (!conflict) return;
    if (state.queue.some((entry) => entry.resolvesDuplicate === operationId))
      throw new Error('Die Mengenänderung wird noch synchronisiert. Bitte kurz warten.');
    if (resolution === 'keep')
      appendOperations(state, [
        { ...conflict.operation, id: crypto.randomUUID(), allowDuplicate: true },
      ]);
    state.duplicateConflicts = state.duplicateConflicts.filter(
      (entry) => entry.operationId !== operationId,
    );
    state.itemConflicts = state.itemConflicts.filter(
      (entry) => entry.operation.resolvesDuplicate !== operationId,
    );
  });
}

/** Rejected conditional edits remain drafts until a fresh explicit decision. */
export function resolveItemConflict(
  userId: string,
  operationId: string,
  resolution: 'retry' | 'discard',
) {
  return updateState(userId, (state) => {
    const conflict = state.itemConflicts.find((entry) => entry.operationId === operationId);
    if (!conflict) return;
    if (resolution === 'retry') {
      if (conflict.operation.generation !== state.generation)
        throw new Error('Die Liste wurde wiederhergestellt. Bitte die Änderung erneut prüfen.');
      const item = visibleItems(state).find(
        (entry) => entry.id === conflict.operation.itemId && !entry.deleted,
      );
      if (!item) throw new Error('Der Artikel wurde gelöscht. Dein Entwurf bleibt gespeichert.');
      appendOperations(state, [
        { ...conflict.operation, id: crypto.randomUUID(), baseVersion: item.version },
      ]);
    }
    state.itemConflicts = state.itemConflicts.filter((entry) => entry.operationId !== operationId);
  });
}

/** Selection, predicted tombstone versions and queue insertion share one transaction. */
export async function queueDeleteItems(
  userId: string,
  itemIds?: string[],
  completedOnly = false,
  storeFilter?: StoreFilter,
): Promise<{ state: LocalState; undo: BulkDeleteUndo }> {
  let undo: BulkDeleteUndo = { generation: '', items: [] };
  const ids = itemIds ? new Set(itemIds) : undefined;
  const state = await updateState(userId, (current) => {
    const selected = visibleItems(current).filter(
      (entry) =>
        !entry.deleted &&
        (!ids || ids.has(entry.id)) &&
        (!completedOnly || entry.completed) &&
        matchesStore(entry, storeFilter),
    );
    const operations: SyncOperation[] = selected.map((entry) => ({
      id: crypto.randomUUID(),
      itemId: entry.id,
      kind: 'delete',
      generation: current.generation,
      baseVersion: entry.version,
      completedOnly,
    }));
    appendOperations(current, operations);
    undo = {
      generation: current.generation,
      items: operations.map((operation) => ({
        itemId: operation.itemId,
        baseVersion: operation.baseVersion! + 1,
        deleteOperationId: operation.id,
      })),
    };
  });
  return { state, undo };
}

export function queueUndoDelete(userId: string, undo: BulkDeleteUndo): Promise<LocalState> {
  return updateState(userId, (state) => {
    if (undo.generation !== state.generation)
      throw new Error(
        'Die Liste wurde wiederhergestellt. Diese Löschung kann nicht mehr rückgängig gemacht werden.',
      );
    const current = new Map(visibleItems(state).map((entry) => [entry.id, entry]));
    const operations: SyncOperation[] = [];
    for (const saved of undo.items) {
      const entry = current.get(saved.itemId);
      if (
        !entry?.deleted ||
        entry.version !== saved.baseVersion ||
        entry.lastOperationId !== saved.deleteOperationId
      )
        continue;
      operations.push({
        id: crypto.randomUUID(),
        itemId: saved.itemId,
        kind: 'restore',
        generation: state.generation,
        baseVersion: saved.baseVersion,
        undoOf: saved.deleteOperationId,
      });
    }
    appendOperations(state, operations);
  });
}

export function queueClearHistory(userId: string, itemIds?: string[]): Promise<LocalState> {
  return updateState(userId, (state) => {
    const ids = itemIds ? new Set(itemIds) : undefined;
    appendOperations(
      state,
      visibleItems(state)
        .filter((entry) => entry.deleted && !entry.historyHidden && (!ids || ids.has(entry.id)))
        .map((entry) => ({
          id: crypto.randomUUID(),
          entity: 'history',
          itemId: entry.id,
          kind: 'delete',
          generation: state.generation,
          baseVersion: entry.version,
        })),
    );
  });
}

export function queueResetSuggestions(userId: string): Promise<LocalState> {
  return updateState(userId, (state) =>
    appendOperations(state, [
      {
        id: crypto.randomUUID(),
        entity: 'suggestion',
        itemId: '*',
        kind: 'delete',
        generation: state.generation,
      },
    ]),
  );
}
