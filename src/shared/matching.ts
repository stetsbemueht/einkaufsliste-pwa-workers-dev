import {
  normalizeName,
  type CatalogEntry,
  type Classification,
  type ItemPatch,
  type ShoppingItem,
  type Suggestion,
} from './model';
import type { Product } from './product';
import { GROCERY_TERMS, groceryCategory, grocerySearchScore, groceryTerm } from './groceryTerms';

export const GROUPS = [
  ['yogurt', 'Milchprodukte', 'Joghurt', 'joghurt|yogurt|naturjoghurt|erdbeerjoghurt'],
  ['oat', 'Milchprodukte', 'Haferdrink', 'hafermilch|haferdrink'],
  ['milk', 'Milchprodukte', 'Milch', 'milch|vollmilch|fettarme milch'],
  ['cheese', 'Milchprodukte', 'Käse', 'käse|gouda|emmentaler'],
  ['apple', 'Obst', 'Äpfel', 'äpfel|apfel|gala'],
  ['banana', 'Obst', 'Bananen', 'bananen|banane'],
  ['pasta', 'Vorräte', 'Nudeln', 'nudeln|pasta|spaghetti|penne'],
  ['rice', 'Vorräte', 'Reis', 'reis|basmati'],
  ['ricePudding', 'Vorräte', 'Milchreis', 'milchreis'],
  ['water', 'Getränke', 'Mineralwasser', 'mineralwasser|sprudel|wasser'],
  ['cola', 'Getränke', 'Cola', 'cola|coca cola|coca-cola'],
  ['dental', 'Drogerie', 'Zahnpasta', 'zahnpasta'],
  ['brush', 'Drogerie', 'Zahnbürste', 'zahnbürste'],
  ['floss', 'Drogerie', 'Zahnseide', 'zahnseide'],
  ['dish', 'Haushalt', 'Spülmittel', 'spülmittel'],
  ['paper', 'Haushalt', 'Toilettenpapier', 'toilettenpapier|klopapier'],
  ['frozen', 'Tiefkühl', 'Tiefkühlpizza', 'tiefkühlpizza|tk pizza'],
  ['bread', 'Brot', 'Brot', 'brot|brötchen'],
] as const;
const text = (value: string) => normalizeName(value).replace(/ß/g, 'ss');
export function productGroup(name: string) {
  const words = text(name);
  return (
    GROUPS.find((group) =>
      group[3]
        .split('|')
        .some((alias) => new RegExp(`(^|[^\\p{L}])${text(alias)}([^\\p{L}]|$)`, 'u').test(words)),
    )?.[0] ?? null
  );
}
export function properties(name: string): string[] {
  const n = text(name);
  const found: string[] = [];
  for (const [key, pattern] of [
    ['plain', /natur|plain/],
    ['strawberry', /erdbeer/],
    ['vanilla', /vanille/],
    ['chocolate', /schoko/],
    ['lactosefree', /laktosefrei|lactose.free/],
    ['glutenfree', /glutenfrei/],
    ['vegan', /vegan/],
    ['organic', /\bbio\b/],
    ['lowfat', /fettarm|fettreduziert/],
    ['sugarfree', /zero|zuckerfrei|ohne zucker(?!zusatz)|ungesüsst|ungesusst/],
    ['sparkling', /sprudel|mit kohlensäure/],
    ['still', /still|ohne kohlensäure/],
  ] as const)
    if (pattern.test(n)) found.push(key);
  for (const match of n.matchAll(/\d+(?:[.,]\d+)?\s*(?:%|kg\b|g\b|ml\b|liter\b|l\b)/gu))
    found.push(match[0].replace(',', '.').replace(/\s/g, '').replace('liter', 'l'));
  return found;
}
export function suggestedMode(name: string): Classification['mode'] {
  const term = groceryTerm(name);
  if (term) return term.brand ? 'specific' : 'general';
  const group = GROUPS.find((g) => g[0] === productGroup(name));
  return group && group[3].split('|').some((alias) => text(alias) === text(name))
    ? 'general'
    : 'specific';
}
export function learned(name: string, items: ShoppingItem[]) {
  return items
    .filter(
      (item) =>
        normalizeName(item.name) === normalizeName(name) &&
        validClassification(item.classification),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.version - a.version)[0];
}
export function inferCategory(
  name: string,
  categories: CatalogEntry[],
  items: ShoppingItem[],
  products: Product[],
): string | null {
  const known = learned(name, items);
  if (known?.classification?.categoryConfirmed)
    return categories.some((c) => c.id === known.categoryId) ? known.categoryId : null;
  const legacy = items
    .filter(
      (i) =>
        normalizeName(i.name) === normalizeName(name) &&
        !validClassification(i.classification) &&
        categories.some((c) => c.id === i.categoryId),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  if (legacy) return legacy.categoryId;
  const product = products.find(
    (p) =>
      normalizeName(p.name) === normalizeName(name) &&
      p.categoryId &&
      categories.some((c) => c.id === p.categoryId),
  );
  if (product) return product.categoryId;
  return groceryCategory(name, categories);
}
export interface SmartSuggestion extends Suggestion {
  barcode?: string | null;
  productId?: string | null;
}
const sourceCache = new WeakMap<
  ShoppingItem[],
  {
    suggestions: Suggestion[];
    products: Product[];
    categories: CatalogEntry[];
    entries: SmartSuggestion[];
  }
>();
export function smartSuggestions(
  query: string,
  suggestions: Suggestion[],
  items: ShoppingItem[],
  products: Product[],
  categories: CatalogEntry[],
  store?: string,
): SmartSuggestion[] {
  const q = normalizeName(query);
  if (!q) return [];
  const cached = sourceCache.get(items);
  let sources: SmartSuggestion[];
  if (
    cached &&
    cached.suggestions === suggestions &&
    cached.products === products &&
    cached.categories === categories
  )
    sources = cached.entries;
  else {
    const entries = new Map<string, SmartSuggestion>();
    for (const { name } of GROCERY_TERMS) {
      const key = normalizeName(name);
      entries.set(key, {
        id: `term:${key}`,
        name,
        normalizedName: key,
        quantity: '',
        // Resolve categories only for the visible results after ranking.
        categoryId: null,
        storeId: null,
        useCount: 0,
        lastUsedAt: '',
      });
    }
    for (const p of products)
      entries.set(normalizeName(p.name), {
        id: p.id,
        name: p.name,
        normalizedName: normalizeName(p.name),
        quantity: p.packageSize,
        categoryId: p.categoryId,
        storeId: p.storeId ?? null,
        useCount: 0,
        lastUsedAt: p.updatedAt,
        barcode: p.barcode,
        productId: p.id,
      });
    for (const s of suggestions)
      entries.set(normalizeName(s.name), { ...entries.get(normalizeName(s.name)), ...s });
    const savedNames = new Set(suggestions.map((s) => normalizeName(s.name)));
    for (const i of [...items].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))) {
      const key = normalizeName(i.name);
      // The persisted suggestion list is authoritative. History enriches saved
      // suggestions but must never rebuild vocabulary removed by a reset.
      if (!savedNames.has(key)) continue;
      const old = entries.get(key);
      entries.set(key, {
        ...old,
        id: i.id,
        name: i.name,
        normalizedName: key,
        quantity: i.quantity,
        categoryId: i.categoryId,
        storeId: i.storeId,
        useCount: old?.useCount ?? 0,
        lastUsedAt: i.updatedAt,
        barcode: i.barcode,
        productId: i.productId,
      });
    }
    sources = [...entries.values()];
    sourceCache.set(items, { suggestions, products, categories, entries: sources });
  }
  return sources
    .flatMap((suggestion) => {
      const score = grocerySearchScore(suggestion.name, q);
      if (!score) return [];
      const term = groceryTerm(suggestion.name);
      return [
        {
          suggestion,
          rank:
            score +
            (term && !term.brand ? 10 : 0) +
            Math.min(suggestion.useCount, 100) * 2 +
            (suggestion.storeId === store ? 15 : 0) +
            (suggestion.barcode ? 5 : 0),
          catalogIndex: term?.index ?? Infinity,
        },
      ];
    })
    .sort(
      (a, b) =>
        b.rank - a.rank ||
        b.suggestion.lastUsedAt.localeCompare(a.suggestion.lastUsedAt) ||
        a.catalogIndex - b.catalogIndex ||
        a.suggestion.name.localeCompare(b.suggestion.name, 'de'),
    )
    .slice(0, 7)
    .map(({ suggestion }) => ({
      ...suggestion,
      categoryId: inferCategory(suggestion.name, categories, items, products),
    }));
}
export function matchingCandidates(
  product: Product,
  items: ShoppingItem[],
  history: ShoppingItem[],
) {
  const group = productGroup(product.name),
    supplied = properties(`${product.name} ${product.packageSize}`);
  return items
    .filter((item) => {
      if (item.deleted || item.completed) return false;
      const confirmed = learned(item.name, history)?.classification?.acceptedBarcodes ?? [];
      const needed = properties(item.name);
      if (needed.some((p) => !supplied.includes(p))) return false;
      if (confirmed.includes(product.barcode)) return true;
      if (group && group !== productGroup(item.name)) return false;
      if (group && (item.classification?.mode ?? suggestedMode(item.name)) === 'general')
        return true;
      const words = text(item.name)
        .split(/[^\p{L}\p{N}]+/u)
        .filter(
          (w) =>
            w.length > 2 &&
            !['ohne', 'zucker', 'zero', 'natur', 'laktosefrei', 'liter'].includes(w),
        );
      const actual = text(`${product.name} ${product.brand}`);
      return (
        words.length > 0 &&
        words.every((word) => actual.includes(word)) &&
        (!!group || normalizeName(item.name) === normalizeName(product.name))
      );
    })
    .map((item) => ({
      item,
      confirmed: (learned(item.name, history)?.classification?.acceptedBarcodes ?? []).includes(
        product.barcode,
      ),
    }));
}
export function classifyDraft(patch: ItemPatch, items: ShoppingItem[]): Classification {
  const previous = learned(patch.name ?? '', items)?.classification;
  return (
    (validClassification(patch.classification) ? patch.classification : undefined) ??
    previous ?? {
      mode: suggestedMode(patch.name ?? ''),
      categoryConfirmed: false,
      acceptedBarcodes: [],
    }
  );
}
function validClassification(value: Classification | undefined): value is Classification {
  return (
    !!value &&
    ['general', 'specific'].includes(value.mode) &&
    Array.isArray(value.acceptedBarcodes) &&
    typeof value.categoryConfirmed === 'boolean'
  );
}
