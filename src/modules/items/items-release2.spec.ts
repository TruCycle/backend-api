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

function queryMock() {
  const query: Record<string, jest.Mock> = {};
  for (const method of ['select', 'addSelect', 'where', 'andWhere', 'groupBy', 'orderBy', 'addOrderBy', 'offset', 'limit',
    'setParameters', 'leftJoin', 'leftJoinAndSelect', 'skip', 'take', 'from']) {
    query[method] = jest.fn().mockReturnValue(query);
  }
  for (const method of ['getManyAndCount', 'getMany', 'getRawMany', 'getRawOne', 'getCount']) query[method] = jest.fn();
  return query;
}

describe('Release 2 item responses', () => {
  const donor = Object.assign(new User(), { id: 'donor-id', status: UserStatus.ACTIVE, profileImageUrl: null });
  let itemQuery: ReturnType<typeof queryMock>;
  let claimQuery: ReturnType<typeof queryMock>;
  let service: ItemsService;
  const items = { createQueryBuilder: jest.fn() };
  const claims = { createQueryBuilder: jest.fn(), find: jest.fn() };
  const users = { createQueryBuilder: jest.fn() };
  const kycs = { createQueryBuilder: jest.fn() };
  const reviews = { createQueryBuilder: jest.fn() };
  const shops = { find: jest.fn() };

  beforeEach(() => {
    jest.resetAllMocks();
    itemQuery = queryMock();
    claimQuery = queryMock();
    items.createQueryBuilder.mockReturnValue(itemQuery);
    claims.createQueryBuilder.mockReturnValue(claimQuery);
    claims.find.mockResolvedValue([]);
    shops.find.mockResolvedValue([]);
    const emptyQuery = queryMock();
    emptyQuery.getMany.mockResolvedValue([donor]);
    emptyQuery.getRawMany.mockResolvedValue([]);
    users.createQueryBuilder.mockReturnValue(emptyQuery);
    kycs.createQueryBuilder.mockReturnValue(emptyQuery);
    reviews.createQueryBuilder.mockReturnValue(emptyQuery);
    service = new ItemsService(
      items as unknown as Repository<Item>, claims as unknown as Repository<Claim>, users as unknown as Repository<User>,
      kycs as unknown as Repository<KycProfile>, reviews as unknown as Repository<UserReview>, shops as unknown as Repository<Shop>,
      {} as ItemGeocodingService, {} as QrImageService, {} as Co2EstimationService, {} as NotificationsService,
    );
  });

  describe('account-wide completed exchanges (D2/D7)', () => {
    it('adds completed_exchanges counting completed claims as collector or donor, keeping existing fields', async () => {
      itemQuery.getRawOne
        .mockResolvedValueOnce({ total_co2: '4', exchange_count: 1, donate_count: 2 })
        .mockResolvedValueOnce({ monthly_co2: '1' });
      claimQuery.getCount.mockResolvedValue(5);

      const result = await service.getUserImpactMetrics(' collector-id ');

      expect(result).toMatchObject({ total_co2_saved_kg: 4, items_exchanged: 1, items_donated: 2, completed_exchanges: 5 });
      expect(result.monthly_goal).toBeDefined();
      expect(claims.createQueryBuilder).toHaveBeenCalledWith('claim');
      expect(claimQuery.leftJoin).toHaveBeenCalledWith('claim.item', 'item');
      expect(claimQuery.where).toHaveBeenCalledWith('claim.status = :completedStatus', { completedStatus: ClaimStatus.COMPLETE });
      expect(claimQuery.andWhere).toHaveBeenCalledWith('(claim.collector_id = :userId OR item.donor_id = :userId)', { userId: 'collector-id' });
    });

    it('reports a collector-only account with no listings as its real completed count, not zero', async () => {
      itemQuery.getRawOne
        .mockResolvedValueOnce({ total_co2: '0', exchange_count: 0, donate_count: 0 })
        .mockResolvedValueOnce({ monthly_co2: '0' });
      claimQuery.getCount.mockResolvedValue(3);
      expect(await service.getUserImpactMetrics('collector-id')).toMatchObject({ items_exchanged: 0, completed_exchanges: 3 });
    });
  });

  describe('donor description (D5)', () => {
    it('returns the donor description beside a separate status in public search results', async () => {
      itemQuery.getRawMany.mockResolvedValue([{
        id: 'item-id', title: 'Chair', description: '  Solid oak, one wobbly leg  ', status: ItemStatus.ACTIVE,
        condition: ItemCondition.GOOD, category: 'furniture', pickup_option: ItemPickupOption.EXCHANGE, donor_id: donor.id,
        images: [], created_at: new Date('2026-11-02T10:00:00Z'),
      }]);
      const result = await service.searchPublicListings({});
      expect(itemQuery.addSelect).toHaveBeenCalledWith('item.description', 'description');
      expect(result.items[0]).toMatchObject({ description: 'Solid oak, one wobbly leg', status: ItemStatus.ACTIVE });
    });

    it('returns null, not an empty string, when the donor left no description', async () => {
      itemQuery.getRawMany.mockResolvedValue([{
        id: 'item-id', title: 'Chair', description: '   ', status: ItemStatus.ACTIVE, condition: ItemCondition.GOOD,
        category: 'furniture', pickup_option: ItemPickupOption.EXCHANGE, donor_id: donor.id, images: [], created_at: new Date(),
      }]);
      const result = await service.searchPublicListings({});
      expect((result.items[0] as Record<string, unknown>).description).toBeNull();
    });

    it('returns the description in the donor\'s own listings', async () => {
      const item = Object.assign(new Item(), {
        id: 'item-id', donor, title: 'Chair', description: 'Solid oak', status: ItemStatus.ACTIVE,
        condition: ItemCondition.GOOD, category: 'furniture', pickupOption: ItemPickupOption.EXCHANGE,
        images: [], createdAt: new Date('2026-11-02T10:00:00Z'),
      });
      itemQuery.getManyAndCount.mockResolvedValue([[item], 1]);
      const result = await service.getUserListedItems(donor.id, {});
      expect(result.items[0]).toMatchObject({ description: 'Solid oak', status: ItemStatus.ACTIVE });
    });
  });
});
