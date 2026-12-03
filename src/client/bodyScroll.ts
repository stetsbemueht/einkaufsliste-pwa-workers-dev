type ScrollLock = { count: number; overflow: string };
const locks = new WeakMap<HTMLElement, ScrollLock>();

/** Dialogs can close in any order, including when another dialog replaces them. */
export function lockBodyScroll(body: HTMLElement = document.body): () => void {
  let lock = locks.get(body);
  if (!lock) {
    lock = { count: 0, overflow: body.style.overflow };
    locks.set(body, lock);
  }
  ++lock.count;
  body.style.overflow = 'hidden';
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--lock.count === 0) {
      body.style.overflow = lock.overflow;
      locks.delete(body);
    }
  };
}
