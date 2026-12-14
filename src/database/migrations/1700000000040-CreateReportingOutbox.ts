import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Council Dashboard L1, reporting outbox (behind COUNCIL_REPORTING_OUTBOX_ENABLED,
 * default off). Additive only: creates a private schema `reporting_in` and table
 * `reporting_in.council_event_outbox`, with zero personal data columns and zero
 * changes to existing tables or rows.
 *
 * `council_event_outbox` holds only Contract v1 event fields (`event_id` as `id`,
 * `type` as `event_type`, `occurred_at`, `council_id`, `zone_code`, `item_id`,
 * `actor_class`, `partner_org_id`, `channel`, `partner_route`, `material`,
 * `category`) plus `created_at` and `exported_at`. Resident names, contact
 * details, and exact location details are never stored.
 *
 * Rollback: set COUNCIL_REPORTING_OUTBOX_ENABLED=false (or unset) and leave
 * reporting_in.council_event_outbox in place. Nothing writes or reads it while
 * the flag is off. down() fails closed because dropping an outbox table could
 * destroy unexported telemetry; any destructive rollback needs a separate,
 * reviewed migration.
 */
export class CreateReportingOutbox1700000000040 implements MigrationInterface {
  name = 'CreateReportingOutbox1700000000040';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('CREATE SCHEMA IF NOT EXISTS reporting_in');
    await queryRunner.query('REVOKE ALL ON SCHEMA reporting_in FROM PUBLIC');
    await queryRunner.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON SCHEMA reporting_in FROM anon; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE ALL ON SCHEMA reporting_in FROM authenticated; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN REVOKE ALL ON SCHEMA reporting_in FROM service_role; END IF;
    END $$`);

    await queryRunner.query(`CREATE TABLE reporting_in.council_event_outbox (
      id uuid PRIMARY KEY,
      event_type text NOT NULL CHECK (event_type IN (
        'item.listed',
        'item.check_passed',
        'item.check_failed',
        'item.matched',
        'handover.recorded',
        'handover.refused',
        'item.withdrawn',
        'item.expired',
        'recycling_point.used',
        'flytipping.reported'
      )),
      occurred_at timestamptz NOT NULL,
      council_id text NULL CHECK (council_id IS NULL OR council_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      zone_code text NULL CHECK (zone_code IS NULL OR zone_code ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      item_id uuid NULL,
      actor_class text NOT NULL CHECK (actor_class IN ('resident', 'business', 'partner')),
      partner_org_id uuid NULL,
      channel text NULL CHECK (channel IS NULL OR channel IN ('p2p', 'b2c', 'b2b', 'recycling_point')),
      partner_route boolean NULL,
      material text NULL CHECK (material IS NULL OR material IN (
        'furniture',
        'electricals',
        'textiles',
        'wood',
        'metal',
        'plastics',
        'mixed',
        'other'
      )),
      category text NULL CHECK (category IS NULL OR char_length(category) BETWEEN 1 AND 80),
      created_at timestamptz NOT NULL DEFAULT now(),
      exported_at timestamptz NULL,
      CHECK (event_type <> 'flytipping.reported' OR item_id IS NULL),
      CHECK (event_type IN ('flytipping.reported', 'recycling_point.used') OR item_id IS NOT NULL),
      CHECK (event_type NOT IN ('handover.recorded', 'recycling_point.used') OR channel IS NOT NULL)
    )`);

    await queryRunner.query(
      'CREATE INDEX council_event_outbox_pending ON reporting_in.council_event_outbox (occurred_at ASC, id ASC) WHERE exported_at IS NULL',
    );
    await queryRunner.query(
      'CREATE INDEX council_event_outbox_item_id ON reporting_in.council_event_outbox (item_id) WHERE item_id IS NOT NULL',
    );

    await queryRunner.query('ALTER TABLE reporting_in.council_event_outbox ENABLE ROW LEVEL SECURITY');
    await queryRunner.query('REVOKE ALL ON TABLE reporting_in.council_event_outbox FROM PUBLIC');
    await queryRunner.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON TABLE reporting_in.council_event_outbox FROM anon; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE ALL ON TABLE reporting_in.council_event_outbox FROM authenticated; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN REVOKE ALL ON TABLE reporting_in.council_event_outbox FROM service_role; END IF;
    END $$`);
  }

  async down(): Promise<void> {
    throw new Error(
      'Roll back by setting COUNCIL_REPORTING_OUTBOX_ENABLED=false and leaving reporting_in.council_event_outbox in place; dropping the reporting outbox requires separate review',
    );
  }
}
