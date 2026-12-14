import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';

import { isHandoffV2Enabled } from './handoff-config';

/**
 * Runs before authentication. While HANDOFF_V2_ENABLED is off (or the signing
 * secret is missing) every /handoff route answers exactly like an unknown route.
 */
@Injectable()
export class HandoffEnabledGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (isHandoffV2Enabled()) return true;
    const request = context.switchToHttp().getRequest<{ method?: string; originalUrl?: string; url?: string }>();
    throw new NotFoundException(`Cannot ${request.method} ${request.originalUrl ?? request.url}`);
  }
}
