import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsDateString,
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

export enum OfficeExpenseAllocationScopeDto {
  UNALLOCATED = 'UNALLOCATED',
  PROJECT_SPECIFIC = 'PROJECT_SPECIFIC',
  ALL_PROJECTS = 'ALL_PROJECTS',
  SELECTED_PROJECTS = 'SELECTED_PROJECTS',
}

export enum OfficeExpenseAllocationMethodDto {
  EQUAL = 'EQUAL',
  PERCENTAGE = 'PERCENTAGE',
  CUSTOM_AMOUNT = 'CUSTOM_AMOUNT',
}

export class ProjectAllocationItemDto {
  @Type(() => Number)
  @IsInt()
  projectId: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  allocationPercent?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  allocatedAmount?: number;
}

export enum OfficeExpenseTypeDto {
  FIXED = 'FIXED',
  REGULAR = 'REGULAR',
}

export enum OfficeExpenseFrequencyDto {
  MONTHLY = 'MONTHLY',
  QUARTERLY = 'QUARTERLY',
  HALF_YEARLY = 'HALF_YEARLY',
  YEARLY = 'YEARLY',
}

export enum OfficeExpenseStatusDto {
  DRAFT = 'DRAFT',
  PENDING_APPROVAL = 'PENDING_APPROVAL',
  APPROVED = 'APPROVED',
  PAID = 'PAID',
  REJECTED = 'REJECTED',
  CANCELLED = 'CANCELLED',
}

export enum OfficeExpenseConfigStatusDto {
  ACTIVE = 'ACTIVE',
  PAUSED = 'PAUSED',
  DISCONTINUED = 'DISCONTINUED',
}

export class CreateOfficeExpenseCategoryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name: string;

  @IsEnum(OfficeExpenseTypeDto)
  expenseType: OfficeExpenseTypeDto;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string;
}

export class CreateRecurringOfficeExpenseDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(180)
  title: string;

  @Type(() => Number)
  @IsInt()
  categoryId: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  branchId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  projectId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  vendorName?: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(100000000)
  amount: number;

  @IsEnum(OfficeExpenseFrequencyDto)
  frequency: OfficeExpenseFrequencyDto;

  @IsDateString()
  startDate: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  paymentMethod?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  attachmentUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  attachmentName?: string;

  @IsOptional()
  @IsEnum(OfficeExpenseAllocationScopeDto)
  allocationScope?: OfficeExpenseAllocationScopeDto;

  @IsOptional()
  @IsEnum(OfficeExpenseAllocationMethodDto)
  allocationMethod?: OfficeExpenseAllocationMethodDto;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProjectAllocationItemDto)
  allocations?: ProjectAllocationItemDto[];
}

export class UpdateRecurringOfficeExpenseDto {
  @IsOptional()
  @IsString()
  @MaxLength(180)
  title?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  categoryId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  branchId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  projectId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  vendorName?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(100000000)
  amount?: number;

  @IsOptional()
  @IsEnum(OfficeExpenseFrequencyDto)
  frequency?: OfficeExpenseFrequencyDto;

  @IsOptional()
  @IsDateString()
  nextDueDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  paymentMethod?: string;

  @IsOptional()
  @IsEnum(OfficeExpenseConfigStatusDto)
  status?: OfficeExpenseConfigStatusDto;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  attachmentUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  attachmentName?: string;
}

export class CreateOfficeExpenseDto {
  @IsEnum(OfficeExpenseTypeDto)
  expenseType: OfficeExpenseTypeDto;

  @Type(() => Number)
  @IsInt()
  categoryId: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  branchId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  projectId?: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(180)
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  vendorName?: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(100000000)
  amount: number;

  @IsDateString()
  expenseDate: string;

  @IsOptional()
  @IsDateString()
  dueDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  paymentMethod?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  paidByName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  attachmentUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  attachmentName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsOptional()
  @IsBoolean()
  submitImmediately?: boolean;

  @IsOptional()
  @IsEnum(OfficeExpenseAllocationScopeDto)
  allocationScope?: OfficeExpenseAllocationScopeDto;

  @IsOptional()
  @IsEnum(OfficeExpenseAllocationMethodDto)
  allocationMethod?: OfficeExpenseAllocationMethodDto;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProjectAllocationItemDto)
  allocations?: ProjectAllocationItemDto[];
}

export class UpdateOfficeExpenseDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  categoryId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  branchId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  projectId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(180)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  vendorName?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(100000000)
  amount?: number;

  @IsOptional()
  @IsDateString()
  expenseDate?: string;

  @IsOptional()
  @IsDateString()
  dueDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  paymentMethod?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  paidByName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  attachmentUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  attachmentName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

export class ApproveOfficeExpenseDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class RejectOfficeExpenseDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  reason: string;
}

export class PayOfficeExpenseDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  paymentMethod: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  paymentReference: string;

  @IsOptional()
  @IsDateString()
  paidAt?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  paidAmount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  paidByName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class CancelOfficeExpenseDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

export class QueryOfficeExpensesDto {
  @IsOptional()
  @IsEnum(OfficeExpenseTypeDto)
  expenseType?: OfficeExpenseTypeDto;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  categoryId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  projectId?: number;

  @IsOptional()
  @IsEnum(OfficeExpenseStatusDto)
  status?: OfficeExpenseStatusDto;

  @IsOptional()
  @IsString()
  paymentMethod?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  createdById?: number;

  @IsOptional()
  @IsString()
  vendor?: string;

  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  @IsOptional()
  @IsDateString()
  dateTo?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(12)
  month?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year?: number;

  @IsOptional()
  @IsString()
  search?: string;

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

  @IsOptional()
  @IsEnum(OfficeExpenseAllocationScopeDto)
  allocationScope?: OfficeExpenseAllocationScopeDto;

  @IsOptional()
  @IsString()
  format?: string;
}

export class UpdateExpenseAllocationsDto {
  @IsEnum(OfficeExpenseAllocationScopeDto)
  allocationScope: OfficeExpenseAllocationScopeDto;

  @IsOptional()
  @IsEnum(OfficeExpenseAllocationMethodDto)
  allocationMethod?: OfficeExpenseAllocationMethodDto;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  projectId?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProjectAllocationItemDto)
  allocations?: ProjectAllocationItemDto[];
}
