import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Release 3, handoff v2 (behind HANDOFF_V2_ENABLED, default off). Additive only:
 * two new private tables, no change to existing tables or rows.
 *
 * handoff_token stores keyed HMAC-SHA256 digests of the QR token and the typed
 * code (HANDOFF_TOKEN_SECRET), never the values themselves.
 *
 * Rollback: set HANDOFF_V2_ENABLED=false (or unset) and leave both tables in
 * place. Nothing reads them while the flag is off. down() fails closed because
 * dropping item_custody_event destroys the custody audit trail; a destructive
 * rollback needs a separate, reviewed migration.
 */
export class CreateHandoffTokensAndCustodyEvents1700000000037 implements MigrationInterface {
  name = 'CreateHandoffTokensAndCustodyEvents1700000000037';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE public.handoff_token (
      id uuid PRIMARY KEY,
      item_id uuid NOT NULL REFERENCES public.item(id) ON DELETE CASCADE,
      claim_id uuid NOT NULL REFERENCES public.claim(id) ON DELETE CASCADE,
      donor_id uuid NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
      collector_id uuid NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
      shop_id uuid NULL REFERENCES public.shop(id) ON DELETE CASCADE,
      token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
      code_hash text NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
      failed_attempts smallint NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5),
      expires_at timestamptz NOT NULL,
      used_at timestamptz NULL,
      used_by uuid NULL REFERENCES public."user"(id) ON DELETE SET NULL,
      invalidated_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CHECK (expires_at > created_at)
    )`);
    // At most one live token per item; issuing a new one invalidates the previous.
    await queryRunner.query(
      'CREATE UNIQUE INDEX handoff_token_one_live_per_item ON public.handoff_token (item_id) WHERE used_at IS NULL AND invalidated_at IS NULL',
    );
    await queryRunner.query('CREATE INDEX handoff_token_item_created ON public.handoff_token (item_id, created_at DESC)');
    await queryRunner.query('CREATE INDEX handoff_token_claim_id ON public.handoff_token (claim_id)');
    await queryRunner.query('CREATE INDEX handoff_token_donor_id ON public.handoff_token (donor_id)');
    await queryRunner.query('CREATE INDEX handoff_token_collector_id ON public.handoff_token (collector_id)');
    await queryRunner.query('CREATE INDEX handoff_token_shop_id ON public.handoff_token (shop_id)');

    await queryRunner.query(`CREATE TABLE public.item_custody_event (
      id uuid PRIMARY KEY,
      item_id uuid NOT NULL REFERENCES public.item(id) ON DELETE CASCADE,
      donor_id uuid NULL REFERENCES public."user"(id) ON DELETE SET NULL,
      collector_id uuid NULL REFERENCES public."user"(id) ON DELETE SET NULL,
      confirmed_by uuid NULL REFERENCES public."user"(id) ON DELETE SET NULL,
      method text NOT NULL CHECK (method IN ('qr', 'code', 'manual', 'scan')),
      shop_id uuid NULL REFERENCES public.shop(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query('CREATE INDEX item_custody_event_item ON public.item_custody_event (item_id, created_at DESC)');

    await queryRunner.query('ALTER TABLE public.handoff_token ENABLE ROW LEVEL SECURITY');
    await queryRunner.query('REVOKE ALL ON TABLE public.handoff_token FROM PUBLIC');
    await queryRunner.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON TABLE public.handoff_token FROM anon; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE ALL ON TABLE public.handoff_token FROM authenticated; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN REVOKE ALL ON TABLE public.handoff_token FROM service_role; END IF;
    END $$`);
    await queryRunner.query('ALTER TABLE public.item_custody_event ENABLE ROW LEVEL SECURITY');
    await queryRunner.query('REVOKE ALL ON TABLE public.item_custody_event FROM PUBLIC');
    await queryRunner.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON TABLE public.item_custody_event FROM anon; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE ALL ON TABLE public.item_custody_event FROM authenticated; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN REVOKE ALL ON TABLE public.item_custody_event FROM service_role; END IF;
    END $$`);
  }

  async down(): Promise<void> {
    throw new Error('Roll back by setting HANDOFF_V2_ENABLED=false and leaving handoff_token and item_custody_event in place; dropping the custody audit trail requires separate review');
  }
}
