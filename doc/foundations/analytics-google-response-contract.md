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

Other transition contracts (found status/cancellation and repeated partner dropoff)
remain separate unfinished work. A successful HTTP response alone is insufficient
proof of a new physical completion.
