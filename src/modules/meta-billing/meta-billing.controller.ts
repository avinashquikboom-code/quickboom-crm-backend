import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { isUserSuperAdmin } from '../../common/utils/role.util';
import { MetaBillingService } from './meta-billing.service';
import {
  CreateManualPaymentRecordDto,
  InitiateManualPaymentDto,
  MetaOAuthCallbackDto,
  VerifyManualPaymentDto,
} from './dto/meta-billing.dto';

@ApiTags('Admin Meta Billing & Payments')
@Controller('admin/integrations/meta-billing')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class MetaBillingController {
  constructor(private readonly metaBillingService: MetaBillingService) {}

  private normalizeRoles(user: any): string[] {
    if (Array.isArray(user?.roles)) {
      return user.roles.map((r: any) =>
        String(r).toUpperCase().replace(/[\s_]+/g, ''),
      );
    }
    if (user?.role) {
      return [String(user.role).toUpperCase().replace(/[\s_]+/g, '')];
    }
    return [];
  }

  private checkAdminAccess(user: any) {
    if (isUserSuperAdmin(user)) return;
    const roles = this.normalizeRoles(user);
    const allowed = roles.some(
      (r) =>
        r === 'SUPERADMIN' ||
        r === 'CUSTOMERADMIN' ||
        r === 'TENANTADMIN' ||
        r === 'ADMIN',
    );
    if (!allowed) {
      throw new ForbiddenException(
        'Access denied: Only authorized Administrators can access Meta Billing & Payments.',
      );
    }
  }

  private resolveCustomerId(user: any, requestedCustomerId?: string): number {
    if (isUserSuperAdmin(user) && requestedCustomerId) {
      const parsed = Number(requestedCustomerId);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    const customerId = Number(user?.customerId ?? 0);
    if (!Number.isFinite(customerId) || customerId <= 0) {
      throw new ForbiddenException('Active tenant context is required.');
    }
    return customerId;
  }

  @Get('oauth/url')
  @ApiOperation({ summary: 'Get official Meta OAuth authorization URL' })
  async getOAuthUrl(
    @CurrentUser() user: any,
    @Query('redirectUri') redirectUri?: string,
    @Query('customerId') customerIdQuery?: string,
    @Query('reauthorize') reauthorize?: string,
    @Query('connectionId') connectionId?: string,
  ) {
    this.checkAdminAccess(user);
    const customerId = this.resolveCustomerId(user, customerIdQuery);
    const data = await this.metaBillingService.getOAuthStartUrl(
      customerId,
      Number(user?.id || 0),
      redirectUri,
      {
        reauthorize: reauthorize === 'true' || reauthorize === '1',
        connectionId: connectionId ? Number(connectionId) : undefined,
      },
    );
    return {
      success: true,
      data,
    };
  }

  @Post('oauth/callback')
  @ApiOperation({ summary: 'Complete Meta OAuth callback and discover assets' })
  async oauthCallback(
    @CurrentUser() user: any,
    @Body() dto: MetaOAuthCallbackDto,
    @Query('customerId') customerIdQuery?: string,
  ) {
    this.checkAdminAccess(user);
    const customerId = this.resolveCustomerId(user, customerIdQuery);
    const data = await this.metaBillingService.handleOAuthCallback(
      customerId,
      user,
      dto,
    );
    return { success: true, data };
  }

  @Get('overview')
  @ApiOperation({ summary: 'Get Meta Billing & Payments overview' })
  async getOverview(
    @CurrentUser() user: any,
    @Query('customerId') customerIdQuery?: string,
  ) {
    this.checkAdminAccess(user);
    const customerId = this.resolveCustomerId(user, customerIdQuery);
    const data = await this.metaBillingService.getOverview(customerId);
    return { success: true, data };
  }

  @Get('whatsapp')
  @ApiOperation({ summary: 'Get WhatsApp Business Billing dashboard data' })
  async getWhatsAppBilling(
    @CurrentUser() user: any,
    @Query('businessId') businessId?: string,
    @Query('customerId') customerIdQuery?: string,
  ) {
    this.checkAdminAccess(user);
    const customerId = this.resolveCustomerId(user, customerIdQuery);
    const data = await this.metaBillingService.getWhatsAppBilling(
      customerId,
      businessId,
    );
    return { success: true, data };
  }

  @Get('ads')
  @ApiOperation({ summary: 'Get Facebook & Instagram Ads Billing dashboard data' })
  async getAdsBilling(
    @CurrentUser() user: any,
    @Query('businessId') businessId?: string,
    @Query('customerId') customerIdQuery?: string,
  ) {
    this.checkAdminAccess(user);
    const customerId = this.resolveCustomerId(user, customerIdQuery);
    const data = await this.metaBillingService.getAdsBilling(
      customerId,
      businessId,
    );
    return { success: true, data };
  }

  @Get('ads/:adAccountId/transactions')
  @ApiOperation({ summary: 'Fetch live Meta Ad Account billing transactions' })
  async getAdAccountTransactions(
    @CurrentUser() user: any,
    @Param('adAccountId') adAccountId: string,
    @Query('since') since?: string,
    @Query('until') until?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('customerId') customerIdQuery?: string,
  ) {
    this.checkAdminAccess(user);
    const customerId = this.resolveCustomerId(user, customerIdQuery);
    const data = await this.metaBillingService.getAdAccountTransactions(
      customerId,
      adAccountId,
      {
        since,
        until,
        status,
        limit: limit ? Number(limit) : undefined,
      },
    );
    return { success: true, data };
  }

  @Post('sync')
  @ApiOperation({ summary: 'Synchronize all active Meta Business connections' })
  async syncAll(
    @CurrentUser() user: any,
    @Query('customerId') customerIdQuery?: string,
  ) {
    this.checkAdminAccess(user);
    const customerId = this.resolveCustomerId(user, customerIdQuery);
    const data = await this.metaBillingService.syncAllConnections(
      customerId,
      user,
    );
    return { success: data.status !== 'FAILED', data };
  }

  @Post('connections/:id/sync')
  @ApiOperation({ summary: 'Synchronize Meta Business assets and billing state' })
  async syncConnection(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('customerId') customerIdQuery?: string,
  ) {
    this.checkAdminAccess(user);
    const customerId = this.resolveCustomerId(user, customerIdQuery);
    const data = await this.metaBillingService.syncConnection(
      customerId,
      id,
      user,
    );
    return { success: true, data };
  }

  @Delete('connections/:id')
  @ApiOperation({ summary: 'Disconnect a Meta Business Portfolio connection' })
  async disconnectConnection(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('customerId') customerIdQuery?: string,
  ) {
    this.checkAdminAccess(user);
    const customerId = this.resolveCustomerId(user, customerIdQuery);
    const data = await this.metaBillingService.disconnectConnection(
      customerId,
      id,
      user,
    );
    return { success: true, data };
  }

  @Get('payments')
  @ApiOperation({ summary: 'List manual Meta payment records' })
  async listPayments(
    @CurrentUser() user: any,
    @Query('accountType') accountType?: string,
    @Query('targetAccountId') targetAccountId?: string,
    @Query('verificationStatus') verificationStatus?: string,
    @Query('customerId') customerIdQuery?: string,
  ) {
    this.checkAdminAccess(user);
    const customerId = this.resolveCustomerId(user, customerIdQuery);
    const data = await this.metaBillingService.listManualPayments(customerId, {
      accountType,
      targetAccountId,
      verificationStatus,
    });
    return { success: true, data };
  }

  @Post('payments/initiate')
  @ApiOperation({
    summary:
      'Initiate a manual payment record and return official Meta Billing URL',
  })
  async initiatePayment(
    @CurrentUser() user: any,
    @Body() dto: InitiateManualPaymentDto,
    @Query('customerId') customerIdQuery?: string,
  ) {
    this.checkAdminAccess(user);
    const customerId = this.resolveCustomerId(user, customerIdQuery);
    const data = await this.metaBillingService.initiateManualPayment(
      customerId,
      user,
      dto,
    );
    return { success: true, data };
  }

  @Post('payments')
  @ApiOperation({ summary: 'Create a manual payment verification record' })
  async createPaymentRecord(
    @CurrentUser() user: any,
    @Body() dto: CreateManualPaymentRecordDto,
    @Query('customerId') customerIdQuery?: string,
  ) {
    this.checkAdminAccess(user);
    const customerId = this.resolveCustomerId(user, customerIdQuery);
    const data = await this.metaBillingService.createManualPaymentRecord(
      customerId,
      user,
      dto,
    );
    return { success: true, data };
  }

  @Patch('payments/:id/verify')
  @ApiOperation({
    summary: 'Verify, reject, or fail a manual Meta payment record',
  })
  async verifyPayment(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: VerifyManualPaymentDto,
    @Query('customerId') customerIdQuery?: string,
  ) {
    this.checkAdminAccess(user);
    const customerId = this.resolveCustomerId(user, customerIdQuery);
    const data = await this.metaBillingService.verifyManualPayment(
      customerId,
      id,
      user,
      dto,
    );
    return { success: true, data };
  }
}
