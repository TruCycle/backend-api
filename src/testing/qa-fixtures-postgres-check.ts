/*
 * Runs QaFixturesService against a real Postgres built like production (rehearsal 2b plus
 * migrations 027-036). Started by scripts/qa-fixtures-postgres-check.sh, which creates and
 * removes a disposable container. Refuses to run unless PGHOST is a loopback address and
 * QA_FIXTURE_PG_CHECK=1, so it cannot be pointed at a shared database by accident.
 */
import { strict as assert } from 'node:assert';
import { join } from 'node:path';

import { ConflictException, HttpException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { buildDatabaseOptions } from '../database/database-options';
import { QaFixturesService } from '../modules/admin/qa-fixtures.service';
import { User } from '../modules/users/user.entity';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = ID(1);
const QA_A = ID(2);
const QA_B = ID(3);
const QA_LATE = ID(4);
const LOOKALIKE = ID(5);
const REAL = ID(6);
const ITEM_QA = ID(20);
const ITEM_REAL = ID(21);
const CLAIM_QA = ID(30);
const CLAIM_REAL = ID(31);
const ROOM_QA = ID(40);
const ROOM_REAL = ID(41);

function pass(message: string) {
  console.log(`PASS ${message}`);
}

async function expectStatus(promise: Promise<unknown>, status: number, label: string) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HttpException, `${label}: expected HttpException, got ${String(error)}`);
    assert.equal(error.getStatus(), status, `${label}: status`);
    if (status === 409) assert.ok(error instanceof ConflictException);
    return;
  }
  assert.fail(`${label}: expected ${status}, but the call succeeded`);
}

async function tableCounts(ds: DataSource): Promise<Record<string, number>> {
  const tables: { name: string }[] = await ds.query(`SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name NOT IN ('spatial_ref_sys') ORDER BY 1`);
  const counts: Record<string, number> = {};
  for (const { name } of tables) {
    const [row] = await ds.query(`SELECT count(*)::int AS n FROM "${name}"`);
    counts[name] = Number(row.n);
  }
  return counts;
}

async function seed(ds: DataSource) {
  await ds.query(`INSERT INTO role (id, code) VALUES ($1, 'admin'), ($2, 'customer')`, [ID(90), ID(91)]);
  const users: [string, string, string, string | null][] = [
    [ADMIN, 'ops@example.invalid', '2020-01-01T00:00:00Z', null],
    [QA_A, 'QA.Donor@Example.invalid', '2020-06-01T00:00:00Z', null],
    [QA_B, 'qa.collector@example.invalid', '2020-06-02T00:00:00Z', null],
    [QA_LATE, 'qa.late@example.invalid', '2021-06-01T00:00:00Z', null],
    [LOOKALIKE, 'qa.donor@example.invalid.other', '2020-06-01T00:00:00Z', null],
    [REAL, 'real.person@example.invalid', '2020-07-01T00:00:00Z', QA_A],
  ];
  for (const [id, email, createdAt, referredBy] of users) {
    await ds.query(`INSERT INTO "user" (id, email, status, "createdAt", "referredBy") VALUES ($1, $2, 'active', $3, $4)`,
      [id, email, createdAt, referredBy]);
  }
  await ds.query(`INSERT INTO user_role (user_id, role_id) VALUES ($1, $5), ($2, $6), ($3, $6), ($4, $6)`,
    [ADMIN, QA_A, QA_B, REAL, ID(90), ID(91)]);
  for (const [id, donor, title] of [[ITEM_QA, QA_A, 'QA chair'], [ITEM_REAL, REAL, 'Real lamp']]) {
    await ds.query(`INSERT INTO item (id, donor_id, title, condition, category, pickup_option, status, address_line,
        postcode, location, latitude, longitude)
      VALUES ($1, $2, $3, 'good', 'furniture', 'donate', 'active', 'Synthetic', 'E16 2RD',
        ST_SetSRID(ST_MakePoint(0.02, 51.5), 4326), 51.5, 0.02)`, [id, donor, title]);
  }
  await ds.query(`INSERT INTO claim (id, item_id, collector_id) VALUES ($1, $2, $3), ($4, $2, $5)`,
    [CLAIM_QA, ITEM_QA, QA_B, CLAIM_REAL, REAL]);
  await ds.query(`INSERT INTO message_room (id, "userOneId", "userTwoId", "pairKey") VALUES ($1, $2, $3, 'qa'), ($4, $5, $3, 'real')`,
    [ROOM_QA, QA_A, QA_B, ROOM_REAL, REAL]);
  await ds.query(`INSERT INTO message ("roomId", "senderId", text) VALUES ($1, $2, 'qa hello'), ($3, $4, 'real hello')`,
    [ROOM_QA, QA_A, ROOM_REAL, REAL]);
  await ds.query(`INSERT INTO notification (user_id, type, title) VALUES ($1, 'test', 'qa'), ($2, 'test', 'real')`, [QA_A, REAL]);
  await ds.query(`INSERT INTO wallet ("ownerId", currency) VALUES ($1, 'PTS')`, [QA_B]);
}

async function main() {
  if (process.env.QA_FIXTURE_PG_CHECK !== '1' || !['127.0.0.1', 'localhost', '::1'].includes(String(process.env.PGHOST))) {
    throw new Error('Refusing to run: only for a disposable local container (see scripts/qa-fixtures-postgres-check.sh)');
  }
  process.env.QA_FIXTURE_CLEANUP_ENABLED = 'true';
  process.env.QA_FIXTURE_EMAILS = 'qa.donor@example.invalid, QA.Collector@example.invalid,qa.late@example.invalid';
  process.env.QA_FIXTURE_CREATED_BEFORE = '2021-01-01';

  const ds = new DataSource({
    ...buildDatabaseOptions({
      host: String(process.env.PGHOST), port: Number(process.env.PGPORT), user: String(process.env.PGUSER),
      password: String(process.env.PGPASSWORD), name: String(process.env.PGDATABASE), ssl: false, logging: false,
    }),
    entities: [join(__dirname, '../modules/**/*.entity.ts')],
  });
  await ds.initialize();
  try {
    await seed(ds);
    const service = new QaFixturesService(ds.getRepository(User));

    // 1. Dry run: matches only the two allowlisted accounts created before the cutoff, and blocks.
    const dry = await service.run(ADMIN, { confirm: false });
    assert.deepEqual(dry.accounts.map((account) => account.id), [QA_A, QA_B]);
    assert.equal(dry.expected_account_ids, `${QA_A},${QA_B}`);
    pass('dry run matches exactly the 2 allowlisted accounts created before the cutoff (not the late or look-alike ones)');
    assert.equal(dry.blocked, true);
    assert.deepEqual(dry.counterpart_impact.claims_with_other_users, [CLAIM_REAL]);
    assert.deepEqual(dry.counterpart_impact.message_rooms_with_other_users, [ROOM_REAL]);
    assert.deepEqual(dry.counterpart_impact.users_referred_by_qa_accounts, [REAL]);
    const otherImpact = Object.entries(dry.counterpart_impact)
      .filter(([name, ids]) => ids.length && !['claims_with_other_users', 'message_rooms_with_other_users',
        'users_referred_by_qa_accounts'].includes(name));
    assert.deepEqual(otherImpact, []);
    pass(`dry run is blocked: ${dry.blocked_reasons.join('; ')}`);
    assert.deepEqual(
      Object.fromEntries(Object.entries(dry.cascaded_row_counts).filter(([, n]) => n > 0)),
      { user_role: 2, item: 1, claim: 1, message_room: 1, message: 1, notification: 1, wallet: 1 },
    );
    pass(`cascaded_row_counts count QA-only rows: ${JSON.stringify(dry.cascaded_row_counts)}`);

    // 2. Confirm while blocked, or with the wrong ids: 409 and nothing changes.
    const beforeRefusal = await tableCounts(ds);
    await expectStatus(service.run(ADMIN, { confirm: true, expectedAccountIds: [QA_A, QA_B] }), 409, 'blocked confirm');
    await expectStatus(service.run(ADMIN, { confirm: true, expectedAccountIds: [QA_A] }), 409, 'subset confirm');
    await expectStatus(service.run(ADMIN, { confirm: true }), 409, 'missing ids confirm');
    assert.deepEqual(await tableCounts(ds), beforeRefusal);
    pass('confirm returns 409 (blocked, subset ids, missing ids) and every table row count is unchanged');

    // 3. Resolve the counterpart rows by hand, then confirm.
    await ds.query('DELETE FROM claim WHERE id = $1', [CLAIM_REAL]);
    await ds.query('DELETE FROM message_room WHERE id = $1', [ROOM_REAL]);
    await ds.query('UPDATE "user" SET "referredBy" = NULL WHERE id = $1', [REAL]);
    const plan = await service.run(ADMIN, { confirm: false });
    assert.equal(plan.blocked, false);
    pass('after removing the counterpart rows the dry run is no longer blocked');
    const before = await tableCounts(ds);
    const removed = await service.run(ADMIN, { confirm: true, expectedAccountIds: plan.expected_account_ids.split(',') });
    assert.equal(removed.removed_accounts, 2);
    const after = await tableCounts(ds);
    const expectedDrop: Record<string, number> = { ...plan.cascaded_row_counts, user: 2 };
    for (const table of Object.keys(before)) {
      assert.equal(before[table] - after[table], expectedDrop[table] ?? 0, `rows removed from ${table}`);
    }
    pass(`confirm removed exactly the planned rows: ${JSON.stringify(Object.fromEntries(
      Object.keys(before).filter((t) => before[t] !== after[t]).map((t) => [t, before[t] - after[t]])))}`);

    const remaining: { id: string }[] = await ds.query('SELECT id FROM "user" ORDER BY id');
    assert.deepEqual(remaining.map((row) => row.id), [ADMIN, QA_LATE, LOOKALIKE, REAL]);
    const realRows = await ds.query(`SELECT
      (SELECT count(*)::int FROM item WHERE donor_id = $1) AS items,
      (SELECT count(*)::int FROM notification WHERE user_id = $1) AS notifications,
      (SELECT count(*)::int FROM user_role WHERE user_id = $1) AS roles`, [REAL]);
    assert.deepEqual(realRows, [{ items: 1, notifications: 1, roles: 1 }]);
    pass('QA accounts are gone; admin, late QA, look-alike and the real user and their rows remain');

    const again = await service.run(ADMIN, { confirm: false });
    assert.deepEqual(again.accounts, []);
    pass('a second dry run matches nothing');
  } finally {
    await ds.destroy();
  }
}

main().then(() => console.log('ALL CHECKS PASSED')).catch((error) => {
  console.error('FAIL', error instanceof Error ? error.message : error);
  process.exit(1);
});
