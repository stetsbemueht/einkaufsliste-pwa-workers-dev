import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACCESS_LINK_STORAGE_KEY,
  readAccessLink,
  writeAccessLink,
} from '../src/client/accessStorage';

const origin = 'https://shopping.example';
const token = `${'A'.repeat(41)}-_`;
const url = `${origin}/#access=${token}`;

function memoryStorage(entries: Record<string, string> = {}) {
  const values = new Map(Object.entries(entries));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('gespeicherter privater Zugangslink auf diesem Gerät', () => {
  it('bleibt nach einem neuen Speicherzugriff vollständig und kanonisch verfügbar', () => {
    const first = memoryStorage();
    expect(writeAccessLink(`  ${url}  `, origin, first)).toBe(true);
    const reopened = memoryStorage(Object.fromEntries(first.values));
    expect(readAccessLink(origin, reopened)).toBe(url);
    expect(reopened.getItem(ACCESS_LINK_STORAGE_KEY)).toBe(url);
  });

  it('liest fehlende Zugangsdaten ohne andere Browserdaten zu verändern', () => {
    const storage = memoryStorage({ theme: 'dark', 'last-user': '{"id":"household"}' });
    expect(readAccessLink(origin, storage)).toBeNull();
    expect(Object.fromEntries(storage.values)).toEqual({
      theme: 'dark',
      'last-user': '{"id":"household"}',
    });
  });

  it('entfernt bei Logout ausschließlich den privaten Zugangslink', () => {
    const storage = memoryStorage({ theme: 'dark', queue: '[{"id":"offline-draft"}]' });
    expect(writeAccessLink(url, origin, storage)).toBe(true);
    expect(writeAccessLink(null, origin, storage)).toBe(true);
    expect(readAccessLink(origin, storage)).toBeNull();
    expect(Object.fromEntries(storage.values)).toEqual({
      theme: 'dark',
      queue: '[{"id":"offline-draft"}]',
    });
  });

  it.each(['kein-link', `https://other.example/#access=${token}`, `${origin}/#invite=${token}`])(
    'entfernt einen ungültigen gespeicherten Eintrag gezielt (%s)',
    (invalid) => {
      const storage = memoryStorage({ [ACCESS_LINK_STORAGE_KEY]: invalid, theme: 'dark' });
      expect(readAccessLink(origin, storage)).toBeNull();
      expect(Object.fromEntries(storage.values)).toEqual({ theme: 'dark' });
    },
  );

  it.each(['kein-link', `https://other.example/#access=${token}`, `${url}&access=${token}`])(
    'ersetzt einen gültigen Link nicht durch einen ungültigen Schreibversuch (%s)',
    (invalid) => {
      const storage = memoryStorage({ [ACCESS_LINK_STORAGE_KEY]: url });
      expect(writeAccessLink(invalid, origin, storage)).toBe(false);
      expect(readAccessLink(origin, storage)).toBe(url);
    },
  );

  it('unterstützt den lokalen Entwicklungsbrowser mit derselben Origin-Prüfung', () => {
    const storage = memoryStorage();
    const localOrigin = 'http://localhost:8787';
    const localUrl = `${localOrigin}/#access=${token}`;
    expect(writeAccessLink(localUrl, localOrigin, storage)).toBe(true);
    expect(readAccessLink(localOrigin, storage)).toBe(localUrl);
    expect(readAccessLink(origin, storage)).toBeNull();
  });

  it('fängt einen blockierten localStorage-Getter ab, ohne Browserstart oder Abmelden zu blockieren', () => {
    vi.stubGlobal('window', {
      location: { origin },
      get localStorage() {
        throw new DOMException('Storage disabled', 'SecurityError');
      },
    });
    expect(readAccessLink()).toBeNull();
    expect(writeAccessLink(url)).toBe(false);
    expect(writeAccessLink(null)).toBe(false);
  });

  it('verwendet beim normalen Browserzugriff die Browser-Origin und dessen Speicher', () => {
    const storage = memoryStorage();
    vi.stubGlobal('window', { location: { origin }, localStorage: storage });
    expect(writeAccessLink(url)).toBe(true);
    expect(readAccessLink()).toBe(url);
    expect(writeAccessLink(null)).toBe(true);
    expect(storage.getItem(ACCESS_LINK_STORAGE_KEY)).toBeNull();
  });

  it('meldet erschöpften Speicher, ohne einen vorhandenen Link zu verlieren', () => {
    const storage = memoryStorage({ [ACCESS_LINK_STORAGE_KEY]: url });
    const full = {
      ...storage,
      setItem: () => {
        throw new DOMException('Full', 'QuotaExceededError');
      },
    };
    expect(writeAccessLink(`${origin}/#access=${'B'.repeat(43)}`, origin, full)).toBe(false);
    expect(readAccessLink(origin, storage)).toBe(url);
  });

  it('fängt Fehler beim Lesen und beim Entfernen ungültiger Einträge ab', () => {
    const storage = memoryStorage({ [ACCESS_LINK_STORAGE_KEY]: 'kaputt' });
    const unreadable = {
      ...storage,
      getItem: () => {
        throw new Error('blocked');
      },
    };
    const undeletable = {
      ...storage,
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readAccessLink(origin, unreadable)).toBeNull();
    expect(readAccessLink(origin, undeletable)).toBeNull();
    expect(writeAccessLink(null, origin, undeletable)).toBe(false);
  });

  it('kann in einer Umgebung ohne window mit injiziertem Speicher verwendet werden', () => {
    vi.stubGlobal('window', undefined);
    const storage = memoryStorage();
    expect(readAccessLink()).toBeNull();
    expect(writeAccessLink(url, origin)).toBe(false);
    expect(writeAccessLink(url, origin, storage)).toBe(true);
    expect(readAccessLink(origin, storage)).toBe(url);
    expect(writeAccessLink(null, undefined, storage)).toBe(true);
  });
});
