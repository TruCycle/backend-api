import { NotFoundException } from '@nestjs/common';

import { Claim, ClaimStatus } from '../../src/modules/claims/claim.entity';
import { Item, ItemStatus } from '../../src/modules/items/item.entity';
import { MessagesPublicController } from '../../src/modules/messages/messages-public.controller';
import { QrService } from '../../src/modules/qr/qr.service';
import { User, UserStatus } from '../../src/modules/users/user.entity';

const ITEM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SHOP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_SHOP = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ids = { donor: 'd0000000-0000-4000-8000-000000000001', collector: 'c0000000-0000-4000-8000-000000000002', stranger: 'e0000000-0000-4000-8000-000000000003', owner: 'f0000000-0000-4000-8000-000000000004', otherPartner: 'f0000000-0000-4000-8000-000000000005' };

function build(itemOverrides: Partial<Item> = {}) {
  const item: any = { id: ITEM, status: ItemStatus.PENDING_DROPOFF, dropoffLocationId: SHOP, donor: { id: ids.donor }, ...itemOverrides };
  const claim: any = { id: 'claim', status: ClaimStatus.APPROVED, collector: { id: ids.collector } };
  const queryBuilder: any = { setLock: () => queryBuilder, where: () => queryBuilder, getOne: async () => item };
  const itemRepo = {
    findOne: jest.fn(async ({ where }: any) => (where?.id === ITEM ? item : null)),
    createQueryBuilder: () => queryBuilder,
    save: jest.fn(async (value: any) => value),
  };
  const claimRepo = { findOne: jest.fn(async ({ where }: any) => (where?.item?.id === ITEM ? claim : null)) };
  const scanRepo = { insert: jest.fn(), save: jest.fn(), create: jest.fn((v: any) => v), find: jest.fn(async () => []) };
  const manager: any = {
    getRepository: (entity: any) => (entity === Item ? itemRepo : entity === Claim ? claimRepo : scanRepo),
    query: jest.fn(async () => []),
  };
  const items: any = { manager: { transaction: async (fn: any) => fn(manager) } };
  const users: any = { findOne: jest.fn(async ({ where }: any) => ({ id: where.id, status: UserStatus.ACTIVE }) as User) };
  const shops: any = { findOne: jest.fn(async ({ where }: any) => (where?.id === SHOP ? { id: SHOP, owner: { id: ids.owner } } : where?.id === OTHER_SHOP ? { id: OTHER_SHOP, owner: { id: ids.otherPartner } } : null)) };
  const alerts: any = { sendNearbyItemDropoffEmails: jest.fn(async () => undefined) };
  const service = new QrService(items, users, claimRepo as any, alerts, shops);
  return { service, item, itemRepo };
}

const as = (sub: string, roles: string[]) => ({ sub, roles });

describe('partner QR actions are limited to the partner\'s own shop', () => {
  it('lets the owning partner accept a drop-off at their shop', async () => {
    const { service } = build();
    await expect(service.registerDropoff(as(ids.owner, ['partner']), ITEM, SHOP)).resolves.toMatchObject({ scan_result: 'accepted' });
  });

  it('refuses a partner checking an item in at a shop they do not own, before touching the item', async () => {
    const { service, item, itemRepo } = build({ dropoffLocationId: OTHER_SHOP });
    await expect(service.registerDropoff(as(ids.owner, ['partner']), ITEM, OTHER_SHOP)).rejects.toMatchObject({ status: 403 });
    expect(item.status).toBe(ItemStatus.PENDING_DROPOFF);
    expect(itemRepo.save).not.toHaveBeenCalled();
  });

  it('refuses a partner naming a shop that does not exist', async () => {
    const { service } = build();
    await expect(service.registerDropoff(as(ids.owner, ['partner']), ITEM, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')).rejects.toMatchObject({ status: 403 });
  });

  it('refuses a non-UUID shop id with 403, not a database error', async () => {
    const { service } = build();
    await expect(service.registerDropoff(as(ids.owner, ['partner']), ITEM, 'not-a-uuid')).rejects.toMatchObject({ status: 403 });
  });

  it('applies the same rule to recycle in and recycle out', async () => {
    const { service } = build();
    await expect(service.registerRecycleIn(as(ids.otherPartner, ['partner']), ITEM, SHOP)).rejects.toMatchObject({ status: 403 });
    await expect(service.registerRecycleOut(as(ids.otherPartner, ['partner']), ITEM, SHOP)).rejects.toMatchObject({ status: 403 });
  });

  it('does not limit admin or facility staff to one shop', async () => {
    const { service } = build();
    await expect(service.registerDropoff(as(ids.stranger, ['facility']), ITEM, SHOP)).resolves.toMatchObject({ scan_result: 'accepted' });
  });
});

describe('GET /qr/item/:id/view is limited to parties and staff', () => {
  it('lets the donor, the claim collector and staff view the item', async () => {
    for (const caller of [as(ids.donor, ['customer']), as(ids.collector, ['collector']), as(ids.owner, ['partner']), as(ids.stranger, ['admin'])]) {
      const { service } = build();
      await expect(service.viewItem(caller, ITEM)).resolves.toMatchObject({ id: ITEM });
    }
  });

  it('answers 404 to a partner whose shop is not the item\'s drop-off shop', async () => {
    const { service } = build();
    await expect(service.viewItem(as(ids.otherPartner, ['partner']), ITEM)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('answers 404 to an unrelated signed-in user, the same as a missing item', async () => {
    const { service } = build();
    await expect(service.viewItem(as(ids.stranger, ['customer']), ITEM)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.viewItem(as(ids.stranger, ['customer']), 'cccccccc-cccc-4ccc-8ccc-cccccccccccc')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('the messaging test page', () => {
  const original = process.env.API_DOCS_ENABLED;
  afterEach(() => { if (original === undefined) delete process.env.API_DOCS_ENABLED; else process.env.API_DOCS_ENABLED = original; });

  it('is hidden unless API docs are enabled', () => {
    delete process.env.API_DOCS_ENABLED;
    expect(() => new MessagesPublicController().getTester()).toThrow(NotFoundException);
    process.env.API_DOCS_ENABLED = 'true';
    expect(new MessagesPublicController().getTester()).toContain('<!DOCTYPE html>');
  });
});
