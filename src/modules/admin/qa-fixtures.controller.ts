import { BadRequestException, Controller, Delete, HttpCode, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';

import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';

import { QaFixtureCleanupEnabledGuard } from './qa-fixtures.config';
import { QaFixturesService } from './qa-fixtures.service';

@ApiTags('admin')
@Controller('admin')
// The flag guard runs first: while QA_FIXTURE_CLEANUP_ENABLED is not true, every caller gets 404.
@UseGuards(QaFixtureCleanupEnabledGuard, JwtAuthGuard)
export class QaFixturesController {
  constructor(private readonly fixtures: QaFixturesService) {}

  @Delete('qa-fixtures')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Remove the configured QA test accounts (admin only, temporary)',
    description: 'Only when QA_FIXTURE_CLEANUP_ENABLED=true. Matches the exact emails in QA_FIXTURE_EMAILS created before '
      + 'QA_FIXTURE_CREATED_BEFORE. Dry run by default. To remove, pass confirm=true and expected_account_ids from the '
      + 'dry run. Refuses (409) if anything would affect another user.',
  })
  @ApiQuery({ name: 'confirm', required: false, enum: ['true', 'false'] })
  @ApiQuery({ name: 'expected_account_ids', required: false, description: 'Comma-separated ids from the dry run' })
  @ApiOkResponse({ description: 'The plan (dry run) or what was removed' })
  async remove(
    @AuthUser() payload: { sub?: string } | undefined,
    @Query('confirm') confirm?: string,
    @Query('expected_account_ids') expectedAccountIds?: string,
  ) {
    if (confirm !== undefined && confirm !== 'true' && confirm !== 'false') {
      throw new BadRequestException('confirm must be true or false');
    }
    const expected = typeof expectedAccountIds === 'string'
      ? expectedAccountIds.split(',').map((id) => id.trim()).filter(Boolean)
      : undefined;
    return this.fixtures.run(payload?.sub ?? '', { confirm: confirm === 'true', expectedAccountIds: expected });
  }
}
