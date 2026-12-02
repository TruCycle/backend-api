'use strict';

/* eslint-disable @typescript-eslint/no-require-imports -- plain Node test, run with node --test. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { checkWorkflows, findUnpinnedActions } = require('./check-pinned-actions.cjs');

const sha = '11d5960a326750d5838078e36cf38b85af677262';

function unpinned(text) {
  return findUnpinnedActions(text).unpinned.map((entry) => entry.reference);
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

test('ignores commented-out uses lines', () => {
  assert.deepEqual(findUnpinnedActions('      # - uses: actions/checkout@v4').entries, []);
});

test('fails instead of passing vacuously when there is nothing to check', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-actions-'));
  try {
    assert.equal(checkWorkflows(empty).problems.length, 1);
    fs.writeFileSync(path.join(empty, 'x.yml'), 'name: x\n');
    assert.match(checkWorkflows(empty).problems.join('\n'), /No `uses:` entries/);
    assert.equal(checkWorkflows(path.join(empty, 'missing')).problems.length, 1);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('every action in this repository workflows is pinned to a commit SHA', () => {
  const { files, usesCount, problems } = checkWorkflows();
  assert.ok(files.length > 0);
  assert.ok(usesCount > 0);
  assert.deepEqual(problems, []);
});
