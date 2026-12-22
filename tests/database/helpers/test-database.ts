import { Client, Pool } from 'pg';

const EXPECTED_TEST_DB = 'tomato_live_test';
const EXPECTED_TEST_PORT = '5433';
const BUSINESS_TABLES = [
  'support_logs',
  'order_events',
  'payment_events',
  'dispatch_offers',
  'order_items',
  'orders',
  'menu_items',
  'riders',
  'restaurants',
  'customers',
  'users',
] as const;

export function getVerifiedTestDatabaseUrl(): string {
  const urlStr = process.env['TEST_DATABASE_URL'];
  if (!urlStr || urlStr.trim() === '') {
    throw new Error(
      'TEST_DATABASE_URL is not set. Refusing to run database tests or fall back to DATABASE_URL.',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error('TEST_DATABASE_URL is not a valid URL.');
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error('TEST_DATABASE_URL must use postgresql:// or postgres:// protocol.');
  }

  const dbName = parsed.pathname.replace(/^\//, '');
  if (dbName !== EXPECTED_TEST_DB) {
    throw new Error(
      `Refusing to target database "${dbName}". Only "${EXPECTED_TEST_DB}" is permitted.`,
    );
  }

  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error(`Refusing non-local host "${parsed.hostname}" for isolated database tests.`);
  }

  const port = parsed.port || '5432';
  if (port !== EXPECTED_TEST_PORT) {
    throw new Error(
      `Refusing PostgreSQL port "${port}" for isolated database tests. Expected "${EXPECTED_TEST_PORT}".`,
    );
  }

  const pgHost = process.env['PGHOST'];
  if (pgHost && pgHost !== '127.0.0.1' && pgHost !== 'localhost') {
    throw new Error(`Refusing PGHOST override "${pgHost}" for isolated database tests.`);
  }
  const pgPort = process.env['PGPORT'];
  if (pgPort && pgPort !== EXPECTED_TEST_PORT) {
    throw new Error(`Refusing PGPORT override "${pgPort}" for isolated database tests.`);
  }
  const pgDatabase = process.env['PGDATABASE'];
  if (pgDatabase && pgDatabase !== EXPECTED_TEST_DB) {
    throw new Error(`Refusing PGDATABASE override "${pgDatabase}" for isolated database tests.`);
  }

  return urlStr;
}

export async function verifyPrismaAndPgUseSameTestDb(
  prisma: { $queryRaw: <T>(query: TemplateStringsArray) => Promise<T> },
  pgClient: Client,
): Promise<void> {
  const [pgRes, prismaRes] = await Promise.all([
    pgClient.query<{ db: string }>('SELECT current_database() AS db'),
    prisma.$queryRaw<Array<{ db: string }>>`SELECT current_database() AS db`,
  ]);
  const pgDb = pgRes.rows[0]?.db;
  const prismaDb = prismaRes[0]?.db;
  if (pgDb !== EXPECTED_TEST_DB || prismaDb !== EXPECTED_TEST_DB) {
    throw new Error(
      `Database isolation mismatch: pg="${pgDb ?? 'unknown'}", prisma="${prismaDb ?? 'unknown'}", expected="${EXPECTED_TEST_DB}".`,
    );
  }
}

export async function verifyConnectedToTestDb(client: Client): Promise<{
  dbName: string;
  pid: number;
}> {
  const res = await client.query<{ db_name: string; pid: number }>(
    'SELECT current_database() AS db_name, pg_backend_pid() AS pid',
  );
  const row = res.rows[0];
  if (!row || row.db_name !== EXPECTED_TEST_DB) {
    throw new Error(
      `Connected database "${row?.db_name ?? 'unknown'}" is not "${EXPECTED_TEST_DB}". Aborting.`,
    );
  }
  return { dbName: row.db_name, pid: row.pid };
}

export async function openTestClient(statementTimeoutMs = 10_000): Promise<Client> {
  const connectionString = getVerifiedTestDatabaseUrl();
  const client = new Client({
    connectionString,
    statement_timeout: statementTimeoutMs,
  });
  await client.connect();
  await verifyConnectedToTestDb(client);
  return client;
}

export function createTestPool(max = 25): Pool {
  const connectionString = getVerifiedTestDatabaseUrl();
  return new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
  });
}

export async function truncateTestTables(client: Client): Promise<void> {
  await verifyConnectedToTestDb(client);
  await client.query(`TRUNCATE TABLE ${BUSINESS_TABLES.join(', ')} RESTART IDENTITY CASCADE`);
}

export function must<T>(val: T | undefined, msg = 'Expected defined value'): T {
  if (val === undefined) {
    throw new Error(msg);
  }
  return val;
}

export async function withLockedTx<T>(
  client: Client,
  fn: (c: Client) => Promise<T>,
  lockTimeoutMs = 2_000,
): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL lock_timeout = '${String(lockTimeoutMs)}ms'`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}
