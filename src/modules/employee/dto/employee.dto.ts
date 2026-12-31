import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsEmail, IsEnum, IsNotEmpty, IsNumber, IsOptional, IsString, MaxLength, Min, MinLength } from 'class-validator';

export class CreateEmployeeDto {
  // employeeCode is intentionally NOT accepted from the client.
  // The backend always generates the next sequential QB-prefixed ID
  // inside a database transaction (concurrency-safe).

  @ApiProperty({ example: 'Rahul' })
  @IsString()
  @IsNotEmpty()
  firstName: string;

  @ApiProperty({ example: 'Sharma' })
  @IsString()
  @IsNotEmpty()
  lastName: string;

  @ApiProperty({ example: 'rahul.sharma@quikboom.com' })
  @IsEmail()
  email: string;

  @ApiPropertyOptional({ example: '+91 98765 11111' })
  @IsString()
  @IsOptional()
  phone?: string;

  @ApiPropertyOptional({ example: 1, description: 'Master Department ID' })
  @IsOptional()
  departmentId?: number;

  @ApiPropertyOptional({ example: 'Media & Production' })
  @IsString()
  @IsOptional()
  departmentName?: string;

  @ApiPropertyOptional({ example: 1, description: 'Master Designation ID' })
  @IsOptional()
  designationId?: number;

  @ApiPropertyOptional({ example: 'Photographer' })
  @IsString()
  @IsOptional()
  designationName?: string;

  @ApiPropertyOptional({ example: 1, description: 'Master Office / Branch ID for attendance geo-fence' })
  @IsOptional()
  officeId?: number;

  @ApiPropertyOptional({ example: 1, description: 'Master Shift ID' })
  @IsOptional()
  shiftId?: number;

  @ApiPropertyOptional({ example: 'Head Office' })
  @IsString()
  @IsOptional()
  officeName?: string;

  @ApiPropertyOptional({ example: 'Head Office' })
  @IsString()
  @IsOptional()
  branch?: string;

  @ApiPropertyOptional({ enum: ['COMPANY', 'FREELANCER'], example: 'COMPANY' })
  @IsOptional()
  @IsEnum(['COMPANY', 'FREELANCER'], { message: 'employeeType must be either COMPANY or FREELANCER' })
  employeeType?: 'COMPANY' | 'FREELANCER';

  @ApiPropertyOptional({ example: 'Mumbai' })
  @IsString()
  @IsOptional()
  city?: string;

  @ApiPropertyOptional({ example: 'FULL_TIME' })
  @IsString()
  @IsOptional()
  employmentType?: string;

  @ApiPropertyOptional({ enum: ['IN_OFFICE', 'FULLY_REMOTE', 'HYBRID'], example: 'IN_OFFICE' })
  @IsString()
  @IsOptional()
  workMode?: string;

  @ApiPropertyOptional({ example: ['MON', 'TUE', 'WED'], description: 'Assigned office days for HYBRID work mode' })
  @IsOptional()
  hybridOfficeDays?: string[];

  @ApiPropertyOptional({ example: 'Male' })
  @IsString()
  @IsOptional()
  gender?: string;

  @ApiPropertyOptional()
  @IsOptional()
  dob?: string | Date;

  @ApiPropertyOptional()
  @IsOptional()
  joiningDate?: string | Date;

  @ApiPropertyOptional({ description: 'Last working day (YYYY-MM-DD). Empty or null clears it.' })
  @IsOptional()
  exitDate?: string | Date | null;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  address?: string;

  @ApiPropertyOptional({ example: 'ACTIVE' })
  @IsString()
  @IsOptional()
  status?: string;

  @ApiPropertyOptional()
  @IsOptional()
  documents?: any;

  @ApiPropertyOptional()
  @IsOptional()
  bankDetails?: any;

  @ApiPropertyOptional()
  @IsOptional()
  emergencyContact?: any;

  @ApiPropertyOptional({ example: true, description: 'Allow employee mobile application login' })
  @IsOptional()
  mobileLoginEnabled?: boolean;

  @ApiPropertyOptional({ example: 'Secret@123', description: 'Initial password for mobile app login' })
  @IsString()
  @IsOptional()
  password?: string;

  @ApiPropertyOptional({ example: 'Secret@123', description: 'Confirm password for validation' })
  @IsString()
  @IsOptional()
  confirmPassword?: string;

  @ApiPropertyOptional({ example: 15000, description: 'Registered monthly salary' })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @IsOptional()
  monthlySalary?: number;

  @ApiPropertyOptional({ example: 15000 })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @IsOptional()
  basicSalary?: number;

  @ApiPropertyOptional({ example: 0 })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @IsOptional()
  hra?: number;

  @ApiPropertyOptional({ example: 0 })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @IsOptional()
  allowances?: number;

  @ApiPropertyOptional({ example: 0 })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @IsOptional()
  otherEarnings?: number;
}

export class UpdateEmployeeDto {
  // employeeCode and autoGenerateCode are intentionally ignored on update.
  // Employee ID is immutable after creation.

  @ApiPropertyOptional({ example: true, description: 'Allow employee mobile application login' })
  @IsOptional()
  mobileLoginEnabled?: boolean;

  @ApiPropertyOptional({ example: 'NewSecret@123', description: 'Optional new password for mobile app' })
  @IsString()
  @IsOptional()
  password?: string;

  @ApiPropertyOptional({ example: 'NewSecret@123', description: 'Confirm new password' })
  @IsString()
  @IsOptional()
  confirmPassword?: string;

  @ApiPropertyOptional({ example: 'Rahul' })
  @IsString()
  @IsOptional()
  firstName?: string;

  @ApiPropertyOptional({ example: 'Sharma' })
  @IsString()
  @IsOptional()
  lastName?: string;

  @ApiPropertyOptional({ example: 'rahul.sharma@quikboom.com' })
  @IsOptional()
  email?: string;

  @ApiPropertyOptional({ example: '+91 98765 11111' })
  @IsString()
  @IsOptional()
  phone?: string;

  @ApiPropertyOptional({ example: 'ACTIVE' })
  @IsString()
  @IsOptional()
  status?: string;

  @ApiPropertyOptional({ example: 1, description: 'Master Office / Branch ID for attendance geo-fence' })
  @IsOptional()
  officeId?: number;

  @ApiPropertyOptional({ example: 1, description: 'Master Shift ID' })
  @IsOptional()
  shiftId?: number;

  @ApiPropertyOptional({ example: 'Head Office' })
  @IsString()
  @IsOptional()
  officeName?: string;

  @ApiPropertyOptional({ example: 'Head Office' })
  @IsString()
  @IsOptional()
  branch?: string;

  @ApiPropertyOptional({ example: 'FULL_TIME' })
  @IsString()
  @IsOptional()
  employmentType?: string;

  @ApiPropertyOptional({ enum: ['IN_OFFICE', 'FULLY_REMOTE', 'HYBRID'], example: 'IN_OFFICE' })
  @IsString()
  @IsOptional()
  workMode?: string;

  @ApiPropertyOptional({ example: ['MON', 'TUE', 'WED'], description: 'Assigned office days for HYBRID work mode' })
  @IsOptional()
  hybridOfficeDays?: string[];

  @ApiPropertyOptional({ example: 'Male' })
  @IsString()
  @IsOptional()
  gender?: string;

  @ApiPropertyOptional()
  @IsOptional()
  dob?: string | Date;

  @ApiPropertyOptional()
  @IsOptional()
  joiningDate?: string | Date;

  @ApiPropertyOptional({ description: 'Last working day (YYYY-MM-DD). Empty or null clears it.' })
  @IsOptional()
  exitDate?: string | Date | null;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  address?: string;

  @ApiPropertyOptional({ example: 1, description: 'Master Department ID' })
  @IsOptional()
  departmentId?: number;

  @ApiPropertyOptional({ example: 'Media & Production' })
  @IsString()
  @IsOptional()
  departmentName?: string;

  @ApiPropertyOptional({ example: 1, description: 'Master Designation ID' })
  @IsOptional()
  designationId?: number;

  @ApiPropertyOptional({ example: 'Senior Specialist' })
  @IsString()
  @IsOptional()
  designationName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  documents?: any;

  @ApiPropertyOptional()
  @IsOptional()
  bankDetails?: any;

  @ApiPropertyOptional()
  @IsOptional()
  emergencyContact?: any;

  @ApiPropertyOptional({ enum: ['COMPANY', 'FREELANCER'], example: 'COMPANY' })
  @IsOptional()
  @IsEnum(['COMPANY', 'FREELANCER'], { message: 'employeeType must be either COMPANY or FREELANCER' })
  employeeType?: 'COMPANY' | 'FREELANCER';

  @ApiPropertyOptional({ example: 'Mumbai' })
  @IsString()
  @IsOptional()
  city?: string;

  @ApiPropertyOptional({ example: 15000, description: 'Registered monthly salary' })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @IsOptional()
  monthlySalary?: number;

  @ApiPropertyOptional({ example: 15000 })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @IsOptional()
  basicSalary?: number;

  @ApiPropertyOptional({ example: 0 })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @IsOptional()
  hra?: number;

  @ApiPropertyOptional({ example: 0 })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @IsOptional()
  allowances?: number;

  @ApiPropertyOptional({ example: 0 })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @IsOptional()
  otherEarnings?: number;
}

export class AdminSetEmployeePasswordDto {
  @ApiProperty({ example: 'StrongPass@2026' })
  @IsString()
  @IsNotEmpty()
  @MinLength(8, { message: 'Password must be at least 8 characters long.' })
  @MaxLength(72, { message: 'Password must not exceed 72 characters.' })
  newPassword: string;

  @ApiProperty({ example: 'StrongPass@2026' })
  @IsString()
  @IsNotEmpty()
  confirmPassword: string;

  @ApiPropertyOptional({ example: true, default: false })
  @IsBoolean()
  @IsOptional()
  forcePasswordChange?: boolean;

  @ApiPropertyOptional({ example: false, default: false })
  @IsBoolean()
  @IsOptional()
  notifyEmail?: boolean;

  @ApiPropertyOptional({ example: false, default: false })
  @IsBoolean()
  @IsOptional()
  notifyWhatsapp?: boolean;

  @ApiPropertyOptional({ enum: ['SET', 'RESET'], example: 'SET' })
  @IsOptional()
  @IsEnum(['SET', 'RESET'])
  mode?: 'SET' | 'RESET';
}

export class AdminForcePasswordChangeDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  forcePasswordChange: boolean;
}

export class AdminSetPosPasswordDto {
  @ApiProperty({ example: '123456' })
  @IsString()
  @IsNotEmpty({ message: 'POS password is required.' })
  @MinLength(4, { message: 'POS password must be at least 4 characters long.' })
  @MaxLength(72, { message: 'POS password must not exceed 72 characters.' })
  newPassword: string;

  @ApiProperty({ example: '123456' })
  @IsString()
  @IsNotEmpty({ message: 'Confirm POS password is required.' })
  confirmPassword: string;

  @ApiPropertyOptional({ enum: ['SET', 'RESET'], example: 'SET' })
  @IsOptional()
  @IsEnum(['SET', 'RESET'])
  mode?: 'SET' | 'RESET';
}
