import { BadRequestException, ConflictException, ForbiddenException, RequestMethod, UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { Repository } from 'typeorm';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { FoundItem } from '../found-items/found-item.entity';
import { Item } from '../items/item.entity';
import { MessageRoom } from '../messages/message-room.entity';
import { RoleCode } from '../users/role.entity';
import { User, UserStatus } from '../users/user.entity';

import { QaFixturesController } from './qa-fixtures.controller';
import { QA_FIXTURE_EMAIL_PREFIXES, QaFixturesService } from './qa-fixtures.service';

function userWith(id: string, email: string, roles: RoleCode[] = [RoleCode.CUSTOMER]) {
  return Object.assign(new User(), {
    id, email, status: UserStatus.ACTIVE,
    userRoles: roles.map((code) => ({ role: { code } })),
  });
}

describe('Admin QA fixture removal', () => {
  const admin = userWith('admin-id', 'ops@example.invalid', [RoleCode.ADMIN]);
  const fixtureA = userWith('fixture-a', 'rel1202a@example.invalid');
  const fixtureB = userWith('fixture-b', 'rel1202b+donor@example.invalid');
  const bystander = userWith('bystander', 'xrel1202a@example.invalid');
  const repos = {
    users: { findOne: jest.fn(), find: jest.fn(), delete: jest.fn() },
    items: { find: jest.fn(), delete: jest.fn() },
    foundItems: { find: jest.fn(), delete: jest.fn() },
    rooms: { find: jest.fn(), delete: jest.fn() },
  };
  const transaction = jest.fn();
  let service: QaFixturesService;

  const manager = {
    getRepository: (entity: unknown) => entity === User ? repos.users : entity === Item ? repos.items
      : entity === FoundItem ? repos.foundItems : entity === MessageRoom ? repos.rooms : undefined,
    transaction,
  };

  beforeEach(() => {
    jest.resetAllMocks();
    transaction.mockImplementation(async (work: (tx: typeof manager) => Promise<unknown>) => work(manager));
    repos.users.findOne.mockImplementation(async ({ where }: { where: { id: string } }) =>
      [admin, fixtureA, fixtureB, bystander].find((user) => user.id === where.id) ?? null);
    // The query may over-match; the service must still keep only exact prefixes.
    repos.users.find.mockResolvedValue([fixtureA, fixtureB, bystander]);
    repos.items.find.mockResolvedValue([{ id: 'listing-1', title: 'QA chair', status: 'active' }]);
    repos.foundItems.find.mockResolvedValue([]);
    repos.rooms.find.mockResolvedValue([{ id: 'room-1' }]);
    const users = Object.assign(repos.users, { manager }) as unknown as Repository<User>;
    service = new QaFixturesService(users);
  });

  it('is restricted to the two fixed test-account prefixes', () => {
    expect(QA_FIXTURE_EMAIL_PREFIXES).toEqual(['rel1202a', 'rel1202b']);
  });

  it.each([
    ['a customer', fixtureA.id],
    ['a partner', 'partner-id'],
  ])('refuses %s with 403 and reads or removes nothing', async (_case, actorId) => {
    if (actorId === 'partner-id') repos.users.findOne.mockResolvedValueOnce(userWith('partner-id', 'p@example.invalid', [RoleCode.PARTNER]));
    const attempt = service.run(actorId, true);
    await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
    await expect(attempt).rejects.toMatchObject({ status: 403 });
    expect(repos.users.find).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    for (const repo of Object.values(repos)) expect(repo.delete).not.toHaveBeenCalled();
  });

  it('refuses an unknown or inactive actor', async () => {
    repos.users.findOne.mockResolvedValueOnce(null);
    await expect(service.run('ghost', false)).rejects.toBeInstanceOf(UnauthorizedException);
    repos.users.findOne.mockResolvedValueOnce(Object.assign(userWith('admin-2', 'a@example.invalid', [RoleCode.ADMIN]), { status: UserStatus.SUSPENDED }));
    await expect(service.run('admin-2', false)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('dry-run by default: reports what would be removed and removes nothing', async () => {
    const result = await service.run(admin.id, false);
    expect(result).toEqual({
      dry_run: true,
      accounts: [{ id: fixtureA.id, email: fixtureA.email }, { id: fixtureB.id, email: fixtureB.email }],
      listings: [{ id: 'listing-1', title: 'QA chair', status: 'active' }],
      found_items: [],
      message_threads: [{ id: 'room-1' }],
    });
    expect(transaction).not.toHaveBeenCalled();
    for (const repo of Object.values(repos)) expect(repo.delete).not.toHaveBeenCalled();
  });

  it('removes only the matched accounts, their listings and threads when confirmed, in one transaction', async () => {
    const result = await service.run(admin.id, true);
    expect(result.dry_run).toBe(false);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(repos.rooms.delete).toHaveBeenCalledWith(['room-1']);
    expect(repos.items.delete).toHaveBeenCalledWith(['listing-1']);
    expect(repos.foundItems.delete).not.toHaveBeenCalled();
    expect(repos.users.delete).toHaveBeenCalledWith([fixtureA.id, fixtureB.id]);
    expect(JSON.stringify(repos.users.delete.mock.calls)).not.toContain(bystander.id);
  });

  it('refuses to remove a matched account that holds the admin role', async () => {
    repos.users.find.mockResolvedValue([fixtureA, userWith('fixture-admin', 'rel1202b@example.invalid', [RoleCode.ADMIN])]);
    await expect(service.run(admin.id, true)).rejects.toBeInstanceOf(ConflictException);
    for (const repo of Object.values(repos)) expect(repo.delete).not.toHaveBeenCalled();
  });

  it('refuses an unexpectedly large match instead of removing it', async () => {
    repos.users.find.mockResolvedValue(Array.from({ length: 11 }, (_, index) => userWith(`f-${index}`, `rel1202a${index}@example.invalid`)));
    await expect(service.run(admin.id, true)).rejects.toBeInstanceOf(ConflictException);
    for (const repo of Object.values(repos)) expect(repo.delete).not.toHaveBeenCalled();
  });

  describe('DELETE /admin/qa-fixtures', () => {
    const run = jest.fn();
    const controller = new QaFixturesController({ run } as unknown as QaFixturesService);

    it('is an authenticated DELETE route', () => {
      expect(Reflect.getMetadata(PATH_METADATA, QaFixturesController)).toBe('admin');
      expect(Reflect.getMetadata(PATH_METADATA, QaFixturesController.prototype.remove)).toBe('qa-fixtures');
      expect(Reflect.getMetadata(METHOD_METADATA, QaFixturesController.prototype.remove)).toBe(RequestMethod.DELETE);
      expect(Reflect.getMetadata(GUARDS_METADATA, QaFixturesController)).toContain(JwtAuthGuard);
    });

    it.each([
      [undefined, false],
      ['false', false],
      ['true', true],
    ])('confirm=%s runs with confirm %s', async (confirm, expected) => {
      run.mockResolvedValue({ dry_run: !expected });
      await controller.remove({ sub: admin.id }, confirm);
      expect(run).toHaveBeenLastCalledWith(admin.id, expected);
    });

    it.each(['1', 'yes', 'TRUE', ''])('rejects an ambiguous confirm value %j', async (confirm) => {
      run.mockClear();
      await expect(controller.remove({ sub: admin.id }, confirm)).rejects.toBeInstanceOf(BadRequestException);
      expect(run).not.toHaveBeenCalled();
    });
  });
});
