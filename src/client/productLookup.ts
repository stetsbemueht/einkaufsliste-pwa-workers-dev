import type { BarcodeFormat, ProductLookup } from '../shared/product';
import { normalizeBarcode } from '../shared/product';
import { api, ApiError } from './api';
import { cacheLookup, readState, visibleProducts } from './offline';

export async function lookupProduct(
  userId: string,
  raw: string,
  format?: BarcodeFormat,
  online = typeof navigator !== 'undefined' && navigator.onLine,
  request = (body: { barcode: string; format?: BarcodeFormat }) =>
    api<ProductLookup>('/api/products/lookup', body),
): Promise<ProductLookup> {
  const normalized = normalizeBarcode(raw, format);
  const state = await readState(userId);
  const product = visibleProducts(state).find((entry) => entry.barcode === normalized.barcode);
  const cached = state.productCache.find((entry) => entry.barcode === normalized.barcode);
  const fresh =
    product &&
    (product.manuallyVerified || !product.expiresAt || Date.parse(product.expiresAt) > Date.now());
  if (fresh) return { barcode: normalized.barcode, product, cached: true };
  if (cached && cached.expiresAt > Date.now()) return { ...cached.result, cached: true };
  if (!online)
    return {
      barcode: normalized.barcode,
      product: product ?? cached?.result.product ?? null,
      cached: Boolean(product || cached),
      stale: true,
      message: product
        ? 'Offline: gespeicherte Produktinformationen.'
        : 'Offline ist zu diesem Barcode noch kein Produkt gespeichert. Du kannst es selbst zuordnen.',
    };
  try {
    const result = await request({ barcode: normalized.displayCode, format: normalized.format });
    await cacheLookup(userId, result, state.generation);
    if (!result.product && result.reason && result.reason !== 'not_found' && product)
      return { ...result, product, cached: true, stale: true };
    return result;
  } catch (error) {
    return {
      barcode: normalized.barcode,
      product: product ?? cached?.result.product ?? null,
      cached: Boolean(product || cached),
      stale: true,
      requiresAuth: error instanceof ApiError && error.status === 401,
      reason: error instanceof ApiError && error.status === 429 ? 'rate_limited' : 'unavailable',
      message:
        error instanceof ApiError && error.status === 401
          ? 'Deine Sitzung ist abgelaufen. Deine Eingaben bleiben erhalten; du kannst lokal weiterarbeiten und dich anschließend erneut anmelden.'
          : error instanceof ApiError
            ? error.message
            : 'Die Produktsuche ist gerade nicht erreichbar. Bitte selbst zuordnen.',
    };
  }
}
