// Partner accounts are granted by approval. Self-service partner sign-up
// (register as partner, or upgrade an account to partner) stays closed unless
// PARTNER_SELF_SIGNUP_ENABLED is exactly 'true'.
export function partnerSelfSignupEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environment.PARTNER_SELF_SIGNUP_ENABLED === 'true';
}

export const PARTNER_BY_APPROVAL_MESSAGE = 'Partner accounts are created by approval. Contact TruCycle to become a partner.';
