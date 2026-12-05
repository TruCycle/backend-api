// Migration 038 (request_rate_counter) is only read or written while
// REQUEST_RATE_LIMITS is set, so readiness requires it only then. This lets the
// code deploy before 038 is applied (038 must wait for 037 in the ledger).
const REQUEST_RATE_MIGRATION = 'CreateRequestRateCounters1700000000038';

export function withoutDisabledRequestRateMigration(
  registered: readonly string[],
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  if (environment.REQUEST_RATE_LIMITS?.trim()) return [...registered];
  return registered.filter((name) => name !== REQUEST_RATE_MIGRATION);
}
