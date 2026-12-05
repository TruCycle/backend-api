import { ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import { Response } from 'express';

import { HttpExceptionFilter } from '../../common/filters/http-exception.filter';

import { HANDOFF_ERROR_CODE_PATTERN } from './handoff-errors';

/**
 * Same envelope as the global filter, plus a top-level `code` for handoff
 * errors: { status: 'error', code, message, data: null }. Anything without a
 * well-formed code (including the flag-off 404 and 5xx) is delegated unchanged,
 * except body-validation 400s, which get INVALID_REQUEST.
 */
@Catch()
export class HandoffExceptionFilter extends HttpExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    if (exception instanceof HttpException && exception.getStatus() < 500) {
      const body = exception.getResponse() as { code?: unknown; message?: unknown } | string;
      if (
        body && typeof body === 'object' &&
        typeof body.code === 'string' && HANDOFF_ERROR_CODE_PATTERN.test(body.code) &&
        typeof body.message === 'string'
      ) {
        const res = host.switchToHttp().getResponse<Response>();
        res.status(exception.getStatus()).json({ status: 'error', code: body.code, message: body.message, data: null });
        return;
      }
      if (exception.getStatus() === 400) {
        // Body validation (ValidationPipe) failures: same code as the service's own 400s.
        const res = host.switchToHttp().getResponse<Response>();
        res.status(400).json({ status: 'error', code: 'INVALID_REQUEST', message: 'Invalid request body', data: null });
        return;
      }
    }
    super.catch(exception, host);
  }
}
