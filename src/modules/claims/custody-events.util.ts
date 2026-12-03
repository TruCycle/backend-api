import { randomUUID } from 'node:crypto';

import { EntityManager } from 'typeorm';

/** qr/code: handoff v2; manual: POST /items/:id/collect; scan: partner POST /qr/item/:id/claim-out. */
export type CustodyMethod = 'qr' | 'code' | 'manual' | 'scan';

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
