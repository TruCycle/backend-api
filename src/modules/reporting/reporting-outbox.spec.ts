import { EntityManager, Repository } from 'typeorm';

import { Claim, ClaimStatus } from '../claims/claim.entity';
import { ClaimsService } from '../claims/claims.service';
import { FoundItemClaim } from '../found-items/found-item-claim.entity';
import { FoundItemObservation } from '../found-items/found-item-observation.entity';
import { FoundItemReport } from '../found-items/found-item-report.entity';
import { FoundItem } from '../found-items/found-item.entity';
import { FoundItemsService } from '../found-items/found-items.service';
import { GamificationService } from '../gamification/gamification.service';
import { Co2EstimationService } from '../items/co2-estimation.service';
import { ItemGeocodingService } from '../items/item-geocoding.service';
import { Item, ItemCondition, ItemPickupOption, ItemStatus } from '../items/item.entity';
import { ItemsService } from '../items/items.service';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { NotificationsService } from '../notifications/notifications.service';
import { QrImageService } from '../qr/qr-image.service';
import { ScanType } from '../qr/scan-events.util';
import { UserReview } from '../reviews/user-review.entity';
import { RewardsService } from '../rewards/rewards.service';
import { Shop } from '../shops/shop.entity';
import { KycProfile } from '../users/kyc-profile.entity';
import { Role, RoleCode } from '../users/role.entity';
import { UserRole } from '../users/user-role.entity';
import { User, UserStatus } from '../users/user.entity';

import { isCouncilReportingOutboxEnabled } from './reporting-config';
import {
  isPartnerRouteItem,
  recordReportingEvent,
  resolveActorClass,
  resolveActorClassInTransaction,
  resolveHandoverChannel,
  resolveReportingCategory,
  resolveReportingMaterial,
  sanitizeReportingCode,
  sanitizeReportingUuid,
} from './reporting-outbox';

const ITEM_UUID = '11111111-1111-4111-8111-111111111111';
const SHOP_UUID = '22222222-2222-4222-8222-222222222222';
const DONOR_UUID = '33333333-3333-4333-8333-333333333333';
const COLLECTOR_UUID = '44444444-4444-4444-8444-444444444444';
const CLAIM_UUID = '55555555-5555-4555-8555-555555555555';

const PII_SENTINELS = [
  'donor-private@example.test',
  'PRIVATE_DONOR_FIRST',
  'PRIVATE_DONOR_LAST',
  '42 Secret Street',
  'SW1A 1AA',
  '51.5077',
  '0.068',
];

function assertNoPii(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const sentinel of PII_SENTINELS) {
    expect(serialized).not.toContain(sentinel);
  }
}

function makePartnerUser(id: string): User {
  const role = Object.assign(new Role(), { code: RoleCode.PARTNER });
  const link = Object.assign(new UserRole(), { role });
  return Object.assign(new User(), {
    id,
    email: 'donor-private@example.test',
    firstName: 'PRIVATE_DONOR_FIRST',
    lastName: 'PRIVATE_DONOR_LAST',
    postcode: 'SW1A 1AA',
    status: UserStatus.ACTIVE,
    userRoles: [link],
  });
}

function makeResidentUser(id: string): User {
  const role = Object.assign(new Role(), { code: RoleCode.CUSTOMER });
  const link = Object.assign(new UserRole(), { role });
  return Object.assign(new User(), {
    id,
    email: 'donor-private@example.test',
    firstName: 'PRIVATE_DONOR_FIRST',
    lastName: 'PRIVATE_DONOR_LAST',
    postcode: 'SW1A 1AA',
    status: UserStatus.ACTIVE,
    userRoles: [link],
  });
}

describe('reporting-config and Contract v1 pure helpers', () => {
  it('defaults COUNCIL_REPORTING_OUTBOX_ENABLED to false', () => {
    expect(isCouncilReportingOutboxEnabled({})).toBe(false);
    expect(isCouncilReportingOutboxEnabled({ COUNCIL_REPORTING_OUTBOX_ENABLED: 'false' })).toBe(false);
    expect(isCouncilReportingOutboxEnabled({ COUNCIL_REPORTING_OUTBOX_ENABLED: '1' })).toBe(false);
    expect(isCouncilReportingOutboxEnabled({ COUNCIL_REPORTING_OUTBOX_ENABLED: 'true' })).toBe(true);
  });

  it('sanitizes council/zone identifiers and rejects postcodes or free text', () => {
    expect(sanitizeReportingCode(' E05000001 ')).toBe('e05000001');
    expect(sanitizeReportingCode('newham-west')).toBe('newham-west');
    expect(sanitizeReportingCode('SW1A 1AA')).toBeNull();
    expect(sanitizeReportingCode('42 Secret Street')).toBeNull();
    expect(sanitizeReportingCode('-leading-dash')).toBeNull();
    expect(sanitizeReportingUuid(` ${SHOP_UUID} `)).toBe(SHOP_UUID);
    expect(sanitizeReportingUuid('not-a-uuid')).toBeNull();
  });

  it('maps actor classes, categories, materials, and handover channels', () => {
    expect(resolveActorClass(makeResidentUser(DONOR_UUID))).toBe('resident');
    expect(resolveActorClass(makePartnerUser(DONOR_UUID))).toBe('partner');
    expect(resolveReportingCategory('  Oak   Dining Chair  ')).toBe('Oak Dining Chair');
    expect(resolveReportingMaterial('Dining chair')).toBe('furniture');
    expect(resolveReportingMaterial('chairs')).toBe('furniture');
    expect(resolveReportingMaterial('Toaster / kettle')).toBe('electricals');
    expect(resolveReportingMaterial('appliances')).toBe('electricals');
    expect(resolveReportingMaterial('Cotton coat')).toBe('textiles');
    expect(resolveReportingMaterial('textiles')).toBe('textiles');
    expect(resolveReportingMaterial('bikes')).toBe('metal');
    expect(resolveReportingMaterial('Miscellaneous item')).toBe('other');
    expect(resolveReportingMaterial('   ')).toBeNull();

    expect(isPartnerRouteItem({ pickupOption: ItemPickupOption.EXCHANGE, dropoffLocationId: null })).toEqual({
      partnerRoute: false,
      partnerOrgId: null,
    });
    expect(isPartnerRouteItem({ pickupOption: ItemPickupOption.DONATE, dropoffLocationId: SHOP_UUID })).toEqual({
      partnerRoute: true,
      partnerOrgId: SHOP_UUID,
    });

    expect(resolveHandoverChannel({ pickupOption: ItemPickupOption.RECYCLE, dropoffLocationId: SHOP_UUID }, 'resident')).toEqual({
      channel: 'recycling_point',
      partnerRoute: true,
      partnerOrgId: SHOP_UUID,
    });
    expect(resolveHandoverChannel({ pickupOption: ItemPickupOption.EXCHANGE, dropoffLocationId: null }, 'resident')).toEqual({
      channel: 'p2p',
      partnerRoute: false,
      partnerOrgId: null,
    });
  });

  it('resolveActorClassInTransaction skips DB lookup when flag is off or roles are already loaded, and queries roles when absent', async () => {
    const query = jest.fn(async () => [{ code: RoleCode.PARTNER }]);
    const runner = { query: query as unknown as EntityManager['query'] };

    await expect(resolveActorClassInTransaction(runner, { id: DONOR_UUID } as User, {})).resolves.toBe('resident');
    expect(query).not.toHaveBeenCalled();

    await expect(
      resolveActorClassInTransaction(runner, makeResidentUser(DONOR_UUID), { COUNCIL_REPORTING_OUTBOX_ENABLED: 'true' }),
    ).resolves.toBe('resident');
    expect(query).not.toHaveBeenCalled();

    await expect(
      resolveActorClassInTransaction(runner, { id: DONOR_UUID } as User, { COUNCIL_REPORTING_OUTBOX_ENABLED: 'true' }),
    ).resolves.toBe('partner');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('recordReportingEvent is a no-op when flag is off and enforces invariants when on', async () => {
    const calls: Array<[string, unknown[]]> = [];
    const query = jest.fn(async (sql: string, params: unknown[] = []): Promise<any> => {
      calls.push([sql, params]);
      return [];
    });
    const runner = { query: query as unknown as EntityManager['query'] };
    await expect(
      recordReportingEvent(
        runner,
        {
          type: 'item.listed',
          occurredAt: new Date('2026-12-10T10:00:00Z'),
          councilId: null,
          zoneCode: null,
          itemId: ITEM_UUID,
          actorClass: 'resident',
        },
        {},
      ),
    ).resolves.toBe(false);
    expect(query).not.toHaveBeenCalled();

    await expect(
      recordReportingEvent(
        runner,
        {
          type: 'handover.recorded',
          occurredAt: new Date('2026-12-10T10:00:00Z'),
          councilId: null,
          zoneCode: null,
          itemId: ITEM_UUID,
          actorClass: 'resident',
        },
        { COUNCIL_REPORTING_OUTBOX_ENABLED: 'true' },
      ),
    ).rejects.toThrow('requires a channel');

    await expect(
      recordReportingEvent(
        runner,
        {
          type: 'item.listed',
          occurredAt: new Date('2026-12-10T10:00:00Z'),
          councilId: null,
          zoneCode: null,
          itemId: null,
          actorClass: 'resident',
        },
        { COUNCIL_REPORTING_OUTBOX_ENABLED: 'true' },
      ),
    ).rejects.toThrow('requires a valid item_id');

    await expect(
      recordReportingEvent(
        runner,
        {
          type: 'flytipping.reported',
          occurredAt: new Date('2026-12-10T10:00:00Z'),
          councilId: 'lambeth',
          zoneCode: 'e05000415',
          itemId: ITEM_UUID,
          actorClass: 'resident',
          material: 'furniture',
          category: 'Sofa',
        },
        { COUNCIL_REPORTING_OUTBOX_ENABLED: 'true' },
      ),
    ).resolves.toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    const params = calls[0]?.[1] ?? [];
    expect(params[1]).toBe('flytipping.reported');
    expect(params[3]).toBe('lambeth');
    expect(params[4]).toBe('e05000415');
    expect(params[5]).toBeNull();
  });
});

describe('Council reporting outbox transactional integration (offline mocks)', () => {
  const originalFlag = process.env.COUNCIL_REPORTING_OUTBOX_ENABLED;

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env.COUNCIL_REPORTING_OUTBOX_ENABLED;
    } else {
      process.env.COUNCIL_REPORTING_OUTBOX_ENABLED = originalFlag;
    }
  });

  function makeItemsHarness(options: { failOutboxInsert?: boolean; omitQueryBuilderRoles?: boolean } = {}) {
    const donor = makePartnerUser(DONOR_UUID);
    const qbDonor = options.omitQueryBuilderRoles ? (Object.assign(new User(), donor, { userRoles: undefined }) as User) : donor;
    const savedItem = Object.assign(new Item(), {
      id: ITEM_UUID,
      donor: qbDonor,
      title: 'Wooden chair',
      category: 'furniture',
      condition: ItemCondition.GOOD,
      pickupOption: ItemPickupOption.DONATE,
      status: ItemStatus.PENDING_DROPOFF,
      dropoffLocationId: SHOP_UUID,
      addressLine: '42 Secret Street',
      postcode: 'SW1A 1AA',
      latitude: 51.5077,
      longitude: 0.068,
      createdAt: new Date('2026-12-10T10:00:00Z'),
    });
    const outboxInserts: unknown[][] = [];
    const roleQueries: unknown[][] = [];
    const committed = { value: false };
    const rolledBack = { value: false };

    const itemQueryBuilder = {
      setLock: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn(async () => savedItem),
    };
    const txItemRepo = {
      create: jest.fn((value: Partial<Item>) => Object.assign(new Item(), value, { id: ITEM_UUID, createdAt: savedItem.createdAt })),
      save: jest.fn(async (entity: Item) => entity),
      remove: jest.fn(async (entity: Item) => entity),
      createQueryBuilder: jest.fn(() => itemQueryBuilder),
    };
    const manager = {
      getRepository: jest.fn(() => txItemRepo),
      query: jest.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes('FROM public.user_role')) {
          roleQueries.push(params);
          return [{ code: RoleCode.PARTNER }];
        }
        if (sql.includes('INSERT INTO reporting_in.council_event_outbox')) {
          if (options.failOutboxInsert) {
            throw new Error('Synthetic outbox insert failure');
          }
          outboxInserts.push(params);
          return [];
        }
        throw new Error(`Unexpected query: ${sql}`);
      }),
    } as unknown as EntityManager;

    const itemsRepo = {
      update: jest.fn(async () => ({ affected: 1 })),
      manager: {
        transaction: jest.fn(async (run: (em: EntityManager) => Promise<unknown>) => {
          try {
            const res = await run(manager);
            committed.value = true;
            return res;
          } catch (error) {
            rolledBack.value = true;
            throw error;
          }
        }),
      },
    };
    const usersRepo = {
      findOne: jest.fn(async () => donor),
      createQueryBuilder: jest.fn(() => ({
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn(async () => []),
      })),
    };
    const service = new ItemsService(
      itemsRepo as unknown as Repository<Item>,
      { find: jest.fn(), findOne: jest.fn() } as unknown as Repository<Claim>,
      usersRepo as unknown as Repository<User>,
      { findOne: jest.fn() } as unknown as Repository<KycProfile>,
      { createQueryBuilder: jest.fn() } as unknown as Repository<UserReview>,
      { findOne: jest.fn() } as unknown as Repository<Shop>,
      { forwardGeocode: jest.fn(async () => ({ latitude: 51.5077, longitude: 0.068 })) } as unknown as ItemGeocodingService,
      { generateAndUploadItemQrPng: jest.fn(async () => 'https://cdn.example.test/qr.png') } as unknown as QrImageService,
      { estimateSavedCo2Kg: jest.fn(async () => 4.2) } as unknown as Co2EstimationService,
      { notifyDropIn: jest.fn(), notifyNearbyItem: jest.fn() } as unknown as NotificationsService,
    );

    return { service, outboxInserts, roleQueries, committed, rolledBack };
  }

  function makeClaimsHarness(
    options: { failOutboxInsert?: boolean; initialStatus?: ClaimStatus; partnerDonorWithoutEagerRoles?: boolean } = {},
  ) {
    const baseDonor = options.partnerDonorWithoutEagerRoles ? makePartnerUser(DONOR_UUID) : makeResidentUser(DONOR_UUID);
    const donor = options.partnerDonorWithoutEagerRoles
      ? (Object.assign(new User(), baseDonor, { userRoles: undefined }) as User)
      : baseDonor;
    const collector = makeResidentUser(COLLECTOR_UUID);
    const item = Object.assign(new Item(), {
      id: ITEM_UUID,
      title: 'Desk lamp',
      category: 'electricals',
      pickupOption: ItemPickupOption.EXCHANGE,
      dropoffLocationId: null,
      status: ItemStatus.ACTIVE,
      approvedCollectorId: options.initialStatus === ClaimStatus.APPROVED || options.initialStatus === ClaimStatus.COMPLETE ? COLLECTOR_UUID : null,
      donor,
    });
    const claim = Object.assign(new Claim(), {
      id: CLAIM_UUID,
      item,
      collector,
      status: options.initialStatus ?? ClaimStatus.PENDING_APPROVAL,
      completedAt: options.initialStatus === ClaimStatus.COMPLETE ? new Date('2026-12-10T09:00:00Z') : null,
    });
    const outboxInserts: unknown[][] = [];
    const roleQueries: unknown[][] = [];
    const committed = { value: false };
    const rolledBack = { value: false };

    const claimQb = {
      setLock: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      setParameters: jest.fn().mockReturnThis(),
      getOne: jest.fn(async () => claim),
    };
    const itemQb = {
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn(async () => item),
    };
    const txClaimRepo = {
      createQueryBuilder: jest.fn(() => claimQb),
      findOne: jest.fn(async () => null),
      save: jest.fn(async (row: Claim) => row),
    };
    const txItemRepo = {
      createQueryBuilder: jest.fn(() => itemQb),
      update: jest.fn(async (_id: string, patch: Partial<Item>) => Object.assign(item, patch)),
    };
    const manager = {
      getRepository: jest.fn((entity: typeof Claim | typeof Item) => (entity === Claim ? txClaimRepo : txItemRepo)),
      query: jest.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes('FROM public.user_role')) {
          roleQueries.push(params);
          return options.partnerDonorWithoutEagerRoles ? [{ code: RoleCode.PARTNER }] : [];
        }
        if (sql.startsWith('INSERT INTO item_scan_event')) return [];
        if (sql.startsWith('SELECT scan_type, shop_id, scanned_at FROM item_scan_event')) {
          return [{ scan_type: ScanType.CLAIM_OUT, shop_id: null, scanned_at: new Date('2026-12-10T10:00:00Z') }];
        }
        if (sql.includes('INSERT INTO reporting_in.council_event_outbox')) {
          if (options.failOutboxInsert) {
            throw new Error('Synthetic outbox insert failure');
          }
          outboxInserts.push(params);
          return [];
        }
        throw new Error(`Unexpected query: ${sql}`);
      }),
    } as unknown as EntityManager;

    const claimsRepo = {
      manager: {
        transaction: jest.fn(async (run: (em: EntityManager) => Promise<unknown>) => {
          try {
            const res = await run(manager);
            committed.value = true;
            return res;
          } catch (error) {
            rolledBack.value = true;
            throw error;
          }
        }),
      },
    };
    const usersRepo = {
      findOne: jest.fn(async ({ where }: { where: { id: string } }) =>
        where.id === collector.id ? collector : donor,
      ),
    };
    const service = new ClaimsService(
      claimsRepo as unknown as Repository<Claim>,
      {} as unknown as Repository<Item>,
      usersRepo as unknown as Repository<User>,
      { findOne: jest.fn() } as unknown as Repository<Shop>,
      { notifyItemClaimApproved: jest.fn(), notifyItemCollected: jest.fn(), notifyItemCollectionDonor: jest.fn() } as unknown as NotificationsService,
      { awardOnClaimComplete: jest.fn() } as unknown as RewardsService,
      { recordExchangeCompleted: jest.fn() } as unknown as GamificationService,
    );

    return { service, donor, collector, outboxInserts, roleQueries, committed, rolledBack };
  }

  function makeFoundItemsHarness(options: { failOutboxInsert?: boolean } = {}) {
    const poster = makeResidentUser(DONOR_UUID);
    const outboxInserts: unknown[][] = [];
    const committed = { value: false };
    const rolledBack = { value: false };

    const txFoundRepo = {
      create: jest.fn((value: Partial<FoundItem>) =>
        Object.assign(new FoundItem(), value, { id: ITEM_UUID, postedAt: new Date('2026-12-10T10:00:00Z') }),
      ),
      save: jest.fn(async (entity: FoundItem) => entity),
    };
    const manager = {
      getRepository: jest.fn(() => txFoundRepo),
      query: jest.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes('INSERT INTO reporting_in.council_event_outbox')) {
          if (options.failOutboxInsert) {
            throw new Error('Synthetic outbox insert failure');
          }
          outboxInserts.push(params);
          return [];
        }
        throw new Error(`Unexpected query: ${sql}`);
      }),
    } as unknown as EntityManager;

    const foundRepo = {
      manager: {
        transaction: jest.fn(async (run: (em: EntityManager) => Promise<unknown>) => {
          try {
            const res = await run(manager);
            committed.value = true;
            return res;
          } catch (error) {
            rolledBack.value = true;
            throw error;
          }
        }),
      },
    };

    const service = new FoundItemsService(
      foundRepo as unknown as Repository<FoundItem>,
      {} as unknown as Repository<FoundItemClaim>,
      {} as unknown as Repository<FoundItemReport>,
      { findOne: jest.fn(async () => poster) } as unknown as Repository<User>,
      { reverseGeocode: jest.fn(async () => ({ postcode: 'SW1A 1AA', addressLine: '42 Secret Street', neighborhood: 'Westminster' })) } as unknown as ItemGeocodingService,
      {} as unknown as NotificationsService,
      { broadcastRescue: jest.fn() } as unknown as NotificationsGateway,
      { recordFoundItemPosted: jest.fn() } as unknown as GamificationService,
      { find: jest.fn(async () => []) } as unknown as Repository<FoundItemObservation>,
    );

    return { service, outboxInserts, committed, rolledBack };
  }

  it('writes nothing to the outbox when COUNCIL_REPORTING_OUTBOX_ENABLED is off', async () => {
    delete process.env.COUNCIL_REPORTING_OUTBOX_ENABLED;

    const items = makeItemsHarness();
    await items.service.createItem(DONOR_UUID, {
      title: 'Wooden chair',
      category: 'furniture',
      condition: ItemCondition.GOOD,
      pickupOption: ItemPickupOption.DONATE,
      dropoffLocationId: SHOP_UUID,
      addressLine: '42 Secret Street',
      postcode: 'SW1A 1AA',
    } as any);
    await items.service.deleteItem(DONOR_UUID, ITEM_UUID);
    expect(items.outboxInserts).toHaveLength(0);

    const claims = makeClaimsHarness();
    await claims.service.approveClaim({ sub: DONOR_UUID, roles: [] }, CLAIM_UUID);
    await claims.service.completeClaimOutManual({ sub: COLLECTOR_UUID, roles: [] }, ITEM_UUID);
    expect(claims.outboxInserts).toHaveLength(0);

    const found = makeFoundItemsHarness();
    await found.service.create(DONOR_UUID, {
      title: 'Fly-tipped sofa',
      description: 'Blocked alley',
      category: 'furniture',
      images: [],
      isFlyTipped: true,
      location: { latitude: 51.5077, longitude: 0.068, postcode: 'SW1A 1AA', address: '42 Secret Street' },
    });
    expect(found.outboxInserts).toHaveLength(0);
  });

  it('writes item.listed and item.withdrawn with zero PII when flag is on, and rolls back on failure', async () => {
    process.env.COUNCIL_REPORTING_OUTBOX_ENABLED = 'true';

    const ok = makeItemsHarness();
    await ok.service.createItem(DONOR_UUID, {
      title: 'Wooden chair',
      category: 'furniture',
      condition: ItemCondition.GOOD,
      pickupOption: ItemPickupOption.DONATE,
      dropoffLocationId: SHOP_UUID,
      addressLine: '42 Secret Street',
      postcode: 'SW1A 1AA',
    } as any);
    await ok.service.deleteItem(DONOR_UUID, ITEM_UUID);

    expect(ok.outboxInserts).toHaveLength(2);
    expect(ok.outboxInserts[0].slice(1)).toEqual([
      'item.listed',
      '2026-12-10T10:00:00.000Z',
      null,
      null,
      ITEM_UUID,
      'partner',
      SHOP_UUID,
      null,
      true,
      'furniture',
      'furniture',
    ]);
    expect(ok.outboxInserts[1][1]).toBe('item.withdrawn');
    expect(ok.outboxInserts[1][5]).toBe(ITEM_UUID);
    assertNoPii(ok.outboxInserts);

    const failing = makeItemsHarness({ failOutboxInsert: true });
    await expect(
      failing.service.createItem(DONOR_UUID, {
        title: 'Wooden chair',
        category: 'furniture',
        condition: ItemCondition.GOOD,
        pickupOption: ItemPickupOption.DONATE,
        dropoffLocationId: SHOP_UUID,
        addressLine: '42 Secret Street',
        postcode: 'SW1A 1AA',
      } as any),
    ).rejects.toThrow('Synthetic outbox insert failure');
    expect(failing.rolledBack.value).toBe(true);
    expect(failing.committed.value).toBe(false);
  });

  it('writes item.matched and handover.recorded atomically and skips idempotent completion replays', async () => {
    process.env.COUNCIL_REPORTING_OUTBOX_ENABLED = 'true';

    const ok = makeClaimsHarness();
    await ok.service.approveClaim({ sub: DONOR_UUID, roles: [] }, CLAIM_UUID);
    await ok.service.completeClaimOutManual({ sub: COLLECTOR_UUID, roles: [] }, ITEM_UUID);

    expect(ok.outboxInserts).toHaveLength(2);
    expect(ok.outboxInserts[0][1]).toBe('item.matched');
    expect(ok.outboxInserts[0][5]).toBe(ITEM_UUID);
    expect(ok.outboxInserts[1][1]).toBe('handover.recorded');
    expect(ok.outboxInserts[1][8]).toBe('p2p');
    expect(ok.outboxInserts[1][9]).toBe(false);
    assertNoPii(ok.outboxInserts);

    const replay = makeClaimsHarness({ initialStatus: ClaimStatus.COMPLETE });
    const replayRes = await replay.service.completeClaimOutManual({ sub: COLLECTOR_UUID, roles: [] }, ITEM_UUID);
    expect(replayRes.scan_result).toBe('already_completed');
    expect(replay.outboxInserts).toHaveLength(0);

    const failing = makeClaimsHarness({ initialStatus: ClaimStatus.APPROVED, failOutboxInsert: true });
    await expect(
      failing.service.completeClaimOutManual({ sub: COLLECTOR_UUID, roles: [] }, ITEM_UUID),
    ).rejects.toThrow('Synthetic outbox insert failure');
    expect(failing.rolledBack.value).toBe(true);
    expect(failing.committed.value).toBe(false);
  });

  it('preserves partner actor_class across deleteItem, approveClaim, and completion when QueryBuilder omits eager roles, and ignores unbound shop_id on exchanges', async () => {
    process.env.COUNCIL_REPORTING_OUTBOX_ENABLED = 'true';

    const items = makeItemsHarness({ omitQueryBuilderRoles: true });
    await items.service.deleteItem(DONOR_UUID, ITEM_UUID);
    expect(items.roleQueries).toEqual([[DONOR_UUID]]);
    expect(items.outboxInserts[0][1]).toBe('item.withdrawn');
    expect(items.outboxInserts[0][6]).toBe('partner');

    const claims = makeClaimsHarness({ partnerDonorWithoutEagerRoles: true });
    await claims.service.approveClaim({ sub: DONOR_UUID, roles: [] }, CLAIM_UUID);
    await claims.service.completeClaimOutManual({ sub: COLLECTOR_UUID, roles: [] }, ITEM_UUID, SHOP_UUID);
    expect(claims.roleQueries).toEqual([[DONOR_UUID], [DONOR_UUID]]);
    expect(claims.outboxInserts[0][1]).toBe('item.matched');
    expect(claims.outboxInserts[0][6]).toBe('partner');
    expect(claims.outboxInserts[1][1]).toBe('handover.recorded');
    expect(claims.outboxInserts[1][6]).toBe('partner');
    expect(claims.outboxInserts[1][7]).toBeNull();
    expect(claims.outboxInserts[1][8]).toBe('p2p');
    expect(claims.outboxInserts[1][9]).toBe(false);
  });

  it('writes flytipping.reported with item_id=null only when isFlyTipped is true, and rolls back on failure', async () => {
    process.env.COUNCIL_REPORTING_OUTBOX_ENABLED = 'true';

    const ok = makeFoundItemsHarness();
    await ok.service.create(DONOR_UUID, {
      title: 'Dumped sofa',
      description: 'In alleyway',
      category: 'furniture',
      images: [],
      isFlyTipped: false,
      location: { latitude: 51.5077, longitude: 0.068, postcode: 'SW1A 1AA', address: '42 Secret Street' },
    });
    expect(ok.outboxInserts).toHaveLength(0);

    await ok.service.create(DONOR_UUID, {
      title: 'Dumped sofa',
      description: 'In alleyway',
      category: 'furniture',
      images: [],
      isFlyTipped: true,
      location: { latitude: 51.5077, longitude: 0.068, postcode: 'SW1A 1AA', address: '42 Secret Street' },
    });
    expect(ok.outboxInserts).toHaveLength(1);
    expect(ok.outboxInserts[0].slice(1)).toEqual([
      'flytipping.reported',
      '2026-12-10T10:00:00.000Z',
      null,
      null,
      null,
      'resident',
      null,
      null,
      null,
      'furniture',
      'furniture',
    ]);
    assertNoPii(ok.outboxInserts);

    const failing = makeFoundItemsHarness({ failOutboxInsert: true });
    await expect(
      failing.service.create(DONOR_UUID, {
        title: 'Dumped sofa',
        description: 'In alleyway',
        category: 'furniture',
        images: [],
        isFlyTipped: true,
        location: { latitude: 51.5077, longitude: 0.068, postcode: 'SW1A 1AA', address: '42 Secret Street' },
      }),
    ).rejects.toThrow('Synthetic outbox insert failure');
    expect(failing.rolledBack.value).toBe(true);
    expect(failing.committed.value).toBe(false);
  });
});
