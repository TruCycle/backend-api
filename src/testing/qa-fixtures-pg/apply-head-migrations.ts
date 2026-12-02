/*
 * Apply this branch's pending migrations (027-036) on top of the 2b baseline.
 * Refuses to run unless PGHOST is loopback and QA_FIXTURE_PG_CHECK=1.
 */
import { DataSource } from 'typeorm';

import { buildDatabaseOptions } from '../../database/database-options';

import { assertDisposableLocalPostgres } from './disposable-pg-guard';

export async function main(): Promise<void> {
  assertDisposableLocalPostgres();
  // Loaded only after the guard passes.
  const { migrationRegistry } = await import('../../database/migration-registry');
  const dataSource = new DataSource({
    ...buildDatabaseOptions({
      host: String(process.env.PGHOST), port: Number(process.env.PGPORT), user: String(process.env.PGUSER),
      password: String(process.env.PGPASSWORD), name: String(process.env.PGDATABASE), ssl: false, logging: false,
    }),
    migrations: migrationRegistry,
  });
  await dataSource.initialize();
  const applied = await dataSource.runMigrations({ transaction: 'each' });
  console.log(`head: applied ${applied.map((migration) => migration.name).join(', ')}`);
  await dataSource.destroy();
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
