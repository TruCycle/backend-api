# Foundations pack (Track I)

**Owner:** Ade. **Status:** documents only, plus one draft code PR for the Vision Worker. Nothing has been deployed. No account, provider, secret or database has been changed.

| Item | Document | What it is |
|---|---|---|
| S02 | [`s02-isolated-staging.md`](s02-isolated-staging.md) | A separate staging API, Supabase project and Access policy, the env var list, migrations, and retiring the old staging service |
| S01 | [`s01-secrets-register.md`](s01-secrets-register.md) | Every secret and its owner, where it is stored, its blast radius, and the rotation order and procedures. Covers removing `VITE_CLOUDINARY_API_SECRET`. |
| S23 | [TruCycle/web-frontend#28](https://github.com/TruCycle/web-frontend/pull/28) (draft) | The bearer-secret check was already on `main`. The PR adds the per-IP rate limit and the tests. |
| S05 | [`s05-account-deletion.md`](s05-account-deletion.md) | Design for deleting and erasing an account (tombstone approach) |
| S06 | [`s06-signup-consent.md`](s06-signup-consent.md) | Design for the sign-up terms checkbox |
| RLS | [`rls-options.md`](rls-options.md) | The public tables, their RLS state, the options, and the recommendation |

**Caveat.** The dashboard menu paths (Supabase, Railway, Cloudflare, Cloudinary) and the dump/restore commands were written from the repositories and the documented production facts. They were not checked against the live consoles or rehearsed. If a menu has moved, follow the intent of the step.

**Release state.** Backend #11 and frontend #25 were both merged on 2 Dec 2026, so the coordinated release may already be live. Steps that mention the release window say what to do in either case.

## Ade's actions, in order

Each step links to the detail. Steps marked **(release window)** go with the coordinated frontend and backend release in `../release/closeout-plan.md`.

1. **Confirm the staging state** (read-only): DNS, Access, the Railway services, and the old staging service's `DB_HOST`. ([S02 step 0](s02-isolated-staging.md#step-0-confirm-the-current-state-ade-read-only))
2. **Run the read-only RLS and grant queries** on production, and check the Supabase Data API setting. ([RLS §2](rls-options.md#2-read-only-checks-ade-production-and-staging))
3. **Cloudinary:** remove `VITE_CLOUDINARY_API_SECRET` and `VITE_CLOUDINARY_API_KEY` from every frontend build environment, check the deployed bundle, rotate the key pair in Cloudinary and Railway, then delete the old key. ([S01 R1](s01-secrets-register.md#procedure-r1-cloudinary-ade))
4. **Create the staging Supabase project** (eu-west-2, Postgres 17), turn off its Data API, enable the extensions, and bootstrap it from a schema-only production dump. ([S02 steps 1 and 2](s02-isolated-staging.md#step-1-create-the-staging-supabase-project-ade))
5. **Create the staging Railway API** with its own secrets. ([S02 step 3](s02-isolated-staging.md#step-3-create-the-staging-api-service-on-railway-ade))
6. **Create the Cloudflare Access app** for `staging.trucycle.co.uk` with the tester allowlist. ([S02 step 5](s02-isolated-staging.md#step-5-cloudflare-access-in-front-of-staging-ade))
7. **Point the staging frontend Worker** at the new API, attach the domain, and smoke test. ([S02 steps 4 and 8](s02-isolated-staging.md#step-4-staging-frontend-worker-ade))
8. **Review the Vision Worker draft PR.** Deploy it to staging with a staging-only secret. ([S02 step 6](s02-isolated-staging.md#step-6-staging-vision-worker-ade-optional))
9. **Rotate the production DB password**, with Railway `DB_PASS` in the same minute. Do it now if the old staging service held it; otherwise in a quiet window. ([S01 R2](s01-secrets-register.md#procedure-r2-supabase-db-password-with-railway-db_pass-in-the-same-minute-ade))
10. **Rotate `JWT_SECRET`**, which logs everyone out. If the release window is still open, do it there, since the release logs everyone out anyway. If the release is already live, announce a forced re-login and pick a quiet time. **Deploy the Vision Worker** (#28) to production with the same `VISION_WORKER_SECRET` the API holds; R15 applies only if the released API is not yet live. ([S01 R3 and R4](s01-secrets-register.md#5-rotation-order))
11. **Turn off the production Data API.** Have migration 037 written (RLS deny-by-default on the older tables), apply it to staging, then to production. Rotate the Supabase API keys. ([RLS §5](rls-options.md#5-recommendation-a-and-b-together))
12. **Retire the old Railway staging service** after a 7-day soak, and rotate anything it shared. ([S02 step 9](s02-isolated-staging.md#step-9-retire-the-old-railway-staging-service-ade))
13. **Rotate the remaining keys** (Brevo, Resend, Climatiq, the HMAC keys) and the platform tokens, and turn on MFA everywhere. ([S01 §5](s01-secrets-register.md#5-rotation-order))
14. **Send S05 and S06 for legal review.** Brief a developer to build them (each needs an additive migration, staging first).
