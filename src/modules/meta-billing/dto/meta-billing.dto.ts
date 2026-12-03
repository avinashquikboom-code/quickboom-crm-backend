import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsNumber,
  IsPositive,
  IsIn,
  IsDateString,
  MaxLength,
} from 'class-validator';

export class MetaOAuthCallbackDto {
  @IsString()
  @IsNotEmpty()
  code: string;

  @IsString()
  @IsNotEmpty()
  state: string;

  @IsString()
  @IsOptional()
  redirectUri?: string;
}

export class InitiateManualPaymentDto {
  @IsString()
  @IsNotEmpty()
  metaBusinessId: string;

  @IsString()
  @IsIn(['WABA', 'AD_ACCOUNT'])
  accountType: 'WABA' | 'AD_ACCOUNT';

  @IsString()
  @IsNotEmpty()
  targetAccountId: string;

  @IsString()
  @IsOptional()
  targetAccountName?: string;

  @IsString()
  @IsIn([
    'WHATSAPP_BILLING',
    'ADS_PREPAID_FUNDS',
    'ADS_OUTSTANDING_PAYMENT',
    'ADS_BILLING',
  ])
  paymentPurpose:
    | 'WHATSAPP_BILLING'
    | 'ADS_PREPAID_FUNDS'
    | 'ADS_OUTSTANDING_PAYMENT'
    | 'ADS_BILLING';

  @IsNumber()
  @IsPositive()
  amount: number;

  @IsString()
  @IsOptional()
  @MaxLength(10)
  currency?: string;

  @IsString()
  @IsOptional()
  @MaxLength(1000)
  notes?: string;
}

export class CreateManualPaymentRecordDto {
  @IsString()
  @IsNotEmpty()
  metaBusinessId: string;

  @IsString()
  @IsIn(['WABA', 'AD_ACCOUNT'])
  accountType: 'WABA' | 'AD_ACCOUNT';

  @IsString()
  @IsNotEmpty()
  targetAccountId: string;

  @IsString()
  @IsOptional()
  targetAccountName?: string;

  @IsString()
  @IsIn([
    'WHATSAPP_BILLING',
    'ADS_PREPAID_FUNDS',
    'ADS_OUTSTANDING_PAYMENT',
    'ADS_BILLING',
  ])
  paymentPurpose:
    | 'WHATSAPP_BILLING'
    | 'ADS_PREPAID_FUNDS'
    | 'ADS_OUTSTANDING_PAYMENT'
    | 'ADS_BILLING';

  @IsNumber()
  @IsPositive()
  amount: number;

  @IsString()
  @IsOptional()
  @MaxLength(10)
  currency?: string;

  @IsDateString()
  paymentDate: string;

  @IsString()
  @IsOptional()
  @MaxLength(120)
  metaTransactionRef?: string;

  @IsString()
  @IsOptional()
  @MaxLength(500)
  evidenceUrl?: string;

  @IsString()
  @IsOptional()
  @MaxLength(1000)
  notes?: string;

  @IsString()
  @IsOptional()
  @IsIn(['INITIATED', 'PENDING_VERIFICATION'])
  verificationStatus?: 'INITIATED' | 'PENDING_VERIFICATION';
}

export class VerifyManualPaymentDto {
  @IsString()
  @IsIn(['VERIFIED', 'REJECTED', 'FAILED'])
  decision: 'VERIFIED' | 'REJECTED' | 'FAILED';

  @IsString()
  @IsOptional()
  @MaxLength(1000)
  notes?: string;

  @IsString()
  @IsOptional()
  @MaxLength(500)
  rejectionReason?: string;
}
