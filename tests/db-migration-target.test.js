import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeMigrationTarget } from '../db/migration-target.js';

const neonUrl = 'postgresql://ep-example.us-east-2.aws.neon.tech/agromarket?sslmode=require';
const confirmation = 'I_ACKNOWLEDGE_PRODUCTION_SCHEMA_MIGRATION';
const productionTarget = { expectedHost: 'ep-example.us-east-2.aws.neon.tech', expectedDatabase: 'agromarket' };

test('migration target guard permits Neon only with explicit production confirmation', () => {
  assert.equal(assertSafeMigrationTarget({
    databaseUrl: neonUrl,
    nodeEnv: 'production',
    command: 'db:migrate',
    confirmation,
    ...productionTarget,
  }), 'agromarket');
});

test('rejects ambiguous URLs and connection parameter overrides before connecting', () => {
  for (const databaseUrl of [
    'postgresql://localhost:5432/agromarket_test?host=example.neon.tech',
    'postgresql://localhost:5432/agromarket_test?port=5433',
    'postgresql://localhost:5432/agromarket_test?hostaddr=192.0.2.1',
    'postgresql://localhost:5432/agromarket_test?database=other',
    'postgresql://localhost,example.neon.tech:5432/agromarket_test',
    'postgresql://localhost:5433/agromarket_test',
    'postgresql://localhost:5432/other',
  ]) assert.throws(() => assertSafeMigrationTarget({ databaseUrl, nodeEnv: 'test' }));
  assert.throws(() => assertSafeMigrationTarget({ databaseUrl: neonUrl, nodeEnv: 'production',
    command: 'db:migrate', confirmation, ...productionTarget, expectedDatabase: 'wrong' }));
  assert.throws(() => assertSafeMigrationTarget({ databaseUrl: neonUrl, nodeEnv: 'production',
    command: 'db:migrate', ...productionTarget }));
  assert.throws(() => assertSafeMigrationTarget({ databaseUrl: neonUrl.replace('?sslmode=require', ''),
    nodeEnv: 'production', command: 'db:migrate', confirmation, ...productionTarget }));
});

test('migration target guard rejects Neon without production confirmation', () => {
  assert.throws(() => assertSafeMigrationTarget({ databaseUrl: neonUrl, nodeEnv: 'production', command: 'db:migrate' }), /CONFIRM_NEON_PRODUCTION_MIGRATION/);
  assert.throws(() => assertSafeMigrationTarget({
    databaseUrl: neonUrl,
    nodeEnv: 'production',
    command: 'db:migrate',
    confirmation: 'true',
  }), /CONFIRM_NEON_PRODUCTION_MIGRATION/);
});

test('migration target guard keeps the generic db command blocked on Neon', () => {
  assert.throws(() => assertSafeMigrationTarget({
    databaseUrl: neonUrl,
    nodeEnv: 'production',
    command: 'db',
    confirmation,
  }), /npm run db:migrate/);
});

test('migration target guard never permits production migration to VMware', () => {
  assert.throws(() => assertSafeMigrationTarget({
    databaseUrl: 'postgresql://192.168.174.10:5432/agromarket',
    nodeEnv: 'production',
    command: 'db:migrate',
    confirmation,
  }), /Production Neon migrations/);
});

test('migration target guard preserves test and local VM targets outside production', () => {
  assert.equal(assertSafeMigrationTarget({
    databaseUrl: 'postgresql://192.168.174.10:5432/agromarket_test',
    nodeEnv: 'test',
  }), 'agromarket_test');
  assert.equal(assertSafeMigrationTarget({
    databaseUrl: 'postgresql://192.168.174.10:5432/agromarket',
    nodeEnv: 'development',
  }), 'agromarket');
});
