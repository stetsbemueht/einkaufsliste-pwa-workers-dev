import { useEffect, useState } from 'react';
import { invitationUrl } from '../shared/invitation';
import { LinkQr } from './LinkQr';

export function InvitationQr({
  url,
  expiresAt,
  inactive,
  onNotice,
}: {
  url: string;
  expiresAt: number;
  inactive?: 'used' | 'revoked';
  onNotice: (message: string) => void;
}) {
  const value = invitationUrl(url);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);
  const expired = expiresAt <= now;
  if (inactive || expired)
    return (
      <p role="status">
        {inactive === 'used'
          ? 'Die Einladung wurde bereits angenommen.'
          : inactive === 'revoked'
            ? 'Die Einladung wurde widerrufen.'
            : 'Die Einladung ist abgelaufen.'}
      </p>
    );
  return (
    <LinkQr url={value} kind="invitation" onNotice={onNotice}>
      <p>Gültig bis {new Date(expiresAt).toLocaleString('de-DE')}. Einmal verwendbar.</p>
    </LinkQr>
  );
}
