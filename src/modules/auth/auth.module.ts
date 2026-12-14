import { Module , forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PasswordService } from '../../common/security/password.service';
import { ItemGeocodingService } from '../items/item-geocoding.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { Role } from '../users/role.entity';
import { UserRole } from '../users/user-role.entity';
import { User } from '../users/user.entity';
import { KycProfile } from '../users/kyc-profile.entity';

import { LoginFailureBudget } from './login-failure-budget';
import { AuthResetEmailLimiter } from './auth-rate-limit.guard';
import { AuthEmailOutboxService } from './auth-email-outbox.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { Shop } from '../shops/shop.entity';


@Module({
  imports: [
    TypeOrmModule.forFeature([User, Role, UserRole, Shop, KycProfile]),
    forwardRef(() => NotificationsModule),
  ],
  controllers: [AuthController],
  providers: [AuthService, AuthEmailOutboxService, AuthResetEmailLimiter, LoginFailureBudget, PasswordService, JwtAuthGuard, ItemGeocodingService],
  exports: [],
})
export class AuthModule {}
