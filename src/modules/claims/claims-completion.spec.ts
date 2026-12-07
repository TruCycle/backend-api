import { ConflictException, ForbiddenException } from '@nestjs/common';
import { EntityManager, Repository } from 'typeorm';

import { GamificationService } from '../gamification/gamification.service';
import { Item, ItemStatus } from '../items/item.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { RewardsService } from '../rewards/rewards.service';
import { Shop } from '../shops/shop.entity';
import { RoleCode } from '../users/role.entity';
import { User, UserStatus } from '../users/user.entity';

import { Claim, ClaimStatus } from './claim.entity';
import { ClaimsService } from './claims.service';

// A shop that exists in public.shop; any other drop-off id is not a shop row.
const KNOWN_SHOP = '44444444-4444-4444-8444-444444444444';
const MISSING_SHOP = '55555555-5555-4555-8555-555555555555';

function approvedExchange() {
  const donor = { id: 'donor', status: UserStatus.ACTIVE };
  const collector = { id: 'collector', status: UserStatus.ACTIVE };
  const outsider = { id: 'outsider', status: UserStatus.ACTIVE };
  const item = Object.assign(new Item(), {
    id: 'item', title: 'Bicycle', donor, approvedCollectorId: collector.id, status: ItemStatus.ACTIVE,
  });
  const claim = Object.assign(new Claim(), { id: 'claim', item, collector, status: ClaimStatus.APPROVED });
  const builder = {
    setLock: jest.fn().mockReturnThis(),
    leftJoinAndSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    setParameters: jest.fn().mockReturnThis(),
    getOne: jest.fn(async () => claim),
  };
  const scanEvents: { scan_type: string; shop_id: string | null; scanned_at: Date }[] = [];
  const custodyEvents: unknown[][] = [];
  const knownShops = new Set<string>([KNOWN_SHOP]);
  const itemRepo = {
    update: jest.fn(async (_id: string, changes: Partial<Item>) => Object.assign(item, changes)),
  };
  const commit = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
  const claimRepo = {
    createQueryBuilder: jest.fn(() => builder),
    save: jest.fn(async (row: Claim) => row),
    manager: {
      transaction: async (complete: (transaction: EntityManager) => Promise<unknown>) => {
        const result = await complete(manager);
        await commit();
        return result;
      },
    },
  };
  const manager = {
    getRepository(entity: typeof Claim | typeof Item) {
      return entity === Claim ? claimRepo : itemRepo;
    },
    async query(sql: string, parameters: [string, string, string | null, Date]) {
      if (sql.startsWith('INSERT INTO item_scan_event')) {
        const [, scanType, shopId, scannedAt] = parameters;
        scanEvents.push({ scan_type: scanType, shop_id: shopId, scanned_at: scannedAt });
        return [];
      }
      if (sql.startsWith('SELECT scan_type, shop_id, scanned_at FROM item_scan_event')) {
        return scanEvents;
      }
      if (sql.startsWith('SELECT id FROM public.shop WHERE id = $1')) {
        const [candidate] = parameters as unknown as [string];
        return knownShops.has(candidate) ? [{ id: candidate }] : [];
      }
      if (sql.startsWith('INSERT INTO public.item_custody_event')) {
        // Model migration 037: shop_id is a uuid foreign key to public.shop.
        const shopId = (parameters as unknown[])[6];
        if (shopId !== null && !knownShops.has(shopId as string)) {
          throw Object.assign(new Error('insert or update on table "item_custody_event" violates foreign key constraint'), { code: '23503' });
        }
        custodyEvents.push(parameters.slice(1));
        return [];
      }
      throw new Error('Unexpected completion query');
    },
  } as unknown as EntityManager;
  const users = {
    findOne: jest.fn(async ({ where }: { where: { id: string } }) =>
      [donor, collector, outsider].find(actor => actor.id === where.id)),
  };
  const shops = { findOne: jest.fn().mockResolvedValue({ owner: { id: 'shop-owner' } }) };
  const notifications = {
    notifyItemCollected: jest.fn(),
    notifyDropOff: jest.fn(),
    notifyDropIn: jest.fn(),
  };
  const rewards = { awardOnClaimComplete: jest.fn() };
  const gamification = { recordExchangeCompleted: jest.fn() };
  const service = new ClaimsService(
    claimRepo as unknown as Repository<Claim>, itemRepo as unknown as Repository<Item>,
    users as unknown as Repository<User>, shops as unknown as Repository<Shop>,
    notifications as unknown as NotificationsService, rewards as unknown as RewardsService,
    gamification as unknown as GamificationService,
  );
  return { service, item, claim, claimRepo, itemRepo, scanEvents, custodyEvents, knownShops, rewards, notifications, gamification, commit, shops, manager, builder };
}

const auth = (sub: string) => ({ sub, roles: [RoleCode.CUSTOMER] });

describe('Manual completion of an assigned claim', () => {
  it.each([['donor', 'collector'], ['collector', 'donor']])(
    'lets the %s complete and the %s retry without duplicating side effects',
    async (initiator, retryActor) => {
      const { service, item, claim, claimRepo, itemRepo, scanEvents, rewards, notifications, gamification } = approvedExchange();

      const completion = await service.completeClaimOutManual(auth(initiator), item.id);
      const retry = await service.completeClaimOutManual(auth(retryActor), item.id);

      expect(completion).toMatchObject({ id: claim.id, status: ClaimStatus.COMPLETE, scan_result: 'completed' });
      expect(retry).toEqual({ ...completion, scan_result: 'already_completed' });
      expect(item.status).toBe(ItemStatus.COMPLETE);
      expect(claimRepo.save).toHaveBeenCalledTimes(1);
      expect(itemRepo.update).toHaveBeenCalledTimes(1);
      expect(scanEvents).toEqual([{ scan_type: 'CLAIM_OUT', shop_id: null, scanned_at: claim.completedAt }]);
      expect(rewards.awardOnClaimComplete).toHaveBeenCalledTimes(1);
      expect(gamification.recordExchangeCompleted).toHaveBeenCalledTimes(2);
      expect(notifications.notifyItemCollected).toHaveBeenCalledTimes(1);
    },
  );

  it('denies an unrelated customer before changing the claim or issuing rewards', async () => {
    const { service, item, claim, claimRepo, itemRepo, scanEvents, rewards, notifications, gamification } = approvedExchange();

    await expect(service.completeClaimOutManual(auth('outsider'), item.id)).rejects.toBeInstanceOf(ForbiddenException);

    expect(item.status).toBe(ItemStatus.ACTIVE);
    expect(claim.status).toBe(ClaimStatus.APPROVED);
    expect(claimRepo.save).not.toHaveBeenCalled();
    expect(itemRepo.update).not.toHaveBeenCalled();
    expect(scanEvents).toHaveLength(0);
    expect(rewards.awardOnClaimComplete).not.toHaveBeenCalled();
    expect(gamification.recordExchangeCompleted).not.toHaveBeenCalled();
    expect(notifications.notifyItemCollected).not.toHaveBeenCalled();
  });
});

describe.each(['completeClaimOutManual', 'completeClaimOut'] as const)('%s notifications', method => {
  it.each([false, true])('records progress in account order for reciprocal roles (reversed=%s)', async (reversed) => {
    const { service, item, claim, gamification } = approvedExchange();
    if (reversed) {
      const donor = item.donor;
      item.donor = claim.collector;
      claim.collector = donor;
      item.approvedCollectorId = claim.collector.id;
    }
    item.dropoffLocationId = 'shop';

    await service[method](auth(claim.collector.id), item.id, 'shop');

    expect(gamification.recordExchangeCompleted.mock.calls.map(([, id, , role]) => [id, role])).toEqual([
      ['collector', reversed ? 'donor' : 'collector'],
      ['donor', reversed ? 'collector' : 'donor'],
    ]);
  });

  it('notifies the parties after commit and skips notification on retry', async () => {
    const { service, item, commit, notifications, shops } = approvedExchange();
    item.dropoffLocationId = 'shop';
    commit.mockImplementationOnce(async () => {
      expect(notifications.notifyItemCollected).not.toHaveBeenCalled();
      expect(notifications.notifyDropOff).not.toHaveBeenCalled();
      expect(notifications.notifyDropIn).not.toHaveBeenCalled();
      expect(shops.findOne).not.toHaveBeenCalled();
    });

    const completed = await service[method](auth('collector'), item.id, 'shop');
    const retry = await service[method](auth('collector'), item.id, 'shop');

    expect(completed.scan_result).toBe('completed');
    expect(retry.scan_result).toBe('already_completed');
    expect(completed).not.toHaveProperty('completedClaim');
    expect(notifications.notifyItemCollected.mock.calls).toEqual([['donor', 'collector', item.id, item.title]]);
    expect(notifications.notifyDropOff.mock.calls).toEqual([['donor', item.id, item.title]]);
    expect(notifications.notifyDropIn.mock.calls).toEqual([['shop-owner', 'donor', item.id, item.title]]);
  });

  it('sends no notification when the transaction fails to commit', async () => {
    const { service, item, commit, notifications, shops } = approvedExchange();
    const commitError = new Error('commit failed');
    commit.mockRejectedValueOnce(commitError);

    await expect(service[method](auth('collector'), item.id, 'shop')).rejects.toBe(commitError);

    expect(notifications.notifyItemCollected).not.toHaveBeenCalled();
    expect(notifications.notifyDropOff).not.toHaveBeenCalled();
    expect(notifications.notifyDropIn).not.toHaveBeenCalled();
    expect(shops.findOne).not.toHaveBeenCalled();
  });

  it('returns the committed collection when the notification fails', async () => {
    const { service, item, notifications } = approvedExchange();
    notifications.notifyItemCollected.mockRejectedValueOnce(new Error('notification unavailable'));

    await expect(service[method](auth('collector'), item.id, 'shop')).resolves.toMatchObject({
      status: ClaimStatus.COMPLETE, scan_result: 'completed',
    });
  });
});

describe('Custody record on the manual completion path', () => {
  const previous = { flag: process.env.HANDOFF_V2_ENABLED, secret: process.env.HANDOFF_TOKEN_SECRET };
  afterEach(() => {
    if (previous.flag === undefined) delete process.env.HANDOFF_V2_ENABLED; else process.env.HANDOFF_V2_ENABLED = previous.flag;
    if (previous.secret === undefined) delete process.env.HANDOFF_TOKEN_SECRET; else process.env.HANDOFF_TOKEN_SECRET = previous.secret;
  });

  it('writes no custody row while HANDOFF_V2_ENABLED is off', async () => {
    delete process.env.HANDOFF_V2_ENABLED;
    const { service, item, custodyEvents } = approvedExchange();

    await service.completeClaimOutManual(auth('donor'), item.id);

    expect(custodyEvents).toHaveLength(0);
  });

  it('writes exactly one manual custody row, inside the completion, when the flag is on', async () => {
    process.env.HANDOFF_V2_ENABLED = 'true';
    process.env.HANDOFF_TOKEN_SECRET = 'x'.repeat(48);
    const { service, item, custodyEvents } = approvedExchange();

    await service.completeClaimOutManual(auth('donor'), item.id);
    await service.completeClaimOutManual(auth('collector'), item.id);

    expect(custodyEvents).toEqual([[item.id, 'donor', 'collector', 'donor', 'manual', null]]);
  });

  it('records the bound drop-off shop for a donation drop-off', async () => {
    process.env.HANDOFF_V2_ENABLED = 'true';
    process.env.HANDOFF_TOKEN_SECRET = 'x'.repeat(48);
    const { service, item, custodyEvents } = approvedExchange();
    item.dropoffLocationId = KNOWN_SHOP;

    await service.completeClaimOutManual(auth('collector'), item.id, KNOWN_SHOP);

    expect(custodyEvents).toEqual([[item.id, 'donor', 'collector', 'collector', 'manual', KNOWN_SHOP]]);
  });

  it('records method manual and the collector as confirmer when the collector confirms without the donor\'s code', async () => {
    process.env.HANDOFF_V2_ENABLED = 'true';
    process.env.HANDOFF_TOKEN_SECRET = 'x'.repeat(48);
    const { service, item, claim, custodyEvents } = approvedExchange();

    await expect(service.completeClaimOutManual(auth('collector'), item.id)).resolves.toMatchObject({
      id: claim.id, status: ClaimStatus.COMPLETE, scan_result: 'completed',
    });

    expect(custodyEvents).toEqual([[item.id, 'donor', 'collector', 'collector', 'manual', null]]);
  });
});

// Review finding: item_custody_event.shop_id references public.shop, but an item's
// dropoffLocationId is free text. Completion must never fail on that foreign key.
describe.each(['completeClaimOutManual', 'completeClaimOut'] as const)('%s custody shop reference', method => {
  const previous = { flag: process.env.HANDOFF_V2_ENABLED, secret: process.env.HANDOFF_TOKEN_SECRET };
  beforeEach(() => {
    process.env.HANDOFF_V2_ENABLED = 'true';
    process.env.HANDOFF_TOKEN_SECRET = 'x'.repeat(48);
  });
  afterEach(() => {
    if (previous.flag === undefined) delete process.env.HANDOFF_V2_ENABLED; else process.env.HANDOFF_V2_ENABLED = previous.flag;
    if (previous.secret === undefined) delete process.env.HANDOFF_TOKEN_SECRET; else process.env.HANDOFF_TOKEN_SECRET = previous.secret;
  });

  it.each([
    ['a UUID that is not a shop', MISSING_SHOP],
    ['free text that is not a UUID', 'shop-7'],
  ])('completes and records no shop when the drop-off id is %s', async (_label, dropoff) => {
    const { service, item, claim, custodyEvents } = approvedExchange();
    item.dropoffLocationId = dropoff;

    await expect(service[method](auth('collector'), item.id, dropoff)).resolves.toMatchObject({
      status: ClaimStatus.COMPLETE, scan_result: 'completed',
    });

    expect(claim.status).toBe(ClaimStatus.COMPLETE);
    expect(custodyEvents).toEqual([[item.id, 'donor', 'collector', 'collector', method === 'completeClaimOut' ? 'scan' : 'manual', null]]);
  });

  it('records the shop when the drop-off id is an existing shop', async () => {
    const { service, item, custodyEvents } = approvedExchange();
    item.dropoffLocationId = KNOWN_SHOP;

    await service[method](auth('collector'), item.id, KNOWN_SHOP);

    expect(custodyEvents.map((event) => event[5])).toEqual([KNOWN_SHOP]);
  });
});

describe('Custody record on the shop scan path (completeClaimOut)', () => {
  const previous = { flag: process.env.HANDOFF_V2_ENABLED, secret: process.env.HANDOFF_TOKEN_SECRET };
  afterEach(() => {
    if (previous.flag === undefined) delete process.env.HANDOFF_V2_ENABLED; else process.env.HANDOFF_V2_ENABLED = previous.flag;
    if (previous.secret === undefined) delete process.env.HANDOFF_TOKEN_SECRET; else process.env.HANDOFF_TOKEN_SECRET = previous.secret;
  });

  it('writes no custody row while the flag is off', async () => {
    delete process.env.HANDOFF_V2_ENABLED;
    const { service, item, custodyEvents } = approvedExchange();
    item.dropoffLocationId = 'shop';

    await service.completeClaimOut(auth('collector'), item.id, 'shop');

    expect(custodyEvents).toHaveLength(0);
  });

  it('writes one scan custody row with the bound shop when the flag is on, none on retry', async () => {
    process.env.HANDOFF_V2_ENABLED = 'true';
    process.env.HANDOFF_TOKEN_SECRET = 'x'.repeat(48);
    const { service, item, custodyEvents } = approvedExchange();
    item.dropoffLocationId = KNOWN_SHOP;

    await service.completeClaimOut(auth('collector'), item.id, KNOWN_SHOP);
    await service.completeClaimOut(auth('collector'), item.id, KNOWN_SHOP);

    expect(custodyEvents).toEqual([[item.id, 'donor', 'collector', 'collector', 'scan', KNOWN_SHOP]]);
  });

  it('records no shop for a scan of an item without a drop-off shop', async () => {
    process.env.HANDOFF_V2_ENABLED = 'true';
    process.env.HANDOFF_TOKEN_SECRET = 'x'.repeat(48);
    const { service, item, custodyEvents } = approvedExchange();

    await service.completeClaimOut(auth('collector'), item.id, 'any-shop-text');

    expect(custodyEvents).toEqual([[item.id, 'donor', 'collector', 'collector', 'scan', null]]);
  });
});

describe('Handoff completion of a bound claim', () => {
  const binding = { claimId: 'claim', itemId: 'item', collectorId: 'collector', shopId: null };

  it('completes the bound approved claim with the existing side effects and defers notification', async () => {
    const { service, item, claim, manager, scanEvents, rewards, gamification, notifications, builder } = approvedExchange();

    const locked = await service.lockClaimForHandoff(manager, 'claim');
    const outcome = await service.completeLockedHandoffClaim(manager, locked!, binding);

    expect(builder.setLock).toHaveBeenCalledWith('pessimistic_write', undefined, ['claim']);
    expect(outcome.claim).toBe(claim);
    expect(outcome.completedAt).toBeInstanceOf(Date);
    expect(claim.status).toBe(ClaimStatus.COMPLETE);
    expect(item.status).toBe(ItemStatus.COMPLETE);
    expect(scanEvents).toEqual([{ scan_type: 'CLAIM_OUT', shop_id: null, scanned_at: outcome.completedAt }]);
    expect(rewards.awardOnClaimComplete).toHaveBeenCalledTimes(1);
    expect(gamification.recordExchangeCompleted).toHaveBeenCalledTimes(2);
    expect(notifications.notifyItemCollected).not.toHaveBeenCalled();

    await service.notifyHandoffCompletion(outcome.claim, null);
    expect(notifications.notifyItemCollected.mock.calls).toEqual([['donor', 'collector', item.id, item.title]]);
  });

  it.each([
    ['already complete', (claim: Claim) => { claim.status = ClaimStatus.COMPLETE; }],
    ['pending approval', (claim: Claim) => { claim.status = ClaimStatus.PENDING_APPROVAL; }],
    ['cancelled', (claim: Claim) => { claim.status = ClaimStatus.CANCELLED; }],
    ['re-assigned to another collector', (claim: Claim) => { claim.item.approvedCollectorId = 'outsider'; }],
    ['for a different item', (claim: Claim) => { claim.item.id = 'other-item'; }],
    ['moved to a drop-off shop', (claim: Claim) => { claim.item.dropoffLocationId = 'shop'; }],
  ])('rejects a claim that is %s with a 409 and no side effects', async (_label, mutate) => {
    const { service, claim, manager, scanEvents, rewards, claimRepo } = approvedExchange();
    mutate(claim);

    await expect(service.completeLockedHandoffClaim(manager, claim, binding)).rejects.toBeInstanceOf(ConflictException);

    expect(claimRepo.save).not.toHaveBeenCalled();
    expect(scanEvents).toHaveLength(0);
    expect(rewards.awardOnClaimComplete).not.toHaveBeenCalled();
  });

  it('passes the bound shop to the scan event for a drop-off handoff', async () => {
    const { service, claim, manager, scanEvents } = approvedExchange();
    claim.item.dropoffLocationId = 'shop';

    await service.completeLockedHandoffClaim(manager, claim, { ...binding, shopId: 'shop' });

    expect(scanEvents.map((event) => event.shop_id)).toEqual(['shop']);
  });
});

describe('Handoff claim lookup for issuance', () => {
  it('locks only the approved claim of the collector the item is reserved for', async () => {
    const { service, manager, builder, claim } = approvedExchange();

    await expect(service.lockApprovedClaimForItem(manager, 'item')).resolves.toBe(claim);

    expect(builder.setLock).toHaveBeenCalledWith('pessimistic_write', undefined, ['claim']);
    expect(builder.where).toHaveBeenCalledWith('item.id = :itemId', { itemId: 'item' });
    expect(builder.andWhere).toHaveBeenCalledWith('claim.status = :approved', { approved: ClaimStatus.APPROVED });
    expect(builder.andWhere).toHaveBeenCalledWith('collector.id = item.approvedCollectorId');
  });
});

describe('Partner completion is limited to drop-offs at the partner’s own shop', () => {
  const SHOP = '33333333-3333-4333-8333-333333333333';
  const partner = (sub: string) => ({ sub, roles: [RoleCode.PARTNER] });

  function withActors() {
    const setup = approvedExchange();
    const extra = [
      { id: 'shop-owner', status: UserStatus.ACTIVE },
      { id: 'other-partner', status: UserStatus.ACTIVE },
    ];
    const original = setup.service['users'].findOne as jest.Mock;
    (setup.service['users'] as unknown as { findOne: jest.Mock }).findOne = jest.fn(async (query: { where: { id: string } }) =>
      extra.find(actor => actor.id === query.where.id) ?? original(query));
    return setup;
  }

  it.each(['completeClaimOutManual', 'completeClaimOut'] as const)(
    '%s: a partner cannot complete another person’s exchange claim',
    async method => {
      const { service, item, claim, claimRepo, rewards } = withActors();
      await expect(service[method](partner('other-partner'), item.id, SHOP)).rejects.toBeInstanceOf(ForbiddenException);
      expect(claim.status).toBe(ClaimStatus.APPROVED);
      expect(claimRepo.save).not.toHaveBeenCalled();
      expect(rewards.awardOnClaimComplete).not.toHaveBeenCalled();
    },
  );

  it.each(['completeClaimOutManual', 'completeClaimOut'] as const)(
    '%s: a partner cannot complete a drop-off at a shop they do not own',
    async method => {
      const { service, item, claim, shops } = withActors();
      item.dropoffLocationId = SHOP;
      shops.findOne.mockResolvedValue({ id: SHOP, owner: { id: 'shop-owner' } });
      await expect(service[method](partner('other-partner'), item.id, SHOP)).rejects.toBeInstanceOf(ForbiddenException);
      expect(claim.status).toBe(ClaimStatus.APPROVED);
    },
  );

  it.each(['completeClaimOutManual', 'completeClaimOut'] as const)(
    '%s: the partner who owns the drop-off shop can still complete it',
    async method => {
      const { service, item, claim, shops } = withActors();
      item.dropoffLocationId = SHOP;
      shops.findOne.mockResolvedValue({ id: SHOP, owner: { id: 'shop-owner' } });
      await expect(service[method](partner('shop-owner'), item.id, SHOP)).resolves.toMatchObject({ status: ClaimStatus.COMPLETE });
      expect(claim.status).toBe(ClaimStatus.COMPLETE);
    },
  );
});


describe('Completion response measurement coverage', () => {
  it.each([0, 2.5, null])('manual completion preserves actual weight %s and category on first/retry', async weight => {
    const { service, item } = approvedExchange();
    item.category = 'furniture'; item.weightKg = weight;
    const first = await service.completeClaimOutManual(auth('collector'), item.id);
    const repeat = await service.completeClaimOutManual(auth('collector'), item.id);
    expect(first).toMatchObject({ category: 'furniture', weight_kg: weight, scan_result: 'completed' });
    expect(repeat).toMatchObject({ category: 'furniture', weight_kg: weight, scan_result: 'already_completed' });
  });
  it('does not invent a weight for invalid stored measurements', async () => {
    const { service, item } = approvedExchange(); item.weightKg = -1;
    expect(await service.completeClaimOutManual(auth('collector'), item.id)).toMatchObject({ weight_kg: null });
  });
});
