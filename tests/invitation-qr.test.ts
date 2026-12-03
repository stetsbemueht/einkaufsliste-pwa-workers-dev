import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readBarcodes } from 'zxing-wasm/reader';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { InvitationQr } from '../src/client/InvitationQr';
import { invitationUrl } from '../src/shared/invitation';
import { pixelsFromQrSvg, prepareQrDecoder } from './helpers/qr-svg';

const token = `${'A'.repeat(41)}-_`;
const origin = 'https://shopping.example';
const url = `${origin}/#invite=${token}`;

beforeAll(prepareQrDecoder);

function render(properties: Partial<Parameters<typeof InvitationQr>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(InvitationQr, {
      url,
      expiresAt: Date.now() + 60_000,
      onNotice: () => {},
      ...properties,
    }),
  );
}

describe('lokale persönliche Einladungs-QR-Codes', () => {
  it('dekodiert die tatsächlich gerenderte SVG-Matrix einschließlich des vollständigen Invite-Fragments', async () => {
    const network = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Kein QR-Netzwerkdienst erlaubt.'));
    try {
      const markup = render();
      expect(markup).toContain('role="img"');
      expect(markup).toContain('aria-label="Einladungs-QR-Code"');
      expect(markup).toContain('Einmal verwendbar');
      expect(markup).not.toContain('<image');
      const decoded = await readBarcodes(pixelsFromQrSvg(markup), { formats: ['QRCode'] });
      expect(decoded).toHaveLength(1);
      expect(decoded[0]).toMatchObject({ text: url, format: 'QRCode', isValid: true });
      expect(new URL(decoded[0].text).hash).toBe(`#invite=${token}`);
      expect(network).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
    }
  });

  it.each([
    [{ expiresAt: 0 }, 'abgelaufen'],
    [{ inactive: 'used' as const }, 'bereits angenommen'],
    [{ inactive: 'revoked' as const }, 'widerrufen'],
  ])(
    'zeigt für ungültig gewordene Einladungen keinen QR-Code und keinen Token (%s)',
    (properties, message) => {
      const markup = render(properties);
      expect(markup).toContain(message);
      expect(markup).toContain('role="status"');
      expect(markup).not.toContain('<svg');
      expect(markup).not.toContain(token);
      expect(markup).not.toContain('Link zum Teilen');
    },
  );

  it.each([
    `${origin}/#access=${token}`,
    `${origin}/#recovery=${token}`,
    `${origin}/#setup=${token}`,
  ])('verweigert gemeinsame Zugänge und andere Registrierungsarten (%s)', (otherLink) => {
    expect(() => invitationUrl(otherLink)).toThrow('Ungültiger Einladungslink');
    expect(() => render({ url: otherLink })).toThrow('Ungültiger Einladungslink');
  });

  it.each([
    url,
    `http://localhost:8787/#invite=${token}`,
    `http://127.0.0.1:8787/#invite=${token}`,
    `https://localhost:8787/#invite=${token}`,
  ])('akzeptiert HTTPS oder explizites lokales HTTP (%s)', (valid) => {
    expect(invitationUrl(valid)).toBe(valid);
  });

  it.each([
    `http://shopping.example/#invite=${token}`,
    `http://localhost.evil.example/#invite=${token}`,
    `ftp://shopping.example/#invite=${token}`,
    `https://user:password@shopping.example/#invite=${token}`,
    `${origin}/registration#invite=${token}`,
    `${origin}/?invite=${token}`,
    `${url}&access=${token}`,
    `${url}&invite=${token}`,
    `${origin}/#invite=${'A'.repeat(42)}`,
    `${origin}/#invite=${'A'.repeat(44)}`,
    `${origin}/#invite=${'A'.repeat(42)}!`,
    `${origin}/`,
    'kein-link',
  ])('weist unsichere oder uneindeutige Einladungsadressen zurück (%s)', (invalid) => {
    expect(() => invitationUrl(invalid)).toThrow();
  });
});
