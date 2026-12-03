'use strict';

/* eslint-disable @typescript-eslint/no-require-imports -- plain Node test, run with node --test. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { checkRepository, findUnpinnedActions } = require('./check-pinned-actions.cjs');

const sha = '11d5960a326750d5838078e36cf38b85af677262';
const digest = 'a'.repeat(64);

function unpinned(text) {
  return findUnpinnedActions(text).unpinned.map((entry) => entry.reference);
}

function withRepository(files, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-actions-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), content);
    }
    return run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('accepts actions pinned to a full commit SHA, with or without a version comment', () => {
  const text = [
    `      - uses: actions/checkout@${sha} # v4.4.0`,
    `      - uses: actions/setup-node@${sha}`,
    `      - uses: "actions/cache@${sha}" # v4`,
    `    uses: org/repo/.github/workflows/reuse.yml@${sha}`,
    '      - uses: ./.github/actions/local',
  ].join('\n');
  assert.deepEqual(unpinned(text), []);
  assert.equal(findUnpinnedActions(text).entries.length, 5);
});

test('rejects tags, branches, short or long hex refs and SHAs only in comments', () => {
  const references = [
    'actions/checkout@v4',
    'actions/checkout@main',
    'actions/checkout@11d5960',
    `actions/checkout@${sha.slice(0, 39)}`,
    `actions/checkout@${sha}a`,
    `actions/checkout@${sha.toUpperCase()}`,
    'actions/checkout',
  ];
  for (const reference of references) {
    assert.deepEqual(unpinned(`      - uses: ${reference}`), [reference], reference);
    assert.deepEqual(unpinned(`      - uses: '${reference}'`), [reference], `quoted ${reference}`);
  }
  assert.deepEqual(unpinned(`      - uses: actions/checkout@v4 # ${sha}`), ['actions/checkout@v4']);
  assert.deepEqual(unpinned('    uses: org/repo/.github/workflows/reuse.yml@main'), [
    'org/repo/.github/workflows/reuse.yml@main',
  ]);
});

test('finds uses in flow mappings and under quoted keys', () => {
  for (const line of [
    '      - { uses: actions/checkout@v4 }',
    '      - {uses: actions/checkout@v4}',
    "      - { name: Check out, uses: 'actions/checkout@v4', with: { fetch-depth: 1 } }",
    '      - "uses": actions/checkout@v4',
    "      - 'uses': actions/checkout@v4",
    "    'uses' : actions/checkout@v4",
    '      - { "uses": actions/checkout@v4 }',
  ]) {
    assert.deepEqual(unpinned(line), ['actions/checkout@v4'], line);
  }
  for (const line of [
    `      - { uses: actions/checkout@${sha} }`,
    `      - { name: Check out, uses: "actions/checkout@${sha}" }`,
    `      - "uses": actions/checkout@${sha} # v4.4.0`,
    `      - 'uses': actions/checkout@${sha}`,
  ]) {
    assert.deepEqual(unpinned(line), [], line);
    assert.equal(findUnpinnedActions(line).entries.length, 1, line);
  }
});

test('accepts Docker references only when pinned to a sha256 digest', () => {
  assert.deepEqual(unpinned(`      - uses: docker://alpine@sha256:${digest}`), []);
  assert.deepEqual(unpinned(`      - uses: docker://ghcr.io/org/image@sha256:${digest} # 3.20`), []);
  for (const reference of [
    'docker://alpine:3.20',
    'docker://alpine',
    `docker://alpine:3.20@sha256:${digest.slice(1)}`,
    `docker://alpine@sha256:${digest.toUpperCase()}`,
    `docker://alpine@sha256:${digest}0`,
    `docker://alpine@${sha}`,
    `docker://alpine@sha512:${digest}`,
  ]) {
    assert.deepEqual(unpinned(`      - uses: ${reference}`), [reference], reference);
  }
});

test('ignores commented-out uses lines', () => {
  assert.deepEqual(findUnpinnedActions('      # - uses: actions/checkout@v4').entries, []);
  assert.deepEqual(findUnpinnedActions('      # - { uses: actions/checkout@v4 }').entries, []);
  assert.deepEqual(findUnpinnedActions('    # "uses": actions/checkout@v4').entries, []);
});

test('scans composite actions under .github/actions at any depth', () => {
  const workflow = `jobs:\n  a:\n    steps:\n      - uses: actions/checkout@${sha}\n`;
  withRepository(
    {
      '.github/workflows/ci.yml': workflow,
      '.github/actions/setup/action.yml': 'runs:\n  steps:\n    - uses: actions/cache@v4\n',
      '.github/actions/group/nested/action.yaml': `runs:\n  steps:\n    - { uses: actions/setup-node@v4 }\n    - uses: actions/cache@${sha}\n`,
      '.github/actions/setup/README.yml': 'uses: ignored/not-an-action@v1\n',
    },
    (root) => {
      const { problems, files } = checkRepository(root);
      assert.equal(files.length, 3);
      assert.equal(problems.length, 2, problems.join('\n'));
      assert.match(problems.join('\n'), /\.github\/actions\/setup\/action\.yml:3 uses "actions\/cache@v4"/);
      assert.match(
        problems.join('\n'),
        /\.github\/actions\/group\/nested\/action\.yaml:3 uses "actions\/setup-node@v4"/,
      );
    },
  );
  withRepository({ '.github/workflows/ci.yml': workflow }, (root) => {
    assert.deepEqual(checkRepository(root).problems, []);
  });
});

test('fails instead of passing vacuously when there is nothing to check', () => {
  withRepository({}, (root) => {
    assert.match(checkRepository(root).problems.join('\n'), /No workflow files/);
  });
  withRepository({ '.github/workflows/x.yml': 'name: x\n' }, (root) => {
    assert.match(checkRepository(root).problems.join('\n'), /No `uses:` entries/);
  });
  // Composite actions alone do not satisfy the workflow guard.
  withRepository(
    { '.github/actions/a/action.yml': `runs:\n  steps:\n    - uses: actions/cache@${sha}\n` },
    (root) => {
      assert.match(checkRepository(root).problems.join('\n'), /No workflow files/);
    },
  );
});

test('every action in this repository workflows is pinned to a commit SHA', () => {
  const { files, usesCount, problems } = checkRepository();
  assert.ok(files.length > 0);
  assert.ok(usesCount > 0);
  assert.deepEqual(problems, []);
});
