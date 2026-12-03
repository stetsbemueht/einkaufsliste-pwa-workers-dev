import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import ts from 'typescript';

const args = process.argv.slice(2);
const production = args.includes('--production');
const value = (flag) => {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  if (!args[index + 1] || args[index + 1].startsWith('--'))
    throw new Error(`Wert für ${flag} fehlt.`);
  return args[index + 1];
};

async function copyOnce(source, destination) {
  try {
    await copyFile(source, destination, constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

async function readConfig(path) {
  // TypeScript is already a development dependency and handles JSONC safely.
  const parsed = ts.parseConfigFileTextToJson(String(path), await readFile(path, 'utf8'));
  if (parsed.error) throw new Error('Ungültige JSONC-Konfiguration; nichts überschrieben.');
  return parsed.config;
}

async function main() {
  if (args.includes('--help')) {
    console.log('npm run configure: lokale Dateien anlegen, vorhandene erhalten.');
    console.log('npm run configure -- --production: eigene HTTPS-Origin und D1-ID eintragen.');
    console.log('Optional: --origin URL --database-id UUID --auth-mode passkey|shared-link');
    return;
  }
  const allowed = new Set(['--production', '--help', '--origin', '--database-id', '--auth-mode']);
  for (let index = 0; index < args.length; index++) {
    if (!allowed.has(args[index])) throw new Error(`Unbekannte Option: ${args[index]}`);
    if (['--origin', '--database-id', '--auth-mode'].includes(args[index])) index++;
  }
  if (!production && args.length) throw new Error('Produktionswerte benötigen --production.');
  if (!production) {
    const config = await readConfig(new URL('../wrangler.example.jsonc', import.meta.url));
    try {
      await writeFile('wrangler.jsonc', `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    await copyOnce(new URL('../.dev.vars.example', import.meta.url), '.dev.vars');
    console.log('Lokale Konfiguration vorhanden. Bestehende Dateien und Secrets bleiben erhalten.');
    return;
  }
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const rawOrigin =
      value('--origin') ?? (await input.question('Eigene vollständige HTTPS-Adresse der App: '));
    const databaseId = (
      value('--database-id') ?? (await input.question('database_id der eigenen D1-Datenbank: '))
    ).trim();
    const authMode =
      value('--auth-mode') ??
      ((await input.question('Anmeldung shared-link oder passkey [shared-link]: ')).trim() ||
        'shared-link');
    const origin = new URL(rawOrigin.trim());
    if (
      origin.protocol !== 'https:' ||
      origin.username ||
      origin.password ||
      origin.pathname !== '/' ||
      origin.search ||
      origin.hash
    )
      throw new Error('Eine HTTPS-Origin ohne Pfad oder Zugangsdaten ist erforderlich.');
    if (
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(databaseId) ||
      /^0{8}-0{4}-0{4}-0{4}-0{12}$/u.test(databaseId)
    )
      throw new Error('Eine echte D1-database_id ist erforderlich.');
    if (!['passkey', 'shared-link'].includes(authMode))
      throw new Error('Anmeldemodus muss passkey oder shared-link sein.');
    let config;
    try {
      config = await readConfig('wrangler.jsonc');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      config = await readConfig(new URL('../wrangler.example.jsonc', import.meta.url));
    }
    const workerName = origin.hostname.endsWith('.workers.dev')
      ? origin.hostname.split('.')[0]
      : config.name;
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/u.test(workerName))
      throw new Error('Ungültiger Worker-Name in der Origin.');
    config.name = workerName;
    const database = config.d1_databases?.find((binding) => binding.binding === 'DB');
    if (!database) throw new Error('Das D1-Binding DB fehlt; bitte die Vorlage prüfen.');
    database.database_id = databaseId;
    config.vars = {
      ...config.vars,
      AUTH_MODE: authMode,
      ORIGIN: origin.origin,
      RP_ID: origin.hostname,
    };
    await mkdir('.wrangler', { recursive: true });
    try {
      await copyFile('wrangler.jsonc', '.wrangler/wrangler-before-configure.jsonc');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await writeFile('wrangler.jsonc', `${JSON.stringify(config, null, 2)}\n`);
    await copyOnce(new URL('../.dev.vars.example', import.meta.url), '.dev.vars');
    console.log('Eigene Produktionskonfiguration gespeichert; lokale .dev.vars erhalten.');
    console.log('Es wurden keine Cloudflare-Ressourcen erstellt oder verändert.');
  } finally {
    input.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Konfiguration fehlgeschlagen.');
  process.exitCode = 1;
});
