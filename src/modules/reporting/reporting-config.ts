// Council Dashboard L1 reporting outbox. Reads the environment at call time
// so the flag can be toggled by a restart without a code change.
type Environment = Readonly<Record<string, string | undefined>>;

/** Off unless COUNCIL_REPORTING_OUTBOX_ENABLED is strictly "true". */
export function isCouncilReportingOutboxEnabled(environment: Environment = process.env): boolean {
  return environment.COUNCIL_REPORTING_OUTBOX_ENABLED === 'true';
}
