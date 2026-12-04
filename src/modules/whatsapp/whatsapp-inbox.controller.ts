import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Res,
  Sse,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import type { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { MetaTemplateMediaService } from '../meta-template/meta-template-media.service';
import { WhatsappInboxService } from './whatsapp-inbox.service';
import { WhatsappContactsService } from './whatsapp-contacts.service';

const ALLOWED_MEDIA_MIMES: Record<string, 'image' | 'document' | 'audio' | 'video'> = {
  'image/jpeg': 'image',
  'image/jpg': 'image',
  'image/png': 'image',
  'image/webp': 'image',
  'application/pdf': 'document',
  'application/msword': 'document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
  'application/vnd.ms-excel': 'document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'document',
  'application/vnd.ms-powerpoint': 'document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'document',
  'text/plain': 'document',
  'text/csv': 'document',
  'application/csv': 'document',
  'audio/mpeg': 'audio',
  'audio/mp3': 'audio',
  'audio/aac': 'audio',
  'audio/ogg': 'audio',
  'audio/amr': 'audio',
  'audio/mp4': 'audio',
  'audio/opus': 'audio',
  'video/mp4': 'video',
  'video/3gpp': 'video',
  'video/quicktime': 'video',
};

@ApiTags('WhatsApp Inbox')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CustomerGuard, PermissionsGuard)
@Controller('whatsapp/inbox')
export class WhatsappInboxController {
  constructor(
    private readonly inboxService: WhatsappInboxService,
    private readonly contactsService: WhatsappContactsService,
    private readonly mediaService: MetaTemplateMediaService,
  ) {}

  @Get('conversations')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'List WhatsApp inbox conversations' })
  listConversations(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Query() query: any,
  ) {
    return this.inboxService.listConversations(Number(tenantId), user, query);
  }

  @Sse('events')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Real-time SSE stream for tenant WhatsApp inbox events' })
  streamEvents(@CurrentCustomer() tenantId: string, @CurrentUser() user: any) {
    return this.inboxService.subscribeToTenantEvents(Number(tenantId), user);
  }

  @Post('conversations')
  @RequirePermissions({ module: 'WHATSAPP', action: 'SEND' })
  @ApiOperation({ summary: 'Start or open a WhatsApp conversation by phone or leadId' })
  startConversation(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Body() body: { phone?: string; leadId?: number; profileName?: string },
  ) {
    return this.inboxService.startConversation(Number(tenantId), user, body);
  }

  @Get('conversations/:id')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Get conversation messages, CRM link, and 24-hour window status' })
  getConversation(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.inboxService.getConversationDetail(Number(tenantId), id, user);
  }

  @Delete('conversations/:id')
  @RequirePermissions({ module: 'WHATSAPP', action: 'MANAGE' })
  @ApiOperation({ summary: 'Delete a WhatsApp conversation without deleting CRM Lead or Customer' })
  deleteConversation(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.inboxService.deleteConversation(Number(tenantId), id, user);
  }

  @Patch('conversations/:id/read')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Mark conversation as read' })
  markRead(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.inboxService.markRead(Number(tenantId), id, user);
  }

  @Patch('conversations/:id/unread')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Mark conversation as unread' })
  markUnread(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.inboxService.markUnread(Number(tenantId), id, user);
  }

  @Post('conversations/:id/messages')
  @RequirePermissions({ module: 'WHATSAPP', action: 'SEND' })
  @ApiOperation({ summary: 'Send a text, template, or media message in a conversation' })
  sendMessage(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
  ) {
    return this.inboxService.sendMessage(Number(tenantId), id, user, body);
  }

  @Post('messages/:id/retry')
  @RequirePermissions({ module: 'WHATSAPP', action: 'SEND' })
  @ApiOperation({ summary: 'Retry a failed outbound WhatsApp message' })
  retryMessage(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.inboxService.retryMessage(Number(tenantId), id, user);
  }

  @Patch('conversations/:id/assign')
  @RequirePermissions({ module: 'WHATSAPP', action: 'ASSIGN' })
  @ApiOperation({ summary: 'Assign or reassign a WhatsApp conversation to an employee' })
  assignConversation(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { employeeId?: number | null },
  ) {
    return this.inboxService.assignConversation(
      Number(tenantId),
      id,
      body.employeeId !== undefined && body.employeeId !== null ? Number(body.employeeId) : null,
      user,
    );
  }

  @Post('conversations/:id/auto-assign')
  @RequirePermissions({ module: 'WHATSAPP', action: 'ASSIGN' })
  @ApiOperation({ summary: 'Auto-assign conversation to the least-loaded active employee' })
  autoAssignConversation(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.inboxService.autoAssignConversation(Number(tenantId), id, user);
  }

  @Patch('conversations/:id/status')
  @RequirePermissions({ module: 'WHATSAPP', action: 'RESOLVE' })
  @ApiOperation({ summary: 'Update conversation status (OPEN or CLOSED)' })
  updateStatus(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { status: 'OPEN' | 'CLOSED' },
  ) {
    const upper = String(body?.status || '').toUpperCase();
    if (upper !== 'OPEN' && upper !== 'CLOSED') {
      throw new BadRequestException('Status must be OPEN or CLOSED');
    }
    return this.inboxService.updateStatus(Number(tenantId), id, upper as 'OPEN' | 'CLOSED', user);
  }

  @Post('conversations/:id/tags')
  @RequirePermissions({ module: 'WHATSAPP', action: 'MANAGE' })
  @ApiOperation({ summary: 'Add a tag to a WhatsApp conversation' })
  addTag(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { tag: string },
  ) {
    return this.inboxService.addTag(Number(tenantId), id, body?.tag);
  }

  @Delete('conversations/:id/tags/:tag')
  @RequirePermissions({ module: 'WHATSAPP', action: 'MANAGE' })
  @ApiOperation({ summary: 'Remove a tag from a WhatsApp conversation' })
  removeTag(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
    @Param('tag') tag: string,
  ) {
    return this.inboxService.removeTag(Number(tenantId), id, tag);
  }

  @Get('conversations/:id/notes')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'List internal notes for a WhatsApp conversation' })
  listNotes(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.inboxService.listNotes(Number(tenantId), id);
  }

  @Post('conversations/:id/notes')
  @RequirePermissions({ module: 'WHATSAPP', action: 'SEND' })
  @ApiOperation({ summary: 'Add an internal note to a WhatsApp conversation (never sent to customer)' })
  addNote(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { content: string },
  ) {
    return this.inboxService.addNote(Number(tenantId), id, user, body?.content);
  }

  @Patch('conversations/:id/link')
  @RequirePermissions({ module: 'WHATSAPP', action: 'MANAGE' })
  @ApiOperation({ summary: 'Link conversation to an existing CRM lead or customer' })
  linkCrm(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { leadId?: number | null; customerId?: number | null },
  ) {
    return this.inboxService.linkCrmRecord(Number(tenantId), id, body);
  }

  @Get('connection')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Get connected WhatsApp Business number & WABA status (no secrets exposed)' })
  getConnection(@CurrentCustomer() tenantId: string) {
    return this.inboxService.getConnectionStatus(Number(tenantId));
  }

  @Get('contacts')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Unified WhatsApp contact directory (CRM leads, Won customers, saved & CSV contacts)' })
  listContacts(@CurrentCustomer() tenantId: string, @CurrentUser() user: any, @Query() query: any) {
    return this.contactsService.listDirectory(Number(tenantId), query, user);
  }

  @Post('contacts')
  @RequirePermissions({ module: 'WHATSAPP', action: 'SEND' })
  @ApiOperation({ summary: 'Add or update a WhatsApp contact' })
  createContact(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Body() body: any,
  ) {
    return this.contactsService.createContact(Number(tenantId), user, body);
  }

  @Get('contacts/:id')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Get WhatsApp contact details' })
  getContact(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.contactsService.getContact(Number(tenantId), id);
  }

  @Patch('contacts/:id')
  @RequirePermissions({ module: 'WHATSAPP', action: 'MANAGE' })
  @ApiOperation({ summary: 'Update a WhatsApp contact' })
  updateContact(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
  ) {
    return this.contactsService.updateContact(Number(tenantId), id, body, user);
  }

  @Delete('contacts/:id')
  @RequirePermissions({ module: 'WHATSAPP', action: 'MANAGE' })
  @ApiOperation({ summary: 'Delete a WhatsApp contact' })
  deleteContact(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.contactsService.deleteContact(Number(tenantId), id, user);
  }

  @Post('contacts/import/preview')
  @RequirePermissions({ module: 'WHATSAPP', action: 'SEND' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  @ApiOperation({ summary: 'Parse and validate CSV contacts before import' })
  previewCsvImport(
    @CurrentCustomer() tenantId: string,
    @UploadedFile() file: Express.Multer.File,
    @Body('mapping') rawMapping?: string,
  ) {
    if (!file) throw new BadRequestException('CSV file is required');
    let mapping: Record<string, string> | undefined;
    if (rawMapping) {
      try {
        mapping = JSON.parse(rawMapping);
      } catch {
        mapping = undefined;
      }
    }
    return this.contactsService.previewCsvImport(Number(tenantId), file.buffer, mapping);
  }

  @Post('contacts/import/commit')
  @RequirePermissions({ module: 'WHATSAPP', action: 'SEND' })
  @ApiOperation({ summary: 'Commit validated CSV contacts into the database' })
  commitCsvImport(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Body() body: { rows: any[]; duplicateMode?: 'SKIP' | 'UPDATE' },
  ) {
    return this.contactsService.commitCsvImport(Number(tenantId), user, body);
  }

  @Get('templates/approved')
  @RequirePermissions({ module: 'WHATSAPP', action: 'TEMPLATE_VIEW' })
  @ApiOperation({ summary: 'List approved WhatsApp templates for inbox replies' })
  listApprovedTemplates(
    @CurrentCustomer() tenantId: string,
    @Query('wabaId') wabaId?: string,
    @Query('phoneNumberId') phoneNumberId?: string,
  ) {
    return this.inboxService.listApprovedTemplates(Number(tenantId), wabaId, phoneNumberId);
  }

  @Get('crm/search')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Search existing CRM leads and customers to link a conversation' })
  searchCrm(@CurrentCustomer() tenantId: string, @Query('search') search: string) {
    return this.inboxService.searchCrmLeadsAndCustomers(Number(tenantId), search);
  }

  @Post('media')
  @RequirePermissions({ module: 'WHATSAPP', action: 'MEDIA_UPLOAD' })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB limit
    }),
  )
  @ApiOperation({ summary: 'Upload validated WhatsApp media attachment (image/document/audio/video)' })
  async uploadMedia(
    @CurrentCustomer() tenantId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException('File is required');
    }
    const cleanMime = String(file.mimetype || '').split(';')[0].trim().toLowerCase();
    const mediaType = ALLOWED_MEDIA_MIMES[cleanMime];
    if (!mediaType) {
      throw new BadRequestException(
        `Unsupported file type (${file.mimetype}). Allowed: JPEG, PNG, WebP, PDF, DOC/DOCX, XLS/XLSX, PPT/PPTX, TXT, CSV, MP3, AAC, OGG, AMR, MP4.`,
      );
    }
    return this.inboxService.uploadInboxMediaFile(Number(tenantId), file, mediaType);
  }

  @Get('media/diagnostics')
  @RequirePermissions({ module: 'WHATSAPP', action: 'MANAGE' })
  @ApiOperation({ summary: 'Get WhatsApp media S3 availability and recovery diagnostics' })
  getMediaDiagnostics(@CurrentCustomer() tenantId: string) {
    return this.inboxService.getMediaDiagnostics(Number(tenantId));
  }

  @Post('media/repair')
  @RequirePermissions({ module: 'WHATSAPP', action: 'MANAGE' })
  @ApiOperation({ summary: 'Recover and backfill historical WhatsApp media attachments into S3' })
  repairHistoricalMedia(@CurrentCustomer() tenantId: string) {
    return this.inboxService.repairHistoricalMedia(Number(tenantId));
  }

  @Post('messages/:id/media/retry')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Retry S3 / Meta media recovery for a single WhatsApp message' })
  retryMessageMedia(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.inboxService.retryMessageMedia(Number(tenantId), id, user);
  }

  @Get('messages/:id/media-url')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Generate fresh short-lived presigned S3 URL for a WhatsApp message attachment' })
  getMessageMediaUrl(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.inboxService.getMessageMediaUrl(Number(tenantId), id, user);
  }

  @Get('messages/:id/media')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Stream authenticated WhatsApp message media attachment' })
  async getMessageMedia(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('download') download: string,
    @Res() res: Response,
  ) {
    const { buffer, mimeType, fileName } = await this.inboxService.getMessageMedia(Number(tenantId), id, user);
    const safeFileName = String(fileName || 'attachment').replace(/["\r\n]/g, '_');
    const isDownload = download === '1' || download === 'true';
    res.setHeader('Content-Type', mimeType || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `${isDownload ? 'attachment' : 'inline'}; filename="${safeFileName}"`,
    );
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Content-Length', String(buffer.length));
    res.send(buffer);
  }
}
