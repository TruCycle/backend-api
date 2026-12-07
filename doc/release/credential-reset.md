# Credential reset after SEC-TC-REL-01

Security review SEC-TC-REL-01 found that `GET /users` returned every user's record, including password hashes and reset-OTP hashes. PR #17 removes the route. Treat every hash that existed before #17 went live as exposed. This runbook signs everybody out and makes every password user choose a new password.

Script: `src/scripts/reset-credentials.ts` (`npm run credentials:reset`). Operator: Ade.

## When to run

Run it **straight after #17 is live in production**, and confirm that `GET /users` no longer returns user records before you start. Running it earlier is pointless, because new hashes would leak through the same route.

Do these in one window, in this order:

1. Take a fresh database backup (see Rollback).
2. Run the dry run and record the counts.
3. Run the apply.
4. Rotate `JWT_SECRET` on Railway and redeploy, as defence in depth (see below).
5. Run the dry run again. Expect 0 users with a password and 0 outstanding reset OTPs. Unrevoked sessions are 0, or a small number from Google sign-ins made after step 3.

## Commands

Run from a checkout of the commit that is live (with `npm ci` done), linked to the production backend service with `railway link`. `railway run` injects the service's `DB_*` variables into the local command. The script connects only to the database those variables name.

The first line of output is `Target database: <name> on <host>:<port>`. Check it before you go on. If `DB_HOST` is not set, the script refuses to run rather than fall back to localhost. To test against a local database, set `DB_HOST=127.0.0.1` and the other `DB_*` values explicitly.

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
- There is no admin exemption. Admin hashes leaked too, and admins use "Forgot password" like everyone else.
- Unknown flags are refused.

## What apply does

All of the following happens in **one database transaction**:

- Sets `revoked_at` on every `auth_session` row that has none. The JWT guard checks the session on every request, so access tokens stop working too, not only refresh tokens.
- Clears `reset_otp_hash` and `reset_otp_expires_at` for every user.
- Sets `"passwordHash"` to NULL for every user that has one, admins included.
- Does not change `google_id`, email, profile or status.

Column names come from the TypeORM entities, so the script writes the production columns `"passwordHash"`, `reset_otp_hash`, `reset_otp_expires_at` and `auth_session.revoked_at`.

After the writes, the script counts again inside the same transaction. If any session, OTP or password remains (for example, a login committed during the run), it rolls back, exits with code 1, and changes nothing. Run it again.

On any failure the script exits with code 1. It prints the error class and the Postgres or Node code (for example `ECONNREFUSED` or `28P01`), never the driver's message, then one of these lines:

- `Nothing was changed.` The connection or a dry-run read failed.
- `The transaction was not committed and was rolled back` The failure happened before COMMIT.
- `Outcome unknown: the failure happened during or after COMMIT.` Re-run the dry run to see whether the reset was applied before you retry. Retrying is safe either way, because the script only clears what is still there.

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

Both modes print the `Target database` line first. Apply then prints the counts before, a line like `Changed: <n> session(s) revoked, <n> reset OTP(s) cleared, <n> password hash(es) cleared`, and the counts after. After a successful apply, "Unrevoked sessions", "Users with a password" and "Users with an outstanding reset OTP" are 0. The last line reminds you to rotate `JWT_SECRET`.

## Rotate JWT_SECRET in the same window (defence in depth)

Revoking the sessions already stops every access and refresh token: the access-token check (`src/common/security/access-token.ts`) asks for an active session on every request. Rotating the secret is a second layer. It covers anything signed with the old secret, including a token issued by a login that raced the run.

```bash
openssl rand -hex 64
```

Set the output as `JWT_SECRET` on the Railway backend service and redeploy. Do not paste the value anywhere else. Side effects:

- **Email-verification links stop working.** They are signed with `JWT_SECRET`. Pending users must use "resend verification" to get a new link.
- **The redeploy drops open websocket connections.** Clients reconnect and must authenticate again. An open socket is re-checked only when the server sends an event to it, so the redeploy is what closes them promptly.

## What users experience

- Everyone is signed out on their next request.
- Password users can no longer sign in with their old password. Login answers "Invalid credentials". They must use **"Forgot password"**: the reset email and OTP flow works for an account with no password and sets a new one.
- Pending users (email not yet verified) can reset their password, but still cannot sign in until they verify their email. Their old verification link stops working after the `JWT_SECRET` rotation, so they need "resend verification".
- Google users sign in with Google as before. A user who had both a password and Google can still use Google straight away.

## Email every user (after the reset)

Script: `src/scripts/notify-credential-reset.ts` (`npm run credentials:notify`). Text: `templates/credentials-notice/` (subject, plain text and HTML), as approved by Ade on 3 Dec 2026. Links go to `https://trucycle.co.uk/reset-password` (the "Forgot password" page); replies go to `help@trucycle.co.uk`; the sender is `MAIL_FROM`.

Run it from the same checkout, after the reset and the `JWT_SECRET` rotation. The commands call the script directly, without `npm run … --`, because PowerShell's npm shim can swallow `--`; they work the same in bash:

```bash
railway run npx ts-node -r tsconfig-paths/register ./src/scripts/notify-credential-reset.ts
railway run npx ts-node -r tsconfig-paths/register ./src/scripts/notify-credential-reset.ts --test-to=<an address you own> --confirm=send-reset-notice
railway run npx ts-node -r tsconfig-paths/register ./src/scripts/notify-credential-reset.ts --apply --confirm=send-reset-notice
```

If a sending command prints `DRY RUN` instead of `Sending to …`, the flags did not arrive: nothing was sent.

- No flags: dry run. Counts of users with an email (active or pending), split into email sign-in, Google sign-in and pending verification; duplicates by letter case; how many are already sent and how many are left. Sends nothing.
- `--test-to=<address>`: sends one copy to that address only. No database needed. Use it to check the email in a real inbox first.
- `--apply`: sends to everyone not yet sent. Needs `--confirm=send-reset-notice`. `--limit=N` caps one run (for a daily sending quota).
- Resend only: it refuses to send if `BREVO_API_KEY` is set, or `RESEND_API_KEY` or `MAIL_FROM` is missing.
- Throttled to one send every 600 ms. Each send carries the Resend `Idempotency-Key` `credentials-notice/<user id>`, so Resend does not deliver a repeat within 24 hours. A rate limit, 5xx or network error is retried twice with backoff; a rejection or timeout is left for the next run. It stops after 5 failures in a row.
- Resumable: each accepted send adds the user id to `credentials-notice-sent.txt` in the current folder (gitignored). Run the same command again to send to the rest; already-sent users are skipped. Finish within 24 hours so the idempotency keys still cover any send that was accepted but not recorded. Keep the file until the notice is finished, then delete it.
- One run at a time: `--apply` holds `credentials-notice-sent.txt.lock` and refuses to start if it exists. If a run was killed, delete the `.lock` file before the next one.
- One copy per address: two accounts whose emails differ only in letter case get one email. Suspended and deleted users are not emailed. Output is counts only.

## Record

**3 Dec 2026, production (Ade):**
- **About 15:46: reset applied in the Supabase SQL editor**, not with `reset-credentials.ts`. It ran as one transaction with the same writes as `--apply`.
  - Afterwards there were 0 unrevoked sessions, 0 users with a password and 0 outstanding reset codes.
  - 5 accounts are Google-only.
- **`JWT_SECRET` rotated** by Ade. `/health/ready` returned 200 afterwards.
- **Notice sent with `notify-credential-reset.ts`:**
  - The dry run counted 22 recipients.
  - A test copy arrived in Ade's inbox.
  - `--apply` sent to all 22. Resend shows 23 emails (22 plus the test), all delivered.
  - Resend click tracking is off, so the links in the notice go straight to `trucycle.co.uk`.

## Rollback

**None. The change is irreversible by design.** Restoring the old hashes would restore the exposed credentials. Take a backup before applying anyway (session-mode connection, as in `merge-runbook.md`). It protects you if the run does something unexpected to other columns:

```bash
pg_dump --format=custom --no-owner --file=trucycle-pre-credential-reset-$(date -u +%Y%m%dT%H%MZ).dump "$SESSION_MODE_DB_URL"
```

The dump contains the exposed hashes. Keep it in restricted storage and delete it once the window is over.

## Decisions for Ade

These are Ade's decisions. The script does not make them.

Decided on 3 Dec 2026: run the reset that day and email every user with an email address (see "Email every user"). On the ICO question, Ade's decision is that there was no breach; the decision and reasoning are recorded outside this repository.

- **User notification.** Whether and how to tell users why they were signed out and must reset their password, and when (before, during or after the window).
- **ICO assessment.** Whether the exposure is a personal data breach that must be reported to the ICO within 72 hours of becoming aware of it, and whether affected users must be told directly. Record the decision and the reasoning either way.
