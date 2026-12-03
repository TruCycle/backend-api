import { BadRequestException } from '@nestjs/common';
import type { Repository } from 'typeorm';

import * as postcodeUtils from '../../common/utils/postcode';

import type { KycProfile } from './kyc-profile.entity';
import { User } from './user.entity';
import { UsersService } from './users.service';

describe('Saving the user postcode through PATCH /users/me/profile', () => {
  const repo = { findOne: jest.fn(), save: jest.fn() };
  let service: UsersService;
  let stored: User;

  beforeEach(() => {
    jest.resetAllMocks();
    stored = Object.assign(new User(), { id: 'user-id', firstName: 'Synthetic', lastName: 'User', phone: null, postcode: null });
    repo.findOne.mockImplementation(async () => stored);
    repo.save.mockImplementation(async (user: User) => user);
    service = new UsersService(repo as unknown as Repository<User>, {} as Repository<KycProfile>);
  });

  it.each([
    ['e16 2rd', 'E16 2RD'],
    ['  E162RD ', 'E16 2RD'],
    ['sw1a1aa', 'SW1A 1AA'],
    ['M2  5BQ', 'M2 5BQ'],
  ])('saves a valid UK postcode %j in its standard form %s', async (input, expected) => {
    const result = await service.updateProfile('user-id', { postcode: input });
    expect(result.postcode).toBe(expected);
    expect(repo.save).toHaveBeenCalledWith(expect.objectContaining({ postcode: expected }));
  });

  it.each(['E16', 'NOT A POSTCODE', '12345', 'E16 2RD extra', 'London E16 2RD'])(
    'rejects %j with 400 and saves nothing', async (input) => {
      await expect(service.updateProfile('user-id', { postcode: input })).rejects.toBeInstanceOf(BadRequestException);
      expect(repo.save).not.toHaveBeenCalled();
    },
  );

  it('still clears the postcode with an empty value', async () => {
    stored.postcode = 'E16 2RD';
    expect((await service.updateProfile('user-id', { postcode: '' })).postcode).toBeNull();
  });

  it('lets a user with a legacy unvalidated postcode update their name when the form re-sends it unchanged', async () => {
    stored.postcode = 'legacy value';
    const result = await service.updateProfile('user-id', { firstName: 'Renamed', postcode: 'legacy value' });
    expect(result).toMatchObject({ first_name: 'Renamed', postcode: 'legacy value' });
  });

  it('exposes a full-postcode normaliser that rejects outward-only codes', () => {
    const normalize = (postcodeUtils as Record<string, unknown>).normalizeUkPostcode as ((value: string) => string | null) | undefined;
    expect(typeof normalize).toBe('function');
    expect(normalize?.('e162rd')).toBe('E16 2RD');
    expect(normalize?.('E16')).toBeNull();
  });
});
