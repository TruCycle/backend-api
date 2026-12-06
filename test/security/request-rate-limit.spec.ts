import { Controller, INestApplication, Post, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import request from 'supertest';

import { HttpExceptionFilter } from '../../src/common/filters/http-exception.filter';
import { JwtAuthGuard } from '../../src/common/guards/jwt-auth.guard';
import { LimitAuthOperation } from '../../src/modules/auth/auth-rate-limit.guard';
import { UsersController } from '../../src/modules/users/users.controller';
import { UsersService } from '../../src/modules/users/users.service';

// PATCH /users/me/profile with the real interceptor, filter and routing; the
// shared counter is a stub that admits a fixed number of hits per key.
const USER = { sub: '11111111-1111-4111-8111-111111111111', roles: ['customer'] };
const saved = { ...process.env };

async function boot(query: jest.Mock) {
  const module = await Test.createTestingModule({
    controllers: [UsersController],
    providers: [
      { provide: UsersService, useValue: { updateProfile: jest.fn().mockResolvedValue({ ok: true }) } },
      { provide: getDataSourceToken(), useValue: { query } },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({ canActivate: (ctx: any) => { ctx.switchToHttp().getRequest().user = USER; return true; } })
    .compile();
  const app: INestApplication = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new HttpExceptionFilter());
  await app.init();
  return app;
}

const patch = (app: INestApplication) =>
  request(app.getHttpServer()).patch('/users/me/profile').set('X-Forwarded-For', '81.2.69.7').send({ first_name: 'Synthetic' });

describe('Request rate limits over HTTP', () => {
  afterEach(() => { process.env = { ...saved }; });

  it('changes nothing while REQUEST_RATE_LIMITS is unset', async () => {
    delete process.env.REQUEST_RATE_LIMITS;
    const query = jest.fn();
    const app = await boot(query);
    for (let i = 0; i < 3; i++) await patch(app).expect(200);
    expect(query).not.toHaveBeenCalled();
    await app.close();
  });

  it('keys the address and the signed-in account, then answers 429 with Retry-After', async () => {
    process.env.REQUEST_RATE_LIMITS = '{"profile_update":{"ip":10,"account":2}}';
    process.env.REQUEST_RATE_LIMIT_KEY = 'cd'.repeat(32);
    process.env.DB_LOGGING = 'false';
    const hits = new Map<string, number>();
    const query = jest.fn(async (_sql: string, [, , digest, limit]: [string, string, Buffer, number]) => {
      const key = digest.toString('hex');
      const count = (hits.get(key) ?? 0) + 1;
      if (count <= limit) hits.set(key, count);
      return [{ allowed: count <= limit, retry_after: 42 }];
    });
    const app = await boot(query);
    await patch(app).expect(200);
    await patch(app).expect(200);
    const limited = await patch(app).expect(429);
    expect(limited.headers['retry-after']).toBe('42');
    // Account first: the third request is refused by the account budget without spending the address budget.
    expect(query.mock.calls.map((call) => call[1][1])).toEqual(['account', 'ip', 'account', 'ip', 'account']);
    expect(JSON.stringify(query.mock.calls)).not.toContain('81.2.69.7');
    expect(JSON.stringify(query.mock.calls)).not.toContain(USER.sub);
    await app.close();
  });
});

@Controller('auth')
class AuthProbeController {
  @Post('login')
  @LimitAuthOperation('login')
  login() { return { ok: true }; }
}

describe('Auth routes: the address budget runs before the global AUTH_RATE_LIMITS budget', () => {
  afterEach(() => { process.env = { ...saved }; });

  it('a request refused by its address budget never spends the global login budget', async () => {
    process.env.AUTH_RATE_LIMITS = JSON.stringify({ register: 5, login: 5, google: 5, resend: 5, reset_request: 5, reset_attempt: 5 });
    process.env.REQUEST_RATE_LIMITS = '{"login":{"ip":1}}';
    process.env.REQUEST_RATE_LIMIT_KEY = 'cd'.repeat(32);
    process.env.DB_LOGGING = 'false';
    const tables: string[] = [];
    let addressHits = 0;
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('public.request_rate_counter')) {
        tables.push('request');
        addressHits += 1;
        return [{ allowed: addressHits <= 1, retry_after: 30 }];
      }
      tables.push('auth');
      return [{ allowed: true, retry_after: 30 }];
    });
    const module = await Test.createTestingModule({
      controllers: [AuthProbeController],
      providers: [{ provide: getDataSourceToken(), useValue: { query } }],
    }).compile();
    const app = module.createNestApplication();
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
    const login = () => request(app.getHttpServer()).post('/auth/login').set('X-Forwarded-For', '81.2.69.7');
    await login().expect(201);
    const refused = await login().expect(429);
    expect(refused.headers['retry-after']).toBe('30');
    expect(tables).toEqual(['request', 'auth', 'request']);
    await app.close();
  });
});
