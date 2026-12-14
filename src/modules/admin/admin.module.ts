import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { User } from '../users/user.entity';

import { QaFixtureCleanupEnabledGuard } from './qa-fixtures.config';
import { QaFixturesController } from './qa-fixtures.controller';
import { QaFixturesService } from './qa-fixtures.service';

// Temporary: holds only the flag-gated QA fixture cleanup route. Remove after use.
@Module({
  imports: [TypeOrmModule.forFeature([User])],
  controllers: [QaFixturesController],
  providers: [QaFixturesService, QaFixtureCleanupEnabledGuard, JwtAuthGuard],
})
export class AdminModule {}
