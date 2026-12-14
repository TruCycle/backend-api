# S09: Token-lifetime and cookie hardening threat model (`DEP-300`, `HV-14`)

Recorded 9 December 2026 (`backend-api` at `3cb658f`, `web-frontend` at `42f44e2`).

## Current production posture
- **Short-lived access JWT:** `JWT_EXPIRES_IN=15m` (live since Release 2).
- **Durable rotating refresh sessions (migration `029`):** Refresh tokens are stored in `public.auth_session`, rotated on use with replay detection (`refreshHash` + `previousRefreshHash`), and revocable individually (`/auth/logout`) or per user (`/auth/logout-all`).
- **Browser token transport:** `web-frontend` authenticates with `Authorization: Bearer <accessToken>`, `credentials: false` on CORS (`allowedOrigins` allowlist, explicit origins only), and refresh/session state stored in browser web storage (`localStorage` / `sessionStorage`).
- **Response headers:** API sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, and `Referrer-Policy: no-referrer`.

## Threat model

| Threat | Current mitigation | Remaining exposure |
|---|---|---|
| **XSS token exfiltration** | Strict CSP target, safe rendering, short `15m` access TTL, refresh rotation + replay family revocation (`AuthSessionsService`). | A successful XSS payload in `web-frontend` can read tokens in web storage or abuse active sessions until revoked. Enforcement of strict web CSP (`O-3`) is still Report-Only on production. |
| **CSRF on state-changing routes** | `Authorization: Bearer` header is not sent automatically by the browser; CORS enforces `credentials: false` and explicit origin allowlist (`http-exposure.ts`). | Immune to classic cookie-based CSRF today. Migrating refresh tokens to `httpOnly` cookies would re-introduce CSRF surface and require SameSite + Origin/CSRF token checks. |
| **Downgrade / MITM** | Cloudflare + HTTPS at origin (`api.trucycle.co.uk`, `trucycle.co.uk`). | HSTS (`O-1`) is deferred/pending Cloudflare setting confirmation. |
| **Abuse / brute force** | `REQUEST_RATE_LIMITS={}`, `LoginFailureBudget`, `AUTH_RATE_LIMITS`, `AUTH_RESET_EMAIL_LIMITS`, and 10-check OTP reset budget (`039`) active on production. | Ongoing monitoring via redacted `request_rate_limit` / `auth_rate_limit` logs (`doc/release/alerts-and-monitoring.md`). |

## Decision options for Ade (`DEP-300`)
- **Option A — Record only (Recommended for launch):** Keep the current 15-minute access token + durable rotating refresh session architecture, close `O-1` (HSTS) and `O-3` (enforced strict CSP on `web-frontend` after Silo G lands), and close `DEP-300` as a documented design decision.
- **Option B — Full `httpOnly` cookie migration (Post-launch):** Move refresh (and optionally access) tokens to `httpOnly; Secure; SameSite=Lax` cookies, enable `credentials: true` with strict `Origin`/`Referer` and CSRF token middleware across `backend-api` and `web-frontend`, and re-test cross-subdomain WebSocket auth (`api.trucycle.co.uk` <-> `trucycle.co.uk`).

**Cross-reference:** Once Ade picks Option A or Option B and `O-1`/`O-3` are confirmed, `DEP-300` (`HV-14`) can be closed.
