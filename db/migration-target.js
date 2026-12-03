import pg from 'pg';

const PRODUCTION_CONFIRMATION = 'I_ACKNOWLEDGE_PRODUCTION_SCHEMA_MIGRATION';

export function assertSafeMigrationTarget({
  databaseUrl,
  nodeEnv = process.env.NODE_ENV,
  command = process.env.npm_lifecycle_event,
  confirmation = process.env.CONFIRM_NEON_PRODUCTION_MIGRATION,
  expectedHost = process.env.EXPECTED_PRODUCTION_DB_HOST,
  expectedDatabase = process.env.EXPECTED_PRODUCTION_DB_NAME,
}) {
  if (!databaseUrl) throw new Error('DATABASE_URL is required.');

  const url = new URL(databaseUrl);
  const database = decodeURIComponent(url.pathname.slice(1));
  const hostname = url.hostname.toLowerCase();
  const parameters = new pg.Client({ connectionString: databaseUrl }).connectionParameters;
  const entries = [...url.searchParams.entries()];
  const validQuery = entries.every(([key, value]) =>
    (key === 'sslmode' && ['require', 'verify-full'].includes(value)) ||
    (key === 'channel_binding' && value === 'require')) &&
    new Set(entries.map(([key]) => key)).size === entries.length;
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !hostname || hostname.includes(',') ||
      !database || url.hash || !validQuery || Number(url.port || 5432) !== 5432 ||
      parameters.host?.toLowerCase() !== hostname.replace(/^\[|\]$/g, '') ||
      Number(parameters.port) !== 5432 || parameters.database !== database) {
    throw new Error('Invalid or ambiguous PostgreSQL migration target.');
  }

  if (nodeEnv === 'production') {
    const neonHost = hostname.endsWith('.neon.tech') && hostname.length > '.neon.tech'.length;
    if (command !== 'db:migrate' || !neonHost || confirmation !== PRODUCTION_CONFIRMATION ||
        typeof expectedHost !== 'string' || hostname !== expectedHost.toLowerCase() ||
        !expectedDatabase || database !== expectedDatabase || !url.searchParams.has('sslmode')) {
      throw new Error('Production Neon migrations require npm run db:migrate and CONFIRM_NEON_PRODUCTION_MIGRATION=I_ACKNOWLEDGE_PRODUCTION_SCHEMA_MIGRATION.');
    }
    return database;
  }

  if (confirmation) {
    throw new Error('CONFIRM_NEON_PRODUCTION_MIGRATION is only valid with NODE_ENV=production.');
  }

  const localHost = ['localhost', '127.0.0.1', '::1', '192.168.174.10'].includes(hostname);
  const testDatabase = database === 'agromarket_test';
  const vmDatabase = database === 'agromarket' && hostname === '192.168.174.10';
  if (!localHost || !(testDatabase || vmDatabase)) {
    throw new Error('db is restricted to agromarket_test or agromarket on PostgreSQL VM 192.168.174.10, outside production.');
  }
  return database;
}
