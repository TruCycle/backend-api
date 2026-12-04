import configuration from '../config/configuration';

import { buildDatabaseOptions, databaseSettingsFromConfig } from './database-options';
import { databaseSslOption, describeDatabaseTls, DatabaseTlsError } from './database-tls';

// A syntactically valid PEM block; it is never used for a real handshake here.
const PEM = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUsynthetictestvalue0000000000000wCgYIKoZIzj0EAwIw\n-----END CERTIFICATE-----';

const base = { host: 'synthetic.invalid', port: 5432, user: 'test-user', password: 'not-a-secret', name: 'test-db', logging: false };

describe('database TLS options', () => {
  it('DB_SSL off keeps TLS off, as today, even when a CA is configured', () => {
    expect(databaseSslOption({ ssl: false })).toBe(false);
    expect(databaseSslOption({ ssl: false, sslCa: PEM })).toBe(false);
    expect(databaseSslOption({ ssl: false, sslCa: 'not a certificate' })).toBe(false);
    expect(buildDatabaseOptions({ ...base, ssl: false, sslCa: PEM }).ssl).toBe(false);
  });

  it('DB_SSL on without a CA verifies the server against the system CA store', () => {
    expect(databaseSslOption({ ssl: true })).toEqual({ rejectUnauthorized: true });
    expect(databaseSslOption({ ssl: true, sslCa: '   ' })).toEqual({ rejectUnauthorized: true });
  });

  it('DB_SSL on with DB_SSL_CA verifies the server against that CA only', () => {
    expect(databaseSslOption({ ssl: true, sslCa: PEM })).toEqual({ rejectUnauthorized: true, ca: PEM });
    expect(buildDatabaseOptions({ ...base, ssl: true, sslCa: PEM }).ssl).toEqual({ rejectUnauthorized: true, ca: PEM });
  });

  it('accepts a CA pasted on one line with literal \\n and Windows line endings', () => {
    expect(databaseSslOption({ ssl: true, sslCa: PEM.replace(/\n/g, '\\n') })).toEqual({ rejectUnauthorized: true, ca: PEM });
    expect(databaseSslOption({ ssl: true, sslCa: `  ${PEM.replace(/\n/g, '\r\n')}\r\n` })).toEqual({ rejectUnauthorized: true, ca: PEM });
  });

  it('refuses a CA that is not a PEM certificate, without echoing it', () => {
    const value = 'postgres://user:secret-looking@host/db';
    expect(() => databaseSslOption({ ssl: true, sslCa: value })).toThrow(DatabaseTlsError);
    try {
      databaseSslOption({ ssl: true, sslCa: value });
    } catch (error) {
      expect((error as Error).message).toBe('DB_SSL_CA must be a PEM certificate (-----BEGIN CERTIFICATE----- ... -----END CERTIFICATE-----).');
      expect((error as Error).message).not.toContain('secret-looking');
    }
  });

  it('never turns certificate checks off', () => {
    for (const settings of [{ ssl: true }, { ssl: true, sslCa: PEM }]) {
      expect(databaseSslOption(settings)).toMatchObject({ rejectUnauthorized: true });
    }
  });

  it('describes the TLS state in one line with no secret', () => {
    expect(describeDatabaseTls({ ssl: false })).toBe('Database TLS: off (DB_SSL is not "true"); database traffic is not encrypted.');
    expect(describeDatabaseTls({ ssl: true })).toBe('Database TLS: on; server certificate verified against the system CA store.');
    expect(describeDatabaseTls({ ssl: true, sslCa: PEM })).toBe('Database TLS: on; server certificate verified against DB_SSL_CA.');
    expect(describeDatabaseTls({ ssl: true, sslCa: PEM })).not.toContain('BEGIN');
  });
});

describe('database TLS configuration', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('reads DB_SSL and DB_SSL_CA', () => {
    process.env.DB_SSL = 'true';
    process.env.DB_SSL_CA = PEM;
    expect(configuration().db).toMatchObject({ ssl: true, sslCa: PEM });
    delete process.env.DB_SSL_CA;
    process.env.DB_SSL = 'false';
    expect(configuration().db.ssl).toBe(false);
    expect(configuration().db.sslCa).toBeUndefined();
  });

  it('the app passes DB_SSL_CA through to the connection settings', () => {
    const values: Record<string, unknown> = {
      'db.host': 'synthetic.invalid', 'db.port': 6543, 'db.user': 'u', 'db.password': 'p', 'db.name': 'n',
      'db.ssl': true, 'db.sslCa': PEM, 'db.logging': false,
    };
    const config = {
      get: (key: string) => values[key],
      getOrThrow: (key: string) => {
        if (values[key] === undefined) throw new Error(`missing ${key}`);
        return values[key];
      },
    };
    const settings = databaseSettingsFromConfig(config);
    expect(settings).toMatchObject({ host: 'synthetic.invalid', port: 6543, ssl: true, sslCa: PEM, logging: false });
    expect(buildDatabaseOptions(settings).ssl).toEqual({ rejectUnauthorized: true, ca: PEM });
    values['db.ssl'] = undefined;
    expect(databaseSettingsFromConfig(config).ssl).toBe(false);
  });
});
