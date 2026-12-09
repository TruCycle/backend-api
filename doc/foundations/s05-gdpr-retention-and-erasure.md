# S05: UK GDPR Retention Policy and Account Erasure (`DEP-296`, `HV-11`)

Technical policy and erasure design for TruCycle (`backend-api`). Neither this record nor the flag-gated endpoint replaces independent UK GDPR legal review.

## Feature Flag & Rollout Posture

- Flag: `ACCOUNT_ERASURE_ENABLED` (default `false`).
- While off (`!== 'true'`), `DELETE /users/me` returns `404` so unreviewed self-service deletions stay disabled.
- Once Ade approves enabling self-service erasure in an environment, set `ACCOUNT_ERASURE_ENABLED=true`.

## 1. Relational Data Inventory & Erasure Rules

| Table | Personal Data Held | Action on `DELETE /users/me` | Retention Window After Erasure |
|---|---|---|---|
| `public."user"` | `email`, `first_name`, `last_name`, `phone`, `postcode`, `profile_image_url`, `google_id`, `password_hash`, `reset_otp_hash`, `referred_by` | Pseudonymised & scrubbed in place inside one transaction: `email` → `deleted+<uuid>@erased.trucycle.invalid`, PII fields set to `NULL`, `status = 'deleted'`. `publicFirstName()` displays `"Community member"`. | Pseudonymised stub kept only to preserve referential integrity (`6 years` max alongside ledger audit). |
| `public.auth_session` | Refresh token hashes & expiry metadata | All active sessions revoked (`revoked_at = NOW()` via `AuthSessionsService.revokeAllInTransaction`). | Expired/revoked session rows purged within `90 days` (refresh TTL). |
| `public.address` | Saved street/postcode addresses | Hard deleted (`DELETE FROM public.address WHERE user_id = $1`). | `0 days` (immediate). |
| `public.kyc_profile` | Identity verification metadata | Hard deleted (`DELETE FROM public.kyc_profile WHERE user_id = $1`). | `0 days` (immediate). |
| `public.auth_email_outbox` | Pending transactional auth email payloads | Hard deleted (`DELETE FROM public.auth_email_outbox WHERE user_id = $1`). | `0 days` (immediate). |
| `public.notification` | Per-user alerts | Hard deleted (`DELETE FROM public.notification WHERE user_id = $1`). | `0 days` (immediate). |
| `public.item` | Donor listings (`address_line`, `postcode`, `delivery_preferences`) | `draft` and `active` donor listings hard deleted; historical non-draft/inactive items scrubbed (`address_line = 'Removed'`, `postcode = 'Removed'`, `delivery_preferences = NULL`; coarse exchange coordinates retained only with zero personal contact fields, pending legal sign-off). | Historical anonymised exchange metrics retained up to `6 years` (zero PII). |
| `public.claim`, `public.item_scan_event` | Claim state & QR custody scans | Preserved under pseudonymised user UUID when tied to historical items; no contact PII copied onto claim rows. | `6 years` anonymised custody audit. |
| `public.found_item`, `found_item_claim`, `found_item_report`, `found_item_observation` | Street-spot history, collector link, reports | Preserved without personal email/phone/name exposure (`publicFirstName()` returns `"Community member"`). | `6 years` anonymised impact/safety history. |
| `public.message_room`, `public.message`, `public.message_read_receipt`, `public.message_attachment` | Direct/listing chat history | Participant identity shows `"Community member"`; attachments remain disabled (`MESSAGE_ATTACHMENTS_ENABLED=false`). | `12 months` rolling chat retention or until both participants erase. |
| `public.wallet`, `public.ledger_entry`, `public.point_transaction`, `public.user_progress`, `public.user_streak`, `public.user_badge` | Points & sustainability counters | Kept linked to pseudonymised UUID with no PII fields. | `6 years` financial/sustainability audit. |
| `public.user_review` | Ratings & feedback text | Kept linked to pseudonymised UUID; UI hides real name (`"Community member"`). | `6 years` marketplace trust record. |
| `public.shop` | Partner venue contact, address, opening hours | Self-erasure blocked (`409 Conflict`) while user owns an `active = true` partner shop; admin/owner must transfer or deactivate first. | Operational venue lifecycle. |

## 2. Third-Party Vendors, Media, Logs, and Backups

| System | Personal Data Held | Erasure / Suppression Rule | SLA / Retention |
|---|---|---|---|
| **Cloudinary** | User avatar (`user.profile_image_url`), item images | Best-effort `cloudinary.uploader.destroy(publicId, { invalidate: true })` runs post-commit for verified `res.cloudinary.com/<cloud>/image/upload/...` URLs; fallback manual sweep handles failed/item assets. | Best-effort immediate on erasure; `<= 30 days` SLA for any remaining media. |
| **PostHog (EU)** | Pseudonymous event history tied to UUID (optional analytics consent only) | Erasure events / API key deletion request queued if analytics consent was granted. | `<= 30 days` per UK GDPR Art. 17. |
| **GA4 / Meta Pixel** | Consent-gated browser cookies/events only | Local consent withdrawal clears client identifiers; server holds no ad-network profile. | Cookie expiry / withdrawal. |
| **Brevo / Resend** | Recipient email & delivery logs for verification/reset/nearby mails | No application sync API; provider suppresses/expires delivery logs per provider retention window. | `30–90 days` provider log expiry. |
| **Cloudflare Workers AI (`imgrc`)** | Transient uploaded JPEG bytes during inference | Stateless Worker (`Cache-Control: no-store`); images are never stored in KV/R2/D1. | `0 days` (in-memory per request). |
| **Railway Application Logs** | Redacted `event` / `release` / `errorClass` JSON (`safe-log.ts`) | Emails, tokens, URLs, and addresses are redacted before logging. | `<= 30 days` log retention. |
| **Supabase Postgres Backups** | Point-in-time encrypted snapshots | Production snapshots expire automatically on rolling schedule. **Restoration suppression:** any disaster-recovery restore must re-run `DELETE` / scrub against recorded erased UUIDs before reopening traffic. | Backup rolling window (`7–30 days`). |

## 3. Reauthentication, Safety Guards & Retryability

1. **Explicit confirmation:** Caller must send `{ "confirm": "DELETE" }` (`400` otherwise).
2. **Reauthentication:** Password-enabled accounts must verify `currentPassword` against the stored `passwordHash` (`401` if missing or invalid). Active JWT session is checked via `JwtAuthGuard` + `AuthSessionsService.assertActive`.
3. **Protected roles & shop ownership:** `admin` accounts and owners of `active = true` shops are rejected with `409 Conflict` so governance/venue records are not orphaned.
4. **Idempotent service retry:** Once a transaction commits (`status = 'deleted'` and all sessions revoked), subsequent HTTP calls using the revoked JWT receive `401 Unauthorized` as expected. At the service/transactional layer, repeating `eraseAccount` on a partially scrubbed or already-`deleted` row completes cleanly without failing on missing `passwordHash`.
