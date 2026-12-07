import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { PasswordService } from '../../src/common/security/password.service';
import { buildDatabaseOptions } from '../../src/database/database-options';
import { migrationRegistry } from '../../src/database/migration-registry';
import { User, UserStatus } from '../../src/modules/users/user.entity';

// PATCH /users/me/profile end to end: the whole AppModule, real sign-in, the
// real JwtAuthGuard and interceptor, and request_rate_counter in Postgres with
// every migration applied (037 and 038 included). Skipped unless
// REQUEST_RATE_TEST_DATABASE_URL names a local database whose name ends in
// _test, so CI and anyone without one get a clean skip, and a shared or remote
// database is never touched. On that local server it rebuilds its own database
// (<name>_profile_e2e_test) from empty on every run, so it never shares tables
// with request-rate-counter.pg.spec.ts. All keys and secrets below are synthetic.
const url = process.env.REQUEST_RATE_TEST_DATABASE_URL;
function throwaway(value: string | undefined): boolean {
  if (!value) return false;
  const parsed = new URL(value);
  const host = decodeURIComponent(parsed.searchParams.get('host') ?? parsed.hostname);
  return /^\w+_test$/.test(parsed.pathname.slice(1)) && (host.startsWith('/') || ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host));
}
const run = throwaway(url) ? describe : describe.skip;

const PASSWORD = 'synthetic-password-1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Budgets are per clock minute. Start a burst early enough in a minute that it cannot straddle two windows.
async function freshMinute() {
  const second = new Date().getSeconds();
  if (second > 45) await sleep((61 - second) * 1000);
}

// Migrations alone do not build the production schema: production ran 001-026
// and then TypeORM synchronize (doc/release/migration-rehearsal.md, baseline
// 2b). Rebuild that on an empty database: 001-026, then synchronize without
// what 027 onwards adds (auth_session, found_item_observation and
// message."hasAttachment"), so the remaining migrations then apply as released.
async function productionBaseline(options: ReturnType<typeof buildDatabaseOptions>) {
  const later = ['auth-session.entity.ts', 'found-item-observation.entity.ts'];
  const root = join(__dirname, '../../src/modules');
  const entities = readdirSync(root).flatMap((dir) => statSync(join(root, dir)).isDirectory()
    ? readdirSync(join(root, dir)).filter((file) => file.endsWith('.entity.ts') && !later.includes(file)).map((file) => join(root, dir, file))
    : []);
  const upTo026 = migrationRegistry.slice(0, migrationRegistry.findIndex((migration) => /1700000000027$/.test((migration as { name: string }).name)));
  const baseline = new DataSource({ ...options, migrations: upTo026, entities });
  await baseline.initialize();
  try {
    await baseline.runMigrations({ transaction: 'each' });
    await baseline.synchronize();
    await baseline.query('ALTER TABLE public.message DROP COLUMN "hasAttachment"');
  } finally {
    await baseline.destroy();
  }
}

run('profile_update budget over HTTP against Postgres (throwaway database only)', () => {
  const saved = { ...process.env };
  let db: DataSource;
  let app: INestApplication | undefined;

  beforeAll(async () => {
    const parsed = new URL(url!);
    Object.assign(process.env, {
      ENABLE_DB: 'true',
      DB_HOST: decodeURIComponent(parsed.searchParams.get('host') ?? parsed.hostname),
      DB_PORT: parsed.port || '5432',
      DB_USER: decodeURIComponent(parsed.username) || 'postgres',
      DB_PASS: decodeURIComponent(parsed.password),
      DB_NAME: `${parsed.pathname.slice(1)}_profile_e2e_test`,
      DB_SSL: 'false',
      DB_LOGGING: 'false',
      JWT_SECRET: 'synthetic-jwt-secret-for-tests-only-0123456789',
      REQUEST_RATE_LIMIT_KEY: 'ab'.repeat(32),
    });
    delete process.env.AUTH_RATE_LIMITS;
    delete process.env.AUTH_RESET_EMAIL_LIMITS;
    delete process.env.CLIENT_IP_PROXY_HOPS;
    const options = buildDatabaseOptions({
      host: process.env.DB_HOST!, port: Number(process.env.DB_PORT), user: process.env.DB_USER!,
      password: process.env.DB_PASS!, name: process.env.DB_NAME!, ssl: false, logging: false,
    });
    const server = new DataSource({ ...options, database: parsed.pathname.slice(1) });
    await server.initialize();
    try {
      await server.query(`DROP DATABASE IF EXISTS "${options.database}" WITH (FORCE)`);
      await server.query(`CREATE DATABASE "${options.database}"`);
    } finally {
      await server.destroy();
    }
    await productionBaseline(options);
    db = new DataSource({ ...options, migrations: migrationRegistry });
    await db.initialize();
    await db.runMigrations({ transaction: 'each' });
  }, 120_000);

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  afterAll(async () => {
    process.env = { ...saved };
    if (db?.isInitialized) await db.destroy();
  });

  // One app per case: the limiter reads REQUEST_RATE_LIMITS when it is built.
  async function boot(limits: string) {
    process.env.REQUEST_RATE_LIMITS = limits;
    // Imported only now: AppModule reads ENABLE_DB when it is loaded.
    const { AppModule } = await import('../../src/app.module');
    const { configureApp } = await import('../../src/app-setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const nest = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
    configureApp(nest);
    await nest.init();
    app = nest;
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const users = nest.get(getRepositoryToken(User));
    const passwordHash = await nest.get(PasswordService).hash(PASSWORD);
    await nest.get(getDataSourceToken()).query('TRUNCATE public.request_rate_counter');

    // A real sign-in for each synthetic user, from its own address.
    async function signIn(name: string, address: string) {
      const user = await users.save(users.create({ email: `${name}-${tag}@example.test`, passwordHash, status: UserStatus.ACTIVE }));
      const login = await request(nest.getHttpServer()).post('/auth/login').set('X-Forwarded-For', address)
        .send({ email: user.email, password: PASSWORD }).expect(200);
      return { id: user.id as string, token: login.body.data.tokens.accessToken as string };
    }
    const patch = (token: string, address: string, firstName: string) =>
      request(nest.getHttpServer()).patch('/users/me/profile').set('Authorization', `Bearer ${token}`)
        .set('X-Forwarded-For', address).send({ first_name: firstName });
    const counters = () => db.query(`SELECT subject_kind, hits FROM public.request_rate_counter
      WHERE operation = 'profile_update' ORDER BY subject_kind, hits`);
    return { signIn, patch, counters, users };
  }

  it('applied every registered migration, 037 and 038 included', async () => {
    const rows: Array<{ name: string }> = await db.query('SELECT name FROM public.migrations');
    const applied = rows.map((row) => row.name);
    expect(applied).toEqual(expect.arrayContaining(migrationRegistry.map((migration) => (migration as { name: string }).name)));
    expect(applied).toEqual(expect.arrayContaining(['CreateHandoffTokensAndCustodyEvents1700000000037', 'CreateRequestRateCounters1700000000038']));
    expect((await db.query("SELECT to_regclass('public.request_rate_counter') AS t"))[0].t).toBe('request_rate_counter');
  });

  it('one account gets 5 profile updates a minute; the 6th is 429 with Retry-After (default budgets)', async () => {
    const { signIn, patch, counters, users } = await boot('{}');
    const me = await signIn('account-case', '81.2.69.100');
    await freshMinute();
    // A different address for every request: the address budget (10) can never be what refuses.
    for (let i = 1; i <= 5; i++) {
      const ok = await patch(me.token, `81.2.69.${i}`, `Name${i}`);
      expect(ok.status).toBe(200);
    }
    const refused = await patch(me.token, '81.2.69.6', 'Name6');
    expect(refused.status).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(60);
    // The refused update did not reach the service.
    expect((await users.findOneByOrFail({ id: me.id })).firstName).toBe('Name5');
    // Account row capped at 5; five address rows with one hit each. The refused request spent no address budget.
    expect(await counters()).toEqual([
      { subject_kind: 'account', hits: 5 },
      ...Array.from({ length: 5 }, () => ({ subject_kind: 'ip', hits: 1 })),
    ]);
    // The address of the 6th request still has budget: another account is admitted from it.
    const other = await signIn('account-case-other', '81.2.69.101');
    expect((await patch(other.token, '81.2.69.6', 'Other')).status).toBe(200);
  }, 120_000);

  it('with {"profile_update":{"ip":3}}, the 4th request from one address is 429 with Retry-After', async () => {
    const { signIn, patch, counters } = await boot('{"profile_update":{"ip":3}}');
    // Four different accounts, so no account budget (default 5) comes near its limit.
    const people = [];
    for (let i = 1; i <= 4; i++) people.push(await signIn(`address-case-${i}`, `81.2.70.${i}`));
    await freshMinute();
    const shared = '81.2.69.200';
    for (const person of people.slice(0, 3)) expect((await patch(person.token, shared, 'Shared')).status).toBe(200);
    const refused = await patch(people[3].token, shared, 'Shared');
    expect(refused.status).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(60);
    // Each account has spent one hit of its own budget; the shared address is capped at 3.
    expect(await counters()).toEqual([
      { subject_kind: 'account', hits: 1 }, { subject_kind: 'account', hits: 1 },
      { subject_kind: 'account', hits: 1 }, { subject_kind: 'account', hits: 1 },
      { subject_kind: 'ip', hits: 3 },
    ]);
    // The refused account is not limited: from another address it is admitted.
    expect((await patch(people[3].token, '81.2.69.201', 'Elsewhere')).status).toBe(200);
  }, 120_000);
});
