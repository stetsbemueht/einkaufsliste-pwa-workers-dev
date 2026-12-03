import type { ShoppingItem } from '../shared/model';
import { shoppingProgress } from '../shared/shopping';

export function ListProgress({ items, store }: { items: ShoppingItem[]; store: string }) {
  const progress = shoppingProgress(items, store);
  return (
    <div className="list-progress">
      <div>
        <span>
          {progress.completed} von {progress.total} Artikeln erledigt
        </span>
        {progress.total > 0 && progress.remaining === 0 && (
          <span role="status">Alles erledigt</span>
        )}
      </div>
      <progress
        aria-label="Einkaufsfortschritt"
        max={progress.total || 1}
        value={progress.completed}
      />
    </div>
  );
}
