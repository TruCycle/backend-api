/**
 * SEC-TC-REL-01 follow-up: email every user to say they were signed out and
 * must use "Forgot password" to set a new password. Operator only: it needs the
 * production database credentials and the Resend key, and is never run by the
 * app or CI. Run it after the credential reset (doc/release/credential-reset.md).
 *
 *   Dry run (default, read-only, prints counts only):
 *     npm run credentials:notify
 *   Send to everyone not yet sent (resumable; --limit=N caps one run):
 *     npm run credentials:notify -- --apply --confirm=send-reset-notice
 *   Send one test notice to an address you own (no database needed):
 *     npm run credentials:notify -- --test-to=you@example.com --confirm=send-reset-notice
 *
 * Recipients: every user whose status is active or pending and who has an email
 * address. Suspended and deleted users are not emailed. The database is only
 * read; credential columns are never selected.
 *
 * Replies go to help@trucycle.co.uk (Reply-To). The sender is MAIL_FROM.
 *
 * Sending goes through EmailService with Resend only: the script refuses to send
 * if BREVO_API_KEY is set, or if RESEND_API_KEY or MAIL_FROM is missing. Sends
 * are spaced 600 ms apart (under Resend's default rate limit). Each send carries
 * the Resend Idempotency-Key credentials-notice/<user id>, so a retry or a rerun
 * within 24 hours is not delivered twice. A rate limit, 5xx or network error is
 * retried twice with backoff; a rejection or a timeout is left for the next run.
 * The run stops after 5 failures in a row. Only one --apply runs at a time (a
 * .lock file next to the ledger).
 *
 * Resumable: each accepted send appends the user's id to a local ledger file
 * (default credentials-notice-sent.txt, gitignored). Later runs skip those users,
 * so running the same command again sends only to the rest. Keep the file until
 * the notice is finished.
 *
 * Template: templates/credentials-notice/{subject.txt,body.txt,body.html}, the
 * text Ade approved on 3 Dec 2026. Placeholders: {{resetUrl}} (required) and
 * {{firstName}} (optional). If the text contains "PLACEHOLDER", --apply is refused.
 *
 * Output is counts only: no emails, no ids, no driver or provider messages.
 */
import { existsSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';

import { EntityManager, In } from 'typeorm';

import type { EmailDeliveryOutcome } from '../modules/notifications/email.service';
import { User, UserStatus } from '../modules/users/user.entity';

export const RESET_URL = 'https://trucycle.co.uk/reset-password';
export const REPLY_TO = 'help@trucycle.co.uk';

const APPLY_FLAG = '--apply';
const CONFIRM_FLAG = '--confirm=send-reset-notice';
const LIMIT_PREFIX = '--limit=';
const TEST_TO_PREFIX = '--test-to=';
const LEDGER_PREFIX = '--ledger=';
const DEFAULT_LEDGER = 'credentials-notice-sent.txt';
const DEFAULT_TEMPLATE_DIR = path.join('templates', 'credentials-notice');

const SEND_INTERVAL_MS = 600;
const RETRY_BACKOFF_MS = [2000, 4000];
const MAX_FAILURES_IN_A_ROW = 5;
const PLACEHOLDERS = ['firstName', 'resetUrl'] as const;
const SIMPLE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface NoticeOptions {
  apply: boolean;
  limit?: number;
  testTo?: string;
  ledgerPath?: string;
}

export interface NoticeTemplate {
  subject: string;
  text: string;
  html: string;
  isPlaceholder: boolean;
}

export interface NoticeLedger {
  has(userId: string): boolean;
  record(userId: string): Promise<void>;
}

export interface NoticeEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo: string;
  idempotencyKey?: string;
}

export interface NoticeDependencies {
  manager: EntityManager;
  template: NoticeTemplate;
  ledger: NoticeLedger;
  send(email: NoticeEmail): Promise<EmailDeliveryOutcome>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

export interface NoticeResult {
  apply: boolean;
  sent: number;
  failed: number;
  stoppedEarly: boolean;
}

/** A refusal whose message is safe to print as is. */
export class NoticeError extends Error {}

export function parseNoticeArgs(argv: readonly string[]): NoticeOptions {
  const known = (arg: string) =>
    arg === APPLY_FLAG || arg === CONFIRM_FLAG || arg.startsWith(LIMIT_PREFIX) || arg.startsWith(TEST_TO_PREFIX) || arg.startsWith(LEDGER_PREFIX);
  const unknown = argv.filter((arg) => !known(arg));
  if (unknown.length) throw new NoticeError(`Unknown argument(s): ${unknown.join(' ')}`);

  const value = (prefix: string) => argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
  const apply = argv.includes(APPLY_FLAG);
  const confirmed = argv.includes(CONFIRM_FLAG);
  const testTo = value(TEST_TO_PREFIX);
  const rawLimit = value(LIMIT_PREFIX);
  const ledgerPath = value(LEDGER_PREFIX);

  if (apply && testTo !== undefined) throw new NoticeError('Use --apply or --test-to, not both.');
  if ((apply || testTo !== undefined) && !confirmed) throw new NoticeError(`Sending also requires ${CONFIRM_FLAG}`);
  if (!apply && testTo === undefined && confirmed) throw new NoticeError(`${CONFIRM_FLAG} is only valid with --apply or --test-to`);
  if (testTo !== undefined && !SIMPLE_EMAIL.test(testTo)) throw new NoticeError('--test-to needs one email address.');
  if (ledgerPath !== undefined && !ledgerPath.trim()) throw new NoticeError('--ledger needs a file path.');

  let limit: number | undefined;
  if (rawLimit !== undefined) {
    if (!/^[1-9][0-9]*$/.test(rawLimit)) throw new NoticeError('--limit must be a whole number of 1 or more.');
    limit = Number(rawLimit);
  }
  return { apply, limit, testTo, ledgerPath };
}

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function cleanFirstName(firstName: string | null | undefined): string {
  // eslint-disable-next-line no-control-regex -- strip control characters from a stored name
  const clean = (firstName ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return clean || 'there';
}

export function renderNotice(template: NoticeTemplate, recipient: { firstName?: string | null }): Omit<NoticeEmail, 'to'> {
  const firstName = cleanFirstName(recipient.firstName);
  const fill = (source: string, escape: (value: string) => string) =>
    source.replace(/\{\{(firstName|resetUrl)\}\}/g, (_match, key: string) => escape(key === 'firstName' ? firstName : RESET_URL));
  return {
    subject: template.subject,
    text: fill(template.text, (value) => value),
    html: fill(template.html, escapeHtml),
    replyTo: REPLY_TO,
  };
}

export async function loadNoticeTemplate(directory: string): Promise<NoticeTemplate> {
  const read = async (name: string) => {
    try {
      return await fs.readFile(path.join(directory, name), 'utf8');
    } catch {
      throw new NoticeError(`Template file ${name} is missing from ${directory}.`);
    }
  };
  const subject = (await read('subject.txt')).trim();
  const text = await read('body.txt');
  const html = await read('body.html');

  if (!subject || /[\r\n]/.test(subject)) throw new NoticeError('Template subject.txt must hold exactly one non-empty line.');
  for (const [name, body] of [['subject.txt', subject], ['body.txt', text], ['body.html', html]] as const) {
    for (const [, key] of body.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)) {
      if (!(PLACEHOLDERS as readonly string[]).includes(key) || name === 'subject.txt') {
        throw new NoticeError(`Unknown placeholder {{${key}}} in ${name}. Allowed in the bodies: {{firstName}}, {{resetUrl}}.`);
      }
    }
  }
  for (const [name, body] of [['body.txt', text], ['body.html', html]] as const) {
    if (!body.includes('{{resetUrl}}')) throw new NoticeError(`Template ${name} must contain the {{resetUrl}} link.`);
  }
  const isPlaceholder = [subject, text, html].some((part) => /PLACEHOLDER/i.test(part));
  return { subject, text, html, isPlaceholder };
}

/** One user id per line, appended after each accepted send. */
export async function fileLedger(file: string): Promise<NoticeLedger> {
  const ids = new Set<string>();
  if (existsSync(file)) {
    for (const line of (await fs.readFile(file, 'utf8')).split('\n')) if (line.trim()) ids.add(line.trim());
  }
  return {
    has: (userId) => ids.has(userId),
    record: async (userId) => {
      await fs.appendFile(file, `${userId}\n`, { encoding: 'utf8', mode: 0o600 });
      ids.add(userId);
    },
  };
}

type Recipient = Pick<User, 'id' | 'email' | 'firstName' | 'status' | 'googleId'>;

async function loadRecipients(manager: EntityManager) {
  const users = manager.getRepository(User);
  const rows = (await users.find({
    select: { id: true, email: true, firstName: true, status: true, googleId: true },
    where: { status: In([UserStatus.ACTIVE, UserStatus.PENDING]) },
    order: { createdAt: 'ASC', id: 'ASC' },
    loadEagerRelations: false,
  })) as Recipient[];
  const withEmail = rows.filter((row) => typeof row.email === 'string' && SIMPLE_EMAIL.test(row.email.trim()));
  // Older rows may differ from a newer one only in letter case: one copy per address.
  const seen = new Set<string>();
  const recipients = withEmail.filter((row) => {
    const address = row.email.trim().toLowerCase();
    if (seen.has(address)) return false;
    seen.add(address);
    return true;
  });
  const excludedByStatus = await users.count({ where: { status: In([UserStatus.SUSPENDED, UserStatus.DELETED]) }, loadEagerRelations: false });
  return { recipients, duplicates: withEmail.length - recipients.length, notEmailed: excludedByStatus + (rows.length - withEmail.length) };
}

async function sendWithRetry(deps: NoticeDependencies, email: NoticeEmail): Promise<EmailDeliveryOutcome['status']> {
  for (let attempt = 0; ; attempt += 1) {
    const { status } = await deps.send(email);
    if (status !== 'failed' || attempt >= RETRY_BACKOFF_MS.length) return status;
    await deps.sleep(RETRY_BACKOFF_MS[attempt]);
  }
}

export async function runCredentialNotice(argv: readonly string[], deps: NoticeDependencies): Promise<NoticeResult> {
  const options = parseNoticeArgs(argv);
  if (options.testTo !== undefined) throw new NoticeError('--test-to is handled by the command line, not the batch run.');
  const { log, template, ledger } = deps;

  const { recipients, duplicates, notEmailed } = await loadRecipients(deps.manager);
  const pending = recipients.filter((user) => !ledger.has(user.id));
  const active = recipients.filter((user) => user.status === UserStatus.ACTIVE);

  if (!options.apply) {
    log('DRY RUN (nothing sent). Recipients:');
    log(`  Users with an email (active or pending): ${recipients.length}`);
    log(`    Email sign-in (active, no Google account; must use "Forgot password"): ${active.filter((user) => !user.googleId).length}`);
    log(`    Google sign-in (active, Google account linked): ${active.filter((user) => user.googleId).length}`);
    log(`    Pending email verification: ${recipients.length - active.length}`);
    log(`  Not emailed (suspended, deleted or no email address): ${notEmailed}`);
    if (duplicates) log(`  Duplicate addresses skipped (same email, different case): ${duplicates}`);
    log(`  Already sent (in the ledger): ${recipients.length - pending.length}`);
    log(`  Still to send: ${pending.length}`);
    log(template.isPlaceholder
      ? 'Template: PLACEHOLDER text. --apply is blocked until the approved text is in place.'
      : 'Template: ready.');
    log(`To send: add --apply ${CONFIRM_FLAG}`);
    return { apply: false, sent: 0, failed: 0, stoppedEarly: false };
  }

  if (template.isPlaceholder) throw new NoticeError('The template is still the placeholder text. Put the approved text in templates/credentials-notice first.');
  if (pending.length === 0) {
    log('Nothing to send: everyone is already in the ledger.');
    return { apply: true, sent: 0, failed: 0, stoppedEarly: false };
  }

  const batch = pending.slice(0, options.limit ?? pending.length);
  log(`Sending to ${batch.length} of ${pending.length} user(s) still to send.`);
  const failures = { rejected: 0, failed: 0, timeout: 0 };
  let sent = 0;
  let inARow = 0;
  let stoppedEarly = false;

  for (const [index, user] of batch.entries()) {
    if (index > 0) await deps.sleep(SEND_INTERVAL_MS);
    const status = await sendWithRetry(deps, { to: user.email.trim(), ...renderNotice(template, user), idempotencyKey: `credentials-notice/${user.id}` });
    if (status === 'accepted') {
      try {
        await ledger.record(user.id);
      } catch {
        throw new NoticeError(`Could not write the ledger after ${sent + 1} send(s). Stopped so that a rerun cannot email anyone twice; fix the ledger file first.`);
      }
      sent += 1;
      inARow = 0;
      if (sent % 50 === 0) log(`  ${sent} sent so far.`);
      continue;
    }
    if (status === 'rejected') failures.rejected += 1;
    else if (status === 'timeout') failures.timeout += 1;
    else failures.failed += 1;
    inARow += 1;
    if (inARow >= MAX_FAILURES_IN_A_ROW) {
      stoppedEarly = true;
      log(`Stopped after ${MAX_FAILURES_IN_A_ROW} failures in a row. Check the provider (Resend dashboard, domain, quota) before running again.`);
      break;
    }
  }

  const failed = failures.rejected + failures.failed + failures.timeout;
  log(`Sent: ${sent}. Failed: ${failed} (rejected ${failures.rejected}, provider errors ${failures.failed}, timeouts ${failures.timeout}). Still to send: ${pending.length - sent}.`);
  if (failed) log('Run the same command again to retry the failures; users already sent are skipped. Within 24 hours, Resend does not deliver a repeat of a send it already accepted.');
  return { apply: true, sent, failed, stoppedEarly };
}

const SAFE_TOKEN = /^[A-Za-z0-9_]{1,64}$/;

/** Error class and Postgres/Node code only: driver messages can carry row values. */
function describeCause(cause: unknown): string {
  if (cause instanceof NoticeError) return cause.message;
  const parts: string[] = [];
  const name = (cause as { constructor?: { name?: unknown } } | null)?.constructor?.name;
  if (typeof name === 'string' && SAFE_TOKEN.test(name)) parts.push(name);
  const record = cause as { code?: unknown; driverError?: { code?: unknown } } | null;
  const code = record?.code ?? record?.driverError?.code;
  if (typeof code === 'string' && SAFE_TOKEN.test(code)) parts.push(`code ${code}`);
  return parts.length ? parts.join(', ') : 'unknown error';
}

function providerProblem(env: Readonly<Record<string, string | undefined>>): string | null {
  if (env.BREVO_API_KEY?.trim()) return 'BREVO_API_KEY is set. This notice goes through Resend only; unset BREVO_API_KEY for this command.';
  if (!env.RESEND_API_KEY?.trim()) return 'RESEND_API_KEY is not set.';
  if (!env.MAIL_FROM?.trim()) return 'MAIL_FROM is not set.';
  return null;
}

export interface NoticeCliDependencies {
  env: Readonly<Record<string, string | undefined>>;
  connect(): Promise<{ manager: EntityManager; close(): Promise<void> }>;
  loadTemplate(): Promise<NoticeTemplate>;
  openLedger(file: string): Promise<NoticeLedger>;
  /** Takes the single-run lock; returns its release. Throws if another run holds it. */
  lock(ledgerFile: string): Promise<() => Promise<void>>;
  send(email: NoticeEmail): Promise<EmailDeliveryOutcome>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  error(line: string): void;
}

/** Runs the script and returns the process exit code. */
export async function runCredentialNoticeCli(argv: readonly string[], deps: NoticeCliDependencies): Promise<number> {
  let options: NoticeOptions;
  try {
    options = parseNoticeArgs(argv);
  } catch (error) {
    deps.error(error instanceof NoticeError ? error.message : 'Invalid arguments.');
    return 1;
  }
  const sending = options.apply || options.testTo !== undefined;
  const problem = providerProblem(deps.env);

  let template: NoticeTemplate;
  try {
    template = await deps.loadTemplate();
  } catch (error) {
    deps.error(`Template problem: ${describeCause(error)}`);
    return 1;
  }

  if (options.testTo !== undefined) {
    if (problem) {
      deps.error(`Email provider: ${problem} Nothing was sent.`);
      return 1;
    }
    deps.log('Email provider: Resend (ready to send).');
    let status: EmailDeliveryOutcome['status'];
    try {
      ({ status } = await deps.send({ to: options.testTo, ...renderNotice(template, { firstName: null }) }));
    } catch (error) {
      deps.error(`Test notice: not sent (${describeCause(error)}). Check the Resend dashboard logs.`);
      return 1;
    }
    if (status === 'accepted') {
      deps.log(`Test notice: accepted by the provider.${template.isPlaceholder ? ' (It still has the PLACEHOLDER text.)' : ''}`);
      return 0;
    }
    deps.error(`Test notice: not sent (${status}). Check the Resend dashboard logs.`);
    return 1;
  }

  const host = deps.env.DB_HOST?.trim();
  if (!host) {
    deps.error('DB_HOST is not set. Refusing to fall back to localhost; set DB_HOST (and the other DB_* values) explicitly.');
    return 1;
  }
  deps.log(`Target database: ${deps.env.DB_NAME?.trim() || 'trucycle'} on ${host}:${deps.env.DB_PORT?.trim() || '5432'}`);
  if (problem) {
    (sending ? deps.error : deps.log)(`Email provider: ${problem}${sending ? ' Nothing was sent.' : ' Fix this before --apply.'}`);
    if (sending) return 1;
  } else {
    deps.log('Email provider: Resend (ready to send).');
  }

  const ledgerFile = options.ledgerPath ?? DEFAULT_LEDGER;
  let release: (() => Promise<void>) | undefined;
  if (options.apply) {
    try {
      release = await deps.lock(ledgerFile);
    } catch (error) {
      deps.error((error as { code?: unknown } | null)?.code === 'EEXIST'
        ? `Another run is in progress (${ledgerFile}.lock exists). Nothing was sent. If no other run is going, delete the .lock file and retry.`
        : `Could not create ${ledgerFile}.lock (${describeCause(error)}). Nothing was sent.`);
      return 1;
    }
  }
  try {
    let connection;
    try {
      connection = await deps.connect();
    } catch (error) {
      deps.error(`Could not connect to the database (${describeCause(error)}). Nothing was sent.`);
      return 1;
    }
    try {
      const ledger = await deps.openLedger(ledgerFile);
      const result = await runCredentialNotice(argv, { manager: connection.manager, template, ledger, send: deps.send, sleep: deps.sleep, log: deps.log });
      return result.failed || result.stoppedEarly ? 1 : 0;
    } catch (error) {
      deps.error(`Notice run failed: ${describeCause(error)}`);
      return 1;
    } finally {
      await connection.close().catch(() => deps.error('Could not close the database connection cleanly.'));
    }
  } finally {
    await release?.().catch(() => deps.error(`Could not remove ${ledgerFile}.lock; delete it before the next run.`));
  }
}

/** Single-run lock: a .lock file created exclusively next to the ledger. */
export async function fileLock(ledgerFile: string): Promise<() => Promise<void>> {
  const lockFile = `${ledgerFile}.lock`;
  const handle = await fs.open(lockFile, 'wx');
  await handle.close();
  return () => fs.rm(lockFile, { force: true });
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  // Refuse bad flags before loading any configuration.
  try {
    parseNoticeArgs(argv);
  } catch (error) {
    console.error(error instanceof NoticeError ? error.message : 'Invalid arguments.');
    return 1;
  }
  await import('dotenv/config');
  await import('reflect-metadata');
  const { Logger } = await import('@nestjs/common');
  const { DataSource } = await import('typeorm');
  const { default: configuration } = await import('../config/configuration');
  const { buildDatabaseOptions } = await import('../database/database-options');
  const { EmailService } = await import('../modules/notifications/email.service');
  const { Role } = await import('../modules/users/role.entity');
  const { UserRole } = await import('../modules/users/user-role.entity');

  // EmailService logs only operation and status, never addresses; keep its
  // output to errors so the run shows counts.
  Logger.overrideLogger(['error']);
  const email = new EmailService();

  return runCredentialNoticeCli(argv, {
    env: process.env,
    connect: async () => {
      const dataSource = new DataSource({
        ...buildDatabaseOptions(configuration().db),
        logging: false,
        // User's relations need UserRole and Role registered; the script never writes.
        entities: [User, UserRole, Role],
        migrations: [],
      });
      await dataSource.initialize();
      return { manager: dataSource.manager, close: () => dataSource.destroy() };
    },
    loadTemplate: () => loadNoticeTemplate(path.resolve(process.cwd(), DEFAULT_TEMPLATE_DIR)),
    openLedger: (file) => fileLedger(path.resolve(process.cwd(), file)),
    lock: (file) => fileLock(path.resolve(process.cwd(), file)),
    send: (message) => email.sendEmail(message),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  });
}

if (require.main === module) {
  void main().then(
    (code) => { process.exitCode = code; },
    () => {
      console.error('Credential notice failed before sending. Nothing was sent.');
      process.exitCode = 1;
    },
  );
}
