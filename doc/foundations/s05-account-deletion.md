# S05: Account deletion and erasure (design note)

**Owner:** Ade. **Status:** design for review. No code, migration or data change has been made.

**Who does what.** **Ade:** send this note for legal review, then brief a developer to build it. Everything else here is a build specification for that developer.

> **Not legal advice.** The sections marked **[LEGAL REVIEW]** need sign-off from a qualified adviser before build, in particular the retention periods, what counts as a legitimate reason to keep data, and the privacy-notice wording.

## 1. What exists today

- `UserStatus.DELETED` exists (`user.entity.ts`). Auth already refuses `deleted` and `suspended` users at login, refresh, reset and outbox delivery (`auth.service.ts`, `auth-email-outbox.service.ts`).
- Access tokens are checked against a live user whose status is `active` (`common/security/access-token.ts`). Sockets do the same (`common/security/socket-access.ts`). So setting the status to `deleted` locks the account out **immediately**, on HTTP and WebSocket.
- `AuthSessionsService.revokeAllInTransaction(manager, userId)` revokes every session in a transaction.
- There is **no** endpoint for user-initiated deletion and no admin tooling for it.
- Almost every foreign key to `"user"` is `ON DELETE CASCADE`. A plain `DELETE FROM "user"` would therefore also delete **other people's** data: the counterparty's message rooms and messages, claims on their items, reviews they received, shared found-item threads. `pickup_order.customer_id` is `RESTRICT`, which blocks the delete outright. `message.sender_id` and `user.referred_by` are `SET NULL`.

**Design decision: erase by anonymising the `user` row into a tombstone, and never hard-delete it.** Delete or blank the personal data in each related table, as listed in §4. The tombstone keeps the foreign keys valid, so other users' records stay intact.

**Never hard-delete an `item` or a `found_item` either**, whatever its state. Deleting one cascades to rows that belong to **other users**: their claims (`claim`, `found_item_claim`), scan events, other people's observations and moderation reports on a found item, and the history and CO2 totals they see. Both are **anonymised in place** instead (§4), and hidden from every listing with a new `withdrawn` status.

## 2. User-initiated flow

1. **Settings → Delete account** (frontend). The page explains what will be deleted, what is kept and why (§4), and the cooling-off period.
2. **Re-authentication.** Password users re-enter their password. Google users complete a fresh Google sign-in, and the backend checks the ID token's `iat` is under 5 minutes old. The user also types `DELETE`.
3. **Blockers**, checked by the API and shown in plain words:
   - the user owns an active `shop`: they must transfer it or contact support (partner accounts),
   - the user has a listing that is **physically at a shop or in a recycling hand-off**: `item.status` in `pending_dropoff`, `awaiting_collection`, `pending_recycle` or `pending_recycle_processing`. These are never withdrawn automatically, because a shop holds the object. The user (or support) must finish or cancel the hand-off with the shop first,
   - claims or handovers are in progress: offer to cancel them, or ask the user to finish them first. **[LEGAL REVIEW]** whether to block or auto-cancel.
4. `DELETE /users/me` (new) → **202 Accepted**. In one transaction:
   - `user.status = 'deleted'`, `deletion_requested_at = now()`,
   - `revokeAllInTransaction` (every session),
   - delete pending `auth_email_outbox` rows for the user,
   - set the user's open listings (`item.status` in `draft`, `active`, `claimed`; the shop states above are blockers, so none is left at this point) and open found items (`found_item.status` in `available`, `claimed`, `reported`) to the new status **`withdrawn`**, so they vanish from search, maps and alerts at once. Neither `ItemStatus` nor `FoundItemStatus` has that value today, so it is a **required** additive enum value on both (§8). Every query that lists items or found items to other users must exclude it (an allowlist of visible statuses is safer than a denylist),
   - cancel the user's pending claims as collector (`claim.status` → `cancelled`) and their open found-item claims (`found_item_claim.status` → `cancelled`), and notify the other party,
   - insert an `account_erasure` row.

   Only **after** that transaction commits, append a `request_committed` entry to the off-database ledger copy (§6). If the transaction rolls back, nothing is appended.
5. The API sends a confirmation email, **"Your TruCycle account is being deleted"**, saying when erasure happens and how to cancel. This is the last email sent to that address.
6. **Cooling-off: 14 days** (proposed). **[LEGAL REVIEW]** UK GDPR expects erasure without undue delay, normally within one month. During this time the user can ask support to cancel. Because they can't log in, cancelling is an admin action.
7. **Erasure job** (daily, one replica, like `FOUND_ITEM_LIFECYCLE_SWEEP_ENABLED`): for each request past its date, it runs §4 in one transaction per user, then the third-party clean-up in §5. It sets `account_erasure.completed_at` in the same transaction, and only after that commits appends a `completion_committed` entry to the off-database ledger copy (§6).

Admin-initiated requests (by email, from users who can't sign in) follow the same path from step 4, recorded with `requested_via = 'admin'` and the admin's id. Support must verify the requester controls the account email first, for example by sending a code to that address.

## 3. Sessions

- At request time: every `auth_session` row is revoked, and the status change makes every outstanding access token fail at once. Socket connections fail their next access check. The erasure job should also actively disconnect the user's sockets.
- At erasure: delete the user's `auth_session` rows.

## 4. Per-table treatment

"Tombstone" means the row stays, but every personal field is set to null or a placeholder.

| Table | Personal data | At erasure |
|---|---|---|
| `user` | email, names, phone, postcode, password hash, Google id, reset OTP, profile image, referral link | **Tombstone.** `email` → `deleted-<user id>@invalid` (the column is `UNIQUE NOT NULL`). `first_name`, `last_name`, `phone`, `postcode`, `password_hash`, `google_id`, `reset_otp_hash`, `reset_otp_expires_at` and `profile_image_url` → null. `status = deleted`, `erased_at = now()`. The original email can then be used for a new sign-up. |
| `user_role` | role links | **Delete** |
| `kyc_profile` | identity and KYC fields | **Delete.** **[LEGAL REVIEW]** whether any KYC record must be kept |
| `address` | home addresses | **Delete.** `pickup_order.origin_address_id` is `SET NULL`. |
| `auth_session` | session metadata | **Delete** |
| `auth_email_outbox` | queued email payloads | **Delete** |
| `auth_rate_counter`, `auth_reset_email_counter` | keyed by IP or by an HMAC of the email, not by user id | Leave. They expire on their own. |
| `notification` | the user's notifications | **Delete** |
| `item` (as `donor_id`) | listing text, photos, `address_line`, `postcode`, location | **Never delete; anonymise in place.** Every listing keeps its row, `id` and `donor_id` (now the tombstone), so other users' claims, scan events and history stay valid. Open (`draft`, `active`, `claimed`): `status = 'withdrawn'` (set at request time, §2.4), pending claims `cancelled` and the claimers notified, and `title` → `'Listing removed'`. Closed (`complete`, `recycled`, `rejected`): keep `status` and `title` for the collector's history and the CO2 totals. **[LEGAL REVIEW]** whether the title may stay. For all: `description`, `delivery_preferences`, `metadata`, `qr_code_url` → null; `images` → `'[]'` (after the Cloudinary deletion in §5); `address_line` and `postcode` → `''` (both `NOT NULL`); `latitude`, `longitude` → `0` and `location` → `ST_SetSRID(ST_MakePoint(0, 0), 4326)` (all `NOT NULL`; the row is never shown on a map again). Size, weight, category, condition and `estimated_co2_saved_kg` stay. |
| `claim` (as `collector_id`) | the claim record | Pending: **cancel**, and notify the donor. Completed: **keep**, pointing at the tombstone. |
| `item_scan_event` | none directly (item and shop) | **Keep.** It points at the anonymised item, which is never deleted. |
| `message_room`, `message` | conversations, shared with the counterparty | Keep the rooms, so the other person's thread stays. Replace the **text of messages the user sent** with `null` and show "Message deleted". **[LEGAL REVIEW]** whether the counterparty's copy can be kept. |
| `message_attachment` | **image bytes stored in Postgres** (not Cloudinary) | **Delete** the rows the user uploaded |
| `message_read_receipt` | read state | **Delete** the user's rows |
| `user_review` | reviews written and received | Written: keep the rating, delete the text, author becomes the tombstone. Received: **delete**. **[LEGAL REVIEW]** |
| `wallet`, `ledger_entry`, `point_transaction` | points balance and history | Points have no cash value, so **delete**. **[LEGAL REVIEW]** if points are ever redeemable for value; then keep the ledger for the accounting period. |
| `user_progress`, `user_streak`, `user_badge` | gamification | **Delete** |
| `shop` (as `owner_user_id`) | shop contact data | Blocked at request time (§2.3). If an admin forces deletion: deactivate the shop and clear its personal contact fields. |
| `found_item` (as `poster_id`) | post text, photos, address, location | **Never delete; anonymise in place**, so other users' claims, observations and moderation reports on it survive. Open (`available`, `claimed`, `reported`): `status = 'withdrawn'` and `closed_at = now()` (at request time, §2.4), open claims `cancelled` and the claimers notified, `title` → `'Post removed'`. Resolved (`picked_up`, `expired`, `gone`): keep `status` and `title`. **[LEGAL REVIEW]** as for `item`. For all: `description` → `''` (`NOT NULL`), `address`, `neighborhood`, `latitude`, `longitude` → null, `postcode` → `''`, `images` → `'[]'` (after the Cloudinary deletion). |
| `found_item_claim` (as `claimer_id`) | claim `message` | Open (`pending`, `acknowledged`): `status = 'cancelled'` (§2.4). All: `message` → null. Never delete: the row is part of the poster's history. |
| `found_item_report` (as `reporter_id`) | moderation reports | **Keep** for moderation, with the reporter as the tombstone. **[LEGAL REVIEW]** retention period |
| `found_item_observation` (as `observer_id`) | sightings | **Delete** |
| `pickup_order`, `pickup_item` (legacy) | customer orders | Check whether any rows exist. If so, tombstone them. |
| `"user".referred_by` on other users | a link to this user | Leave. It points at the tombstone. |
| `role`, `gamification_badge`, `service_zone`, `migrations` | none | - |

## 5. Third parties

| Processor | TruCycle data held | At erasure |
|---|---|---|
| **Cloudinary** | Listing photos, the profile image, item QR PNGs (`CLOUDINARY_QR_FOLDER`), and message images if `CLOUDINARY_MESSAGE_FOLDER` is in use | Delete by `public_id` through the Admin API (server-side, with `CLOUDINARY_API_SECRET`) for every image URL collected in §4, **before** the URLs are cleared. Log failures and retry. CDN copies expire per the cache settings. |
| **Brevo / Resend** | Transactional email logs (recipient, subject, delivery events) | The backend sends transactional email only and creates no marketing contacts. Logs age out under the provider's retention. **[LEGAL REVIEW]** confirm the retention periods in each DPA, and whether to call the provider's contact or log deletion API. |
| **PostHog, GA, Meta** | Device-level analytics, only after consent. The frontend does not call `identify`. | No user-linked record to delete. State this in the privacy notice. |
| **Cloudflare Workers AI** (Vision) | Images processed in transit, not stored by TruCycle | Nothing to delete |
| **OpenStreetMap Nominatim** | Postcodes and addresses sent for geocoding | Not stored by TruCycle |
| **Google** (sign-in) | TruCycle stores only the `google_id` subject | Cleared on the tombstone. The user can also remove TruCycle from their Google account. |

## 6. Backups and retention

- Supabase keeps automatic backups (daily, kept for a period that depends on the plan; PITR if enabled). Erased data **stays in backups** until they roll off. That is normal practice, but it must be stated in the privacy notice. **[LEGAL REVIEW]** the wording and the maximum period.
- **Erasure ledger:** new table `account_erasure (user_id uuid PRIMARY KEY, requested_at, scheduled_for, completed_at, requested_via text CHECK IN ('user','admin'), admin_id uuid NULL, cancelled_at NULL)`. It holds **no** personal data beyond the ids.
- **Off-database copy of the ledger (required).** A restore rolls `account_erasure` back too, so any request made or completed after the backup point would be lost from the database, and those users' data would quietly come back. So every ledger change is also appended to an **append-only store outside Supabase**: for example a private Cloudflare R2 bucket with a retention lock, written by the API with a write-only token.
  - **Append only after the database commit.** Each entry is written after the transaction that made the change has committed, never before or inside it, so a rolled-back request or erasure can't leave a phantom entry. Entry kinds: `request_committed`, `cancel_committed`, `completion_committed`. Each holds only `user_id`, the kind, the committed timestamp from the row (`requested_at`, `cancelled_at` or `completed_at`) and `admin_id`.
  - **Retry until written.** Add `request_synced_at`, `cancel_synced_at` and `completion_synced_at` (`timestamptz NULL`) to `account_erasure`; each is set when that append succeeds. A sweep retries every committed change whose append is still missing, and alerts if one stays unsynced for more than a day. **Ade:** create the bucket and token when the feature is built (names only in Railway, never in Git).
- **After any restore:** before the restored database serves traffic, load the off-database copy and replay **only `*_committed` entries**: each one is the confirmation that the change committed in the database. Skip, and list for manual review, any entry of another kind or without its committed timestamp, so an erasure that never committed is never replayed. Re-insert any committed request missing from `account_erasure`, then re-run the erasure job for every user whose latest committed entry is a completion, or a request past its date with no later cancellation. Add that step to the restore runbook. Restoring the off-database copy itself is never needed: it is not part of the database backup.
- Restoring by replaying migrations is not possible anyway (see `migration-rehearsal.md` §3), so backups are the recovery path, and this re-apply step is required.
- Server logs: the API already avoids logging personal data (`operational-log-privacy.spec.ts`). Railway log retention applies.

## 7. Admin tooling

The `admin` role exists (`RoleCode.ADMIN`).

- `GET /admin/erasures`: pending, completed and cancelled requests, with ids and dates only.
- `POST /admin/users/:id/erasure`: start erasure for an email request, after verifying the requester controls the address. Records `admin_id`.
- `POST /admin/erasures/:userId/cancel`: only within the cooling-off period. Restores `status = active` (sessions stay revoked). Withdrawn listings and posts stay `withdrawn`; the user can relist them. After the commit, appends a `cancel_committed` entry to the off-database ledger copy.
- `POST /admin/erasures/:userId/run-now`: erase immediately, for example when legally required.
- Every admin action is logged with the admin id and time, and never with the user's personal data.
- Subject access requests (data export) are a related but separate feature. They are out of scope here, but the same per-table list (§4) drives them.

## 8. Migrations needed (additive only)

- `ALTER TABLE "user" ADD COLUMN deletion_requested_at timestamptz NULL, ADD COLUMN erased_at timestamptz NULL;`
- `CREATE TABLE account_erasure (...)`, as in §6, with RLS on and revoked from `anon`/`authenticated`, following the pattern of migrations 029 to 035 (see [`rls-options.md`](rls-options.md)).
- **Required:** a `withdrawn` value on both `ItemStatus` (`item.status`) and `FoundItemStatus` (`found_item.status`), as additive enum values (`ALTER TYPE ... ADD VALUE 'withdrawn'`; look up the actual Postgres type names first). Ship the code that excludes `withdrawn` from every public query **before** any row is set to it.
- No FK changes. Because neither `user`, `item` nor `found_item` rows are ever deleted, the `ON DELETE CASCADE` foreign keys never fire during erasure. Consider a test or a database trigger that refuses `DELETE` on these three tables outside migrations.
- Not a migration, but needed at the same time: the off-database ledger store from §6.

## 9. UK GDPR points to check **[LEGAL REVIEW]**

- Article 17 (right to erasure): the timescale (one month, extendable), and the exemptions relied on for each item kept (reports kept for moderation, completed transactions kept for the counterparty).
- Article 5(1)(e) (storage limitation): a retention period for each kept category, plus backups.
- Article 19: notifying recipients. Covered by the processor clean-up in §5.
- The privacy notice must describe the flow, the cooling-off period, what is kept and the backup roll-off.
- The ICO's guidance on the right to erasure should be read by the adviser alongside this note.

## 10. Acceptance criteria (for the later build)

- A signed-in user can request deletion after re-authenticating, and is signed out on every device within one request.
- A `deleted` user can't log in, refresh, reset their password or open a socket. Their listings and found items vanish from search at once.
- After the cooling-off period, every table in §4 matches its "At erasure" column. The automated test seeds two users who share rooms, claims and reviews, erases one, and checks the other's records are intact.
- No `item` or `found_item` row is deleted by erasure, in any state. The test also checks that the other user's claims, scan events, found-item observations and reports on the erased user's listings and posts still exist, and that `withdrawn` rows appear in no listing, search, map or alert.
- Cloudinary images for the user are deleted. Failures are retried and reported.
- The original email can register a new account afterwards.
- An admin can see, start, cancel and run erasures. Every action is audited.
- Every committed request, cancellation and completion appears in the off-database ledger copy, and a change whose transaction rolls back never does (tested by forcing a rollback).
- A user with a listing in `pending_dropoff`, `awaiting_collection`, `pending_recycle` or `pending_recycle_processing` gets a blocker message, and no erasure request is created. The restore runbook re-applies erasures from that copy, not from the restored `account_erasure` table, and a restore drill on staging shows an erasure made after the backup point is re-applied.
