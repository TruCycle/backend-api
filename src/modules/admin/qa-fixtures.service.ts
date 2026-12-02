import { ConflictException, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, ILike, In, Repository } from 'typeorm';

import { FoundItem } from '../found-items/found-item.entity';
import { Item } from '../items/item.entity';
import { MessageRoom } from '../messages/message-room.entity';
import { RoleCode } from '../users/role.entity';
import { User, UserStatus } from '../users/user.entity';

// Release-1 QA accounts only. Fixed in code: callers cannot widen the match.
export const QA_FIXTURE_EMAIL_PREFIXES = ['rel1202a', 'rel1202b'] as const;
// The fixture is a handful of accounts. A larger match means something is wrong.
const MAX_FIXTURE_ACCOUNTS = 10;

export interface QaFixturePlan {
  readonly accounts: { id: string; email: string }[];
  readonly listings: { id: string; title: string; status: string }[];
  readonly found_items: { id: string; title: string; status: string }[];
  readonly message_threads: { id: string }[];
}

@Injectable()
export class QaFixturesService {
  constructor(@InjectRepository(User) private readonly users: Repository<User>) {}

  async run(actorId: string, confirm: boolean): Promise<QaFixturePlan & { dry_run: boolean }> {
    await this.assertAdmin(actorId);
    if (!confirm) return { dry_run: true, ...(await this.plan(this.users.manager)) };
    return this.users.manager.transaction(async (manager) => {
      const plan = await this.plan(manager);
      const roomIds = plan.message_threads.map((room) => room.id);
      const listingIds = plan.listings.map((item) => item.id);
      const foundItemIds = plan.found_items.map((item) => item.id);
      const accountIds = plan.accounts.map((account) => account.id);
      if (roomIds.length) await manager.getRepository(MessageRoom).delete(roomIds);
      if (listingIds.length) await manager.getRepository(Item).delete(listingIds);
      if (foundItemIds.length) await manager.getRepository(FoundItem).delete(foundItemIds);
      // Remaining per-account rows (claims, sessions, notifications, ...) cascade from the user.
      if (accountIds.length) await manager.getRepository(User).delete(accountIds);
      return { dry_run: false, ...plan };
    });
  }

  private async assertAdmin(actorId: string): Promise<void> {
    const id = typeof actorId === 'string' ? actorId.trim() : '';
    if (!id) throw new UnauthorizedException('Authenticated user context not found');
    // Check the stored roles, not only the token claims.
    const actor = await this.users.findOne({ where: { id } });
    if (!actor) throw new UnauthorizedException('User record not found');
    if (actor.status !== UserStatus.ACTIVE || !this.hasAdminRole(actor)) throw new ForbiddenException('Admin access required');
  }

  private hasAdminRole(user: User): boolean {
    return (user.userRoles ?? []).some((link) => link.role?.code === RoleCode.ADMIN);
  }

  private async plan(manager: EntityManager): Promise<QaFixturePlan> {
    const candidates = await manager.getRepository(User).find({
      where: QA_FIXTURE_EMAIL_PREFIXES.map((prefix) => ({ email: ILike(`${prefix}%`) })),
    });
    const accounts = candidates.filter((user) => {
      const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
      return QA_FIXTURE_EMAIL_PREFIXES.some((prefix) => email.startsWith(prefix));
    });
    if (accounts.length > MAX_FIXTURE_ACCOUNTS) {
      throw new ConflictException(`Matched ${accounts.length} accounts; expected at most ${MAX_FIXTURE_ACCOUNTS}. Nothing was removed.`);
    }
    if (accounts.some((user) => this.hasAdminRole(user))) {
      throw new ConflictException('A matched account holds the admin role. Nothing was removed.');
    }
    const ids = accounts.map((user) => user.id);
    if (!ids.length) return { accounts: [], listings: [], found_items: [], message_threads: [] };

    const [listings, foundItems, rooms] = await Promise.all([
      manager.getRepository(Item).find({
        where: { donor: { id: In(ids) } }, select: { id: true, title: true, status: true }, loadEagerRelations: false,
      }),
      manager.getRepository(FoundItem).find({
        where: { posterId: In(ids) }, select: { id: true, title: true, status: true }, loadEagerRelations: false,
      }),
      manager.getRepository(MessageRoom).find({
        where: [{ userOne: { id: In(ids) } }, { userTwo: { id: In(ids) } }], select: { id: true }, loadEagerRelations: false,
      }),
    ]);
    return {
      accounts: accounts.map((user) => ({ id: user.id, email: user.email })),
      listings: listings.map((item) => ({ id: item.id, title: item.title, status: item.status })),
      found_items: foundItems.map((item) => ({ id: item.id, title: item.title, status: item.status })),
      message_threads: rooms.map((room) => ({ id: room.id })),
    };
  }
}
