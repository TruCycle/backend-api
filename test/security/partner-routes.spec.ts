import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { JwtAuthGuard } from '../../src/common/guards/jwt-auth.guard';
import { AuthResetEmailLimiter } from '../../src/modules/auth/auth-rate-limit.guard';
import { LoginFailureBudget } from '../../src/modules/auth/login-failure-budget';
import { AuthController } from '../../src/modules/auth/auth.controller';
import { AuthService } from '../../src/modules/auth/auth.service';

const NORMAL_USER = { sub: '11111111-1111-4111-8111-111111111111', roles: ['customer'] };

describe('Partner self-upgrade for an ordinary signed-in user', () => {
  let app: INestApplication;
  const auth = { upgradeToPartner: jest.fn() };
  const previous = process.env.PARTNER_SELF_SIGNUP_ENABLED;

  beforeAll(async () => {
    delete process.env.PARTNER_SELF_SIGNUP_ENABLED;
    const module = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [{ provide: AuthService, useValue: auth }, { provide: AuthResetEmailLimiter, useValue: {} }, { provide: LoginFailureBudget, useValue: {} }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: (ctx: any) => { ctx.switchToHttp().getRequest().user = NORMAL_USER; return true; } })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    if (previous === undefined) delete process.env.PARTNER_SELF_SIGNUP_ENABLED;
    else process.env.PARTNER_SELF_SIGNUP_ENABLED = previous;
  });

  it('POST /auth/upgrade-to-partner returns 403 and never reaches the upgrade', async () => {
    await request(app.getHttpServer()).post('/auth/upgrade-to-partner')
      .send({ name: 'Corner Shop', address_line: '1 High Street', postcode: 'E1 6AN' }).expect(403);
    expect(auth.upgradeToPartner).not.toHaveBeenCalled();
  });
});
