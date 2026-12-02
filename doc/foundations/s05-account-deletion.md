# S05: Account deletion and erasure (design note)

**Owner:** Ade. **Status:** design for review. No code, migration or data change has been made.

> **Not legal advice.** The sections marked **[LEGAL REVIEW]** need sign-off from a qualified adviser before build, in particular the retention periods, what counts as a legitimate reason to keep data, and the privacy-notice wording.

## 1. What exists today

- `UserStatus.DELETED` exists (`user.entity.ts`). Auth already refuses `deleted` and `suspended` users at login, refresh, reset and outbox delivery (`auth.service.ts`, `auth-email-outbox.service.ts`).
- Access tokens are checked against a live user whose status is `active` (`common/security/access-token.ts`). Sockets do the same (`common/security/socket-access.ts`). So setting the status to `deleted` locks the account out **immediately**, on HTTP and WebSocket.
- `AuthSessionsService.revokeAllInTransaction(manager, userId)` revokes every session in a transaction.
- There is **no** endpoint for user-initiated deletion and no admin tooling for it.
- Almost every foreign key to `"user"` is `ON DELETE CASCADE`. A plain `DELETE FROM "user"` would therefore also delete **other people's** data: the counterparty's message rooms and messages, claims on their items, reviews they received, shared found-item threads. `pickup_order.customer_id` is `RESTRICT`, which blocks the delete outright. `message.sender_id` and `user.referred_by` are `SET NULL`.

**Design decision: erase by anonymising the `user` row into a tombstone, and never hard-delete it.** Delete or blank the personal data in each related table, as listed in §4. The tombstone keeps the foreign keys valid, so other users' records stay intact.

## 2. User-initiated flow

1. **Settings → Delete account** (frontend). The page explains what will be deleted, what is kept and why (§4), and the cooling-off period.
2. **Re-authentication.** Password users re-enter their password. Google users complete a fresh Google sign-in, and the backend checks the ID token's `iat` is under 5 minutes old. The user also types `DELETE`.
3. **Blockers**, checked by the API and shown in plain words:
   - the user owns an active `shop`: they must transfer it or contact support (partner accounts),
   - claims or handovers are in progress: offer to cancel them, or ask the user to finish them first. **[LEGAL REVIEW]** whether to block or auto-cancel.
4. `DELETE /users/me` (new) → **202 Accepted**. In one transaction:
   - `user.status = 'deleted'`, `deletion_requested_at = now()`,
   - `revokeAllInTransaction` (every session),
   - delete pending `auth_email_outbox` rows for the user,
   - hide the user's open listings (`item.status` in `draft`/`active`) and open found items from search immediately. `ItemStatus` has no `withdrawn` value today, so either add one (an additive enum value) or filter search on the owner's status,
   - insert an `account_erasure` row (§6).
5. The API sends a confirmation email, **"Your TruCycle account is being deleted"**, saying when erasure happens and how to cancel. This is the last email sent to that address.
6. **Cooling-off: 14 days** (proposed). **[LEGAL REVIEW]** UK GDPR expects erasure without undue delay, normally within one month. During this time the user can ask support to cancel. Because they can't log in, cancelling is an admin action.
7. **Erasure job** (daily, one replica, like `FOUND_ITEM_LIFECYCLE_SWEEP_ENABLED`): for each request past its date, it runs §4 in one transaction per user, then the third-party clean-up in §5. It sets `account_erasure.completed_at`.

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
| `item` (as `donor_id`) | listing text, photos, `address_line`, location | Listings not yet completed: **delete** (claims and scan events cascade, and pending claimers are notified first). Completed listings: **keep a tombstone** for the collector's history and the CO2 totals. Clear `address_line` and the exact location, delete the images (the `images` jsonb URLs). |
| `claim` (as `collector_id`) | the claim record | Pending: **cancel**, and notify the donor. Completed: **keep**, pointing at the tombstone. |
| `item_scan_event` | none directly (item and shop) | Follows `item` |
| `message_room`, `message` | conversations, shared with the counterparty | Keep the rooms, so the other person's thread stays. Replace the **text of messages the user sent** with `null` and show "Message deleted". **[LEGAL REVIEW]** whether the counterparty's copy can be kept. |
| `message_attachment` | **image bytes stored in Postgres** (not Cloudinary) | **Delete** the rows the user uploaded |
| `message_read_receipt` | read state | **Delete** the user's rows |
| `user_review` | reviews written and received | Written: keep the rating, delete the text, author becomes the tombstone. Received: **delete**. **[LEGAL REVIEW]** |
| `wallet`, `ledger_entry`, `point_transaction` | points balance and history | Points have no cash value, so **delete**. **[LEGAL REVIEW]** if points are ever redeemable for value; then keep the ledger for the accounting period. |
| `user_progress`, `user_streak`, `user_badge` | gamification | **Delete** |
| `shop` (as `owner_user_id`) | shop contact data | Blocked at request time (§2.3). If an admin forces deletion: deactivate the shop and clear its personal contact fields. |
| `found_item` (as `poster_id`) | post text, photos, location | Open: **delete** (claims, reports and observations cascade). Resolved: keep a tombstone with the text and location cleared. |
| `found_item_claim` (as `claimer_id`) | claim text | Open: withdraw and delete. Resolved: keep, pointing at the tombstone. |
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
- **Erasure ledger:** new table `account_erasure (user_id uuid PRIMARY KEY, requested_at, scheduled_for, completed_at, requested_via text CHECK IN ('user','admin'), admin_id uuid NULL, cancelled_at NULL)`. It holds **no** personal data beyond the id. After any **restore** from backup, re-run the erasure job for every `completed_at` row before the restored database serves traffic. Add that step to the restore runbook.
- Restoring by replaying migrations is not possible anyway (see `migration-rehearsal.md` §3), so backups are the recovery path, and this re-apply step is required.
- Server logs: the API already avoids logging personal data (`operational-log-privacy.spec.ts`). Railway log retention applies.

## 7. Admin tooling

The `admin` role exists (`RoleCode.ADMIN`).

- `GET /admin/erasures`: pending, completed and cancelled requests, with ids and dates only.
- `POST /admin/users/:id/erasure`: start erasure for an email request, after verifying the requester controls the address. Records `admin_id`.
- `POST /admin/erasures/:userId/cancel`: only within the cooling-off period. Restores `status = active` (sessions stay revoked).
- `POST /admin/erasures/:userId/run-now`: erase immediately, for example when legally required.
- Every admin action is logged with the admin id and time, and never with the user's personal data.
- Subject access requests (data export) are a related but separate feature. They are out of scope here, but the same per-table list (§4) drives them.

## 8. Migrations needed (additive only)

- `ALTER TABLE "user" ADD COLUMN deletion_requested_at timestamptz NULL, ADD COLUMN erased_at timestamptz NULL;`
- `CREATE TABLE account_erasure (...)`, as in §6, with RLS on and revoked from `anon`/`authenticated`, following the pattern of migrations 029 to 035 (see [`rls-options.md`](rls-options.md)).
- Optionally, a `withdrawn` value on the item status enum (see §2.4).
- No FK changes. The tombstone approach makes cascade changes unnecessary.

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
- Cloudinary images for the user are deleted. Failures are retried and reported.
- The original email can register a new account afterwards.
- An admin can see, start, cancel and run erasures. Every action is audited.
- The restore runbook includes re-applying `account_erasure`.
