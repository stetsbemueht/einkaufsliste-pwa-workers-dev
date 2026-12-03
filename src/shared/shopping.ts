import { normalizeName, type ItemPatch, type ShoppingItem } from './model';
import { normalizeBarcode } from './product';

export type StoreFilter = string | null | undefined;
export type DuplicateCandidate = ItemPatch & { id?: string };
export type DuplicateMatch = 'barcode' | 'productId' | 'name';

/** null/undefined are the complete list; 'none' means an unassigned store. */
export function matchesStore(item: Pick<ShoppingItem, 'storeId'>, filter?: StoreFilter): boolean {
  if (filter == null || filter === 'all') return true;
  return filter === 'none' ? item.storeId === null : item.storeId === filter;
}

/** Canonical GS1 identity, including older records with only a gtin product ID. */
export function itemBarcode(item: Pick<ShoppingItem, 'barcode' | 'productId'>): string | null {
  const candidates = [
    item.barcode,
    item.productId?.startsWith('gtin:') ? item.productId.slice(5) : null,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return normalizeBarcode(candidate).barcode;
    } catch {
      /* Ignore invalid historical mappings. */
    }
  }
  return null;
}

export function duplicateMatch(
  existing: ShoppingItem,
  candidate: DuplicateCandidate,
): DuplicateMatch | null {
  if (
    existing.deleted ||
    existing.id === candidate.id ||
    existing.storeId !== (candidate.storeId ?? null)
  )
    return null;
  const barcode = itemBarcode(candidate);
  if (barcode && itemBarcode(existing) === barcode) return 'barcode';
  if (candidate.productId && existing.productId === candidate.productId) return 'productId';
  const name = candidate.name ? normalizeName(candidate.name) : '';
  if (name && normalizeName(existing.name) === name) return 'name';
  return null;
}

/** Includes completed articles until explicitly removed from the active list. */
export function findDuplicates(
  items: ShoppingItem[],
  candidate: DuplicateCandidate,
): ShoppingItem[] {
  const rank = { barcode: 0, productId: 1, name: 2 };
  return items
    .map((item) => ({ item, match: duplicateMatch(item, candidate) }))
    .filter((entry): entry is { item: ShoppingItem; match: DuplicateMatch } => entry.match !== null)
    .sort(
      (a, b) =>
        rank[a.match] - rank[b.match] ||
        a.item.sortOrder - b.item.sortOrder ||
        a.item.id.localeCompare(b.item.id),
    )
    .map((entry) => entry.item);
}

/** Counts completed rows independently of search results and collapsed sections. */
export function shoppingProgress(items: ShoppingItem[], storeFilter?: StoreFilter) {
  const active = items.filter((item) => !item.deleted && matchesStore(item, storeFilter));
  const completed = active.filter((item) => item.completed).length;
  return {
    total: active.length,
    completed,
    remaining: active.length - completed,
    percent: active.length ? Math.round((completed / active.length) * 100) : 0,
  };
}

/** Completed matches are retained so a repeated scan can report "Bereits erledigt". */
export function findBarcodeMatches(
  items: ShoppingItem[],
  barcode: string,
  storeFilter?: StoreFilter,
): ShoppingItem[] {
  let canonical: string;
  try {
    canonical = normalizeBarcode(barcode).barcode;
  } catch {
    return [];
  }
  return items
    .filter(
      (item) => !item.deleted && matchesStore(item, storeFilter) && itemBarcode(item) === canonical,
    )
    .sort(
      (a, b) =>
        Number(a.completed) - Number(b.completed) ||
        a.sortOrder - b.sortOrder ||
        a.id.localeCompare(b.id),
    );
}
