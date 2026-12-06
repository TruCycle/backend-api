import { Repository } from 'typeorm';

import { Claim, ClaimStatus } from '../claims/claim.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { QrImageService } from '../qr/qr-image.service';
import { UserReview } from '../reviews/user-review.entity';
import { Shop } from '../shops/shop.entity';
import { KycProfile } from '../users/kyc-profile.entity';
import { User } from '../users/user.entity';

import { Co2EstimationService } from './co2-estimation.service';
import { ItemGeocodingService } from './item-geocoding.service';
import { Item, ItemCondition, ItemPickupOption, ItemStatus } from './item.entity';
import { ItemsService } from './items.service';

// R3A-05: both parties see how the handoff happened (QR code, typed code or manual confirm).
const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const COMPLETED_AT = new Date('2026-12-06T06:26:00Z');

// Read a response field by name so this spec compiles against the old response shape too.
const field = (row: object | null | undefined, key: string): unknown => (row as Record<string, unknown> | null | undefined)?.[key];

function world(method: string | null) {
  const donor = Object.assign(new User(), { id: 'donor', firstName: 'Dee' });
  const collector = Object.assign(new User(), { id: 'collector', firstName: 'QA' });
  const item = Object.assign(new Item(), {
    id: ITEM_ID, title: 'Lamp', status: ItemStatus.COMPLETE, condition: ItemCondition.GOOD, category: 'home', donor,
    pickupOption: ItemPickupOption.EXCHANGE, images: [], createdAt: new Date('2026-12-01T00:00:00Z'), approvedCollectorId: 'collector',
  });
  const claim = Object.assign(new Claim(), {
    id: 'claim', item, collector, status: ClaimStatus.COMPLETE,
    createdAt: new Date('2026-12-02T00:00:00Z'), approvedAt: new Date('2026-12-03T00:00:00Z'), completedAt: COMPLETED_AT,
  });
  const custodySql: string[] = [];
  const query = jest.fn(async (sql: string, params: unknown[]) => {
    if (sql.includes('FROM public.item_custody_event')) {
      custodySql.push(sql);
      const ids = params[0] as string[];
      return method && ids.includes(ITEM_ID) ? [{ item_id: ITEM_ID, collector_id: 'collector', method }] : [];
    }
    return [];
  });
  const builder = {
    leftJoinAndSelect: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), take: jest.fn().mockReturnThis(),
    getManyAndCount: jest.fn(),
  };
  const items = { createQueryBuilder: jest.fn(() => ({ ...builder, getManyAndCount: jest.fn(async () => [[item], 1]) })), query };
  const claims = {
    find: jest.fn(async () => [claim]),
    createQueryBuilder: jest.fn(() => ({ ...builder, getManyAndCount: jest.fn(async () => [[claim], 1]) })),
  };
  const users = { findOne: jest.fn(async () => null) };
  const service = new ItemsService(
    items as unknown as Repository<Item>, claims as unknown as Repository<Claim>, users as unknown as Repository<User>,
    {} as Repository<KycProfile>, {} as Repository<UserReview>, { find: jest.fn(async () => []) } as unknown as Repository<Shop>,
    {} as ItemGeocodingService, {} as QrImageService, {} as Co2EstimationService, {} as NotificationsService,
  );
  return { service, claim, custodySql };
}

describe('Handoff method in the donor and collector views', () => {
  const previous = { flag: process.env.HANDOFF_V2_ENABLED, secret: process.env.HANDOFF_TOKEN_SECRET };
  afterEach(() => {
    if (previous.flag === undefined) delete process.env.HANDOFF_V2_ENABLED; else process.env.HANDOFF_V2_ENABLED = previous.flag;
    if (previous.secret === undefined) delete process.env.HANDOFF_TOKEN_SECRET; else process.env.HANDOFF_TOKEN_SECRET = previous.secret;
  });
  const flagOn = () => {
    process.env.HANDOFF_V2_ENABLED = 'true';
    process.env.HANDOFF_TOKEN_SECRET = 'k'.repeat(48);
  };

  it.each(['manual', 'qr', 'code'])('donor listing returns handoff_method %s and the completion time', async (method) => {
    flagOn();
    const { service } = world(method);

    const result = await service.getUserListedItems('donor', {} as never);

    expect(result.items[0].claim).toMatchObject({
      status: ClaimStatus.COMPLETE, handoff_method: method, completed_at: COMPLETED_AT.toISOString(),
    });
    expect(result.items[0].claims[0]).toMatchObject({ handoff_method: method, completed_at: COMPLETED_AT.toISOString() });
  });

  it.each(['manual', 'qr', 'code'])('collector listing returns claim_handoff_method %s and the completion time', async (method) => {
    flagOn();
    const { service } = world(method);

    const result = await service.getUserCollectedItems('collector', {} as never);

    expect(result.items[0]).toMatchObject({
      claim_status: ClaimStatus.COMPLETE, claim_handoff_method: method, claim_completed_at: COMPLETED_AT.toISOString(),
    });
  });

  it('returns null when no custody row exists for the completed claim', async () => {
    flagOn();
    const { service } = world(null);

    const listed = await service.getUserListedItems('donor', {} as never);
    const collected = await service.getUserCollectedItems('collector', {} as never);

    expect(field(listed.items[0].claim, 'handoff_method')).toBeNull();
    expect(field(collected.items[0], 'claim_handoff_method')).toBeNull();
  });

  it('returns null for a claim that is not complete', async () => {
    flagOn();
    const { service, claim } = world('manual');
    claim.status = ClaimStatus.APPROVED;
    claim.completedAt = null as unknown as Date;

    const listed = await service.getUserListedItems('donor', {} as never);

    expect(field(listed.items[0].claim, 'handoff_method')).toBeNull();
  });

  it('does not read item_custody_event while the handoff flag is off', async () => {
    delete process.env.HANDOFF_V2_ENABLED;
    const { service, custodySql } = world('manual');

    const listed = await service.getUserListedItems('donor', {} as never);
    const collected = await service.getUserCollectedItems('collector', {} as never);

    expect(field(listed.items[0].claim, 'handoff_method')).toBeNull();
    expect(field(collected.items[0], 'claim_handoff_method')).toBeNull();
    expect(custodySql).toHaveLength(0);
  });
});
