import type { AuthUser, Env } from './env';
import { HttpError, json, object, readJson } from './security';
import {
  normalizeBarcode,
  type BarcodeFormat,
  type Product,
  type ProductPatch,
} from '../shared/product';

type Row = Record<string, unknown>;
export const PROVIDERS = [
  { source: 'openfoodfacts', host: 'world.openfoodfacts.org' },
  { source: 'openbeautyfacts', host: 'world.openbeautyfacts.org' },
  { source: 'openproductsfacts', host: 'world.openproductsfacts.org' },
] as const;
const IMAGE_HOSTS = new Set([
  'images.openfoodfacts.org',
  'images.openbeautyfacts.org',
  'images.openproductsfacts.org',
]);
const DAY = 86_400_000;
const FIELDS =
  'code,product_name_de,product_name,brands,quantity,categories_tags,image_front_small_url';
const generationSQL = "SELECT value FROM application_settings WHERE key='generation'";

export function productFromRow(row: Row): Product {
  return {
    id: String(row.id),
    barcode: String(row.barcode),
    barcodeFormat: row.barcode_format as BarcodeFormat,
    name: String(row.name),
    brand: String(row.brand),
    packageSize: String(row.package_size),
    categoryId: row.category_id as string | null,
    storeId: row.store_id as string | null,
    imageUrl: row.image_url as string | null,
    source: row.source as Product['source'],
    sourceProductId: row.source_product_id as string | null,
    manuallyVerified: Boolean(row.manually_verified),
    version: Number(row.version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastLookupAt: row.last_lookup_at as string | null,
    expiresAt: row.expires_at as string | null,
    generation: String(row.generation),
  };
}
function text(value: unknown, max: number, required = false): string {
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim()))
    throw new HttpError(400, 'Ungültige Produktinformationen.');
  return value.trim();
}
export function barcodeInput(value: unknown, format?: unknown) {
  if (typeof value !== 'string' || (format !== undefined && typeof format !== 'string'))
    throw new HttpError(400, 'Ungültiger Barcode.');
  try {
    return normalizeBarcode(value, format as BarcodeFormat | undefined);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Ungültiger Barcode.');
  }
}
export function validateProductPatch(value: unknown, requireName = false): ProductPatch {
  const input = object(value);
  if (
    Object.keys(input).some(
      (key) =>
        ![
          'barcode',
          'barcodeFormat',
          'name',
          'brand',
          'packageSize',
          'categoryId',
          'storeId',
        ].includes(key),
    )
  )
    throw new HttpError(400, 'Unbekanntes Produktfeld.');
  const code = barcodeInput(
    input.barcode,
    typeof input.barcode === 'string' && input.barcode.length === 14
      ? 'GTIN_14'
      : input.barcodeFormat,
  );
  if (!['EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'GTIN_14'].includes(String(input.barcodeFormat)))
    throw new HttpError(400, 'Unbekanntes Barcodeformat.');
  const result: ProductPatch = {
    barcode: code.barcode,
    barcodeFormat: input.barcodeFormat as BarcodeFormat,
  };
  if ('name' in input || requireName) result.name = text(input.name, 160, true);
  if ('brand' in input) result.brand = text(input.brand, 100);
  if ('packageSize' in input) result.packageSize = text(input.packageSize, 80);
  for (const field of ['categoryId', 'storeId'] as const)
    if (field in input)
      result[field] = input[field] === null ? null : text(input[field], 100, true);
  return result;
}
export function safeImageUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 1000) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      IMAGE_HOSTS.has(url.hostname) &&
      /^\/images\/products\/[0-9/]+\/[^/]+\.(?:jpg|jpeg|png|webp)$/iu.test(url.pathname)
      ? url.href
      : null;
  } catch {
    return null;
  }
}
export async function takeProductRate(
  env: Env,
  key: string,
  limit: number,
  duration = 60_000,
): Promise<boolean> {
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits(key,count,window_end) VALUES(?,1,?)
    ON CONFLICT(key) DO UPDATE SET count=CASE WHEN window_end<=? THEN 1 ELSE count+1 END,
    window_end=CASE WHEN window_end<=? THEN excluded.window_end ELSE window_end END
    WHERE window_end<=? OR count<? RETURNING count`,
  )
    .bind(key, now + duration, now, now, now, limit)
    .first();
  return Boolean(row);
}
async function limitedBytes(response: Response, maximum: number): Promise<Uint8Array> {
  if (Number(response.headers.get('Content-Length')) > maximum) throw new Error('response_size');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('invalid_data');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.length;
    if (size > maximum) {
      await reader.cancel();
      throw new Error('response_size');
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
function categoryGuess(tags: unknown, source: Product['source']): string | null {
  const text = Array.isArray(tags)
    ? tags
        .filter((entry) => typeof entry === 'string')
        .join(' ')
        .toLowerCase()
    : '';
  if (/cleaning|laundry|detergent|household|reinig|waschmittel/u.test(text)) return 'household';
  if (source === 'openbeautyfacts' || /cosmetic|shampoo|toothpaste|body-care|drogerie/u.test(text))
    return 'drugstore';
  if (/milk|dairy|yogurt|cheese|milch|käse/u.test(text)) return 'dairy';
  if (/fruit|vegetable|obst|gemüse/u.test(text)) return 'fruit';
  if (/bread|bakery|brot/u.test(text)) return 'bread';
  if (/beverage|drink|water|juice|getränk/u.test(text)) return 'drinks';
  if (/meat|fish|fleisch/u.test(text)) return 'meat';
  if (/frozen|tiefkühl/u.test(text)) return 'frozen';
  if (/snack|sweet|chocolate|süß/u.test(text)) return 'snacks';
  return null;
}
export function normalizeExternalProduct(
  payload: unknown,
  barcode: string,
  format: BarcodeFormat,
  source: Product['source'],
  generation: string,
): Product | null {
  if (!payload || typeof payload !== 'object') throw new Error('invalid_data');
  const input = payload as Row;
  if (input.status === 0 || input.status === 'failure' || !input.product) return null;
  const row = object(input.product);
  const rawCode =
    typeof row.code === 'string' ? row.code : typeof input.code === 'string' ? input.code : null;
  if (rawCode && barcodeInput(rawCode).barcode !== barcode) throw new Error('invalid_data');
  const rawName =
    typeof row.product_name_de === 'string' && row.product_name_de.trim()
      ? row.product_name_de
      : row.product_name;
  if (typeof rawName !== 'string' || !rawName.trim() || rawName.length > 1000)
    throw new Error('invalid_data');
  // Preserve every substantive attribute: only normalize spacing and a redundant brand prefix.
  const brand = typeof row.brands === 'string' ? row.brands.trim().slice(0, 100) : '';
  let name = rawName.replace(/\s+/gu, ' ').trim();
  const firstBrand = brand.split(',')[0]?.trim();
  if (
    firstBrand &&
    name.toLocaleLowerCase('de').startsWith(`${firstBrand.toLocaleLowerCase('de')} `) &&
    name.length > firstBrand.length + 4
  )
    name = name.slice(firstBrand.length).trim();
  if (name.length > 160) throw new Error('invalid_data');
  const now = new Date().toISOString();
  return {
    id: `gtin:${barcode}`,
    barcode,
    barcodeFormat: format,
    name,
    brand,
    packageSize: typeof row.quantity === 'string' ? row.quantity.trim().slice(0, 80) : '',
    categoryId: categoryGuess(row.categories_tags, source),
    storeId: null,
    imageUrl: safeImageUrl(row.image_front_small_url),
    source,
    sourceProductId: rawCode ?? barcode,
    manuallyVerified: false,
    version: 1,
    createdAt: now,
    updatedAt: now,
    lastLookupAt: now,
    expiresAt: new Date(Date.now() + 30 * DAY).toISOString(),
    generation,
  };
}

async function saveExternal(env: Env, product: Product): Promise<Product | null> {
  await env.DB.prepare(
    `INSERT INTO products(id,barcode,barcode_format,name,brand,package_size,category_id,store_id,image_url,source,source_product_id,manually_verified,version,created_at,updated_at,last_lookup_at,expires_at,generation)
    SELECT ?,?,?,?,?,?,(SELECT id FROM categories WHERE id=?),NULL,?,?,?,0,1,?,?,?,?,? WHERE ?=(${generationSQL})
    ON CONFLICT(barcode) DO UPDATE SET name=excluded.name,brand=excluded.brand,package_size=excluded.package_size,
    category_id=excluded.category_id,image_url=excluded.image_url,source=excluded.source,source_product_id=excluded.source_product_id,
    updated_at=excluded.updated_at,last_lookup_at=excluded.last_lookup_at,expires_at=excluded.expires_at,version=products.version+1
    WHERE products.manually_verified=0 AND products.generation=excluded.generation`,
  )
    .bind(
      product.id,
      product.barcode,
      product.barcodeFormat,
      product.name,
      product.brand,
      product.packageSize,
      product.categoryId,
      product.imageUrl,
      product.source,
      product.sourceProductId,
      product.createdAt,
      product.updatedAt,
      product.lastLookupAt,
      product.expiresAt,
      product.generation,
      product.generation,
    )
    .run();
  const saved = await env.DB.prepare('SELECT * FROM products WHERE barcode=?')
    .bind(product.barcode)
    .first<Row>();
  return saved ? productFromRow(saved) : null;
}
async function lookup(request: Request, env: Env, user: AuthUser): Promise<Response> {
  const body = object(await readJson(request));
  const code = barcodeInput(body.barcode, body.format);
  if (!(await takeProductRate(env, `product:user:${user.id}`, 30)))
    throw new HttpError(429, 'Zu viele Produktsuchen. Bitte in einer Minute erneut versuchen.');
  const rows = await env.DB.batch<Row>([
    env.DB.prepare('SELECT * FROM products WHERE barcode=?').bind(code.barcode),
    env.DB.prepare('SELECT expires_at FROM product_lookup_cache WHERE barcode=?').bind(
      code.barcode,
    ),
    env.DB.prepare(generationSQL),
  ]);
  const generation = String(rows[2].results[0].value);
  const cached = rows[0].results[0] ? productFromRow(rows[0].results[0]) : null;
  if (
    cached &&
    (cached.manuallyVerified || (cached.expiresAt && Date.parse(cached.expiresAt) > Date.now()))
  )
    return json({ barcode: code.barcode, product: cached, cached: true });
  if (
    !cached &&
    rows[1].results[0] &&
    Date.parse(String(rows[1].results[0].expires_at)) > Date.now()
  )
    return json({
      barcode: code.barcode,
      product: null,
      cached: true,
      reason: 'not_found',
      message: 'Zu diesem Barcode wurde noch kein Produkt gefunden. Du kannst es selbst zuordnen.',
    });
  let reason = 'not_found';
  let allMissing = true;
  const userAgent =
    (env as Env & { PRODUCT_API_USER_AGENT?: string }).PRODUCT_API_USER_AGENT?.trim() ||
    `Einkaufsliste/1.1 (${env.ORIGIN})`;
  if (userAgent.length > 250 || /[\r\n]/u.test(userAgent))
    throw new HttpError(503, 'Der Produktdaten-User-Agent ist ungültig konfiguriert.');
  for (const provider of PROVIDERS) {
    if (!(await takeProductRate(env, 'product:upstream:shared', 12))) {
      reason = 'rate_limited';
      allMissing = false;
      break;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      const url = new URL(`https://${provider.host}/api/v3/product/${code.barcode}.json`);
      url.searchParams.set('fields', FIELDS);
      url.searchParams.set('product_type', 'all');
      const response = await fetch(url, {
        headers: { 'User-Agent': userAgent, Accept: 'application/json' },
        signal: controller.signal,
        redirect: 'manual',
      });
      if (response.status === 404) continue;
      if (response.status === 429 || response.status === 503) {
        reason = 'rate_limited';
        allMissing = false;
        continue;
      }
      // Never follow an untrusted Location header, even when upstream redirects.
      if (response.status >= 300 && response.status < 400) continue;
      if (!response.ok) {
        reason = 'unavailable';
        allMissing = false;
        continue;
      }
      const bytes = await limitedBytes(response, 262144);
      const payload: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      const product = normalizeExternalProduct(
        payload,
        code.barcode,
        code.format,
        provider.source,
        generation,
      );
      if (product) {
        const saved = await saveExternal(env, product);
        return json({ barcode: code.barcode, product: saved, cached: false });
      }
    } catch (error) {
      reason = controller.signal.aborted
        ? 'timeout'
        : error instanceof SyntaxError ||
            (error instanceof Error && ['invalid_data', 'response_size'].includes(error.message))
          ? 'invalid_data'
          : 'unavailable';
      allMissing = false;
    } finally {
      clearTimeout(timeout);
    }
  }
  if (allMissing)
    await env.DB.prepare(
      `INSERT INTO product_lookup_cache(barcode,expires_at) SELECT ?,? WHERE ?=(${generationSQL}) ON CONFLICT(barcode) DO UPDATE SET expires_at=excluded.expires_at`,
    )
      .bind(code.barcode, new Date(Date.now() + 60 * 60_000).toISOString(), generation)
      .run();
  const message =
    reason === 'timeout'
      ? 'Die Produktdatenbank antwortet zu langsam. Du kannst das Produkt selbst zuordnen.'
      : reason === 'rate_limited'
        ? 'Die Produktdatenbank ist momentan ausgelastet. Bitte später erneut suchen oder selbst zuordnen.'
        : reason === 'invalid_data'
          ? 'Die Produktdaten sind unvollständig oder widersprüchlich. Bitte prüfe die Zuordnung.'
          : reason === 'unavailable'
            ? 'Die Produktdatenbank ist gerade nicht erreichbar. Du kannst das Produkt selbst zuordnen.'
            : 'Produkt nicht gefunden. Du kannst es selbst zuordnen.';
  return json({
    barcode: code.barcode,
    product: cached,
    cached: Boolean(cached),
    stale: Boolean(cached),
    reason,
    message,
  });
}
async function image(request: Request, env: Env, user: AuthUser): Promise<Response> {
  const code = barcodeInput(new URL(request.url).searchParams.get('barcode'));
  if (!(await takeProductRate(env, `product:image:${user.id}`, 30)))
    throw new HttpError(429, 'Zu viele Bildanfragen. Bitte später erneut versuchen.');
  const row = await env.DB.prepare('SELECT image_url FROM products WHERE barcode=?')
    .bind(code.barcode)
    .first<Row>();
  const url = safeImageUrl(row?.image_url);
  if (!url) throw new HttpError(404, 'Kein Produktbild vorhanden.');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': `Einkaufsliste/1.1 (${env.ORIGIN})` },
      signal: controller.signal,
      redirect: 'error',
    });
    const type = response.headers.get('Content-Type')?.split(';')[0].toLowerCase();
    if (!response.ok || !type || !['image/jpeg', 'image/png', 'image/webp'].includes(type))
      throw new HttpError(502, 'Das Produktbild ist derzeit nicht verfügbar.');
    const bytes = await limitedBytes(response, 1_000_000);
    return new Response(bytes, {
      headers: {
        'Content-Type': type,
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, 'Das Produktbild ist derzeit nicht verfügbar.');
  } finally {
    clearTimeout(timeout);
  }
}
export async function handleProducts(
  request: Request,
  env: Env,
  user: AuthUser,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path === '/api/products/lookup') {
    if (request.method !== 'POST') throw new HttpError(405, 'Methode nicht erlaubt.');
    return lookup(request, env, user);
  }
  if (path === '/api/products/image') {
    if (request.method !== 'GET') throw new HttpError(405, 'Methode nicht erlaubt.');
    return image(request, env, user);
  }
  return null;
}
