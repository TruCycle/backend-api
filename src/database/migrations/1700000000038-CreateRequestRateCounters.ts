import type { MigrationInterface, QueryRunner } from 'typeorm';

// Per-address and per-account request budgets (REQUEST_RATE_LIMITS). Subjects
// are stored only as HMAC-SHA256 digests; the operation check is a name pattern
// so a new budget does not need another migration.
export class CreateRequestRateCounters1700000000038 implements MigrationInterface {
  name = 'CreateRequestRateCounters1700000000038';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE public.request_rate_counter (
      window_minute bigint NOT NULL CHECK (window_minute >= 0),
      operation text NOT NULL CHECK (operation ~ '^[a-z_]{1,32}$'),
      subject_kind text NOT NULL CHECK (subject_kind IN ('ip', 'account')),
      subject_digest bytea NOT NULL CHECK (octet_length(subject_digest) = 32),
      hits integer NOT NULL CHECK (hits BETWEEN 1 AND 1000000),
      PRIMARY KEY (window_minute, operation, subject_kind, subject_digest)
    )`);
    await queryRunner.query('ALTER TABLE public.request_rate_counter ENABLE ROW LEVEL SECURITY');
    await queryRunner.query('REVOKE ALL ON TABLE public.request_rate_counter FROM PUBLIC');
    await queryRunner.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON TABLE public.request_rate_counter FROM anon; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE ALL ON TABLE public.request_rate_counter FROM authenticated; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN REVOKE ALL ON TABLE public.request_rate_counter FROM service_role; END IF;
    END $$`);
  }

  async down(): Promise<void> {
    throw new Error('Unset REQUEST_RATE_LIMITS and review the request counters before any rollback');
  }
}
