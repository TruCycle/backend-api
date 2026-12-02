import { createHmac } from 'node:crypto';

import {
  applyDecorators, CallHandler, ExecutionContext, HttpException, HttpStatus, Injectable, Logger,
  NestInterceptor, Optional, ServiceUnavailableException, SetMetadata, UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Response } from 'express';
import { from, Observable, switchMap } from 'rxjs';
import { DataSource } from 'typeorm';

import { releaseLogFields } from '../utils/safe-log';

import { clientAddress } from './client-address';

// Per-address and per-account request budgets (SEC-TC-REL-04), shared by all
// replicas through Postgres. Off unless REQUEST_RATE_LIMITS is set; '{}' turns
// on the defaults below, and any operation can be tuned, e.g.
// REQUEST_RATE_LIMITS='{"qr_scan":{"ip":120}}'. Budgets are hits per minute.
// Address budgets are looser than account budgets because many people can
// share one address (mobile carriers, offices). Socket.IO has its own budget.
type Budget = { ip: number; account?: number };
const defaults = {
  register: { ip: 10 },
  login: { ip: 10 },
  google: { ip: 10 },
  refresh: { ip: 30 },
  resend: { ip: 5 },
  reset_request: { ip: 5 },
  reset_attempt: { ip: 10 },
  claim_create: { ip: 20, account: 10 },
  claim_approve: { ip: 30, account: 20 },
  claim_complete: { ip: 30, account: 20 },
  qr_scan: { ip: 60, account: 30 },
  qr_write: { ip: 60, account: 30 },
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
// the budget, with up to two expired rows pruned per admitted statement.
const consume = `WITH bucket AS MATERIALIZED (
  SELECT floor(extract(epoch FROM clock_timestamp()))::bigint AS second
), expired AS (
  SELECT counter.window_minute, counter.operation, counter.subject_kind, counter.subject_digest
  FROM public.request_rate_counter AS counter CROSS JOIN bucket
  WHERE counter.window_minute < bucket.second / 60 - 1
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

function report(operation: RequestRateOperation, scope: 'ip' | 'account', outcome: 'limited' | 'unavailable') {
  const event = `${operation}:${scope}:${outcome}`;
  const now = Date.now();
  const last = lastEvent.get(event);
  if (last !== undefined && now >= last && now - last < 60_000) return;
  lastEvent.set(event, now);
  logger.warn(JSON.stringify({ event: 'request_rate_limit', operation, scope, outcome, ...releaseLogFields() }));
}

export function requestRateOperationOf(handler: object): RequestRateOperation | undefined {
  return Reflect.getMetadata(operationKey, handler);
}

@Injectable()
export class RequestRateLimitInterceptor implements NestInterceptor {
  private readonly limits = parseRequestRateLimits(process.env.REQUEST_RATE_LIMITS);
  private readonly key?: Buffer;

  constructor(private readonly reflector: Reflector, @Optional() @InjectDataSource() private readonly database?: DataSource) {
    if (!this.limits.size) return;
    if (process.env.DB_LOGGING === 'true') throw new Error('REQUEST_RATE_LIMITS requires DB_LOGGING=false');
    const key = process.env.REQUEST_RATE_LIMIT_KEY;
    if (!key || !/^[0-9a-f]{64}$/i.test(key)) {
      throw new Error('REQUEST_RATE_LIMIT_KEY must be a random 32-byte key in hexadecimal');
    }
    this.key = Buffer.from(key, 'hex');
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const operation = this.reflector.get<RequestRateOperation>(operationKey, context.getHandler());
    const budget = operation && this.limits.get(operation);
    if (!budget || !this.key) return next.handle();
    return from(this.enforce(operation, budget, context)).pipe(switchMap(() => next.handle()));
  }

  private async enforce(operation: RequestRateOperation, budget: Budget, context: ExecutionContext) {
    const http = context.switchToHttp();
    const request = http.getRequest();
    const response = http.getResponse<Response>();
    await this.consume(operation, 'ip', clientAddress(request), budget.ip, response);
    const account = request.user?.sub;
    if (budget.account && typeof account === 'string' && account) {
      await this.consume(operation, 'account', account, budget.account, response);
    }
  }

  private async consume(operation: RequestRateOperation, scope: 'ip' | 'account', subject: string, limit: number, response: Response) {
    // Keyed digest: the table never holds an address or account id.
    const digest = createHmac('sha256', this.key!).update(`${operation}:${scope}:${subject}`).digest();
    let result: { allowed?: unknown; retry_after?: unknown } | undefined;
    try {
      result = (await this.database?.query(consume, [operation, scope, digest, limit]))?.[0];
    } catch {
      result = undefined;
    }
    if (!result || typeof result.allowed !== 'boolean' || typeof result.retry_after !== 'number' ||
        !Number.isInteger(result.retry_after) || result.retry_after < 1 || result.retry_after > 60) {
      report(operation, scope, 'unavailable');
      throw new ServiceUnavailableException('Temporarily unavailable. Try again shortly.');
    }
    if (result.allowed) return;
    report(operation, scope, 'limited');
    response.setHeader('Retry-After', String(result.retry_after));
    throw new HttpException('Too many requests. Try again shortly.', HttpStatus.TOO_MANY_REQUESTS);
  }
}

export const LimitRequests = (operation: RequestRateOperation) =>
  applyDecorators(SetMetadata(operationKey, operation), UseInterceptors(RequestRateLimitInterceptor));
