import { sortItems, type CatalogEntry, type ShoppingItem } from './model';

/** A global order; newly discovered categories follow the supplied categories. */
export function orderCategories(categories: CatalogEntry[], ids: string[] = []): CatalogEntry[] {
  const positions = new Map(ids.map((id, index) => [id, index]));
  return [...categories]
    .sort(
      (a, b) =>
        (positions.get(a.id) ?? ids.length) - (positions.get(b.id) ?? ids.length) ||
        a.sortOrder - b.sortOrder ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .map((category, index) => ({ ...category, sortOrder: index }));
}

export function moveCategory(
  categories: CatalogEntry[],
  activeId: string,
  overId: string,
): string[] {
  const ids = orderCategories(categories).map((category) => category.id);
  const from = ids.indexOf(activeId);
  const to = ids.indexOf(overId);
  if (from >= 0 && to >= 0 && from !== to) {
    ids.splice(from, 1);
    ids.splice(to, 0, activeId);
  }
  return ids;
}

export function sortItemsByCategory(
  items: ShoppingItem[],
  categories: CatalogEntry[],
): ShoppingItem[] {
  const positions = new Map(
    orderCategories(categories).map((category, index) => [category.id, index]),
  );
  return sortItems(items).sort(
    (a, b) =>
      (positions.get(a.categoryId ?? '') ?? categories.length) -
      (positions.get(b.categoryId ?? '') ?? categories.length),
  );
}
