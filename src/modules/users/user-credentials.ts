import { FindOptionsSelect, getMetadataArgsStorage } from 'typeorm';

import { User } from './user.entity';

// passwordHash and resetOtpHash are select:false, so ordinary loads never carry
// them. The few credential checks (login, session creation, password reset and
// the reset-email outbox) pass this select to load every User column explicitly,
// including the hidden ones.
export const USER_SELECT_WITH_CREDENTIALS: FindOptionsSelect<User> = Object.fromEntries(
  getMetadataArgsStorage().filterColumns(User).map((column) => [column.propertyName, true]),
) as FindOptionsSelect<User>;
