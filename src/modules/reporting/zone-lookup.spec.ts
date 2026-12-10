import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

import {
  parseBoundaryGeoJson,
  resolveReportingZone,
  resolveZoneFromIndex,
  setReportingBoundaryIndexForTests,
} from './zone-lookup';

const ITEM_UUID = '11111111-1111-4111-8111-111111111111';
const SHOP_UUID = '22222222-2222-4222-8222-222222222222';
const DONOR_UUID = '33333333-3333-4333-8333-333333333333';
const COLLECTOR_UUID = '44444444-4444-4444-8444-444444444444';
const CLAIM_UUID = '55555555-5555-4555-8555-555555555555';

const SYNTHETIC_BOUNDARIES = {
  type: 'FeatureCollection',
  boundary_version: '2026-q4-v1',
  council_id: 'pilot-council-a',
  features: [
    {
      type: 'Feature',
      properties: { zone_code: 'ward-north' },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [-0.1, 51.5],
            [0.0, 51.5],
            [0.0, 51.6],
            [-0.1, 51.6],
            [-0.1, 51.5],
          ],
          [
            [-0.06, 51.54],
            [-0.04, 51.54],
            [-0.04, 51.56],
            [-0.06, 51.56],
            [-0.06, 51.54],
          ],
        ],
      },
    },
    {
      type: 'Feature',
      properties: { council_id: 'pilot-council-b', zone_code: 'ward-east' },
      geometry: {
        type: 'MultiPolygon',
        coordinates: [
          [
            [
              [0.1, 51.5],
              [0.2, 51.5],
              [0.2, 51.6],
              [0.1, 51.6],
              [0.1, 51.5],
            ],
          ],
          [
            [
              [0.25, 51.5],
              [0.35, 51.5],
              [0.35, 51.6],
              [0.25, 51.6],
              [0.25, 51.5],
            ],
          ],
        ],
      },
    },
    {
      type: 'Feature',
      properties: { council_id: 'pilot-council-a', zone_code: 'SW1A 1AA' },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [0.4, 51.5],
            [0.5, 51.5],
            [0.5, 51.6],
            [0.4, 51.6],
            [0.4, 51.5],
          ],
        ],
      },
    },
    {
      type: 'Feature',
      properties: { council_id: 'pilot-council-a', zone_code: 'unknown' },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [0.6, 51.5],
            [0.7, 51.5],
            [0.7, 51.6],
            [0.6, 51.6],
            [0.6, 51.5],
          ],
        ],
      },
    },
  ],
};

describe('zone-lookup GeoJSON boundary parser and point-in-polygon resolver', () => {
  afterEach(() => {
    setReportingBoundaryIndexForTests(undefined);
  });

  it('parses Polygon and MultiPolygon features and discards invalid zone codes or unknown', () => {
    const index = parseBoundaryGeoJson(SYNTHETIC_BOUNDARIES);
    expect(index.boundaryVersion).toBe('2026-q4-v1');
    expect(index.wards).toHaveLength(2);
    expect(index.wards.map((ward) => [ward.councilId, ward.zoneCode])).toEqual([
      ['pilot-council-a', 'ward-north'],
      ['pilot-council-b', 'ward-east'],
    ]);
  });

  it('matches interior, edge, and MultiPolygon points, excludes holes, and fails closed on outside or bad coordinates', () => {
    const index = parseBoundaryGeoJson(SYNTHETIC_BOUNDARIES);

    // Interior of ward-north
    expect(resolveZoneFromIndex(51.52, -0.05, index)).toEqual({
      councilId: 'pilot-council-a',
      zoneCode: 'ward-north',
    });
    // Edge of ward-north
    expect(resolveZoneFromIndex(51.5, -0.05, index)).toEqual({
      councilId: 'pilot-council-a',
      zoneCode: 'ward-north',
    });
    // Inside interior hole of ward-north -> excluded
    expect(resolveZoneFromIndex(51.55, -0.05, index)).toEqual({
      councilId: null,
      zoneCode: null,
    });
    // Second polygon of MultiPolygon ward-east
    expect(resolveZoneFromIndex(51.55, 0.3, index)).toEqual({
      councilId: 'pilot-council-b',
      zoneCode: 'ward-east',
    });
    // Outside all wards / null / invalid ranges
    expect(resolveZoneFromIndex(52.0, 0.0, index)).toEqual({ councilId: null, zoneCode: null });
    expect(resolveZoneFromIndex(null, -0.05, index)).toEqual({ councilId: null, zoneCode: null });
    expect(resolveZoneFromIndex(95, 0.0, index)).toEqual({ councilId: null, zoneCode: null });
    expect(resolveZoneFromIndex(51.52, 181, index)).toEqual({ councilId: null, zoneCode: null });
  });

  it('loads valid boundary JSON from COUNCIL_WARD_BOUNDARIES_PATH only when flag is on, and fails closed on missing files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'trucycle-zone-'));
    const boundaryFile = join(dir, 'wards.geojson');
    writeFileSync(boundaryFile, JSON.stringify(SYNTHETIC_BOUNDARIES), 'utf8');

    try {
      expect(resolveReportingZone(51.52, -0.05, { COUNCIL_WARD_BOUNDARIES_PATH: boundaryFile })).toEqual({
        councilId: null,
        zoneCode: null,
      });

      expect(
        resolveReportingZone(51.52, -0.05, {
          COUNCIL_REPORTING_OUTBOX_ENABLED: 'true',
          COUNCIL_WARD_BOUNDARIES_PATH: boundaryFile,
        }),
      ).toEqual({
        councilId: 'pilot-council-a',
        zoneCode: 'ward-north',
      });

      // Second read hits cache; corrupt JSON fails closed without throwing.
      expect(
        resolveReportingZone(51.52, -0.05, {
          COUNCIL_REPORTING_OUTBOX_ENABLED: 'true',
          COUNCIL_WARD_BOUNDARIES_PATH: boundaryFile,
        }),
      ).toEqual({
        councilId: 'pilot-council-a',
        zoneCode: 'ward-north',
      });

      const corruptFile = join(dir, 'corrupt.geojson');
      writeFileSync(corruptFile, '{not valid json', 'utf8');
      expect(
        resolveReportingZone(51.52, -0.05, {
          COUNCIL_REPORTING_OUTBOX_ENABLED: 'true',
          COUNCIL_WARD_BOUNDARIES_PATH: corruptFile,
        }),
      ).toEqual({
        councilId: null,
        zoneCode: null,
      });

      expect(
        resolveReportingZone(51.52, -0.05, {
          COUNCIL_REPORTING_OUTBOX_ENABLED: 'true',
          COUNCIL_WARD_BOUNDARIES_PATH: join(dir, 'missing.geojson'),
        }),
      ).toEqual({
        councilId: null,
        zoneCode: null,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects non-FeatureCollection, malformed rings, out-of-range coordinates, traversal ids, and invalid explicit feature council_id', () => {
    expect(parseBoundaryGeoJson(null).wards).toEqual([]);
    expect(parseBoundaryGeoJson({ type: 'Feature', features: [] }).wards).toEqual([]);
    const malformed = parseBoundaryGeoJson({
      type: 'FeatureCollection',
      council_id: 'pilot-council-a',
      features: [
        {
          type: 'Feature',
          properties: { council_id: '../bad', zone_code: 'ward-north' },
          geometry: {
            type: 'Polygon',
            coordinates: [[[-0.1, 51.5], [0.0, 51.5], [0.0, 51.6], [-0.1, 51.6], [-0.1, 51.5]]],
          },
        },
        {
          type: 'Feature',
          properties: { zone_code: '../etc' },
          geometry: {
            type: 'Polygon',
            coordinates: [[[-0.1, 51.5], [0.0, 51.5], [0.0, 51.6], [-0.1, 51.6], [-0.1, 51.5]]],
          },
        },
        {
          type: 'Feature',
          properties: { zone_code: 'short-ring' },
          geometry: {
            type: 'Polygon',
            coordinates: [[[-0.1, 51.5], [0.0, 51.5], [-0.1, 51.5]]],
          },
        },
        {
          type: 'Feature',
          properties: { zone_code: 'unclosed-ring' },
          geometry: {
            type: 'Polygon',
            coordinates: [[[-0.1, 51.5], [0.0, 51.5], [0.0, 51.6], [-0.1, 51.6]]],
          },
        },
        {
          type: 'Feature',
          properties: { zone_code: 'bad-coord' },
          geometry: {
            type: 'Polygon',
            coordinates: [[[181, 51.5], [0.0, 51.5], [0.0, 51.6], [-0.1, 51.6], [181, 51.5]]],
          },
        },
      ],
    });
    expect(malformed.wards).toEqual([]);
  });
});

describe('zone-lookup integration in backend write seams (offline mocks)', () => {
  const originalFlag = process.env.COUNCIL_REPORTING_OUTBOX_ENABLED;

  beforeEach(() => {
    setReportingBoundaryIndexForTests(parseBoundaryGeoJson(SYNTHETIC_BOUNDARIES));
  });

  afterEach(() => {
    setReportingBoundaryIndexForTests(undefined);
    if (originalFlag === undefined) {
      delete process.env.COUNCIL_REPORTING_OUTBOX_ENABLED;
    } else {
      process.env.COUNCIL_REPORTING_OUTBOX_ENABLED = originalFlag;
    }
  });

  it('writes resolved council_id and zone_code without leaking raw coordinates or postcodes', async () => {
    process.env.COUNCIL_REPORTING_OUTBOX_ENABLED = 'true';
    const outboxInserts: unknown[][] = [];

    const role = Object.assign(new Role(), { code: RoleCode.CUSTOMER });
    const link = Object.assign(new UserRole(), { role });
    const resident = Object.assign(new User(), {
      id: DONOR_UUID,
      postcode: 'E16 2RD',
      status: UserStatus.ACTIVE,
      userRoles: [link],
    });

    const txItemRepo = {
      create: jest.fn((value: Partial<Item>) => Object.assign(new Item(), value, { id: ITEM_UUID, createdAt: new Date('2026-12-10T12:00:00Z') })),
      save: jest.fn(async (entity: Item) => entity),
    };
    const itemManager = {
      getRepository: jest.fn(() => txItemRepo),
      query: jest.fn(async (_sql: string, params: unknown[]) => {
        outboxInserts.push(params);
        return [];
      }),
    } as unknown as EntityManager;

    const itemsService = new ItemsService(
      {
        update: jest.fn(async () => ({ affected: 1 })),
        manager: { transaction: jest.fn(async (run: (em: EntityManager) => Promise<unknown>) => run(itemManager)) },
      } as unknown as Repository<Item>,
      { find: jest.fn(), findOne: jest.fn() } as unknown as Repository<Claim>,
      {
        findOne: jest.fn(async () => resident),
        createQueryBuilder: jest.fn(() => ({
          select: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          getMany: jest.fn(async () => []),
        })),
      } as unknown as Repository<User>,
      { findOne: jest.fn() } as unknown as Repository<KycProfile>,
      { createQueryBuilder: jest.fn() } as unknown as Repository<UserReview>,
      { findOne: jest.fn() } as unknown as Repository<Shop>,
      { forwardGeocode: jest.fn(async () => ({ latitude: 51.52, longitude: -0.05 })) } as unknown as ItemGeocodingService,
      { generateAndUploadItemQrPng: jest.fn(async () => 'https://cdn.example.test/qr.png') } as unknown as QrImageService,
      { estimateSavedCo2Kg: jest.fn(async () => 4.2) } as unknown as Co2EstimationService,
      { notifyDropIn: jest.fn(), notifyNearbyItem: jest.fn() } as unknown as NotificationsService,
    );

    await itemsService.createItem(DONOR_UUID, {
      title: 'Sofa',
      category: 'furniture',
      condition: ItemCondition.GOOD,
      pickupOption: ItemPickupOption.DONATE,
      dropoffLocationId: SHOP_UUID,
      addressLine: '99 Private Lane',
      postcode: 'E16 2RD',
    } as any);

    const txFoundRepo = {
      create: jest.fn((value: Partial<FoundItem>) =>
        Object.assign(new FoundItem(), value, { id: ITEM_UUID, postedAt: new Date('2026-12-10T12:00:00Z') }),
      ),
      save: jest.fn(async (entity: FoundItem) => entity),
    };
    const foundManager = {
      getRepository: jest.fn(() => txFoundRepo),
      query: jest.fn(async (_sql: string, params: unknown[]) => {
        outboxInserts.push(params);
        return [];
      }),
    } as unknown as EntityManager;

    const foundService = new FoundItemsService(
      { manager: { transaction: jest.fn(async (run: (em: EntityManager) => Promise<unknown>) => run(foundManager)) } } as unknown as Repository<FoundItem>,
      {} as unknown as Repository<FoundItemClaim>,
      {} as unknown as Repository<FoundItemReport>,
      { findOne: jest.fn(async () => resident) } as unknown as Repository<User>,
      { reverseGeocode: jest.fn(async () => ({ postcode: 'E16 2RD', addressLine: '99 Private Lane', neighborhood: 'Canning' })) } as unknown as ItemGeocodingService,
      {} as unknown as NotificationsService,
      { broadcastRescue: jest.fn() } as unknown as NotificationsGateway,
      { recordFoundItemPosted: jest.fn() } as unknown as GamificationService,
      { find: jest.fn(async () => []) } as unknown as Repository<FoundItemObservation>,
    );

    await foundService.create(DONOR_UUID, {
      title: 'Dumped kettle',
      description: 'Side path',
      category: 'appliances',
      images: [],
      isFlyTipped: true,
      location: { latitude: 51.55, longitude: 0.3, postcode: 'E16 2RD', address: '99 Private Lane' },
    });

    expect(outboxInserts).toHaveLength(2);
    expect(outboxInserts[0][3]).toBe('pilot-council-a');
    expect(outboxInserts[0][4]).toBe('ward-north');
    expect(outboxInserts[1][3]).toBe('pilot-council-b');
    expect(outboxInserts[1][4]).toBe('ward-east');
    const serialized = JSON.stringify(outboxInserts);
    expect(serialized).not.toMatch(/99 Private Lane|E16 2RD|51\.52|-0\.05|51\.55|0\.3/);
  });

  it('writes resolved council_id and zone_code across deleteItem, approveClaim, and applyCompletion', async () => {
    process.env.COUNCIL_REPORTING_OUTBOX_ENABLED = 'true';
    const outboxInserts: unknown[][] = [];

    const role = Object.assign(new Role(), { code: RoleCode.CUSTOMER });
    const link = Object.assign(new UserRole(), { role });
    const resident = Object.assign(new User(), {
      id: DONOR_UUID,
      postcode: 'E16 2RD',
      status: UserStatus.ACTIVE,
      userRoles: [link],
    });
    const collector = Object.assign(new User(), {
      id: COLLECTOR_UUID,
      status: UserStatus.ACTIVE,
      userRoles: [link],
    });
    const savedItem = Object.assign(new Item(), {
      id: ITEM_UUID,
      donor: resident,
      title: 'Sofa',
      category: 'furniture',
      condition: ItemCondition.GOOD,
      pickupOption: ItemPickupOption.EXCHANGE,
      status: ItemStatus.ACTIVE,
      dropoffLocationId: null,
      addressLine: '99 Private Lane',
      postcode: 'E16 2RD',
      latitude: 51.52,
      longitude: -0.05,
    });
    const claim = Object.assign(new Claim(), {
      id: CLAIM_UUID,
      item: savedItem,
      collector,
      status: ClaimStatus.PENDING_APPROVAL,
    });

    const itemQb = {
      setLock: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn(async () => savedItem),
    };
    const txItemRepo = {
      createQueryBuilder: jest.fn(() => itemQb),
      remove: jest.fn(async (entity: Item) => entity),
      update: jest.fn(async (_id: string, patch: Partial<Item>) => Object.assign(savedItem, patch)),
    };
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
    const txClaimRepo = {
      createQueryBuilder: jest.fn(() => claimQb),
      findOne: jest.fn(async () => null),
      save: jest.fn(async (row: Claim) => row),
    };
    const sharedManager = {
      getRepository: jest.fn((entity: typeof Claim | typeof Item) => (entity === Claim ? txClaimRepo : txItemRepo)),
      query: jest.fn(async (sql: string, params: unknown[]) => {
        if (sql.startsWith('INSERT INTO item_scan_event')) return [];
        if (sql.startsWith('SELECT scan_type, shop_id, scanned_at FROM item_scan_event')) {
          return [{ scan_type: ScanType.CLAIM_OUT, shop_id: null, scanned_at: new Date('2026-12-10T12:00:00Z') }];
        }
        if (sql.includes('INSERT INTO reporting_in.council_event_outbox')) {
          outboxInserts.push(params);
          return [];
        }
        throw new Error(`Unexpected query: ${sql}`);
      }),
    } as unknown as EntityManager;

    const claimsService = new ClaimsService(
      { manager: { transaction: jest.fn(async (run: (em: EntityManager) => Promise<unknown>) => run(sharedManager)) } } as unknown as Repository<Claim>,
      {} as unknown as Repository<Item>,
      { findOne: jest.fn(async ({ where }: { where: { id: string } }) => (where.id === collector.id ? collector : resident)) } as unknown as Repository<User>,
      { findOne: jest.fn() } as unknown as Repository<Shop>,
      { notifyItemClaimApproved: jest.fn(), notifyItemCollected: jest.fn(), notifyItemCollectionDonor: jest.fn() } as unknown as NotificationsService,
      { awardOnClaimComplete: jest.fn() } as unknown as RewardsService,
      { recordExchangeCompleted: jest.fn() } as unknown as GamificationService,
    );

    const itemsService = new ItemsService(
      { manager: { transaction: jest.fn(async (run: (em: EntityManager) => Promise<unknown>) => run(sharedManager)) } } as unknown as Repository<Item>,
      { find: jest.fn(), findOne: jest.fn() } as unknown as Repository<Claim>,
      { findOne: jest.fn(async () => resident) } as unknown as Repository<User>,
      { findOne: jest.fn() } as unknown as Repository<KycProfile>,
      { createQueryBuilder: jest.fn() } as unknown as Repository<UserReview>,
      { findOne: jest.fn() } as unknown as Repository<Shop>,
      { forwardGeocode: jest.fn() } as unknown as ItemGeocodingService,
      { generateAndUploadItemQrPng: jest.fn() } as unknown as QrImageService,
      { estimateSavedCo2Kg: jest.fn() } as unknown as Co2EstimationService,
      { notifyDropIn: jest.fn(), notifyNearbyItem: jest.fn() } as unknown as NotificationsService,
    );

    await claimsService.approveClaim({ sub: DONOR_UUID, roles: [] }, CLAIM_UUID);
    await claimsService.completeClaimOutManual({ sub: COLLECTOR_UUID, roles: [] }, ITEM_UUID);
    savedItem.status = ItemStatus.ACTIVE;
    await itemsService.deleteItem(DONOR_UUID, ITEM_UUID);

    expect(outboxInserts.map((row) => [row[1], row[3], row[4]])).toEqual([
      ['item.matched', 'pilot-council-a', 'ward-north'],
      ['handover.recorded', 'pilot-council-a', 'ward-north'],
      ['item.withdrawn', 'pilot-council-a', 'ward-north'],
    ]);
  });
});
