import { useRef, type ReactNode } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Copy, Download, Share2 } from 'lucide-react';

/** The caller supplies the validated link; secrets stay in memory and this view. */
export function LinkQr({
  url,
  kind,
  onNotice,
  children,
}: {
  url: string;
  kind: 'invitation' | 'access';
  onNotice: (message: string) => void;
  children?: ReactNode;
}) {
  const qr = useRef<SVGSVGElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const personal = kind === 'invitation';
  const label = personal ? 'Einladungs-QR-Code' : 'Zugangs-QR-Code';

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      onNotice(personal ? 'Einladungslink kopiert.' : 'Privater Zugangslink kopiert.');
    } catch {
      input.current?.focus();
      input.current?.select();
      onNotice('Markierten Link kopieren.');
    }
  }

  async function share() {
    try {
      await navigator.share({
        title: personal ? 'Einladung zur Einkaufsliste' : 'Privater Zugang zur Einkaufsliste',
        url,
      });
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError'))
        onNotice('Teilen nicht verfügbar. Du kannst den Link kopieren.');
    }
  }

  function download() {
    if (!qr.current) return;
    const data = new XMLSerializer().serializeToString(qr.current);
    const source = URL.createObjectURL(new Blob([data], { type: 'image/svg+xml' }));
    const anchor = document.createElement('a');
    anchor.href = source;
    anchor.download = personal ? 'einladung.svg' : 'zugang.svg';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(source), 1000);
  }

  return (
    <div className="invitation-share">
      <div className="invitation-qr">
        <QRCodeSVG
          ref={qr}
          value={url}
          size={256}
          marginSize={4}
          level="M"
          bgColor="#ffffff"
          fgColor="#000000"
          title={label}
          role="img"
          aria-label={label}
        />
      </div>
      <p>
        {personal
          ? 'Mit der Smartphone-Kamera scannen. Anschließend Namen und Passkey einrichten.'
          : 'Mit der Smartphone-Kamera scannen und die Einkaufsliste öffnen.'}
      </p>
      {children}
      <input
        ref={input}
        aria-label={personal ? 'Link zum Teilen' : 'Zugangslink zum Teilen'}
        readOnly
        value={url}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        onFocus={(event) => event.currentTarget.select()}
      />
      <div className="settings-actions">
        <button className="secondary-button" onClick={() => void copy()}>
          <Copy size={17} /> Link kopieren
        </button>
        {typeof navigator !== 'undefined' && typeof navigator.share === 'function' && (
          <button className="secondary-button" onClick={() => void share()}>
            <Share2 size={17} /> Teilen
          </button>
        )}
        <button className="secondary-button" onClick={download}>
          <Download size={17} /> QR-Code speichern
        </button>
      </div>
    </div>
  );
}
