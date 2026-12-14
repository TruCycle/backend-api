import { GUARDS_METADATA, INTERCEPTORS_METADATA } from '@nestjs/common/constants';

import { AuthRateLimitGuard } from '../../modules/auth/auth-rate-limit.guard';
import { AuthController } from '../../modules/auth/auth.controller';
import { HandoffController } from '../../modules/handoff/handoff.controller';
import { ClaimsController } from '../../modules/claims/claims.controller';
import { ItemsController } from '../../modules/items/items.controller';
import { MessagesController } from '../../modules/messages/messages.controller';
import { QrController } from '../../modules/qr/qr.controller';
import { ReviewsController } from '../../modules/reviews/reviews.controller';
import { UsersController } from '../../modules/users/users.controller';

import { requestRateOperationOf, RequestRateLimitGuard, RequestRateLimitInterceptor } from './request-rate-limit';

// Each abuse-prone write named in SEC-TC-REL-04 carries a per-address and per-account budget.
const covered: Array<[string, { prototype: object }, string, string]> = [
  ['POST /auth/register', AuthController, 'register', 'register'],
  ['POST /auth/login', AuthController, 'login', 'login'],
  ['POST /auth/google', AuthController, 'googleLogin', 'google'],
  ['POST /auth/refresh', AuthController, 'refresh', 'refresh'],
  ['POST /auth/resend-verification', AuthController, 'resendVerification', 'resend'],
  ['POST /auth/forget-password', AuthController, 'forgetPassword', 'reset_request'],
  ['POST /auth/reset-password', AuthController, 'resetPassword', 'reset_attempt'],
  ['POST /claims', ClaimsController, 'create', 'claim_create'],
  ['PATCH /claims/:id/approve', ClaimsController, 'approve', 'claim_approve'],
  ['POST /items/:id/collect', ItemsController, 'collect', 'claim_complete'],
  ['POST /qr/item/:itemId/claim-out', QrController, 'claimOut', 'claim_complete'],
  ['POST /handoff/complete', HandoffController, 'complete', 'claim_complete'],
  ['POST /qr/scan', QrController, 'scan', 'qr_scan'],
  ['POST /qr/item/:itemId/dropoff-in', QrController, 'dropoffIn', 'qr_write'],
  ['POST /qr/item/:itemId/recycle-in', QrController, 'recycleIn', 'qr_write'],
  ['POST /qr/item/:itemId/recycle-out', QrController, 'recycleOut', 'qr_write'],
  ['POST /reviews', ReviewsController, 'create', 'review_create'],
  ['POST /messages/rooms/:roomId/messages/text', MessagesController, 'sendDirectMessage', 'message_send'],
  ['POST /messages/rooms/:roomId/messages/general', MessagesController, 'sendGeneralMessage', 'message_send'],
  ['PATCH /users/me/profile', UsersController, 'updateProfile', 'profile_update'],
  ['PATCH /users/me/profile-image', UsersController, 'updateProfileImage', 'profile_update'],
  ['DELETE /users/me', UsersController, 'deleteMe', 'profile_update'],
];

// POST /messages/rooms/:roomId/messages/image is refused by MessageAttachmentsUnavailableGuard
// before any interceptor runs, so it has no budget until attachments return.
describe('request rate-limit coverage', () => {
  it.each(covered)('%s is limited as %s', (route, controller, method, operation) => {
    const handler = (controller.prototype as Record<string, unknown>)[method] as object;
    expect(handler).toBeInstanceOf(Function);
    expect(requestRateOperationOf(handler)).toBe(operation);
    if (route.startsWith('POST /auth/')) {
      // The address budget runs first, so a refused request never spends the global AUTH_RATE_LIMITS budget.
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([RequestRateLimitGuard, AuthRateLimitGuard]);
      expect(Reflect.getMetadata(INTERCEPTORS_METADATA, handler)).toBeUndefined();
    } else {
      expect(Reflect.getMetadata(INTERCEPTORS_METADATA, handler)).toContain(RequestRateLimitInterceptor);
    }
  });
});
