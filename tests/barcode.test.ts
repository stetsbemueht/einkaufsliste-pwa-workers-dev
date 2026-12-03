import { describe, expect, it } from 'vitest';
import { expandUPCE, normalizeBarcode, validCheckDigit } from '../src/shared/product';

describe('EAN-/UPC-Prüfung und sichere GTIN-Normalisierung', () => {
  it.each([
    ['4006381333931', 'EAN_13', '04006381333931'],
    ['96385074', 'EAN_8', '00000096385074'],
    ['036000291452', 'UPC_A', '00036000291452'],
    ['01234558', 'UPC_E', '00012345000058'],
  ] as const)('validiert %s (%s) und erhält führende Nullen', (code, format, canonical) => {
    expect(normalizeBarcode(code, format)).toEqual({
      barcode: canonical,
      format,
      displayCode: code,
    });
  });

  it('gleicht UPC-A nur mit den äquivalenten EAN-13-/GTIN-14-Darstellungen ab', () => {
    const upca = normalizeBarcode('036000291452', 'UPC_A');
    const ean = normalizeBarcode('0036000291452', 'EAN_13');
    const gtin = normalizeBarcode('00036000291452', 'GTIN_14');
    expect(new Set([upca.barcode, ean.barcode, gtin.barcode]).size).toBe(1);
    expect(upca.displayCode).toBe('036000291452');
    expect(ean.displayCode).toBe('0036000291452');
  });

  it('prüft UPC-E anhand der expandierten UPC-A-Kennung', () => {
    expect(expandUPCE('01234558')).toBe('012345000058');
    expect(validCheckDigit('012345000058')).toBe(true);
    expect(normalizeBarcode('01234558', 'UPC_E').barcode).toBe(
      normalizeBarcode('012345000058', 'UPC_A').barcode,
    );
  });

  it('setzt achtstellige EAN-8-Codes nicht irrtümlich mit UPC-E gleich', () => {
    // Both interpretations have a valid check digit, but identify different GTINs.
    const ean8 = normalizeBarcode('01234558');
    const upce = normalizeBarcode('01234558', 'UPC_E');
    expect(ean8.format).toBe('EAN_8');
    expect(ean8.barcode).not.toBe(upce.barcode);
  });

  it.each([
    ['4006381333932', 'EAN_13'],
    ['96385075', 'EAN_8'],
    ['036000291453', 'UPC_A'],
    ['01234559', 'UPC_E'],
  ] as const)('weist eine ungültige Prüfziffer in %s zurück', (code, format) => {
    expect(() => normalizeBarcode(code, format)).toThrow(/Prüfziffer/);
  });

  it.each([
    '4006381333931<script>',
    "036000291452' OR 1=1",
    '4e12',
    '+4006381333931',
    '４００６３８１３３３９３１',
    '4006 3813 33931',
    '',
  ])('weist manipulierte oder nicht rein numerische Eingaben zurück: %s', (input) => {
    expect(() => normalizeBarcode(input)).toThrow();
  });

  it('weist falsche Längen, unbekannte Formate und nicht vergebene Nullkennungen zurück', () => {
    expect(() => normalizeBarcode('4006381333931', 'EAN_8')).toThrow(/acht|8/);
    expect(() => normalizeBarcode('123456')).toThrow(/Format/i);
    expect(() => normalizeBarcode('00000000')).toThrow(/keine gültige/);
    expect(() => normalizeBarcode('4006381333931', 'CODE_128' as never)).toThrow(/Format/i);
    expect(() => normalizeBarcode('21234558', 'UPC_E')).toThrow(/Nummernsystem/);
  });
});
