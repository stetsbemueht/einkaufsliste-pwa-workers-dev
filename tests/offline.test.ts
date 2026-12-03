import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import {
  acceptSync,
  clearQuarantine,
  enqueue,
  localSuggestions,
  readState,
  visibleItems,
} from '../src/client/offline';
import {
  findSuggestions,
  type ShoppingItem,
  type SyncOperation,
  type SyncResponse,
} from '../src/shared/model';

const generation = 'test-generation';
function snapshot(items: ShoppingItem[] = []): SyncResponse {
  return {
    generation,
    cursor: 1,
    reset: true,
    hasMore: false,
    items,
    categories: [],
    stores: [],
    suggestions: [],
  };
}
function item(): ShoppingItem {
  return {
    id: crypto.randomUUID(),
    name: 'Milch',
    quantity: '1 l',
    categoryId: null,
    storeId: null,
    completed: false,
    sortOrder: 0,
    createdAt: '2026-11-17T08:00:00.000Z',
    updatedAt: '2026-11-17T08:00:00.000Z',
    createdBy: 'alice',
    updatedBy: 'alice',
    version: 1,
    deleted: false,
  };
}
function operation(
  itemId: string,
  patch: SyncOperation['patch'] = { quantity: '2 l' },
): SyncOperation {
  return { id: crypto.randomUUID(), itemId, kind: 'patch', generation, patch };
}

describe('persistente Offline-Warteschlange', () => {
  it('erfordert einen ersten synchronisierten Datenstand', async () => {
    const user = crypto.randomUUID();
    await expect(enqueue(user, operation(crypto.randomUUID()))).rejects.toThrow(/online/);
    expect((await readState(user)).queue).toEqual([]);
  });

  it('bewahrt Operationen über das erneute Öffnen des Speichermoduls hinweg', async () => {
    const user = crypto.randomUUID();
    const milk = item();
    await acceptSync(user, snapshot([milk]));
    const pending = operation(milk.id);
    await enqueue(user, pending);
    vi.resetModules();
    const reopened = await import('../src/client/offline');
    const state = await reopened.readState(user);
    expect(state.queue).toEqual([pending]);
    expect(reopened.visibleItems(state)[0].quantity).toBe('2 l');
  });

  it('trennt Warteschlangen und Listen verschiedener Benutzer', async () => {
    const alice = crypto.randomUUID();
    const bob = crypto.randomUUID();
    const milk = item();
    await acceptSync(alice, snapshot([milk]));
    await acceptSync(bob, snapshot([milk]));
    await enqueue(alice, operation(milk.id, { completed: true }));
    expect(visibleItems(await readState(alice))[0].completed).toBe(true);
    expect(visibleItems(await readState(bob))[0].completed).toBe(false);
    expect((await readState(bob)).queue).toHaveLength(0);
  });

  it('verliert bei parallelen lokalen Transaktionen keine Änderung', async () => {
    const user = crypto.randomUUID();
    const milk = item();
    await acceptSync(user, snapshot([milk]));
    const operations = Array.from({ length: 12 }, (_, index) =>
      operation(milk.id, { quantity: String(index) }),
    );
    await Promise.all(operations.map((entry) => enqueue(user, entry)));
    const state = await readState(user);
    expect(new Set(state.queue.map((entry) => entry.id))).toEqual(
      new Set(operations.map((entry) => entry.id)),
    );
  });

  it('entfernt nur quittierte Operationen und erhält während eines Requests hinzugefügte Änderungen', async () => {
    const user = crypto.randomUUID();
    const milk = item();
    await acceptSync(user, snapshot([milk]));
    const sent = operation(milk.id, { quantity: '2 l' });
    await enqueue(user, sent);
    const later = operation(milk.id, { completed: true });
    await enqueue(user, later);
    const state = await acceptSync(user, {
      ...snapshot([{ ...milk, quantity: '2 l', version: 2 }]),
      reset: false,
      cursor: 2,
      acknowledged: [sent.id],
    });
    expect(state.queue).toEqual([later]);
    expect(visibleItems(state)[0]).toMatchObject({ quantity: '2 l', completed: true });
  });

  it('legt Änderungen aus einer alten Generation unverändert zur Prüfung beiseite', async () => {
    const user = crypto.randomUUID();
    const milk = item();
    await acceptSync(user, snapshot([milk]));
    const old = operation(milk.id);
    await enqueue(user, old);
    const state = await acceptSync(user, {
      ...snapshot([{ ...milk, quantity: '500 ml' }]),
      generation: 'imported-generation',
      cursor: 25,
    });
    expect(state.queue).toEqual([]);
    expect(state.quarantined).toEqual([old]);
    expect(visibleItems(state)[0].quantity).toBe('500 ml');
    expect((await clearQuarantine(user)).quarantined).toEqual([]);
  });

  it('reaktiviert gelöschte Artikel nicht durch einen späteren alten Patch', async () => {
    const user = crypto.randomUUID();
    const milk = item();
    await acceptSync(user, snapshot([milk]));
    await enqueue(user, { ...operation(milk.id), kind: 'delete', patch: undefined });
    await enqueue(user, operation(milk.id, { name: 'Hafermilch' }));
    expect(visibleItems(await readState(user))[0]).toMatchObject({ name: 'Milch', deleted: true });
    expect((await readState(user)).items[0]).toMatchObject({ name: 'Milch', deleted: false });
  });

  it('behält leere autoritative Kataloge bei und lässt ungesendete Artikel sichtbar', async () => {
    const user = crypto.randomUUID();
    await acceptSync(user, {
      ...snapshot(),
      categories: [{ id: 'fruit', name: 'Obst', sortOrder: 0 }],
    });
    const create: SyncOperation = {
      ...operation(crypto.randomUUID()),
      kind: 'create',
      patch: { name: 'Äpfel', quantity: '1 kg' },
    };
    await enqueue(user, create);
    const state = await acceptSync(user, {
      generation,
      cursor: 2,
      reset: false,
      hasMore: false,
      items: [],
      categories: [],
    });
    expect(state.categories).toEqual([]);
    expect(visibleItems(state)[0]).toMatchObject({ name: 'Äpfel', quantity: '1 kg' });
    expect(state.queue).toEqual([create]);
  });

  it('bildet offline normalisierte Vorschläge ohne doppelte Artikel', async () => {
    const user = crypto.randomUUID();
    await acceptSync(user, {
      ...snapshot(),
      suggestions: [
        {
          id: 'milch',
          name: 'Milch',
          normalizedName: 'milch',
          quantity: '1 l',
          categoryId: null,
          storeId: null,
          useCount: 3,
          lastUsedAt: '2026-11-16T08:00:00.000Z',
        },
      ],
    });
    await enqueue(user, {
      ...operation(crypto.randomUUID()),
      kind: 'create',
      patch: { name: ' MILCH ', quantity: '2 l', storeId: 'edeka' },
    });
    const suggestions = localSuggestions(await readState(user));
    expect(suggestions).toHaveLength(1);
    expect(findSuggestions(suggestions, 'Mil')[0]).toMatchObject({
      normalizedName: 'milch',
      quantity: '2 l',
      storeId: 'edeka',
      useCount: 4,
    });
  });

  it('lässt verspätete Antworten den Cursor und neuere Artikelversionen nicht zurücksetzen', async () => {
    const user = crypto.randomUUID();
    const milk = item();
    await acceptSync(user, snapshot([milk]));
    const sent = operation(milk.id);
    const pending = operation(milk.id, { completed: true });
    await enqueue(user, sent);
    await enqueue(user, pending);
    await acceptSync(user, { ...snapshot([{ ...milk, quantity: '3 l', version: 3 }]), cursor: 3 });
    const state = await acceptSync(
      user,
      {
        ...snapshot([{ ...milk, quantity: '2 l', version: 2 }]),
        cursor: 2,
        acknowledged: [sent.id],
      },
      generation,
    );
    expect(state.cursor).toBe(3);
    expect(state.items[0]).toMatchObject({ quantity: '3 l', version: 3 });
    expect(state.queue).toEqual([pending]);
  });

  it('ignoriert alte Antworten einer anderen Registerkarte nach einem Generationswechsel', async () => {
    const user = crypto.randomUUID();
    const milk = item();
    const restoredGeneration = 'restored-generation';
    await acceptSync(user, snapshot([milk]));
    const old = operation(milk.id);
    await enqueue(user, old);
    await acceptSync(
      user,
      {
        ...snapshot([{ ...milk, quantity: '500 ml' }]),
        generation: restoredGeneration,
        cursor: 20,
      },
      generation,
    );
    const fresh = { ...operation(milk.id, { completed: true }), generation: restoredGeneration };
    await enqueue(user, fresh);
    const state = await acceptSync(
      user,
      { ...snapshot([{ ...milk, quantity: '99 l' }]), cursor: 10, acknowledged: [old.id] },
      generation,
    );
    expect(state.generation).toBe(restoredGeneration);
    expect(state.cursor).toBe(20);
    expect(state.items[0].quantity).toBe('500 ml');
    expect(state.queue).toEqual([fresh]);
    expect(state.quarantined).toEqual([old]);
  });

  it('verweigert eine zwischen Lesen und Einreihen veraltete Generation ohne stilles Umbinden', async () => {
    const user = crypto.randomUUID();
    const milk = item();
    await acceptSync(user, snapshot([milk]));
    const stale = operation(milk.id);
    await acceptSync(
      user,
      { ...snapshot([milk]), generation: 'restored-generation', cursor: 20 },
      generation,
    );
    await expect(enqueue(user, stale)).rejects.toThrow(/wiederhergestellt/);
    expect((await readState(user)).queue).toEqual([]);
  });

  it('stellt einen Tombstone nur mit seiner aktuellen Version optimistisch wieder her', async () => {
    const user = crypto.randomUUID();
    const milk = { ...item(), deleted: true, version: 3 };
    await acceptSync(user, snapshot([milk]));
    await enqueue(user, { ...operation(milk.id), kind: 'restore', baseVersion: 2 });
    expect(visibleItems(await readState(user))[0]).toMatchObject({ deleted: true, version: 3 });
    await enqueue(user, { ...operation(milk.id), kind: 'restore', baseVersion: 3 });
    expect(visibleItems(await readState(user))[0]).toMatchObject({ deleted: false, version: 4 });
  });
});
