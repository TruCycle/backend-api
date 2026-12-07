import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { Claim, ClaimStatus } from '../claims/claim.entity';
import { User } from '../users/user.entity';

import { ReviewsModule } from './reviews.module';
import { ReviewsService } from './reviews.service';
import { UserReview } from './user-review.entity';

type ClaimRow = { donorId: string; collectorId: string; status: ClaimStatus };

const HANDOFF_MESSAGE = "You can review someone after you've completed a handoff with them";

function setup(claimRows: ClaimRow[], existingReviews = 0, saveError?: unknown) {
  const people: Record<string, User> = {
    reviewer: Object.assign(new User(), { id: 'reviewer', email: 'secret.local@example.test', firstName: null, lastName: null }),
    target: Object.assign(new User(), { id: 'target', email: 'target@example.test', firstName: 'Tia', lastName: 'Target' }),
  };
  const users = { findOne: jest.fn(async ({ where }: { where: { id: string } }) => people[where.id] ?? null) };
  const queries: { conditions: string[]; params: Record<string, unknown> }[] = [];
  const claims = {
    createQueryBuilder: jest.fn(() => {
      const query = { conditions: [] as string[], params: {} as Record<string, unknown> };
      queries.push(query);
      type Builder = { innerJoin: jest.Mock; where: jest.Mock; andWhere: jest.Mock; getCount: jest.Mock };
      const builder: Builder = {
        innerJoin: jest.fn((): Builder => builder),
        where: jest.fn((sql: string, params: Record<string, unknown> = {}): Builder => {
          query.conditions.push(sql); Object.assign(query.params, params); return builder;
        }),
        andWhere: jest.fn((sql: string, params: Record<string, unknown> = {}): Builder => {
          query.conditions.push(sql); Object.assign(query.params, params); return builder;
        }),
        getCount: jest.fn(async () => {
          const { status, reviewerId, targetId } = query.params;
          return claimRows.filter((row) => row.status === status && (
            (row.donorId === reviewerId && row.collectorId === targetId) ||
            (row.donorId === targetId && row.collectorId === reviewerId))).length;
        }),
      };
      return builder;
    }),
  };
  const reviews = {
    count: jest.fn(async () => existingReviews),
    findOne: jest.fn(async () => (existingReviews > 0 ? { id: 'existing' } : null)),
    create: jest.fn((value: Partial<UserReview>) => value),
    save: jest.fn(async (value: Partial<UserReview>) => {
      if (saveError) throw saveError;
      return { ...value, id: 'new-review', createdAt: new Date('2026-01-01T00:00:00Z') };
    }),
  };
  return { users, claims, reviews, queries };
}

async function serviceFor(mocks: ReturnType<typeof setup>) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      ReviewsService,
      { provide: getRepositoryToken(UserReview), useValue: mocks.reviews },
      { provide: getRepositoryToken(User), useValue: mocks.users },
      { provide: getRepositoryToken(Claim), useValue: mocks.claims },
    ],
  }).compile();
  return moduleRef.get(ReviewsService);
}

const dto = { targetUserId: 'target', rating: 4, comment: 'Smooth pickup' };

describe('Review integrity (SEC-TC-REL-14)', () => {
  it('rejects a review when no claim links the two accounts', async () => {
    const mocks = setup([]);
    const service = await serviceFor(mocks);
    const attempt = service.create('reviewer', dto);
    await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.create('reviewer', dto)).rejects.toThrow(HANDOFF_MESSAGE);
    expect(mocks.reviews.save).not.toHaveBeenCalled();
  });

  it.each([ClaimStatus.PENDING_APPROVAL, ClaimStatus.APPROVED, ClaimStatus.REJECTED, ClaimStatus.CANCELLED])(
    'rejects when the only linking claim is %s', async (status) => {
      const mocks = setup([{ donorId: 'reviewer', collectorId: 'target', status }]);
      const service = await serviceFor(mocks);
      await expect(service.create('reviewer', dto)).rejects.toThrow(HANDOFF_MESSAGE);
      expect(mocks.queries.some((q) => q.params.status === ClaimStatus.COMPLETE)).toBe(true);
      expect(mocks.reviews.save).not.toHaveBeenCalled();
    });

  it('rejects a completed claim between unrelated accounts', async () => {
    const mocks = setup([{ donorId: 'reviewer', collectorId: 'someone-else', status: ClaimStatus.COMPLETE }]);
    const service = await serviceFor(mocks);
    await expect(service.create('reviewer', dto)).rejects.toThrow(HANDOFF_MESSAGE);
  });

  it.each([
    ['reviewer donated, target collected', { donorId: 'reviewer', collectorId: 'target' }],
    ['target donated, reviewer collected', { donorId: 'target', collectorId: 'reviewer' }],
  ])('accepts a review after a completed handoff (%s)', async (_label, pair) => {
    const mocks = setup([{ ...pair, status: ClaimStatus.COMPLETE }]);
    const service = await serviceFor(mocks);
    await expect(service.create('reviewer', dto)).resolves.toMatchObject({ id: 'new-review' });
    expect(mocks.reviews.save).toHaveBeenCalledTimes(1);
  });

  it('rejects a second review when reviews already match completed claims', async () => {
    const mocks = setup([{ donorId: 'reviewer', collectorId: 'target', status: ClaimStatus.COMPLETE }], 1);
    const service = await serviceFor(mocks);
    await expect(service.create('reviewer', dto)).rejects.toBeInstanceOf(ForbiddenException);
    expect(mocks.reviews.save).not.toHaveBeenCalled();
  });

  it('allows one review per pair even with two completed handoffs', async () => {
    const mocks = setup([
      { donorId: 'reviewer', collectorId: 'target', status: ClaimStatus.COMPLETE },
      { donorId: 'target', collectorId: 'reviewer', status: ClaimStatus.COMPLETE },
    ], 1);
    const service = await serviceFor(mocks);
    await expect(service.create('reviewer', dto)).rejects.toBeInstanceOf(ForbiddenException);
    expect(mocks.reviews.save).not.toHaveBeenCalled();
  });
});

describe('Review race and probing hardening', () => {
  it('maps a concurrent unique-constraint violation (23505) to 403, not 500', async () => {
    const mocks = setup([{ donorId: 'reviewer', collectorId: 'target', status: ClaimStatus.COMPLETE }], 0,
      Object.assign(new Error('duplicate key value violates unique constraint "uq_reviewer_target"'), { code: '23505' }));
    const service = await serviceFor(mocks);
    const attempt = service.create('reviewer', dto);
    await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.create('reviewer', dto)).rejects.toThrow('You have already reviewed this user');
  });

  it('rethrows other save errors unchanged', async () => {
    const failure = Object.assign(new Error('connection lost'), { code: '08006' });
    const mocks = setup([{ donorId: 'reviewer', collectorId: 'target', status: ClaimStatus.COMPLETE }], 0, failure);
    const service = await serviceFor(mocks);
    await expect(service.create('reviewer', dto)).rejects.toBe(failure);
  });

  it('returns the same 403 for an unknown target as for a real one (no existence probe)', async () => {
    const mocks = setup([]);
    const service = await serviceFor(mocks);
    const unknown = { ...dto, targetUserId: 'no-such-user' };
    const attempt = service.create('reviewer', unknown);
    await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.create('reviewer', unknown)).rejects.toThrow(HANDOFF_MESSAGE);
  });

  it('still rejects self-review with 400', async () => {
    const mocks = setup([]);
    const service = await serviceFor(mocks);
    await expect(service.create('reviewer', { ...dto, targetUserId: 'reviewer' })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('Public reviewer name (SEC-TC-REL-15)', () => {
  function listWith(reviewer: Partial<User>) {
    const reviewerUser = Object.assign(new User(), { id: 'reviewer', email: 'secret.local@example.test', ...reviewer });
    const row = { id: 'r1', rating: '5.0', comment: null, reviewerUser, createdAt: new Date('2026-01-01T00:00:00Z') };
    const aggregate = { select: jest.fn(), addSelect: jest.fn(), where: jest.fn(), groupBy: jest.fn(),
      getRawOne: jest.fn(async () => ({ avg_rating: 5, reviews_count: '1' })) };
    for (const key of ['select', 'addSelect', 'where', 'groupBy'] as const) aggregate[key].mockReturnValue(aggregate);
    const reviews = { find: jest.fn(async () => [row]), createQueryBuilder: jest.fn(() => aggregate) };
    const users = { findOne: jest.fn(async () => ({ id: 'target' })) };
    return Test.createTestingModule({
      providers: [
        ReviewsService,
        { provide: getRepositoryToken(UserReview), useValue: reviews },
        { provide: getRepositoryToken(User), useValue: users },
        { provide: getRepositoryToken(Claim), useValue: {} },
      ],
    }).compile().then((moduleRef) => moduleRef.get(ReviewsService).listForUser('target'));
  }

  it.each([
    ['no name', { firstName: null, lastName: null }],
    ['last name only', { firstName: null, lastName: 'Surname' }],
    ['whitespace first name', { firstName: '   ', lastName: null }],
  ])('uses "Community member" and never the email for %s', async (_label, names) => {
    const result = await listWith(names);
    expect(result.reviews[0].reviewer).toEqual({ id: 'reviewer', name: 'Community member' });
    expect(JSON.stringify(result)).not.toMatch(/secret|example\.test/);
  });

  it('uses the first name only when set', async () => {
    const result = await listWith({ firstName: ' Jane ', lastName: 'Doe' });
    expect(result.reviews[0].reviewer.name).toBe('Jane');
    expect(JSON.stringify(result)).not.toMatch(/Doe|secret/);
  });
});

describe('Reviews module wiring', () => {
  it('registers the Claim repository the service now depends on', () => {
    const imports = (Reflect.getMetadata('imports', ReviewsModule) ?? []) as { providers?: { provide?: unknown }[] }[];
    const tokens = imports.flatMap((entry) => (entry.providers ?? []).map((provider) => provider.provide));
    expect(tokens).toContain(getRepositoryToken(Claim));
  });
});
