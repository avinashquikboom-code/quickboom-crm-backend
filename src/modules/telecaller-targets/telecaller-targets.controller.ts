import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Request,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { TelecallerTargetsService } from './telecaller-targets.service';
import { RewardWalletService } from './reward-wallet.service';
import {
  AdjustTelecallerRewardDto,
  ApproveWithdrawalDto,
  AssignTelecallerTargetDto,
  CreateWithdrawalRequestDto,
  MarkWithdrawalPaidDto,
  RecordCallEventDto,
  RejectWithdrawalDto,
  ReverseTelecallerRewardDto,
  UpdateTelecallerTargetDto,
  UpsertRewardSlabsDto,
  UpsertTelecallerTargetPolicyDto,
  BulkRewardPolicyDto,
} from './dto/telecaller-targets.dto';

@ApiTags('Telecaller Targets & Performance')
@ApiBearerAuth('JWT-auth')
@Controller('telecaller-targets')
@UseGuards(JwtAuthGuard, RolesGuard)
export class TelecallerTargetsController {
  constructor(
    private readonly service: TelecallerTargetsService,
    private readonly walletService: RewardWalletService,
  ) {}

  @Get('metrics')
  getMetricCatalog() {
    return { success: true, data: this.service.getMetricCatalog() };
  }

  @Get('policy')
  getPolicy(@Request() req: any, @Query('customerId') customerId?: string) {
    return this.service.getPolicy(req.user, customerId);
  }

  @Get('reward-policies')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  listRewardPolicies(@Request() req: any, @Query('customerId') customerId?: string) {
    return this.service.listRewardPolicies(req.user, customerId);
  }

  @Put('reward-policies')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  saveRewardPolicy(@Request() req: any, @Query('customerId') customerId: string | undefined, @Body() dto: UpsertTelecallerTargetPolicyDto) {
    return this.service.upsertScopedPolicy(req.user, customerId, dto);
  }

  @Post('reward-policies/bulk')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  saveBulkRewardPolicy(@Request() req: any, @Query('customerId') customerId: string | undefined, @Body() dto: BulkRewardPolicyDto) {
    return this.service.upsertBulkRewardPolicy(req.user, customerId, dto);
  }

  @Put('policy')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  upsertPolicy(
    @Request() req: any,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: UpsertTelecallerTargetPolicyDto,
  ) {
    return this.service.upsertPolicy(req.user, customerId, dto);
  }

  @Post('policy')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  upsertPolicyPost(
    @Request() req: any,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: UpsertTelecallerTargetPolicyDto,
  ) {
    return this.service.upsertPolicy(req.user, customerId, dto);
  }

  @Post('assignments')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  assignTargets(
    @Request() req: any,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: AssignTelecallerTargetDto,
  ) {
    return this.service.assignTargets(req.user, customerId, dto);
  }

  @Get('assignments')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  listTargets(
    @Request() req: any,
    @Query('customerId') customerId?: string,
    @Query('employeeId') employeeId?: string,
    @Query('departmentId') departmentId?: string,
    @Query('periodType') periodType?: string,
    @Query('activeOnly') activeOnly?: string,
  ) {
    return this.service.listTargets(req.user, customerId, {
      employeeId: employeeId ? Number(employeeId) : undefined,
      departmentId: departmentId ? Number(departmentId) : undefined,
      periodType,
      activeOnly: activeOnly === undefined ? true : activeOnly === 'true',
    });
  }

  @Patch('assignments/:id')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  updateTarget(
    @Request() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: UpdateTelecallerTargetDto,
  ) {
    return this.service.updateTarget(req.user, customerId, id, dto);
  }

  @Delete('assignments/:id')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  deleteTarget(
    @Request() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('customerId') customerId?: string,
  ) {
    return this.service.deleteTarget(req.user, customerId, id);
  }

  @Get('history')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  getTargetHistory(
    @Request() req: any,
    @Query('customerId') customerId?: string,
    @Query('assignmentId') assignmentId?: string,
  ) {
    return this.service.getTargetHistory(
      req.user,
      customerId,
      assignmentId ? Number(assignmentId) : undefined,
    );
  }

  @Get('my/today')
  getMyTodayTargets(@Request() req: any, @Query('customerId') customerId?: string) {
    return this.service.getMyTodayTargets(req.user, customerId);
  }

  @Get('my/daily-rewards')
  getMyDailyRewards(@Request() req: any, @Query('customerId') customerId?: string) {
    return this.service.getMyDailyRewards(req.user, customerId);
  }

  @Get('rewards/slabs')
  getRewardSlabs(@Request() req: any, @Query('customerId') customerId?: string, @Query('employeeId') employeeId?: string, @Query('departmentId') departmentId?: string) {
    const employee = employeeId ? Number(employeeId) : undefined;
    return this.service.getRewardSlabs(req.user, customerId, employee, departmentId ? Number(departmentId) : undefined);
  }

  @Put('rewards/slabs')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  upsertRewardSlabs(
    @Request() req: any,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: UpsertRewardSlabsDto,
  ) {
    if (dto.employeeId && dto.departmentId) throw new BadRequestException('A slab policy can target an employee or department, not both.');
    return this.service.upsertRewardSlabs(req.user, customerId, dto);
  }

  @Post('rewards/slabs')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  upsertRewardSlabsPost(
    @Request() req: any,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: UpsertRewardSlabsDto,
  ) {
    return this.service.upsertRewardSlabs(req.user, customerId, dto);
  }

  @Get('rewards/history')
  getRewardHistory(
    @Request() req: any,
    @Query('customerId') customerId?: string,
    @Query('employeeId') employeeId?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
  ) {
    return this.service.getRewardHistory(req.user, customerId, {
      employeeId: employeeId ? Number(employeeId) : undefined,
      fromDate,
      toDate,
    });
  }

  @Post('rewards/adjust')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  adjustReward(
    @Request() req: any,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: AdjustTelecallerRewardDto,
  ) {
    return this.service.adjustReward(req.user, customerId, dto);
  }

  @Post('rewards/:id/reverse')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  reverseReward(
    @Request() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: ReverseTelecallerRewardDto,
  ) {
    return this.service.reverseReward(req.user, customerId, id, dto);
  }

  @Get('my/analysis')
  getMyAnalysis(
    @Request() req: any,
    @Query('customerId') customerId?: string,
    @Query('range') range?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
  ) {
    return this.service.getEmployeeAnalysis(req.user, customerId, {
      range,
      fromDate,
      toDate,
    });
  }

  @Post('events/call')
  recordCallEvent(
    @Request() req: any,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: RecordCallEventDto,
  ) {
    return this.service.recordCallEvent(req.user, customerId, dto);
  }

  @Get('dashboard')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  getAdminDashboard(
    @Request() req: any,
    @Query('customerId') customerId?: string,
    @Query('employeeId') employeeId?: string,
    @Query('departmentId') departmentId?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('achievementStatus') achievementStatus?: string,
  ) {
    return this.service.getAdminDashboard(req.user, customerId, {
      employeeId: employeeId ? Number(employeeId) : undefined,
      departmentId: departmentId ? Number(departmentId) : undefined,
      fromDate,
      toDate,
      achievementStatus,
    });
  }

  @Get('dashboard/employee/:employeeId')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  getEmployeeDetail(
    @Request() req: any,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Query('customerId') customerId?: string,
    @Query('range') range?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
  ) {
    return this.service.getEmployeeAnalysis(req.user, customerId, {
      employeeId,
      range,
      fromDate,
      toDate,
    });
  }

  @Get('dashboard/export')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  async exportAdminDashboard(
    @Request() req: any,
    @Res() res: Response,
    @Query('customerId') customerId?: string,
    @Query('format') format?: string,
    @Query('employeeId') employeeId?: string,
    @Query('departmentId') departmentId?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('achievementStatus') achievementStatus?: string,
  ) {
    const out = await this.service.exportAdminDashboard(req.user, customerId, {
      format,
      employeeId: employeeId ? Number(employeeId) : undefined,
      departmentId: departmentId ? Number(departmentId) : undefined,
      fromDate,
      toDate,
      achievementStatus,
    });
    res.setHeader('Content-Type', out.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    return res.send(out.buffer);
  }

  @Get('reports/history')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  getReportDeliveryHistory(
    @Request() req: any,
    @Query('customerId') customerId?: string,
    @Query('businessDate') businessDate?: string,
    @Query('employeeId') employeeId?: string,
    @Query('classification') classification?: string,
  ) {
    return this.service.getReportDeliveryHistory(req.user, customerId, {
      businessDate,
      employeeId: employeeId ? Number(employeeId) : undefined,
      classification,
    });
  }

  @Post('reports/run-scheduled')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  runScheduledReports(
    @Request() req: any,
    @Query('customerId') customerId?: string,
    @Body() body?: { businessDate?: string },
  ) {
    return this.service.triggerScheduledReportsManually(req.user, customerId, body?.businessDate);
  }

  @Get('reports/:id/pdf')
  async downloadReportPdf(@Param('id', ParseIntPipe) id: number, @Request() req: any, @Res() res: Response) {
    await this.service.assertReportAccess(req.user, id);
    const { buffer, filename } = await this.service.generateReportPdfBuffer(id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(buffer);
  }

  @Post('reports/:id/retry')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  async retryReportDelivery(
    @Param('id', ParseIntPipe) id: number,
    @Request() req: any,
    @Body() body?: { channels?: Array<'EMAIL' | 'WHATSAPP' | 'PUSH'> },
  ) {
    await this.service.assertReportAccess(req.user, id);
    return this.service.dispatchReportDeliveries(id, body?.channels);
  }

  // ── Employee Reward Wallet & Withdrawal Endpoints ───────────────────────────

  @Get('my/wallet')
  getMyWallet(@Request() req: any, @Query('customerId') customerId?: string) {
    return this.walletService.getMyWallet(req.user, customerId);
  }

  @Get('my/reward-history')
  getMyRewardHistory(
    @Request() req: any,
    @Query('customerId') customerId?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.walletService.getMyRewardHistory(req.user, customerId, {
      fromDate,
      toDate,
      status,
      page: page ? Number(page) : 1,
      limit: limit ? Number(limit) : 20,
    });
  }

  @Post('my/withdrawals')
  requestWithdrawal(
    @Request() req: any,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: CreateWithdrawalRequestDto,
  ) {
    return this.walletService.requestWithdrawal(req.user, customerId, dto);
  }

  @Get('my/withdrawals')
  getMyWithdrawals(
    @Request() req: any,
    @Query('customerId') customerId?: string,
    @Query('status') status?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
  ) {
    return this.walletService.getMyWithdrawals(req.user, customerId, { status, fromDate, toDate });
  }

  @Get('my/withdrawals/:id')
  getMyWithdrawalDetail(
    @Request() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('customerId') customerId?: string,
  ) {
    return this.walletService.getMyWithdrawalDetail(req.user, customerId, id);
  }

  @Post('my/withdrawals/:id/cancel')
  cancelMyWithdrawal(
    @Request() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('customerId') customerId?: string,
  ) {
    return this.walletService.cancelMyWithdrawal(req.user, customerId, id);
  }

  // ── Admin Withdrawal Management Endpoints ───────────────────────────────────

  @Get('withdrawals')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  listAdminWithdrawals(
    @Request() req: any,
    @Query('customerId') customerId?: string,
    @Query('status') status?: string,
    @Query('employeeId') employeeId?: string,
    @Query('departmentId') departmentId?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('search') search?: string,
  ) {
    return this.walletService.listAdminWithdrawals(req.user, customerId, {
      status,
      employeeId: employeeId ? Number(employeeId) : undefined,
      departmentId: departmentId ? Number(departmentId) : undefined,
      fromDate,
      toDate,
      search,
    });
  }

  @Post('withdrawals/:id/approve')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  approveWithdrawal(
    @Request() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: ApproveWithdrawalDto,
  ) {
    return this.walletService.approveWithdrawal(req.user, customerId, id, dto);
  }

  @Post('withdrawals/:id/process')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  processWithdrawal(
    @Request() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: ApproveWithdrawalDto,
  ) {
    return this.walletService.processWithdrawal(req.user, customerId, id, dto);
  }

  @Post('withdrawals/:id/reject')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  rejectWithdrawal(
    @Request() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: RejectWithdrawalDto,
  ) {
    return this.walletService.rejectWithdrawal(req.user, customerId, id, dto);
  }

  @Post('withdrawals/:id/mark-paid')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  markWithdrawalPaid(
    @Request() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Query('customerId') customerId: string | undefined,
    @Body() dto: MarkWithdrawalPaidDto,
  ) {
    return this.walletService.markWithdrawalPaid(req.user, customerId, id, dto);
  }

  @Get('wallets/summary')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  listEmployeeWalletsSummary(
    @Request() req: any,
    @Query('customerId') customerId?: string,
    @Query('businessDate') businessDate?: string,
  ) {
    return this.walletService.listEmployeeWalletsSummary(req.user, customerId, businessDate);
  }

  @Get('notifications/history')
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  getRewardNotificationHistory(
    @Request() req: any,
    @Query('customerId') customerId?: string,
  ) {
    return this.walletService.getRewardNotificationHistory(req.user, customerId);
  }
}
