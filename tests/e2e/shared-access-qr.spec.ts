import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

const origin = 'http://localhost:8789';
const accessLinkStorageKey = 'private-access-link';
test.use({ baseURL: origin, viewport: { width: 390, height: 844 } });

// Isolate local request budgets; the live edge sets this header itself.
test.beforeEach(async ({ context }, testInfo) => {
  await context.setExtraHTTPHeaders({
    'CF-Connecting-IP': `192.0.2.${20 + (testInfo.line % 200)}`,
  });
});

function privateLink() {
  const token = process.env.E2E_SHARED_ACCESS_TOKEN;
  if (!token) throw new Error('E2E_SHARED_ACCESS_TOKEN fehlt.');
  return `${origin}/#access=${token}`;
}

async function forbidPasskeysAndCaptureShare(page: Page) {
  await page.addInitScript(() => {
    const captured: { copied: string[]; shared: ShareData[] } = { copied: [], shared: [] };
    Object.assign(window, { qrAccessActions: captured });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => void captured.copied.push(value) },
    });
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async (value: ShareData) => void captured.shared.push(value),
    });
    for (const method of ['create', 'get'])
      Object.defineProperty(navigator.credentials, method, {
        configurable: true,
        value: () => Promise.reject(new Error('Passkey-Aufruf im Linkmodus')),
      });
  });
}

async function openShare(page: Page) {
  await page.getByRole('button', { name: 'Einstellungen', exact: true }).click();
  await page.getByRole('button', { name: 'Zugang teilen', exact: true }).click();
  const region = page.getByRole('region', { name: 'Privaten Zugang teilen', exact: true });
  await expect(region).toBeVisible();
  return region;
}

async function persistedData(page: Page) {
  return page.evaluate(async (storageKey) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('einkaufsliste-offline-v1');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const records = await new Promise<unknown[]>((resolve, reject) => {
      const request = database.transaction('users').objectStore('users').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    database.close();
    return {
      storedLink: localStorage.getItem(storageKey),
      elsewhere: JSON.stringify({
        local: Object.fromEntries(
          Object.entries(localStorage).filter(([key]) => key !== storageKey),
        ),
        session: { ...sessionStorage },
        records,
      }),
    };
  }, accessLinkStorageKey);
}

test('privater Zugang lässt sich ohne Passkey als lokaler QR-Code kopieren, teilen und auf einem zweiten Gerät öffnen', async ({
  page,
  browser,
  context,
}) => {
  await forbidPasskeysAndCaptureShare(page);
  const networkOrigins = new Set<string>();
  page.on('request', (request) => {
    if (/^https?:/u.test(request.url())) networkOrigins.add(new URL(request.url()).origin);
  });
  await page.goto(privateLink());
  await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
  expect(new URL(page.url()).hash).toBe('');
  const region = await openShare(page);
  const qr = region.getByRole('img', { name: 'Zugangs-QR-Code', exact: true });
  await expect(qr).toBeVisible();
  const link = region.getByLabel('Zugangslink zum Teilen', { exact: true });
  await expect(link).toHaveValue(privateLink());
  await expect(link).toHaveAttribute('readonly', '');
  expect(await region.locator('svg[role=img] image').count()).toBe(0);
  await expect(page.getByRole('button', { name: /Passkey|Person einladen/ })).toHaveCount(0);

  await region.getByRole('button', { name: 'Link kopieren', exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { qrAccessActions: { copied: string[] } }).qrAccessActions.copied,
      ),
    )
    .toEqual([privateLink()]);
  await region.getByRole('button', { name: 'Teilen', exact: true }).click();
  const shared = await page.evaluate(
    () =>
      (window as unknown as { qrAccessActions: { shared: ShareData[] } }).qrAccessActions.shared,
  );
  expect(shared).toHaveLength(1);
  expect(shared[0].url).toBe(privateLink());

  const downloadEvent = page.waitForEvent('download');
  await region.getByRole('button', { name: 'QR-Code speichern', exact: true }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toMatch(/\.svg$/u);
  const path = await download.path();
  if (!path) throw new Error('Lokaler QR-Download fehlt.');
  const svg = await readFile(path, 'utf8');
  expect(svg).toContain('<svg');
  expect(svg).toContain('<path');
  expect(svg).not.toMatch(/<(?:image|script|foreignObject)\b/iu);
  expect(svg).not.toMatch(/\b(?:href|src)\s*=/iu);
  await page.screenshot({ path: test.info().outputPath('privater-zugang-qr.png'), fullPage: true });

  await page.getByRole('button', { name: 'Liste', exact: true }).click();
  const reopened = await openShare(page);
  await expect(reopened.getByRole('img', { name: 'Zugangs-QR-Code', exact: true })).toBeVisible();
  await expect(reopened.getByLabel('Zugangslink zum Teilen', { exact: true })).toHaveValue(
    privateLink(),
  );
  const stored = await persistedData(page);
  expect(stored.storedLink).toBe(privateLink());
  expect(stored.elsewhere).not.toContain(process.env.E2E_SHARED_ACCESS_TOKEN);
  const backup = await page.request.get(`${origin}/api/backup`);
  expect(backup.status()).toBe(200);
  expect(JSON.stringify(await backup.json())).not.toContain(process.env.E2E_SHARED_ACCESS_TOKEN);
  expect([...networkOrigins]).toEqual([origin]);

  // Cached app and verified link must survive a full reload without a network.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await expect
    .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
    .toBe(true);
  await context.setOffline(true);
  await page.reload();
  const offline = await openShare(page);
  await expect(offline.getByRole('img', { name: 'Zugangs-QR-Code', exact: true })).toBeVisible();
  await expect(offline.getByLabel('Zugangslink zum Teilen', { exact: true })).toHaveValue(
    privateLink(),
  );
  expect((await persistedData(page)).storedLink).toBe(privateLink());
  await context.setOffline(false);

  const other = await browser.newContext({ baseURL: origin });
  try {
    const recipient = await other.newPage();
    await forbidPasskeysAndCaptureShare(recipient);
    await recipient.goto(shared[0].url!);
    await expect(
      recipient.getByRole('heading', { name: 'Einkaufsliste', exact: true }),
    ).toBeVisible();
    expect(new URL(recipient.url()).hash).toBe('');
    const identities = await Promise.all(
      [page, recipient].map((current) =>
        current.evaluate(async () => {
          const response = await fetch('/api/me');
          return (await response.json()) as { user: { id: string; authMode: string } };
        }),
      ),
    );
    expect(identities[0].user.id).toBe(identities[1].user.id);
    expect(identities[1].user.authMode).toBe('shared-link');
  } finally {
    await other.close();
  }

  await page
    .getByRole('button', { name: 'Zugang auf diesem Gerät entfernen', exact: true })
    .click();
  await page.getByRole('button', { name: 'Zugang entfernen', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Eure Einkaufsliste', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('img', { name: 'Zugangs-QR-Code', exact: true })).toHaveCount(0);
  const afterLogout = await persistedData(page);
  expect(afterLogout.storedLink).toBeNull();
  expect(JSON.stringify(afterLogout)).not.toContain(process.env.E2E_SHARED_ACCESS_TOKEN);
  // The browser keeps its own session after sharing; only this explicit logout removed it.
  expect(
    (await context.cookies()).filter((cookie) => /einkauf_session$/u.test(cookie.name)),
  ).toHaveLength(0);
});

test.describe('Online-Pr?fungen mit verl?sslich abgefangenen API-Antworten', () => {
  test.use({ serviceWorkers: 'block' });
  test('nach Neuladen wird der gespeicherte private Link ohne erneute Eingabe und ohne Sitzungswechsel überprüft', async ({
    page,
    context,
  }) => {
    await forbidPasskeysAndCaptureShare(page);
    await page.goto(privateLink());
    await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
    const sessionBefore = (await context.cookies()).find((cookie) =>
      /einkauf_session$/u.test(cookie.name),
    );
    expect(sessionBefore).toBeDefined();
    await page.reload();
    const checkedStored = page.waitForResponse(
      (response) => response.url() === `${origin}/api/access/verify`,
    );
    const region = await openShare(page);
    const qr = region.getByRole('img', { name: 'Zugangs-QR-Code', exact: true });
    const storedResponse = await checkedStored;
    expect(storedResponse.status()).toBe(200);
    expect((await storedResponse.allHeaders())['set-cookie']).toBeUndefined();
    await expect(qr).toBeVisible();
    await expect(region.getByLabel('Zugangslink zum Teilen', { exact: true })).toHaveValue(
      privateLink(),
    );
    expect(
      (await context.cookies()).find((cookie) => /einkauf_session$/u.test(cookie.name)),
    ).toEqual(sessionBefore);
    expect((await persistedData(page)).storedLink).toBe(privateLink());

    await region.getByRole('button', { name: 'Anderen Link verwenden', exact: true }).click();
    await expect(qr).toHaveCount(0);
    expect((await persistedData(page)).storedLink).toBeNull();
    const input = region.getByLabel('Privater Zugangslink', { exact: true });
    await expect(input).toBeVisible();
    const button = region.getByRole('button', { name: 'QR-Code anzeigen', exact: true });
    let verifications = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/access/verify') verifications++;
    });
    await input.fill(`https://other.example/#access=${process.env.E2E_SHARED_ACCESS_TOKEN}`);
    await button.click();
    await expect(region.getByRole('alert')).toBeVisible();
    await expect(qr).toHaveCount(0);
    expect(verifications).toBe(0);

    await input.fill(`${origin}/#access=${'x'.repeat(43)}`);
    const denied = page.waitForResponse(
      (response) => response.url() === `${origin}/api/access/verify`,
    );
    await button.click();
    expect((await denied).status()).toBe(403);
    await expect(region.getByRole('alert')).toBeVisible();
    await expect(qr).toHaveCount(0);

    await input.fill(privateLink());
    const verified = page.waitForResponse(
      (response) => response.url() === `${origin}/api/access/verify`,
    );
    await button.click();
    const response = await verified;
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({ valid: true });
    expect((await response.allHeaders())['set-cookie']).toBeUndefined();
    await expect(qr).toBeVisible();
    await expect(region.getByLabel('Zugangslink zum Teilen', { exact: true })).toHaveValue(
      privateLink(),
    );
    expect(
      (await context.cookies()).find((cookie) => /einkauf_session$/u.test(cookie.name)),
    ).toEqual(sessionBefore);
    const restored = await persistedData(page);
    expect(restored.storedLink).toBe(privateLink());
    expect(restored.elsewhere).not.toContain(process.env.E2E_SHARED_ACCESS_TOKEN);
    await region.getByRole('button', { name: 'Anderen Link verwenden', exact: true }).click();
    await expect(qr).toHaveCount(0);
    await expect(input).toHaveValue('');
    expect((await persistedData(page)).storedLink).toBeNull();
  });

  for (const format of ['code', 'copied-link'] as const) {
    test(`QR-Code anzeigen akzeptiert ${format === 'code' ? 'den reinen Zugangscode' : 'einen kopierten Markdown-Link mit unsichtbaren Zeichen'} und merkt den kanonischen Link`, async ({
      page,
      context,
    }) => {
      await forbidPasskeysAndCaptureShare(page);
      await page.goto(privateLink());
      await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
      const region = await openShare(page);
      const qr = region.getByRole('img', { name: 'Zugangs-QR-Code', exact: true });
      await expect(qr).toBeVisible();
      const sessionBefore = (await context.cookies()).find((cookie) =>
        /einkauf_session$/u.test(cookie.name),
      );
      expect(sessionBefore).toBeDefined();

      await region.getByRole('button', { name: 'Anderen Link verwenden', exact: true }).click();
      await expect(qr).toHaveCount(0);
      expect((await persistedData(page)).storedLink).toBeNull();
      const token = process.env.E2E_SHARED_ACCESS_TOKEN!;
      const input =
        format === 'code'
          ? `  ${token}  `
          : `[Einkaufsliste](\u200b${privateLink().replace(token, `${token.slice(0, 17)}\u2060${token.slice(17)}`)})`;
      await region.getByLabel('Privater Zugangslink', { exact: true }).fill(input);
      const verified = page.waitForResponse(
        (response) => response.url() === `${origin}/api/access/verify`,
      );
      await region.getByRole('button', { name: 'QR-Code anzeigen', exact: true }).click();
      const response = await verified;
      expect(response.status()).toBe(200);
      expect(response.request().postDataJSON()).toEqual({ token });
      expect((await response.allHeaders())['set-cookie']).toBeUndefined();
      await expect(qr).toBeVisible();
      await expect(region.getByLabel('Zugangslink zum Teilen', { exact: true })).toHaveValue(
        privateLink(),
      );
      expect((await persistedData(page)).storedLink).toBe(privateLink());
      expect((await persistedData(page)).elsewhere).not.toContain(token);
      expect(
        (await context.cookies()).find((cookie) => /einkauf_session$/u.test(cookie.name)),
      ).toEqual(sessionBefore);

      await page.reload();
      const reopened = await openShare(page);
      await expect(
        reopened.getByRole('img', { name: 'Zugangs-QR-Code', exact: true }),
      ).toBeVisible();
      await expect(reopened.getByLabel('Privater Zugangslink', { exact: true })).toHaveCount(0);
      await expect(reopened.getByLabel('Zugangslink zum Teilen', { exact: true })).toHaveValue(
        privateLink(),
      );
      expect((await persistedData(page)).storedLink).toBe(privateLink());
    });
  }

  test('ein ersetzter gespeicherter Link wird nach seiner Online-Prüfung entfernt und nicht mehr als QR angezeigt', async ({
    page,
  }) => {
    await page.goto(privateLink());
    await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
    expect((await persistedData(page)).storedLink).toBe(privateLink());
    await page.reload();
    await page.route('**/api/access/verify', (route) =>
      route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Der private Zugangslink ist ungültig oder wurde ersetzt.' }),
      }),
    );
    const rejected = page.waitForResponse(
      (response) => response.url() === `${origin}/api/access/verify`,
    );
    const region = await openShare(page);
    expect((await rejected).status()).toBe(403);
    await expect(region.getByRole('alert')).toBeVisible();
    await expect(region.getByRole('img', { name: 'Zugangs-QR-Code', exact: true })).toHaveCount(0);
    expect((await persistedData(page)).storedLink).toBeNull();
    await expect(region.getByLabel('Privater Zugangslink', { exact: true })).toBeVisible();
    await page.reload();
    const reopened = await openShare(page);
    await expect(reopened.getByRole('img', { name: 'Zugangs-QR-Code', exact: true })).toHaveCount(
      0,
    );
    expect((await persistedData(page)).storedLink).toBeNull();
  });

  test('eine verlorene Gerätesitzung wird mit dem gespeicherten Link ohne erneute Eingabe geöffnet', async ({
    page,
    context,
  }) => {
    await page.goto(privateLink());
    await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
    const previousSession = (await context.cookies()).find((cookie) =>
      /einkauf_session$/u.test(cookie.name),
    );
    expect(previousSession).toBeDefined();
    expect((await persistedData(page)).storedLink).toBe(privateLink());
    await context.clearCookies();
    const authenticated = page.waitForResponse(
      (response) => response.url() === `${origin}/api/auth/shared-login`,
    );
    await page.reload();
    expect((await authenticated).status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
    const region = await openShare(page);
    await expect(region.getByRole('img', { name: 'Zugangs-QR-Code', exact: true })).toBeVisible();
    await expect(region.getByLabel('Zugangslink zum Teilen', { exact: true })).toHaveValue(
      privateLink(),
    );
    expect((await persistedData(page)).storedLink).toBe(privateLink());
    const renewedSession = (await context.cookies()).find((cookie) =>
      /einkauf_session$/u.test(cookie.name),
    );
    expect(renewedSession).toBeDefined();
    expect(renewedSession?.value).not.toBe(previousSession?.value);
  });

  test('eine abgelaufene Sitzung mit inzwischen ersetztem Link entfernt den alten gespeicherten Zugang ohne Anmeldeschleife', async ({
    page,
  }) => {
    await page.goto(privateLink());
    await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
    await page.route('**/api/access/verify', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Der Zugang ist abgelaufen. Bitte erneut anmelden.' }),
      }),
    );
    let retries = 0;
    await page.route('**/api/auth/shared-login', (route) => {
      retries++;
      return route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Der private Zugangslink ist ungültig oder wurde ersetzt.' }),
      });
    });
    await page.reload();
    const rejected = page.waitForResponse(
      (response) => response.url() === `${origin}/api/auth/shared-login`,
    );
    await openShare(page);
    expect((await rejected).status()).toBe(403);
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('private-access-link')))
      .toBeNull();
    await expect(page.getByRole('img', { name: 'Zugangs-QR-Code', exact: true })).toHaveCount(0);
    const signIn = page.getByRole('dialog', { name: 'Zugang öffnen', exact: true });
    await expect(signIn.getByRole('alert')).toContainText('ungültig oder wurde ersetzt');
    await expect(signIn.getByLabel('Privater Zugangslink', { exact: true })).toHaveValue('');
    // Re-rendering the rejected form must not issue another automatic attempt.
    await signIn.getByLabel('Privater Zugangslink', { exact: true }).focus();
    await expect(signIn.getByRole('button', { name: 'Zugang öffnen', exact: true })).toBeDisabled();
    expect(retries).toBe(1);
  });

  test('nach abgebrochener erneuter Anmeldung öffnet bewusstes Prüfen den Zugang ein weiteres Mal', async ({
    page,
  }) => {
    await page.goto(privateLink());
    await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
    await page.route('**/api/access/verify', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Der Zugang ist abgelaufen. Bitte erneut anmelden.' }),
      }),
    );
    let attempts = 0;
    await page.route('**/api/auth/shared-login', (route) => {
      attempts++;
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Vorübergehend nicht erreichbar.' }),
      });
    });
    await page.reload();
    const firstAttempt = page.waitForResponse(
      (response) => response.url() === `${origin}/api/auth/shared-login`,
    );
    const region = await openShare(page);
    expect((await firstAttempt).status()).toBe(503);
    const signIn = page.getByRole('dialog', { name: 'Zugang öffnen', exact: true });
    await expect(signIn.getByRole('alert')).toContainText('Vorübergehend nicht erreichbar');
    expect(attempts).toBe(1);
    expect((await persistedData(page)).storedLink).toBe(privateLink());

    await signIn.getByRole('button', { name: 'Schließen', exact: true }).click();
    await expect(signIn).toHaveCount(0);
    const secondAttempt = page.waitForResponse(
      (response) => response.url() === `${origin}/api/auth/shared-login`,
    );
    await region.getByRole('button', { name: 'Erneut prüfen', exact: true }).click();
    expect((await secondAttempt).status()).toBe(503);
    await expect(signIn.getByRole('alert')).toContainText('Vorübergehend nicht erreichbar');
    expect(attempts).toBe(2);
    expect((await persistedData(page)).storedLink).toBe(privateLink());
    await expect(page.getByRole('img', { name: 'Zugangs-QR-Code', exact: true })).toHaveCount(0);
  });

  for (const failure of ['server', 'network'] as const) {
    test(`ein vorübergehender ${failure === 'server' ? 'Serverfehler' : 'Netzwerkfehler'} löscht den gespeicherten Zugangslink nicht`, async ({
      page,
    }) => {
      await page.goto(privateLink());
      await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
      await page.reload();
      await page.route('**/api/access/verify', (route) =>
        failure === 'server'
          ? route.fulfill({
              status: 503,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'Vorübergehend nicht erreichbar.' }),
            })
          : route.abort('internetdisconnected'),
      );
      const region = await openShare(page);
      await expect(region.getByRole('alert')).toBeVisible();
      expect((await persistedData(page)).storedLink).toBe(privateLink());
      await page.unroute('**/api/access/verify');
      await page.reload();
      const recovered = await openShare(page);
      await expect(
        recovered.getByRole('img', { name: 'Zugangs-QR-Code', exact: true }),
      ).toBeVisible();
      await expect(recovered.getByLabel('Zugangslink zum Teilen', { exact: true })).toHaveValue(
        privateLink(),
      );
      expect((await persistedData(page)).storedLink).toBe(privateLink());
    });
  }
});
