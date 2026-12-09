import { v2 as cloudinary } from 'cloudinary';

import { BadRequestException, ConflictException, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { DataSource } from 'typeorm';

import type { PasswordService } from '../../common/security/password.service';
import type { AuthSessionsService } from '../auth/auth-sessions.service';

import { AccountErasureService } from './account-erasure.service';
import { RoleCode } from './role.entity';
import { User, UserStatus } from './user.entity';

jest.mock('cloudinary', () => ({
  v2: {
    config: jest.fn(),
    uploader: { destroy: jest.fn() },
  },
}));

describe('AccountErasureService (synthetic isolated mocks)', () => {
  let originalEnv: NodeJS.ProcessEnv;
  let storedUser: User | null;
  let roles: string[];
  let activeShopCount: number;
  let queries: Array<{ sql: string; params: unknown[] }>;
  let savedUser: User | null;
  let sessions: { revokeAllInTransaction: jest.Mock };
  let passwordService: { compare: jest.Mock };
  let dataSource: DataSource;
  let service: AccountErasureService;

  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env.ACCOUNT_ERASURE_ENABLED = 'true';
    process.env.CLOUDINARY_CLOUD_NAME = 'trucycle-test';
    process.env.CLOUDINARY_API_KEY = 'test-key';
    process.env.CLOUDINARY_API_SECRET = 'test-secret';

    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.resetAllMocks();
    (cloudinary.uploader.destroy as jest.Mock).mockResolvedValue({ result: 'ok' });

    storedUser = Object.assign(new User(), {
      id: '11111111-1111-4111-8111-111111111111',
      email: 'member@example.test',
      firstName: 'Ada',
      lastName: 'Lovelace',
      phone: '+447700900000',
      postcode: 'SW1A 1AA',
      profileImageUrl: 'https://res.cloudinary.com/trucycle-test/image/upload/v1700000/avatars/user-1.jpg',
      googleId: null,
      passwordHash: '$2b$10$hashedpassword',
      resetOtpHash: 'otp-hash',
      resetOtpExpiresAt: new Date('2026-12-09T18:00:00Z'),
      resetOtpFailedAttempts: 2,
      resetOtpWindowStartedAt: new Date('2026-12-09T17:00:00Z'),
      referredBy: '22222222-2222-4222-8222-222222222222',
      status: UserStatus.ACTIVE,
    });
    roles = [RoleCode.CUSTOMER];
    activeShopCount = 0;
    queries = [];
    savedUser = null;

    sessions = { revokeAllInTransaction: jest.fn().mockResolvedValue(undefined) };
    passwordService = { compare: jest.fn().mockResolvedValue(true) };

    const manager = {
      getRepository: jest.fn(() => ({
        findOne: jest.fn(async () => storedUser),
        save: jest.fn(async (entity: User) => {
          savedUser = entity;
          return entity;
        }),
      })),
      query: jest.fn(async (sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('FROM public.user_role')) {
          return roles.map((code) => ({ code }));
        }
        if (sql.includes('FROM public.shop')) {
          return [{ cnt: activeShopCount }];
        }
        return [];
      }),
    };

    dataSource = {
      transaction: jest.fn(async (callback: (mgr: typeof manager) => Promise<unknown>) => callback(manager)),
    } as unknown as DataSource;

    service = new AccountErasureService(
      dataSource,
      sessions as unknown as AuthSessionsService,
      passwordService as unknown as PasswordService,
    );
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  it('returns 404 when ACCOUNT_ERASURE_ENABLED is off', async () => {
    delete process.env.ACCOUNT_ERASURE_ENABLED;
    await expect(service.eraseAccount('11111111-1111-4111-8111-111111111111', { confirm: 'DELETE' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('rejects requests without exact DELETE confirmation', async () => {
    await expect(
      service.eraseAccount('11111111-1111-4111-8111-111111111111', { confirm: 'delete', currentPassword: 'secret' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('requires valid currentPassword for password-enabled accounts', async () => {
    passwordService.compare.mockResolvedValue(false);
    await expect(
      service.eraseAccount('11111111-1111-4111-8111-111111111111', { confirm: 'DELETE', currentPassword: 'wrong' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(savedUser).toBeNull();
    expect(sessions.revokeAllInTransaction).not.toHaveBeenCalled();
    expect(cloudinary.uploader.destroy).not.toHaveBeenCalled();
  });

  it('scrubs PII, revokes sessions, purges relational PII, scrubs historical items, and deletes Cloudinary avatar', async () => {
    const result = await service.eraseAccount('11111111-1111-4111-8111-111111111111', {
      confirm: 'DELETE',
      currentPassword: 'correct-password',
    });

    expect(result).toEqual({
      erased: true,
      user_id: '11111111-1111-4111-8111-111111111111',
      media_cleanup: 'deleted',
    });
    expect(savedUser).toMatchObject({
      email: 'deleted+11111111-1111-4111-8111-111111111111@erased.trucycle.invalid',
      firstName: null,
      lastName: null,
      phone: null,
      postcode: null,
      profileImageUrl: null,
      googleId: null,
      passwordHash: null,
      resetOtpHash: null,
      resetOtpExpiresAt: null,
      resetOtpFailedAttempts: 0,
      resetOtpWindowStartedAt: null,
      referredBy: null,
      status: UserStatus.DELETED,
    });
    expect(sessions.revokeAllInTransaction).toHaveBeenCalledWith(expect.anything(), '11111111-1111-4111-8111-111111111111');

    const sqlStatements = queries.map((entry) => entry.sql);
    expect(sqlStatements).toContain('DELETE FROM public.address WHERE user_id = $1');
    expect(sqlStatements).toContain('DELETE FROM public.kyc_profile WHERE user_id = $1');
    expect(sqlStatements).toContain('DELETE FROM public.auth_email_outbox WHERE user_id = $1');
    expect(sqlStatements).toContain('DELETE FROM public.notification WHERE user_id = $1');
    expect(sqlStatements).toContain("DELETE FROM public.item WHERE donor_id = $1 AND status IN ('draft', 'active')");
    expect(sqlStatements).toContain(
      "UPDATE public.item SET address_line = 'Removed', postcode = 'Removed', delivery_preferences = NULL WHERE donor_id = $1",
    );
    expect(cloudinary.uploader.destroy).toHaveBeenCalledWith('avatars/user-1', { invalidate: true });
  });

  it('allows Google-only accounts without passwordHash to erase with confirm=DELETE', async () => {
    storedUser!.passwordHash = null;
    storedUser!.googleId = 'google-sub-123';
    const result = await service.eraseAccount('11111111-1111-4111-8111-111111111111', { confirm: 'DELETE' });
    expect(result.erased).toBe(true);
    expect(savedUser?.googleId).toBeNull();
    expect(passwordService.compare).not.toHaveBeenCalled();
  });

  it('permits safe idempotent retry on an already-deleted user without failing on passwordHash', async () => {
    storedUser!.status = UserStatus.DELETED;
    storedUser!.passwordHash = null;
    storedUser!.profileImageUrl = null;
    const result = await service.eraseAccount('11111111-1111-4111-8111-111111111111', { confirm: 'DELETE' });
    expect(result).toEqual({
      erased: true,
      user_id: '11111111-1111-4111-8111-111111111111',
      media_cleanup: 'none',
    });
  });

  it('blocks self-erasure for admin accounts', async () => {
    roles = [RoleCode.ADMIN, RoleCode.CUSTOMER];
    await expect(
      service.eraseAccount('11111111-1111-4111-8111-111111111111', { confirm: 'DELETE', currentPassword: 'ok' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(savedUser).toBeNull();
  });

  it('blocks self-erasure for active partner shop owners', async () => {
    activeShopCount = 1;
    await expect(
      service.eraseAccount('11111111-1111-4111-8111-111111111111', { confirm: 'DELETE', currentPassword: 'ok' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(savedUser).toBeNull();
  });

  it('completes erasure gracefully when Cloudinary credentials are absent or destroy throws', async () => {
    delete process.env.CLOUDINARY_API_KEY;
    const unconfigured = await service.eraseAccount('11111111-1111-4111-8111-111111111111', {
      confirm: 'DELETE',
      currentPassword: 'ok',
    });
    expect(unconfigured.media_cleanup).toBe('skipped_unconfigured');

    storedUser!.profileImageUrl = 'https://res.cloudinary.com/trucycle-test/image/upload/v1700000/avatars/user-1.jpg';
    storedUser!.status = UserStatus.ACTIVE;
    storedUser!.passwordHash = '$2b$10$hashedpassword';
    process.env.CLOUDINARY_API_KEY = 'test-key';
    (cloudinary.uploader.destroy as jest.Mock).mockRejectedValue(new Error('network error'));
    const failed = await service.eraseAccount('11111111-1111-4111-8111-111111111111', {
      confirm: 'DELETE',
      currentPassword: 'ok',
    });
    expect(failed.media_cleanup).toBe('failed');
  });

  it('ignores non-matching, encoded-traversal, or malformed Cloudinary URLs without throwing', () => {
    expect(service.extractCloudinaryPublicId('https://evil.example/trucycle-test/image/upload/a.jpg', 'trucycle-test')).toBeNull();
    expect(service.extractCloudinaryPublicId('https://res.cloudinary.com/other/image/upload/a.jpg', 'trucycle-test')).toBeNull();
    expect(service.extractCloudinaryPublicId('https://res.cloudinary.com/trucycle-test/image/upload/../x.jpg', 'trucycle-test')).toBeNull();
    expect(service.extractCloudinaryPublicId('https://res.cloudinary.com/trucycle-test/image/upload/%2e%2e%2fx.jpg', 'trucycle-test')).toBeNull();
    expect(service.extractCloudinaryPublicId('https://res.cloudinary.com/trucycle-test/image/upload/%2fetc%2fpasswd.jpg', 'trucycle-test')).toBeNull();
    expect(service.extractCloudinaryPublicId('https://res.cloudinary.com/trucycle-test/image/upload/100%bad.jpg', 'trucycle-test')).toBeNull();
    expect(service.extractCloudinaryPublicId('https://res.cloudinary.com/trucycle-test/image/upload/v9/qrs/item-1.png', 'trucycle-test')).toBe(
      'qrs/item-1',
    );
  });
});
