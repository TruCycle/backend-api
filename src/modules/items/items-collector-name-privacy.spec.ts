import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { Claim, ClaimStatus } from '../claims/claim.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { QrImageService } from '../qr/qr-image.service';
import { UserReview } from '../reviews/user-review.entity';
import { Shop } from '../shops/shop.entity';
import { KycProfile } from '../users/kyc-profile.entity';
import { User, UserStatus } from '../users/user.entity';

import { Co2EstimationService } from './co2-estimation.service';
import { ItemGeocodingService } from './item-geocoding.service';
import { Item, ItemCondition, ItemPickupOption, ItemStatus } from './item.entity';
import { ItemsService } from './items.service';

// SEC-TC-REL-15: public-facing names never come from the email address.
describe('Collector display name privacy', () => {
  let service: ItemsService;
  let item: Item;
  let claim: Claim;

  const listedQuery = {
    leftJoinAndSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getManyAndCount: jest.fn(),
  };
  const itemRepo = { findOne: jest.fn(), query: jest.fn(), createQueryBuilder: jest.fn() };
  const claimRepo = { find: jest.fn(), findOne: jest.fn() };
  const userRepo = { findOne: jest.fn() };
  const kycRepo = { findOne: jest.fn() };
  const reviewQuery = {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    getRawOne: jest.fn(),
  };
  const reviewRepo = { createQueryBuilder: jest.fn() };

  const collector = (overrides: Partial<User>): User =>
    Object.assign(new User(), {
      id: 'collector-id',
      email: 'jane.doe@example.com',
      status: UserStatus.ACTIVE,
      profileImageUrl: null,
      ...overrides,
    });

  beforeEach(async () => {
    jest.clearAllMocks();

    const owner = Object.assign(new User(), {
      id: 'owner-id',
      firstName: 'Listing',
      lastName: 'Owner',
      email: 'owner@example.test',
      status: UserStatus.ACTIVE,
    });
    item = Object.assign(new Item(), {
      id: 'item-id',
      donor: owner,
      title: 'Test chair',
      status: ItemStatus.ACTIVE,
      condition: ItemCondition.GOOD,
      category: 'furniture',
      pickupOption: ItemPickupOption.EXCHANGE,
      images: [],
      createdAt: new Date('2026-10-28T10:00:00Z'),
    });
    claim = Object.assign(new Claim(), {
      id: 'claim-id',
      item,
      collector: collector({ firstName: null as unknown as string, lastName: null as unknown as string }),
      status: ClaimStatus.PENDING_APPROVAL,
      createdAt: new Date('2026-10-28T11:00:00Z'),
      approvedAt: null,
      completedAt: null,
    });

    itemRepo.findOne.mockImplementation(async () => item);
    itemRepo.query.mockResolvedValue([]);
    itemRepo.createQueryBuilder.mockReturnValue(listedQuery);
    listedQuery.getManyAndCount.mockImplementation(async () => [[item], 1]);
    claimRepo.find.mockImplementation(async () => [claim]);
    claimRepo.findOne.mockResolvedValue(null);
    userRepo.findOne.mockResolvedValue(owner);
    kycRepo.findOne.mockResolvedValue(null);
    reviewRepo.createQueryBuilder.mockReturnValue(reviewQuery);
    reviewQuery.getRawOne.mockResolvedValue(undefined);

    // Mock repository tokens and outbound dependencies; never import AppModule or a DB connection.
    const moduleRef = await Test.createTestingModule({
      providers: [
        ItemsService,
        { provide: getRepositoryToken(Item), useValue: itemRepo },
        { provide: getRepositoryToken(Claim), useValue: claimRepo },
        { provide: getRepositoryToken(User), useValue: userRepo },
        { provide: getRepositoryToken(KycProfile), useValue: kycRepo },
        { provide: getRepositoryToken(UserReview), useValue: reviewRepo },
        { provide: getRepositoryToken(Shop), useValue: {} },
        { provide: ItemGeocodingService, useValue: {} },
        { provide: QrImageService, useValue: {} },
        { provide: Co2EstimationService, useValue: {} },
        { provide: NotificationsService, useValue: {} },
      ],
    }).compile();
    service = moduleRef.get(ItemsService);
  });

  describe("donor's item view (getPublicItem)", () => {
    it('shows "TruCycle member" for a nameless collector and never leaks the email', async () => {
      const result = await service.getPublicItem(item.id, 'owner-id');

      expect(result.claims).toHaveLength(1);
      expect(result.claims[0].collector?.name).toBe('TruCycle member');
      const body = JSON.stringify(result);
      expect(body).not.toContain('jane.doe');
      expect(body).not.toContain('example.com');
    });

    it('still shows the collector\'s real name when they have one', async () => {
      claim.collector = collector({ firstName: 'Jane', lastName: 'Doe' });

      const result = await service.getPublicItem(item.id, 'owner-id');

      expect(result.claims[0].collector?.name).toBe('Jane Doe');
    });
  });

  describe("donor's listed items (getUserListedItems)", () => {
    it('shows "TruCycle member" for a nameless collector and never leaks the email', async () => {
      const result = await service.getUserListedItems('owner-id', {});

      expect(result.items).toHaveLength(1);
      expect(result.items[0].claim?.collector?.name).toBe('TruCycle member');
      const body = JSON.stringify(result);
      expect(body).not.toContain('jane.doe');
      expect(body).not.toContain('example.com');
    });

    it('still shows the collector\'s real name when they have one', async () => {
      claim.collector = collector({ firstName: 'Jane', lastName: '' });

      const result = await service.getUserListedItems('owner-id', {});

      expect(result.items[0].claim?.collector?.name).toBe('Jane');
    });
  });
});
