import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { Claim, ClaimStatus } from '../claims/claim.entity';
import { Item, ItemPickupOption, ItemStatus } from '../items/item.entity';
import { RoleCode } from '../users/role.entity';
import { userHasAnyRole, userHasRole } from '../users/role.utils';
import { Shop } from '../shops/shop.entity';
import { User, UserStatus } from '../users/user.entity';

import { sanitizeShopId } from './qr.utils';
import { ScanType, fetchScanEvents, recordScanEvent } from './scan-events.util';
import { NearbyItemsAlertService } from '../notifications/nearby-items-alert.service';
interface ActiveActorContext {
  user: User;
  isAdmin: boolean;
}

@Injectable()
export class QrService {
  private readonly qrBaseUrl = (process.env.ITEM_QR_BASE_URL || 'https://cdn.trucycle.com/qrs').replace(/\/$/, '');

  constructor(
    @InjectRepository(Item) private readonly items: Repository<Item>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Claim) private readonly claims: Repository<Claim>,
    private readonly nearbyAlerts: NearbyItemsAlertService,
    @InjectRepository(Shop) private readonly shops: Repository<Shop>,
  ) {}

  // A scan is accepted only for a real item with an APPROVED claim, by a party to
  // that claim (approved collector, donor, the partner who owns the drop-off shop,
  // or admin/facility staff), at the item's drop-off shop when it has one.
  // Failing checks return 403 without revealing whether the item exists.
  // Limit: the scan does not itself complete anything, and completion is a
  // separate call; binding the scanned code to the completion is the signed
  // handoff token (HANDOFF_V2, release 3).
  async authorizeScan(authPayload: any, scan: { qrPayload: string; itemId?: string; shopId?: string }): Promise<{ itemId: string }> {
    const actorId = typeof authPayload?.sub === 'string' ? authPayload.sub : '';
    if (!actorId) throw new UnauthorizedException('Authenticated user context not found');
    const itemId = parseItemQrPayload(scan.qrPayload);
    if (!itemId) throw new BadRequestException('This is not a TruCycle item QR code');
    const denied = () => new ForbiddenException('This scan is not allowed for your account');
    if (scan.itemId !== undefined && scan.itemId.toLowerCase() !== itemId) throw denied();

    const item = await this.items.findOne({ where: { id: itemId }, relations: { donor: true } });
    if (!item) throw denied();
    const claim = await this.claims.findOne({
      where: { item: { id: itemId }, status: ClaimStatus.APPROVED },
      relations: { collector: true },
      order: { createdAt: 'DESC' },
    });
    if (!claim) throw denied();

    const dropoff = typeof item.dropoffLocationId === 'string' ? sanitizeShopId(item.dropoffLocationId) : '';
    if (dropoff && (!scan.shopId || sanitizeShopId(scan.shopId).toLowerCase() !== dropoff.toLowerCase())) throw denied();

    const isStaff = userHasAnyRole(authPayload, [RoleCode.ADMIN, RoleCode.FACILITY]);
    const isDonor = item.donor?.id === actorId;
    const isApprovedCollector = claim.collector?.id === actorId && (!item.approvedCollectorId || item.approvedCollectorId === actorId);
    let isOwningPartner = false;
    if (!isStaff && !isDonor && !isApprovedCollector && dropoff && userHasRole(authPayload, RoleCode.PARTNER)) {
      const shop = await this.shops.findOne({ where: { id: dropoff }, relations: { owner: true } });
      isOwningPartner = shop?.owner?.id === actorId;
    }
    if (!isStaff && !isDonor && !isApprovedCollector && !isOwningPartner) throw denied();
    return { itemId };
  }

  private resolveQrCode(item: Item): string {
    if (typeof item.qrCodeUrl === 'string' && item.qrCodeUrl.trim()) {
      return item.qrCodeUrl.trim();
    }
    return `${this.qrBaseUrl}/item-${item.id}.png`;
  }

  private async resolveActor(authPayload: any): Promise<ActiveActorContext> {
    if (!authPayload || typeof authPayload.sub !== 'string') {
      throw new UnauthorizedException('Authenticated user context not found');
    }
    const actorId = authPayload.sub.trim();
    if (!actorId) {
      throw new UnauthorizedException('Authenticated user context not found');
    }

    const user = await this.users.findOne({ where: { id: actorId } });
    if (!user) {
      throw new UnauthorizedException('User record not found');
    }
    if (user.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('Inactive users cannot perform QR actions');
    }
    const isAdmin = userHasRole(authPayload, RoleCode.ADMIN);
    return { user, isAdmin };
  }

  private ensureFacilityActor(payload: any) {
    if (userHasRole(payload, RoleCode.ADMIN)) {
      return;
    }
    // Allow partners as well as facility staff
    if (!userHasAnyRole(payload, [RoleCode.FACILITY, RoleCode.PARTNER])) {
      throw new ForbiddenException('Facility or partner staff only');
    }
  }

  private ensureLogisticsActor(payload: any) {
    if (userHasRole(payload, RoleCode.ADMIN)) {
      return;
    }
    if (!userHasAnyRole(payload, [RoleCode.PARTNER, RoleCode.FACILITY])) {
      throw new ForbiddenException('Logistics staff only');
    }
  }

  private async ownsShop(actorId: string, shopId: string | null | undefined): Promise<boolean> {
    // A non-UUID id would fail the database cast; treat it as not owned.
    if (typeof shopId !== 'string' || !UUID.test(shopId)) return false;
    const shop = await this.shops.findOne({ where: { id: shopId }, relations: { owner: true } });
    return !!shop && shop.owner?.id === actorId;
  }

  // A partner acts only at a shop they own; admin and facility staff are not
  // limited to one shop. Same 403 whether the shop exists or not.
  private async ensureActsAtShop(payload: any, actorId: string, shopId: string): Promise<void> {
    if (userHasAnyRole(payload, [RoleCode.ADMIN, RoleCode.FACILITY])) return;
    if (!(await this.ownsShop(actorId, shopId))) {
      throw new ForbiddenException('You can only scan items at your own shop');
    }
  }

  async viewItem(authPayload: any, rawItemId: string) {
    const actor = await this.resolveActor(authPayload);

    const itemId = typeof rawItemId === 'string' ? rawItemId.trim() : '';
    if (!itemId) {
      throw new BadRequestException('Item id is required');
    }

    const now = new Date();

    return this.items.manager.transaction(async (manager) => {
      const itemRepo = manager.getRepository(Item);
      const claimRepo = manager.getRepository(Claim);

      const item = await itemRepo.findOne({ where: { id: itemId }, relations: { donor: true } });
      if (!item) {
        throw new NotFoundException('Item not found');
      }

      const claim = await claimRepo.findOne({
        where: {
          item: { id: item.id },
          status: In([ClaimStatus.PENDING_APPROVAL, ClaimStatus.APPROVED, ClaimStatus.COMPLETE]),
        },
        order: { createdAt: 'DESC' },
        relations: { collector: true },
      });

      // Admin and facility staff, the donor, the claim's collector, and the
      // partner who owns the item's drop-off shop; anyone else must not learn
      // about the item. Same 404 as a missing item, so ids cannot be probed.
      const isStaff = userHasAnyRole(authPayload, [RoleCode.ADMIN, RoleCode.FACILITY]);
      const isParty = item.donor?.id === actor.user.id || claim?.collector?.id === actor.user.id;
      const isShopPartner = !isStaff && !isParty && userHasRole(authPayload, RoleCode.PARTNER)
        && await this.ownsShop(actor.user.id, typeof item.dropoffLocationId === 'string' ? sanitizeShopId(item.dropoffLocationId) : null);
      if (!isStaff && !isParty && !isShopPartner) {
        throw new NotFoundException('Item not found');
      }

      await recordScanEvent(manager, item.id, ScanType.ITEM_VIEW, null, now);
      const scanEvents = await fetchScanEvents(manager, item.id);

      return {
        id: item.id,
        status: item.status,
        pickup_option: item.pickupOption,
        qr_code: this.resolveQrCode(item),
        claim: claim
          ? {
              id: claim.id,
              status: claim.status,
              collector_id: claim.collector?.id ?? null,
            }
          : null,
        scan_events: scanEvents,
      };
    });
  }

  async registerDropoff(
    authPayload: any,
    rawItemId: string,
    rawShopId: string,
    rawAction?: string,
    rawReason?: string,
  ) {
    const actor = await this.resolveActor(authPayload);
    this.ensureFacilityActor(authPayload);

    const itemId = typeof rawItemId === 'string' ? rawItemId.trim() : '';
    if (!itemId) {
      throw new BadRequestException('Item id is required');
    }

    const shopId = sanitizeShopId(rawShopId);
    if (!shopId) {
      throw new BadRequestException('shop_id is required');
    }
    await this.ensureActsAtShop(authPayload, actor.user.id, shopId);

    const action =
      typeof rawAction === 'string' && rawAction.trim() ? rawAction.trim().toLowerCase() : 'accept';
    if (action !== 'accept' && action !== 'reject') {
      throw new BadRequestException('Invalid action requested');
    }

    let rejectionReason: string | null = null;
    if (action === 'reject') {
      const trimmedReason =
        typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim().slice(0, 240) : '';
      if (!trimmedReason) {
        throw new BadRequestException('Rejection reason is required');
      }
      rejectionReason = trimmedReason;
    }

    const scanDate = new Date();

    const result = await this.items.manager.transaction(async (manager) => {
      const itemRepo = manager.getRepository(Item);

      const item = await itemRepo
        .createQueryBuilder('item')
        .setLock('pessimistic_write')
        .where('item.id = :itemId', { itemId })
        .getOne();

      if (!item) {
        throw new NotFoundException('Item not found');
      }

      const expectedShopId =
        typeof item.dropoffLocationId === 'string'
          ? sanitizeShopId(item.dropoffLocationId)
          : '';
      if (!expectedShopId) {
        throw new ConflictException('Item is not assigned to a drop-off location');
      }
      if (expectedShopId.toLowerCase() !== shopId.toLowerCase()) {
        throw new ForbiddenException('Drop-off location mismatch');
      }

      if (item.status === ItemStatus.COMPLETE || item.status === ItemStatus.RECYCLED) {
        throw new ConflictException('Item has already completed its lifecycle');
      }

      if (
        item.status !== ItemStatus.PENDING_DROPOFF &&
        item.status !== ItemStatus.AWAITING_COLLECTION
      ) {
        throw new ConflictException('Item is not pending a donor drop-off');
      }

      const transitioned = action === 'reject' || item.status === ItemStatus.PENDING_DROPOFF;
      if (action === 'accept') {
        if (item.status === ItemStatus.PENDING_DROPOFF) {
          item.status = ItemStatus.AWAITING_COLLECTION;
          await itemRepo.save(item);
        }
      } else {
        item.status = ItemStatus.REJECTED;
        await itemRepo.save(item);
      }

      await recordScanEvent(manager, item.id, ScanType.DROP_OFF_IN, shopId, scanDate);
      const scanEvents = await fetchScanEvents(manager, item.id);

      const response: Record<string, unknown> = {
        transitioned,
        scan_result: action === 'reject' ? 'rejected' : 'accepted',
        scan_type: ScanType.DROP_OFF_IN,
        item_status: item.status,
        scanned_at: scanDate.toISOString(),
        scan_events: scanEvents,
      };
      if (rejectionReason) {
        response.rejection_reason = rejectionReason;
      }

      return { response, itemId: item.id, finalStatus: item.status, action } as any;
    });

    // Fire-and-forget email alerts if drop-off was accepted and item is available to collect.
    try {
      if (result?.action === 'accept' && (result?.finalStatus === ItemStatus.AWAITING_COLLECTION || result?.finalStatus === ItemStatus.ACTIVE)) {
        // Do not block response on email sending
        void this.nearbyAlerts.sendNearbyItemDropoffEmails(result.itemId);
      }
    } catch {
      // Synchronous alert-start failures do not block the recorded drop-off.
    }

    return result?.response ?? result;
  }

  async registerRecycleIn(authPayload: any, rawItemId: string, rawShopId: string) {
    const actor = await this.resolveActor(authPayload);
    this.ensureLogisticsActor(authPayload);

    const itemId = typeof rawItemId === 'string' ? rawItemId.trim() : '';
    if (!itemId) {
      throw new BadRequestException('Item id is required');
    }

    const shopId = sanitizeShopId(rawShopId);
    if (!shopId) {
      throw new BadRequestException('shop_id is required');
    }
    await this.ensureActsAtShop(authPayload, actor.user.id, shopId);

    const scanDate = new Date();

    return this.items.manager.transaction(async (manager) => {
      const itemRepo = manager.getRepository(Item);

      const item = await itemRepo
        .createQueryBuilder('item')
        .setLock('pessimistic_write')
        .where('item.id = :itemId', { itemId })
        .getOne();

      if (!item) {
        throw new NotFoundException('Item not found');
      }
      if (item.pickupOption !== ItemPickupOption.RECYCLE) {
        throw new ConflictException('Item is not configured for the recycle workflow');
      }
      if (item.status === ItemStatus.RECYCLED) {
        throw new ConflictException('Item has already been recycled');
      }
      if (item.status === ItemStatus.PENDING_RECYCLE_PROCESSING) {
        await recordScanEvent(manager, item.id, ScanType.RECYCLE_IN, shopId, scanDate);
        const scanEvents = await fetchScanEvents(manager, item.id);
        return {
          id: item.id,
          status: item.status,
          recycle_in_at: scanDate.toISOString(),
          shop_id: shopId,
          scan_events: scanEvents,
        };
      }
      if (item.status !== ItemStatus.PENDING_RECYCLE) {
        throw new ConflictException('Item is not ready for recycle intake');
      }

      item.status = ItemStatus.PENDING_RECYCLE_PROCESSING;
      await itemRepo.save(item);

      await recordScanEvent(manager, item.id, ScanType.RECYCLE_IN, shopId, scanDate);
      const scanEvents = await fetchScanEvents(manager, item.id);

      return {
        id: item.id,
        status: item.status,
        recycle_in_at: scanDate.toISOString(),
        shop_id: shopId,
        scan_events: scanEvents,
      };
    });
  }

  async registerRecycleOut(authPayload: any, rawItemId: string, rawShopId: string) {
    const actor = await this.resolveActor(authPayload);
    this.ensureLogisticsActor(authPayload);

    const itemId = typeof rawItemId === 'string' ? rawItemId.trim() : '';
    if (!itemId) {
      throw new BadRequestException('Item id is required');
    }

    const shopId = sanitizeShopId(rawShopId);
    if (!shopId) {
      throw new BadRequestException('shop_id is required');
    }
    await this.ensureActsAtShop(authPayload, actor.user.id, shopId);

    const scanDate = new Date();

    return this.items.manager.transaction(async (manager) => {
      const itemRepo = manager.getRepository(Item);

      const item = await itemRepo
        .createQueryBuilder('item')
        .setLock('pessimistic_write')
        .where('item.id = :itemId', { itemId })
        .getOne();

      if (!item) {
        throw new NotFoundException('Item not found');
      }
      if (item.pickupOption !== ItemPickupOption.RECYCLE) {
        throw new ConflictException('Item is not configured for the recycle workflow');
      }
      if (item.status === ItemStatus.RECYCLED) {
        await recordScanEvent(manager, item.id, ScanType.RECYCLE_OUT, shopId, scanDate);
        const scanEvents = await fetchScanEvents(manager, item.id);
        return {
          id: item.id,
          status: item.status,
          recycle_out_at: scanDate.toISOString(),
          shop_id: shopId,
          scan_events: scanEvents,
        };
      }
      if (item.status !== ItemStatus.PENDING_RECYCLE_PROCESSING) {
        throw new ConflictException('Item is not awaiting recycle completion');
      }

      item.status = ItemStatus.RECYCLED;
      await itemRepo.save(item);

      await recordScanEvent(manager, item.id, ScanType.RECYCLE_OUT, shopId, scanDate);
      const scanEvents = await fetchScanEvents(manager, item.id);

      return {
        id: item.id,
        status: item.status,
        recycle_out_at: scanDate.toISOString(),
        shop_id: shopId,
        scan_events: scanEvents,
      };
    });
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Item QR codes encode either `<base>/qr/item/<uuid>/view` or the bare item id.
// BACKEND_BASE_URL may carry a path prefix (e.g. /api), so match the path's end.
export function parseItemQrPayload(payload: string): string | null {
  const value = typeof payload === 'string' ? payload.trim() : '';
  if (UUID.test(value)) return value.toLowerCase();
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const match = url.pathname.match(/\/qr\/item\/([^/]+)\/view\/?$/);
    return match && UUID.test(match[1]) ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}
