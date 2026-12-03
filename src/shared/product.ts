export type BarcodeFormat = 'EAN_13' | 'EAN_8' | 'UPC_A' | 'UPC_E' | 'GTIN_14';
export type ProductSource = 'manual' | 'openfoodfacts' | 'openbeautyfacts' | 'openproductsfacts';

export interface Product {
  id: string;
  barcode: string;
  barcodeFormat: BarcodeFormat;
  name: string;
  brand: string;
  packageSize: string;
  categoryId: string | null;
  storeId?: string | null;
  imageUrl: string | null;
  source: ProductSource;
  sourceProductId: string | null;
  manuallyVerified: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  lastLookupAt: string | null;
  expiresAt: string | null;
  generation: string;
}

export type ProductPatch = Partial<
  Pick<Product, 'name' | 'brand' | 'packageSize' | 'categoryId' | 'storeId'>
> & {
  barcode: string;
  barcodeFormat: BarcodeFormat;
};
export interface ProductConflict {
  operationId: string;
  barcode: string;
  message: string;
  current?: Product;
}
export interface ProductLookup {
  barcode: string;
  product: Product | null;
  cached: boolean;
  stale?: boolean;
  reason?: 'not_found' | 'timeout' | 'unavailable' | 'rate_limited' | 'invalid_data';
  message?: string;
  requiresAuth?: boolean;
}

export function validCheckDigit(code: string): boolean {
  if (!/^(?:\d{8}|\d{12,14})$/u.test(code)) return false;
  let sum = 0;
  for (let i = code.length - 2, weight = 3; i >= 0; i--, weight = weight === 3 ? 1 : 3)
    sum += Number(code[i]) * weight;
  return (10 - (sum % 10)) % 10 === Number(code.at(-1));
}

/** UPC-E's check digit belongs to its expanded GTIN-12, not the compressed digits. */
export function expandUPCE(code: string): string {
  if (!/^[01]\d{7}$/u.test(code))
    throw new Error('UPC-E muss aus acht Ziffern mit Nummernsystem 0 oder 1 bestehen.');
  const [system, a, b, c, d, e, last, check] = code;
  const tail = Number(last);
  if (tail <= 2) return `${system}${a}${b}${last}0000${c}${d}${e}${check}`;
  if (tail === 3) return `${system}${a}${b}${c}00000${d}${e}${check}`;
  if (tail === 4) return `${system}${a}${b}${c}${d}00000${e}${check}`;
  return `${system}${a}${b}${c}${d}${e}0000${last}${check}`;
}

/** Canonical GTIN-14 preserves zeros and equates only compatible GS1 representations. */
export function normalizeBarcode(
  value: string,
  format?: BarcodeFormat,
): { barcode: string; format: BarcodeFormat; displayCode: string } {
  const code = value.trim();
  if (!/^\d+$/u.test(code)) throw new Error('Der Barcode darf ausschließlich Ziffern enthalten.');
  const detected =
    format ??
    ({ 8: 'EAN_8', 12: 'UPC_A', 13: 'EAN_13', 14: 'GTIN_14' } as Record<number, BarcodeFormat>)[
      code.length
    ];
  if (!detected || !['EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'GTIN_14'].includes(detected))
    throw new Error(
      'Dieses Barcodeformat wird nicht unterstützt. Bitte EAN-13, EAN-8, UPC-A oder UPC-E verwenden.',
    );
  const length = { EAN_13: 13, EAN_8: 8, UPC_A: 12, UPC_E: 8, GTIN_14: 14 }[detected];
  if (code.length !== length)
    throw new Error(`${detected.replace('_', '-')} benötigt ${length} Ziffern.`);
  const expanded = detected === 'UPC_E' ? expandUPCE(code) : code;
  if (!validCheckDigit(expanded))
    throw new Error(
      'Die Prüfziffer des Barcodes ist ungültig. Bitte erneut scannen oder den Code prüfen.',
    );
  // GS1 has not assigned the all-zero identifier; never merge it with real products.
  if (/^0+$/u.test(expanded)) throw new Error('Dieser Barcode ist keine gültige Produktkennung.');
  return { barcode: expanded.padStart(14, '0'), format: detected, displayCode: code };
}

/** ZXing-C++ represents UPC symbols as expanded EAN-13 text while retaining their format. */
export function normalizeDecodedBarcode(value: string, format: BarcodeFormat) {
  if (format === 'UPC_A' && /^0\d{12}$/u.test(value))
    return normalizeBarcode(value.slice(1), 'UPC_A');
  if (format === 'UPC_E' && /^0\d{12}$/u.test(value)) {
    const upca = value.slice(1),
      system = upca[0],
      check = upca[11];
    const candidates = [
      `${system}${upca.slice(1, 3)}${upca.slice(8, 11)}${upca[3]}${check}`,
      `${system}${upca.slice(1, 4)}${upca.slice(9, 11)}3${check}`,
      `${system}${upca.slice(1, 5)}${upca[10]}4${check}`,
      `${system}${upca.slice(1, 6)}${upca[10]}${check}`,
    ];
    for (const candidate of candidates)
      if (expandUPCE(candidate) === upca) return normalizeBarcode(candidate, 'UPC_E');
    throw new Error('Die UPC-E-Darstellung ist nicht eindeutig lesbar. Bitte den Code eingeben.');
  }
  return normalizeBarcode(value, format);
}

export const PRODUCT_SOURCES: Record<
  ProductSource,
  { name: string; host: string | null; license: string | null }
> = {
  manual: { name: 'Eigene Zuordnung', host: null, license: null },
  openfoodfacts: {
    name: 'Open Food Facts',
    host: 'world.openfoodfacts.org',
    license: 'https://opendatacommons.org/licenses/odbl/1-0/',
  },
  openbeautyfacts: {
    name: 'Open Beauty Facts',
    host: 'world.openbeautyfacts.org',
    license: 'https://opendatacommons.org/licenses/odbl/1-0/',
  },
  openproductsfacts: {
    name: 'Open Products Facts',
    host: 'world.openproductsfacts.org',
    license: 'https://opendatacommons.org/licenses/odbl/1-0/',
  },
};
export function productSourceUrl(product: Product): string | null {
  const source = PRODUCT_SOURCES[product.source];
  return source.host
    ? `https://${source.host}/product/${encodeURIComponent(product.sourceProductId ?? product.barcode)}`
    : null;
}
