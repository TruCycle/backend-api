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

## 2026-12-10 11:47 (UK) — Antigravity — silo A

**Linear:** DEP-340 (L1 BE PR 2)

**Done:**
- Merged approved `BE#46` (DEP-340 PR 1) to `main` (`7d68549`, `main` CI run `48538373111` passed, `/health/ready` `200`) and `CD#2` to `council-dashboard` `main` (`f3f8dd5`, `main` CI `48538361982` passed).
- Created additive migration `1700000000040-CreateReportingOutbox.ts` (`reporting_in.council_event_outbox` with zero PII columns, Contract v1 check constraints, schema/table `REVOKE ALL`, RLS enabled, and fail-closed `down()`) and registered it in `src/database/migration-registry.ts`.
- Added default-off flag `COUNCIL_REPORTING_OUTBOX_ENABLED` (`src/modules/reporting/reporting-config.ts`), gated migration `040` in `src/modules/health/readiness.ts` so `/health/ready` stays green until the flag is enabled, and wired transactional outbox writes (`src/modules/reporting/reporting-outbox.ts`) into `ItemsService.createItem`, `ItemsService.deleteItem`, `ClaimsService.approveClaim`, `ClaimsService.applyCompletion`, and `FoundItemsService.create` (`isFlyTipped`).
- Added offline unit tests in `src/modules/reporting/reporting-outbox.spec.ts`, updated `migration-release.spec.ts` (length 40 + schema privacy boundary) and `readiness.spec.ts`, and registered `reporting-outbox.spec.ts` in `scripts/check-unit-tests.cjs`.

**State:** `main` at `7d68549`. Production healthy (`GET /health/ready` `200`). Branch `silo-a/l1-reporting-outbox` pushed (`node_modules` kept absent on local PC).

**Open PRs:** `BE#19` (draft), `BE#45` (open), new draft PR on `silo-a/l1-reporting-outbox` (`DEP-340` BE PR 2).

**Blockers:** `COUNCIL_REPORTING_OUTBOX_ENABLED` remains off and migration `040` must be applied by Ade per `doc/release/merge-runbook.md` before enabling the flag.

**Next 3 actions:**
1. Verify GitHub Actions CI and fresh independent security/migration review pass on `DEP-340` BE PR 2.
2. Obtain Ade's named merge approval for `DEP-340` BE PR 2 (`reporting_in` outbox + migration `040`) and apply migration `040` via owner runbook.
3. Proceed to `DEP-341` (L2 zone assignment & backfill).

**Waiting on the owner:**
- Named merge approval for `DEP-340` BE PR 2 once CI and independent review pass, plus owner migration `040` application (`doc/release/merge-runbook.md`).

---

## 2026-12-10 10:58 (UK) — Antigravity — silo A

**Linear:** DEP-340 (L1 BE PR 1)

**Done:**
- Wrapped `ItemsService.createItem`, `ItemsService.deleteItem`, and `ClaimsService.approveClaim` in database transactions (`manager.transaction`) with Postgres-safe base-table `pessimistic_write` row locks and concurrent double-approval checks, keeping external geocoding, QR upload, CO2 estimation, and notifications outside transaction boundaries.
- Added isolated offline unit tests in `src/modules/items/items-transactional-writes.spec.ts` and `src/modules/claims/claims-approve-transaction.spec.ts`, registered both in `scripts/check-unit-tests.cjs`, and updated `src/modules/items/items-donor-privacy.spec.ts` transaction mock.

**State:** `main` at `65781b0`. Branch `silo-a/l1-transactional-writes` pushed; CI running on draft PR (`node_modules` kept absent on local PC).

**Open PRs:** `BE#19` (draft), `BE#45` (open), new draft PR for `silo-a/l1-transactional-writes` (`DEP-340`).

**Blockers:** None for BE PR 1. BE PR 2 (`reporting_in` outbox, flag off) needs migration `040` and contract confirmation (`DEP-340`, `DEP-341`).

**Next 3 actions:**
1. Verify GitHub Actions CI and independent review pass on `silo-a/l1-transactional-writes`.
2. Obtain Ade's named merge approval for the `DEP-340` BE PR 1 and `CD#2`.
3. Proceed to `DEP-340` BE PR 2 (additive migration `040` for `reporting_in` outbox behind a default-off flag) after BE PR 1 merges.

**Waiting on the owner:**
- Named merge approval for `DEP-340` BE PR 1 (and `CD#2` in `council-dashboard`) once CI and review pass.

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
