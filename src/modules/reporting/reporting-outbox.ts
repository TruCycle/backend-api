import { randomUUID } from 'node:crypto';

import { EntityManager } from 'typeorm';

import { ItemPickupOption } from '../items/item.entity';
import { RoleCode } from '../users/role.entity';
import { User } from '../users/user.entity';

import { isCouncilReportingOutboxEnabled } from './reporting-config';

export const REPORTING_EVENT_TYPES = [
  'item.listed',
  'item.check_passed',
  'item.check_failed',
  'item.matched',
  'handover.recorded',
  'handover.refused',
  'item.withdrawn',
  'item.expired',
  'recycling_point.used',
  'flytipping.reported',
] as const;
export type ReportingEventType = (typeof REPORTING_EVENT_TYPES)[number];

export const REPORTING_ACTOR_CLASSES = ['resident', 'business', 'partner'] as const;
export type ReportingActorClass = (typeof REPORTING_ACTOR_CLASSES)[number];

export const REPORTING_CHANNELS = ['p2p', 'b2c', 'b2b', 'recycling_point'] as const;
export type ReportingChannel = (typeof REPORTING_CHANNELS)[number];

export const REPORTING_MATERIALS = [
  'furniture',
  'electricals',
  'textiles',
  'wood',
  'metal',
  'plastics',
  'mixed',
  'other',
] as const;
export type ReportingMaterial = (typeof REPORTING_MATERIALS)[number];

const SAFE_REPORTING_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANNELS_REQUIRING_EXCHANGE: readonly ReportingEventType[] = ['handover.recorded', 'recycling_point.used'];

export interface ReportingOutboxEventInput {
  type: ReportingEventType;
  occurredAt: Date;
  councilId: string | null;
  zoneCode: string | null;
  itemId: string | null;
  actorClass: ReportingActorClass;
  partnerOrgId?: string | null;
  channel?: ReportingChannel | null;
  partnerRoute?: boolean | null;
  material?: ReportingMaterial | null;
  category?: string | null;
}

/**
 * Normalizes a Contract v1 safe identifier (`council_id` or `zone_code`),
 * rejecting postcodes with spaces, street addresses, or unsafe characters.
 */
export function sanitizeReportingCode(value?: string | null): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return SAFE_REPORTING_CODE_PATTERN.test(normalized) ? normalized : null;
}

export function sanitizeReportingUuid(value?: string | null): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return UUID_PATTERN.test(trimmed) ? trimmed : null;
}

export function resolveActorClass(user?: Pick<User, 'userRoles'> | null): ReportingActorClass {
  const roles = Array.isArray(user?.userRoles) ? user.userRoles : [];
  for (const link of roles) {
    const code = link?.role?.code;
    if (code === RoleCode.PARTNER || code === RoleCode.FACILITY) {
      return 'partner';
    }
  }
  return 'resident';
}

export function resolveReportingCategory(rawCategory?: string | null): string | null {
  if (typeof rawCategory !== 'string') return null;
  const collapsed = rawCategory.trim().replace(/\s+/g, ' ');
  return collapsed.length > 0 ? collapsed.slice(0, 80) : null;
}

export function resolveReportingMaterial(rawCategory?: string | null): ReportingMaterial | null {
  const normalized = resolveReportingCategory(rawCategory)?.toLowerCase();
  if (!normalized) return null;
  if (/\b(sofa|chair|table|desk|bed|wardrobe|cabinet|shelf|furniture)\b/.test(normalized)) {
    return 'furniture';
  }
  if (/\b(electronics?|electricals?|laptop|phone|tv|monitor|appliance|microwave|kettle|toaster|fridge)\b/.test(normalized)) {
    return 'electricals';
  }
  if (/\b(cloth(?:ing|es)?|textile|fabric|shoe|shoes|coat|jacket|curtain|bedding)\b/.test(normalized)) {
    return 'textiles';
  }
  if (/\b(wood|timber|pallet)\b/.test(normalized)) {
    return 'wood';
  }
  if (/\b(metal|steel|aluminium|iron|bike|bicycle)\b/.test(normalized)) {
    return 'metal';
  }
  if (/\b(plastic|plastics|toy|toys)\b/.test(normalized)) {
    return 'plastics';
  }
  if (/\b(mixed|bundle)\b/.test(normalized)) {
    return 'mixed';
  }
  return 'other';
}

export function isPartnerRouteItem(
  item: { pickupOption?: ItemPickupOption | null; dropoffLocationId?: string | null },
  scanShopId?: string | null,
): { partnerRoute: boolean; partnerOrgId: string | null } {
  const partnerOrgId = sanitizeReportingUuid(item.dropoffLocationId) ?? sanitizeReportingUuid(scanShopId);
  const partnerRoute =
    item.pickupOption === ItemPickupOption.DONATE ||
    item.pickupOption === ItemPickupOption.RECYCLE ||
    partnerOrgId !== null;
  return { partnerRoute, partnerOrgId };
}

export function resolveHandoverChannel(
  item: { pickupOption?: ItemPickupOption | null; dropoffLocationId?: string | null },
  actorClass: ReportingActorClass,
  scanShopId?: string | null,
): { channel: ReportingChannel; partnerRoute: boolean; partnerOrgId: string | null } {
  const { partnerRoute, partnerOrgId } = isPartnerRouteItem(item, scanShopId);
  if (item.pickupOption === ItemPickupOption.RECYCLE) {
    return { channel: 'recycling_point', partnerRoute, partnerOrgId };
  }
  if (actorClass === 'business') {
    return { channel: 'b2c', partnerRoute, partnerOrgId };
  }
  return { channel: 'p2p', partnerRoute, partnerOrgId };
}

/**
 * Appends a zero-PII Contract v1 event to `reporting_in.council_event_outbox`
 * inside the caller's database transaction (migration 040). Returns `false`
 * with zero queries while `COUNCIL_REPORTING_OUTBOX_ENABLED` is off.
 */
export async function recordReportingEvent(
  manager: Pick<EntityManager, 'query'>,
  input: ReportingOutboxEventInput,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<boolean> {
  if (!isCouncilReportingOutboxEnabled(environment)) {
    return false;
  }

  const itemId = input.type === 'flytipping.reported' ? null : sanitizeReportingUuid(input.itemId);
  if (input.type !== 'flytipping.reported' && input.itemId !== null && itemId === null) {
    throw new RangeError(`Invalid reporting item_id for ${input.type}`);
  }

  const channel = input.channel ?? null;
  if (CHANNELS_REQUIRING_EXCHANGE.includes(input.type) && channel === null) {
    throw new RangeError(`Reporting event ${input.type} requires a channel`);
  }

  const occurredAt =
    input.occurredAt instanceof Date && !Number.isNaN(input.occurredAt.getTime())
      ? input.occurredAt
      : new Date();

  await manager.query(
    `INSERT INTO reporting_in.council_event_outbox (
      id, event_type, occurred_at, council_id, zone_code, item_id,
      actor_class, partner_org_id, channel, partner_route, material, category
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      randomUUID(),
      input.type,
      occurredAt.toISOString(),
      sanitizeReportingCode(input.councilId),
      sanitizeReportingCode(input.zoneCode),
      itemId,
      input.actorClass,
      sanitizeReportingUuid(input.partnerOrgId),
      channel,
      input.partnerRoute ?? null,
      input.material ?? null,
      resolveReportingCategory(input.category),
    ],
  );
  return true;
}
