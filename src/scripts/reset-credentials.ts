/**
 * SEC-TC-REL-01 follow-up: after the GET /users leak is closed (PR #17 live),
 * sign everybody out and force a password reset. Operator only: it needs the
 * production database credentials and is never run by the app or CI.
 *
 *   Dry run (default, read-only, prints counts only):
 *     npm run credentials:reset
 *   Apply (one transaction; irreversible, take a database backup first):
 *     npm run credentials:reset -- --apply --confirm=reset-all-credentials [--except-admins]
 *
 * Apply, in ONE transaction:
 *   - sets revoked_at on every unrevoked auth_session row (access tokens die too:
 *     the JWT guard checks the session on every request);
 *   - clears reset_otp_hash and reset_otp_expires_at for every user;
 *   - sets the password hash to NULL for every user that has one. Login refuses a
 *     NULL hash, and "Forgot password" still issues an OTP and sets a new hash.
 *     google_id is never touched, so Google sign-in keeps working.
 * --except-admins keeps the password hash of users with the admin role (their
 * sessions and OTPs are still cleared). The default includes everyone.
 *
 * After the writes the script re-counts inside the transaction; if anything is
 * left over the transaction rolls back and the script exits non-zero. Column
 * names come from the entity metadata, never from hand-written SQL. Output is
 * counts only: no emails, no ids.
 */
import { EntityManager, FindOptionsWhere, In, IsNull, Not } from 'typeorm';

import { AuthSession } from '../modules/auth/auth-session.entity';
import { Role, RoleCode } from '../modules/users/role.entity';
import { UserRole } from '../modules/users/user-role.entity';
import { User } from '../modules/users/user.entity';

const APPLY_FLAG = '--apply';
const CONFIRM_FLAG = '--confirm=reset-all-credentials';
const EXCEPT_ADMINS_FLAG = '--except-admins';

export interface CredentialResetOptions {
  apply: boolean;
  exceptAdmins: boolean;
}

export interface CredentialCounts {
  unrevokedSessions: number;
  usersWithPassword: number;
  usersWithResetOtp: number;
  googleOnlyUsers: number;
  adminsWithPassword?: number;
}

export interface CredentialResetResult {
  apply: boolean;
  exceptAdmins: boolean;
  before: CredentialCounts;
  changed?: { sessionsRevoked: number; otpsCleared: number; passwordsCleared: number };
  after?: CredentialCounts;
}

export interface CredentialResetDependencies {
  manager: EntityManager;
  log(line: string): void;
  now?: () => Date;
}

export class CredentialResetError extends Error {}

export function parseCredentialResetArgs(argv: readonly string[]): CredentialResetOptions {
  const unknown = argv.filter((arg) => arg !== APPLY_FLAG && arg !== CONFIRM_FLAG && arg !== EXCEPT_ADMINS_FLAG);
  if (unknown.length) throw new CredentialResetError(`Unknown argument(s): ${unknown.join(' ')}`);
  const apply = argv.includes(APPLY_FLAG);
  if (apply && !argv.includes(CONFIRM_FLAG)) throw new CredentialResetError(`--apply also requires ${CONFIRM_FLAG}`);
  if (!apply && argv.includes(CONFIRM_FLAG)) throw new CredentialResetError(`${CONFIRM_FLAG} is only valid with --apply`);
  return { apply, exceptAdmins: argv.includes(EXCEPT_ADMINS_FLAG) };
}

const HAS_PASSWORD: FindOptionsWhere<User> = { passwordHash: Not(IsNull()) };
const HAS_RESET_OTP: FindOptionsWhere<User>[] = [{ resetOtpHash: Not(IsNull()) }, { resetOtpExpiresAt: Not(IsNull()) }];

async function adminUserIds(manager: EntityManager): Promise<string[]> {
  const links = await manager.getRepository(UserRole).find({
    where: { role: { code: RoleCode.ADMIN } },
    relations: { user: true },
    loadEagerRelations: false,
  });
  return [...new Set(links.map((link) => link.user?.id).filter((id): id is string => Boolean(id)))];
}

async function countCredentials(manager: EntityManager, adminIds?: string[]): Promise<CredentialCounts> {
  const users = manager.getRepository(User);
  const counts: CredentialCounts = {
    unrevokedSessions: await manager.getRepository(AuthSession).count({ where: { revokedAt: IsNull() } }),
    usersWithPassword: await users.count({ where: HAS_PASSWORD }),
    usersWithResetOtp: await users.count({ where: HAS_RESET_OTP }),
    googleOnlyUsers: await users.count({ where: { googleId: Not(IsNull()), passwordHash: IsNull() } }),
  };
  if (adminIds) {
    counts.adminsWithPassword = adminIds.length ? await users.count({ where: { ...HAS_PASSWORD, id: In(adminIds) } }) : 0;
  }
  return counts;
}

function printCounts(log: (line: string) => void, heading: string, counts: CredentialCounts): void {
  log(heading);
  log(`  Unrevoked sessions: ${counts.unrevokedSessions}`);
  log(`  Users with a password: ${counts.usersWithPassword}`);
  if (counts.adminsWithPassword !== undefined) log(`  ...of which admins (kept by --except-admins): ${counts.adminsWithPassword}`);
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
    const adminIds = options.exceptAdmins ? await adminUserIds(deps.manager) : undefined;
    const before = await countCredentials(deps.manager, adminIds);
    printCounts(log, 'DRY RUN (nothing changed). Current counts:', before);
    log(`To apply: add --apply ${CONFIRM_FLAG}${options.exceptAdmins ? ` ${EXCEPT_ADMINS_FLAG}` : ''}`);
    return { ...options, before };
  }

  const result = await deps.manager.transaction(async (manager) => {
    const users = manager.getRepository(User);
    const adminIds = options.exceptAdmins ? await adminUserIds(manager) : undefined;
    const before = await countCredentials(manager, adminIds);
    const revokedAt = now();

    const sessions = await manager.getRepository(AuthSession).update({ revokedAt: IsNull() }, { revokedAt });
    const otps = await users.update(HAS_RESET_OTP, { resetOtpHash: null, resetOtpExpiresAt: null });
    const passwordScope: FindOptionsWhere<User> = adminIds?.length ? { ...HAS_PASSWORD, id: Not(In(adminIds)) } : HAS_PASSWORD;
    const passwords = await users.update(passwordScope, { passwordHash: null });

    const changed = {
      sessionsRevoked: sessions.affected ?? 0,
      otpsCleared: otps.affected ?? 0,
      passwordsCleared: passwords.affected ?? 0,
    };
    const after = await countCredentials(manager, adminIds);
    const keptPasswords = after.adminsWithPassword ?? 0;
    if (after.unrevokedSessions !== 0 || after.usersWithResetOtp !== 0 || after.usersWithPassword !== keptPasswords) {
      // Throwing rolls the whole transaction back.
      throw new CredentialResetError('Verification failed after the writes (a session, OTP or password remained); the transaction was rolled back and nothing changed. Re-run the dry run, then retry.');
    }
    return { before, changed, after };
  });

  printCounts(log, 'APPLIED. Counts before:', result.before);
  log(`Changed: ${result.changed.sessionsRevoked} session(s) revoked, ${result.changed.otpsCleared} reset OTP(s) cleared, ${result.changed.passwordsCleared} password hash(es) cleared`);
  printCounts(log, 'Counts after:', result.after);
  log('Users must now use "Forgot password" to sign in with a password; Google sign-in is unchanged.');
  log('NEXT, in the same window: rotate JWT_SECRET on Railway (generate with: openssl rand -hex 64) and redeploy, so any token signed with the old secret is rejected.');
  return { ...options, ...result };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  parseCredentialResetArgs(argv); // Refuse bad flags before loading any configuration.
  await import('dotenv/config');
  await import('reflect-metadata');
  const { DataSource } = await import('typeorm');
  const { default: configuration } = await import('../config/configuration');
  const { buildDatabaseOptions } = await import('../database/database-options');

  const dataSource = new DataSource({
    ...buildDatabaseOptions(configuration().db),
    logging: false,
    entities: [User, UserRole, Role, AuthSession],
    migrations: [],
  });
  await dataSource.initialize();
  try {
    await runCredentialReset(argv, { manager: dataSource.manager, log: (line) => console.log(line) });
  } finally {
    await dataSource.destroy();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    // Never print driver errors: they can carry connection settings or row values.
    console.error(error instanceof CredentialResetError ? error.message : 'Credential reset failed; the transaction was rolled back. Inspect restricted operational logs before retrying.');
    process.exitCode = 1;
  });
}
