import { readdir, readFile } from 'node:fs/promises';

/** Keep trigger bodies intact: semicolons inside BEGIN/END are not separators. */
export function migrationStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let trigger = false;
  for (const line of sql.split(/\r?\n/u)) {
    if (!line.trim() || line.trim().startsWith('--')) continue;
    if (/^CREATE TRIGGER/iu.test(line.trim())) trigger = true;
    current += `${line}\n`;
    if ((!trigger && line.trim().endsWith(';')) || (trigger && /^END;$/iu.test(line.trim()))) {
      statements.push(current.trim());
      current = '';
      trigger = false;
    }
  }
  if (current.trim()) throw new Error('Incomplete migration');
  return statements;
}

/** Fresh-install tests always apply every checked-in migration, in file order. */
export async function applyMigrations(db: D1Database): Promise<void> {
  const directory = new URL('../../migrations/', import.meta.url);
  const names = (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/u.test(name)).sort();
  for (const name of names) {
    const sql = await readFile(new URL(name, directory), 'utf8');
    await db.batch(migrationStatements(sql).map((statement) => db.prepare(statement)));
  }
}
