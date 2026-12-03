import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Camera, Check, Flashlight, Keyboard, RotateCcw, ScanLine, X } from 'lucide-react';
import { normalizeBarcode, type BarcodeFormat } from '../shared/product';
import { CameraController, type CameraStatus } from './camera';
import { lockBodyScroll } from './bodyScroll';
import './scanner.css';

interface Props {
  onClose: () => void;
  onDetected: (barcode: string, format: BarcodeFormat) => void | Promise<void>;
  continuous?: boolean;
  suspended?: boolean;
  feedback?: { title: string; message?: string; tone: 'success' | 'info' | 'warning' } | null;
  children?: ReactNode;
}

export function Scanner({
  onClose,
  onDetected,
  continuous = false,
  suspended = false,
  feedback,
  children,
}: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const root = useRef<HTMLElement>(null);
  const controller = useRef<CameraController | null>(null);
  const callbacks = useRef({ onClose, onDetected, suspended });
  callbacks.current = { onClose, onDetected, suspended };
  const detected = useRef(false);
  const [status, setStatus] = useState<CameraStatus>('loading');
  const [error, setError] = useState('');
  const [manual, setManual] = useState(false);
  const [code, setCode] = useState('');
  const [format, setFormat] = useState<BarcodeFormat | ''>('');
  const [slow, setSlow] = useState(false);
  const [torchAvailable, setTorchAvailable] = useState(false);
  const [torch, setTorch] = useState(false);
  const [manualBusy, setManualBusy] = useState(false);
  const submitting = useRef(false);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const unlockScroll = lockBodyScroll();
    const camera = new CameraController({
      onDetected: (result) => {
        if (callbacks.current.suspended || (!continuous && detected.current)) return;
        if (!continuous) detected.current = true;
        setError('');
        return callbacks.current.onDetected(result.text, result.format);
      },
      continuous,
      onStatus: setStatus,
      onError: setError,
      onTorchAvailable: (available) => {
        setTorchAvailable(available);
        if (!available) setTorch(false);
      },
    });
    controller.current = camera;
    let initiated = false;
    const activate = () => {
      if (callbacks.current.suspended) return;
      if (!initiated && video.current) {
        initiated = true;
        void camera.start(video.current);
      } else void camera.resume();
    };
    if (document.visibilityState !== 'hidden') activate();
    const visibility = () => {
      if (document.visibilityState === 'hidden') camera.pause();
      else activate();
    };
    const pageHide = () => camera.pause();
    const pageShow = () => {
      if (document.visibilityState !== 'hidden') activate();
    };
    const keydown = (event: KeyboardEvent) => {
      if (!root.current?.contains(event.target as Node)) return;
      if (event.key === 'Escape') callbacks.current.onClose();
      if (event.key === 'Tab') {
        const fields = [
          ...(root.current?.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input, select',
          ) ?? []),
        ];
        if (event.shiftKey && document.activeElement === fields[0]) {
          event.preventDefault();
          fields.at(-1)?.focus();
        } else if (!event.shiftKey && document.activeElement === fields.at(-1)) {
          event.preventDefault();
          fields[0]?.focus();
        }
      }
    };
    root.current?.querySelector<HTMLButtonElement>('button')?.focus();
    document.addEventListener('visibilitychange', visibility);
    document.addEventListener('keydown', keydown);
    window.addEventListener('pagehide', pageHide);
    window.addEventListener('pageshow', pageShow);
    return () => {
      camera.dispose();
      if (controller.current === camera) controller.current = null;
      document.removeEventListener('visibilitychange', visibility);
      document.removeEventListener('keydown', keydown);
      window.removeEventListener('pagehide', pageHide);
      window.removeEventListener('pageshow', pageShow);
      unlockScroll();
      previous?.focus();
    };
  }, []);

  useEffect(() => {
    if (suspended) controller.current?.pause();
    else if (!manual && document.visibilityState !== 'hidden') void controller.current?.resume();
  }, [suspended, manual]);

  useEffect(() => {
    if (status !== 'scanning') {
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), 12_000);
    return () => clearTimeout(timer);
  }, [status]);

  function showManual() {
    controller.current?.stop();
    setManual(true);
    setError('');
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting.current || suspended || (!continuous && detected.current)) return;
    submitting.current = true;
    setManualBusy(true);
    try {
      const result = normalizeBarcode(code, format || undefined);
      if (!continuous) detected.current = true;
      controller.current?.stop();
      await onDetected(result.displayCode, result.format);
      if (continuous) setCode('');
    } catch (validationError) {
      setError(
        validationError instanceof Error
          ? validationError.message
          : 'Der Barcode ist ungültig. Bitte prüfe seine Ziffern.',
      );
    } finally {
      submitting.current = false;
      setManualBusy(false);
    }
  }

  return (
    <div className={`scanner-backdrop ${continuous ? 'continuous-scanner' : ''}`}>
      <section
        ref={root}
        className="barcode-scanner"
        role="dialog"
        aria-modal="true"
        aria-label={continuous ? 'Einkauf scannen' : 'Barcode scannen'}
      >
        <div className="scanner-topbar">
          <button className="scanner-icon-button" aria-label="Scanner schließen" onClick={onClose}>
            <X size={24} />
          </button>
          <h2>{continuous ? 'Im Einkauf scannen' : 'Barcode scannen'}</h2>
          {torchAvailable ? (
            <button
              className="scanner-icon-button"
              aria-label="Taschenlampe"
              aria-pressed={torch}
              onClick={() => {
                void controller.current?.setTorch(!torch).then((changed) => {
                  if (changed) setTorch(!torch);
                  else setError('Die Taschenlampe ist auf dieser Kamera nicht verfügbar.');
                });
              }}
            >
              <Flashlight size={22} />
            </button>
          ) : (
            <ScanLine size={22} aria-hidden="true" />
          )}
        </div>
        {feedback && (
          <div className={`scanner-feedback ${feedback.tone}`} role="status">
            {feedback.tone === 'success' && <Check size={27} />}
            <div>
              <strong>{feedback.title}</strong>
              {feedback.message && <span>{feedback.message}</span>}
            </div>
          </div>
        )}
        <div
          className={`scanner-preview ${manual ? 'manual' : ''} ${children ? 'has-resolution' : ''}`}
        >
          <video
            ref={video}
            autoPlay
            playsInline
            muted
            aria-label="Kameravorschau für den Barcode-Scanner"
          />
          {!manual && (
            <>
              <div className="scanner-shade" />
              <div className="scanner-frame" aria-hidden="true">
                <i />
                <i />
                <i />
                <i />
                <div className="scanner-line" />
              </div>
              <div className="scanner-state" role="status">
                {status === 'loading'
                  ? 'Kamera wird geöffnet …'
                  : status === 'paused'
                    ? 'Kamera pausiert'
                    : status === 'error'
                      ? 'Kamera nicht verfügbar'
                      : 'Barcode in den Rahmen halten'}
              </div>
            </>
          )}
          {manual && (
            <div className="scanner-manual-panel">
              <div className="scanner-manual-icon">
                <Keyboard size={30} />
              </div>
              <h3>Barcode eingeben</h3>
              <p>Übernimm alle Ziffern unter dem Barcode, einschließlich führender Nullen.</p>
              <form onSubmit={(event) => void submit(event)}>
                <label className="field">
                  Barcode
                  <input
                    aria-label="Barcode"
                    autoFocus
                    inputMode="numeric"
                    autoComplete="off"
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                    placeholder="z. B. 4006381333931"
                    maxLength={24}
                    required
                  />
                </label>
                <label className="field">
                  Barcodeformat
                  <select
                    aria-label="Barcodeformat"
                    value={format}
                    onChange={(event) => setFormat(event.target.value as BarcodeFormat | '')}
                  >
                    <option value="">Automatisch (EAN / UPC-A)</option>
                    <option value="EAN_13">EAN-13 · 13 Ziffern</option>
                    <option value="EAN_8">EAN-8 · 8 Ziffern</option>
                    <option value="UPC_A">UPC-A · 12 Ziffern</option>
                    <option value="UPC_E">UPC-E · 8 Ziffern</option>
                  </select>
                </label>
                <button
                  className="primary-button full"
                  disabled={!code.trim() || manualBusy || suspended}
                >
                  Code prüfen
                </button>
              </form>
            </div>
          )}
        </div>
        {children && <div className="scanner-resolution">{children}</div>}
        <div className="scanner-bottom">
          {error && (
            <p className="scanner-error" role="alert">
              {error}
            </p>
          )}
          {slow && !error && (
            <p className="scanner-tip">
              Halte den Barcode bei gutem Licht in den Rahmen. Du kannst die Ziffern auch eingeben.
            </p>
          )}
          {!manual && !suspended && (
            <button className="scanner-action" aria-label="Barcode eingeben" onClick={showManual}>
              <Keyboard size={20} /> Code eingeben
            </button>
          )}
          {continuous && !manual && !suspended && status === 'scanning' && (
            <button
              className="scanner-action scanner-repeat"
              onClick={() => {
                controller.current?.resetDuplicateGuard();
                setError('');
              }}
            >
              <RotateCcw size={17} /> Gleichen Code erneut scannen
            </button>
          )}
          {(manual || status === 'error') && !suspended && (
            <button
              className="scanner-action secondary"
              onClick={() => {
                setManual(false);
                setError('');
                setSlow(false);
                if (video.current) void controller.current?.start(video.current);
              }}
            >
              <Camera size={19} /> Kamera erneut starten
            </button>
          )}
          <p className="scanner-privacy">
            Nur der Barcode wird gelesen. Kamerabilder bleiben auf deinem Gerät.
          </p>
        </div>
      </section>
    </div>
  );
}

export default Scanner;
