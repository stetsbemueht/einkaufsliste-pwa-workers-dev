import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readBarcodes } from 'zxing-wasm/reader';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { LinkQr } from '../src/client/LinkQr';
import { sharedAccessUrl } from '../src/shared/access';
import { pixelsFromQrSvg, prepareQrDecoder } from './helpers/qr-svg';

const token = `${'Z'.repeat(41)}-_`;
const origin = 'https://shopping.example';
const url = `${origin}/#access=${token}`;

beforeAll(prepareQrDecoder);

describe('QR-Code für den gemeinsamen privaten Zugang', () => {
  it('dekodiert das wirklich gerenderte SVG zum vollständigen Zugangslink ohne Netzwerkdienst', async () => {
    const network = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Kein QR-Netzwerkdienst erlaubt.'));
    try {
      const markup = renderToStaticMarkup(
        createElement(LinkQr, {
          url: sharedAccessUrl(url, origin),
          kind: 'access',
          onNotice: () => {},
        }),
      );
      expect(markup).toContain('aria-label="Zugangs-QR-Code"');
      expect(markup).toContain('aria-label="Zugangslink zum Teilen"');
      expect(markup).toContain('Link kopieren');
      expect(markup).toContain('QR-Code speichern');
      expect(markup).not.toContain('Passkey');
      expect(markup).not.toContain('Einmal verwendbar');
      expect(markup).not.toContain('Gültig bis');
      expect(markup).not.toContain('<image');
      const decoded = await readBarcodes(pixelsFromQrSvg(markup), { formats: ['QRCode'] });
      expect(decoded).toHaveLength(1);
      expect(decoded[0]).toMatchObject({ text: url, format: 'QRCode', isValid: true });
      expect(new URL(decoded[0].text).hash).toBe(`#access=${token}`);
      expect(network).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
    }
  });

  it.each([
    [url, origin],
    [`http://localhost:8787/#access=${token}`, 'http://localhost:8787'],
    [`http://127.0.0.1:8787/#access=${token}`, 'http://127.0.0.1:8787'],
    [`https://localhost:8787/#access=${token}`, 'https://localhost:8787'],
  ])(
    'akzeptiert ausschließlich die eigene HTTPS-Origin oder lokales HTTP (%s)',
    (value, target) => {
      expect(sharedAccessUrl(value, target)).toBe(value);
    },
  );

  it('kanonisiert den Link ohne das Geheimnis umzuschreiben', () => {
    expect(sharedAccessUrl(`  ${url}  `, origin)).toBe(url);
  });

  it.each([
    `https://another.example/#access=${token}`,
    `https://shopping.example.evil.example/#access=${token}`,
    `https://shopping.example:8443/#access=${token}`,
    `http://shopping.example/#access=${token}`,
    `http://localhost.evil.example/#access=${token}`,
    `ftp://shopping.example/#access=${token}`,
    `https://user:password@shopping.example/#access=${token}`,
    `${origin}/other#access=${token}`,
    `${origin}/?access=${token}`,
    `${url}&invite=${token}`,
    `${url}&access=${token}`,
    `${origin}/#invite=${token}`,
    `${origin}/#setup=${token}`,
    `${origin}/#recovery=${token}`,
    `${origin}/#access=${'Z'.repeat(42)}`,
    `${origin}/#access=${'Z'.repeat(44)}`,
    `${origin}/#access=${'Z'.repeat(42)}!`,
    `${origin}/`,
    'kein-link',
    token,
  ])('weist fremde, unsichere oder uneindeutige Links zurück (%s)', (invalid) => {
    expect(() => sharedAccessUrl(invalid, origin)).toThrow(
      'Bitte füge den vollständigen privaten Zugangslink dieser Einkaufsliste ein.',
    );
  });
});
