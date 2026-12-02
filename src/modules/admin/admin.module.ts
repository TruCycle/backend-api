import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { User } from '../users/user.entity';

import { QaFixturesController } from './qa-fixtures.controller';
import { QaFixturesService } from './qa-fixtures.service';

@Module({
  imports: [TypeOrmModule.forFeature([User])],
  controllers: [QaFixturesController],
  providers: [QaFixturesService, JwtAuthGuard],
})
export class AdminModule {}
