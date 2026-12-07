# D9: database hardening preparation

Prepared 5 December 2026 for silo F, DEP-292 and DEP-293. Owner and decision maker: Ade. Source: [Completion Plan v4](https://app.notion.com/p/42ddcc63d27581fca28ac64490c0822e) and its [second-team handover](https://app.notion.com/p/42ddcc63d27581fb832bf04177ec53ce).

Status: recommendation only. No live database inspection, migration, role, grant, extension or environment change has been performed. The recorded count of 28 is historical; use the live inventory in [RLS options §2](rls-options.md#2-read-only-checks-ade-production-and-staging). Never close either package on this document alone.

## Decision to request

1. Disable the Supabase Data API for both projects after confirming no consumer depends on it; revoke unused public API grants. Add deny-by-default RLS to application tables through an integration-allocated migration. This is defence in depth, not evidence that a leak occurred.
2. Separate the migration owner from the API login. Move the API to a dedicated non-owner, non-superuser role with no role creation, database creation, replication or RLS bypass. Because the API authenticates users itself, do not use `auth.uid()` policies: the API database session has no Supabase user identity.
3. Give that runtime role explicit privileges for the operations actually used, plus explicitly scoped RLS policies where RLS is enabled. Policies allowing API-wide reads/writes do not enforce per-user isolation; NestJS authorization remains responsible for that boundary. Restrict policies to the runtime role, never PUBLIC/anon/authenticated. Validate this design before changing the current runtime role.
4. Move PostGIS only if the installed version and Supabase support a tested relocation/upgrade path. Do not change extension catalog flags to force a move. Defer with a dated decision if it cannot be rehearsed safely.

Ade records approve/reject/defer, date, approver and review date for each decision. No new environment variable is required by this proposal: a later approved role switch changes the existing DB_USER/DB_PASS settings privately. Integration must approve that switch and allocate migration numbers; 037 and 038 are already assigned to Release 3.

## Runtime role preparation

Inventory tables, schemas, owners, sequences, functions, existing grants and policies in both environments. Include the newer auth, handoff, message and rate-limit tables, not only the historical list. Verify whether the app calls privileged functions, creates extensions, runs schema synchronization or migrations on startup. Keep TYPEORM_SYNC off; migrations must use the separate owner connection. Check effective privileges inherited through memberships and PUBLIC grants as well as direct grants.

Prepare an explicit privilege matrix per object: SELECT, INSERT, UPDATE and DELETE only where the app needs them; sequence USAGE where defaults require it; EXECUTE only for required functions; schema USAGE without CREATE. The runtime role must not own tables, inherit an owner role or have BYPASSRLS. Migration credentials must never be installed in the serving API. Review SECURITY DEFINER functions and their fixed search_path before relying on this boundary. A blanket ALL on every schema is not least privilege.

On an isolated staging clone, create the proposed role and policies together, then prove login/refresh/reset, listing/claim/collection, found-item lifecycle, messaging/notifications, partner scans, rewards and scheduled jobs still work. Verify denied DDL, unrelated schemas, API roles and other roles. Test new-table defaults under the migration owner so a later migration cannot accidentally reopen the Data API. Include RLS tables that currently have zero policies: a non-owner without bypass sees zero rows until its scoped policy exists.

Record expected and actual results, object counts and role capability booleans; never record credentials, hashes or user rows. Production waits for independent security review, green CI on the change commit, staging evidence and Ade's release approval.

Rollback: retain the previous working role privately during the agreed rollback window. If the new role fails smoke checks, stop promotion and restore the previous DB_USER/DB_PASS through the approved platform workflow, redeploy and check /health/ready plus login. Preserve data and additive schema. Do not delete policies or the role while a serving instance uses them. Remove the old login only after the soak and Ade's approval. Document the period of restored broad privileges.

## PostGIS preflight

Read-only inventory (safe to run separately on each project):

```sql
SELECT e.extname, e.extversion, n.nspname AS schema, e.extrelocatable
FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
WHERE e.extname IN ('postgis', 'postgis_topology', 'postgis_raster');
SHOW search_path;
```

Also capture the installed Postgres version, dependent views/functions/types/indexes, extension-owned objects, schema-qualified `public` references and actual query plans for spatial queries. The code contains spatial column types and functions, so changing search_path alone is not proof of compatibility. Ask Supabase which relocation or upgrade path is supported for this exact installed version. `extrelocatable = false` is a stop condition for a simple ALTER EXTENSION SET SCHEMA; do not edit pg_extension to bypass it or drop PostGIS with CASCADE.

Rehearse on a disposable restore with synthetic records and the proposed runtime role. Test migrations from empty and restored databases, spatial serialization, nearby-item and partner queries, index usage and the complete smoke test. A new schema must grant the runtime role only the required USAGE/function/type access. Avoid writable schemas in privileged function search paths.

Promotion requires a verified off-volume backup, a timed restore rehearsal, a supported forward and reverse procedure for the exact version, an integration-allocated migration if needed and Ade's maintenance-window approval. Capture versions, schema names, elapsed time and test outcomes, not production data.

Rollback: use the rehearsed reverse relocation/upgrade only when the provider supports it and dependent objects were verified. Otherwise stop before production; prepare recovery into a separate isolated database from the pre-change backup, verify it, and obtain approval for any application connection cutover. Never restore over production or discard writes to make a rollback appear successful. Define the acceptable recovery point and handling of writes after the backup before choosing this path.

## Evidence still required

- Live table/grant/role and Data API inventory, with date and environment.
- Ade's D9 decision and integration's migration allocations.
- Privilege matrix, reviewed policies and isolated staging results.
- Supabase's version-specific PostGIS procedure and its rollback rehearsal.
- Off-volume recovery evidence and approved release/rollback window.

The secrets register is a names-only inventory in the checked-out main revision; current provider access lists and rotation completion remain unverified. This preparation does not prove S01/S02 completion or authorize deleting the 2 December dump.
