import type { Repository } from 'typeorm';

import { Claim, ClaimStatus } from '../claims/claim.entity';
import type { NotificationsService } from '../notifications/notifications.service';
import type { QrImageService } from '../qr/qr-image.service';
import type { UserReview } from '../reviews/user-review.entity';
import type { Shop } from '../shops/shop.entity';
import type { KycProfile } from '../users/kyc-profile.entity';
import { User, UserStatus } from '../users/user.entity';

import type { Co2EstimationService } from './co2-estimation.service';
import type { ItemGeocodingService } from './item-geocoding.service';
import { Item, ItemCondition, ItemPickupOption, ItemStatus } from './item.entity';
import { ItemsService } from './items.service';

// SEC-TC-REL-08: a donor's listing must show every claim, not one arbitrary survivor.
const donor = Object.assign(new User(), { id: 'donor-id', status: UserStatus.ACTIVE });

function listedItem(id: string) {
  return Object.assign(new Item(), {
    id, donor, title: `Item ${id}`, status: ItemStatus.ACTIVE, condition: ItemCondition.GOOD, category: 'home',
    pickupOption: ItemPickupOption.EXCHANGE, images: [], createdAt: new Date('2026-11-01T00:00:00Z'),
  });
}

const lamp = listedItem('lamp');
const chair = listedItem('chair');
const empty = listedItem('empty');

function claim(id: string, item: Item, status: ClaimStatus, createdAt: string) {
  return Object.assign(new Claim(), {
    id, item, status, createdAt: new Date(createdAt),
    approvedAt: status === ClaimStatus.APPROVED ? new Date('2026-11-06T00:00:00Z') : null,
    completedAt: status === ClaimStatus.COMPLETE ? new Date('2026-11-07T00:00:00Z') : null,
    collector: Object.assign(new User(), {
      id: `${id}-collector`, firstName: 'Col', lastName: id, email: `${id}@private.test`, phone: '+447700900123',
      profileImageUrl: null, status: UserStatus.ACTIVE,
    }),
  });
}

// Rows in the order the database happened to return them, two items interleaved.
const rows = [
  claim('cancelled', lamp, ClaimStatus.CANCELLED, '2026-11-01T00:00:00Z'),
  claim('newer-pending', lamp, ClaimStatus.PENDING_APPROVAL, '2026-11-05T00:00:00Z'),
  claim('chair-pending', chair, ClaimStatus.PENDING_APPROVAL, '2026-11-02T00:00:00Z'),
  claim('rejected', lamp, ClaimStatus.REJECTED, '2026-11-02T00:00:00Z'),
  claim('approved', lamp, ClaimStatus.APPROVED, '2026-11-04T00:00:00Z'),
  claim('older-pending', lamp, ClaimStatus.PENDING_APPROVAL, '2026-11-03T00:00:00Z'),
  claim('done', lamp, ClaimStatus.COMPLETE, '2026-11-01T12:00:00Z'),
];

describe('Donor listed items expose every claim (SEC-TC-REL-08)', () => {
  const builder = {
    leftJoinAndSelect: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), take: jest.fn().mockReturnThis(),
    getManyAndCount: jest.fn(),
  };
  const claims = { find: jest.fn() };
  let service: ItemsService;
  // Pin the handoff flag off: the legacy single-claim choice applies only while it is off.
  const previousFlag = process.env.HANDOFF_V2_ENABLED;
  afterAll(() => {
    if (previousFlag === undefined) delete process.env.HANDOFF_V2_ENABLED; else process.env.HANDOFF_V2_ENABLED = previousFlag;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.HANDOFF_V2_ENABLED;
    builder.getManyAndCount.mockResolvedValue([[lamp, chair, empty], 3]);
    claims.find.mockResolvedValue(rows);
    service = new ItemsService(
      { createQueryBuilder: jest.fn(() => builder) } as unknown as Repository<Item>, claims as unknown as Repository<Claim>,
      {} as Repository<User>, {} as Repository<KycProfile>, {} as Repository<UserReview>,
      { find: jest.fn(async () => []) } as unknown as Repository<Shop>,
      {} as ItemGeocodingService, {} as QrImageService, {} as Co2EstimationService, {} as NotificationsService,
    );
  });

  async function listed() {
    const result = await service.getUserListedItems(donor.id, {});
    return Object.fromEntries(result.items.map((item) => [item.id, item as typeof item & { claims?: unknown }]));
  }

  it('returns every claim per item: approved, then pending oldest first, then completed and the rest', async () => {
    const items = await listed();
    const ids = (value: unknown) => (value as Array<{ id: string }>).map((entry) => entry.id);

    expect(ids(items.lamp.claims)).toEqual(['approved', 'older-pending', 'newer-pending', 'done', 'rejected', 'cancelled']);
    expect(ids(items.chair.claims)).toEqual(['chair-pending']);
    expect(items.empty.claims).toEqual([]);
  });

  it('keeps the single claim field exactly as before (last row per item)', async () => {
    const items = await listed();

    expect(items.lamp.claim).toEqual({
      id: 'done', status: ClaimStatus.COMPLETE, approved_at: null, completed_at: '2026-11-07T00:00:00.000Z',
      // R3A-05: how the item was handed over; null while the handoff flag is off.
      handoff_method: null,
      collector: { id: 'done-collector', name: 'Col', profile_image: null },
    });
    expect(items.chair.claim?.id).toBe('chair-pending');
    expect(items.empty.claim).toBeNull();
  });

  it('exposes only the fields the single claim already does, with no extra collector PII', async () => {
    const items = await listed();
    const entries = items.lamp.claims as Array<Record<string, unknown>>;

    expect(entries.find((entry) => entry.id === 'done')).toEqual(items.lamp.claim);
    for (const entry of entries) {
      expect(Object.keys(entry).sort()).toEqual(['approved_at', 'collector', 'completed_at', 'handoff_method', 'id', 'status']);
      expect(Object.keys(entry.collector as object).sort()).toEqual(['id', 'name', 'profile_image']);
    }
    const json = JSON.stringify(Object.values(items));
    expect(json).not.toContain('private.test');
    expect(json).not.toContain('+447700900123');
  });

  it.each([undefined, 'false'])('keeps the legacy choice with the handoff flag %s', async (flag) => {
    if (flag === undefined) delete process.env.HANDOFF_V2_ENABLED; else process.env.HANDOFF_V2_ENABLED = flag;
    expect((await listed()).lamp.claim?.id).toBe('done');
  });

  it('never derives a collector name from the email when the collector has no name', async () => {
    const unnamed = claim('unnamed', chair, ClaimStatus.PENDING_APPROVAL, '2026-11-08T00:00:00Z');
    Object.assign(unnamed.collector, { firstName: null, lastName: '  ', email: 'secret.local@x.com' });
    claims.find.mockResolvedValue([rows[2], unnamed]);

    const { chair: item } = await listed();
    const names = [item.claim?.collector?.name, ...(item.claims as Array<{ collector: { name: string } }>).map((entry) => entry.collector.name)];

    expect(item.claim?.id).toBe('unnamed');
    expect(names).toEqual(['Community member', 'Col', 'Community member']);
    for (const name of names) {
      expect(name).not.toContain('secret');
      expect(name).not.toContain('@');
    }
    const json = JSON.stringify(item);
    expect(json).not.toMatch(/"(email|phone)"/);
    expect(json).not.toContain('x.com');
  });
});
