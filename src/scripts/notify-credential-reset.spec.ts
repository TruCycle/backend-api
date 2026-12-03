import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { FindOperator } from 'typeorm';

import { User, UserStatus } from '../modules/users/user.entity';

import {
  NoticeTemplate,
  REPLY_TO,
  RESET_URL,
  fileLedger,
  fileLock,
  loadNoticeTemplate,
  parseNoticeArgs,
  renderNotice,
  runCredentialNotice,
  runCredentialNoticeCli,
} from './notify-credential-reset';

const CONFIRM = '--confirm=send-reset-notice';
const RESEND_ENV = { DB_HOST: 'db.example.internal', DB_PORT: '5432', DB_NAME: 'trucycle_test', RESEND_API_KEY: 'fixture', MAIL_FROM: 'TruCycle <no-reply@example.test>' };

type Row = Record<string, unknown>;

const USERS: Row[] = [
  { id: 'u-email', email: 'ann@example.test', firstName: 'Ann', status: UserStatus.ACTIVE, googleId: null, createdAt: new Date('2026-01-01') },
  { id: 'u-google', email: 'bob@example.test', firstName: 'Bob', status: UserStatus.ACTIVE, googleId: 'google-sub-bob', createdAt: new Date('2026-01-02') },
  { id: 'u-pending', email: 'cat@example.test', firstName: null, status: UserStatus.PENDING, googleId: null, createdAt: new Date('2026-01-03') },
  { id: 'u-script', email: 'dan@example.test', firstName: '<b>Dan</b>', status: UserStatus.ACTIVE, googleId: null, createdAt: new Date('2026-01-04') },
  { id: 'u-suspended', email: 'eve@example.test', firstName: 'Eve', status: UserStatus.SUSPENDED, googleId: null, createdAt: new Date('2026-01-05') },
  { id: 'u-deleted', email: 'fay@example.test', firstName: 'Fay', status: UserStatus.DELETED, googleId: null, createdAt: new Date('2026-01-06') },
  { id: 'u-blank', email: '  ', firstName: 'Gus', status: UserStatus.ACTIVE, googleId: null, createdAt: new Date('2026-01-07') },
];
const PRIVATE_VALUES = USERS.flatMap((user) => [user.id, user.email]).filter((value) => String(value).trim()) as string[];

function evaluate(actual: unknown, expected: unknown): boolean {
  if (expected instanceof FindOperator) {
    if (expected.type === 'in') return (expected.value as unknown[]).includes(actual);
    throw new Error(`Unsupported operator in fake: ${expected.type}`);
  }
  return actual === expected;
}

function fakeDatabase(rows: Row[] = USERS) {
  const users = rows.map((row) => ({ ...row }));
  const where = (row: Row, clause: Row) => Object.entries(clause).every(([key, value]) => evaluate(row[key], value));
  const repository = {
    find: jest.fn(async (options: { where: Row; select: Record<string, boolean>; order: Record<string, string> }) => {
      expect(options.select).not.toHaveProperty('passwordHash');
      expect(options.select).not.toHaveProperty('resetOtpHash');
      expect(Object.keys(options.order)[0]).toBe('createdAt');
      return users
        .filter((row) => where(row, options.where))
        .sort((a, b) => (a.createdAt as Date).getTime() - (b.createdAt as Date).getTime())
        .map((row) => Object.fromEntries(Object.keys(options.select).map((key) => [key, row[key]])));
    }),
    count: jest.fn(async (options: { where: Row }) => users.filter((row) => where(row, options.where)).length),
    update: jest.fn(async () => { throw new Error('the notice script must not write to the database'); }),
    save: jest.fn(async () => { throw new Error('the notice script must not write to the database'); }),
  };
  const manager = {
    getRepository: jest.fn((entity: unknown) => {
      if (entity !== User) throw new Error('Unexpected entity');
      return repository;
    }),
    query: jest.fn(async () => { throw new Error('raw SQL is not expected'); }),
    transaction: jest.fn(async () => { throw new Error('no transaction is expected'); }),
  };
  return { manager, repository };
}

const TEMPLATE: NoticeTemplate = {
  subject: 'Please reset your TruCycle password',
  text: 'Hi {{firstName}},\nReset here: {{resetUrl}}\n',
  html: '<p>Hi {{firstName}},</p><p><a href="{{resetUrl}}">Reset your password</a></p>',
  isPlaceholder: false,
};

function memoryLedger(initial: string[] = []) {
  const ids = new Set(initial);
  const recorded: string[] = [];
  return {
    ids,
    recorded,
    ledger: {
      has: (id: string) => ids.has(id),
      record: jest.fn(async (id: string) => { ids.add(id); recorded.push(id); }),
    },
  };
}

type Outcome = { status: 'accepted' | 'unavailable' | 'rejected' | 'timeout' | 'failed' };

function run(argv: string[], options: { ledger?: ReturnType<typeof memoryLedger>; outcomes?: Outcome[] | ((to: string) => Outcome); template?: NoticeTemplate; rows?: Row[] } = {}) {
  const db = fakeDatabase(options.rows);
  const ledger = options.ledger ?? memoryLedger();
  const lines: string[] = [];
  const sleeps: number[] = [];
  const queue = Array.isArray(options.outcomes) ? [...options.outcomes] : null;
  const send = jest.fn(async (params: { to: string; subject: string; html: string; text: string; replyTo: string; idempotencyKey: string }) => {
    if (typeof options.outcomes === 'function') return options.outcomes(params.to);
    return queue?.shift() ?? { status: 'accepted' as const };
  });
  const result = runCredentialNotice(argv, {
    manager: db.manager as never,
    template: options.template ?? TEMPLATE,
    ledger: ledger.ledger,
    send,
    sleep: async (ms) => { sleeps.push(ms); },
    log: (line) => lines.push(line),
  });
  return { result, db, ledger, lines, sleeps, send, output: () => lines.join('\n') };
}

function expectNoPrivateValues(output: string) {
  for (const value of PRIVATE_VALUES) expect(output).not.toContain(value);
}

describe('Credential reset notice operator script', () => {
  it('is a dry run unless --apply comes with the exact confirmation, and rejects unknown or bad flags', () => {
    expect(parseNoticeArgs([])).toEqual({ apply: false, limit: undefined, testTo: undefined, ledgerPath: undefined });
    expect(parseNoticeArgs(['--apply', CONFIRM])).toMatchObject({ apply: true });
    expect(parseNoticeArgs(['--apply', CONFIRM, '--limit=50'])).toMatchObject({ apply: true, limit: 50 });
    expect(parseNoticeArgs(['--ledger=out/sent.txt'])).toMatchObject({ ledgerPath: 'out/sent.txt' });
    expect(parseNoticeArgs(['--test-to=me@example.test', CONFIRM])).toMatchObject({ apply: false, testTo: 'me@example.test' });
    expect(() => parseNoticeArgs(['--apply'])).toThrow(/--confirm=send-reset-notice/);
    expect(() => parseNoticeArgs(['--apply', '--confirm=yes'])).toThrow();
    expect(() => parseNoticeArgs([CONFIRM])).toThrow(/only valid with --apply or --test-to/);
    expect(() => parseNoticeArgs(['--test-to=me@example.test'])).toThrow(/--confirm=send-reset-notice/);
    expect(() => parseNoticeArgs(['--test-to=not-an-email', CONFIRM])).toThrow(/--test-to/);
    expect(() => parseNoticeArgs(['--apply', CONFIRM, '--test-to=me@example.test'])).toThrow(/not both/);
    for (const limit of ['--limit=0', '--limit=-1', '--limit=1.5', '--limit=abc', '--limit=']) {
      expect(() => parseNoticeArgs(['--apply', CONFIRM, limit])).toThrow(/--limit/);
    }
    expect(() => parseNoticeArgs(['--everyone'])).toThrow(/Unknown/);
  });

  it('dry run prints counts by sign-in type, sends nothing and writes nothing', async () => {
    const ledger = memoryLedger(['u-google']);
    const dry = run([], { ledger });
    await expect(dry.result).resolves.toMatchObject({ apply: false, sent: 0 });
    expect(dry.send).not.toHaveBeenCalled();
    expect(ledger.ledger.record).not.toHaveBeenCalled();
    expect(dry.db.repository.update).not.toHaveBeenCalled();
    expect(dry.lines).toEqual([
      'DRY RUN (nothing sent). Recipients:',
      '  Users with an email (active or pending): 4',
      '    Email sign-in (active, no Google account; must use "Forgot password"): 2',
      '    Google sign-in (active, Google account linked): 1',
      '    Pending email verification: 1',
      '  Not emailed (suspended, deleted or no email address): 3',
      '  Already sent (in the ledger): 1',
      '  Still to send: 3',
      'Template: ready.',
      `To send: add --apply ${CONFIRM}`,
    ]);
    expectNoPrivateValues(dry.output());
  });

  it('apply sends one notice to each active or pending user, in sign-up order, and records each in the ledger', async () => {
    const apply = run(['--apply', CONFIRM]);
    await expect(apply.result).resolves.toMatchObject({ apply: true, sent: 4, failed: 0 });
    expect(apply.send.mock.calls.map(([params]) => params.to)).toEqual(['ann@example.test', 'bob@example.test', 'cat@example.test', 'dan@example.test']);
    expect(apply.ledger.recorded).toEqual(['u-email', 'u-google', 'u-pending', 'u-script']);
    // Resend drops a repeat of the same key for 24 hours, so a retry or rerun cannot deliver twice.
    expect(apply.send.mock.calls.map(([params]) => params.idempotencyKey)).toEqual(['credentials-notice/u-email', 'credentials-notice/u-google', 'credentials-notice/u-pending', 'credentials-notice/u-script']);
    for (const [params] of apply.send.mock.calls) {
      expect(params.subject).toBe(TEMPLATE.subject);
      expect(params.replyTo).toBe('help@trucycle.co.uk');
      expect(params.text).toContain(RESET_URL);
      expect(params.html).toContain(`href="${RESET_URL}"`);
    }
    expect(apply.output()).toContain('Sent: 4. Failed: 0 (rejected 0, provider errors 0, timeouts 0). Still to send: 0.');
    expectNoPrivateValues(apply.output());
  });

  it('throttles: waits between sends to stay under the Resend rate limit', async () => {
    const apply = run(['--apply', CONFIRM]);
    await apply.result;
    expect(apply.sleeps).toEqual([600, 600, 600]);
  });

  it('is resumable: a second run skips everyone already in the ledger', async () => {
    const ledger = memoryLedger();
    await run(['--apply', CONFIRM, '--limit=2'], { ledger }).result;
    expect(ledger.recorded).toEqual(['u-email', 'u-google']);
    const second = run(['--apply', CONFIRM], { ledger });
    await expect(second.result).resolves.toMatchObject({ sent: 2 });
    expect(second.send.mock.calls.map(([params]) => params.to)).toEqual(['cat@example.test', 'dan@example.test']);
    const third = run(['--apply', CONFIRM], { ledger });
    await expect(third.result).resolves.toMatchObject({ sent: 0 });
    expect(third.send).not.toHaveBeenCalled();
    expect(third.output()).toContain('Nothing to send: everyone is already in the ledger.');
  });

  it('--limit caps the sends in one run and reports what is left', async () => {
    const apply = run(['--apply', CONFIRM, '--limit=3']);
    await expect(apply.result).resolves.toMatchObject({ sent: 3 });
    expect(apply.output()).toContain('Still to send: 1.');
  });

  it('retries a provider error (rate limit or 5xx) twice with backoff, but never a rejection or timeout', async () => {
    const outcomes = new Map<string, Outcome[]>([
      ['ann@example.test', [{ status: 'failed' }, { status: 'failed' }, { status: 'accepted' }]],
      ['bob@example.test', [{ status: 'rejected' }]],
      ['cat@example.test', [{ status: 'timeout' }]],
      ['dan@example.test', [{ status: 'failed' }, { status: 'failed' }, { status: 'failed' }]],
    ]);
    const apply = run(['--apply', CONFIRM], { outcomes: (to) => outcomes.get(to)!.shift()! });
    await expect(apply.result).resolves.toMatchObject({ sent: 1, failed: 3 });
    expect(apply.send).toHaveBeenCalledTimes(3 + 1 + 1 + 3);
    expect(apply.sleeps).toEqual([2000, 4000, 600, 600, 600, 2000, 4000]);
    expect(apply.ledger.recorded).toEqual(['u-email']);
    expect(apply.output()).toContain('Sent: 1. Failed: 3 (rejected 1, provider errors 1, timeouts 1). Still to send: 3.');
    expect(apply.output()).toContain('Run the same command again to retry the failures');
    expectNoPrivateValues(apply.output());
  });

  it('sends one copy per address when two accounts share an email in different case', async () => {
    const rows = [
      ...USERS,
      { id: 'u-upper', email: ' ANN@Example.test ', firstName: 'Ann', status: UserStatus.PENDING, googleId: null, createdAt: new Date('2026-02-01') },
    ];
    const dry = run([], { rows });
    await dry.result;
    expect(dry.output()).toContain('  Users with an email (active or pending): 4');
    expect(dry.output()).toContain('  Duplicate addresses skipped (same email, different case): 1');
    const apply = run(['--apply', CONFIRM], { rows });
    await expect(apply.result).resolves.toMatchObject({ sent: 4 });
    expect(apply.send.mock.calls.map(([params]) => params.to.toLowerCase())).toEqual(['ann@example.test', 'bob@example.test', 'cat@example.test', 'dan@example.test']);
  });

  it('stops after 5 failures in a row instead of working through the whole list', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ id: `u-${i}`, email: `user${i}@example.test`, firstName: null, status: UserStatus.ACTIVE, googleId: null, createdAt: new Date(2026, 0, i + 1) }));
    const apply = run(['--apply', CONFIRM], { rows, outcomes: () => ({ status: 'rejected' }) });
    await expect(apply.result).resolves.toMatchObject({ sent: 0, failed: 5, stoppedEarly: true });
    expect(apply.send).toHaveBeenCalledTimes(5);
    expect(apply.output()).toContain('Stopped after 5 failures in a row');
  });

  it('stops at once if the ledger cannot be written, so a rerun cannot double-send', async () => {
    const ledger = memoryLedger();
    ledger.ledger.record.mockRejectedValueOnce(Object.assign(new Error('EACCES ann@example.test'), { code: 'EACCES' }));
    const apply = run(['--apply', CONFIRM], { ledger });
    await expect(apply.result).rejects.toThrow(/ledger/);
    expect(apply.send).toHaveBeenCalledTimes(1);
  });

  it('refuses to send while the template is still the placeholder text', async () => {
    const apply = run(['--apply', CONFIRM], { template: { ...TEMPLATE, isPlaceholder: true } });
    await expect(apply.result).rejects.toThrow(/placeholder/);
    expect(apply.send).not.toHaveBeenCalled();
    const dry = run([], { template: { ...TEMPLATE, isPlaceholder: true } });
    await dry.result;
    expect(dry.output()).toContain('Template: PLACEHOLDER text. --apply is blocked until the approved text is in place.');
  });

  it('renders the first name (escaped in HTML, "there" when missing) and the reset link', () => {
    const named = renderNotice(TEMPLATE, { firstName: '<b>Dan</b>' });
    expect(named.text).toBe(`Hi <b>Dan</b>,\nReset here: ${RESET_URL}\n`);
    expect(named.html).toBe(`<p>Hi &lt;b&gt;Dan&lt;/b&gt;,</p><p><a href="${RESET_URL}">Reset your password</a></p>`);
    expect(renderNotice(TEMPLATE, { firstName: '  ' }).text).toMatch(/^Hi there,/);
    expect(renderNotice(TEMPLATE, { firstName: null }).html).toMatch(/^<p>Hi there,/);
    expect(renderNotice(TEMPLATE, { firstName: 'A\r\nBcc: x' }).text).toMatch(/^Hi A Bcc: x,/);
    expect(RESET_URL).toBe('https://trucycle.co.uk/reset-password');
    expect(REPLY_TO).toBe('help@trucycle.co.uk');
  });

  describe('template files', () => {
    let dir: string;
    beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'notice-')); });
    afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

    async function write(files: Record<string, string>) {
      for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(dir, name), content);
    }

    it('loads subject, plain text and HTML, and flags placeholder text', async () => {
      await write({ 'subject.txt': 'Reset your password\n', 'body.txt': 'Hi {{firstName}} {{resetUrl}}', 'body.html': '<p>{{resetUrl}}</p>' });
      await expect(loadNoticeTemplate(dir)).resolves.toEqual({ subject: 'Reset your password', text: 'Hi {{firstName}} {{resetUrl}}', html: '<p>{{resetUrl}}</p>', isPlaceholder: false });
      await write({ 'body.txt': '[PLACEHOLDER] Hi {{resetUrl}}' });
      await expect(loadNoticeTemplate(dir)).resolves.toMatchObject({ isPlaceholder: true });
    });

    it('rejects unknown placeholders, a missing reset link, an empty or multi-line subject, and missing files', async () => {
      await write({ 'subject.txt': 'Subject', 'body.txt': 'Hi {{email}} {{resetUrl}}', 'body.html': '<p>{{resetUrl}}</p>' });
      await expect(loadNoticeTemplate(dir)).rejects.toThrow(/Unknown placeholder/);
      await write({ 'body.txt': 'Hi {{firstName}}' });
      await expect(loadNoticeTemplate(dir)).rejects.toThrow(/\{\{resetUrl\}\}/);
      await write({ 'body.txt': 'Hi {{resetUrl}}', 'subject.txt': ' ' });
      await expect(loadNoticeTemplate(dir)).rejects.toThrow(/subject/);
      await write({ 'subject.txt': 'One\nTwo' });
      await expect(loadNoticeTemplate(dir)).rejects.toThrow(/subject/);
      await fs.rm(path.join(dir, 'body.html'));
      await write({ 'subject.txt': 'Subject' });
      await expect(loadNoticeTemplate(dir)).rejects.toThrow(/body.html/);
    });

    it('the committed template is the text Ade approved on 3 Dec 2026, with both links to the reset page', async () => {
      const committed = await loadNoticeTemplate(path.join(__dirname, '..', '..', 'templates', 'credentials-notice'));
      expect(committed.isPlaceholder).toBe(false);
      expect(committed.subject).toBe('Action needed: set a new TruCycle password');
      const notice = renderNotice(committed, { firstName: 'Ann' });
      const approved = [
        'Hi,',
        'We made some security improvements to TruCycle. As a precaution, we signed everyone out and removed all saved passwords.',
        'What you need to do',
        'You sign in with Google: nothing. Sign in as usual.',
        'You sign in with email and password: go to trucycle.co.uk, choose Forgot password, and set a new password. It takes about a minute.',
        'We have found no sign that anyone misused your account. We never send passwords by email, and we will never ask you for yours.',
        'Questions? Reply to this email or write to help@trucycle.co.uk.',
        'Thank you,',
        'Ade',
        'Founder, TruCycle',
      ];
      const visibleHtml = notice.html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
      const plain = notice.text.replace(/ \(https:\/\/trucycle\.co\.uk\/reset-password\)/g, '').replace(/\s+/g, ' ');
      for (const sentence of approved) {
        expect(visibleHtml).toContain(sentence);
        expect(plain).toContain(sentence);
      }
      expect(notice.html).toContain(`<a href="${RESET_URL}">trucycle.co.uk</a>`);
      expect(notice.html).toContain(`<a href="${RESET_URL}">Forgot password</a>`);
      expect(notice.html).toContain('<a href="mailto:help@trucycle.co.uk">help@trucycle.co.uk</a>');
      expect(notice.text).toContain(RESET_URL);
      expect(notice.html).not.toMatch(/\{\{|Ann/);
    });

    it('the file lock refuses a second holder until released', async () => {
      const ledgerFile = path.join(dir, 'sent.txt');
      const release = await fileLock(ledgerFile);
      await expect(fileLock(ledgerFile)).rejects.toMatchObject({ code: 'EEXIST' });
      await release();
      const again = await fileLock(ledgerFile);
      await again();
    });

    it('the file ledger keeps one id per line and survives a restart', async () => {
      const file = path.join(dir, 'sent.txt');
      const first = await fileLedger(file);
      expect(first.has('u-1')).toBe(false);
      await first.record('u-1');
      await first.record('u-2');
      const reopened = await fileLedger(file);
      expect(reopened.has('u-1') && reopened.has('u-2')).toBe(true);
      expect(await fs.readFile(file, 'utf8')).toBe('u-1\nu-2\n');
    });
  });

  describe('command line', () => {
    function cli(argv: string[], env: Record<string, string | undefined> = RESEND_ENV, options: { connectError?: Error; locked?: boolean; lockError?: Error; sendError?: Error } = {}) {
      const db = fakeDatabase();
      const lines: string[] = [];
      const errors: string[] = [];
      const close = jest.fn(async () => undefined);
      const connect = jest.fn(async () => {
        if (options.connectError) throw options.connectError;
        return { manager: db.manager as never, close };
      });
      const send = jest.fn(async () => {
        if (options.sendError) throw options.sendError;
        return { status: 'accepted' as const };
      });
      const release = jest.fn(async () => undefined);
      const lock = jest.fn(async () => {
        if (options.locked) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        if (options.lockError) throw options.lockError;
        return release;
      });
      const exitCode = runCredentialNoticeCli(argv, {
        lock,
        env,
        connect,
        loadTemplate: async () => TEMPLATE,
        openLedger: async () => memoryLedger().ledger,
        send,
        sleep: async () => undefined,
        log: (line) => lines.push(line),
        error: (line) => errors.push(line),
      });
      return { exitCode, lines, errors, connect, close, send, lock, release, output: () => [...lines, ...errors].join('\n') };
    }

    it('refuses a second --apply while another run holds the lock, and releases its own lock when done', async () => {
      const blocked = cli(['--apply', CONFIRM], RESEND_ENV, { locked: true });
      await expect(blocked.exitCode).resolves.toBe(1);
      expect(blocked.send).not.toHaveBeenCalled();
      expect(blocked.output()).toMatch(/Another run is in progress/);
      const apply = cli(['--apply', CONFIRM]);
      await expect(apply.exitCode).resolves.toBe(0);
      expect(apply.send).toHaveBeenCalledTimes(4);
      expect(apply.release).toHaveBeenCalledTimes(1);
      const dry = cli([]);
      await dry.exitCode;
      expect(dry.lock).not.toHaveBeenCalled();
    });

    it('reports a lock that cannot be created (for example a missing folder) as such, not as another run', async () => {
      const missing = cli(['--apply', CONFIRM, '--ledger=no-such-folder/sent.txt'], RESEND_ENV, { lockError: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) });
      await expect(missing.exitCode).resolves.toBe(1);
      expect(missing.send).not.toHaveBeenCalled();
      expect(missing.output()).toContain('Could not create no-such-folder/sent.txt.lock (Error, code ENOENT). Nothing was sent.');
      expect(missing.output()).not.toMatch(/Another run/);
    });

    it('reports a test send that throws as a failed send, not as "nothing was sent before sending"', async () => {
      const test = cli(['--test-to=ops@example.test', CONFIRM], RESEND_ENV, { sendError: new Error('socket hang up ops@example.test') });
      await expect(test.exitCode).resolves.toBe(1);
      expect(test.output()).toContain('Test notice: not sent (Error).');
      expect(test.output()).not.toContain('ops@example.test');
    });

    it('prints the target database and the email provider check first, then closes the connection', async () => {
      const dry = cli([]);
      await expect(dry.exitCode).resolves.toBe(0);
      expect(dry.lines.slice(0, 2)).toEqual(['Target database: trucycle_test on db.example.internal:5432', 'Email provider: Resend (ready to send).']);
      expect(dry.close).toHaveBeenCalled();
      expect(dry.output()).not.toContain('no-reply@example.test');
    });

    it('sends through Resend only: refuses to send if Brevo is configured, or Resend or MAIL_FROM is missing', async () => {
      const cases: Array<[Record<string, string | undefined>, RegExp]> = [
        [{ ...RESEND_ENV, BREVO_API_KEY: 'fixture' }, /BREVO_API_KEY is set/],
        [{ ...RESEND_ENV, RESEND_API_KEY: '' }, /RESEND_API_KEY is not set/],
        [{ ...RESEND_ENV, MAIL_FROM: undefined }, /MAIL_FROM is not set/],
      ];
      for (const [env, message] of cases) {
        const apply = cli(['--apply', CONFIRM], env);
        await expect(apply.exitCode).resolves.toBe(1);
        expect(apply.send).not.toHaveBeenCalled();
        expect(apply.output()).toMatch(message);
        const dry = cli([], env);
        await expect(dry.exitCode).resolves.toBe(0);
        expect(dry.output()).toMatch(message);
      }
    });

    it('refuses to run when DB_HOST is not set, instead of defaulting to localhost', async () => {
      const dry = cli([], { ...RESEND_ENV, DB_HOST: ' ' });
      await expect(dry.exitCode).resolves.toBe(1);
      expect(dry.connect).not.toHaveBeenCalled();
    });

    it('never prints a driver error message, which can carry row values', async () => {
      const failure = Object.assign(new Error('connection refused for ann@example.test'), { code: 'ECONNREFUSED' });
      const dry = cli([], RESEND_ENV, { connectError: failure });
      await expect(dry.exitCode).resolves.toBe(1);
      expect(dry.output()).toContain('ECONNREFUSED');
      expectNoPrivateValues(dry.output());
    });

    it('--test-to sends one notice to the given address without touching the database or printing the address', async () => {
      const test = cli(['--test-to=ops@example.test', CONFIRM], { ...RESEND_ENV, DB_HOST: undefined });
      await expect(test.exitCode).resolves.toBe(0);
      expect(test.connect).not.toHaveBeenCalled();
      expect(test.send).toHaveBeenCalledTimes(1);
      expect(test.send).toHaveBeenCalledWith(expect.objectContaining({ to: 'ops@example.test', subject: TEMPLATE.subject }));
      expect(test.output()).toContain('Test notice: accepted by the provider.');
      expect(test.output()).not.toContain('ops@example.test');
    });

    it('rejects bad flags before connecting', async () => {
      const bad = cli(['--apply']);
      await expect(bad.exitCode).resolves.toBe(1);
      expect(bad.connect).not.toHaveBeenCalled();
    });
  });
});
