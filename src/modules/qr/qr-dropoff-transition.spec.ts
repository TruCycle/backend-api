import { ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { EntityManager } from 'typeorm';

import { Claim } from '../claims/claim.entity';
import { Item, ItemStatus } from '../items/item.entity';
import { NearbyItemsAlertService } from '../notifications/nearby-items-alert.service';
import { Shop } from '../shops/shop.entity';
import { User, UserStatus } from '../users/user.entity';

import { QrService } from './qr.service';

describe('Drop-off response transition metadata (isolated repositories)', () => {
  const shopId = '00000000-0000-4000-8000-000000000001';
  const actor = { sub: 'synthetic-actor', roles: ['admin'] };
  let service: QrService;
  let item: Partial<Item>;
  const query = { setLock: jest.fn(), where: jest.fn(), getOne: jest.fn() };
  const items = { createQueryBuilder: jest.fn(), save: jest.fn(), manager: { transaction: jest.fn() } };
  const manager = { getRepository: jest.fn(), query: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    item = { id: 'synthetic-item', status: ItemStatus.PENDING_DROPOFF, dropoffLocationId: shopId };
    query.setLock.mockReturnValue(query); query.where.mockReturnValue(query); query.getOne.mockImplementation(async () => item);
    items.createQueryBuilder.mockReturnValue(query); items.save.mockImplementation(async value => value);
    manager.getRepository.mockReturnValue(items); manager.query.mockResolvedValue([]);
    items.manager.transaction.mockImplementation(async (operation: (value: EntityManager) => Promise<unknown>) => operation(manager as unknown as EntityManager));
    const module = await Test.createTestingModule({ providers: [
      QrService,
      { provide: getRepositoryToken(Item), useValue: items },
      { provide: getRepositoryToken(User), useValue: { findOne: jest.fn().mockResolvedValue({ id: actor.sub, status: UserStatus.ACTIVE }) } },
      { provide: getRepositoryToken(Claim), useValue: {} },
      { provide: getRepositoryToken(Shop), useValue: {} },
      { provide: NearbyItemsAlertService, useValue: { sendNearbyItemDropoffEmails: jest.fn().mockResolvedValue(undefined) } },
    ] }).compile();
    service = module.get(QrService);
  });

  it('reports the first pending-to-available transition only, while preserving accepted retry semantics', async () => {
    expect(await service.registerDropoff(actor, item.id!, shopId, 'accept')).toMatchObject({ scan_result: 'accepted', transitioned: true });
    expect(await service.registerDropoff(actor, item.id!, shopId, 'accept')).toMatchObject({ scan_result: 'accepted', transitioned: false });
    expect(query.setLock).toHaveBeenCalledWith('pessimistic_write');
    expect(items.save).toHaveBeenCalledTimes(1);
  });

  it('never labels an already available item as a fresh dropoff', async () => {
    item.status = ItemStatus.AWAITING_COLLECTION;
    expect(await service.registerDropoff(actor, item.id!, shopId, 'accept')).toMatchObject({ transitioned: false });
    expect(items.save).not.toHaveBeenCalled();
  });

  it('keeps rejection separate and refuses a completed lifecycle', async () => {
    expect(await service.registerDropoff(actor, item.id!, shopId, 'reject', 'synthetic reason')).toMatchObject({ scan_result: 'rejected', transitioned: true });
    item.status = ItemStatus.COMPLETE;
    await expect(service.registerDropoff(actor, item.id!, shopId, 'accept')).rejects.toBeInstanceOf(ConflictException);
  });
});
