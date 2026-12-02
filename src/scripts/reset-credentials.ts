/**
 * SEC-TC-REL-01 follow-up: after the GET /users leak is closed (PR #17 live),
 * sign everybody out and force a password reset. Operator only: it needs the
 * production database credentials and is never run by the app or CI.
 *
 *   Dry run (default, read-only, prints counts only):
 *     npm run credentials:reset
 *   Apply (one transaction; irreversible, take a database backup first):
 *     npm run credentials:reset -- --apply --confirm=reset-all-credentials
 *
 * DB_HOST must be set explicitly; the script refuses to fall back to localhost.
 * For a local test database, set DB_HOST=127.0.0.1 (and the other DB_* values).
 *
 * Apply, in ONE transaction:
 *   - sets revoked_at on every unrevoked auth_session row (access tokens die too:
 *     the JWT guard checks the session on every request);
 *   - clears reset_otp_hash and reset_otp_expires_at for every user;
 *   - sets the password hash to NULL for every user that has one, admins
 *     included. Login refuses a NULL hash, and "Forgot password" still issues an
 *     OTP and sets a new hash. google_id is never touched, so Google sign-in
 *     keeps working.
 *
 * After the writes the script re-counts inside the transaction; if anything is
 * left over the transaction rolls back and the script exits non-zero. Column
 * names come from the entity metadata, never from hand-written SQL. Output is
 * counts only: no emails, no ids, no driver error messages.
 */
import { EntityManager, FindOptionsWhere, IsNull, Not } from 'typeorm';

import { AuthSession } from '../modules/auth/auth-session.entity';
import { User } from '../modules/users/user.entity';

const APPLY_FLAG = '--apply';
const CONFIRM_FLAG = '--confirm=reset-all-credentials';

export interface CredentialResetOptions {
  apply: boolean;
}

export interface CredentialCounts {
  unrevokedSessions: number;
  usersWithPassword: number;
  usersWithResetOtp: number;
  googleOnlyUsers: number;
}

export interface CredentialResetResult {
  apply: boolean;
  before: CredentialCounts;
  changed?: { sessionsRevoked: number; otpsCleared: number; passwordsCleared: number };
  after?: CredentialCounts;
}

export interface CredentialResetDependencies {
  manager: EntityManager;
  log(line: string): void;
  now?: () => Date;
}

/** A refusal or check failure whose message is safe to print as is. */
export class CredentialResetError extends Error {}

/** What is known about the database after a failure. */
type FailureOutcome = 'nothing_changed' | 'rolled_back' | 'unknown';

class CredentialResetFailure extends Error {
  constructor(readonly outcome: FailureOutcome, readonly origin: unknown) {
    super('Credential reset failed');
  }
}

export function parseCredentialResetArgs(argv: readonly string[]): CredentialResetOptions {
  const unknown = argv.filter((arg) => arg !== APPLY_FLAG && arg !== CONFIRM_FLAG);
  if (unknown.length) throw new CredentialResetError(`Unknown argument(s): ${unknown.join(' ')}`);
  const apply = argv.includes(APPLY_FLAG);
  if (apply && !argv.includes(CONFIRM_FLAG)) throw new CredentialResetError(`--apply also requires ${CONFIRM_FLAG}`);
  if (!apply && argv.includes(CONFIRM_FLAG)) throw new CredentialResetError(`${CONFIRM_FLAG} is only valid with --apply`);
  return { apply };
}

const HAS_PASSWORD: FindOptionsWhere<User> = { passwordHash: Not(IsNull()) };
const HAS_RESET_OTP: FindOptionsWhere<User>[] = [{ resetOtpHash: Not(IsNull()) }, { resetOtpExpiresAt: Not(IsNull()) }];

async function countCredentials(manager: EntityManager): Promise<CredentialCounts> {
  const users = manager.getRepository(User);
  return {
    unrevokedSessions: await manager.getRepository(AuthSession).count({ where: { revokedAt: IsNull() } }),
    usersWithPassword: await users.count({ where: HAS_PASSWORD }),
    usersWithResetOtp: await users.count({ where: HAS_RESET_OTP }),
    googleOnlyUsers: await users.count({ where: { googleId: Not(IsNull()), passwordHash: IsNull() } }),
  };
}

function printCounts(log: (line: string) => void, heading: string, counts: CredentialCounts): void {
  log(heading);
  log(`  Unrevoked sessions: ${counts.unrevokedSessions}`);
  log(`  Users with a password: ${counts.usersWithPassword}`);
  log(`  Users with an outstanding reset OTP: ${counts.usersWithResetOtp}`);
  log(`  Google-only users (google_id, no password): ${counts.googleOnlyUsers}`);
}

export async function runCredentialReset(
  argv: readonly string[],
  deps: CredentialResetDependencies,
): Promise<CredentialResetResult> {
  const options = parseCredentialResetArgs(argv);
  const { log } = deps;
  const now = deps.now ?? (() => new Date());

  if (!options.apply) {
    let before: CredentialCounts;
    try {
      before = await countCredentials(deps.manager);
    } catch (error) {
      throw new CredentialResetFailure('nothing_changed', error);
    }
    printCounts(log, 'DRY RUN (nothing changed). Current counts:', before);
    log(`To apply: add --apply ${CONFIRM_FLAG}`);
    return { ...options, before };
  }

  // Set once the transaction callback has finished: any failure after that
  // happened during or after COMMIT, so the outcome is unknown.
  let committing = false;
  let result;
  try {
    result = await deps.manager.transaction(async (manager) => {
      const users = manager.getRepository(User);
      const before = await countCredentials(manager);
      const revokedAt = now();

      const sessions = await manager.getRepository(AuthSession).update({ revokedAt: IsNull() }, { revokedAt });
      const otps = await users.update(HAS_RESET_OTP, { resetOtpHash: null, resetOtpExpiresAt: null });
      const passwords = await users.update(HAS_PASSWORD, { passwordHash: null });

      const changed = {
        sessionsRevoked: sessions.affected ?? 0,
        otpsCleared: otps.affected ?? 0,
        passwordsCleared: passwords.affected ?? 0,
      };
      const after = await countCredentials(manager);
      if (after.unrevokedSessions !== 0 || after.usersWithResetOtp !== 0 || after.usersWithPassword !== 0) {
        // Throwing inside the callback rolls the whole transaction back.
        throw new CredentialResetError(
          `Check after the writes found credentials left over (${after.unrevokedSessions} session(s), ` +
          `${after.usersWithResetOtp} reset OTP(s), ${after.usersWithPassword} password(s)), probably from a sign-in during the run.`,
        );
      }
      committing = true;
      return { before, changed, after };
    });
  } catch (error) {
    throw new CredentialResetFailure(committing ? 'unknown' : 'rolled_back', error);
  }

  printCounts(log, 'APPLIED. Counts before:', result.before);
  log(`Changed: ${result.changed.sessionsRevoked} session(s) revoked, ${result.changed.otpsCleared} reset OTP(s) cleared, ${result.changed.passwordsCleared} password hash(es) cleared`);
  printCounts(log, 'Counts after:', result.after);
  log('Users must now use "Forgot password" to sign in with a password; Google sign-in is unchanged.');
  log('NEXT, in the same window (defence in depth): rotate JWT_SECRET on Railway (generate with: openssl rand -hex 64) and redeploy.');
  return { ...options, ...result };
}

const SAFE_TOKEN = /^[A-Za-z0-9_]{1,64}$/;

/** Error class and Postgres/Node code only: driver messages can carry row values. */
function describeCause(cause: unknown): string {
  const parts: string[] = [];
  const name = (cause as { constructor?: { name?: unknown } } | null)?.constructor?.name;
  if (typeof name === 'string' && SAFE_TOKEN.test(name)) parts.push(name);
  const record = cause as { code?: unknown; driverError?: { code?: unknown } } | null;
  const code = record?.code ?? record?.driverError?.code;
  if (typeof code === 'string' && SAFE_TOKEN.test(code)) parts.push(`code ${code}`);
  return parts.length ? parts.join(', ') : 'unknown error';
}

function describeFailure(failure: CredentialResetFailure): string[] {
  const { origin: cause, outcome } = failure;
  const lines = [
    cause instanceof CredentialResetError
      ? `Credential reset failed: ${cause.message}`
      : `Credential reset failed (${describeCause(cause)}).`,
  ];
  if (outcome === 'nothing_changed') lines.push('Nothing was changed.');
  if (outcome === 'rolled_back') lines.push('The transaction was not committed and was rolled back: nothing was changed. Run the dry run, then retry.');
  if (outcome === 'unknown') lines.push('Outcome unknown: the failure happened during or after COMMIT. Re-run the dry run to see whether the reset was applied before retrying.');
  return lines;
}

export interface CredentialResetCliDependencies {
  env: Readonly<Record<string, string | undefined>>;
  connect(): Promise<{ manager: EntityManager; close(): Promise<void> }>;
  log(line: string): void;
  error(line: string): void;
  now?: () => Date;
}

/** Runs the script and returns the process exit code. */
export async function runCredentialResetCli(argv: readonly string[], deps: CredentialResetCliDependencies): Promise<number> {
  try {
    parseCredentialResetArgs(argv);
  } catch (error) {
    deps.error(error instanceof CredentialResetError ? error.message : 'Invalid arguments.');
    return 1;
  }
  const host = deps.env.DB_HOST?.trim();
  if (!host) {
    deps.error('DB_HOST is not set. Refusing to fall back to localhost; set DB_HOST (and the other DB_* values) explicitly.');
    return 1;
  }
  deps.log(`Target database: ${deps.env.DB_NAME?.trim() || 'trucycle'} on ${host}:${deps.env.DB_PORT?.trim() || '5432'}`);

  let connection;
  try {
    connection = await deps.connect();
  } catch (error) {
    describeFailure(new CredentialResetFailure('nothing_changed', error)).forEach((line) => deps.error(line));
    return 1;
  }
  try {
    await runCredentialReset(argv, { manager: connection.manager, log: deps.log, now: deps.now });
    return 0;
  } catch (error) {
    const failure = error instanceof CredentialResetFailure ? error : new CredentialResetFailure('unknown', error);
    describeFailure(failure).forEach((line) => deps.error(line));
    return 1;
  } finally {
    await connection.close().catch(() => deps.error('Could not close the database connection cleanly.'));
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  // Refuse bad flags before loading any configuration.
  try {
    parseCredentialResetArgs(argv);
  } catch (error) {
    console.error(error instanceof CredentialResetError ? error.message : 'Invalid arguments.');
    return 1;
  }
  await import('dotenv/config');
  await import('reflect-metadata');
  const { DataSource } = await import('typeorm');
  const { default: configuration } = await import('../config/configuration');
  const { buildDatabaseOptions } = await import('../database/database-options');
  const { Role } = await import('../modules/users/role.entity');
  const { UserRole } = await import('../modules/users/user-role.entity');

  return runCredentialResetCli(argv, {
    env: process.env,
    connect: async () => {
      const dataSource = new DataSource({
        ...buildDatabaseOptions(configuration().db),
        logging: false,
        // User's relations need UserRole and Role registered; the script never writes them.
        entities: [User, UserRole, Role, AuthSession],
        migrations: [],
      });
      await dataSource.initialize();
      return { manager: dataSource.manager, close: () => dataSource.destroy() };
    },
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  });
}

if (require.main === module) {
  void main().then(
    (code) => { process.exitCode = code; },
    () => {
      console.error('Credential reset failed before reaching the database. Nothing was changed.');
      process.exitCode = 1;
    },
  );
}
