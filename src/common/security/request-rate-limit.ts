import { createHmac } from 'node:crypto';

import {
  applyDecorators, CallHandler, CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable, Logger,
  NestInterceptor, Optional, ServiceUnavailableException, SetMetadata, UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Response } from 'express';
import { from, Observable, switchMap } from 'rxjs';
import { DataSource } from 'typeorm';

import { releaseLogFields } from '../utils/safe-log';

import { clientAddress, parseProxyHops } from './client-address';

// Per-address and per-account request budgets (SEC-TC-REL-04), shared by all
// replicas through Postgres (migration 038). Off unless REQUEST_RATE_LIMITS is
// set; '{}' turns on the defaults below, and any value can be tuned, e.g.
// REQUEST_RATE_LIMITS='{"qr_scan":{"account":200}}'. Budgets are hits per minute.
// Address budgets are looser than account budgets because many people can
// share one address (mobile carriers, offices, a shop's Wi-Fi).
type Budget = { ip: number; account?: number };
const defaults = {
  register: { ip: 10 },
  login: { ip: 20 },
  google: { ip: 20 },
  refresh: { ip: 60 },
  resend: { ip: 5 },
  reset_request: { ip: 5 },
  reset_attempt: { ip: 10 },
  claim_create: { ip: 20, account: 10 },
  claim_approve: { ip: 30, account: 20 },
  claim_complete: { ip: 30, account: 20 },
  qr_scan: { ip: 240, account: 120 },
  qr_write: { ip: 240, account: 120 },
  review_create: { ip: 10, account: 5 },
  message_send: { ip: 60, account: 30 },
  profile_update: { ip: 10, account: 5 },
} satisfies Record<string, Budget>;
export type RequestRateOperation = keyof typeof defaults;
const operationKey = Symbol('request-rate-limit-operation');

export function parseRequestRateLimits(value?: string): ReadonlyMap<RequestRateOperation, Budget> {
  if (!value?.trim()) return new Map();
  const invalid = () => new Error('REQUEST_RATE_LIMITS must be a JSON object of {"<operation>":{"ip":n,"account":n}} positive integer budgets');
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw invalid(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid();
  const limits = new Map<RequestRateOperation, Budget>(Object.entries(defaults) as Array<[RequestRateOperation, Budget]>);
  for (const [operation, override] of Object.entries(parsed as Record<string, unknown>)) {
    const base = limits.get(operation as RequestRateOperation);
    if (!base || !override || typeof override !== 'object' || Array.isArray(override)) throw invalid();
    const budget = { ...base };
    for (const [scope, limit] of Object.entries(override as Record<string, unknown>)) {
      if (!(scope in base)) throw invalid();
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 1_000_000) throw invalid();
      budget[scope as keyof Budget] = limit;
    }
    limits.set(operation as RequestRateOperation, budget);
  }
  return limits;
}

// Same shape as the reset-email counter: one row per minute and key, capped at
// the budget, with up to two expired rows pruned per statement. The prune bound
// is a scalar so the scan can use the primary key's leading window_minute.
const consumeStatement = `WITH bucket AS MATERIALIZED (
  SELECT floor(extract(epoch FROM clock_timestamp()))::bigint AS second
), expired AS (
  SELECT counter.window_minute, counter.operation, counter.subject_kind, counter.subject_digest
  FROM public.request_rate_counter AS counter
  WHERE counter.window_minute < (SELECT second / 60 - 1 FROM bucket)
  ORDER BY counter.window_minute, counter.operation, counter.subject_kind, counter.subject_digest
  LIMIT 2 FOR UPDATE OF counter SKIP LOCKED
), pruned AS (
  DELETE FROM public.request_rate_counter AS counter USING expired
  WHERE (counter.window_minute, counter.operation, counter.subject_kind, counter.subject_digest) =
        (expired.window_minute, expired.operation, expired.subject_kind, expired.subject_digest)
), accepted AS (
  INSERT INTO public.request_rate_counter AS counter (window_minute, operation, subject_kind, subject_digest, hits)
  SELECT second / 60, $1, $2, $3, 1 FROM bucket
  ON CONFLICT (window_minute, operation, subject_kind, subject_digest) DO UPDATE SET hits = counter.hits + 1
  WHERE counter.hits < $4
  RETURNING operation
)
SELECT EXISTS(SELECT 1 FROM accepted) AS allowed, (60 - second % 60)::integer AS retry_after FROM bucket`;

const logger = new Logger('RequestRateLimits');
const lastEvent = new Map<string, number>();
let reportedMissingAddress = false;

function report(operation: RequestRateOperation, scope: 'ip' | 'account', outcome: 'limited' | 'unavailable') {
  const event = `${operation}:${scope}:${outcome}`;
  const now = Date.now();
  const last = lastEvent.get(event);
  if (last !== undefined && now >= last && now - last < 60_000) return;
  lastEvent.set(event, now);
  logger.warn(JSON.stringify({ event: 'request_rate_limit', operation, scope, outcome, ...releaseLogFields() }));
}

// Once per process, and never with the address: the address budget is skipped
// for requests without a globally routed client address.
function reportMissingAddress() {
  if (reportedMissingAddress) return;
  reportedMissingAddress = true;
  logger.warn(JSON.stringify({ event: 'request_rate_limit', scope: 'ip', outcome: 'no_client_address', ...releaseLogFields() }));
}

export type FailureMode = 'fail_open' | 'fail_closed';

/** Shared budget check. Returns undefined when admitted, or the Retry-After seconds when refused. */
export class RequestRateLimiter {
  private readonly limits = parseRequestRateLimits(process.env.REQUEST_RATE_LIMITS);
  private readonly key?: Buffer;
  readonly proxyHops: number = 1;

  constructor(private readonly database?: DataSource) {
    if (!this.limits.size) return;
    if (process.env.DB_LOGGING === 'true') throw new Error('REQUEST_RATE_LIMITS requires DB_LOGGING=false');
    const key = process.env.REQUEST_RATE_LIMIT_KEY;
    if (!key || !/^[0-9a-f]{64}$/i.test(key)) {
      throw new Error('REQUEST_RATE_LIMIT_KEY must be a random 32-byte key in hexadecimal');
    }
    this.key = Buffer.from(key, 'hex');
    this.proxyHops = parseProxyHops(process.env);
  }

  get enabled(): boolean { return Boolean(this.key); }

  // The account is checked first, so a request its account budget refuses does
  // not also spend the (shared) address budget.
  async consume(operation: RequestRateOperation, subjects: { account?: string; address?: string }, mode: FailureMode): Promise<number | undefined> {
    const budget = this.key && this.limits.get(operation);
    if (!budget) return undefined;
    const steps: Array<['account' | 'ip', string, number]> = [];
    if (budget.account && subjects.account) steps.push(['account', subjects.account, budget.account]);
    if ('address' in subjects) {
      if (subjects.address) steps.push(['ip', subjects.address, budget.ip]);
      else reportMissingAddress();
    }
    for (const [scope, subject, limit] of steps) {
      const retryAfter = await this.consumeOne(operation, scope, subject, limit, mode);
      if (retryAfter !== undefined) return retryAfter;
    }
    return undefined;
  }

  // Keyed digest: the table never holds an address, account id or email.
  digest(operation: string, scope: 'ip' | 'account', subject: string): Buffer {
    if (!this.key) throw new Error('Request rate limits are off');
    return createHmac('sha256', this.key).update(`${operation}:${scope}:${subject}`).digest();
  }

  private async consumeOne(operation: RequestRateOperation, scope: 'ip' | 'account', subject: string, limit: number, mode: FailureMode) {
    const digest = this.digest(operation, scope, subject);
    let result: { allowed?: unknown; retry_after?: unknown } | undefined;
    try {
      result = (await this.database?.query(consumeStatement, [operation, scope, digest, limit]))?.[0];
    } catch {
      result = undefined;
    }
    if (!result || typeof result.allowed !== 'boolean' || typeof result.retry_after !== 'number' ||
        !Number.isInteger(result.retry_after) || result.retry_after < 1 || result.retry_after > 60) {
      report(operation, scope, 'unavailable');
      if (mode === 'fail_closed') throw new ServiceUnavailableException('Temporarily unavailable. Try again shortly.');
      return undefined;
    }
    if (result.allowed) return undefined;
    report(operation, scope, 'limited');
    return result.retry_after;
  }
}

function tooManyRequests(response: Response, retryAfter: number): HttpException {
  response.setHeader('Retry-After', String(retryAfter));
  return new HttpException('Too many requests. Try again shortly.', HttpStatus.TOO_MANY_REQUESTS);
}

export function requestRateOperationOf(handler: object): RequestRateOperation | undefined {
  return Reflect.getMetadata(operationKey, handler);
}

export const requestRateMetadata = (operation: RequestRateOperation) => SetMetadata(operationKey, operation);

/** Ordinary routes: runs after the auth guards, so the signed-in account is known. Fails open. */
@Injectable()
export class RequestRateLimitInterceptor implements NestInterceptor {
  private readonly limiter: RequestRateLimiter;

  constructor(private readonly reflector: Reflector, @Optional() @InjectDataSource() database?: DataSource) {
    this.limiter = new RequestRateLimiter(database);
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const operation = this.reflector.get<RequestRateOperation>(operationKey, context.getHandler());
    if (!operation || !this.limiter.enabled) return next.handle();
    return from(this.enforce(operation, context)).pipe(switchMap(() => next.handle()));
  }

  private async enforce(operation: RequestRateOperation, context: ExecutionContext) {
    const http = context.switchToHttp();
    const request = http.getRequest();
    const account = typeof request.user?.sub === 'string' && request.user.sub ? request.user.sub : undefined;
    const retryAfter = await this.limiter.consume(operation, { account, address: clientAddress(request, this.limiter.proxyHops) }, 'fail_open');
    if (retryAfter !== undefined) throw tooManyRequests(http.getResponse<Response>(), retryAfter);
  }
}

/** Auth routes: an address budget ordered before AuthRateLimitGuard. Fails closed, as auth does today. */
@Injectable()
export class RequestRateLimitGuard implements CanActivate {
  private readonly limiter: RequestRateLimiter;

  constructor(private readonly reflector: Reflector, @Optional() @InjectDataSource() database?: DataSource) {
    this.limiter = new RequestRateLimiter(database);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const operation = this.reflector.get<RequestRateOperation>(operationKey, context.getHandler());
    if (!operation || !this.limiter.enabled) return true;
    const http = context.switchToHttp();
    const retryAfter = await this.limiter.consume(operation, { address: clientAddress(http.getRequest(), this.limiter.proxyHops) }, 'fail_closed');
    if (retryAfter !== undefined) throw tooManyRequests(http.getResponse<Response>(), retryAfter);
    return true;
  }
}

export const LimitRequests = (operation: RequestRateOperation) =>
  applyDecorators(requestRateMetadata(operation), UseInterceptors(RequestRateLimitInterceptor));
