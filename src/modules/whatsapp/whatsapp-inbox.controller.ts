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
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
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

const ALLOWED_MEDIA_MIMES: Record<string, 'image' | 'document' | 'audio' | 'video'> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/webp': 'image',
  'application/pdf': 'document',
  'application/msword': 'document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
  'audio/mpeg': 'audio',
  'audio/ogg': 'audio',
  'audio/mp4': 'audio',
  'video/mp4': 'video',
};

@ApiTags('WhatsApp Inbox')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CustomerGuard, PermissionsGuard)
@Controller('whatsapp/inbox')
export class WhatsappInboxController {
  constructor(
    private readonly inboxService: WhatsappInboxService,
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
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.inboxService.getConversationDetail(Number(tenantId), id);
  }

  @Patch('conversations/:id/read')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Mark conversation as read' })
  markRead(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.inboxService.markRead(Number(tenantId), id);
  }

  @Patch('conversations/:id/unread')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Mark conversation as unread' })
  markUnread(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.inboxService.markUnread(Number(tenantId), id);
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
  @RequirePermissions({ module: 'WHATSAPP', action: 'MANAGE' })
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
  @RequirePermissions({ module: 'WHATSAPP', action: 'MANAGE' })
  @ApiOperation({ summary: 'Auto-assign conversation to the least-loaded active employee' })
  autoAssignConversation(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.inboxService.autoAssignConversation(Number(tenantId), id, user);
  }

  @Patch('conversations/:id/status')
  @RequirePermissions({ module: 'WHATSAPP', action: 'MANAGE' })
  @ApiOperation({ summary: 'Update conversation status (OPEN, RESOLVED, ARCHIVED, CLOSED)' })
  updateStatus(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { status: 'OPEN' | 'RESOLVED' | 'ARCHIVED' | 'CLOSED' },
  ) {
    if (!['OPEN', 'RESOLVED', 'ARCHIVED', 'CLOSED'].includes(body?.status)) {
      throw new BadRequestException('Status must be OPEN, RESOLVED, ARCHIVED, or CLOSED');
    }
    return this.inboxService.updateStatus(Number(tenantId), id, body.status);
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

  @Get('templates/approved')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'List approved WhatsApp templates for inbox replies' })
  listApprovedTemplates(@CurrentCustomer() tenantId: string) {
    return this.inboxService.listApprovedTemplates(Number(tenantId));
  }

  @Get('crm/search')
  @RequirePermissions({ module: 'WHATSAPP', action: 'VIEW' })
  @ApiOperation({ summary: 'Search existing CRM leads and customers to link a conversation' })
  searchCrm(@CurrentCustomer() tenantId: string, @Query('search') search: string) {
    return this.inboxService.searchCrmLeadsAndCustomers(Number(tenantId), search);
  }

  @Post('media')
  @RequirePermissions({ module: 'WHATSAPP', action: 'SEND' })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 16 * 1024 * 1024 }, // 16 MB limit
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
    const mediaType = ALLOWED_MEDIA_MIMES[file.mimetype];
    if (!mediaType) {
      throw new BadRequestException(
        `Unsupported file type (${file.mimetype}). Allowed: JPEG, PNG, WebP, PDF, DOC/DOCX, MP3, OGG, MP4.`,
      );
    }
    const uploaded: any =
      mediaType === 'image'
        ? await this.mediaService.uploadImage(file, Number(tenantId))
        : mediaType === 'video'
        ? await this.mediaService.uploadVideo(file, Number(tenantId))
        : await this.mediaService.uploadDocument(file, Number(tenantId));
    return {
      url: uploaded?.previewUrl || uploaded?.url || uploaded?.reference,
      reference: uploaded?.reference,
      mimeType: file.mimetype,
      fileName: file.originalname,
      type: mediaType,
    };
  }
}
