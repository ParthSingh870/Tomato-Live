import { afterEach, describe, expect, it } from 'vitest';
import { getVerifiedTestDatabaseUrl } from '../database/helpers/test-database.js';

describe('Test database isolation fail-closed checks', () => {
  const originalTestDbUrl = process.env['TEST_DATABASE_URL'];
  const originalPgHost = process.env['PGHOST'];
  const originalPgPort = process.env['PGPORT'];
  const originalPgDb = process.env['PGDATABASE'];

  afterEach(() => {
    if (originalTestDbUrl === undefined) delete process.env['TEST_DATABASE_URL'];
    else process.env['TEST_DATABASE_URL'] = originalTestDbUrl;

    if (originalPgHost === undefined) delete process.env['PGHOST'];
    else process.env['PGHOST'] = originalPgHost;

    if (originalPgPort === undefined) delete process.env['PGPORT'];
    else process.env['PGPORT'] = originalPgPort;

    if (originalPgDb === undefined) delete process.env['PGDATABASE'];
    else process.env['PGDATABASE'] = originalPgDb;
  });

  it('rejects missing, development, non-local, wrong-port, and PG* override configurations', () => {
    delete process.env['TEST_DATABASE_URL'];
    expect(() => getVerifiedTestDatabaseUrl()).toThrow(/TEST_DATABASE_URL is not set/);

    process.env['TEST_DATABASE_URL'] = 'postgresql://user:pass@127.0.0.1:5433/tomato_live';
    expect(() => getVerifiedTestDatabaseUrl()).toThrow(/Only "tomato_live_test" is permitted/);

    process.env['TEST_DATABASE_URL'] =
      'postgresql://user:pass@db.prod.example.com:5433/tomato_live_test';
    expect(() => getVerifiedTestDatabaseUrl()).toThrow(/Refusing non-local host/);

    process.env['TEST_DATABASE_URL'] = 'postgresql://user:pass@127.0.0.1:5432/tomato_live_test';
    expect(() => getVerifiedTestDatabaseUrl()).toThrow(/Refusing PostgreSQL port "5432"/);

    process.env['TEST_DATABASE_URL'] = 'postgresql://user:pass@127.0.0.1:5433/tomato_live_test';
    process.env['PGDATABASE'] = 'tomato_live';
    expect(() => getVerifiedTestDatabaseUrl()).toThrow(/Refusing PGDATABASE override/);
    delete process.env['PGDATABASE'];

    process.env['PGPORT'] = '5432';
    expect(() => getVerifiedTestDatabaseUrl()).toThrow(/Refusing PGPORT override/);
  });

  it('accepts valid isolated tomato_live_test URL on 127.0.0.1:5433', () => {
    delete process.env['PGHOST'];
    delete process.env['PGPORT'];
    delete process.env['PGDATABASE'];
    process.env['TEST_DATABASE_URL'] = 'postgresql://user:pass@127.0.0.1:5433/tomato_live_test';
    expect(getVerifiedTestDatabaseUrl()).toBe(
      'postgresql://user:pass@127.0.0.1:5433/tomato_live_test',
    );
  });
});
