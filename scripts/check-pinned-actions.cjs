'use strict';

/* eslint-disable @typescript-eslint/no-require-imports -- plain Node script, no build step. */

// Fails when any `uses:` in .github/workflows is not pinned to a full commit SHA.
// Tags such as @v4 can be moved by the action's owner; a 40-hex SHA cannot.
const fs = require('node:fs');
const path = require('node:path');

const workflowsDirectory = path.resolve(__dirname, '..', '.github', 'workflows');
const usesLine = /^\s*(?:-\s+)?uses\s*:\s*(.*)$/;
const pinnedReference = /^[^@\s]+@[0-9a-f]{40}$/;

function referenceFrom(rawValue) {
  let value = rawValue.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);
    return end === -1 ? value : value.slice(1, end);
  }
  // An unquoted YAML comment starts at whitespace followed by '#'.
  const comment = value.search(/\s#/);
  if (comment !== -1) value = value.slice(0, comment);
  return value.trim();
}

function findUnpinnedActions(text) {
  const entries = [];
  const unpinned = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const match = usesLine.exec(line);
    if (!match) return;
    const reference = referenceFrom(match[1]);
    entries.push(reference);
    // Local actions live in this repository, so they are pinned by our own commit.
    if (reference.startsWith('./')) return;
    if (!pinnedReference.test(reference)) unpinned.push({ line: index + 1, reference });
  });
  return { entries, unpinned };
}

function checkWorkflows(directory = workflowsDirectory) {
  const files = fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => /\.ya?ml$/.test(name))
    : [];
  const problems = [];
  let usesCount = 0;
  if (!files.length) problems.push(`No workflow files found in ${directory}`);
  for (const name of files.sort()) {
    const result = findUnpinnedActions(fs.readFileSync(path.join(directory, name), 'utf8'));
    usesCount += result.entries.length;
    for (const { line, reference } of result.unpinned) {
      problems.push(`${name}:${line} uses "${reference}", which is not pinned to a 40-character commit SHA`);
    }
  }
  if (files.length && usesCount === 0) problems.push('No `uses:` entries found; nothing was checked');
  return { files, usesCount, problems };
}

module.exports = { findUnpinnedActions, checkWorkflows };

if (require.main === module) {
  const { files, usesCount, problems } = checkWorkflows();
  if (problems.length) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log(`All ${usesCount} action references in ${files.length} workflow file(s) are pinned to commit SHAs.`);
}
