import type { MigrationInterface, QueryRunner } from 'typeorm';

// Wrong password-reset codes entered against the current code (SEC-TC-REL-04).
// The fifth wrong code discards the stored code; issuing a new code or a
// successful reset sets the count back to 0. Additive: existing rows read 0.
//
// Rollback: roll the application back first. Code from before this migration
// ignores the column, so it can stay in place. Remove it only with a separately
// reviewed migration, once no deployed release maps it.
export class AddResetOtpFailedAttempts1700000000039 implements MigrationInterface {
  name = 'AddResetOtpFailedAttempts1700000000039';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE public."user" ADD COLUMN IF NOT EXISTS reset_otp_failed_attempts integer NOT NULL DEFAULT 0
      CHECK (reset_otp_failed_attempts >= 0)`);
  }

  async down(): Promise<void> {
    throw new Error('Roll the application back first; the reset_otp_failed_attempts column can stay. Remove it only with a separately reviewed migration.');
  }
}
