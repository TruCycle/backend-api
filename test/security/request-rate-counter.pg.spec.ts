import { DataSource } from 'typeorm';

import { RequestRateLimiter } from '../../src/common/security/request-rate-limit';
import { CreateRequestRateCounters1700000000038 } from '../../src/database/migrations/1700000000038-CreateRequestRateCounters';

// Runs the real counter SQL against a throwaway Postgres. Skipped unless
// REQUEST_RATE_TEST_DATABASE_URL names a local database whose name ends in
// _test, so CI and anyone without one get a clean skip, and a shared or
// remote database is never touched.
const url = process.env.REQUEST_RATE_TEST_DATABASE_URL;
function throwaway(value: string | undefined): boolean {
  if (!value) return false;
  const parsed = new URL(value);
  const host = decodeURIComponent(parsed.searchParams.get('host') ?? parsed.hostname);
  return /_test$/.test(parsed.pathname.slice(1)) && (host.startsWith('/') || ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host));
}
const run = throwaway(url) ? describe : describe.skip;

run('request_rate_counter against Postgres (throwaway database only)', () => {
  const saved = { ...process.env };
  let db: DataSource;
  let limiter: RequestRateLimiter;

  beforeAll(async () => {
    db = new DataSource({ type: 'postgres', url, extra: { max: 20 }, logging: false });
    await db.initialize();
    const exists = await db.query("SELECT to_regclass('public.request_rate_counter') AS t");
    if (!exists[0].t) await new CreateRequestRateCounters1700000000038().up({ query: (sql: string) => db.query(sql) } as never);
    process.env.REQUEST_RATE_LIMITS = '{"profile_update":{"ip":3,"account":2},"message_send":{"account":5}}';
    process.env.REQUEST_RATE_LIMIT_KEY = 'ef'.repeat(32);
    process.env.DB_LOGGING = 'false';
    limiter = new RequestRateLimiter(db);
  });
  beforeEach(async () => { await db.query('TRUNCATE public.request_rate_counter'); });
  afterAll(async () => { process.env = { ...saved }; if (db?.isInitialized) await db.destroy(); });

  it('admits up to the budget, then refuses with a Retry-After inside the minute', async () => {
    const outcomes = [];
    for (let i = 0; i < 4; i++) outcomes.push(await limiter.consume('profile_update', { account: 'acct', address: '81.2.69.7' }, 'fail_open'));
    expect(outcomes.slice(0, 2)).toEqual([undefined, undefined]);
    for (const retryAfter of outcomes.slice(2)) expect(retryAfter).toBeGreaterThanOrEqual(1);
    for (const retryAfter of outcomes.slice(2)) expect(retryAfter).toBeLessThanOrEqual(60);
    const rows = await db.query('SELECT subject_kind, hits, octet_length(subject_digest) AS len FROM public.request_rate_counter ORDER BY subject_kind');
    expect(rows).toEqual([{ subject_kind: 'account', hits: 2, len: 32 }, { subject_kind: 'ip', hits: 2, len: 32 }]);
  });

  it('never admits more than the budget under concurrent requests', async () => {
    // Twenty statements in parallel on separate pooled connections.
    const outcomes = await Promise.all(Array.from({ length: 20 }, () => limiter.consume('message_send', { account: 'busy' }, 'fail_open')));
    expect(outcomes.filter((retryAfter) => retryAfter === undefined)).toHaveLength(5);
  });

  it('prunes expired windows as requests are admitted and leaves current ones', async () => {
    await db.query(`INSERT INTO public.request_rate_counter
      SELECT minute, 'login', 'ip', decode(lpad(to_hex(minute), 64, '0'), 'hex'), 1 FROM generate_series(1, 6) AS minute`);
    for (let i = 0; i < 3; i++) await limiter.consume('message_send', { account: `fresh-${i}` }, 'fail_open');
    const left = await db.query('SELECT count(*)::int AS stale FROM public.request_rate_counter WHERE window_minute < 1000');
    expect(left[0].stale).toBe(0);
    const current = await db.query("SELECT count(*)::int AS n FROM public.request_rate_counter WHERE operation = 'message_send'");
    expect(current[0].n).toBe(3);
  });
});
