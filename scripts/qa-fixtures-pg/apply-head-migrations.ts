/*
 * Apply this branch's pending migrations (027-036) on top of the 2b baseline.
 * Only ever point PG* at a disposable local container.
 */
import { DataSource } from 'typeorm';

import { buildDatabaseOptions } from '../../src/database/database-options';
import { migrationRegistry } from '../../src/database/migration-registry';

async function main() {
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

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
