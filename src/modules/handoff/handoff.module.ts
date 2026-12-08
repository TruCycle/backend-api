import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { ClaimsModule } from '../claims/claims.module';
import { Item } from '../items/item.entity';
import { User } from '../users/user.entity';

import { HandoffEnabledGuard } from './handoff-enabled.guard';
import { HandoffController } from './handoff.controller';
import { HandoffService } from './handoff.service';

@Module({
  imports: [TypeOrmModule.forFeature([Item, User]), ClaimsModule],
  controllers: [HandoffController],
  providers: [HandoffService, HandoffEnabledGuard, JwtAuthGuard],
})
export class HandoffModule {}
