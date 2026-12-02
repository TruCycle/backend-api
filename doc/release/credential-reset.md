# Credential reset after SEC-TC-REL-01

Security review SEC-TC-REL-01 found that `GET /users` returned every user's record, including password hashes and reset-OTP hashes. PR #17 removes the route. Treat every hash that existed before #17 went live as exposed. This runbook signs everybody out and makes every password user choose a new password.

Script: `src/scripts/reset-credentials.ts` (`npm run credentials:reset`). Operator: Ade.

## When to run

Run it **straight after #17 is live in production**, and confirm that `GET /users` no longer returns user records before you start. Running it earlier is pointless, because new hashes would leak through the same route.

Do these in one window, in this order:

1. Take a fresh database backup (see Rollback).
2. Run the dry run and record the counts.
3. Run the apply.
4. Rotate `JWT_SECRET` on Railway and redeploy (see below).
5. Run the dry run again. Expect 0 users with a password and 0 outstanding reset OTPs. Unrevoked sessions are 0, or a small number from Google sign-ins made after step 3.

## Commands

Run from a checkout of the commit that is live (with `npm ci` done), linked to the production backend service with `railway link`. `railway run` injects the service's `DB_*` variables into the local command. The script connects only to the database those variables name.

Dry run (read-only, the default):

```bash
railway run npx ts-node -r tsconfig-paths/register src/scripts/reset-credentials.ts
```

Apply:

```bash
railway run npx ts-node -r tsconfig-paths/register src/scripts/reset-credentials.ts --apply --confirm=reset-all-credentials
```

The script is also compiled into the deployed image. From a shell inside the running service (`railway ssh`), use `node dist/scripts/reset-credentials.js` with the same flags.

Flags:

- No flags: dry run. Prints counts and changes nothing.
- `--apply`: refuses to run unless `--confirm=reset-all-credentials` is also given.
- `--except-admins` (optional): keeps the password hash of users with the `admin` role. Their sessions and reset OTPs are still cleared. **The default includes everyone, and is the recommended choice**, because admin hashes leaked too. Use this flag only if you would otherwise lock yourself out of admin tools and cannot receive the reset email.
- Unknown flags are refused.

## What apply does

All of the following happens in **one database transaction**:

- Sets `revoked_at` on every `auth_session` row that has none. The JWT guard checks the session on every request, so access tokens stop working too, not only refresh tokens.
- Clears `reset_otp_hash` and `reset_otp_expires_at` for every user.
- Sets `"passwordHash"` to NULL for every user that has one (except admins with `--except-admins`).
- Does not change `google_id`, email, profile or status.

Column names come from the TypeORM entities, so the script writes the production columns `"passwordHash"`, `reset_otp_hash`, `reset_otp_expires_at` and `auth_session.revoked_at`.

After the writes, the script counts again inside the same transaction. If any session, OTP or password remains (for example, a login committed during the run), it rolls back, exits with code 1, and changes nothing. Run it again. Any database error also rolls back and exits with code 1.

## Expected output

The output contains counts only. It shows no emails and no ids. Dry run:

```
DRY RUN (nothing changed). Current counts:
  Unrevoked sessions: <n>
  Users with a password: <n>
  Users with an outstanding reset OTP: <n>
  Google-only users (google_id, no password): <n>
To apply: add --apply --confirm=reset-all-credentials
```

Apply prints the counts before, then a line like `Changed: <n> session(s) revoked, <n> reset OTP(s) cleared, <n> password hash(es) cleared`, then the counts after. After a successful apply, "Unrevoked sessions", "Users with a password" and "Users with an outstanding reset OTP" are 0. With `--except-admins`, "Users with a password" equals the admin count. The last line reminds you to rotate `JWT_SECRET`.

## Rotate JWT_SECRET in the same window

```bash
openssl rand -hex 64
```

Set the output as `JWT_SECRET` on the Railway backend service and redeploy. Every token signed with the old secret is then rejected, including any token issued during the run. Do not paste the value anywhere else.

## What users experience

- Everyone is signed out on their next request.
- Password users can no longer sign in with their old password. Login answers "Invalid credentials". They must use **"Forgot password"**: the reset email and OTP flow works for an account with no password and sets a new one.
- Google users sign in with Google as before. A user who had both a password and Google can still use Google straight away.

## Rollback

**None. The change is irreversible by design.** Restoring the old hashes would restore the exposed credentials. Take a backup before applying anyway (session-mode connection, as in `merge-runbook.md`), in case the run does something unexpected to other columns:

```bash
pg_dump --format=custom --no-owner --file=trucycle-pre-credential-reset-$(date -u +%Y%m%dT%H%MZ).dump "$SESSION_MODE_DB_URL"
```

The dump contains the exposed hashes. Keep it in restricted storage and delete it once the window is over.

## Decisions for Ade

These are Ade's decisions. The script does not make them.

- **User notification.** Whether and how to tell users why they were signed out and must reset their password, and when (before, during or after the window).
- **ICO assessment.** Whether the exposure is a personal data breach that must be reported to the ICO within 72 hours of becoming aware of it, and whether affected users must be told directly. Record the decision and the reasoning either way.
