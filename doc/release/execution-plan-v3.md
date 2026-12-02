# TruCycle Execution Plan v3: one-sprint plan (2 Dec 2026)

**Owner:** Ade. This plan replaces v2 and the Release Fix and Deploy Plan v1.1 DRAFT.

**Sources:**
- QA smoke test FINAL, 2 Dec
- Developer review
- The 1 Nov QA + CTO programme in Notion
- Linear DEP-290 to DEP-315

## 1. What the sprint covers

Two releases ship in the sprint, and a third is built in it.

- **Open user-data routes:** Ade contains them at Cloudflare in the first hour. Release 1 fixes them.
- **D1, broken QR instruction:** removed in release 1.
- **D2 to D9 and the postcode fault:** release 2.
- **D1, full handoff:** built and reviewed in the sprint behind `HANDOFF_V2` (off). It is turned on after a real-phone test and Security sign-off, as release 3 the next day.
- **Old programme:** all 49 QA defects and 4 reuse actions are retested on live, with an evidence table.
- **Foundations:** config and runbooks are prepared. Ade applies them later.

Not possible in hours, and not to be faked:
- the real-phone test;
- legal review of the reuse wording (S16);
- the breach decision;
- the second and third feature flags (one per day).

## 2. Tracks

| Track | Scope |
|---|---|
| A, contain (Ade) | Cloudflare blocks on `/users`, `/docs`, `/openapi.json`, `/docs-json` and `/auth/upgrade-to-partner`. Review the logs for `GET /users`. Rotate the database password. Turn Resend click tracking off. |
| B | Backend security, PR B1. |
| C | CI, PRs B0 and F0. First to merge. |
| D | Frontend stopgap, PR F1. |
| E | Small fixes, PRs F2 and B2. |
| F | Full handoff behind the flag, PRs B3 and F3. |
| G | Independent review of every PR. |
| H | QA. |
| I | Foundations pack, docs only. |
| J | Records (Notion, Linear, Drive), kept by Claude in Chrome. |

## 3. Timeline

| Time | Work |
|---|---|
| 0:00–0:45 | Ade does track A. All tracks start. C lands first. |
| 0:45–1:30 | Ade merges B0 and F0. B1 and F1 are ready, reviewed and tested. |
| 1:30–2:00 | Ade sets `CORS_ORIGINS`, then merges B1 and F1: **release 1**. QA runs the live checks and the 403 probes. |
| 2:00–3:00 | Ade turns on the first feature flag (rate limits). B2 and F2 are ready, reviewed and tested. |
| 3:00–3:30 | Ade merges B2, then F2: **release 2**. QA runs all twelve checks. |
| 3:30–4:00 | B3 and F3 are reviewed with the flag off. The retest table and the foundations pack are delivered. |
| Next day | Real-phone test, then the flag goes on: **release 3**. |

## 4. Gates

**Release 1:**
- CI green on the merge commit.
- The reviewer approves B1.
- A normal user gets 403 on every closed route.
- Smoke checks 1, 2, 10 (stopgap) and 11 pass.

**Release 2:**
- CI green.
- The reviewer approves.
- Twelve of twelve checks pass on desktop and Pixel 7 emulation.
- No CO2e figure and no "Unavailable" tile appear.

**Release 3:**
- Security signs off the token.
- Check 10 passes on a real phone.
- A custody record is written for QR, typed-code and manual completion.

**Stop rule:** a failed gate stops that release only.

**Rollback for every release:** Railway "redeploy previous build", frontend first, then backend.

## 5. Old programme map

| Package | State |
|---|---|
| S00 DEP-291 | Done. Evidence recorded. |
| S04 DEP-295 | Part shipped. Remaining: tracks B and E (D4). |
| S07 DEP-298 | Shipped. Remaining: D9, the welcome email, retest. |
| S08 DEP-299, S12 DEP-303, S14 DEP-305, S17 DEP-308 | Shipped. Retest. |
| S09 DEP-300 | Part shipped. |
| S10 DEP-301 | Code shipped; flags off. |
| S11 DEP-302 | Part shipped. Remaining: postcode at listing. |
| S13 DEP-304 | Shipped; sweep off. |
| S15 DEP-306 | Part shipped. Tiles now; wording sweep after the retest. |
| S19 DEP-310 | Part shipped. Remaining: D8. |
| S20 DEP-311 | Shipped. Real-phone test pending. |
| S03 DEP-294 | Not done. Track C. |
| S01, S02, S05, S06, S23 | Not done. Track I prepares them. |
| S16, S18, S21, S22, S24 | Not verified on live. The retest decides. |

## 6. Decisions taken

- Partner accounts by approval only.
- D3 in one step.
- Six-character typed code.
- Signed token, never a bare item id.
- "Completed exchanges" shows the real count.
- Security path: finding, then branch, then review, then QA, then Ade's merge.
