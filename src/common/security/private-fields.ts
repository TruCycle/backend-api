import { getMetadataArgsStorage } from 'typeorm';

// Fields that must never appear in an API response, whatever the handler returns.
// Matched by key at any depth, in camelCase and snake_case.
const PRIVATE_KEYS = new Set([
  'passwordHash', 'password_hash',
  'resetOtpHash', 'reset_otp_hash',
  'resetOtpExpiresAt', 'reset_otp_expires_at',
  'resetOtpFailedAttempts', 'reset_otp_failed_attempts',
  'resetOtpWindowStartedAt', 'reset_otp_window_started_at',
  'googleId', 'google_id',
]);

// Recurse only into arrays, plain objects and TypeORM entity instances. Anything
// else (StreamableFile, streams, Buffers, Dates, Maps, class view models that are
// not entities) is returned untouched so binary and streamed responses still work.
function isTraversable(value: object): boolean {
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) return true;
  return getMetadataArgsStorage().tables.some((table) => typeof table.target === 'function' && value instanceof table.target);
}

export function stripPrivateFields<T>(value: T, copies: WeakMap<object, unknown> = new WeakMap()): T {
  if (value === null || typeof value !== 'object' || !isTraversable(value as object)) return value;
  // A repeated reference (or a cycle) reuses its sanitised copy, never the original.
  const known = copies.get(value as object);
  if (known !== undefined) return known as T;
  if (Array.isArray(value)) {
    const output: unknown[] = [];
    copies.set(value, output);
    for (const entry of value) output.push(stripPrivateFields(entry, copies));
    return output as unknown as T;
  }
  const output: Record<string, unknown> = {};
  copies.set(value as object, output);
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!PRIVATE_KEYS.has(key)) output[key] = stripPrivateFields(entry, copies);
  }
  return output as T;
}
