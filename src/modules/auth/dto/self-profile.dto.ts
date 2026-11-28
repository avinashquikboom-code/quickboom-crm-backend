import { IsString, IsNotEmpty, MaxLength, MinLength, Matches, IsOptional, IsInt, Min, Max, IsDateString, ValidateIf } from 'class-validator';
import { Transform, Type } from 'class-transformer';

const trim = ({ value }) => (typeof value === 'string' ? value.trim() : value);

/**
 * Self-service profile update. This DTO is the field-level allowlist: the global
 * ValidationPipe runs with `forbidNonWhitelisted`, so restricted fields (email,
 * employeeCode, department, designation, shift, salary, roles, permissions…) are
 * rejected with 400 here and can only be changed through admin `PATCH /employees/:id`.
 * Optional fields: omit to leave unchanged, send "" to clear.
 */
export class UpdateSelfProfileDto {
  @IsString() @IsNotEmpty() @MaxLength(100) @Transform(trim)
  firstName: string;
  // May be empty: single-word names are common and both columns are NOT NULL strings.
  @IsString() @MaxLength(100) @Transform(trim)
  lastName: string;
  @IsOptional() @IsString() @Matches(/^(?:\+?[0-9 ()-]{7,20})?$/)
  phone?: string;
  @IsOptional() @Transform(trim) @ValidateIf((_, v) => v !== '') @IsDateString({ strict: true })
  dob?: string;
  @IsOptional() @IsString() @MaxLength(20) @Transform(trim)
  gender?: string;
  @IsOptional() @IsString() @MaxLength(500) @Transform(trim)
  address?: string;
  @IsOptional() @IsString() @MaxLength(100) @Transform(trim)
  city?: string;
  @IsOptional() @IsString() @MaxLength(200) @Transform(trim)
  emergencyContact?: string;
}
export class ChangeSelfPasswordDto {
  @IsString() @IsNotEmpty() @MaxLength(128) currentPassword: string;
  @IsString() @MinLength(6) @MaxLength(72)
  newPassword: string;
}
export class SelfActivityDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) limit = 10;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
}
