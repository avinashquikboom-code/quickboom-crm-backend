import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsEnum, IsInt, IsISO8601, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { AccountDeletionStatus } from '@prisma/client';

/** customerId is deliberately NOT accepted: the customer is derived from the JWT. */
export class CreateAccountDeletionRequestDto {
  @ApiPropertyOptional({ description: 'Optional reason for leaving' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;

  @ApiProperty({ description: 'Must be true: customer accepted the confirmation text' })
  @IsBoolean()
  confirmed!: boolean;
}

export class ApproveAccountDeletionDto {
  @ApiProperty({ description: 'Must be true: admin accepted the final irreversible-deletion confirmation' })
  @IsBoolean()
  confirm!: boolean;
}

export class RejectAccountDeletionDto {
  @ApiProperty()
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  reason!: string;
}

export class ListAccountDeletionRequestsDto {
  @ApiPropertyOptional({ enum: AccountDeletionStatus })
  @IsOptional()
  @IsEnum(AccountDeletionStatus)
  status?: AccountDeletionStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  to?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
