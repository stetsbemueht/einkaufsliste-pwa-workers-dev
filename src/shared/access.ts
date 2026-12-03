export type AuthMode = 'passkey' | 'shared-link';

/** Reserved actor for the temporary shared household; never a passkey account. */
export const SHARED_USER_ID = 'shared-household';

/** Canonical stored/shared values require this app's complete link, never another origin or login type. */
export function sharedAccessUrl(value: string, origin: string): string {
  try {
    const url = new URL(value.trim());
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    const parameters = new URLSearchParams(url.hash.slice(1));
    if (
      url.origin !== origin ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      [...parameters.keys()].length !== 1 ||
      !/^[A-Za-z0-9_-]{43}$/u.test(parameters.get('access') ?? '')
    )
      throw new Error();
    return `${url.origin}/#access=${parameters.get('access')}`;
  } catch {
    throw new Error('Bitte füge den vollständigen privaten Zugangslink dieser Einkaufsliste ein.');
  }
}

/** User input can contain a code or harmless copy formatting; stored links stay strict. */
export function accessLinkFromInput(value: string, origin: string): string {
  const invalid = 'Füge den privaten Link mit „#access=…“ oder den 43-stelligen Zugangscode ein.';
  let input = value.replace(/[\r\n\t\u200B-\u200D\u2060\uFEFF]/gu, '').trim();
  let sentencePointRemoved = false;
  if (input.endsWith('.')) {
    input = input.slice(0, -1).trimEnd();
    sentencePointRemoved = true;
  }
  const wrapper = input.match(/^\[[^[\]]*\]\(([^()]*)\)$/u) ?? input.match(/^<([^<>]*)>$/u);
  if (wrapper) input = wrapper[1].trim();
  if (!sentencePointRemoved && input.endsWith('.')) input = input.slice(0, -1);

  try {
    if (/^[A-Za-z0-9_-]{43}$/u.test(input))
      return sharedAccessUrl(`${origin}/#access=${input}`, origin);
    const url = new URL(input);
    if (['https:', 'http:'].includes(url.protocol) && url.origin !== origin)
      throw new Error('different-origin');
    return sharedAccessUrl(input, origin);
  } catch (error) {
    if (error instanceof Error && error.message === 'different-origin')
      throw new Error(
        'Dieser Link gehört zu einer anderen Einkaufsliste. Öffne die Adresse aus deinem privaten Link.',
      );
    throw new Error(invalid);
  }
}
