/** Only personal, single-use invitation links belong in invitation QR codes. */
export function invitationUrl(value: string): string {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  const params = new URLSearchParams(url.hash.slice(1));
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    [...params.keys()].length !== 1 ||
    !/^[A-Za-z0-9_-]{43}$/u.test(params.get('invite') ?? '')
  )
    throw new Error('Ungültiger Einladungslink.');
  return url.href;
}
