import { HttpException, HttpStatus, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Response } from 'express';
import { DataSource } from 'typeorm';

import { RequestRateLimiter } from '../../common/security/request-rate-limit';
import { releaseLogFields } from '../../common/utils/safe-log';

// Failed sign-ins per account (R3A-01), on top of the per-address and global
// login budgets. Keyed by a digest of the normalised email, so it is the same
// for known and unknown emails and a new client address does not reset it.
// The daily tier is the backoff: once an account has spent three 15-minute
// budgets in a day, it waits for the next UTC day.
// On whenever REQUEST_RATE_LIMITS is set (it shares REQUEST_RATE_LIMIT_KEY and
// the request_rate_counter table from migration 038; no new migration).
const tiers = [
  { operation: 'login_failed', limit: 10, windowMinutes: 15 },
  { operation: 'login_failed_day', limit: 30, windowMinutes: 24 * 60 },
] as const;

// Fixed windows. Each row is stored under the END minute of its window, so the
// shared pruner (which removes rows more than a minute old) leaves it alone
// until the window is over. The row lock on conflict makes the check and the
// increment one step, so a parallel burst cannot overshoot the limit.
export const reserveStatement = `WITH bucket AS MATERIALIZED (
  SELECT floor(extract(epoch FROM clock_timestamp()))::bigint AS second
), slot AS MATERIALIZED (
  SELECT second, (second / 60 / $4 + 1) * $4 AS window_end FROM bucket
), accepted AS (
  INSERT INTO public.request_rate_counter AS counter (window_minute, operation, subject_kind, subject_digest, hits)
  SELECT window_end, $1, 'account', $2, 1 FROM slot
  ON CONFLICT (window_minute, operation, subject_kind, subject_digest) DO UPDATE SET hits = counter.hits + 1
  WHERE counter.hits < $3
  RETURNING counter.window_minute
)
SELECT (SELECT window_minute FROM accepted)::text AS reserved, (window_end * 60 - second)::integer AS retry_after FROM slot`;

// Hands a reserved slot back after a successful sign-in. hits never drops
// below 1 (table check), so the last slot removes the row.
const refundStatement = `WITH gone AS (
  DELETE FROM public.request_rate_counter
  WHERE window_minute = $1::bigint AND operation = $2 AND subject_kind = 'account' AND subject_digest = $3 AND hits = 1
  RETURNING 1
)
UPDATE public.request_rate_counter SET hits = hits - 1
WHERE window_minute = $1::bigint AND operation = $2 AND subject_kind = 'account' AND subject_digest = $3 AND hits > 1`;

// Removes an account's failures in one tier after a successful password reset.
// Only windows still running: older rows are the pruner's, and the bound lets
// the primary key (window_minute first) find the rows.
export const clearStatement = `DELETE FROM public.request_rate_counter
WHERE window_minute >= floor(extract(epoch FROM clock_timestamp()))::bigint / 60
  AND operation = $1 AND subject_kind = 'account' AND subject_digest = $2`;

export type LoginBudgetTicket = ReadonlyArray<{ windowEnd: string; operation: string; digest: Buffer }>;

const normalise = (email: string) => email.trim().toLowerCase();

const logger = new Logger('LoginFailureBudget');
const lastEvent = new Map<string, number>();
function report(outcome: 'limited' | 'unavailable' | 'refund_failed' | 'clear_failed') {
  const now = Date.now();
  const last = lastEvent.get(outcome);
  if (last !== undefined && now >= last && now - last < 60_000) return;
  lastEvent.set(outcome, now);
  logger.warn(JSON.stringify({ event: 'request_rate_limit', operation: 'login_failed', scope: 'account', outcome, ...releaseLogFields() }));
}

@Injectable()
export class LoginFailureBudget {
  private readonly limiter: RequestRateLimiter;

  constructor(@Optional() @InjectDataSource() private readonly database?: DataSource) {
    this.limiter = new RequestRateLimiter(database);
  }

  // Reserves one failure in every tier before the password is checked, and
  // refuses with 429 when any tier is spent, even if the password is right.
  // Fails closed (503) like the other auth budgets.
  async reserve(email: string, response: Response): Promise<LoginBudgetTicket | undefined> {
    if (!this.limiter.enabled) return undefined;
    const account = normalise(email);
    const ticket: Array<{ windowEnd: string; operation: string; digest: Buffer }> = [];
    for (const tier of tiers) {
      const digest = this.limiter.digest(tier.operation, 'account', account);
      let row: { reserved?: unknown; retry_after?: unknown } | undefined;
      try {
        row = (await this.database?.query(reserveStatement, [tier.operation, digest, tier.limit, tier.windowMinutes]))?.[0];
      } catch {
        row = undefined;
      }
      const retryAfter = row?.retry_after;
      const windowEnd = row?.reserved;
      if (!row || typeof retryAfter !== 'number' || !Number.isInteger(retryAfter) || retryAfter < 1 || retryAfter > tier.windowMinutes * 60 ||
          (windowEnd !== null && (typeof windowEnd !== 'string' || !/^\d{1,15}$/.test(windowEnd)))) {
        await this.refund(ticket);
        report('unavailable');
        throw new ServiceUnavailableException('Temporarily unavailable. Try again shortly.');
      }
      if (windowEnd === null) {
        await this.refund(ticket);
        report('limited');
        response.setHeader('Retry-After', String(retryAfter));
        throw new HttpException('Too many requests. Try again shortly.', HttpStatus.TOO_MANY_REQUESTS);
      }
      ticket.push({ windowEnd, operation: tier.operation, digest });
    }
    return ticket;
  }

  // Called after a successful sign-in, so a correct password is not counted.
  // Never fails the sign-in: a slot that cannot be handed back just counts.
  async refund(ticket?: LoginBudgetTicket): Promise<void> {
    for (const slot of ticket ?? []) {
      try {
        await this.database?.query(refundStatement, [slot.windowEnd, slot.operation, slot.digest]);
      } catch {
        report('refund_failed');
      }
    }
  }

  // Called after a successful password reset, so the owner can sign in with
  // the new password straight away. Never fails the reset: if a tier cannot be
  // cleared, its failures still count until the window ends, and one line
  // (no email, no digest) is logged.
  async clear(email: string): Promise<void> {
    if (!this.limiter.enabled) return;
    const account = normalise(email);
    let failed = false;
    for (const tier of tiers) {
      try {
        await this.database?.query(clearStatement, [tier.operation, this.limiter.digest(tier.operation, 'account', account)]);
      } catch {
        failed = true;
      }
    }
    if (failed) report('clear_failed');
  }
}
