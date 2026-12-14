import { handoffTokenTtlSeconds, isHandoffV2Enabled } from './handoff-config';
import {
  HANDOFF_CODE_ALPHABET,
  digestsEqual,
  generateHandoffCode,
  generateHandoffToken,
  hashHandoffCode,
  hashHandoffToken,
  normalizeHandoffCode,
} from './handoff-crypto';

const secret = 's'.repeat(48);

describe('Handoff token and code material', () => {
  it('issues 32 random bytes as unpadded base64url', () => {
    const tokens = new Set(Array.from({ length: 50 }, () => generateHandoffToken()));
    expect(tokens.size).toBe(50);
    for (const token of tokens) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    }
  });

  it('issues six-character codes from an alphabet without 0, O, 1 or I', () => {
    expect(HANDOFF_CODE_ALPHABET).not.toMatch(/[01OI]/);
    expect(new Set(HANDOFF_CODE_ALPHABET).size).toBe(HANDOFF_CODE_ALPHABET.length);
    for (let index = 0; index < 200; index += 1) {
      const code = generateHandoffCode();
      expect(code).toHaveLength(6);
      for (const character of code) expect(HANDOFF_CODE_ALPHABET).toContain(character);
    }
  });

  it('stores keyed digests that never contain the token or code', () => {
    const token = generateHandoffToken();
    const tokenDigest = hashHandoffToken(secret, token);
    const codeDigest = hashHandoffCode(secret, 'token-id', 'ABC234');

    expect(tokenDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenDigest).not.toContain(token);
    expect(codeDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(hashHandoffToken('t'.repeat(48), token)).not.toBe(tokenDigest);
    expect(hashHandoffCode(secret, 'other-token-id', 'ABC234')).not.toBe(codeDigest);
    expect(hashHandoffCode(secret, 'token-id', 'ABC234')).toBe(codeDigest);
  });

  it('compares digests without throwing on malformed input', () => {
    const digest = hashHandoffCode(secret, 'token-id', 'ABC234');
    expect(digestsEqual(digest, digest)).toBe(true);
    expect(digestsEqual(digest, hashHandoffCode(secret, 'token-id', 'ABC235'))).toBe(false);
    expect(digestsEqual(digest, digest.slice(2))).toBe(false);
    expect(digestsEqual(digest, null)).toBe(false);
  });

  it('normalises typed codes and rejects anything outside the alphabet', () => {
    expect(normalizeHandoffCode(' abc234 ')).toBe('ABC234');
    expect(normalizeHandoffCode('ABC201')).toBeNull();
    expect(normalizeHandoffCode('ABCDEFG')).toBeNull();
    expect(normalizeHandoffCode(123456)).toBeNull();
  });
});

describe('Handoff release flag', () => {
  it('is off unless the flag is exactly true and a long signing secret is present', () => {
    expect(isHandoffV2Enabled({})).toBe(false);
    expect(isHandoffV2Enabled({ HANDOFF_V2_ENABLED: 'true' })).toBe(false);
    expect(isHandoffV2Enabled({ HANDOFF_V2_ENABLED: 'true', HANDOFF_TOKEN_SECRET: 'short' })).toBe(false);
    expect(isHandoffV2Enabled({ HANDOFF_V2_ENABLED: '1', HANDOFF_TOKEN_SECRET: secret })).toBe(false);
    expect(isHandoffV2Enabled({ HANDOFF_V2_ENABLED: 'true', HANDOFF_TOKEN_SECRET: secret })).toBe(true);
  });

  it('defaults the token lifetime to ten minutes and bounds overrides', () => {
    expect(handoffTokenTtlSeconds({})).toBe(600);
    expect(handoffTokenTtlSeconds({ HANDOFF_TOKEN_TTL_SECONDS: '300' })).toBe(300);
    expect(handoffTokenTtlSeconds({ HANDOFF_TOKEN_TTL_SECONDS: 'abc' })).toBe(600);
    expect(handoffTokenTtlSeconds({ HANDOFF_TOKEN_TTL_SECONDS: '5' })).toBe(60);
    expect(handoffTokenTtlSeconds({ HANDOFF_TOKEN_TTL_SECONDS: '999999' })).toBe(3600);
  });
});
