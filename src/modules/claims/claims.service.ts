import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';

import { isHandoffV2Enabled } from '../handoff/handoff-config';
import { Item, ItemStatus } from '../items/item.entity';
import { sanitizeShopId } from '../qr/qr.utils';
import { ItemScanEventResponse, ScanType, fetchScanEvents, recordScanEvent } from '../qr/scan-events.util';
import {
  isPartnerRouteItem,
  recordReportingEvent,
  resolveActorClassInTransaction,
  resolveHandoverChannel,
  resolveReportingCategory,
  resolveReportingMaterial,
} from '../reporting/reporting-outbox';
import { resolveReportingZone } from '../reporting/zone-lookup';
import { RoleCode } from '../users/role.entity';
import { userHasRole } from '../users/role.utils';
import { User, UserStatus } from '../users/user.entity';

import { Claim, ClaimStatus } from './claim.entity';
import { recordCustodyEvent, resolveCustodyShopId } from './custody-events.util';
import { NotificationsService } from '../notifications/notifications.service';
import { Shop } from '../shops/shop.entity';
import { RewardsService } from '../rewards/rewards.service';
import { GamificationService } from '../gamification/gamification.service';
import { CreateClaimDto } from './dto/create-claim.dto';

interface CompletionResponse {
  id: string;
  status: ClaimStatus;
  scan_type: ScanType;
  scan_result: 'completed' | 'already_completed';
  completed_at: string;
  scan_events: ItemScanEventResponse[];
}

export interface HandoffClaimBinding {
  claimId: string;
  itemId: string;
  collectorId: string;
  shopId: string | null;
}

const CLAIMABLE_STATUSES: readonly ItemStatus[] = [ItemStatus.ACTIVE, ItemStatus.AWAITING_COLLECTION];
// Allow multiple pending requests: only an already-approved claim should block
const ACTIVE_CLAIM_STATUSES: readonly ClaimStatus[] = [ClaimStatus.APPROVED];

@Injectable()
export class ClaimsService {
  constructor(
    @InjectRepository(Claim) private readonly claims: Repository<Claim>,
    @InjectRepository(Item) private readonly items: Repository<Item>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Shop) private readonly shops: Repository<Shop>,
    private readonly notifications: NotificationsService,
    private readonly rewards: RewardsService,
    private readonly gamification: GamificationService,
  ) { }

  private async partnerOwnsDropoff(partnerId: string, dropoffLocationId?: string | null): Promise<boolean> {
    const shopId = typeof dropoffLocationId === 'string' ? sanitizeShopId(dropoffLocationId) : '';
    if (!shopId) return false;
    const shop = await this.shops.findOne({ where: { id: shopId }, relations: { owner: true } });
    return shop?.owner?.id === partnerId;
  }

  private ensureCollectorRole(payload: any) {
    if (userHasRole(payload, RoleCode.ADMIN)) {
      return;
    }
    if (!userHasRole(payload, RoleCode.COLLECTOR)) {
      throw new ForbiddenException('Collectors only');
    }
  }

  private ensureAdminRole(payload: any) {
    if (!userHasRole(payload, RoleCode.ADMIN)) {
      throw new ForbiddenException('Admins only');
    }
  }

  async createClaim(authPayload: any, dto: CreateClaimDto) {
    if (!authPayload || typeof authPayload.sub !== 'string') {
      throw new UnauthorizedException('Authenticated user context not found');
    }
    this.ensureCollectorRole(authPayload);

    const collector = await this.users.findOne({ where: { id: authPayload.sub } });
    if (!collector) {
      throw new UnauthorizedException('User record not found');
    }
    if (collector.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('Inactive users cannot create claims');
    }

    const item = await this.items.findOne({ where: { id: dto.itemId }, relations: { donor: true } });
    if (!item) {
      throw new NotFoundException('Item not found');
    }
    if (!CLAIMABLE_STATUSES.includes(item.status)) {
      throw new BadRequestException('Item is not available for claiming');
    }
    if (item.donor && item.donor.id === collector.id) {
      throw new ForbiddenException('You cannot claim an item you listed');
    }

    // Ensure this collector has not already created a claim for this item
    const existingForCollector = await this.claims.findOne({
      where: {
        item: { id: item.id },
        collector: { id: collector.id },
      },
    });
    if (existingForCollector) {
      throw new ConflictException('You have already claimed this item');
    }

    const activeClaim = await this.claims.findOne({
      where: {
        item: { id: item.id },
        status: In(ACTIVE_CLAIM_STATUSES),
      },
    });
    if (activeClaim) {
      throw new ConflictException('This item already has an active claim');
    }

    const entity = this.claims.create({
      item,
      collector,
      status: ClaimStatus.PENDING_APPROVAL,
    });
    const saved = await this.claims.save(entity);

    // Notifications: donor and collector
    try {
      const donorId = item.donor?.id;
      if (donorId) {
        await this.notifications.notifyItemClaimRequested(donorId, collector.id, item.id, item.title ?? undefined);
      }
    } catch {
      // Claim creation remains successful if the optional notification fails.
    }

    const createdAt =
      saved.createdAt instanceof Date && !Number.isNaN(saved.createdAt.getTime())
        ? saved.createdAt.toISOString()
        : new Date().toISOString();

    return {
      id: saved.id,
      item_id: saved.item.id,
      collector_id: saved.collector.id,
      status: saved.status,
      created_at: createdAt,
    };
  }

  async approveClaim(authPayload: any, rawId: string) {
    if (!authPayload || typeof authPayload.sub !== 'string') {
      throw new UnauthorizedException('Authenticated user context not found');
    }
    const approverId = authPayload.sub;
    const isAdmin = userHasRole(authPayload, RoleCode.ADMIN);

    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) {
      throw new BadRequestException('Claim id is required');
    }

    const { saved, collectorId, itemId, itemTitle } = await this.claims.manager.transaction(async (manager) => {
      const claimRepo = manager.getRepository(Claim);
      const itemRepo = manager.getRepository(Item);

      const claim = await claimRepo
        .createQueryBuilder('claim')
        // Lock only the base table to avoid Postgres outer-join FOR UPDATE error
        .setLock('pessimistic_write', undefined, ['claim'])
        .leftJoinAndSelect('claim.item', 'item')
        .leftJoinAndSelect('item.donor', 'donor')
        .leftJoinAndSelect('claim.collector', 'collector')
        .where('claim.id = :id', { id })
        .getOne();
      if (!claim) {
        throw new NotFoundException('Claim not found');
      }
      if (claim.status !== ClaimStatus.PENDING_APPROVAL) {
        throw new ConflictException('Only pending claims can be approved');
      }
      // Only the item donor or an admin can approve
      const donorId = claim.item?.donor?.id;
      if (!isAdmin && (!donorId || donorId !== approverId)) {
        throw new ForbiddenException('Only the donor or an admin may approve this claim');
      }
      // Ensure item is active when approving the first claim
      if (claim.item && !CLAIMABLE_STATUSES.includes(claim.item.status)) {
        throw new ConflictException('Item is not active for approval');
      }

      // Lock the item row for the transaction and prevent concurrent double approvals
      if (claim.item) {
        const lockedItem = await itemRepo
          .createQueryBuilder('item')
          .setLock('pessimistic_write')
          .where('item.id = :itemId', { itemId: claim.item.id })
          .getOne();
        if (!lockedItem) {
          throw new NotFoundException('Item not found');
        }
        if (!CLAIMABLE_STATUSES.includes(lockedItem.status)) {
          throw new ConflictException('Item is not active for approval');
        }
        if (lockedItem.approvedCollectorId) {
          throw new ConflictException('This item already has an active claim');
        }
        const existingApproved = await claimRepo.findOne({
          where: { item: { id: lockedItem.id }, status: ClaimStatus.APPROVED },
        });
        if (existingApproved) {
          throw new ConflictException('This item already has an active claim');
        }
        await itemRepo.update(lockedItem.id, { approvedCollectorId: claim.collector.id });
      }

      claim.status = ClaimStatus.APPROVED;
      claim.approvedAt = new Date();
      const updated = await claimRepo.save(claim);
      if (claim.item) {
        const { partnerRoute, partnerOrgId } = isPartnerRouteItem(claim.item);
        const zone = resolveReportingZone(claim.item.latitude, claim.item.longitude);
        await recordReportingEvent(manager, {
          type: 'item.matched',
          occurredAt: updated.approvedAt ?? new Date(),
          councilId: zone.councilId,
          zoneCode: zone.zoneCode,
          itemId: claim.item.id,
          actorClass: await resolveActorClassInTransaction(manager, claim.item.donor),
          partnerOrgId,
          partnerRoute,
          material: resolveReportingMaterial(claim.item.category),
          category: resolveReportingCategory(claim.item.category),
        });
      }
      return {
        saved: updated,
        collectorId: claim.collector?.id ?? null,
        itemId: claim.item?.id ?? null,
        itemTitle: claim.item?.title ?? undefined,
      };
    });

    // Notify collector of approval only after the transaction commits
    try {
      if (collectorId && itemId) {
        await this.notifications.notifyItemClaimApproved(collectorId, itemId, itemTitle);
      }
    } catch {
      // Approval remains successful if the optional notification fails.
    }

    return {
      id: saved.id,
      status: saved.status,
      approved_at: saved.approvedAt?.toISOString() ?? new Date().toISOString(),
    };
  }

  async completeClaimOut(authPayload: any, rawItemId: string, rawShopId: string) {
    if (!authPayload || typeof authPayload.sub !== 'string') {
      throw new UnauthorizedException('Authenticated user context not found');
    }

    const isAdmin = userHasRole(authPayload, RoleCode.ADMIN);
    const isFacility = userHasRole(authPayload, RoleCode.FACILITY);
    const isPartner = userHasRole(authPayload, RoleCode.PARTNER);
    const isCollector = userHasRole(authPayload, RoleCode.COLLECTOR);

    if (!isAdmin && !isFacility && !isPartner && !isCollector) {
      throw new ForbiddenException('Collectors, facility, or partner staff only');
    }

    const actor = await this.users.findOne({ where: { id: authPayload.sub } });
    if (!actor) {
      throw new UnauthorizedException('User record not found');
    }
    if (actor.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('Inactive users cannot complete claims');
    }

    const itemId = typeof rawItemId === 'string' ? rawItemId.trim() : '';
    if (!itemId) {
      throw new BadRequestException('Item id is required');
    }

    const shopId = sanitizeShopId(rawShopId);
    if (!shopId) {
      throw new BadRequestException('shop_id is required');
    }

    const { completedClaim, ...result } = await this.claims.manager.transaction(async (manager) => {
      const claimRepo = manager.getRepository(Claim);

      const qb = claimRepo
        .createQueryBuilder('claim')
        // Lock only the base table to avoid Postgres outer-join FOR UPDATE error
        .setLock('pessimistic_write', undefined, ['claim'])
        .leftJoinAndSelect('claim.item', 'item')
        .leftJoinAndSelect('item.donor', 'donor')
        .leftJoinAndSelect('claim.collector', 'collector')
        .where('item.id = :itemId', { itemId })
        .andWhere('(item.approvedCollectorId IS NULL OR collector.id = item.approvedCollectorId)');

      if (!isAdmin && !isFacility && !isPartner && isCollector) {
        qb.andWhere('collector.id = :actorId', { actorId: actor.id });
      }

      qb.orderBy(
        `CASE WHEN claim.status = :approved THEN 0 WHEN claim.status = :complete THEN 1 WHEN claim.status = :pending THEN 2 ELSE 3 END`,
        'ASC',
      ).addOrderBy('claim.created_at', 'DESC')
        .setParameters({
          approved: ClaimStatus.APPROVED,
          complete: ClaimStatus.COMPLETE,
          pending: ClaimStatus.PENDING_APPROVAL,
        });

      const claim = await qb.getOne();

      if (!claim) {
        throw new NotFoundException('Claim not found for item');
      }

      const expectedShopId =
        typeof claim.item?.dropoffLocationId === 'string'
          ? sanitizeShopId(claim.item.dropoffLocationId)
          : '';
      if (expectedShopId && expectedShopId.toLowerCase() !== shopId.toLowerCase()) {
        throw new ForbiddenException('Drop-off location mismatch');
      }

      // Partners act as staff only for drop-offs at a shop they own; never for exchanges.
      const actsAsStaff = isAdmin || isFacility || (isPartner && await this.partnerOwnsDropoff(actor.id, claim.item?.dropoffLocationId));
      if (!actsAsStaff) {
        if (!claim.collector || claim.collector.id !== actor.id) {
          throw new ForbiddenException('You are not allowed to complete this claim');
        }
      }

      const { response, completedClaim: completed } = await this.applyCompletion(manager, claim, shopId);
      if (completed && isHandoffV2Enabled()) {
        // Custody record for the partner scan path; shop recorded only when it is the
        // bound drop-off shop and an existing shop row (shop_id is a foreign key).
        await recordCustodyEvent(manager, {
          itemId: claim.item.id,
          donorId: claim.item?.donor?.id ?? null,
          collectorId: claim.collector?.id ?? null,
          confirmedBy: actor.id,
          method: 'scan',
          shopId: expectedShopId ? await resolveCustodyShopId(manager, claim.item.dropoffLocationId) : null,
        });
      }
      return response;
    });

    if (completedClaim) await this.notifyClaimCollection(completedClaim, shopId);
    return result;
  }

  // Manual completion without QR; allows donor or collector (and admin/facility/partner)
  async completeClaimOutManual(authPayload: any, rawItemId: string, rawShopId?: string) {
    if (!authPayload || typeof authPayload.sub !== 'string') {
      throw new UnauthorizedException('Authenticated user context not found');
    }

    const isAdmin = userHasRole(authPayload, RoleCode.ADMIN);
    const isFacility = userHasRole(authPayload, RoleCode.FACILITY);
    const isPartner = userHasRole(authPayload, RoleCode.PARTNER);

    const actor = await this.users.findOne({ where: { id: authPayload.sub } });
    if (!actor) {
      throw new UnauthorizedException('User record not found');
    }
    if (actor.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('Inactive users cannot complete claims');
    }

    const itemId = typeof rawItemId === 'string' ? rawItemId.trim() : '';
    if (!itemId) {
      throw new BadRequestException('Item id is required');
    }

    const providedShopId = sanitizeShopId(rawShopId);

    const { completedClaim, ...result } = await this.claims.manager.transaction(async (manager) => {
      const claimRepo = manager.getRepository(Claim);

      const qb = claimRepo
        .createQueryBuilder('claim')
        // Lock only the base table to avoid Postgres outer-join FOR UPDATE error
        .setLock('pessimistic_write', undefined, ['claim'])
        .leftJoinAndSelect('claim.item', 'item')
        .leftJoinAndSelect('item.donor', 'donor')
        .leftJoinAndSelect('claim.collector', 'collector')
        .where('item.id = :itemId', { itemId })
        .andWhere('(item.approvedCollectorId IS NULL OR collector.id = item.approvedCollectorId)')
        .orderBy(
          `CASE WHEN claim.status = :approved THEN 0 WHEN claim.status = :complete THEN 1 WHEN claim.status = :pending THEN 2 ELSE 3 END`,
          'ASC',
        )
        .addOrderBy('claim.created_at', 'DESC')
        .setParameters({
          approved: ClaimStatus.APPROVED,
          complete: ClaimStatus.COMPLETE,
          pending: ClaimStatus.PENDING_APPROVAL,
        });

      // Do not restrict by collector here: donors (who carry the 'customer' alias that maps to 'collector')
      // must be able to complete as the item owner. Authorization is enforced after fetching the claim.

      const claim = await qb.getOne();
      if (!claim) {
        throw new NotFoundException('Claim not found for item');
      }

      const donorId = claim.item?.donor?.id;
      const isDonor = donorId === actor.id;
      // Partners act as staff only for drop-offs at a shop they own; never for exchanges.
      const isStaff = isAdmin || isFacility || (isPartner && await this.partnerOwnsDropoff(actor.id, claim.item?.dropoffLocationId));
      const approvedCollectorId = claim.item?.approvedCollectorId;

      // The collector lock does not prevent the donor from recording the handoff.
      if (!isStaff && !isDonor && approvedCollectorId && approvedCollectorId !== actor.id) {
        throw new ForbiddenException('This item is locked for another collector');
      }

      if (!isStaff && !isDonor && claim.collector?.id !== actor.id) {
        throw new ForbiddenException('Only the donor or assigned collector may complete this claim');
      }

      // If donation flow has a drop-off location, require a matching shop id
      const expectedShopId =
        typeof claim.item?.dropoffLocationId === 'string' ? sanitizeShopId(claim.item.dropoffLocationId) : '';
      if (expectedShopId) {
        if (!providedShopId) {
          throw new BadRequestException('shop_id is required for donation drop-offs');
        }
        if (expectedShopId.toLowerCase() !== providedShopId.toLowerCase()) {
          throw new ForbiddenException('Drop-off location mismatch');
        }
      }

      const scanShopId = providedShopId || null;
      const { response, completedClaim: completed } = await this.applyCompletion(manager, claim, scanShopId);
      if (completed && isHandoffV2Enabled()) {
        // Custody record for the manual path (no QR, no typed code). Only the bound
        // drop-off shop is recorded, and only when it is an existing shop row: an
        // unbound shop_id is free text and is not a shop reference.
        await recordCustodyEvent(manager, {
          itemId: claim.item.id,
          donorId: donorId ?? null,
          collectorId: claim.collector?.id ?? null,
          confirmedBy: actor.id,
          method: 'manual',
          shopId: expectedShopId ? await resolveCustodyShopId(manager, claim.item.dropoffLocationId) : null,
        });
      }
      return response;
    });

    if (completedClaim) await this.notifyClaimCollection(completedClaim, providedShopId);
    return result;
  }

  /**
   * Shared completion tail for a claim row already locked by the caller's
   * transaction: state checks, claim/item update, scan event, rewards and
   * progress. Notifications stay with the caller, after commit.
   */
  private async applyCompletion(
    manager: EntityManager,
    claim: Claim,
    scanShopId: string | null,
  ): Promise<{ response: CompletionResponse & { completedClaim: Claim | null }; completedClaim: Claim | null; completedAt: Date }> {
    const claimRepo = manager.getRepository(Claim);
    const itemRepo = manager.getRepository(Item);

    if (claim.status === ClaimStatus.REJECTED || claim.status === ClaimStatus.CANCELLED) {
      throw new ConflictException('This claim can no longer be completed');
    }
    if (claim.status === ClaimStatus.PENDING_APPROVAL) {
      throw new ConflictException('Claim must be approved before completion');
    }

    if (claim.status === ClaimStatus.COMPLETE) {
      const completedAt =
        claim.completedAt instanceof Date && !Number.isNaN(claim.completedAt.getTime()) ? claim.completedAt : new Date();
      if (completedAt !== claim.completedAt) {
        claim.completedAt = completedAt;
        await claimRepo.save(claim);
      }
      const events = await fetchScanEvents(manager, claim.item.id);
      return {
        response: {
          id: claim.id,
          status: claim.status,
          scan_type: ScanType.CLAIM_OUT,
          scan_result: 'already_completed',
          ...completionItemMetrics(claim.item),
          completed_at: completedAt.toISOString(),
          scan_events: events,
          completedClaim: null,
        },
        completedClaim: null,
        completedAt,
      };
    }

    if (claim.status !== ClaimStatus.APPROVED) {
      throw new ConflictException('Claim is not eligible for completion');
    }

    const completionDate = new Date();
    claim.status = ClaimStatus.COMPLETE;
    claim.completedAt = completionDate;

    await claimRepo.save(claim);
    await itemRepo.update(claim.item.id, { status: ItemStatus.COMPLETE });
    await recordScanEvent(manager, claim.item.id, ScanType.CLAIM_OUT, scanShopId, completionDate);
    const handoverActorClass = await resolveActorClassInTransaction(manager, claim.item?.donor);
    const handoverRoute = resolveHandoverChannel(claim.item, handoverActorClass);
    const handoverZone = resolveReportingZone(claim.item?.latitude, claim.item?.longitude);
    await recordReportingEvent(manager, {
      type: 'handover.recorded',
      occurredAt: completionDate,
      councilId: handoverZone.councilId,
      zoneCode: handoverZone.zoneCode,
      itemId: claim.item.id,
      actorClass: handoverActorClass,
      partnerOrgId: handoverRoute.partnerOrgId,
      channel: handoverRoute.channel,
      partnerRoute: handoverRoute.partnerRoute,
      material: resolveReportingMaterial(claim.item.category),
      category: resolveReportingCategory(claim.item.category),
    });

    // Rewards: idempotent award for claim completion
    try {
      await this.rewards.awardOnClaimComplete(manager, claim);
    } catch {
      // Preserve the existing completion flow if reward allocation fails.
    }

    try {
      await this.recordExchangeProgress(manager, claim, claim.item?.donor?.id, completionDate);
    } catch {
      // Progress-update failures are tolerated by the existing completion flow.
    }

    const events = await fetchScanEvents(manager, claim.item.id);
    return {
      response: {
        id: claim.id,
        status: claim.status,
        scan_type: ScanType.CLAIM_OUT,
        scan_result: 'completed',
        ...completionItemMetrics(claim.item),
        completed_at: completionDate.toISOString(),
        scan_events: events,
        completedClaim: claim,
      },
      completedClaim: claim,
      completedAt: completionDate,
    };
  }

  // ---- Handoff v2 (HANDOFF_V2_ENABLED). Called by HandoffService inside its transaction.
  // Lock order everywhere: claim row, then handoff_token row, then item row.

  /** Locks the approved claim of the collector the item is reserved for. */
  async lockApprovedClaimForItem(manager: EntityManager, itemId: string): Promise<Claim | null> {
    return manager
      .getRepository(Claim)
      .createQueryBuilder('claim')
      .setLock('pessimistic_write', undefined, ['claim'])
      .leftJoinAndSelect('claim.item', 'item')
      .leftJoinAndSelect('item.donor', 'donor')
      .leftJoinAndSelect('claim.collector', 'collector')
      .where('item.id = :itemId', { itemId })
      .andWhere('claim.status = :approved', { approved: ClaimStatus.APPROVED })
      .andWhere('collector.id = item.approvedCollectorId')
      .orderBy('claim.created_at', 'DESC')
      .getOne();
  }

  /** Locks the claim a handoff token is bound to. */
  async lockClaimForHandoff(manager: EntityManager, claimId: string): Promise<Claim | null> {
    return manager
      .getRepository(Claim)
      .createQueryBuilder('claim')
      .setLock('pessimistic_write', undefined, ['claim'])
      .leftJoinAndSelect('claim.item', 'item')
      .leftJoinAndSelect('item.donor', 'donor')
      .leftJoinAndSelect('claim.collector', 'collector')
      .where('claim.id = :claimId', { claimId })
      .getOne();
  }

  /**
   * Completes exactly the bound claim through the existing completion tail.
   * Unlike the scan/manual paths an already-complete claim is a 409, not an
   * idempotent success: the token must not be consumed for a no-op.
   */
  async completeLockedHandoffClaim(
    manager: EntityManager,
    claim: Claim,
    binding: HandoffClaimBinding,
  ): Promise<{ claim: Claim; completedAt: Date }> {
    const item = claim.item;
    const expectedShopId = typeof item?.dropoffLocationId === 'string' ? sanitizeShopId(item.dropoffLocationId) : '';
    const boundShopId = binding.shopId ? sanitizeShopId(binding.shopId) : '';
    if (
      claim.id !== binding.claimId ||
      item?.id !== binding.itemId ||
      claim.collector?.id !== binding.collectorId ||
      item?.approvedCollectorId !== binding.collectorId ||
      expectedShopId.toLowerCase() !== boundShopId.toLowerCase()
    ) {
      throw new ConflictException('The claim for this handoff has changed');
    }
    if (claim.status !== ClaimStatus.APPROVED) {
      throw new ConflictException(
        claim.status === ClaimStatus.COMPLETE ? 'This claim is already complete' : 'Claim is not eligible for completion',
      );
    }
    const { completedClaim, completedAt } = await this.applyCompletion(manager, claim, boundShopId || null);
    if (!completedClaim) throw new ConflictException('Claim is not eligible for completion');
    return { claim: completedClaim, completedAt };
  }

  /** Post-commit notifications, identical to the scan and manual paths. */
  async notifyHandoffCompletion(claim: Claim, shopId: string | null): Promise<void> {
    await this.notifyClaimCollection(claim, shopId ?? '');
  }

  private async recordExchangeProgress(
    manager: EntityManager,
    claim: Claim,
    donorId: string | null | undefined,
    completedAt: Date,
  ): Promise<void> {
    const participants: Array<{ userId: string; role: 'collector' | 'donor' }> = [];
    if (claim.collector?.id) participants.push({ userId: claim.collector.id, role: 'collector' });
    if (donorId) participants.push({ userId: donorId, role: 'donor' });
    // Match the wallet reward lock order in RewardsService for reciprocal exchanges.
    participants.sort((left, right) => left.userId.localeCompare(right.userId));
    for (const { userId, role } of participants) {
      await this.gamification.recordExchangeCompleted(manager, userId, claim.id, role, completedAt);
    }
  }

  private async notifyClaimCollection(claim: Claim, shopId: string): Promise<void> {
    const donorId = claim.item.donor?.id;
    if (!donorId) return;

    const { id: itemId, title } = claim.item;
    const collectorId = claim.collector?.id;
    // Notification inserts use a separate connection and need the user locks released by commit.
    try {
      if (collectorId) {
        await this.notifications.notifyItemCollected(donorId, collectorId, itemId, title ?? undefined);
      }
      if (shopId) {
        await this.notifications.notifyDropOff(donorId, itemId, title ?? undefined);
        const shop = await this.shops.findOne({ where: { id: shopId }, relations: { owner: true } });
        if (shop?.owner?.id) {
          await this.notifications.notifyDropIn(shop.owner.id, donorId, itemId, title ?? undefined);
        }
      }
    } catch {
      // Notification failures do not change an already committed collection.
    }
  }
}


function completionItemMetrics(item: Item): { category: string | null; weight_kg: number | null } {
  return {
    category: typeof item.category === 'string' ? item.category : null,
    weight_kg: typeof item.weightKg === 'number' && Number.isFinite(item.weightKg) && item.weightKg >= 0 ? item.weightKg : null,
  };
}
