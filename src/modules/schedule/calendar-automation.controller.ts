import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { isUserAdmin, isUserSuperAdmin } from '../../common/utils/role.util';
import { CalendarAutomationService } from './calendar-automation.service';

@ApiTags('Customer Calendar Automation')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('admin')
export class CalendarAutomationController {
  constructor(private readonly service: CalendarAutomationService) {}

  private assertAdmin(user: any) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException(
        'Only Super Admin or Admin can manage customer calendar automation.',
      );
    }
  }

  @Get('settings/customer-calendar-automation')
  @ApiOperation({ summary: 'Get global, plan-level, and customer-level calendar automation settings' })
  getSettings(@CurrentUser() user: any) {
    this.assertAdmin(user);
    return this.service.getSettings();
  }

  @Put('settings/customer-calendar-automation')
  @ApiOperation({ summary: 'Update global customer calendar automation settings' })
  updateGlobal(
    @CurrentUser() user: any,
    @Body()
    body: {
      enabled?: boolean;
      defaultDelayDays?: number;
      applyToNewCustomers?: boolean;
      partialPaymentActivationPolicy?: string;
      partialPaymentCalendarPolicy?: string;
    },
  ) {
    this.assertAdmin(user);
    return this.service.updateGlobalSettings(body, user?.id);
  }

  @Put('settings/customer-calendar-automation/plans/:planId')
  @ApiOperation({ summary: 'Configure calendar scheduling delay for a subscription plan' })
  updatePlanConfig(
    @CurrentUser() user: any,
    @Param('planId', ParseIntPipe) planId: number,
    @Body() body: { enabled?: boolean | null; delayDays?: number | null; partialPaymentActivationPolicy?: string | null; partialPaymentCalendarPolicy?: string | null },
  ) {
    this.assertAdmin(user);
    return this.service.updatePlanConfig(planId, body);
  }

  @Put('settings/customer-calendar-automation/customers/:customerId')
  @ApiOperation({ summary: 'Configure calendar scheduling override for an individual customer' })
  updateCustomerConfig(
    @CurrentUser() user: any,
    @Param('customerId', ParseIntPipe) customerId: number,
    @Body()
    body: {
      enabled?: boolean | null;
      delayDays?: number | null;
      customStartDate?: string | null;
    },
  ) {
    this.assertAdmin(user);
    return this.service.updateCustomerConfig(customerId, body, user?.id);
  }

  @Put('customers/:customerId/calendar-schedule/config')
  @ApiOperation({ summary: 'Update per-customer calendar scheduling settings' })
  updateCustomerScheduleConfig(
    @CurrentUser() user: any,
    @Param('customerId', ParseIntPipe) customerId: number,
    @Body()
    body: {
      enabled?: boolean | null;
      delayDays?: number | null;
      customStartDate?: string | null;
    },
  ) {
    this.assertAdmin(user);
    return this.service.updateCustomerConfig(customerId, body, user?.id);
  }

  @Get('customers/:customerId/calendar-schedule')
  @ApiOperation({ summary: 'Get customer calendar scheduling overview and history' })
  getCustomerSchedule(
    @CurrentUser() user: any,
    @Param('customerId', ParseIntPipe) customerId: number,
  ) {
    this.assertAdmin(user);
    return this.service.getCustomerScheduleOverview(customerId);
  }

  @Post('customers/:customerId/calendar-schedule/reschedule')
  @ApiOperation({ summary: 'Reschedule or immediately trigger customer calendar generation' })
  rescheduleCustomer(
    @CurrentUser() user: any,
    @Param('customerId', ParseIntPipe) customerId: number,
    @Body()
    body: {
      newStartDate?: string;
      delayDays?: number;
      immediate?: boolean;
      notes?: string;
    },
  ) {
    this.assertAdmin(user);
    return this.service.rescheduleCustomerCalendar(customerId, body, user?.id);
  }

  @Post('calendar/backfill')
  @ApiOperation({ summary: 'Find ACTIVE subscriptions with no calendar and generate it (dryRun defaults to true)' })
  backfill(
    @CurrentUser() user: any,
    @Body() body: { dryRun?: boolean; customerId?: number; subscriptionId?: number; limit?: number },
  ) {
    this.assertAdmin(user);
    return this.service.backfillMissingCalendars(body || {}, user?.id);
  }

  @Get('customers/:customerId/plan-dates')
  @ApiOperation({ summary: 'List a customer\'s subscriptions with editable plan + calendar dates' })
  listPlanDates(@CurrentUser() user: any, @Param('customerId', ParseIntPipe) customerId: number) {
    this.assertAdmin(user);
    return this.service.listPlanDates(customerId);
  }

  @Get('customers/:customerId/subscriptions/:subscriptionId/calendar')
  @ApiOperation({ summary: 'Generated schedules (employee, status) and history of one subscription' })
  getSubscriptionCalendar(
    @CurrentUser() user: any,
    @Param('customerId', ParseIntPipe) customerId: number,
    @Param('subscriptionId', ParseIntPipe) subscriptionId: number,
  ) {
    this.assertAdmin(user);
    return this.service.getSubscriptionCalendar(customerId, subscriptionId);
  }

  @Patch('customers/:customerId/subscriptions/:subscriptionId/dates')
  @ApiOperation({ summary: 'Edit one subscription\'s start/end dates (reason required, audited)' })
  updateSubscriptionDates(
    @CurrentUser() user: any,
    @Param('customerId', ParseIntPipe) customerId: number,
    @Param('subscriptionId', ParseIntPipe) subscriptionId: number,
    @Body() body: { startDate?: string; endDate?: string; recalculateEndDate?: boolean; reason?: string },
  ) {
    this.assertAdmin(user);
    const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || user?.email;
    return this.service.updateSubscriptionDates(customerId, subscriptionId, body, user?.id, name);
  }

  @Patch('customers/:customerId/subscriptions/:subscriptionId/purchase-date')
  @ApiOperation({ summary: 'Set one subscription\'s business purchase date (audited; payments/invoices untouched)' })
  updatePurchaseDate(
    @CurrentUser() user: any,
    @Param('customerId', ParseIntPipe) customerId: number,
    @Param('subscriptionId', ParseIntPipe) subscriptionId: number,
    @Body() body: { purchaseDate?: string; reason?: string },
  ) {
    this.assertAdmin(user);
    const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || user?.email;
    return this.service.updatePurchaseDate(customerId, subscriptionId, body || {}, user?.id, name);
  }

  @Get('customers/:customerId/subscriptions/:subscriptionId/purchase-date/history')
  @ApiOperation({ summary: 'Purchase date change history of one subscription' })
  purchaseDateHistory(
    @CurrentUser() user: any,
    @Param('customerId', ParseIntPipe) customerId: number,
    @Param('subscriptionId', ParseIntPipe) subscriptionId: number,
  ) {
    this.assertAdmin(user);
    return this.service.getPurchaseDateHistory(customerId, subscriptionId);
  }

  @Post('customers/:customerId/subscriptions/:subscriptionId/calendar/reschedule')
  @ApiOperation({ summary: 'Reschedule/generate the calendar of ONE subscription (reason required)' })
  rescheduleSubscriptionCalendar(
    @CurrentUser() user: any,
    @Param('customerId', ParseIntPipe) customerId: number,
    @Param('subscriptionId', ParseIntPipe) subscriptionId: number,
    @Body() body: { newStartDate?: string; delayDays?: number; immediate?: boolean; reason?: string },
  ) {
    this.assertAdmin(user);
    const reason = String(body?.reason ?? '').trim();
    if (reason.length < 5) {
      throw new BadRequestException('A reason (at least 5 characters) is required to change calendar dates.');
    }
    return this.service.rescheduleCustomerCalendar(customerId, body, user?.id, { subscriptionId, reason });
  }

  @Post('customers/:customerId/calendar-schedule/cancel')
  @ApiOperation({ summary: 'Cancel pending calendar scheduling for a customer' })
  cancelCustomerSchedule(
    @CurrentUser() user: any,
    @Param('customerId', ParseIntPipe) customerId: number,
  ) {
    this.assertAdmin(user);
    return this.service.cancelPendingSchedule(customerId, user?.id);
  }
}
