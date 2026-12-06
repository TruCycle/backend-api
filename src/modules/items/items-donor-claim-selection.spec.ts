import { Repository } from 'typeorm';

import { Claim, ClaimStatus } from '../claims/claim.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { QrImageService } from '../qr/qr-image.service';
import { UserReview } from '../reviews/user-review.entity';
import { Shop } from '../shops/shop.entity';
import { KycProfile } from '../users/kyc-profile.entity';
import { User } from '../users/user.entity';

import { Co2EstimationService } from './co2-estimation.service';
import { selectDonorViewClaims } from './donor-claim-selection';
import { ItemGeocodingService } from './item-geocoding.service';
import { Item, ItemCondition, ItemPickupOption, ItemStatus } from './item.entity';
import { ItemsService } from './items.service';

const item = Object.assign(new Item(), {
  id: 'item', title: 'Lamp', status: ItemStatus.ACTIVE, condition: ItemCondition.GOOD, category: 'home',
  pickupOption: ItemPickupOption.EXCHANGE, images: [], createdAt: new Date('2026-11-01T00:00:00Z'),
});

function claim(id: string, status: ClaimStatus, createdAt: string, collectorId = `${id}-collector`) {
  return Object.assign(new Claim(), {
    id, item, status, createdAt: new Date(createdAt), collector: Object.assign(new User(), { id: collectorId, firstName: id }),
  });
}

// Rows in the order the database happened to return them: the approved claim is not last.
const rows = [
  claim('older-pending', ClaimStatus.PENDING_APPROVAL, '2026-11-02T00:00:00Z'),
  claim('approved', ClaimStatus.APPROVED, '2026-11-03T00:00:00Z'),
  claim('newer-pending', ClaimStatus.PENDING_APPROVAL, '2026-11-05T00:00:00Z'),
  claim('rejected', ClaimStatus.REJECTED, '2026-11-04T00:00:00Z'),
];

describe('Donor item view claim selection', () => {
  it('prefers the approved claim, then a completed one, then the most recent', () => {
    expect(selectDonorViewClaims(rows, true).get('item')?.id).toBe('approved');
    expect(selectDonorViewClaims([rows[0], claim('done', ClaimStatus.COMPLETE, '2026-11-01T00:00:00Z'), rows[2]], true).get('item')?.id).toBe('done');
    expect(selectDonorViewClaims([rows[0], rows[3], rows[2]], true).get('item')?.id).toBe('newer-pending');
  });

  it('keeps the legacy last-row choice while the handoff flag is off', () => {
    expect(selectDonorViewClaims(rows, false).get('item')?.id).toBe('rejected');
  });

  describe('getUserListedItems', () => {
    const previous = { flag: process.env.HANDOFF_V2_ENABLED, secret: process.env.HANDOFF_TOKEN_SECRET };
    afterEach(() => {
      if (previous.flag === undefined) delete process.env.HANDOFF_V2_ENABLED; else process.env.HANDOFF_V2_ENABLED = previous.flag;
      if (previous.secret === undefined) delete process.env.HANDOFF_TOKEN_SECRET; else process.env.HANDOFF_TOKEN_SECRET = previous.secret;
    });

    function service() {
      const builder = {
        leftJoinAndSelect: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn(async () => [[item], 1]),
      };
      const items = { createQueryBuilder: jest.fn(() => builder) };
      const claims = { find: jest.fn(async () => rows) };
      return new ItemsService(
        items as unknown as Repository<Item>, claims as unknown as Repository<Claim>, {} as Repository<User>,
        {} as Repository<KycProfile>, {} as Repository<UserReview>, { find: jest.fn(async () => []) } as unknown as Repository<Shop>,
        {} as ItemGeocodingService, {} as QrImageService, {} as Co2EstimationService, {} as NotificationsService,
      );
    }

    it('shows the donor the approved claim and its collector when the handoff flag is on', async () => {
      process.env.HANDOFF_V2_ENABLED = 'true';
      process.env.HANDOFF_TOKEN_SECRET = 'k'.repeat(48);

      const result = await service().getUserListedItems('donor', {} as never);

      expect(result.items[0].claim).toMatchObject({ id: 'approved', status: ClaimStatus.APPROVED, collector: { id: 'approved-collector' } });
    });

    it('is unchanged while the flag is off', async () => {
      delete process.env.HANDOFF_V2_ENABLED;
      const result = await service().getUserListedItems('donor', {} as never);
      expect(result.items[0].claim).toMatchObject({ id: 'rejected' });
    });
  });
});
