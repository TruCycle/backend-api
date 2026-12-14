import { ArgumentsHost, BadRequestException, ExecutionContext, ForbiddenException, GoneException, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { DECORATORS } from '@nestjs/swagger/dist/constants';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';

import { HandoffEnabledGuard } from './handoff-enabled.guard';
import { handoffError } from './handoff-errors';
import { HandoffExceptionFilter } from './handoff-exception.filter';
import { HandoffController } from './handoff.controller';

function httpContext(method: string, url: string) {
  return {
    switchToHttp: () => ({ getRequest: () => ({ method, originalUrl: url, url }) }),
  } as unknown as ExecutionContext;
}

function responseHost() {
  const json = jest.fn();
  const status = jest.fn(() => ({ json }));
  const host = { switchToHttp: () => ({ getResponse: () => ({ status }) }) } as unknown as ArgumentsHost;
  return { host, status, json };
}

describe('Handoff v2 route boundary', () => {
  const previous = { flag: process.env.HANDOFF_V2_ENABLED, secret: process.env.HANDOFF_TOKEN_SECRET };
  afterEach(() => {
    if (previous.flag === undefined) delete process.env.HANDOFF_V2_ENABLED; else process.env.HANDOFF_V2_ENABLED = previous.flag;
    if (previous.secret === undefined) delete process.env.HANDOFF_TOKEN_SECRET; else process.env.HANDOFF_TOKEN_SECRET = previous.secret;
  });

  it('runs the flag check before authentication so flag-off answers 404 even without a token', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, HandoffController)).toEqual([HandoffEnabledGuard, JwtAuthGuard]);
  });

  it.each([
    [undefined, undefined],
    ['false', 'k'.repeat(48)],
    ['true', undefined],
    ['true', 'too-short'],
  ])('answers the default unknown-route 404 when HANDOFF_V2_ENABLED=%s', (flag, secret) => {
    if (flag === undefined) delete process.env.HANDOFF_V2_ENABLED; else process.env.HANDOFF_V2_ENABLED = flag;
    if (secret === undefined) delete process.env.HANDOFF_TOKEN_SECRET; else process.env.HANDOFF_TOKEN_SECRET = secret;
    const guard = new HandoffEnabledGuard();

    let thrown: unknown;
    try { guard.canActivate(httpContext('POST', '/handoff/tokens')); } catch (error) { thrown = error; }

    expect(thrown).toBeInstanceOf(NotFoundException);
    expect((thrown as NotFoundException).getResponse()).toEqual({
      statusCode: 404, message: 'Cannot POST /handoff/tokens', error: 'Not Found',
    });
  });

  it('lets requests through when the flag and secret are configured', () => {
    process.env.HANDOFF_V2_ENABLED = 'true';
    process.env.HANDOFF_TOKEN_SECRET = 'k'.repeat(48);
    expect(new HandoffEnabledGuard().canActivate(httpContext('POST', '/handoff/complete'))).toBe(true);
  });

  it('hides the handoff routes from the OpenAPI document while the flag is off at boot', () => {
    expect(Reflect.getMetadata(DECORATORS.API_EXCLUDE_CONTROLLER, HandoffController)).toEqual([true]);
  });
});

describe('Handoff error envelope', () => {
  it('adds the stable code next to the message', () => {
    const { host, status, json } = responseHost();
    new HandoffExceptionFilter().catch(handoffError(410, 'EXPIRED_OR_USED', 'This handoff code has expired or was already used'), host);
    expect(status).toHaveBeenCalledWith(410);
    expect(json).toHaveBeenCalledWith({
      status: 'error', code: 'EXPIRED_OR_USED', message: 'This handoff code has expired or was already used', data: null,
    });
    expect(handoffError(410, 'EXPIRED_OR_USED', 'x')).toBeInstanceOf(GoneException);
  });

  it('keeps the standard envelope for errors without a handoff code, including the flag-off 404', () => {
    const { host, status, json } = responseHost();
    new HandoffExceptionFilter().catch(new NotFoundException('Cannot POST /handoff/tokens'), host);
    expect(status).toHaveBeenCalledWith(404);
    expect(json).toHaveBeenCalledWith({ status: 'error', message: 'Cannot POST /handoff/tokens', data: null });
  });

  it('does not let a caller-controlled code through', () => {
    const { host, json } = responseHost();
    new HandoffExceptionFilter().catch(new ForbiddenException({ code: 'not a code<script>', message: 'Denied' }), host);
    expect(json).toHaveBeenCalledWith({ status: 'error', message: 'Denied', data: null });
  });
});

describe('Handoff body validation errors', () => {
  it('maps ValidationPipe failures to INVALID_REQUEST', () => {
    const { host, status, json } = responseHost();
    new HandoffExceptionFilter().catch(new BadRequestException(['code must be longer than or equal to 6 characters']), host);
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', code: 'INVALID_REQUEST', data: null }));
  });
});
