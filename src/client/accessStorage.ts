import { sharedAccessUrl } from '../shared/access';

export const ACCESS_LINK_STORAGE_KEY = 'private-access-link';
type AccessLinkStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** This device's sharing credential is separate from shopping data and backups. */
export function readAccessLink(origin?: string, storage?: AccessLinkStorage): string | null {
  try {
    const target = storage ?? window.localStorage;
    const value = target.getItem(ACCESS_LINK_STORAGE_KEY);
    if (value === null) return null;
    try {
      return sharedAccessUrl(value, origin ?? window.location.origin);
    } catch {
      target.removeItem(ACCESS_LINK_STORAGE_KEY);
      return null;
    }
  } catch {
    // Disabled storage and unavailable browser globals must not block the app.
    return null;
  }
}

/** Call only after successful login/verification; false keeps the in-memory flow usable. */
export function writeAccessLink(
  value: string | null,
  origin?: string,
  storage?: AccessLinkStorage,
): boolean {
  try {
    const target = storage ?? window.localStorage;
    if (value === null) target.removeItem(ACCESS_LINK_STORAGE_KEY);
    else
      target.setItem(
        ACCESS_LINK_STORAGE_KEY,
        sharedAccessUrl(value, origin ?? window.location.origin),
      );
    return true;
  } catch {
    return false;
  }
}
