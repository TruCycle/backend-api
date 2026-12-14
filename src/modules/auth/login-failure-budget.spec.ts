import { HttpException, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { Response } from 'express';
import type { DataSource } from 'typeorm';

import { LoginFailureBudget } from './login-failure-budget';

// Failed sign-ins per account (R3A-01): 10 per 15 minutes and 30 per day,
// in public.request_rate_counter (migration 038), keyed by a digest of the
// normalised email. A slot is reserved before the password is checked and
// handed back when the sign-in succeeds.
const saved = { ...process.env };
const response = () => ({ setHeader: jest.fn() }) as unknown as Response & { setHeader: jest.Mock };
const db = (query: jest.Mock) => ({ query }) as unknown as DataSource;
const reserved = (windowEnd: string, retryAfter = 120) => [{ reserved: windowEnd, retry_after: retryAfter }];
const refused = (retryAfter: number) => [{ reserved: null, retry_after: retryAfter }];

describe('LoginFailureBudget', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    process.env.REQUEST_RATE_LIMITS = '{}';
    process.env.REQUEST_RATE_LIMIT_KEY = 'ab'.repeat(32);
    process.env.DB_LOGGING = 'false';
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => { process.env = { ...saved }; warn.mockRestore(); });

  it('does nothing while REQUEST_RATE_LIMITS is unset', async () => {
    delete process.env.REQUEST_RATE_LIMITS;
    const query = jest.fn();
    const budget = new LoginFailureBudget(db(query));
    await budget.refund(await budget.reserve('a@example.invalid', response()));
    expect(query).not.toHaveBeenCalled();
  });

  it('reserves one slot in each window, keyed by a digest of the normalised email, then hands both back', async () => {
    const query = jest.fn().mockResolvedValueOnce(reserved('29000010')).mockResolvedValueOnce(reserved('29001440'))
      .mockResolvedValueOnce(reserved('29000010')).mockResolvedValueOnce(reserved('29001440')).mockResolvedValue([]);
    const budget = new LoginFailureBudget(db(query));
    const ticket = await budget.reserve('  A@Example.Invalid ', response());
    expect(query.mock.calls.map((call) => [call[1][0], call[1][2], call[1][3]])).toEqual([
      ['login_failed', 10, 15],
      ['login_failed_day', 30, 1440],
    ]);
    const digest = query.mock.calls[0][1][1] as Buffer;
    expect(digest).toHaveLength(32);
    await budget.reserve('a@example.invalid', response());
    expect(query.mock.calls[2][1][1]).toEqual(digest);
    query.mockClear();
    await budget.refund(ticket);
    expect(query.mock.calls.map((call) => call[1].slice(0, 2))).toEqual([['29000010', 'login_failed'], ['29001440', 'login_failed_day']]);
    expect(JSON.stringify(query.mock.calls)).not.toContain('example');
  });

  it('answers 429 with Retry-After when the 15-minute budget is spent, without touching the daily one', async () => {
    const query = jest.fn().mockResolvedValueOnce(refused(540));
    const res = response();
    const attempt = new LoginFailureBudget(db(query)).reserve('a@example.invalid', res);
    await expect(attempt).rejects.toBeInstanceOf(HttpException);
    await expect(attempt).rejects.toMatchObject({ status: 429, message: 'Too many requests. Try again shortly.' });
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '540');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('hands the 15-minute slot back when the daily budget refuses', async () => {
    const query = jest.fn().mockResolvedValueOnce(reserved('29000010')).mockResolvedValueOnce(refused(40_000)).mockResolvedValue([]);
    const res = response();
    await expect(new LoginFailureBudget(db(query)).reserve('a@example.invalid', res)).rejects.toMatchObject({ status: 429 });
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '40000');
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[2][1].slice(0, 2)).toEqual(['29000010', 'login_failed']);
  });

  it.each([
    ['the counter is unreachable', () => jest.fn().mockRejectedValue(new Error('down'))],
    ['the counter answers nonsense', () => jest.fn().mockResolvedValue([{ reserved: null, retry_after: 'soon' }])],
    ['Retry-After is out of range', () => jest.fn().mockResolvedValue(refused(0))],
  ])('fails closed with 503 when %s', async (_case, make) => {
    await expect(new LoginFailureBudget(db(make())).reserve('a@example.invalid', response())).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('never fails a sign-in that succeeded because the slot could not be handed back', async () => {
    const query = jest.fn().mockResolvedValueOnce(reserved('29000010')).mockResolvedValueOnce(reserved('29001440')).mockRejectedValue(new Error('down'));
    const budget = new LoginFailureBudget(db(query));
    await expect(budget.refund(await budget.reserve('a@example.invalid', response()))).resolves.toBeUndefined();
  });

  describe('clear (after a successful password reset)', () => {
    it('does nothing while REQUEST_RATE_LIMITS is unset', async () => {
      delete process.env.REQUEST_RATE_LIMITS;
      const query = jest.fn();
      await new LoginFailureBudget(db(query)).clear('a@example.invalid');
      expect(query).not.toHaveBeenCalled();
    });

    it('removes every row of both tiers for the account, by the same digest the reservation used', async () => {
      const query = jest.fn().mockResolvedValueOnce(reserved('29000010')).mockResolvedValueOnce(reserved('29001440')).mockResolvedValue([]);
      const budget = new LoginFailureBudget(db(query));
      await budget.reserve('a@example.invalid', response());
      const digests = query.mock.calls.map((call) => call[1][1] as Buffer);
      query.mockClear();
      await budget.clear('  A@Example.Invalid ');
      expect(query.mock.calls.map((call) => call[1])).toEqual([['login_failed', digests[0]], ['login_failed_day', digests[1]]]);
      for (const [sql] of query.mock.calls) {
        expect(sql).toMatch(/^DELETE FROM public\.request_rate_counter/);
        expect(sql).toContain("subject_kind = 'account'");
        expect(sql).not.toContain('UPDATE');
      }
      expect(JSON.stringify(query.mock.calls)).not.toContain('example');
    });

    it('never fails the reset: tries both tiers and logs one line without the email', async () => {
      const query = jest.fn().mockRejectedValue(new Error('down a@example.invalid'));
      await expect(new LoginFailureBudget(db(query)).clear('a@example.invalid')).resolves.toBeUndefined();
      expect(query).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(1);
      const line = JSON.parse(warn.mock.calls[0][0]);
      expect(line).toMatchObject({ event: 'request_rate_limit', operation: 'login_failed', scope: 'account', outcome: 'clear_failed' });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('example');
    });

    it('clears the daily tier even when the 15-minute one fails', async () => {
      const query = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue([]);
      await new LoginFailureBudget(db(query)).clear('a@example.invalid');
      expect(query.mock.calls.map((call) => call[1][0])).toEqual(['login_failed', 'login_failed_day']);
    });

    it('only touches windows that are still running, so the primary key can find them', () => {
      const { clearStatement } = jest.requireActual('./login-failure-budget');
      expect(clearStatement).toContain('window_minute >= floor(extract(epoch FROM clock_timestamp()))::bigint / 60');
    });
  });

  it('stores each row under the end minute of its window, so the 1-minute pruner leaves it until it expires', () => {
    const { reserveStatement } = jest.requireActual('./login-failure-budget');
    expect(reserveStatement).toContain('(second / 60 / $4 + 1) * $4');
    expect(reserveStatement).toContain('WHERE counter.hits < $3');
  });
});
