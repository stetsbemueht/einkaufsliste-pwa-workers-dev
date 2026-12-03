import { normalizeBarcode, normalizeDecodedBarcode, type BarcodeFormat } from '../shared/product';

export interface DetectedBarcode {
  text: string;
  format: BarcodeFormat;
}
export interface DecoderControls {
  stop(): void | Promise<void>;
}
export interface CameraDecoder {
  start(
    stream: MediaStream,
    video: HTMLVideoElement,
    onResult: (result?: DetectedBarcode, error?: unknown) => void,
  ): Promise<DecoderControls>;
}
export type CameraStatus = 'loading' | 'scanning' | 'paused' | 'stopped' | 'error';
export interface CameraOptions {
  onDetected: (barcode: DetectedBarcode) => void | Promise<void>;
  onStatus?: (status: CameraStatus) => void;
  onError?: (message: string) => void;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  loadDecoder?: () => Promise<CameraDecoder>;
  isSecureContext?: () => boolean;
  continuous?: boolean;
  sameCodeCooldownMs?: number;
  now?: () => number;
  onTorchAvailable?: (available: boolean) => void;
}

export function cameraErrorMessage(error: unknown): string {
  const name = error && typeof error === 'object' && 'name' in error ? error.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return 'Der Kamerazugriff wurde nicht erlaubt. Du kannst ihn in den Browser-Einstellungen freigeben oder den Code eingeben.';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'Es wurde keine Kamera gefunden. Gib den Barcode stattdessen ein.';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'Die Kamera ist gerade nicht verfügbar. Schließe andere Kamera-Apps und versuche es erneut.';
    case 'OverconstrainedError':
      return 'Diese Kamera unterstützt die gewünschte Aufnahme nicht. Gib den Code ein oder versuche es erneut.';
    case 'AbortError':
      return 'Die Kamera wurde unterbrochen. Du kannst sie erneut starten oder den Code eingeben.';
    default:
      return 'Die Kamera konnte nicht gestartet werden. Du kannst den Barcode weiterhin eingeben.';
  }
}

/** The self-hosted ZXing-C++ reader is instantiated only after opening the scanner. */
export async function loadBarcodeDecoder(): Promise<CameraDecoder> {
  const [{ prepareZXingModule, readBarcodes }, { default: wasmUrl }] = await Promise.all([
    import('zxing-wasm/reader'),
    import('zxing-wasm/reader/zxing_reader.wasm?url'),
  ]);
  await prepareZXingModule({
    overrides: {
      locateFile: (path: string, prefix: string) =>
        path.endsWith('.wasm') ? wasmUrl : prefix + path,
    },
    fireImmediately: true,
  });
  const formats: Record<string, BarcodeFormat> = {
    EAN13: 'EAN_13',
    EAN8: 'EAN_8',
    UPCA: 'UPC_A',
    UPCE: 'UPC_E',
    'EAN-13': 'EAN_13',
    'EAN-8': 'EAN_8',
    'UPC-A': 'UPC_A',
    'UPC-E': 'UPC_E',
  };
  return {
    async start(stream, video, onResult) {
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('Canvas unavailable');
      video.srcObject = stream;
      await video.play();
      const scan = async () => {
        if (stopped) return;
        try {
          if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
            const scale = Math.min(1, 960 / video.videoWidth);
            canvas.width = Math.round(video.videoWidth * scale);
            canvas.height = Math.round(video.videoHeight * scale);
            context.drawImage(video, 0, 0, canvas.width, canvas.height);
            const results = await readBarcodes(
              context.getImageData(0, 0, canvas.width, canvas.height),
              {
                formats: ['EAN13', 'EAN8', 'UPCA', 'UPCE'],
                tryHarder: false,
                maxNumberOfSymbols: 1,
                returnErrors: true,
              },
            );
            if (stopped) return;
            const result = results[0];
            if (result?.isValid) {
              const format = formats[result.format];
              if (format) {
                const code = normalizeDecodedBarcode(result.text, format);
                onResult({ text: code.displayCode, format: code.format });
              } else onResult(undefined, { name: 'UnsupportedBarcodeFormat' });
            } else if (result) onResult(undefined, { name: 'ChecksumException' });
            else onResult(undefined, { name: 'NotFoundException' });
          }
        } catch {
          if (!stopped) onResult(undefined, { name: 'FormatException' });
        }
        if (!stopped) timer = setTimeout(() => void scan(), 250);
      };
      timer = setTimeout(() => void scan(), 0);
      return {
        stop() {
          stopped = true;
          if (timer) clearTimeout(timer);
        },
      };
    },
  };
}

/**
 * Owns every stream acquired during this scan, including streams whose permission
 * promise finishes after close/background. A generation suppresses late decodes.
 */
export class CameraController {
  private stream: MediaStream | null = null;
  private controls: DecoderControls | null = null;
  private video: HTMLVideoElement | null = null;
  private generation = 0;
  private disposed = false;
  private completed = false;
  private requested = false;
  private paused = false;
  private decoderPromise?: Promise<CameraDecoder>;
  private pendingStart: Promise<void> = Promise.resolve();
  private endedListeners: Array<{ track: MediaStreamTrack; listener: () => void }> = [];
  private lastBarcode: string | null = null;
  private lastSeenAt = 0;
  private processing = false;

  constructor(private readonly options: CameraOptions) {}

  async start(video: HTMLVideoElement): Promise<void> {
    if (this.disposed || this.completed) return;
    this.requested = true;
    this.paused = false;
    if (this.options.continuous && this.lastBarcode)
      this.lastSeenAt = (this.options.now ?? Date.now)();
    const generation = ++this.generation;
    this.release();
    this.video = video;
    // ZXing clears the preview when its asynchronous startup is stopped. Queue
    // starts so stale controls cannot clear a newer stream on the same element.
    const task = this.pendingStart.then(() => this.open(video, generation));
    this.pendingStart = task.catch(() => undefined);
    await task;
  }

  private async open(video: HTMLVideoElement, generation: number): Promise<void> {
    if (!this.current(generation)) return;
    const secure = this.options.isSecureContext?.() ?? globalThis.isSecureContext;
    if (!secure) {
      this.fail(
        'Zum Scannen ist eine sichere HTTPS-Verbindung erforderlich. Du kannst den Code auch eingeben.',
      );
      return;
    }
    const getUserMedia =
      this.options.getUserMedia ??
      (typeof navigator !== 'undefined' &&
        navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices));
    if (!getUserMedia) {
      this.fail(
        'Dieser Browser unterstützt den Kamerazugriff nicht. Öffne die App in Safari oder gib den Code ein.',
      );
      return;
    }
    this.options.onStatus?.('loading');
    try {
      // Do not wait for the decoder download before asking for the camera. Both
      // were triggered by the user's explicit scanner action.
      const decoderPromise = (this.decoderPromise ??= (
        this.options.loadDecoder ?? loadBarcodeDecoder
      )());
      // A failed download may be retried when the user asks to restart.
      void decoderPromise.catch(() => {
        if (this.decoderPromise === decoderPromise) this.decoderPromise = undefined;
      });
      const stream = await getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 15 },
        },
      });
      if (!this.current(generation)) {
        this.stopTracks(stream);
        return;
      }
      this.stream = stream;
      this.options.onTorchAvailable?.(this.torchTrack() !== null);
      for (const track of stream.getTracks()) {
        const listener = () => {
          if (!this.current(generation)) return;
          ++this.generation;
          this.release();
          this.fail(
            'Die Kamera wurde unterbrochen. Du kannst sie erneut starten oder den Code eingeben.',
          );
        };
        track.addEventListener?.('ended', listener, { once: true });
        this.endedListeners.push({ track, listener });
      }
      // Retain control over the preview even if the decoder is still loading.
      video.srcObject = stream;
      const decoder = await decoderPromise;
      if (!this.current(generation)) {
        this.stopTracks(stream);
        return;
      }
      const controls = await decoder.start(stream, video, (result, error) => {
        if (!this.current(generation)) return;
        if (result) {
          let normalized: ReturnType<typeof normalizeBarcode>;
          try {
            normalized = normalizeBarcode(result.text, result.format);
          } catch (validationError) {
            this.options.onError?.(
              validationError instanceof Error
                ? validationError.message
                : 'Der Barcode hat keine gültige Prüfziffer. Bitte erneut scannen.',
            );
            return;
          }
          if (this.processing) return;
          if (this.options.continuous) {
            const now = (this.options.now ?? Date.now)();
            const repeated =
              this.lastBarcode === normalized.barcode &&
              now - this.lastSeenAt < (this.options.sameCodeCooldownMs ?? 1600);
            // Holding one symbol in view must not repeatedly fire when a timer
            // expires. Removing it for the cooldown or the explicit button does.
            this.lastSeenAt = now;
            if (repeated) return;
            this.lastBarcode = normalized.barcode;
          } else {
            this.completed = true;
            this.requested = false;
            ++this.generation;
            this.release();
            this.options.onStatus?.('stopped');
          }
          try {
            this.processing = true;
            const action = this.options.onDetected({
              text: normalized.displayCode,
              format: normalized.format,
            });
            if (action && typeof action.then === 'function') {
              void action
                .catch(() =>
                  this.options.onError?.(
                    'Die Scan-Aktion konnte nicht gespeichert werden. Bitte versuche es erneut.',
                  ),
                )
                .finally(() => {
                  this.processing = false;
                });
            } else this.processing = false;
          } catch {
            this.processing = false;
            this.options.onError?.(
              'Die Scan-Aktion konnte nicht gespeichert werden. Bitte versuche es erneut.',
            );
          }
        } else {
          const name = error && typeof error === 'object' && 'name' in error ? error.name : '';
          if (name === 'ChecksumException')
            this.options.onError?.(
              'Der Code ist noch nicht vollständig lesbar oder seine Prüfziffer ist ungültig. Halte ihn ruhig im Rahmen.',
            );
          else if (name === 'FormatException' || name === 'UnsupportedBarcodeFormat')
            this.options.onError?.(
              'Dieses Barcodeformat wird nicht unterstützt. Verwende EAN-13, EAN-8, UPC-A oder UPC-E.',
            );
          // NotFoundException means a normal frame with no readable code.
        }
      });
      if (!this.current(generation)) {
        void Promise.resolve(controls.stop()).catch(() => undefined);
        this.stopTracks(stream);
        return;
      }
      this.controls = controls;
      this.options.onStatus?.('scanning');
    } catch (error) {
      if (!this.current(generation)) return;
      this.release();
      this.fail(cameraErrorMessage(error));
    }
  }

  pause(): void {
    if (this.disposed || this.completed || !this.requested || this.paused) return;
    this.paused = true;
    ++this.generation;
    this.release();
    this.options.onStatus?.('paused');
  }

  resume(): Promise<void> {
    if (!this.disposed && !this.completed && this.requested && this.paused && this.video)
      return this.start(this.video);
    return Promise.resolve();
  }

  stop(): void {
    this.requested = false;
    this.paused = false;
    ++this.generation;
    this.release();
    this.options.onStatus?.('stopped');
  }

  /** Explicit user intent to scan the same product again; no camera restart. */
  resetDuplicateGuard(): void {
    this.lastBarcode = null;
    this.lastSeenAt = 0;
  }

  async setTorch(enabled: boolean): Promise<boolean> {
    const track = this.torchTrack();
    if (!track) return false;
    try {
      await track.applyConstraints({ advanced: [{ torch: enabled } as MediaTrackConstraintSet] });
      return true;
    } catch {
      return false;
    }
  }

  private torchTrack(): MediaStreamTrack | null {
    for (const track of this.stream?.getTracks() ?? []) {
      try {
        const capabilities = track.getCapabilities?.() as
          (MediaTrackCapabilities & { torch?: boolean }) | undefined;
        if (capabilities?.torch && typeof track.applyConstraints === 'function') return track;
      } catch {
        /* Safari can omit draft capabilities. */
      }
    }
    return null;
  }

  dispose(): void {
    this.disposed = true;
    this.requested = false;
    this.paused = false;
    ++this.generation;
    this.release();
    this.video = null;
  }

  private current(generation: number): boolean {
    return !this.disposed && !this.completed && this.requested && generation === this.generation;
  }

  private release(): void {
    this.options.onTorchAvailable?.(false);
    for (const { track, listener } of this.endedListeners)
      track.removeEventListener?.('ended', listener);
    this.endedListeners = [];
    const controls = this.controls;
    this.controls = null;
    if (controls) {
      try {
        void Promise.resolve(controls.stop()).catch(() => undefined);
      } catch {
        /* Already stopped. */
      }
    }
    if (this.stream) this.stopTracks(this.stream);
    this.stream = null;
    if (this.video) {
      try {
        this.video.pause();
      } catch {
        /* Detached previews can already be paused. */
      }
      this.video.srcObject = null;
    }
  }

  private stopTracks(stream: MediaStream): void {
    for (const track of stream.getTracks()) track.stop();
  }

  private fail(message: string): void {
    this.requested = false;
    this.options.onStatus?.('error');
    this.options.onError?.(message);
  }
}
