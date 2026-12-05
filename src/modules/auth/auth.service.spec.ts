import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { PasswordService } from '../../common/security/password.service';
import { EmailService } from '../notifications/email.service';
import { Role, RoleCode } from '../users/role.entity';
import { UserRole } from '../users/user-role.entity';
import { User, UserStatus } from '../users/user.entity';
import { Shop } from '../shops/shop.entity';
import { KycProfile } from '../users/kyc-profile.entity';

import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AuthSessionsService } from './auth-sessions.service';
import { ItemGeocodingService } from '../items/item-geocoding.service';
import type { EntityManager } from 'typeorm';

function repoMock() {
  return {
    find: jest.fn(),
    findOne: jest.fn(),
    findOneByOrFail: jest.fn(),
    upsert: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    update: jest.fn(),
  };
}

describe('AuthService', () => {
  let service: AuthService;
  const userRepo = repoMock();
  const roleRepo = repoMock();
  const userRoleRepo = repoMock();
  const shopRepo = repoMock();
  const kycRepo = repoMock();
  const password = new PasswordService();
  const sessions = { create: jest.fn(), refresh: jest.fn(), revoke: jest.fn(), revokeAll: jest.fn(), revokeAllInTransaction: jest.fn() };
  const jwt = {
    signAsync: jest.fn().mockResolvedValue('jwt-token'),
    verifyAsync: jest.fn(),
    decode: jest.fn().mockReturnValue({ exp: Math.floor(Date.now() / 1000) + 3600 }),
  } as unknown as JwtService;

  beforeEach(async () => {
    jest.resetAllMocks();
    sessions.create.mockResolvedValue({ accessToken: 'jwt-token', refreshToken: 'jwt-token' });
    const repositories = new Map<unknown, unknown>([[User, userRepo], [Role, roleRepo], [UserRole, userRoleRepo], [Shop, shopRepo], [KycProfile, kycRepo]]);
    const manager = { queryRunner: { isTransactionActive: true }, getRepository: (entity: unknown) => repositories.get(entity) };
    Object.assign(userRepo, { manager: { transaction: (work: (tx: EntityManager) => Promise<unknown>) => work(manager as unknown as EntityManager) } });
    (jwt.signAsync as jest.Mock).mockResolvedValue('jwt-token');
    (jwt.decode as jest.Mock).mockReturnValue({ exp: Math.floor(Date.now() / 1000) + 3600 });
    const module = await Test.createTestingModule({
      providers: [
        AuthService,
        PasswordService,
        { provide: JwtService, useValue: jwt },
        { provide: EmailService, useValue: { sendEmail: jest.fn().mockResolvedValue({ status: 'accepted' }) } },
        { provide: AuthSessionsService, useValue: sessions },
        { provide: ItemGeocodingService, useValue: { forwardGeocode: jest.fn() } },
        { provide: getRepositoryToken(User), useValue: userRepo },
        { provide: getRepositoryToken(Role), useValue: roleRepo },
        { provide: getRepositoryToken(UserRole), useValue: userRoleRepo },
        { provide: getRepositoryToken(Shop), useValue: shopRepo },
        { provide: getRepositoryToken(KycProfile), useValue: kycRepo },
      ],
    }).compile();
    service = module.get(AuthService);
  });

  it('registers a pending user without granting an access credential', async () => {
    userRepo.findOne.mockImplementation(async ({ where }: any) => {
      if (where?.email) return undefined; // no existing
      if (where?.id) return { id: 'u1', email: 'a@b.com', status: UserStatus.ACTIVE, createdAt: new Date() };
      return undefined;
    });
    userRepo.create.mockImplementation((x: any) => x);
    userRepo.save.mockImplementation(async (x: any) => ({ ...x, id: 'u1', createdAt: new Date() }));
    roleRepo.findOne.mockResolvedValue({ id: 'r1', code: RoleCode.CUSTOMER });
    userRoleRepo.create.mockImplementation((x: any) => x);
    userRoleRepo.save.mockResolvedValue({ id: 'ur1' });
    userRoleRepo.find = jest.fn().mockResolvedValue([{ role: { code: RoleCode.CUSTOMER } }]);

    const res = await service.register('a@b.com', 'Password123!', undefined);
    expect(res.user.email).toBe('a@b.com');
    expect(res).not.toHaveProperty('token');
    expect(sessions.create).not.toHaveBeenCalled();
    expect(userRepo.create).toHaveBeenCalledWith(expect.objectContaining({ status: UserStatus.PENDING }));
    // Production contract: the caller learns whether the verification email was accepted.
    expect(res.verificationDelivery).toEqual({ status: 'accepted' });
  });

  it('allows only one concurrent password reset for the same code', async () => {
    const row: any = {
      id: 'u1', email: 'a@b.com', status: UserStatus.ACTIVE,
      resetOtpHash: await password.hash('123456'),
      resetOtpExpiresAt: new Date(Date.now() + 60000),
    };
    // Both attempts read the code before either consumes it; the locked re-read sees the winner's write.
    const snapshot = { ...row };
    userRepo.findOne.mockImplementation(async ({ lock }: any) => (lock ? { ...row } : { ...snapshot }));
    userRepo.save.mockImplementation(async (x: any) => { Object.assign(row, x); return x; });
    // Model the row lock: transactions on the same row run one at a time.
    const inline = (userRepo as any).manager.transaction;
    let tail: Promise<unknown> = Promise.resolve();
    (userRepo as any).manager = { transaction: (work: any) => { const run = tail.then(() => inline(work)); tail = run.catch(() => undefined); return run; } };

    const attempts = await Promise.allSettled([
      service.resetPassword('a@b.com', '123456', 'NewPassword123!'),
      service.resetPassword('a@b.com', '123456', 'OtherPassword123!'),
    ]);
    expect(attempts.map(attempt => attempt.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(row.resetOtpHash).toBeNull();
    expect(userRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ lock: { mode: 'pessimistic_write' } }));
  });

  describe('reset code attempt cap (SEC-TC-REL-04)', () => {
    // One stored user row; the unlocked read and the locked re-read both see it.
    async function storedRow(failedAttempts = 0) {
      const row: any = {
        id: 'u1', email: 'a@b.com', status: UserStatus.ACTIVE, passwordHash: 'old-hash',
        resetOtpHash: await password.hash('123456'), resetOtpExpiresAt: new Date(Date.now() + 60_000),
        resetOtpFailedAttempts: failedAttempts,
      };
      userRepo.findOne.mockImplementation(async () => ({ ...row }));
      userRepo.update.mockImplementation(async (_id: string, changes: any) => { Object.assign(row, changes); });
      userRepo.save.mockImplementation(async (changes: any) => { Object.assign(row, changes); return changes; });
      return row;
    }

    it('counts each wrong code under the row lock and still accepts the right code after 4 wrong ones', async () => {
      const row = await storedRow();
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        await expect(service.resetPassword('a@b.com', '000000', 'NewPassword123!')).rejects.toMatchObject({ status: 401 });
        expect(row.resetOtpFailedAttempts).toBe(attempt);
      }
      expect(userRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ lock: { mode: 'pessimistic_write' } }));
      await service.resetPassword('a@b.com', '123456', 'NewPassword123!');
      expect(row.resetOtpHash).toBeNull();
      expect(row.resetOtpFailedAttempts).toBe(0);
    });

    it('discards the code on the 5th wrong attempt, so even the right code is then refused', async () => {
      const row = await storedRow(4);
      await expect(service.resetPassword('a@b.com', '000000', 'NewPassword123!')).rejects.toMatchObject({ status: 401 });
      expect(row.resetOtpHash).toBeNull();
      expect(row.resetOtpExpiresAt).toBeNull();
      const attempt = service.resetPassword('a@b.com', '123456', 'NewPassword123!');
      await expect(attempt).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(attempt).rejects.toMatchObject({ message: 'Invalid or expired OTP' });
      expect(row.passwordHash).toBe('old-hash');
    });

    it('does not count a wrong guess against a code issued after the guess was read', async () => {
      const row = await storedRow(2);
      const oldRow = { ...row };
      row.resetOtpHash = await password.hash('999999');
      row.resetOtpFailedAttempts = 0;
      // The unlocked read still sees the old code; the locked re-read sees the new one.
      userRepo.findOne.mockImplementation(async ({ lock }: any) => (lock ? { ...row } : { ...oldRow }));
      await expect(service.resetPassword('a@b.com', '000000', 'NewPassword123!')).rejects.toMatchObject({ status: 401 });
      expect(row.resetOtpFailedAttempts).toBe(0);
      expect(row.resetOtpHash).not.toBeNull();
    });

    it('starts every newly issued code with a zero count', async () => {
      const row = await storedRow(3);
      await service.requestPasswordReset('a@b.com');
      expect(row.resetOtpFailedAttempts).toBe(0);
      expect(row.resetOtpHash).toEqual(expect.any(String));
    });
  });

  describe('one-step password reset (D3)', () => {
    it.each([
      ['a wrong code', '654321', 60_000],
      ['an expired code', '123456', -1_000],
    ])('rejects %s with 401 and leaves the password unchanged', async (_case, otp, expiresInMs) => {
      userRepo.findOne.mockResolvedValue({
        id: 'u1', email: 'a@b.com', status: UserStatus.ACTIVE, passwordHash: 'old-hash',
        resetOtpHash: await password.hash('123456'), resetOtpExpiresAt: new Date(Date.now() + expiresInMs),
      });
      const attempt = service.resetPassword('a@b.com', otp, 'NewPassword123!');
      await expect(attempt).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(attempt).rejects.toMatchObject({ status: 401 });
      expect(userRepo.save).not.toHaveBeenCalled();
    });

    it('exposes no standalone code-check route: the code is only checked by reset-password', () => {
      const routes = Object.getOwnPropertyNames(AuthController.prototype)
        .map((name) => Reflect.getMetadata(PATH_METADATA, (AuthController.prototype as unknown as Record<string, unknown>)[name] as object))
        .filter((path): path is string => typeof path === 'string');
      expect(routes).toContain('reset-password');
      expect(routes.filter((path) => /otp|code|check|verify-reset|reset-verify/i.test(path))).toEqual([]);
    });
  });

  it('fails to register duplicate email and suggests upgrade', async () => {
    userRepo.findOne.mockResolvedValue({ id: 'exists' });
    await expect(service.register('a@b.com', 'Password123!')).rejects.toThrow('Email already registered');
  });
  it('recovers the winning role after a concurrent role-code insert without retrying a write', async () => {
    const winner = { id: 'winning-role', code: RoleCode.CUSTOMER };
    userRepo.findOne.mockImplementation(async ({ where }: { where: { email?: string } }) => where.email ? null : { id: 'u1', email: 'a@b.com', status: UserStatus.PENDING, createdAt: new Date() });
    userRepo.create.mockImplementation(value => value); userRepo.save.mockImplementation(async value => ({ ...value, id: 'u1' }));
    userRoleRepo.create.mockImplementation(value => value); userRoleRepo.find.mockResolvedValue([{ role: winner }]);
    roleRepo.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
    roleRepo.create.mockImplementation(value => value); roleRepo.save.mockRejectedValue({ code: '23505' });
    await service.register('a@b.com', 'Password123!');
    expect(roleRepo.save).toHaveBeenCalledTimes(1);
    expect(userRoleRepo.create).toHaveBeenCalledWith(expect.objectContaining({ role: winner }));
    expect(userRepo.save).toHaveBeenCalledTimes(1);
  });
  it.each(['23505', '08006'])('does not continue account creation when role race recovery fails (%s)', async code => {
    userRepo.findOne.mockResolvedValue(null); roleRepo.findOne.mockResolvedValue(null);
    roleRepo.create.mockImplementation(value => value); roleRepo.save.mockRejectedValue({ code });
    await expect(service.register('a@b.com', 'Password123!')).rejects.toEqual({ code });
    expect(userRepo.save).not.toHaveBeenCalled(); expect(userRoleRepo.save).not.toHaveBeenCalled();
    expect(roleRepo.findOne).toHaveBeenCalledTimes(code === '23505' ? 2 : 1);
  });
  it.each([RoleCode.ADMIN, RoleCode.FINANCE, RoleCode.FACILITY])('rejects privileged %s self-registration before any account write', async role => {
    await expect(service.register('a@b.com', 'Password123!', role)).rejects.toThrow('cannot be requested');
    expect(userRepo.save).not.toHaveBeenCalled(); expect(userRoleRepo.save).not.toHaveBeenCalled();
    expect(sessions.create).not.toHaveBeenCalled();
  });

  it('logs in a user successfully', async () => {
    // set a known hash for Password123!
    const hash = await password.hash('Password123!');
    userRepo.findOne.mockImplementation(async ({ where }: any) => {
      if (where?.email) return { id: 'u1', email: 'a@b.com', passwordHash: hash, status: UserStatus.ACTIVE };
      if (where?.id) return { id: 'u1', email: 'a@b.com', status: UserStatus.ACTIVE, createdAt: new Date() };
      return undefined;
    });
    userRoleRepo.find = jest.fn().mockResolvedValue([{ role: { code: RoleCode.CUSTOMER } }]);
    const res = await service.login('a@b.com', 'Password123!');
    expect(res.tokens.accessToken).toBe('jwt-token');
    expect(res.tokens.refreshToken).toBe('jwt-token');
  });

  it('loads the hidden password hash explicitly when logging in', async () => {
    const hash = await password.hash('Password123!');
    userRepo.findOne.mockImplementation(async ({ where }: any) =>
      where?.email ? { id: 'u1', email: 'a@b.com', passwordHash: hash, status: UserStatus.ACTIVE } : { id: 'u1', email: 'a@b.com', status: UserStatus.ACTIVE });
    userRoleRepo.find = jest.fn().mockResolvedValue([{ role: { code: RoleCode.CUSTOMER } }]);
    await service.login('a@b.com', 'Password123!');
    expect(userRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({
      where: { email: 'a@b.com' }, select: expect.objectContaining({ passwordHash: true }),
    }));
  });

  it('rejects invalid credentials', async () => {
    userRepo.findOne.mockResolvedValue({ id: 'u1', email: 'a@b.com', passwordHash: 'nope', status: UserStatus.ACTIVE });
    await expect(service.login('a@b.com', 'wrong')).rejects.toThrow('Invalid credentials');
  });

  it('creates a customer account on first Google sign-in', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id';
    jest.spyOn<any, any>(service as any, 'getGoogleClient').mockReturnValue({
      verifyIdToken: jest.fn().mockResolvedValue({
        getPayload: () => ({
          sub: 'google-123',
          email: 'new@gmail.com',
          email_verified: true,
          given_name: 'New',
          family_name: 'User',
        }),
      }),
    });
    userRepo.findOne.mockImplementation(async ({ where }: any) => {
      if (where?.id) return { id: 'g1', email: 'new@gmail.com', status: UserStatus.ACTIVE, createdAt: new Date() };
      return null;
    });
    userRepo.create.mockImplementation((x: any) => x);
    userRepo.save.mockImplementation(async (x: any) => ({ ...x, id: 'g1', createdAt: new Date() }));
    roleRepo.findOneByOrFail.mockResolvedValue({ id: 'r1', code: RoleCode.CUSTOMER });
    userRoleRepo.create.mockImplementation((x: any) => x);
    userRoleRepo.save.mockResolvedValue({ id: 'ur1' });
    userRoleRepo.find = jest.fn().mockResolvedValue([{ role: { code: RoleCode.CUSTOMER } }]);

    const res = await service.loginWithGoogle('a-valid-looking-google-id-token');
    expect(res.user.email).toBe('new@gmail.com');
    expect(res.tokens.accessToken).toBe('jwt-token');
    expect(userRepo.save).toHaveBeenCalled();
  });

  it('links Google to an existing email account', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id';
    jest.spyOn<any, any>(service as any, 'getGoogleClient').mockReturnValue({
      verifyIdToken: jest.fn().mockResolvedValue({
        getPayload: () => ({ sub: 'google-999', email: 'existing@example.com', email_verified: true, hd: 'example.com' }),
      }),
    });
    const existing = { id: 'e1', email: 'existing@example.com', googleId: null, status: UserStatus.ACTIVE, createdAt: new Date() };
    userRepo.findOne.mockImplementation(async ({ where }: any) => {
      if (where?.googleId) return null;
      if (where?.email) return existing;
      if (where?.id) return existing;
      return null;
    });
    userRepo.save.mockImplementation(async (x: any) => x);
    userRoleRepo.find = jest.fn().mockResolvedValue([{ role: { code: RoleCode.CUSTOMER } }]);

    const res = await service.loginWithGoogle('a-valid-looking-google-id-token');
    expect(res.user.email).toBe('existing@example.com');
    expect(existing.googleId).toBe('google-999');
  });

  it('rejects an unverified Google email', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id';
    jest.spyOn<any, any>(service as any, 'getGoogleClient').mockReturnValue({
      verifyIdToken: jest.fn().mockResolvedValue({
        getPayload: () => ({ sub: 'google-x', email: 'x@example.com', email_verified: false }),
      }),
    });
    await expect(service.loginWithGoogle('token')).rejects.toThrow('not verified');
  });

  it.each([
    { email: 'existing@example.com', status: UserStatus.ACTIVE, linked: null },
    { email: 'existing@gmail.com', status: UserStatus.PENDING, linked: null },
    { email: 'existing@gmail.com', status: UserStatus.ACTIVE, linked: 'different-google-subject' },
  ])('rejects an unsafe Google email match for $email in state $status', async ({ email, status, linked }) => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id';
    jest.spyOn<any, any>(service as any, 'getGoogleClient').mockReturnValue({
      verifyIdToken: jest.fn().mockResolvedValue({
        getPayload: () => ({ sub: 'google-incoming', email, email_verified: true }),
      }),
    });
    userRepo.findOne.mockImplementation(async ({ where }) => where.email
      ? { id: 'existing', email, status, googleId: linked } : null);

    await expect(service.loginWithGoogle('token')).rejects.toThrow();
    expect(userRepo.save).not.toHaveBeenCalled();
    expect(sessions.create).not.toHaveBeenCalled();
  });

  it('returns the durable-session refresh result for the verified account', async () => {
    sessions.refresh.mockResolvedValue({userId:'u1',tokens:{accessToken:'new-access-token',refreshToken:'new-refresh-token'}});
    (jwt.verifyAsync as jest.Mock).mockResolvedValue({ sub: 'u1', email: 'a@b.com', type: 'refresh' });
    userRepo.findOne.mockImplementation(async ({ where }: any) => {
      if (where?.id) return { id: 'u1', email: 'a@b.com', status: UserStatus.ACTIVE, createdAt: new Date() };
      return undefined;
    });
    userRoleRepo.find = jest.fn().mockResolvedValue([{ role: { code: RoleCode.CUSTOMER } }]);

    const res = await service.refreshTokens('refresh-token');

    expect(sessions.refresh).toHaveBeenCalledWith('refresh-token');
    expect(res.tokens.accessToken).toBe('new-access-token');
    expect(res.tokens.refreshToken).toBe('new-refresh-token');
  });

  describe('partner self-signup (closed unless PARTNER_SELF_SIGNUP_ENABLED=true)', () => {
    const shop = { name: 'Corner Shop', address_line: '1 High St', postcode: 'E1 6AN' } as any;
    const previous = process.env.PARTNER_SELF_SIGNUP_ENABLED;
    afterEach(() => {
      if (previous === undefined) delete process.env.PARTNER_SELF_SIGNUP_ENABLED;
      else process.env.PARTNER_SELF_SIGNUP_ENABLED = previous;
    });

    it('rejects registering as a partner with 403 and creates nothing', async () => {
      delete process.env.PARTNER_SELF_SIGNUP_ENABLED;
      await expect(service.register('p@b.com', 'Password123!', RoleCode.PARTNER, undefined, undefined, shop)).rejects.toBeInstanceOf(ForbiddenException);
      expect(userRepo.save).not.toHaveBeenCalled();
    });

    it('rejects registering with shop details and no role (implicit partner) with 403', async () => {
      delete process.env.PARTNER_SELF_SIGNUP_ENABLED;
      await expect(service.register('p@b.com', 'Password123!', undefined, undefined, undefined, shop)).rejects.toBeInstanceOf(ForbiddenException);
      expect(userRepo.save).not.toHaveBeenCalled();
    });

    it('rejects upgrading an account to partner with 403', async () => {
      delete process.env.PARTNER_SELF_SIGNUP_ENABLED;
      await expect(service.upgradeToPartner({ sub: 'u1' }, shop)).rejects.toBeInstanceOf(ForbiddenException);
      expect(userRoleRepo.save).not.toHaveBeenCalled();
    });
  });
});
