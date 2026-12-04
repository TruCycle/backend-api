import { COMMUNITY_MEMBER_LABEL, publicFirstName } from './public-name';

// F-01: other members see a first name only, never a last name or anything from the email.
describe('publicFirstName', () => {
  it('uses the first name only', () => {
    expect(publicFirstName({ firstName: 'Jane', lastName: 'Doe' })).toBe('Jane');
    expect(publicFirstName({ firstName: '  Jane  ', lastName: 'Doe' })).toBe('Jane');
  });

  it.each([
    ['no user', null],
    ['no first name', { firstName: null, lastName: 'Doe' }],
    ['a blank first name', { firstName: '   ', lastName: 'Doe' }],
    ['a non-string first name', { firstName: 42 as unknown as string, lastName: 'Doe' }],
  ])('falls back to "Community member" for %s, never the last name', (_label, user) => {
    expect(publicFirstName(user)).toBe('Community member');
    expect(publicFirstName(user)).not.toContain('Doe');
  });

  it('never reads the email', () => {
    expect(publicFirstName({ firstName: null, email: 'jane.doe@example.test' } as never)).toBe(COMMUNITY_MEMBER_LABEL);
  });

  it('keeps the one wording used everywhere', () => {
    expect(COMMUNITY_MEMBER_LABEL).toBe('Community member');
  });
});
