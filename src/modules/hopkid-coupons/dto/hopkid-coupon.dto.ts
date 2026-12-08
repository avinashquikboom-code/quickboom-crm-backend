import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export enum HopKidCouponTypeDto {
  SHOPPING_GIFT = 'SHOPPING_GIFT',
  CASH_REWARD_ELIGIBLE = 'CASH_REWARD_ELIGIBLE',
}

export enum HopKidActivityTypeDto {
  AUDITION = 'AUDITION',
  CLOTHING_SHOOT = 'CLOTHING_SHOOT',
  INFLUENCER = 'INFLUENCER',
  CAMPAIGN = 'CAMPAIGN',
  OTHER = 'OTHER',
}

export enum HopKidDeliveryMethodDto {
  PHYSICAL = 'PHYSICAL',
  WHATSAPP = 'WHATSAPP',
  EMAIL = 'EMAIL',
  OTHER = 'OTHER',
}

export enum HopKidCouponStatusDto {
  DRAFT = 'DRAFT',
  GENERATED = 'GENERATED',
  ASSIGNED = 'ASSIGNED',
  SENT = 'SENT',
  AVAILABLE = 'AVAILABLE',
  REDEMPTION_REQUESTED = 'REDEMPTION_REQUESTED',
  SHOPPING_REDEEMED = 'SHOPPING_REDEEMED',
  CASH_REWARD_REQUESTED = 'CASH_REWARD_REQUESTED',
  CASH_REWARD_APPROVED = 'CASH_REWARD_APPROVED',
  CASH_REWARD_PAID = 'CASH_REWARD_PAID',
  EXPIRED = 'EXPIRED',
  CANCELLED = 'CANCELLED',
}

export class CreateHopKidCouponDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  name: string;

  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(100000)
  couponValue?: number;

  @IsOptional()
  @IsEnum(HopKidCouponTypeDto)
  couponType?: HopKidCouponTypeDto;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  recipientName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  childName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  guardianName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(25)
  guardianMobile?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(160)
  guardianEmail?: string;

  @IsOptional()
  @IsBoolean()
  guardianConsentRecorded?: boolean;

  @IsOptional()
  @IsEnum(HopKidActivityTypeDto)
  activityType?: HopKidActivityTypeDto;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  activityName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  campaignReference?: string;

  @IsOptional()
  @IsDateString()
  issueDate?: string;

  @IsDateString()
  expiryDate: string;

  @IsOptional()
  @IsInt()
  assignedEmployeeId?: number;

  @IsOptional()
  @IsEnum(HopKidDeliveryMethodDto)
  deliveryMethod?: HopKidDeliveryMethodDto;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsOptional()
  @IsBoolean()
  saveAsDraft?: boolean;
}

export class BulkGenerateHopKidCouponsDto {
  @IsInt()
  @Min(1)
  @Max(200)
  count: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  name: string;

  @IsOptional()
  @IsNumber()
  @IsPositive()
  couponValue?: number;

  @IsOptional()
  @IsEnum(HopKidCouponTypeDto)
  couponType?: HopKidCouponTypeDto;

  @IsOptional()
  @IsEnum(HopKidActivityTypeDto)
  activityType?: HopKidActivityTypeDto;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  activityName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  campaignReference?: string;

  @IsOptional()
  @IsDateString()
  issueDate?: string;

  @IsDateString()
  expiryDate: string;

  @IsOptional()
  @IsInt()
  assignedEmployeeId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

export class AssignHopKidCouponDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  recipientName: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  childName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  guardianName?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(25)
  guardianMobile: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(160)
  guardianEmail?: string;

  @IsOptional()
  @IsBoolean()
  guardianConsentRecorded?: boolean;

  @IsOptional()
  @IsInt()
  assignedEmployeeId?: number;

  @IsOptional()
  @IsEnum(HopKidDeliveryMethodDto)
  deliveryMethod?: HopKidDeliveryMethodDto;

  @IsOptional()
  @IsBoolean()
  markAsSent?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class BulkAssignItemDto extends AssignHopKidCouponDto {
  @IsString()
  @IsNotEmpty()
  publicId: string;
}

export class BulkAssignHopKidCouponsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BulkAssignItemDto)
  assignments: BulkAssignItemDto[];
}

export class MarkSentHopKidCouponDto {
  @IsEnum(HopKidDeliveryMethodDto)
  deliveryMethod: HopKidDeliveryMethodDto;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class CancelHopKidCouponDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

export class CashRewardRequestDto {
  @IsOptional()
  @IsString()
  @MaxLength(25)
  guardianMobile?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class CashRewardApproveDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class CashRewardPayDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  cashPaymentRef: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  cashTransactionId: string;

  @IsOptional()
  @IsDateString()
  payoutDate?: string;

  @IsOptional()
  @IsNumber()
  @IsPositive()
  payoutAmount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class QueryHopKidCouponsDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  code?: string;

  @IsOptional()
  @IsString()
  recipientName?: string;

  @IsOptional()
  @IsString()
  guardianMobile?: string;

  @IsOptional()
  @IsEnum(HopKidActivityTypeDto)
  activityType?: HopKidActivityTypeDto;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  assignedEmployeeId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  issuedById?: number;

  @IsOptional()
  @IsEnum(HopKidCouponStatusDto)
  status?: HopKidCouponStatusDto;

  @IsOptional()
  @IsDateString()
  issueDateFrom?: string;

  @IsOptional()
  @IsDateString()
  issueDateTo?: string;

  @IsOptional()
  @IsDateString()
  expiryDateFrom?: string;

  @IsOptional()
  @IsDateString()
  expiryDateTo?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class VerifyHopKidCouponDto {
  @IsOptional()
  @IsString()
  code?: string;

  @IsOptional()
  @IsString()
  token?: string;

  @IsOptional()
  @IsString()
  guardianMobile?: string;
}

export class RedeemHopKidShoppingDto {
  @IsOptional()
  @IsString()
  code?: string;

  @IsOptional()
  @IsString()
  token?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  orderId: string;

  @IsNumber()
  @IsPositive()
  orderSubtotal: number;

  @IsOptional()
  @IsBoolean()
  orderConfirmed?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  idempotencyKey?: string;

  @IsOptional()
  @IsString()
  @MaxLength(25)
  guardianMobile?: string;
}

export class ReverseHopKidOrderDto {
  @IsBoolean()
  orderCancelledOrRefunded: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  idempotencyKey?: string;
}

export class HopKidSyncWebhookDto {
  @IsString()
  @IsNotEmpty()
  idempotencyKey: string;

  @IsString()
  @IsNotEmpty()
  couponPublicId: string;

  @IsString()
  @IsNotEmpty()
  eventType: string;

  @IsOptional()
  @IsEnum(HopKidCouponStatusDto)
  status?: HopKidCouponStatusDto;

  @IsOptional()
  @IsString()
  orderId?: string;

  @IsOptional()
  @IsNumber()
  discountApplied?: number;

  @IsOptional()
  @IsString()
  redemptionRef?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}
