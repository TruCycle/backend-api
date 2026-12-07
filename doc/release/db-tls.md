# Turning on TLS between the API and the database

**Why:** production runs with `DB_SSL=false`, so traffic between Railway and Supabase (queries, results and the database login) is not encrypted.

**Owner:** Ade. Nothing here changes on its own. TLS stays off until `DB_SSL=true` is set.

**Status (4 Dec 2026): TLS is on in production.** See [Record](#record).

## What the code does

| `DB_SSL` | `DB_SSL_CA` | Connection |
|---|---|---|
| not `true` | anything | No TLS. Same as today. |
| `true` | unset | TLS. The server certificate must be signed by a CA in the system store. |
| `true` | PEM certificate | TLS. The server certificate must be signed by that CA, and its name must match `DB_HOST`. |

- Certificate checks are never turned off (`rejectUnauthorized: true`). If the certificate doesn't verify, the API doesn't connect. It never falls back to plain text.
- A `DB_SSL_CA` that isn't a PEM certificate stops startup when `DB_SSL=true`. The message doesn't repeat the value.
- At startup the API logs one line under `[Database]`:
  - `Database TLS: off (DB_SSL is not "true"); database traffic is not encrypted.`
  - `Database TLS: on; server certificate verified against DB_SSL_CA.`
  - `Database TLS: on; server certificate verified against the system CA store.`
- `npm run db:tls-check` takes no arguments, so `npm run` is safe in PowerShell here.
- The operator scripts (`run-migrations`, `reset-credentials`, `notify-credential-reset`) use the same settings. When `DB_SSL_CA` is set, they don't need `NODE_EXTRA_CA_CERTS`.
- `DB_HOST` must be a host name, not an IP address. The `pg` driver only checks the certificate name for host names. Production uses `aws-1-eu-west-2.pooler.supabase.com`.

`DB_SSL_CA` is the public Supabase CA certificate (Supabase → **Project Settings → Database → SSL Configuration → Download certificate**). It is not a secret. You already have it as `$HOME\supabase-prod-ca.crt`.

## 1. Deploy the code with TLS still off

1. Merge the PR. Railway redeploys production.
2. In the Railway logs for the new deployment, find `Database TLS: off`. Nothing else changes.

## 2. Staging

Staging uses Railway's own Postgres over Railway's private network, not Supabase, so it can't test the Supabase certificate. It checks the new build:
1. Deploy the branch to the staging API, with no change to `DB_SSL`.
2. Check the `[Database]` line, and that `https://api-staging.trucycle.co.uk/health/ready` returns 200.

The Supabase certificate is tested in step 3, read-only, against production itself.

## 3. Read-only TLS check against production (Ade, PowerShell)

Follow `credential-reset-windows.md` steps 1 to 3: Node, a checkout of `main` that includes this change, `railway link` to the production backend, and loading the `DB_*` variables. Then, in the same window:

```powershell
Remove-Item Env:NODE_EXTRA_CA_CERTS -ErrorAction SilentlyContinue
$env:DB_SSL = 'true'
$env:DB_SSL_CA = Get-Content -Raw "$HOME\supabase-prod-ca.crt"
npm run db:tls-check
$LASTEXITCODE
```

**Expect:**
- `Target database: postgres on aws-1-eu-west-2.pooler.supabase.com:<the production port>`
- `Database TLS: on; server certificate verified against DB_SSL_CA.`
- `TLS check passed: connected with TLSv1.3 (or TLSv1.2) and a verified server certificate (read-only SELECT 1).`
- `$LASTEXITCODE` = `0`.

It connects once with exactly the settings the API will use, runs `SELECT 1` and disconnects. It changes nothing.

**If it fails, don't go on.** Send Claude the `code`:
- **`ERR_TLS_CERT_ALTNAME_INVALID`:** `DB_HOST` doesn't match the certificate.
- **`SELF_SIGNED_CERT_IN_CHAIN` / `UNABLE_TO_VERIFY_LEAF_SIGNATURE`:** wrong CA file.
- **`SERVER_NO_TLS`:** the server doesn't accept TLS on that port.

## 4. Turn TLS on in production (Ade, Railway → production → backend → Variables)

1. Copy the certificate as one line:

   ```powershell
   (Get-Content -Raw "$HOME\supabase-prod-ca.crt").Trim() -replace "`r?`n", '\n' | Set-Clipboard
   ```

2. Add `DB_SSL_CA` and paste the value. Multi-line also works if you paste the file contents in the Raw Editor.
3. Set `DB_SSL` to `true`.
4. Deploy, and wait until it is **Active**.
5. Check:
   - The logs show `Database TLS: on; server certificate verified against DB_SSL_CA.` and no database connection errors.
   - `https://api.trucycle.co.uk/health/ready` returns **200**.
   - Sign in and open the listings once.

## Rollback

Railway → production → backend → Variables → set `DB_SSL` to `false` → deploy. You can leave `DB_SSL_CA` as it is: it is ignored while `DB_SSL` is off. Or redeploy the previous deployment.

## Later

After a clean week, turn on **Enforce SSL on incoming connections** in Supabase (Project Settings → Database). It refuses unencrypted connections from anywhere. Do this only once every client (API, operator scripts, any other tools) connects with TLS.

## Record

**4 Dec 2026, production (Ade):**
- **01:15** This change was merged (#30).
- **Set the variables** on the production backend service:
  - `DB_SSL_CA` = the public Supabase Root 2021 CA, from the Supabase dashboard's certificate link. It was pasted as one line with literal `\n` (1,388 characters).
  - `DB_SSL` = `true`.
- **02:28** Deployed. The deploy log shows `Database TLS: on; server certificate verified against DB_SSL_CA.`, and `/health/ready` returned 200.
- **Step 3 (`npm run db:tls-check`) was not run.** Other evidence that the pooler certificate verifies against this CA:
  - **3 Dec, 17:28:** the credential-notice dry run connected with `DB_SSL=true`, with `NODE_EXTRA_CA_CERTS` pointing at the same CA file and `DB_HOST` set to the production pooler host.
  - **4 Dec, 02:28:** the deployed API itself connected and passed readiness with `rejectUnauthorized: true` against `DB_SSL_CA`. An unverified certificate would have stopped it from connecting at all.

**Still open:** "Enforce SSL on incoming connections" in Supabase, after a clean week (see Later).
