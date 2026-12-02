import { FindOperator } from 'typeorm';

import { AuthSession } from '../modules/auth/auth-session.entity';
import { RoleCode } from '../modules/users/role.entity';
import { UserRole } from '../modules/users/user-role.entity';
import { User } from '../modules/users/user.entity';

import { parseCredentialResetArgs, runCredentialReset } from './reset-credentials';

const CONFIRM = '--confirm=reset-all-credentials';
const NOW = new Date('2026-12-02T12:00:00Z');

type Row = Record<string, unknown>;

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

function fakeDatabase() {
  const tables: Record<string, Row[]> = {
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
    user_role: [
      { id: 'r1', user: { id: 'u-admin' }, role: { code: RoleCode.ADMIN } },
      { id: 'r2', user: { id: 'u-password' }, role: { code: RoleCode.CUSTOMER } },
    ],
  };
  const tableOf = new Map<unknown, string>([[User, 'user'], [AuthSession, 'auth_session'], [UserRole, 'user_role']]);
  const writes: Array<{ table: string; where: unknown; values: Row }> = [];
  let failUpdateOn: string | undefined;

  function repository(rows: () => Row[], table: string) {
    return {
      count: jest.fn(async (options: { where: Row | Row[] }) => rows().filter((row) => matchesAny(row, options.where)).length),
      find: jest.fn(async (options: { where: Row | Row[] }) => rows().filter((row) => matchesAny(row, options.where)).map((row) => ({ ...row }))),
      update: jest.fn(async (where: Row | Row[], values: Row) => {
        if (failUpdateOn === table) throw new Error('simulated failure');
        writes.push({ table, where, values });
        const hit = rows().filter((row) => matchesAny(row, where));
        hit.forEach((row) => Object.assign(row, values));
        return { affected: hit.length, raw: [], generatedMaps: [] };
      }),
    };
  }

  function managerFor(source: () => Record<string, Row[]>) {
    const repositories = new Map<string, ReturnType<typeof repository>>();
    return {
      getRepository: jest.fn((entity: unknown) => {
        const table = tableOf.get(entity);
        if (!table) throw new Error('Unexpected entity');
        if (!repositories.has(table)) repositories.set(table, repository(() => source()[table], table));
        return repositories.get(table)!;
      }),
    };
  }

  const manager = {
    ...managerFor(() => tables),
    query: jest.fn(async () => { throw new Error('raw SQL is not expected'); }),
    transaction: jest.fn(async (work: (transactional: unknown) => Promise<unknown>) => {
      // Work on a copy; publish it only when the callback succeeds (commit).
      const copy = Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.map((row) => ({ ...row }))]));
      const result = await work(managerFor(() => copy));
      Object.assign(tables, copy);
      return result;
    }),
  };

  return {
    tables,
    writes,
    manager,
    failUpdatesOn: (table: string) => { failUpdateOn = table; },
    snapshot: () => JSON.stringify(tables),
  };
}

function run(argv: string[], db: ReturnType<typeof fakeDatabase>) {
  const lines: string[] = [];
  const result = runCredentialReset(argv, { manager: db.manager as never, log: (line) => lines.push(line), now: () => NOW });
  return { result, lines };
}

describe('Credential reset operator script', () => {
  it('is a dry run unless --apply comes with the exact confirmation, and rejects unknown flags', () => {
    expect(parseCredentialResetArgs([])).toEqual({ apply: false, exceptAdmins: false });
    expect(parseCredentialResetArgs(['--apply', CONFIRM])).toEqual({ apply: true, exceptAdmins: false });
    expect(parseCredentialResetArgs(['--apply', CONFIRM, '--except-admins'])).toEqual({ apply: true, exceptAdmins: true });
    expect(() => parseCredentialResetArgs(['--apply'])).toThrow(/--confirm=reset-all-credentials/);
    expect(() => parseCredentialResetArgs(['--apply', '--confirm=yes'])).toThrow();
    expect(() => parseCredentialResetArgs(['--everything'])).toThrow(/Unknown/);
  });

  it('dry run prints counts only and changes nothing', async () => {
    const db = fakeDatabase();
    const before = db.snapshot();
    const { result, lines } = run([], db);

    await expect(result).resolves.toMatchObject({
      apply: false,
      before: { unrevokedSessions: 3, usersWithPassword: 3, usersWithResetOtp: 2, googleOnlyUsers: 1 },
    });
    expect(db.snapshot()).toBe(before);
    expect(db.writes).toEqual([]);
    expect(db.manager.transaction).not.toHaveBeenCalled();
    const output = lines.join('\n');
    expect(output).toMatch(/DRY RUN/);
    expect(output).toMatch(/Unrevoked sessions: 3/);
    expect(output).toMatch(/Google-only users.*: 1/);
  });

  it('refuses to apply without the confirmation string, before touching the database', async () => {
    const db = fakeDatabase();
    const before = db.snapshot();
    await expect(run(['--apply'], db).result).rejects.toThrow(/--confirm=reset-all-credentials/);
    expect(db.manager.getRepository).not.toHaveBeenCalled();
    expect(db.manager.transaction).not.toHaveBeenCalled();
    expect(db.snapshot()).toBe(before);
  });

  it('applies in one transaction: revokes sessions, clears reset OTPs, nulls password hashes, keeps google_id', async () => {
    const db = fakeDatabase();
    const { result } = run(['--apply', CONFIRM], db);

    await expect(result).resolves.toMatchObject({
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

  it('keeps admin password hashes with --except-admins, but still revokes their sessions and OTPs', async () => {
    const db = fakeDatabase();
    const { result } = run(['--apply', CONFIRM, '--except-admins'], db);

    await expect(result).resolves.toMatchObject({ changed: { sessionsRevoked: 3, otpsCleared: 2, passwordsCleared: 2 } });
    const admin = db.tables.user.find((row) => row.id === 'u-admin')!;
    expect(admin.passwordHash).toBe('$2a$hash-admin');
    expect(admin.resetOtpHash).toBeNull();
    expect(db.tables.auth_session.find((row) => row.id === 's3')!.revokedAt).toEqual(NOW);
    expect(db.tables.user.find((row) => row.id === 'u-password')!.passwordHash).toBeNull();
  });

  it('rolls back everything and fails when any step fails', async () => {
    const db = fakeDatabase();
    const before = db.snapshot();
    db.failUpdatesOn('user');

    await expect(run(['--apply', CONFIRM], db).result).rejects.toThrow();
    expect(db.snapshot()).toBe(before);
  });

  it('never prints an email address or a user id', async () => {
    for (const argv of [[], ['--apply', CONFIRM], ['--apply', CONFIRM, '--except-admins']]) {
      const db = fakeDatabase();
      const { result, lines } = run(argv, db);
      await result;
      const output = lines.join('\n');
      expect(output).not.toContain('@');
      expect(output).not.toMatch(/u-(password|both|google|admin)|google-sub|\$2a\$/);
    }
  });

  it('reminds the operator to rotate JWT_SECRET in the same window', async () => {
    const db = fakeDatabase();
    const { result, lines } = run(['--apply', CONFIRM], db);
    await result;
    expect(lines.join('\n')).toMatch(/JWT_SECRET[\s\S]*openssl rand -hex 64/);
  });
});
