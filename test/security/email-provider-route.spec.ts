import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { JwtAuthGuard } from '../../src/common/guards/jwt-auth.guard';
import { EmailService } from '../../src/modules/notifications/email.service';
import { NotificationsController } from '../../src/modules/notifications/notifications.controller';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';

// The guard is stubbed to behave like the real one: no Authorization header is
// 401, otherwise req.user carries current roles (as verifyAccessToken sets them).
const USERS: Record<string, { sub: string; roles: string[] }> = {
  admin: { sub: '11111111-1111-4111-8111-111111111111', roles: ['admin'] },
  customer: { sub: '22222222-2222-4222-8222-222222222222', roles: ['customer'] },
  partner: { sub: '33333333-3333-4333-8333-333333333333', roles: ['partner'] },
};

describe('GET /notifications/email-provider', () => {
  let app: INestApplication;
  const email = { getProviderStatus: jest.fn().mockReturnValue({ activeProvider: 'brevo', fallbackProvider: 'resend' }) };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [NotificationsController],
      providers: [
        { provide: NotificationsService, useValue: {} },
        { provide: EmailService, useValue: email },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          const req = ctx.switchToHttp().getRequest();
          const user = USERS[String(req.headers['authorization'] ?? '').replace(/^Bearer\s+/i, '')];
          if (!user) throw new UnauthorizedException();
          req.user = user;
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());

  it('is 401 for an anonymous caller and reveals nothing', async () => {
    const response = await request(app.getHttpServer()).get('/notifications/email-provider').expect(401);
    expect(JSON.stringify(response.body)).not.toContain('brevo');
    expect(email.getProviderStatus).not.toHaveBeenCalled();
  });

  it.each(['customer', 'partner'])('is 403 for a signed-in %s', async (who) => {
    await request(app.getHttpServer()).get('/notifications/email-provider').set('Authorization', `Bearer ${who}`).expect(403);
    expect(email.getProviderStatus).not.toHaveBeenCalled();
  });

  it('is 200 for an admin', async () => {
    const response = await request(app.getHttpServer()).get('/notifications/email-provider').set('Authorization', 'Bearer admin').expect(200);
    expect(response.body).toEqual({ activeProvider: 'brevo', fallbackProvider: 'resend' });
  });
});
