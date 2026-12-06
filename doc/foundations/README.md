# Foundations pack (Track I)

**Current-state supplement (5 December 2026):** read
[`platform-recovery-evidence.md`](platform-recovery-evidence.md) before executing
the older S02 provisioning checklist. Railway staging now exists on Postgres; the
supplement records current service health, the volume-backup gap and gated recovery
evidence still required. The plans below are not a current account inventory.

**Owner:** Ade. **Status:** documents only, plus one draft code PR for the Vision Worker. Nothing has been deployed. No account, provider, secret or database has been changed.

| Item | Document | What it is |
|---|---|---|
| S02 | [`s02-isolated-staging.md`](s02-isolated-staging.md) | A separate staging API, Supabase project and Access policy, the env var list, migrations, and retiring the old staging service |
| S01 | [`s01-secrets-register.md`](s01-secrets-register.md) | Every secret and its owner, where it is stored, its blast radius, and the rotation order and procedures. Covers removing `VITE_CLOUDINARY_API_SECRET`. |
| S23 | [TruCycle/web-frontend#28](https://github.com/TruCycle/web-frontend/pull/28) (draft) | The bearer-secret check was already on `main`. The PR adds the per-IP rate limit and the tests. |
| S05 | [`s05-account-deletion.md`](s05-account-deletion.md) | Design for deleting and erasing an account (tombstone approach) |
| S06 | [`s06-signup-consent.md`](s06-signup-consent.md) | Design for the sign-up terms checkbox |
| D9 | [`database-hardening-decision.md`](database-hardening-decision.md) | Runtime-role recommendation, PostGIS preflight, staging gates and rollback; no SQL applied |
| RLS | [`rls-options.md`](rls-options.md) | The public tables, their RLS state, the options, and the recommendation |

**Caveat.** The dashboard menu paths (Supabase, Railway, Cloudflare, Cloudinary) and the dump/restore commands were written from the repositories and the documented production facts. They were not checked against the live consoles or rehearsed. If a menu has moved, follow the intent of the step.

**Release state.** Backend #11 and frontend #25 were both merged on 2 Dec 2026, so the coordinated release may already be live. Steps that mention the release window say what to do in either case.

## Ade's actions, in order

Every numbered step below is something **Ade does himself**; each starts with **Ade:**. Work that goes to a developer or a legal adviser says so. Each step links to the detail.

1. **Ade: turn off the production Supabase Data API first** (Project Settings → Data API: disable it, or remove `public` from the exposed schemas). If it is already off, record that. This is defence in depth, not a response to a live leak. What was checked, read-only, on production on 2 Dec 2026:
   - roles `anon` and `authenticated` have **no `SELECT`** on `user`, `item`, `claim`, `message`, `message_room`, `notification`, `wallet`, `point_transaction`, `shop`, `kyc_profile`, `address`, `user_role`, `found_item` or `auth_session`, so the anon key can't read those tables through the Data API today;
   - RLS is **off** on all of them except `auth_session`.

   So the grants are the only thing protecting those tables. A future `GRANT` (by hand, in a migration, or a Supabase default applied to a new or recreated table) would expose them through the Data API at once, with nothing behind it. With the Data API off, or RLS on (step 13), a grant alone is no longer enough. That check covered `SELECT` on those 14 tables only; step 3 covers the rest. If you can't turn the Data API off yet, run [RLS §2b](rls-options.md#2-read-only-checks-ade-production-and-staging) and confirm `anon` and `authenticated` still hold no grants on any application table. ([RLS §5](rls-options.md#5-recommendation-a-and-b-together))
2. **Ade: confirm the staging state** (read-only): DNS, Access, the Railway services, and the old staging service's `DB_HOST`/`DB_USER`. ([S02 step 0](s02-isolated-staging.md#step-0-confirm-the-current-state-ade-read-only))
3. **Ade: run the read-only RLS and grant queries** on production (every table, and `INSERT`/`UPDATE`/`DELETE` as well as `SELECT`), and record the Data API setting from step 1. ([RLS §2](rls-options.md#2-read-only-checks-ade-production-and-staging))
4. **Ade: Cloudinary.** Remove `VITE_CLOUDINARY_API_SECRET` and `VITE_CLOUDINARY_API_KEY` from every frontend build environment, check the deployed bundle, rotate the key pair in Cloudinary and Railway, then delete the old key. ([S01 R1](s01-secrets-register.md#procedure-r1-cloudinary-ade))
5. **Ade: create the staging Supabase project** (eu-west-2, Postgres 17), turn off its Data API, enable the extensions, and bootstrap it from a schema-only production dump. Every `psql -f` load is gated by a guard that refuses unless `PGUSER` points at staging. ([S02 steps 1 and 2](s02-isolated-staging.md#step-1-create-the-staging-supabase-project-ade))
6. **Ade: create the staging Railway API** with its own secrets. ([S02 step 3](s02-isolated-staging.md#step-3-create-the-staging-api-service-on-railway-ade))
7. **Ade: create the Cloudflare Access app** for `staging.trucycle.co.uk` with the tester allowlist. ([S02 step 5](s02-isolated-staging.md#step-5-cloudflare-access-in-front-of-staging-ade))
8. **Ade: point the staging frontend Worker** at the new API, attach the domain, and smoke test. ([S02 steps 4 and 8](s02-isolated-staging.md#step-4-staging-frontend-worker-ade))
9. **Ade: review the Vision Worker draft PR.** Deploy it to staging with a staging-only secret. ([S02 step 6](s02-isolated-staging.md#step-6-staging-vision-worker-ade-optional))
10. **Ade: rotate the production DB password**, with Railway `DB_PASS` in the same minute. Do it now if the old staging service held it; otherwise in a quiet window. ([S01 R2](s01-secrets-register.md#procedure-r2-supabase-db-password-with-railway-db_pass-in-the-same-minute-ade))
11. **Ade: rotate `JWT_SECRET`** (`openssl rand -hex 64`), which logs everyone out. If the release window is still open, do it there, since the release logs everyone out anyway. If the release is already live, announce a forced re-login and pick a quiet time. ([S01 R3](s01-secrets-register.md#procedure-r3-jwt_secret-ade))
12. **Ade: deploy the Vision Worker** (#28) to production with the same `VISION_WORKER_SECRET` the API holds; R15 applies only if the released API is not yet live. ([S01 R4](s01-secrets-register.md#procedure-r4-vision_worker_secret-ade))
13. **Developer, then Ade: RLS deny-by-default on the older tables.** A developer requests a migration number from integration (037 and 038 belong to Release 3), then writes the reviewed migration; Ade applies it to staging, then production, confirms the Data API is still off, and rotates the Supabase API keys. ([RLS §5](rls-options.md#5-recommendation-a-and-b-together))
14. **Ade: retire the old Railway staging service** after a 7-day soak, and rotate anything it shared. ([S02 step 9](s02-isolated-staging.md#step-9-retire-the-old-railway-staging-service-ade))
15. **Ade: rotate the remaining keys** (Brevo, Resend, Climatiq, the HMAC keys) and the platform tokens, and turn on MFA everywhere. ([S01 §5](s01-secrets-register.md#5-rotation-order))
16. **Ade: send S05 and S06 for legal review**, then brief a developer to build them (each needs an additive migration, staging first).

**Generating secrets.** Use `openssl rand -hex 64` for `JWT_SECRET` and any other free-form secret. **Except** for `VISION_WORKER_SECRET`, `AUTH_RESET_EMAIL_LIMIT_KEY` and `AUTH_EMAIL_OUTBOX_KEY`: the code requires exactly 64 hex characters for those, so use `openssl rand -hex 32` (32 bytes, printed as 64 hex characters). A 128-character value from `-hex 64` would stop the API or the Worker from accepting it.
