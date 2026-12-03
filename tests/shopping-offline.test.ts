import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { describe, expect, it, vi } from 'vitest';
import {
  acceptSync,
  enqueue,
  enqueueMany,
  localSuggestions,
  queueClearHistory,
  queueDeleteItems,
  queueResetSuggestions,
  queueUndoDelete,
  readState,
  resolveDuplicate,
  visibleItems,
  visibleProducts,
} from '../src/client/offline';
import type { ShoppingItem, SyncOperation, SyncResponse } from '../src/shared/model';
import { normalizeBarcode } from '../src/shared/product';
import { findBarcodeMatches, shoppingProgress } from '../src/shared/shopping';
import { smartSuggestions } from '../src/shared/matching';

const generation = 'shopping-generation';
function item(changes: Partial<ShoppingItem> = {}): ShoppingItem {
  return {
    id: crypto.randomUUID(),
    name: 'Milch',
    quantity: '1 l',
    categoryId: null,
    storeId: null,
    completed: false,
    sortOrder: 0,
    createdAt: '2026-11-18T08:00:00.000Z',
    updatedAt: '2026-11-18T08:00:00.000Z',
    createdBy: 'alice',
    updatedBy: 'alice',
    version: 1,
    deleted: false,
    ...changes,
  };
}
function snapshot(items: ShoppingItem[] = [], changes: Partial<SyncResponse> = {}): SyncResponse {
  return { generation, cursor: 1, reset: true, hasMore: false, items, suggestions: [], ...changes };
}
function create(changes: Partial<SyncOperation> = {}): SyncOperation {
  return {
    id: crypto.randomUUID(),
    itemId: crypto.randomUUID(),
    kind: 'create',
    generation,
    patch: { name: 'Milch', quantity: '2 l', storeId: null },
    ...changes,
  };
}
async function userWith(items: ShoppingItem[] = []) {
  const user = crypto.randomUUID();
  await acceptSync(user, snapshot(items));
  return user;
}

describe('Dublettenentwürfe bleiben offline und bei Serverkonflikten erhalten', () => {
  it('speichert den vollständigen Serverkonflikt vor ACK und dedupliziert wiederholte Antworten', async () => {
    const user = await userWith();
    const draft = create();
    await enqueue(user, draft);
    const existing = item({ quantity: '500 ml', completed: true });
    const response = snapshot([existing], {
      cursor: 2,
      acknowledged: [draft.id],
      duplicates: [{ operationId: draft.id, existingItem: existing, matchedBy: 'name' }],
    });
    await acceptSync(user, response, generation);
    await acceptSync(user, response, generation);
    vi.resetModules();
    const reopened = await import('../src/client/offline');
    const state = await reopened.readState(user);
    expect(state.queue).toEqual([]);
    expect(state.duplicateConflicts).toHaveLength(1);
    expect(state.duplicateConflicts[0]).toMatchObject({ operation: draft, existingItem: existing });
    expect(visibleItems(state)).toEqual([existing]);
  });
  it('prüft lokale und gleichzeitig eingereihte Artikel atomar einschließlich erledigter Artikel', async () => {
    const existing = item({ completed: true });
    const user = await userWith([existing]);
    const draft = create();
    await enqueue(user, draft);
    expect((await readState(user)).queue).toEqual([]);
    expect((await readState(user)).duplicateConflicts[0].operation).toEqual(draft);
    const freshUser = await userWith();
    const first = create();
    const second = create();
    await Promise.all([enqueue(freshUser, first), enqueue(freshUser, second)]);
    const state = await readState(freshUser);
    expect(state.queue).toHaveLength(1);
    expect(state.duplicateConflicts).toHaveLength(1);
  });
  it('lässt bewusstes Trotzdem mit neuer Operations-ID zu und verwirft Entwürfe nur ausdrücklich', async () => {
    const user = await userWith([item()]);
    const draft = create();
    await enqueue(user, draft);
    await resolveDuplicate(user, draft.id, 'keep');
    const kept = await readState(user);
    expect(kept.queue).toHaveLength(1);
    expect(kept.queue[0]).toMatchObject({
      itemId: draft.itemId,
      patch: draft.patch,
      allowDuplicate: true,
    });
    expect(kept.queue[0].id).not.toBe(draft.id);
    expect(kept.duplicateConflicts).toEqual([]);
    const other = create();
    await enqueue(user, other);
    await resolveDuplicate(user, other.id, 'discard');
    expect((await readState(user)).queue).toHaveLength(1);
    expect((await readState(user)).duplicateConflicts).toEqual([]);
  });
  it('behandelt andere Geschäfte getrennt und respektiert einen expliziten Override', async () => {
    const user = await userWith([item({ storeId: 'edeka' })]);
    await enqueueMany(user, [
      create({ patch: { name: 'Milch', storeId: 'rewe' } }),
      create({ patch: { name: 'Milch', storeId: 'edeka' }, allowDuplicate: true }),
    ]);
    expect((await readState(user)).queue).toHaveLength(2);
    expect((await readState(user)).duplicateConflicts).toEqual([]);
  });
  it('erhält einen Konfliktentwurf beim Import ohne ihn auf die neue Generation umzuschreiben', async () => {
    const user = await userWith([item()]);
    const draft = create();
    await enqueue(user, draft);
    await acceptSync(user, snapshot([], { generation: 'restored', cursor: 9 }), generation);
    await expect(resolveDuplicate(user, draft.id, 'keep')).rejects.toThrow(/wiederhergestellt/);
    expect((await readState(user)).duplicateConflicts[0].operation).toEqual(draft);
    expect((await readState(user)).queue).toEqual([]);
  });
});

describe('versionierte Sammellöschung und Undo', () => {
  it('legt unsichere alte Restore-Entwürfe beim Protokollupgrade unverändert zur Prüfung beiseite', async () => {
    const user = crypto.randomUUID();
    const milk = item({ deleted: true, version: 2 });
    const unsafe: SyncOperation = {
      id: crypto.randomUUID(),
      itemId: milk.id,
      generation,
      kind: 'restore',
      baseVersion: 2,
      patch: { name: 'Alter Undo-Entwurf' },
    };
    const patch: SyncOperation = {
      id: crypto.randomUUID(),
      itemId: milk.id,
      generation,
      kind: 'patch',
      patch: { quantity: '3 l' },
    };
    const db = await openDB('einkaufsliste-offline-v1', 1);
    await db.put('users', {
      userId: user,
      generation,
      cursor: 1,
      items: [milk],
      categories: [],
      stores: [],
      suggestions: [],
      queue: [unsafe, patch],
      quarantined: [],
    });
    db.close();
    const migrated = await readState(user);
    expect(migrated.syncProtocol).toBe(2);
    expect(migrated.queue).toEqual([patch]);
    expect(migrated.quarantined).toEqual([unsafe]);
    const deliberate = { ...unsafe, id: crypto.randomUUID(), patch: undefined };
    await enqueue(user, deliberate);
    const saved = await readState(user);
    expect(saved.queue).toEqual([patch, deliberate]);
    expect(saved.quarantined).toEqual([unsafe]);
    expect(visibleItems(saved)[0]).toMatchObject({ deleted: false, version: 3 });
  });
  it('projiziert Versionsbedingungen bei normalen Patches genauso wie auf dem Server', async () => {
    const milk = item({ version: 4 });
    const user = await userWith([milk]);
    const state = await enqueue(user, {
      id: crypto.randomUUID(),
      itemId: milk.id,
      kind: 'patch',
      generation,
      baseVersion: 3,
      patch: { completed: true },
    });
    expect(visibleItems(state)[0]).toMatchObject({ completed: false, version: 4 });
    const removed = item({ deleted: true, historyHidden: true, version: 2 });
    const other = await userWith([removed]);
    const restored = await enqueue(other, {
      id: crypto.randomUUID(),
      itemId: removed.id,
      kind: 'restore',
      generation,
      baseVersion: 2,
    });
    expect(visibleItems(restored)[0]).toMatchObject({
      deleted: false,
      historyHidden: false,
      version: 3,
    });
  });
  it('löscht nur erledigte Artikel im gewählten Geschäft und stellt sie auch offline wieder her', async () => {
    const milk = item({ completed: true });
    const open = item({ name: 'Äpfel' });
    const other = item({ name: 'Brot', completed: true, storeId: 'edeka' });
    const user = await userWith([milk, open, other]);
    const { state, undo } = await queueDeleteItems(user, undefined, true, 'none');
    expect(undo.items).toHaveLength(1);
    expect(undo.items[0]).toMatchObject({
      itemId: milk.id,
      baseVersion: 2,
      deleteOperationId: state.queue[0].id,
    });
    expect(visibleItems(state).find((entry) => entry.id === milk.id)).toMatchObject({
      deleted: true,
      completed: true,
      version: 2,
    });
    expect(visibleItems(state).find((entry) => entry.id === open.id)?.deleted).toBe(false);
    expect(visibleItems(state).find((entry) => entry.id === other.id)?.deleted).toBe(false);
    const restored = await queueUndoDelete(user, undo);
    expect(visibleItems(restored).find((entry) => entry.id === milk.id)).toMatchObject({
      deleted: false,
      completed: true,
      version: 3,
    });
    expect(restored.queue[1]).toMatchObject({
      kind: 'restore',
      baseVersion: 2,
      undoOf: state.queue[0].id,
    });
  });
  it('nimmt vorherige lokale Änderungen in die vorhergesagte Version auf und reiht das ganze Batch atomar ein', async () => {
    const milk = item();
    const bread = item({ name: 'Brot', completed: true });
    const user = await userWith([milk, bread]);
    await enqueue(user, {
      id: crypto.randomUUID(),
      itemId: milk.id,
      generation,
      kind: 'patch',
      patch: { completed: true },
    });
    const { state, undo } = await queueDeleteItems(user, undefined, true);
    expect(state.queue).toHaveLength(3);
    expect(undo.items.find((entry) => entry.itemId === milk.id)?.baseVersion).toBe(3);
    expect(undo.items.find((entry) => entry.itemId === bread.id)?.baseVersion).toBe(2);
  });
  it('unterstützt Undo nach Online-ACK auch bei inzwischen offline gegangenem Gerät', async () => {
    const milk = item({ completed: true });
    const user = await userWith([milk]);
    const { state, undo } = await queueDeleteItems(user, [milk.id]);
    const deletion = state.queue[0];
    await acceptSync(
      user,
      snapshot([{ ...milk, deleted: true, version: 2, lastOperationId: deletion.id }], {
        cursor: 2,
        acknowledged: [deletion.id],
      }),
      generation,
    );
    const restored = await queueUndoDelete(user, undo);
    expect(restored.queue[0]).toMatchObject({ kind: 'restore', undoOf: deletion.id });
    expect(visibleItems(restored)[0].deleted).toBe(false);
  });
  it('stellt eine fremde Löschung trotz gleicher erwarteter Tombstone-Version nicht wieder her', async () => {
    const milk = item({ completed: true });
    const user = await userWith([milk]);
    const { state, undo } = await queueDeleteItems(user, [milk.id]);
    await acceptSync(
      user,
      snapshot([{ ...milk, deleted: true, version: 2, lastOperationId: crypto.randomUUID() }], {
        cursor: 2,
        acknowledged: [state.queue[0].id],
      }),
      generation,
    );
    const restored = await queueUndoDelete(user, undo);
    expect(restored.queue).toEqual([]);
    expect(visibleItems(restored)[0].deleted).toBe(true);
  });
  it('ignoriert verspätetes Undo nach weiteren Änderungen und verbietet Generationenwechsel', async () => {
    const milk = item({ completed: true });
    const user = await userWith([milk]);
    const { state, undo } = await queueDeleteItems(user, [milk.id]);
    await acceptSync(
      user,
      snapshot([{ ...milk, deleted: true, version: 4, lastOperationId: state.queue[0].id }], {
        cursor: 4,
        acknowledged: [state.queue[0].id],
      }),
      generation,
    );
    expect((await queueUndoDelete(user, undo)).queue).toEqual([]);
    await acceptSync(user, snapshot([], { generation: 'restored', cursor: 10 }), generation);
    await expect(queueUndoDelete(user, undo)).rejects.toThrow(/wiederhergestellt/);
  });
});

describe('Verlauf, Artikelvorschläge und Produktkatalog bleiben getrennt', () => {
  it('ordnet einen unbekannten Barcode offline einem vorhandenen Artikel zu, hakt ihn ab und lässt die Zuordnung wieder entfernen', async () => {
    const milk = item();
    const user = await userWith([milk]);
    const barcode = normalizeBarcode('4006381333931').barcode;
    const operations: SyncOperation[] = [
      {
        id: crypto.randomUUID(),
        itemId: `gtin:${barcode}`,
        entity: 'product',
        kind: 'create',
        baseVersion: 0,
        generation,
        product: { name: 'Milch', barcode, barcodeFormat: 'EAN_13' },
      },
      {
        id: crypto.randomUUID(),
        itemId: milk.id,
        kind: 'patch',
        generation,
        patch: { productId: `gtin:${barcode}`, barcode, completed: true },
      },
    ];
    let state = await enqueueMany(user, operations);
    expect(visibleItems(state)).toHaveLength(1);
    expect(findBarcodeMatches(visibleItems(state), barcode)[0]).toMatchObject({
      id: milk.id,
      completed: true,
    });
    expect(shoppingProgress(visibleItems(state))).toMatchObject({
      completed: 1,
      total: 1,
      percent: 100,
    });
    expect(visibleProducts(state)[0]).toMatchObject({ barcode, manuallyVerified: true });
    state = await enqueue(user, {
      id: crypto.randomUUID(),
      itemId: milk.id,
      kind: 'patch',
      generation,
      patch: { barcode: null, productId: null },
    });
    expect(findBarcodeMatches(visibleItems(state), barcode)).toEqual([]);
    const deletion = await queueDeleteItems(user, [milk.id]);
    state = await queueClearHistory(user);
    expect(deletion.undo.items).toHaveLength(1);
    expect(visibleItems(state)[0].historyHidden).toBe(true);
    expect(visibleProducts(state)[0].barcode).toBe(barcode);
  });
  it('blendet einzelne oder alle Tombstones im Verlauf aus ohne offene oder erledigte Artikel zu löschen', async () => {
    const removed = item({ deleted: true, completed: true });
    const other = item({ deleted: true });
    const completed = item({ completed: true });
    const user = await userWith([removed, other, completed]);
    let state = await queueClearHistory(user, [removed.id]);
    expect(visibleItems(state).find((entry) => entry.id === removed.id)).toMatchObject({
      deleted: true,
      historyHidden: true,
      version: 2,
    });
    expect(visibleItems(state).find((entry) => entry.id === other.id)?.historyHidden).not.toBe(
      true,
    );
    state = await queueClearHistory(user);
    expect(state.queue).toHaveLength(2);
    expect(
      visibleItems(state)
        .filter((entry) => entry.deleted)
        .every((entry) => entry.historyHidden),
    ).toBe(true);
    expect(visibleItems(state).find((entry) => entry.id === completed.id)).toMatchObject({
      deleted: false,
      completed: true,
      version: 1,
    });
  });
  it('setzt Vorschläge in Queue-Reihenfolge zurück und erzeugt sie nicht erneut aus älteren Artikeloperationen', async () => {
    const user = await userWith();
    await acceptSync(
      user,
      snapshot([], {
        suggestions: [
          {
            id: 'milch',
            normalizedName: 'milch',
            name: 'Milch',
            quantity: '1 l',
            categoryId: null,
            storeId: null,
            useCount: 4,
            lastUsedAt: '2026-11-17T08:00:00.000Z',
          },
        ],
      }),
    );
    await enqueue(user, create());
    const state = await queueResetSuggestions(user);
    expect(localSuggestions(state)).toEqual([]);
    expect(visibleItems(state)).toHaveLength(1);
    await enqueue(user, create({ patch: { name: 'Brot' } }));
    expect(localSuggestions(await readState(user)).map((entry) => entry.name)).toEqual(['Brot']);
    expect(
      (await readState(user)).queue.some(
        (entry) => entry.entity === 'suggestion' && entry.itemId === '*',
      ),
    ).toBe(true);
  });
  it('entfernt zurückgesetzte Namen auch aus den tatsächlichen Vorschlägen nach Offline-Neuladen und ACK', async () => {
    const old = item({ name: 'Nudeln Testmix', deleted: true, quantity: '3 Packungen' });
    const user = await userWith([old]);
    const categories = [{ id: 'pantry', name: 'Konserven und Vorräte', sortOrder: 0 }];
    await acceptSync(
      user,
      snapshot([old], {
        cursor: 2,
        categories,
        suggestions: [
          {
            id: 'testmix',
            name: old.name,
            normalizedName: 'nudeln testmix',
            quantity: old.quantity,
            categoryId: 'pantry',
            storeId: null,
            useCount: 4,
            lastUsedAt: old.updatedAt,
          },
        ],
      }),
    );
    const names = (state: Awaited<ReturnType<typeof readState>>) =>
      smartSuggestions(
        'Nudeln',
        localSuggestions(state),
        visibleItems(state),
        visibleProducts(state),
        state.categories,
      );
    expect(names(await readState(user)).map((s) => s.name)).toContain(old.name);
    const reset = await queueResetSuggestions(user);
    expect(names(reset).map((s) => s.name)).not.toContain(old.name);
    vi.resetModules();
    const reopened = await import('../src/client/offline');
    expect(names(await reopened.readState(user)).map((s) => s.name)).not.toContain(old.name);
    const acknowledged = await acceptSync(
      user,
      snapshot([old], {
        cursor: 3,
        reset: false,
        categories,
        suggestions: [],
        acknowledged: [reset.queue.at(-1)!.id],
      }),
    );
    expect(names(acknowledged).map((s) => s.name)).not.toContain(old.name);
    expect(visibleItems(acknowledged)).toEqual([old]);
    const learnedAgain = await enqueue(
      user,
      create({ patch: { name: old.name, quantity: '1 Packung' } }),
    );
    expect(names(learnedAgain).find((s) => s.name === old.name)).toMatchObject({
      quantity: '1 Packung',
      useCount: 1,
    });
  });
});
