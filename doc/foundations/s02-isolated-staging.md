# S02: Isolated staging

**5 December 2026:** this is the original provisioning plan. Current Railway staging
uses a Postgres service, rather than the proposed Supabase project. Read the
[`current inventory and recovery supplement`](platform-recovery-evidence.md)
before following these steps; do not provision a duplicate database or treat the
Supabase-specific guard below as a validated Railway restore guard.

**Owner:** Ade. **Status:** plan only. Nothing here has been provisioned, deployed or changed.

Every step below is an **Ade action**, and each numbered action starts with **Ade:**. Values in `<angle brackets>` are placeholders. Never paste a real secret into a document, a chat or a commit.

## Target

| Piece | Production (today) | Staging (target) |
|---|---|---|
| Frontend | `trucycle.co.uk` | `staging.trucycle.co.uk`, Cloudflare Worker `trucycle-web-staging`, **behind Cloudflare Access** |
| API | `api.trucycle.co.uk`, Railway (Railpack, Node 24) | `api-staging.trucycle.co.uk`, a **separate Railway service** in a separate Railway environment |
| Database | Supabase `zrqysqvfwdfwsougjdkj` (Postgres 17, eu-west-2) | A **separate Supabase project** (Postgres 17, eu-west-2) with synthetic data only |
| Vision Worker | `imgrc` | `trucycle-vision-staging` (`workers/imgrc/wrangler.toml`, `[env.staging]`) with its own secret |
| Media | Cloudinary production environment | A separate Cloudinary product environment (or none: uploads stay disabled) |
| Email | Brevo/Resend production keys | A sandbox key or a restricted sender. Real users must never be emailed from staging. |

Isolation rule: **no credential, database, bucket or API key is shared between staging and production.** If a value is shared, a staging bug or leak becomes a production incident.

## Step 0. Confirm the current state (Ade, read-only)

There are two conflicting records of where staging stands:

- `web-frontend` `docs/cloudflare-staging.md` ("Hosted connection, 6 Nov 2026") says `staging.trucycle.co.uk` is deployed by Workers Builds behind Access, and uses `https://api-staging.trucycle.co.uk` on the Railway `staging` environment.
- The programme brief says `staging.trucycle.co.uk` currently points at an **old Railway staging service**.

Before you change anything, record:

1. **Ade:** In Cloudflare DNS for `trucycle.co.uk`: what `staging` and `api-staging` resolve to (Worker custom domain, CNAME to `*.up.railway.app`, or something else).
2. **Ade:** In Cloudflare Zero Trust → Access → Applications: whether an application covers `staging.trucycle.co.uk`, and its policy.
3. **Ade:** In Railway: every service and environment in the TruCycle project. For each staging service, record the **names** (not values) of its variables, and in particular **which project `DB_USER` (`postgres.<project-ref>`) and `DB_HOST` point at**. The pooler host is shared across projects in the region, so `DB_USER` is the one that tells you.
4. **Ade: Stop condition:** if any staging service's `DB_HOST`/`DB_USER` points at the production Supabase project (`zrqysqvfwdfwsougjdkj`), treat it as a production credential leak. Finish S02 first, then rotate the production DB password (S01, step R2).

## Step 1. Create the staging Supabase project (Ade)

1. **Ade:** Supabase → New project in the same organisation: name `trucycle-staging`, region **eu-west-2 (London)**, Postgres 17. Generate a strong database password (for example `openssl rand -hex 32`, letters and digits only) and save it **only** in your password manager as "Supabase staging DB password".
2. **Ade:** Project Settings → Database → **SSL Configuration → Download certificate**. Save it as `$HOME\supabase-staging-ca.crt`.
3. **Ade:** Note the **session pooler** host and user (Project Settings → Database → Connection string → Session pooler, port 5432). The user has the form `postgres.<staging-project-ref>`.
4. **Ade: Data API: turn it off.** Project Settings → Data API (API settings): disable the Data API, or remove `public` from the exposed schemas. Neither repository uses supabase-js or the anon key (checked: no `supabase` import in either `src/`). See [`rls-options.md`](rls-options.md).
5. **Ade:** Database → Extensions: enable `postgis` and `uuid-ossp` **in the same schema they use in production**. Check production read-only first:
   ```sql
   SELECT extname, extnamespace::regnamespace AS schema, extversion FROM pg_extension ORDER BY 1;
   ```

## Step 2. Bootstrap the staging schema (Ade)

The migrations **cannot build a working schema from empty**. `role` and `user_role` exist only because production once ran TypeORM `synchronize` (`doc/release/migration-rehearsal.md` §3, row 2a), and `run-migrations.ts` refuses an empty ledger ("Fresh databases require a separate bootstrap procedure"). So staging starts from a **schema-only copy of production** plus three reference tables that hold no personal data.

Do this **after** the production release migrations (027 to 036) are applied, so staging starts at ledger 36.

**Ade:** dump from production with `pg_dump`/`psql` **version 17**. PowerShell, one window:

```powershell
# Production: read-only dump. Set PG* for production as in doc/release/migrate-windows.md §4.
pg_dump --schema-only --no-owner --no-privileges --schema=public -f staging-schema.sql
pg_dump --data-only --no-owner --schema=public `
  -t public.migrations -t public.gamification_badge -t public.service_zone `
  -f staging-reference-data.sql
# Clear EVERY production PG* variable, not just the password, then close this window.
Remove-Item Env:PGPASSWORD, Env:PGUSER, Env:PGHOST, Env:PGPORT, Env:PGDATABASE, Env:PGSSLMODE, Env:PGSSLROOTCERT -ErrorAction SilentlyContinue
```

- **Never** dump data from `user`, `item`, `message` or any other table. Staging must contain only synthetic data.
- `role` rows are not copied. The API creates role rows on first registration (`auth.service.ts`, `roles.save`).

Then load it into staging, from a **new** PowerShell window. Set the `PG*` variables for the **staging** project, with `PGSSLROOTCERT` set to `$HOME\supabase-staging-ca.crt`.

**Ade: run this guard before any `psql -f`.** It refuses to continue unless the connection target is the staging project. It checks `PGUSER`, because the session pooler host (`aws-1-eu-west-2.pooler.supabase.com`) is shared by every project in the region, so only the user name (`postgres.<project-ref>`) tells the projects apart. It fails closed when `PGUSER` is unset. The only override is an explicit flag, and step 2 never needs it.

```powershell
$ProdRef    = 'zrqysqvfwdfwsougjdkj'
$StagingRef = '<staging-project-ref>'   # type the staging ref here
function Assert-StagingTarget {
  $override = $env:TRUCYCLE_ALLOW_PRODUCTION_TARGET -eq 'yes-I-mean-production'
  if ($override) {
    Write-Warning "TRUCYCLE_ALLOW_PRODUCTION_TARGET IS SET: the staging-only checks are OFF. Target: $env:PGUSER @ $env:PGHOST"
  }
  if ($env:PGSERVICE) { throw 'PGSERVICE is set. Unset it and use explicit PG* variables.' }
  if (-not $env:PGUSER) { throw 'PGUSER is not set. Set the staging PG* variables first.' }
  if ("$env:PGUSER $env:PGHOST" -match $ProdRef -and -not $override) {
    throw "PGUSER/PGHOST point at PRODUCTION ($ProdRef). Refusing."
  }
  if ($StagingRef -match '[<>]' -or $env:PGUSER -ne "postgres.$StagingRef") {
    if (-not $override) { throw "PGUSER is '$env:PGUSER', not 'postgres.$StagingRef'. Refusing." }
  }
  Write-Host "Target OK: $env:PGUSER @ $env:PGHOST" -ForegroundColor Green
  return $true
}
Assert-StagingTarget
```

Every load below is **gated** with `if (Assert-StagingTarget) { ... }`, so `psql` runs only if the guard returns. If the function is not defined in the window, the `if` fails with an error and `psql` does not run. Never write `Assert-StagingTarget; psql ...` on one line: PowerShell carries on to `psql` if the function is missing.

This snippet has not been rehearsed (no PowerShell was available where it was written). **Ade:** dry-run it once before you rely on it, in a scratch window with the guard block pasted and **no password set**:

```powershell
$env:PGUSER = 'postgres.zrqysqvfwdfwsougjdkj'
if (Assert-StagingTarget) { Write-Host 'GATED COMMAND RAN' }   # expect the refusal, and no 'GATED COMMAND RAN'
Remove-Item Env:PGUSER
if (Assert-StagingTarget) { Write-Host 'GATED COMMAND RAN' }   # expect 'PGUSER is not set', and no 'GATED COMMAND RAN'
```

```powershell
if (Assert-StagingTarget) { psql -v ON_ERROR_STOP=1 -f staging-schema.sql }
if (Assert-StagingTarget) { psql -v ON_ERROR_STOP=1 -f staging-reference-data.sql }
psql -c "SELECT count(*) AS ledger_rows FROM public.migrations"   # expect 36
```

If `staging-schema.sql` fails on an extension type (for example `geometry`), the extension is in a different schema from production. Fix step 1.5 and retry on a fresh project.

## Step 3. Create the staging API service on Railway (Ade)

1. **Ade:** Railway → TruCycle project → create (or reuse) an environment named **`staging`**. Add a service from GitHub `TruCycle/backend-api`, branch `main`, or a dedicated `staging` branch if you prefer to stage ahead of `main`. Build: Railpack, Node 24 (from `.node-version`).
2. **Ade:** Settings → Networking → custom domain **`api-staging.trucycle.co.uk`**. Add the CNAME Railway shows in Cloudflare DNS. Use DNS-only (grey cloud) first, until TLS issues.
3. **Ade:** Set the variables below. Mark every **secret** as sealed/secret in Railway.
4. **Ade:** Deploy. Check `GET https://api-staging.trucycle.co.uk/health/ready` returns 200, and confirm the release SHA it reports (if any) is the commit you expect.

### Staging API variables

| Variable | Kind | Staging value |
|---|---|---|
| `NODE_ENV` | config | `production` (same code paths as production) |
| `PORT` | config | Railway-provided |
| `ENABLE_DB` | config | `true` |
| `DB_HOST` | config | `<staging session pooler host>` |
| `DB_PORT` | config | `5432` |
| `DB_USER` | config | `postgres.<staging-project-ref>` |
| `DB_PASS` | **secret** | `<staging DB password>` |
| `DB_NAME` | config | `postgres` |
| `DB_SSL` | config | `true` |
| `DB_LOGGING` | config | `false` (required by the reset and outbox features) |
| `NODE_EXTRA_CA_CERTS` | config | Only if the production service uses it. Mirror the production mechanism. |
| `TYPEORM_SYNC` | config | `false` |
| `CORS_ORIGINS` | config | `https://staging.trucycle.co.uk` (never `*`) |
| `JWT_SECRET` | **secret** | `<new value from openssl rand -hex 64, staging only>` |
| `JWT_EXPIRES_IN` / `JWT_REFRESH_EXPIRES_IN` | config | Same as production |
| `AUTH_REFRESH_RETRY_GRACE_SECONDS` | config | `30` |
| `GOOGLE_CLIENT_ID` | config | Leave **blank** (Google sign-in disabled on staging), or a separate staging OAuth client |
| `FRONTEND_BASE_URL`, `APP_BASE_URL`, `LOGIN_URL` | config | `https://staging.trucycle.co.uk` (and `/login` for `LOGIN_URL`) |
| `BACKEND_BASE_URL` | config | `https://api-staging.trucycle.co.uk` |
| `BREVO_API_KEY` | **secret** | `<separate Brevo key>`, or blank. See the note below. |
| `RESEND_API_KEY` | **secret** | blank |
| `MAIL_FROM` | config | `"TruCycle Staging <no-reply@<staging sender domain>>"` |
| `SUPPORT_EMAIL` | config | `<staging support address>` |
| `CLOUDINARY_CLOUD_NAME` / `CLOUDINARY_API_KEY` | config | `<staging cloud name>` / `<staging key id>`, or blank |
| `CLOUDINARY_API_SECRET` | **secret** | `<staging Cloudinary secret>`, or blank (QR upload is then skipped) |
| `CLOUDINARY_QR_FOLDER`, `CLOUDINARY_MESSAGE_FOLDER`, `ITEM_QR_BASE_URL` | config | Staging folders and URL |
| `CLIMATIQ_API_KEY` | **secret** | Blank, or a separate key |
| `CLIMATIQ_EMISSION_FACTOR_ID`, `CLIMATIQ_API_URL`, `CO2_AVOIDED_METHOD_REFERENCE` | config | Same as production |
| `AUTH_RATE_LIMITS`, `AUTH_RESET_EMAIL_LIMITS` | config | Same JSON as production |
| `AUTH_RESET_EMAIL_LIMIT_KEY` | **secret** | `<new value from openssl rand -hex 32, staging only>`. Exactly 64 hex characters; `-hex 64` is too long and the API refuses it. |
| `AUTH_EMAIL_OUTBOX_ENABLED` | config | Same as production |
| `AUTH_EMAIL_OUTBOX_KEY` | **secret** | `<new value from openssl rand -hex 32, staging only>`. Exactly 64 hex characters, as above. |
| `SOCKET_*`, `VISION_REQUESTS_*`, `VISION_MAX_CONCURRENT_REQUESTS` | config | Same as production |
| `VISION_WORKER_URL` | config | `<trucycle-vision-staging workers.dev URL>`, or blank |
| `VISION_WORKER_SECRET` | **secret** | `<new value from openssl rand -hex 32>` (exactly 64 hex characters), identical to the staging Worker's |
| `MESSAGE_ATTACHMENTS_ENABLED` | config | Same as the planned production value |
| `FOUND_ITEM_LIFECYCLE_SWEEP_ENABLED` | config | `true` on one staging replica only, for the rehearsal |
| `OSM_*`, `NEARBY_ITEM_ALERT_*`, `REWARD*`, `MONTHLY_CO2_SAVINGS_GOAL_KG`, `PASSWORD_RESET_OTP_EXPIRES_MINUTES` | config | Same as production |
| `APP_RELEASE_SHA` | config | Leave unset (Railway supplies `RAILWAY_GIT_COMMIT_SHA`) |

**Email note.** Staging must not email real people. Either use a separate Brevo sub-account whose sending is limited to an allowlist of tester addresses, or leave both email keys blank and read verification codes from the restricted logs or the outbox table. Do not reuse the production Brevo key.

## Step 4. Staging frontend Worker (Ade)

The scaffold already exists in `web-frontend` (`workers/staging-web/`, `scripts/build-staging.mjs`, `docs/cloudflare-staging.md`). **Ade:** in Cloudflare → Workers → `trucycle-web-staging` → Settings → **Build variables**, set:

| Variable | Kind | Value |
|---|---|---|
| `STAGING_API_ORIGIN` | config | `https://api-staging.trucycle.co.uk` |
| `STAGING_WS_ORIGIN` | config | `wss://api-staging.trucycle.co.uk` |
| `STAGING_RESOURCE_ISOLATION_CONFIRMED` | config | `isolated-staging-only` (only once steps 1 to 3 are true) |
| `STAGING_CLOUDINARY_CLOUD_NAME`, `STAGING_CLOUDINARY_UPLOAD_PRESET` | config (public in the bundle) | Staging cloud and preset, or unset |
| `STAGING_CLOUDINARY_ISOLATION_CONFIRMED` | config | `isolated-staging-only`, only with a separate Cloudinary environment |
| `STAGING_POSTHOG_PROJECT_TOKEN`, `STAGING_POSTHOG_ISOLATION_CONFIRMED` | config (public) | A separate EU PostHog project, or unset |
| `STAGING_MESSAGE_ATTACHMENTS_ENABLED` | config | Match the API |
| `VITE_VISION_WORKER_URL` | config (public), legacy | Don't set it. `src/` no longer reads it (the API calls the Worker), and `scripts/build-staging.mjs` forces it to empty for staging builds anyway. |

No `VITE_*` secret may ever be set here. See [`s01-secrets-register.md`](s01-secrets-register.md).

Keep `workers_dev: false` and `preview_urls: false` in `workers/staging-web/wrangler.json`, so the Worker can't be reached around Access. Attach the custom domain `staging.trucycle.co.uk` to `trucycle-web-staging` **only after step 5 is in place**.

## Step 5. Cloudflare Access in front of staging (Ade)

1. **Ade:** Zero Trust → Access → Applications → Add → **Self-hosted**. Name: `TruCycle staging`. Domain: `staging.trucycle.co.uk`, path empty (covers every path, assets and deep links). Session duration: 24 hours.
2. **Ade:** Identity: One-time PIN to email, plus Google if you already use it as an IdP.
3. **Ade:** Policy `Allow testers`: Action **Allow**. Include **Emails**: an explicit list, with no domain wildcards and no "Everyone".
   - Ade (owner)
   - Each active developer working on `web-frontend` or `backend-api`, by individual email
   - Each named QA tester for the current release, by individual email, removed when their test round ends
4. **Ade:** No other policy, so everyone else is denied by default. Review the list at every release, and remove leavers the same day.
5. **Ade:** Check: in a private window, `https://staging.trucycle.co.uk/login` shows the Access login, and an address not on the list is refused.

**The API is not covered by this Access app.** `api-staging.trucycle.co.uk` is called cross-origin by the browser with a bearer token, so putting Access on it needs a cookie, preflight and socket design (see `web-frontend` `docs/cloudflare-staging.md` step 5). Until that design exists, the API is protected by its own auth, by CORS locked to the staging origin, and by holding **only synthetic data**. That last point is why step 2 must never copy user rows.

## Step 6. Staging Vision Worker (Ade, optional)

Only after the Vision Worker PR is merged ([TruCycle/web-frontend#28](https://github.com/TruCycle/web-frontend/pull/28)):

**Ade**, from the `web-frontend` repository root (wrangler is pinned to 4.161.0 by the `vision:*` scripts in #28):

```powershell
openssl rand -hex 32   # exactly 64 hex characters; the Worker and the API reject any other length
npm run vision:wrangler -- secret put VISION_WORKER_SECRET --config workers/imgrc/wrangler.toml --env staging   # paste the staging value at the prompt
npm run vision:deploy:staging
```

**Ade:** set the same value as the staging API's `VISION_WORKER_SECRET`, and set the API's `VISION_WORKER_URL` to the Worker's URL.

## Step 7. Applying migrations to staging (Ade)

**Ade:** use exactly the pattern in [`../release/migrate-windows.md`](../release/migrate-windows.md), with these changes:

| migrate-windows.md | Staging |
|---|---|
| §1 clone branch | The branch/commit you are about to release. `Test-Path .env` must still be `False`. |
| §3 CA file | `$HOME\supabase-staging-ca.crt` |
| §4 `DB_HOST` / `DB_USER` | Staging session pooler host / `postgres.<staging-project-ref>` |
| §4 password prompt | Label it `'Supabase STAGING DB password'`, so you can't confuse the windows |
| §5a expectations | The staging ledger count and top name **before** this release (36 / `BackfillMessageReadReceipts1700000000036` right after the bootstrap) |
| §5c `$expect` | Only the new migrations in this release, in order |
| §6 | Same checks against staging |
| §7 | Same: clear the secrets and close the window |

Release order from now on: **staging first, then production**. A migration goes to production only after it has applied cleanly on staging and the staging smoke test has passed. **Ade:** in the migration window, after §4 has set `PGUSER` from `DB_USER`, paste the guard block from step 2 (it is not defined in a new window) and check `if (Assert-StagingTarget) { 'ok' }` prints `ok` before running §5. In §5c, run the apply command **inside** the guard too, not after it:

```powershell
if (Assert-StagingTarget) {
  npx ts-node -r tsconfig-paths/register ./src/scripts/run-migrations.ts --apply --expect $expect
  $LASTEXITCODE
}
```

`run-migrations.ts` connects with `DB_HOST`/`DB_USER`, and §4 sets `PGUSER` from `DB_USER`, so the guard checks the same target. Don't change one without the other. Don't rely on `DB_HOST`: the session pooler host is the same for staging and production, so only `DB_USER` (`postgres.<project-ref>`) identifies the project.

## Step 8. Smoke test (Ade or a named tester)

1. **Ade or tester:** Access: an anonymous user is blocked, and a tester gets in.
2. **Ade or tester:** Register a synthetic user (`tester+<n>@<your domain>`), verify, log in, refresh, log out.
3. **Ade or tester:** List an item (photo only if staging Cloudinary is configured), claim it as a second synthetic user, and message between them.
4. **Ade or tester:** In the browser devtools Network tab, confirm there are **no requests** to `api.trucycle.co.uk`, the production Cloudinary cloud, or the production PostHog project.
5. **Ade or tester:** Confirm the new rows appear in the **staging** Supabase project and not in production.

## Step 9. Retire the old Railway staging service (Ade)

Do this only after step 8 passes, and leave a 7-day soak in between.

1. **Ade: Inventory.** From step 0, list everything that points at the old service: DNS records, `CORS_ORIGINS` on any API, frontend build variables, the Vision Worker staging URL, uptime monitors, bookmarks and docs.
2. **Ade: Repoint.** Move each item to the new service, or delete it.
3. **Ade: Freeze.** Remove the old service's custom domain, then scale it to zero replicas (or suspend it). Leave it like that for 7 days, and watch for anyone reporting breakage.
4. **Ade: Delete.** Remove the service. If it had its own database plugin or volume, delete that too, after confirming it holds no data you need. Normally staging data is disposable.
5. **Ade: Rotate whatever it shared.** Any secret the old service held that is also a production secret (DB password, `JWT_SECRET`, Brevo, Cloudinary, Climatiq, Vision) must be rotated in production. Follow the order in [`s01-secrets-register.md`](s01-secrets-register.md). Assume it was shared unless step 0 proved otherwise.
6. **Ade:** Update `web-frontend` `docs/cloudflare-staging.md` ("Hosted connection") to the new state.

## Ade's ordered checklist

1. **Ade:** Step 0: record the current DNS, Access and Railway state, and check the old staging `DB_USER`/`DB_HOST`.
2. **Ade:** Step 1: create the Supabase staging project, turn the Data API off, and enable the extensions.
3. **Ade:** Step 2: bootstrap the schema from a schema-only production dump plus the three reference tables, with every `psql -f` gated by `Assert-StagingTarget`.
4. **Ade:** Step 3: create the Railway `staging` API service and variables.
5. **Ade:** Step 5: create the Cloudflare Access app (before step 4 attaches the domain).
6. **Ade:** Step 4: set the staging Worker build variables, attach the domain, and build.
7. **Ade:** Step 6: optionally, deploy the staging Vision Worker.
8. **Ade:** Step 8: smoke test.
9. **Ade:** Step 9: retire the old service after a 7-day soak, and rotate any shared secrets.
10. **Ade:** From now on, apply migrations with step 7 on staging before production.
