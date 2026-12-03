import { isHandoffV2Enabled } from '../handoff/handoff-config';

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

// Handoff v2 tables are untouched while HANDOFF_V2_ENABLED is off (routes 404,
// custody writes gated), so a deploy that precedes migration 037 stays ready
// until the flag is turned on. Every other migration is always required.
const FLAG_GATED_MIGRATIONS = ['CreateHandoffTokensAndCustodyEvents1700000000037'];

export function requiredMigrations(
  registered: readonly string[],
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  if (isHandoffV2Enabled(environment)) return [...registered];
  return registered.filter((name) => !FLAG_GATED_MIGRATIONS.includes(name));
}
