import { DataSource } from 'typeorm';

import { main as applyHeadMigrations } from './apply-head-migrations';
import { main as buildBaseline } from './build-baseline';
import { main as runCheck } from './check';
import { assertDisposableLocalPostgres } from './disposable-pg-guard';

jest.mock('typeorm', () => ({ ...jest.requireActual('typeorm'), DataSource: jest.fn() }));

describe('QA fixture Postgres scripts only reach a disposable local database', () => {
  let originalEnvironment: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnvironment = { ...process.env };
    (DataSource as unknown as jest.Mock).mockReset();
  });

  afterEach(() => {
    process.env = originalEnvironment;
  });

  it.each(['127.0.0.1', '::1', 'localhost'])('allows %s with QA_FIXTURE_PG_CHECK=1', (host) => {
    expect(() => assertDisposableLocalPostgres({ PGHOST: host, QA_FIXTURE_PG_CHECK: '1' })).not.toThrow();
  });

  it.each([
    ['a remote host', { PGHOST: '192.0.2.1', QA_FIXTURE_PG_CHECK: '1' }],
    ['a hostname', { PGHOST: 'db.example.invalid', QA_FIXTURE_PG_CHECK: '1' }],
    ['no host', { QA_FIXTURE_PG_CHECK: '1' }],
    ['loopback without the flag', { PGHOST: '127.0.0.1' }],
    ['loopback with a wrong flag value', { PGHOST: '127.0.0.1', QA_FIXTURE_PG_CHECK: 'true' }],
  ])('refuses %s', (_case, env) => {
    expect(() => assertDisposableLocalPostgres(env)).toThrow(/Refusing to run/);
  });

  it.each([
    ['build-baseline', buildBaseline],
    ['apply-head-migrations', applyHeadMigrations],
    ['check', runCheck],
  ])('%s refuses PGHOST=192.0.2.1 before constructing a DataSource', async (_name, main) => {
    Object.assign(process.env, {
      PGHOST: '192.0.2.1', PGPORT: '5432', PGUSER: 'u', PGPASSWORD: 'p', PGDATABASE: 'd',
      QA_FIXTURE_PG_CHECK: '1', MAIN_TREE: '/nonexistent',
    });
    await expect(main()).rejects.toThrow(/Refusing to run/);
    expect(DataSource).not.toHaveBeenCalled();
  });

  it.each([
    ['build-baseline', buildBaseline],
    ['apply-head-migrations', applyHeadMigrations],
    ['check', runCheck],
  ])('%s refuses loopback without QA_FIXTURE_PG_CHECK=1', async (_name, main) => {
    process.env.PGHOST = '127.0.0.1';
    delete process.env.QA_FIXTURE_PG_CHECK;
    await expect(main()).rejects.toThrow(/Refusing to run/);
    expect(DataSource).not.toHaveBeenCalled();
  });
});
