# Operational alerts and monitoring (`DEP-301`, `DEP-304`)

Production telemetry relies on single-line, redacted JSON warning events logged to Railway (`Backend API`, `production` environment). No PII (email, user ID, IP address, or token) is emitted in structured limiter events.

## Owner alert destination & acknowledgement
- **Primary alert recipient:** Ade (`ade.adedo@gmail.com`) via Railway project deployment and observability notifications.
- **Acknowledgement target:** Acknowledge `outcome: "unavailable"` alerts within 15 minutes during active hours; review `outcome: "limited"` bursts once daily.

## Railway log filter queries

### 1. Request and login-failure rate limits (`request_rate_limit`)
Filter string:
`"event":"request_rate_limit"`

Signals covered:
- `operation`: endpoint bucket (`register`, `login`, `google`, `refresh`, `resend`, `reset_request`, `reset_attempt`, `claim_create`, `claim_approve`, `claim_complete`, `qr_scan`, `qr_write`, `review_create`, `message_send`, `profile_update`, `login_failed`)
- `scope`: `account` or `ip`
- `outcome`: `limited` (HTTP `429` + `Retry-After`) or `unavailable` (DB/counter failure: fail-closed `503` on auth routes and `LoginFailureBudget`, fail-open on non-auth routes via `RequestRateLimitInterceptor`)
- `release`: git SHA of the running container

### 2. Auth global and reset-email budgets (`auth_rate_limit`)
Filter string:
`"event":"auth_rate_limit"`

Signals covered:
- `scope`: `global` or `reset_email`
- `operation`: `register`, `login`, `google`, `resend`, `reset_request`, `reset_attempt`, `refresh`
- `outcome`: `limited` or `unavailable`

### 3. Found-item expiry sweep (`found_item_lifecycle_sweep`)
Filter string:
`"event":"found_item_lifecycle_sweep"`

Signals covered:
- `outcome`: `completed` (`nudged` / `expired` counts), `candidate_failures`, or `failed`

## Response & rollback playbook
1. **`outcome: "unavailable"` on `request_rate_limit` or `auth_rate_limit`:**
   - Immediately inspect `GET /health/ready` and Supabase Postgres connectivity.
   - Emergency mitigation (no redeploy commit needed): temporarily unset the affected Railway variable (`REQUEST_RATE_LIMITS` or `AUTH_RESET_EMAIL_LIMITS`) and redeploy while investigating DB health.
   - **Important coupling rule:** `AuthResetEmailLimiter` throws on startup if `AUTH_RESET_EMAIL_LIMITS` is set without `AUTH_RATE_LIMITS`. Whenever you unset `AUTH_RATE_LIMITS`, **you must unset `AUTH_RESET_EMAIL_LIMITS` at the same time**.
2. **Sustained `outcome: "limited"` spike (`HTTP 429`):**
   - Check which `operation` and `scope` is firing.
   - If legitimate traffic hits a tight cap, increase that single operation budget in `REQUEST_RATE_LIMITS` or `AUTH_RATE_LIMITS` JSON without disabling other routes.
3. **`outcome: "failed"` or repeated `candidate_failures` on `found_item_lifecycle_sweep`:**
   - Unset `FOUND_ITEM_LIFECYCLE_SWEEP_ENABLED` (or set `false`) to stop the 5-minute sweep cleanly.
