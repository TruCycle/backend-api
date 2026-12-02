# S06: Sign-up consent checkbox (design note)

**Owner:** Ade. **Status:** design for review. No code or migration has been made.

**Who does what.** **Ade:** send this note for legal review (every **[LEGAL REVIEW]** point), then brief a developer to build it. Everything else here is a build specification for that developer.

> **Not legal advice.** The copy and the choice of lawful basis are drafts, marked **[LEGAL REVIEW]**.

## 1. Today

- `web-frontend` `SignupPage.tsx` shows the passive line *"By continuing, you agree to our Terms of Service and Privacy Policy"*, without links and without a checkbox. Nothing is recorded.
- Accounts are also created by **Google sign-in**: the button on `/signup`, and One Tap on `/signup`, `/login` and the home page (`useGoogleOneTap`). All of them call `POST /auth/google` with only an `id_token`. That path shows no terms text at all.
- `/terms`, `/privacy` and `/cookies` pages exist.
- Analytics consent is separate and **device-level**: `tc-tracking-consent` in `localStorage` (`trackingConsent.ts`), set from `TrackingConsentBanner`, with 20-day re-prompts after a rejection. It is not linked to an account.

## 2. What the checkbox says (draft copy) [LEGAL REVIEW]

One required checkbox, unticked by default, directly above the **Create account** button:

> ☐ I agree to the TruCycle [Terms of Service](/terms) and have read the [Privacy Policy](/privacy), which explains how my information is used. I am 16 or older.

Error if the box isn't ticked when the form is submitted: *"Please agree to the Terms of Service to create your account."*

Notes for the reviewer:

- Agreeing to the **Terms** is a contract term. The Privacy Policy is **acknowledged**, not "consented to", because the processing needed to run the account rests on contract, not consent. Don't word it as "I consent to processing".
- The age line is a placeholder. **[LEGAL REVIEW]** the minimum age and whether it belongs in the checkbox.
- **Do not bundle marketing or analytics** into this checkbox. If marketing email is ever added, it needs its own unticked, optional box. The nearby-item alert emails (`NEARBY_ITEM_ALERT_*`) are a borderline case: **[LEGAL REVIEW]** whether they count as service messages or marketing, and so whether they need their own opt-in.
- Links open in a new tab, so the form isn't lost.

## 3. Where it is stored (needs a migration)

This **needs a schema migration**. Propose **additive, nullable** columns on `"user"`:

```sql
ALTER TABLE "user"
  ADD COLUMN terms_accepted_at timestamptz NULL,
  ADD COLUMN terms_version text NULL,
  ADD COLUMN privacy_version text NULL;
```

- Versions are short identifiers such as `2026-12-01`, exported by the frontend legal pages and validated by the backend against an allowlist (`TERMS_CURRENT_VERSION` config, which is not a secret).
- Existing users keep `NULL`. That means they signed up under the passive notice. A later re-acceptance prompt is optional. **[LEGAL REVIEW]** whether it's needed when the terms change.
- The migration takes a brief `ACCESS EXCLUSIVE` lock, with no rewrite (nullable, no default). Apply it to staging first, with `migrate-windows.md` and S02 step 7.
- Optional: an append-only `consent_event (id, user_id, kind, version, accepted_at)` table, if a full history of re-acceptances is wanted. RLS on, revoked from `anon`/`authenticated`. It isn't needed for version 1.

**API:**

- `RegisterDto` gains `accept_terms: true` (`@Equals(true)`) and `terms_version`, `privacy_version` (`@IsIn(allowlist)`). The backend sets `terms_accepted_at = now()` (server time, never the client's clock) in the same transaction that creates the user.
- `GoogleLoginDto` gains the same **optional** fields. When the Google token maps to **no existing user**, the backend returns `422 { code: 'terms_required' }` instead of creating the account. The frontend shows the same checkbox in a small dialog and retries with the fields. Existing Google users are unaffected.
- **Release in two steps** (the coordinated-release rule in `closeout-plan.md`): first ship the backend accepting the fields **optionally**, plus the frontend sending them. Only then make them **required**. A required field shipped before the new frontend would block every sign-up.

## 4. How it fits with the analytics consent banner

They are separate mechanisms and must stay separate.

| | Sign-up checkbox | Analytics banner |
|---|---|---|
| Purpose | Accept the Terms, acknowledge the Privacy Policy | PECR/UK GDPR consent for non-essential cookies and analytics (GA, Meta, PostHog) |
| Scope | The account | The device or browser |
| Stored | Server: `"user".terms_*` | Client: `localStorage` `tc-tracking-consent` |
| Required? | Yes, to create an account | No. Rejecting must be as easy as accepting. |

Rules:

- Ticking the sign-up box **must not** set `tc-tracking-consent` or switch on analytics.
- The banner may appear on `/signup` as on any page. It must not cover the checkbox or the button on small screens (check at 360 px).
- Auth routes emit no analytics events (existing rule, `docs/cloudflare-staging.md`). That stays true.
- The Privacy Policy should describe both: account data under contract, and analytics under consent through the banner.

## 5. Acceptance criteria

1. `/signup` shows an **unticked** checkbox with the approved copy and working links to `/terms` and `/privacy`, which open in a new tab.
2. Submitting without ticking it shows the inline error, sends no request, and moves focus to the checkbox. The error is linked with `aria-describedby`.
3. The checkbox has a proper `<label>`, works by keyboard, and meets a 44×44 px tap target.
4. A successful email sign-up stores `terms_accepted_at` (server time), `terms_version` and `privacy_version` on the new user.
5. Once the field is required, the API rejects a register request without `accept_terms: true` or with an unknown version (400), and no user row is created.
6. A **new** Google user is asked to tick the same box before the account is created. A **returning** Google user signs in with no extra step.
7. Ticking the box changes nothing in `tc-tracking-consent`, and no analytics request fires on `/signup` before banner consent.
8. Existing users keep working with `terms_accepted_at = NULL`.
9. The migration is additive and nullable, and is applied to staging before production.
10. The copy has legal sign-off **before** release, and the version identifiers match the published `/terms` and `/privacy` pages.
