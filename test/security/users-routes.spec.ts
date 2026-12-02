import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { JwtAuthGuard } from '../../src/common/guards/jwt-auth.guard';
import { UsersController } from '../../src/modules/users/users.controller';
import { UsersService } from '../../src/modules/users/users.service';

// Authentication is stubbed as an ordinary signed-in user; routing, pipes and
// controller-level authorisation are real.
const NORMAL_USER = { sub: '11111111-1111-4111-8111-111111111111', roles: ['customer'] };
const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';

describe('Users routes for an ordinary signed-in user', () => {
  let app: INestApplication;
  const users = {
    findAll: jest.fn(),
    create: jest.fn(),
    getVerification: jest.fn().mockResolvedValue({ email_verified: true, identity_verified: false, address_verified: false }),
    updateProfile: jest.fn(),
    updateProfileImage: jest.fn(),
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [{ provide: UsersService, useValue: users }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: (ctx: any) => { ctx.switchToHttp().getRequest().user = NORMAL_USER; return true; } })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });

  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());

  it('GET /users no longer exists (404) and never lists users', async () => {
    await request(app.getHttpServer()).get('/users').expect(404);
    expect(users.findAll).not.toHaveBeenCalled();
  });

  it('POST /users no longer exists (404) and never creates users', async () => {
    await request(app.getHttpServer()).post('/users').send({ email: 'x@example.com' }).expect(404);
    expect(users.create).not.toHaveBeenCalled();
  });

  it("GET /users/:id/verification is 403 for another user's record", async () => {
    await request(app.getHttpServer()).get(`/users/${OTHER_USER_ID}/verification`).expect(403);
    expect(users.getVerification).not.toHaveBeenCalled();
  });

  it('GET /users/:id/verification still works for the caller’s own record', async () => {
    await request(app.getHttpServer()).get(`/users/${NORMAL_USER.sub}/verification`).expect(200);
    expect(users.getVerification).toHaveBeenCalledWith(NORMAL_USER.sub);
  });
});
