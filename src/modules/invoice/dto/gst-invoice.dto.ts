import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class CreateGstInvoiceRequestDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  proposalId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  workId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  invoiceId?: number;

  @IsOptional()
  @IsString()
  customerGstin?: string;

  @IsOptional()
  @IsString()
  billingName?: string;

  @IsOptional()
  @IsString()
  billingAddress?: string;

  @IsOptional()
  @IsString()
  billingState?: string;

  @IsOptional()
  @IsString()
  billingStateCode?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  idempotencyKey?: string;
}

export class UpdateGstInvoiceRequestStatusDto {
  @IsEnum(['UNDER_REVIEW', 'APPROVED', 'REJECTED'])
  status!: 'UNDER_REVIEW' | 'APPROVED' | 'REJECTED';

  @IsOptional()
  @IsString()
  rejectionReason?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  assignedAdminId?: number;

  @IsOptional()
  @IsString()
  assignedAdminName?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class GstInvoiceLineItemDto {
  @IsString()
  description!: string;

  @IsOptional()
  @IsString()
  sacHsnCode?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  quantity!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  unitPrice!: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  discount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100)
  taxRate?: number;
}

export class GenerateGstInvoiceDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  requestId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sourceInvoiceId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  customerId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  proposalId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  workId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  gstProfileId?: number;

  @IsOptional()
  @IsString()
  customerGstin?: string;

  @IsOptional()
  @IsString()
  billingName?: string;

  @IsOptional()
  @IsString()
  billingAddress?: string;

  @IsOptional()
  @IsString()
  addressLine1?: string;

  @IsOptional()
  @IsString()
  addressLine2?: string;

  @IsOptional()
  @IsString()
  city?: string;

  @IsOptional()
  @IsString()
  pincode?: string;

  @IsOptional()
  @IsString()
  contactNumber?: string;

  @IsOptional()
  @IsString()
  billingEmail?: string;

  @IsOptional()
  @IsBoolean()
  saveAsGstProfile?: boolean;

  @IsOptional()
  @IsString()
  billingState?: string;

  @IsOptional()
  @IsString()
  billingStateCode?: string;

  @IsOptional()
  @IsBoolean()
  updateCustomerBilling?: boolean;

  @IsOptional()
  @IsString()
  placeOfSupply?: string;

  @IsOptional()
  @IsString()
  placeOfSupplyCode?: string;

  @IsOptional()
  @IsEnum(['INTRA_STATE', 'INTER_STATE'])
  supplyType?: 'INTRA_STATE' | 'INTER_STATE';

  @IsOptional()
  @IsString()
  sacCode?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100)
  gstRate?: number;

  @IsOptional()
  @IsString()
  dueDate?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  idempotencyKey?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => GstInvoiceLineItemDto)
  items?: GstInvoiceLineItemDto[];
}

export class UpdateCompanyGstSettingsDto {
  @IsString()
  companyLegalName!: string;

  @IsOptional()
  @IsString()
  companyTradeName?: string;

  @IsOptional()
  @IsString()
  gstRegistrationStatus?: string;

  @IsOptional()
  @IsString()
  companyGstin?: string;

  @IsOptional()
  @IsString()
  companyPan?: string;

  @IsOptional()
  @IsString()
  companyState?: string;

  @IsOptional()
  @IsString()
  companyStateCode?: string;

  @IsOptional()
  @IsString()
  companyAddress?: string;

  @IsOptional()
  @IsString()
  companyPincode?: string;

  @IsOptional()
  @IsString()
  gstRegistrationType?: string;

  @IsOptional()
  @IsString()
  companyEmail?: string;

  @IsOptional()
  @IsString()
  companyPhone?: string;

  @IsOptional()
  @IsString()
  invoicePrefix?: string;

  @IsOptional()
  @IsString()
  invoiceBrandPrefix?: string;

  @IsOptional()
  @IsString()
  receiptPrefix?: string;

  @IsOptional()
  @IsString()
  defaultSacCode?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(28)
  defaultGstRate?: number;
}

export class CancelIssuedGstInvoiceDto {
  @IsString()
  reason!: string;

  @IsOptional()
  @IsBoolean()
  issueCreditNote?: boolean;
}

export class UpsertCustomerGstProfileDto {
  @IsString()
  legalName!: string;

  @IsOptional()
  @IsString()
  gstin?: string;

  @IsOptional()
  @IsString()
  billingAddress?: string;

  @IsOptional()
  @IsString()
  addressLine1?: string;

  @IsOptional()
  @IsString()
  addressLine2?: string;

  @IsOptional()
  @IsString()
  city?: string;

  @IsOptional()
  @IsString()
  state?: string;

  @IsOptional()
  @IsString()
  stateCode?: string;

  @IsOptional()
  @IsString()
  pincode?: string;

  @IsOptional()
  @IsString()
  country?: string;

  @IsOptional()
  @IsString()
  contactNumber?: string;

  @IsOptional()
  @IsString()
  billingEmail?: string;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}

export class VerifyCustomerGstProfileDto {
  @IsBoolean()
  isVerified!: boolean;
}

export class ValidateGstinDto {
  @IsString()
  gstin!: string;
}
