'use strict';

/* eslint-disable @typescript-eslint/no-require-imports -- plain Node script, no build step. */

// Fails when any `uses:` in .github/workflows or .github/actions/**/action.y(a)ml is
// not pinned to a full commit SHA (or, for docker:// images, to a sha256 digest).
// Tags such as @v4 can be moved by the action's owner; a SHA or digest cannot.
const fs = require('node:fs');
const path = require('node:path');

const repositoryRoot = path.resolve(__dirname, '..');
// A `uses` key, optionally quoted, at the start of a block line (after an optional
// "- ") or inside a flow mapping (after "{" or ","). No YAML parser is a dependency,
// so this stays line based and errs towards reporting.
const usesKey = /(?:^\s*(?:-\s+)?|[{,]\s*)(["']?)uses\1\s*:\s*/g;
const pinnedAction = /^(?!docker:\/\/)[^@\s]+@[0-9a-f]{40}$/;
const pinnedDocker = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;

function referenceFrom(rawValue) {
  const value = rawValue.trimStart();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);
    return end === -1 ? value : value.slice(1, end);
  }
  // Unquoted: a reference has no spaces, and "," or "}" ends a flow-mapping value.
  return /^[^\s,}]*/.exec(value)[0];
}

function isPinned(reference) {
  // Local actions live in this repository, so they are pinned by our own commit.
  if (reference.startsWith('./')) return true;
  return pinnedAction.test(reference) || pinnedDocker.test(reference);
}

function findUnpinnedActions(text) {
  const entries = [];
  const unpinned = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*#/.test(line)) return;
    for (const match of line.matchAll(usesKey)) {
      const reference = referenceFrom(line.slice(match.index + match[0].length));
      entries.push(reference);
      if (!isPinned(reference)) unpinned.push({ line: index + 1, reference });
    }
  });
  return { entries, unpinned };
}

function listFiles(directory, accept) {
  if (!fs.existsSync(directory)) return [];
  const found = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...listFiles(fullPath, accept));
    else if (accept(entry.name)) found.push(fullPath);
  }
  return found;
}

function checkRepository(root = repositoryRoot) {
  const workflowsDirectory = path.join(root, '.github', 'workflows');
  const workflows = fs.existsSync(workflowsDirectory)
    ? fs
        .readdirSync(workflowsDirectory)
        .filter((name) => /\.ya?ml$/.test(name))
        .map((name) => path.join(workflowsDirectory, name))
    : [];
  const actions = listFiles(path.join(root, '.github', 'actions'), (name) =>
    /^action\.ya?ml$/.test(name),
  );
  const files = [...workflows, ...actions]
    .map((file) => path.relative(root, file).split(path.sep).join('/'))
    .sort();
  const problems = [];
  let usesCount = 0;
  if (!workflows.length) problems.push(`No workflow files found in ${workflowsDirectory}`);
  for (const name of files) {
    const result = findUnpinnedActions(fs.readFileSync(path.join(root, name), 'utf8'));
    usesCount += result.entries.length;
    for (const { line, reference } of result.unpinned) {
      problems.push(
        `${name}:${line} uses "${reference}", which is not pinned to a 40-character commit SHA (or a docker sha256 digest)`,
      );
    }
  }
  if (workflows.length && usesCount === 0) {
    problems.push('No `uses:` entries found; nothing was checked');
  }
  return { files, usesCount, problems };
}

module.exports = { findUnpinnedActions, checkRepository };

if (require.main === module) {
  const { files, usesCount, problems } = checkRepository();
  if (problems.length) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log(`All ${usesCount} action references in ${files.length} file(s) are pinned.`);
}
