import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { FileSharePermission, StorageFileCategory } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateFolderDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  parentId?: number | null;
}

export class RenameItemDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;
}

export class MoveItemsDto {
  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  fileIds?: number[];

  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  folderIds?: number[];

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  targetFolderId?: number | null;
}

export class BulkDeleteStorageDto {
  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  fileIds?: number[];

  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  folderIds?: number[];
}

export class SetFilePasswordDto {
  @ApiProperty()
  @IsString()
  @MinLength(4)
  @MaxLength(128)
  password!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  confirmPassword?: string;
}

export class VerifyFilePasswordDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password!: string;
}

export class ShareStorageItemsDto {
  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  fileIds?: number[];

  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  folderIds?: number[];

  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  employeeIds?: number[];

  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  teamIds?: number[];

  @ApiPropertyOptional({ enum: FileSharePermission, default: FileSharePermission.DOWNLOAD })
  @IsOptional()
  @IsEnum(FileSharePermission)
  permission?: FileSharePermission;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  expiresAt?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  sendEmail?: boolean;
}

export class ListStorageQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  folderId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  scope?: 'my-files' | 'shared-files' | 'folders' | 'recently-deleted';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(150)
  search?: string;

  @ApiPropertyOptional({ enum: StorageFileCategory })
  @IsOptional()
  @IsEnum(StorageFileCategory)
  category?: StorageFileCategory;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  ownerId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  fromDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  toDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  sharedOnly?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  sortBy?: 'name' | 'date' | 'type' | 'size' | 'latest' | 'oldest';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  sortOrder?: 'asc' | 'desc';
}

export class CreateShareLinkDto {
  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  fileId!: number;

  @ApiPropertyOptional({ enum: FileSharePermission })
  @IsOptional()
  @IsEnum(FileSharePermission)
  permission?: FileSharePermission;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  expiresAt?: string | null;
}

export class UpdateShareLinkDto {
  @ApiPropertyOptional({ enum: FileSharePermission })
  @IsOptional()
  @IsEnum(FileSharePermission)
  permission?: FileSharePermission;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  expiresAt?: string | null;
}
