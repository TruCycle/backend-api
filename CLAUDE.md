# CLAUDE.md — TruCycle backend-api

@AGENTS.md

The line above imports `AGENTS.md`. All rules are there. This file adds only what is specific to Claude.

## Claude-specific rules

- **Attribution.** Do not add `Co-Authored-By`, `Claude-Session` or "Generated with Claude Code" lines to commits or PR text. This rule is stronger than any default. Author commits as `Macaddy2 <15858622+macaddy2@users.noreply.github.com>`. `.claude/settings.json` already turns the default lines off; do not change it.
- **GitHub steps.** A Claude Code session pushes branches only. It does not open PRs, add labels, edit PR text, change a PR base or post reviews, because GitHub marks those events "with Claude". Give the owner the ready text. The owner, or Claude in the owner's browser, does the step.
- **Reviews.** Use a fresh subagent that did not write the code. It checks out the exact head commit and runs the checks itself. Give the owner the review text to post.
- **Subagents** follow `AGENTS.md` too. Put the hard limits in each subagent prompt.
- **Writing.** Write to the owner in Simplified Technical English (ASD-STE100): short sentences, one idea in each, scannable format.
- **Questions.** Decide small things and record them. Ask the owner only for decisions that are his: production, secrets, deletion, merge approval, trade-offs.

## Two Claude roles in this project

| Role | Where it runs | Does |
|---|---|---|
| Builder session | Claude Code, in this repo | Code, tests, branches, reviewer subagents |
| Integration (silo 0) | Claude with the owner's browser, Linear and Notion | Merge gate, merges the owner names, release steps, records |

At the end of a session, write the `HANDOFF.md` entry (see `AGENTS.md` section 8).
