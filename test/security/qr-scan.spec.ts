import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';

import { JwtAuthGuard } from '../../src/common/guards/jwt-auth.guard';
import { Claim, ClaimStatus } from '../../src/modules/claims/claim.entity';
import { ClaimsService } from '../../src/modules/claims/claims.service';
import { Item } from '../../src/modules/items/item.entity';
import { NearbyItemsAlertService } from '../../src/modules/notifications/nearby-items-alert.service';
import { QrController } from '../../src/modules/qr/qr.controller';
import { QrService } from '../../src/modules/qr/qr.service';
import { Shop } from '../../src/modules/shops/shop.entity';
import { User, UserStatus } from '../../src/modules/users/user.entity';

const ITEM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SHOP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ids = { donor: 'd0000000-0000-4000-8000-000000000001', collector: 'c0000000-0000-4000-8000-000000000002', stranger: 'e0000000-0000-4000-8000-000000000003', partner: 'f0000000-0000-4000-8000-000000000004' };

describe('POST /qr/scan checks the item, the claim and the caller', () => {
  let app: INestApplication;
  let caller: { sub: string; roles: string[] };
  let item: Partial<Item> | null;
  let claim: Partial<Claim> | null;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [QrController],
      providers: [
        QrService,
        { provide: ClaimsService, useValue: {} },
        { provide: NearbyItemsAlertService, useValue: {} },
        { provide: getRepositoryToken(Item), useValue: { findOne: jest.fn(async ({ where }: any) => (item && where?.id === item.id ? item : null)) } },
        { provide: getRepositoryToken(Claim), useValue: { findOne: jest.fn(async ({ where }: any) => (claim && where?.item?.id === item?.id && where?.status === claim.status ? claim : null)) } },
        { provide: getRepositoryToken(User), useValue: { findOne: jest.fn(async ({ where }: any) => ({ id: where.id, status: UserStatus.ACTIVE })) } },
        { provide: getRepositoryToken(Shop), useValue: { findOne: jest.fn(async ({ where }: any) => (where?.id === SHOP ? { id: SHOP, owner: { id: ids.partner } } : null)) } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: (ctx: any) => { ctx.switchToHttp().getRequest().user = caller; return true; } })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  afterAll(async () => app.close());

  beforeEach(() => {
    caller = { sub: ids.collector, roles: ['collector'] };
    item = { id: ITEM, donor: { id: ids.donor } as User, approvedCollectorId: ids.collector, dropoffLocationId: null };
    claim = { id: 'claim', status: ClaimStatus.APPROVED, collector: { id: ids.collector } as User };
  });

  const scan = (body: Record<string, unknown>) => request(app.getHttpServer()).post('/qr/scan').send({ direction: 'out', ...body });
  const urlPayload = `https://api.trucycle.co.uk/qr/item/${ITEM}/view`;

  it('accepts the approved collector scanning the item QR (URL or bare id)', async () => {
    await scan({ qrPayload: urlPayload }).expect(201);
    await scan({ qrPayload: ITEM }).expect(201);
  });

  it('accepts an item QR whose base URL carries a path prefix', async () => {
    await scan({ qrPayload: `https://api.trucycle.co.uk/api/qr/item/${ITEM}/view` }).expect(201);
    await scan({ qrPayload: `https://api.trucycle.co.uk/qr/item/${ITEM}/view/extra` }).expect(400);
  });

  it('accepts the donor', async () => {
    caller = { sub: ids.donor, roles: ['customer'] };
    await scan({ qrPayload: urlPayload }).expect(201);
  });

  it('returns 403 to an ordinary signed-in user who is not party to the claim', async () => {
    caller = { sub: ids.stranger, roles: ['customer'] };
    await scan({ qrPayload: urlPayload }).expect(403);
  });

  it('returns 403 when the item does not exist or has no approved claim', async () => {
    item = null;
    await scan({ qrPayload: urlPayload }).expect(403);
    item = { id: ITEM, donor: { id: ids.donor } as User, approvedCollectorId: ids.collector };
    claim = null;
    await scan({ qrPayload: urlPayload }).expect(403);
  });

  it('returns 400 for a payload that is not a TruCycle item QR', async () => {
    await scan({ qrPayload: 'https://evil.example/anything' }).expect(400);
  });

  it('returns 403 when the scanned item differs from the item being collected', async () => {
    await scan({ qrPayload: urlPayload, itemId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }).expect(403);
  });

  it('on a drop-off, requires the matching shop and only lets its owning partner act as staff', async () => {
    item = { ...item, dropoffLocationId: SHOP };
    await scan({ qrPayload: urlPayload, shopId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }).expect(403);
    caller = { sub: ids.partner, roles: ['partner'] };
    await scan({ qrPayload: urlPayload, shopId: SHOP }).expect(201);
    caller = { sub: ids.stranger, roles: ['partner'] };
    await scan({ qrPayload: urlPayload, shopId: SHOP }).expect(403);
  });
});
