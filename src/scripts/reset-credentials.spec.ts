import { FindOperator } from 'typeorm';

import { AuthSession } from '../modules/auth/auth-session.entity';
import { User } from '../modules/users/user.entity';

import { parseCredentialResetArgs, runCredentialReset, runCredentialResetCli } from './reset-credentials';

const CONFIRM = '--confirm=reset-all-credentials';
const NOW = new Date('2026-12-02T12:00:00Z');
const ENV = { DB_HOST: 'db.example.internal', DB_PORT: '5432', DB_NAME: 'trucycle_test' };

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

// An in-memory stand-in for the repositories the script uses. It evaluates the
// TypeORM find operators the script sends, so a wrong column or filter fails.
function matches(row: Row | undefined, where: Row): boolean {
  if (!row) return false;
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key];
    if (expected instanceof FindOperator) return evaluate(actual, expected);
    if (expected && typeof expected === 'object' && !(expected instanceof Date)) return matches(actual as Row, expected as Row);
    return actual === expected;
  });
}

function evaluate(actual: unknown, operator: FindOperator<unknown>): boolean {
  switch (operator.type) {
    case 'isNull': return actual === null || actual === undefined;
    case 'not': return !evaluate(actual, operator.child as FindOperator<unknown>);
    case 'in': return (operator.value as unknown[]).includes(actual);
    default: throw new Error(`Unsupported operator in fake: ${operator.type}`);
  }
}

function matchesAny(row: Row, where: Row | Row[]): boolean {
  return (Array.isArray(where) ? where : [where]).some((clause) => matches(row, clause));
}

class FakeDriverError extends Error {
  constructor(public readonly code: string) {
    // Driver messages can carry row values; the script must never print them.
    super('duplicate key for ann@example.test (u-password)');
  }
}

function fakeDatabase() {
  const tables: Tables = {
    user: [
      { id: 'u-password', email: 'ann@example.test', passwordHash: '$2a$hash-1', googleId: null, resetOtpHash: '$2a$otp', resetOtpExpiresAt: new Date('2026-12-02T12:05:00Z') },
      { id: 'u-both', email: 'bob@example.test', passwordHash: '$2a$hash-2', googleId: 'google-sub-bob', resetOtpHash: null, resetOtpExpiresAt: null },
      { id: 'u-google', email: 'cat@example.test', passwordHash: null, googleId: 'google-sub-cat', resetOtpHash: null, resetOtpExpiresAt: null },
      { id: 'u-admin', email: 'admin@example.test', passwordHash: '$2a$hash-admin', googleId: null, resetOtpHash: '$2a$otp-old', resetOtpExpiresAt: new Date('2026-11-01T00:00:00Z') },
    ],
    auth_session: [
      { id: 's1', userId: 'u-password', revokedAt: null },
      { id: 's2', userId: 'u-google', revokedAt: null },
      { id: 's3', userId: 'u-admin', revokedAt: null },
      { id: 's4', userId: 'u-both', revokedAt: new Date('2026-11-30T00:00:00Z') },
    ],
  };
  const tableOf = new Map<unknown, string>([[User, 'user'], [AuthSession, 'auth_session']]);
  const writes: Array<{ table: string; where: unknown; values: Row }> = [];
  const faults: { userUpdate?: Error; commit?: Error; afterUserUpdate?: (current: Tables) => void } = {};

  function repository(current: () => Tables, table: string) {
    const rows = () => current()[table];
    return {
      count: jest.fn(async (options: { where: Row | Row[] }) => rows().filter((row) => matchesAny(row, options.where)).length),
      update: jest.fn(async (where: Row | Row[], values: Row) => {
        if (table === 'user' && faults.userUpdate) throw faults.userUpdate;
        writes.push({ table, where, values });
        const hit = rows().filter((row) => matchesAny(row, where));
        hit.forEach((row) => Object.assign(row, values));
        if (table === 'user') faults.afterUserUpdate?.(current());
        return { affected: hit.length, raw: [], generatedMaps: [] };
      }),
    };
  }

  function managerFor(current: () => Tables) {
    const repositories = new Map<string, ReturnType<typeof repository>>();
    return {
      getRepository: jest.fn((entity: unknown) => {
        const table = tableOf.get(entity);
        if (!table) throw new Error('Unexpected entity');
        if (!repositories.has(table)) repositories.set(table, repository(current, table));
        return repositories.get(table)!;
      }),
    };
  }

  const manager = {
    ...managerFor(() => tables),
    query: jest.fn(async () => { throw new Error('raw SQL is not expected'); }),
    transaction: jest.fn(async (work: (transactional: unknown) => Promise<unknown>) => {
      // Work on a copy; publish it only when the callback succeeds and COMMIT works.
      const copy: Tables = Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.map((row) => ({ ...row }))]));
      const result = await work(managerFor(() => copy));
      if (faults.commit) throw faults.commit;
      Object.assign(tables, copy);
      return result;
    }),
  };

  return { tables, writes, manager, faults, snapshot: () => JSON.stringify(tables) };
}

function cli(argv: string[], db: ReturnType<typeof fakeDatabase>, options: { env?: Record<string, string | undefined>; connectError?: Error } = {}) {
  const lines: string[] = [];
  const errors: string[] = [];
  const close = jest.fn(async () => undefined);
  const connect = jest.fn(async () => {
    if (options.connectError) throw options.connectError;
    return { manager: db.manager as never, close };
  });
  const exitCode = runCredentialResetCli(argv, {
    env: options.env ?? ENV,
    connect,
    log: (line) => lines.push(line),
    error: (line) => errors.push(line),
    now: () => NOW,
  });
  return { exitCode, lines, errors, connect, close, output: () => [...lines, ...errors].join('\n') };
}

describe('Credential reset operator script', () => {
  it('is a dry run unless --apply comes with the exact confirmation, and rejects unknown flags', () => {
    expect(parseCredentialResetArgs([])).toEqual({ apply: false });
    expect(parseCredentialResetArgs(['--apply', CONFIRM])).toEqual({ apply: true });
    expect(() => parseCredentialResetArgs(['--apply'])).toThrow(/--confirm=reset-all-credentials/);
    expect(() => parseCredentialResetArgs(['--apply', '--confirm=yes'])).toThrow();
    expect(() => parseCredentialResetArgs(['--everything'])).toThrow(/Unknown/);
  });

  it('has no admin exemption, because admin hashes leaked too', () => {
    expect(() => parseCredentialResetArgs(['--apply', CONFIRM, '--except-admins'])).toThrow(/Unknown/);
  });

  it('prints the target host and database before anything else', async () => {
    const run = cli([], fakeDatabase());
    await expect(run.exitCode).resolves.toBe(0);
    expect(run.lines[0]).toBe('Target database: trucycle_test on db.example.internal:5432');
  });

  it('refuses to run when DB_HOST is not set, instead of defaulting to localhost', async () => {
    for (const env of [{ DB_NAME: 'trucycle_test' }, { DB_HOST: '  ', DB_NAME: 'trucycle_test' }]) {
      const run = cli([], fakeDatabase(), { env });
      await expect(run.exitCode).resolves.toBe(1);
      expect(run.connect).not.toHaveBeenCalled();
      expect(run.errors.join('\n')).toMatch(/DB_HOST/);
    }
  });

  it('dry run prints counts only and changes nothing', async () => {
    const db = fakeDatabase();
    const before = db.snapshot();
    const run = cli([], db);

    await expect(run.exitCode).resolves.toBe(0);
    expect(db.snapshot()).toBe(before);
    expect(db.writes).toEqual([]);
    expect(db.manager.transaction).not.toHaveBeenCalled();
    const output = run.output();
    expect(output).toMatch(/DRY RUN/);
    expect(output).toMatch(/Unrevoked sessions: 3/);
    expect(output).toMatch(/Users with a password: 3/);
    expect(output).toMatch(/outstanding reset OTP: 2/);
    expect(output).toMatch(/Google-only users.*: 1/);
    expect(run.close).toHaveBeenCalled();
  });

  it('refuses to apply without the confirmation string, before connecting', async () => {
    const db = fakeDatabase();
    const before = db.snapshot();
    const run = cli(['--apply'], db);
    await expect(run.exitCode).resolves.toBe(1);
    expect(run.errors.join('\n')).toMatch(/--confirm=reset-all-credentials/);
    expect(run.connect).not.toHaveBeenCalled();
    expect(db.snapshot()).toBe(before);
  });

  it('applies in one transaction: revokes sessions, clears reset OTPs, nulls every password hash, keeps google_id', async () => {
    const db = fakeDatabase();
    await expect(runCredentialReset(['--apply', CONFIRM], { manager: db.manager as never, log: () => undefined, now: () => NOW })).resolves.toMatchObject({
      apply: true,
      changed: { sessionsRevoked: 3, otpsCleared: 2, passwordsCleared: 3 },
      after: { unrevokedSessions: 0, usersWithPassword: 0, usersWithResetOtp: 0, googleOnlyUsers: 2 },
    });
    expect(db.manager.transaction).toHaveBeenCalledTimes(1);
    expect(db.tables.auth_session.every((row) => row.revokedAt instanceof Date)).toBe(true);
    // An already revoked session keeps its original revocation time.
    expect(db.tables.auth_session.find((row) => row.id === 's4')!.revokedAt).toEqual(new Date('2026-11-30T00:00:00Z'));
    expect(db.tables.auth_session.find((row) => row.id === 's1')!.revokedAt).toEqual(NOW);
    for (const user of db.tables.user) {
      expect(user.passwordHash).toBeNull();
      expect(user.resetOtpHash).toBeNull();
      expect(user.resetOtpExpiresAt).toBeNull();
    }
    expect(db.tables.user.find((row) => row.id === 'u-google')!.googleId).toBe('google-sub-cat');
    expect(db.tables.user.find((row) => row.id === 'u-both')!.googleId).toBe('google-sub-bob');
    for (const write of db.writes) expect(Object.keys(write.values)).not.toContain('googleId');
  });

  it('applies through the CLI with exit code 0 and closes the connection', async () => {
    const db = fakeDatabase();
    const run = cli(['--apply', CONFIRM], db);
    await expect(run.exitCode).resolves.toBe(0);
    expect(run.close).toHaveBeenCalled();
    expect(run.output()).toMatch(/APPLIED/);
    expect(run.output()).toMatch(/JWT_SECRET[\s\S]*openssl rand -hex 64/);
  });

  it.each([
    ['a session', (current: Tables) => { current.auth_session.push({ id: 's-late', userId: 'u-password', revokedAt: null }); }],
    ['a password hash', (current: Tables) => { current.user[0].passwordHash = '$2a$late'; }],
    ['a reset OTP', (current: Tables) => { current.user[1].resetOtpHash = '$2a$late-otp'; }],
  ])('rolls back and exits 1 when the recount after the writes finds %s left over', async (_label, inject) => {
    const db = fakeDatabase();
    const before = db.snapshot();
    db.faults.afterUserUpdate = inject;

    const run = cli(['--apply', CONFIRM], db);
    await expect(run.exitCode).resolves.toBe(1);
    expect(db.snapshot()).toBe(before);
    const errors = run.errors.join('\n');
    expect(errors).toMatch(/left over/);
    expect(errors).toMatch(/rolled back/);
    expect(run.output()).not.toMatch(/APPLIED/);
  });

  it('reports the error class and code, and a rollback, when a write fails', async () => {
    const db = fakeDatabase();
    const before = db.snapshot();
    db.faults.userUpdate = new FakeDriverError('57014');

    const run = cli(['--apply', CONFIRM], db);
    await expect(run.exitCode).resolves.toBe(1);
    expect(db.snapshot()).toBe(before);
    const errors = run.errors.join('\n');
    expect(errors).toMatch(/FakeDriverError/);
    expect(errors).toMatch(/57014/);
    expect(errors).toMatch(/rolled back/);
    expect(errors).not.toMatch(/operational logs/);
  });

  it('says the outcome is unknown, not rolled back, when COMMIT fails', async () => {
    const db = fakeDatabase();
    db.faults.commit = new FakeDriverError('ECONNRESET');

    const run = cli(['--apply', CONFIRM], db);
    await expect(run.exitCode).resolves.toBe(1);
    const errors = run.errors.join('\n');
    expect(errors).toMatch(/ECONNRESET/);
    expect(errors).toMatch(/outcome unknown/i);
    expect(errors).toMatch(/re-run the dry run/i);
    expect(errors).not.toMatch(/rolled back/);
  });

  it('says nothing was changed when the connection fails', async () => {
    const run = cli(['--apply', CONFIRM], fakeDatabase(), { connectError: new FakeDriverError('28P01') });
    await expect(run.exitCode).resolves.toBe(1);
    const errors = run.errors.join('\n');
    expect(errors).toMatch(/28P01/);
    expect(errors).toMatch(/nothing was changed/i);
    expect(errors).not.toMatch(/rolled back/);
  });

  it('never prints an email address, a user id or a hash, even from driver errors', async () => {
    const scenarios: Array<[string[], (db: ReturnType<typeof fakeDatabase>) => void]> = [
      [[], () => undefined],
      [['--apply', CONFIRM], () => undefined],
      [['--apply', CONFIRM], (db) => { db.faults.userUpdate = new FakeDriverError('23505'); }],
      [['--apply', CONFIRM], (db) => { db.faults.commit = new FakeDriverError('ECONNRESET'); }],
    ];
    for (const [argv, setup] of scenarios) {
      const db = fakeDatabase();
      setup(db);
      const run = cli(argv, db);
      await run.exitCode;
      const output = run.output();
      expect(output).not.toContain('@');
      expect(output).not.toMatch(/u-(password|both|google|admin)|google-sub|\$2a\$/);
    }
  });
});
