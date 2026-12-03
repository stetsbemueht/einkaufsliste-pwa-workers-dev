import { expect, test, type Page } from '@playwright/test';
import type { Backup, SyncResponse } from '../../src/shared/model';

const origin = 'http://localhost:8789';
test.use({ baseURL: origin });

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

function privateLink() {
  const token = process.env.E2E_SHARED_ACCESS_TOKEN;
  if (!token) throw new Error('E2E_SHARED_ACCESS_TOKEN fehlt.');
  return `${origin}/#access=${token}`;
}

test('Linkmodus bleibt privat und deaktiviert die persönliche Anmeldung', async ({ page }) => {
  await page.goto('/#setup=alter-einrichtungslink');
  await expect(
    page.getByRole('heading', { name: 'Eure Einkaufsliste', exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('Privater Zugangslink', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Passkey/ })).toHaveCount(0);
  await expect(page.getByLabel('Dein Name', { exact: true })).toHaveCount(0);
  expect((await api(page, '/api/access')).body).toEqual({ mode: 'shared-link' });
  expect((await api(page, '/api/sync')).status).toBe(401);
  expect((await api(page, '/api/me')).status).toBe(401);
  expect((await api(page, '/api/auth/shared-login', { token: 'x'.repeat(43) })).status).toBe(403);
  for (const path of ['/api/auth/login/options', '/api/auth/register/options'])
    expect((await api(page, path, {})).status).toBe(404);
  for (const path of ['/api/passkeys', '/api/admin/users', '/api/admin/invitations'])
    expect((await api(page, path)).status).toBe(404);
  expect((await api(page, '/api/admin/recovery', {})).status).toBe(404);
  const incompatibleMode = await page.request.post('http://localhost:8788/api/auth/shared-login', {
    headers: { Origin: 'http://localhost:8788' },
    data: { token: 'x'.repeat(43) },
  });
  expect(incompatibleMode.status()).toBe(404);
});

test('privater Link, zwei Geräte, Offline-Liste und erneuter Zugang ohne Passkey', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const firstContext = await browser.newContext({
    baseURL: origin,
    viewport: { width: 390, height: 844 },
  });
  const secondContext = await browser.newContext({ baseURL: origin });
  try {
    const first = await firstContext.newPage();
    const second = await secondContext.newPage();
    // A real browser credential call would fail this flow: no virtual authenticator is installed.
    for (const page of [first, second]) {
      await page.addInitScript(() => {
        Object.defineProperty(navigator.credentials, 'create', {
          value: () => Promise.reject(new Error('Passkey-Aufruf im Linkmodus')),
        });
        Object.defineProperty(navigator.credentials, 'get', {
          value: () => Promise.reject(new Error('Passkey-Aufruf im Linkmodus')),
        });
      });
      await page.goto(privateLink());
      await expect(page.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
      expect(new URL(page.url()).hash).toBe('');
    }
    const identity = (
      await api<{ user: { id: string; name: string; authMode: string } }>(first, '/api/me')
    ).body.user;
    expect(identity).toMatchObject({ name: 'Gemeinsam', authMode: 'shared-link' });
    expect((await api<{ user: { id: string } }>(second, '/api/me')).body.user.id).toBe(identity.id);
    const session = (await firstContext.cookies()).find((cookie) => cookie.httpOnly);
    expect(session?.sameSite).toBe('Strict');

    await first.getByPlaceholder('Was brauchen wir?').fill('Linktest Milch');
    await first.getByRole('button', { name: 'Artikel hinzufügen', exact: true }).click();
    await expect(
      second.getByRole('checkbox', { name: 'Linktest Milch abhaken', exact: true }),
    ).toBeVisible();
    await second.getByRole('button', { name: 'Linktest Milch bearbeiten', exact: true }).click();
    await second.getByLabel('Menge', { exact: true }).fill('2 l');
    await second.getByRole('button', { name: 'Änderungen speichern', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await api<SyncResponse>(first, '/api/sync')).body.items.find(
            (item) => item.name === 'Linktest Milch',
          )?.quantity,
      )
      .toBe('2 l');
    await second.getByRole('checkbox', { name: 'Linktest Milch abhaken', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await api<SyncResponse>(first, '/api/sync')).body.items.find(
            (item) => item.name === 'Linktest Milch',
          )?.completed,
      )
      .toBe(true);
    await second.getByRole('button', { name: /^Erledigt\s/ }).click();
    await second
      .getByRole('checkbox', { name: 'Linktest Milch wieder aktivieren', exact: true })
      .click();
    await second.getByRole('button', { name: 'Linktest Milch bearbeiten', exact: true }).click();
    await second.getByRole('button', { name: 'Artikel entfernen', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await api<SyncResponse>(first, '/api/sync')).body.items.find(
            (item) => item.name === 'Linktest Milch',
          )?.deleted,
      )
      .toBe(true);

    await first.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await expect
      .poll(() => first.evaluate(() => Boolean(navigator.serviceWorker.controller)))
      .toBe(true);
    await firstContext.setOffline(true);
    await first.getByPlaceholder('Was brauchen wir?').fill('Linktest Offline-Brot');
    await first.getByRole('button', { name: 'Artikel hinzufügen', exact: true }).click();
    await expect(
      first.getByRole('checkbox', { name: 'Linktest Offline-Brot abhaken', exact: true }),
    ).toBeVisible();
    await first.reload();
    await expect(
      first.getByRole('checkbox', { name: 'Linktest Offline-Brot abhaken', exact: true }),
    ).toBeVisible();
    await firstContext.setOffline(false);
    await expect(
      second.getByRole('checkbox', { name: 'Linktest Offline-Brot abhaken', exact: true }),
    ).toBeVisible();

    await first.getByRole('button', { name: 'Einstellungen', exact: true }).click();
    await expect(
      first.getByRole('heading', { name: 'Gemeinsamer Zugang', exact: true }),
    ).toBeVisible();
    await expect(first.getByRole('heading', { name: /Passkeys|Sitzungen|Mitglieder/ })).toHaveCount(
      0,
    );
    await expect(first.getByRole('button', { name: /Passkey|Einladung|Recovery/ })).toHaveCount(0);
    await expect(first.getByRole('heading', { name: 'Geschäfte', exact: true })).toBeVisible();
    await first.getByRole('combobox', { name: 'Darstellung', exact: true }).selectOption('dark');
    await expect(first.locator('html')).toHaveAttribute('data-theme', 'dark');
    const backup = await api<Backup>(first, '/api/backup');
    expect(backup.status).toBe(200);
    expect(backup.body.schemaVersion).toBe(2);
    expect((await api(first, '/api/backup/preview', { backup: backup.body })).status).toBe(200);

    const persisted = await first.evaluate(async () => {
      const local = JSON.stringify({
        local: Object.fromEntries(
          Object.entries(localStorage).filter(([key]) => key !== 'private-access-link'),
        ),
        session: { ...sessionStorage },
      });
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
      return local + JSON.stringify(records);
    });
    expect(await first.evaluate(() => localStorage.getItem('private-access-link'))).toBe(
      privateLink(),
    );
    expect(persisted).not.toContain(process.env.E2E_SHARED_ACCESS_TOKEN);
    expect(JSON.stringify(backup.body)).not.toContain(process.env.E2E_SHARED_ACCESS_TOKEN);

    await first
      .getByRole('button', { name: 'Zugang auf diesem Gerät entfernen', exact: true })
      .click();
    await first.getByRole('button', { name: 'Zugang entfernen', exact: true }).click();
    await expect(
      first.getByRole('heading', { name: 'Eure Einkaufsliste', exact: true }),
    ).toBeVisible();
    expect(await first.evaluate(() => localStorage.getItem('private-access-link'))).toBeNull();
    expect((await api(first, '/api/me')).status).toBe(401);
    if (!session) throw new Error('Sitzungscookie fehlt.');
    expect(
      (
        await first.request.get('/api/me', {
          headers: { Cookie: `${session.name}=${session.value}` },
        })
      ).status(),
    ).toBe(401);
    expect((await api(second, '/api/me')).status).toBe(200);
    await first.getByLabel('Privater Zugangslink', { exact: true }).fill(privateLink());
    await first.getByRole('button', { name: 'Zugang öffnen', exact: true }).click();
    await expect(first.getByRole('heading', { name: 'Einkaufsliste', exact: true })).toBeVisible();
    await expect(
      first.getByRole('checkbox', { name: 'Linktest Offline-Brot abhaken', exact: true }),
    ).toBeVisible();
  } finally {
    await firstContext.close();
    await secondContext.close();
  }
});
