import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  ArrowDownUp,
  Check,
  ChevronDown,
  ChevronRight,
  Filter,
  GripVertical,
  History,
  Layers,
  ListTodo,
  Plus,
  Search,
  Settings as SettingsIcon,
  ShoppingCart,
  Trash2,
  Users,
  X,
  Pencil,
  Camera,
} from 'lucide-react';
import type { AuthUser } from '../server/env';
import type { CatalogEntry, ItemPatch, ShoppingItem } from '../shared/model';
import { classifyDraft, inferCategory, smartSuggestions, suggestedMode } from '../shared/matching';
import { api, ApiError } from './api';
import { takeRegistrationLink } from './entryLinks';
import { SharedAccess, takeAccessLink } from './SharedAccess';
import { sharedAccessUrl, type AuthMode } from '../shared/access';
import { ACCESS_LINK_STORAGE_KEY, readAccessLink, writeAccessLink } from './accessStorage';
import {
  clearQuarantine,
  dismissProductConflict,
  localSuggestions,
  readState,
  visibleItems,
  visibleCategories,
  visibleProducts,
} from './offline';
import { useShopping, type SyncStatus } from './useShopping';
import { Settings } from './Settings';
import { ProductPanel } from './ProductPanel';
import { ListProgress } from './ListProgress';
import { CategoryOrder, SortableCategory } from './CategoryOrder';
import { sortItemsByCategory } from '../shared/categoryOrder';
import { DuplicateChoice } from './DuplicateChoice';
import { findDuplicates, itemBarcode, matchesStore } from '../shared/shopping';
import { lockBodyScroll } from './bodyScroll';
import './shopping-features.css';
import {
  normalizeBarcode,
  type BarcodeFormat,
  type Product,
  type ProductPatch,
} from '../shared/product';

const Scanner = lazy(() => import('./Scanner'));
const ShoppingMode = lazy(() =>
  import('./ShoppingMode').then((module) => ({ default: module.ShoppingMode })),
);
const PasskeyAuth = lazy(() => import('./Auth').then((module) => ({ default: module.Auth })));

const ICONS = ['🥕', '🥖', '🥛', '🥩', '🥤', '🧊', '🧺', '🍪', '🧴', '🏠', '🛍️'];
const STATUS: Record<SyncStatus, string> = {
  synced: 'Alles synchronisiert',
  offline: 'Offline · auf diesem Gerät gespeichert',
  pending: 'Änderungen ausstehend',
  syncing: 'Wird synchronisiert',
  error: 'Synchronisierung fehlgeschlagen',
  auth: 'Bitte erneut anmelden',
};
function rememberedUser(): AuthUser | null {
  try {
    return JSON.parse(localStorage.getItem('last-user') ?? 'null') as AuthUser | null;
  } catch {
    return null;
  }
}
export function App() {
  const [accessToken, setAccessToken] = useState(takeAccessLink);
  const [sharedAccessLink, setSharedAccessLink] = useState(readAccessLink);
  const rememberSharedAccessLink = useCallback((value: string | null) => {
    const checked = value === null ? null : sharedAccessUrl(value, location.origin);
    writeAccessLink(checked);
    setSharedAccessLink(checked);
  }, []);
  const rejectSharedAccessLink = useCallback((value: string) => {
    const stored = readAccessLink();
    if (stored && stored !== value) {
      setSharedAccessLink(stored);
      return;
    }
    if (stored === value) writeAccessLink(null);
    setSharedAccessLink((current) => (current === value ? null : current));
  }, []);
  const rejectAccessToken = useCallback(
    (token: string) => {
      rejectSharedAccessLink(`${location.origin}/#access=${token}`);
    },
    [rejectSharedAccessLink],
  );
  const [link] = useState(takeRegistrationLink);
  const [mode, setMode] = useState<AuthMode>(
    () =>
      rememberedUser()?.authMode ??
      (localStorage.getItem('auth-mode') === 'passkey' ? 'passkey' : 'shared-link'),
  );
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [update, setUpdate] = useState<ServiceWorkerRegistration | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const sharedToken = sharedAccessLink
    ? new URLSearchParams(new URL(sharedAccessLink).hash.slice(1)).get('access')
    : null;
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === ACCESS_LINK_STORAGE_KEY || event.key === null)
        setSharedAccessLink(readAccessLink());
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, []);
  useEffect(() => {
    const viewport = window.visualViewport;
    const updateViewport = () => {
      document.documentElement.style.setProperty(
        '--app-viewport-height',
        `${viewport?.height ?? window.innerHeight}px`,
      );
      document.documentElement.style.setProperty(
        '--app-viewport-top',
        `${viewport?.offsetTop ?? 0}px`,
      );
    };
    updateViewport();
    viewport?.addEventListener('resize', updateViewport);
    viewport?.addEventListener('scroll', updateViewport);
    window.addEventListener('resize', updateViewport);
    return () => {
      viewport?.removeEventListener('resize', updateViewport);
      viewport?.removeEventListener('scroll', updateViewport);
      window.removeEventListener('resize', updateViewport);
    };
  }, []);
  useEffect(() => {
    const theme = localStorage.getItem('theme');
    if (theme) document.documentElement.dataset.theme = theme;
    let active = true;
    void Promise.allSettled([
      api<{ mode: AuthMode }>('/api/access'),
      api<{ user: AuthUser }>('/api/me'),
    ])
      .then(([access, me]) => {
        if (!active) return;
        const cached = rememberedUser();
        const currentMode: AuthMode =
          access.status === 'fulfilled'
            ? access.value.mode
            : me.status === 'fulfilled'
              ? (me.value.user.authMode ?? 'passkey')
              : (cached?.authMode ??
                (localStorage.getItem('auth-mode') === 'passkey' ? 'passkey' : 'shared-link'));
        setMode(currentMode);
        if (
          currentMode !== 'shared-link' &&
          (access.status === 'fulfilled' || me.status === 'fulfilled')
        )
          rememberSharedAccessLink(null);
        localStorage.setItem('auth-mode', currentMode);
        const hasEntry = Boolean(accessToken || (currentMode === 'passkey' && link));
        if (me.status === 'fulfilled' && !hasEntry) {
          const value = { ...me.value.user, authMode: me.value.user.authMode ?? currentMode };
          setUser(value);
          localStorage.setItem('last-user', JSON.stringify(value));
        } else if (!hasEntry && cached && (cached.authMode ?? 'passkey') === currentMode) {
          setUser(cached);
          if (me.status === 'rejected' && me.reason instanceof ApiError && me.reason.status === 401)
            setLoginOpen(true);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    const handler = (event: Event) =>
      setUpdate((event as CustomEvent<ServiceWorkerRegistration>).detail);
    window.addEventListener('app-update', handler);
    const enterLink = () => {
      const params = new URLSearchParams(location.hash.slice(1));
      if (['access', 'setup', 'invite', 'recovery'].some((key) => params.has(key)))
        location.reload();
    };
    window.addEventListener('hashchange', enterLink);
    return () => {
      active = false;
      window.removeEventListener('app-update', handler);
      window.removeEventListener('hashchange', enterLink);
    };
  }, []);
  function login(value: AuthUser, token?: string) {
    if ((value.authMode ?? mode) !== 'shared-link') rememberSharedAccessLink(null);
    else if (token) rememberSharedAccessLink(`${location.origin}/#access=${token}`);
    setUser(value);
    setLoginOpen(false);
    setAccessToken(null);
    setMode(value.authMode ?? mode);
    localStorage.setItem('last-user', JSON.stringify(value));
    window.dispatchEvent(new Event('shopping-authenticated'));
  }
  async function logout() {
    rememberSharedAccessLink(null);
    await api('/api/auth/logout', {});
    localStorage.removeItem('last-user');
    setUser(null);
    setAccessToken(null);
  }
  if (loading)
    return (
      <div className="loading-page">
        <ShoppingCart size={38} />
        <p>Deine Einkaufsliste wird geöffnet …</p>
      </div>
    );
  return (
    <>
      {user ? (
        <Shopping
          key={user.id}
          user={user}
          onUserChange={login}
          onLogout={logout}
          onSignIn={() => setLoginOpen(true)}
          sharedAccessLink={sharedAccessLink}
          onSharedAccessLink={rememberSharedAccessLink}
          onRejectedAccessLink={rejectSharedAccessLink}
        />
      ) : mode === 'shared-link' ? (
        <SharedAccess
          token={accessToken ?? sharedToken}
          onLogin={login}
          onRejectedToken={rejectAccessToken}
        />
      ) : (
        <Suspense fallback={<div className="loading-page">Anmeldung wird geladen …</div>}>
          <PasskeyAuth link={link} onLogin={login} />
        </Suspense>
      )}
      {loginOpen && (
        <Sheet
          title={mode === 'shared-link' ? 'Zugang öffnen' : 'Erneut anmelden'}
          onClose={() => setLoginOpen(false)}
        >
          {mode === 'shared-link' ? (
            <SharedAccess
              compact
              token={sharedToken}
              onLogin={login}
              onRejectedToken={rejectAccessToken}
            />
          ) : (
            <Suspense fallback={<p>Anmeldung wird geladen …</p>}>
              <PasskeyAuth compact link={null} onLogin={login} />
            </Suspense>
          )}
        </Sheet>
      )}
      {update && (
        <div className="update-banner">
          <span>Eine neue Version ist bereit.</span>
          <button
            onClick={() => {
              navigator.serviceWorker.addEventListener(
                'controllerchange',
                () => location.reload(),
                { once: true },
              );
              update.waiting?.postMessage('ACTIVATE_UPDATE');
            }}
          >
            Aktualisieren
          </button>
          <button
            className="icon-button"
            aria-label="Update später installieren"
            onClick={() => setUpdate(null)}
          >
            <X size={16} />
          </button>
        </div>
      )}
    </>
  );
}

function Sheet({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const unlockScroll = lockBodyScroll();
    const focusable = () =>
      [
        ...(ref.current?.querySelectorAll<HTMLElement>(
          'button, input, select, textarea, a[href], [tabindex="0"]',
        ) ?? []),
      ].filter((el) => !el.hasAttribute('disabled'));
    (
      ref.current?.querySelector<HTMLElement>('input:not([type="hidden"]), select, textarea') ??
      focusable()[0]
    )?.focus();
    const handler = (e: KeyboardEvent) => {
      if ([...document.querySelectorAll('[role="dialog"]')].at(-1) !== ref.current) return;
      if (e.key === 'Escape') closeRef.current();
      if (e.key === 'Tab') {
        const fields = focusable();
        const first = fields[0];
        const last = fields.at(-1);
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener('keydown', handler);
    return () => {
      unlockScroll();
      document.removeEventListener('keydown', handler);
      previous?.focus();
    };
  }, []);
  return (
    <div
      className="sheet-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section className="sheet" ref={ref} role="dialog" aria-modal="true" aria-label={title}>
        <div className="sheet-handle" />
        <div className="sheet-title">
          <h2>{title}</h2>
          <button className="icon-button" aria-label="Schließen" onClick={onClose}>
            <X size={22} />
          </button>
        </div>
        {children}
      </section>
    </div>
  );
}

function Shopping({
  user,
  onUserChange,
  onLogout,
  onSignIn,
  sharedAccessLink,
  onSharedAccessLink,
  onRejectedAccessLink,
}: {
  user: AuthUser;
  onUserChange: (user: AuthUser) => void;
  onLogout: () => Promise<void>;
  onSignIn: () => void;
  sharedAccessLink: string | null;
  onSharedAccessLink: (value: string | null) => void;
  onRejectedAccessLink: (value: string) => void;
}) {
  const {
    state,
    status,
    error,
    mutate,
    sync,
    refresh,
    saveProduct,
    resolveDuplicate,
    resolveItemConflict,
    deleteItems,
    deleteCompleted,
    undoCompleted,
    clearHistory,
    resetSuggestions,
    associateBarcode,
    reorderCategories,
  } = useShopping(user.id);
  const items = useMemo(() => visibleItems(state), [state]);
  const categories = useMemo(() => visibleCategories(state), [state]);
  const suggestions = useMemo(() => localSuggestions(state), [state]);
  const products = useMemo(() => visibleProducts(state), [state]);
  const reviewableDuplicates = state.duplicateConflicts.filter(
    (conflict) =>
      !state.queue.some((operation) => operation.resolvesDuplicate === conflict.operationId),
  );
  const [tab, setTab] = useState('Liste');
  const [store, setStore] = useState('all');
  const defaultStoreId = store === 'all' || store === 'none' ? null : store;
  const [search, setSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [quickName, setQuickName] = useState('');
  const [quickDraft, setQuickDraft] = useState<ItemPatch | null>(null);
  const [editor, setEditor] = useState<ShoppingItem | null>(null);
  const [completedOpen, setCompletedOpen] = useState(false);
  const [clearConfirm, setClearConfirm] = useState(false);
  const [sortMode, setSortMode] = useState(false);
  const [notice, setNotice] = useState('');
  const [undo, setUndo] = useState<(() => Promise<void>) | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [shoppingMode, setShoppingMode] = useState(false);
  const [historyConfirm, setHistoryConfirm] = useState<string[] | null>(null);
  const [duplicate, setDuplicate] = useState<{
    draft: ItemPatch;
    matches: ShoppingItem[];
    operationId?: string;
    resolve?: (keep: boolean) => void;
  } | null>(null);
  const duplicateRef = useRef(duplicate);
  duplicateRef.current = duplicate;
  useEffect(() => () => duplicateRef.current?.resolve?.(false), []);
  const [scanned, setScanned] = useState<{
    raw: string;
    format?: BarcodeFormat;
    product?: Product;
    draft?: ProductPatch;
    conflictId?: string;
  } | null>(null);
  const quickRef = useRef<HTMLInputElement>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => {
      setNotice('');
      setUndo(null);
    }, 7000);
    return () => clearTimeout(t);
  }, [notice]);
  function notify(message: string) {
    setNotice(message);
    setUndo(null);
  }
  const matches = (item: ShoppingItem) =>
    (store === 'all' || item.storeId === store || (store === 'none' && !item.storeId)) &&
    item.name.toLocaleLowerCase('de').includes(search.toLocaleLowerCase('de'));
  const open = items.filter((item) => !item.deleted && !item.completed && matches(item));
  const completed = items.filter((item) => !item.deleted && item.completed && matches(item));
  const totalOpen = items.filter((item) => !item.deleted && !item.completed).length;
  const history = items
    .filter((item) => item.deleted && !item.historyHidden)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const completedForStore = items.filter(
    (item) => !item.deleted && item.completed && matchesStore(item, store),
  );
  const groups = [...categories, { id: '', name: 'Ohne Kategorie', sortOrder: 999, icon: '🛍️' }]
    .map((category, index) => ({
      ...category,
      icon: category.icon || ICONS[index % ICONS.length],
      items: open.filter((item) => (item.categoryId ?? '') === category.id),
    }))
    .filter((group) => group.items.length);
  const run = (action: () => Promise<unknown>) => {
    void action().catch((err: unknown) =>
      notify(err instanceof Error ? err.message : 'Die Änderung konnte nicht gespeichert werden.'),
    );
  };
  function closeDuplicate(keep = false) {
    const pending = duplicateRef.current;
    duplicateRef.current = null;
    setDuplicate(null);
    pending?.resolve?.(keep);
  }
  function confirmDuplicate(draft: ItemPatch, matches: ShoppingItem[]) {
    if (duplicateRef.current) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const pending = { draft, matches, resolve };
      duplicateRef.current = pending;
      setDuplicate(pending);
    });
  }
  function prepareItem(patch: ItemPatch): ItemPatch {
    const selected = patch.storeId !== undefined ? patch.storeId : defaultStoreId;
    const validStore = state.stores.some((s) => s.id === selected) ? selected : null;
    return {
      name: patch.name?.trim(),
      quantity: patch.quantity ?? '',
      categoryId:
        patch.categoryId !== undefined
          ? patch.categoryId
          : inferCategory(patch.name ?? '', categories, items, products),
      classification: classifyDraft(patch, items),
      completed: false,
      sortOrder: Math.max(0, ...items.map((i) => i.sortOrder)) + 1024,
      storeId: validStore,
      productId: patch.productId ?? null,
      barcode: patch.barcode ?? null,
    };
  }
  async function createItem(patch: ItemPatch, product?: ProductPatch, productVersion = 0) {
    const prepared = prepareItem(patch);
    const current = visibleItems(await readState(user.id));
    const duplicates = findDuplicates(current, prepared);
    const allowDuplicate = duplicates.length > 0;
    if (allowDuplicate && !(await confirmDuplicate(prepared, duplicates))) return false;
    if (product) {
      await saveProduct(product, productVersion, prepared, { allowDuplicate });
    } else {
      await mutate(crypto.randomUUID(), 'create', prepared, undefined, { allowDuplicate });
    }
    return true;
  }
  async function add(patch: ItemPatch) {
    if (patch.barcode) {
      const barcode = normalizeBarcode(patch.barcode).barcode;
      const local = await readState(user.id);
      const known =
        visibleProducts(local).find((product) => product.barcode === barcode) ??
        local.productCache.find((entry) => entry.barcode === barcode)?.result.product;
      return createItem(
        { ...patch, barcode, productId: `gtin:${barcode}` },
        {
          barcode,
          barcodeFormat: known?.barcodeFormat ?? 'GTIN_14',
          name: patch.name ?? known?.name ?? '',
          brand: known?.brand ?? '',
          packageSize: known?.packageSize ?? '',
          categoryId:
            patch.categoryId !== undefined ? patch.categoryId : (known?.categoryId ?? null),
          storeId: patch.storeId !== undefined ? patch.storeId : (known?.storeId ?? null),
        },
        known?.version ?? 0,
      );
    }
    return createItem(patch);
  }
  async function quickAdd(e: FormEvent) {
    e.preventDefault();
    if (!quickName.trim()) return;
    if (!(await add({ ...quickDraft, name: quickName }))) return;
    setQuickName('');
    setQuickDraft(null);
    quickRef.current?.focus();
  }
  async function toggle(item: ShoppingItem) {
    const operationId = await mutate(item.id, 'patch', { completed: !item.completed });
    setNotice(item.completed ? `${item.name} ist wieder auf der Liste.` : `${item.name} erledigt.`);
    setUndo(() => async () => {
      await mutate(item.id, 'patch', { completed: item.completed }, item.version + 1, {
        undoOf: operationId,
      });
    });
  }
  async function remove(item: ShoppingItem) {
    const deletion = await deleteItems([item.id]);
    setEditor(null);
    setNotice(`${item.name} wurde entfernt.`);
    setUndo(() => async () => {
      await undoCompleted(deletion);
    });
  }
  async function reorder(event: DragEndEvent) {
    if (!event.over || event.over.id === event.active.id) return;
    const active = open.find((item) => item.id === event.active.id);
    const over = open.find((item) => item.id === event.over!.id);
    if (!active || !over || active.categoryId !== over.categoryId) return;
    const categoryItems = open.filter((item) => item.categoryId === active.categoryId);
    const from = categoryItems.findIndex((i) => i.id === active.id);
    const to = categoryItems.findIndex((i) => i.id === over.id);
    if (from < 0 || to < 0) return;
    const ordered = [...categoryItems];
    const [moving] = ordered.splice(from, 1);
    ordered.splice(to, 0, moving);
    const before = ordered[to - 1]?.sortOrder;
    const after = ordered[to + 1]?.sortOrder;
    const order =
      before === undefined
        ? (after ?? 1024) - 1024
        : after === undefined
          ? before + 1024
          : (before + after) / 2;
    if (before !== undefined && after !== undefined && Math.abs(after - before) < 0.000001) {
      for (let index = 0; index < ordered.length; index++)
        await mutate(ordered[index].id, 'patch', { sortOrder: index * 1024 });
    } else await mutate(moving.id, 'patch', { sortOrder: order });
    setNotice('Reihenfolge geändert.');
    const previous = categoryItems.map((entry) => ({ id: entry.id, sortOrder: entry.sortOrder }));
    setUndo(() => async () => {
      for (const entry of previous) await mutate(entry.id, 'patch', { sortOrder: entry.sortOrder });
    });
  }
  return (
    <div className="app-shell">
      <aside className="desktop-rail">
        <div className="rail-brand">
          <ShoppingCart size={26} />
          <span>Einkaufsliste</span>
        </div>
        <div className="rail-nav">
          {[
            { name: 'Liste', Icon: ListTodo },
            { name: 'Kategorien', Icon: Layers },
            { name: 'Verlauf', Icon: History },
            { name: 'Einstellungen', Icon: SettingsIcon },
          ].map(({ name, Icon }) => (
            <button
              key={name}
              className={tab === name ? 'active' : ''}
              onClick={() => setTab(name)}
            >
              <Icon size={21} />
              {name}
              {name === 'Liste' && <span>{totalOpen}</span>}
            </button>
          ))}
        </div>
        <div className="rail-footer">
          <div className="avatar">{user.name.slice(0, 1).toUpperCase()}</div>
          <div>
            <strong>{user.name}</strong>
            <small>
              {user.authMode === 'shared-link'
                ? 'Gemeinsamer Zugang'
                : user.role === 'admin'
                  ? 'Administrator'
                  : 'Mitglied'}
            </small>
          </div>
        </div>
      </aside>
      <div className={`app-main${tab === 'Liste' ? ' list-view' : ''}`}>
        <header className="app-header">
          <div>
            <h1>{tab === 'Liste' ? 'Einkaufsliste' : tab}</h1>
          </div>
          <button
            className="members-button"
            aria-label="Mitglieder verwalten"
            onClick={() => setTab('Einstellungen')}
          >
            <Users size={23} />
          </button>
        </header>
        <div className={tab === 'Liste' ? 'list-meta' : 'page-sync'}>
          {tab === 'Liste' && <span className="open-count">{totalOpen} Artikel offen</span>}
          <div className={`sync-indicator ${status}`} role="status">
            <span className="status-dot" />
            {STATUS[status]}
            {(status === 'error' || status === 'auth') && (
              <button onClick={status === 'auth' ? onSignIn : () => void sync()}>
                {status === 'auth' ? 'Anmelden' : 'Erneut versuchen'}
              </button>
            )}
          </div>
          {tab === 'Liste' && (
            <button
              className="shopping-mode-shortcut"
              disabled={!state.generation}
              onClick={() => setShoppingMode(true)}
            >
              <ShoppingCart size={15} /> Einkaufsmodus
            </button>
          )}
        </div>
        {status === 'error' && error && (
          <p className="error-banner">
            {error} Deine Änderungen bleiben auf diesem Gerät gespeichert.
          </p>
        )}
        {state.quarantined.length > 0 && (
          <div className="warning-banner">
            <strong>Gespeicherte Änderungen prüfen</strong>
            <p>
              {state.quarantined.length} frühere Änderungen wurden gesichert. Sie werden nicht
              automatisch auf die aktuelle Liste angewendet.
            </p>
            <button
              className="secondary-button"
              onClick={() => downloadJson(state.quarantined, 'gesicherte-offline-aenderungen.json')}
            >
              Änderungen exportieren
            </button>
            <button
              className="text-button"
              onClick={() =>
                run(async () => {
                  await clearQuarantine(user.id);
                  await refresh();
                })
              }
            >
              Nach Prüfung verwerfen
            </button>
          </div>
        )}
        {state.duplicateConflicts.length > 0 && (
          <div className="warning-banner">
            <strong>Ein Artikel ist bereits vorhanden.</strong>
            <p>
              {state.duplicateConflicts.length} Einträge müssen geprüft werden. Die Entwürfe bleiben
              gespeichert.
            </p>
            <button
              className="secondary-button"
              disabled={!reviewableDuplicates.length}
              onClick={() => {
                const conflict = reviewableDuplicates[0];
                if (!conflict) return;
                const existing = items.find(
                  (item) => item.id === conflict.existingItem.id && !item.deleted,
                );
                setDuplicate({
                  draft: conflict.operation.patch ?? {},
                  matches: existing ? [existing] : [],
                  operationId: conflict.operationId,
                });
              }}
            >
              {reviewableDuplicates.length
                ? 'Doppelten Eintrag prüfen'
                : 'Mengenänderung wird geprüft'}
            </button>
          </div>
        )}
        {state.itemConflicts.map((conflict) => {
          const current = items.find((item) => item.id === conflict.operation.itemId);
          const draft = conflict.operation.patch ?? {};
          return (
            <div className="warning-banner" role="status" key={conflict.operationId}>
              <strong>Ein Artikel wurde inzwischen geändert.</strong>
              <p>
                {conflict.operation.duplicateDraft?.name ??
                  draft.name ??
                  current?.name ??
                  conflict.existingItem?.name ??
                  'Artikel'}
                : Dein Entwurf bleibt gespeichert.
              </p>
              {draft.quantity !== undefined && (
                <p>Gewünschte Menge: {draft.quantity || 'ohne Angabe'}</p>
              )}
              {draft.barcode && <p>Gewünschter Barcode: {draft.barcode}</p>}
              {draft.classification && (
                <>
                  <p>
                    Gewünschte Produktzuordnung:{' '}
                    {draft.classification.mode === 'general'
                      ? 'Beliebiges passendes Produkt'
                      : 'Nur dieses Produkt'}
                    . Gemerkte Alternativen:{' '}
                    {draft.classification.acceptedBarcodes.join(', ') || 'keine'}.
                  </p>
                  <p>
                    Aktuelle Alternativen:{' '}
                    {current?.classification?.acceptedBarcodes?.join(', ') || 'keine'}.
                  </p>
                </>
              )}
              {draft.categoryId !== undefined && (
                <p>
                  Gewünschte Kategorie:{' '}
                  {categories.find((c) => c.id === draft.categoryId)?.name ?? 'Ohne Kategorie'}.
                  Aktuell:{' '}
                  {categories.find((c) => c.id === current?.categoryId)?.name ?? 'Ohne Kategorie'}.
                </p>
              )}
              <p>
                {current && !current.deleted
                  ? `Aktuelle Menge: ${current.quantity || 'ohne Angabe'}`
                  : 'Der Artikel wurde entfernt. Dein Entwurf ist weiterhin gespeichert.'}
              </p>
              {current && !current.deleted && (
                <button
                  className="secondary-button"
                  onClick={() => run(() => resolveItemConflict(conflict.operationId, 'retry'))}
                >
                  Entwurf erneut anwenden
                </button>
              )}
              {(!current || current.deleted) && conflict.operation.duplicateDraft && (
                <button
                  className="secondary-button"
                  onClick={() =>
                    run(async () => {
                      if (
                        await add({
                          ...conflict.operation.duplicateDraft,
                          quantity: draft.quantity ?? conflict.operation.duplicateDraft?.quantity,
                        })
                      ) {
                        await resolveItemConflict(conflict.operationId, 'discard');
                        if (conflict.operation.resolvesDuplicate)
                          await resolveDuplicate(conflict.operation.resolvesDuplicate, 'discard');
                      }
                    })
                  }
                >
                  Als neuen Artikel hinzufügen
                </button>
              )}
              <button
                className="text-button"
                onClick={() => run(() => resolveItemConflict(conflict.operationId, 'discard'))}
              >
                Aktuellen Stand behalten
              </button>
            </div>
          );
        })}
        {state.productConflicts.map((conflict) => (
          <div className="warning-banner" role="status" key={conflict.operationId}>
            <strong>Eine Produktzuordnung wurde inzwischen geändert.</strong>
            <p>{conflict.message} Dein Entwurf bleibt erhalten.</p>
            <button
              className="secondary-button"
              onClick={() =>
                setScanned({
                  raw: conflict.barcode,
                  format: 'GTIN_14',
                  product: products.find((p) => p.barcode === conflict.barcode) ?? conflict.current,
                  draft: conflict.operation.product,
                  conflictId: conflict.operationId,
                })
              }
            >
              Zuordnung prüfen
            </button>
            <button
              className="text-button"
              onClick={() =>
                run(async () => {
                  await dismissProductConflict(user.id, conflict.operationId);
                  await refresh();
                })
              }
            >
              Aktuelle Zuordnung behalten
            </button>
          </div>
        ))}
        {tab === 'Liste' && (
          <>
            <div className="list-actions">
              <ListProgress items={items} store={store} />
            </div>
            <div className="toolbar">
              <div className="store-filters" aria-label="Nach Geschäft filtern">
                <button
                  className={store === 'all' ? 'selected' : ''}
                  onClick={() => setStore('all')}
                >
                  Alle
                </button>
                {state.stores.map((s) => (
                  <button
                    key={s.id}
                    className={store === s.id ? 'selected' : ''}
                    onClick={() => setStore(s.id)}
                  >
                    {s.name}
                  </button>
                ))}
                <button
                  className={store === 'none' ? 'selected' : ''}
                  onClick={() => setStore('none')}
                >
                  Ohne Geschäft
                </button>
              </div>
              <button
                className={`icon-button ${searchOpen ? 'active' : ''}`}
                aria-label="Artikel suchen"
                onClick={() => setSearchOpen(!searchOpen)}
              >
                <Search size={20} />
              </button>
              <button
                className={`icon-button ${sortMode ? 'active' : ''}`}
                aria-label="Sortierung ändern"
                aria-pressed={sortMode}
                title="Artikel innerhalb ihrer Kategorie sortieren"
                onClick={() => setSortMode(!sortMode)}
              >
                <ArrowDownUp size={20} />
              </button>
            </div>
            {searchOpen && (
              <label className="search-field">
                <Search size={18} />
                <input
                  aria-label="Artikel suchen"
                  type="search"
                  autoComplete="off"
                  placeholder="In deiner Liste suchen"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  autoFocus
                />
                <button
                  className="icon-button"
                  aria-label="Suche leeren"
                  onClick={() => setSearch('')}
                >
                  <X size={16} />
                </button>
              </label>
            )}
            <form
              className="quick-add"
              autoComplete="off"
              onSubmit={(event) => run(() => quickAdd(event))}
            >
              <Search size={22} />
              <input
                ref={quickRef}
                type="search"
                enterKeyHint="done"
                name="shopping-item"
                autoComplete="off"
                aria-label="Artikel schnell hinzufügen"
                placeholder="Was brauchen wir?"
                maxLength={120}
                value={quickName}
                onChange={(e) => {
                  setQuickName(e.target.value);
                  setQuickDraft(null);
                }}
              />
              <button
                aria-label="Artikel hinzufügen"
                disabled={!quickName.trim() || !state.generation}
              >
                <Plus size={20} />
              </button>
              <button
                type="button"
                className="scan-button"
                aria-label="Barcode scannen"
                disabled={!state.generation}
                onClick={() => setScannerOpen(true)}
              >
                <Camera size={22} />
              </button>
            </form>
            {quickName.trim().length > 1 && (
              <div className="quick-suggestions">
                {smartSuggestions(quickName, suggestions, items, products, categories, store).map(
                  (s) => (
                    <button
                      key={s.id}
                      onClick={() =>
                        run(async () => {
                          setQuickName(s.name);
                          setQuickDraft({ ...s });
                          quickRef.current?.focus();
                        })
                      }
                    >
                      {s.name}
                    </button>
                  ),
                )}
              </div>
            )}
            {quickName.trim() && (
              <div className="quick-details" aria-label="Artikeldetails vor dem Hinzufügen">
                <label className="field">
                  Kategorie
                  <select
                    value={
                      quickDraft?.categoryId !== undefined
                        ? (quickDraft.categoryId ?? '')
                        : (inferCategory(quickName, categories, items, products) ?? '')
                    }
                    onChange={(e) =>
                      setQuickDraft({
                        ...quickDraft,
                        categoryId: e.target.value || null,
                        classification: {
                          ...classifyDraft({ name: quickName }, items),
                          categoryConfirmed: true,
                          confirmed: true,
                        },
                      })
                    }
                  >
                    <option value="">Ohne Kategorie</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  Menge
                  <input
                    aria-label="Menge beim schnellen Hinzufügen"
                    name="shopping-quantity"
                    autoComplete="off"
                    value={quickDraft?.quantity ?? ''}
                    onChange={(e) => setQuickDraft({ ...quickDraft, quantity: e.target.value })}
                  />
                </label>
                <label className="field">
                  Geschäft
                  <select
                    value={
                      (quickDraft?.storeId !== undefined ? quickDraft.storeId : defaultStoreId) ??
                      ''
                    }
                    onChange={(e) =>
                      setQuickDraft({ ...quickDraft, storeId: e.target.value || null })
                    }
                  >
                    <option value="">Ohne Geschäft</option>
                    {state.stores.map((s) => (
                      <option value={s.id} key={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
            <div className="list-heading">
              <span>OFFENE ARTIKEL</span>
              <span>
                {open.length} {open.length === 1 ? 'Artikel' : 'Artikel'}
              </span>
            </div>
            {!open.length && (
              <div className="empty-state">
                <div>
                  <ShoppingCart size={32} />
                </div>
                <h2>
                  {search || store !== 'all' ? 'Keine passenden Artikel' : 'Keine offenen Artikel'}
                </h2>
                <p>
                  {search || store !== 'all'
                    ? 'Wähle einen anderen Filter oder füge einen Artikel hinzu.'
                    : 'Füge einen Artikel hinzu.'}
                </p>
              </div>
            )}
            <CategoryOrder
              categories={categories}
              onMove={(active, over) => run(() => reorderCategories(active, over))}
            >
              {groups.map((group) => (
                <SortableCategory category={group} className="category-card" key={group.id}>
                  {(handle) => (
                    <>
                      <div className="category-header">
                        {handle}
                        <span className="category-emoji">{group.icon}</span>
                        <h2>{group.name}</h2>
                        <span className="count-badge">{group.items.length}</span>
                      </div>
                      <DndContext
                        sensors={sensors}
                        collisionDetection={closestCenter}
                        onDragEnd={(event) => run(() => reorder(event))}
                      >
                        <SortableContext
                          items={group.items.map((item) => item.id)}
                          strategy={verticalListSortingStrategy}
                        >
                          {group.items.map((item) => (
                            <ItemRow
                              key={item.id}
                              item={item}
                              storeName={state.stores.find((s) => s.id === item.storeId)?.name}
                              sorting={sortMode}
                              onToggle={() => run(() => toggle(item))}
                              onEdit={() => setEditor(item)}
                            />
                          ))}
                        </SortableContext>
                      </DndContext>
                    </>
                  )}
                </SortableCategory>
              ))}
            </CategoryOrder>
            <section className="completed-section">
              <div className="completed-header">
                <button
                  className="completed-toggle"
                  aria-expanded={completedOpen}
                  onClick={() => setCompletedOpen(!completedOpen)}
                >
                  {completedOpen ? <ChevronDown size={18} /> : <ChevronRight size={18} />}Erledigt{' '}
                  <span className="count-badge">{completedForStore.length}</span>
                </button>
                {completedForStore.length > 0 && (
                  <button className="completed-clear" onClick={() => setClearConfirm(true)}>
                    Erledigte löschen
                  </button>
                )}
              </div>
              {completedOpen &&
                completed.map((item) => (
                  <ItemRow
                    key={item.id}
                    item={item}
                    onToggle={() => run(() => toggle(item))}
                    onEdit={() => setEditor(item)}
                  />
                ))}
            </section>
          </>
        )}
        {tab === 'Kategorien' && (
          <Categories
            categories={categories}
            onMove={(active, over) => run(() => reorderCategories(active, over))}
            items={items.filter((i) => !i.deleted)}
            refresh={refresh}
            notify={notify}
          />
        )}
        {tab === 'Verlauf' && (
          <>
            <div className="section-heading">
              <h2>Vergangene Einträge</h2>
              {history.length > 0 && (
                <button
                  className="text-button history-clear"
                  onClick={() => setHistoryConfirm(history.map((item) => item.id))}
                >
                  Verlauf löschen
                </button>
              )}
            </div>
            {!history.length && (
              <div className="empty-state">
                <History size={30} />
                <h2>Noch kein Verlauf</h2>
                <p>
                  Aus der Liste entfernte Artikel erscheinen hier. Artikelvorschläge werden getrennt
                  gespeichert.
                </p>
              </div>
            )}
            {[
              { label: 'Vergangene Einkäufe', completed: true },
              { label: 'Entfernte Artikel', completed: false },
            ].map((group) => {
              const entries = history.filter((item) => item.completed === group.completed);
              return (
                entries.length > 0 && (
                  <section key={group.label}>
                    <div className="section-heading">
                      <h2>{group.label}</h2>
                      <span className="muted">{entries.length}</span>
                    </div>
                    <div className="category-card">
                      {entries.map((i) => (
                        <div className="history-row" key={i.id}>
                          <div>
                            <strong>{i.name}</strong>
                            <small>
                              {i.quantity || 'Ohne Mengenangabe'} ·{' '}
                              {state.stores.find((entry) => entry.id === i.storeId)?.name ??
                                'Ohne Geschäft'}
                            </small>
                          </div>
                          <div className="history-item-actions">
                            <button
                              className="text-button"
                              onClick={() =>
                                run(() => mutate(i.id, 'restore', undefined, i.version))
                              }
                            >
                              Wiederherstellen
                            </button>
                            <button
                              className="text-button danger"
                              aria-label={`${i.name} aus Verlauf löschen`}
                              onClick={() => setHistoryConfirm([i.id])}
                            >
                              Löschen
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                )
              );
            })}
          </>
        )}
        {tab === 'Einstellungen' && (
          <Settings
            user={user}
            onUserChange={onUserChange}
            onLogout={onLogout}
            notify={notify}
            refresh={refresh}
            onResetSuggestions={resetSuggestions}
            sharedAccessLink={sharedAccessLink}
            onSharedAccessLink={onSharedAccessLink}
            onRejectedAccessLink={onRejectedAccessLink}
            onSignIn={onSignIn}
          />
        )}
      </div>
      <nav className="bottom-nav" aria-label="Hauptnavigation">
        {[
          { name: 'Liste', Icon: ListTodo },
          { name: 'Kategorien', Icon: Layers },
          { name: 'Verlauf', Icon: History },
          { name: 'Einstellungen', Icon: SettingsIcon },
        ].map(({ name, Icon }) => (
          <button
            key={name}
            aria-current={tab === name ? 'page' : undefined}
            className={tab === name ? 'active' : ''}
            onClick={() => setTab(name)}
          >
            <Icon size={22} />
            <span>{name}</span>
          </button>
        ))}
      </nav>
      {editor && (
        <Sheet title="Artikel bearbeiten" onClose={() => setEditor(null)}>
          <ItemEditor
            key={editor.id}
            item={editor}
            categories={categories}
            stores={state.stores}
            onSave={async (patch) => {
              if (Object.keys(patch).length) {
                const previous = Object.fromEntries(
                  Object.keys(patch).map((key) => [key, editor[key as keyof ItemPatch]]),
                ) as ItemPatch;
                const known = patch.barcode
                  ? products.find((product) => product.barcode === patch.barcode)
                  : undefined;
                const operationId =
                  patch.barcode && patch.barcode !== editor.barcode && !known
                    ? await associateBarcode(
                        editor.id,
                        {
                          barcode: patch.barcode,
                          barcodeFormat: 'GTIN_14',
                          name: patch.name ?? editor.name,
                          brand: '',
                          packageSize: '',
                          categoryId:
                            patch.categoryId !== undefined ? patch.categoryId : editor.categoryId,
                          storeId: patch.storeId !== undefined ? patch.storeId : editor.storeId,
                        },
                        0,
                        { complete: false, patch, itemVersion: editor.version },
                      )
                    : await mutate(
                        editor.id,
                        'patch',
                        patch,
                        patch.classification ? editor.version : undefined,
                      );
                setNotice('Artikel gespeichert.');
                setUndo(() => async () => {
                  await mutate(editor.id, 'patch', previous, editor.version + 1, {
                    undoOf: operationId,
                  });
                });
              }
              setEditor(null);
            }}
            onDelete={() => remove(editor)}
            onEditProduct={
              editor.barcode
                ? () => {
                    const current = products.find((p) => p.barcode === editor.barcode);
                    setScanned({ raw: editor.barcode!, format: 'GTIN_14', product: current });
                    setEditor(null);
                  }
                : undefined
            }
          />
        </Sheet>
      )}
      {scannerOpen && (
        <Suspense
          fallback={
            <Sheet title="Barcode scannen" onClose={() => setScannerOpen(false)}>
              <p className="sheet-copy">Scanner wird geladen …</p>
            </Sheet>
          }
        >
          <Scanner
            onClose={() => setScannerOpen(false)}
            onDetected={(raw, format) => {
              setScannerOpen(false);
              setScanned({ raw, format });
            }}
          />
        </Suspense>
      )}
      {scanned && (
        <Sheet title="Produkt hinzufügen" onClose={() => setScanned(null)}>
          <ProductPanel
            key={`${scanned.raw}-${scanned.conflictId ?? ''}`}
            userId={user.id}
            raw={scanned.raw}
            format={scanned.format}
            categories={categories}
            stores={state.stores}
            defaultStore={defaultStoreId ?? ''}
            initialProduct={scanned.product}
            draft={scanned.draft}
            onSave={async (product, baseVersion, item) => {
              if (item) {
                if (
                  !(await createItem(
                    { ...item, barcode: product.barcode, productId: `gtin:${product.barcode}` },
                    product,
                    baseVersion,
                  ))
                )
                  return false;
              } else await saveProduct(product, baseVersion);
              if (scanned.conflictId) {
                await dismissProductConflict(user.id, scanned.conflictId);
                await refresh();
              }
              notify(
                item
                  ? 'Produkt zur Einkaufsliste hinzugefügt.'
                  : 'Produktzuordnung lokal gespeichert.',
              );
            }}
            onNext={() => {
              setScanned(null);
              setScannerOpen(true);
            }}
            onSignIn={onSignIn}
          />
        </Sheet>
      )}
      {clearConfirm && (
        <Sheet title="Erledigte Artikel löschen?" onClose={() => setClearConfirm(false)}>
          <p className="sheet-copy">
            {completedForStore.length} erledigte Artikel{' '}
            {store === 'all' ? '' : 'im ausgewählten Geschäft '}werden aus der Liste entfernt.
            Offene Artikel bleiben erhalten.
          </p>
          <button
            className="danger-button full"
            onClick={() =>
              run(async () => {
                const deletion = await deleteCompleted(store);
                setClearConfirm(false);
                setNotice(`${deletion.items.length} erledigte Artikel gelöscht.`);
                setUndo(() => async () => {
                  await undoCompleted(deletion);
                });
              })
            }
          >
            Jetzt löschen
          </button>
          <button className="secondary-button full" onClick={() => setClearConfirm(false)}>
            Abbrechen
          </button>
        </Sheet>
      )}
      {shoppingMode && (
        <Suspense fallback={<div className="loading-page">Einkaufsmodus wird geladen …</div>}>
          <ShoppingMode
            userId={user.id}
            items={sortItemsByCategory(items, categories)}
            products={products}
            stores={state.stores}
            storeId={store}
            onStoreChange={setStore}
            onToggle={toggle}
            onAssociate={async (item, product, baseVersion) => {
              await associateBarcode(item.id, product, baseVersion);
            }}
            onAlternative={async (item, barcode, remember) => {
              const classification = classifyDraft(item, items);
              await mutate(
                item.id,
                'patch',
                {
                  completed: true,
                  ...(remember
                    ? {
                        classification: {
                          ...classification,
                          acceptedBarcodes: [
                            ...new Set([...classification.acceptedBarcodes, barcode]),
                          ],
                          confirmed: true,
                        },
                      }
                    : {}),
                },
                item.version,
              );
            }}
            onAddUnknown={add}
            onClose={() => setShoppingMode(false)}
            onSignIn={onSignIn}
          />
        </Suspense>
      )}
      {historyConfirm && (
        <Sheet title="Verlauf löschen?" onClose={() => setHistoryConfirm(null)}>
          <p className="sheet-copy">
            {historyConfirm.length} Einträge werden aus dem Verlauf gelöscht. Die aktuelle Liste,
            Produktzuordnungen und Artikelvorschläge bleiben erhalten.
          </p>
          <button
            className="danger-button full"
            onClick={() =>
              run(async () => {
                await clearHistory(historyConfirm);
                setHistoryConfirm(null);
                notify('Verlauf gelöscht.');
              })
            }
          >
            Verlauf endgültig löschen
          </button>
          <button className="secondary-button full" onClick={() => setHistoryConfirm(null)}>
            Abbrechen
          </button>
        </Sheet>
      )}
      {duplicate && (
        <Sheet title="Artikel bereits vorhanden" onClose={() => closeDuplicate()}>
          <DuplicateChoice
            draft={duplicate.draft}
            matches={duplicate.matches}
            stores={state.stores}
            onCancel={() => closeDuplicate()}
            onAgain={async () => {
              if (duplicate.operationId) {
                await resolveDuplicate(duplicate.operationId, 'keep');
                closeDuplicate();
                notify('Artikel hinzugefügt.');
              } else closeDuplicate(true);
            }}
            onExisting={async (existing) => {
              const current = visibleItems(await readState(user.id)).find(
                (item) => item.id === existing.id && !item.deleted,
              );
              if (!current)
                throw new Error(
                  'Der Artikel wurde inzwischen entfernt. Du kannst den Entwurf erneut hinzufügen.',
                );
              if (duplicate.operationId) await resolveDuplicate(duplicate.operationId, 'discard');
              closeDuplicate();
              setQuickName('');
              setScanned(null);
              setEditor(current);
            }}
            onQuantity={async (existing, quantity) => {
              const current = visibleItems(await readState(user.id)).find(
                (item) => item.id === existing.id && !item.deleted,
              );
              if (!current) throw new Error('Der Artikel wurde inzwischen entfernt.');
              if (
                current.version !== existing.version ||
                !findDuplicates([current], duplicate.draft).length
              )
                throw new Error(
                  'Der vorhandene Artikel wurde inzwischen geändert. Öffne ihn zum Bearbeiten und prüfe die aktuelle Menge.',
                );
              await mutate(current.id, 'patch', { quantity, completed: false }, current.version, {
                resolvesDuplicate: duplicate.operationId,
                duplicateDraft: duplicate.draft,
              });
              closeDuplicate();
              setQuickName('');
              notify('Menge gespeichert.');
            }}
          />
        </Sheet>
      )}
      {notice && !shoppingMode && (
        <div className="toast" role="status">
          <Check size={18} />
          <span>{notice}</span>
          {undo && (
            <button
              onClick={() =>
                run(async () => {
                  await undo();
                  notify('Änderung rückgängig gemacht.');
                })
              }
            >
              Rückgängig
            </button>
          )}
          <button
            className="icon-button"
            aria-label="Hinweis schließen"
            onClick={() => setNotice('')}
          >
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  );
}

function ItemRow({
  item,
  storeName,
  sorting = false,
  onToggle,
  onEdit,
}: {
  item: ShoppingItem;
  storeName?: string;
  sorting?: boolean;
  onToggle: () => void;
  onEdit: () => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: item.id,
    disabled: item.completed || !sorting,
  });
  return (
    <div
      ref={setNodeRef}
      className={`item-row ${item.completed ? 'is-completed' : ''} ${isDragging ? 'dragging' : ''}`}
      style={{ transform: CSS.Transform.toString(transform), transition }}
    >
      <button
        className={`checkbox ${item.completed ? 'checked' : ''}`}
        role="checkbox"
        aria-checked={item.completed}
        aria-label={`${item.name} ${item.completed ? 'wieder aktivieren' : 'abhaken'}`}
        onClick={onToggle}
      >
        {item.completed && <Check size={15} strokeWidth={3} />}
      </button>
      <button className="item-content" onClick={onEdit} aria-label={`${item.name} bearbeiten`}>
        <strong>{item.name}</strong>
        <span>
          {item.quantity || '1 ×'}
          {storeName && <span className="item-store">{storeName}</span>}
        </span>
      </button>
      {sorting ? (
        <button
          ref={setActivatorNodeRef}
          className="drag-handle icon-button"
          aria-label={`${item.name} verschieben`}
          {...attributes}
          {...listeners}
        >
          <GripVertical size={20} />
        </button>
      ) : (
        <button
          className="item-edit icon-button"
          aria-label={`Details zu ${item.name}`}
          onClick={onEdit}
        >
          <Pencil size={15} />
        </button>
      )}
    </div>
  );
}

function ItemEditor({
  item,
  categories,
  stores,
  onSave,
  onDelete,
  onEditProduct,
}: {
  item: ShoppingItem;
  categories: CatalogEntry[];
  stores: CatalogEntry[];
  onSave: (patch: ItemPatch) => Promise<boolean | void>;
  onDelete?: () => Promise<void>;
  onEditProduct?: () => void;
}) {
  const [name, setName] = useState(item.name);
  const [quantity, setQuantity] = useState(item.quantity);
  const [categoryId, setCategory] = useState(item.categoryId ?? '');
  const [categoryTouched, setCategoryTouched] = useState(false);
  const [mode, setMode] = useState(item.classification?.mode ?? suggestedMode(item.name));
  const [modeTouched, setModeTouched] = useState(false);
  const [acceptedBarcodes, setAcceptedBarcodes] = useState(
    item.classification?.acceptedBarcodes ?? [],
  );
  const [storeId, setStore] = useState(item.storeId ?? '');
  const [barcode, setBarcode] = useState(itemBarcode(item) ?? '');
  const [barcodeFormat, setBarcodeFormat] = useState<BarcodeFormat | ''>('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const values: ItemPatch = {
        name: name.trim(),
        quantity,
        categoryId: categoryId || null,
        storeId: storeId || null,
        classification: {
          mode,
          confirmed:
            categoryTouched ||
            modeTouched ||
            !!item.classification?.confirmed ||
            JSON.stringify(acceptedBarcodes) !==
              JSON.stringify(item.classification?.acceptedBarcodes ?? []),
          categoryConfirmed:
            categoryTouched || (name === item.name && !!item.classification?.categoryConfirmed),
          acceptedBarcodes: name === item.name ? acceptedBarcodes : [],
        },
      };
      const code = barcode.trim()
        ? normalizeBarcode(barcode, barcodeFormat || undefined).barcode
        : null;
      values.barcode = code;
      values.productId = code ? `gtin:${code}` : null;
      if (
        !modeTouched &&
        !categoryTouched &&
        name === item.name &&
        JSON.stringify(acceptedBarcodes) ===
          JSON.stringify(item.classification?.acceptedBarcodes ?? [])
      )
        delete values.classification;
      const patch = Object.fromEntries(
        Object.entries(values).filter(([key, value]) =>
          key === 'classification'
            ? JSON.stringify(item.classification) !== JSON.stringify(value)
            : item[key as keyof ItemPatch] !== value,
        ),
      );
      await onSave(patch);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Speichern fehlgeschlagen.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="item-form" autoComplete="off" onSubmit={(e) => void submit(e)}>
      <label className="field">
        Artikelname
        <div className="input-with-icon">
          <Search size={18} />
          <input
            name="shopping-item"
            autoComplete="off"
            autoFocus
            required
            maxLength={120}
            placeholder="z. B. Milch"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
      </label>
      <label className="field">
        Menge
        <input
          name="shopping-quantity"
          autoComplete="off"
          maxLength={80}
          value={quantity}
          onChange={(e) => setQuantity(e.target.value)}
          placeholder="z. B. 2 × 1 l"
        />
      </label>
      <label className="field">
        Kategorie
        <select
          value={categoryId}
          onChange={(e) => {
            setCategory(e.target.value);
            setCategoryTouched(true);
          }}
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
        <select value={storeId} onChange={(e) => setStore(e.target.value)}>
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
      <fieldset className="barcode-association">
        <label className="field">
          Produktzuordnung
          <select
            value={mode}
            onChange={(e) => {
              setMode(e.target.value as 'general' | 'specific');
              if (e.target.value === 'specific') setAcceptedBarcodes([]);
              setModeTouched(true);
            }}
          >
            <option value="general">Beliebiges passendes Produkt</option>
            <option value="specific">Nur dieses Produkt</option>
          </select>
        </label>
        {acceptedBarcodes.map((code) => (
          <div key={code}>
            {code}
            <button
              type="button"
              className="text-button"
              onClick={() => setAcceptedBarcodes(acceptedBarcodes.filter((b) => b !== code))}
            >
              Alternative entfernen
            </button>
          </div>
        ))}
        <legend>Barcode-Zuordnung</legend>
        <label className="field">
          Artikel-Barcode
          <input
            aria-label="Artikel-Barcode"
            inputMode="numeric"
            autoComplete="off"
            value={barcode}
            onChange={(event) => setBarcode(event.target.value)}
            placeholder="Optional"
            maxLength={24}
          />
        </label>
        <label className="field">
          Barcodeformat
          <select
            aria-label="Artikel-Barcodeformat"
            value={barcodeFormat}
            onChange={(event) => setBarcodeFormat(event.target.value as BarcodeFormat | '')}
          >
            <option value="">Automatisch</option>
            <option value="EAN_13">EAN-13</option>
            <option value="EAN_8">EAN-8</option>
            <option value="UPC_A">UPC-A</option>
            <option value="UPC_E">UPC-E</option>
            <option value="GTIN_14">GTIN-14</option>
          </select>
        </label>
        {barcode && (
          <button
            type="button"
            className="text-button danger"
            onClick={() => {
              setBarcode('');
              setBarcodeFormat('');
            }}
          >
            Barcode-Zuordnung entfernen
          </button>
        )}
      </fieldset>
      <button className="primary-button full" disabled={busy || !name.trim()}>
        {busy ? 'Wird gespeichert …' : 'Änderungen speichern'}
      </button>
      {onDelete && (
        <button
          type="button"
          className="text-button danger full"
          onClick={() =>
            void onDelete().catch((err: unknown) =>
              setError(err instanceof Error ? err.message : 'Entfernen fehlgeschlagen.'),
            )
          }
        >
          <Trash2 size={18} /> Artikel entfernen
        </button>
      )}
      {onEditProduct && (
        <button type="button" className="secondary-button full" onClick={onEditProduct}>
          <ScanLineIcon />
          Produktzuordnung bearbeiten
        </button>
      )}
    </form>
  );
}

function ScanLineIcon() {
  return <Camera size={18} />;
}

function Categories({
  categories,
  onMove,
  items,
  refresh,
  notify,
}: {
  categories: CatalogEntry[];
  onMove: (activeId: string, overId: string) => void;
  items: ShoppingItem[];
  refresh: () => Promise<void>;
  notify: (message: string) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [newName, setNewName] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);
  function run(action: () => Promise<unknown>) {
    void action()
      .then(() => refresh())
      .catch((err: unknown) =>
        notify(err instanceof Error ? err.message : 'Die Änderung ist fehlgeschlagen.'),
      );
  }
  return (
    <>
      <div className="section-heading">
        <h2>Eure Kategorien</h2>
        <span className="muted">{categories.length} Kategorien</span>
      </div>
      <div className="category-card categories-management">
        <CategoryOrder categories={categories} onMove={onMove}>
          {categories.map((c, index) => (
            <SortableCategory category={c} className="catalog-row" key={c.id}>
              {(handle) => (
                <>
                  {handle}
                  <span className="category-emoji">{c.icon || ICONS[index % ICONS.length]}</span>
                  {editing === c.id ? (
                    <form
                      className="inline-edit"
                      onSubmit={(e) => {
                        e.preventDefault();
                        run(async () => {
                          await api(`/api/categories/${c.id}`, { name }, 'PATCH');
                          setEditing(null);
                        });
                      }}
                    >
                      <input
                        aria-label="Kategoriename"
                        required
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                      />
                      <button className="icon-button blue" aria-label="Kategorie speichern">
                        <Check size={18} />
                      </button>
                    </form>
                  ) : (
                    <button
                      className="catalog-name"
                      onClick={() => {
                        setEditing(c.id);
                        setName(c.name);
                      }}
                    >
                      {c.name}
                    </button>
                  )}
                  <span className="count-badge">
                    {items.filter((i) => i.categoryId === c.id && !i.completed).length}
                  </span>
                  <button
                    className="icon-button"
                    aria-label={`${c.name} löschen`}
                    onClick={() => setConfirm(c.id)}
                  >
                    <Trash2 size={16} />
                  </button>
                </>
              )}
            </SortableCategory>
          ))}
        </CategoryOrder>
      </div>
      <form
        className="quick-add catalog-add"
        onSubmit={(e) => {
          e.preventDefault();
          run(async () => {
            await api('/api/categories', { name: newName, icon: '🛍️' });
            setNewName('');
          });
        }}
      >
        <Plus size={20} />
        <input
          aria-label="Neue Kategorie"
          placeholder="Neue Kategorie"
          required
          maxLength={80}
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
        />
        <button aria-label="Kategorie hinzufügen" disabled={!newName.trim()}>
          <Plus size={20} />
        </button>
      </form>
      <p className="helper-text">
        <Filter size={15} /> Zum Sortieren den Griff kurz halten und ziehen. Tippe auf den Namen, um
        eine Kategorie umzubenennen. Artikel bleiben beim Löschen erhalten.
      </p>
      {confirm && (
        <div className="warning-banner">
          <p>Kategorie entfernen? Ihre Artikel bleiben ohne Kategorie erhalten.</p>
          <button
            className="danger-button"
            onClick={() =>
              run(async () => {
                await api(`/api/categories/${confirm}`, undefined, 'DELETE');
                setConfirm(null);
              })
            }
          >
            Kategorie entfernen
          </button>
          <button className="text-button" onClick={() => setConfirm(null)}>
            Abbrechen
          </button>
        </div>
      )}
    </>
  );
}

export function downloadJson(data: unknown, filename: string) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
