import { randomUUID } from 'node:crypto';

import { ConflictException, HttpException, Injectable, Logger, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';

import { Claim } from '../claims/claim.entity';
import { ClaimsService } from '../claims/claims.service';
import { CustodyMethod, recordCustodyEvent } from '../claims/custody-events.util';
import { Item } from '../items/item.entity';
import { Shop } from '../shops/shop.entity';
import { User, UserStatus } from '../users/user.entity';

import {
  HANDOFF_MAX_CODE_ATTEMPTS,
  handoffLandingUrl,
  handoffSecret,
  handoffTokenTtlSeconds,
  isHandoffV2Misconfigured,
} from './handoff-config';
import {
  digestsEqual,
  generateHandoffCode,
  generateHandoffToken,
  hashHandoffCode,
  hashHandoffToken,
  normalizeHandoffCode,
} from './handoff-crypto';
import { handoffError } from './handoff-errors';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const TOKEN_COLUMNS =
  'id, item_id, claim_id, donor_id, collector_id, shop_id, code_hash, failed_attempts, expires_at, used_at, invalidated_at';

interface TokenRow {
  id: string;
  item_id: string;
  claim_id: string;
  donor_id: string;
  collector_id: string;
  shop_id: string | null;
  code_hash: string;
  failed_attempts: number;
  expires_at: Date | string;
  used_at: Date | string | null;
  invalidated_at: Date | string | null;
}

export interface HandoffCompleteBody {
  token?: unknown;
  item_id?: unknown;
  code?: unknown;
}

export interface IssuedHandoff {
  token: string;
  code: string;
  url: string;
  expires_at: string;
}

export interface CompletedHandoff {
  status: 'completed';
  item_id: string;
  claim_id: string;
  completed_at: string;
  method: 'qr' | 'code';
}

type Credential = { kind: 'qr'; token: string } | { kind: 'code'; itemId: string; code: string };

type CompletionOutcome =
  | { kind: 'wrong_code' }
  | { kind: 'completed'; claim: Claim; completedAt: Date; row: TokenRow };

const notFound = () => handoffError(404, 'NOT_FOUND', 'No active handoff matches this code');
const wrongAccount = () => handoffError(403, 'WRONG_ACCOUNT', 'This handoff is for a different account');
const shopUnavailable = () => handoffError(409, 'SHOP_UNAVAILABLE', 'The drop-off shop for this item cannot accept a handoff');
const UNIQUE_VIOLATION = '23505';
const expiredOrUsed = () => handoffError(410, 'EXPIRED_OR_USED', 'This handoff code has expired or was already used');

@Injectable()
export class HandoffService implements OnModuleInit {
  private readonly logger = new Logger(HandoffService.name);

  constructor(
    @InjectRepository(Item) private readonly items: Repository<Item>,
    private readonly claims: ClaimsService,
  ) {}

  onModuleInit(): void {
    if (isHandoffV2Misconfigured()) {
      this.logger.warn('HANDOFF_V2_ENABLED is true but HANDOFF_TOKEN_SECRET is missing or shorter than 32 characters; /handoff stays disabled.');
    }
  }

  /** POST /handoff/tokens: the donor mints a short-lived, single-use token and code for the approved handoff. */
  async issue(authPayload: any, rawItemId: unknown): Promise<IssuedHandoff> {
    const actorId = this.requireActorId(authPayload);
    const itemId = typeof rawItemId === 'string' ? rawItemId.trim() : '';
    if (!UUID_PATTERN.test(itemId)) throw handoffError(400, 'INVALID_REQUEST', 'item_id must be a UUID');
    const secret = this.requireSecret();

    return this.items.manager.transaction(async (manager) => {
      await this.requireActiveActor(manager, actorId);

      const item = await manager.getRepository(Item).findOne({ where: { id: itemId }, relations: { donor: true } });
      if (!item) throw handoffError(404, 'NOT_FOUND', 'Item not found');
      if (item.donor?.id !== actorId) throw wrongAccount();

      // Lock order: claim row first, then the item's token rows.
      const claim = await this.claims.lockApprovedClaimForItem(manager, item.id);
      if (!claim || !claim.collector?.id) {
        throw handoffError(409, 'CLAIM_NOT_APPROVED', 'This item has no approved claim to hand off');
      }

      // Drop-off items are handed to the shop; everything else to the approved collector.
      const shopId = typeof item.dropoffLocationId === 'string' && item.dropoffLocationId ? item.dropoffLocationId : null;
      if (shopId) {
        const shop = await manager.getRepository(Shop).findOne({ where: { id: shopId }, relations: { owner: true } });
        if (!shop || !shop.owner?.id || shop.active === false) {
          throw shopUnavailable();
        }
      }

      const now = new Date();
      await manager.query(
        'UPDATE public.handoff_token SET invalidated_at = $2 WHERE item_id = $1 AND used_at IS NULL AND invalidated_at IS NULL',
        [item.id, now],
      );

      const id = randomUUID();
      const token = generateHandoffToken();
      const code = generateHandoffCode();
      const expiresAt = new Date(now.getTime() + handoffTokenTtlSeconds() * 1000);
      try {
        await manager.query(
          'INSERT INTO public.handoff_token (id, item_id, claim_id, donor_id, collector_id, shop_id, token_hash, code_hash, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
          [id, item.id, claim.id, actorId, claim.collector.id, shopId, hashHandoffToken(secret, token), hashHandoffCode(secret, id, code), expiresAt, now],
        );
      } catch (error) {
        // handoff_token_one_live_per_item: a concurrent issue for the same item won the race.
        if ((error as { code?: unknown } | null)?.code === UNIQUE_VIOLATION) {
          throw handoffError(409, 'CLAIM_CONFLICT', 'Another handoff code was just issued for this item. Try again');
        }
        throw error;
      }

      return { token, code, url: `${handoffLandingUrl()}#${token}`, expires_at: expiresAt.toISOString() };
    });
  }

  /** POST /handoff/complete: the receiving party redeems the QR token or the typed code. */
  async complete(authPayload: any, body: HandoffCompleteBody): Promise<CompletedHandoff> {
    const actorId = this.requireActorId(authPayload);
    const credential = this.parseCredential(body);
    const secret = this.requireSecret();
    const method: CustodyMethod = credential.kind;

    const outcome = await this.items.manager.transaction(async (manager): Promise<CompletionOutcome> => {
      await this.requireActiveActor(manager, actorId);

      // Unlocked read to find the bound claim, so locks are taken claim -> token like issuance.
      const candidate = credential.kind === 'qr'
        ? await this.firstRow(manager, `SELECT ${TOKEN_COLUMNS} FROM public.handoff_token WHERE token_hash = $1`, [hashHandoffToken(secret, credential.token)])
        : await this.firstRow(manager, `SELECT ${TOKEN_COLUMNS} FROM public.handoff_token WHERE item_id = $1 ORDER BY created_at DESC LIMIT 1`, [credential.itemId]);
      if (!candidate) throw notFound();

      const claim = await this.claims.lockClaimForHandoff(manager, candidate.claim_id);
      const row = await this.firstRow(manager, `SELECT ${TOKEN_COLUMNS} FROM public.handoff_token WHERE id = $1 FOR UPDATE`, [candidate.id]);
      if (!row) throw notFound();

      // Authorise before revealing token state or counting attempts. On the typed-code
      // path a non-party gets the same 404 as when no code exists, so item ids cannot
      // be probed for an active handoff. A QR token is a 256-bit secret, so the
      // holder of a real token who is the wrong account is told so (403).
      await this.requireBoundRecipient(manager, row, actorId, credential.kind === 'code' ? notFound : wrongAccount);

      if (row.used_at || row.invalidated_at || new Date(row.expires_at).getTime() <= Date.now()) {
        throw expiredOrUsed();
      }

      if (credential.kind === 'code') {
        if (Number(row.failed_attempts) >= HANDOFF_MAX_CODE_ATTEMPTS) {
          throw handoffError(429, 'TOO_MANY_ATTEMPTS', 'Too many wrong codes. Ask the donor for a new code');
        }
        if (!digestsEqual(hashHandoffCode(secret, row.id, credential.code), row.code_hash)) {
          // Returned, not thrown, so the increment commits.
          await manager.query('UPDATE public.handoff_token SET failed_attempts = failed_attempts + 1 WHERE id = $1', [row.id]);
          return { kind: 'wrong_code' };
        }
      }

      if (!claim) throw handoffError(409, 'CLAIM_NOT_APPROVED', 'The claim for this handoff is no longer active');
      const completion = await this.claims.completeLockedHandoffClaim(manager, claim, {
        claimId: row.claim_id,
        itemId: row.item_id,
        collectorId: row.collector_id,
        shopId: row.shop_id,
      }).catch((error: unknown) => {
        // Claim state conflicts (already complete, cancelled, re-assigned) get a stable code.
        if (error instanceof ConflictException) {
          const message = error.message || 'The claim for this handoff cannot be completed';
          throw handoffError(409, 'CLAIM_CONFLICT', message);
        }
        throw error;
      });

      await manager.query('UPDATE public.handoff_token SET used_at = $2, used_by = $3 WHERE id = $1', [row.id, completion.completedAt, actorId]);
      await recordCustodyEvent(manager, {
        itemId: row.item_id,
        donorId: row.donor_id,
        collectorId: row.collector_id,
        confirmedBy: actorId,
        method,
        shopId: row.shop_id,
      });
      return { kind: 'completed', claim: completion.claim, completedAt: completion.completedAt, row };
    });

    if (outcome.kind === 'wrong_code') throw notFound();

    await this.claims.notifyHandoffCompletion(outcome.claim, outcome.row.shop_id);
    return {
      status: 'completed',
      item_id: outcome.row.item_id,
      claim_id: outcome.row.claim_id,
      completed_at: outcome.completedAt.toISOString(),
      method: credential.kind,
    };
  }

  private parseCredential(body: HandoffCompleteBody): Credential {
    const invalid = () => handoffError(400, 'INVALID_REQUEST', 'Send either token, or item_id and code');
    const hasToken = body?.token !== undefined;
    const hasCode = body?.item_id !== undefined || body?.code !== undefined;
    if (hasToken === hasCode) throw invalid();
    if (hasToken) {
      if (typeof body.token !== 'string' || !TOKEN_PATTERN.test(body.token)) throw invalid();
      return { kind: 'qr', token: body.token };
    }
    const itemId = typeof body.item_id === 'string' ? body.item_id.trim() : '';
    const code = normalizeHandoffCode(body.code);
    if (!UUID_PATTERN.test(itemId) || !code) throw invalid();
    return { kind: 'code', itemId, code };
  }

  private async requireBoundRecipient(
    manager: EntityManager,
    row: TokenRow,
    actorId: string,
    denied: () => HttpException,
  ): Promise<void> {
    if (row.shop_id) {
      const shop = await manager.getRepository(Shop).findOne({ where: { id: row.shop_id }, relations: { owner: true } });
      if (!shop?.owner?.id || shop.owner.id !== actorId) throw denied();
      if (shop.active === false) throw shopUnavailable();
      return;
    }
    if (row.collector_id !== actorId) throw denied();
  }

  private async requireActiveActor(manager: EntityManager, actorId: string): Promise<void> {
    const actor = await manager.getRepository(User).findOne({ where: { id: actorId } });
    if (!actor) throw new UnauthorizedException('User record not found');
    if (actor.status !== UserStatus.ACTIVE) throw handoffError(403, 'WRONG_ACCOUNT', 'Inactive accounts cannot take part in a handoff');
  }

  private requireActorId(authPayload: any): string {
    if (!authPayload || typeof authPayload.sub !== 'string' || !authPayload.sub) {
      throw new UnauthorizedException('Authenticated user context not found');
    }
    return authPayload.sub;
  }

  private requireSecret(): string {
    const secret = handoffSecret();
    // The route guard already 404s without a secret; this keeps direct calls fail-closed.
    if (!secret) throw new HttpException('Handoff is not available', 404);
    return secret;
  }

  private async firstRow(manager: EntityManager, sql: string, parameters: unknown[]): Promise<TokenRow | null> {
    const rows: TokenRow[] = await manager.query(sql, parameters);
    return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  }
}
