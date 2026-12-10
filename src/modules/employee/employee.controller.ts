import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { EmployeeService } from './employee.service';
import { WorkService } from '../work/work.service';
import { WorkStatus, RoleType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  AdminForcePasswordChangeDto,
  AdminSetEmployeePasswordDto,
  CreateEmployeeDto,
  UpdateEmployeeDto,
} from './dto/employee.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { isUserSuperAdmin, isUserAdmin } from '../../common/utils/role.util';

@ApiTags('Employees')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CustomerGuard)
@Controller('employees')
export class EmployeeController {
  constructor(
    private readonly employeeService: EmployeeService,
    private readonly workService: WorkService,
    private readonly prisma: PrismaService,
  ) {}

  private assertEmployeePermission(user: any, action: 'EDIT' | 'DELETE') {
    if (isUserSuperAdmin(user) || isUserAdmin(user)) return;
    const permissions = Array.isArray(user?.permissions) ? user.permissions : [];
    const allowed = permissions.some((permission: any) => {
      const code = String(typeof permission === 'string' ? permission : permission?.code || `${permission?.module}:${permission?.action}`).toUpperCase();
      const [moduleName, permissionAction] = code.split(':');
      return code === '*' || ((moduleName === 'EMPLOYEE' || moduleName === 'EMPLOYEES' || moduleName === 'HRM') && ['ALL', 'MANAGE', action, action === 'EDIT' ? 'UPDATE' : 'DEACTIVATE'].includes(permissionAction));
    });
    if (!allowed) {
      throw new ForbiddenException(`Access denied: employee ${action.toLowerCase()} permission is required`);
    }
  }

  @Get()
  @ApiOperation({ summary: 'Get paginated list of employees master data' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'branch', required: false })
  @ApiQuery({ name: 'department', required: false })
  @ApiQuery({ name: 'designation', required: false })
  @ApiQuery({ name: 'employmentType', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'excludeAdmins', required: false })
  @ApiQuery({ name: 'salesOnly', required: false, description: 'Filter only Sales eligible employees' })
  @ApiQuery({ name: 'bpoOnly', required: false, description: 'Deprecated alias for salesOnly' })
  async findAll(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('branch') branch?: string,
    @Query('department') department?: string,
    @Query('designation') designation?: string,
    @Query('employmentType') employmentType?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('excludeAdmins') excludeAdmins?: string,
    @Query('salesOnly') salesOnly?: string,
    @Query('bpoOnly') bpoOnly?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin
      ? (customerIdQuery || customerId || user?.customerId)
      : (customerId ?? user?.customerId);

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }

    return this.employeeService.findAll({
      customerId: targetCustomerId,
      isSuperAdmin,
      search,
      status,
      branch,
      department,
      designation,
      employmentType,
      page: page ? parseInt(page, 10) : 1,
      limit: limit ? parseInt(limit, 10) : 50,
      excludeAdmins: excludeAdmins !== 'false',
      salesOnly: salesOnly === 'true' || bpoOnly === 'true',
    });
  }

  @Get('next-id')
  @ApiOperation({ summary: 'Preview the next auto-generated Employee ID' })
  @ApiQuery({ name: 'customerId', required: false })
  @ApiQuery({ name: 'prefix', required: false, description: 'ID Prefix e.g. QB' })
  async getNextId(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
    @Query('prefix') prefix?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin
      ? (customerIdQuery || customerId || user?.customerId)
      : (customerId ?? user?.customerId);
    const defaultPrefix = process.env.EMPLOYEE_ID_PREFIX || 'EMP';
    return this.employeeService.getNextEmployeeCode(targetCustomerId, prefix || defaultPrefix);
  }

  @Get('profile/me')
  @ApiOperation({ summary: 'Get current authenticated employee full profile' })
  async getMyProfile(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
  ) {
    return this.employeeService.getMyProfile(user, customerId);
  }

  @Get('me')
  @ApiOperation({ summary: 'Alias to get current authenticated employee profile' })
  async getMe(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
  ) {
    return this.employeeService.getMyProfile(user, customerId);
  }

  @Get('me/permissions')
  @ApiOperation({ summary: 'Get current authenticated employee canonical effective permissions' })
  async getMyPermissions(@CurrentUser() user: any) {
    const userId = user?.id || user?.userId;
    if (!userId) {
      throw new ForbiddenException('User session invalid');
    }
    return this.employeeService.getMyEffectivePermissions(userId);
  }

  @Get('permissions/me')
  @ApiOperation({ summary: 'Alias to get current authenticated employee canonical effective permissions' })
  async getMyPermissionsAlias(@CurrentUser() user: any) {
    const userId = user?.id || user?.userId;
    if (!userId) {
      throw new ForbiddenException('User session invalid');
    }
    return this.employeeService.getMyEffectivePermissions(userId);
  }

  @Get('me/calendar')
  @ApiOperation({ summary: 'Get calendar scheduled activities for current authenticated employee' })
  @ApiQuery({ name: 'date', required: false })
  @ApiQuery({ name: 'startDate', required: false })
  @ApiQuery({ name: 'endDate', required: false })
  @ApiQuery({ name: 'dateFrom', required: false })
  @ApiQuery({ name: 'dateTo', required: false })
  @ApiQuery({ name: 'month', required: false })
  @ApiQuery({ name: 'year', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'customerId', required: false })
  async getMyCalendar(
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
  ) {
    const employeeId = await this.workService.resolveEmployeeIdForUser(user);
    if (!employeeId) {
      return [];
    }

    return this.workService.getEmployeeCalendar(employeeId, {
      date: date || startDate,
      dateFrom: startDate || dateFrom,
      dateTo: endDate || dateTo,
      month: month ? parseInt(month, 10) : undefined,
      year: year ? parseInt(year, 10) : undefined,
      status,
      customerId: customerId ? parseInt(customerId, 10) : undefined,
    });
  }

  @Get('hrm/offices')
  @ApiOperation({ summary: 'Get list of real branches/offices for filtering' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async getOffices(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;
    return this.employeeService.getOffices(targetCustomerId, isSuperAdmin);
  }

  @Get('hrm/leaves')
  @ApiOperation({ summary: 'Get employee leave requests' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async getLeaves(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;
    return this.employeeService.getLeaves(user, targetCustomerId, isSuperAdmin);
  }

  @Get('hrm/remote-requests')
  @ApiOperation({ summary: 'Get remote work requests' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async getRemoteRequests(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;
    return this.employeeService.getRemoteRequests(user, targetCustomerId, isSuperAdmin);
  }

  @Get('hrm/attendance')
  @ApiOperation({ summary: 'Get employee attendance logs' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  @ApiQuery({ name: 'date', required: false })
  @ApiQuery({ name: 'branch', required: false })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  async getAttendance(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
    @Query('date') date?: string,
    @Query('branch') branch?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;
    return this.employeeService.getAttendance(user, targetCustomerId, isSuperAdmin, {
      date,
      branch,
      search,
      page: page ? parseInt(page, 10) : 1,
      limit: limit ? parseInt(limit, 10) : 20,
    });
  }

  @Get('hrm/live-attendance')
  @ApiOperation({ summary: 'Get real-time employee attendance, breaks, and leave live data' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  @ApiQuery({ name: 'branch', required: false })
  @ApiQuery({ name: 'date', required: false })
  async getLiveAttendance(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
    @Query('branch') branch?: string,
    @Query('date') date?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;
    return this.employeeService.getLiveAttendance(targetCustomerId, isSuperAdmin, branch, date);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get single employee details with attendance, breaks, and leaves' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async findOne(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }

    return this.employeeService.findOne({
      id,
      customerId: targetCustomerId,
      isSuperAdmin,
    });
  }

  @Post()
  @ApiOperation({ summary: 'Create new employee' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async create(
    @Body() dto: CreateEmployeeDto,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    let targetCustomerId = isSuperAdmin
      ? (customerIdQuery || customerId || user?.customerId)
      : (customerId ?? user?.customerId);

    if (!targetCustomerId && isSuperAdmin) {
      targetCustomerId = await this.employeeService.resolveDefaultCustomerId();
    }

    if (!targetCustomerId) {
      throw new BadRequestException('customerId is required to create an employee');
    }

    return this.employeeService.create({
      customerId: targetCustomerId,
      dto,
      bypassUserLimit: isUserAdmin(user),
    });
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update employee details' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async update(
    @Param('id') id: string,
    @Body() dto: UpdateEmployeeDto,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }
    this.assertEmployeePermission(user, 'EDIT');

    return this.employeeService.update({
      id,
      customerId: targetCustomerId,
      isSuperAdmin,
      dto,
    });
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Remove employee from active directory while retaining history' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async remove(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }
    this.assertEmployeePermission(user, 'DELETE');

    return this.employeeService.remove({
      id,
      customerId: targetCustomerId,
      isSuperAdmin,
    });
  }

  @Post(['bulk-delete', 'bulk'])
  @ApiOperation({ summary: 'Bulk delete employees' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async bulkRemove(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Body() dto: { ids: number[] },
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }
    this.assertEmployeePermission(user, 'DELETE');

    return this.employeeService.bulkRemove({
      ids: dto?.ids || [],
      customerId: targetCustomerId,
      isSuperAdmin,
    });
  }

  @Delete('bulk')
  @ApiOperation({ summary: 'Bulk delete employees (DELETE alias)' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async bulkRemoveAlias(
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Body() dto: { ids: number[] },
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }
    this.assertEmployeePermission(user, 'DELETE');

    return this.employeeService.bulkRemove({
      ids: dto?.ids || [],
      customerId: targetCustomerId,
      isSuperAdmin,
    });
  }

  @Post(':id/deactivate')
  @Patch(':id/deactivate')
  @ApiOperation({ summary: 'Deactivate employee employment status to INACTIVE' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async deactivate(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }
    this.assertEmployeePermission(user, 'EDIT');

    return this.employeeService.deactivate({
      id,
      customerId: targetCustomerId,
      isSuperAdmin,
    });
  }

  @Post(':id/activate')
  @Patch(':id/activate')
  @ApiOperation({ summary: 'Activate employee employment status to ACTIVE' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async activate(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }
    this.assertEmployeePermission(user, 'EDIT');

    return this.employeeService.activate({
      id,
      customerId: targetCustomerId,
      isSuperAdmin,
    });
  }

  @Get(':id/permissions')
  @ApiOperation({ summary: 'Get employee role permissions and individual overrides' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async getPermissions(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }

    return this.employeeService.getEmployeePermissions({
      employeeId: id,
      customerId: targetCustomerId,
      isSuperAdmin,
    });
  }

  @Put(':id/permissions')
  @ApiOperation({ summary: 'Update individual employee module/permission overrides' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async updatePermissions(
    @Param('id') id: string,
    @Body() body: { overrides: Array<{ moduleKey: string; override: 'INHERIT' | 'ALLOW' | 'DENY' | 'DEFAULT' }> },
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }

    if (!body || !Array.isArray(body.overrides)) {
      throw new BadRequestException('Request body must contain overrides array');
    }

    return this.employeeService.updateEmployeePermissions({
      employeeId: id,
      customerId: targetCustomerId,
      isSuperAdmin,
      actorUser: user,
      overrides: body.overrides,
    });
  }

  @Delete(':id/permissions')
  @ApiOperation({ summary: 'Reset employee module/permission overrides to role defaults' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async resetPermissions(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }

    return this.employeeService.resetEmployeePermissions({
      employeeId: id,
      customerId: targetCustomerId,
      isSuperAdmin,
      actorUser: user,
    });
  }

  @Post(':id/permissions/reset')
  @ApiOperation({ summary: 'Reset employee module/permission overrides to role defaults (POST alias)' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async resetPermissionsPost(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }

    return this.employeeService.resetEmployeePermissions({
      employeeId: id,
      customerId: targetCustomerId,
      isSuperAdmin,
      actorUser: user,
    });
  }

  @Post(':id/permissions/restrict-all')
  @ApiOperation({ summary: 'Restrict all modules for individual employee to DENY' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async restrictAllPermissions(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }

    return this.employeeService.restrictAllEmployeePermissions({
      employeeId: id,
      customerId: targetCustomerId,
      isSuperAdmin,
      actorUser: user,
    });
  }

  @Post(':id/set-password')
  @Patch(':id/set-password')
  @ApiOperation({ summary: 'Admin manually sets an employee password without OTP' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async setPassword(
    @Param('id') id: string,
    @Body() dto: AdminSetEmployeePasswordDto,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }
    this.assertEmployeePermission(user, 'EDIT');

    return this.employeeService.setOrResetEmployeePassword({
      id,
      customerId: targetCustomerId,
      isSuperAdmin,
      adminUserId: user?.id,
      dto,
      actionType: 'SET',
    });
  }

  @Post(':id/reset-password')
  @Patch(':id/reset-password')
  @ApiOperation({ summary: 'Admin resets an existing employee password without OTP' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async resetPassword(
    @Param('id') id: string,
    @Body() dto: AdminSetEmployeePasswordDto,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }
    this.assertEmployeePermission(user, 'EDIT');

    return this.employeeService.setOrResetEmployeePassword({
      id,
      customerId: targetCustomerId,
      isSuperAdmin,
      adminUserId: user?.id,
      dto,
      actionType: 'RESET',
    });
  }

  @Patch(':id/force-password-change')
  @Post(':id/force-password-change')
  @ApiOperation({ summary: 'Toggle force password change on next login for an employee' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async forcePasswordChange(
    @Param('id') id: string,
    @Body() dto: AdminForcePasswordChangeDto,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }
    this.assertEmployeePermission(user, 'EDIT');

    return this.employeeService.setEmployeeForcePasswordChange({
      id,
      customerId: targetCustomerId,
      isSuperAdmin,
      adminUserId: user?.id,
      dto,
    });
  }

  @Get(':id/account-status')
  @ApiOperation({ summary: 'View safe authentication account status for an employee' })
  @ApiQuery({ name: 'customerId', required: false, description: 'Optional customerId for SUPER_ADMIN only' })
  async getAccountStatus(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | string | undefined,
    @Query('customerId') customerIdQuery?: string,
  ) {
    const isSuperAdmin = isUserSuperAdmin(user);
    const targetCustomerId = isSuperAdmin ? (customerIdQuery || customerId) : user?.customerId;

    if (!isSuperAdmin && !targetCustomerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }
    this.assertEmployeePermission(user, 'EDIT');

    return this.employeeService.getEmployeeAccountStatus({
      id,
      customerId: targetCustomerId,
      isSuperAdmin,
    });
  }

  @Put(':id/company-admin-access')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Grant or revoke COMPANY_ADMIN role for an employee' })
  async updateCompanyAdminAccess(
    @Param('id') id: string,
    @Body() body: { granted: boolean },
    @CurrentUser() user: any,
  ) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException('Only Super Admin or Company Admin can manage Company Admin role access.');
    }
    const employeeId = parseInt(id, 10);
    if (isNaN(employeeId)) throw new BadRequestException('Invalid employee ID.');
    const customerId = Number(user.customerId || user.employee?.customerId);
    if (!Number.isInteger(customerId) || customerId <= 0) {
      throw new BadRequestException('Could not resolve company context.');
    }
    const employee = await this.prisma.employee.findFirst({
      where: { id: employeeId, customerId },
      select: { id: true, userId: true },
    });
    if (!employee || !employee.userId) throw new BadRequestException('Employee not found or has no linked user account.');
    const userId = employee.userId;

    const granted = Boolean(body?.granted);

    let companyAdminRole = await this.prisma.role.findFirst({
      where: { customerId, type: RoleType.COMPANY_ADMIN, deletedAt: null },
    });

    if (!companyAdminRole && granted) {
      companyAdminRole = await this.prisma.role.create({
        data: { customerId, name: 'Company Admin', type: RoleType.COMPANY_ADMIN },
      });
    }

    if (granted && companyAdminRole) {
      await this.prisma.userRole.upsert({
        where: { userId_roleId: { userId, roleId: companyAdminRole.id } },
        create: { userId, roleId: companyAdminRole.id },
        update: {},
      });
    } else if (!granted && companyAdminRole) {
      await this.prisma.userRole.deleteMany({
        where: { userId, roleId: companyAdminRole.id },
      });
    }

    await this.prisma.auditLog
      .create({
        data: {
          customerId,
          userId: Number(user?.id) || null,
          action: granted ? 'GRANT_COMPANY_ADMIN_ROLE' : 'REVOKE_COMPANY_ADMIN_ROLE',
          module: 'Employees',
          entityType: 'Employee',
          entityId: String(employeeId),
          description: `${granted ? 'Granted' : 'Revoked'} COMPANY_ADMIN role for employee #${employeeId}`,
        },
      })
      .catch(() => null);

    return {
      success: true,
      employeeId,
      companyAdminAccess: granted,
      message: granted
        ? 'Company Admin role assigned.'
        : 'Company Admin role revoked.',
    };
  }

  @Get(':id/company-admin-access')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Check COMPANY_ADMIN role access for an employee' })
  async getCompanyAdminAccess(
    @Param('id') id: string,
    @CurrentUser() user: any,
  ) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException('Only Super Admin or Company Admin can view Company Admin role access.');
    }
    const employeeId = parseInt(id, 10);
    if (isNaN(employeeId)) throw new BadRequestException('Invalid employee ID.');
    const customerId = Number(user.customerId || user.employee?.customerId);
    const employee = await this.prisma.employee.findFirst({
      where: { id: employeeId, ...(customerId > 0 ? { customerId } : {}) },
      select: { id: true, userId: true, designation: { select: { name: true } } },
    });
    if (!employee) throw new BadRequestException('Employee not found.');

    let hasRole = false;
    if (employee.userId) {
      const roleAssignment = await this.prisma.userRole.findFirst({
        where: {
          userId: employee.userId,
          role: {
            type: { in: [RoleType.COMPANY_ADMIN, RoleType.TENANT_ADMIN] },
            deletedAt: null,
          },
        },
      });
      hasRole = !!roleAssignment;
    }

    return {
      success: true,
      employeeId,
      designation: employee.designation?.name || null,
      hasCompanyAdminRole: hasRole,
      hasAccess: hasRole,
    };
  }
}

