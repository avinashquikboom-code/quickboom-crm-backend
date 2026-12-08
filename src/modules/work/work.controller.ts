import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Put,
  Post,
  Query,
  Req,
  Logger,
  UseGuards,
  ForbiddenException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { WorkService } from './work.service';
import { WorkPermissionService } from './work-permission.service';
import { CreateWorkDto, UpdateWorkDto, SubmitWorkDto, ReviewWorkDto, AssignWorkDto } from './dto/work.dto';
import { WorkStatus, WorkType, TaskStatus, WorkAccessRequestStatus } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { isUserAdminOrStaff, isUserSuperAdmin } from '../../common/utils/role.util';
import {
  AdminCalendarEditInput,
  CreateChangeRequestInput,
  ReviewChangeRequestInput,
  WorkChangeRequestService,
} from './work-change-request.service';

/** Platform admin / staff (not tied to one tenant), same rule as CustomerGuard's admin branch. */
function isPlatformAdmin(user: any): boolean {
  return isUserSuperAdmin(user) || (isUserAdminOrStaff(user) && (user?.customerId == null || Number(user.customerId) === 0));
}

/** Remove admin-only calendar fields before a response reaches a customer login. */
function stripInternalNotes<T>(value: T, depth = 0): T {
  if (!value || typeof value !== 'object' || depth > 5) return value;
  if (Array.isArray(value)) return value.map((item) => stripInternalNotes(item, depth + 1)) as any;
  if (value instanceof Date) return value;
  const out: any = {};
  for (const [key, item] of Object.entries(value as any)) {
    if (key === 'internalNotes') continue;
    out[key] = stripInternalNotes(item, depth + 1);
  }
  return out;
}

function forCaller<T>(req: any, result: T): T {
  const user = req?.user;
  if (isPlatformAdmin(user) || user?.employee != null || user?.employeeId) return result;
  return stripInternalNotes(result);
}

function mapWorkTypeToModule(workType?: WorkType | string): string {
  if (!workType) return 'video_edit';
  const wt = String(workType).toUpperCase();
  if (wt.includes('VIDEO') || wt.includes('EDIT')) return 'video_edit';
  if (wt.includes('POST') || wt.includes('GRAPHIC')) return 'post_design';
  if (wt.includes('STORY')) return 'story_design';
  if (wt.includes('REEL') || wt.includes('SHOOT')) return 'reel_shoot';
  return 'video_edit';
}

@ApiTags('Work & SSM Management')
@Controller('works')
export class WorkController {
  constructor(
    private readonly workService: WorkService,
    private readonly workPermissionService: WorkPermissionService,
    private readonly workChangeRequestService: WorkChangeRequestService,
  ) {}

  private actorOf(user: any) {
    const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || user?.email || null;
    const role = user?.role || (Array.isArray(user?.roles) ? user.roles.map((r: any) => (typeof r === 'string' ? r : r?.name)).join(',') : null);
    return { userId: user?.id ? Number(user.id) : null, name, role };
  }

  private requirePlatformAdmin(req: any) {
    if (!isPlatformAdmin(req?.user)) throw new ForbiddenException('Only QB Suite admins can manage customer calendars.');
  }

  private requireCustomerUser(req: any): number {
    const customerId = Number(req?.user?.customerId);
    if (!customerId || isPlatformAdmin(req?.user) || req?.user?.employee != null) {
      throw new ForbiddenException('Only customer accounts can submit calendar change requests.');
    }
    return customerId;
  }

  // ==========================================
  // WORK MODULE PERMISSIONS & ACCESS REQUESTS
  // ==========================================

  @Get('permissions/modules')
  @ApiOperation({ summary: 'Get list of standard work modules' })
  getWorkModules() {
    return this.workPermissionService.getWorkModules();
  }

  @Get('permissions/roles')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get all role work module permissions for current customer' })
  async getRoleWorkPermissions(
    @CurrentCustomer() customerId: string,
    @Req() req: any,
  ) {
    const custId =
      customerId ||
      req?.headers?.['x-customer-id'] ||
      req?.query?.customerId ||
      req?.user?.customerId ||
      req?.customerId;
    return this.workPermissionService.getRoleWorkPermissions(custId);
  }

  @Put('permissions/roles/:roleName')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update work module permissions for a specific role' })
  async updateRoleWorkPermissions(
    @CurrentCustomer() customerId: string,
    @Param('roleName') roleName: string,
    @Body() body: { permissions: Record<string, boolean> },
    @Req() req: any,
  ) {
    const custId =
      customerId ||
      req?.headers?.['x-customer-id'] ||
      req?.query?.customerId ||
      req?.user?.customerId ||
      req?.customerId;
    return this.workPermissionService.updateRoleWorkPermissions(
      custId,
      roleName,
      body.permissions || {},
    );
  }

  @Get('permissions/overrides/employees')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get all employees with their module access overrides' })
  async getEmployeesWithOverrides(
    @CurrentCustomer() customerId: string,
    @Req() req: any,
  ) {
    const custId = customerId || req?.user?.customerId || req?.customerId;
    return this.workPermissionService.getEmployeesWithOverrides(Number(custId));
  }

  @Get('permissions/overrides/employee/:employeeId')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get module access overrides for a specific employee' })
  async getEmployeeOverrides(
    @CurrentCustomer() customerId: string,
    @Param('employeeId') employeeId: string,
    @Req() req: any,
  ) {
    const custId = customerId || req?.user?.customerId || req?.customerId;
    return this.workPermissionService.getEmployeeOverrides(Number(custId), Number(employeeId));
  }

  @Put('permissions/overrides/employee/:employeeId')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update module access overrides for a specific employee' })
  async updateEmployeeOverrides(
    @CurrentCustomer() customerId: string,
    @Param('employeeId') employeeId: string,
    @Body() body: { overrides: Record<string, any> },
    @Req() req: any,
  ) {
    const custId = customerId || req?.user?.customerId || req?.customerId;
    return this.workPermissionService.updateEmployeeOverrides(
      Number(custId),
      Number(employeeId),
      body.overrides || {},
    );
  }

  @Get('my-permissions')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get effective work module permissions for authenticated employee' })
  async getMyPermissions(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: string,
    @Req() req: any,
  ) {
    const custId = customerId || user?.customerId || req?.user?.customerId || req?.customerId;
    const employeeId = user?.employeeId || user?.employee?.id;
    const userId = user?.id || user?.sub;

    return this.workPermissionService.getEmployeeEffectivePermissions(Number(custId), {
      employeeId: employeeId ? Number(employeeId) : undefined,
      userId: userId ? Number(userId) : undefined,
      email: user?.email,
    });
  }

  @Post('access-requests')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Employee submit access request for a work module' })
  async submitAccessRequest(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: string,
    @Body() body: { workModule: string; reason?: string },
    @Req() req: any,
  ) {
    const custId = customerId || user?.customerId || req?.user?.customerId || req?.customerId;
    const employeeId = user?.employeeId || user?.employee?.id;

    // Resolve employee id if not directly in user token
    let resolvedEmployeeId = employeeId ? Number(employeeId) : null;
    if (!resolvedEmployeeId) {
      const perms = await this.workPermissionService.getEmployeeEffectivePermissions(
        Number(custId),
        { userId: user?.id, email: user?.email },
      );
      resolvedEmployeeId = perms.employeeId;
    }

    if (!resolvedEmployeeId) {
      throw new ForbiddenException('Only employees can submit work module access requests');
    }

    return this.workPermissionService.createAccessRequest(
      Number(custId),
      resolvedEmployeeId,
      body.workModule,
      body.reason,
    );
  }

  @Get('my-access-requests')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Employee view their own access requests' })
  async getMyAccessRequests(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: string,
    @Req() req: any,
  ) {
    const custId = customerId || user?.customerId || req?.user?.customerId || req?.customerId;
    const employeeId = user?.employeeId || user?.employee?.id;

    let resolvedEmployeeId = employeeId ? Number(employeeId) : null;
    if (!resolvedEmployeeId) {
      const perms = await this.workPermissionService.getEmployeeEffectivePermissions(
        Number(custId),
        { userId: user?.id, email: user?.email },
      );
      resolvedEmployeeId = perms.employeeId;
    }

    if (!resolvedEmployeeId) {
      return [];
    }

    return this.workPermissionService.getMyAccessRequests(Number(custId), resolvedEmployeeId);
  }

  @Get('access-requests')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin view all employee work module access requests' })
  async getAllAccessRequests(
    @CurrentCustomer() customerId: string,
    @Req() req: any,
    @Query('status') status?: WorkAccessRequestStatus,
  ) {
    const custId = customerId || req?.user?.customerId || req?.customerId;
    return this.workPermissionService.getAllAccessRequests(Number(custId), status);
  }

  @Patch('access-requests/:id/approve')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin approve an employee work module access request' })
  async approveAccessRequest(
    @CurrentCustomer() customerId: string,
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    const custId = customerId || req?.user?.customerId || req?.customerId;
    return this.workPermissionService.approveAccessRequest(
      Number(custId),
      Number(id),
      user?.id,
    );
  }

  @Patch('access-requests/:id/reject')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin reject an employee work module access request' })
  async rejectAccessRequest(
    @CurrentCustomer() customerId: string,
    @Param('id') id: string,
    @Body() body: { reason?: string },
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    const custId = customerId || req?.user?.customerId || req?.customerId;
    return this.workPermissionService.rejectAccessRequest(
      Number(custId),
      Number(id),
      body?.reason,
      user?.id,
    );
  }

  // ==========================================
  // STANDARD WORK ENDPOINTS
  // ==========================================

  @Get()
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get all scheduled work items' })
  @ApiQuery({ name: 'employeeId', required: false })
  @ApiQuery({ name: 'editorId', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'workType', required: false })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  async findAll(
    @CurrentCustomer() customerId: string,
    @Req() req: any,
    @Query('employeeId') employeeId?: string,
    @Query('editorId') editorId?: string,
    @Query('status') status?: WorkStatus,
    @Query('workType') workType?: WorkType,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return forCaller(req, await this.workService.findAll(customerId, {
      status,
      workType,
      employeeId,
      editorId,
      search,
      page: page ? parseInt(page, 10) : 1,
      limit: limit ? parseInt(limit, 10) : 50,
    }));
  }

  @Post('subscription/purchase')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Purchase a plan and auto-create activity schedules' })
  async purchaseSubscription(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Req() req: any,
    @Body() body: { planId: number },
  ) {
    const custId = customerId || req?.customerId || user?.customerId;
    return this.workService.purchaseSubscription(custId, body.planId);
  }

  @Post('activity/complete')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Mark activity as completed' })
  async completeActivity(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Req() req: any,
    @Body() body: { activityScheduleId: number },
  ) {
    const custId = customerId || req?.customerId || user?.customerId;
    return this.workService.completeActivity(body.activityScheduleId, custId);
  }

  @Post('activity/skip')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Skip an activity' })
  async skipActivity(@Body() body: { activityScheduleId: number }) {
    return this.workService.skipActivity(body.activityScheduleId);
  }

  @Get('calendar/month')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get month calendar view' })
  @ApiQuery({ name: 'year', required: true })
  @ApiQuery({ name: 'month', required: true })
  async getMonthCalendar(
    @CurrentCustomer() customerId: string,
    @Query('year') year: string,
    @Query('month') month: string,
    @Req() req: any,
  ) {
    return forCaller(req, await this.workService.getMonthCalendar(
      customerId,
      parseInt(year, 10),
      parseInt(month, 10),
    ));
  }

  @Get('employee/calendar')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get calendar scheduled activities for authenticated employee' })
  @ApiQuery({ name: 'date', required: false })
  @ApiQuery({ name: 'dateFrom', required: false })
  @ApiQuery({ name: 'dateTo', required: false })
  @ApiQuery({ name: 'month', required: false })
  @ApiQuery({ name: 'year', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'customerId', required: false })
  @ApiQuery({ name: 'employeeId', required: false })
  @ApiQuery({ name: 'teamId', required: false })
  @ApiQuery({ name: 'workType', required: false })
  async getEmployeeCalendar(
    @CurrentUser() user: any,
    @Query('date') date?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
    @Query('status') status?: WorkStatus,
    @Query('customerId') customerId?: string,
    @Query('employeeId') employeeId?: string,
    @Query('teamId') teamId?: string,
    @Query('workType') workType?: string,
  ) {
    const authEmpId = await this.workService.resolveEmployeeIdForUser(user);
    if (!authEmpId) {
      return [];
    }

    return this.workService.getEmployeeCalendar(authEmpId, {
      date: date || startDate,
      dateFrom: startDate || dateFrom,
      dateTo: endDate || dateTo,
      month: month ? parseInt(month, 10) : undefined,
      year: year ? parseInt(year, 10) : undefined,
      status,
      customerId: customerId ? parseInt(customerId, 10) : undefined,
      employeeId: employeeId ? parseInt(employeeId, 10) : undefined,
      teamId: teamId ? parseInt(teamId, 10) : undefined,
      workType,
    });
  }

  @Get('production/metrics')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get supervisory production metrics for Production Manager' })
  async getProductionMetrics(
    @CurrentUser() user: any,
    @Query('customerId') customerId?: string,
    @Query('employeeId') employeeId?: string,
    @Query('teamId') teamId?: string,
    @Query('date') date?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
  ) {
    const authEmpId = await this.workService.resolveEmployeeIdForUser(user);
    if (!authEmpId) {
      return { total: 0, pending: 0, inProgress: 0, completed: 0, blocked: 0, today: 0, overdue: 0 };
    }
    return this.workService.getProductionMetrics(authEmpId, {
      customerId: customerId ? parseInt(customerId, 10) : undefined,
      employeeId: employeeId ? parseInt(employeeId, 10) : undefined,
      teamId: teamId ? parseInt(teamId, 10) : undefined,
      date,
      dateFrom,
      dateTo,
      month: month ? parseInt(month, 10) : undefined,
      year: year ? parseInt(year, 10) : undefined,
    });
  }

  @Get('production/filter-options')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get supervisory filter options for Production Manager' })
  async getProductionFilterOptions(@CurrentUser() user: any) {
    const authEmpId = await this.workService.resolveEmployeeIdForUser(user);
    if (!authEmpId) {
      return { customers: [], employees: [], teams: [], statuses: [] };
    }
    return this.workService.getProductionFilterOptions(authEmpId);
  }

  // One decorator with an array: stacked @Get decorators overwrite each other, so only the top path was registered.
  @Get(['calendar', 'customer/calendar', 'admin/calendar'])
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get scheduled calendar events' })
  @ApiQuery({ name: 'employeeId', required: false })
  @ApiQuery({ name: 'date', required: false })
  @ApiQuery({ name: 'dateFrom', required: false })
  @ApiQuery({ name: 'dateTo', required: false })
  @ApiQuery({ name: 'month', required: false })
  @ApiQuery({ name: 'year', required: false })
  @ApiQuery({ name: 'status', required: false })
  async getCalendar(
    @CurrentCustomer() customerId: string,
    @Req() req: any,
    @Query('employeeId') employeeId?: string,
    @Query('date') date?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
    @Query('status') status?: WorkStatus,
  ) {
    const logger = new Logger('WorksController:getCalendar');
    const headerCustId = req?.headers ? req.headers['x-customer-id'] : undefined;
    const authUserId = req?.user?.id || req?.user?.email || 'UNKNOWN';
    const authCustId = req?.user?.customerId;
    const userRole = req?.user?.role || (Array.isArray(req?.user?.roles) ? req?.user?.roles.join(',') : 'UNKNOWN');
    const requestedCustomerCode = req?.query?.customerId || headerCustId || req?.customerExternalId || 'NONE';

    // If caller is an employee and not filtering for a specific client, route to employee calendar
    const isEmployeeRole = userRole.toUpperCase() === 'EMPLOYEE' ||
      (Array.isArray(req?.user?.roles) && req?.user?.roles.some((r: string) => r.toUpperCase().includes('EMPLOYEE'))) ||
      req?.user?.employee != null;
    if (isEmployeeRole && !req?.query?.customerId && !headerCustId) {
      const resolvedEmpId = employeeId ? Number(employeeId) : await this.workService.resolveEmployeeIdForUser(req?.user);
      if (resolvedEmpId) {
        return this.workService.getEmployeeCalendar(resolvedEmpId, {
          date: date || startDate,
          dateFrom: dateFrom || startDate,
          dateTo: dateTo || endDate,
          month: month ? parseInt(month, 10) : undefined,
          year: year ? parseInt(year, 10) : undefined,
          status,
        });
      }
    }

    // Strict customer isolation: Normal customer users are bound to their authenticated customerId.
    // Platform admins may inspect a specific customer's calendar via ?customerId=.
    const requestedNumericCustomerId = req?.query?.customerId ? Number(req.query.customerId) : undefined;
    const effectiveCustomerId = isPlatformAdmin(req?.user)
      ? (requestedNumericCustomerId || customerId || headerCustId || req?.customerId || authCustId)
      : ((authCustId && Number(authCustId) > 0)
        ? Number(authCustId)
        : (customerId || headerCustId || req?.customerId));

    logger.log(`[CALENDAR_AUTH_DEBUG]
authenticatedUser: ${authUserId}
role: ${userRole}
authenticatedCustomerId: ${authCustId || 'NONE'}
requestedCustomerCode: ${requestedCustomerCode}
resolvedRequestedCustomerId: ${effectiveCustomerId || 'NONE'}
authorization: ALLOWED`);

    logger.log(
      `[CALENDAR_AUTH]\nauthenticatedUserId: ${authUserId}\nauthenticatedCustomerId: ${authCustId}\nrequestedCustomerIdentifier: ${requestedCustomerCode}\nresolvedCustomerId: ${effectiveCustomerId}`,
    );

    try {
      const result = await this.workService.getCalendar(effectiveCustomerId, {
        date,
        dateFrom: dateFrom || startDate,
        dateTo: dateTo || endDate,
        month: month ? parseInt(month, 10) : undefined,
        year: year ? parseInt(year, 10) : undefined,
        employeeId,
        status,
      });

      logger.log(`[CALENDAR_QUERY_DEBUG]
customerId: ${effectiveCustomerId || 'ALL'}
date: ${date || startDate || 'ALL'}
resultCount: ${Array.isArray(result) ? result.length : 0}`);

      logger.log(
        `[CALENDAR_RESULT]\ncount: ${Array.isArray(result) ? result.length : 0}\ndata: ${JSON.stringify(result)}`,
      );

      return forCaller(req, result);
    } catch (err: any) {
      logger.error(`[CALENDAR_API] ERROR: ${err?.message}`, err?.stack);
      throw err;
    }
  }

  @Get('customer/usage/:customerId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get customer service quotas & plan usage (Admin)' })
  async getCustomerUsageAdmin(@Param('customerId') customerId: string) {
    return this.workService.getCustomerUsage(customerId);
  }

  @Post('auto-generate')
  @ApiOperation({ summary: 'Automatically generate plan deliverable schedules' })
  async generatePlanSchedules(
    @Query('customerId') customerIdQuery?: string,
  ) {
    if (!customerIdQuery) {
      throw new ForbiddenException('CustomerId required for schedule generation');
    }
    return this.workService.generatePlanSchedules(customerIdQuery);
  }

  // ==========================================
  // CONTENT CALENDAR CUSTOMIZATION
  // ==========================================

  @Get('change-requests/mine')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Customer: list own calendar change requests' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'workId', required: false })
  async listMyChangeRequests(@Req() req: any, @Query('status') status?: string, @Query('workId') workId?: string) {
    const customerId = this.requireCustomerUser(req);
    return this.workChangeRequestService.listForCustomer(customerId, { status, workId: workId ? Number(workId) : undefined });
  }

  @Get('admin/calendar-customers')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: customers with an active subscription and open change requests' })
  @ApiQuery({ name: 'search', required: false })
  async listCalendarCustomers(@Req() req: any, @Query('search') search?: string) {
    this.requirePlatformAdmin(req);
    return this.workChangeRequestService.listSubscribedCustomers(search);
  }

  @Get('admin/change-requests')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: list calendar change requests' })
  @ApiQuery({ name: 'customerId', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'workId', required: false })
  async listChangeRequests(
    @Req() req: any,
    @Query('customerId') queryCustomerId?: string,
    @Query('status') status?: string,
    @Query('workId') workId?: string,
  ) {
    this.requirePlatformAdmin(req);
    const customerId = queryCustomerId
      ? Number(queryCustomerId)
      : (req?.customerId ? Number(req.customerId) : undefined);
    return this.workChangeRequestService.listForAdmin({ customerId, status, workId: workId ? Number(workId) : undefined });
  }

  @Patch('admin/change-requests/:requestId')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: review a change request (UNDER_REVIEW / APPROVED / REJECTED / COMPLETED)' })
  async reviewChangeRequest(@Req() req: any, @Param('requestId') requestId: string, @Body() body: ReviewChangeRequestInput) {
    this.requirePlatformAdmin(req);
    return this.workChangeRequestService.reviewRequest(Number(requestId), body || ({} as any), this.actorOf(req.user));
  }

  @Patch('admin/:id/calendar-item')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: edit a calendar item (date, content, assignee, status, notes, remarks)' })
  async adminEditCalendarItem(@Req() req: any, @Param('id') id: string, @Body() body: AdminCalendarEditInput) {
    this.requirePlatformAdmin(req);
    const customerId = req?.customerId ? Number(req.customerId) : undefined;
    return this.workChangeRequestService.adminEditWork(customerId, Number(id), body || {}, this.actorOf(req.user));
  }

  @Post(':id/change-requests')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Customer: request a change to a calendar item (date, type, topic, caption, creative)' })
  async createChangeRequest(@Req() req: any, @Param('id') id: string, @Body() body: CreateChangeRequestInput) {
    const customerId = this.requireCustomerUser(req);
    return this.workChangeRequestService.createRequest(customerId, Number(id), body || ({} as any), this.actorOf(req.user));
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get single work item with multi-step tasks' })
  async findOne(
    @Param('id') id: string,
    @CurrentCustomer() customerId: string,
    @Req() req: any,
  ) {
    return forCaller(req, await this.workService.findOne(customerId, id));
  }

  @Post()
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create new scheduled work deliverable' })
  async create(
    @CurrentCustomer() customerId: string,
    @Body() dto: CreateWorkDto,
  ) {
    return this.workService.create(customerId, dto);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update work item details' })
  async update(
    @Param('id') id: string,
    @Body() dto: UpdateWorkDto,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    const employeeId = await this.workService.resolveEmployeeIdForUser(user);
    const custId = req?.headers?.['x-customer-id'] || user?.customerId || req?.user?.customerId;
    return this.workService.update(custId, id, dto, employeeId ?? undefined);
  }

  @Post(':id/submit')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Employee / Editor submit completed deliverable for review' })
  async submitWork(
    @Param('id') id: string,
    @Query('customerId') customerIdQuery: string,
    @Body() dto: SubmitWorkDto,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    const custId = customerIdQuery || user?.customerId || req?.user?.customerId;
    const work = await this.workService.findOne(custId, id);
    if (work) {
      const moduleKey = mapWorkTypeToModule(work.workType);
      const employeeId = user?.employeeId || user?.employee?.id;
      if (employeeId) {
        await this.workPermissionService.checkPermission(Number(custId), Number(employeeId), moduleKey);
      }
    }
    return this.workService.submitWork(customerIdQuery, id, dto, user?.id);
  }

  @Post(':id/assign')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin assign employee or editor to work' })
  async assignTeam(
    @Param('id') id: string,
    @Query('customerId') customerIdQuery: string,
    @Body() dto: AssignWorkDto,
  ) {
    return this.workService.assignTeam(customerIdQuery, id, dto);
  }

  @Patch(':id/reschedule')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Customer reschedule work with automatic dependency recalculation' })
  async rescheduleWork(
    @Param('id') id: string,
    @CurrentCustomer() customerId: string,
    @Body() dto: { scheduledDate: string; scheduledTime?: string; notes?: string },
    @Req() req: any,
  ) {
    const authCustId = req.user?.customerId || customerId;
    return this.workService.rescheduleWork(authCustId, id, dto);
  }

  @Post(':id/rework')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Customer request rework for completed work item' })
  async requestRework(
    @Param('id') id: string,
    @CurrentCustomer() customerId: string,
    @Body() dto: { reason?: string },
    @Req() req: any,
  ) {
    const authCustId = req.user?.customerId || customerId;
    return this.workService.requestRework(authCustId, id, dto);
  }

  @Post(':id/approve')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Customer or Admin approves deliverable / level' })
  async approveWork(
    @Param('id') id: string,
    @Query('customerId') customerIdQuery: string,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    const custId = req.customerId;
    if (!custId || await this.workService.isEmployeeAccount(user)) {
      throw new ForbiddenException('Only the associated customer can approve this work.');
    }
    return this.workService.approveWork(custId, id);
  }

  @Post(':id/revision')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  async requestRevision(@Param('id') id: string, @Body() dto: ReviewWorkDto, @CurrentUser() user: any, @Req() req: any) {
    if (!req.customerId || await this.workService.isEmployeeAccount(user)) {
      throw new ForbiddenException('Only the associated customer can request changes.');
    }
    return this.workService.requestRevision(req.customerId, id, dto);
  }

  @Post(':id/cancel')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Cancel schedule and release reserved quota' })
  async cancelWork(
    @Param('id') id: string,
    @CurrentCustomer() customerId: string,
  ) {
    return this.workService.cancelWork(customerId, id);
  }

  @Patch(':id/tasks/:taskId/status')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update task progress state' })
  async updateTaskStatus(
    @Param('id') id: string,
    @Param('taskId') taskId: string,
    @Query('customerId') customerIdQuery: string,
    @Body('status') status: TaskStatus,
  ) {
    return this.workService.updateTaskStatus(customerIdQuery, id, taskId, status);
  }

  @Patch(':id/status')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update work item status' })
  async updateWorkStatus(
    @Param('id') id: string,
    @Body('status') status: WorkStatus,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    const employeeId = await this.workService.resolveEmployeeIdForUser(user);
    const custId = req?.headers?.['x-customer-id'] || user?.customerId || req?.user?.customerId;
    return this.workService.update(custId, id, { status } as any, employeeId ?? undefined);
  }

  @Post(':id/updates')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Submit progress update from employee or production manager' })
  async submitWorkUpdate(
    @Param('id') id: string,
    @Body() body: { notes?: string; status?: WorkStatus },
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    const employeeId = await this.workService.resolveEmployeeIdForUser(user);
    const custId = req?.headers?.['x-customer-id'] || user?.customerId || req?.user?.customerId;
    return this.workService.update(
      custId,
      id,
      {
        notes: body.notes,
        status: body.status,
      } as any,
      employeeId ?? undefined,
    );
  }
}
