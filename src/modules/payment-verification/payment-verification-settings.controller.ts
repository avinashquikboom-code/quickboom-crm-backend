import { Body, Controller, ForbiddenException, Get, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { isUserSuperAdmin } from '../../common/utils/role.util';
import { PaymentVerificationSettingsService } from './payment-verification-settings.service';
import { UpdatePaymentVerificationSettingsDto } from './dto/payment-verification.dto';

@ApiTags('Admin Payment Verification Settings')
@Controller('admin/settings/payment-verification')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class PaymentVerificationSettingsController {
  constructor(private readonly settingsService: PaymentVerificationSettingsService) {}

  /** Super admin only. Secrets are never returned, only whether they are configured. */
  private assertSuperAdmin(user: any): void {
    if (!isUserSuperAdmin(user)) {
      throw new ForbiddenException('Only a Super Admin can manage payment verification settings.');
    }
  }

  @Get()
  @ApiOperation({ summary: 'Get in-app purchase verification settings (Super Admin only)' })
  async get(@CurrentUser() user: any) {
    this.assertSuperAdmin(user);
    return { success: true, data: await this.settingsService.getPublicView() };
  }

  @Put()
  @ApiOperation({ summary: 'Update in-app purchase verification settings (Super Admin only)' })
  async update(@CurrentUser() user: any, @Body() dto: UpdatePaymentVerificationSettingsDto) {
    this.assertSuperAdmin(user);
    const actorUserId = Number(user?.id ?? user?.userId);
    const data = await this.settingsService.update(dto, Number.isFinite(actorUserId) && actorUserId > 0 ? actorUserId : null);
    return { success: true, message: 'Payment verification settings saved.', data };
  }
}
