import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class DeleteAccountDto {
  @ApiProperty({ description: 'Explicit confirmation phrase; must equal DELETE', example: 'DELETE' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(16)
  confirm!: string;

  @ApiPropertyOptional({ description: 'Current account password for password-enabled accounts' })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  currentPassword?: string;
}
