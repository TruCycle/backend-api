import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { PasswordService } from '../../common/security/password.service';
import { EmailService } from '../notifications/email.service';
import { Role, RoleCode } from '../users/role.entity';
import { UserRole } from '../users/user-role.entity';
import { USER_SELECT_WITH_CREDENTIALS } from '../users/user-credentials';
import { User, UserStatus } from '../users/user.entity';
import { Shop } from '../shops/shop.entity';
import { KycProfile } from '../users/kyc-profile.entity';

import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AuthResetEmailLimiter } from './auth-rate-limit.guard';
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

  describe('reset code attempt budget per account (SEC-TC-REL-04)', () => {
    const DAY = 24 * 60 * 60_000;
    // Honours select:false like TypeORM: the hidden credential columns load only when asked for.
    function selected(row: any, select: any) {
      const copy = { ...row };
      if (select?.passwordHash !== true) delete copy.passwordHash;
      if (select?.resetOtpHash !== true) delete copy.resetOtpHash;
      return copy;
    }
    // One stored user row; every read sees it, writes change it.
    async function storedRow(changes: Record<string, unknown> = {}) {
      const row: any = {
        id: 'u1', email: 'a@b.com', status: UserStatus.ACTIVE, passwordHash: 'old-hash',
        resetOtpHash: await password.hash('123456'), resetOtpExpiresAt: new Date(Date.now() + 60_000),
        resetOtpFailedAttempts: 0, resetOtpWindowStartedAt: null, ...changes,
      };
      userRepo.findOne.mockImplementation(async ({ select }: any) => selected(row, select));
      userRepo.update.mockImplementation(async (_id: string, update: any) => { Object.assign(row, update); });
      userRepo.save.mockImplementation(async (update: any) => { Object.assign(row, update); return update; });
      return row;
    }
    const wrong = () => service.resetPassword('a@b.com', '000000', 'NewPassword123!');
    const right = (code = '123456') => service.resetPassword('a@b.com', code, 'NewPassword123!');

    it('counts wrong codes per account across new codes; after 10 even the right code gets the same 401', async () => {
      const row = await storedRow();
      for (let attempt = 1; attempt <= 5; attempt += 1) await expect(wrong()).rejects.toMatchObject({ status: 401, message: 'Invalid or expired OTP' });
      expect(row.resetOtpFailedAttempts).toBe(5);
      expect(row.resetOtpWindowStartedAt).toEqual(expect.any(Date));
      // A new code does not reset the count.
      await service.requestPasswordReset('a@b.com');
      expect(row.resetOtpFailedAttempts).toBe(5);
      row.resetOtpHash = await password.hash('654321');
      for (let attempt = 6; attempt <= 10; attempt += 1) await expect(wrong()).rejects.toMatchObject({ status: 401 });
      expect(row.resetOtpFailedAttempts).toBe(10);
      const attempt = right('654321');
      await expect(attempt).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(attempt).rejects.toMatchObject({ status: 401, message: 'Invalid or expired OTP' });
      expect(row.passwordHash).toBe('old-hash');
      expect(row.resetOtpFailedAttempts).toBe(10);
    });

    it('accepts the right code after 9 wrong ones, and a successful reset clears the count and window', async () => {
      const row = await storedRow();
      for (let attempt = 1; attempt <= 9; attempt += 1) await expect(wrong()).rejects.toMatchObject({ status: 401 });
      await right();
      expect(row.passwordHash).not.toBe('old-hash');
      expect(row.resetOtpHash).toBeNull();
      expect(row.resetOtpFailedAttempts).toBe(0);
      expect(row.resetOtpWindowStartedAt).toBeNull();
    });

    it('lets the account check codes again once the 24-hour window has passed', async () => {
      const row = await storedRow({ resetOtpFailedAttempts: 10, resetOtpWindowStartedAt: new Date(Date.now() - DAY - 1_000) });
      await expect(wrong()).rejects.toMatchObject({ status: 401 });
      // A wrong code after the window starts a new window at 1.
      expect(row.resetOtpFailedAttempts).toBe(1);
      expect(new Date(row.resetOtpWindowStartedAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
      await right();
      expect(row.passwordHash).not.toBe('old-hash');
    });

    it('still refuses inside the window, a minute before it ends', async () => {
      const row = await storedRow({ resetOtpFailedAttempts: 10, resetOtpWindowStartedAt: new Date(Date.now() - DAY + 60_000) });
      await expect(right()).rejects.toMatchObject({ status: 401, message: 'Invalid or expired OTP' });
      expect(row.passwordHash).toBe('old-hash');
    });

    it('issuing a new code leaves the count and the window alone', async () => {
      const started = new Date(Date.now() - 60_000);
      const row = await storedRow({ resetOtpFailedAttempts: 3, resetOtpWindowStartedAt: started });
      await service.requestPasswordReset('a@b.com');
      expect(row.resetOtpFailedAttempts).toBe(3);
      expect(row.resetOtpWindowStartedAt).toBe(started);
      expect(row.resetOtpHash).toEqual(expect.any(String));
    });

    it('reads the count under the row lock with the explicit credential select', async () => {
      await storedRow();
      await expect(wrong()).rejects.toMatchObject({ status: 401 });
      await right();
      const locked = userRepo.findOne.mock.calls.filter(([options]: any[]) => options.lock);
      expect(locked.length).toBeGreaterThanOrEqual(2);
      for (const [options] of locked) {
        expect(options).toMatchObject({ lock: { mode: 'pessimistic_write' } });
        expect(options.select).toBe(USER_SELECT_WITH_CREDENTIALS);
      }
    });

    it('a parallel burst of wrong codes gets at most 10 code checks', async () => {
      const row = await storedRow();
      const code = row.resetOtpHash;
      const compare = jest.spyOn(PasswordService.prototype, 'compare');
      // Model the row lock: transactions on the same row run one at a time.
      const inline = (userRepo as any).manager.transaction;
      let tail: Promise<unknown> = Promise.resolve();
      (userRepo as any).manager = { transaction: (work: any) => { const run = tail.then(() => inline(work)); tail = run.catch(() => undefined); return run; } };
      try {
        const attempts = await Promise.allSettled(Array.from({ length: 25 }, () => wrong()));
        expect(attempts.every((attempt) => attempt.status === 'rejected')).toBe(true);
        expect(compare.mock.calls.filter(([, hash]) => hash === code)).toHaveLength(10);
        expect(row.resetOtpFailedAttempts).toBe(10);
      } finally {
        compare.mockRestore();
      }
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
    expect(res.is_new_user).toBe(true);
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
    expect(res.is_new_user).toBe(false);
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
    { email: 'existing@example.com', status: UserStatus.PENDING, linked: null },
    { email: 'existing@gmail.com', status: UserStatus.SUSPENDED, linked: null },
    { email: 'existing@gmail.com', status: UserStatus.DELETED, linked: null },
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

  it('activates a pending @gmail.com user on verified Google sign-in, wipes prior password/reset credentials, and sends welcome email', async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id';
    jest.spyOn<any, any>(service as any, 'getGoogleClient').mockReturnValue({
      verifyIdToken: jest.fn().mockResolvedValue({
        getPayload: () => ({
          sub: 'google-pending-1',
          email: 'pending@gmail.com',
          email_verified: true,
          given_name: 'Ada',
          family_name: 'Lovelace',
        }),
      }),
    });
    const pendingRow: any = {
      id: 'p1',
      email: 'pending@gmail.com',
      status: UserStatus.PENDING,
      googleId: null,
      passwordHash: 'unverified-signup-hash',
      resetOtpHash: 'stale-otp-hash',
      resetOtpExpiresAt: new Date(Date.now() + 60_000),
      resetOtpFailedAttempts: 2,
      resetOtpWindowStartedAt: new Date(),
      firstName: null,
      lastName: null,
      createdAt: new Date(),
    };
    userRepo.findOne.mockImplementation(async ({ where }: any) => {
      if (where?.googleId) return null;
      if (where?.email === 'pending@gmail.com') return pendingRow;
      if (where?.id === 'p1') return pendingRow;
      return null;
    });
    userRepo.save.mockImplementation(async (x: any) => x);
    userRoleRepo.find = jest.fn().mockResolvedValue([{ role: { code: RoleCode.CUSTOMER } }]);

    const res = await service.loginWithGoogle('valid-google-id-token');
    expect(pendingRow.status).toBe(UserStatus.ACTIVE);
    expect(pendingRow.googleId).toBe('google-pending-1');
    expect(pendingRow.passwordHash).toBeNull();
    expect(pendingRow.resetOtpHash).toBeNull();
    expect(pendingRow.resetOtpExpiresAt).toBeNull();
    expect(pendingRow.resetOtpFailedAttempts).toBe(0);
    expect(pendingRow.resetOtpWindowStartedAt).toBeNull();
    expect(sessions.revokeAllInTransaction).toHaveBeenCalledWith(expect.anything(), 'p1');
    expect(res.user.status).toBe(UserStatus.ACTIVE);
    expect(res.tokens.accessToken).toBe('jwt-token');
    const sendWelcome = (service as any).email.sendEmail as jest.Mock;
    expect(sendWelcome).toHaveBeenCalledWith(expect.objectContaining({ to: 'pending@gmail.com', subject: 'Welcome to TruCycle' }));
  });

  it('activates a pending user on valid password reset OTP and rejects suspended or deleted users', async () => {
    const otpHash = await password.hash('123456');
    const pendingRow: any = {
      id: 'p2',
      email: 'pending-reset@b.com',
      firstName: 'Pending',
      status: UserStatus.PENDING,
      passwordHash: 'old-hash',
      resetOtpHash: otpHash,
      resetOtpExpiresAt: new Date(Date.now() + 60_000),
      resetOtpFailedAttempts: 1,
      resetOtpWindowStartedAt: new Date(),
    };
    userRepo.findOne.mockImplementation(async () => ({ ...pendingRow }));
    userRepo.update.mockImplementation(async (_id: string, update: any) => { Object.assign(pendingRow, update); });
    userRepo.save.mockImplementation(async (x: any) => { Object.assign(pendingRow, x); return x; });

    await service.resetPassword('pending-reset@b.com', '123456', 'NewPassword123!');
    expect(pendingRow.status).toBe(UserStatus.ACTIVE);
    expect(pendingRow.passwordHash).not.toBe('old-hash');
    expect(pendingRow.resetOtpHash).toBeNull();
    expect(sessions.revokeAllInTransaction).toHaveBeenCalledWith(expect.anything(), 'p2');
    const sendEmailMock = (service as any).email.sendEmail as jest.Mock;
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({ to: 'pending-reset@b.com', subject: 'Welcome to TruCycle' }));
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({ to: 'pending-reset@b.com', subject: 'Your password has been reset' }));

    for (const blockedStatus of [UserStatus.SUSPENDED, UserStatus.DELETED]) {
      userRepo.save.mockClear();
      userRepo.findOne.mockResolvedValue({
        id: 'b1',
        email: 'blocked@b.com',
        status: blockedStatus,
        resetOtpHash: otpHash,
        resetOtpExpiresAt: new Date(Date.now() + 60_000),
      });
      await expect(service.resetPassword('blocked@b.com', '123456', 'NewPassword123!')).rejects.toThrow('Invalid or expired OTP');
      expect(userRepo.save).not.toHaveBeenCalled();
    }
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

  it('reports activated only for the verification that turned a pending account active', async () => {
    const row: any = { id: 'u1', email: 'a@b.com', status: UserStatus.PENDING };
    (jwt.verifyAsync as jest.Mock).mockResolvedValue({ sub: 'u1', email: 'a@b.com', type: 'verify', exp: Math.floor(Date.now() / 1000) + 3600 });
    userRepo.findOne.mockImplementation(async () => ({ ...row }));
    userRepo.save.mockImplementation(async (x: any) => { Object.assign(row, x); return x; });

    await expect(service.verifyUser('verify-token')).resolves.toEqual({ verified: true, activated: true });
    expect(row.status).toBe(UserStatus.ACTIVE);
    // Re-opening the link, a refresh or a retry finds the account already active.
    await expect(service.verifyUser('verify-token')).resolves.toEqual({ verified: true, activated: false });
    expect(userRepo.save).toHaveBeenCalledTimes(1);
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


describe('Google response contract for consent-gated frontend analytics', () => {
  it.each([true, false])('preserves confirmed is_new_user=%s without adding server tracking', async isNew => {
    const user = { id: 'synthetic-user' };
    const tokens = { accessToken: 'synthetic-access' };
    const auth = { loginWithGoogle: jest.fn().mockResolvedValue({ user, tokens, is_new_user: isNew }) };
    // Exercise response projection directly; routing/guards have separate coverage.
    const controller = new AuthController(auth as unknown as AuthService, new AuthResetEmailLimiter());
    await expect(controller.googleLogin({ id_token: 'synthetic-id-token' })).resolves.toEqual({
      status: 'success', message: 'Login successful.', data: { user, tokens, is_new_user: isNew },
    });
  });
});
