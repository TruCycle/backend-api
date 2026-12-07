# Row-level security (RLS) options for the public tables

**Owner:** Ade. **Status:** options and a recommendation. No SQL in this document has been run. The queries in §2 are read-only. The statements in §5 are **proposals** that should become a reviewed migration, applied to staging first.

## 1. The public tables

From `src/database/migrations/*` and the `@Entity` classes on `main`:

| # | Table | Origin | RLS today (from the code) |
|---|---|---|---|
| 1 | `user` | migration 003 | off |
| 2 | `kyc_profile` | 003 | off |
| 3 | `address` | 003 | off |
| 4 | `service_zone` | 004 (seeded) | off |
| 5 | `pickup_order` | 005 (legacy) | off |
| 6 | `pickup_item` | 005 (legacy) | off |
| 7 | `item` | 008 | off |
| 8 | `claim` | 009 | off |
| 9 | `item_scan_event` | 011 | off |
| 10 | `user_review` | 012 | off |
| 11 | `message_room` | 013 | off |
| 12 | `message` | 013 | off |
| 13 | `shop` | 015 | off |
| 14 | `notification` | 020 | off |
| 15 | `wallet` | 021 | off |
| 16 | `ledger_entry` | 021 | off |
| 17 | `user_progress` | 024 | off |
| 18 | `user_streak` | 024 | off |
| 19 | `gamification_badge` | 024 (seeded) | off |
| 20 | `user_badge` | 024 | off |
| 21 | `point_transaction` | 024 | off |
| 22 | `found_item` | 025 | off |
| 23 | `found_item_claim` | 025 | off |
| 24 | `found_item_report` | 025 | off |
| 25 | `found_item_observation` | **028** | **on, 0 policies**, `REVOKE ALL` from PUBLIC/anon/authenticated |
| 26 | `auth_session` | **029** | **on, 0 policies**, revoked |
| 27 | `auth_rate_counter` | **030** | **on, 0 policies**, revoked |
| 28 | `auth_reset_email_counter` | **031** | **on, 0 policies**, revoked (incl. `service_role`) |
| 29 | `message_read_receipt` | **032** | **on, 0 policies**, revoked (incl. `service_role`) |
| 30 | `message_attachment` | **033** | **on, 0 policies**, revoked (incl. `service_role`). **Holds image bytes.** |
| 31 | `auth_email_outbox` | **035** | **on, 0 policies**, revoked (incl. `service_role`) |
| 32 | `role` | entity only. Created by TypeORM `synchronize`, no migration. | off |
| 33 | `user_role` | entity only, as above | off |
| 34 | `migrations` | TypeORM ledger | off |
| - | `spatial_ref_sys` | PostGIS-owned | off. It is owned by the extension, so leave it alone. |

**On the count of 28.** The programme brief speaks of 28 tables. The code gives 33 application tables, plus the ledger and PostGIS's table. One plausible reading: before the release migrations, production had 26 application tables (24 from migrations plus `role` and `user_role`), plus `migrations` and `spatial_ref_sys`, which makes 28. After the release migrations add 7 tables, that becomes 35. The legacy `pickup_*` or `address` tables may also be missing in production. **Confirm with query §2a before acting.** The recommendation does not depend on the exact count.

The 7 newer tables are enabled **without `FORCE`**. The backend connects as `postgres`, which **owns** the tables and has `rolbypassrls = true` (`doc/release/merge-runbook.md` §2, `migrate-windows.md` §6). So RLS does not affect the app today. `migration-rehearsal.md` row 4b shows what happens with a non-owner, non-bypass role: SELECT returns 0 rows and login fails with 503.

## 2. Read-only checks (Ade, production and staging)

**Ade:** connect as in `migrate-windows.md` §4 and run:

```sql
-- 2a. Every public table, its owner, and whether RLS is on or forced
SELECT c.relname AS table, pg_get_userbyid(c.relowner) AS owner,
       c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
       (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policies
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
ORDER BY c.relrowsecurity, c.relname;

-- 2b. What the Data API roles can do on each table
SELECT table_name, grantee, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privileges
FROM information_schema.role_table_grants
WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated', 'service_role', 'PUBLIC')
GROUP BY 1, 2 ORDER BY 1, 2;

-- 2c. The runtime role
SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user;
```

**Ade:** record the counts. In the Supabase dashboard, also note whether **Data API** is enabled and which schemas are exposed (Project Settings → Data API). Note the **Security Advisor** findings as well (Advisors → Security). It flags `rls_disabled_in_public`.

## 3. Why this matters: the Supabase Data API

Every Supabase project has a public REST/GraphQL endpoint (`https://<ref>.supabase.co/rest/v1/...`, PostgREST) unless it is turned off. The **anon (publishable) key** is designed to be public. Anyone who has it can call the Data API as role `anon`, and anyone who signs up through Supabase Auth gets `authenticated`.

On a Supabase project, tables created in `public` normally carry default grants to `anon` and `authenticated`. Where such a grant exists and RLS is **off**, **anyone holding the anon key can read, insert, update or delete** (whatever the grant allows) every row of that table. For TruCycle that would mean `user` (emails, password hashes, Google IDs, reset OTP hashes), `message`, `address`, `kyc_profile`, `item` addresses, and so on. On production, `SELECT` on those core tables is not granted to `anon` or `authenticated` today (see below). TruCycle never uses the anon key, but:

- the key is shown in the dashboard and in some Supabase tooling, and is meant to be shippable, so its secrecy is not a control,
- the project ref is visible in the pooler user name (`postgres.zrqysqvfwdfwsougjdkj`), which appears in docs, so the Data API URL is guessable,
- a future developer may add supabase-js to the frontend, assuming that RLS protects the data.

The 7 newer tables are already safe: their grants were revoked and RLS is on. **The older tables are the exposure, if §2b shows `anon` or `authenticated` grants on them.**

**What production looks like today (read-only check, 2 Dec 2026).** Roles `anon` and `authenticated` hold **no `SELECT`** on `user`, `item`, `claim`, `message`, `message_room`, `notification`, `wallet`, `point_transaction`, `shop`, `kyc_profile`, `address`, `user_role`, `found_item` or `auth_session`. RLS is **off** on all of those except `auth_session`. So the anon key can't read those tables through the Data API today, and there is no live exposure on them. The check covered `SELECT` on those 14 tables only, not `INSERT`/`UPDATE`/`DELETE` or the other tables, so run §2b in full.

That makes the missing grants the **only** control on those tables. Anything that adds a grant (a `GRANT` in a migration or by hand, or a Supabase default applied to a new or recreated table, for example after a restore into a new project) would expose them through the Data API immediately, with RLS off behind it. That is why turning the Data API off is **step 1** (README step 1, §5 step 2 below), and why RLS deny-by-default (b) follows as a second layer.

The `service_role` (secret) key bypasses RLS entirely. It must stay secret whichever option is chosen.

## 4. Options

### (a) Leave RLS off, rely on the backend role, and never expose the Data API

- Turn off the Data API (or remove `public` from the exposed schemas), and `REVOKE ALL` on public tables from `anon` and `authenticated`.
- **For:** no schema change, and nothing changes for the backend.
- **Against:** a single control. If the Data API is turned back on (by a project setting, a new project or a restore into a new project), every table is open. Supabase's Security Advisor will keep reporting errors. The 7 new tables already use a different pattern, so the schema is inconsistent.

### (b) Turn RLS on with no policies (deny by default), with the backend bypassing as owner

- `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` on every application table, **no policies**, **no `FORCE`**. Revoke from `anon` and `authenticated`. This is exactly the pattern migrations 028 to 035 already use.
- The backend is unaffected, because `postgres` owns the tables and has `BYPASSRLS`. Any Data API role sees zero rows and can't write, even if the API is switched back on.
- **For:** defence in depth, consistent with the newer tables, clears the advisor, and is cheap and quick to reverse (`DISABLE ROW LEVEL SECURITY`).
- **Against:** it ties the backend to an owner or `BYPASSRLS` role. A future least-privilege runtime role would need policies or `BYPASSRLS` (rehearsal row 4b). Never add `FORCE`, or the owner is also blocked and the API breaks.
- `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` takes an `ACCESS EXCLUSIVE` lock briefly. It needs no table rewrite.

### (c) Full per-table policies

- Write `USING`/`WITH CHECK` policies per table for `authenticated` users (for example, "own rows only"), as if the frontend talked to Postgres directly.
- **For:** needed only if TruCycle ever moves to supabase-js or Supabase Auth.
- **Against:** TruCycle authenticates with its own JWTs in NestJS, not Supabase Auth, so `auth.uid()` would be empty and the policies would protect nothing that the backend doesn't already check. It means a lot of work and a large surface for subtle mistakes, for no current benefit.

## 5. Recommendation: (a) and (b) together

Turn the Data API off **and** turn RLS on with deny-by-default on every application table, with the backend bypassing as owner. Do not write per-table policies (c) unless the architecture changes.

Ordered steps. Each starts with who does it: **Ade:** for Ade himself, **Developer:** for the code change.

1. **Ade: check (read-only).** Run §2 on production and record the results. Confirm the runtime role is `postgres` with `rolbypassrls = t`, and that it owns every table in §1. **Stop** before step 4 if any application table is owned by another role. Enabling RLS on it would hide its rows from the backend, unless that role is the backend's.
2. **Ade: production Data API off, first.** Supabase → Project Settings → Data API: **disable it**, or remove `public` from the exposed schemas. Neither repository uses supabase-js or the anon key, so nothing in TruCycle depends on it. Then, from a laptop, check it is closed: `curl -s https://zrqysqvfwdfwsougjdkj.supabase.co/rest/v1/user -H "apikey: <anon key>"`. Expect an error, never rows. Type the key straight into your own terminal, never into a document. This does not wait for the migration: it is the cheapest layer and protects against a future grant on day one.
3. **Ade: staging too.** On the isolated staging project ([`s02-isolated-staging.md`](s02-isolated-staging.md)), turn off the Data API.
4. **Developer: request a migration number from integration** (a later backend PR). Do not use 037: Completion Plan v4 reserves 037 and 038 for Release 3. Use an integration-allocated filename for `EnableRlsOnLegacyTables`. For each of the 26 older application tables (rows 1 to 24, `role` and `user_role`) and for `migrations`, where present, it runs `ALTER TABLE public.<t> ENABLE ROW LEVEL SECURITY` and `REVOKE ALL ON TABLE public.<t> FROM PUBLIC`, plus a guarded `REVOKE ... FROM anon, authenticated` (the `IF EXISTS (SELECT 1 FROM pg_roles ...)` pattern from 029), skipping tables that don't exist. No `FORCE`, no policies, no `GRANT`. Add a spec asserting those three things, as `migration-release.spec.ts` does for 028. `down()` disables RLS. Leave `spatial_ref_sys` alone.
5. **Ade: apply to staging** with S02 step 7, smoke test (login, list, claim, message, found items), and re-run §2a: every application table should show `rls = t`, `forced = f`, `policies = 0`.
6. **Ade: production, in a quiet window:**
   1. Confirm the Data API is still off (step 2).
   2. Apply the integration-allocated RLS migration with `migrate-windows.md` (its own `$expect` list).
   3. Re-run §2. Run the smoke test against `api.trucycle.co.uk`.
7. **Ade: rotate the Supabase API keys** (S01 R8). The 2 Dec check found no `SELECT` grants on the core tables, so this is hygiene rather than a response to a known read, but the grants on other tables and for writes were not checked, and the key is designed to be shareable. Check that nothing breaks: neither repo uses them.
8. **Ade: record the rule** in the backend README or a review checklist: every new table's migration must `ENABLE ROW LEVEL SECURITY` and revoke from `anon`/`authenticated`, and no migration may `GRANT` to `anon` or `authenticated`. Never use `FORCE` while the backend relies on owner bypass.

The 2 Dec check already shows no `SELECT` for `anon`/`authenticated` on the 14 core tables, so the urgency is lower than §3 alone suggests. Steps 2 and 4 to 6 are still recommended as defence in depth: today a single missing grant is all that stands between the anon key and those tables.


## 6. Completion Plan v4 update — 5 December 2026

This is preparation for silo F decision D9, not approval to apply SQL. The recommended runtime-role transition and PostGIS preflight/rollback are in [database-hardening-decision.md](database-hardening-decision.md). The old suggestion to use migration 037 has been removed because that number is used by Release 3. Ask integration for every new number. Current live grants, table counts and settings still need the read-only checks above.
