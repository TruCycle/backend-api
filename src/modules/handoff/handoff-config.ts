import { frontendOrigin } from '../../common/utils/frontend-origin';

// Release 3 handoff v2. Everything here reads the environment at call time so
// that the flag can be flipped by a restart without a code change.
export const HANDOFF_MIN_SECRET_LENGTH = 32;
export const HANDOFF_DEFAULT_TTL_SECONDS = 600;
export const HANDOFF_MAX_CODE_ATTEMPTS = 5;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 3600;
const FALLBACK_ORIGIN = 'https://trucycle.co.uk';

type Environment = Readonly<Record<string, string | undefined>>;

export function handoffSecret(environment: Environment = process.env): string | null {
  const secret = environment.HANDOFF_TOKEN_SECRET;
  return typeof secret === 'string' && secret.length >= HANDOFF_MIN_SECRET_LENGTH ? secret : null;
}

/** Off unless HANDOFF_V2_ENABLED is exactly "true" AND a signing secret is configured. */
export function isHandoffV2Enabled(environment: Environment = process.env): boolean {
  return environment.HANDOFF_V2_ENABLED === 'true' && handoffSecret(environment) !== null;
}

/** True when the operator asked for the flag but forgot the secret: the routes stay off. */
export function isHandoffV2Misconfigured(environment: Environment = process.env): boolean {
  return environment.HANDOFF_V2_ENABLED === 'true' && handoffSecret(environment) === null;
}

export function handoffTokenTtlSeconds(environment: Environment = process.env): number {
  const raw = environment.HANDOFF_TOKEN_TTL_SECONDS;
  const parsed = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isSafeInteger(parsed)) return HANDOFF_DEFAULT_TTL_SECONDS;
  return Math.min(Math.max(parsed, MIN_TTL_SECONDS), MAX_TTL_SECONDS);
}

/** Public page that receives the token in the URL fragment (never sent to servers or logs). */
export function handoffLandingUrl(environment: Environment = process.env): string {
  return `${frontendOrigin(environment as NodeJS.ProcessEnv) ?? FALLBACK_ORIGIN}/handoff`;
}
