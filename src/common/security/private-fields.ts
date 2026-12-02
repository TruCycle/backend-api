// Fields that must never appear in an API response, whatever the handler returns.
// Matched by key at any depth, in camelCase and snake_case.
const PRIVATE_KEYS = new Set([
  'passwordHash', 'password_hash',
  'resetOtpHash', 'reset_otp_hash',
  'resetOtpExpiresAt', 'reset_otp_expires_at',
  'googleId', 'google_id',
]);

export function stripPrivateFields<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date || Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return value;
  if (seen.has(value as object)) return value;
  seen.add(value as object);
  if (Array.isArray(value)) return value.map((entry) => stripPrivateFields(entry, seen)) as unknown as T;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!PRIVATE_KEYS.has(key)) output[key] = stripPrivateFields(entry, seen);
  }
  return output as T;
}
