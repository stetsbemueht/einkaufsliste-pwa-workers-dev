import { describe, it, expect } from 'vitest';
import {
  classifyDraft,
  inferCategory,
  matchingCandidates,
  productGroup,
  smartSuggestions,
  suggestedMode,
} from '../src/shared/matching';
import type { ShoppingItem, CatalogEntry, Suggestion } from '../src/shared/model';
import type { Product } from '../src/shared/product';
const categories: CatalogEntry[] = [
  'Milchprodukte',
  'Obst und Gemüse',
  'Vorräte',
  'Getränke',
  'Drogerie',
  'Haushalt',
  'Tiefkühlprodukte',
  'Tierbedarf',
].map((name, i) => ({ name, id: String(i), sortOrder: i }));
const item = (name: string, extra: Partial<ShoppingItem> = {}): ShoppingItem => ({
  id: crypto.randomUUID(),
  name,
  quantity: '1',
  categoryId: null,
  storeId: null,
  completed: false,
  deleted: false,
  version: 1,
  sortOrder: 0,
  createdAt: '2026-12-01',
  updatedAt: '2026-12-01',
  createdBy: 'a',
  updatedBy: 'a',
  ...extra,
});
const product = (name: string): Product => ({
  id: 'gtin:04006381333931',
  barcode: '04006381333931',
  name,
  brand: '',
  packageSize: '',
  categoryId: null,
  storeId: null,
  source: 'manual',
  sourceProductId: null,
  manuallyVerified: false,
  barcodeFormat: 'EAN_13',
  version: 1,
  createdAt: '',
  updatedAt: '',
  lastLookupAt: null,
  expiresAt: null,
  imageUrl: null,
  generation: 'g',
});
describe('lokale gemeinsame Produktklassifikation', () => {
  it.each([
    ['Milch', '0'],
    ['Naturjoghurt', '0'],
    ['Äpfel', '1'],
    ['Bananen', '1'],
    ['Spaghetti', '2'],
    ['Cola Zero', '3'],
    ['Zahnpasta', '4'],
    ['Zahnp', '4'],
    ['Spülmittel', '5'],
    ['Toilettenpapier', '5'],
    ['Tiefkühlpizza', '6'],
  ])('ordnet %s konservativ zu', (name, id) =>
    expect(inferCategory(name, categories, [], [])).toBe(id),
  );
  it('rät bei unbekannten Begriffen oder mehrdeutigen Kategorien nicht', () => {
    expect(inferCategory('Dings', categories, [], [])).toBeNull();
    expect(
      inferCategory(
        'Milch',
        [...categories, { id: 'x', name: 'Milchprodukte extra', sortOrder: 9 }],
        [],
        [],
      ),
    ).toBeNull();
  });
  it('priorisiert bestätigte eigene Kategorien und ausdrückliches Ohne Kategorie vor externen Daten', () => {
    const learned = item('Hafermilch', {
      categoryId: '7',
      deleted: true,
      classification: { mode: 'general', categoryConfirmed: true, acceptedBarcodes: [] },
    });
    expect(
      inferCategory(
        'Hafermilch',
        categories,
        [learned],
        [{ ...product('Hafermilch'), categoryId: '0' }],
      ),
    ).toBe('7');
    expect(
      inferCategory('Hafermilch', categories, [{ ...learned, categoryId: null }], []),
    ).toBeNull();
  });
  it('lernt auch eigene Produktbegriffe exakt, ohne verwandte Namen zu verallgemeinern', () => {
    const cat = item('Katzenfutter', {
      categoryId: '7',
      classification: { mode: 'specific', categoryConfirmed: true, acceptedBarcodes: [] },
    });
    expect(inferCategory('Katzenfutter', categories, [cat], [])).toBe('7');
    expect(inferCategory('Hundefutter', categories, [cat], [])).toBeNull();
  });
  it.each([
    ['Joghurt', 'Naturjoghurt', true],
    ['Milch', 'Vollmilch', true],
    ['Hafermilch', 'Milch', false],
    ['Cola Zero', 'Cola', false],
    ['Naturjoghurt', 'Erdbeerjoghurt', false],
    ['Laktosefreie Milch', 'Vollmilch', false],
    ['Äpfel', 'Gala Äpfel', true],
    ['Nudeln', 'Spaghetti', true],
    ['Milch 3,5 % 1 Liter', 'Milch 1,5 % 1 Liter', false],
  ])('prüft %s gegen %s', (wanted, actual, match) =>
    expect(matchingCandidates(product(actual), [item(wanted)], []).length > 0).toBe(match),
  );
  it('verwechselt nicht nur wegen gemeinsamer Kategorie Produkte', () =>
    expect(matchingCandidates(product('Gouda'), [item('Milch')], [])).toEqual([]));
  it('verlangt bekannte Marken und Größen bei konkreten Produkten', () => {
    expect(
      matchingCandidates(
        { ...product('Naturjoghurt 500 g'), brand: 'Andere' },
        [item('Alpro Naturjoghurt 500 g')],
        [],
      ),
    ).toEqual([]);
  });
  it('behält bestätigte Alternativen und ihre spätere Entfernung', () => {
    const saved = item('Joghurt', {
      classification: {
        mode: 'general',
        categoryConfirmed: false,
        acceptedBarcodes: [product('').barcode],
      },
    });
    expect(
      matchingCandidates(product('Naturjoghurt'), [item('Joghurt')], [saved])[0].confirmed,
    ).toBe(true);
    expect(classifyDraft({ name: 'Joghurt' }, [saved]).acceptedBarcodes).toEqual([
      product('').barcode,
    ]);
    expect(
      classifyDraft({ name: 'Joghurt' }, [
        saved,
        {
          ...saved,
          updatedAt: '2026-12-02',
          classification: { ...saved.classification!, acceptedBarcodes: [] },
        },
      ]).acceptedBarcodes,
    ).toEqual([]);
  });
  it('ignoriert leere Klassifikation von alten SQL-Zeilen', () =>
    expect(classifyDraft(item('Milch', { classification: {} as never }), []).mode).toBe('general'));
  it('liefert offline Präfixe und übernimmt gelernte Mengen und Barcode', () => {
    const s: Suggestion = {
      id: 's',
      name: 'Milch 3,5 %',
      normalizedName: 'milch 3,5 %',
      quantity: '2 l',
      categoryId: '0',
      storeId: 'shop',
      useCount: 12,
      lastUsedAt: '2026-12-02',
    };
    const found = smartSuggestions('Mil', [s], [], [], categories);
    expect(found[0]).toMatchObject({ name: s.name, quantity: '2 l', storeId: 'shop' });
    expect(smartSuggestions('Zah', [], [], [], categories).map((s) => s.name)).toEqual(
      expect.arrayContaining(['Zahnpasta', 'Zahnbürste', 'Zahnseide']),
    );
    expect(smartSuggestions('Dings', [], [], [], categories)).toEqual([]);
  });
  it('trennt Haferdrink und Kuhmilch als Produktgruppen', () => {
    expect(productGroup('Hafermilch')).not.toBe(productGroup('Milch'));
    expect(suggestedMode('Coca-Cola Zero 1,5 Liter')).toBe('specific');
  });
  it('holt zurückgesetzte Namen und Mengen nicht aus alten oder aktuellen Artikeln zurück', () => {
    const history = [
      item('Nudeln Testmix', { deleted: true, quantity: '3 Packungen', storeId: 'alter-markt' }),
      item('Nudeln', { deleted: true, quantity: '5 Packungen', storeId: 'alter-markt' }),
      item('Aktueller Sonderartikel', { quantity: '2 Packungen' }),
    ];
    const saved: Suggestion = {
      id: 'saved',
      name: 'Nudeln Testmix',
      normalizedName: 'nudeln testmix',
      quantity: '3 Packungen',
      categoryId: null,
      storeId: 'alter-markt',
      useCount: 7,
      lastUsedAt: '2026-12-03',
    };
    const products: Product[] = [];
    expect(
      smartSuggestions('Nudeln', [saved], history, products, categories).map((s) => s.name),
    ).toContain('Nudeln Testmix');
    const cleared = smartSuggestions('Nudeln', [], history, products, categories);
    expect(cleared.map((s) => s.name)).not.toContain('Nudeln Testmix');
    expect(cleared.find((s) => s.name === 'Nudeln')).toMatchObject({
      quantity: '',
      storeId: null,
      useCount: 0,
    });
    expect(smartSuggestions('Aktueller Sonderartikel', [], history, products, categories)).toEqual(
      [],
    );
  });
});
