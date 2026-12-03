import type { ReactNode } from 'react';
import {
  DndContext,
  MouseSensor,
  TouchSensor,
  KeyboardSensor,
  closestCenter,
  pointerWithin,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  useSortable,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical } from 'lucide-react';
import type { CatalogEntry } from '../shared/model';

export function CategoryOrder({
  categories,
  onMove,
  children,
}: {
  categories: CatalogEntry[];
  onMove: (activeId: string, overId: string) => void;
  children: ReactNode;
}) {
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 180, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const name = (id: string | number) =>
    categories.find((category) => category.id === id)?.name ?? 'Kategorie';
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={(args) => {
        const underPointer = pointerWithin(args).filter(
          (collision) => collision.id !== args.active.id,
        );
        return underPointer.length ? underPointer : closestCenter(args);
      }}
      accessibility={{
        screenReaderInstructions: {
          draggable:
            'Mit Leertaste oder Enter aufnehmen, mit Pfeiltasten verschieben, erneut drücken zum Ablegen. Escape bricht ab.',
        },
        announcements: {
          onDragStart: ({ active }) => `${name(active.id)} aufgenommen.`,
          onDragOver: ({ active, over }) =>
            over ? `${name(active.id)} bei ${name(over.id)}.` : undefined,
          onDragEnd: ({ active, over }) =>
            over ? `${name(active.id)} abgelegt.` : 'Sortieren abgebrochen.',
          onDragCancel: () => 'Sortieren abgebrochen.',
        },
      }}
      onDragEnd={({ active, over }) => {
        if (over && active.id !== over.id) onMove(String(active.id), String(over.id));
      }}
    >
      <SortableContext
        items={categories.map((category) => category.id)}
        strategy={verticalListSortingStrategy}
      >
        {children}
      </SortableContext>
    </DndContext>
  );
}

export function SortableCategory({
  category,
  className,
  children,
}: {
  category: CatalogEntry;
  className: string;
  children: (handle: ReactNode) => ReactNode;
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
    id: category.id,
    disabled: !category.id,
  });
  return (
    <section
      ref={setNodeRef}
      className={`${className}${isDragging ? ' category-dragging' : ''}`}
      data-category-id={category.id}
      style={{ transform: CSS.Transform.toString(transform), transition }}
    >
      {children(
        category.id ? (
          <button
            type="button"
            ref={setActivatorNodeRef}
            {...attributes}
            {...listeners}
            className="category-drag-handle"
            aria-label={`Kategorie ${category.name} verschieben`}
          >
            <GripVertical size={19} aria-hidden="true" />
          </button>
        ) : null,
      )}
    </section>
  );
}
