import { BadRequestException, Controller, Delete, HttpCode, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';

import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';

import { QaFixturesService } from './qa-fixtures.service';

@ApiTags('admin')
@Controller('admin')
@UseGuards(JwtAuthGuard)
export class QaFixturesController {
  constructor(private readonly fixtures: QaFixturesService) {}

  @Delete('qa-fixtures')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Remove the release-1 QA test accounts (admin only)',
    description: 'Matches only accounts whose email starts with rel1202a or rel1202b, with their listings, found-item posts '
      + 'and message threads. Dry run by default; pass confirm=true to remove.',
  })
  @ApiQuery({ name: 'confirm', required: false, enum: ['true', 'false'] })
  @ApiOkResponse({ description: 'What would be (dry run) or was removed' })
  async remove(@AuthUser() payload: { sub?: string } | undefined, @Query('confirm') confirm?: string) {
    if (confirm !== undefined && confirm !== 'true' && confirm !== 'false') {
      throw new BadRequestException('confirm must be true or false');
    }
    return this.fixtures.run(payload?.sub ?? '', confirm === 'true');
  }
}
