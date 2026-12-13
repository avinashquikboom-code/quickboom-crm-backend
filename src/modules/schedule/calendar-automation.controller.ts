import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseIntPipe,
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
    @Body() body: { enabled?: boolean | null; delayDays?: number | null },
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
