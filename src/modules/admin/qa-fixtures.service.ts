import {
  ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';

import { releaseLogFields } from '../../common/utils/safe-log';
import { RoleCode } from '../users/role.entity';
import { User, UserStatus } from '../users/user.entity';

import { MAX_QA_FIXTURE_ACCOUNTS, readQaFixtureConfig } from './qa-fixtures.config';

/*
 * Column names follow the runtime schema, not the migration text: production was built by
 * migrations 001-026 plus TypeORM entity sync (rehearsal 2b), then 027-036. That left
 * camelCase columns on "user" ("createdAt", "referredBy"), message_room ("userOneId",
 * "userTwoId"), message ("roomId", "senderId"), wallet ("ownerId") and ledger_entry
 * ("walletId"); everything else is snake_case. scripts/qa-fixtures-postgres-check.sh runs
 * these queries against that schema.
 * Every query takes $1 = the matched QA account ids, except the account match itself.
 * Each query starts with a qa:<name> tag comment so tests can tell them apart.
 */
const QA = '$1::uuid[]';
const QA_ITEMS = `(SELECT id FROM item WHERE donor_id = ANY(${QA}))`;
const QA_FOUND_ITEMS = `(SELECT id FROM found_item WHERE poster_id = ANY(${QA}))`;
// Rooms where both members are QA accounts, and their messages.
const QA_ONLY_ROOMS = `(SELECT id FROM message_room WHERE "userOneId" = ANY(${QA}) AND "userTwoId" = ANY(${QA}))`;
const QA_ONLY_MESSAGES = `(SELECT id FROM message WHERE "roomId" IN ${QA_ONLY_ROOMS})`;

// QA-owned rows that go with the accounts through ON DELETE CASCADE (directly from "user",
// or through item, found_item, message_room, message or wallet). Each condition counts only
// rows that involve no one else; rows that also involve another user are counterpart_impact
// below, and any of those blocks the removal, so on a confirmed run these are exactly the
// rows removed. user_role is not created by any migration, so it is also deleted explicitly.
const CASCADED_TABLES: [table: string, where: string][] = [
  ['user_role', `user_id = ANY(${QA})`],
  ['kyc_profile', `user_id = ANY(${QA})`],
  ['address', `user_id = ANY(${QA})`],
  ['notification', `user_id = ANY(${QA})`],
  ['auth_session', `user_id = ANY(${QA})`],
  ['auth_email_outbox', `user_id = ANY(${QA})`],
  ['wallet', `"ownerId" = ANY(${QA})`],
  ['ledger_entry', `"walletId" IN (SELECT id FROM wallet WHERE "ownerId" = ANY(${QA}))`],
  ['user_progress', `user_id = ANY(${QA})`],
  ['user_streak', `user_id = ANY(${QA})`],
  ['user_badge', `user_id = ANY(${QA})`],
  ['point_transaction', `user_id = ANY(${QA})`],
  ['user_review', `target_user_id = ANY(${QA}) AND reviewer_user_id = ANY(${QA})`],
  ['item', `donor_id = ANY(${QA})`],
  ['claim', `item_id IN ${QA_ITEMS} AND collector_id = ANY(${QA})`],
  ['item_scan_event', `item_id IN ${QA_ITEMS} AND shop_id IS NULL`],
  ['found_item', `poster_id = ANY(${QA})`],
  ['found_item_claim', `found_item_id IN ${QA_FOUND_ITEMS} AND claimer_id = ANY(${QA})`],
  ['found_item_report', `found_item_id IN ${QA_FOUND_ITEMS} AND reporter_id = ANY(${QA})`],
  ['found_item_observation', `found_item_id IN ${QA_FOUND_ITEMS} AND observer_id = ANY(${QA})`],
  ['message_room', `id IN ${QA_ONLY_ROOMS}`],
  ['message', `"roomId" IN ${QA_ONLY_ROOMS}`],
  ['message_read_receipt', `message_id IN ${QA_ONLY_MESSAGES} AND user_id = ANY(${QA})`],
  ['message_attachment', `message_id IN ${QA_ONLY_MESSAGES} AND uploader_id = ANY(${QA})`],
];

// Anything here would delete, null out or leave dangling another user's data, or (pickup_order,
// ON DELETE RESTRICT) make the delete fail. One row blocks the removal. Each query returns the
// blocking rows' ids (message_read_receipt and message_attachment have no id column, so their
// message_id is returned).
const COUNTERPART_QUERIES: Record<string, string> = {
  claims_with_other_users: `SELECT c.id FROM claim c JOIN item i ON i.id = c.item_id
    WHERE (i.donor_id = ANY(${QA})) <> (c.collector_id = ANY(${QA}))`,
  message_rooms_with_other_users: `SELECT id FROM message_room
    WHERE ("userOneId" = ANY(${QA})) <> ("userTwoId" = ANY(${QA}))`,
  // message."senderId" is ON DELETE SET NULL: a QA message in someone else's room would be altered.
  messages_with_other_users: `SELECT id FROM message
    WHERE "senderId" = ANY(${QA}) AND "roomId" NOT IN ${QA_ONLY_ROOMS}`,
  message_read_receipts_with_other_users: `SELECT message_id AS id FROM message_read_receipt
    WHERE (user_id = ANY(${QA})) <> (message_id IN ${QA_ONLY_MESSAGES})`,
  message_attachments_with_other_users: `SELECT message_id AS id FROM message_attachment
    WHERE (uploader_id = ANY(${QA})) <> (message_id IN ${QA_ONLY_MESSAGES})`,
  reviews_with_other_users: `SELECT id FROM user_review
    WHERE (target_user_id = ANY(${QA})) <> (reviewer_user_id = ANY(${QA}))`,
  found_item_claims_with_other_users: `SELECT x.id FROM found_item_claim x JOIN found_item f ON f.id = x.found_item_id
    WHERE (f.poster_id = ANY(${QA})) <> (x.claimer_id = ANY(${QA}))`,
  found_item_reports_with_other_users: `SELECT x.id FROM found_item_report x JOIN found_item f ON f.id = x.found_item_id
    WHERE (f.poster_id = ANY(${QA})) <> (x.reporter_id = ANY(${QA}))`,
  found_item_observations_with_other_users: `SELECT x.id FROM found_item_observation x JOIN found_item f ON f.id = x.found_item_id
    WHERE (f.poster_id = ANY(${QA})) <> (x.observer_id = ANY(${QA}))`,
  // A QA listing scanned at a shop (drop-off or collection) is part of that shop's history.
  item_scans_at_shops: `SELECT id FROM item_scan_event WHERE item_id IN ${QA_ITEMS} AND shop_id IS NOT NULL`,
  // item.approved_collector_id has no foreign key: it would be left pointing at a removed account.
  others_items_approved_for_qa_collectors: `SELECT id FROM item
    WHERE approved_collector_id = ANY(${QA}) AND NOT (donor_id = ANY(${QA}))`,
  // customer_id is ON DELETE RESTRICT; origin_address_id is SET NULL on someone else's order.
  pickup_orders: `SELECT id FROM pickup_order
    WHERE customer_id = ANY(${QA}) OR origin_address_id IN (SELECT id FROM address WHERE user_id = ANY(${QA}))`,
  // "referredBy" has no foreign key in the runtime schema: it would be left dangling.
  users_referred_by_qa_accounts: `SELECT id FROM "user" WHERE "referredBy" = ANY(${QA}) AND NOT (id = ANY(${QA}))`,
  shops_owned_by_qa_accounts: `SELECT id FROM shop WHERE owner_user_id = ANY(${QA})`,
};

const REFUSED_ROLES = new Set<string>([RoleCode.ADMIN, RoleCode.PARTNER]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface QaFixturePlan {
  accounts: { id: string; email: string; created_at: Date }[];
  expected_account_ids: string;
  listings: { id: string; title: string; status: string }[];
  found_items: { id: string; title: string; status: string }[];
  message_rooms: { id: string }[];
  cascaded_row_counts: Record<string, number>;
  counterpart_impact: Record<string, string[]>;
  blocked: boolean;
  blocked_reasons: string[];
}

export interface QaFixtureRunOptions {
  confirm: boolean;
  expectedAccountIds?: string[];
}

export type QaFixtureResult = QaFixturePlan & { dry_run: boolean; removed_accounts?: number };

interface Matching { emails: string[]; createdBefore: Date }

@Injectable()
export class QaFixturesService {
  private readonly logger = new Logger(QaFixturesService.name);

  constructor(@InjectRepository(User) private readonly users: Repository<User>) {}

  async run(actorId: string, options: QaFixtureRunOptions): Promise<QaFixtureResult> {
    const config = readQaFixtureConfig();
    if (!config.enabled) throw new NotFoundException();
    const actor = await this.assertAdmin(actorId);
    if (!config.valid) {
      this.audit(actor, !options.confirm, 'refused', { reason: 'misconfigured' });
      throw new ServiceUnavailableException('QA fixture cleanup is enabled but not configured correctly. Nothing was removed.');
    }
    const matching: Matching = { emails: config.emails, createdBefore: config.createdBefore };

    if (!options.confirm) {
      const plan = await this.plan(this.users.manager, matching, actor, true);
      this.audit(actor, true, 'planned', { blocked: plan.blocked, counts: this.counts(plan) });
      return { dry_run: true, ...plan };
    }

    const expected = [...new Set((options.expectedAccountIds ?? []).map((id) => id.trim().toLowerCase()))].sort();
    if (!expected.length || !expected.every((id) => UUID.test(id))) {
      throw this.refuse(actor, 'expected_ids_missing', false,
        'confirm=true requires expected_account_ids from a dry run. Nothing was removed.');
    }

    return this.users.manager.transaction(async (manager) => {
      // Lock the accounts and their posts so the plan cannot change underneath the delete.
      await manager.query(`/* qa:lock_accounts */ SELECT id FROM "user" WHERE id = ANY(${QA}) FOR UPDATE`, [expected]);
      await manager.query(`/* qa:lock_listings */ SELECT id FROM item WHERE donor_id = ANY(${QA}) FOR UPDATE`, [expected]);
      await manager.query(`/* qa:lock_found_items */ SELECT id FROM found_item WHERE poster_id = ANY(${QA}) FOR UPDATE`, [expected]);
      const plan = await this.plan(manager, matching, actor, false);
      const ids = plan.accounts.map((account) => account.id);
      if (!ids.length) throw this.refuse(actor, 'nothing_matched', false, 'No QA account matches. Nothing was removed.');
      if (ids.join(',') !== expected.join(',')) {
        throw this.refuse(actor, 'expected_ids_mismatch', false,
          'expected_account_ids does not match the current plan. Run the dry run again. Nothing was removed.');
      }
      if (plan.blocked) {
        throw this.refuse(actor, 'counterpart_impact', false,
          `Removing these accounts would affect other users (${plan.blocked_reasons.join('; ')}). Nothing was removed.`);
      }
      await manager.query(`/* qa:delete_user_roles */ DELETE FROM user_role WHERE user_id = ANY(${QA})`, [ids]);
      const removed = await manager.getRepository(User).delete(ids);
      if (removed.affected !== ids.length) {
        throw this.refuse(actor, 'delete_count_mismatch', false, 'The delete did not match the plan and was rolled back.');
      }
      this.audit(actor, false, 'removed', { counts: this.counts(plan) });
      return { dry_run: false, removed_accounts: ids.length, ...plan };
    });
  }

  private async assertAdmin(actorId: string): Promise<string> {
    const id = typeof actorId === 'string' ? actorId.trim() : '';
    if (!id) throw new UnauthorizedException('Authenticated user context not found');
    // Stored roles and status, not the token claims.
    const actor = await this.users.findOne({ where: { id } });
    if (!actor) throw new UnauthorizedException('User record not found');
    const isAdmin = (actor.userRoles ?? []).some((link) => link.role?.code === RoleCode.ADMIN);
    if (actor.status !== UserStatus.ACTIVE || !isAdmin) throw new ForbiddenException('Admin access required');
    return actor.id;
  }

  private async plan(manager: EntityManager, matching: Matching, actor: string, dryRun: boolean): Promise<QaFixturePlan> {
    const allowlist = new Set(matching.emails);
    const rows: { id: string; email: string; created_at: Date | string }[] = await manager.query(
      `/* qa:accounts */ SELECT u.id, lower(u.email) AS email, u."createdAt" AS created_at FROM "user" u
        WHERE lower(u.email) = ANY($1::text[]) AND u."createdAt" < $2::timestamptz ORDER BY u.id`,
      [matching.emails, matching.createdBefore],
    );
    // Re-check in code: exact allowlist and strictly before the cutoff.
    const accounts = rows
      .map((row) => ({ id: String(row.id).toLowerCase(), email: String(row.email).trim().toLowerCase(), created_at: new Date(row.created_at) }))
      .filter((row) => allowlist.has(row.email) && row.created_at.getTime() < matching.createdBefore.getTime())
      .sort((a, b) => a.id.localeCompare(b.id));
    if (accounts.length > MAX_QA_FIXTURE_ACCOUNTS) {
      throw this.refuse(actor, 'too_many_accounts', dryRun,
        `Matched ${accounts.length} accounts; at most ${MAX_QA_FIXTURE_ACCOUNTS} are allowed. Nothing was removed.`);
    }
    const ids = accounts.map((account) => account.id);
    if (!ids.length) {
      return {
        accounts: [], expected_account_ids: '', listings: [], found_items: [], message_rooms: [],
        cascaded_row_counts: {}, counterpart_impact: {}, blocked: false, blocked_reasons: [],
      };
    }

    const roles: { user_id: string; code: string }[] = await manager.query(
      `/* qa:account_roles */ SELECT ur.user_id, r.code FROM user_role ur JOIN role r ON r.id = ur.role_id
        WHERE ur.user_id = ANY(${QA})`, [ids]);
    if (roles.some((role) => REFUSED_ROLES.has(String(role.code)))) {
      throw this.refuse(actor, 'privileged_account', dryRun, 'A matched account holds the admin or partner role. Nothing was removed.');
    }

    const listings: QaFixturePlan['listings'] = await manager.query(
      `/* qa:owned_listings */ SELECT id, title, status FROM item WHERE donor_id = ANY(${QA}) ORDER BY id`, [ids]);
    const foundItems: QaFixturePlan['found_items'] = await manager.query(
      `/* qa:owned_found_items */ SELECT id, title, status FROM found_item WHERE poster_id = ANY(${QA}) ORDER BY id`, [ids]);
    const rooms: QaFixturePlan['message_rooms'] = await manager.query(
      `/* qa:owned_message_rooms */ SELECT id FROM message_room WHERE id IN ${QA_ONLY_ROOMS} ORDER BY id`, [ids]);
    const counted: { table_name: string; n: number | string }[] = await manager.query(
      `/* qa:owned_counts */ ${CASCADED_TABLES
        .map(([table, where]) => `SELECT '${table}' AS table_name, count(*)::int AS n FROM ${table} WHERE ${where}`)
        .join('\nUNION ALL ')}`, [ids]);
    const cascaded: Record<string, number> = {};
    for (const row of counted) cascaded[row.table_name] = Number(row.n);

    const counterpart: Record<string, string[]> = {};
    for (const [name, sql] of Object.entries(COUNTERPART_QUERIES)) {
      const found: { id: string }[] = await manager.query(`/* qa:${name} */ ${sql} ORDER BY 1`, [ids]);
      counterpart[name] = found.map((row) => String(row.id));
    }
    const blockedReasons = Object.entries(counterpart)
      .filter(([, found]) => found.length > 0)
      .map(([name, found]) => `${name}: ${found.length}`);

    return {
      accounts,
      expected_account_ids: ids.join(','),
      listings: listings.map((item) => ({ id: item.id, title: item.title, status: item.status })),
      found_items: foundItems.map((item) => ({ id: item.id, title: item.title, status: item.status })),
      message_rooms: rooms.map((room) => ({ id: room.id })),
      cascaded_row_counts: cascaded,
      counterpart_impact: counterpart,
      blocked: blockedReasons.length > 0,
      blocked_reasons: blockedReasons,
    };
  }

  private counts(plan: QaFixturePlan) {
    return {
      accounts: plan.accounts.length,
      listings: plan.listings.length,
      found_items: plan.found_items.length,
      message_rooms: plan.message_rooms.length,
      cascaded: plan.cascaded_row_counts,
      counterpart: Object.fromEntries(Object.entries(plan.counterpart_impact).map(([name, found]) => [name, found.length])),
    };
  }

  private refuse(actor: string, reason: string, dryRun: boolean, message: string): ConflictException {
    this.audit(actor, dryRun, 'refused', { reason });
    return new ConflictException(message);
  }

  // Ids and counts only: never emails, titles or request data.
  private audit(actor: string, dryRun: boolean, outcome: 'planned' | 'removed' | 'refused', details: Record<string, unknown>) {
    this.logger.log(JSON.stringify({
      event: 'qa_fixture_cleanup', actor_id: actor, dry_run: dryRun, outcome, ...details, ...releaseLogFields(),
    }));
  }
}
