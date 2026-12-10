import { Type } from 'class-transformer';
import {
  ArrayNotEmpty,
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
} from 'class-validator';
import {
  HrmMilestoneStatus,
  HrmProficiencyLevel,
  HrmProjectDocumentType,
  HrmProjectPriority,
  HrmProjectStatus,
  HrmProjectTaskStatus,
  HrmProjectTaskType,
  HrmTechCategory,
} from '@prisma/client';

export class CreateTechnologyDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name: string;

  @IsEnum(HrmTechCategory)
  category: HrmTechCategory;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class UpsertEmployeeSkillDto {
  @Type(() => Number)
  @IsInt()
  employeeId: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  skillName: string;

  @IsOptional()
  @IsEnum(HrmTechCategory)
  category?: HrmTechCategory;

  @IsOptional()
  @IsEnum(HrmProficiencyLevel)
  proficiency?: HrmProficiencyLevel;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 1 })
  @Min(0)
  @Max(50)
  yearsOfExp?: number;
}

export class CreateProjectDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(180)
  name: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  code: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  branchId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  clientName?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  clientCustomerId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  projectType?: string;

  @IsOptional()
  @IsEnum(HrmProjectPriority)
  priority?: HrmProjectPriority;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  expectedEndDate?: string;

  @IsOptional()
  @IsDateString()
  actualEndDate?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  projectManagerId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  teamId?: number;

  @IsOptional()
  @IsEnum(HrmProjectStatus)
  status?: HrmProjectStatus;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  estimatedBudget?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  actualCost?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  repositoryUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  documentationUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsOptional()
  @IsArray()
  technologyIds?: number[];
}

export class UpdateProjectDto {
  @IsOptional()
  @IsString()
  @MaxLength(180)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  clientName?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  clientCustomerId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  projectType?: string;

  @IsOptional()
  @IsEnum(HrmProjectPriority)
  priority?: HrmProjectPriority;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  expectedEndDate?: string;

  @IsOptional()
  @IsDateString()
  actualEndDate?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  projectManagerId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  teamId?: number;

  @IsOptional()
  @IsEnum(HrmProjectStatus)
  status?: HrmProjectStatus;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  estimatedBudget?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  actualCost?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  repositoryUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  documentationUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsOptional()
  @IsBoolean()
  isArchived?: boolean;
}

export class AddProjectTechnologyDto {
  @Type(() => Number)
  @IsInt()
  technologyId: number;

  @IsOptional()
  @IsEnum(HrmProficiencyLevel)
  requiredProficiency?: HrmProficiencyLevel;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class CreateResourceRequirementDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  roleName: string;

  @IsOptional()
  @IsArray()
  requiredSkills?: string[];

  @IsOptional()
  @IsArray()
  technologyNames?: string[];

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  requiredCount: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  experienceLevel?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(100)
  allocationPercent?: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  expectedDuration?: string;

  @IsOptional()
  @IsEnum(HrmProjectPriority)
  priority?: HrmProjectPriority;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class AssignEmployeeDto {
  @Type(() => Number)
  @IsInt()
  employeeId: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  requirementId?: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  roleName: string;

  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(100)
  allocationPercent: number;

  @IsDateString()
  startDate: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @IsBoolean()
  allowOverAllocation?: boolean;
}

export class BulkAssignEmployeesDto {
  @IsArray()
  @ArrayNotEmpty()
  @Type(() => Number)
  @IsInt({ each: true })
  employeeIds: number[];

  @IsOptional()
  @IsString()
  @MaxLength(120)
  roleName?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(100)
  allocationPercent?: number;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @IsBoolean()
  allowOverAllocation?: boolean;
}

export class AssignTeamsDto {
  @IsArray()
  @ArrayNotEmpty()
  @Type(() => Number)
  @IsInt({ each: true })
  teamIds: number[];

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class QueryAvailableTeamsDto {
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
}

export class UpdateAssignmentDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  projectId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  roleName?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(100)
  allocationPercent?: number;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @IsBoolean()
  allowOverAllocation?: boolean;
}

export class CreateMilestoneDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(180)
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(1500)
  description?: string;

  @IsDateString()
  dueDate: string;

  @IsOptional()
  @IsEnum(HrmMilestoneStatus)
  status?: HrmMilestoneStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100)
  weightPercent?: number;
}

export class UpdateMilestoneDto {
  @IsOptional()
  @IsString()
  @MaxLength(180)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1500)
  description?: string;

  @IsOptional()
  @IsDateString()
  dueDate?: string;

  @IsOptional()
  @IsEnum(HrmMilestoneStatus)
  status?: HrmMilestoneStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100)
  weightPercent?: number;
}

export class CreateProjectTaskDto {
  @Type(() => Number)
  @IsInt()
  projectId: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  milestoneId?: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  description?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  assignedEmployeeId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  reviewerEmployeeId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  technologyId?: number;

  @IsOptional()
  @IsEnum(HrmProjectTaskType)
  taskType?: HrmProjectTaskType;

  @IsOptional()
  @IsEnum(HrmProjectPriority)
  priority?: HrmProjectPriority;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  dueDate?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  estimatedHours?: number;

  @IsOptional()
  @IsEnum(HrmProjectTaskStatus)
  status?: HrmProjectTaskStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100)
  completionPercent?: number;

  @IsOptional()
  @IsArray()
  attachments?: any[];

  @IsOptional()
  @IsString()
  @MaxLength(40)
  source?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  relatedIssueId?: number;

  @IsOptional()
  @IsBoolean()
  requireProjectMembership?: boolean;
}

export class UpdateProjectTaskDto {
  @IsOptional()
  @IsBoolean()
  requireProjectMembership?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  milestoneId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  description?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  assignedEmployeeId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  reviewerEmployeeId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  technologyId?: number;

  @IsOptional()
  @IsEnum(HrmProjectTaskType)
  taskType?: HrmProjectTaskType;

  @IsOptional()
  @IsEnum(HrmProjectPriority)
  priority?: HrmProjectPriority;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  dueDate?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  estimatedHours?: number;

  @IsOptional()
  @IsEnum(HrmProjectTaskStatus)
  status?: HrmProjectTaskStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100)
  completionPercent?: number;

  @IsOptional()
  @IsArray()
  attachments?: any[];

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string;
}

export class AddTaskCommentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  comment: string;

  @IsOptional()
  @IsArray()
  attachments?: any[];
}

export class LogTaskHoursDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(24)
  hours: number;

  @IsDateString()
  workDate: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;
}

export class CreateProjectDocumentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(180)
  title: string;

  @IsEnum(HrmProjectDocumentType)
  documentType: HrmProjectDocumentType;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  fileUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  fileName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  externalUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class QueryProjectsDto {
  @IsOptional()
  @IsEnum(HrmProjectStatus)
  status?: HrmProjectStatus;

  @IsOptional()
  @IsString()
  approvalStatus?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  createdByEmployeeId?: number;

  @IsOptional()
  @IsEnum(HrmProjectPriority)
  priority?: HrmProjectPriority;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  includeArchived?: boolean;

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

export class QueryProjectTasksDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  projectId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  assignedEmployeeId?: number;

  @IsOptional()
  @IsEnum(HrmProjectTaskStatus)
  status?: HrmProjectTaskStatus;

  @IsOptional()
  @IsEnum(HrmProjectTaskType)
  taskType?: HrmProjectTaskType;

  @IsOptional()
  @IsString()
  priority?: string;

  @IsOptional()
  @IsString()
  scope?: string;

  @IsOptional()
  @IsString()
  source?: string;

  @IsOptional()
  @IsString()
  sortBy?: string;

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
}

export class QueryAvailableEmployeesDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  designationId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  teamId?: number;

  @IsOptional()
  @IsString()
  skill?: string;

  @IsOptional()
  @IsString()
  technology?: string;
}

export class ExtendProjectDeadlineDto {
  @IsDateString()
  newEndDate: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  reason: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  delayReason?: string;
}
