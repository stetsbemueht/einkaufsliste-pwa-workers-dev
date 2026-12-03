import { describe, expect, it } from 'vitest';
import { lockBodyScroll } from '../src/client/bodyScroll';

function body(overflow = '') {
  return { style: { overflow } } as HTMLElement;
}

describe('gemeinsame Scrollsperre der Dialoge', () => {
  it('bleibt bei überlappenden Dialogwechseln bis zum letzten Schließen aktiv', () => {
    const target = body('auto');
    const closeEditor = lockBodyScroll(target);
    const closeDuplicate = lockBodyScroll(target);
    closeEditor();
    expect(target.style.overflow).toBe('hidden');
    const closeReplacement = lockBodyScroll(target);
    closeDuplicate();
    expect(target.style.overflow).toBe('hidden');
    closeReplacement();
    expect(target.style.overflow).toBe('auto');
  });

  it('verträgt doppeltes Cleanup und einen erneuten Mount ohne bleibende Sperre', () => {
    const target = body();
    const close = lockBodyScroll(target);
    close();
    close();
    expect(target.style.overflow).toBe('');
    const closeParent = lockBodyScroll(target);
    const closeChild = lockBodyScroll(target);
    closeChild();
    expect(target.style.overflow).toBe('hidden');
    closeParent();
    expect(target.style.overflow).toBe('');
  });
});
