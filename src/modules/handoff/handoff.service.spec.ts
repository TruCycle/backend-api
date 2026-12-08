import { ConflictException, HttpException } from '@nestjs/common';
import { EntityManager, Repository } from 'typeorm';

import { Claim, ClaimStatus } from '../claims/claim.entity';
import { ClaimsService } from '../claims/claims.service';
import { Item, ItemPickupOption, ItemStatus } from '../items/item.entity';
import { Shop } from '../shops/shop.entity';
import { RoleCode } from '../users/role.entity';
import { User, UserStatus } from '../users/user.entity';

import { hashHandoffCode, hashHandoffToken } from './handoff-crypto';
import { HandoffService } from './handoff.service';

const SECRET = 'k'.repeat(48);
const ITEM_ID = '0b9f3c7e-4a51-4c1a-9d33-0f1a2b3c4d5e';
const SHOP_ID = '7d2c1b0a-9e8f-4d6c-8b5a-3f2e1d0c9b8a';

type TokenRow = {
  id: string; item_id: string; claim_id: string; donor_id: string; collector_id: string; shop_id: string | null;
  token_hash: string; code_hash: string; failed_attempts: number; expires_at: Date;
  used_at: Date | null; used_by: string | null; invalidated_at: Date | null; created_at: Date;
};

function world(options: { dropoff?: boolean } = {}) {
  const users = new Map<string, { id: string; status: UserStatus }>(
    ['donor', 'collector', 'stranger', 'shop-owner'].map((id) => [id, { id, status: UserStatus.ACTIVE }]),
  );
  const item = Object.assign(new Item(), {
    id: ITEM_ID,
    title: 'Bicycle',
    donor: users.get('donor'),
    approvedCollectorId: 'collector',
    status: ItemStatus.ACTIVE,
    pickupOption: options.dropoff ? ItemPickupOption.DONATE : ItemPickupOption.EXCHANGE,
    dropoffLocationId: options.dropoff ? SHOP_ID : null,
  });
  const claim = Object.assign(new Claim(), { id: 'claim', item, collector: users.get('collector'), status: ClaimStatus.APPROVED });
  const shop = { id: SHOP_ID, active: true, owner: users.get('shop-owner') };
  const shops = new Map<string, typeof shop>([[SHOP_ID, shop]]);

  let tokens: TokenRow[] = [];
  let insertFailure: Error | null = null;
  const custody: unknown[][] = [];
  const committed: string[] = [];

  const manager = {
    getRepository(entity: unknown) {
      if (entity === Item) return { findOne: jest.fn(async ({ where }: any) => (where.id === item.id ? item : null)) };
      if (entity === User) return { findOne: jest.fn(async ({ where }: any) => users.get(where.id) ?? null) };
      if (entity === Shop) return { findOne: jest.fn(async ({ where }: any) => shops.get(where.id) ?? null) };
      throw new Error('Unexpected repository');
    },
    async query(sql: string, params: any[]) {
      if (sql.startsWith('UPDATE public.handoff_token SET invalidated_at')) {
        tokens.filter((row) => row.item_id === params[0] && !row.used_at && !row.invalidated_at)
          .forEach((row) => { row.invalidated_at = params[1]; });
        return [];
      }
      if (sql.startsWith('INSERT INTO public.handoff_token')) {
        if (insertFailure) { const failure = insertFailure; insertFailure = null; throw failure; }
        const [id, item_id, claim_id, donor_id, collector_id, shop_id, token_hash, code_hash, expires_at, created_at] = params;
        tokens.push({ id, item_id, claim_id, donor_id, collector_id, shop_id, token_hash, code_hash, expires_at, created_at,
          failed_attempts: 0, used_at: null, used_by: null, invalidated_at: null });
        return [];
      }
      if (sql.startsWith('SELECT') && sql.includes('WHERE token_hash = $1')) {
        return tokens.filter((row) => row.token_hash === params[0]).map((row) => ({ ...row }));
      }
      if (sql.startsWith('SELECT') && sql.includes('WHERE item_id = $1 ORDER BY created_at DESC LIMIT 1')) {
        return tokens.filter((row) => row.item_id === params[0]).slice(-1).map((row) => ({ ...row }));
      }
      if (sql.startsWith('SELECT') && sql.includes('WHERE id = $1 FOR UPDATE')) {
        return tokens.filter((row) => row.id === params[0]).map((row) => ({ ...row }));
      }
      if (sql.startsWith('UPDATE public.handoff_token SET failed_attempts = failed_attempts + 1')) {
        tokens.filter((row) => row.id === params[0]).forEach((row) => { row.failed_attempts += 1; });
        return [];
      }
      if (sql.startsWith('UPDATE public.handoff_token SET used_at')) {
        tokens.filter((row) => row.id === params[0]).forEach((row) => { row.used_at = params[1]; row.used_by = params[2]; });
        return [];
      }
      if (sql.startsWith('INSERT INTO public.item_custody_event')) {
        expect(params[0]).toMatch(/^[0-9a-f-]{36}$/);
        custody.push(params.slice(1));
        return [];
      }
      throw new Error(`Unexpected handoff query: ${sql}`);
    },
  } as unknown as EntityManager;

  const itemRepo = {
    manager: {
      transaction: async <T>(work: (transaction: EntityManager) => Promise<T>): Promise<T> => {
        const snapshot = tokens.map((row) => ({ ...row }));
        const custodyLength = custody.length;
        try {
          const result = await work(manager);
          committed.push('commit');
          return result;
        } catch (error) {
          tokens = snapshot;
          custody.length = custodyLength;
          throw error;
        }
      },
    },
  };

  const completedAt = new Date('2026-12-02T10:00:00Z');
  const claims = {
    lockApprovedClaimForItem: jest.fn(async (_manager: EntityManager, itemId: string) =>
      (itemId === item.id && claim.status === ClaimStatus.APPROVED ? claim : null)),
    lockClaimForHandoff: jest.fn(async (_manager: EntityManager, claimId: string) => (claimId === claim.id ? claim : null)),
    completeLockedHandoffClaim: jest.fn(async () => {
      if (claim.status !== ClaimStatus.APPROVED) throw new ConflictException('Claim is not eligible for completion');
      claim.status = ClaimStatus.COMPLETE;
      return { claim, completedAt };
    }),
    notifyHandoffCompletion: jest.fn(async () => {
      expect(committed.length).toBeGreaterThan(0);
    }),
  };

  const service = new HandoffService(itemRepo as unknown as Repository<Item>, claims as unknown as ClaimsService);
  return { service, item, claim, claims, shops, users, custody, completedAt, getTokens: () => tokens, failNextInsert: (error: Error) => { insertFailure = error; } };
}

const as = (sub: string) => ({ sub, roles: [RoleCode.CUSTOMER] });

async function expectHandoffError(promise: Promise<unknown>, status: number, code: string) {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(HttpException);
  const http = error as HttpException;
  expect(http.getStatus()).toBe(status);
  expect(http.getResponse()).toMatchObject({ code });
}

describe('Handoff v2 service', () => {
  const previous = { flag: process.env.HANDOFF_V2_ENABLED, secret: process.env.HANDOFF_TOKEN_SECRET, ttl: process.env.HANDOFF_TOKEN_TTL_SECONDS };
  beforeEach(() => {
    process.env.HANDOFF_V2_ENABLED = 'true';
    process.env.HANDOFF_TOKEN_SECRET = SECRET;
    delete process.env.HANDOFF_TOKEN_TTL_SECONDS;
  });
  afterAll(() => {
    for (const [key, value] of [['HANDOFF_V2_ENABLED', previous.flag], ['HANDOFF_TOKEN_SECRET', previous.secret], ['HANDOFF_TOKEN_TTL_SECONDS', previous.ttl]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  describe('issuing', () => {
    it('lets the donor issue a ten-minute token bound to the approved collector, storing digests only', async () => {
      const { service, getTokens } = world();
      const before = Date.now();

      const issued = await service.issue(as('donor'), ITEM_ID);

      expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(issued.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
      expect(issued.url).toBe(`https://trucycle.co.uk/handoff#${issued.token}`);
      const expiresAt = Date.parse(issued.expires_at);
      expect(expiresAt - before).toBeGreaterThanOrEqual(600_000);
      expect(expiresAt - Date.now()).toBeLessThanOrEqual(600_000);

      const [row] = getTokens();
      expect(row).toMatchObject({ item_id: ITEM_ID, claim_id: 'claim', donor_id: 'donor', collector_id: 'collector', shop_id: null });
      expect(row.token_hash).toBe(hashHandoffToken(SECRET, issued.token));
      expect(row.code_hash).toBe(hashHandoffCode(SECRET, row.id, issued.code));
      expect(JSON.stringify(row)).not.toContain(issued.token);
      expect(JSON.stringify(row)).not.toContain(issued.code);
    });

    it('honours HANDOFF_TOKEN_TTL_SECONDS', async () => {
      process.env.HANDOFF_TOKEN_TTL_SECONDS = '120';
      const { service } = world();
      const issued = await service.issue(as('donor'), ITEM_ID);
      expect(Date.parse(issued.expires_at) - Date.now()).toBeLessThanOrEqual(120_000);
      expect(Date.parse(issued.expires_at) - Date.now()).toBeGreaterThan(100_000);
    });

    it('invalidates earlier unused tokens when a new one is issued', async () => {
      const { service } = world();
      const first = await service.issue(as('donor'), ITEM_ID);
      const second = await service.issue(as('donor'), ITEM_ID);

      await expectHandoffError(service.complete(as('collector'), { token: first.token }), 410, 'EXPIRED_OR_USED');
      await expectHandoffError(service.complete(as('collector'), { item_id: ITEM_ID, code: first.code === second.code ? 'ZZZZZZ' : first.code }), 404, 'NOT_FOUND');
      await expect(service.complete(as('collector'), { token: second.token })).resolves.toMatchObject({ status: 'completed' });
    });

    it.each(['collector', 'stranger', 'shop-owner'])('refuses to issue for %s, who is not the donor', async (caller) => {
      const { service, getTokens } = world();
      await expectHandoffError(service.issue(as(caller), ITEM_ID), 403, 'WRONG_ACCOUNT');
      expect(getTokens()).toHaveLength(0);
    });

    it('returns NOT_FOUND for an unknown item and 409 without an approved claim', async () => {
      const { service, claim } = world();
      await expectHandoffError(service.issue(as('donor'), '11111111-1111-4111-8111-111111111111'), 404, 'NOT_FOUND');
      claim.status = ClaimStatus.PENDING_APPROVAL;
      await expectHandoffError(service.issue(as('donor'), ITEM_ID), 409, 'CLAIM_NOT_APPROVED');
    });

    it('scopes a drop-off item to its shop and refuses when the shop has no owner', async () => {
      const { service, getTokens, shops } = world({ dropoff: true });
      await service.issue(as('donor'), ITEM_ID);
      expect(getTokens()[0]).toMatchObject({ shop_id: SHOP_ID, collector_id: 'collector' });

      shops.clear();
      await expectHandoffError(service.issue(as('donor'), ITEM_ID), 409, 'SHOP_UNAVAILABLE');
    });

    it('refuses to issue for an inactive drop-off shop', async () => {
      const { service, shops, getTokens } = world({ dropoff: true });
      shops.get(SHOP_ID)!.active = false;
      await expectHandoffError(service.issue(as('donor'), ITEM_ID), 409, 'SHOP_UNAVAILABLE');
      expect(getTokens()).toHaveLength(0);
    });

    it('maps a concurrent-issue unique violation to 409 CLAIM_CONFLICT', async () => {
      const { service, failNextInsert } = world();
      failNextInsert(Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' }));
      await expectHandoffError(service.issue(as('donor'), ITEM_ID), 409, 'CLAIM_CONFLICT');
    });

    it('does not hide other insert failures', async () => {
      const { service, failNextInsert } = world();
      const failure = Object.assign(new Error('connection lost'), { code: '08006' });
      failNextInsert(failure);
      await expect(service.issue(as('donor'), ITEM_ID)).rejects.toBe(failure);
    });

    it('refuses inactive donors', async () => {
      const { service, users } = world();
      users.get('donor')!.status = UserStatus.SUSPENDED;
      await expectHandoffError(service.issue(as('donor'), ITEM_ID), 403, 'WRONG_ACCOUNT');
    });
  });

  describe('completing by QR token', () => {
    it('completes once for the approved collector, records custody and notifies after commit', async () => {
      const { service, claims, custody, getTokens, completedAt } = world();
      const { token } = await service.issue(as('donor'), ITEM_ID);

      const result = await service.complete(as('collector'), { token });

      expect(result).toEqual({
        status: 'completed', item_id: ITEM_ID, claim_id: 'claim', completed_at: completedAt.toISOString(), method: 'qr',
      });
      expect(claims.completeLockedHandoffClaim).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
        claimId: 'claim', itemId: ITEM_ID, collectorId: 'collector', shopId: null,
      });
      expect(getTokens()[0]).toMatchObject({ used_by: 'collector' });
      expect(getTokens()[0].used_at).toBeInstanceOf(Date);
      expect(custody).toEqual([[ITEM_ID, 'donor', 'collector', 'collector', 'qr', null]]);
      expect(claims.notifyHandoffCompletion).toHaveBeenCalledTimes(1);
    });

    it('rejects a replay with 410 without re-running completion', async () => {
      const { service, claims, custody } = world();
      const { token } = await service.issue(as('donor'), ITEM_ID);
      await service.complete(as('collector'), { token });

      await expectHandoffError(service.complete(as('collector'), { token }), 410, 'EXPIRED_OR_USED');
      expect(claims.completeLockedHandoffClaim).toHaveBeenCalledTimes(1);
      expect(custody).toHaveLength(1);
    });

    it('rejects an expired token with 410', async () => {
      const { service, getTokens, claims } = world();
      const { token } = await service.issue(as('donor'), ITEM_ID);
      getTokens()[0].expires_at = new Date(Date.now() - 1);

      await expectHandoffError(service.complete(as('collector'), { token }), 410, 'EXPIRED_OR_USED');
      expect(claims.completeLockedHandoffClaim).not.toHaveBeenCalled();
    });

    it.each(['donor', 'stranger', 'shop-owner'])('refuses %s with WRONG_ACCOUNT and leaves the token usable', async (caller) => {
      const { service, getTokens } = world();
      const { token } = await service.issue(as('donor'), ITEM_ID);

      await expectHandoffError(service.complete(as(caller), { token }), 403, 'WRONG_ACCOUNT');
      expect(getTokens()[0].used_at).toBeNull();
      await expect(service.complete(as('collector'), { token })).resolves.toMatchObject({ status: 'completed' });
    });

    it('returns NOT_FOUND for an unknown token', async () => {
      const { service } = world();
      await expectHandoffError(service.complete(as('collector'), { token: 'A'.repeat(43) }), 404, 'NOT_FOUND');
    });

    it('rolls back token use and custody when the claim completion conflicts', async () => {
      const { service, claim, getTokens, custody } = world();
      const { token } = await service.issue(as('donor'), ITEM_ID);
      claim.status = ClaimStatus.COMPLETE;

      await expectHandoffError(service.complete(as('collector'), { token }), 409, 'CLAIM_CONFLICT');
      expect(getTokens()[0].used_at).toBeNull();
      expect(custody).toHaveLength(0);
    });

    it('refuses completion at a shop that has been deactivated since issue', async () => {
      const { service, shops, getTokens, claims } = world({ dropoff: true });
      const { token } = await service.issue(as('donor'), ITEM_ID);
      shops.get(SHOP_ID)!.active = false;

      await expectHandoffError(service.complete(as('shop-owner'), { token }), 409, 'SHOP_UNAVAILABLE');
      expect(getTokens()[0].used_at).toBeNull();
      expect(claims.completeLockedHandoffClaim).not.toHaveBeenCalled();
    });

    it('lets only the owner of the bound shop complete a drop-off handoff', async () => {
      const { service, custody } = world({ dropoff: true });
      const { token } = await service.issue(as('donor'), ITEM_ID);

      await expectHandoffError(service.complete(as('collector'), { token }), 403, 'WRONG_ACCOUNT');
      await expect(service.complete(as('shop-owner'), { token })).resolves.toMatchObject({ method: 'qr' });
      expect(custody).toEqual([[ITEM_ID, 'donor', 'collector', 'shop-owner', 'qr', SHOP_ID]]);
    });
  });

  describe('completing by typed code', () => {
    it('completes with the code for the bound item', async () => {
      const { service, custody } = world();
      const { code } = await service.issue(as('donor'), ITEM_ID);

      await expect(service.complete(as('collector'), { item_id: ITEM_ID, code: code.toLowerCase() }))
        .resolves.toMatchObject({ status: 'completed', method: 'code', claim_id: 'claim' });
      expect(custody).toEqual([[ITEM_ID, 'donor', 'collector', 'collector', 'code', null]]);
    });

    it('locks the code after five wrong attempts, persisting each miss', async () => {
      const { service, getTokens, claims } = world();
      const { code, token } = await service.issue(as('donor'), ITEM_ID);
      const wrong = code === 'ZZZZZZ' ? 'YYYYYY' : 'ZZZZZZ';

      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await expectHandoffError(service.complete(as('collector'), { item_id: ITEM_ID, code: wrong }), 404, 'NOT_FOUND');
        expect(getTokens()[0].failed_attempts).toBe(attempt);
      }
      await expectHandoffError(service.complete(as('collector'), { item_id: ITEM_ID, code }), 429, 'TOO_MANY_ATTEMPTS');
      expect(claims.completeLockedHandoffClaim).not.toHaveBeenCalled();
      await expect(service.complete(as('collector'), { token })).resolves.toMatchObject({ method: 'qr' });
    });

    it('does not let a non-party burn attempts', async () => {
      const { service, getTokens } = world();
      const { code } = await service.issue(as('donor'), ITEM_ID);

      for (let attempt = 0; attempt < 6; attempt += 1) {
        await expectHandoffError(service.complete(as('stranger'), { item_id: ITEM_ID, code: 'ZZZZZZ' }), 404, 'NOT_FOUND');
      }
      expect(getTokens()[0].failed_attempts).toBe(0);
      await expect(service.complete(as('collector'), { item_id: ITEM_ID, code })).resolves.toMatchObject({ method: 'code' });
    });

    it.each(['stranger', 'donor', 'shop-owner'])(
      'gives non-party %s the same 404 whether or not a code was ever issued for the item',
      async (caller) => {
        const { service } = world();
        await expectHandoffError(service.complete(as(caller), { item_id: ITEM_ID, code: 'ABC234' }), 404, 'NOT_FOUND');
        const { code } = await service.issue(as('donor'), ITEM_ID);
        await expectHandoffError(service.complete(as(caller), { item_id: ITEM_ID, code }), 404, 'NOT_FOUND');
        await expectHandoffError(service.complete(as(caller), { item_id: ITEM_ID, code: 'ZZZZZZ' }), 404, 'NOT_FOUND');
      },
    );

    it('returns NOT_FOUND when the item has no handoff code', async () => {
      const { service } = world();
      await expectHandoffError(service.complete(as('collector'), { item_id: ITEM_ID, code: 'ABC234' }), 404, 'NOT_FOUND');
    });
  });

  it.each([
    [{}],
    [{ token: 'A'.repeat(43), item_id: ITEM_ID, code: 'ABC234' }],
    [{ item_id: ITEM_ID }],
    [{ code: 'ABC234' }],
    [{ item_id: ITEM_ID, code: 'ABC10O' }],
  ])('rejects a malformed completion body %j with 400', async (body) => {
    const { service } = world();
    await expectHandoffError(service.complete(as('collector'), body), 400, 'INVALID_REQUEST');
  });

  it('rejects inactive callers before touching the token', async () => {
    const { service, users, getTokens } = world();
    const { token } = await service.issue(as('donor'), ITEM_ID);
    users.get('collector')!.status = UserStatus.SUSPENDED;

    await expectHandoffError(service.complete(as('collector'), { token }), 403, 'WRONG_ACCOUNT');
    expect(getTokens()[0].used_at).toBeNull();
  });
});
