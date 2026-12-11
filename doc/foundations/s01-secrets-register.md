# S01: Secrets register

**Owner of every secret:** Ade, unless a row says otherwise. **Status:** register and procedures. No value appears anywhere in this file. What has been done is listed in [Progress](#progress).

Sources: the variable names were collected by grepping `backend-api` `src/` and `.env.example`, `web-frontend` `src/`, `.env.example`, `workers/` and `scripts/build-staging.mjs` (state of `main`, 2 Dec 2026). Platform credentials (dashboard logins, API tokens) are added from the production facts.

**Secret** means disclosure lets someone act as TruCycle or read user data. **Config** means it is safe to see, though some config is still not meant to be published.

## Progress

| Date | What | Done by |
|---|---|---|
| 3 Dec 2026 | `JWT_SECRET` rotated on production after the credential reset (`doc/release/credential-reset.md`, Record) | Ade |
| 4 Dec 2026 | Database TLS on in production: `DB_SSL=true` with `DB_SSL_CA` (`doc/release/db-tls.md`, Record) | Ade |
| 4 Dec 2026 | R1 step 2, in part: `VITE_CLOUDINARY_API_SECRET` deleted from the offline "Trucycle Staging" Railway service (production environment). No build ever read it (§4). Still to do: `VITE_CLOUDINARY_API_KEY` and any other build environment that has either variable; the optional rotation (R1 steps 4 to 7). | Ade |
| 4 Dec 2026 | R9, in part: a former developer's access to Railway removed | Ade |

## 1. Backend API (Railway service, production and staging)

All values are stored as **Railway service variables**, sealed for secrets. Each environment (production, staging) has its own values, and **no secret value is shared between them** (see [`s02-isolated-staging.md`](s02-isolated-staging.md)).

| Variable | Kind | Used for | Blast radius if leaked | Rotation |
|---|---|---|---|---|
| `DB_PASS` | **secret** | Supabase Postgres password for `postgres.<ref>` | **Full read and write of every table**, including users, messages and attachments. This role bypasses RLS. | R2 |
| `JWT_SECRET` | **secret** | Signs access and refresh JWTs (`common/security/jwt-options.ts`, at least 32 bytes) | Forge a session for any user, including admins. This is reduced, not removed, because sessions are also checked against `auth_session` rows. | R3. **Logs everyone out.** |
| `CLOUDINARY_API_SECRET` | **secret** | Server-side signed Cloudinary calls (QR PNG upload in `qr-image.service.ts`) | Upload, overwrite or **delete any media** in the account, and run up usage costs | R1 |
| `CLOUDINARY_API_KEY` | config (paired with the secret) | Cloudinary key id | None on its own | Rotated with R1 |
| `BREVO_API_KEY` | **secret** | Transactional email (preferred provider) | Send email as TruCycle (phishing risk), and read sending logs and contacts | R5 |
| `RESEND_API_KEY` | **secret** | Fallback email provider | As Brevo | R5 |
| `CLIMATIQ_API_KEY` | **secret** | CO2 estimates | Quota and cost abuse. No user data. | R6 |
| `VISION_WORKER_SECRET` | **secret** | Bearer token the API sends to the Vision Worker. 64 lowercase hex characters. | Call Workers AI on TruCycle's Cloudflare bill | R4 |
| `AUTH_RESET_EMAIL_LIMIT_KEY` | **secret** | HMAC key for per-email reset counters | Lets an attacker link counter rows to email addresses. Low. | R7 |
| `AUTH_EMAIL_OUTBOX_KEY` | **secret** | Key for auth email outbox payloads | Read or forge queued verification and reset payloads | R7. **Drain the outbox first.** |
| `DB_HOST`, `DB_USER`, `DB_PORT`, `DB_NAME`, `DB_SSL` | config (sensitive) | Connection target | Useful to an attacker only together with `DB_PASS` | - |
| `DB_SSL_CA` | config (public) | PEM of the CA that signs the database server certificate (Supabase project CA). Used only with `DB_SSL=true`. See `doc/release/db-tls.md`. | None. It is a public certificate. | - |
| `GOOGLE_CLIENT_ID` | config (public) | Verifies Google ID tokens (`verifyIdToken`). No client secret is used. | None. It also appears in the browser. | - |
| `CORS_ORIGINS`, `FRONTEND_BASE_URL`, `APP_BASE_URL`, `BACKEND_BASE_URL`, `LOGIN_URL`, `MAIL_FROM`, `SUPPORT_EMAIL`, `ITEM_QR_BASE_URL`, `VISION_WORKER_URL`, `CLIMATIQ_API_URL`, `CLIMATIQ_EMISSION_FACTOR_ID`, `CO2_AVOIDED_METHOD_REFERENCE`, `LISTING_CO2_CATALOG_ENABLED`, `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_QR_FOLDER`, `CLOUDINARY_MESSAGE_FOLDER`, `OSM_*`, `JWT_EXPIRES_IN`, `JWT_REFRESH_EXPIRES_IN`, `AUTH_REFRESH_RETRY_GRACE_SECONDS`, `AUTH_RATE_LIMITS`, `AUTH_RESET_EMAIL_LIMITS`, `AUTH_EMAIL_OUTBOX_ENABLED`, `SOCKET_*`, `VISION_REQUESTS_*`, `VISION_MAX_CONCURRENT_REQUESTS`, `MESSAGE_ATTACHMENTS_ENABLED`, `FOUND_ITEM_LIFECYCLE_SWEEP_ENABLED`, `NEARBY_ITEM_ALERT_*`, `REWARD*`, `MONTHLY_CO2_*`, `PASSWORD_RESET_OTP_EXPIRES_MINUTES`, `NODE_ENV`, `PORT`, `ENABLE_DB`, `TYPEORM_SYNC`, `DB_LOGGING`, `APP_RELEASE_SHA` | config | Behaviour and limits | None | - |

Names read in code but missing from `.env.example`: `LOGIN_URL`, `SUPPORT_EMAIL`, `OSM_SEARCH_URL`, `OSM_REVERSE_URL`, `OSM_TIMEOUT_MS`, `OSM_MAX_CONCURRENT_REQUESTS`, `OSM_USER_AGENT`, `MESSAGE_ATTACHMENTS_ENABLED`, `PASSWORD_RESET_OTP_EXPIRES_MINUTES`, `CO2_AVOIDED_METHOD_REFERENCE`, `MONTHLY_CO2_GOAL_KG` (legacy alias). All are config. Add them to `.env.example` in a later code PR.

## 2. Frontend (Railway/Cloudflare build variables)

**Every `VITE_*` variable is public.** Vite replaces each `import.meta.env.VITE_X` reference with the literal value **at build time**, so the value is written into the JavaScript that every visitor downloads. There is no such thing as a secret `VITE_` variable. Only names prefixed `VITE_` reach the bundle; anything without the prefix stays on the build machine.

| Variable | Kind | Notes |
|---|---|---|
| `VITE_API_BASE_URL`, `VITE_WS_URL`, `VITE_DEFAULT_SEARCH_POSTCODE` | config (public) | |
| `VITE_CLOUDINARY_CLOUD_NAME`, `VITE_CLOUDINARY_UPLOAD_PRESET`, `VITE_CLOUDINARY_FOLDER` | config (public) | The unsigned preset name lets **anyone** upload into the account. This is replaced by signed uploads; see §4. |
| `VITE_GA_MEASUREMENT_ID`, `VITE_META_PIXEL_ID`, `VITE_ENABLE_META_PIXEL_SDK` | config (public) | |
| `VITE_POSTHOG_PROJECT_TOKEN`, `VITE_POSTHOG_HOST` | config (public by design) | PostHog project tokens are write-only ingestion keys |
| `VITE_GOOGLE_CLIENT_ID` | config (public) | Must match the backend `GOOGLE_CLIENT_ID` |
| `VITE_ENABLE_SMART_SPOT`, `VITE_ENABLE_PHOTO_CUTOUT`, `VITE_MESSAGE_ATTACHMENTS_ENABLED` | config | Feature flags |
| `VITE_VISION_WORKER_URL` | config (public), legacy | Not read by `src/` on `main`: the browser no longer calls the Vision Worker, the API does (`VISION_WORKER_URL`). `scripts/build-staging.mjs` blanks it for staging builds. If it is still set in a production build environment, it only publishes the Worker's URL (the Worker now needs the bearer secret). **Ade:** remove it from the build environments in R1 step 1 while you are there. |
| **`VITE_CLOUDINARY_API_SECRET`** | **secret in the wrong place. Remove it.** | See §4 |
| **`VITE_CLOUDINARY_API_KEY`** | Remove it | Not read by code. Remove it with the secret. |
| `STAGING_*` (Cloudflare staging Worker build variables, see `scripts/build-staging.mjs`) | config | The staging build strips every inherited `VITE_*` and sets an allowlist |

## 3. Workers and platform credentials

| Credential | Kind | Where stored | Blast radius | Rotation |
|---|---|---|---|---|
| `VISION_WORKER_SECRET` on Worker `imgrc` (production) and `trucycle-vision-staging` | **secret** | Cloudflare Worker secret (`wrangler secret put`) | As the API row | R4 |
| Supabase dashboard login (org owner) | **secret** | Password manager, plus MFA | **Everything**: the DB, backups, project deletion | Enforce MFA. Review members quarterly. |
| Supabase `anon`/publishable key | config, but see note | Supabase dashboard | Whatever `anon` is granted, through the Data API, on any table without RLS. A read-only check on production (2 Dec 2026) found **no `SELECT`** for `anon` or `authenticated` on 14 core tables (`user`, `message`, `address` and others), so it reads none of them today. A future grant would change that at once, which is why the Data API goes off first (README step 1). See [`rls-options.md`](rls-options.md). | R8 |
| Supabase `service_role`/secret key | **secret** | Supabase dashboard only. Not used by either repo. | Bypasses RLS over the Data API: full read and write | R8 |
| Supabase CA certificate | public | `$HOME\supabase-*-ca.crt` | None | - |
| Railway account and project tokens | **secret** | Password manager, plus MFA | Read every variable above, deploy arbitrary code | Revoke unused tokens. Enforce MFA. |
| Cloudflare account and API tokens (Workers Builds, DNS) | **secret** | Password manager, plus MFA | DNS hijack of `trucycle.co.uk`, Worker takeover | Scope tokens to the minimum. Revoke unused ones. |
| GitHub `TruCycle` org admin, deploy integrations | **secret** | GitHub | Push code that Railway or Cloudflare auto-deploys | Require MFA and branch protection on `main` |
| Cloudinary console login | **secret** | Password manager, plus MFA | All media | - |
| Brevo / Resend console logins | **secret** | Password manager, plus MFA | Sending domain reputation, contact data | - |
| Google Cloud project (OAuth client) | **secret** | Google account, plus MFA | Edit authorised origins for Google sign-in | - |
| Domain registrar for `trucycle.co.uk` | **secret** | Password manager, plus MFA | Total takeover | Registrar lock on |

## 4. Remove `VITE_CLOUDINARY_API_SECRET` from the frontend

**What the code shows.** `VITE_CLOUDINARY_API_SECRET` and `VITE_CLOUDINARY_API_KEY` were added to `web-frontend/.env.example` (as empty lines) in commit `847199e` and removed in `ce466e3` the same day. **No source file in any branch has ever read either variable.** No file uses `import.meta.env` without a property name, which would pull in every variable. Uploads use an **unsigned upload preset** (`ListItemDialog.tsx`: `upload_preset`, cloud name, folder). So, if the value is still set in a hosting build environment, it is most likely **not** in today's bundle. But:

- one future line that reads `import.meta.env.VITE_CLOUDINARY_API_SECRET` would ship it to every visitor, with no warning, and
- it can't be ruled out that an older deployed build, a fork or a developer's local build included it.

So treat the current Cloudinary secret as **possibly exposed**, and rotate it.

**What replaces it: signed uploads through the backend** (a later code change, outlined here):

1. **Developer:** Add `POST /uploads/signature` to the API. It requires login and is rate-limited per account. It returns `{ timestamp, signature, api_key, cloud_name, folder, public_id_prefix, allowed_formats, max_bytes }`. The signature is computed server-side with `CLOUDINARY_API_SECRET` (Cloudinary's `api_sign_request`), over the exact parameters the client may send.
2. **Developer:** The frontend uploads the file **directly to Cloudinary** with those fields, so the image never passes through the API. The secret never leaves Railway.
3. **Developer:** Switch the Cloudinary upload preset to **Signed** mode, or delete the unsigned preset, so that the preset name in the bundle alone can no longer upload.
4. **Developer:** Remove `VITE_CLOUDINARY_UPLOAD_PRESET` from the frontend.

### Procedure R1: Cloudinary (Ade)

1. **Ade: Find every place the variable is set.** Railway frontend service → Variables. Cloudflare → Workers → `trucycle-web-staging` (and any production frontend Worker or Pages project) → Settings → Variables and **Build variables**. Also any local `.env*` files on developer machines (ask each developer).
2. **Ade: Delete** `VITE_CLOUDINARY_API_SECRET` and `VITE_CLOUDINARY_API_KEY` everywhere found. Redeploy the frontend so the build environment no longer has them.
3. **Ade: Check the deployed bundle.** Save `https://trucycle.co.uk` → each `/assets/*.js`, then search the saved files locally for the first 8 characters of the **current** secret and key. Do this on your own machine; don't paste the value anywhere. Record found or not found.
4. **Ade: Rotate.** Cloudinary console → Settings → **API Keys** → *Generate new API key*. Cloudinary allows several active keys, so there is no downtime.
5. **Ade:** In Railway (production API) set `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` to the new pair, and deploy.
6. **Ade:** Check that creating a listing still produces a QR image (or check the API logs for QR upload errors).
7. **Ade: Deactivate, then delete, the old key** in Cloudinary.
8. **Ade:** If step 3 found the secret: review Cloudinary → Media Library for unknown uploads or deletions since the build date, and review the usage graphs.

## 5. Rotation order

Rotate in this order. Each step is independent once the one before it is checked.

| # | What | Why in this position |
|---|---|---|
| R1 | Cloudinary (§4) | Possibly exposed in a public build environment. No downtime. |
| R2 | Supabase production DB password plus Railway `DB_PASS` | Highest impact. Also needed if the old staging service held it (S02 step 0). |
| R3 | `JWT_SECRET` | Forces every user to sign in again. If the coordinated release window is still open, do it there, because that release already logs everyone out (`closeout-plan.md`, R2). Backend #11 and frontend #25 were both merged on 2 Dec 2026. If that release is already live, this rotation is a **second forced logout**: announce it, and pick a quiet time. |
| R4 | `VISION_WORKER_SECRET` (API plus Worker) | A new value when the Vision Worker PR is deployed. Once the released API is live and sends the bearer token, the only rule is that the Worker and the API hold the same value. Before that, R15 applies: never put the secret on the Worker before the API sends it. |
| R5 | `BREVO_API_KEY`, `RESEND_API_KEY` | Provider consoles support several keys. Create new, deploy, delete old. |
| R6 | `CLIMATIQ_API_KEY` | Low impact |
| R7 | `AUTH_RESET_EMAIL_LIMIT_KEY`, `AUTH_EMAIL_OUTBOX_KEY` | Only when the features are on. Drain the outbox first. |
| R8 | Supabase API keys (anon and service role, or publishable and secret) | After the Data API is turned off ([`rls-options.md`](rls-options.md)), so nothing depends on them |
| R9 | Platform tokens (Railway, Cloudflare, GitHub) | Revoke anything unused. Turn on MFA. |

### Procedure R2: Supabase DB password with Railway `DB_PASS` in the same minute (Ade)

Pick a low-traffic time. Do it from one browser with two tabs, and allow about 10 minutes.

1. **Ade:** Generate the new password in your password manager: 32 or more characters, letters and digits only. That avoids any URL or shell escaping problems, although the API passes it as a separate field.
2. **Ade: Railway tab:** production API service → Variables → edit `DB_PASS` to the new value, but **don't deploy yet**. Railway stages variable changes until you press *Deploy*.
3. **Ade: Supabase tab:** project `zrqysqvfwdfwsougjdkj` → Project Settings → Database → **Reset database password** → paste the new value → confirm.
4. **Ade: Within the same minute**, press **Deploy** on the staged Railway change.
5. What happens meanwhile: the running deployment's **existing** pooled connections usually keep working. **New** connections fail until the new deployment is live, so expect a short window of possible 5xx responses. Railway keeps the old deployment serving until the new one is healthy **only if a health check is configured** on the service. Point it at `/health/ready` (`merge-runbook.md` §2). Without one, a deployment that can't connect can still go live.
6. **Ade:** Check: the new deployment is *Active*, `GET https://api.trucycle.co.uk/health/ready` returns 200, and a login works.
7. **Ade:** Update every other holder of the password: your password manager entry, and any local scripts (the `migrate-windows.md` prompt takes it at run time, so there's nothing to update there). If the old staging service held it, it should already be gone (S02 step 9).
8. **Ade: If step 6 fails:** reset the Supabase password again to the value Railway now holds (both sides then match), or set Railway back to the old value and reset Supabase to it. Never leave the two out of step.

### Procedure R3: `JWT_SECRET` (Ade)

**Ade:** generate 64 random bytes as hex: `openssl rand -hex 64` (128 hex characters; the API needs at least 32 bytes and has no upper limit). Set the new value in Railway and deploy, either in the release window or at an announced quiet time (see R3 above). Every access and refresh token becomes invalid immediately, and users sign in again. There is no dual-key support, so it can't be rotated without logging everyone out.

### Procedure R4: `VISION_WORKER_SECRET` (Ade)

**Ade:** generate the value with `openssl rand -hex 32`. This one is **not** `-hex 64`: the Worker and the API both require exactly 64 hex characters, which is 32 bytes. (The same applies to `AUTH_RESET_EMAIL_LIMIT_KEY` and `AUTH_EMAIL_OUTBOX_KEY`.) From the `web-frontend` root, run `npm run vision:wrangler -- secret put VISION_WORKER_SECRET --config workers/imgrc/wrangler.toml` (wrangler pinned to 4.161.0 by #28) on the Worker, then set the same value on the Railway API, then deploy both within minutes. Until both match, Smart Spot returns "temporarily unavailable", and nothing else is affected.

### Procedure R7: outbox key (Ade)

`.env.example` says to drain pending deliveries before rotating `AUTH_EMAIL_OUTBOX_KEY`: payloads queued under the old key can't be read with the new one. Pick a quiet moment and check, read-only, that nothing is still pending:

```sql
SELECT count(*) FROM public.auth_email_outbox WHERE expires_at > now();  -- rows are deleted once sent or expired
```

**Ade:** when the count is 0, set the new key (`openssl rand -hex 32`, exactly 64 hex characters) and deploy. If any row is left, the affected users press *Resend* for their verification or reset email. `AUTH_RESET_EMAIL_LIMIT_KEY` has no drain step; changing it resets the per-email reset counters.

## 6. Standing rules

- Secrets live only in Railway variables, Cloudflare Worker secrets, provider consoles and Ade's password manager. Never in Git, `.env.example`, docs, tickets or chat.
- Every **`VITE_*`** or **`STAGING_*`** frontend variable is public. A credential must never be given either prefix.
- Production and staging never share a secret.
- When someone with access leaves: revoke their platform access the same day, then rotate every secret they could read (in Railway, that means all of §1).
