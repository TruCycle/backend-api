import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  Unique,
  OneToMany,
} from 'typeorm';

import { UserRole } from './user-role.entity';

export enum UserStatus {
  PENDING = 'pending',
  ACTIVE = 'active',
  SUSPENDED = 'suspended',
  DELETED = 'deleted',
}

@Entity('user')
@Unique(['email'])
export class User {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'text' })
  email!: string;

  @Column({ type: 'text', nullable: true })
  firstName?: string | null;

  @Column({ type: 'text', nullable: true })
  lastName?: string | null;

  @Column({ type: 'text', nullable: true })
  phone?: string | null;
  
  @Column({ type: 'text', nullable: true })
  postcode?: string | null;

  // Never loaded by default; see user-credentials.ts.
  @Column({ type: 'text', nullable: true, select: false })
  passwordHash?: string | null;

  // Google account subject id ("sub" claim), set when a user signs in with Google.
  @Column({ name: 'google_id', type: 'text', nullable: true })
  googleId?: string | null;

  @Column({ name: 'reset_otp_hash', type: 'text', nullable: true, select: false })
  resetOtpHash?: string | null;

  @Column({ name: 'reset_otp_expires_at', type: 'timestamptz', nullable: true })
  resetOtpExpiresAt?: Date | null;

  // Reset-code checks counted in the current 24-hour window, and when that
  // window started (migration 039). Per account: a new code does not reset them.
  @Column({ name: 'reset_otp_failed_attempts', type: 'integer', default: 0 })
  resetOtpFailedAttempts?: number;

  @Column({ name: 'reset_otp_window_started_at', type: 'timestamptz', nullable: true })
  resetOtpWindowStartedAt?: Date | null;

  @Column({ name: 'profile_image_url', type: 'text', nullable: true })
  profileImageUrl?: string | null;

  @Column({
    type: 'enum',
    enum: UserStatus,
    default: UserStatus.PENDING,
  })
  status!: UserStatus;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  // Sprint-specific: referral linkage
  @Column({ type: 'uuid', nullable: true })
  referredBy?: string | null;

  // Explicit join entity for roles
  // Eager-load role objects via UserRole -> Role
  @OneToMany(() => UserRole, (ur) => ur.user, {
    cascade: ['insert'],
    eager: true,
  })
  userRoles!: UserRole[];
}
