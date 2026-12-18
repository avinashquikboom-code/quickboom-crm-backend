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
  Res,
  UseGuards,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { CustomerService, CustomerTeamAssignmentActor } from './customer.service';
import {
  AdminSetCustomerPasswordDto,
  CreateCustomerDto,
  UpdateCustomerDto,
  UpdateCustomerProfileDto,
  AssignCustomerTeamDto,
} from './dto/customer.dto';
import { ResetCustomerDataDto } from './dto/reset-customer.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { WorkService } from '../work/work.service';
import { AiCreditService } from '../ai-studio/ai-credit.service';
import { AdminAdjustCreditsDto } from '../ai-studio/dto/ai-studio.dto';
import { isUserSuperAdmin, isUserAdmin, isUserAdminOrStaff } from '../../common/utils/role.util';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CustomerMobilePermissionService } from './customer-mobile-permission.service';
import { DataDependencyAuditService } from './data-dependency-audit.service';

/** Numeric PK (or negative synthetic lead ID) — prevents /customer/:id from capturing paths like /customer/influencers */
const NUMERIC_CUSTOMER_ID = ':id(-?\\d+)';

@ApiTags('Customers & Tenant Management')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller(['customers', 'customer'])
export class CustomerController {
  private assertCanManageCustomerAccess(user: any) {
    if (!isUserSuperAdmin(user) && !isUserAdminOrStaff(user)) {
      throw new ForbiddenException('Only admins can manage customer permissions');
    }
  }

  constructor(
    private readonly customerService: CustomerService,
    private readonly workService: WorkService,
    private readonly aiCreditService: AiCreditService,
    private readonly customerMobilePermissionService: CustomerMobilePermissionService,
    private readonly dataAuditService: DataDependencyAuditService,
  ) {}

  @Get(['calendar', '/customer/calendar'])
  @ApiOperation({ summary: 'Get customer scheduled activities from Work table' })
  @ApiQuery({ name: 'customerId', required: false })
  @ApiQuery({ name: 'date', required: false })
  @ApiQuery({ name: 'startDate', required: false })
  @ApiQuery({ name: 'endDate', required: false })
  @ApiQuery({ name: 'month', required: false })
  @ApiQuery({ name: 'year', required: false })
  async getCalendar(
    @CurrentUser() user: any,
    @Query('customerId') customerId?: string,
    @Query('date') date?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
  ) {
    // Strict Customer Isolation: Customer JWT can ONLY access their own calendar.
    // Never trust client customerId query param if user is a customer.
    const isCustomer =
      user?.role === 'CUSTOMER' ||
      (user?.customerId && !user?.employee && !user?.roles?.some((r: any) => ['ADMIN', 'SUPER_ADMIN', 'TENANT_ADMIN'].includes(r)));
    const targetCustId = isCustomer ? (user?.customerId || user?.id) : (customerId || user?.customerId || user?.id);

    return this.workService.getCalendar(targetCustId, {
      date: date || startDate,
      dateFrom: startDate,
      dateTo: endDate,
      month: month ? parseInt(month, 10) : undefined,
      year: year ? parseInt(year, 10) : undefined,
    });
  }

  @Get(['calendar/schedule-pdf', '/customer/calendar/schedule-pdf'])
  @ApiOperation({ summary: 'Download authenticated customer work calendar schedule as PDF' })
  @ApiQuery({ name: 'customerId', required: false })
  @ApiQuery({ name: 'month', required: false })
  @ApiQuery({ name: 'year', required: false })
  async downloadCalendarSchedulePdf(
    @CurrentUser() user: any,
    @Res() res: any,
    @Query('customerId') customerId?: string,
    @Query('month') month?: string,
    @Query('year') year?: string,
  ) {
    const isCustomer =
      user?.role === 'CUSTOMER' ||
      (user?.customerId &&
        !user?.employee &&
        !user?.roles?.some((r: any) => ['ADMIN', 'SUPER_ADMIN', 'TENANT_ADMIN'].includes(r)));
    const targetCustId = Number(
      isCustomer ? (user?.customerId || user?.id) : (customerId || user?.customerId || user?.id),
    );
    if (!targetCustId || isNaN(targetCustId)) {
      throw new ForbiddenException('Valid customer context is required.');
    }
    if (isCustomer && customerId && Number(customerId) !== targetCustId) {
      throw new ForbiddenException('You can only download your own calendar schedule.');
    }

    const { buffer, filename } = await this.customerService.generateCustomerCalendarSchedulePdf(
      targetCustId,
      {
        month: month ? parseInt(month, 10) : undefined,
        year: year ? parseInt(year, 10) : undefined,
      },
    );

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': buffer.length,
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
    });
    return res.send(buffer);
  }

  @Get(['me', '/customer/me'])
  @ApiOperation({ summary: 'Get profile of current authenticated customer' })
  async getMe(@CurrentUser() user: any) {
    return this.customerService.getMe(user);
  }

  @Patch(['me', '/customer/me'])
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'CUSTOMER_PROFILE', action: 'EDIT' })
  @ApiOperation({ summary: 'Update profile of current authenticated customer' })
  async updateMe(@CurrentUser() user: any, @Body() dto: UpdateCustomerProfileDto) {
    return this.customerService.updateMe(user, dto);
  }

  @Get(['profile', '/customer/profile'])
  @ApiOperation({ summary: 'Get profile of current authenticated customer (alias)' })
  async getProfile(@CurrentUser() user: any) {
    return this.customerService.getMe(user);
  }

  @Get(['proposals', '/customer/proposals'])
  @ApiOperation({ summary: 'Get proposals sent to the authenticated customer' })
  async getMyProposals(@CurrentUser() user: any) {
    const cid = Number(user?.customerId);
    if (!cid || isNaN(cid)) {
      throw new ForbiddenException('Valid customer context required');
    }
    return this.customerService.getCustomerProposals(cid);
  }

  @Get(['my-plans', '/customer/my-plans'])
  @ApiOperation({ summary: 'All plans (POS, proposals, app purchases) of the authenticated customer' })
  async getMyPlans(@CurrentUser() user: any) {
    const cid = Number(user?.customerId);
    if (!cid || isNaN(cid)) {
      throw new ForbiddenException('Valid customer context required');
    }
    return this.customerService.getCustomerPlans(cid);
  }

  @Get(['pos-proposal', '/customer/pos-proposal'])
  @ApiOperation({ summary: 'Admin POS proposal offered to the authenticated customer (saved snapshot)' })
  async getMyPosProposal(@CurrentUser() user: any) {
    const cid = Number(user?.customerId);
    if (!cid || isNaN(cid)) {
      throw new ForbiddenException('Valid customer context required');
    }
    return this.customerService.getCustomerPosProposalOffer(cid);
  }

  @Get(['proposals/:proposalId/pdf', '/customer/proposals/:proposalId/pdf'])
  @ApiOperation({ summary: 'Download proposal PDF for authenticated customer' })
  async getMyProposalPdf(
    @CurrentUser() user: any,
    @Param('proposalId') proposalId: string,
    @Res() response: any,
  ) {
    const cid = Number(user?.customerId);
    if (!cid || isNaN(cid)) {
      throw new ForbiddenException('Valid customer context required');
    }
    const pdf = await this.customerService.getCustomerProposalPdf(cid, Number(proposalId));
    response.setHeader('Content-Type', 'application/pdf');
    response.setHeader('Content-Disposition', `inline; filename="proposal-${proposalId}.pdf"`);
    response.send(pdf);
  }

  @Get(`${NUMERIC_CUSTOMER_ID}/mobile-permissions`)
  @ApiOperation({ summary: 'Customer role defaults plus individual overrides' })
  async getMobilePermissions(@Param('id') id: string, @CurrentUser() user: any) {
    this.assertCanManageCustomerAccess(user);
    return this.customerMobilePermissionService.getPermissions(Number(id));
  }

  @Put(`${NUMERIC_CUSTOMER_ID}/mobile-permissions`)
  @ApiOperation({ summary: 'Save customer permission overrides (INHERIT, ALLOW, DENY)' })
  async updateMobilePermissions(
    @Param('id') id: string,
    @Body() dto: { overrides?: Array<{ moduleKey: string; override: string }> },
    @CurrentUser() user: any,
  ) {
    this.assertCanManageCustomerAccess(user);
    return this.customerMobilePermissionService.updatePermissions(
      Number(id),
      dto?.overrides || [],
    );
  }

  @Patch(`${NUMERIC_CUSTOMER_ID}/mobile-role`)
  @ApiOperation({ summary: 'Assign a customer role to a customer' })
  async assignMobileRole(
    @Param('id') id: string,
    @Body() dto: { mobileRoleId?: number | null },
    @CurrentUser() user: any,
  ) {
    this.assertCanManageCustomerAccess(user);
    return this.customerMobilePermissionService.assignRole(
      Number(id),
      dto?.mobileRoleId ? Number(dto.mobileRoleId) : null,
    );
  }

  @Delete(`${NUMERIC_CUSTOMER_ID}/mobile-permissions`)
  @ApiOperation({ summary: 'Reset customer overrides to role defaults' })
  async resetMobilePermissions(@Param('id') id: string, @CurrentUser() user: any) {
    this.assertCanManageCustomerAccess(user);
    return this.customerMobilePermissionService.resetPermissions(Number(id));
  }

  @Post(`${NUMERIC_CUSTOMER_ID}/mobile-permissions/restrict-all`)
  @ApiOperation({ summary: 'Deny all customer mobile permissions for one customer' })
  async restrictMobilePermissions(@Param('id') id: string, @CurrentUser() user: any) {
    this.assertCanManageCustomerAccess(user);
    return this.customerMobilePermissionService.restrictAll(Number(id));
  }

  @Get('metrics')
  @ApiOperation({ summary: 'Get Customer KPI summary metrics and monthly growth' })
  @ApiQuery({ name: 'dateFrom', required: false })
  @ApiQuery({ name: 'dateTo', required: false })
  @ApiQuery({ name: 'status', required: false })
  async getMetrics(
    @CurrentUser() user: any,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('status') status?: string,
  ) {
    return this.customerService.getMetrics({ dateFrom, dateTo, status }, user);
  }

  @Post('backfill-won-leads')
  @ApiOperation({ summary: 'Audit and backfill missing Customer records for existing WON leads' })
  async backfillWonLeads(
    @CurrentUser() user: any,
    @Body() body?: { dryRun?: boolean; tenantId?: number },
  ) {
    return this.customerService.backfillWonLeads(user, body);
  }

  @Post('repair-login-provisioning')
  @ApiOperation({ summary: 'Audit (dryRun, default) or repair lead-converted customers whose login password was never provisioned. Never overwrites an existing password.' })
  async repairLoginProvisioning(
    @CurrentUser() user: any,
    @Body() body?: { dryRun?: boolean; tenantId?: number; limit?: number },
  ) {
    return this.customerService.repairLoginProvisioning(user, body);
  }

  @Post('reconcile-pos-proposals')
  @ApiOperation({ summary: 'Audit (dryRun, default) or link Admin POS proposals to customers converted from CLOSED_WON leads' })
  async reconcilePosProposals(
    @CurrentUser() user: any,
    @Body() body?: { dryRun?: boolean },
  ) {
    return this.customerService.reconcilePosProposalLinks(user, body?.dryRun !== false);
  }

  @Get(['resource-consumption', 'usage', 'admin/customers/usage', 'admin/customer/usage'])
  @ApiOperation({ summary: 'Get Customer Resource Consumption analytics, breakdown, and KPI metrics' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'dateFrom', required: false })
  @ApiQuery({ name: 'dateTo', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'sortBy', required: false })
  @ApiQuery({ name: 'sortOrder', required: false })
  async getResourceConsumption(
    @CurrentUser() user: any,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: 'asc' | 'desc',
  ) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException('Only authorized administrators can view resource usage');
    }
    const parsedPage = page === undefined ? 1 : Number(page);
    const parsedLimit = limit === undefined ? 20 : Number(limit);
    if (!Number.isInteger(parsedPage) || parsedPage < 1) {
      throw new BadRequestException('page must be a positive integer');
    }
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      throw new BadRequestException('limit must be an integer between 1 and 100');
    }
    return this.customerService.getResourceConsumption({
      search,
      status,
      dateFrom,
      dateTo,
      page: parsedPage,
      limit: parsedLimit,
      sortBy,
      sortOrder,
    });
  }

  @Get()
  @ApiOperation({ summary: 'Get all customers with advanced filtering, search, sorting and pagination' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'stage', required: false, description: 'Filter by lead stage key or name (e.g. FOLLOW_UP, FINAL_CALL)' })
  @ApiQuery({ name: 'source', required: false })
  @ApiQuery({ name: 'teamId', required: false, description: 'Filter by assigned Team ID' })
  @ApiQuery({ name: 'assignedEmployee', required: false })
  @ApiQuery({ name: 'company', required: false })
  @ApiQuery({ name: 'dateFrom', required: false })
  @ApiQuery({ name: 'dateTo', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'sortBy', required: false })
  @ApiQuery({ name: 'sortOrder', required: false })
  @ApiQuery({ name: 'excludeAdmins', required: false })
  @ApiQuery({ name: 'wonOnly', required: false, description: 'Only customers converted from won leads' })
  async findAll(
    @CurrentUser() user: any,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('stage') stage?: string,
    @Query('isActive') isActive?: string,
    @Query('source') source?: string,
    @Query('teamId') teamId?: string,
    @Query('assignedTeamId') assignedTeamId?: string,
    @Query('assignedEmployee') assignedEmployee?: string,
    @Query('company') company?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: 'asc' | 'desc',
    @Query('excludeAdmins') excludeAdmins?: string,
    @Query('wonOnly') wonOnly?: string,
  ) {
    const activeBool = isActive !== undefined ? isActive === 'true' : undefined;
    return this.customerService.findAll({
      search,
      status,
      stage,
      isActive: activeBool,
      source,
      teamId: teamId || assignedTeamId,
      assignedEmployee,
      company,
      dateFrom,
      dateTo,
      page: page ? parseInt(page, 10) : 1,
      limit: limit ? parseInt(limit, 10) : 20,
      sortBy,
      sortOrder,
      excludeAdmins: excludeAdmins !== 'false',
      wonOnly: wonOnly === 'true',
    }, user);
  }

  @Get(['recycle-bin', '/admin/crm/customers/recycle-bin'])
  @ApiOperation({ summary: 'List soft-deleted customers in the Recycle Bin' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'fromDate', required: false })
  @ApiQuery({ name: 'toDate', required: false })
  async getRecycleBin(
    @CurrentUser() user: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
  ) {
    return this.customerService.getRecycleBin(
      {
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
        search,
        fromDate,
        toDate,
      },
      user,
    );
  }

  @Get([NUMERIC_CUSTOMER_ID, `/admin/crm/customers/${NUMERIC_CUSTOMER_ID}`])
  @ApiOperation({ summary: 'Get single customer details' })
  async findOne(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Query('includeDeleted') includeDeleted?: string,
  ) {
    return this.customerService.findOne(id, user, {
      includeDeleted: includeDeleted === 'true',
    });
  }

  @Get(`${NUMERIC_CUSTOMER_ID}/activities`)
  @ApiOperation({ summary: 'Get customer activities and audit history' })
  async getCustomerActivities(@Param('id') id: string) {
    return this.customerService.getCustomerActivities(id);
  }

  @Get(`${NUMERIC_CUSTOMER_ID}/tasks`)
  @ApiOperation({ summary: 'Get customer tasks' })
  async getCustomerTasks(@Param('id') id: string) {
    return this.customerService.getCustomerTasks(id);
  }

  @Get(`${NUMERIC_CUSTOMER_ID}/visits`)
  @ApiOperation({ summary: 'Get customer visits' })
  async getCustomerVisits(@Param('id') id: string) {
    return this.customerService.getCustomerVisits(id);
  }

  @Get(`${NUMERIC_CUSTOMER_ID}/deals`)
  @ApiOperation({ summary: 'Get customer deals' })
  async getCustomerDeals(@Param('id') id: string) {
    return this.customerService.getCustomerDeals(id);
  }

  @Get(`${NUMERIC_CUSTOMER_ID}/plan`)
  @ApiOperation({ summary: 'Get current plan and customization details for customer' })
  async getCustomerPlan(@Param('id') id: string) {
    return this.customerService.getCustomerPlan(id);
  }

  @Get(`${NUMERIC_CUSTOMER_ID}/plan/history`)
  @ApiOperation({ summary: 'Get customer subscription assignment history' })
  async getCustomerPlanHistory(@Param('id') id: string) {
    return this.customerService.getCustomerPlanHistory(id);
  }

  @Post(`${NUMERIC_CUSTOMER_ID}/customize-plan`)
  @ApiOperation({ summary: 'Customize and assign subscription plan for customer' })
  async customizePlan(@Param('id') id: string, @Body() dto: any) {
    return this.customerService.customizeCustomerPlan(id, dto);
  }

  @Post()
  @ApiOperation({ summary: 'Create new customer' })
  async create(@Body() dto: CreateCustomerDto, @CurrentUser() user: any) {
    return this.customerService.create(dto, user);
  }

  @Patch(NUMERIC_CUSTOMER_ID)
  @ApiOperation({ summary: 'Update customer' })
  async update(@Param('id') id: string, @Body() dto: UpdateCustomerDto) {
    return this.customerService.update(id, dto);
  }

  @Get([`${NUMERIC_CUSTOMER_ID}/assign-team`, `${NUMERIC_CUSTOMER_ID}/team`])
  @ApiOperation({ summary: 'Get assigned team for a customer' })
  async getAssignedTeam(@Param('id') id: string, @CurrentUser() user: any) {
    return this.customerService.getAssignedTeam(id, user);
  }

  @Patch([`${NUMERIC_CUSTOMER_ID}/assign-team`, `${NUMERIC_CUSTOMER_ID}/team`])
  @ApiOperation({ summary: 'Assign or reassign customer to an operating team' })
  async assignTeam(
    @Param('id') id: string,
    @Body() dto: AssignCustomerTeamDto,
    @CurrentUser() user: CustomerTeamAssignmentActor,
  ) {
    const targetTeamId = dto.teamId !== undefined ? dto.teamId : dto.assignedTeamId;
    return this.customerService.assignTeam(id, targetTeamId, user, dto.reassignPendingTasks);
  }

  @Post('bulk-delete')
  @ApiOperation({ summary: 'Permanently hard-delete customers (Super Admin only)' })
  async bulkRemove(
    @Body() body: { ids?: Array<number | string>; reason?: string; confirm?: boolean; confirmation?: string },
    @CurrentUser() user: any,
  ) {
    return this.customerService.bulkDeleteCustomersPermanently(body?.ids || [], user, body?.reason, {
      confirm: body?.confirm,
      confirmation: body?.confirmation,
    });
  }

  @Get(`${NUMERIC_CUSTOMER_ID}/data-audit`)
  @ApiOperation({ summary: 'Read-only database-wide dependency audit and hard-delete preview for a customer' })
  async dataAudit(@Param('id') id: string, @CurrentUser() user: any) {
    return this.dataAuditService.auditCustomer(id, user);
  }

  @Get(`${NUMERIC_CUSTOMER_ID}/deletion-impact`)
  @ApiOperation({ summary: 'Preview CRM leads that will be deleted together with this customer' })
  async deletionImpact(@Param('id') id: string, @CurrentUser() user: any) {
    return this.customerService.getDeletionImpact(id, user);
  }

  @Delete(NUMERIC_CUSTOMER_ID)
  @ApiOperation({ summary: 'Permanently hard-delete customer and its explicitly linked CRM lead (Super Admin only)' })
  async remove(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Body() body?: { reason?: string; confirm?: boolean; confirmation?: string },
  ) {
    return this.customerService.deleteCustomerPermanently(id, user, body?.reason, {
      confirm: body?.confirm,
      confirmation: body?.confirmation,
    });
  }

  @Post([`${NUMERIC_CUSTOMER_ID}/restore`, `/admin/crm/customers/${NUMERIC_CUSTOMER_ID}/restore`])
  @ApiOperation({ summary: 'Restore a soft-deleted customer from the Recycle Bin' })
  async restoreCustomer(
    @Param('id') id: string,
    @CurrentUser() user: any,
  ) {
    return this.customerService.restoreCustomer(id, user);
  }

  @Delete([`${NUMERIC_CUSTOMER_ID}/permanent`, `/admin/crm/customers/${NUMERIC_CUSTOMER_ID}/permanent`])
  @ApiOperation({ summary: 'Permanently hard-delete a customer while preserving financial and audit retention records' })
  async permanentDeleteCustomer(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Body() body?: { reason?: string; confirm?: boolean; confirmation?: string },
  ) {
    return this.customerService.permanentDeleteCustomer(id, user, body?.reason, {
      requireSoftDeleted: true,
      confirm: body?.confirm,
      confirmation: body?.confirmation,
    });
  }

  @Post(['recycle-bin/bulk-permanent-delete', '/admin/crm/customers/recycle-bin/bulk-permanent-delete'])
  @ApiOperation({ summary: 'Permanently hard-delete multiple soft-deleted customers from the Recycle Bin' })
  async bulkPermanentDeleteCustomers(
    @Body() body: { ids?: Array<number | string>; reason?: string; confirm?: boolean; confirmation?: string },
    @CurrentUser() user: any,
  ) {
    return this.customerService.bulkPermanentDeleteCustomers(body?.ids || [], user, body?.reason, {
      confirm: body?.confirm,
      confirmation: body?.confirmation,
    });
  }

  @Get([`${NUMERIC_CUSTOMER_ID}/reset-summary`, `admin/customers/${NUMERIC_CUSTOMER_ID}/reset-summary`])
  @ApiOperation({ summary: 'Get summary of customer data that would be affected by reset' })
  async getResetSummary(
    @Param('id') id: string,
    @CurrentUser() user: any,
  ) {
    return this.customerService.getResetSummary(id, user);
  }

  @Post([`${NUMERIC_CUSTOMER_ID}/reset-data`, `admin/customers/${NUMERIC_CUSTOMER_ID}/reset-data`])
  @ApiOperation({ summary: 'Reset all customer transactional data while preserving customer account & master records' })
  async resetCustomerData(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Body() dto: ResetCustomerDataDto,
  ) {
    return this.customerService.resetCustomerData(id, user, dto);
  }

  @Delete([`${NUMERIC_CUSTOMER_ID}/data`, `admin/customers/${NUMERIC_CUSTOMER_ID}/data`])
  @ApiOperation({ summary: 'Reset all customer transactional data (DELETE alias)' })
  async deleteCustomerData(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Body() dto: ResetCustomerDataDto,
  ) {
    return this.customerService.resetCustomerData(id, user, dto);
  }

  @Get([`${NUMERIC_CUSTOMER_ID}/ai-credits`, `admin/customers/${NUMERIC_CUSTOMER_ID}/ai-credits`])
  @ApiOperation({ summary: 'Get customer AI credits wallet and ledger (Admin)' })
  async getAiCredits(
    @Param('id') id: string,
    @CurrentUser() user: any,
  ) {
    if (!isUserAdminOrStaff(user) && !isUserSuperAdmin(user)) {
      throw new ForbiddenException('Only authorized Admin or Super Admin can view customer AI credits');
    }
    const data = await this.aiCreditService.getCustomerWalletAdmin(parseInt(id, 10));
    return { statusCode: 200, success: true, data };
  }

  @Post([`${NUMERIC_CUSTOMER_ID}/ai-credits/add`, `admin/customers/${NUMERIC_CUSTOMER_ID}/ai-credits/add`])
  @ApiOperation({ summary: 'Add AI credits to customer wallet (Admin)' })
  async addAiCredits(
    @Param('id') id: string,
    @Body() dto: AdminAdjustCreditsDto,
    @CurrentUser() user: any,
  ) {
    if (!isUserAdminOrStaff(user) && !isUserSuperAdmin(user)) {
      throw new ForbiddenException('Only authorized Admin or Super Admin can add AI credits');
    }
    const data = await this.aiCreditService.addCreditsAdmin(parseInt(id, 10), dto, user);
    return { statusCode: 200, success: true, message: data.message, data };
  }

  @Post([`${NUMERIC_CUSTOMER_ID}/ai-credits/reduce`, `admin/customers/${NUMERIC_CUSTOMER_ID}/ai-credits/reduce`])
  @ApiOperation({ summary: 'Reduce AI credits from customer wallet (Admin)' })
  async reduceAiCredits(
    @Param('id') id: string,
    @Body() dto: AdminAdjustCreditsDto,
    @CurrentUser() user: any,
  ) {
    if (!isUserAdminOrStaff(user) && !isUserSuperAdmin(user)) {
      throw new ForbiddenException('Only authorized Admin or Super Admin can reduce AI credits');
    }
    const data = await this.aiCreditService.reduceCreditsAdmin(parseInt(id, 10), dto, user);
    return { statusCode: 200, success: true, message: data.message, data };
  }

  @Get([`${NUMERIC_CUSTOMER_ID}/account-status`, `admin/customers/${NUMERIC_CUSTOMER_ID}/account-status`])
  @ApiOperation({ summary: 'Get safe customer authentication account status (Admin)' })
  async getAccountStatus(
    @Param('id') id: string,
    @CurrentUser() user: any,
  ) {
    return this.customerService.getCustomerAccountStatus(id, user);
  }

  @Post([`${NUMERIC_CUSTOMER_ID}/set-password`, `admin/customers/${NUMERIC_CUSTOMER_ID}/set-password`])
  @Patch([`${NUMERIC_CUSTOMER_ID}/set-password`, `admin/customers/${NUMERIC_CUSTOMER_ID}/set-password`])
  @ApiOperation({ summary: 'Admin sets password or creates login access for a customer without OTP' })
  async setPassword(
    @Param('id') id: string,
    @Body() dto: AdminSetCustomerPasswordDto,
    @CurrentUser() user: any,
  ) {
    return this.customerService.setOrResetCustomerPassword({
      id,
      actor: user,
      dto,
      actionType: 'SET',
    });
  }

  @Post([`${NUMERIC_CUSTOMER_ID}/reset-password`, `admin/customers/${NUMERIC_CUSTOMER_ID}/reset-password`])
  @Patch([`${NUMERIC_CUSTOMER_ID}/reset-password`, `admin/customers/${NUMERIC_CUSTOMER_ID}/reset-password`])
  @ApiOperation({ summary: 'Admin resets existing customer password without OTP' })
  async resetPassword(
    @Param('id') id: string,
    @Body() dto: AdminSetCustomerPasswordDto,
    @CurrentUser() user: any,
  ) {
    return this.customerService.setOrResetCustomerPassword({
      id,
      actor: user,
      dto,
      actionType: 'RESET',
    });
  }

  @Post([`${NUMERIC_CUSTOMER_ID}/initialize-temp-password`, `admin/customers/${NUMERIC_CUSTOMER_ID}/initialize-temp-password`])
  @ApiOperation({ summary: 'Admin initializes configured temporary default password for a customer without an active password' })
  async initializeTempPassword(
    @Param('id') id: string,
    @CurrentUser() user: any,
  ) {
    return this.customerService.initializeCustomerTempPassword(id, user);
  }

  @Get([`${NUMERIC_CUSTOMER_ID}/login-conflict`, `admin/customers/${NUMERIC_CUSTOMER_ID}/login-conflict`])
  @ApiOperation({ summary: 'Inspect conflicting login accounts sharing email or mobile with this customer' })
  async inspectLoginConflict(
    @Param('id') id: string,
    @CurrentUser() user: any,
  ) {
    return this.customerService.inspectCustomerLoginConflict(id, user);
  }

  @Post([`${NUMERIC_CUSTOMER_ID}/resolve-login-conflict`, `admin/customers/${NUMERIC_CUSTOMER_ID}/resolve-login-conflict`])
  @ApiOperation({ summary: 'Verify and safely link an existing login account to this customer with audit logging' })
  async resolveLoginConflict(
    @Param('id') id: string,
    @Body() body: { targetUserId: number; confirm?: boolean; reason?: string },
    @CurrentUser() user: any,
  ) {
    return this.customerService.resolveCustomerLoginConflict(id, user, body);
  }

  @Post([`${NUMERIC_CUSTOMER_ID}/retry-login-provisioning`, `admin/customers/${NUMERIC_CUSTOMER_ID}/retry-login-provisioning`])
  @ApiOperation({ summary: 'Retry login (default password) provisioning for a lead-converted customer whose provisioning FAILED/PENDING' })
  async retryLoginProvisioning(
    @Param('id') id: string,
    @CurrentUser() user: any,
  ) {
    return this.customerService.retryLoginProvisioning(id, user);
  }
}
