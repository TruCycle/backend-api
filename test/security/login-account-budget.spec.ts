import { INestApplication, Logger, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import request from 'supertest';

import { HttpExceptionFilter } from '../../src/common/filters/http-exception.filter';
import { JwtAuthGuard } from '../../src/common/guards/jwt-auth.guard';
import { AuthResetEmailLimiter } from '../../src/modules/auth/auth-rate-limit.guard';
import { AuthController } from '../../src/modules/auth/auth.controller';
import { AuthService } from '../../src/modules/auth/auth.service';
import { LoginFailureBudget } from '../../src/modules/auth/login-failure-budget';

// POST /auth/login with the real controller, guards, pipe and filter (R3A-01).
// The shared counter is an in-memory stand-in for public.request_rate_counter:
// the address budget always admits, and the account budget rows are kept by
// (window end, operation, digest) like the table's primary key.
const KNOWN = 'donor@example.invalid';
const PASSWORD = 'correct-password';
const NEW_PASSWORD = 'new-correct-password';
const CODE = '246810';
const saved = { ...process.env };

function counterStub(options: { clearFails?: boolean } = {}) {
  const rows = new Map<string, number>();
  const query = jest.fn(async (sql: string, params: unknown[]) => {
    if (sql.includes('INSERT INTO public.request_rate_counter') && (params[0] === 'login' || params[0] === 'reset_attempt')) return [{ allowed: true, retry_after: 30 }];
    // Clearing an account: every window of one tier for one digest.
    if (sql.includes('DELETE') && !sql.includes('UPDATE') && /login_failed/.test(String(params[0]))) {
      if (options.clearFails) throw new Error('counter down');
      const [operation, digest] = params as [string, Buffer];
      for (const key of [...rows.keys()]) if (key.endsWith(`:${operation}:${digest.toString('hex')}`)) rows.delete(key);
      return [];
    }
    if (/login_failed/.test(String(params[0])) && sql.includes('INSERT')) {
      const [operation, digest, limit, windowMinutes] = params as [string, Buffer, number, number];
      const windowEnd = String((Math.floor(Date.now() / 60_000 / windowMinutes) + 1) * windowMinutes);
      const key = `${windowEnd}:${operation}:${digest.toString('hex')}`;
      const hits = rows.get(key) ?? 0;
      const retryAfter = Number(windowEnd) * 60 - Math.floor(Date.now() / 1000);
      if (hits >= limit) return [{ reserved: null, retry_after: retryAfter }];
      rows.set(key, hits + 1);
      return [{ reserved: windowEnd, retry_after: retryAfter }];
    }
    if (sql.includes('DELETE') || sql.includes('UPDATE')) {
      const [windowEnd, operation, digest] = params as [string, string, Buffer];
      const key = `${windowEnd}:${operation}:${digest.toString('hex')}`;
      const hits = rows.get(key) ?? 0;
      if (hits <= 1) rows.delete(key); else rows.set(key, hits - 1);
      return [];
    }
    throw new Error(`unexpected statement ${sql.slice(0, 40)}`);
  });
  return { query, rows };
}

async function boot(query: jest.Mock) {
  let current = PASSWORD;
  const login = jest.fn(async (email: string, password: string) => {
    if (email !== KNOWN || password !== current) throw new UnauthorizedException('Invalid credentials');
    return { user: { id: 'u1', email }, tokens: { accessToken: 'a', refreshToken: 'r' } };
  });
  // Stand-in for the reset-code flow: the right code for the known account
  // changes its password; anything else is refused like the real service.
  const resetPassword = jest.fn(async (email: string, otp: string, newPassword: string) => {
    if (email.trim().toLowerCase() !== KNOWN || otp !== CODE) throw new UnauthorizedException('Invalid or expired OTP');
    current = newPassword;
  });
  const module = await Test.createTestingModule({
    controllers: [AuthController],
    providers: [
      { provide: AuthService, useValue: { login, resetPassword } },
      AuthResetEmailLimiter,
      LoginFailureBudget,
      { provide: getDataSourceToken(), useValue: { query } },
    ],
  }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => false }).compile();
  const app: INestApplication = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new HttpExceptionFilter());
  await app.init();
  return { app, login, resetPassword };
}

let address = 0;
// Every request comes from a new made-up client address.
const attempt = (app: INestApplication, email: string, password: string) =>
  request(app.getHttpServer()).post('/auth/login').set('X-Forwarded-For', `203.0.113.${(address++ % 250) + 1}`).send({ email, password });
const reset = (app: INestApplication, email: string, otp: string, newPassword = NEW_PASSWORD) =>
  request(app.getHttpServer()).post('/auth/reset-password').set('X-Forwarded-For', `198.51.100.${(address++ % 250) + 1}`)
    .send({ email, otp, new_password: newPassword });

describe('Failed sign-ins per account over HTTP (R3A-01)', () => {
  beforeEach(() => {
    process.env.REQUEST_RATE_LIMITS = '{}';
    process.env.REQUEST_RATE_LIMIT_KEY = 'cd'.repeat(32);
    process.env.DB_LOGGING = 'false';
    delete process.env.AUTH_RATE_LIMITS;
  });
  afterEach(() => { process.env = { ...saved }; });

  it('refuses the 11th wrong password in 15 minutes with 429 and Retry-After, whatever the client address', async () => {
    const { query } = counterStub();
    const { app } = await boot(query);
    for (let i = 0; i < 10; i++) await attempt(app, KNOWN, 'wrong-password').expect(401);
    const limited = await attempt(app, KNOWN, 'wrong-password').expect(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(limited.headers['retry-after'])).toBeLessThanOrEqual(15 * 60);
    expect(limited.body).toEqual({ status: 'error', message: 'Too many requests. Try again shortly.', data: null });
    await app.close();
  });

  it('refuses even the correct password while the account is over budget, without checking it', async () => {
    const { query } = counterStub();
    const { app, login } = await boot(query);
    for (let i = 0; i < 10; i++) await attempt(app, KNOWN, 'wrong-password').expect(401);
    await attempt(app, KNOWN, PASSWORD).expect(429);
    expect(login).toHaveBeenCalledTimes(10);
    await app.close();
  });

  it('does not count a correct password', async () => {
    const { query } = counterStub();
    const { app } = await boot(query);
    for (let i = 0; i < 9; i++) await attempt(app, KNOWN, 'wrong-password').expect(401);
    for (let i = 0; i < 5; i++) await attempt(app, KNOWN, PASSWORD).expect(200);
    await attempt(app, KNOWN, 'wrong-password').expect(401);
    await attempt(app, KNOWN, 'wrong-password').expect(429);
    await app.close();
  });

  it('treats an unknown email exactly like a known one', async () => {
    const { query } = counterStub();
    const { app } = await boot(query);
    const unknown: request.Response[] = [];
    const known: request.Response[] = [];
    for (let i = 0; i < 11; i++) unknown.push(await attempt(app, 'nobody@example.invalid', 'wrong-password'));
    for (let i = 0; i < 11; i++) known.push(await attempt(app, KNOWN, 'wrong-password'));
    expect(unknown.map((r) => r.status)).toEqual(known.map((r) => r.status));
    expect(unknown[10].status).toBe(429);
    expect(unknown[10].body).toEqual(known[10].body);
    expect(Object.keys(unknown[10].headers).sort()).toEqual(Object.keys(known[10].headers).sort());
    await app.close();
  });

  it('keys the account on the normalised email and never stores the email', async () => {
    const { query } = counterStub();
    const { app } = await boot(query);
    for (let i = 0; i < 5; i++) await attempt(app, KNOWN, 'wrong-password').expect(401);
    for (let i = 0; i < 5; i++) await attempt(app, `  ${KNOWN.toUpperCase()}`.trim(), 'wrong-password').expect(401);
    await attempt(app, 'Donor@Example.Invalid', 'wrong-password').expect(429);
    // A different account is unaffected.
    await attempt(app, 'other@example.invalid', 'wrong-password').expect(401);
    expect(JSON.stringify(query.mock.calls).toLowerCase()).not.toContain('example.invalid');
    await app.close();
  });

  it('adds a daily budget on top: 30 failures a day, even when spread across 15-minute windows', async () => {
    const { query } = counterStub();
    const { app } = await boot(query);
    const real = Date.now;
    let now = real.call(Date);
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      // Stay inside one UTC day: start at its first minute.
      now = Math.floor(now / 86_400_000) * 86_400_000 + 60_000;
      for (let window = 0; window < 3; window++) {
        for (let i = 0; i < 10; i++) await attempt(app, KNOWN, 'wrong-password').expect(401);
        await attempt(app, KNOWN, 'wrong-password').expect(429);
        now += 15 * 60_000;
      }
      const limited = await attempt(app, KNOWN, 'wrong-password').expect(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(15 * 60);
    } finally {
      (Date.now as jest.Mock).mockRestore?.();
    }
    await app.close();
  });

  it('lets the owner sign in with the new password straight after a successful reset', async () => {
    const { query, rows } = counterStub();
    const { app } = await boot(query);
    for (let i = 0; i < 10; i++) await attempt(app, KNOWN, 'wrong-password').expect(401);
    await attempt(app, KNOWN, PASSWORD).expect(429);
    await reset(app, 'Donor@Example.Invalid', CODE).expect(201);
    await attempt(app, KNOWN, NEW_PASSWORD).expect(200);
    expect(rows.size).toBe(0);
    // The budget itself is unchanged: ten new failures lock it again.
    for (let i = 0; i < 10; i++) await attempt(app, KNOWN, 'wrong-password').expect(401);
    await attempt(app, KNOWN, NEW_PASSWORD).expect(429);
    expect(JSON.stringify(query.mock.calls).toLowerCase()).not.toContain('example.invalid');
    await app.close();
  });

  it('keeps the lock when the reset is refused', async () => {
    const { query, rows } = counterStub();
    const { app } = await boot(query);
    for (let i = 0; i < 10; i++) await attempt(app, KNOWN, 'wrong-password').expect(401);
    const before = new Map(rows);
    await reset(app, KNOWN, '000000').expect(401);
    await reset(app, 'nobody@example.invalid', CODE).expect(401);
    expect(rows).toEqual(before);
    await attempt(app, KNOWN, PASSWORD).expect(429);
    await app.close();
  });

  it('only clears the account that was reset', async () => {
    const { query } = counterStub();
    const { app } = await boot(query);
    for (let i = 0; i < 10; i++) await attempt(app, 'other@example.invalid', 'wrong-password').expect(401);
    for (let i = 0; i < 10; i++) await attempt(app, KNOWN, 'wrong-password').expect(401);
    await reset(app, KNOWN, CODE).expect(201);
    await attempt(app, KNOWN, NEW_PASSWORD).expect(200);
    await attempt(app, 'other@example.invalid', 'wrong-password').expect(429);
    await app.close();
  });

  it('still completes the reset when the lock cannot be cleared, and logs it without the email', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { query } = counterStub({ clearFails: true });
      const { app, resetPassword } = await boot(query);
      for (let i = 0; i < 10; i++) await attempt(app, KNOWN, 'wrong-password').expect(401);
      const done = await reset(app, KNOWN, CODE).expect(201);
      expect(done.body).toEqual({ status: 'success', message: 'Password changed successfully.', data: null });
      expect(resetPassword).toHaveBeenCalledTimes(1);
      // The lock stays until its window ends.
      await attempt(app, KNOWN, NEW_PASSWORD).expect(429);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain('clear_failed');
      expect(logged.toLowerCase()).not.toContain('example.invalid');
      expect(logged).not.toContain(NEW_PASSWORD);
      await app.close();
    } finally {
      warn.mockRestore();
    }
  });

  it('changes nothing while REQUEST_RATE_LIMITS is unset', async () => {
    delete process.env.REQUEST_RATE_LIMITS;
    const { query } = counterStub();
    const { app } = await boot(query);
    for (let i = 0; i < 12; i++) await attempt(app, KNOWN, 'wrong-password').expect(401);
    await reset(app, KNOWN, CODE).expect(201);
    expect(query).not.toHaveBeenCalled();
    await app.close();
  });
});
