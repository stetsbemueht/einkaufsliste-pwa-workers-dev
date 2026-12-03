import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CheckCircle2, LoaderCircle, ScanLine, ShoppingCart, WifiOff } from 'lucide-react';
import type { CatalogEntry, Store, ItemPatch } from '../shared/model';
import {
  normalizeBarcode,
  PRODUCT_SOURCES,
  productSourceUrl,
  type BarcodeFormat,
  type Product,
  type ProductLookup,
  type ProductPatch,
} from '../shared/product';
import { lookupProduct } from './productLookup';
import './product.css';

interface Props {
  userId: string;
  raw: string;
  format?: BarcodeFormat;
  categories: CatalogEntry[];
  stores: Store[];
  defaultStore: string;
  initialProduct?: Product;
  draft?: ProductPatch;
  onSave: (product: ProductPatch, baseVersion: number, item?: ItemPatch) => Promise<boolean | void>;
  onNext: () => void;
  onSignIn: () => void;
}

export function ProductPanel({
  userId,
  raw,
  format,
  categories,
  stores,
  defaultStore,
  initialProduct,
  draft,
  onSave,
  onNext,
  onSignIn,
}: Props) {
  const normalized = normalizeBarcode(raw, raw.length === 14 ? 'GTIN_14' : format);
  const [result, setResult] = useState<ProductLookup | null>(
    initialProduct ? { barcode: normalized.barcode, product: initialProduct, cached: true } : null,
  );
  const [loading, setLoading] = useState(!initialProduct);
  const [name, setName] = useState(draft?.name ?? initialProduct?.name ?? '');
  const [brand, setBrand] = useState(draft?.brand ?? initialProduct?.brand ?? '');
  const [packageSize, setPackageSize] = useState(
    draft?.packageSize ?? initialProduct?.packageSize ?? '',
  );
  const [quantity, setQuantity] = useState(
    initialProduct?.packageSize ? `1 × ${initialProduct.packageSize}` : '1 ×',
  );
  const [categoryId, setCategory] = useState(draft?.categoryId ?? initialProduct?.categoryId ?? '');
  const [storeId, setStore] = useState(draft?.storeId ?? initialProduct?.storeId ?? defaultStore);
  const [error, setError] = useState('');
  const [added, setAdded] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const lock = useRef(false);
  const changed = useRef(false);
  useEffect(() => {
    const authenticated = () =>
      setResult((current) =>
        current?.requiresAuth ? { ...current, requiresAuth: false, message: undefined } : current,
      );
    window.addEventListener('shopping-authenticated', authenticated);
    return () => window.removeEventListener('shopping-authenticated', authenticated);
  }, []);
  useEffect(() => {
    if (initialProduct) return;
    let active = true;
    void lookupProduct(userId, raw, format)
      .then((response) => {
        if (!active) return;
        setResult(response);
        const product = response.product;
        // Never replace a draft the person has already started editing.
        if (product && !changed.current) {
          setName(draft?.name ?? product.name);
          setBrand(draft?.brand ?? product.brand);
          setPackageSize(draft?.packageSize ?? product.packageSize);
          setQuantity(product.packageSize ? `1 × ${product.packageSize}` : '1 ×');
          setCategory(draft?.categoryId ?? product.categoryId ?? '');
          setStore(draft?.storeId ?? product.storeId ?? defaultStore);
        }
      })
      .catch((err: unknown) => {
        if (active)
          setError(
            err instanceof Error
              ? err.message
              : 'Die Produktsuche ist fehlgeschlagen. Du kannst das Produkt selbst zuordnen.',
          );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [userId, raw, format, initialProduct, draft, defaultStore]);
  const product = result?.product;
  const source = product ? PRODUCT_SOURCES[product.source] : null;
  async function save(addItem: boolean, event?: FormEvent) {
    event?.preventDefault();
    if (lock.current || (addItem && added) || !name.trim()) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const patch: ProductPatch = {
        barcode: normalized.barcode,
        barcodeFormat: product?.barcodeFormat ?? format ?? normalized.format,
        name: name.trim(),
        brand: brand.trim(),
        packageSize: packageSize.trim(),
        categoryId: categoryId || null,
        storeId: storeId || null,
      };
      const accepted = await onSave(
        patch,
        product?.version ?? 0,
        addItem
          ? {
              name: patch.name,
              quantity,
              categoryId: patch.categoryId,
              storeId: patch.storeId,
              completed: false,
            }
          : undefined,
      );
      if (accepted === false) return;
      const time = new Date().toISOString();
      setResult((previous) => ({
        ...previous,
        barcode: normalized.barcode,
        cached: true,
        product: {
          id: `gtin:${normalized.barcode}`,
          name: name.trim(),
          brand: brand.trim(),
          packageSize: packageSize.trim(),
          categoryId: categoryId || null,
          storeId: storeId || null,
          imageUrl: null,
          source: 'manual',
          sourceProductId: null,
          createdAt: time,
          updatedAt: time,
          lastLookupAt: null,
          expiresAt: null,
          generation: product?.generation ?? '',
          ...product,
          barcode: normalized.barcode,
          barcodeFormat: patch.barcodeFormat,
          version: (product?.version ?? 0) + 1,
          manuallyVerified: true,
        },
      }));
      if (addItem) setAdded(true);
      else setSaved(true);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Speichern fehlgeschlagen. Deine Eingaben bleiben hier erhalten.',
      );
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }
  return (
    <div className="product-panel">
      <div className="product-summary">
        <div className={`product-photo ${product?.imageUrl && !imageFailed ? 'has-image' : ''}`}>
          {product?.imageUrl && !imageFailed ? (
            <img
              src={`/api/products/image?barcode=${normalized.barcode}`}
              alt={product.name}
              onError={() => setImageFailed(true)}
              referrerPolicy="no-referrer"
            />
          ) : (
            <ShoppingCart size={40} strokeWidth={1.4} />
          )}
        </div>
        <div>
          <span className="eyebrow">
            {loading ? 'WIRD GESUCHT' : product ? 'PRODUKT GEFUNDEN' : 'NEUES PRODUKT'}
          </span>
          <h3>{name || 'Produkt'}</h3>
          {brand && <p>{brand}</p>}
          {packageSize && <small>{packageSize}</small>}
        </div>
      </div>
      {loading ? (
        <p className="product-status" role="status">
          <LoaderCircle size={18} /> Produktinformationen werden gesucht …
        </p>
      ) : (
        <p className={`product-status ${product ? 'found' : ''}`} role="status">
          {product ? <CheckCircle2 size={18} /> : <ScanLine size={18} />}{' '}
          {product
            ? product.manuallyVerified
              ? 'Eigene bestätigte Zuordnung'
              : result?.cached
                ? 'Produkt aus dem Katalog'
                : 'Produkt erkannt'
            : 'Produkt nicht gefunden. Gib den Produktnamen ein.'}
        </p>
      )}
      {result?.message && (
        <p className="warning-banner">
          {!navigator.onLine && <WifiOff size={15} />} {result.message}
          {result.requiresAuth && (
            <button className="text-button" onClick={onSignIn}>
              Erneut anmelden
            </button>
          )}
        </p>
      )}
      {added && (
        <p className="success-banner" role="status">
          Zur Einkaufsliste hinzugefügt.
        </p>
      )}
      {saved && (
        <p className="success-banner" role="status">
          Produktzuordnung gespeichert.
        </p>
      )}
      <form
        className="item-form"
        autoComplete="off"
        onSubmit={(event) => void save(true, event)}
        onChange={() => {
          changed.current = true;
          setSaved(false);
        }}
      >
        <label className="field product-barcode">
          Barcode
          <input aria-label="Barcode" value={normalized.displayCode} readOnly inputMode="numeric" />
        </label>
        <label className="field">
          Produktname
          <input
            aria-label="Produktname"
            name="shopping-product"
            autoComplete="off"
            required
            maxLength={160}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Wie heißt das Produkt?"
            disabled={added}
          />
        </label>
        <details className="product-extra">
          <summary>Marke und Packungsgröße</summary>
          <div className="product-field-pair">
            <label className="field">
              Marke
              <input
                aria-label="Marke"
                maxLength={100}
                value={brand}
                onChange={(e) => setBrand(e.target.value)}
                disabled={added}
              />
            </label>
            <label className="field">
              Packungsgröße
              <input
                aria-label="Packungsgröße"
                maxLength={80}
                value={packageSize}
                onChange={(e) => setPackageSize(e.target.value)}
                placeholder="z. B. 1 l"
                disabled={added}
              />
            </label>
          </div>
        </details>
        <label className="field">
          Menge
          <input
            aria-label="Menge"
            maxLength={80}
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
            disabled={added}
          />
        </label>
        <label className="field">
          Kategorie
          <select
            aria-label="Kategorie"
            value={categoryId}
            onChange={(e) => setCategory(e.target.value)}
            disabled={added}
          >
            <option value="">Ohne Kategorie</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.icon} {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Geschäft
          <select
            aria-label="Geschäft"
            value={storeId}
            onChange={(e) => setStore(e.target.value)}
            disabled={added}
          >
            <option value="">Ohne Geschäft</option>
            {stores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        {error && (
          <p className="error-banner" role="alert">
            {error}
          </p>
        )}
        <button className="primary-button full" disabled={loading || busy || added || !name.trim()}>
          {busy ? 'Wird gespeichert …' : added ? 'Hinzugefügt' : 'Zur Einkaufsliste hinzufügen'}
        </button>
        {!added && (
          <button
            type="button"
            className="text-button full"
            disabled={loading || busy || !name.trim()}
            onClick={() => void save(false)}
          >
            Produktzuordnung speichern
          </button>
        )}
      </form>
      <button className="secondary-button full" disabled={busy} onClick={onNext}>
        <ScanLine size={18} />
        Weiteren Barcode scannen
      </button>
      {product && source?.host && (
        <p className="product-attribution">
          Produktdaten:{' '}
          <a href={productSourceUrl(product)!} target="_blank" rel="noreferrer">
            {source.name}
          </a>{' '}
          und Mitwirkende ·{' '}
          <a href={source.license!} target="_blank" rel="noreferrer">
            ODbL
          </a>{' '}
          ·{' '}
          <a href="https://opendatacommons.org/licenses/dbcl/1-0/" target="_blank" rel="noreferrer">
            DbCL
          </a>
          {product.imageUrl && (
            <>
              {' '}
              · Bilder:{' '}
              <a
                href="https://creativecommons.org/licenses/by-sa/3.0/"
                target="_blank"
                rel="noreferrer"
              >
                CC BY-SA 3.0
              </a>
            </>
          )}
          . Angaben können unvollständig sein; bitte am Produkt prüfen.
        </p>
      )}
      <p className="helper-text">
        Kamerabilder bleiben auf deinem Gerät. Namen und Zuordnungen werden mit eurer gemeinsamen
        Liste gespeichert.
      </p>
    </div>
  );
}
