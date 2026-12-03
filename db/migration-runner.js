import { readdir, readFile } from 'node:fs/promises';

const defaultDirectory = new URL('./migrations/', import.meta.url);

export function sortMigrationNames(names) {
  const seen = new Set();
  const migrations = names.map((name) => {
    const match = /^(\d+)_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/.exec(name);
    if (!match) throw new Error(`Invalid migration filename: ${name}`);
    const number = BigInt(match[1]);
    const key = number.toString();
    if (seen.has(key)) throw new Error(`Duplicate migration prefix: ${key}`);
    seen.add(key);
    return { name, number };
  });
  return migrations.sort((a, b) => a.number < b.number ? -1 : a.number > b.number ? 1 : 0).map(({ name }) => name);
}

export async function runMigrations(client, directory = defaultDirectory) {
  const names = sortMigrationNames((await readdir(directory)).filter((name) => name.endsWith('.sql')));
  await client.query('SELECT pg_advisory_lock(130014)');
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const result = await client.query('SELECT name FROM public.schema_migrations');
    const applied = new Set(result.rows.map((row) => row.name));
    for (const name of names) {
      if (applied.has(name)) continue;
      const sql = await readFile(new URL(name, directory), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO public.schema_migrations (name) VALUES ($1)', [name]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(130014)');
  }
}
