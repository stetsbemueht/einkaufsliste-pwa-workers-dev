import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

process.env.E2E_SETUP_TOKEN ??= randomBytes(32).toString('base64url');
process.env.E2E_SHARED_ACCESS_TOKEN ??= randomBytes(32).toString('base64url');
const cameraFixture = resolve('tests/fixtures/barcode.y4m');
execFileSync(process.execPath, ['scripts/barcode-fixture.mjs', cameraFixture]);

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  retries: 0,
  reporter: 'list',
  use: { baseURL: 'http://localhost:8788', trace: 'retain-on-failure', actionTimeout: 15_000 },
  projects: [
    {
      name: 'webkit-categories',
      testMatch: /category-order\.spec\.ts/,
      use: { ...devices['iPhone 13'], browserName: 'webkit' },
    },
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          args: [
            '--use-fake-device-for-media-stream',
            '--use-fake-ui-for-media-stream',
            `--use-file-for-fake-video-capture=${cameraFixture}`,
          ],
        },
      },
    },
  ],
  webServer: [
    {
      command: 'node scripts/e2e-server.mjs',
      url: 'http://localhost:8788',
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: 'node scripts/e2e-server.mjs --shared --skip-build',
      url: 'http://localhost:8789',
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
