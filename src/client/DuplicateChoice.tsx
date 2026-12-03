import { useState } from 'react';
import type { ItemPatch, ShoppingItem, Store } from '../shared/model';
import { duplicateMatch } from '../shared/shopping';

export function DuplicateChoice({
  draft,
  matches,
  stores,
  onExisting,
  onQuantity,
  onAgain,
  onCancel,
}: {
  draft: ItemPatch;
  matches: ShoppingItem[];
  stores: Store[];
  onExisting: (item: ShoppingItem) => Promise<void>;
  onQuantity: (item: ShoppingItem, quantity: string) => Promise<void>;
  onAgain: () => Promise<void>;
  onCancel: () => void;
}) {
  const [selected, setSelected] = useState(matches[0]?.id ?? '');
  const existing = matches.find((item) => item.id === selected) ?? matches[0];
  const [quantity, setQuantity] = useState(existing?.quantity ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Änderung fehlgeschlagen.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="duplicate-choice">
      <p className="sheet-copy">
        {draft.name || existing?.name || 'Dieser Artikel'} steht bereits auf deiner Liste.
      </p>
      {existing && (
        <>
          {matches.length > 1 && (
            <label className="field">
              Vorhandener Artikel
              <select
                value={selected}
                onChange={(event) => {
                  setSelected(event.target.value);
                  setQuantity(
                    matches.find((item) => item.id === event.target.value)?.quantity ?? '',
                  );
                }}
              >
                {matches.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} · {item.quantity || 'ohne Mengenangabe'}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="duplicate-existing">
            <strong>{existing.name}</strong>
            <p>
              {existing.quantity || 'Ohne Mengenangabe'} ·{' '}
              {stores.find((store) => store.id === existing.storeId)?.name ?? 'Ohne Geschäft'}
              {existing.completed ? ' · erledigt' : ''}
            </p>
            {duplicateMatch(existing, draft) === 'barcode' && (
              <p className="duplicate-barcode">Identischer Barcode</p>
            )}
          </div>
          <button
            className="secondary-button full"
            disabled={busy}
            onClick={() => void run(() => onExisting(existing))}
          >
            Vorhandenen Artikel bearbeiten
          </button>
          <label className="field">
            Menge des vorhandenen Artikels
            <input
              aria-label="Menge des vorhandenen Artikels"
              value={quantity}
              maxLength={80}
              onChange={(event) => setQuantity(event.target.value)}
            />
          </label>
          {existing.completed && (
            <p className="sheet-copy">Beim Speichern der Menge wird der Artikel wieder geöffnet.</p>
          )}
          <button
            className="secondary-button full"
            disabled={busy}
            onClick={() => void run(() => onQuantity(existing, quantity))}
          >
            Menge speichern
          </button>
        </>
      )}
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
      <button className="primary-button full" disabled={busy} onClick={() => void run(onAgain)}>
        Trotzdem erneut hinzufügen
      </button>
      <button className="secondary-button full" disabled={busy} onClick={onCancel}>
        Abbrechen
      </button>
    </div>
  );
}
