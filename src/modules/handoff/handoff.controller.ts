import { Body, Controller, HttpCode, Post, UseFilters, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiExcludeController, ApiOperation, ApiTags } from '@nestjs/swagger';

import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { LimitRequests } from '../../common/security/request-rate-limit';

import { CompleteHandoffDto, IssueHandoffTokenDto } from './dto/handoff.dto';
import { isHandoffV2Enabled } from './handoff-config';
import { HandoffEnabledGuard } from './handoff-enabled.guard';
import { HandoffExceptionFilter } from './handoff-exception.filter';
import { HandoffService } from './handoff.service';

// HandoffEnabledGuard must stay first: with the flag off, every route is a 404
// before authentication or body validation runs. The request budget is an
// interceptor, so it also runs only after both guards pass.
@ApiTags('handoff')
@ApiExcludeController(!isHandoffV2Enabled())
@ApiBearerAuth()
@Controller('handoff')
@UseGuards(HandoffEnabledGuard, JwtAuthGuard)
@UseFilters(HandoffExceptionFilter)
export class HandoffController {
  constructor(private readonly handoff: HandoffService) {}

  @Post('tokens')
  @ApiOperation({ summary: 'Donor issues a single-use handoff QR token and code', operationId: 'issueHandoffToken' })
  @ApiBody({ type: IssueHandoffTokenDto })
  async issue(@AuthUser() user: any, @Body() dto: IssueHandoffTokenDto) {
    return this.handoff.issue(user, dto.item_id);
  }

  @Post('complete')
  @HttpCode(200)
  @ApiOperation({ summary: 'Recipient completes the handoff with the QR token or typed code', operationId: 'completeHandoff' })
  @ApiBody({ type: CompleteHandoffDto })
  @LimitRequests('claim_complete')
  async complete(@AuthUser() user: any, @Body() dto: CompleteHandoffDto) {
    return this.handoff.complete(user, dto);
  }
}
