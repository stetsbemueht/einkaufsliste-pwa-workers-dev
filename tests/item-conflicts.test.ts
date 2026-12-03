import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import {
  acceptSync,
  enqueue,
  readState,
  resolveDuplicate,
  resolveItemConflict,
  visibleItems,
} from '../src/client/offline';
import type { ShoppingItem, SyncOperation, SyncResponse } from '../src/shared/model';

const generation = 'conditional-item-generation';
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
function snapshot(items: ShoppingItem[], changes: Partial<SyncResponse> = {}): SyncResponse {
  return { generation, cursor: 1, reset: true, hasMore: false, items, ...changes };
}
function patch(entry: ShoppingItem, changes: Partial<SyncOperation> = {}): SyncOperation {
  return {
    id: crypto.randomUUID(),
    itemId: entry.id,
    kind: 'patch',
    generation,
    baseVersion: entry.version,
    patch: { quantity: '3 l' },
    ...changes,
  };
}
async function prepare(items: ShoppingItem[]) {
  const user = crypto.randomUUID();
  await acceptSync(user, snapshot(items));
  return user;
}
async function duplicate(user: string, entry: ShoppingItem) {
  const operation: SyncOperation = {
    id: crypto.randomUUID(),
    itemId: crypto.randomUUID(),
    kind: 'create',
    generation,
    patch: { name: entry.name, storeId: entry.storeId, quantity: '3 l' },
  };
  await enqueue(user, operation);
  return operation;
}

describe('bedingte Artikeländerungen behalten ihren Entwurf', () => {
  it('speichert den vollständigen Patch vor ACK und übersteht Neuladen und wiederholte Antworten', async () => {
    const original = item();
    const user = await prepare([original]);
    const operation = patch(original, {
      duplicateDraft: { name: 'Mein Entwurf', quantity: '3 l', storeId: null },
    });
    await enqueue(user, operation);
    const current = { ...original, quantity: '2 l', version: 2 };
    const response = snapshot([current], {
      cursor: 2,
      acknowledged: [operation.id],
      itemConflicts: [{ operationId: operation.id, existingItem: current }],
    });
    await acceptSync(user, response, generation);
    await acceptSync(user, response, generation);
    vi.resetModules();
    const reopened = await import('../src/client/offline');
    const state = await reopened.readState(user);
    expect(state.queue).toEqual([]);
    expect(state.itemConflicts).toEqual([
      { operationId: operation.id, existingItem: current, operation },
    ]);
    expect(visibleItems(state)[0].quantity).toBe('2 l');
  });

  it('erhält bei einer Mengen-Race den ursprünglichen Dublettenentwurf und aktualisiert seinen passenden Bestand', async () => {
    const original = item();
    const user = await prepare([original]);
    const draft = await duplicate(user, original);
    const operation = patch(original, { resolvesDuplicate: draft.id });
    await enqueue(user, operation);
    const current = { ...original, quantity: '5 l', version: 2 };
    const state = await acceptSync(
      user,
      snapshot([current], {
        cursor: 2,
        acknowledged: [operation.id],
        itemConflicts: [{ operationId: operation.id, existingItem: current }],
      }),
      generation,
    );
    expect(state.itemConflicts[0].operation).toEqual(operation);
    expect(state.duplicateConflicts[0]).toMatchObject({ operation: draft, existingItem: current });
    expect(state.queue).toEqual([]);
  });

  it('ersetzt einen Dubletten-Snapshot nicht durch einen inzwischen anderen Artikel', async () => {
    const original = item();
    const user = await prepare([original]);
    const draft = await duplicate(user, original);
    const operation = patch(original, { resolvesDuplicate: draft.id });
    await enqueue(user, operation);
    const renamed = { ...original, name: 'Kaffee', version: 2 };
    const state = await acceptSync(
      user,
      snapshot([renamed], {
        cursor: 2,
        acknowledged: [operation.id],
        itemConflicts: [{ operationId: operation.id, existingItem: renamed }],
      }),
      generation,
    );
    expect(state.itemConflicts[0].existingItem).toEqual(renamed);
    expect(state.duplicateConflicts[0].existingItem).toEqual(original);
    expect(state.duplicateConflicts[0].operation).toEqual(draft);
  });

  it('versucht mit neuer ID und aktueller Version erneut und bereinigt bei Erfolg nur den verknüpften Entwurf', async () => {
    const milk = item();
    const bread = item({ name: 'Brot' });
    const user = await prepare([milk, bread]);
    const draft = await duplicate(user, milk);
    const otherDraft = await duplicate(user, bread);
    const operation = patch(milk, { resolvesDuplicate: draft.id, duplicateDraft: draft.patch });
    await enqueue(user, operation);
    const otherOperation = patch(bread, { resolvesDuplicate: otherDraft.id });
    await enqueue(user, otherOperation);
    const milkV2 = { ...milk, quantity: '2 l', version: 2 };
    const breadV2 = { ...bread, quantity: '2', version: 2 };
    await acceptSync(
      user,
      snapshot([milkV2, breadV2], {
        cursor: 2,
        acknowledged: [operation.id, otherOperation.id],
        itemConflicts: [
          { operationId: operation.id, existingItem: milkV2 },
          { operationId: otherOperation.id, existingItem: breadV2 },
        ],
      }),
      generation,
    );
    const milkV3 = { ...milkV2, version: 3, quantity: '7 l' };
    await acceptSync(user, snapshot([milkV3, breadV2], { cursor: 3 }), generation);
    const retried = await resolveItemConflict(user, operation.id, 'retry');
    const retry = retried.queue[0];
    expect(retry).toMatchObject({
      itemId: milk.id,
      baseVersion: 3,
      patch: operation.patch,
      resolvesDuplicate: draft.id,
      duplicateDraft: draft.patch,
      generation,
    });
    expect(retry.id).not.toBe(operation.id);
    expect(retried.itemConflicts.map((entry) => entry.operationId)).toEqual([otherOperation.id]);
    expect(retried.duplicateConflicts).toHaveLength(2);
    const success = await acceptSync(
      user,
      snapshot([{ ...milkV3, version: 4, quantity: '3 l' }, breadV2], {
        cursor: 4,
        acknowledged: [retry.id],
      }),
      generation,
    );
    expect(success.duplicateConflicts.map((entry) => entry.operationId)).toEqual([otherDraft.id]);
    expect(success.itemConflicts.map((entry) => entry.operationId)).toEqual([otherOperation.id]);
    expect(success.queue).toEqual([]);
  });

  it('behält fehlgeschlagene lokale Versionsbedingungen bis zum Serverbeleg in der Queue', async () => {
    const current = item({ version: 4 });
    const user = await prepare([current]);
    const operation = patch(current, { baseVersion: 1 });
    const queued = await enqueue(user, operation);
    expect(visibleItems(queued)[0].quantity).toBe(current.quantity);
    expect(queued.queue).toEqual([operation]);
    const result = await acceptSync(
      user,
      snapshot([current], {
        acknowledged: [operation.id],
        itemConflicts: [{ operationId: operation.id, existingItem: current }],
      }),
      generation,
    );
    expect(result.itemConflicts[0].operation).toEqual(operation);
  });

  it.each(['keep', 'discard'] as const)(
    'blockiert %s während ein verknüpfter Mengen-Patch noch in der Queue liegt',
    async (resolution) => {
      const milk = item();
      const user = await prepare([milk]);
      const draft = await duplicate(user, milk);
      const operation = patch(milk, { resolvesDuplicate: draft.id });
      await enqueue(user, operation);
      await expect(resolveDuplicate(user, draft.id, resolution)).rejects.toThrow(/synchronisiert/);
      const state = await readState(user);
      expect(state.queue).toEqual([operation]);
      expect(state.duplicateConflicts[0].operation).toEqual(draft);
    },
  );

  it.each(['keep', 'discard'] as const)(
    'räumt nach bewusster Entscheidung %s nur die verknüpften Patch-Konflikte auf',
    async (resolution) => {
      const milk = item();
      const bread = item({ name: 'Brot' });
      const user = await prepare([milk, bread]);
      const draft = await duplicate(user, milk);
      const otherDraft = await duplicate(user, bread);
      const operation = patch(milk, { resolvesDuplicate: draft.id });
      const otherOperation = patch(bread, { resolvesDuplicate: otherDraft.id });
      await enqueue(user, operation);
      await enqueue(user, otherOperation);
      await acceptSync(
        user,
        snapshot([milk, bread], {
          acknowledged: [operation.id, otherOperation.id],
          itemConflicts: [
            { operationId: operation.id, existingItem: milk },
            { operationId: otherOperation.id, existingItem: bread },
          ],
        }),
        generation,
      );
      const state = await resolveDuplicate(user, draft.id, resolution);
      expect(state.itemConflicts.map((entry) => entry.operationId)).toEqual([otherOperation.id]);
      expect(state.duplicateConflicts.map((entry) => entry.operationId)).toEqual([otherDraft.id]);
      if (resolution === 'keep')
        expect(state.queue).toEqual([
          expect.objectContaining({
            itemId: draft.itemId,
            patch: draft.patch,
            allowDuplicate: true,
          }),
        ]);
      else expect(state.queue).toEqual([]);
    },
  );

  it.each(['deleted', 'missing'] as const)(
    'verhindert Retry bei %s ohne Entwurfsverlust und verwirft nur bewusst den Patch',
    async (status) => {
      const milk = item();
      const user = await prepare([milk]);
      const draft = await duplicate(user, milk);
      const operation = patch(milk, { resolvesDuplicate: draft.id });
      await enqueue(user, operation);
      const current = status === 'deleted' ? { ...milk, deleted: true, version: 2 } : null;
      await acceptSync(
        user,
        snapshot(current ? [current] : [], {
          cursor: 2,
          acknowledged: [operation.id],
          itemConflicts: [{ operationId: operation.id, existingItem: current }],
        }),
        generation,
      );
      await expect(resolveItemConflict(user, operation.id, 'retry')).rejects.toThrow();
      expect((await readState(user)).itemConflicts[0].operation).toEqual(operation);
      const discarded = await resolveItemConflict(user, operation.id, 'discard');
      expect(discarded.itemConflicts).toEqual([]);
      expect(discarded.duplicateConflicts[0].operation).toEqual(draft);
    },
  );

  it('schreibt einen Patch-Konflikt beim Generationswechsel nicht auf den neuen Bestand um', async () => {
    const milk = item();
    const user = await prepare([milk]);
    const operation = patch(milk);
    await enqueue(user, operation);
    await acceptSync(
      user,
      snapshot([milk], {
        acknowledged: [operation.id],
        itemConflicts: [{ operationId: operation.id, existingItem: milk }],
      }),
      generation,
    );
    await acceptSync(
      user,
      snapshot([{ ...milk, version: 99 }], { generation: 'restored-generation', cursor: 9 }),
      generation,
    );
    await expect(resolveItemConflict(user, operation.id, 'retry')).rejects.toThrow(
      /wiederhergestellt/,
    );
    expect((await readState(user)).itemConflicts[0].operation).toEqual(operation);
  });
});
