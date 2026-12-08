import {
  Controller,
  Get,
  Post,
  Delete,
  Patch,
  Param,
  Query,
  Body,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery, ApiBody, ApiConsumes } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { NotificationService } from './notification.service';
import { NotificationSchedulerService } from './notification-scheduler.service';
import { S3Service } from '../s3/s3.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import {
  RegisterDeviceTokenDto,
  UnregisterDeviceTokenDto,
  SendNotificationDto,
  TestTokenDto,
  AdminOfferNotificationDto,
  TestCustomerNotificationDto,
  BulkDeleteOfferCampaignsDto,
  ResendOfferCampaignDto,
} from './dto/device-token.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';

import { isUserAdmin, isUserSuperAdmin } from '../../common/utils/role.util';

@ApiTags('Notifications')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CustomerGuard)
@Controller('notifications')
export class NotificationController {
  constructor(
    private readonly notificationService: NotificationService,
    private readonly notificationSchedulerService: NotificationSchedulerService,
    private readonly s3Service: S3Service,
    private readonly whatsappService?: WhatsappService,
  ) {}

  @Get('whatsapp-deliveries')
  @ApiOperation({ summary: 'WhatsApp delivery log for customer events (Super Admin)' })
  async whatsappDeliveries(
    @CurrentUser() user: any,
    @Query('customerId') customerId?: string,
    @Query('status') status?: string,
  ) {
    if (!isUserSuperAdmin(user)) throw new ForbiddenException('Only a Super Admin can view delivery logs.');
    return this.whatsappService!.listCustomerDeliveries({ customerId: Number(customerId) || undefined, status });
  }

  @Post('whatsapp-deliveries/:id/retry')
  @ApiOperation({ summary: 'Retry a failed customer WhatsApp message (Super Admin)' })
  async retryWhatsapp(@CurrentUser() user: any, @Param('id') id: string) {
    if (!isUserSuperAdmin(user)) throw new ForbiddenException('Only a Super Admin can retry messages.');
    return this.whatsappService!.retryCustomerDelivery(Number(id));
  }

  @Get()
  @ApiOperation({ summary: 'Get paginated notifications list' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'unreadOnly', required: false })
  @ApiQuery({ name: 'search', required: false })
  async findAll(
    @CurrentCustomer() customerId: number | string | undefined,
    @CurrentUser('id') userId: string,
    @CurrentUser() user: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('unreadOnly') unreadOnly?: string,
    @Query('search') search?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = customerId || (isSuperAdmin ? undefined : 1);
    return this.notificationService.findAll(
      targetCustomerId,
      userId,
      unreadOnly === 'true',
      page ? parseInt(page, 10) : 1,
      limit ? parseInt(limit, 10) : 20,
      search,
    );
  }

  @Get('unread-count')
  @ApiOperation({ summary: 'Get unread notification count for authenticated user' })
  async getUnreadCount(
    @CurrentCustomer() customerId: number | string | undefined,
    @CurrentUser('id') userId: string,
    @CurrentUser() user: any,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = customerId || (isSuperAdmin ? undefined : 1);
    return this.notificationService.getUnreadCount(targetCustomerId, userId);
  }

  @Post('device-token')
  @ApiOperation({ summary: 'Register or update FCM device token for authenticated user' })
  @ApiBody({ type: RegisterDeviceTokenDto })
  async registerDeviceToken(
    @CurrentUser('id') userId: number | string,
    @Body() dto: RegisterDeviceTokenDto,
  ) {
    const numUserId = Number(userId);
    return this.notificationService.registerDeviceToken(numUserId, dto);
  }

  @Delete('device-token')
  @ApiOperation({ summary: 'Deactivate FCM device token for authenticated user on logout' })
  @ApiBody({ type: UnregisterDeviceTokenDto })
  async unregisterDeviceToken(
    @CurrentUser('id') userId: number | string,
    @Body() dto: UnregisterDeviceTokenDto,
  ) {
    const numUserId = Number(userId);
    return this.notificationService.unregisterDeviceToken(numUserId, dto.token);
  }

  @Post('send')
  @ApiOperation({ summary: 'Send push notification to user/customer and store record' })
  @ApiBody({ type: SendNotificationDto })
  async sendNotification(
    @CurrentCustomer() currentCustomerId: number | string | undefined,
    @Body() dto: SendNotificationDto,
  ) {
    const customerId = dto.customerId || (currentCustomerId ? Number(currentCustomerId) : undefined);
    return this.notificationService.sendPushNotification({
      userId: dto.userId,
      customerId,
      title: dto.title,
      body: dto.body,
      type: dto.type || 'GENERAL',
      data: dto.data,
    });
  }

  @Post('test-token')
  @ApiOperation({ summary: 'Send direct test push notification to a specific FCM token' })
  @ApiBody({ type: TestTokenDto })
  async testToken(@Body() dto: TestTokenDto) {
    return this.notificationService.sendDirectTestToToken(dto);
  }

  @Post('test')
  @ApiOperation({ summary: 'Send test FCM push notification to a customer active device(s)' })
  @ApiBody({ type: TestCustomerNotificationDto })
  async testCustomerNotification(
    @CurrentCustomer() currentCustomerId: number | string | undefined,
    @Body() dto: TestCustomerNotificationDto,
  ) {
    const targetCustomerId = dto.customerId || currentCustomerId;
    return this.notificationService.sendCustomerTestNotification(targetCustomerId);
  }

  @Post('admin/offer')
  @ApiOperation({ summary: 'Send admin offer notification to customer(s) or employee(s) and store in-app history' })
  @ApiBody({ type: AdminOfferNotificationDto })
  async sendAdminOffer(
    @CurrentUser('id') userId: string,
    @Body() dto: AdminOfferNotificationDto,
  ) {
    const adminUserId = userId ? Number(userId) : undefined;
    return this.notificationService.sendAdminOfferNotification(dto, adminUserId);
  }

  @Post('admin/offer/resend')
  @ApiOperation({ summary: 'Resend an existing offer campaign as a new broadcast' })
  @ApiBody({ type: ResendOfferCampaignDto })
  async resendAdminOffer(
    @CurrentUser('id') userId: string,
    @Body() dto: ResendOfferCampaignDto,
  ) {
    const adminUserId = userId ? Number(userId) : undefined;
    return this.notificationService.resendOfferCampaign(Number(dto.campaignId), adminUserId);
  }

  @Post('admin/offer/delete')
  @ApiOperation({ summary: 'Delete offer notification campaign history records' })
  @ApiBody({ type: BulkDeleteOfferCampaignsDto })
  async deleteAdminOfferHistory(@Body() dto: BulkDeleteOfferCampaignsDto) {
    return this.notificationService.deleteOfferCampaigns(dto?.ids || []);
  }

  @Delete('admin/offer/delete')
  @ApiOperation({ summary: 'Delete offer notification campaign history records (DELETE alias)' })
  @ApiBody({ type: BulkDeleteOfferCampaignsDto })
  async deleteAdminOfferHistoryAlias(@Body() dto: BulkDeleteOfferCampaignsDto) {
    return this.notificationService.deleteOfferCampaigns(dto?.ids || []);
  }

  @Get('admin/campaigns')
  @ApiOperation({ summary: 'Get paginated offer notifications history / campaigns (Admin)' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  async getAdminCampaigns(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
  ) {
    return this.notificationService.getOfferCampaigns(
      page ? parseInt(page, 10) : 1,
      limit ? parseInt(limit, 10) : 20,
      search,
      status,
    );
  }

  @Get('admin/campaigns/summary')
  @ApiOperation({ summary: 'Count offer campaigns by status' })
  getAdminCampaignSummary() {
    return this.notificationService.getOfferCampaignSummary();
  }

  @Get('admin/history')
  @ApiOperation({ summary: 'In-app delivery records created by offer campaigns' })
  getAdminHistory(
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.notificationService.listOfferDeliveryHistory(customerId, {
      page: page ? parseInt(page, 10) : 1,
      limit: limit ? parseInt(limit, 10) : 20,
      search,
      status,
      from,
      to,
    });
  }

  @Delete('admin/history/:id')
  @ApiOperation({ summary: 'Delete an in-app campaign notification for its recipient' })
  deleteAdminHistory(@Param('id') id: string, @CurrentCustomer() customerId: number | string | undefined, @CurrentUser() user: any) {
    if (!isUserSuperAdmin(user) && (!isUserAdmin(user) || !Number(customerId))) {
      throw new ForbiddenException('Administrator access is required');
    }
    return this.notificationService.deleteOfferDeliveryHistory(id, customerId);
  }

  @Post('admin/campaigns/:id/cancel')
  @ApiOperation({ summary: 'Cancel a draft or scheduled offer campaign before it is sent' })
  cancelAdminCampaign(@Param('id') id: string) {
    return this.notificationService.cancelOfferCampaign(parseInt(id, 10));
  }

  @Post('admin/campaigns/bulk-delete')
  @ApiOperation({ summary: 'Bulk delete offer notification campaigns from Admin history' })
  @ApiBody({ type: BulkDeleteOfferCampaignsDto })
  async bulkDeleteAdminCampaigns(@Body() dto: BulkDeleteOfferCampaignsDto) {
    return this.notificationService.deleteOfferCampaigns(dto?.ids || []);
  }

  @Delete('admin/campaigns/bulk-delete')
  @ApiOperation({ summary: 'Bulk delete offer notification campaigns (DELETE alias)' })
  @ApiBody({ type: BulkDeleteOfferCampaignsDto })
  async bulkDeleteAdminCampaignsAlias(@Body() dto: BulkDeleteOfferCampaignsDto) {
    return this.notificationService.deleteOfferCampaigns(dto?.ids || []);
  }

  @Post('admin/campaigns/:id/resend')
  @ApiOperation({ summary: 'Resend an offer notification campaign as a new broadcast' })
  async resendAdminCampaign(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
  ) {
    const adminUserId = userId ? Number(userId) : undefined;
    return this.notificationService.resendOfferCampaign(parseInt(id, 10), adminUserId);
  }

  @Delete('admin/campaigns/:id')
  @ApiOperation({ summary: 'Delete a single offer notification campaign from Admin history' })
  async deleteAdminCampaign(@Param('id') id: string) {
    return this.notificationService.deleteOfferCampaigns([parseInt(id, 10)]);
  }

  @Post('admin/upload-image')
  @ApiOperation({ summary: 'Upload promotional image for offer notification (Admin)' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('image', {
      storage: memoryStorage(),
      limits: { fileSize: 10 * 1024 * 1024 },
    }),
  )
  async uploadOfferImage(@UploadedFile() file?: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException('Image file is required for upload');
    }
    if (!file.buffer || file.buffer.length === 0) {
      throw new BadRequestException('Image file data is missing');
    }
    const result = await this.s3Service.uploadFile(file, 'notifications/offers');
    const previewUrl = await this.s3Service.getPresignedUrl(result.imageKey, 604800);
    return {
      success: true,
      message: 'Promotional image uploaded successfully',
      data: {
        imageUrl: result.imageUrl,
        imageKey: result.imageKey,
        previewUrl: previewUrl || result.imageUrl,
      },
    };
  }

  @Post('triggers/run-scheduled-checks')
  @ApiOperation({ summary: 'Run all automated notification checks (3-day subscription expiry & tomorrow calendar)' })
  async runScheduledChecks() {
    return this.notificationSchedulerService.runAllScheduledChecks();
  }

  @Patch(':id/read')
  @ApiOperation({ summary: 'Mark single notification as read' })
  async markAsRead(
    @Param('id') id: string,
    @CurrentCustomer() customerId: number | string | undefined,
    @CurrentUser('id') userId: number | string,
  ) {
    const targetCustomerId = customerId || 1;
    return this.notificationService.markAsRead(id, targetCustomerId, userId);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a single notification' })
  async deleteNotification(
    @Param('id') id: string,
    @CurrentCustomer() customerId: number | string | undefined,
    @CurrentUser('id') userId: number | string,
  ) {
    if (id === 'admin' || id === 'campaigns' || id === 'bulk-delete' || Number.isNaN(parseInt(id, 10))) {
      throw new BadRequestException('Invalid notification ID');
    }
    const targetCustomerId = customerId || 1;
    return this.notificationService.deleteNotification(id, targetCustomerId, userId);
  }

  @Patch('read-all')
  @ApiOperation({ summary: 'Mark all notifications as read' })
  async markAllAsRead(
    @CurrentCustomer() customerId: number | string | undefined,
    @CurrentUser('id') userId: number | string,
  ) {
    const targetCustomerId = customerId || 1;
    return this.notificationService.markAllAsRead(targetCustomerId, userId);
  }
}
