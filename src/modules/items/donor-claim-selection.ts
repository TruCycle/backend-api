import { Claim, ClaimStatus } from '../claims/claim.entity';

const PRIORITY: Partial<Record<ClaimStatus, number>> = {
  [ClaimStatus.APPROVED]: 0,
  [ClaimStatus.COMPLETE]: 1,
};

function createdAtMs(claim: Claim): number {
  const time = claim.createdAt instanceof Date ? claim.createdAt.getTime() : NaN;
  return Number.isNaN(time) ? 0 : time;
}

/**
 * Picks the claim shown on each of the donor's items. With the handoff flag on
 * the approved claim wins, then a completed one, then the most recent; with it
 * off the legacy behaviour (last row returned) is kept unchanged.
 */
export function selectDonorViewClaims(claims: readonly Claim[], preferApproved: boolean): Map<string, Claim> {
  const selected = new Map<string, Claim>();
  for (const claim of claims) {
    const itemId = claim.item?.id;
    if (!itemId) continue;
    const current = selected.get(itemId);
    if (!preferApproved || !current) {
      selected.set(itemId, claim);
      continue;
    }
    const rank = PRIORITY[claim.status] ?? 2;
    const currentRank = PRIORITY[current.status] ?? 2;
    if (rank < currentRank || (rank === currentRank && createdAtMs(claim) > createdAtMs(current))) {
      selected.set(itemId, claim);
    }
  }
  return selected;
}
