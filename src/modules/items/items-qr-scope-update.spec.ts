import { Repository } from 'typeorm';

import { Claim } from '../claims/claim.entity';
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

const SHOP = '7d2c1b0a-9e8f-4d6c-8b5a-3f2e1d0c9b8a';

function setup(pickupOption = ItemPickupOption.EXCHANGE, dropoffLocationId: string | null = null) {
  const item = Object.assign(new Item(), {
    id: 'item', title: 'Lamp', donor: { id: 'donor' }, status: ItemStatus.ACTIVE, condition: ItemCondition.GOOD,
    category: 'home', pickupOption, dropoffLocationId, qrCodeUrl: 'https://cdn.example/qrs/item-item.png?v=1',
    updatedAt: new Date('2026-12-02T00:00:00Z'),
  });
  const items = {
    findOne: jest.fn(async () => item),
    save: jest.fn(async (row: Item) => row),
    update: jest.fn(async () => undefined),
  };
  const qrImage = { generateAndUploadItemQrPng: jest.fn(async () => 'https://cdn.example/qrs/item-item.png?v=2') };
  const service = new ItemsService(
    items as unknown as Repository<Item>, {} as Repository<Claim>, {} as Repository<User>, {} as Repository<KycProfile>,
    {} as Repository<UserReview>, {} as Repository<Shop>, {} as ItemGeocodingService,
    qrImage as unknown as QrImageService, {} as Co2EstimationService, {} as NotificationsService,
  );
  return { service, item, items, qrImage };
}

describe('Stored item QR after a drop-off change', () => {
  const previous = { flag: process.env.HANDOFF_V2_ENABLED, secret: process.env.HANDOFF_TOKEN_SECRET };
  const enable = () => { process.env.HANDOFF_V2_ENABLED = 'true'; process.env.HANDOFF_TOKEN_SECRET = 'k'.repeat(48); };
  afterEach(() => {
    if (previous.flag === undefined) delete process.env.HANDOFF_V2_ENABLED; else process.env.HANDOFF_V2_ENABLED = previous.flag;
    if (previous.secret === undefined) delete process.env.HANDOFF_TOKEN_SECRET; else process.env.HANDOFF_TOKEN_SECRET = previous.secret;
  });

  it('regenerates the QR with the item id when an exchange item gets a drop-off shop for the first time', async () => {
    enable();
    const { service, items, qrImage } = setup();

    await service.updateItem('donor', 'item', { dropoffLocationId: SHOP });

    expect(qrImage.generateAndUploadItemQrPng).toHaveBeenCalledWith('item', {
      pickupOption: ItemPickupOption.EXCHANGE, dropoffLocationId: SHOP,
    });
    expect(items.update).toHaveBeenCalledWith('item', { qrCodeUrl: 'https://cdn.example/qrs/item-item.png?v=2' });
  });

  it('regenerates back to the /handoff QR when the drop-off shop is removed', async () => {
    enable();
    const { service, qrImage } = setup(ItemPickupOption.EXCHANGE, SHOP);

    await service.updateItem('donor', 'item', { dropoffLocationId: null as unknown as string });

    expect(qrImage.generateAndUploadItemQrPng).toHaveBeenCalledWith('item', {
      pickupOption: ItemPickupOption.EXCHANGE, dropoffLocationId: null,
    });
  });

  it.each([
    ['the flag is off', false, ItemPickupOption.EXCHANGE, null, { dropoffLocationId: SHOP }],
    ['the shop moves but the payload stays the item id', true, ItemPickupOption.EXCHANGE, SHOP, { dropoffLocationId: 'a1b2c3d4-0000-4000-8000-000000000000' }],
    ['a donation changes shop', true, ItemPickupOption.DONATE, SHOP, { dropoffLocationId: 'a1b2c3d4-0000-4000-8000-000000000000' }],
    ['only the title changes', true, ItemPickupOption.EXCHANGE, null, { title: 'Lamp 2' }],
  ])('does not regenerate when %s', async (_label, flag, pickupOption, dropoff, dto) => {
    if (flag) enable(); else delete process.env.HANDOFF_V2_ENABLED;
    const { service, qrImage, items } = setup(pickupOption, dropoff);

    await service.updateItem('donor', 'item', dto);

    expect(qrImage.generateAndUploadItemQrPng).not.toHaveBeenCalled();
    expect(items.update).not.toHaveBeenCalled();
  });

  it('keeps the update when QR regeneration fails', async () => {
    enable();
    const { service, qrImage } = setup();
    qrImage.generateAndUploadItemQrPng.mockRejectedValueOnce(new Error('upload failed'));

    await expect(service.updateItem('donor', 'item', { dropoffLocationId: SHOP })).resolves.toMatchObject({ id: 'item' });
  });
});
