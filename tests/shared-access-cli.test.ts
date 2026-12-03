import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const execute = promisify(execFile);
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'einkaufsliste-access-'));
  const script = join(root, 'access.mjs');
  await writeFile(script, await readFile(new URL('../scripts/shared-access.mjs', import.meta.url)));
  return { root, script };
}
async function cleanup(root: string) {
  const target = resolve(root);
  if (
    dirname(target) !== resolve(tmpdir()) ||
    !basename(target).startsWith('einkaufsliste-access-')
  )
    throw new Error('Ungültiger Testpfad.');
  await rm(target, { recursive: true, force: true });
}
it('erzeugt lokal nur einen Hash und erhält vorhandene Passkey-Konfiguration', async () => {
  const { root, script } = await fixture();
  try {
    await writeFile(
      join(root, '.dev.vars'),
      'ORIGIN="http://localhost:8787"\nRP_ID="localhost"\nSETUP_TOKEN_HASH="previous-setup-hash"\n',
    );
    const { stdout } = await execute(process.execPath, [script, '--local'], {
      cwd: root,
      windowsHide: true,
    });
    const token = stdout.match(/#access=([A-Za-z0-9_-]{43})/)?.[1];
    expect(token).toBeDefined();
    const content = await readFile(join(root, '.dev.vars'), 'utf8');
    expect(content).toContain(createHash('sha256').update(token!).digest('hex'));
    expect(content).not.toContain(token!);
    expect(content).toContain('SETUP_TOKEN_HASH="previous-setup-hash"');
    expect(content).toContain('AUTH_MODE="shared-link"');
    const duplicate = await execute(process.execPath, [script, '--local'], {
      cwd: root,
      windowsHide: true,
    }).catch((error) => error as { stdout: string; stderr: string });
    expect(duplicate.stderr).toContain('--rotate');
    expect(duplicate.stdout).not.toContain('#access=');
    const rotated = await execute(process.execPath, [script, '--local', '--rotate'], {
      cwd: root,
      windowsHide: true,
    });
    expect(rotated.stdout.match(/#access=([A-Za-z0-9_-]{43})/)?.[1]).not.toBe(token);
  } finally {
    await cleanup(root);
  }
});
it('verwendet remote den direkten Wrangler-Einstieg und übergibt nur den vollständigen Hash', async () => {
  const { root, script } = await fixture();
  try {
    const dependency = join(root, 'node_modules', 'wrangler');
    await mkdir(dependency, { recursive: true });
    await writeFile(join(dependency, 'package.json'), JSON.stringify({ main: 'cli.cjs' }));
    await writeFile(
      join(dependency, 'cli.cjs'),
      `const fs=require('node:fs');const a=process.argv.slice(2);if(a.join(' ')==='secret list'){console.log('[]');}else if(a.join(' ')==='secret put SHARED_ACCESS_TOKEN_HASH'){let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>{if(!/^[a-f0-9]{64}$/.test(s))process.exit(3);fs.writeFileSync('hash.txt',s);});}else process.exit(4);`,
    );
    const { stdout } = await execute(
      process.execPath,
      [script, '--remote', '--origin', 'https://access.example'],
      { cwd: root, windowsHide: true },
    );
    const token = stdout.match(/#access=([A-Za-z0-9_-]{43})/)?.[1];
    expect(token).toBeDefined();
    expect(await readFile(join(root, 'hash.txt'), 'utf8')).toBe(
      createHash('sha256').update(token!).digest('hex'),
    );
    await expect(readFile(join(root, '.dev.vars'))).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(
      join(dependency, 'cli.cjs'),
      `console.log(JSON.stringify([{name:'SHARED_ACCESS_TOKEN_HASH',type:'secret_text'}]));`,
    );
    const refused = await execute(
      process.execPath,
      [script, '--remote', '--origin', 'https://access.example'],
      { cwd: root, windowsHide: true },
    ).catch((error) => error as { stdout: string; stderr: string });
    expect(refused.stdout).not.toContain('#access=');
    expect(refused.stderr).toContain('--rotate');
  } finally {
    await cleanup(root);
  }
});
