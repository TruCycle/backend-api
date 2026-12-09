import {
  BadRequestException, ConflictException, ExecutionContext, ForbiddenException, Logger, NotFoundException,
  RequestMethod, ServiceUnavailableException, UnauthorizedException,
} from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { Repository } from 'typeorm';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RoleCode } from '../users/role.entity';
import { User, UserStatus } from '../users/user.entity';

import { QaFixtureCleanupEnabledGuard, readQaFixtureConfig } from './qa-fixtures.config';
import { QaFixturesController } from './qa-fixtures.controller';
import { QaFixturesService } from './qa-fixtures.service';

const QA_A = '00000000-0000-4000-8000-00000000000a';
const QA_B = '00000000-0000-4000-8000-00000000000b';
const ADMIN_ID = '00000000-0000-4000-8000-0000000000ad';
const CUTOFF = '2026-11-01T00:00:00Z';
const BEFORE = new Date('2026-10-15T10:00:00Z');
const AFTER = new Date('2026-11-02T10:00:00Z');

function userWith(id: string, roles: RoleCode[], status = UserStatus.ACTIVE) {
  return Object.assign(new User(), {
    id, email: `${id}@example.invalid`, status, userRoles: roles.map((code) => ({ role: { code } })),
  });
}

type Rows = Record<string, unknown>[];

describe('QA fixture cleanup (admin only, flag gated)', () => {
  let originalEnvironment: NodeJS.ProcessEnv;
  let rows: Record<string, Rows>;
  let sqlLog: { tag: string; sql: string; params: unknown[] }[];
  let logs: jest.SpyInstance[];
  const usersRepo = { findOne: jest.fn(), delete: jest.fn() };
  const transaction = jest.fn();
  const query = jest.fn();
  const manager = {
    query,
    transaction,
    getRepository: (entity: unknown) => (entity === User ? usersRepo : undefined),
  };
  let service: QaFixturesService;

  function tagOf(sql: string) {
    const match = /\/\* qa:(\w+) \*\//.exec(sql);
    if (!match) throw new Error(`untagged SQL: ${sql}`);
    return match[1];
  }

  function allLogText() {
    return JSON.stringify(logs.map((spy) => spy.mock.calls));
  }

  function auditEntries() {
    return logs.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])))
      .filter((line) => line.includes('qa_fixture_cleanup'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  function expectNothingRemoved() {
    expect(usersRepo.delete).not.toHaveBeenCalled();
    expect(sqlLog.filter((entry) => /^\s*(\/\*.*?\*\/\s*)?(DELETE|UPDATE|INSERT)/i.test(entry.sql))).toEqual([]);
  }

  beforeEach(() => {
    jest.resetAllMocks();
    originalEnvironment = { ...process.env };
    process.env.QA_FIXTURE_CLEANUP_ENABLED = 'true';
    process.env.QA_FIXTURE_EMAILS = ' QA.Donor@Example.invalid , qa.collector@example.invalid ';
    process.env.QA_FIXTURE_CREATED_BEFORE = CUTOFF;
    logs = (['log', 'warn', 'error', 'debug', 'verbose'] as const)
      .map((level) => jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined));

    sqlLog = [];
    rows = {
      accounts: [
        { id: QA_A, email: 'qa.donor@example.invalid', created_at: BEFORE },
        { id: QA_B, email: 'qa.collector@example.invalid', created_at: BEFORE },
      ],
      account_roles: [{ user_id: QA_A, code: RoleCode.CUSTOMER }, { user_id: QA_B, code: RoleCode.COLLECTOR }],
      owned_listings: [{ id: 'item-1', title: 'QA chair', status: 'active' }],
      owned_found_items: [],
      owned_message_rooms: [{ id: 'room-qa' }],
      owned_counts: [{ table_name: 'claim', n: 1 }, { table_name: 'message', n: 4 }],
    };
    query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const tag = tagOf(sql);
      sqlLog.push({ tag, sql, params });
      return rows[tag] ?? [];
    });
    transaction.mockImplementation(async (work: (tx: typeof manager) => Promise<unknown>) => work(manager));
    usersRepo.findOne.mockImplementation(async ({ where }: { where: { id: string } }) =>
      (where.id === ADMIN_ID ? userWith(ADMIN_ID, [RoleCode.ADMIN]) : null));
    usersRepo.delete.mockImplementation(async (ids: string[]) => ({ affected: ids.length, raw: [] }));
    service = new QaFixturesService(Object.assign(usersRepo, { manager }) as unknown as Repository<User>);
  });

  afterEach(() => {
    process.env = originalEnvironment;
    jest.restoreAllMocks();
  });

  describe('configuration', () => {
    it('is disabled unless QA_FIXTURE_CLEANUP_ENABLED is exactly true', () => {
      for (const value of [undefined, '', 'false', '1', 'TRUE', 'yes']) {
        expect(readQaFixtureConfig({ QA_FIXTURE_CLEANUP_ENABLED: value })).toEqual({ enabled: false });
      }
    });

    it('lowercases, trims and de-duplicates the exact email allowlist', () => {
      expect(readQaFixtureConfig({
        QA_FIXTURE_CLEANUP_ENABLED: 'true', QA_FIXTURE_EMAILS: ' A@Example.invalid,a@example.invalid ,,b@example.invalid',
        QA_FIXTURE_CREATED_BEFORE: '2026-11-01',
      })).toEqual({
        enabled: true, valid: true, emails: ['a@example.invalid', 'b@example.invalid'], createdBefore: new Date('2026-11-01T00:00:00Z'),
      });
    });

    it.each([
      ['no emails', { QA_FIXTURE_EMAILS: ' , ' }],
      ['a wildcard', { QA_FIXTURE_EMAILS: 'rel1202a%' }],
      ['a prefix with no domain', { QA_FIXTURE_EMAILS: 'rel1202a' }],
      ['more than 10 emails', { QA_FIXTURE_EMAILS: Array.from({ length: 11 }, (_, i) => `q${i}@example.invalid`).join(',') }],
      ['no cutoff', { QA_FIXTURE_CREATED_BEFORE: undefined }],
      ['a non-ISO cutoff', { QA_FIXTURE_CREATED_BEFORE: 'last week' }],
      ['an impossible cutoff', { QA_FIXTURE_CREATED_BEFORE: '2026-13-45' }],
      ['a cutoff in the future', { QA_FIXTURE_CREATED_BEFORE: '2999-01-01' }],
    ])('is invalid with %s', (_case, override) => {
      const config = readQaFixtureConfig({
        QA_FIXTURE_CLEANUP_ENABLED: 'true', QA_FIXTURE_EMAILS: 'a@example.invalid', QA_FIXTURE_CREATED_BEFORE: CUTOFF, ...override,
      });
      expect(config).toEqual({ enabled: true, valid: false });
    });

    it('refuses with 503 and reads nothing when enabled but misconfigured', async () => {
      delete process.env.QA_FIXTURE_CREATED_BEFORE;
      await expect(service.run(ADMIN_ID, { confirm: false })).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(query).not.toHaveBeenCalled();
      expect(auditEntries()).toEqual([expect.objectContaining({ actor_id: ADMIN_ID, dry_run: true, outcome: 'refused', reason: 'misconfigured' })]);
    });
  });

  describe('flag off', () => {
    beforeEach(() => { delete process.env.QA_FIXTURE_CLEANUP_ENABLED; });

    it('the route guard returns 404 before authentication', () => {
      const guard = new QaFixtureCleanupEnabledGuard();
      expect(() => guard.canActivate({} as ExecutionContext)).toThrow(NotFoundException);
      expect(Reflect.getMetadata(GUARDS_METADATA, QaFixturesController)[0]).toBe(QaFixtureCleanupEnabledGuard);
    });

    it('the service also returns 404, even for an admin, and reads or removes nothing', async () => {
      await expect(service.run(ADMIN_ID, { confirm: true, expectedAccountIds: [QA_A, QA_B] })).rejects.toBeInstanceOf(NotFoundException);
      expect(usersRepo.findOne).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    });

    it('the guard lets the request through when the flag is on', () => {
      process.env.QA_FIXTURE_CLEANUP_ENABLED = 'true';
      expect(new QaFixtureCleanupEnabledGuard().canActivate({} as ExecutionContext)).toBe(true);
    });
  });

  describe('actor', () => {
    it.each([
      ['customer', [RoleCode.CUSTOMER]],
      ['partner', [RoleCode.PARTNER]],
      ['collector', [RoleCode.COLLECTOR]],
    ])('refuses a %s with 403 and reads or removes nothing', async (_case, roles) => {
      usersRepo.findOne.mockResolvedValueOnce(userWith('actor', roles));
      const attempt = service.run('actor', { confirm: true, expectedAccountIds: [QA_A, QA_B] });
      await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
      expect(query).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      expectNothingRemoved();
    });

    it('refuses an admin whose account is not ACTIVE', async () => {
      usersRepo.findOne.mockResolvedValueOnce(userWith(ADMIN_ID, [RoleCode.ADMIN], UserStatus.SUSPENDED));
      await expect(service.run(ADMIN_ID, { confirm: false })).rejects.toBeInstanceOf(ForbiddenException);
      expect(query).not.toHaveBeenCalled();
    });

    it('refuses an unknown or missing actor with 401', async () => {
      await expect(service.run('ghost', { confirm: false })).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(service.run('', { confirm: false })).rejects.toBeInstanceOf(UnauthorizedException);
      expect(query).not.toHaveBeenCalled();
    });
  });

  describe('matching', () => {
    it('queries by exact lowercased email and the created-before cutoff, never by pattern', async () => {
      await service.run(ADMIN_ID, { confirm: false });
      const accounts = sqlLog.find((entry) => entry.tag === 'accounts');
      expect(accounts?.params).toEqual([['qa.donor@example.invalid', 'qa.collector@example.invalid'], new Date(CUTOFF)]);
      expect(accounts?.sql).toMatch(/lower\(u\.email\) = ANY\(\$1::text\[\]\)/);
      expect(accounts?.sql).toMatch(/u\."createdAt" < \$2::timestamptz/);
      for (const entry of sqlLog) expect(entry.sql).not.toMatch(/\bI?LIKE\b|SIMILAR TO|~\*?/i);
    });

    it('excludes rows that are not on the allowlist or were created on/after the cutoff', async () => {
      rows.accounts = [
        { id: QA_A, email: 'qa.donor@example.invalid', created_at: BEFORE },
        { id: 'too-new', email: 'qa.collector@example.invalid', created_at: AFTER },
        { id: 'at-cutoff', email: 'qa.collector@example.invalid', created_at: new Date(CUTOFF) },
        { id: 'prefix-only', email: 'qa.donor@example.invalid.attacker', created_at: BEFORE },
        { id: 'other', email: 'someone@example.invalid', created_at: BEFORE },
      ];
      const result = await service.run(ADMIN_ID, { confirm: false });
      expect(result.accounts.map((account) => account.id)).toEqual([QA_A]);
      expect(result.expected_account_ids).toBe(QA_A);
      const scoped = sqlLog.filter((entry) => entry.tag !== 'accounts');
      for (const entry of scoped) expect(JSON.stringify(entry.params)).not.toMatch(/too-new|at-cutoff|prefix-only|other/);
    });

    it.each([RoleCode.ADMIN, RoleCode.PARTNER])('refuses with 409 when a matched account holds the %s role', async (role) => {
      rows.account_roles = [{ user_id: QA_A, code: RoleCode.CUSTOMER }, { user_id: QA_B, code: role }];
      await expect(service.run(ADMIN_ID, { confirm: false })).rejects.toBeInstanceOf(ConflictException);
      await expect(service.run(ADMIN_ID, { confirm: true, expectedAccountIds: [QA_A, QA_B] })).rejects.toBeInstanceOf(ConflictException);
      expectNothingRemoved();
    });
  });

  describe('dry run', () => {
    it('is the default: returns the plan, opens no transaction and removes nothing', async () => {
      const result = await service.run(ADMIN_ID, { confirm: false });
      expect(result).toMatchObject({
        dry_run: true,
        blocked: false,
        blocked_reasons: [],
        expected_account_ids: `${QA_A},${QA_B}`,
        accounts: [
          { id: QA_A, email: 'qa.donor@example.invalid' },
          { id: QA_B, email: 'qa.collector@example.invalid' },
        ],
        listings: [{ id: 'item-1', title: 'QA chair', status: 'active' }],
        found_items: [],
        message_rooms: [{ id: 'room-qa' }],
        cascaded_row_counts: { claim: 1, message: 4 },
      });
      expect(Object.values(result.counterpart_impact).every((ids) => ids.length === 0)).toBe(true);
      expect(transaction).not.toHaveBeenCalled();
      expectNothingRemoved();
    });

    it('lists every counterpart impact on other users and marks the plan blocked', async () => {
      const counterpartTags = [
        'claims_with_other_users', 'message_rooms_with_other_users', 'messages_with_other_users',
        'message_read_receipts_with_other_users', 'message_attachments_with_other_users', 'item_scans_at_shops',
        'reviews_with_other_users',
        'found_item_claims_with_other_users', 'found_item_reports_with_other_users',
        'found_item_observations_with_other_users', 'others_items_approved_for_qa_collectors',
        'pickup_orders', 'users_referred_by_qa_accounts', 'shops_owned_by_qa_accounts',
      ];
      for (const tag of counterpartTags) rows[tag] = [{ id: `${tag}-row` }];
      const result = await service.run(ADMIN_ID, { confirm: false });
      expect(Object.keys(result.counterpart_impact).sort()).toEqual([...counterpartTags].sort());
      for (const tag of counterpartTags) expect(result.counterpart_impact[tag]).toEqual([`${tag}-row`]);
      expect(result.blocked).toBe(true);
      expect(result.blocked_reasons).toHaveLength(counterpartTags.length);
      expectNothingRemoved();
    });

    it('scopes every counterpart query to the matched ids', async () => {
      await service.run(ADMIN_ID, { confirm: false });
      for (const entry of sqlLog.filter((item) => !['accounts'].includes(item.tag))) {
        expect(entry.params[0]).toEqual([QA_A, QA_B]);
        expect(entry.sql).toContain('$1::uuid[]');
      }
    });

    it('refuses more than 10 matched accounts', async () => {
      rows.accounts = Array.from({ length: 11 }, (_, index) => ({
        id: `00000000-0000-4000-8000-0000000001${String(index).padStart(2, '0')}`,
        email: 'qa.donor@example.invalid', created_at: BEFORE,
      }));
      await expect(service.run(ADMIN_ID, { confirm: false })).rejects.toBeInstanceOf(ConflictException);
      expectNothingRemoved();
    });
  });

  describe('confirm', () => {
    it.each([
      ['missing', undefined],
      ['empty', []],
      ['a subset', [QA_A]],
      ['a superset', [QA_A, QA_B, ADMIN_ID]],
      ['different ids', [QA_A, ADMIN_ID]],
    ])('refuses with 409 when expected_account_ids is %s', async (_case, expectedAccountIds) => {
      const attempt = service.run(ADMIN_ID, { confirm: true, expectedAccountIds });
      await expect(attempt).rejects.toBeInstanceOf(ConflictException);
      expectNothingRemoved();
    });

    it('refuses with 409 when any counterpart impact involves another user, removing nothing', async () => {
      rows.claims_with_other_users = [{ id: 'claim-by-real-collector' }];
      await expect(service.run(ADMIN_ID, { confirm: true, expectedAccountIds: [QA_B, QA_A] })).rejects.toBeInstanceOf(ConflictException);
      expectNothingRemoved();
    });

    it('refuses with 409 when the matched set is empty', async () => {
      rows.accounts = [];
      await expect(service.run(ADMIN_ID, { confirm: true, expectedAccountIds: [] })).rejects.toBeInstanceOf(ConflictException);
      expectNothingRemoved();
    });

    it('removes the matched accounts in one transaction after locking and re-planning inside it', async () => {
      const result = await service.run(ADMIN_ID, { confirm: true, expectedAccountIds: [QA_B, QA_A] });
      expect(result.dry_run).toBe(false);
      expect(result.removed_accounts).toBe(2);
      expect(transaction).toHaveBeenCalledTimes(1);
      const tags = sqlLog.map((entry) => entry.tag);
      expect(tags[0]).toBe('lock_accounts');
      expect(sqlLog[0].sql).toMatch(/FOR UPDATE/);
      expect(tags.indexOf('accounts')).toBeGreaterThan(0);
      expect(tags.indexOf('delete_user_roles')).toBeGreaterThan(tags.indexOf('claims_with_other_users'));
      expect(sqlLog.find((entry) => entry.tag === 'delete_user_roles')?.params).toEqual([[QA_A, QA_B]]);
      expect(usersRepo.delete).toHaveBeenCalledWith([QA_A, QA_B]);
    });

    it('rolls back if the delete does not remove exactly the planned accounts', async () => {
      usersRepo.delete.mockResolvedValueOnce({ affected: 1, raw: [] });
      await expect(service.run(ADMIN_ID, { confirm: true, expectedAccountIds: [QA_A, QA_B] })).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('audit log', () => {
    it('records actor, dry_run, outcome and counts, and never an email address', async () => {
      await service.run(ADMIN_ID, { confirm: false });
      await service.run(ADMIN_ID, { confirm: true, expectedAccountIds: [QA_A, QA_B] });
      rows.claims_with_other_users = [{ id: 'c' }];
      await expect(service.run(ADMIN_ID, { confirm: true, expectedAccountIds: [QA_A, QA_B] })).rejects.toBeInstanceOf(ConflictException);
      const entries = auditEntries();
      expect(entries.map((entry) => [entry.actor_id, entry.dry_run, entry.outcome])).toEqual([
        [ADMIN_ID, true, 'planned'],
        [ADMIN_ID, false, 'removed'],
        [ADMIN_ID, false, 'refused'],
      ]);
      expect(entries[1]).toMatchObject({ counts: { accounts: 2, listings: 1, found_items: 0, message_rooms: 1 } });
      expect(allLogText()).not.toContain('@');
    });
  });

  describe('DELETE /admin/qa-fixtures', () => {
    const run = jest.fn();
    let controller: QaFixturesController;
    beforeEach(() => { controller = new QaFixturesController({ run } as unknown as QaFixturesService); });

    it('is a DELETE route behind the flag guard, then JwtAuthGuard', () => {
      expect(Reflect.getMetadata(PATH_METADATA, QaFixturesController)).toBe('admin');
      expect(Reflect.getMetadata(PATH_METADATA, QaFixturesController.prototype.remove)).toBe('qa-fixtures');
      expect(Reflect.getMetadata(METHOD_METADATA, QaFixturesController.prototype.remove)).toBe(RequestMethod.DELETE);
      expect(Reflect.getMetadata(GUARDS_METADATA, QaFixturesController)).toEqual([QaFixtureCleanupEnabledGuard, JwtAuthGuard]);
    });

    it.each([
      [undefined, undefined, { confirm: false, expectedAccountIds: undefined }],
      ['false', undefined, { confirm: false, expectedAccountIds: undefined }],
      ['true', `${QA_A}, ${QA_B} ,`, { confirm: true, expectedAccountIds: [QA_A, QA_B] }],
      ['true', undefined, { confirm: true, expectedAccountIds: undefined }],
    ])('confirm=%j expected_account_ids=%j', async (confirm, expected, options) => {
      run.mockResolvedValue({});
      await controller.remove({ sub: ADMIN_ID }, confirm, expected);
      expect(run).toHaveBeenLastCalledWith(ADMIN_ID, options);
    });

    it.each(['1', 'yes', 'TRUE', ''])('rejects an ambiguous confirm value %j', async (confirm) => {
      await expect(controller.remove({ sub: ADMIN_ID }, confirm, undefined)).rejects.toBeInstanceOf(BadRequestException);
      expect(run).not.toHaveBeenCalled();
    });
  });
});
