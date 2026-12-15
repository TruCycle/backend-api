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

## 2026-12-15 00:55 (UK) — Antigravity — silo 0

**Linear:** DEP-290, DEP-340, DEP-341, DEP-349, DEP-356, DEP-357, DEP-358, DEP-359–DEP-367
**Done:**
- Merged `BE#50` (`75f08fa`), verified `GET https://api.trucycle.co.uk/health/ready` `200`, and synced Draft `BE#19` (`dc43292`, CI green).
- Audited all 5 strategic backlog tracks against `main` (`BE#46`/`BE#47` migration `040` and `BE#48` GeoJSON lookup already merged), updated next free migration number to **`041`**, and aligned Linear (`DEP-357` `S1`, `DEP-358` Wave 0 Privacy, `DEP-359`–`DEP-367` `M1`–`M8`, plus `DEP-349`–`DEP-356`, `DEP-340`, `DEP-341` in `Todo`) and Notion Completion Plan v4 on a **Main App First -> Mirrored in Background** roadmap.
**State:** `main` at `75f08fa`; production healthy (`GET /health/ready` `200`); flags unchanged (`LISTING_CO2_CATALOG_ENABLED=false`, `COUNCIL_REPORTING_OUTBOX_ENABLED=false`, `ACCOUNT_ERASURE_ENABLED=false`).
**Open PRs:** `BE#19` (Draft, synced `dc43292`), plus this Silo 0 docs PR (`silo-0/sync-roadmap-and-migration-041`).
**Blockers:** Wave 0 activation of merged `BE#47`/`BE#48` awaits owner migration `040`, GeoJSON boundary file (`D-27`), and `HV-11` (`BE#44`) staging check (`DEP-358`).
**Next 3 actions:** 1. Owner named merge approval for this docs PR. 2. Apply migration `040`, load `D-27` GeoJSON, verify `ACCOUNT_ERASURE_ENABLED` on staging (`DEP-358`), and build outbox drain (`DEP-340`). 3. Start Wave 1 `DEP-357` (`S1`) -> `DEP-351`/`DEP-352`/`DEP-361` (`S3`/`S4`/`M2`) -> `DEP-353` (`S5`, migration `041`).
**Waiting on the owner:** Named merge approval for this docs PR; `D-U1`–`D-U5`, `D-27`, and `BE#19` post-soak timing.

---

## 2026-12-14 20:50 (UK) — Antigravity — silo E

**Linear:** DEP-306, DEP-356
**Done:**
- Consolidated remote branch `silo-e/listing-co2-catalog` (`73ea834`, `618c186`, `e09ca02`, all `Macaddy2`) onto PR `BE#50`: routes peer listing CO2e estimation through the TruCycle carbon catalogue behind default-off flag `LISTING_CO2_CATALOG_ENABLED`, with strict covered-category + single-item title matching, stale CO2e clearing on edits, and unit coverage in `src/modules/items/co2-estimation.service.spec.ts`.
**State:** `main` at `bcd7cf1` (`BE#45`–`BE#49` merged); production healthy (`GET /health/ready` `200`). Branch `silo-e/listing-co2-catalog` opened as `BE#50`; `node_modules` kept absent locally.
**Open PRs:** `BE#19` (draft, conflicting), `BE#50` (`silo-e/listing-co2-catalog` -> `main`).
**Blockers:** None for PR/CI/review; enabling `LISTING_CO2_CATALOG_ENABLED=true` in production awaits owner decision (`DEP-356`) and merge approval.
**Next 3 actions:** 1. Verify `BE#50` CI and independent review PASS. 2. Mark `BE#50` Ready for Review. 3. Await owner merge approval for `BE#50` (and owner migration `040` / `D-27` activation steps for merged `BE#47`/`BE#48`).
**Waiting on the owner:** Named merge approval for `BE#50` and production `LISTING_CO2_CATALOG_ENABLED` setting (`DEP-356`).

## 2026-12-10 12:18 (UK) — Antigravity — silo A

**Linear:** DEP-341 (L2)

**Done:**
- Added pure TypeScript GeoJSON ward boundary parser and point-in-polygon zone lookup (`src/modules/reporting/zone-lookup.ts`, supporting `Polygon`/`MultiPolygon` rings, interior holes, edge checks, strict `sanitizeReportingCode` validation, and fail-closed file loading from optional `COUNCIL_WARD_BOUNDARIES_PATH`).
- Wired `resolveReportingZone` inside the 5 transactional outbox seams in `ItemsService` (`createItem`, `deleteItem`), `ClaimsService` (`approveClaim`, `applyCompletion`), and `FoundItemsService.create`, performing zero disk reads when `COUNCIL_REPORTING_OUTBOX_ENABLED` is off and keeping coordinates/postcodes strictly inside `backend-api`.
- Added offline unit tests (`src/modules/reporting/zone-lookup.spec.ts`, registered in `scripts/check-unit-tests.cjs`) proving polygon/hole/MultiPolygon/edge matching, invalid/missing boundary fail-closed behavior, and end-to-end `council_id`/`zone_code` population in `ItemsService` & `FoundItemsService`.

**State:** `main` at `7d68549`. Production healthy (`GET /health/ready` `200`). Stacked branch `silo-a/l2-zone-lookup` on `silo-a/l1-reporting-outbox` (`BE#47`, `c2d5dae`); `node_modules` kept absent locally.

**Open PRs:** `BE#19` (draft), `BE#45` (open), `BE#47` (`DEP-340` L1 ready), stacked PR `BE#48` (`DEP-341` L2 zone lookup).

**Blockers:** None for L2 code; live council `council_id` / `zone_code` population awaits owner boundary file (`D-27`, `COUNCIL_WARD_BOUNDARIES_PATH`) and `BE#47` (`COUNCIL_REPORTING_OUTBOX_ENABLED`).

**Next 3 actions:**
1. Obtain Ade's named approval to merge `BE#47` (`DEP-340`) and `BE#48` (`DEP-341`) and run migration `040`.
2. Supply official pilot council ward GeoJSON via `COUNCIL_WARD_BOUNDARIES_PATH` (`D-27`) and grant `trucycle_runtime` minimal outbox privileges before setting `COUNCIL_REPORTING_OUTBOX_ENABLED=true`.
3. Close `DEP-341` after staging verification.

**Waiting on the owner:**
- Named merge approvals for `BE#47` (`DEP-340`) and `BE#48` (`DEP-341`), migration `040` application, and pilot GeoJSON ward file (`D-27`).
- `VISION_WORKER_SECRET` entry for Cloudflare `imgrc` / `trucycle-vision-staging` and Railway staging (`DEP-314`).

---
