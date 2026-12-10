import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { DevelopmentDepartmentGuard } from '../../common/guards/development-department.guard';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { DevChatService } from './dev-chat.service';

@ApiTags('Development App Chat')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CustomerGuard, DevelopmentDepartmentGuard)
@Controller(['dev-app/chat', 'development/chat'])
export class DevChatController {
  constructor(private readonly chatService: DevChatService) {}

  @Get('team-members')
  getTeamMembers(
    @CurrentCustomer() tenantId: number,
    @Query('search') search: string,
    @Query('page') page: string,
    @Query('limit') limit: string,
    @Req() req: any,
  ) {
    return this.chatService.getTeamMembers(
      tenantId,
      req.developmentEmployee,
      search,
      page ? Number(page) : 1,
      limit ? Number(limit) : 50,
    );
  }

  @Get('unread-count')
  getUnreadCount(@CurrentCustomer() tenantId: number, @Req() req: any) {
    return this.chatService.getUnreadSummary(tenantId, req.developmentEmployee);
  }

  @Get('notification-preferences')
  getNotificationPreferences(@Req() req: any) {
    return this.chatService.getNotificationPreferences(req.developmentEmployee);
  }

  @Patch('notification-preferences')
  updateNotificationPreferences(@Body() body: any, @Req() req: any) {
    return this.chatService.updateNotificationPreferences(req.developmentEmployee, body || {});
  }

  @Patch('conversations/:id/mute')
  setConversationMuted(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { muted: boolean },
    @Req() req: any,
  ) {
    return this.chatService.setConversationMuted(
      tenantId,
      req.developmentEmployee,
      id,
      Boolean(body?.muted),
    );
  }

  @Get('conversations')
  getConversations(
    @CurrentCustomer() tenantId: number,
    @Query('search') search: string,
    @Query('unreadOnly') unreadOnly: string,
    @Req() req: any,
  ) {
    return this.chatService.getConversations(tenantId, req.developmentEmployee, {
      search,
      unreadOnly: unreadOnly === 'true',
    });
  }

  @Post('conversations/direct')
  createDirect(
    @CurrentCustomer() tenantId: number,
    @Body() body: { targetEmployeeId: number },
    @Req() req: any,
  ) {
    return this.chatService.createOrGetDirectConversation(
      tenantId,
      req.developmentEmployee,
      Number(body?.targetEmployeeId),
    );
  }

  @Get('projects')
  getAuthorizedProjects(@CurrentCustomer() tenantId: number, @Req() req: any) {
    return this.chatService.getAuthorizedChatProjects(tenantId, req.developmentEmployee);
  }

  @Get('projects/:projectId/members')
  getProjectEligibleMembers(
    @CurrentCustomer() tenantId: number,
    @Param('projectId', ParseIntPipe) projectId: number,
    @Req() req: any,
  ) {
    return this.chatService.getProjectEligibleMembers(
      tenantId,
      req.developmentEmployee,
      projectId,
    );
  }

  @Get('project-groups')
  listProjectGroups(
    @CurrentCustomer() tenantId: number,
    @Query('search') search: string,
    @Req() req: any,
  ) {
    return this.chatService.listProjectGroups(tenantId, req.developmentEmployee, search);
  }

  @Post('project-groups')
  createProjectGroupCanonical(
    @CurrentCustomer() tenantId: number,
    @Body()
    body: {
      projectId: number;
      title?: string;
      groupName?: string;
      description?: string;
      imageUrl?: string;
      visibility?: string;
      memberIds?: number[];
      adminEmployeeId?: number;
    },
    @Req() req: any,
  ) {
    return this.chatService.createOrGetProjectGroup(
      tenantId,
      req.developmentEmployee,
      Number(body?.projectId),
      {
        title: body?.title || body?.groupName,
        description: body?.description,
        imageUrl: body?.imageUrl,
        visibility: body?.visibility,
        memberIds: body?.memberIds,
        adminEmployeeId: body?.adminEmployeeId ? Number(body.adminEmployeeId) : undefined,
      },
    );
  }

  @Get('project-groups/:id')
  getProjectGroupDetails(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Req() req: any,
  ) {
    return this.chatService.getConversationDetails(tenantId, req.developmentEmployee, id);
  }

  @Patch('project-groups/:id')
  updateProjectGroup(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body()
    body: {
      title?: string;
      groupName?: string;
      description?: string;
      imageUrl?: string;
      visibility?: string;
    },
    @Req() req: any,
  ) {
    return this.chatService.updateProjectGroup(tenantId, req.developmentEmployee, id, {
      title: body?.title ?? body?.groupName,
      description: body?.description,
      imageUrl: body?.imageUrl,
      visibility: body?.visibility,
    });
  }

  @Post('project-groups/:id/members')
  addProjectGroupMember(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { employeeId: number },
    @Req() req: any,
  ) {
    return this.chatService.addGroupMember(
      tenantId,
      req.developmentEmployee,
      id,
      Number(body?.employeeId),
    );
  }

  @Delete('project-groups/:id/members/:employeeId')
  removeProjectGroupMember(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Req() req: any,
  ) {
    return this.chatService.removeGroupMember(
      tenantId,
      req.developmentEmployee,
      id,
      employeeId,
    );
  }

  @Get('project-groups/:id/membership-history')
  getProjectGroupMembershipHistory(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Req() req: any,
  ) {
    return this.chatService.getMembershipHistory(tenantId, req.developmentEmployee, id);
  }

  @Post('conversations/project/:projectId')
  createProjectGroup(
    @CurrentCustomer() tenantId: number,
    @Param('projectId', ParseIntPipe) projectId: number,
    @Req() req: any,
  ) {
    return this.chatService.createOrGetProjectGroup(
      tenantId,
      req.developmentEmployee,
      projectId,
    );
  }

  @Get('conversations/:id')
  getConversation(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Req() req: any,
  ) {
    return this.chatService.getConversationDetails(tenantId, req.developmentEmployee, id);
  }

  @Post('conversations/:id/members')
  addMember(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { employeeId: number },
    @Req() req: any,
  ) {
    return this.chatService.addGroupMember(
      tenantId,
      req.developmentEmployee,
      id,
      Number(body?.employeeId),
    );
  }

  @Delete('conversations/:id/members/:employeeId')
  removeMember(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Req() req: any,
  ) {
    return this.chatService.removeGroupMember(
      tenantId,
      req.developmentEmployee,
      id,
      employeeId,
    );
  }

  @Get('conversations/:id/messages')
  getMessages(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Query('beforeId') beforeId: string,
    @Query('limit') limit: string,
    @Query('search') search: string,
    @Req() req: any,
  ) {
    return this.chatService.getMessages(tenantId, req.developmentEmployee, id, {
      beforeId: beforeId ? Number(beforeId) : undefined,
      limit: limit ? Number(limit) : undefined,
      search,
    });
  }

  @Post('conversations/:id/messages')
  sendMessage(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
    @Req() req: any,
  ) {
    return this.chatService.sendMessage(tenantId, req.developmentEmployee, id, body);
  }

  @Post('conversations/:id/read')
  markRead(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Req() req: any,
  ) {
    return this.chatService.markConversationRead(tenantId, req.developmentEmployee, id);
  }

  @Get('attachments/config')
  getAttachmentConfig() {
    return this.chatService.getAttachmentConfig();
  }

  @Post('attachments/upload')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file'))
  uploadAttachmentRoot(
    @CurrentCustomer() tenantId: number,
    @Body('conversationId') bodyConversationId: string,
    @Query('conversationId') queryConversationId: string,
    @UploadedFile() file: Express.Multer.File,
    @Req() req: any,
  ) {
    const convId = Number(bodyConversationId || queryConversationId);
    return this.chatService.uploadAttachment(tenantId, req.developmentEmployee, convId, file);
  }

  @Post('conversations/:id/attachments')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file'))
  uploadAttachment(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File,
    @Req() req: any,
  ) {
    return this.chatService.uploadAttachment(tenantId, req.developmentEmployee, id, file);
  }

  @Get('attachments/:attachmentId')
  getAttachmentMetadata(
    @CurrentCustomer() tenantId: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Req() req: any,
  ) {
    return this.chatService.getAttachmentMetadata(
      tenantId,
      req.developmentEmployee,
      attachmentId,
    );
  }

  @Get('attachments/:attachmentId/download')
  downloadAttachmentUrl(
    @CurrentCustomer() tenantId: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Req() req: any,
  ) {
    return this.chatService.getAttachmentSignedUrl(
      tenantId,
      req.developmentEmployee,
      attachmentId,
    );
  }

  @Get('attachments/:attachmentId/url')
  getAttachmentUrl(
    @CurrentCustomer() tenantId: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Req() req: any,
  ) {
    return this.chatService.getAttachmentSignedUrl(
      tenantId,
      req.developmentEmployee,
      attachmentId,
    );
  }

  @Delete('attachments/:attachmentId')
  deleteAttachment(
    @CurrentCustomer() tenantId: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Req() req: any,
  ) {
    return this.chatService.deleteAttachment(
      tenantId,
      req.developmentEmployee,
      attachmentId,
    );
  }

  @Patch('messages/:messageId')
  editMessage(
    @CurrentCustomer() tenantId: number,
    @Param('messageId', ParseIntPipe) messageId: number,
    @Body() body: { content: string },
    @Req() req: any,
  ) {
    return this.chatService.editMessage(
      tenantId,
      req.developmentEmployee,
      messageId,
      body?.content,
    );
  }

  @Delete('messages/:messageId')
  deleteMessage(
    @CurrentCustomer() tenantId: number,
    @Param('messageId', ParseIntPipe) messageId: number,
    @Req() req: any,
  ) {
    return this.chatService.deleteMessage(tenantId, req.developmentEmployee, messageId);
  }

  @Post('messages/:messageId/reactions')
  toggleReaction(
    @CurrentCustomer() tenantId: number,
    @Param('messageId', ParseIntPipe) messageId: number,
    @Body() body: { reaction: string },
    @Req() req: any,
  ) {
    return this.chatService.toggleReaction(
      tenantId,
      req.developmentEmployee,
      messageId,
      body?.reaction || '👍',
    );
  }
}
