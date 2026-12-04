export class DatabaseTlsError extends Error {}

export interface DatabaseTlsSettings {
  readonly ssl: boolean;
  /** PEM text of the CA that signs the database server certificate (public, not a secret). */
  readonly sslCa?: string;
}

export type DatabaseSslOption = false | { rejectUnauthorized: true; ca?: string };

const PEM_CERTIFICATE = /^-----BEGIN CERTIFICATE-----\n[\s\S]+\n-----END CERTIFICATE-----$/;

// Railway and PowerShell can turn a pasted multi-line value into one line with
// literal "\n", or keep Windows line endings. Both are normalised to "\n".
function normaliseCa(value: string | undefined): string | undefined {
  const text = value?.replace(/\\n/g, '\n').replace(/\r\n?/g, '\n').trim();
  if (!text) return undefined;
  if (!PEM_CERTIFICATE.test(text)) {
    throw new DatabaseTlsError('DB_SSL_CA must be a PEM certificate (-----BEGIN CERTIFICATE----- ... -----END CERTIFICATE-----).');
  }
  return text;
}

/**
 * DB_SSL=true always verifies the server certificate. With DB_SSL_CA it trusts
 * only that CA (for example the Supabase project CA); without it, the system
 * CA store. DB_SSL off keeps TLS off, as before, whatever DB_SSL_CA holds.
 */
export function databaseSslOption(settings: DatabaseTlsSettings): DatabaseSslOption {
  if (!settings.ssl) return false;
  const ca = normaliseCa(settings.sslCa);
  return ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true };
}

/** One log line, no secret: whether database traffic is encrypted, and how the server is verified. */
export function describeDatabaseTls(settings: DatabaseTlsSettings): string {
  if (!settings.ssl) return 'Database TLS: off (DB_SSL is not "true"); database traffic is not encrypted.';
  return settings.sslCa?.trim()
    ? 'Database TLS: on; server certificate verified against DB_SSL_CA.'
    : 'Database TLS: on; server certificate verified against the system CA store.';
}
