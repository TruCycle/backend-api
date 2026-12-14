# Production migration from Windows PowerShell (runbook §2)

**Operator:** Ade. **Target:** Supabase project `zrqysqvfwdfwsougjdkj`, through the **session** pooler on port 5432.

Run these steps in this order, in **one** PowerShell window. The variables you set only exist in that window. Only §5 writes to the database. Nothing here merges or deploys anything.

## 0. Local Node

The CLI needs **Node 24.x** (`.node-version` is 24.18.0). Anything ≥ 22.12 and < 25 also works.

```powershell
node -v
```

If it doesn't print `v24.x` (or ≥ `v22.12`), install Node 24 LTS first, then open a new PowerShell window.

## 1. Fresh clone of the #11 branch

```powershell
Set-Location $HOME
git clone --branch uiadedo/sleepy-bardeen-hxi0z4 https://github.com/TruCycle/backend-api.git trucycle-release-backend
Set-Location trucycle-release-backend
git log -1 --format='%H %s'
git diff --stat 991bf81 HEAD -- . ':!doc'
Test-Path .env
```

- `git diff` must print **nothing**: the code must be identical to the gate-tested commit `991bf81`.
- `Test-Path .env` must print **False**. The CLI loads `.env` when one exists, and a stray `.env` could point it at another database.

## 2. Install dependencies

```powershell
Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue
npm ci --ignore-scripts --no-audit --no-fund
```

## 3. Supabase CA certificate

In Supabase, go to **Project Settings → Database → SSL Configuration → Download certificate**. Save the file as `$HOME\supabase-prod-ca.crt`.

```powershell
Test-Path "$HOME\supabase-prod-ca.crt"
```

## 4. Environment variables (this window only)

```powershell
$env:DB_HOST = 'aws-1-eu-west-2.pooler.supabase.com'
$env:DB_PORT = '5432'
$env:DB_USER = 'postgres.zrqysqvfwdfwsougjdkj'
$env:DB_NAME = 'postgres'
$env:DB_SSL = 'true'
$env:DB_LOGGING = 'false'
$env:NODE_EXTRA_CA_CERTS = "$HOME\supabase-prod-ca.crt"

# Password: typed at a hidden prompt, so special characters (%, $, quotes, backticks) need no escaping.
$sec = Read-Host 'Supabase DB password' -AsSecureString
$env:DB_PASS = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))

# The same connection for psql
$env:PGHOST = $env:DB_HOST
$env:PGPORT = $env:DB_PORT
$env:PGUSER = $env:DB_USER
$env:PGDATABASE = $env:DB_NAME
$env:PGPASSWORD = $env:DB_PASS
$env:PGSSLMODE = 'verify-full'
$env:PGSSLROOTCERT = "$HOME\supabase-prod-ca.crt"
```

Use `DB_PASS`, **not** `DB_PASSWORD`. The password is passed as a separate field, never inside a URL, so `%` needs no encoding. If you would rather paste it than use the prompt, use single quotes and double any `'` inside it: `$env:DB_PASS = 'PASTE_PASSWORD_HERE'`.

## 5. Pre-flight (read-only), then migrate

### 5a. Database state (psql)

```powershell
@'
SELECT count(*) AS ledger_rows FROM public.migrations;
SELECT name AS ledger_top FROM public.migrations ORDER BY "timestamp" DESC LIMIT 1;
SELECT count(*) AS new_tables_already_present FROM pg_tables
 WHERE schemaname = 'public' AND tablename IN ('auth_session','auth_rate_counter','auth_reset_email_counter','message_read_receipt','message_attachment','auth_email_outbox','found_item_observation','handoff_token','item_custody_event');
SELECT current_user;
'@ | Set-Content -Encoding ascii preflight.sql
psql -v ON_ERROR_STOP=1 -f preflight.sql
```

**Expect:**
- `ledger_rows` = **26**
- `ledger_top` = **EnhanceFoundItemsLocationAndImpact1700000000026**
- `new_tables_already_present` = **0**
- `current_user` = **postgres**

**Stop** if any value differs.

### 5b. Node connection check

The migration CLI hides connection errors, so check Node's TLS connection first:

```powershell
@'
const { Client } = require('pg');
const c = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER,
  password: process.env.DB_PASS, database: process.env.DB_NAME, ssl: true });
c.connect()
  .then(() => c.query('SELECT current_user AS u'))
  .then((r) => { console.log('OK', r.rows[0].u); return c.end(); })
  .catch((e) => { console.error('FAIL', e.message); process.exit(1); });
'@ | Set-Content -Encoding ascii conn-check.cjs
node conn-check.cjs
```

It must print `OK postgres`. If it prints `FAIL` with a certificate error, check `NODE_EXTRA_CA_CERTS` and the file from §3, and **stop**.

### 5c. Apply the migrations (the only write)

```powershell
$expect = 'AddGoogleAuthToUser1700000000027,FoundItemLifecycle1700000000028,CreateAuthSessions1700000000029,CreateAuthRateCounters1700000000030,CreateAuthResetEmailCounters1700000000031,CreateMessageReadReceipts1700000000032,CreatePrivateMessageAttachments1700000000033,AllowRefreshRateCounter1700000000034,CreateAuthEmailOutbox1700000000035,BackfillMessageReadReceipts1700000000036,CreateHandoffTokensAndCustodyEvents1700000000037'
npx ts-node -r tsconfig-paths/register ./src/scripts/run-migrations.ts --apply --expect $expect
$LASTEXITCODE
```

The CLI is called directly rather than through `npm run … -- …`, because PowerShell's npm shim can swallow `--`. Keep `$expect` in single quotes and pass it as a variable; unquoted commas would become a PowerShell array.

**Release 2 must be applied first.** `--expect` fails closed: it must match the pending list exactly, or nothing runs. If release 2's migrations (027–036) are not yet applied, apply them first in their own window, using release 2's list without `CreateHandoffTokensAndCustodyEvents1700000000037`. Then apply release 3 with `--expect CreateHandoffTokensAndCustodyEvents1700000000037` alone. Applying the full 027–037 list in one run is only for a ledger at 026 that is taking both releases together.

Release 3 alone, with the ledger at 036: `$expect = 'CreateHandoffTokensAndCustodyEvents1700000000037'`.

**Expect:** `Applied migrations:` followed by the 11 names (or the 1 name for release 3 alone), then `$LASTEXITCODE` = `0`.

**Apply 037 before deploying backend#18 (recommended).** While `HANDOFF_V2_ENABLED` is off, `/health/ready` does not require 037, so missing it does not fail readiness. With the flag on and 037 pending, readiness returns 503.

- `Pending migrations differ…`, `Another migration release owns the lock…` or any other message means **nothing ran**. Stop and report it.
- `Migration release failed; inspect restricted operational logs before retrying.` means **do not retry blind**. Run §6 to see what was applied, and report it.

## 6. Verify (read-only)

```powershell
@'
SELECT count(*) AS ledger_rows FROM public.migrations;
SELECT name AS ledger_top FROM public.migrations ORDER BY "timestamp" DESC LIMIT 1;
SELECT tablename, tableowner, rowsecurity FROM pg_tables
 WHERE schemaname = 'public' AND tablename IN ('auth_session','auth_rate_counter','auth_reset_email_counter','message_read_receipt','message_attachment','auth_email_outbox','found_item_observation','handoff_token','item_custody_event')
 ORDER BY tablename;
SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = 'postgres';
SELECT count(*) AS backfilled_read_receipts FROM public.message_read_receipt;
'@ | Set-Content -Encoding ascii verify.sql
psql -v ON_ERROR_STOP=1 -f verify.sql
```

**Expect:**
- `ledger_rows` = **37**
- `ledger_top` = **CreateHandoffTokensAndCustodyEvents1700000000037**
- **9 rows**, each with `tableowner = postgres` and `rowsecurity = t`
- `postgres | t` for `rolbypassrls`
- `backfilled_read_receipts` ≥ 0, roughly the number of existing direct messages

Proceed to runbook §3 (merge #11) only if all of these match.

## 7. Clear secrets from the window

```powershell
Remove-Item Env:DB_PASS, Env:PGPASSWORD
Remove-Variable sec
```

Then close the window.
