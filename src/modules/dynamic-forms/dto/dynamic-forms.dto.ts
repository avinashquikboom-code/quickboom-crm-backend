import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class FormFieldInputDto {
  @IsString()
  @IsNotEmpty()
  fieldKey: string;

  @IsString()
  @IsNotEmpty()
  fieldType: string;

  @IsString()
  @IsNotEmpty()
  label: string;

  @IsOptional()
  @IsString()
  sectionKey?: string;

  @IsOptional()
  @IsString()
  placeholder?: string;

  @IsOptional()
  @IsString()
  helpText?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsBoolean()
  isRequired?: boolean;

  @IsOptional()
  @IsString()
  defaultValue?: string;

  @IsOptional()
  optionsJson?: any;

  @IsOptional()
  @IsObject()
  validationJson?: Record<string, any>;

  @IsOptional()
  @IsObject()
  conditionalLogic?: Record<string, any> | null;

  @IsOptional()
  @IsString()
  width?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  orderIndex?: number;

  @IsOptional()
  @IsBoolean()
  isHidden?: boolean;

  @IsOptional()
  @IsBoolean()
  isReadOnly?: boolean;

  @IsOptional()
  @IsObject()
  settingsJson?: Record<string, any>;
}

export class FormSectionInputDto {
  @IsString()
  @IsNotEmpty()
  sectionKey: string;

  @IsString()
  @IsNotEmpty()
  title: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  orderIndex?: number;

  @IsOptional()
  @IsBoolean()
  isCollapsible?: boolean;

  @IsOptional()
  @IsBoolean()
  isVisible?: boolean;

  @IsOptional()
  @IsObject()
  conditionalLogic?: Record<string, any> | null;

  @IsOptional()
  @IsObject()
  settingsJson?: Record<string, any>;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FormFieldInputDto)
  fields?: FormFieldInputDto[];
}

export class CreateDynamicFormDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(180)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  slug?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  category?: string;

  @IsOptional()
  @IsString()
  formType?: string;

  @IsOptional()
  @IsIn(['SINGLE_PAGE', 'MULTI_STEP'])
  layoutMode?: string;

  @IsOptional()
  @IsObject()
  settingsJson?: Record<string, any>;

  @IsOptional()
  @IsObject()
  designJson?: Record<string, any>;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FormSectionInputDto)
  sections?: FormSectionInputDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FormFieldInputDto)
  fields?: FormFieldInputDto[];
}

export class UpdateDynamicFormDto {
  @IsOptional()
  @IsString()
  @MaxLength(180)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  slug?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  category?: string;

  @IsOptional()
  @IsString()
  formType?: string;

  @IsOptional()
  @IsIn(['SINGLE_PAGE', 'MULTI_STEP'])
  layoutMode?: string;

  @IsOptional()
  @IsObject()
  settingsJson?: Record<string, any>;

  @IsOptional()
  @IsObject()
  designJson?: Record<string, any>;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FormSectionInputDto)
  sections?: FormSectionInputDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FormFieldInputDto)
  fields?: FormFieldInputDto[];
}

export class ListFormsQueryDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  category?: string;

  @IsOptional()
  @IsString()
  formType?: string;

  @IsOptional()
  @IsBoolean()
  includeArchived?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  page?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  limit?: number;
}

export class CreateFormTemplateDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsOptional()
  @IsString()
  slug?: string;

  @IsString()
  @IsNotEmpty()
  category: string;

  @IsString()
  @IsNotEmpty()
  formType: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsObject()
  schemaJson: Record<string, any>;

  @IsOptional()
  @IsObject()
  designJson?: Record<string, any>;

  @IsOptional()
  @IsObject()
  settingsJson?: Record<string, any>;
}

export class CreateFromTemplateDto {
  @IsOptional()
  @IsInt()
  templateId?: number;

  @IsOptional()
  @IsString()
  templateSlug?: string;

  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  slug?: string;
}

export class PublicFileRefDto {
  @IsString()
  @IsNotEmpty()
  fieldKey: string;

  @IsString()
  @IsNotEmpty()
  fileName: string;

  @IsString()
  @IsNotEmpty()
  mimeType: string;

  @IsInt()
  @Min(0)
  fileSize: number;

  @IsString()
  @IsNotEmpty()
  storageKey: string;

  @IsString()
  @IsNotEmpty()
  storageUrl: string;
}

export class PublicSubmitFormDto {
  @IsObject()
  answers: Record<string, any>;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PublicFileRefDto)
  files?: PublicFileRefDto[];

  @IsOptional()
  @IsObject()
  metadata?: Record<string, any>;
}

export class ListSubmissionsQueryDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  dateFrom?: string;

  @IsOptional()
  @IsString()
  dateTo?: string;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  assignedEmployeeId?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  page?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  limit?: number;
}

export class UpdateSubmissionStatusDto {
  @IsIn(['PENDING', 'UNDER_REVIEW', 'SHORTLISTED', 'APPROVED', 'REJECTED', 'ARCHIVED'])
  status: string;
}

export class AddSubmissionNoteDto {
  @IsString()
  @IsNotEmpty()
  note: string;
}

export class AssignSubmissionDto {
  @IsInt()
  employeeId: number;

  @IsOptional()
  @IsString()
  note?: string;
}
