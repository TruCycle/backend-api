/*
 * Shared guard for the QA fixture Postgres check scripts. They build schemas with
 * synchronize: true, run migrations and delete rows, so they must only ever reach the
 * disposable container started by scripts/qa-fixtures-postgres-check.sh. Call this before
 * constructing any DataSource.
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export function assertDisposableLocalPostgres(env: NodeJS.ProcessEnv = process.env): void {
  if (env.QA_FIXTURE_PG_CHECK !== '1' || !LOOPBACK_HOSTS.has(String(env.PGHOST))) {
    throw new Error('Refusing to run: PGHOST must be 127.0.0.1, ::1 or localhost and QA_FIXTURE_PG_CHECK=1 '
      + '(a disposable container from scripts/qa-fixtures-postgres-check.sh)');
  }
}
