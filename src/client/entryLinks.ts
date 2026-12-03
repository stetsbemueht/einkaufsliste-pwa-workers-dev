export interface RegistrationLink {
  flow: 'setup' | 'invite' | 'recovery';
  token: string;
}

export function takeRegistrationLink(): RegistrationLink | null {
  const params = new URLSearchParams(window.location.hash.slice(1));
  for (const flow of ['setup', 'invite', 'recovery'] as const) {
    const token = params.get(flow);
    if (token) {
      history.replaceState(null, '', window.location.pathname);
      return { flow, token };
    }
  }
  return null;
}
