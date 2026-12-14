import { Readable } from 'stream';

import { CallHandler, ExecutionContext, StreamableFile } from '@nestjs/common';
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

  it('removes the reset-code attempt count and its window start, in camel and snake case', () => {
    const output = stripPrivateFields({
      id: 'u1', resetOtpFailedAttempts: 3, reset_otp_failed_attempts: 3,
      resetOtpWindowStartedAt: new Date(0), reset_otp_window_started_at: new Date(0),
    });
    expect(output).toEqual({ id: 'u1' });
  });
});

describe('stripPrivateFields edge cases', () => {
  it('sanitises an object reached twice through shared references', () => {
    const user = { id: 'u', passwordHash: MARKER, googleId: 'g' };
    const output = stripPrivateFields({ a: user, b: user, list: [user] }) as Record<string, any>;
    expect(JSON.stringify(output)).not.toContain(MARKER);
    expect(output.b).toEqual({ id: 'u' });
    expect(output.list[0]).toEqual({ id: 'u' });
  });

  it('handles cycles without throwing', () => {
    const node: Record<string, unknown> = { id: 'n', passwordHash: MARKER };
    node.self = node;
    const output = stripPrivateFields(node) as Record<string, any>;
    expect(output.passwordHash).toBeUndefined();
    expect(output.self).toBe(output);
  });

  it('returns streams, files and other non-plain objects unchanged', () => {
    const file = new StreamableFile(Buffer.from([0x89, 0x50, 0x4e, 0x47]), { type: 'image/png' });
    const stream = Readable.from(['x']);
    const map = new Map([['k', 'v']]);
    expect(stripPrivateFields(file)).toBe(file);
    expect(stripPrivateFields(stream)).toBe(stream);
    expect(stripPrivateFields(map)).toBe(map);
    expect(stripPrivateFields({ file }).file).toBe(file);
  });

  it('sanitises TypeORM entity instances', () => {
    const entity = Object.assign(new User(), { id: 'u', email: 'a@example.com', passwordHash: MARKER, googleId: 'g' });
    const output = stripPrivateFields({ user: entity }) as Record<string, any>;
    expect(JSON.stringify(output)).not.toContain(MARKER);
    expect(output.user).not.toHaveProperty('googleId');
    expect(output.user.email).toBe('a@example.com');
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

  it('passes a StreamableFile through on an envelope-skipping route', async () => {
    const file = new StreamableFile(Buffer.from([0x89, 0x50, 0x4e, 0x47]), { type: 'image/png' });
    const result = await firstValueFrom(new ResponseInterceptor(reflector(true)).intercept(context(true), handler(file)));
    expect(result).toBe(file);
  });

  it.each([false, true])('envelope skipped: %s', async (skip) => {
    const body = { user: { id: 'u1', email: 'a@example.com', passwordHash: MARKER, resetOtpHash: MARKER } };
    const result = await firstValueFrom(new ResponseInterceptor(reflector(skip)).intercept(context(skip), handler(body)));
    expect(JSON.stringify(result)).not.toContain(MARKER);
    expect(JSON.stringify(result)).toContain('a@example.com');
  });
});
