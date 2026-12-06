import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, IsUUID, Length, Matches } from 'class-validator';

export class IssueHandoffTokenDto {
  @ApiProperty({ description: 'UUID of the item being handed over' })
  @IsUUID()
  item_id!: string;
}

// Either { token } or { item_id, code }; the service rejects mixed or partial bodies.
export class CompleteHandoffDto {
  @ApiPropertyOptional({ description: 'Token from the QR URL fragment (43 base64url characters)' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  token?: string;

  @ApiPropertyOptional({ description: 'Item UUID, sent with a typed code' })
  @IsOptional()
  @IsUUID()
  item_id?: string;

  @ApiPropertyOptional({ description: 'Six-character typed code', example: 'ABC234' })
  @IsOptional()
  @IsString()
  @Length(6, 6)
  code?: string;
}
