import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, ScanLine, ShoppingCart, X } from 'lucide-react';
import type { ItemPatch, ShoppingItem, Store } from '../shared/model';
import type { BarcodeFormat, Product, ProductLookup, ProductPatch } from '../shared/product';
import { normalizeBarcode, PRODUCT_SOURCES, productSourceUrl } from '../shared/product';
import { findBarcodeMatches, matchesStore, shoppingProgress } from '../shared/shopping';
import { lookupProduct } from './productLookup';
import { Scanner } from './Scanner';
import { lockBodyScroll } from './bodyScroll';
import { learned, matchingCandidates } from '../shared/matching';
import './shopping-mode.css';

export interface ShoppingModeProps {
  userId: string;
  items: ShoppingItem[];
  products: Product[];
  stores: Store[];
  storeId: string;
  onStoreChange: (id: string) => void;
  onToggle: (item: ShoppingItem) => Promise<void>;
  onAssociate: (item: ShoppingItem, product: ProductPatch, baseVersion: number) => Promise<void>;
  onAlternative?: (item: ShoppingItem, barcode: string, remember: boolean) => Promise<void>;
  onAddUnknown: (patch: ItemPatch) => Promise<boolean | void>;
  onClose: () => void;
  onSignIn?: () => void;
}

type ScanDecision = { kind: 'open' | 'completed'; item: ShoppingItem } | { kind: 'missing' };
/** One scan changes at most one open matching row; completed rows remain no-ops. */
export function classifyShoppingScan(
  items: ShoppingItem[],
  barcode: string,
  storeId: string,
): ScanDecision {
  const matches = findBarcodeMatches(items, barcode, storeId);
  const pending = matches.filter((item) => !item.completed);
  if (pending.length > 1) return { kind: 'missing' };
  const open = pending[0];
  if (open) return { kind: 'open', item: open };
  return matches[0] ? { kind: 'completed', item: matches[0] } : { kind: 'missing' };
}

interface Resolution {
  barcode: string;
  format: BarcodeFormat;
  lookup: ProductLookup;
}
type Feedback = { title: string; message?: string; tone: 'success' | 'info' | 'warning' };

export function ShoppingMode(props: ShoppingModeProps) {
  const { items, stores, storeId, onStoreChange, onClose } = props;
  const latest = useRef(props);
  latest.current = props;
  const root = useRef<HTMLElement>(null);
  const alive = useRef(true);
  const processing = useRef(false);
  const actionId = useRef(0);
  const scannerActive = useRef(false);
  const [scanner, setScanner] = useState(false);
  scannerActive.current = scanner;
  const [completedOpen, setCompletedOpen] = useState(false);
  const [resolution, setResolution] = useState<Resolution | null>(null);
  const [selectedItemId, setSelectedItemId] = useState('');
  const [newName, setNewName] = useState('');
  const [rememberAlternative, setRememberAlternative] = useState(false);
  const [busy, setBusy] = useState(false);
  const [lookingUp, setLookingUp] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [online, setOnline] = useState(() => navigator.onLine);
  const filtered = useMemo(
    () => items.filter((item) => !item.deleted && matchesStore(item, storeId)),
    [items, storeId],
  );
  const open = filtered.filter((item) => !item.completed);
  const completed = filtered.filter((item) => item.completed);
  const progress = shoppingProgress(items, storeId);
  const selectedItem = open.find((item) => item.id === selectedItemId);
  const candidates = resolution?.lookup.product
    ? matchingCandidates(resolution.lookup.product, open, items)
    : [];

  useEffect(() => {
    alive.current = true;
    const previous = document.activeElement as HTMLElement | null;
    const unlockScroll = lockBodyScroll();
    root.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (scannerActive.current || !root.current?.contains(event.target as Node)) return;
      if (event.key === 'Escape') latest.current.onClose();
      if (event.key === 'Tab') {
        const fields = [
          ...root.current.querySelectorAll<HTMLElement>('button:not([disabled]), select, input'),
        ];
        if (event.shiftKey && document.activeElement === fields[0]) {
          event.preventDefault();
          fields.at(-1)?.focus();
        } else if (!event.shiftKey && document.activeElement === fields.at(-1)) {
          event.preventDefault();
          fields[0]?.focus();
        }
      }
    };
    document.addEventListener('keydown', keydown);
    const connectionChanged = () => setOnline(navigator.onLine);
    window.addEventListener('online', connectionChanged);
    window.addEventListener('offline', connectionChanged);
    return () => {
      alive.current = false;
      ++actionId.current;
      document.removeEventListener('keydown', keydown);
      window.removeEventListener('online', connectionChanged);
      window.removeEventListener('offline', connectionChanged);
      unlockScroll();
      previous?.focus();
    };
  }, []);

  useEffect(() => {
    if (!feedback || lookingUp || resolution) return;
    const timer = setTimeout(() => setFeedback(null), 2800);
    return () => clearTimeout(timer);
  }, [feedback, lookingUp, resolution]);

  const isCurrentAction = (action: number) => alive.current && actionId.current === action;

  async function toggle(item: ShoppingItem) {
    if (processing.current) return;
    const action = ++actionId.current;
    processing.current = true;
    setBusy(true);
    setError('');
    try {
      await latest.current.onToggle(item);
      if (isCurrentAction(action))
        setFeedback({
          title: item.completed ? `${item.name} wieder offen` : `${item.name} erledigt`,
          tone: item.completed ? 'info' : 'success',
        });
    } catch (cause) {
      if (isCurrentAction(action))
        setError(
          cause instanceof Error ? cause.message : 'Die Änderung konnte nicht gespeichert werden.',
        );
    } finally {
      if (actionId.current === action) {
        processing.current = false;
        if (alive.current) setBusy(false);
      }
    }
  }

  async function scan(raw: string, format: BarcodeFormat) {
    if (processing.current || !alive.current) return;
    const action = ++actionId.current;
    processing.current = true;
    setError('');
    try {
      const code = normalizeBarcode(raw, format);
      const current = latest.current;
      const decision = classifyShoppingScan(current.items, code.barcode, current.storeId);
      if (decision.kind === 'open') {
        await current.onToggle(decision.item);
        if (!isCurrentAction(action)) return;
        setFeedback({
          title: `${decision.item.name} erledigt`,
          message: 'Weiter zum nächsten Produkt.',
          tone: 'success',
        });
        try {
          navigator.vibrate?.(35);
        } catch {
          /* Optional feedback is not supported on every device. */
        }
      } else if (decision.kind === 'completed') {
        setFeedback({ title: 'Bereits erledigt', message: decision.item.name, tone: 'info' });
      } else {
        const knownAlternatives = current.items.filter(
          (item) =>
            !item.deleted &&
            !item.completed &&
            matchesStore(item, current.storeId) &&
            (learned(item.name, current.items)?.classification?.acceptedBarcodes ?? []).includes(
              code.barcode,
            ),
        );
        if (
          knownAlternatives.length === 1 &&
          current.onAlternative &&
          findBarcodeMatches(current.items, code.barcode, current.storeId).filter(
            (i) => !i.completed,
          ).length < 2
        ) {
          await current.onAlternative(knownAlternatives[0], code.barcode, false);
          if (isCurrentAction(action))
            setFeedback({
              title: `${knownAlternatives[0].name} erledigt`,
              message: 'Bestätigte Alternative',
              tone: 'success',
            });
          return;
        }
        if (
          !knownAlternatives.length &&
          current.items.some(
            (i) =>
              !i.deleted &&
              i.completed &&
              matchesStore(i, current.storeId) &&
              (learned(i.name, current.items)?.classification?.acceptedBarcodes ?? []).includes(
                code.barcode,
              ),
          )
        ) {
          if (isCurrentAction(action)) setFeedback({ title: 'Bereits erledigt', tone: 'info' });
          return;
        }
        setLookingUp(true);
        setFeedback({
          title: 'Produkt wird gesucht …',
          message: 'Die Kamera pausiert kurz.',
          tone: 'info',
        });
        const lookup = await lookupProduct(current.userId, code.displayCode, code.format);
        if (!isCurrentAction(action)) return;
        setResolution({ barcode: code.barcode, format: code.format, lookup });
        setNewName(lookup.product?.name ?? '');
        const proposed = lookup.product
          ? matchingCandidates(
              lookup.product,
              current.items.filter((item) => matchesStore(item, current.storeId)),
              current.items,
            )
          : [];
        setSelectedItemId(proposed.length === 1 ? proposed[0].item.id : '');
        setRememberAlternative(false);
        setFeedback({
          title: lookup.product?.name ?? 'Noch nicht zugeordnet',
          message: 'Nicht auf der Einkaufsliste',
          tone: 'warning',
        });
      }
    } catch (cause) {
      if (isCurrentAction(action)) {
        const message =
          cause instanceof Error ? cause.message : 'Der Barcode konnte nicht verarbeitet werden.';
        setError(message);
        setFeedback({ title: 'Scan nicht gespeichert', message, tone: 'warning' });
      }
    } finally {
      if (actionId.current === action) {
        processing.current = false;
        if (alive.current) {
          setLookingUp(false);
          setBusy(false);
        }
      }
    }
  }

  function continueScanning() {
    setResolution(null);
    setSelectedItemId('');
    setNewName('');
    setError('');
    setFeedback(null);
  }

  function closeScanner() {
    ++actionId.current;
    processing.current = false;
    setBusy(false);
    setLookingUp(false);
    setScanner(false);
    setResolution(null);
    setFeedback(null);
    setError('');
  }

  async function associate() {
    if (!resolution || !selectedItem || processing.current) return;
    const action = ++actionId.current;
    processing.current = true;
    setBusy(true);
    setError('');
    try {
      const currentProduct = latest.current.products.find(
        (product) => product.barcode === resolution.barcode,
      );
      const found =
        !currentProduct ||
        (resolution.lookup.product && currentProduct.version < resolution.lookup.product.version)
          ? resolution.lookup.product
          : currentProduct;
      if (found && latest.current.onAlternative) {
        await latest.current.onAlternative(selectedItem, resolution.barcode, rememberAlternative);
        if (isCurrentAction(action)) {
          setResolution(null);
          setSelectedItemId('');
          setFeedback({
            title: `${selectedItem.name} erledigt`,
            message: rememberAlternative ? 'Alternative gemerkt.' : 'Bestätigt.',
            tone: 'success',
          });
        }
        return;
      }
      await latest.current.onAssociate(
        selectedItem,
        {
          barcode: resolution.barcode,
          barcodeFormat: resolution.format,
          name: selectedItem.name,
          brand: found?.brand ?? '',
          packageSize: found?.packageSize ?? '',
          categoryId: selectedItem.categoryId,
          storeId: selectedItem.storeId,
        },
        found?.version ?? 0,
      );
      if (!isCurrentAction(action)) return;
      setResolution(null);
      setSelectedItemId('');
      setFeedback({
        title: `${selectedItem.name} erledigt`,
        message: 'Barcode-Zuordnung gespeichert.',
        tone: 'success',
      });
      try {
        navigator.vibrate?.(35);
      } catch {
        /* Optional. */
      }
    } catch (cause) {
      if (isCurrentAction(action))
        setError(
          cause instanceof Error
            ? cause.message
            : 'Die Zuordnung konnte nicht gespeichert werden. Deine Auswahl bleibt erhalten.',
        );
    } finally {
      if (actionId.current === action) {
        processing.current = false;
        if (alive.current) setBusy(false);
      }
    }
  }

  async function addMissing() {
    if (!resolution || !newName.trim() || processing.current) return;
    const action = ++actionId.current;
    processing.current = true;
    setBusy(true);
    setError('');
    try {
      const product = resolution.lookup.product;
      const added = await latest.current.onAddUnknown({
        name: newName.trim(),
        quantity: product?.packageSize ?? '1 ×',
        categoryId: product?.categoryId ?? null,
        storeId:
          latest.current.storeId === 'all'
            ? (product?.storeId ?? null)
            : latest.current.storeId === 'none'
              ? null
              : latest.current.storeId,
        barcode: resolution.barcode,
        productId: product?.id ?? null,
      });
      if (!isCurrentAction(action)) return;
      if (added === false) return;
      setResolution(null);
      setFeedback({
        title: 'Zur Einkaufsliste hinzugefügt',
        message: 'Zum Abhaken den Code bewusst erneut scannen.',
        tone: 'info',
      });
    } catch (cause) {
      if (isCurrentAction(action))
        setError(
          cause instanceof Error
            ? cause.message
            : 'Der Artikel wurde nicht hinzugefügt. Deine Eingaben bleiben erhalten.',
        );
    } finally {
      if (actionId.current === action) {
        processing.current = false;
        if (alive.current) setBusy(false);
      }
    }
  }

  return (
    <section
      className="shopping-mode"
      ref={root}
      role="dialog"
      aria-modal="true"
      aria-label="Einkaufsmodus"
    >
      <header className="shopping-mode-header">
        <div>
          <span>GEMEINSAM EINKAUFEN</span>
          <h1>Einkaufsmodus</h1>
        </div>
        <button
          className="shopping-mode-close"
          aria-label="Einkaufsmodus beenden"
          onClick={onClose}
        >
          <X size={24} />
        </button>
      </header>
      <div className="shopping-mode-content">
        <label className="shopping-store-label">
          Aktuelles Geschäft
          <select
            aria-label="Geschäft im Einkaufsmodus"
            value={storeId}
            onChange={(event) => onStoreChange(event.target.value)}
          >
            <option value="all">Alle Geschäfte</option>
            {stores.map((store) => (
              <option value={store.id} key={store.id}>
                {store.name}
              </option>
            ))}
            <option value="none">Ohne Geschäft</option>
          </select>
        </label>
        <div className="shopping-progress">
          <div>
            <strong>
              {progress.completed} von {progress.total} Artikeln erledigt
            </strong>
            <span>{progress.remaining} offen</span>
          </div>
          <progress
            aria-label="Einkaufsfortschritt"
            max={progress.total || 1}
            value={progress.completed}
          />
        </div>
        {!scanner && feedback && (
          <div className={`shopping-feedback ${feedback.tone}`} role="status">
            <Check size={22} />
            <div>
              <strong>{feedback.title}</strong>
              {feedback.message && <span>{feedback.message}</span>}
            </div>
          </div>
        )}
        {!scanner && error && (
          <p className="error-banner" role="alert">
            {error}
          </p>
        )}
        {open.length ? (
          <div className="shopping-items" aria-label="Offene Artikel im Einkaufsmodus">
            {open.map((item) => (
              <div className="shopping-item" key={item.id}>
                <button
                  className="shopping-check"
                  role="checkbox"
                  aria-checked="false"
                  aria-label={`${item.name} im Einkaufsmodus abhaken`}
                  disabled={busy}
                  onClick={() => void toggle(item)}
                />
                <div>
                  <strong>{item.name}</strong>
                  <span>
                    {item.quantity || '1 ×'}
                    {item.storeId && (
                      <small>{stores.find((store) => store.id === item.storeId)?.name}</small>
                    )}
                  </span>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="shopping-mode-empty">
            <div>
              <ShoppingCart size={32} />
            </div>
            <h2>{progress.total > 0 ? 'Keine offenen Artikel' : 'Keine Artikel'}</h2>
            <p>
              {progress.total > 0
                ? 'Alle Artikel dieses Geschäfts sind erledigt.'
                : 'Wähle ein anderes Geschäft oder scanne ein Produkt.'}
            </p>
          </div>
        )}
        {completed.length > 0 && (
          <div className="shopping-completed">
            <button
              className="shopping-completed-toggle"
              aria-expanded={completedOpen}
              onClick={() => setCompletedOpen(!completedOpen)}
            >
              {completedOpen ? <ChevronDown size={19} /> : <ChevronRight size={19} />} Erledigt (
              {completed.length})
            </button>
            {completedOpen &&
              completed.map((item) => (
                <div className="shopping-item completed" key={item.id}>
                  <button
                    className="shopping-check"
                    role="checkbox"
                    aria-checked="true"
                    aria-label={`${item.name} im Einkaufsmodus wieder aktivieren`}
                    disabled={busy}
                    onClick={() => void toggle(item)}
                  >
                    <Check size={24} />
                  </button>
                  <div>
                    <strong>{item.name}</strong>
                    <span>{item.quantity || '1 ×'}</span>
                  </div>
                </div>
              ))}
          </div>
        )}
      </div>
      <footer className="shopping-mode-footer">
        <button
          className="primary-button"
          disabled={busy}
          onClick={() => {
            setScanner(true);
            setFeedback(null);
            setError('');
          }}
        >
          <ScanLine size={24} /> Barcode scannen
        </button>
        <p>
          {online
            ? 'Bekannte Produkte scannen und direkt abhaken.'
            : 'Offline · Änderungen bleiben auf diesem Gerät gespeichert.'}
        </p>
      </footer>
      {scanner && (
        <Scanner
          continuous
          suspended={lookingUp || resolution !== null}
          onClose={closeScanner}
          onDetected={scan}
          feedback={feedback}
        >
          {(lookingUp || resolution) && (
            <div className="shopping-scan-resolution">
              {lookingUp ? (
                <p>Produktinformationen werden geprüft …</p>
              ) : (
                resolution && (
                  <>
                    <p className="shopping-code">Barcode {resolution.barcode}</p>
                    {resolution.lookup.message && (
                      <p className="shopping-resolution-message">{resolution.lookup.message}</p>
                    )}
                    {resolution.lookup.product && productSourceUrl(resolution.lookup.product) && (
                      <p className="shopping-resolution-message">
                        Quelle:{' '}
                        <a
                          href={productSourceUrl(resolution.lookup.product)!}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {PRODUCT_SOURCES[resolution.lookup.product.source].name}
                        </a>{' '}
                        · ODbL
                      </p>
                    )}
                    {resolution.lookup.requiresAuth && props.onSignIn && (
                      <button className="secondary-button full" onClick={props.onSignIn}>
                        Erneut anmelden
                      </button>
                    )}
                    {open.length > 0 && (
                      <>
                        {candidates.length > 0 && (
                          <p>
                            Mögliche Zuordnung: {candidates.map((c) => c.item.name).join(', ')}.
                            Bitte prüfen.
                          </p>
                        )}
                        <label className="field">
                          Mit einem vorhandenen Artikel verknüpfen
                          <select
                            aria-label="Vorhandener Artikel"
                            value={selectedItemId}
                            onChange={(event) => setSelectedItemId(event.target.value)}
                          >
                            <option value="">Artikel auswählen …</option>
                            {open.map((item) => (
                              <option key={item.id} value={item.id}>
                                {item.name}
                                {item.quantity ? ` · ${item.quantity}` : ''}
                              </option>
                            ))}
                          </select>
                        </label>
                        {resolution.lookup.product ? (
                          <label className="field">
                            <span>
                              <input
                                type="checkbox"
                                checked={rememberAlternative}
                                onChange={(e) => setRememberAlternative(e.target.checked)}
                              />{' '}
                              Diese Alternative für diesen Artikel merken
                            </span>
                          </label>
                        ) : (
                          <p className="shopping-resolution-message">
                            Nach deiner Bestätigung wird dieser unbekannte Barcode zugeordnet und
                            der Artikel abgehakt.
                          </p>
                        )}
                        <button
                          className="primary-button full"
                          disabled={!selectedItem || busy}
                          onClick={() => void associate()}
                        >
                          Zuordnen & abhaken
                        </button>
                        <div className="shopping-resolution-divider">oder hinzufügen</div>
                      </>
                    )}
                    <label className="field">
                      Produktname
                      <input
                        aria-label="Produktname im Einkaufsmodus"
                        name="shopping-product"
                        autoComplete="off"
                        value={newName}
                        onChange={(event) => setNewName(event.target.value)}
                        maxLength={160}
                        placeholder="Wie heißt das Produkt?"
                      />
                    </label>
                    <button
                      className="secondary-button full"
                      disabled={!newName.trim() || busy}
                      onClick={() => void addMissing()}
                    >
                      Zur Liste hinzufügen
                    </button>
                    {error && (
                      <p className="error-banner" role="alert">
                        {error}
                      </p>
                    )}
                    <button className="text-button full" disabled={busy} onClick={continueScanning}>
                      Ohne Änderung weiterscannen
                    </button>
                  </>
                )
              )}
            </div>
          )}
        </Scanner>
      )}
    </section>
  );
}

export default ShoppingMode;
