import {
  Controller,
  Get,
  Put,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  UseGuards,
  ForbiddenException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { IntegrationSettingsService } from './integration-settings.service';
import {
  UpdateIntegrationDto,
  TestIntegrationDto,
} from './dto/integration-settings.dto';
import { SendFirebaseTestNotificationDto } from './dto/firebase-test-notification.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { isUserSuperAdmin } from '../../common/utils/role.util';

@ApiTags('Admin Integration & Gateway Settings')
@Controller('admin/settings/integrations')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class IntegrationSettingsController {
  constructor(
    private readonly integrationSettingsService: IntegrationSettingsService,
  ) {}

  private checkAdminAccess(user: any) {
    if (isUserSuperAdmin(user)) return;

    const userRoles: string[] = Array.isArray(user?.roles)
      ? user.roles.map((r: any) => String(r).toUpperCase().replace(/[\s_]+/g, ''))
      : user?.role
      ? [String(user.role).toUpperCase().replace(/[\s_]+/g, '')]
      : [];

    const isCompanyAdmin = userRoles.some(
      (r) =>
        r === 'SUPERADMIN' ||
        r === 'COMPANYADMIN' ||
        r === 'CUSTOMERADMIN' ||
        r === 'TENANTADMIN' ||
        r === 'ADMIN',
    );

    if (!isCompanyAdmin) {
      throw new ForbiddenException(
        'Access denied: Only Administrators can view or manage integration settings',
      );
    }
  }

  private checkProviderAccess(provider: string, user: any) {
    if (provider.trim().toUpperCase() === 'GOOGLE_BUSINESS_GROWTH' && !isUserSuperAdmin(user)) {
      throw new ForbiddenException('Only super administrators can manage the shared Google Business Growth configuration');
    }
  }

  @Get('payment')
  @ApiOperation({ summary: 'Get payment gateway and offline payment configuration for Admin Settings' })
  async getPaymentSettings(@CurrentUser() user: any) {
    this.checkAdminAccess(user);
    return this.integrationSettingsService.getPaymentSettings();
  }

  @Put('payment')
  @ApiOperation({ summary: 'Update payment gateway and offline payment settings in Database' })
  async updatePaymentSettings(
    @Body() dto: any,
    @CurrentUser() user: any,
  ) {
    this.checkAdminAccess(user);
    const adminUserId = user?.id ? Number(user.id) : undefined;
    return this.integrationSettingsService.updatePaymentSettings(dto, adminUserId);
  }

  @Get('audit-logs')
  @ApiOperation({ summary: 'Get audit history for integration credential changes and connection tests' })
  async getAuditLogs(
    @CurrentUser() user: any,
    @Param('provider') provider?: string,
  ) {
    this.checkAdminAccess(user);
    return this.integrationSettingsService.getIntegrationAuditLogs(provider);
  }

  @Get()
  @ApiOperation({
    summary: 'Get all integration settings with masked secret values for Admin UI',
  })
  async getAllIntegrations(@CurrentUser() user: any) {
    this.checkAdminAccess(user);
    const result = await this.integrationSettingsService.getAllIntegrationsMasked();
    if (!isUserSuperAdmin(user)) result.data = result.data.filter((row) => row.provider !== 'GOOGLE_BUSINESS_GROWTH');
    return result;
  }

  @Post(':provider/test')
  @Get(':provider/test')
  @ApiOperation({
    summary:
      'Test live connectivity with the third-party provider API using supplied or saved credentials',
  })
  async testIntegration(
    @Param('provider') provider: string,
    @Body() dto: TestIntegrationDto,
    @CurrentUser() user: any,
  ) {
    this.checkAdminAccess(user);
    this.checkProviderAccess(provider, user);
    const adminUserId = user?.id ? Number(user.id) : undefined;
    return this.integrationSettingsService.testIntegration(provider, dto, adminUserId);
  }

  @Get(':provider')
  @ApiOperation({
    summary: 'Get specific provider integration configuration with masked secrets',
  })
  async getIntegration(
    @Param('provider') provider: string,
    @CurrentUser() user: any,
  ) {
    this.checkAdminAccess(user);
    this.checkProviderAccess(provider, user);
    return this.integrationSettingsService.getMaskedProviderConfig(provider);
  }

  @Get(':provider/models')
  @ApiOperation({ summary: 'List available models for a configured AI integration' })
  async getIntegrationModels(
    @Param('provider') provider: string,
    @CurrentUser() user: any,
  ) {
    this.checkAdminAccess(user);
    this.checkProviderAccess(provider, user);
    return this.integrationSettingsService.getProviderModels(provider);
  }

  @Put(':provider')
  @ApiOperation({
    summary:
      'Update third-party integration credentials & configuration (auto-encrypts secrets and invalidates runtime cache)',
  })
  async updateIntegration(
    @Param('provider') provider: string,
    @Body() dto: UpdateIntegrationDto,
    @CurrentUser() user: any,
  ) {
    this.checkAdminAccess(user);
    this.checkProviderAccess(provider, user);
    const adminUserId = user?.id ? Number(user.id) : undefined;
    return this.integrationSettingsService.updateIntegrationConfig(
      provider,
      dto,
      adminUserId,
    );
  }

  @Patch(':provider/toggle')
  @ApiOperation({ summary: 'Enable or disable an integration without changing saved credentials' })
  async toggleIntegration(
    @Param('provider') provider: string,
    @Body() body: { isEnabled?: boolean },
    @CurrentUser() user: any,
  ) {
    this.checkAdminAccess(user);
    this.checkProviderAccess(provider, user);
    const adminUserId = user?.id ? Number(user.id) : undefined;
    return this.integrationSettingsService.toggleIntegration(provider, body?.isEnabled !== false, adminUserId);
  }

  @Delete(':provider')
  @ApiOperation({
    summary: 'Disconnect / remove third-party integration credentials and invalidate active instances',
  })
  async disconnectIntegration(
    @Param('provider') provider: string,
    @CurrentUser() user: any,
  ) {
    this.checkAdminAccess(user);
    this.checkProviderAccess(provider, user);
    const adminUserId = user?.id ? Number(user.id) : undefined;
    return this.integrationSettingsService.disconnectIntegration(provider, adminUserId);
  }

  @Post(':provider/test-notification')
  @ApiOperation({
    summary: 'Send an FCM test push notification to targeted recipients from Admin Panel',
  })
  async sendTestNotification(
    @Param('provider') provider: string,
    @Body() dto: SendFirebaseTestNotificationDto,
    @CurrentUser() user: any,
  ) {
    this.checkAdminAccess(user);
    this.checkProviderAccess(provider, user);
    const adminUserId = user?.id ? Number(user.id) : undefined;
    return this.integrationSettingsService.sendFirebaseTestNotification(dto, adminUserId);
  }

  @Post(':provider/subscribe')
  @ApiOperation({
    summary: 'Auto-subscribe WhatsApp Business Account to webhook events via Meta Cloud API',
  })
  async subscribeWebhook(
    @Param('provider') provider: string,
    @Body() dto: any,
    @CurrentUser() user: any,
  ) {
    this.checkAdminAccess(user);
    this.checkProviderAccess(provider, user);
    return this.integrationSettingsService.subscribeWhatsappWebhook(dto?.credentials);
  }
}
