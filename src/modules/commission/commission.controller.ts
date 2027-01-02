import { CommissionRulesService } from './commission-rules.service';
import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  ParseIntPipe,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { CommissionService } from './commission.service';
import { CommissionWalletService } from './commission-wallet.service';
import {
  CommissionFilterDto,
  UpdateCommissionStatusDto,
  UpsertEmployeeCommissionConfigDto,
  UpdateDesignationCommissionDto,
} from './dto/commission.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';

@ApiTags('Commissions')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CustomerGuard, PermissionsGuard)
@Controller('commissions')
export class CommissionController {
  constructor(
    private readonly commissionService: CommissionService,
    private readonly walletService: CommissionWalletService,
    private readonly rulesService: CommissionRulesService,
  ) {}

  @Get('configs/roles')
  @RequirePermissions({ module: 'COMMISSION', action: 'VIEW' })
  roles(
    @CurrentCustomer() tenant: string,
    @Query('department') department?: string,
    @Query('departmentId') departmentId?: string,
  ) {
    return this.rulesService.roles(Number(tenant), undefined, { department, departmentId });
  }

  @Get('configs/rules')
  @RequirePermissions({ module: 'COMMISSION', action: 'VIEW' })
  configurations(@CurrentCustomer() tenant: string) { return this.rulesService.list(Number(tenant)); }

  @Post('configs/rules')
  @RequirePermissions({ module: 'COMMISSION', action: 'MANAGE' })
  createConfiguration(@CurrentCustomer() tenant: string, @CurrentUser() user: any, @Body() body: any) { return this.rulesService.save(Number(tenant), Number(user.id), body); }

  @Patch('configs/rules/:id')
  @RequirePermissions({ module: 'COMMISSION', action: 'MANAGE' })
  updateConfiguration(@CurrentCustomer() tenant: string, @CurrentUser() user: any, @Param('id', ParseIntPipe) id: number, @Body() body: any) { return this.rulesService.save(Number(tenant), Number(user.id), body, id); }

  @Delete('configs/rules/:id')
  @RequirePermissions({ module: 'COMMISSION', action: 'MANAGE' })
  @ApiOperation({ summary: 'Delete a role-based commission configuration' })
  deleteConfiguration(@CurrentCustomer() tenant: string, @Param('id', ParseIntPipe) id: number) {
    return this.rulesService.remove(Number(tenant), [id]);
  }

  @Post('configs/rules/bulk-delete')
  @RequirePermissions({ module: 'COMMISSION', action: 'MANAGE' })
  @ApiOperation({ summary: 'Bulk delete role-based commission configurations' })
  bulkDeleteConfigurations(@CurrentCustomer() tenant: string, @Body() body: { ids?: number[] }) {
    return this.rulesService.remove(Number(tenant), Array.isArray(body?.ids) ? body.ids : []);
  }

  @Post('configs/preview')
  @RequirePermissions({ module: 'COMMISSION', action: 'VIEW' })
  preview(@CurrentCustomer() tenant: string, @Body() body: any) {
    return this.rulesService.preview(Number(tenant), body);
  }

  @Get('admin/wallet/dashboard')
  @RequirePermissions({ module: 'COMMISSION', action: 'VIEW' })
  adminWallet(@CurrentCustomer() customerId: string) {
    return this.walletService.adminDashboard(Number(customerId));
  }

  @Get('admin/wallet/employees')
  @RequirePermissions({ module: 'COMMISSION', action: 'VIEW' })
  adminWalletEmployees(@CurrentCustomer() customerId: string) {
    return this.walletService.adminEmployees(Number(customerId));
  }

  @Get('admin/wallet/employees/:employeeId/transactions')
  @RequirePermissions({ module: 'COMMISSION', action: 'VIEW' })
  adminEmployeeWalletTransactions(
    @CurrentCustomer() customerId: string,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Query() query: any,
  ) {
    return this.walletService.adminEmployeeTransactions(Number(customerId), employeeId, query);
  }

  @Get('admin/wallet/withdrawals')
  @RequirePermissions({ module: 'COMMISSION', action: 'VIEW' })
  adminWalletWithdrawals(@CurrentCustomer() customerId: string) {
    return this.walletService.adminWithdrawals(Number(customerId));
  }

  @Get('admin/wallet/rules')
  @RequirePermissions({ module: 'COMMISSION', action: 'VIEW' })
  adminWalletRules(@CurrentCustomer() customerId: string) {
    return this.walletService.adminRules(Number(customerId));
  }

  @Post('admin/wallet/rules')
  @RequirePermissions({ module: 'COMMISSION', action: 'MANAGE' })
  saveWalletRule(@CurrentCustomer() customerId: string, @Body() body: any) {
    return this.walletService.saveSlab(Number(customerId), body);
  }

  @Patch('admin/wallet/withdrawals/:id/:action')
  @RequirePermissions({ module: 'COMMISSION', action: 'MANAGE' })
  decideWithdrawal(
    @CurrentCustomer() customerId: string,
    @Param('id', ParseIntPipe) id: number,
    @Param('action') action: string,
    @CurrentUser() user: any,
    @Body() confirmation: { paymentReference?: string; processingConfirmed?: boolean },
  ) {
    return this.walletService.setWithdrawalStatus(Number(customerId), id, action, Number(user?.id) || undefined, confirmation);
  }

  /**
   * Admin: List all commissions with filters, pagination, and KPI summaries
   */
  @Get('admin')
  @RequirePermissions({ module: 'COMMISSION', action: 'VIEW' })
  @ApiOperation({ summary: 'Admin list all commissions with summary metrics' })
  async getAdminCommissions(
    @CurrentCustomer() customerId: string,
    @Query() query: CommissionFilterDto,
  ) {
    return this.commissionService.getAdminCommissions(Number(customerId), query);
  }

  /**
   * Admin: Get full details for a single commission transaction
   */
  @Get('admin/:id')
  @RequirePermissions({ module: 'COMMISSION', action: 'VIEW' })
  @ApiOperation({ summary: 'Admin: Get full details for a commission transaction' })
  async getAdminCommissionById(
    @CurrentCustomer() customerId: string,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.commissionService.getAdminCommissionById(Number(customerId), id);
  }

  /**
   * Admin: Update commission status (e.g. Mark as PAID, APPROVE, CANCEL)
   */
  @Patch(':id/status')
  @RequirePermissions({ module: 'COMMISSION', action: 'MANAGE' })
  @ApiOperation({ summary: 'Update commission status (e.g. Mark as PAID)' })
  async updateStatus(
    @CurrentCustomer() customerId: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateCommissionStatusDto,
    @CurrentUser() user: any,
  ) {
    return this.commissionService.updateCommissionStatus(
      Number(customerId),
      id,
      dto,
      user,
    );
  }

  /**
   * Admin: Delete an eligible commission record (PENDING / APPROVED / CANCELLED).
   * Paid commission records are protected and cannot be silently deleted.
   */
  @Delete(':id')
  @RequirePermissions({ module: 'COMMISSION', action: 'MANAGE' })
  @ApiOperation({ summary: 'Delete an eligible commission record' })
  async deleteCommission(
    @CurrentCustomer() customerId: string,
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
    @Body() body?: { reason?: string },
    @Query('reason') queryReason?: string,
  ) {
    return this.commissionService.deleteCommission(
      Number(customerId),
      id,
      user,
      body?.reason || queryReason,
    );
  }

  /**
   * Admin: Get all designations with commission settings
   */
  @Get('configs/designations')
  @RequirePermissions({ module: 'COMMISSION', action: 'VIEW' })
  @ApiOperation({ summary: 'Get designation commission configuration' })
  async getDesignationConfigs(@CurrentCustomer() customerId: string) {
    return this.commissionService.getDesignationCommissionConfigs(Number(customerId));
  }

  /**
   * Admin: Update designation commission rate and eligibility
   */
  @Patch('configs/designations/:id')
  @RequirePermissions({ module: 'COMMISSION', action: 'MANAGE' })
  @ApiOperation({ summary: 'Update designation commission rate and eligibility' })
  async updateDesignationConfig(
    @CurrentCustomer() customerId: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateDesignationCommissionDto,
  ) {
    return this.commissionService.updateDesignationCommission(
      Number(customerId),
      id,
      dto,
    );
  }

  /**
   * Admin: Get employee-specific commission overrides
   */
  @Get('configs/employees')
  @RequirePermissions({ module: 'COMMISSION', action: 'VIEW' })
  @ApiOperation({ summary: 'Get employee commission configuration overrides' })
  async getEmployeeConfigs(@CurrentCustomer() customerId: string) {
    return this.commissionService.getEmployeeCommissionConfigs(Number(customerId));
  }

  /**
   * Admin: Upsert employee-specific commission configuration override
   */
  @Post('configs/employees')
  @RequirePermissions({ module: 'COMMISSION', action: 'MANAGE' })
  @ApiOperation({ summary: 'Upsert employee commission configuration override' })
  async upsertEmployeeConfig(
    @CurrentCustomer() customerId: string,
    @Body() dto: UpsertEmployeeCommissionConfigDto,
  ) {
    return this.commissionService.upsertEmployeeCommissionConfig(
      Number(customerId),
      dto,
    );
  }

  /**
   * Employee Mobile Self-Service: Get authenticated employee's commission records & dashboard
   */
  @Get('me')
  @ApiOperation({ summary: 'Get authenticated employee commission dashboard & records' })
  async getMyCommissions(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Query() query: CommissionFilterDto,
  ) {
    return this.commissionService.getEmployeeCommissions(
      Number(customerId),
      Number(user.id),
      query,
    );
  }
}
