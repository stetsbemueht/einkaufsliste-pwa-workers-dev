import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/configure.mjs', import.meta.url));
async function fixture(action: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'einkaufsliste-configure-'));
  if (
    dirname(resolve(root)) !== resolve(tmpdir()) ||
    !basename(root).startsWith('einkaufsliste-configure-')
  )
    throw new Error('Invalid test directory');
  try {
    await action(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const run = (root: string, args: string[] = []) =>
  execute(process.execPath, [script, ...args], { cwd: root, windowsHide: true });
it('erstellt neutrale lokale Dateien und erhält vorhandene Konfiguration und Secrets', async () => {
  await fixture(async (root) => {
    await run(root);
    const config = JSON.parse(await readFile(join(root, 'wrangler.jsonc'), 'utf8'));
    expect(config.vars).toMatchObject({
      AUTH_MODE: 'shared-link',
      RP_ID: 'localhost',
      ORIGIN: 'http://localhost:8787',
    });
    expect(config.d1_databases[0]).toMatchObject({
      binding: 'DB',
      database_id: '00000000-0000-0000-0000-000000000000',
    });
    expect(await readFile(join(root, '.dev.vars'), 'utf8')).toContain('AUTH_MODE="shared-link"');
    await writeFile(join(root, 'wrangler.jsonc'), '// Existing private configuration\n');
    await writeFile(join(root, '.dev.vars'), 'PRIVATE_LOCAL_SETTING="keep"\n');
    await run(root);
    expect(await readFile(join(root, 'wrangler.jsonc'), 'utf8')).toBe(
      '// Existing private configuration\n',
    );
    expect(await readFile(join(root, '.dev.vars'), 'utf8')).toBe('PRIVATE_LOCAL_SETTING="keep"\n');
  });
});
it('verwendet bei neuer Produktionskonfiguration ohne Modusauswahl den Shared Link', async () => {
  await fixture(async (root) => {
    const execution = run(root, [
      '--production',
      '--origin',
      'https://demo.example.workers.dev',
      '--database-id',
      '12345678-1234-4234-8234-123456789abc',
    ]);
    execution.child.stdin?.end('\n');
    await execution;
    const config = JSON.parse(await readFile(join(root, 'wrangler.jsonc'), 'utf8'));
    expect(config.vars.AUTH_MODE).toBe('shared-link');
  });
});
it('erzeugt eine eigene Produktionskonfiguration mit passender RP-ID ohne Netzwerkanfragen', async () => {
  await fixture(async (root) => {
    await run(root);
    const previous = await readFile(join(root, 'wrangler.jsonc'), 'utf8');
    const local = await readFile(join(root, '.dev.vars'), 'utf8');
    await run(root, [
      '--production',
      '--origin',
      'https://meine-liste.example.workers.dev',
      '--database-id',
      '12345678-1234-4234-8234-123456789abc',
      '--auth-mode',
      'shared-link',
    ]);
    const config = JSON.parse(await readFile(join(root, 'wrangler.jsonc'), 'utf8'));
    expect(config.name).toBe('meine-liste');
    expect(config.vars).toEqual({
      AUTH_MODE: 'shared-link',
      ORIGIN: 'https://meine-liste.example.workers.dev',
      RP_ID: 'meine-liste.example.workers.dev',
    });
    expect(config.d1_databases[0].database_id).toBe('12345678-1234-4234-8234-123456789abc');
    expect(await readFile(join(root, '.dev.vars'), 'utf8')).toBe(local);
    expect(await readFile(join(root, '.wrangler', 'wrangler-before-configure.jsonc'), 'utf8')).toBe(
      previous,
    );
  });
});
it.each([
  ['--origin', 'http://example.test'],
  ['--origin', 'https://example.test/path'],
  ['--origin', 'https://example.test/#secret'],
  ['--origin', 'https://user:password@example.test'],
  ['--database-id', '00000000-0000-0000-0000-000000000000'],
  ['--auth-mode', 'unknown'],
])('weist ungültige Produktionswerte vor dem Schreiben zurück: %s %s', async (flag, value) => {
  await fixture(async (root) => {
    const args = [
      '--production',
      '--origin',
      'https://app.example.test',
      '--database-id',
      '12345678-1234-4234-8234-123456789abc',
      '--auth-mode',
      'passkey',
    ];
    args[args.indexOf(flag) + 1] = value;
    await expect(run(root, args)).rejects.toMatchObject({ code: 1 });
    await expect(readFile(join(root, 'wrangler.jsonc'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
