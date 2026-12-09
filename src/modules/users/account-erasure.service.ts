import { v2 as cloudinary } from 'cloudinary';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';

import { PasswordService } from '../../common/security/password.service';
import { releaseLogFields } from '../../common/utils/safe-log';
import { AuthSessionsService } from '../auth/auth-sessions.service';

import { DeleteAccountDto } from './dto/delete-account.dto';
import { RoleCode } from './role.entity';
import { USER_SELECT_WITH_CREDENTIALS } from './user-credentials';
import { User, UserStatus } from './user.entity';

export type MediaCleanupStatus = 'deleted' | 'none' | 'skipped_unconfigured' | 'failed';

export interface AccountErasureResult {
  erased: true;
  user_id: string;
  media_cleanup: MediaCleanupStatus;
}

@Injectable()
export class AccountErasureService {
  private readonly logger = new Logger(AccountErasureService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly sessions: AuthSessionsService,
    private readonly passwordService: PasswordService,
  ) {}

  isEnabled(): boolean {
    return process.env.ACCOUNT_ERASURE_ENABLED === 'true';
  }

  /**
   * Extract a verified Cloudinary public ID strictly matching the configured
   * cloud name so external URLs or path traversal segments are never forwarded.
   */
  extractCloudinaryPublicId(url: string | null | undefined, cloudName: string): string | null {
    if (!url || !cloudName) return null;
    let parsed: URL;
    try {
      parsed = new URL(url.trim());
    } catch {
      return null;
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname.toLowerCase() !== 'res.cloudinary.com' ||
      parsed.username ||
      parsed.password ||
      parsed.port
    ) {
      return null;
    }
    const prefix = `/${cloudName}/image/upload/`;
    if (!parsed.pathname.startsWith(prefix)) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(parsed.pathname.slice(prefix.length));
    } catch {
      return null;
    }
    const withoutVersion = decoded.replace(/^v\d+\//, '');
    const withoutExtension = withoutVersion.replace(/\.[a-z0-9]+$/i, '');
    if (!withoutExtension || [...withoutExtension].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f || ch === '\\')) {
      return null;
    }
    const segments = withoutExtension.split('/');
    if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
      return null;
    }
    return withoutExtension;
  }

  async eraseAccount(userId: string, dto: DeleteAccountDto): Promise<AccountErasureResult> {
    if (!this.isEnabled()) {
      throw new NotFoundException();
    }
    if (typeof userId !== 'string' || !userId.trim()) {
      throw new UnauthorizedException();
    }
    if (dto?.confirm !== 'DELETE') {
      throw new BadRequestException('Type DELETE to confirm account erasure');
    }

    const { previousProfileImageUrl } = await this.dataSource.transaction(async (manager) => {
      const userRepo = manager.getRepository(User);
      const user = await userRepo.findOne({
        where: { id: userId },
        select: USER_SELECT_WITH_CREDENTIALS,
        lock: { mode: 'pessimistic_write' },
        loadEagerRelations: false,
      });
      if (!user) {
        throw new NotFoundException('User not found');
      }

      const roleRows: Array<{ code?: string }> = await manager.query(
        'SELECT r.code AS code FROM public.user_role ur INNER JOIN public.role r ON r.id = ur.role_id WHERE ur.user_id = $1',
        [userId],
      );
      if (roleRows.some((row) => row?.code === RoleCode.ADMIN)) {
        throw new ConflictException('Admin accounts cannot self-erase; transfer admin access first');
      }

      const shopRows: Array<{ cnt?: string | number }> = await manager.query(
        'SELECT COUNT(1) AS cnt FROM public.shop WHERE owner_user_id = $1 AND active = true',
        [userId],
      );
      if (Number(shopRows?.[0]?.cnt || 0) > 0) {
        throw new ConflictException('Active partner shop owners must deactivate or transfer shops before erasure');
      }

      // Enforce current-password reauthentication while passwordHash exists;
      // an already-scrubbed account permits safe idempotent retries.
      if (user.passwordHash) {
        const providedPassword = typeof dto.currentPassword === 'string' ? dto.currentPassword : '';
        const matches = providedPassword.length > 0 && (await this.passwordService.compare(providedPassword, user.passwordHash));
        if (!matches) {
          throw new UnauthorizedException('Current password is required to delete this account');
        }
      }

      const capturedProfileImage = user.profileImageUrl ?? null;

      user.email = `deleted+${user.id}@erased.trucycle.invalid`;
      user.firstName = null;
      user.lastName = null;
      user.phone = null;
      user.postcode = null;
      user.profileImageUrl = null;
      user.googleId = null;
      user.passwordHash = null;
      user.resetOtpHash = null;
      user.resetOtpExpiresAt = null;
      user.resetOtpFailedAttempts = 0;
      user.resetOtpWindowStartedAt = null;
      user.referredBy = null;
      user.status = UserStatus.DELETED;
      await userRepo.save(user);

      await this.sessions.revokeAllInTransaction(manager, user.id);

      await manager.query('DELETE FROM public.address WHERE user_id = $1', [user.id]);
      await manager.query('DELETE FROM public.kyc_profile WHERE user_id = $1', [user.id]);
      await manager.query('DELETE FROM public.auth_email_outbox WHERE user_id = $1', [user.id]);
      await manager.query('DELETE FROM public.notification WHERE user_id = $1', [user.id]);
      await manager.query("DELETE FROM public.item WHERE donor_id = $1 AND status IN ('draft', 'active')", [user.id]);
      await manager.query(
        "UPDATE public.item SET address_line = 'Removed', postcode = 'Removed', delivery_preferences = NULL WHERE donor_id = $1",
        [user.id],
      );

      return { previousProfileImageUrl: capturedProfileImage };
    });

    const mediaCleanup = await this.cleanupProfileMedia(previousProfileImageUrl);
    this.logger.log(JSON.stringify({ event: 'account_erased', media_cleanup: mediaCleanup, ...releaseLogFields() }));

    return {
      erased: true,
      user_id: userId,
      media_cleanup: mediaCleanup,
    };
  }

  private async cleanupProfileMedia(profileImageUrl: string | null): Promise<MediaCleanupStatus> {
    if (!profileImageUrl) return 'none';

    const cloudName = process.env.CLOUDINARY_CLOUD_NAME || '';
    const apiKey = process.env.CLOUDINARY_API_KEY || '';
    const apiSecret = process.env.CLOUDINARY_API_SECRET || '';
    const publicId = this.extractCloudinaryPublicId(profileImageUrl, cloudName);
    if (!publicId) return 'none';

    if (!cloudName || !apiKey || !apiSecret) {
      return 'skipped_unconfigured';
    }

    try {
      cloudinary.config({ cloud_name: cloudName, api_key: apiKey, api_secret: apiSecret, secure: true });
      await cloudinary.uploader.destroy(publicId, { invalidate: true });
      return 'deleted';
    } catch {
      return 'failed';
    }
  }
}
