import { CallHandler, ExecutionContext, HttpException, ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of } from 'rxjs';
import type { DataSource } from 'typeorm';

import { LimitRequests, parseRequestRateLimits, RequestRateLimitInterceptor } from './request-rate-limit';

const KEY = 'ab'.repeat(32);
const saved = { ...process.env };

class Probe { @LimitRequests('claim_create') create() { return 'ok'; } unlimited() { return 'ok'; } }

function context(handler: keyof Probe, user?: { sub: string }, headers: Record<string, string> = { 'x-forwarded-for': '203.0.113.7' }) {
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

describe('request rate limits', () => {
  afterEach(() => { process.env = { ...saved }; });

  describe('when REQUEST_RATE_LIMITS is unset (production today)', () => {
    it('never touches the database and lets every request through', async () => {
      delete process.env.REQUEST_RATE_LIMITS;
      delete process.env.REQUEST_RATE_LIMIT_KEY;
      const query = jest.fn();
      const interceptor = new RequestRateLimitInterceptor(new Reflector(), { query } as unknown as DataSource);
      await expect(run(interceptor, context('create', { sub: 'u1' }).ctx)).resolves.toBe('handled');
      expect(query).not.toHaveBeenCalled();
      expect(parseRequestRateLimits(undefined).size).toBe(0);
      expect(parseRequestRateLimits('  ').size).toBe(0);
    });
  });

  describe('configuration', () => {
    it('enables conservative defaults with {} and lets operators override one budget', () => {
      const defaults = parseRequestRateLimits('{}');
      expect(defaults.get('claim_create')).toEqual({ ip: 20, account: 10 });
      expect(defaults.get('login')).toEqual({ ip: 10 });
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

    it('refuses to start without a keyed digest or with SQL parameter logging on', () => {
      process.env.REQUEST_RATE_LIMITS = '{}';
      delete process.env.REQUEST_RATE_LIMIT_KEY;
      expect(() => new RequestRateLimitInterceptor(new Reflector())).toThrow('REQUEST_RATE_LIMIT_KEY');
      process.env.REQUEST_RATE_LIMIT_KEY = 'short';
      expect(() => new RequestRateLimitInterceptor(new Reflector())).toThrow('REQUEST_RATE_LIMIT_KEY');
      process.env.REQUEST_RATE_LIMIT_KEY = KEY;
      process.env.DB_LOGGING = 'true';
      expect(() => new RequestRateLimitInterceptor(new Reflector())).toThrow('DB_LOGGING=false');
    });
  });

  describe('when enabled', () => {
    beforeEach(() => {
      process.env.REQUEST_RATE_LIMITS = '{}';
      process.env.REQUEST_RATE_LIMIT_KEY = KEY;
      process.env.DB_LOGGING = 'false';
    });

    it('counts the client address and the signed-in account separately, storing only keyed digests', async () => {
      const query = jest.fn().mockResolvedValue([{ allowed: true, retry_after: 30 }]);
      const interceptor = new RequestRateLimitInterceptor(new Reflector(), { query } as unknown as DataSource);
      await expect(run(interceptor, context('create', { sub: 'account-1' }).ctx)).resolves.toBe('handled');
      expect(query).toHaveBeenCalledTimes(2);
      const [[sqlIp, ip], [, account]] = query.mock.calls;
      expect(sqlIp).toContain('public.request_rate_counter');
      expect(ip.slice(0, 2)).toEqual(['claim_create', 'ip']);
      expect(account.slice(0, 2)).toEqual(['claim_create', 'account']);
      expect(ip[3]).toBe(20);
      expect(account[3]).toBe(10);
      for (const digest of [ip[2], account[2]]) {
        expect(Buffer.isBuffer(digest)).toBe(true);
        expect(digest).toHaveLength(32);
      }
      expect(ip[2].equals(account[2])).toBe(false);
      expect(JSON.stringify(query.mock.calls)).not.toMatch(/203\.0\.113\.7|account-1/);
    });

    it('gives different clients and different accounts different keys', async () => {
      const query = jest.fn().mockResolvedValue([{ allowed: true, retry_after: 30 }]);
      const interceptor = new RequestRateLimitInterceptor(new Reflector(), { query } as unknown as DataSource);
      await run(interceptor, context('create', { sub: 'a' }, { 'x-forwarded-for': '203.0.113.7' }).ctx);
      await run(interceptor, context('create', { sub: 'b' }, { 'x-forwarded-for': '203.0.113.8' }).ctx);
      const digests = query.mock.calls.map((call) => (call[1][2] as Buffer).toString('hex'));
      expect(new Set(digests).size).toBe(4);
    });

    it('limits by address alone when nobody is signed in', async () => {
      const query = jest.fn().mockResolvedValue([{ allowed: true, retry_after: 30 }]);
      const interceptor = new RequestRateLimitInterceptor(new Reflector(), { query } as unknown as DataSource);
      await run(interceptor, context('create').ctx);
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0][1][1]).toBe('ip');
    });

    it('answers 429 with Retry-After and does not run the handler once a budget is spent', async () => {
      const query = jest.fn().mockResolvedValueOnce([{ allowed: true, retry_after: 17 }]).mockResolvedValueOnce([{ allowed: false, retry_after: 17 }]);
      const handle = jest.fn(() => of('handled'));
      const interceptor = new RequestRateLimitInterceptor(new Reflector(), { query } as unknown as DataSource);
      const { ctx, setHeader } = context('create', { sub: 'account-1' });
      const error = await lastValueFrom(interceptor.intercept(ctx, { handle }) as never).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(429);
      expect(setHeader).toHaveBeenCalledWith('Retry-After', '17');
      expect(handle).not.toHaveBeenCalled();
    });

    it('fails closed with 503 when the shared counter is unavailable or answers nonsense', async () => {
      for (const query of [jest.fn().mockRejectedValue(new Error('db down')), jest.fn().mockResolvedValue([{ allowed: 'yes', retry_after: 99 }])]) {
        const interceptor = new RequestRateLimitInterceptor(new Reflector(), { query } as unknown as DataSource);
        await expect(run(interceptor, context('create', { sub: 'a' }).ctx)).rejects.toBeInstanceOf(ServiceUnavailableException);
      }
    });

    it('leaves routes without the decorator alone', async () => {
      const query = jest.fn();
      const interceptor = new RequestRateLimitInterceptor(new Reflector(), { query } as unknown as DataSource);
      await expect(run(interceptor, context('unlimited', { sub: 'a' }).ctx)).resolves.toBe('handled');
      expect(query).not.toHaveBeenCalled();
    });
  });
});
