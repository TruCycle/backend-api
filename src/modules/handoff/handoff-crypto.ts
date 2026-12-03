import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

// 32 symbols: A-Z without I and O, digits 2-9 (no 0/O/1/I confusion).
export const HANDOFF_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const HANDOFF_CODE_LENGTH = 6;
const CODE_PATTERN = new RegExp(`^[${HANDOFF_CODE_ALPHABET}]{${HANDOFF_CODE_LENGTH}}$`);

/** 32 random bytes, base64url without padding (43 characters). */
export function generateHandoffToken(): string {
  return randomBytes(32).toString('base64url');
}

export function generateHandoffCode(): string {
  let code = '';
  for (let index = 0; index < HANDOFF_CODE_LENGTH; index += 1) {
    code += HANDOFF_CODE_ALPHABET[randomInt(HANDOFF_CODE_ALPHABET.length)];
  }
  return code;
}

export function normalizeHandoffCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  return CODE_PATTERN.test(code) ? code : null;
}

// Keyed digests: a database read alone cannot confirm a guessed code or token.
export function hashHandoffToken(secret: string, token: string): string {
  return createHmac('sha256', secret).update('trucycle.handoff.token.v1\0').update(token).digest('hex');
}

/** Bound to the token row id so the same code on another row never matches. */
export function hashHandoffCode(secret: string, tokenId: string, code: string): string {
  return createHmac('sha256', secret).update('trucycle.handoff.code.v1\0').update(tokenId).update('\0').update(code).digest('hex');
}

export function digestsEqual(expected: string, actual: string | null | undefined): boolean {
  if (typeof actual !== 'string' || !/^[0-9a-f]{64}$/.test(actual) || !/^[0-9a-f]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
}
