import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import {
  BulkDeleteStorageDto,
  CreateFolderDto,
  CreateShareLinkDto,
  ListStorageQueryDto,
  MoveItemsDto,
  RenameItemDto,
  SetFilePasswordDto,
  ShareStorageItemsDto,
  UpdateShareLinkDto,
  VerifyFilePasswordDto,
} from './dto/storage-management.dto';
import { MAX_SINGLE_UPLOAD_BYTES } from './storage-management.constants';
import { StorageManagementService } from './storage-management.service';

@ApiTags('Storage Management (Admin)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('storage')
export class AdminStorageController {
  constructor(private readonly service: StorageManagementService) {}

  @Get('overview')
  @ApiOperation({ summary: 'Get 1 GB storage quota overview and category breakdown' })
  getOverview(@CurrentUser() user: any) {
    return this.service.getOverview(user);
  }

  @Get('items')
  @ApiOperation({ summary: 'List folders and files with search, filter, and sort' })
  listItems(@CurrentUser() user: any, @Query() query: ListStorageQueryDto) {
    return this.service.listItems(user, query);
  }

  @Post('folders')
  @ApiOperation({ summary: 'Create a folder (optionally nested inside parentId)' })
  createFolder(@CurrentUser() user: any, @Body() dto: CreateFolderDto) {
    return this.service.createFolder(user, dto);
  }

  @Patch('folders/:id/rename')
  @ApiOperation({ summary: 'Rename a folder' })
  renameFolder(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RenameItemDto,
  ) {
    return this.service.renameFolder(user, id, dto);
  }

  @Post('upload')
  @ApiOperation({ summary: 'Upload one or more files with MIME/content validation and 1 GB quota enforcement' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FilesInterceptor('files', 20, {
      limits: { fileSize: MAX_SINGLE_UPLOAD_BYTES },
    }),
  )
  async uploadFiles(
    @CurrentUser() user: any,
    @UploadedFiles() files: Express.Multer.File[],
    @Body() body: any,
  ) {
    const folderId = body?.folderId ? Number(body.folderId) : null;
    const passwordProtect = body?.passwordProtect === true || body?.passwordProtect === 'true';
    const password = body?.password;
    const confirmPassword = body?.confirmPassword;
    const duplicateStrategy = body?.duplicateStrategy === 'reject' ? 'reject' : 'rename';

    const results: Array<{ originalName: string; success: boolean; file?: any; error?: string }> = [];
    for (const f of files || []) {
      try {
        const saved = await this.service.uploadFile(user, f, {
          folderId,
          passwordProtect,
          password,
          confirmPassword,
          duplicateStrategy,
        });
        results.push({ originalName: f.originalname, success: true, file: saved });
      } catch (err: any) {
        results.push({
          originalName: f.originalname,
          success: false,
          error: err?.message || 'Upload failed',
        });
      }
    }

    const uploadedCount = results.filter((r) => r.success).length;
    const failedCount = results.filter((r) => !r.success).length;
    return {
      success: uploadedCount > 0 && failedCount === 0,
      uploadedCount,
      failedCount,
      results,
    };
  }

  @Patch('files/:id/rename')
  @ApiOperation({ summary: 'Rename a file' })
  renameFile(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RenameItemDto,
  ) {
    return this.service.renameFile(user, id, dto);
  }

  @Post('move')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Move files and folders into another folder' })
  moveItems(@CurrentUser() user: any, @Body() dto: MoveItemsDto) {
    return this.service.moveItems(user, dto);
  }

  @Post('delete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Move selected files/folders to Recently Deleted' })
  softDelete(@CurrentUser() user: any, @Body() dto: BulkDeleteStorageDto) {
    return this.service.softDeleteItems(user, dto);
  }

  @Post('restore')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Restore selected files/folders from Recently Deleted' })
  restore(@CurrentUser() user: any, @Body() dto: BulkDeleteStorageDto) {
    return this.service.restoreItems(user, dto);
  }

  @Post('permanent-delete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Permanently delete files/folders and reclaim storage quota' })
  permanentDelete(@CurrentUser() user: any, @Body() dto: BulkDeleteStorageDto) {
    return this.service.permanentDeleteItems(user, dto);
  }

  @Get('files/:id')
  @ApiOperation({ summary: 'Get file details, shares, and access audit logs' })
  getFileDetails(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.service.getFileDetails(user, id);
  }

  @Post('files/:id/password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Enable or update file password protection' })
  setFilePassword(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SetFilePasswordDto,
  ) {
    return this.service.setFilePassword(user, id, dto);
  }

  @Delete('files/:id/password')
  @ApiOperation({ summary: 'Remove file password protection' })
  removeFilePassword(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.service.removeFilePassword(user, id);
  }

  @Post('files/:id/verify-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify file password and issue short-lived unlock token' })
  verifyPassword(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: VerifyFilePasswordDto,
  ) {
    return this.service.verifyFilePasswordAndIssueToken(user, id, dto.password);
  }

  @Get('files/:id/content')
  @ApiOperation({ summary: 'Stream authorized file content for preview or download' })
  async streamContent(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('mode') mode: 'preview' | 'download' = 'preview',
    @Query('unlockToken') unlockToken: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const passwordHeader = req.headers['x-file-password'] as string | undefined;
    const { buffer, mimeType, filename } = await this.service.getFileContentStream(user, id, {
      mode,
      unlockToken,
      passwordHeader,
      ipAddress: req.ip,
    });
    res.setHeader('Content-Type', mimeType || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      `${mode === 'download' ? 'attachment' : 'inline'}; filename="${encodeURIComponent(filename)}"`,
    );
    res.send(buffer);
  }

  @Post('share')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Share files or folders internally with employees or teams' })
  shareItems(@CurrentUser() user: any, @Body() dto: ShareStorageItemsDto) {
    return this.service.shareItems(user, dto);
  }

  @Get('shares')
  @ApiOperation({ summary: 'List files/folders shared with employees' })
  listShares(@CurrentUser() user: any, @Query('search') search?: string) {
    return this.service.listSharedWithEmployees(user, search);
  }

  @Delete('shares/:id')
  @ApiOperation({ summary: 'Revoke employee access to a shared file or folder' })
  revokeShare(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.service.revokeShare(user, id);
  }

  @Post('share-links')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Create a public share link for a file' })
  createShareLink(@CurrentUser() user: any, @Body() dto: CreateShareLinkDto) {
    return this.service.createShareLink(user, dto.fileId, {
      permission: dto.permission,
      expiresAt: dto.expiresAt,
    });
  }

  @Get('share-links/file/:fileId')
  @ApiOperation({ summary: 'Get active share link for a file' })
  getShareLink(@CurrentUser() user: any, @Param('fileId', ParseIntPipe) fileId: number) {
    return this.service.getShareLinkForFile(user, fileId);
  }

  @Patch('share-links/:id')
  @ApiOperation({ summary: 'Update share link permission or expiry' })
  updateShareLink(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateShareLinkDto,
  ) {
    return this.service.updateShareLink(user, id, dto);
  }

  @Delete('share-links/:id')
  @ApiOperation({ summary: 'Revoke a public share link' })
  revokeShareLink(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.service.revokeShareLink(user, id);
  }

  @Post('share-links/:id/regenerate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Regenerate a share link (invalidates old token)' })
  regenerateShareLink(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.service.regenerateShareLink(user, id);
  }

  @Get('files/:id/manage-access')
  @ApiOperation({ summary: 'Get combined access info: link sharing + employee shares' })
  getManageAccess(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.service.getFileManageAccess(user, id);
  }
}

@ApiTags('Storage Management (Employee App)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('mobile/employee/storage')
export class MobileEmployeeStorageController {
  constructor(private readonly service: StorageManagementService) {}

  @Get('shared')
  @ApiOperation({ summary: 'List files and folders shared with the signed-in employee' })
  listShared(
    @CurrentUser() user: any,
    @Query('folderId') folderId?: string,
  ) {
    return this.service.listEmployeeShared(user, folderId ? Number(folderId) : undefined);
  }

  @Post('files/:id/verify-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify password for a password-protected shared file' })
  verifyPassword(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: VerifyFilePasswordDto,
  ) {
    return this.service.verifyEmployeeFilePassword(user, id, dto.password);
  }

  @Get('files/:id/content')
  @ApiOperation({ summary: 'Stream authorized shared file content for preview or download' })
  async streamContent(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('mode') mode: 'preview' | 'download' = 'preview',
    @Query('unlockToken') unlockToken: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const passwordHeader = req.headers['x-file-password'] as string | undefined;
    const { buffer, mimeType, filename } = await this.service.getFileContentStream(user, id, {
      mode,
      unlockToken,
      passwordHeader,
      ipAddress: req.ip,
    });
    res.setHeader('Content-Type', mimeType || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      `${mode === 'download' ? 'attachment' : 'inline'}; filename="${encodeURIComponent(filename)}"`,
    );
    res.send(buffer);
  }
}

@ApiTags('Public File Sharing')
@Controller('shared/file')
export class PublicFileShareController {
  constructor(private readonly service: StorageManagementService) {}

  @Get(':token')
  @ApiOperation({ summary: 'Validate a public share token and get file metadata' })
  async validateToken(@Param('token') token: string) {
    return this.service.validatePublicShareToken(token);
  }

  @Get(':token/content')
  @ApiOperation({ summary: 'Stream file content via public share token' })
  async streamContent(
    @Param('token') token: string,
    @Query('mode') mode: 'preview' | 'download' = 'preview',
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { buffer, mimeType, filename } = await this.service.streamPublicShareContent(
      token,
      mode,
      req.ip,
    );
    res.setHeader('Content-Type', mimeType || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      `${mode === 'download' ? 'attachment' : 'inline'}; filename="${encodeURIComponent(filename)}"`,
    );
    res.send(buffer);
  }
}
