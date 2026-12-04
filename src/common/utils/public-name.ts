/** The one label for a member with no usable first name, wherever other members see them. */
export const COMMUNITY_MEMBER_LABEL = 'Community member';

/**
 * F-01 / SEC-TC-REL-15: other members see a first name only. Never a last name,
 * and never anything derived from the email address.
 */
export function publicFirstName<T extends { firstName?: unknown }>(user: T | null | undefined): string {
  const firstName = typeof user?.firstName === 'string' ? user.firstName.trim() : '';
  return firstName || COMMUNITY_MEMBER_LABEL;
}
