import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const execute = promisify(execFile);

async function removeFixture(root: string) {
  const target = resolve(root);
  if (
    dirname(target) !== resolve(tmpdir()) ||
    !basename(target).startsWith('einkaufsliste-bootstrap-')
  )
    throw new Error('Ungültiges temporäres Testverzeichnis.');
  await rm(target, { recursive: true, force: true });
}

it('übergibt den vollständigen Setup-Hash an den tatsächlichen Wrangler-CLI-Einstieg', async () => {
  const root = await mkdtemp(join(tmpdir(), 'einkaufsliste-bootstrap-'));
  try {
    const packageRoot = join(root, 'node_modules', 'wrangler');
    await mkdir(packageRoot, { recursive: true });
    const script = join(root, 'bootstrap.mjs');
    await writeFile(script, await readFile(new URL('../scripts/bootstrap.mjs', import.meta.url)));
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ main: 'cli.cjs' }));
    await writeFile(
      join(packageRoot, 'cli.cjs'),
      `
      const fs = require('node:fs');
      const assert = require('node:assert/strict');
      assert.deepEqual(process.argv.slice(2), ['secret', 'put', 'SETUP_TOKEN_HASH']);
      let value = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => { value += chunk; });
      process.stdin.on('end', () => {
        assert.match(value, /^[a-f0-9]{64}$/);
        fs.writeFileSync('received-hash.txt', value);
      });
    `,
    );
    const { stdout } = await execute(
      process.execPath,
      [script, '--remote', '--origin', 'https://setup.example'],
      { cwd: root, windowsHide: true },
    );
    const token = stdout.match(/https:\/\/setup\.example\/#setup=([A-Za-z0-9_-]{43})/)?.[1];
    expect(token).toBeDefined();
    const expected = createHash('sha256').update(token!).digest('hex');
    expect(await readFile(join(root, 'received-hash.txt'), 'utf8')).toBe(expected);
    // Setup does not write the raw token or hash into a local environment file in remote mode.
    await expect(readFile(join(root, '.dev.vars'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await removeFixture(root);
  }
});

it('gibt bei fehlgeschlagener Secret-Aktualisierung keinen Einrichtungslink aus', async () => {
  const root = await mkdtemp(join(tmpdir(), 'einkaufsliste-bootstrap-'));
  try {
    const packageRoot = join(root, 'node_modules', 'wrangler');
    await mkdir(packageRoot, { recursive: true });
    const script = join(root, 'bootstrap.mjs');
    await writeFile(script, await readFile(new URL('../scripts/bootstrap.mjs', import.meta.url)));
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ main: 'cli.cjs' }));
    await writeFile(
      join(packageRoot, 'cli.cjs'),
      'process.stdin.resume(); process.stdin.on("end", () => process.exit(12));',
    );
    const result = await execute(
      process.execPath,
      [script, '--remote', '--origin', 'https://setup.example'],
      { cwd: root, windowsHide: true },
    ).catch((error) => error as { code: number; stdout: string; stderr: string });
    expect(result.stdout).not.toContain('#setup=');
    expect(result.stderr).toContain('Wrangler endete mit Code 12');
  } finally {
    await removeFixture(root);
  }
});
