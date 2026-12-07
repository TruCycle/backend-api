import { buildDatabaseOptions } from '../database/database-options';
import { databaseSslOption, DatabaseSslOption, DatabaseTlsError, describeDatabaseTls } from '../database/database-tls';

/**
 * Read-only pre-check before DB_SSL=true goes live: connects once with exactly
 * the TLS options the app would use, runs SELECT 1, and says whether the
 * connection was encrypted with a verified server certificate.
 * Output: target, TLS line, result and an error code. Never a password or a driver message.
 */
export interface TlsConnectOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  ssl: DatabaseSslOption;
}

export interface TlsProbe {
  encrypted: boolean;
  protocol?: string | null;
}

export interface DbTlsCheckDeps {
  connect: (options: TlsConnectOptions) => Promise<TlsProbe>;
  print: (line: string) => void;
}

const HINTS: Record<string, string> = {
  SELF_SIGNED_CERT_IN_CHAIN: 'the server certificate is not signed by the trusted CA (DB_SSL_CA, or the system CA store when DB_SSL_CA is unset)',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'the server certificate is not signed by the trusted CA (DB_SSL_CA, or the system CA store when DB_SSL_CA is unset)',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'the server certificate is not signed by the trusted CA (DB_SSL_CA, or the system CA store when DB_SSL_CA is unset)',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'the server certificate is not signed by the trusted CA (DB_SSL_CA, or the system CA store when DB_SSL_CA is unset)',
  CERT_HAS_EXPIRED: 'the server certificate has expired',
  ERR_TLS_CERT_ALTNAME_INVALID: 'DB_HOST does not match the server certificate',
  SERVER_NO_TLS: 'the server does not accept TLS connections',
  '28P01': 'the database refused the login',
  ENOTFOUND: 'DB_HOST was not found',
  ECONNREFUSED: 'nothing is listening on DB_HOST:DB_PORT',
  ETIMEDOUT: 'the connection timed out',
};

function errorCode(error: unknown): string {
  if (error instanceof Error && error.message === 'The server does not support SSL connections') return 'SERVER_NO_TLS';
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{2,64}$/.test(code) ? code : 'unknown';
}

export async function runDbTlsCheck(env: NodeJS.ProcessEnv, deps: DbTlsCheckDeps): Promise<number> {
  const { print } = deps;
  if (!env.DB_HOST) {
    print('DB_HOST is not set. Load the target database variables into this window first.');
    return 1;
  }
  const settings = {
    host: env.DB_HOST,
    port: parseInt(env.DB_PORT || '5432', 10),
    // Same defaults as src/config/configuration.ts, so the check logs in exactly as the app would.
    user: env.DB_USER || 'postgres',
    password: env.DB_PASS || 'postgres',
    name: env.DB_NAME || 'trucycle',
    ssl: env.DB_SSL === 'true',
    sslCa: env.DB_SSL_CA || undefined,
    logging: false,
  };
  print(`Target database: ${settings.name} on ${settings.host}:${settings.port}`);
  let ssl: DatabaseSslOption;
  try {
    ssl = databaseSslOption(settings);
  } catch (error) {
    print(error instanceof DatabaseTlsError ? error.message : 'DB_SSL_CA could not be read.');
    return 1;
  }
  print(describeDatabaseTls(settings));
  if (!settings.ssl) {
    print('Nothing checked. Set DB_SSL=true (and DB_SSL_CA) in this window to test TLS.');
    return 1;
  }
  if (!settings.sslCa?.trim() && env.NODE_EXTRA_CA_CERTS) {
    print('Refused: NODE_EXTRA_CA_CERTS is set in this window but Railway does not have it, so the result would not match. Set DB_SSL_CA instead, or remove NODE_EXTRA_CA_CERTS.');
    return 1;
  }
  const options = buildDatabaseOptions(settings);
  try {
    const probe = await deps.connect({ host: options.host, port: options.port, user: options.username, password: options.password, database: options.database, ssl });
    if (!probe.encrypted) {
      print('TLS check failed: the connection was not encrypted.');
      return 1;
    }
    print(`TLS check passed: connected with ${probe.protocol || 'TLS'} and a verified server certificate (read-only SELECT 1).`);
    return 0;
  } catch (error) {
    const code = errorCode(error);
    const hint = HINTS[code];
    print(hint ? `TLS check failed (code ${code}): ${hint}.` : `TLS check failed (code ${code}).`);
    return 1;
  }
}

interface PgClient {
  connect(): Promise<void>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
}

async function connectWithPg(options: TlsConnectOptions): Promise<TlsProbe> {
  // pg ships no type declarations here; a non-literal specifier keeps typecheck independent of @types/pg.
  const moduleName: string = 'pg';
  const pg = (await import(moduleName)) as { Client: new (config: object) => PgClient };
  const client = new pg.Client({ ...options, connectionTimeoutMillis: 15000 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    // pg keeps the socket on client.connection.stream; after a TLS upgrade it is a tls.TLSSocket.
    const stream = (client as unknown as { connection?: { stream?: { encrypted?: boolean; authorized?: boolean; getProtocol?: () => string | null } } }).connection?.stream;
    return { encrypted: stream?.encrypted === true && stream.authorized === true, protocol: stream?.getProtocol?.() ?? null };
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (require.main === module) {
  void (async () => {
    await import('dotenv/config');
    // eslint-disable-next-line no-console
    process.exitCode = await runDbTlsCheck(process.env, { connect: connectWithPg, print: (line) => console.log(line) });
  })();
}
