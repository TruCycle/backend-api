import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';

// The fixture is a handful of accounts. A larger allowlist or match means something is wrong.
export const MAX_QA_FIXTURE_ACCOUNTS = 10;

export type QaFixtureConfig =
  | { enabled: false }
  | { enabled: true; valid: false }
  | { enabled: true; valid: true; emails: string[]; createdBefore: Date };

type QaFixtureEnvironment = Record<string, string | undefined>;

const EMAIL = /^[^\s@,%*?]+@[^\s@,%*?]+\.[^\s@,%*?]+$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function parseCutoff(value: string | undefined, now: Date): Date | null {
  const text = typeof value === 'string' ? value.trim() : '';
  const match = ISO_DATE.exec(text);
  if (!match) return null;
  const date = new Date(text.length === 10 ? `${text}T00:00:00Z` : text);
  if (Number.isNaN(date.getTime())) return null;
  // Reject calendar overflow such as 2026-02-31, which Date would roll forward.
  const [, year, month, day] = match;
  if (text.length === 10 && date.toISOString().slice(0, 10) !== `${year}-${month}-${day}`) return null;
  return date.getTime() <= now.getTime() ? date : null;
}

/** Read at request time. Anything other than a complete, well-formed configuration is invalid. */
export function readQaFixtureConfig(env: QaFixtureEnvironment = process.env, now = new Date()): QaFixtureConfig {
  if (env.QA_FIXTURE_CLEANUP_ENABLED !== 'true') return { enabled: false };
  const emails = [...new Set((env.QA_FIXTURE_EMAILS ?? '').split(',')
    .map((email) => email.trim().toLowerCase()).filter(Boolean))];
  const createdBefore = parseCutoff(env.QA_FIXTURE_CREATED_BEFORE, now);
  if (!emails.length || emails.length > MAX_QA_FIXTURE_ACCOUNTS || !emails.every((email) => EMAIL.test(email)) || !createdBefore) {
    return { enabled: true, valid: false };
  }
  return { enabled: true, valid: true, emails, createdBefore };
}

/** Runs before authentication so that, while the flag is off, the route is indistinguishable from a missing one. */
@Injectable()
export class QaFixtureCleanupEnabledGuard implements CanActivate {
  canActivate(_context: ExecutionContext): boolean {
    if (process.env.QA_FIXTURE_CLEANUP_ENABLED !== 'true') throw new NotFoundException();
    return true;
  }
}
