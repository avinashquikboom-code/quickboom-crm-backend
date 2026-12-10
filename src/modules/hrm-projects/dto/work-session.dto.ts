import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class StartWorkSessionDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  projectId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  taskId?: number;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class PauseWorkSessionDto {
  @IsOptional()
  @IsString()
  reason?: string;
}

export class ResumeWorkSessionDto {
  @IsOptional()
  @IsString()
  note?: string;
}

export class CompleteWorkSessionDto {
  @IsOptional()
  @IsString()
  notes?: string;
}

export class QueryWorkSessionHistoryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number = 20;
}
