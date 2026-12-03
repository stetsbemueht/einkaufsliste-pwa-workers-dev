import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const local = args.includes('--local');
const remote = args.includes('--remote');
const rotate = args.includes('--rotate');
const originIndex = args.indexOf('--origin');
const requestedOrigin = originIndex >= 0 ? args[originIndex + 1] : undefined;

function runWrangler(arguments_, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [require.resolve('wrangler'), ...arguments_], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on('data', () => {
      /* Avoid logging any credential-related diagnostics. */
    });
    child.once('error', () => reject(new Error('Wrangler konnte nicht gestartet werden.')));
    child.once('exit', (code) =>
      code === 0
        ? resolve(output)
        : reject(
            new Error(`Wrangler endete mit Code ${code}. Bitte Anmeldung und Kontozugriff prüfen.`),
          ),
    );
    child.stdin.on('error', () => {
      /* A failed child is reported by its exit code. */
    });
    child.stdin.end(input ?? '');
  });
}

async function main() {
  if (local === remote)
    throw new Error(
      'Genau --local oder --remote angeben. Remote zusätzlich: --origin https://DEINE-APP.workers.dev',
    );
  let existing = '';
  if (local) {
    try {
      existing = await readFile('.dev.vars', 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (/^\s*SHARED_ACCESS_TOKEN_HASH\s*=/m.test(existing) && !rotate)
      throw new Error(
        'Ein privater Zugang existiert bereits. Für einen neuen Link --rotate ergänzen; bisherige Links und Gerätesitzungen werden dann ungültig.',
      );
  }
  const previousOrigin = existing.match(/^\s*ORIGIN\s*=\s*["']?([^\r\n"']+)/m)?.[1]?.trim();
  const rawOrigin =
    requestedOrigin ?? previousOrigin ?? (local ? 'http://localhost:8787' : undefined);
  if (!rawOrigin)
    throw new Error('Für Remote --origin mit der tatsächlichen HTTPS-Adresse angeben.');
  const origin = new URL(rawOrigin);
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/')
    throw new Error('Die Origin darf nur Protokoll, Host und optional Port enthalten.');
  if (remote && origin.protocol !== 'https:') throw new Error('Remote ist HTTPS erforderlich.');
  if (
    local &&
    (!['localhost', '127.0.0.1'].includes(origin.hostname) ||
      !['http:', 'https:'].includes(origin.protocol))
  )
    throw new Error('Lokale Einrichtung nur über localhost oder 127.0.0.1.');
  if (previousOrigin && previousOrigin !== origin.origin)
    throw new Error(
      'ORIGIN in .dev.vars weicht ab. Zuerst die lokale Konfiguration bewusst angleichen.',
    );
  if (remote && !rotate) {
    let secrets;
    try {
      secrets = JSON.parse(await runWrangler(['secret', 'list']));
    } catch {
      throw new Error(
        'Die vorhandenen Secret-Namen konnten nicht geprüft werden. Bitte Wrangler-Anmeldung prüfen.',
      );
    }
    if (!Array.isArray(secrets))
      throw new Error('Unerwartete Antwort beim Prüfen der Secret-Namen.');
    if (secrets.some((secret) => secret.name === 'SHARED_ACCESS_TOKEN_HASH'))
      throw new Error(
        'Ein privater Zugang existiert bereits. Für einen neuen Link --rotate ergänzen; bisherige Links und Gerätesitzungen werden dann ungültig.',
      );
  }
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  if (local) {
    let content = existing.replace(
      /^\s*(?:SHARED_ACCESS_TOKEN_HASH|AUTH_MODE)\s*=.*(?:\r?\n|$)/gm,
      '',
    );
    if (content && !content.endsWith('\n')) content += '\n';
    if (!/^\s*ORIGIN\s*=/m.test(content)) content += `ORIGIN="${origin.origin}"\n`;
    if (!/^\s*RP_ID\s*=/m.test(content)) content += `RP_ID="${origin.hostname}"\n`;
    content += `AUTH_MODE="shared-link"\nSHARED_ACCESS_TOKEN_HASH="${hash}"\n`;
    await writeFile('.dev.vars', content, { mode: 0o600 });
    process.stdout.write('Lokaler privater Zugang gespeichert. Laufenden Worker neu starten.\n');
  } else {
    await runWrangler(['secret', 'put', 'SHARED_ACCESS_TOKEN_HASH'], hash);
    process.stdout.write(
      'Privater Zugang auf Cloudflare gespeichert. Der Worker muss AUTH_MODE="shared-link" verwenden.\n',
    );
  }
  process.stdout.write(
    `\nPrivater Zugangslink – nur mit eurer Gruppe teilen:\n${origin.origin}/#access=${token}\n`,
  );
  process.stdout.write(
    'Wer den Link hat, kann eure Liste und ihre Einstellungen verwalten. Ein neuer Link mit --rotate widerruft bisherige Links und Gerätesitzungen.\n',
  );
}
main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : 'Zugang konnte nicht eingerichtet werden.'}\n`,
  );
  process.exitCode = 1;
});
