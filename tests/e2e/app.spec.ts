import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { Backup, CatalogEntry, Store, SyncResponse } from '../../src/shared/model';
import { barcodeFlow } from './barcode-flow';

async function authenticator(context: BrowserContext, page: Page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

async function api<T = Record<string, unknown>>(
  page: Page,
  path: string,
  body?: unknown,
  method?: string,
) {
  return page.evaluate(
    async ({ path, body, method }) => {
      const response = await fetch(path, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as T };
    },
    { path, body, method },
  );
}

async function register(page: Page, flow: string, token: string | undefined, name?: string) {
  if (!token || !name) throw new Error('Testregistrierung benötigt Token und Namen.');
  await page.goto(`/#${flow}=${token}`);
  await page.getByLabel('Dein Name').fill(name);
  await page.getByRole('button', { name: 'Passkey erstellen', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
  expect(new URL(page.url()).hash).toBe('');
  return api<{ user: { role: string } }>(page, '/api/me');
}

async function login(page: Page) {
  await page.reload();
  await page.getByRole('button', { name: 'Mit Passkey anmelden', exact: true }).click();
  await expect.poll(async () => (await api(page, '/api/me')).status).toBe(200);
  return api(page, '/api/me');
}

test('anonyme API-Zugriffe sind gesperrt und die PWA-Shell ist erreichbar', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/Einkaufsliste/);
  expect((await api(page, '/api/sync')).status).toBe(401);
  expect((await api(page, '/api/admin/users')).status).toBe(401);
  expect((await api(page, '/api/products/lookup', { barcode: '4006381333931' })).status).toBe(401);
  expect((await api(page, '/api/products/image?barcode=04006381333931')).status).toBe(401);
  const manifest = await page.request.get('/manifest.webmanifest');
  expect(manifest.ok()).toBeTruthy();
  expect(((await manifest.json()) as { display: string }).display).toBe('standalone');
});

test('Passkeys, Einladung, gemeinsame Liste und persistente Offline-Änderungen', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const adminContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const memberContext = await browser.newContext();
  adminContext.setDefaultTimeout(15_000);
  memberContext.setDefaultTimeout(15_000);
  try {
    const adminPage = await adminContext.newPage();
    const adminAuthenticator = await authenticator(adminContext, adminPage);
    const setup = await register(adminPage, 'setup', process.env.E2E_SETUP_TOKEN, 'Admin Test');
    expect(setup.status).toBe(200);
    expect(setup.body.user.role).toBe('admin');
    expect(
      (await adminContext.cookies()).some(
        (cookie) => cookie.httpOnly && cookie.sameSite === 'Strict',
      ),
    ).toBeTruthy();

    expect((await api(adminPage, '/api/auth/logout', {})).status).toBe(200);
    expect((await api(adminPage, '/api/me')).status).toBe(401);
    expect((await login(adminPage)).status).toBe(200);
    await adminPage.reload();
    await expect(
      adminPage.getByRole('heading', { name: 'Einkaufsliste', exact: true }),
    ).toBeVisible();

    await adminPage.getByRole('button', { name: 'Einstellungen', exact: true }).click();
    await expect(adminPage.getByRole('heading', { name: 'Mitglieder', exact: true })).toBeVisible();
    await adminPage.getByRole('button', { name: 'Person einladen', exact: true }).click();
    await expect(
      adminPage.getByRole('img', { name: 'Einladungs-QR-Code', exact: true }),
    ).toBeVisible();
    const invitationUrl = await adminPage
      .getByLabel('Link zum Teilen', { exact: true })
      .inputValue();
    const token = new URLSearchParams(new URL(invitationUrl).hash.slice(1)).get('invite');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    await adminPage.screenshot({
      path: test.info().outputPath('einladungs-qr.png'),
      fullPage: true,
    });
    await adminPage.getByRole('button', { name: 'Liste', exact: true }).click();
    const memberPage = await memberContext.newPage();
    await authenticator(memberContext, memberPage);
    const joined = await register(memberPage, 'invite', token ?? undefined, 'Mitglied Test');
    expect(joined.status).toBe(200);
    expect(joined.body.user.role).toBe('member');
    expect((await api(memberPage, '/api/admin/users')).status).toBe(403);

    const initial = (await api<SyncResponse>(adminPage, '/api/sync')).body;
    const itemId = crypto.randomUUID();
    const operation = {
      id: crypto.randomUUID(),
      itemId,
      kind: 'create',
      generation: initial.generation,
      patch: { name: 'E2E Äpfel', quantity: '1 kg', completed: false, sortOrder: 1 },
    };
    const sent = await api<SyncResponse>(adminPage, '/api/sync', { operations: [operation] });
    expect(sent.status).toBe(200);
    expect(sent.body.acknowledged).toContain(operation.id);
    expect((await api(adminPage, '/api/sync', { operations: [operation] })).status).toBe(200);
    const shared = (await api<SyncResponse>(memberPage, '/api/sync')).body;
    expect(shared.items.filter((item) => item.id === itemId)).toHaveLength(1);
    expect(shared.items.find((item) => item.id === itemId)?.quantity).toBe('1 kg');

    const changed = await api(memberPage, '/api/sync', {
      operations: [
        {
          id: crypto.randomUUID(),
          itemId,
          kind: 'patch',
          generation: initial.generation,
          patch: { completed: true },
        },
      ],
    });
    expect(changed.status).toBe(200);
    expect(
      (await api<SyncResponse>(adminPage, '/api/sync')).body.items.find(
        (item) => item.id === itemId,
      )?.completed,
    ).toBe(true);

    await adminPage.reload();
    const quickAdd = adminPage.getByPlaceholder('Was brauchen wir?');
    await quickAdd.fill('E2E Brot');
    await adminPage.getByRole('button', { name: 'Artikel hinzufügen', exact: true }).click();
    await expect(
      adminPage.getByRole('checkbox', { name: 'E2E Brot abhaken', exact: true }),
    ).toBeVisible();
    await expect
      .poll(async () =>
        (await api<SyncResponse>(memberPage, '/api/sync')).body.items.some(
          (entry) => entry.name === 'E2E Brot',
        ),
      )
      .toBe(true);

    await adminPage.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await expect
      .poll(() => adminPage.evaluate(() => Boolean(navigator.serviceWorker.controller)))
      .toBe(true);
    await adminContext.setOffline(true);
    await quickAdd.fill('E2E Offline-Bananen');
    await adminPage.getByRole('button', { name: 'Artikel hinzufügen', exact: true }).click();
    await expect(
      adminPage.getByRole('checkbox', { name: 'E2E Offline-Bananen abhaken', exact: true }),
    ).toBeVisible();
    await adminPage.reload();
    await expect(
      adminPage.getByRole('checkbox', { name: 'E2E Offline-Bananen abhaken', exact: true }),
    ).toBeVisible();
    await adminContext.setOffline(false);
    await expect
      .poll(async () =>
        (await api<SyncResponse>(memberPage, '/api/sync')).body.items.some(
          (entry) => entry.name === 'E2E Offline-Bananen',
        ),
      )
      .toBe(true);
    await adminPage.screenshot({ path: test.info().outputPath('mobile-list.png'), fullPage: true });

    const conflictItemId = crypto.randomUUID();
    expect(
      (
        await api(adminPage, '/api/sync', {
          operations: [
            {
              id: crypto.randomUUID(),
              itemId: conflictItemId,
              kind: 'create',
              generation: initial.generation,
              patch: { name: 'E2E Konfliktmilch', quantity: '1 l', sortOrder: 100 },
            },
          ],
        })
      ).status,
    ).toBe(200);
    await expect(
      adminPage.getByRole('button', { name: 'E2E Konfliktmilch bearbeiten', exact: true }),
    ).toBeVisible();
    await adminPage
      .getByRole('button', { name: 'E2E Konfliktmilch bearbeiten', exact: true })
      .click();
    expect(
      (
        await api(memberPage, '/api/sync', {
          operations: [
            {
              id: crypto.randomUUID(),
              itemId: conflictItemId,
              kind: 'patch',
              generation: initial.generation,
              patch: { name: 'E2E Hafermilch' },
            },
          ],
        })
      ).status,
    ).toBe(200);
    await adminPage.getByLabel('Menge', { exact: true }).fill('2 l');
    await adminPage.getByRole('button', { name: 'Änderungen speichern', exact: true }).click();
    await expect
      .poll(async () => {
        const entry = (await api<SyncResponse>(memberPage, '/api/sync')).body.items.find(
          (item) => item.id === conflictItemId,
        );
        return entry ? { name: entry.name, quantity: entry.quantity } : null;
      })
      .toEqual({ name: 'E2E Hafermilch', quantity: '2 l' });
    await quickAdd.fill('E2E Hafer');
    await adminPage.getByRole('button', { name: 'E2E Hafermilch', exact: true }).click();
    await expect(quickAdd).toHaveValue('E2E Hafermilch');
    await adminPage.getByRole('button', { name: 'Artikel hinzufügen', exact: true }).click();
    const duplicate = adminPage.getByRole('dialog', {
      name: 'Artikel bereits vorhanden',
      exact: true,
    });
    await expect(duplicate).toBeVisible();
    await duplicate
      .getByRole('button', { name: 'Trotzdem erneut hinzufügen', exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await api<SyncResponse>(memberPage, '/api/sync')).body.items.filter(
            (entry) => entry.name === 'E2E Hafermilch',
          ).length,
      )
      .toBe(2);

    await adminPage.getByRole('button', { name: 'Kategorien', exact: true }).click();
    await adminPage.getByLabel('Neue Kategorie', { exact: true }).fill('E2E Sonderwünsche');
    await adminPage.getByRole('button', { name: 'Kategorie hinzufügen', exact: true }).click();
    await adminPage.getByRole('button', { name: 'E2E Sonderwünsche', exact: true }).click();
    await adminPage.getByLabel('Kategoriename', { exact: true }).fill('E2E Vorräte');
    await adminPage.getByRole('button', { name: 'Kategorie speichern', exact: true }).click();
    await expect(adminPage.getByRole('button', { name: 'E2E Vorräte', exact: true })).toBeVisible();
    const newCategory = (await api<CatalogEntry[]>(adminPage, '/api/categories')).body.find(
      (entry) => entry.name === 'E2E Vorräte',
    )!;

    await adminPage.getByRole('button', { name: 'Liste', exact: true }).click();
    await adminPage.getByRole('button', { name: 'E2E Brot bearbeiten', exact: true }).click();
    await adminPage.getByLabel('Menge', { exact: true }).fill('2 Packungen');
    await adminPage
      .getByRole('combobox', { name: 'Kategorie', exact: true })
      .selectOption(newCategory.id);
    await adminPage.getByRole('button', { name: 'Änderungen speichern', exact: true }).click();
    await expect(adminPage.getByRole('dialog')).toHaveCount(0);
    await expect
      .poll(
        async () =>
          (await api<SyncResponse>(memberPage, '/api/sync')).body.items.find(
            (entry) => entry.name === 'E2E Brot',
          )?.quantity,
      )
      .toBe('2 Packungen');
    await adminPage.getByRole('checkbox', { name: 'E2E Brot abhaken', exact: true }).click();
    await adminPage.getByRole('button', { name: /^Erledigt\s/ }).click();
    await adminPage
      .getByRole('checkbox', { name: 'E2E Brot wieder aktivieren', exact: true })
      .click();
    await expect(
      adminPage.getByRole('checkbox', { name: 'E2E Brot abhaken', exact: true }),
    ).toBeVisible();
    await adminPage.getByRole('button', { name: 'E2E Brot bearbeiten', exact: true }).click();
    await adminPage.getByRole('button', { name: 'Artikel entfernen', exact: true }).click();
    await adminPage.getByRole('button', { name: 'Rückgängig', exact: true }).click();
    await expect(
      adminPage.getByRole('checkbox', { name: 'E2E Brot abhaken', exact: true }),
    ).toBeVisible();
    await expect
      .poll(
        async () =>
          (await api<SyncResponse>(memberPage, '/api/sync')).body.items.find(
            (entry) => entry.name === 'E2E Brot',
          )?.deleted,
      )
      .toBe(false);

    await adminPage.getByRole('button', { name: 'Kategorien', exact: true }).click();
    await adminPage.getByRole('button', { name: 'E2E Vorräte löschen', exact: true }).click();
    await adminPage.getByRole('button', { name: 'Kategorie entfernen', exact: true }).click();
    await expect(adminPage.getByRole('button', { name: 'E2E Vorräte', exact: true })).toHaveCount(
      0,
    );
    await expect
      .poll(
        async () =>
          (await api<SyncResponse>(memberPage, '/api/sync')).body.items.find(
            (entry) => entry.name === 'E2E Brot',
          )?.categoryId,
      )
      .toBeNull();

    await adminPage.getByRole('button', { name: 'Einstellungen', exact: true }).click();
    const beforeTheme = await adminPage.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    );
    await adminPage
      .getByRole('combobox', { name: 'Darstellung', exact: true })
      .selectOption('dark');
    await expect(adminPage.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect
      .poll(() => adminPage.evaluate(() => getComputedStyle(document.body).backgroundColor))
      .not.toBe(beforeTheme);
    // A second passkey belongs on a second authenticator; exclusion correctly
    // prevents duplicate credentials on the original simulated device.
    await adminAuthenticator.cdp.send('WebAuthn.removeVirtualAuthenticator', {
      authenticatorId: adminAuthenticator.authenticatorId,
    });
    await authenticator(adminContext, adminPage);
    await adminPage.getByRole('button', { name: 'Passkey hinzufügen', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await api<{ passkeys: unknown[] }>(adminPage, '/api/passkeys')).body.passkeys.length,
      )
      .toBe(2);

    await adminPage.getByLabel('Neues Geschäft', { exact: true }).fill('E2E Markt');
    await adminPage.getByRole('button', { name: 'Geschäft hinzufügen', exact: true }).click();
    await adminPage.getByRole('button', { name: 'E2E Markt', exact: true }).click();
    await adminPage.getByLabel('Geschäft umbenennen', { exact: true }).fill('E2E Lieblingsmarkt');
    await adminPage.getByRole('button', { name: 'Geschäft speichern', exact: true }).click();
    const storeRow = adminPage
      .locator('.settings-row')
      .filter({ has: adminPage.getByRole('button', { name: 'E2E Lieblingsmarkt', exact: true }) });
    await storeRow.getByRole('button', { name: 'Als Standard', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await api<Store[]>(memberPage, '/api/stores')).body.find(
            (entry) => entry.name === 'E2E Lieblingsmarkt',
          )?.isDefault,
      )
      .toBe(true);
    await adminPage.getByRole('button', { name: 'Liste', exact: true }).click();
    await expect(
      adminPage.getByRole('checkbox', { name: 'E2E Brot abhaken', exact: true }),
    ).toBeVisible();
    await expect
      .poll(() => adminPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    await adminPage.screenshot({
      path: test.info().outputPath('mobile-list-dark.png'),
      fullPage: true,
    });
    await adminPage.setViewportSize({ width: 1440, height: 1000 });
    await adminPage.evaluate(() => window.scrollTo(0, 0));
    await expect
      .poll(() => adminPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    await adminPage.screenshot({
      path: test.info().outputPath('desktop-list-dark.png'),
      fullPage: true,
    });

    const exported = await api<Backup>(adminPage, '/api/backup');
    expect(exported.status).toBe(200);
    expect(exported.body.schemaVersion).toBe(2);
    expect(exported.body).not.toHaveProperty('sessions');
    expect(exported.body).not.toHaveProperty('passkey_credentials');
    expect((await api(memberPage, '/api/backup/preview', { backup: exported.body })).status).toBe(
      403,
    );
    await barcodeFlow(adminContext, adminPage, memberPage);
  } finally {
    await Promise.allSettled([adminContext.close(), memberContext.close()]);
  }
});
