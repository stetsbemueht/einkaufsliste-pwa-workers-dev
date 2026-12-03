import { describe, expect, it } from 'vitest';
import { accessLinkFromInput, sharedAccessUrl } from '../src/shared/access';

const origin = 'https://shopping.example';
const token = `${'Az0'.repeat(13)}Bc-_`;
const url = `${origin}/#access=${token}`;

describe('private Zugangseingabe', () => {
  it.each([
    token,
    `  ${token}  `,
    url,
    `  ${url}  `,
    `${token}.`,
    `${url}.`,
    `[Privaten Zugang öffnen](${url})`,
    `[Privaten Zugang öffnen](${url}).`,
    `[Privaten Zugang öffnen](${url}.)`,
    `<${url}>`,
    `<${url}>.`,
    `<${url}.>`,
    `${origin}/#access=${token.slice(0, 20)}\r\n${token.slice(20)}`,
    `${token.slice(0, 20)}\n\t${token.slice(20)}`,
    `${origin}/\u200B#access=${token.slice(0, 20)}\u200C\u200D\u2060\uFEFF${token.slice(20)}`,
  ])('erkennt genau einen Link oder Code trotz Kopierformatierung (%s)', (input) => {
    expect(accessLinkFromInput(input, origin)).toBe(url);
  });

  it.each(['http://localhost:8787', 'http://127.0.0.1:8787', 'https://localhost:8787'])(
    'behält die Origin für lokale Entwicklung bei (%s)',
    (localOrigin) => {
      expect(accessLinkFromInput(token, localOrigin)).toBe(`${localOrigin}/#access=${token}`);
      expect(accessLinkFromInput(`${localOrigin}/#access=${token}`, localOrigin)).toBe(
        `${localOrigin}/#access=${token}`,
      );
    },
  );

  it('erhält Großschreibung, Bindestriche und Unterstriche im Zugangscode', () => {
    expect(new URL(accessLinkFromInput(token, origin)).hash).toBe(`#access=${token}`);
  });

  it('kanonisiert die zulässige URL-Kodierung ohne Änderung des Zugangscodes', () => {
    expect(accessLinkFromInput(url.replace('-_', '%2D%5F'), origin)).toBe(url);
  });

  it.each([
    `https://another.example/#access=${token}`,
    `https://shopping.example.evil.example/#access=${token}`,
    `https://shopping.example:8443/#access=${token}`,
    `http://shopping.example/#access=${token}`,
    `[Link](https://another.example/#access=${token})`,
    `<https://another.example/#access=${token}>`,
  ])('weist fremde Origins ab, statt ihren Code zu übernehmen (%s)', (input) => {
    expect(() => accessLinkFromInput(input, origin)).toThrow('anderen Einkaufsliste');
  });

  it.each([
    '',
    '  ',
    token.slice(1),
    `${token}A`,
    `${token.slice(0, 20)} ${token.slice(20)}`,
    token.replace('-', '–'),
    `${token}..`,
    `${url}..`,
    `Dein Link: ${url}`,
    `[Link](${url}) und ${url}`,
    `[Erster](${url}) [Zweiter](${url})`,
    `<${url}> <${url}>`,
    `${url}\n${url}`,
    `"${url}"`,
    `${origin}/`,
    `${origin}/?access=${token}`,
    `${origin}/other#access=${token}`,
    `${origin}/?tracking=1#access=${token}`,
    `${url}&access=${token}`,
    `${url}&other=value`,
    `${origin}/#invite=${token}`,
    `${origin}/#setup=${token}`,
    `${origin}/#recovery=${token}`,
    `https://username:password@shopping.example/#access=${token}`,
    `ftp://shopping.example/#access=${token}`,
    `javascript:alert('${token}')`,
    `[Link](javascript:alert('${token}'))`,
  ])('verweigert unvollständige, mehrdeutige oder unsichere Eingaben (%s)', (input) => {
    expect(() => accessLinkFromInput(input, origin)).toThrow('43-stelligen Zugangscode');
  });

  it.each([`https://another.example/#access=${token}`, `${url}&extra=secret`, `Text ${token}`])(
    'gibt keine Geheimnisse oder Eingaben in Fehlermeldungen aus (%s)',
    (input) => {
      let message = '';
      try {
        accessLinkFromInput(input, origin);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain(token);
      expect(message).not.toContain('another.example');
      expect(message).not.toContain(input);
    },
  );

  it('lässt den strengen Speicher-/QR-Validator unverändert', () => {
    for (const input of [token, `${url}.`, `[Link](${url})`, `${url}\u200B`])
      expect(() => sharedAccessUrl(input, origin)).toThrow('vollständigen privaten Zugangslink');
    expect(sharedAccessUrl(url, origin)).toBe(url);
  });
});
