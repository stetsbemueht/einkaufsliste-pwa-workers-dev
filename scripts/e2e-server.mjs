import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { spawn } from 'node:child_process';

const root = process.cwd();
const demo = process.argv.includes('--demo');
const shared = demo || process.argv.includes('--shared');
const port = demo ? 8790 : shared ? 8789 : 8788;
const origin = demo ? `https://einkaufsliste.example.invalid:${port}` : `http://localhost:${port}`;
const testRoot = resolve('.wrangler', `e2e-${shared ? 'shared' : 'passkey'}-${randomUUID()}`);
const configPath = join(testRoot, 'wrangler.json');
const persistence = join(testRoot, 'state');
const testToken = shared ? process.env.E2E_SHARED_ACCESS_TOKEN : process.env.E2E_SETUP_TOKEN;
if (!testToken) throw new Error('E2E-Zugangstoken fehlt. Diesen Server über Playwright starten.');

await mkdir(testRoot, { recursive: true });
await writeFile(
  configPath,
  JSON.stringify(
    {
      name: `einkaufsliste-e2e-${shared ? 'shared' : 'passkey'}`,
      main: resolve('src/server/index.ts'),
      compatibility_date: '2025-07-01',
      compatibility_flags: ['nodejs_compat'],
      assets: {
        directory: resolve('dist'),
        binding: 'ASSETS',
        not_found_handling: 'single-page-application',
        run_worker_first: ['/api/*'],
      },
      d1_databases: [
        {
          binding: 'DB',
          database_name: 'einkaufsliste',
          database_id: '00000000-0000-0000-0000-000000000001',
          migrations_dir: resolve('migrations'),
        },
      ],
      vars: {
        AUTH_MODE: shared ? 'shared-link' : 'passkey',
        ORIGIN: origin,
        RP_ID: new URL(origin).hostname,
        [shared ? 'SHARED_ACCESS_TOKEN_HASH' : 'SETUP_TOKEN_HASH']: createHash('sha256')
          .update(testToken)
          .digest('hex'),
      },
      observability: { enabled: false },
    },
    null,
    2,
  ),
);

async function run(file, args) {
  await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [file, ...args], {
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
    });
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolvePromise() : reject(new Error(`Lokaler Testprozess endete mit ${code}.`)),
    );
  });
}

if (!process.argv.includes('--skip-build'))
  await run(resolve('node_modules/vite/bin/vite.js'), ['build']);
const wrangler = resolve('node_modules/wrangler/bin/wrangler.js');
await run(wrangler, [
  'd1',
  'migrations',
  'apply',
  'einkaufsliste',
  '--local',
  '--config',
  configPath,
  '--persist-to',
  persistence,
]);
const server = spawn(
  process.execPath,
  [
    wrangler,
    'dev',
    '--ip',
    'localhost',
    '--port',
    String(port),
    ...(demo ? ['--local-protocol', 'https'] : []),
    '--config',
    configPath,
    '--persist-to',
    persistence,
  ],
  {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
  },
);
server.once('error', (error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
server.once('exit', (code) => {
  process.exitCode = code ?? 0;
});
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    server.kill(signal);
  });
