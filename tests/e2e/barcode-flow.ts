import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { SyncResponse } from '../../src/shared/model';

async function snapshot(page: Page): Promise<SyncResponse> {
  return page.evaluate(async () => (await (await fetch('/api/sync')).json()) as SyncResponse);
}

async function closeProduct(page: Page) {
  await page
    .getByRole('dialog', { name: 'Produkt hinzufügen', exact: true })
    .getByRole('button', { name: 'Schließen', exact: true })
    .click();
}

export async function barcodeFlow(context: BrowserContext, page: Page, memberPage: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.scrollTo(0, 0));
  let lookups = 0;
  await page.route('**/api/products/lookup', async (route) => {
    lookups++;
    if (lookups === 1) {
      // Expire the real server session after the camera has recognized the code.
      await page.evaluate(async () => {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
      });
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Die Sitzung ist abgelaufen. Bitte erneut anmelden.' }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        barcode: '04006381333931',
        product: null,
        cached: false,
        reason: 'not_found',
      }),
    });
  });
  await page.evaluate(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const tracks: MediaStreamTrack[] = [];
    (window as unknown as { barcodeTestTracks: MediaStreamTrack[] }).barcodeTestTracks = tracks;
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await original(constraints);
      tracks.push(...stream.getTracks());
      return stream;
    };
  });
  await page.getByRole('button', { name: 'Barcode scannen', exact: true }).click();
  const product = page.getByRole('dialog', { name: 'Produkt hinzufügen', exact: true });
  await expect(product).toBeVisible({ timeout: 30_000 });
  expect(lookups).toBe(1);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const tracks = (window as unknown as { barcodeTestTracks: MediaStreamTrack[] })
          .barcodeTestTracks;
        return tracks.length > 0 && tracks.every((track) => track.readyState === 'ended');
      }),
    )
    .toBe(true);
  await expect(product.getByLabel('Barcode', { exact: true })).toHaveValue(/4006381333931/);
  await product.getByLabel('Produktname', { exact: true }).fill('E2E Barcode-Seife');
  await product.getByLabel('Menge', { exact: true }).fill('2 Stück');
  await product.getByRole('combobox', { name: 'Kategorie', exact: true }).selectOption('drugstore');
  await product.getByRole('button', { name: 'Zur Einkaufsliste hinzufügen', exact: true }).click();
  await expect(product.getByRole('button', { name: 'Hinzugefügt', exact: true })).toBeDisabled();
  await product.getByRole('button', { name: 'Erneut anmelden', exact: true }).click();
  const signIn = page.getByRole('dialog', { name: 'Erneut anmelden', exact: true });
  await signIn.getByRole('button', { name: 'Mit Passkey anmelden', exact: true }).click();
  await expect(signIn).toHaveCount(0);
  await expect(product.getByLabel('Produktname', { exact: true })).toHaveValue('E2E Barcode-Seife');
  await expect
    .poll(async () => {
      const state = await snapshot(memberPage);
      return state.items.filter((item) => item.barcode === '04006381333931' && !item.deleted)
        .length;
    })
    .toBe(1);
  await closeProduct(page);
  await expect(
    page.getByRole('checkbox', { name: 'E2E Barcode-Seife abhaken', exact: true }),
  ).toBeVisible();

  // The decoder and known product remain usable after the app loses its network.
  await context.setOffline(true);
  // A fresh document must load both the decoder chunk and WASM from the service worker.
  await page.reload();
  await expect(
    page.getByRole('checkbox', { name: 'E2E Barcode-Seife abhaken', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Barcode scannen', exact: true }).click();
  await expect(product).toBeVisible({ timeout: 30_000 });
  await expect(product.getByLabel('Produktname', { exact: true })).toHaveValue('E2E Barcode-Seife');
  await expect(
    product.getByRole('button', { name: 'Zur Einkaufsliste hinzufügen', exact: true }),
  ).toBeEnabled();
  await product.getByRole('button', { name: 'Zur Einkaufsliste hinzufügen', exact: true }).click();
  const duplicate = page.getByRole('dialog', { name: 'Artikel bereits vorhanden', exact: true });
  await expect(duplicate).toBeVisible();
  await expect(duplicate).toContainText('Identischer Barcode');
  await duplicate.getByRole('button', { name: 'Abbrechen', exact: true }).click();
  expect(lookups).toBe(1);
  await product.screenshot({ path: test.info().outputPath('barcode-product-offline.png') });
  await closeProduct(page);

  // A refused camera still permits manual codes, checksum validation and offline creation.
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      throw new DOMException('Test permission denied', 'NotAllowedError');
    };
  });
  await page.getByRole('button', { name: 'Barcode scannen', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Kamerazugriff wurde nicht erlaubt');
  await page.getByRole('button', { name: 'Barcode eingeben', exact: true }).click();
  await page.getByLabel('Barcode', { exact: true }).fill('4006381333932');
  await page.getByRole('button', { name: 'Code prüfen', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Prüfziffer');
  await page.getByLabel('Barcode', { exact: true }).fill('036000291452');
  await page.getByRole('combobox', { name: 'Barcodeformat', exact: true }).selectOption('UPC_A');
  await page.getByRole('button', { name: 'Code prüfen', exact: true }).click();
  await expect(product).toBeVisible();
  await product.getByLabel('Produktname', { exact: true }).fill('E2E Offline-Reiniger');
  await product.getByRole('combobox', { name: 'Kategorie', exact: true }).selectOption('household');
  await product.getByRole('button', { name: 'Zur Einkaufsliste hinzufügen', exact: true }).click();
  await closeProduct(page);
  await page.reload();
  await expect(
    page.getByRole('checkbox', { name: 'E2E Offline-Reiniger abhaken', exact: true }),
  ).toBeVisible();
  await context.setOffline(false);
  await expect
    .poll(async () => {
      const state = await snapshot(memberPage);
      return {
        item: state.items.some(
          (item) => item.name === 'E2E Offline-Reiniger' && item.barcode === '00036000291452',
        ),
        product: state.products?.some(
          (entry) => entry.barcode === '00036000291452' && entry.manuallyVerified,
        ),
      };
    })
    .toEqual({ item: true, product: true });
  await page.unroute('**/api/products/lookup');
  // Correcting a catalog mapping updates the shared product without changing the shopping item.
  await page.getByRole('button', { name: 'E2E Offline-Reiniger bearbeiten', exact: true }).click();
  await page.getByRole('button', { name: 'Produktzuordnung bearbeiten', exact: true }).click();
  await product.getByLabel('Produktname', { exact: true }).fill('E2E Bestätigter Reiniger');
  await product.getByRole('button', { name: 'Produktzuordnung speichern', exact: true }).click();
  await expect
    .poll(
      async () =>
        (await snapshot(memberPage)).products?.find((entry) => entry.barcode === '00036000291452')
          ?.name,
    )
    .toBe('E2E Bestätigter Reiniger');
  await closeProduct(page);
}
