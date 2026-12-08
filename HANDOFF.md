# HANDOFF.md — TruCycle backend-api

The shift log for this repo. Any agent (Claude, Codex, Cursor, Gemini or other) reads the top entry before it starts and adds an entry when it stops.

## Rules

- Newest entry at the top.
- Keep the last five entries. Older entries are in the Linear comments and the Notion work log.
- Facts only. No secrets. No copy of the backlog: give the Linear id.
- Write your entry on your own branch. Integration (silo 0) resolves conflicts at merge.

## Entry template

    ## YYYY-MM-DD HH:MM (UK) — <agent and tool> — silo <letter>
    **Linear:** DEP-xxx
    **Done:** 1 to 5 bullets, each with its evidence (PR, commit, test result).
    **State:** main at <sha>; production <healthy or not>; flags <changes>.
    **Open PRs:** BE#/FE# number, state, what it waits for.
    **Blockers:** what stops the work, and who can remove it.
    **Next 3 actions:** in order.
    **Waiting on the owner:** decisions or steps only the owner can do.

---

## 2026-12-08 16:45 (UK) — Claude (integration, owner's browser) — silo 0 and A

**Linear:** DEP-304 (Release 3), DEP-301 (rate limits), DEP-290 (tracker)

**Done:**
- Release 3 is live on production with its flags on. Full log: two comments on DEP-304 of 8 Dec.
- Migrations 037, 038 and 039 applied by the owner. The ledger is at 39. The next free number is 040.
- Merged to `main`: BE#18 and BE#25 (with BE#34 and BE#38); FE#30 (with FE#52, FE#57, FE#58). FE#53, FE#54 and FE#55 were merged earlier.
- Smoke test passed: `/health/ready` ready; handoff routes need sign-in; the limiter counts sign-in attempts; the web app loads with no console errors.

**State:** `main` at `7bb68c5` (merge of BE#25). Production is healthy. Flags on: `HANDOFF_V2_ENABLED`, `REQUEST_RATE_LIMITS` (backend); `VITE_HANDOFF_V2` (frontend).

**Open PRs (last checked 7 Dec; confirm on GitHub):** BE#19 (QA cleanup route) and BE#12, both waiting for a decision.

**Blockers:** none for the redesign. End-to-end handoff on production needs two real accounts (silo Q).

**Next 3 actions:**
1. Silo G: cut `release/redesign` from frontend `main`; start slice 1 (tokens, font, logo, icons, guard tools).
2. Silo Q: end-to-end handoff on production (QR path and typed-code path); retest TC-013, TC-023, TC-024.
3. Silo A after-release tasks: alert destination, expiry sweep schedule, regenerate stored QR images, point staging at `main`.

**Waiting on the owner:**
- Open the frontend footer-strip PR (branch `silo-f/strip-pr-footer`).
- Watch refused sign-ins (429) and account lockouts for 48 hours.
- Sign-off for each redesign slice from its screenshots.

**Rollback for Release 3:** unset the three flags. The code and the tables can stay.
