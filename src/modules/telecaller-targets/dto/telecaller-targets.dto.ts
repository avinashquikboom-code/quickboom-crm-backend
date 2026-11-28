import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';

export class AssignTelecallerTargetDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  employeeId?: number;

  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IsArray()
  employeeIds?: number[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  departmentId?: number;

  @ApiProperty()
  @IsString()
  metricKey: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  metricLabel?: string;

  /** Targets are daily only. Still accepted (as DAILY) so older clients keep working. */
  @ApiPropertyOptional({ enum: ['DAILY'], deprecated: true })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsIn(['DAILY'], { message: 'Only daily targets are supported. Weekly and monthly views are summaries of daily targets.' })
  periodType?: string;

  @ApiProperty()
  @IsNumber()
  @Min(0)
  targetValue: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  weightage?: number;

  @ApiProperty()
  @IsDateString()
  effectiveDate: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  expiryDate?: string;

  /**
   * Deprecated: every target now repeats daily until changed or deactivated.
   * Accepted only so older clients do not get a 400. A legacy ONE_TIME without
   * an expiryDate is stored as a single-day target (expiry = effective day).
   */
  @ApiPropertyOptional({ enum: ['ONE_TIME', 'RECURRING'], deprecated: true })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsIn(['ONE_TIME', 'RECURRING'])
  recurrence?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isOverride?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string;
}

export class UpdateTelecallerTargetDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  targetValue?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  weightage?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  effectiveDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  expiryDate?: string;

  /**
   * Deprecated: every target now repeats daily until changed or deactivated.
   * Accepted only so older clients do not get a 400. A legacy ONE_TIME without
   * an expiryDate is stored as a single-day target (expiry = effective day).
   */
  @ApiPropertyOptional({ enum: ['ONE_TIME', 'RECURRING'], deprecated: true })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsIn(['ONE_TIME', 'RECURRING'])
  recurrence?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isOverride?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  reason?: string;
}

export class UpsertTelecallerTargetPolicyDto {
  @ApiPropertyOptional({ description: 'Employee scope; takes precedence over department and default policies.' })
  @IsOptional() @IsInt() employeeId?: number;

  @ApiPropertyOptional({ description: 'Department scope; applies when no employee policy exists.' })
  @IsOptional() @IsInt() departmentId?: number;

  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) conversionInrAmount?: number;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  adjustForHalfDayLeave?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  excludeFullDayLeave?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  excludeHolidays?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  excludeWeeklyOff?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  autoSendOnFinalPunchOut?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  emailTemplateKey?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  emailSubjectTemplate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  whatsappTemplateName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  whatsappLanguageCode?: string;

  @ApiPropertyOptional()
  @IsOptional()
  whatsappVariableMapping?: Record<string, any>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  maxRetryAttempts?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  minConnectedCalls?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  maxConnectedCalls?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  rewardsEnabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  rewardPointsPerDay?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0.1)
  pointsPerRupee?: number;

  @ApiPropertyOptional({ enum: ['ALL_MANDATORY', 'CALL_TARGET_ONLY'] })
  @IsOptional()
  @IsIn(['ALL_MANDATORY', 'CALL_TARGET_ONLY'])
  rewardEligibilityMode?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  rewardEffectiveDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  reportDeliveryTime?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  reportTimezone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  poorThresholdPct?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(1)
  goodThresholdPct?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  emailEnabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  whatsappEnabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  pushEnabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  emailTemplatePoor?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  emailTemplateAverage?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  emailTemplateGood?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  whatsappTemplatePoor?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  whatsappTemplateAverage?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  whatsappTemplateGood?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  pushTitlePoor?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  pushBodyPoor?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  pushTitleAverage?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  pushBodyAverage?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  pushTitleGood?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  pushBodyGood?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(1)
  minWithdrawalAmount?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(1)
  maxWithdrawalAmount?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  withdrawalTerms?: string;

  @ApiPropertyOptional({ description: 'Lead stage counted as Connected Calls', nullable: true })
  @IsOptional()
  @IsInt()
  connectedStageId?: number | null;

  @ApiPropertyOptional({ description: "Lead stage counted as Today's Inquiries", nullable: true })
  @IsOptional()
  @IsInt()
  inquiryStageId?: number | null;

  @ApiPropertyOptional({ description: "Lead stage counted as Today's Visits", nullable: true })
  @IsOptional()
  @IsInt()
  visitStageId?: number | null;
}

export class CreateWithdrawalRequestDto {
  @ApiProperty()
  @IsNumber()
  @Min(1)
  amount: number;

  @ApiProperty({ enum: ['BANK_TRANSFER', 'UPI'] })
  @IsIn(['BANK_TRANSFER', 'UPI'])
  paymentMethod: 'BANK_TRANSFER' | 'UPI';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  upiId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  bankAccountDetails?: Record<string, any>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  idempotencyKey?: string;
}

export class ApproveWithdrawalDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  adminRemarks?: string;
}

export class RejectWithdrawalDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  rejectionReason: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  adminRemarks?: string;
}

export class MarkWithdrawalPaidDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  paymentReference: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  adminRemarks?: string;
}

export class AdjustTelecallerRewardDto {
  @ApiProperty()
  @IsInt()
  employeeId: number;

  @ApiProperty()
  @IsString()
  businessDate: string;

  @ApiProperty()
  @IsInt()
  points: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  incentiveAmount?: number;

  @ApiProperty()
  @IsString()
  reason: string;
}

export class ReverseTelecallerRewardDto {
  @ApiProperty()
  @IsString()
  reason: string;
}

export class UpsertRewardSlabsDto {
  @ApiPropertyOptional() @IsOptional() @IsInt() employeeId?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() departmentId?: number;
  @ApiProperty({ type: 'array' })
  @IsArray()
  slabs: Array<{
    label?: string;
    /** Percent of the employee's own call target, e.g. 100 or 125. */
    thresholdPct: number;
    rewardPoints: number;
    minCalls?: number;
    maxCalls?: number | null;
    sortOrder?: number;
    isActive?: boolean;
  }>;
}

export class BulkRewardPolicyDto {
  @ApiProperty({ type: [Number] }) @IsArray() employeeIds: number[];
  @ApiProperty() @IsNumber() @Min(0) rewardPointsPerDay: number;
  @ApiProperty() @IsNumber() @Min(0.0001) pointsPerRupee: number;
  @ApiProperty() @IsNumber() @Min(0.01) conversionInrAmount: number;
  @ApiProperty() @IsDateString() effectiveDate: string;
  @ApiProperty() @IsBoolean() rewardsEnabled: boolean;
}

export class RecordCallEventDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  leadId?: number;

  @ApiProperty()
  @IsString()
  idempotencyKey: string;

  @ApiProperty({ enum: ['OUTGOING', 'CONNECTED', 'MISSED', 'NO_ANSWER', 'BUSY'] })
  @IsIn(['OUTGOING', 'CONNECTED', 'MISSED', 'NO_ANSWER', 'BUSY'])
  callStatus: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  durationSeconds?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isVerifiedWebhook?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  occurredAt?: string;

  @ApiPropertyOptional()
  @IsOptional()
  metadata?: Record<string, any>;
}
