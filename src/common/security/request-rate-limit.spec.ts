import { CallHandler, ExecutionContext, HttpException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of } from 'rxjs';
import type { DataSource } from 'typeorm';

import {
  LimitRequests, parseRequestRateLimits, RequestRateLimiter, RequestRateLimitGuard, RequestRateLimitInterceptor, requestRateMetadata,
} from './request-rate-limit';

const KEY = 'ab'.repeat(32);
const CLIENT = '81.2.69.7';
const saved = { ...process.env };

class Probe {
  @LimitRequests('claim_create') create() { return 'ok'; }
  @requestRateMetadata('login') login() { return 'ok'; }
  unlimited() { return 'ok'; }
}

function context(handler: keyof Probe, user?: { sub: string }, headers: Record<string, string> = { 'x-forwarded-for': CLIENT }) {
  const setHeader = jest.fn();
  const request = { headers, socket: { remoteAddress: '10.0.0.9' }, user };
  const ctx = {
    getHandler: () => Probe.prototype[handler],
    getClass: () => Probe,
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({ setHeader }) }),
  } as unknown as ExecutionContext;
  return { ctx, setHeader };
}

const next: CallHandler = { handle: () => of('handled') };
const run = (interceptor: RequestRateLimitInterceptor, ctx: ExecutionContext) => lastValueFrom(interceptor.intercept(ctx, next) as never);
const db = (query: jest.Mock) => ({ query }) as unknown as DataSource;
const allow = () => jest.fn().mockResolvedValue([{ allowed: true, retry_after: 30 }]);
const kinds = (query: jest.Mock) => query.mock.calls.map((call) => call[1][1]);

describe('request rate limits', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => { warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); });
  afterEach(() => { process.env = { ...saved }; warn.mockRestore(); });

  describe('when REQUEST_RATE_LIMITS is unset (production today)', () => {
    it('never touches the database and lets every request through, whatever else is configured', async () => {
      delete process.env.REQUEST_RATE_LIMITS;
      delete process.env.REQUEST_RATE_LIMIT_KEY;
      process.env.CLIENT_IP_PROXY_HOPS = 'not-validated-while-off';
      const query = jest.fn();
      await expect(run(new RequestRateLimitInterceptor(new Reflector(), db(query)), context('create', { sub: 'u1' }).ctx)).resolves.toBe('handled');
      await expect(new RequestRateLimitGuard(new Reflector(), db(query)).canActivate(context('login').ctx)).resolves.toBe(true);
      await expect(new RequestRateLimiter(db(query)).consume('message_send', { account: 'u1' }, 'fail_open')).resolves.toBeUndefined();
      expect(query).not.toHaveBeenCalled();
      expect(parseRequestRateLimits(undefined).size).toBe(0);
      expect(parseRequestRateLimits('  ').size).toBe(0);
    });
  });

  describe('configuration', () => {
    it('enables defaults with {} that leave room for shared NAT and busy shop staff', () => {
      const defaults = parseRequestRateLimits('{}');
      expect(defaults.get('claim_create')).toEqual({ ip: 20, account: 10 });
      expect(defaults.get('login')).toEqual({ ip: 20 });
      expect(defaults.get('refresh')).toEqual({ ip: 60 });
      expect(defaults.get('qr_scan')).toEqual({ ip: 240, account: 120 });
      expect(defaults.get('qr_write')).toEqual({ ip: 240, account: 120 });
      const tuned = parseRequestRateLimits('{"claim_create":{"account":3}}');
      expect(tuned.get('claim_create')).toEqual({ ip: 20, account: 3 });
      expect(tuned.get('qr_scan')).toEqual(defaults.get('qr_scan'));
    });

    it.each([
      '[]', 'nope', '{"unknown":{"ip":1}}', '{"claim_create":{"ip":0}}', '{"claim_create":{"ip":1.5}}',
      '{"claim_create":{"ip":"5"}}', '{"claim_create":{"other":5}}', '{"login":{"account":5}}', '{"claim_create":5}',
    ])('rejects %s', (value) => {
      expect(() => parseRequestRateLimits(value)).toThrow('REQUEST_RATE_LIMITS');
    });

    it('refuses to start without a keyed digest, with SQL parameter logging on, or with a bad proxy hop count', () => {
      process.env.REQUEST_RATE_LIMITS = '{}';
      delete process.env.REQUEST_RATE_LIMIT_KEY;
      expect(() => new RequestRateLimiter()).toThrow('REQUEST_RATE_LIMIT_KEY');
      process.env.REQUEST_RATE_LIMIT_KEY = 'short';
      expect(() => new RequestRateLimiter()).toThrow('REQUEST_RATE_LIMIT_KEY');
      process.env.REQUEST_RATE_LIMIT_KEY = KEY;
      process.env.DB_LOGGING = 'true';
      expect(() => new RequestRateLimiter()).toThrow('DB_LOGGING=false');
      process.env.DB_LOGGING = 'false';
      process.env.CLIENT_IP_PROXY_HOPS = '0';
      expect(() => new RequestRateLimitInterceptor(new Reflector())).toThrow('CLIENT_IP_PROXY_HOPS');
      expect(() => new RequestRateLimitGuard(new Reflector())).toThrow('CLIENT_IP_PROXY_HOPS');
    });
  });

  describe('when enabled', () => {
    beforeEach(() => {
      process.env.REQUEST_RATE_LIMITS = '{}';
      process.env.REQUEST_RATE_LIMIT_KEY = KEY;
      process.env.DB_LOGGING = 'false';
      delete process.env.CLIENT_IP_PROXY_HOPS;
    });

    it('checks the signed-in account first, then the client address, storing only keyed digests', async () => {
      const query = allow();
      await expect(run(new RequestRateLimitInterceptor(new Reflector(), db(query)), context('create', { sub: 'account-1' }).ctx)).resolves.toBe('handled');
      expect(kinds(query)).toEqual(['account', 'ip']);
      const [[sql, account], [, ip]] = query.mock.calls;
      expect(sql).toContain('public.request_rate_counter');
      expect(account[0]).toBe('claim_create');
      expect(account[3]).toBe(10);
      expect(ip[3]).toBe(20);
      for (const digest of [ip[2], account[2]]) {
        expect(Buffer.isBuffer(digest)).toBe(true);
        expect(digest).toHaveLength(32);
      }
      expect(ip[2].equals(account[2])).toBe(false);
      expect(JSON.stringify(query.mock.calls)).not.toMatch(/81\.2\.69\.7|account-1/);
    });

    it('prunes with a scalar bound so the expired-row scan can use the primary key', async () => {
      const query = allow();
      await run(new RequestRateLimitInterceptor(new Reflector(), db(query)), context('create').ctx);
      const sql = query.mock.calls[0][0] as string;
      expect(sql).toContain('counter.window_minute < (SELECT second / 60 - 1 FROM bucket)');
      expect(sql).not.toContain('CROSS JOIN');
    });

    it('does not spend the address budget when the account budget refuses', async () => {
      const query = jest.fn().mockResolvedValue([{ allowed: false, retry_after: 9 }]);
      const { ctx, setHeader } = context('create', { sub: 'account-1' });
      const error = await run(new RequestRateLimitInterceptor(new Reflector(), db(query)), ctx).catch((e: unknown) => e);
      expect((error as HttpException).getStatus()).toBe(429);
      expect(setHeader).toHaveBeenCalledWith('Retry-After', '9');
      expect(kinds(query)).toEqual(['account']);
    });

    it('gives different clients and different accounts different keys', async () => {
      const query = allow();
      const interceptor = new RequestRateLimitInterceptor(new Reflector(), db(query));
      await run(interceptor, context('create', { sub: 'a' }, { 'x-forwarded-for': CLIENT }).ctx);
      await run(interceptor, context('create', { sub: 'b' }, { 'x-forwarded-for': '81.2.69.8' }).ctx);
      const digests = query.mock.calls.map((call) => (call[1][2] as Buffer).toString('hex'));
      expect(new Set(digests).size).toBe(4);
    });

    it('limits by address alone when nobody is signed in', async () => {
      const query = allow();
      await run(new RequestRateLimitInterceptor(new Reflector(), db(query)), context('create').ctx);
      expect(kinds(query)).toEqual(['ip']);
    });

    it('skips the address budget, keeps the account budget and logs once without the address when no global address is known', async () => {
      const query = allow();
      const interceptor = new RequestRateLimitInterceptor(new Reflector(), db(query));
      for (const headers of [{}, { 'x-forwarded-for': '10.1.2.3' }, { 'x-forwarded-for': '172.70.1.2' }] as Array<Record<string, string>>) {
        await run(interceptor, context('create', { sub: 'a' }, headers).ctx);
      }
      expect(kinds(query)).toEqual(['account', 'account', 'account']);
      const events = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('no_client_address'));
      expect(events).toHaveLength(1);
      expect(events[0]).not.toMatch(/10\.1\.2\.3|10\.0\.0\.9|172\.70/);
    });

    it('answers 429 with Retry-After and does not run the handler once a budget is spent', async () => {
      const query = jest.fn().mockResolvedValueOnce([{ allowed: true, retry_after: 17 }]).mockResolvedValueOnce([{ allowed: false, retry_after: 17 }]);
      const handle = jest.fn(() => of('handled'));
      const { ctx, setHeader } = context('create', { sub: 'account-1' });
      const error = await lastValueFrom(new RequestRateLimitInterceptor(new Reflector(), db(query)).intercept(ctx, { handle }) as never).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(429);
      expect(setHeader).toHaveBeenCalledWith('Retry-After', '17');
      expect(handle).not.toHaveBeenCalled();
    });

    it('fails open with a warning on ordinary routes when the shared counter is unavailable or answers nonsense', async () => {
      for (const query of [jest.fn().mockRejectedValue(new Error('db down')), jest.fn().mockResolvedValue([{ allowed: 'yes', retry_after: 99 }])]) {
        await expect(run(new RequestRateLimitInterceptor(new Reflector(), db(query)), context('create', { sub: 'a' }).ctx)).resolves.toBe('handled');
      }
      expect(warn.mock.calls.map((call) => String(call[0])).some((line) => line.includes('"outcome":"unavailable"'))).toBe(true);
    });

    it('fails closed with 503 on auth routes when the shared counter is unavailable', async () => {
      const guard = new RequestRateLimitGuard(new Reflector(), db(jest.fn().mockRejectedValue(new Error('db down'))));
      await expect(guard.canActivate(context('login').ctx)).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('limits auth routes by address in a guard, with 429 and Retry-After', async () => {
      const query = jest.fn().mockResolvedValue([{ allowed: false, retry_after: 5 }]);
      const { ctx, setHeader } = context('login');
      const error = await new RequestRateLimitGuard(new Reflector(), db(query)).canActivate(ctx).catch((e: unknown) => e);
      expect((error as HttpException).getStatus()).toBe(429);
      expect(setHeader).toHaveBeenCalledWith('Retry-After', '5');
      expect(query.mock.calls[0][1].slice(0, 2)).toEqual(['login', 'ip']);
      expect(query.mock.calls[0][1][3]).toBe(20);
    });

    it('limits an account without an address for callers such as sockets', async () => {
      const query = jest.fn().mockResolvedValue([{ allowed: false, retry_after: 4 }]);
      await expect(new RequestRateLimiter(db(query)).consume('message_send', { account: 'a' }, 'fail_open')).resolves.toBe(4);
      expect(kinds(query)).toEqual(['account']);
      expect(query.mock.calls[0][1][3]).toBe(30);
    });

    it('leaves routes without the decorator alone', async () => {
      const query = jest.fn();
      await expect(run(new RequestRateLimitInterceptor(new Reflector(), db(query)), context('unlimited', { sub: 'a' }).ctx)).resolves.toBe('handled');
      await expect(new RequestRateLimitGuard(new Reflector(), db(query)).canActivate(context('unlimited').ctx)).resolves.toBe(true);
      expect(query).not.toHaveBeenCalled();
    });
  });
});
