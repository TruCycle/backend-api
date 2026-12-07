import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';

import { configureApp } from '../../src/app-setup';
import { JwtAuthGuard } from '../../src/common/guards/jwt-auth.guard';
import { PasswordService } from '../../src/common/security/password.service';
import { AuthResetEmailLimiter } from '../../src/modules/auth/auth-rate-limit.guard';
import { AuthSessionsService } from '../../src/modules/auth/auth-sessions.service';
import { AuthController } from '../../src/modules/auth/auth.controller';
import { AuthService } from '../../src/modules/auth/auth.service';
import { LoginFailureBudget } from '../../src/modules/auth/login-failure-budget';
import { FoundItemsController } from '../../src/modules/found-items/found-items.controller';
import { FoundItemsService } from '../../src/modules/found-items/found-items.service';
import { ItemGeocodingService } from '../../src/modules/items/item-geocoding.service';
import { EmailService } from '../../src/modules/notifications/email.service';
import { Shop } from '../../src/modules/shops/shop.entity';
import { KycProfile } from '../../src/modules/users/kyc-profile.entity';
import { Role } from '../../src/modules/users/role.entity';
import { UserRole } from '../../src/modules/users/user-role.entity';
import { User, UserStatus } from '../../src/modules/users/user.entity';

// Response bodies the frontend reads to count first transitions only. Both apps
// boot through configureApp, so the real response envelope and status handling apply.
const FOUND_ITEM_ID = '33333333-3333-4333-8333-333333333333';

async function boot(controllers: any[], providers: any[]): Promise<INestApplication> {
  const module = await Test.createTestingModule({ controllers, providers })
    .overrideGuard(JwtAuthGuard)
    .useValue({ canActivate: (ctx: any) => { ctx.switchToHttp().getRequest().user = { id: '11111111-1111-4111-8111-111111111111', roles: ['customer'] }; return true; } })
    .compile();
  const app = module.createNestApplication<NestExpressApplication>();
  configureApp(app, {});
  await app.init();
  return app;
}

describe('DELETE /found-items/:id/claim', () => {
  let app: INestApplication;
  const foundItems = { cancelClaim: jest.fn() };

  beforeAll(async () => { app = await boot([FoundItemsController], [{ provide: FoundItemsService, useValue: foundItems }]); });
  afterAll(async () => app.close());

  it('returns 200 with transitioned true on the first cancel and false on a repeat', async () => {
    foundItems.cancelClaim.mockResolvedValueOnce({ transitioned: true }).mockResolvedValueOnce({ transitioned: false });

    const first = await request(app.getHttpServer()).delete(`/found-items/${FOUND_ITEM_ID}/claim`);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ status: 'success', message: 'OK', data: { transitioned: true } });

    const repeat = await request(app.getHttpServer()).delete(`/found-items/${FOUND_ITEM_ID}/claim`);
    expect(repeat.status).toBe(200);
    expect(repeat.body).toEqual({ status: 'success', message: 'OK', data: { transitioned: false } });
  });
});

describe('POST /auth/verify', () => {
  let app: INestApplication;
  // The real AuthService runs; only storage, JWT and email are faked.
  const row: any = { id: 'u1', email: 'a@b.com', status: UserStatus.PENDING };
  const users = {
    findOne: jest.fn(async () => ({ ...row })),
    save: jest.fn(async (value: any) => { Object.assign(row, value); return value; }),
  };
  const manager = { getRepository: () => users };
  Object.assign(users, { manager: { transaction: (work: (tx: unknown) => Promise<unknown>) => work(manager) } });
  const jwt = { verifyAsync: jest.fn(async () => ({ sub: 'u1', email: 'a@b.com', type: 'verify', exp: Math.floor(Date.now() / 1000) + 3600 })) };

  beforeAll(async () => {
    app = await boot([AuthController], [
      AuthService,
      AuthResetEmailLimiter,
      { provide: LoginFailureBudget, useValue: {} },
      PasswordService,
      { provide: JwtService, useValue: jwt },
      { provide: EmailService, useValue: { sendEmail: jest.fn().mockResolvedValue({ status: 'accepted' }) } },
      { provide: AuthSessionsService, useValue: {} },
      { provide: ItemGeocodingService, useValue: {} },
      { provide: getRepositoryToken(User), useValue: users },
      { provide: getRepositoryToken(Role), useValue: {} },
      { provide: getRepositoryToken(UserRole), useValue: {} },
      { provide: getRepositoryToken(Shop), useValue: {} },
      { provide: getRepositoryToken(KycProfile), useValue: {} },
    ]);
  });
  afterAll(async () => app.close());

  it('says activated only for the request that activated the account; verified stays true', async () => {
    const first = await request(app.getHttpServer()).post('/auth/verify').send({ token: 'synthetic-verify-token' });
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ verified: true, activated: true });
    expect(row.status).toBe(UserStatus.ACTIVE);

    const repeat = await request(app.getHttpServer()).post('/auth/verify').send({ token: 'synthetic-verify-token' });
    expect(repeat.status).toBe(200);
    expect(repeat.body.data).toEqual({ verified: true, activated: false });
  });
});
