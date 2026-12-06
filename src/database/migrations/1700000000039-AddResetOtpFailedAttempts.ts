import type { MigrationInterface, QueryRunner } from 'typeorm';

// Wrong password-reset codes per account (SEC-TC-REL-04). The count runs in a
// 24-hour window that starts at the first wrong code; issuing a new code does
// not reset it. At 10, code checks are refused until the window ends. A
// successful reset sets the count to 0 and the window start to null.
// Additive: existing rows read 0 and null.
//
// Rollback: roll the application back first. Code from before this migration
// ignores both columns, so they can stay in place. Remove them only with a
// separately reviewed migration, once no deployed release maps them.
export class AddResetOtpFailedAttempts1700000000039 implements MigrationInterface {
  name = 'AddResetOtpFailedAttempts1700000000039';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE public."user" ADD COLUMN IF NOT EXISTS reset_otp_failed_attempts integer NOT NULL DEFAULT 0
      CHECK (reset_otp_failed_attempts >= 0)`);
    await queryRunner.query('ALTER TABLE public."user" ADD COLUMN IF NOT EXISTS reset_otp_window_started_at timestamptz');
  }

  async down(): Promise<void> {
    throw new Error('Roll the application back first; the reset_otp_failed_attempts and reset_otp_window_started_at columns can stay. Remove them only with a separately reviewed migration.');
  }
}
