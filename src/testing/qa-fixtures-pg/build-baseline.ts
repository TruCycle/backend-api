/*
 * Rehearsal 2b baseline (doc/release/migration-rehearsal.md): main@5bc53a8 booted with
 * TYPEORM_SYNC=true, i.e. its migrations 001-026 followed by entity synchronize.
 * Usage (via scripts/qa-fixtures-postgres-check.sh): QA_FIXTURE_PG_CHECK=1 MAIN_TREE=<checkout of 5bc53a8>
 *   ts-node --transpile-only src/testing/qa-fixtures-pg/build-baseline.ts
 * Refuses to run unless PGHOST is loopback and QA_FIXTURE_PG_CHECK=1.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { DataSource } from 'typeorm';

import { assertDisposableLocalPostgres } from './disposable-pg-guard';

function filesUnder(directory: string, suffix: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) return filesUnder(full, suffix);
    return entry.name.endsWith(suffix) ? [full] : [];
  });
}

export async function main(): Promise<void> {
  assertDisposableLocalPostgres();
  const tree = process.env.MAIN_TREE;
  if (!tree) throw new Error('MAIN_TREE is required');
  const migrationDirectory = join(tree, 'src/database/migrations');
  const migrations = readdirSync(migrationDirectory)
    .filter((name) => /^17000000000(0[1-9]|1\d|2[0-6])-.*\.ts$/.test(name))
    .sort()
    .map((name) => join(migrationDirectory, name));
  if (migrations.length !== 26) throw new Error(`expected 26 baseline migrations, found ${migrations.length}`);
  const dataSource = new DataSource({
    type: 'postgres',
    host: process.env.PGHOST, port: Number(process.env.PGPORT), username: process.env.PGUSER,
    password: process.env.PGPASSWORD, database: process.env.PGDATABASE,
    entities: filesUnder(join(tree, 'src'), '.entity.ts'),
    migrations,
    migrationsRun: true,
    migrationsTransactionMode: 'each',
    synchronize: true,
    logging: false,
  });
  await dataSource.initialize();
  const ledger: { name: string }[] = await dataSource.query('SELECT name FROM migrations ORDER BY "timestamp"');
  console.log(`baseline: ${ledger.length} migrations applied (last ${ledger[ledger.length - 1]?.name}), entities synchronized`);
  await dataSource.destroy();
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
