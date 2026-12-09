import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, NotFoundException, Optional, Param, Patch, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { LimitRequests } from '../../common/security/request-rate-limit';

import { AccountErasureService } from './account-erasure.service';
import { DeleteAccountDto } from './dto/delete-account.dto';
import { UpdateProfileImageDto } from './dto/update-profile-image.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { UsersService } from './users.service';

@ApiTags('users')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('users')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    @Optional() private readonly erasure?: AccountErasureService,
  ) {}

  @Get(':id/verification')
  @ApiOperation({ summary: 'Retrieve user verification status' })
  @ApiOkResponse({
    description: 'Verification info',
    schema: {
      example: {
        status: 'success',
        message: 'OK',
        data: { email_verified: true, identity_verified: false, address_verified: true },
      },
    },
  })
  async verification(@Req() req: any, @Param('id') id: string) {
    // Callers may read only their own verification record.
    if (typeof req?.user?.sub !== 'string' || req.user.sub !== id) throw new ForbiddenException();
    return this.users.getVerification(id);
  }

  @Patch('me/profile-image')
  @ApiOperation({ summary: 'Update current user profile image' })
  @ApiBody({ description: 'Profile image payload', type: UpdateProfileImageDto })
  @ApiOkResponse({
    description: 'Updated image URL',
    schema: {
      example: {
        status: 'success',
        message: 'OK',
        data: { id: 'user-id', profile_image_url: 'https://...' },
      },
    },
  })
  @LimitRequests('profile_update')
  async updateProfileImage(@Req() req: any, @Body() dto: UpdateProfileImageDto) {
    const userId = req?.user?.sub;
    return this.users.updateProfileImage(userId, dto.profileImageUrl);
  }

  @Patch('me/profile')
  @ApiOperation({ summary: 'Update current user profile' })
  @ApiBody({ description: 'Profile fields payload', type: UpdateProfileDto })
  @ApiOkResponse({
    description: 'Updated profile',
    schema: {
      example: {
        status: 'success',
        message: 'OK',
        data: { id: 'user-id', first_name: 'Jane', last_name: 'Doe', phone: null },
      },
    },
  })
  @LimitRequests('profile_update')
  async updateProfile(@Req() req: any, @Body() dto: UpdateProfileDto) {
    const userId = req?.user?.sub;
    return this.users.updateProfile(userId, dto);
  }

  @Delete('me')
  @HttpCode(200)
  @ApiOperation({ summary: 'Erase current user account (flag-gated)' })
  @ApiBody({ description: 'Account erasure confirmation payload', type: DeleteAccountDto })
  @ApiOkResponse({
    description: 'Account erased and sessions revoked',
    schema: {
      example: {
        status: 'success',
        message: 'OK',
        data: { erased: true, user_id: 'user-id', media_cleanup: 'deleted' },
      },
    },
  })
  @LimitRequests('profile_update')
  async deleteMe(@Req() req: any, @Body() dto: DeleteAccountDto) {
    if (!this.erasure) throw new NotFoundException();
    const userId = req?.user?.sub;
    return this.erasure.eraseAccount(userId, dto);
  }
}
