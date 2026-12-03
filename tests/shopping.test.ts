import { describe, expect, it } from 'vitest';
import type { ShoppingItem } from '../src/shared/model';
import { normalizeBarcode } from '../src/shared/product';
import {
  duplicateMatch,
  findBarcodeMatches,
  findDuplicates,
  itemBarcode,
  matchesStore,
  shoppingProgress,
} from '../src/shared/shopping';

const canonical = normalizeBarcode('4006381333931').barcode;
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

describe('konservative Dublettenerkennung', () => {
  it('normalisiert Unicode, Schreibweise und Leerraum ohne unterschiedliche Produkte zusammenzufassen', () => {
    const milk = item({ name: 'Vollmilch 3,5 %' });
    expect(findDuplicates([milk], { name: '  ＶＯＬＬＭＩＬＣＨ\u00a0 3,5   %  ' })).toEqual([
      milk,
    ]);
    expect(findDuplicates([milk], { name: 'Hafermilch 3,5 %' })).toEqual([]);
    expect(findDuplicates([item({ name: 'Müsli' })], { name: 'Musli' })).toEqual([]);
  });
  it('vergleicht Geschäfte ausdrücklich und behandelt fehlendes Geschäft nicht als Standardgeschäft', () => {
    const unassigned = item();
    const edeka = item({ storeId: 'edeka' });
    expect(findDuplicates([unassigned, edeka], { name: 'milch' })).toEqual([unassigned]);
    expect(findDuplicates([unassigned, edeka], { name: 'milch', storeId: 'edeka' })).toEqual([
      edeka,
    ]);
    expect(findDuplicates([edeka], { name: 'milch', storeId: 'rewe' })).toEqual([]);
  });
  it('erkennt Barcodes und Produkt-IDs unabhängig vom Namen und hebt eindeutige Barcodes hervor', () => {
    const nameOnly = item();
    const code = item({ name: 'Unser Produkt', barcode: canonical });
    const product = item({ name: 'Anderer Anzeigename', productId: 'catalogue:42' });
    expect(findDuplicates([nameOnly, code], { name: 'Milch', barcode: '4006381333931' })).toEqual([
      code,
      nameOnly,
    ]);
    expect(duplicateMatch(product, { name: 'Anders', productId: 'catalogue:42' })).toBe(
      'productId',
    );
    expect(duplicateMatch(code, { name: 'Anders', productId: `gtin:${canonical}` })).toBe(
      'barcode',
    );
  });
  it('ignoriert gelöschte Artikel, erkennt aber abgehakte Artikel und lässt dieselbe ID aus', () => {
    const removed = item({ deleted: true });
    const completed = item({ completed: true });
    expect(findDuplicates([removed, completed], { name: 'Milch' })).toEqual([completed]);
    expect(findDuplicates([completed], { id: completed.id, name: 'Milch' })).toEqual([]);
  });
});

describe('Fortschritt und Geschäftsfilter', () => {
  const items = [
    item({ completed: true }),
    item(),
    item({ storeId: 'edeka', completed: true }),
    item({ storeId: 'edeka', completed: true }),
    item({ storeId: 'edeka' }),
    item({ storeId: 'rewe' }),
    item({ completed: true, deleted: true }),
  ];
  it('zählt alle abgehakten Artikel unabhängig von einer eingeklappten Darstellung', () => {
    expect(shoppingProgress(items)).toEqual({ total: 6, completed: 3, remaining: 3, percent: 50 });
    expect(shoppingProgress(items, null)).toEqual(shoppingProgress(items, 'all'));
  });
  it('bezieht den Fortschritt auf das ausgewählte Geschäft einschließlich ohne Geschäft', () => {
    expect(shoppingProgress(items, 'edeka')).toEqual({
      total: 3,
      completed: 2,
      remaining: 1,
      percent: 67,
    });
    expect(shoppingProgress(items, 'none')).toEqual({
      total: 2,
      completed: 1,
      remaining: 1,
      percent: 50,
    });
    expect(matchesStore(item(), 'none')).toBe(true);
    expect(matchesStore(item(), 'edeka')).toBe(false);
  });
  it('liefert bei einer leeren Liste 0 Prozent und bei vollständiger Liste 100 Prozent', () => {
    expect(shoppingProgress([], 'all')).toEqual({
      total: 0,
      completed: 0,
      remaining: 0,
      percent: 0,
    });
    expect(shoppingProgress([item({ completed: true })]).percent).toBe(100);
  });
});

describe('lokales Barcode-Matching im Einkaufsmodus', () => {
  it('findet canonical GTIN und ältere reine Produktzuordnungen ohne Netzwerk', () => {
    const direct = item({ barcode: canonical });
    const legacy = item({ productId: `gtin:${canonical}` });
    expect(
      findBarcodeMatches([direct, legacy], '4006381333931')
        .map((entry) => entry.id)
        .sort(),
    ).toEqual([direct.id, legacy.id].sort());
    expect(itemBarcode(legacy)).toBe(canonical);
  });
  it('priorisiert offene Artikel, behält erledigte für wiederholte Scans und respektiert den Geschäftsfilter', () => {
    const completed = item({ barcode: canonical, completed: true });
    const open = item({ barcode: canonical });
    const other = item({ barcode: canonical, storeId: 'edeka' });
    const deleted = item({ barcode: canonical, deleted: true });
    expect(findBarcodeMatches([completed, open, other, deleted], canonical, 'none')).toEqual([
      open,
      completed,
    ]);
    expect(findBarcodeMatches([completed], canonical)[0].completed).toBe(true);
  });
  it('setzt gültige UPC/EAN-Darstellungen gleich und lehnt ungültige Codes ab', () => {
    const product = item({ barcode: normalizeBarcode('036000291452').barcode });
    expect(findBarcodeMatches([product], '0036000291452')).toEqual([product]);
    expect(findBarcodeMatches([product], '4006381333932')).toEqual([]);
    expect(itemBarcode(item({ barcode: 'not-a-barcode' }))).toBeNull();
  });
});
