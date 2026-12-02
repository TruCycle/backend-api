import { CallHandler, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { firstValueFrom, of } from 'rxjs';
import { getMetadataArgsStorage } from 'typeorm';

import { ResponseInterceptor } from '../../src/common/interceptors/response.interceptor';
import { stripPrivateFields } from '../../src/common/security/private-fields';
import { USER_SELECT_WITH_CREDENTIALS } from '../../src/modules/users/user-credentials';
import { User } from '../../src/modules/users/user.entity';

const MARKER = '$2b$10$MARKER-HASH-NEVER-SERIALISE';

describe('Credential columns are never loaded by default', () => {
  const columns = getMetadataArgsStorage().filterColumns(User);
  it.each(['passwordHash', 'resetOtpHash'])('%s is select:false on the User entity', (property) => {
    expect(columns.find((column) => column.propertyName === property)?.options.select).toBe(false);
  });

  it('the explicit credential select includes the hidden columns and every other column', () => {
    for (const column of columns) expect(USER_SELECT_WITH_CREDENTIALS).toHaveProperty(column.propertyName, true);
  });
});

describe('stripPrivateFields', () => {
  it('removes credential and private fields at any depth, in camel and snake case', () => {
    const when = new Date('2026-12-02T00:00:00Z');
    const input = {
      id: 'u1', passwordHash: MARKER, password_hash: MARKER, resetOtpHash: MARKER, reset_otp_hash: MARKER,
      resetOtpExpiresAt: when, googleId: 'g', google_id: 'g',
      nested: [{ donor: { id: 'd', passwordHash: MARKER } }], createdAt: when,
    };
    const output = stripPrivateFields(input) as Record<string, any>;
    expect(JSON.stringify(output)).not.toContain(MARKER);
    expect(output).not.toHaveProperty('googleId');
    expect(output).not.toHaveProperty('resetOtpExpiresAt');
    expect(output.createdAt).toBe(when);
    expect(output.nested[0].donor).toEqual({ id: 'd' });
  });
});

describe('ResponseInterceptor strips private fields from every response', () => {
  const context = (skip: boolean) => ({
    switchToHttp: () => ({ getResponse: () => ({ statusCode: 200 }) }),
    getHandler: () => () => undefined,
    getClass: () => class {},
    _skip: skip,
  }) as unknown as ExecutionContext;
  const reflector = (skip: boolean) => ({ getAllAndOverride: () => skip }) as unknown as Reflector;
  const handler = (body: unknown): CallHandler => ({ handle: () => of(body) });

  it.each([false, true])('envelope skipped: %s', async (skip) => {
    const body = { user: { id: 'u1', email: 'a@example.com', passwordHash: MARKER, resetOtpHash: MARKER } };
    const result = await firstValueFrom(new ResponseInterceptor(reflector(skip)).intercept(context(skip), handler(body)));
    expect(JSON.stringify(result)).not.toContain(MARKER);
    expect(JSON.stringify(result)).toContain('a@example.com');
  });
});
