import { randomUUID } from 'node:crypto';

import { EntityManager } from 'typeorm';

/**
 * qr/code: handoff v2 (scanned QR or typed code); manual: POST /items/:id/collect
 * ("Confirm collection", no code); scan: partner POST /qr/item/:id/claim-out.
 */
export type CustodyMethod = 'qr' | 'code' | 'manual' | 'scan';

const CUSTODY_METHODS: readonly CustodyMethod[] = ['qr', 'code', 'manual', 'scan'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CustodyEventInput {
  itemId: string;
  donorId: string | null;
  collectorId: string | null;
  confirmedBy: string;
  method: CustodyMethod;
  shopId: string | null;
}

/**
 * Appends a custody record (migration 1700000000037). Callers run this inside
 * the completion transaction, so a failure aborts the whole completion; only
 * call it while HANDOFF_V2_ENABLED is on, after the migration has been applied.
 */
export async function recordCustodyEvent(manager: EntityManager, event: CustodyEventInput): Promise<void> {
  await manager.query(
    'INSERT INTO public.item_custody_event (id, item_id, donor_id, collector_id, confirmed_by, method, shop_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [randomUUID(), event.itemId, event.donorId, event.collectorId, event.confirmedBy, event.method, event.shopId],
  );
}

/**
 * item_custody_event.shop_id is a uuid foreign key to public.shop, but an item's
 * dropoffLocationId is free text. Returns the id only when it names an existing
 * shop, else null, so a stale or non-shop drop-off id never fails a completion.
 */
export async function resolveCustodyShopId(manager: EntityManager, candidate: string | null | undefined): Promise<string | null> {
  const id = typeof candidate === 'string' ? candidate.trim() : '';
  if (!UUID_PATTERN.test(id)) return null;
  const rows: Array<{ id: string }> = await manager.query('SELECT id FROM public.shop WHERE id = $1', [id]);
  return Array.isArray(rows) && rows.length > 0 ? rows[0].id : null;
}

export const handoffMethodKey = (itemId: string, collectorId: string): string => `${itemId}:${collectorId}`;

/**
 * Latest custody method per (item, collector), keyed by handoffMethodKey. Read
 * only while HANDOFF_V2_ENABLED is on: migration 037 may be absent otherwise.
 */
export async function fetchHandoffMethods(
  runner: Pick<EntityManager, 'query'>,
  itemIds: readonly string[],
): Promise<Map<string, CustodyMethod>> {
  const ids = Array.from(new Set(itemIds.filter((id) => UUID_PATTERN.test(id))));
  const methods = new Map<string, CustodyMethod>();
  if (ids.length === 0) return methods;
  const rows: Array<{ item_id: string; collector_id: string | null; method: string }> = await runner.query(
    'SELECT DISTINCT ON (item_id, collector_id) item_id, collector_id, method FROM public.item_custody_event WHERE item_id = ANY($1::uuid[]) ORDER BY item_id, collector_id, created_at DESC',
    [ids],
  );
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.collector_id && (CUSTODY_METHODS as readonly string[]).includes(row.method)) {
      methods.set(handoffMethodKey(row.item_id, row.collector_id), row.method as CustodyMethod);
    }
  }
  return methods;
}
