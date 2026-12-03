import { describe, expect, it, vi } from 'vitest';
import {
  CameraController,
  cameraErrorMessage,
  type CameraDecoder,
  type DecoderControls,
  type DetectedBarcode,
} from '../src/client/camera';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
function media() {
  const tracks = [
    { stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() },
    { stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() },
  ];
  return { tracks, stream: { getTracks: () => tracks } as unknown as MediaStream };
}
function fixture(options: Partial<ConstructorParameters<typeof CameraController>[0]> = {}) {
  const { stream, tracks } = media();
  const video = { srcObject: null, pause: vi.fn() } as unknown as HTMLVideoElement;
  const controls: DecoderControls = { stop: vi.fn() };
  const callbacks: Array<(result?: DetectedBarcode, error?: unknown) => void> = [];
  const decoder: CameraDecoder = {
    start: vi.fn(async (_stream, _video, callback) => {
      callbacks.push(callback);
      return controls;
    }),
  };
  const getUserMedia = vi.fn(async () => stream);
  const loadDecoder = vi.fn(async () => decoder);
  const onDetected = vi.fn();
  const onError = vi.fn();
  const onStatus = vi.fn();
  const camera = new CameraController({
    getUserMedia,
    loadDecoder,
    onDetected,
    onError,
    onStatus,
    isSecureContext: () => true,
    ...options,
  });
  return {
    camera,
    video,
    stream,
    tracks,
    controls,
    callbacks,
    getUserMedia,
    loadDecoder,
    decoder,
    onDetected,
    onError,
    onStatus,
  };
}

describe('Kameralebenszyklus des Barcode-Scanners', () => {
  it('öffnet die rückseitige Kamera ohne Ton und lädt den Decoder erst beim Start', async () => {
    const f = fixture();
    expect(f.getUserMedia).not.toHaveBeenCalled();
    expect(f.loadDecoder).not.toHaveBeenCalled();
    await f.camera.start(f.video);
    expect(f.getUserMedia).toHaveBeenCalledWith({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 15 },
      },
    });
    expect(f.decoder.start).toHaveBeenCalledWith(f.stream, f.video, expect.any(Function));
    expect(f.onStatus).toHaveBeenLastCalledWith('scanning');
    await f.camera.resume();
    expect(f.getUserMedia).toHaveBeenCalledOnce();
    f.camera.dispose();
  });

  it.each([
    ['4006381333931', 'EAN_13'],
    ['96385074', 'EAN_8'],
    ['036000291452', 'UPC_A'],
    ['04252614', 'UPC_E'],
  ] as const)(
    'erkennt %s als %s genau einmal und beendet alle Tracks vor der Übergabe',
    async (text, format) => {
      const f = fixture();
      await f.camera.start(f.video);
      f.onDetected.mockImplementation(() => {
        for (const track of f.tracks) expect(track.stop).toHaveBeenCalled();
        expect(f.video.srcObject).toBeNull();
      });
      f.callbacks[0]({ text, format });
      f.callbacks[0]({ text, format });
      expect(f.onDetected).toHaveBeenCalledExactlyOnceWith({ text, format });
      expect(f.controls.stop).toHaveBeenCalledOnce();
      await f.camera.resume();
      await f.camera.resume();
      expect(f.getUserMedia).toHaveBeenCalledOnce();
    },
  );

  it('verwirft ungültige Prüfziffern und hält die Kamera für einen gültigen Scan offen', async () => {
    const f = fixture();
    await f.camera.start(f.video);
    f.callbacks[0]({ text: '4006381333932', format: 'EAN_13' });
    expect(f.onDetected).not.toHaveBeenCalled();
    expect(f.onError).toHaveBeenCalledWith(expect.stringContaining('Prüfziffer'));
    expect(f.tracks[0].stop).not.toHaveBeenCalled();
    f.callbacks[0]({ text: '4006381333931', format: 'EAN_13' });
    expect(f.onDetected).toHaveBeenCalledOnce();
  });

  it('stoppt beim Schließen Tracks, Decoder und Vorschau und ignoriert späte Ergebnisse', async () => {
    const f = fixture();
    await f.camera.start(f.video);
    f.camera.dispose();
    expect(f.controls.stop).toHaveBeenCalledOnce();
    expect(f.tracks.every((track) => track.stop.mock.calls.length === 1)).toBe(true);
    expect(f.video.srcObject).toBeNull();
    f.callbacks[0]({ text: '4006381333931', format: 'EAN_13' });
    await f.camera.start(f.video);
    expect(f.onDetected).not.toHaveBeenCalled();
    expect(f.getUserMedia).toHaveBeenCalledOnce();
  });

  it('beendet auch einen Stream, dessen Berechtigung erst nach dem Schließen erteilt wird', async () => {
    const pending = deferred<MediaStream>();
    const f = fixture({ getUserMedia: () => pending.promise });
    const opening = f.camera.start(f.video);
    await Promise.resolve();
    f.camera.dispose();
    pending.resolve(f.stream);
    await opening;
    expect(f.tracks.every((track) => track.stop.mock.calls.length === 1)).toBe(true);
    expect(f.decoder.start).not.toHaveBeenCalled();
    expect(f.video.srcObject).toBeNull();
  });

  it('pausiert vollständig im Hintergrund und startet bei Rückkehr nur einen neuen Stream', async () => {
    const second = media();
    const f = fixture();
    f.getUserMedia.mockResolvedValueOnce(f.stream).mockResolvedValueOnce(second.stream);
    await f.camera.start(f.video);
    f.camera.pause();
    expect(f.onStatus).toHaveBeenLastCalledWith('paused');
    expect(f.tracks.every((track) => track.stop.mock.calls.length === 1)).toBe(true);
    expect(f.video.srcObject).toBeNull();
    f.callbacks[0]({ text: '4006381333931', format: 'EAN_13' });
    expect(f.onDetected).not.toHaveBeenCalled();
    await f.camera.resume();
    expect(f.getUserMedia).toHaveBeenCalledTimes(2);
    expect(f.video.srcObject).toBe(second.stream);
    expect(f.loadDecoder).toHaveBeenCalledOnce();
    f.camera.dispose();
    expect(second.tracks.every((track) => track.stop.mock.calls.length === 1)).toBe(true);
  });

  it('aktiviert nach manueller Eingabe keine Kamera durch einen Vordergrundwechsel', async () => {
    const f = fixture();
    await f.camera.start(f.video);
    f.camera.stop();
    f.camera.pause();
    await f.camera.resume();
    expect(f.getUserMedia).toHaveBeenCalledOnce();
    expect(f.video.srcObject).toBeNull();
  });

  it('serialisiert einen Neustart bis verspätete Decoder-Controls freigegeben sind', async () => {
    const controlsReady = deferred<DecoderControls>();
    const lateStop = vi.fn(() => {
      f.video.srcObject = null;
    });
    const f = fixture();
    const second = media();
    f.getUserMedia.mockResolvedValueOnce(f.stream).mockResolvedValueOnce(second.stream);
    vi.mocked(f.decoder.start).mockImplementationOnce(async () => controlsReady.promise);
    const firstStart = f.camera.start(f.video);
    await vi.waitFor(() => expect(f.decoder.start).toHaveBeenCalledOnce());
    f.camera.pause();
    const resumed = f.camera.resume();
    expect(f.getUserMedia).toHaveBeenCalledOnce();
    controlsReady.resolve({ stop: lateStop });
    await Promise.all([firstStart, resumed]);
    expect(lateStop).toHaveBeenCalledOnce();
    expect(f.video.srcObject).toBe(second.stream);
    expect(f.getUserMedia).toHaveBeenCalledTimes(2);
    f.camera.dispose();
  });

  it('gibt Kamera und spätere Controls frei, wenn der Decoder bereits beim Start einen Code erkennt', async () => {
    const f = fixture();
    vi.mocked(f.decoder.start).mockImplementationOnce(async (_stream, _video, onResult) => {
      onResult({ text: '4006381333931', format: 'EAN_13' });
      return f.controls;
    });
    await f.camera.start(f.video);
    expect(f.onDetected).toHaveBeenCalledOnce();
    expect(f.controls.stop).toHaveBeenCalledOnce();
    expect(f.video.srcObject).toBeNull();
    expect(f.tracks.every((track) => track.stop.mock.calls.length >= 1)).toBe(true);
  });

  it('weist unsicheres HTTP vor jedem Kamerazugriff verständlich zurück', async () => {
    const f = fixture({ isSecureContext: () => false });
    await f.camera.start(f.video);
    expect(f.getUserMedia).not.toHaveBeenCalled();
    expect(f.onError).toHaveBeenCalledWith(expect.stringContaining('HTTPS'));
  });

  it('gibt bei einem fehlgeschlagenen Decoder-Download den erworbenen Stream frei', async () => {
    const f = fixture({
      loadDecoder: async () => {
        throw new Error('offline chunk unavailable');
      },
    });
    await f.camera.start(f.video);
    expect(f.onStatus).toHaveBeenLastCalledWith('error');
    expect(f.video.srcObject).toBeNull();
    expect(f.tracks.every((track) => track.stop.mock.calls.length === 1)).toBe(true);
    expect(f.onError).not.toHaveBeenCalledWith(expect.stringContaining('chunk'));
  });

  it('behandelt verweigerte Kameraberechtigung ohne ungefragte Vordergrund-Neustarts', async () => {
    const f = fixture({
      getUserMedia: async () => {
        throw { name: 'NotAllowedError' };
      },
    });
    await f.camera.start(f.video);
    expect(f.onError).toHaveBeenCalledWith(expect.stringContaining('nicht erlaubt'));
    const statusCalls = f.onStatus.mock.calls.length;
    f.camera.pause();
    await f.camera.resume();
    expect(f.onStatus.mock.calls.length).toBe(statusCalls);
  });

  it('meldet einen unerwarteten Stream-Abbruch und beendet den Decoder', async () => {
    const f = fixture();
    await f.camera.start(f.video);
    const ended = f.tracks[0].addEventListener.mock.calls[0][1] as () => void;
    ended();
    expect(f.onError).toHaveBeenCalledWith(expect.stringContaining('unterbrochen'));
    expect(f.onStatus).toHaveBeenLastCalledWith('error');
    expect(f.controls.stop).toHaveBeenCalledOnce();
    expect(f.video.srcObject).toBeNull();
    expect(f.tracks.every((track) => track.removeEventListener.mock.calls.length === 1)).toBe(true);
    f.camera.dispose();
  });

  it('erklärt einen Browser ohne Kamera-API und bleibt beim manuellen Fallback', async () => {
    vi.stubGlobal('navigator', {});
    try {
      const onError = vi.fn();
      const camera = new CameraController({
        onDetected: vi.fn(),
        onError,
        isSecureContext: () => true,
      });
      await camera.start({ pause: vi.fn(), srcObject: null } as unknown as HTMLVideoElement);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining('unterstützt'));
      camera.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['NotFoundError', 'keine Kamera'],
    ['NotReadableError', 'andere Kamera-Apps'],
    ['OverconstrainedError', 'unterstützt'],
    ['AbortError', 'unterbrochen'],
  ])('übersetzt %s ohne technische Details', (name, phrase) => {
    expect(cameraErrorMessage({ name, message: 'SECRET STACK' })).toContain(phrase);
    expect(cameraErrorMessage({ name, message: 'SECRET STACK' })).not.toContain('SECRET');
  });
});

describe('kontinuierliches Scannen im Einkaufsmodus', () => {
  it('scannt verschiedene Produkte mit demselben Stream und beendet ihn erst beim Schließen', async () => {
    const f = fixture({ continuous: true });
    await f.camera.start(f.video);
    f.callbacks[0]({ text: '4006381333931', format: 'EAN_13' });
    f.callbacks[0]({ text: '96385074', format: 'EAN_8' });
    expect(f.onDetected).toHaveBeenCalledTimes(2);
    expect(f.controls.stop).not.toHaveBeenCalled();
    expect(f.tracks[0].stop).not.toHaveBeenCalled();
    expect(f.video.srcObject).toBe(f.stream);
    expect(f.getUserMedia).toHaveBeenCalledOnce();
    f.camera.dispose();
    expect(f.tracks.every((track) => track.stop.mock.calls.length === 1)).toBe(true);
  });

  it('unterdrückt einen im Bild gehaltenen Code dauerhaft, bis er bewusst aus dem Rahmen genommen wird', async () => {
    let now = 0;
    const f = fixture({ continuous: true, now: () => now, sameCodeCooldownMs: 1600 });
    await f.camera.start(f.video);
    const code = { text: '4006381333931', format: 'EAN_13' } as const;
    f.callbacks[0](code);
    for (now = 250; now < 5000; now += 250) f.callbacks[0](code);
    expect(f.onDetected).toHaveBeenCalledOnce();
    // The product leaves the frame for two seconds before it is scanned again.
    now = 7000;
    f.callbacks[0](code);
    expect(f.onDetected).toHaveBeenCalledTimes(2);
    f.camera.dispose();
  });

  it('behandelt äquivalente UPC-A-/EAN-13-Darstellungen als denselben unmittelbar wiederholten Scan', async () => {
    const f = fixture({ continuous: true });
    await f.camera.start(f.video);
    f.callbacks[0]({ text: '036000291452', format: 'UPC_A' });
    f.callbacks[0]({ text: '0036000291452', format: 'EAN_13' });
    expect(f.onDetected).toHaveBeenCalledOnce();
    f.camera.dispose();
  });

  it('erlaubt auf ausdrücklichen Wunsch denselben Code erneut ohne einen Kamera-Neustart', async () => {
    const f = fixture({ continuous: true });
    await f.camera.start(f.video);
    const code = { text: '4006381333931', format: 'EAN_13' } as const;
    f.callbacks[0](code);
    f.camera.resetDuplicateGuard();
    f.callbacks[0](code);
    expect(f.onDetected).toHaveBeenCalledTimes(2);
    expect(f.getUserMedia).toHaveBeenCalledOnce();
    f.camera.dispose();
  });

  it('wartet einen laufenden Offline-Schreibvorgang ab, bevor ein weiteres Produkt verarbeitet wird', async () => {
    const action = deferred<void>();
    const f = fixture({ continuous: true });
    f.onDetected.mockReturnValueOnce(action.promise);
    await f.camera.start(f.video);
    f.callbacks[0]({ text: '4006381333931', format: 'EAN_13' });
    f.callbacks[0]({ text: '96385074', format: 'EAN_8' });
    expect(f.onDetected).toHaveBeenCalledOnce();
    action.resolve();
    await action.promise;
    await Promise.resolve();
    await Promise.resolve();
    f.callbacks[0]({ text: '96385074', format: 'EAN_8' });
    expect(f.onDetected).toHaveBeenCalledTimes(2);
    f.camera.dispose();
  });

  it('unterdrückt nach einer pausierten Auswahl denselben gehaltenen Code bis zum nächsten bewussten Scan', async () => {
    let now = 0;
    const f = fixture({ continuous: true, now: () => now });
    const second = media();
    f.getUserMedia.mockResolvedValueOnce(f.stream).mockResolvedValueOnce(second.stream);
    await f.camera.start(f.video);
    const code = { text: '4006381333931', format: 'EAN_13' } as const;
    f.callbacks[0](code);
    f.camera.pause();
    now = 9000;
    await f.camera.resume();
    f.callbacks[1](code);
    expect(f.onDetected).toHaveBeenCalledOnce();
    f.camera.resetDuplicateGuard();
    f.callbacks[1](code);
    expect(f.onDetected).toHaveBeenCalledTimes(2);
    f.camera.dispose();
  });

  it('zeigt eine Taschenlampe ausschließlich bei unterstützter Kamera und gibt sie beim Pausieren frei', async () => {
    const available = vi.fn();
    const f = fixture({ continuous: true, onTorchAvailable: available });
    const applyConstraints = vi.fn(async () => undefined);
    Object.assign(f.tracks[0], { getCapabilities: () => ({ torch: true }), applyConstraints });
    await f.camera.start(f.video);
    expect(available).toHaveBeenLastCalledWith(true);
    expect(await f.camera.setTorch(true)).toBe(true);
    expect(applyConstraints).toHaveBeenCalledWith({ advanced: [{ torch: true }] });
    f.camera.pause();
    expect(available).toHaveBeenLastCalledWith(false);
    expect(await f.camera.setTorch(true)).toBe(false);
    f.camera.dispose();
  });
});
