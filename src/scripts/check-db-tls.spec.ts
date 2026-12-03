import { runDbTlsCheck } from './check-db-tls';

const PEM = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUsynthetictestvalue0000000000000wCgYIKoZIzj0EAwIw\n-----END CERTIFICATE-----';

function setup(env: Record<string, string | undefined>, probe: () => Promise<{ encrypted: boolean; protocol?: string | null }>) {
  const lines: string[] = [];
  const connect = jest.fn(probe);
  const run = () => runDbTlsCheck(env, { connect, print: (line) => lines.push(line) });
  return { lines, connect, run };
}

const target = { DB_HOST: 'db.synthetic.invalid', DB_PORT: '6543', DB_USER: 'postgres.ref', DB_PASS: 'pw-value-123', DB_NAME: 'postgres' };

describe('npm run db:tls-check', () => {
  it('refuses without DB_HOST and connects to nothing', async () => {
    const t = setup({ DB_SSL: 'true' }, async () => ({ encrypted: true }));
    expect(await t.run()).toBe(1);
    expect(t.connect).not.toHaveBeenCalled();
    expect(t.lines.join('\n')).toContain('DB_HOST is not set');
  });

  it('with DB_SSL off, says TLS is off and connects to nothing', async () => {
    const t = setup({ ...target, DB_SSL: 'false' }, async () => ({ encrypted: false }));
    expect(await t.run()).toBe(1);
    expect(t.connect).not.toHaveBeenCalled();
    expect(t.lines).toContain('Target database: postgres on db.synthetic.invalid:6543');
    expect(t.lines.join('\n')).toContain('Database TLS: off');
    expect(t.lines.join('\n')).toContain('Set DB_SSL=true');
  });

  it('refuses when NODE_EXTRA_CA_CERTS would make the check pass here but not on Railway', async () => {
    const t = setup({ ...target, DB_SSL: 'true', NODE_EXTRA_CA_CERTS: 'C:\\ca.crt' }, async () => ({ encrypted: true }));
    expect(await t.run()).toBe(1);
    expect(t.connect).not.toHaveBeenCalled();
    expect(t.lines.join('\n')).toContain('NODE_EXTRA_CA_CERTS');
  });

  it('refuses a malformed DB_SSL_CA without echoing it', async () => {
    const t = setup({ ...target, DB_SSL: 'true', DB_SSL_CA: 'oops-not-a-cert' }, async () => ({ encrypted: true }));
    expect(await t.run()).toBe(1);
    expect(t.connect).not.toHaveBeenCalled();
    expect(t.lines.join('\n')).toContain('DB_SSL_CA must be a PEM certificate');
    expect(t.lines.join('\n')).not.toContain('oops-not-a-cert');
  });

  it('passes with a verified TLS connection, using exactly the options the app uses', async () => {
    const t = setup({ ...target, DB_SSL: 'true', DB_SSL_CA: PEM, NODE_EXTRA_CA_CERTS: 'ignored-when-a-ca-is-given' }, async () => ({ encrypted: true, protocol: 'TLSv1.3' }));
    expect(await t.run()).toBe(0);
    expect(t.connect).toHaveBeenCalledWith(expect.objectContaining({
      host: 'db.synthetic.invalid', port: 6543, user: 'postgres.ref', database: 'postgres', ssl: { rejectUnauthorized: true, ca: PEM },
    }));
    expect(t.lines).toContain('Database TLS: on; server certificate verified against DB_SSL_CA.');
    expect(t.lines).toContain('TLS check passed: connected with TLSv1.3 and a verified server certificate (read-only SELECT 1).');
  });

  it('fails if the connection was somehow not encrypted', async () => {
    const t = setup({ ...target, DB_SSL: 'true', DB_SSL_CA: PEM }, async () => ({ encrypted: false }));
    expect(await t.run()).toBe(1);
    expect(t.lines.join('\n')).toContain('TLS check failed: the connection was not encrypted.');
  });

  it.each([
    ['SELF_SIGNED_CERT_IN_CHAIN', 'the server certificate is not signed by the trusted CA (DB_SSL_CA, or the system CA store when DB_SSL_CA is unset)'],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'the server certificate is not signed by the trusted CA (DB_SSL_CA, or the system CA store when DB_SSL_CA is unset)'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'DB_HOST does not match the server certificate'],
    ['28P01', 'the database refused the login'],
  ])('reports %s by code and hint only', async (code, hint) => {
    const t = setup({ ...target, DB_SSL: 'true', DB_SSL_CA: PEM }, async () => {
      throw Object.assign(new Error(`detail mentioning pw-value-123 and db.synthetic.invalid`), { code });
    });
    expect(await t.run()).toBe(1);
    const out = t.lines.join('\n');
    expect(out).toContain(`TLS check failed (code ${code}): ${hint}.`);
    expect(out).not.toContain('pw-value-123');
    expect(out).not.toContain('detail mentioning');
  });

  it('names a server without TLS support, and hides unknown error text', async () => {
    const noSsl = setup({ ...target, DB_SSL: 'true' }, async () => { throw new Error('The server does not support SSL connections'); });
    expect(await noSsl.run()).toBe(1);
    expect(noSsl.lines.join('\n')).toContain('TLS check failed (code SERVER_NO_TLS): the server does not accept TLS connections.');
    const odd = setup({ ...target, DB_SSL: 'true' }, async () => { throw Object.assign(new Error('pw-value-123'), { code: 'weird code; with spaces' }); });
    expect(await odd.run()).toBe(1);
    expect(odd.lines.join('\n')).toContain('TLS check failed (code unknown).');
    expect(odd.lines.join('\n')).not.toContain('pw-value-123');
  });

  it('logs in with the same defaults as the app when DB_PASS is unset', async () => {
    const t = setup({ DB_HOST: 'db.synthetic.invalid', DB_SSL: 'true' }, async () => ({ encrypted: true }));
    await t.run();
    expect(t.connect).toHaveBeenCalledWith(expect.objectContaining({ port: 5432, user: 'postgres', password: 'postgres', database: 'trucycle' }));
  });

  it('validates DB_SSL_CA before saying TLS is on', async () => {
    const t = setup({ ...target, DB_SSL: 'true', DB_SSL_CA: 'oops-not-a-cert' }, async () => ({ encrypted: true }));
    await t.run();
    expect(t.lines.join('\n')).not.toContain('Database TLS: on');
  });

  it('never prints the password', async () => {
    const t = setup({ ...target, DB_SSL: 'true', DB_SSL_CA: PEM }, async () => ({ encrypted: true, protocol: 'TLSv1.2' }));
    await t.run();
    expect(t.lines.join('\n')).not.toContain('pw-value-123');
  });
});
