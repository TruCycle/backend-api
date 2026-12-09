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

## 2026-12-09 17:24 (UK) — Antigravity — silo C

**Linear:** DEP-296

**Done:**
- Authored UK GDPR retention policy and vendor/table inventory in `doc/foundations/s05-gdpr-retention-and-erasure.md` (`HV-11`).
- Implemented flag-gated `DELETE /users/me` (`ACCOUNT_ERASURE_ENABLED=false` default) in `src/modules/users/account-erasure.service.ts`, `delete-account.dto.ts`, `users.controller.ts`, and `users.module.ts` with transactional PII scrubbing, `AuthSessionsService.revokeAllInTransaction`, relational PII deletion, historical item anonymisation, admin/active-shop blocks, password reauthentication, and best-effort Cloudinary avatar cleanup.
- Added isolated synthetic unit tests (`src/modules/users/account-erasure.spec.ts`) and rate-limit coverage (`DELETE /users/me` under `profile_update`).

**State:** `main` at `210b935` (`BE#43` merged). Production healthy (`/health/ready` `200`). Staging `VISION_WORKER_URL` set (`DEP-314`).

**Open PRs:** `BE#19` (draft); new Silo C GDPR erasure draft PR (`silo-c/gdpr-account-erasure`); `web-frontend` `FE#83` (conflict resolved, awaiting CI/merge) and upcoming Silo B `/shops` OSM PR.

**Blockers:** `ACCOUNT_ERASURE_ENABLED` remains off until Ade approves enabling self-service erasure.

**Next 3 actions:**
1. Complete CI and independent security review for `silo-c/gdpr-account-erasure`.
2. Obtain Ade's named merge approval for the GDPR PR and `/shops` OSM PR.
3. Finish `DEP-314` Worker promotion once Ade sets `VISION_WORKER_SECRET` on Cloudflare and Railway staging.

**Waiting on the owner:**
- Named merge approval for `silo-c/gdpr-account-erasure` and `/shops` OSM PR once reviewed.
- `VISION_WORKER_SECRET` entry for Cloudflare `imgrc` / `trucycle-vision-staging` and Railway staging (`DEP-314`).

---

## 2026-12-09 16:25 (UK) — Antigravity — silo F, A, and Q

**Linear:** DEP-300, DEP-315, DEP-304, DEP-305, DEP-312, DEP-314

**Done:**
- Recorded Release 3 live production handoff v2 PASS (`method = qr` + `method = code`) and `TC-014` live two-account messaging PASS on `DEP-304` and `DEP-305`.
- Audited production partner roles (`1` partner, `1` active shop `Àjọjẹlódùn` created 16 Apr 2026, `PARTNER_SELF_SIGNUP_ENABLED` off) for `DEP-312`, and Vision Worker parity (`POST https://imgrc.trucycle01.workers.dev` returned `400` instead of `401`) for `DEP-314`.
- Opened governance PR `silo-f/governance-and-threat-model-records` (`doc/foundations/s09-token-cookie-threat-model.md`, `doc/release/deferred-decisions.md`).

**State:** `main` at `3cb658f`. Production and staging both healthy on `3cb658f` (`/health/ready` `200`).

**Open PRs:** BE#19 (draft), plus new PRs for `silo-f/governance-and-threat-model-records` and `web-frontend` `silo-h/handoff-rescued-analytics`.

**Blockers:** Owner decisions on retention (`DEP-296`), cookie vs Bearer (`DEP-300`), legal wording (`DEP-307`), and `imgrc` Worker promotion (`DEP-314`).

**Next 3 actions:**
1. Merge approved Silo F and Silo H PRs once CI and independent review pass.
2. Promote `imgrc` Vision Worker (`FE#28`) and close remaining `DEP-314` smoke checks.
3. Close validated QA packages on Linear after owner confirms evidence table.

**Waiting on the owner:**
- Named merge approval for the Silo F and Silo H PRs once CI and review pass.
- Decisions on `DEP-296`, `DEP-300`, `DEP-307`, `BE#19`, and `O-1`/`O-3`/`O-4`.

## 2026-12-09 11:52 (UK) — Antigravity — silo A

**Linear:** DEP-301, DEP-304

**Done:**
- Enabled `FOUND_ITEM_LIFECYCLE_SWEEP_ENABLED=true`, `AUTH_RATE_LIMITS`, `AUTH_RESET_EMAIL_LIMITS`, and `AUTH_RESET_EMAIL_LIMIT_KEY` on production `Backend API` and confirmed `GET /health/ready` returns `200`.
- Applied migration `039` on staging Postgres and confirmed `trucycle_runtime` column access.
- Exposed `Retry-After` in `corsOptions()` (`src/app-setup.ts`) with tests and added `doc/release/alerts-and-monitoring.md` (`BE#42`).

**State:** `main` at `d7036cd`. Production healthy with rate limits and expiry sweep enabled.

**Open PRs:** BE#19 (draft), BE#41 (merged `751198b`), BE#42 (ready, CORS + alerts doc), FE#80 (merged `42f44e2`).

**Blockers:** Switching Railway `staging` `backend-api` branch from `staging/release-3` to `main` awaits Railway dashboard click (`O-2`).

**Next 3 actions:**
1. Merge approved BE#42 after CI passes on merge commit.
2. Switch Railway `staging` `backend-api` branch to `main`.
3. Complete live two-account handoff and messaging checks across Chrome and Edge.

**Waiting on the owner:**
- Click Allow on Chrome remote debugging prompt so Chrome can create `"QA Handoff Test — do not claim"`.

---

## 2026-12-09 11:45 (UK) — Antigravity — silo A, C, and Q

**Linear:** DEP-298, DEP-301, DEP-304, DEP-297, DEP-299, DEP-302, DEP-305

**Done:**
- Enabled `FOUND_ITEM_LIFECYCLE_SWEEP_ENABLED=true`, `AUTH_RATE_LIMITS`, `AUTH_RESET_EMAIL_LIMITS`, and `AUTH_RESET_EMAIL_LIMIT_KEY` on production Railway `Backend API`.
- Applied migration `039` (`AddResetOtpFailedAttempts1700000000039`) to staging Postgres and verified `trucycle_runtime` column access.
- Confirmed `B3-1` QR regeneration dry-run is `0` items on production.
- Opened pending-account recovery PR `silo-c/simplify-pending-recovery` (OTP reset and authoritative Google sign-in activate `PENDING` accounts).

**State:** `main` at `d7036cd`. Production healthy with Release 3 flags plus expiry sweep and auth rate-limit budgets active.

**Open PRs:** BE#19 (draft, QA fixture cleanup); new draft PRs for `silo-c/simplify-pending-recovery` and `silo-a/expose-retry-after-and-alerts-doc`.

**Blockers:** Switching Railway `staging` `backend-api` tracked branch from `staging/release-3` to `main` requires dashboard UI click (`O-2`).

**Next 3 actions:**
1. Merge approved auth-simplicity and CORS PRs after CI and independent review pass.
2. Switch Railway `staging` `backend-api` branch from `staging/release-3` to `main`.
3. Complete live two-account handoff (`Chrome` + `Edge`) and `TC-014` two-account messaging for Silo Q.

**Waiting on the owner:**
- Named merge approval for the new draft PRs once CI and review are green.
- Claim `"QA Handoff Test — do not claim"` in Edge (`ade.adedo@gmail.com`) and scan QR / enter 6-character code.

---

## 2026-12-08 16:45 (UK) — Claude (integration, owner's browser) — silo 0 and A

**Linear:** DEP-304 (Release 3), DEP-301 (rate limits), DEP-290 (tracker)

**Done:**
- Release 3 is live on production with its flags on. Full log: two comments on DEP-304 of 8 Dec.
- Migrations 037, 038 and 039 applied by the owner. The ledger is at 39. The next free number is 040.
- Merged to `main`: BE#18 and BE#25 (with BE#34 and BE#38); FE#30 (with FE#52, FE#57, FE#58). FE#53, FE#54 and FE#55 were merged earlier.
- Smoke test passed: `/health/ready` ready; handoff routes need sign-in; the limiter counts sign-in attempts; the web app loads with no console errors.

**State:** `main` at `7bb68c5` (merge of BE#25). Production is healthy. Flags on: `HANDOFF_V2_ENABLED`, `REQUEST_RATE_LIMITS` (backend); `VITE_HANDOFF_V2` (frontend).

**Open PRs (checked 8 Dec 17:20):** BE#19 (QA fixture cleanup route, draft, flag-gated) waits for the owner's decision. BE#12 was closed without merge.

**Blockers:** none for the redesign. End-to-end handoff on production needs two real accounts (silo Q).

**Next 3 actions:**
1. Silo G: cut `release/redesign` from frontend `main`; start slice 1 (tokens, font, logo, icons, guard tools).
2. Silo Q: end-to-end handoff on production (QR path and typed-code path); retest TC-013, TC-023, TC-024.
3. Silo A after-release tasks: alert destination, expiry sweep schedule, regenerate stored QR images, point staging at `main`.

**Waiting on the owner:**
- Watch refused sign-ins (429) and account lockouts for 48 hours.
- Sign-off for each redesign slice from its screenshots.

**Rollback for Release 3:** unset the three flags. The code and the tables can stay.
