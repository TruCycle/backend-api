import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';

export type HandoffErrorCode =
  | 'WRONG_ACCOUNT'
  | 'EXPIRED_OR_USED'
  | 'NOT_FOUND'
  | 'CLAIM_NOT_APPROVED'
  | 'CLAIM_CONFLICT'
  | 'SHOP_UNAVAILABLE'
  | 'TOO_MANY_ATTEMPTS'
  | 'INVALID_REQUEST';

export const HANDOFF_ERROR_CODE_PATTERN = /^[A-Z][A-Z_]{1,40}$/;

type HandoffErrorStatus = 400 | 403 | 404 | 409 | 410 | 429;

/** A standard Nest exception whose body carries a stable machine-readable code. */
export function handoffError(status: HandoffErrorStatus, code: HandoffErrorCode, message: string): HttpException {
  const body = { code, message };
  switch (status) {
    case 400: return new BadRequestException(body);
    case 403: return new ForbiddenException(body);
    case 404: return new NotFoundException(body);
    case 409: return new ConflictException(body);
    case 410: return new GoneException(body);
    case 429: return new HttpException(body, HttpStatus.TOO_MANY_REQUESTS);
  }
}
