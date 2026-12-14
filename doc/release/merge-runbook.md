# Merge runbook: backend #11 + frontend #25

This prepares the coordinated release. **Nothing in this file has been executed.** Every step is waiting for the owner's go-ahead.

| | Backend | Frontend |
|---|---|---|
| PR | [TruCycle/backend-api#11](https://github.com/TruCycle/backend-api/pull/11) | [TruCycle/web-frontend#25](https://github.com/TruCycle/web-frontend/pull/25) |
| Pinned head (code) | `991bf81` | `10896fe` |
| Base | `main` @ `5bc53a8` | `main` @ `0c31f71` |
| CI | ✅ green | ✅ green |
| Conflicts | none | none |

**Not in this release:** [web-frontend#18](https://github.com/TruCycle/web-frontend/pull/18), the colour palette change. It is excluded by the owner's no-redesign rule, and the recommendation is to close it.

If either PR gains a commit that changes anything outside `doc/`, the pinned heads above are void, and the alignment gate (step 0.1) runs again. To confirm a later head is still covered, run `git diff --stat <pinned> HEAD -- . ':!doc'`; it must print nothing.

---

## Production settings read from Railway (1 Dec 2026)

Nothing has been merged or migrated yet.

| Setting | Live value | Action before or in the window |
|---|---|---|
| `TYPEORM_SYNC` | `false` (live since 26 Nov, health OK) | ✅ Done. |
| `JWT_SECRET` | 37 bytes | ✅ OK (≥ 32). |
| `JWT_EXPIRES_IN` | `30d` live; `15m` **staged, not deployed** | **Keep it staged until the window.** If 15m goes live early with the current code, users who did not tick "remember me" are signed out about every 15 minutes. |
| `JWT_REFRESH_EXPIRES_IN` | `90d` | ✅ OK. |
| `FRONTEND_BASE_URL` | unset live; `https://trucycle.co.uk` staged | Deploy it with #11. It is harmless before then (current code reads `APP_BASE_URL`). |
| `DB_USER` | `postgres.<project-ref>` (the `postgres` role through the Supabase pooler) | ✅ Migrations run as `postgres`. Use a **session-mode** connection; see §2. |
| `AUTH_*`, `MESSAGE_ATTACHMENTS_ENABLED`, `FOUND_ITEM_LIFECYCLE_SWEEP_ENABLED` | not set | ✅ OK. |
| Backend Node | 18.20.8, Railpack auto-detected with no override and no Node variable. The 18 comes from `main`'s `engines: ">=18"`. | **No override needed.** At #11, `engines` is `>=22.12.0 <25` and `.node-version` is `24.18.0`, and nothing else in the repo pins Node (no `.nvmrc`, `.tool-versions`, mise, Nixpacks or Railpack config, Dockerfile or Volta). **Verify in the #11 build log:** Node 24.x, or at least 22.12, plus npm 11.16.0 from `packageManager`. If it shows anything below 22.12, stop: the previous deployment keeps serving. Then set the Node version manually and redeploy. |
| Frontend Node | 24.18.0 | ✅ OK. |
| `VITE_ENABLE_PHOTO_CUTOUT`, `VITE_MESSAGE_ATTACHMENTS_ENABLED` | not set | ✅ OK. |
| `VITE_ENABLE_SMART_SPOT` | **`true`** | **Keep it on.** Add `VISION_WORKER_URL` and `VISION_WORKER_SECRET` to the backend (below). |
| Backend `VISION_WORKER_URL` / `VISION_WORKER_SECRET` | not reported | **Add both, staged.** The URL is the same Worker URL as the frontend's current `VITE_VISION_WORKER_URL`: https, with no query string. The secret is a new random 64-hex value. The production Worker is called today with no secret, so it ignores the header. |
| Branch protection | on, `checks` required, 0 approvals | ✅ Done. |
| Backups | Supabase daily backups are current: latest 1 Dec 02:09 UTC, daily back to 24 Nov | ✅ OK. A **fresh `pg_dump` is still required** immediately before migrating (§2). |
| Release operator | Ade: terminal for `pg_dump` and migrations, Railway for deploys, GitHub for merges, Chrome for checks | ✅ |

**Why Smart Spot stays on.** The runbook's "off" assumed a default that production does not use. Production users get Smart Spot suggestions today, because the current frontend calls the Worker directly. #25 routes the call through the backend instead (`/found-items/vision`). If the backend's Vision variables are missing, analysis fails **silently**: posting still works, but the suggestions disappear. Turning the flag off would remove the feature outright. Keep it on, add the two backend variables, and check suggestions in the smoke test. If the variables cannot be set in time, set `VITE_ENABLE_SMART_SPOT=false` for the release and turn it back on once they are set.

**Staged variables.** Apply every staged backend change (`JWT_EXPIRES_IN=15m`, `FRONTEND_BASE_URL`, `VISION_WORKER_URL`, `VISION_WORKER_SECRET`) **in the same deploy as #11**, and not earlier. After merging #11, make sure the deployment that goes live has both the new commit and the staged variables. If a build fails, Railway keeps the previous deployment serving.

## 0. Go / no-go (all must be ✅)

1. ✅ **Alignment gate passed on the pinned pair:** Run 7, 26 Nov, `991bf81` + `10896fe`. That covered the contract check, the simulated E2E on desktop and phones (including QR collection, the leaderboard and `/health/ready`), the old-client checks, local CI and clean merge-trees (`simulated-e2e.md`, Run 7). **Code is frozen** on both branches for this release.
2. ✅ **Read-only production database checks are done** (`closeout-plan.md` §B0: ledger at 026, no duplicate Google IDs, Postgres 17.6, `postgres` owns the tables and bypasses RLS). Run migrations as `postgres`. The results decide:
   - the `--expect` list (§2);
   - whether duplicate `google_id` rows must be resolved first;
   - whether the runtime DB role owns the new tables or has `BYPASSRLS`.
3. **Production backend env set:**
   - `TYPEORM_SYNC=false`
   - `JWT_SECRET` ≥ 32 bytes
   - `JWT_EXPIRES_IN=15m` plus an explicit `JWT_REFRESH_EXPIRES_IN`
   - `AUTH_RATE_LIMITS`, `AUTH_RESET_EMAIL_LIMITS`, `AUTH_EMAIL_OUTBOX_ENABLED`, `MESSAGE_ATTACHMENTS_ENABLED` and `FOUND_ITEM_LIFECYCLE_SWEEP_ENABLED` unset or false
4. **Production frontend build env:** `VITE_ENABLE_PHOTO_CUTOUT` and `VITE_MESSAGE_ATTACHMENTS_ENABLED` unset or false. `VITE_ENABLE_SMART_SPOT=true` stays on, provided the backend has `VISION_WORKER_URL` and `VISION_WORKER_SECRET` (see the table above).
5. **A recent, restorable database backup exists.** Note its timestamp here: `__________`.
6. **Users are told** they will be signed out once (R2), and the window is low-traffic.
7. **The owner has said "go"** in their own words.

## 1. Prepare (reversible, no production effect)

- Mark both PRs **Ready for review**.
- Choose **"Create a merge commit"** for both, not squash or rebase. This keeps `main` and the staging lineage as ancestors, so later reconciliation stays clean.
- Confirm each `main` has not moved since the pin: backend `5bc53a8`, frontend `0c31f71`. If one has moved, merge it into the PR branch, then rerun step 0.1.

## 2. Migrate (immediately before step 3, same window)

**Connection.** Use a **session-mode** connection for both `pg_dump` and the migration CLI: the Supabase pooler on port **5432**, user `postgres.<project-ref>`, or the direct database host if your network has IPv6. **Do not use the transaction pooler (port 6543).** The migration CLI holds a session-level advisory lock, which transaction pooling breaks. The pooler may also ignore `PGOPTIONS`; with about 20 users in a low-traffic window, that is acceptable.

First take the backup and confirm it is valid:

```bash
pg_dump --format=custom --no-owner --file=trucycle-pre-release-$(date -u +%Y%m%dT%H%MZ).dump "$SESSION_MODE_DB_URL"
pg_restore --list trucycle-pre-release-*.dump | head
```

Run against production with a lock timeout, from the backend release-candidate checkout:

```bash
PGOPTIONS='-c lock_timeout=5s' npm run migration:run -- --apply --expect AddGoogleAuthToUser1700000000027,FoundItemLifecycle1700000000028,CreateAuthSessions1700000000029,CreateAuthRateCounters1700000000030,CreateAuthResetEmailCounters1700000000031,CreateMessageReadReceipts1700000000032,CreatePrivateMessageAttachments1700000000033,AllowRefreshRateCounter1700000000034,CreateAuthEmailOutbox1700000000035,BackfillMessageReadReceipts1700000000036,CreateHandoffTokensAndCustodyEvents1700000000037,CreateRequestRateCounters1700000000038,AddResetOtpFailedAttempts1700000000039
```

**Release 2 must be applied first.** `--expect` fails closed: it must match the pending list exactly, or nothing runs. If release 2's migrations (027–036) are not yet applied, apply them first in their own window, using release 2's list without 037, 038 and 039. Then apply release 3 with `--expect` set to 037, 038 and 039 alone. Applying the full 027–039 list in one run is only for a ledger at 026 that is taking both releases together.

**037, 038 and 039 go together.** The ledger must be a gapless prefix of the registered history, so 039 (BE#34, reset-code budget) cannot be applied without 037 (BE#18) and 038 (BE#25) before it. This holds even while `HANDOFF_V2_ENABLED` is off and `REQUEST_RATE_LIMITS` is unset. `/health/ready` always requires 039, so a deploy that includes BE#34 needs all three applied first.

Release 3 alone, with the ledger at 036:

```bash
PGOPTIONS='-c lock_timeout=5s' npm run migration:run -- --apply --expect CreateHandoffTokensAndCustodyEvents1700000000037,CreateRequestRateCounters1700000000038,AddResetOtpFailedAttempts1700000000039
```

This list assumes the ledger ends at **026**. If it ends at 027, drop the first name. That case was not rehearsed, so rehearse it locally first.

Run the CLI **as the backend's runtime database role**, or as a role whose tables that role can use. Set the production database variables in the shell, from a fresh clone with **no `.env`**: the CLI loads `.env` when one exists, but shell variables take precedence. **Windows PowerShell:** follow `migrate-windows.md` step by step.

Then check:

```sql
SELECT name FROM public.migrations ORDER BY "timestamp" DESC LIMIT 1;  -- AddResetOtpFailedAttempts1700000000039
```

The current production code keeps serving on the migrated schema, with sync off. This was rehearsed.

**Stop check before any merge.** The runtime role must be able to use the new tables, otherwise login returns 503 as soon as #11 deploys:

```sql
SELECT tablename, tableowner FROM pg_tables
 WHERE tablename IN ('auth_session','auth_rate_counter','auth_reset_email_counter','message_read_receipt','message_attachment','auth_email_outbox','found_item_observation');
SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = '<runtime role>';
```

Continue only if each owner is the runtime role, or the runtime role has `rolbypassrls = true`. If not, stop. The current production code is unaffected, and nothing has been merged yet.

## 3. Merge and deploy (back-to-back)

Before merging, confirm with the owner:
- whether merging to each `main` deploys automatically, and whether that can be paused;
- that each host can **redeploy the previous build**;
- the Node version each host builds with (≥22.12, <25).

`/auth/health` can return 200 while login fails, so it is **not** a readiness signal. Use **`GET /health/ready`**: it returns 200 only when the database answers and every registered migration is applied, and 503 otherwise. Point the host's health check at it if the host supports one. The sign-in check below remains the final gate.

1. Merge **backend #11**. Wait for the production deploy to show the new SHA.
   - Check that `/auth/health` returns 200.
   - Sign in on a fresh browser. It should return 200, and a new `auth_session` row should appear.
   - **If the backend deploy or the sign-in check fails, do not merge #25.** Roll the backend back (§5) and stop.
2. Merge **frontend #25** straight away. Wait for the deploy to show the new SHA.
   - **If the frontend deploy fails** while the backend is live: retry once. If the new frontend is not live within **15 minutes** of the backend going live, roll the backend back (§5). The deployed frontend breaks verify links against the new backend (R3).
3. If the Vision Worker is redeployed in this window, it goes **with** the frontend, never before it (R15).

## 4. Smoke tests (production, a real browser and a phone)

- Sign up → verification link → "Email verified" → sign in.
- Community Board → Individual tab loads; collecting an item by QR completes.
- `GET /health/ready` returns 200.
- Sign out, then sign in again; the session survives a reload.
- Password reset: a wrong code returns to code entry, and the correct code works.
- Found Items loads with and without a postcode.
- Spot report submits.
- Messages: send one between two accounts; the unread count clears after opening.
- Donor dashboard tiles show account-wide totals.
- Cutout flag still **off**.
- **Smart Spot:** posting a Spot photo shows suggested details, and posting still works. On the backend, `/found-items/vision` returns 200, not 503.
- On Railway, the backend build log shows Node 24.x (or ≥ 22.12) and npm 11.16.0, and the deployment has `JWT_EXPIRES_IN=15m`.

## 5. Roll back if a smoke test fails

1. **First choice: the host's "redeploy previous build"** for the frontend, then for the backend. This is the fastest route and leaves `main` untouched.
2. Use `git revert` of the merge commits only if staying rolled back. Re-releasing later then needs the reverts reverted, and the alignment gate rerun.
3. **Keep `TYPEORM_SYNC=false`.** Do not roll back the schema. The migrations are additive, and the old code runs on them (rehearsed). Attachment messages render empty until the release is re-applied.
4. Users signed in on the new release are signed out again by the rollback.

## 6. Afterwards

- Known, waived for this release (pre-existing, logged in `closeout-plan.md` follow-ups): leaderboard tie rank (L1), QR payload not checked against the selected item (Q1), duplicate success toast on a stale Collect tab (Q2), and readiness 503s logged at ERROR level (H1).

- Turn feature flags on one per window: rate limits, then reset-email limits, then the outbox.
- Record the evidence on DEP-291 and close the packages on production evidence only.
- Close #18 if the owner agrees.

## Release-window note (2 Dec 2026)

GitHub did not start the `pull_request` CI run for `6ce3e61`, a docs-only commit; the pull-request event appears to have been lost. `checks` was dispatched manually on the PR branch and passed (run 46943522166), but the PR merge state stayed `blocked`. This docs-only commit sends a fresh pull-request event. The code is unchanged from the gate-tested `991bf81`.

---

## Release 3: handoff v2 (backend#18)

**Apply 037 before deploying #18 (recommended).** `/health/ready` requires every registered migration, with one exception: while `HANDOFF_V2_ENABLED` is off (or `HANDOFF_TOKEN_SECRET` is missing), it does not require `CreateHandoffTokensAndCustodyEvents1700000000037`. So a deploy that misses 037 still passes readiness while the flag is off. It returns 503 as soon as the flag is on and 037 is pending. Any other pending migration still fails readiness. The recommended order is:

1. Take a fresh `pg_dump` (§2).
2. Apply `CreateHandoffTokensAndCustodyEvents1700000000037`, `CreateRequestRateCounters1700000000038` and `AddResetOtpFailedAttempts1700000000039` (one `--expect` list; see §2). If release 2 (027–036) is not yet applied, apply it first; see the note in §2.
3. Check the ledger top is `AddResetOtpFailedAttempts1700000000039`, and that `handoff_token` and `item_custody_event` exist with `rowsecurity = t`.
4. Deploy #18 with `HANDOFF_V2_ENABLED` unset. There is no behaviour change, and `/health/ready` should return 200.
5. Later, once frontend F3 is live: set `HANDOFF_TOKEN_SECRET` (at least 32 characters) and then `HANDOFF_V2_ENABLED=true`.

**Rollback:** unset `HANDOFF_V2_ENABLED` and leave both tables in place. 037's `down()` fails closed on purpose.

- Exchange items **created (or given or relieved of a drop-off shop) while the flag was on** keep their stored `/handoff` QR after the flag is turned off. The image is not regenerated.
  - The impact is small: exchange completion is manual (`POST /items/:id/collect`), not by scanning that QR.
  - Items with a drop-off shop always keep the item-id QR that shop intake scans.
  - To restore item-id images, regenerate them with the flag off, or call `generateAndUploadItemQrPng(itemId)` without an item scope.
- **037 was edited in place before release.** Production is at 036, so it has never run any version of 037. Any staging or rehearsal database that applied an earlier 037 must be reset (restored to 036) and re-migrated before the flag is turned on there.
- **039 was also edited in place before release** (it gained `reset_otp_window_started_at`). `IF NOT EXISTS` does not help a database whose ledger already lists 039, because the migration will not run again. Any staging or rehearsal database that applied the earlier 039 must be reset to 038 and re-migrated.

### Manual confirm path and the custody log

An item can be handed over in three ways. The donor shows a QR code, or reads out a typed code, or one party confirms by hand.

**Why the manual path exists.** Phones fail, cameras fail, and some people cannot use a QR code. The manual path lets the handoff finish anyway. It is the same `POST /items/:id/collect` used before handoff v2. It needs no token or code from the donor. In the app, the collector taps "Confirm collection", then "I have received this item".

**Who can confirm by hand.** All of these checks run in `completeClaimOutManual` before anything changes:

- The caller must be signed in and their account must be active.
- The claim must be approved. A pending, rejected or cancelled claim is refused.
- The caller must be the donor, or the approved collector for this item. A collector who is not the one the item is reserved for is refused.
- Staff can also confirm: admins, facility staff, and a partner who owns the item's drop-off shop. A partner never confirms an exchange as staff.
- For a drop-off item, the `shop_id` sent must match the item's drop-off shop.
- A second confirm returns `already_completed`. It does not repeat rewards or notifications.

**What is logged.** While `HANDOFF_V2_ENABLED` is on, every completion writes one row to `item_custody_event`, in the same transaction:

- `method` is `qr` (QR code scanned), `code` (typed code), `manual` (confirmed by hand) or `scan` (shop intake scan).
- `confirmed_by` is the account that confirmed. For a manual confirm this is the donor, the collector or staff.
- `shop_id` is set only when the item's drop-off shop is an existing shop. Otherwise it is null. A drop-off id that is not a shop no longer makes completion fail with a 500.
- `created_at` is the time of the handoff.

While the flag is off, nothing is written, because 037 may not be applied yet.

**What the API returns (R3A-05).** Both sides see how and when the handoff happened:

- Donor, `GET /items/me/listed`: `claim.handoff_method` and `claims[].handoff_method`, next to the existing `completed_at`.
- Collector, `GET /items/me/collected`: `claim_handoff_method`, next to the existing `claim_completed_at`.

The value is `qr`, `code`, `manual`, `scan` or null. It is null for a claim that is not complete, for a completion made while the flag was off, and always while the flag is off.

**Stored QR images:** `src/scripts/regenerate-item-qr-images.ts` is optional. It is not part of the deploy and must only be run after F3 is live, with `--frontend-live`. Keep the rollback CSV it writes. To roll an item back, regenerate it with the flag off, or call `generateAndUploadItemQrPng(itemId)` without an item scope, then restore `qr_code_url` to the CSV's `old_url`.

---

## Council Later L1: reporting outbox (BE#47, migration 040)

`BE#47` (`DEP-340` PR 2) adds migration `CreateReportingOutbox1700000000040`, which creates a new private schema `reporting_in` and table `reporting_in.council_event_outbox` behind the default-off flag `COUNCIL_REPORTING_OUTBOX_ENABLED`. `/health/ready` skips `040` while the flag is off and returns `503` if the flag is enabled before `040` is applied.

Before applying `040` or enabling `COUNCIL_REPORTING_OUTBOX_ENABLED=true`:

1. Take a fresh `pg_dump` (§2).
2. Apply migration `040` with an explicit expectation list:
   ```bash
   PGOPTIONS='-c lock_timeout=5s' npm run migration:run -- --apply --expect CreateReportingOutbox1700000000040
   ```
3. Verify table ownership or `BYPASSRLS` before enabling the flag:
   ```sql
   SELECT tablename, tableowner FROM pg_tables
    WHERE schemaname = 'reporting_in' AND tablename = 'council_event_outbox';
   SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = '<runtime role>';
   ```
4. **Non-owner runtime role gate (staging `trucycle_runtime`, and production after `D9`):** Migration `040` intentionally omits `GRANT` and `CREATE POLICY` so RLS stays closed by default. Before setting `COUNCIL_REPORTING_OUTBOX_ENABLED=true` against a non-owner role such as `trucycle_runtime`, grant minimal privileges for that role:
   - `GRANT USAGE ON SCHEMA reporting_in TO trucycle_runtime;`
   - `GRANT INSERT ON TABLE reporting_in.council_event_outbox TO trucycle_runtime;`
   - Either `ALTER ROLE trucycle_runtime BYPASSRLS` or an `INSERT`-only RLS policy scoped to `trucycle_runtime`.
5. Keep `COUNCIL_REPORTING_OUTBOX_ENABLED` unset/false while `040` is pending or until L2 (`DEP-341`) is ready to consume events.

**Rollback:** Unset `COUNCIL_REPORTING_OUTBOX_ENABLED` (or set it to `false`) and leave `reporting_in.council_event_outbox` in place. Migration `040`'s `down()` fails closed on purpose to avoid destroying unexported telemetry.
