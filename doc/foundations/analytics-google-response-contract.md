# Google new-user response contract (A05 proposal)

`POST /auth/google` adds the boolean `data.is_new_user` from the service's existing
confirmed `created` result. It is true for an account created by this request and
false when linking/signing in an existing account, including the existing
concurrent-create recovery path. User/token fields and authentication policy are
unchanged. Tests cover true/false service outcomes and controller projection.

This does not send analytics, infer consent or introduce database/schema changes.
A consent-gated frontend may count Google signup only for literal true. Old or
malformed responses must not be interpreted as a new user. Existing consumers can
ignore this additive field. Independent integration review and exact release
approval are required before deployment; this proposal is not A05 acceptance.

The transition metadata below complements the Google contract. A successful HTTP
response alone is insufficient proof of a new physical completion.

## First-transition metadata (A01 coordination)

Found status updates and cancellations add `transitioned: true` only after an
actual change. Repeated terminal/status/cancel requests return false. The status
reconfirmation path returns true after its existing locked change. Cancellation
now responds 200 with this body instead of 204 No Content (a 204 drops the body);
callers that ignore the body are unaffected, but anything asserting 204 must accept 200.
Existing transaction/row-lock, notification and reward behaviour is preserved.

Partner dropoff adds `transitioned: true` for pending_dropoff to awaiting_collection
(or a rejection), and false for repeated acceptance of an already awaiting item.
The frontend counts only accepted+true, so rejection is never a dropoff analytics
success. Existing accepted retry/scan-history semantics remain unchanged. No claim
of total retry idempotency is made: existing scan records/alerts may still repeat.

These flags are response metadata, not server analytics. Tests cover sequential
first/repeat outcomes under the existing pessimistic-lock path. They do not replace
real database concurrency, physical handoff, hosted acceptance or independent
review. No database schema/provider/release configuration is changed.

## Confirmed collection measurements (A05)

Manual and QR claim completion return `category` and `weight_kg` on first and
already-completed outcomes, taken from the locked claim's item. Missing, nonfinite
or negative weight is null; real zero is preserved. No estimated/carbon weight is
substituted. The consumer must retain completed/already_completed gating; these
measurements alone are not evidence of a new collection. No new server event is sent.

## Email activation metadata (A01)

`POST /auth/verify` adds `data.activated`, true only for the request that moved a
pending account to active. Re-opened links, refreshes and retries on an already
active account return `verified: true` with `activated: false`. `verified` is
unchanged. A consent-gated frontend may count `email_verified` only for literal
true. Tests cover first/repeat at service and HTTP level.
