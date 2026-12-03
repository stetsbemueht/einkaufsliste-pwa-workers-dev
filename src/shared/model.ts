import type { Product, ProductConflict, ProductPatch } from './product';
export type Role = 'admin' | 'member';
export interface Classification {
  confirmed?: boolean;
  mode: 'general' | 'specific';
  categoryConfirmed: boolean;
  acceptedBarcodes: string[];
}
export interface ShoppingItem {
  id: string;
  name: string;
  quantity: string;
  categoryId: string | null;
  storeId: string | null;
  completed: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
  version: number;
  deleted: boolean;
  historyHidden?: boolean;
  lastOperationId?: string | null;
  productId?: string | null;
  barcode?: string | null;
  classification?: Classification;
}
export interface CatalogEntry {
  id: string;
  name: string;
  sortOrder: number;
  icon?: string;
}
export interface Store extends CatalogEntry {
  isDefault: boolean;
}
export interface Suggestion {
  id: string;
  name: string;
  normalizedName: string;
  quantity: string;
  categoryId: string | null;
  storeId: string | null;
  useCount: number;
  lastUsedAt: string;
}
export type ItemPatch = Partial<
  Pick<
    ShoppingItem,
    | 'name'
    | 'quantity'
    | 'categoryId'
    | 'storeId'
    | 'completed'
    | 'sortOrder'
    | 'productId'
    | 'barcode'
    | 'classification'
  >
>;
export interface SyncOperation {
  id: string;
  itemId: string;
  kind: 'create' | 'patch' | 'delete' | 'restore';
  patch?: ItemPatch;
  generation: string;
  baseVersion?: number;
  entity?: 'product' | 'history' | 'suggestion' | 'category';
  categoryIds?: string[];
  product?: ProductPatch;
  allowDuplicate?: boolean;
  completedOnly?: boolean;
  undoOf?: string;
  /** Local queue metadata; cleared only after a successful conditional patch. */
  resolvesDuplicate?: string;
  duplicateDraft?: ItemPatch;
}
export interface DuplicateConflict {
  operationId: string;
  existingItem: ShoppingItem;
  matchedBy?: 'name' | 'barcode' | 'productId';
}
export interface ItemConflict {
  operationId: string;
  existingItem: ShoppingItem | null;
}
export interface SyncResponse {
  generation: string;
  cursor: number;
  reset: boolean;
  items: ShoppingItem[];
  categories?: CatalogEntry[];
  stores?: Store[];
  suggestions?: Suggestion[];
  hasMore: boolean;
  acknowledged?: string[];
  products?: Product[];
  conflicts?: ProductConflict[];
  duplicates?: DuplicateConflict[];
  itemConflicts?: ItemConflict[];
}
export interface Backup {
  schemaVersion: 1 | 2;
  exportedAt: string;
  generation: string;
  items: ShoppingItem[];
  categories: CatalogEntry[];
  stores: Store[];
  suggestions: Suggestion[];
  products?: Product[];
}
export function normalizeName(value: string): string {
  return value.normalize('NFKC').trim().toLocaleLowerCase('de-DE').replace(/\s+/gu, ' ');
}
export function sortItems(items: ShoppingItem[]): ShoppingItem[] {
  return [...items].sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
}
export function findSuggestions(suggestions: Suggestion[], query: string): Suggestion[] {
  const needle = normalizeName(query);
  return suggestions
    .filter((entry) => entry.normalizedName.includes(needle))
    .sort(
      (a, b) =>
        Number(b.normalizedName.startsWith(needle)) - Number(a.normalizedName.startsWith(needle)) ||
        b.useCount - a.useCount ||
        b.lastUsedAt.localeCompare(a.lastUsedAt) ||
        a.name.localeCompare(b.name, 'de'),
    )
    .slice(0, 6);
}
