import { Claim, ClaimStatus } from '../claims/claim.entity';

// Approved first, then pending requests, then completed and closed claims.
const STATUS_ORDER: Record<ClaimStatus, number> = {
  [ClaimStatus.APPROVED]: 0,
  [ClaimStatus.PENDING_APPROVAL]: 1,
  [ClaimStatus.COMPLETE]: 2,
  [ClaimStatus.REJECTED]: 3,
  [ClaimStatus.CANCELLED]: 4,
};

function createdAtMs(claim: Claim): number {
  const time = claim.createdAt instanceof Date ? claim.createdAt.getTime() : NaN;
  return Number.isNaN(time) ? 0 : time;
}

function compareClaims(first: Claim, second: Claim): number {
  const rank = (claim: Claim) => STATUS_ORDER[claim.status] ?? 5;
  return rank(first) - rank(second)
    || createdAtMs(first) - createdAtMs(second)
    || String(first.id).localeCompare(String(second.id));
}

/** Every claim on each of the donor's items, keyed by item id, in a stable order. */
export function groupDonorItemClaims(claims: readonly Claim[]): Map<string, Claim[]> {
  const grouped = new Map<string, Claim[]>();
  for (const claim of claims) {
    const itemId = claim.item?.id;
    if (!itemId) continue;
    const list = grouped.get(itemId);
    if (list) list.push(claim); else grouped.set(itemId, [claim]);
  }
  for (const list of grouped.values()) list.sort(compareClaims);
  return grouped;
}
