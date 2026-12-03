import { describe, expect, it } from 'vitest';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runMigrations, sortMigrationNames } from '../db/migration-runner.js';
import { pool } from '../db/pool.js';
import { assertTestInitTarget } from '../db/test-init-guard.js';

describe('migration runner', () => {
  it('sorts numerically and rejects invalid or duplicate prefixes', () => {
    expect(sortMigrationNames(['100_last.sql', '2_next.sql', '013_orders.sql']))
      .toEqual(['2_next.sql', '013_orders.sql', '100_last.sql']);
    expect(() => sortMigrationNames(['013_a.sql', '13_b.sql'])).toThrow(/Duplicate/);
    expect(() => sortMigrationNames(['oops.sql'])).toThrow(/Invalid/);
  });

  it('commits migrations in order, skips history and rolls back failures', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'migrations-'));
    const url = pathToFileURL(dir + '/');
    const calls = [];
    const applied = new Set(['1_old.sql']);
    const client = { async query(sql, params) {
      calls.push(sql);
      if (sql === 'SELECT name FROM public.schema_migrations') return { rows: [...applied].map(name => ({ name })) };
      if (sql === 'FAIL') throw new Error('SQL failed');
      if (sql.startsWith('INSERT INTO public.schema_migrations')) applied.add(params[0]);
      return { rows: [] };
    } };
    try {
      await writeFile(join(dir, '1_old.sql'), 'OLD');
      await writeFile(join(dir, '2_second.sql'), 'SECOND');
      await writeFile(join(dir, '10_last.sql'), 'LAST');
      await runMigrations(client, url);
      expect(calls).not.toContain('OLD');
      expect(calls.indexOf('SECOND')).toBeLessThan(calls.indexOf('LAST'));
      expect(calls.indexOf('SECOND')).toBeLessThan(calls.findIndex(sql => sql.startsWith('INSERT INTO')));
      const length = calls.length;
      await runMigrations(client, url);
      expect(calls.slice(length)).not.toContain('SECOND');
      await writeFile(join(dir, '11_fail.sql'), 'FAIL');
      await expect(runMigrations(client, url)).rejects.toThrow('SQL failed');
      expect(calls).toContain('ROLLBACK');
      expect(applied.has('11_fail.sql')).toBe(false);
      expect(calls.at(-1)).toContain('pg_advisory_unlock');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('records 013 and 014 on the isolated database and safely repeats both', async () => {
    const client = await pool.connect();
    try {
      await assertTestInitTarget(client);
      const before = await client.query('SELECT name, applied_at FROM public.schema_migrations ORDER BY name');
      expect(before.rows.map(r => r.name)).toEqual(expect.arrayContaining(['013_orders.sql', '014_order_idempotency.sql']));
      await runMigrations(client);
      expect((await client.query('SELECT name, applied_at FROM public.schema_migrations ORDER BY name')).rows).toEqual(before.rows);
      await client.query(await readFile(new URL('../db/migrations/013_orders.sql', import.meta.url), 'utf8'));
      await client.query(await readFile(new URL('../db/migrations/014_order_idempotency.sql', import.meta.url), 'utf8'));
      expect((await client.query("SELECT to_regclass('public.orders') IS NOT NULL AS present")).rows[0].present).toBe(true);
    } finally { client.release(); }
  });

  it('backfills old purchases without changing their contents, stock or legacy requests', async () => {
    const client = await pool.connect();
    try {
      await assertTestInitTarget(client);
      await client.query('BEGIN');
      await client.query('ALTER TABLE public.purchase_orders DROP COLUMN idempotency_key');
      const user = await client.query("INSERT INTO public.users (name,email,password_hash) VALUES ('Migration test','migration-test@example.invalid','hash') RETURNING id");
      const product = await client.query("INSERT INTO public.products (name,price,stock) VALUES ('Migration item',12,7) RETURNING id");
      const order = await client.query("INSERT INTO public.purchase_orders (user_id,address,total_price) VALUES ($1,'Test address',24) RETURNING id", [user.rows[0].id]);
      const secondOrder = await client.query("INSERT INTO public.purchase_orders (user_id,address,total_price) VALUES ($1,'Test address',12) RETURNING id", [user.rows[0].id]);
      await client.query('INSERT INTO public.order_items (order_id,product_id,quantity,unit_price) VALUES ($1,$2,2,12)', [order.rows[0].id, product.rows[0].id]);
      const legacy = await client.query("INSERT INTO public.orders (name,email,quantity) VALUES ('Legacy test','legacy@example.invalid',10) RETURNING id");
      const sql = await readFile(new URL('../db/migrations/014_order_idempotency.sql', import.meta.url), 'utf8');
      await client.query(sql);
      const first = await client.query('SELECT id,idempotency_key,total_price FROM public.purchase_orders WHERE id=$1', [order.rows[0].id]);
      const secondKey = await client.query('SELECT idempotency_key FROM public.purchase_orders WHERE id=$1', [secondOrder.rows[0].id]);
      expect(first.rows[0].idempotency_key).not.toBe(secondKey.rows[0].idempotency_key);
      await client.query(sql);
      expect((await client.query('SELECT id,idempotency_key,total_price FROM public.purchase_orders WHERE id=$1', [order.rows[0].id])).rows).toEqual(first.rows);
      expect(first.rows[0]).toMatchObject({ total_price: '24', idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/) });
      expect((await client.query('SELECT stock FROM public.products WHERE id=$1', [product.rows[0].id])).rows[0].stock).toBe(7);
      expect((await client.query('SELECT quantity,unit_price FROM public.order_items WHERE order_id=$1', [order.rows[0].id])).rows[0]).toEqual({ quantity: 2, unit_price: 12 });
      expect((await client.query('SELECT id FROM public.orders WHERE id=$1', [legacy.rows[0].id])).rowCount).toBe(1);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('rolls back failed SQL and serializes concurrent runners on PostgreSQL', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'migrations-live-'));
    const url = pathToFileURL(dir + '/');
    const first = await pool.connect();
    const second = await pool.connect();
    let targetsVerified = false;
    try {
      await assertTestInitTarget(first);
      await assertTestInitTarget(second);
      targetsVerified = true;
      await writeFile(join(dir, '990_test_fail.sql'), 'CREATE TABLE public.lab13_runner_fail (id int); SELECT 1/0;');
      await expect(runMigrations(first, url)).rejects.toMatchObject({ code: '22012' });
      expect((await first.query("SELECT to_regclass('public.lab13_runner_fail') AS name")).rows[0].name).toBeNull();
      expect((await first.query("SELECT name FROM public.schema_migrations WHERE name='990_test_fail.sql'")).rowCount).toBe(0);
      await rm(join(dir, '990_test_fail.sql'));
      await writeFile(join(dir, '991_test_once.sql'), 'CREATE TABLE public.lab13_runner_once (id int); SELECT pg_sleep(0.2);');
      await Promise.all([runMigrations(first, url), runMigrations(second, url)]);
      expect((await first.query("SELECT name FROM public.schema_migrations WHERE name='991_test_once.sql'")).rowCount).toBe(1);
    } finally {
      if (targetsVerified) {
        await first.query("DELETE FROM public.schema_migrations WHERE name='991_test_once.sql'");
        await first.query('DROP TABLE IF EXISTS public.lab13_runner_once');
      }
      first.release();
      second.release();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
