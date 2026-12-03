import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const args = process.argv.slice(2);
const local = args.includes('--local');
const remote = args.includes('--remote');
const rotate = args.includes('--rotate');
const originIndex = args.indexOf('--origin');
const requestedOrigin = originIndex >= 0 ? args[originIndex + 1] : undefined;

async function main() {
  if (local === remote) {
    throw new Error(
      'Genau --local oder --remote angeben. Remote zusätzlich: --origin https://einkaufsliste.DEIN-KONTO.workers.dev',
    );
  }
  let existing = '';
  if (local) {
    try {
      existing = await readFile('.dev.vars', 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (/^\s*SETUP_TOKEN_HASH\s*=/m.test(existing) && !rotate) {
      throw new Error(
        'Ein lokaler Setup-Hash existiert bereits. Für einen neuen Link ausdrücklich --rotate ergänzen. Bereits abgeschlossene Einrichtung bleibt gesperrt.',
      );
    }
  }
  const previousOrigin = existing.match(/^\s*ORIGIN\s*=\s*["']?([^\r\n"']+)/m)?.[1]?.trim();
  const rawOrigin =
    requestedOrigin ?? previousOrigin ?? (local ? 'http://localhost:8787' : undefined);
  if (!rawOrigin)
    throw new Error('Für Remote --origin mit der tatsächlichen HTTPS-Adresse angeben.');
  const origin = new URL(rawOrigin);
  if (
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname !== '/'
  ) {
    throw new Error('Die Origin darf nur Protokoll, Host und optional Port enthalten.');
  }
  if (remote && origin.protocol !== 'https:') throw new Error('Remote ist HTTPS erforderlich.');
  if (local && !['localhost', '127.0.0.1'].includes(origin.hostname)) {
    throw new Error('Lokale Einrichtung nur über localhost oder 127.0.0.1.');
  }
  if (previousOrigin && previousOrigin !== origin.origin) {
    throw new Error(
      'ORIGIN in .dev.vars weicht ab. Zuerst die lokale Konfiguration bewusst angleichen.',
    );
  }
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  if (local) {
    let content = existing.replace(/^\s*SETUP_TOKEN_HASH\s*=.*(?:\r?\n|$)/m, '');
    if (content && !content.endsWith('\n')) content += '\n';
    if (!/^\s*ORIGIN\s*=/m.test(content)) content += `ORIGIN="${origin.origin}"\n`;
    if (!/^\s*RP_ID\s*=/m.test(content)) content += `RP_ID="${origin.hostname}"\n`;
    content += `SETUP_TOKEN_HASH="${hash}"\n`;
    await writeFile('.dev.vars', content, { mode: 0o600 });
    process.stdout.write('Lokale Konfiguration gespeichert. Laufenden Worker neu starten.\n');
  } else {
    await new Promise((resolvePromise, reject) => {
      const child = spawn(
        process.execPath,
        // The Windows launcher spawns another Node process. Resolve Wrangler's
        // actual CLI entry so the piped setup hash reaches the secret command.
        [require.resolve('wrangler'), 'secret', 'put', 'SETUP_TOKEN_HASH'],
        {
          stdio: ['pipe', 'inherit', 'inherit'],
          windowsHide: true,
        },
      );
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0 ? resolvePromise() : reject(new Error(`Wrangler endete mit Code ${code}.`)),
      );
      child.stdin.end(hash);
    });
  }
  process.stdout.write(
    `\nEinmaliger Einrichtungslink – vertraulich aufbewahren:\n${origin.origin}/#setup=${token}\n`,
  );
  process.stdout.write(
    'Nach erfolgreicher Passkey-Registrierung bleibt die Einrichtung dauerhaft deaktiviert.\n',
  );
}

main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : 'Einrichtung fehlgeschlagen.'}\n`,
  );
  process.exitCode = 1;
});
