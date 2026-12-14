import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsObject, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';

export class AppStoreVerificationDto {
  @ApiPropertyOptional({ example: 'com.qbsuite.qbCustomer' })
  @IsOptional()
  @IsString()
  @MaxLength(155)
  bundleId?: string;

  @ApiPropertyOptional({ enum: ['SANDBOX', 'PRODUCTION'] })
  @IsOptional()
  @IsIn(['SANDBOX', 'PRODUCTION'])
  environment?: 'SANDBOX' | 'PRODUCTION';

  @ApiPropertyOptional({ example: '57246542-96fe-1a63-e053-0824d011072a' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  issuerId?: string;

  @ApiPropertyOptional({ example: 'ABC123DEFG' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  keyId?: string;

  @ApiPropertyOptional({ description: 'PEM contents of the App Store Connect .p8 key. Empty string removes the stored key.' })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  privateKeyPem?: string;
}

export class UpdatePaymentVerificationSettingsDto {
  @ApiPropertyOptional({ description: 'When ON, in-app purchases must pass server-side verification with the store.' })
  @IsOptional()
  @IsBoolean()
  restrictInvalidPayments?: boolean;

  @ApiPropertyOptional({ type: AppStoreVerificationDto })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => AppStoreVerificationDto)
  appStore?: AppStoreVerificationDto;
}
