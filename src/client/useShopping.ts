import { useCallback, useEffect, useRef, useState } from 'react';
import type { ItemPatch, SyncOperation, SyncResponse } from '../shared/model';
import { api, ApiError } from './api';
import {
  acceptSync,
  emptyState,
  enqueue,
  enqueueMany,
  queueClearHistory,
  queueCategoryOrder,
  queueDeleteItems,
  queueResetSuggestions,
  queueUndoDelete,
  readState,
  resolveDuplicate as resolveDuplicateLocal,
  resolveItemConflict as resolveItemConflictLocal,
  type BulkDeleteUndo,
  type LocalState,
} from './offline';
import type { ProductPatch } from '../shared/product';
import type { StoreFilter } from '../shared/shopping';

export interface MutationOptions {
  allowDuplicate?: boolean;
  completedOnly?: boolean;
  undoOf?: string;
  resolvesDuplicate?: string;
  duplicateDraft?: ItemPatch;
}

export type SyncStatus = 'synced' | 'offline' | 'pending' | 'syncing' | 'error' | 'auth';
export function useShopping(userId: string) {
  const [state, setState] = useState<LocalState>(() => emptyState(userId));
  const [status, setStatus] = useState<SyncStatus>('syncing');
  const [error, setError] = useState('');
  const running = useRef(false);
  const failures = useRef(0);
  const channel = useRef<BroadcastChannel | null>(null);
  const sync = useCallback(async () => {
    if (running.current || document.visibilityState === 'hidden') return;
    if (!navigator.onLine) {
      setStatus('offline');
      return;
    }
    running.current = true;
    try {
      setStatus('syncing');
      let latest = await readState(userId);
      let rounds = 0;
      let more = true;
      while (more && rounds++ < 100) {
        let result: SyncResponse;
        try {
          result =
            latest.queue.length && latest.generation
              ? await api<SyncResponse>(
                  `/api/sync?since=${latest.cursor}&generation=${encodeURIComponent(latest.generation)}`,
                  { protocolVersion: 2, operations: latest.queue.slice(0, 5) },
                )
              : await api<SyncResponse>(
                  `/api/sync?since=${latest.cursor}&generation=${encodeURIComponent(latest.generation)}`,
                );
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) {
            result = await api<SyncResponse>('/api/sync?since=0');
          } else throw err;
        }
        latest = await acceptSync(userId, result, latest.generation);
        setState(latest);
        more = result.hasMore || latest.queue.length > 0;
      }
      channel.current?.postMessage('refresh');
      setStatus(latest.queue.length ? 'pending' : 'synced');
      setError('');
      failures.current = 0;
    } catch (err) {
      failures.current++;
      setStatus(
        err instanceof ApiError && err.status === 401
          ? 'auth'
          : navigator.onLine
            ? 'error'
            : 'offline',
      );
      setError(err instanceof Error ? err.message : 'Synchronisierung fehlgeschlagen.');
    } finally {
      running.current = false;
    }
  }, [userId]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    void readState(userId).then((value) => {
      if (active) {
        setState(value);
        void sync();
      }
    });
    const tick = async () => {
      await sync();
      if (active)
        timer = setTimeout(tick, Math.min(60000, 5000 * 2 ** Math.min(failures.current, 4)));
    };
    timer = setTimeout(tick, 5000);
    const wake = () => {
      void sync();
    };
    const offline = () => setStatus('offline');
    window.addEventListener('online', wake);
    window.addEventListener('shopping-authenticated', wake);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('pageshow', wake);
    if ('BroadcastChannel' in window) {
      channel.current = new BroadcastChannel(`einkaufsliste-${userId}`);
      channel.current.onmessage = () => {
        void readState(userId).then(setState);
      };
    }
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener('online', wake);
      window.removeEventListener('shopping-authenticated', wake);
      window.removeEventListener('offline', offline);
      window.removeEventListener('pageshow', wake);
      document.removeEventListener('visibilitychange', wake);
      channel.current?.close();
    };
  }, [userId, sync]);

  const mutate = useCallback(
    async (
      itemId: string,
      kind: SyncOperation['kind'],
      patch?: ItemPatch,
      baseVersion?: number,
      options?: MutationOptions,
    ) => {
      const current = await readState(userId);
      const operation: SyncOperation = {
        id: crypto.randomUUID(),
        itemId,
        kind,
        patch,
        baseVersion,
        generation: current.generation,
        ...options,
      };
      const latest = await enqueue(userId, operation);
      setState(latest);
      setStatus(navigator.onLine ? 'pending' : 'offline');
      channel.current?.postMessage('refresh');
      void sync();
      return operation.id;
    },
    [userId, sync],
  );
  const refresh = useCallback(async () => {
    setState(await readState(userId));
    await sync();
  }, [userId, sync]);
  const saveProduct = useCallback(
    async (
      product: ProductPatch,
      baseVersion: number,
      item?: ItemPatch,
      options?: MutationOptions,
    ) => {
      const current = await readState(userId);
      const operations: SyncOperation[] = [
        {
          id: crypto.randomUUID(),
          itemId: `gtin:${product.barcode}`,
          entity: 'product',
          kind: baseVersion ? 'patch' : 'create',
          product,
          baseVersion,
          generation: current.generation,
        },
      ];
      if (item)
        operations.push({
          id: crypto.randomUUID(),
          itemId: crypto.randomUUID(),
          kind: 'create',
          patch: { ...item, productId: `gtin:${product.barcode}`, barcode: product.barcode },
          generation: current.generation,
          ...options,
        });
      const latest = await enqueueMany(userId, operations);
      setState(latest);
      setStatus(navigator.onLine ? 'pending' : 'offline');
      channel.current?.postMessage('refresh');
      void sync();
    },
    [userId, sync],
  );
  const applyLocal = useCallback(
    (latest: LocalState) => {
      setState(latest);
      setStatus(navigator.onLine ? 'pending' : 'offline');
      channel.current?.postMessage('refresh');
      void sync();
    },
    [sync],
  );
  const resolveDuplicate = useCallback(
    async (operationId: string, resolution: 'keep' | 'discard') => {
      applyLocal(await resolveDuplicateLocal(userId, operationId, resolution));
    },
    [userId, applyLocal],
  );
  const reorderCategories = useCallback(
    async (activeId: string, overId: string) => {
      applyLocal(await queueCategoryOrder(userId, activeId, overId));
    },
    [userId, applyLocal],
  );
  const resolveItemConflict = useCallback(
    async (operationId: string, resolution: 'retry' | 'discard') => {
      applyLocal(await resolveItemConflictLocal(userId, operationId, resolution));
    },
    [userId, applyLocal],
  );
  const deleteItems = useCallback(
    async (itemIds: string[]): Promise<BulkDeleteUndo> => {
      const result = await queueDeleteItems(userId, itemIds);
      applyLocal(result.state);
      return result.undo;
    },
    [userId, applyLocal],
  );
  const deleteCompleted = useCallback(
    async (storeFilter?: StoreFilter): Promise<BulkDeleteUndo> => {
      const result = await queueDeleteItems(userId, undefined, true, storeFilter);
      applyLocal(result.state);
      return result.undo;
    },
    [userId, applyLocal],
  );
  const undoCompleted = useCallback(
    async (undo: BulkDeleteUndo) => {
      applyLocal(await queueUndoDelete(userId, undo));
    },
    [userId, applyLocal],
  );
  const clearHistory = useCallback(
    async (itemIds?: string[]) => {
      applyLocal(await queueClearHistory(userId, itemIds));
    },
    [userId, applyLocal],
  );
  const resetSuggestions = useCallback(async () => {
    applyLocal(await queueResetSuggestions(userId));
  }, [userId, applyLocal]);
  const associateBarcode = useCallback(
    async (
      itemId: string,
      product: ProductPatch,
      baseVersion: number,
      options?: { complete?: boolean; patch?: ItemPatch; itemVersion?: number },
    ) => {
      const current = await readState(userId);
      const operationId = crypto.randomUUID();
      applyLocal(
        await enqueueMany(userId, [
          {
            id: crypto.randomUUID(),
            itemId: `gtin:${product.barcode}`,
            entity: 'product',
            kind: baseVersion ? 'patch' : 'create',
            product,
            baseVersion,
            generation: current.generation,
          },
          {
            id: operationId,
            itemId,
            kind: 'patch',
            baseVersion: options?.itemVersion,
            patch: {
              ...options?.patch,
              barcode: product.barcode,
              productId: `gtin:${product.barcode}`,
              ...(options?.complete === false ? {} : { completed: true }),
            },
            generation: current.generation,
          },
        ]),
      );
      return operationId;
    },
    [userId, applyLocal],
  );
  return {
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
  };
}
