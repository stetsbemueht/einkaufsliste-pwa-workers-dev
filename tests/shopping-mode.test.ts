import { describe, expect, it } from 'vitest';
import { classifyShoppingScan } from '../src/client/ShoppingMode';
import type { ShoppingItem } from '../src/shared/model';

const barcode = '04006381333931';
function item(changes: Partial<ShoppingItem> = {}): ShoppingItem {
  return {
    id: crypto.randomUUID(),
    name: 'Milch',
    quantity: '1 l',
    categoryId: null,
    storeId: 'edeka',
    completed: false,
    sortOrder: 1,
    createdAt: '2026-11-18T09:00:00.000Z',
    updatedAt: '2026-11-18T09:00:00.000Z',
    createdBy: 'alice',
    updatedBy: 'alice',
    version: 1,
    deleted: false,
    barcode,
    productId: `gtin:${barcode}`,
    ...changes,
  };
}

describe('Scanentscheidungen im Einkaufsmodus', () => {
  it('verlangt bei mehreren offenen exakten Treffern eine Auswahl', () => {
    const completed = item({ completed: true });
    const firstOpen = item({ sortOrder: 2 });
    const secondOpen = item({ sortOrder: 3 });
    const decision = classifyShoppingScan([completed, firstOpen, secondOpen], barcode, 'edeka');
    expect(decision).toEqual({ kind: 'missing' });
    expect(classifyShoppingScan([completed, firstOpen], barcode, 'edeka')).toEqual({
      kind: 'open',
      item: firstOpen,
    });
    expect(firstOpen.completed).toBe(false);
    expect(secondOpen.completed).toBe(false);
  });

  it('erkennt beim bewusst wiederholten Scan einen bereits erledigten Artikel als No-op', () => {
    const completed = item({ completed: true });
    expect(classifyShoppingScan([completed], barcode, 'edeka')).toEqual({
      kind: 'completed',
      item: completed,
    });
    expect(completed.version).toBe(1);
  });

  it('hakt keinen passenden Artikel aus einem anderen Geschäft heimlich ab', () => {
    const reweMilk = item({ storeId: 'rewe' });
    expect(classifyShoppingScan([reweMilk], barcode, 'edeka')).toEqual({ kind: 'missing' });
    expect(classifyShoppingScan([reweMilk], barcode, 'all')).toEqual({
      kind: 'open',
      item: reweMilk,
    });
    expect(reweMilk.completed).toBe(false);
  });

  it('prüft bei Ohne-Geschäft-Filter nur tatsächlich unzugeordnete Artikel', () => {
    const assigned = item();
    const unassigned = item({ storeId: null });
    expect(classifyShoppingScan([assigned, unassigned], barcode, 'none')).toEqual({
      kind: 'open',
      item: unassigned,
    });
  });

  it('erkennt bekannte Produkt-IDs auch bei einem älteren Artikel ohne eigenes Barcodefeld', () => {
    const milk = item({ barcode: null });
    expect(classifyShoppingScan([milk], barcode, 'all')).toEqual({ kind: 'open', item: milk });
  });

  it('ignoriert Tombstones und verwechselt verschiedene Produktcodes nicht', () => {
    const removed = item({ deleted: true });
    const other = item({ barcode: '00000096385074', productId: 'gtin:00000096385074' });
    expect(classifyShoppingScan([removed, other], barcode, 'all')).toEqual({ kind: 'missing' });
  });
});
