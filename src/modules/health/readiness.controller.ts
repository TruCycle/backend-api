import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { registeredMigrationNames } from '../../database/migration-registry';

import { checkReadiness, requiredMigrations } from './readiness';
import { withoutDisabledRequestRateMigration } from './request-rate-readiness';

@ApiTags('health')
@Controller('health')
export class ReadinessController {
  constructor(@InjectDataSource() private readonly database: DataSource) {}

  @Get('ready')
  @ApiOperation({ summary: 'Readiness: database reachable and all required migrations applied' })
  async ready() {
    // 037 requires HANDOFF_V2_ENABLED; 038 requires REQUEST_RATE_LIMITS; 040 requires COUNCIL_REPORTING_OUTBOX_ENABLED.
    const ready = await checkReadiness(
      (sql) => this.database.query(sql),
      withoutDisabledRequestRateMigration(requiredMigrations(registeredMigrationNames)),
    );
    // No detail in the body: this route is public.
    if (!ready) throw new ServiceUnavailableException('Not ready');
    return { ready: true };
  }
}
