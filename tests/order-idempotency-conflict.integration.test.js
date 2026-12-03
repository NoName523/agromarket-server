import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import dotenv from 'dotenv';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { assertTestInitConfiguration, assertTestInitTarget } from '../db/test-init-guard.js';

test('idempotency conflict from a writer without the advisory lock', async () => {
  const env = dotenv.parse(readFileSync('.env.test'));
  assertTestInitConfiguration({ databaseUrl: env.DATABASE_URL, nodeEnv: 'test', ci: 'false' });
  const probe = new pg.Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 5000 });
  await probe.connect();
  try { await assertTestInitTarget(probe, { nodeEnv: 'test', ci: 'false' }); }
  finally { await probe.end(); }

  process.env.DATABASE_URL = env.DATABASE_URL;
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.JWT_EXPIRES_IN = '2h';
  process.env.LOGIN_ATTEMPT_SECRET = randomBytes(32).toString('hex');
  const { pool } = await import('../db/pool.js');
  const { default: app } = await import('../app.js');
  const originalConnect = pool.connect.bind(pool);
  let userId, productId;
  try {
    const schema = await pool.query("SELECT to_regclass('public.purchase_orders') AS orders, EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='purchase_orders' AND column_name='idempotency_key') AS ready");
    assert.ok(schema.rows[0].orders && schema.rows[0].ready, 'Test database must already have migration 014');
    userId = (await pool.query("INSERT INTO public.users (name,email,password_hash) VALUES ('Test',$1,'hash') RETURNING id", [`${randomUUID()}@example.invalid`])).rows[0].id;
    productId = (await pool.query("INSERT INTO public.products (name,price,stock) VALUES ('Conflict test',10,2) RETURNING id")).rows[0].id;
    const key = randomUUID();
    let writerId;
    let injected = false;
    pool.connect = async () => {
      const client = await originalConnect();
      const query = client.query.bind(client);
      const release = client.release.bind(client);
      client.release = (...args) => { client.query = query; release(...args); };
      client.query = async (sql, values) => {
        const result = await query(sql, values);
        if (!injected && typeof sql === 'string' && sql.startsWith('SELECT * FROM public.purchase_orders WHERE user_id')) {
          injected = true;
          const writer = await originalConnect();
          try {
            await assertTestInitTarget(writer, { nodeEnv: 'test', ci: 'false' });
            await writer.query('BEGIN');
            writerId = (await writer.query("INSERT INTO public.purchase_orders (user_id,address,total_price,idempotency_key) VALUES ($1,'Test address',10,$2) RETURNING id", [userId, key])).rows[0].id;
            await writer.query('INSERT INTO public.order_items (order_id,product_id,quantity,unit_price) VALUES ($1,$2,1,10)', [writerId, productId]);
            await writer.query('UPDATE public.products SET stock=stock-1 WHERE id=$1', [productId]);
            await writer.query('COMMIT');
          } catch (error) { await writer.query('ROLLBACK'); throw error; }
          finally { writer.release(); }
        }
        return result;
      };
      return client;
    };
    const token = jwt.sign({ role: 'user' }, process.env.JWT_SECRET, { subject: String(userId) });
    const response = await request(app).post('/api/orders').set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key).send({ address: 'Test address', items: [{ productId, quantity: 1 }] });
    assert.equal(response.status, 200);
    assert.equal(response.body.id, writerId);
    pool.connect = originalConnect;
    assert.equal((await pool.query('SELECT stock FROM public.products WHERE id=$1', [productId])).rows[0].stock, 1);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM public.purchase_orders WHERE user_id=$1', [userId])).rows[0].n, 1);
    pool.connect = async () => {
      const client = await originalConnect();
      const query = client.query.bind(client);
      const release = client.release.bind(client);
      client.release = (...args) => { client.query = query; release(...args); };
      client.query = async (sql, values) => {
        if (typeof sql === 'string' && sql.startsWith('INSERT INTO public.purchase_orders')) {
          throw Object.assign(new Error('simulated unique violation'), { code: '23505', constraint: 'another_constraint' });
        }
        return query(sql, values);
      };
      return client;
    };
    const unrelated = await request(app).post('/api/orders').set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID()).send({ address: 'Test address', items: [{ productId, quantity: 1 }] });
    assert.equal(unrelated.status, 409);
    pool.connect = originalConnect;
    await pool.query('UPDATE public.products SET stock=0 WHERE id=$1', [productId]);
    const missingKey = randomUUID();
    const shortage = await request(app).post('/api/orders').set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', missingKey).send({ address: 'Test address', items: [{ productId, quantity: 1 }] });
    assert.equal(shortage.status, 409);
    assert.equal(shortage.body.details.available, 0);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM public.purchase_orders WHERE user_id=$1 AND idempotency_key=$2', [userId, missingKey])).rows[0].n, 0);
  } finally {
    pool.connect = originalConnect;
    if (userId) await pool.query('DELETE FROM public.purchase_orders WHERE user_id=$1', [userId]);
    if (productId) await pool.query('DELETE FROM public.products WHERE id=$1', [productId]);
    if (userId) await pool.query('DELETE FROM public.users WHERE id=$1', [userId]);
    await pool.end();
  }
});
