# TruCycle Execution Plan v3: one-sprint plan (2 Dec 2026)

**Owner:** Ade. **Status:** in execution.

This plan replaces v2 and the "Release Fix and Deploy Plan v1.1 DRAFT".

**Sources:**
- QA smoke test (FINAL, 2 Dec)
- Developer review
- v1.1 plan
- The 1 Nov QA + CTO programme (Notion)
- Linear DEP-290 to DEP-315

**Live now:** web-frontend `main` `c6effa0` (PR #25), backend-api `main` `26a181f` (PR #11).

> **No timing gates.** Work runs as fast as each gate allows. A step starts as soon as the step before it has passed its gate. The order below is a dependency order, not a schedule.

## 1. What the sprint covers

Agents build all the work in parallel. Quality stays the same because each change passes the same gates: tests first, CI green, an independent review, a QA check, and Ade's merge.

Two releases ship in the sprint. A third is built in the sprint and ships after one human check.

| Result | In the sprint | After the sprint |
|---|---|---|
| Open user-data routes closed | Contained at Cloudflare first; fixed in release 1 | |
| D1 broken QR instruction removed | Release 1 | |
| D2 to D9 and the postcode fault | Release 2 | |
| D1 full handoff flow | Built and reviewed, behind a flag that is off | Turn on after a real-phone test and Security sign-off |
| Old programme (25 packages) | Every defect retested on live, with an evidence table | Close packages in Linear; fix what the retest fails |
| Foundations (staging, access, erasure, consent) | Config and runbooks prepared | Ade's account actions |

The sprint does not pretend to finish these:
- the real-phone test;
- legal review of reuse wording (S16);
- the breach decision, if the logs show outside access;
- the second and third feature flags (one per day).

## 2. Rules for every track

- **Branching:** branch from `main`. One concern per PR.
- **Merges:** no merge and no deploy by an agent. Ade clicks every merge.
- **Tests first:** each fix has a test that fails before and passes after.
- **Review:** an agent never reviews its own code. A separate reviewer agent reads each diff.
- **Migrations:** none in releases 1 and 2. Release 3 may add tables only (additive), with a rollback note.
- **Secrets:** none in code, logs or chat. Ade enters every secret and provider setting.
- **Authorship:** commits and PRs in Ade's name only (macaddy2 / Ade Adedo). No co-author or session lines.
- **Rollback for every release:** Railway "redeploy previous build", frontend first, then backend.

## 3. Tracks (run in parallel)

### Track A. Contain (Ade with Claude in Chrome; no code)

1. Add Cloudflare rules on api.trucycle.co.uk blocking `/users` (exact path), `/docs`, `/openapi.json`, `/docs-json` and `/auth/upgrade-to-partner`.
2. Read the Railway and Cloudflare logs for `GET /users`. Record the callers and times.
3. If any caller is not the team: force password resets, revoke sessions, and take advice on an ICO report (72 hours).
4. Rotate the Supabase database password, and update `DB_PASS` in Railway in the same minute.
5. Turn off Resend click tracking for auth emails (D9).

**Gate:** each blocked path returns 403, sign-in works, and `/health/ready` returns 200.

### Track B. Backend security (PR B1)

- `GET /users` and `POST /users`: remove them, or make them admin-only.
- Never serialise the password hash: `select: false` plus a response DTO, with a test.
- `GET /users/:id/verification`: own record only.
- `/docs` and `/openapi.json` off in production. Explicit `CORS_ORIGINS`, no wildcard.
- Partner by approval: no self-upgrade, and a partner cannot complete another person's exchange claim.
- `POST /qr/scan`: reject calls that fail the item, claim and caller checks.
- **Tests:** a normal signed-in user gets 403 on every closed route.

### Track C. CI (PRs B0 and F0; first to merge)

- Add a push trigger on `main` to both workflows.
- Find and fix why `pull_request` runs did not start on 2 Dec, so no bypass is needed again.

### Track D. Frontend stopgap (PR F1)

- D1 stopgap: hide "Open item QR code" and the handoff copy on exchange items. Keep "Confirm collection".
- Confirm the frontend never calls `GET /users` or `POST /users`.

### Track E. Small fixes (PRs F2 and B2)

- **D2:** show the real "Completed exchanges" count. Hide the CO2e tile.
- **D7:** hide the CO2e tile on the donor dashboard. No "0.0kg" and no "Unavailable".
- **D3:** code and new password in one step. On failure: "That code is wrong or has expired. Request a new code."
- **D4:** outward postcode and area only on Spot confirm and My Posts. No coordinates.
- **D5:** return and show the donor's description. Status stays in its own chip.
- **D6:** confirm before "Remove listing" and "Delete post". Cancel has focus.
- **D8:** keep the chosen role after sign-out. Show the role in the phone header.
- **Postcode:** the "My Address" listing asks for the postcode at that moment and saves it. Label: "Your postcode".
- **Welcome email:** send it after verification, not before.
- Trace the one console 404 from the smoke test.
- Add an admin-only route to remove the QA test accounts, listing and thread.

### Track F. D1 full handoff (PRs B3 and F3; behind `HANDOFF_V2`, default off)

- A signed, short-lived, single-use token in a trucycle.co.uk/handoff link, scoped to the item and the approved collector.
- An authenticated validate-and-complete endpoint. The existing claim checks stay.
- "Scan to collect" on approved exchange and donate claims, with all camera states. Typed-code fallback of six characters.
- Screens for wrong account, expired or used code, and signed out then return. No raw 401 page.
- Custody record: item, donor, collector, who confirmed, method, shop and time (additive migration).
- Gap (h): the donor sees the correct claim. Regenerate the stored QR images.

### Track G. Independent review (reads every PR)

- Security review of B1, B3 and F3: token scope, expiry, replay, and access checks.
- Code review of the rest. A blocked PR gets a written reason.

### Track H. QA

- **Before each release:** run the changed journeys for each PR on a local build.
- **After release 1:** checks 1, 2, 10 (stopgap) and 11 on live, plus a 403 probe of each closed route with a normal test account.
- **After release 2:** all twelve checks on desktop and Pixel 7 emulation.
- **In parallel:** retest all 49 QA defects and 4 reuse actions on live, read-only. Output one table with TC id, pass or fail, evidence, and Linear package.

### Track I. Foundations (prepare only; docs and config, no account changes)

- **S02:** exact Railway and Cloudflare steps for an isolated staging API and database, and an Access policy.
- **S01:** every secret and its owner, the rotation order, and removal of `VITE_CLOUDINARY_API_SECRET` from the frontend.
- **S23:** the Vision Worker requires the secret, gets a rate limit, and has its source in Git (as a PR, not deployed).
- **S05 and S06:** design notes for account deletion and a consent checkbox at sign-up.
- **Row-level security:** options for the 28 tables, with a recommendation.

### Track J. Records (Claude in Chrome)

- Keep the Notion plan and work log, the Linear comments on DEP-290 and DEP-291, and the Drive copies up to date. Update them at each release.

## 4. Release order (no clock times)

| Step | Ade | Agents | Starts when |
|---|---|---|---|
| 1 | Track A containment | All tracks start. C lands first. | Now |
| 2 | Merge B0 and F0 (CI) | B1 and F1 ready; G reviews; H tests | B0/F0 CI green |
| 3 | Set `CORS_ORIGINS`. Merge B1, then F1. **Release 1** | H runs the live checks and the 403 probes | B1/F1 pass the release 1 gate |
| 4 | Turn on the first feature flag (rate limits) | B2 and F2 ready; G reviews; H tests | Release 1 live and checked |
| 5 | Merge B2, then F2. **Release 2** | H runs all twelve checks | B2/F2 pass the release 2 gate |
| 6 | Read the retest table and the foundations pack | B3 and F3 reviewed with the flag off; records updated | As soon as ready |
| 7 | Real-phone test of the handoff. Turn `HANDOFF_V2` on. **Release 3** | Fix retest failures. Second flag (one per day). | Release 3 gate |

Independent work, such as reviews, QA on local builds, the retest table and the foundations pack, runs in parallel with every step and does not wait for the release order.

## 5. Gates

| Release | Gate |
|---|---|
| 1 | CI green on the merge commit. The reviewer approves B1. QA: 403 on every closed route; checks 1, 2, 10 and 11 pass. |
| 2 | CI green. The reviewer approves. Twelve of twelve checks on desktop and phone emulation. No CO2e figure and no "Unavailable" tile. |
| 3 | Security sign-off on the token. Check 10 passes on a real phone. Custody record written for QR, typed code and manual completion. |

**Stop rule:** if a gate fails, that release stops. The other tracks continue.

## 6. Old programme map (DEP-291 to DEP-315)

| Package | State | Where in this plan |
|---|---|---|
| S00 DEP-291 | Done. Evidence recorded 2 Dec. | Close |
| S04 DEP-295 | Part shipped | Tracks B and E (D4) |
| S07 DEP-298 | Shipped | Track A (D9), E (welcome email), H retest |
| S08 DEP-299, S12 DEP-303, S14 DEP-305, S17 DEP-308 | Shipped | H retest |
| S09 DEP-300 | Part shipped | H retest; I notes |
| S10 DEP-301 | Code shipped, flags off | B; flags one per day |
| S11 DEP-302 | Part shipped | E (postcode) |
| S13 DEP-304 | Shipped, sweep off | F; H retest |
| S15 DEP-306 | Part shipped | E (tiles); wording sweep after the retest |
| S19 DEP-310 | Part shipped | E (D8) |
| S20 DEP-311 | Shipped | Real-phone test |
| S03 DEP-294 | Not done | C |
| S01, S02, S05, S06, S23 | Not done | I prepares; Ade applies |
| S16, S18, S21, S22, S24 | Not verified on live | H retest decides |

## 7. Decisions taken as defaults

- Partner by approval only.
- D3 in one step.
- Six-character typed code.
- Signed token, not a bare item id.
- "Completed exchanges" shows the real count.
- Security path: finding, then branch, then review, then QA, then Ade's merge.
