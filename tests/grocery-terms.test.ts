import { describe, expect, it } from 'vitest';
import { GROCERY_TERMS } from '../src/shared/groceryTerms';
import {
  inferCategory,
  matchingCandidates,
  smartSuggestions,
  suggestedMode,
} from '../src/shared/matching';
import {
  normalizeName,
  type CatalogEntry,
  type ShoppingItem,
  type Suggestion,
} from '../src/shared/model';
import type { Product } from '../src/shared/product';

const categories: CatalogEntry[] = [
  ['fruit', 'Obst und Gemüse'],
  ['bread', 'Brot und Backwaren'],
  ['dairy', 'Milchprodukte'],
  ['meat', 'Fleisch und Fisch'],
  ['drinks', 'Getränke'],
  ['frozen', 'Tiefkühlprodukte'],
  ['pantry', 'Konserven und Vorräte'],
  ['snacks', 'Süßigkeiten und Snacks'],
  ['drugstore', 'Drogerie'],
  ['household', 'Haushalt'],
].map(([id, name], sortOrder) => ({ id, name, sortOrder }));
const names = (query: string) => smartSuggestions(query, [], [], [], categories).map((s) => s.name);
function item(name: string, extra: Partial<ShoppingItem> = {}): ShoppingItem {
  return {
    id: crypto.randomUUID(),
    name,
    quantity: '',
    categoryId: null,
    storeId: null,
    completed: false,
    deleted: false,
    sortOrder: 1,
    version: 1,
    createdAt: '',
    updatedAt: '',
    createdBy: 'test',
    updatedBy: 'test',
    ...extra,
  };
}
function product(name: string): Product {
  return {
    id: 'gtin:04006381333931',
    barcode: '04006381333931',
    barcodeFormat: 'GTIN_14',
    name,
    brand: 'Beispielhersteller',
    packageSize: '',
    categoryId: null,
    storeId: null,
    imageUrl: null,
    source: 'manual',
    sourceProductId: null,
    manuallyVerified: true,
    version: 1,
    createdAt: '',
    updatedAt: '',
    lastLookupAt: null,
    expiresAt: null,
    generation: 'test',
  };
}

describe('allgemeiner Einkaufskatalog', () => {
  it.each(['Kaffe', 'Kaffee', 'KAFFE'])(
    'liefert für %s generische Kaffeevarianten und Filter innerhalb der sieben sichtbaren Vorschläge',
    (query) => {
      expect(names(query)).toEqual(
        expect.arrayContaining([
          'Kaffee',
          'Kaffeebohnen',
          'Gemahlener Kaffee',
          'Kaffeefilter',
          'Kaffeepads',
          'Kaffeekapseln',
        ]),
      );
      expect(names(query)).toHaveLength(7);
    },
  );
  it.each([
    ['filterkaffee', 'Gemahlener Kaffee'],
    ['kaffee filter', 'Kaffeefilter'],
    ['filtertüten', 'Kaffeefilter'],
    ['instantkaffee', 'Löslicher Kaffee'],
    ['bohnenkaffee', 'Kaffeebohnen'],
    ['apf', 'Äpfel'],
    ['Aepf', 'Äpfel'],
    ['kae', 'Käse'],
    ['muesli', 'Müsli'],
    ['klopapier', 'Toilettenpapier'],
    ['zahncreme', 'Zahnpasta'],
    ['semme', 'Brötchen'],
  ])('erkennt %s und zeigt den lesbaren Begriff %s', (query, expected) => {
    expect(names(query)).toContain(expected);
  });
  it.each([
    ['Kaffee', 'pantry'],
    ['Kaffe', 'pantry'],
    ['Kaffeebohnen', 'pantry'],
    ['Filterkaffee', 'pantry'],
    ['Kaffeefilter', 'household'],
    ['Kaffee Filter', 'household'],
    ['Eiskaffee', 'drinks'],
    ['Kichererbsen', 'pantry'],
    ['Haferflocken', 'pantry'],
    ['Eier', 'dairy'],
    ['Hähnchenbrust', 'meat'],
    ['Paprika', 'fruit'],
    ['Tiefkühlgemüse', 'frozen'],
    ['TK Spinat', 'frozen'],
    ['Kekse', 'snacks'],
    ['Shampoo', 'drugstore'],
    ['Müllbeutel', 'household'],
    ['Muellbeutel', 'household'],
    ['Nutella', 'pantry'],
    ['Tempo', 'drugstore'],
    ['Taschentücher', 'drugstore'],
  ])('ordnet %s der vorhandenen Kategorie %s zu', (name, category) => {
    expect(inferCategory(name, categories, [], [])).toBe(category);
  });
  it('zeigt geläufige Markennamen gezielt mit einer allgemeinen Alternative', () => {
    expect(names('nutella')).toEqual(expect.arrayContaining(['Nutella', 'Nuss-Nougat-Creme']));
    expect(names('tempo')).toEqual(expect.arrayContaining(['Tempo', 'Taschentücher']));
    expect(names('taschent')).not.toContain('Tempo');
    expect(names('nuss')).not.toContain('Nutella');
    expect(names('coca')).toContain('Cola');
    expect(names('cola')).not.toEqual(expect.arrayContaining(['Coca cola', 'Coca-cola']));
  });
  it('weist unbekannte und gemischte Begriffe sowie mehrdeutige Kategorien nicht willkürlich zu', () => {
    expect(inferCategory('Kaffee und Kaffeefilter', categories, [], [])).toBeNull();
    expect(inferCategory('Kaffeemaschine', categories, [], [])).toBeNull();
    expect(
      inferCategory(
        'Paprika',
        [...categories, { id: 'extra', name: 'Gemüse extra', sortOrder: 99 }],
        [],
        [],
      ),
    ).toBeNull();
    expect(
      inferCategory(
        'Kaffee',
        categories.filter((c) => c.id !== 'pantry'),
        [],
        [],
      ),
    ).toBeNull();
    expect(names('Unbekannter Spezialartikel')).toEqual([]);
  });
  it('behält bestätigte Kategorien und ausdrückliches Ohne Kategorie vor dem Grundkatalog', () => {
    const learned = item('Kaffee', {
      categoryId: 'drinks',
      deleted: true,
      classification: { mode: 'general', categoryConfirmed: true, acceptedBarcodes: [] },
    });
    expect(inferCategory('Kaffee', categories, [learned], [])).toBe('drinks');
    expect(inferCategory('Kaffee', categories, [{ ...learned, categoryId: null }], [])).toBeNull();
  });
  it('stellt allgemeine Begriffe vor unbenutzte Herstellerprodukte, erhält aber eigene Favoriten', () => {
    const products = Array.from({ length: 10 }, (_, i) => ({
      ...product(`Kaffee Hersteller ${i}`),
      id: `product-${i}`,
    }));
    const suggested = smartSuggestions('kaffe', [], [], products, categories);
    expect(suggested.slice(0, 5).map((s) => s.name)).toEqual(
      expect.arrayContaining([
        'Kaffee',
        'Kaffeebohnen',
        'Kaffeefilter',
        'Kaffeepads',
        'Kaffeekapseln',
      ]),
    );
    const favorite: Suggestion = {
      id: 'favorite',
      name: 'Kaffee Lieblingsröstung',
      normalizedName: normalizeName('Kaffee Lieblingsröstung'),
      quantity: '2 Packungen',
      categoryId: 'pantry',
      storeId: 'shop',
      useCount: 20,
      lastUsedAt: '2026-12-03',
    };
    expect(smartSuggestions('kaffe', [favorite], [], [], categories, 'shop')).toContainEqual(
      expect.objectContaining({
        id: favorite.id,
        name: favorite.name,
        quantity: '2 Packungen',
        storeId: 'shop',
      }),
    );
  });
  it('erhält Herstellerprodukte und ihre Barcodes aus dem eigenen Katalog', () => {
    const own = product('Rösterei Beispiel Espresso 500 g');
    expect(smartSuggestions('Rösterei', [], [], [own], categories)[0]).toMatchObject({
      name: own.name,
      barcode: own.barcode,
      productId: own.id,
    });
  });
  it('verwechselt Such-Aliasse nicht mit austauschbaren Marken oder Barcodeprodukten', () => {
    expect(suggestedMode('Kaffeebohnen')).toBe('general');
    expect(suggestedMode('Nutella')).toBe('specific');
    expect(suggestedMode('Tempo')).toBe('specific');
    expect(matchingCandidates(product('Nuss-Nougat-Creme'), [item('Nutella')], [])).toEqual([]);
    expect(matchingCandidates(product('Taschentücher'), [item('Tempo')], [])).toEqual([]);
    expect(matchingCandidates(product('Kaffeefilter'), [item('Kaffeebohnen')], [])).toEqual([]);
  });
  it('enthält eindeutige Anzeigenamen und eine vorhandene Kategorie für jeden Grundbegriff', () => {
    expect(new Set(GROCERY_TERMS.map((t) => normalizeName(t.name))).size).toBe(
      GROCERY_TERMS.length,
    );
    for (const term of GROCERY_TERMS)
      expect(inferCategory(term.name, categories, [], []), term.name).not.toBeNull();
  });
});
