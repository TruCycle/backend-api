import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EntityManager, Repository } from 'typeorm';

import { Claim } from '../claims/claim.entity';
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

function makeItemsHarness() {
  const donor = Object.assign(new User(), {
    id: 'donor-1',
    status: UserStatus.ACTIVE,
    postcode: 'E16 2RD',
  });
  const callOrder: string[] = [];

  const txItemRepo = {
    create: jest.fn((value: Partial<Item>) => {
      callOrder.push('tx:create');
      return Object.assign(new Item(), value, {
        id: 'item-1',
        createdAt: new Date('2026-12-10T10:00:00Z'),
      });
    }),
    save: jest.fn(async (entity: Item) => {
      callOrder.push('tx:save');
      return entity;
    }),
    remove: jest.fn(async (entity: Item) => {
      callOrder.push('tx:remove');
      return entity;
    }),
    createQueryBuilder: jest.fn(),
  };

  const manager = {
    getRepository: jest.fn((entity: typeof Item) => {
      if (entity === Item) return txItemRepo;
      throw new Error('Unexpected repository request');
    }),
  } as unknown as EntityManager;

  const commit = jest.fn(async () => {
    callOrder.push('tx:commit');
  });

  const items = {
    findOne: jest.fn(),
    update: jest.fn(async () => ({ affected: 1 })),
    create: jest.fn(() => {
      throw new Error('createItem must use transaction manager repository');
    }),
    save: jest.fn(async () => {
      throw new Error('createItem must use transaction manager repository');
    }),
    remove: jest.fn(async () => {
      throw new Error('deleteItem must use transaction manager repository');
    }),
    createQueryBuilder: jest.fn(() => {
      throw new Error('deleteItem must query inside transaction');
    }),
    manager: {
      transaction: jest.fn(async (run: (em: EntityManager) => Promise<unknown>) => {
        callOrder.push('tx:start');
        const result = await run(manager);
        await commit();
        return result;
      }),
    },
  };

  const claims = { find: jest.fn(), findOne: jest.fn() };
  const users = {
    findOne: jest.fn(async () => donor),
    createQueryBuilder: jest.fn(() => ({
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getMany: jest.fn(async () => []),
    })),
  };
  const kycs = { findOne: jest.fn() };
  const reviews = { createQueryBuilder: jest.fn() };
  const shops = { findOne: jest.fn() };
  const geocoding = {
    forwardGeocode: jest.fn(async () => {
      callOrder.push('geocode');
      return { latitude: 51.5, longitude: 0.06 };
    }),
  };
  const qrImage = {
    generateAndUploadItemQrPng: jest.fn(async () => {
      callOrder.push('qr:upload');
      return 'https://cdn.example.test/qr.png';
    }),
  };
  const co2 = {
    estimateSavedCo2Kg: jest.fn(async () => {
      callOrder.push('co2:estimate');
      return 4.2;
    }),
  };
  const notifications = {
    notifyDropIn: jest.fn(async () => {
      callOrder.push('notify:dropin');
    }),
    notifyNearbyItem: jest.fn(async () => {
      callOrder.push('notify:nearby');
    }),
  };

  const service = new ItemsService(
    items as unknown as Repository<Item>,
    claims as unknown as Repository<Claim>,
    users as unknown as Repository<User>,
    kycs as unknown as Repository<KycProfile>,
    reviews as unknown as Repository<UserReview>,
    shops as unknown as Repository<Shop>,
    geocoding as unknown as ItemGeocodingService,
    qrImage as unknown as QrImageService,
    co2 as unknown as Co2EstimationService,
    notifications as unknown as NotificationsService,
  );

  return {
    service,
    donor,
    callOrder,
    items,
    txItemRepo,
    commit,
    geocoding,
    qrImage,
    co2,
    notifications,
    shops,
  };
}

describe('ItemsService transactional createItem and deleteItem', () => {
  it('createItem geocodes before transaction, persists inside transaction, and runs side effects after commit', async () => {
    const { service, donor, callOrder, items, txItemRepo, commit } = makeItemsHarness();

    const created = await service.createItem(donor.id, {
      title: 'Wooden Table',
      condition: ItemCondition.GOOD,
      category: 'furniture',
      pickupOption: ItemPickupOption.EXCHANGE,
      postcode: 'E16 2RD',
      addressLine: '1 Synthetic Way',
    });

    expect(created.id).toBe('item-1');
    expect(items.manager.transaction).toHaveBeenCalledTimes(1);
    expect(txItemRepo.create).toHaveBeenCalledTimes(1);
    expect(txItemRepo.save).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['geocode', 'tx:start', 'tx:create', 'tx:save', 'tx:commit', 'qr:upload', 'co2:estimate']);
  });

  it('createItem skips QR upload, CO2 estimation, and notifications when transaction rolls back', async () => {
    const { service, donor, txItemRepo, commit, qrImage, co2, notifications, shops } = makeItemsHarness();
    shops.findOne.mockResolvedValue({ owner: { id: 'shop-owner' } });
    txItemRepo.save.mockRejectedValueOnce(new Error('db write failed'));

    await expect(
      service.createItem(donor.id, {
        title: 'Wooden Table',
        condition: ItemCondition.GOOD,
        category: 'furniture',
        pickupOption: ItemPickupOption.DONATE,
        dropoffLocationId: 'shop-1',
        postcode: 'E16 2RD',
        addressLine: '1 Synthetic Way',
      }),
    ).rejects.toThrow('db write failed');

    expect(commit).not.toHaveBeenCalled();
    expect(qrImage.generateAndUploadItemQrPng).not.toHaveBeenCalled();
    expect(co2.estimateSavedCo2Kg).not.toHaveBeenCalled();
    expect(notifications.notifyDropIn).not.toHaveBeenCalled();
    expect(notifications.notifyNearbyItem).not.toHaveBeenCalled();
  });

  it('deleteItem locks the base item row inside a transaction and deletes through the transaction manager', async () => {
    const { service, donor, items, txItemRepo, commit } = makeItemsHarness();
    const item = Object.assign(new Item(), {
      id: 'item-1',
      donor,
      status: ItemStatus.ACTIVE,
    });
    const builder = {
      setLock: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn(async () => item),
    };
    txItemRepo.createQueryBuilder.mockReturnValue(builder);

    await service.deleteItem(donor.id, ' item-1 ');

    expect(items.manager.transaction).toHaveBeenCalledTimes(1);
    expect(builder.setLock).toHaveBeenCalledWith('pessimistic_write', undefined, ['item']);
    expect(builder.leftJoinAndSelect).toHaveBeenCalledWith('item.donor', 'donor');
    expect(builder.where).toHaveBeenCalledWith('item.id = :id', { id: 'item-1' });
    expect(txItemRepo.remove).toHaveBeenCalledWith(item);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing item', null, 'donor-1', NotFoundException],
    ['non-owner', Object.assign(new Item(), { id: 'item-1', donor: { id: 'other' }, status: ItemStatus.ACTIVE }), 'donor-1', ForbiddenException],
    ['completed item', Object.assign(new Item(), { id: 'item-1', donor: { id: 'donor-1' }, status: ItemStatus.COMPLETE }), 'donor-1', BadRequestException],
  ])('deleteItem rejects %s inside transaction without removing', async (_label, found, actorId, expectedError) => {
    const { service, txItemRepo, commit } = makeItemsHarness();
    const builder = {
      setLock: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn(async () => found),
    };
    txItemRepo.createQueryBuilder.mockReturnValue(builder);

    await expect(service.deleteItem(actorId, 'item-1')).rejects.toBeInstanceOf(expectedError);
    expect(txItemRepo.remove).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });
});
