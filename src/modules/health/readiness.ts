import { isHandoffV2Enabled } from '../handoff/handoff-config';
import { isCouncilReportingOutboxEnabled } from '../reporting/reporting-config';

// Ready only when the database answers and every registered migration is in the ledger.
// Deploying code before its migrations would otherwise pass /auth/health while login fails.
export async function checkReadiness(
  query: (sql: string) => Promise<Array<{ name: string }>>,
  expectedMigrations: readonly string[],
): Promise<boolean> {
  try {
    const applied = new Set((await query('SELECT name FROM public.migrations')).map((row) => row.name));
    return expectedMigrations.every((name) => applied.has(name));
  } catch {
    return false;
  }
}

// Optional feature tables stay untouched while their flag is off, so a deploy
// that precedes their migration stays ready until the flag is turned on. Once
// enabled, readiness fails closed if the migration has not been applied yet.
const FLAG_GATED_MIGRATIONS: ReadonlyArray<{
  name: string;
  requiredWhen: (environment: Readonly<Record<string, string | undefined>>) => boolean;
}> = [
  { name: 'CreateHandoffTokensAndCustodyEvents1700000000037', requiredWhen: isHandoffV2Enabled },
  { name: 'CreateReportingOutbox1700000000040', requiredWhen: isCouncilReportingOutboxEnabled },
];

export function requiredMigrations(
  registered: readonly string[],
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const skipped = new Set(
    FLAG_GATED_MIGRATIONS.filter((entry) => !entry.requiredWhen(environment)).map((entry) => entry.name),
  );
  if (skipped.size === 0) return [...registered];
  return registered.filter((name) => !skipped.has(name));
}
