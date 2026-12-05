import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isUserAdmin } from '../../common/utils/role.util';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { NotificationService } from '../notification/notification.service';
import { PayrollService } from '../payroll/payroll.service';
import { S3Service } from '../s3/s3.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { buildMonthlyAttendanceReport } from './attendance-report.calculator';
import { commissionInPeriod, presentCommission, summarizeCommissions } from './commission-report.calculator';
import { renderCommissionReportPdf } from './commission-report.pdf';
import { isUnpaidLeave, leaveBalanceLine, overlapLeaveDays } from './leave-report.calculator';
import { renderReportPdf } from './report-pdf';
import { calculateEmployeeSalaryReport } from './salary-report.calculator';
import { COLORS, inr, num, ReportPdf } from './report-pdf-kit';
import { SalaryTargetService } from '../payroll/salary-target.service';
import { renderSalaryReportPdf } from './salary-report.pdf';

type ReportType = 'ATTENDANCE' | 'LEAVE_BALANCE' | 'SALARY_SUMMARY' | 'COMMISSION';
/** Missed automatic runs are recovered only within this window after the due time, so a late deploy never mass-sends old months. */
const AUTO_RUN_CATCH_UP_DAYS = 7;
const FINAL_PAYROLL_STATUSES = ['APPROVED', 'GENERATED', 'PAID'] as const;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

@Injectable()
export class HrmReportsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(HrmReportsService.name);
  private timer: NodeJS.Timeout | null = null;
  private working = false;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly whatsappService?: WhatsappService,
    @Optional() private readonly s3Service?: S3Service,
    @Optional() private readonly payrollService?: PayrollService,
    @Optional() private readonly notificationService?: NotificationService,
    @Optional() private readonly salaryTargetService?: SalaryTargetService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      this.tick().catch((error) => this.logger.warn(`HRM report tick failed: ${error?.message}`));
    }, 60_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async customerId(value?: number | string) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
    const customer = await this.prisma.customer.findFirst({ select: { id: true }, orderBy: { id: 'asc' } });
    return customer?.id || 1;
  }

  private istParts(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const read = (type: string) => Number(parts.find((part) => part.type === type)?.value || 0);
    return { year: read('year'), month: read('month'), day: read('day'), hour: read('hour'), minute: read('minute') };
  }

  /** True once the IST calendar has moved past the given month. */
  private monthEnded(year: number, month: number) {
    const now = this.istParts();
    return now.year > year || (now.year === year && now.month > month);
  }

  /** UTC instant of `deliveryTime` (IST) on the 1st of the month after year/month. */
  private autoRunDueAt(year: number, month: number, deliveryTime: string) {
    const [hour, minute] = String(deliveryTime || '00:00').split(':').map((part) => Number(part) || 0);
    const nextYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    // IST is UTC+05:30 with no DST.
    return new Date(Date.UTC(nextYear, nextMonth - 1, 1, hour, minute) - 330 * 60_000);
  }

  async getSettings(customerValue?: number | string) {
    const customerId = await this.customerId(customerValue);
    return this.prisma.hrmReportSetting.upsert({
      where: { customerId },
      update: {},
      create: { customerId, updatedAt: new Date() },
    });
  }

  async updateSettings(customerValue: number | string | undefined, body: Record<string, unknown>) {
    const customerId = await this.customerId(customerValue);
    const data = {
      attendanceEnabled: body.attendanceEnabled !== false,
      leaveEnabled: body.leaveEnabled !== false,
      salaryEnabled: body.salaryEnabled !== false,
      commissionEnabled: body.commissionEnabled !== false,
      emailEnabled: body.emailEnabled !== false,
      whatsappEnabled: body.whatsappEnabled !== false,
      deliveryTime: String(body.deliveryTime || '18:30'),
      graceHours: Math.max(0, Number(body.graceHours ?? 2)),
      maxAttempts: Math.min(5, Math.max(1, Number(body.maxAttempts ?? 5))),
      updatedAt: new Date(),
    };
    return this.prisma.hrmReportSetting.upsert({ where: { customerId }, update: data, create: { customerId, ...data } });
  }

  async dashboard(customerValue: number | string | undefined, query: Record<string, string | undefined>) {
    const customerId = await this.customerId(customerValue);
    const year = Number(query.year) || this.istParts().year;
    const month = Number(query.month) || this.istParts().month;
    const [employees, reports, deliveries, cycle, commission] = await Promise.all([
      this.prisma.employee.count({ where: { customerId, status: 'ACTIVE' } }),
      this.prisma.hrmEmployeeMonthlyReport.findMany({ where: this.reportWhere(customerId, year, month, query) }),
      this.prisma.hrmNotificationDelivery.findMany({ where: { customerId, createdAt: { gte: new Date(year, month - 1, 1), lt: new Date(year, month, 1) } } }),
      this.openCycle(customerId, year, month),
      this.commissionSummary(customerId, year, month, query),
    ]);
    const count = (status: string) => deliveries.filter((row) => row.status === status).length;
    return {
      totalEmployees: employees,
      reportsGenerated: reports.filter((row) => row.status === 'GENERATED' || row.status === 'COMPLETED').length,
      reportsPending: reports.filter((row) => row.status === 'PENDING' || row.status === 'GENERATING').length,
      emailDelivered: deliveries.filter((row) => row.channel === 'EMAIL' && ['SENT', 'DELIVERED', 'READ'].includes(row.status)).length,
      whatsappDelivered: deliveries.filter((row) => row.channel === 'WHATSAPP' && ['SENT', 'DELIVERED', 'READ'].includes(row.status)).length,
      failedDeliveries: count('FAILED'),
      monthlyAttendanceReports: reports.filter((row) => row.reportType === 'ATTENDANCE').length,
      monthlyLeaveReports: reports.filter((row) => row.reportType === 'LEAVE_BALANCE').length,
      monthlySalaryReports: reports.filter((row) => row.reportType === 'SALARY_SUMMARY').length,
      monthlyCommissionReports: reports.filter((row) => row.reportType === 'COMMISSION').length,
      cycle,
      commission,
      rows: await this.rows(customerId, year, month, query),
    };
  }

  private reportWhere(customerId: number, year: number, month: number, query: Record<string, string | undefined>) {
    return {
      customerId,
      year,
      month,
      ...(query.reportType ? { reportType: query.reportType as never } : {}),
      ...(query.employeeId ? { employeeId: Number(query.employeeId) } : {}),
    };
  }

  async rows(customerId: number, year: number, month: number, query: Record<string, string | undefined>) {
    const employees = await this.prisma.employee.findMany({
      where: {
        customerId,
        status: 'ACTIVE',
        ...(query.departmentId ? { departmentId: Number(query.departmentId) } : {}),
        ...(query.designationId ? { designationId: Number(query.designationId) } : {}),
        ...(query.employeeId ? { id: Number(query.employeeId) } : {}),
      },
      include: { department: true, designation: true },
      orderBy: { employeeCode: 'asc' },
      take: 200,
    });
    const reports = await this.prisma.hrmEmployeeMonthlyReport.findMany({ where: { customerId, year, month, employeeId: { in: employees.map((employee) => employee.id) } } });
    const deliveries = await this.prisma.hrmNotificationDelivery.findMany({ where: { customerId, employeeId: { in: employees.map((employee) => employee.id) } } });
    return employees.map((employee) => {
      const attendance = reports.find((row) => row.employeeId === employee.id && row.reportType === 'ATTENDANCE');
      const leave = reports.find((row) => row.employeeId === employee.id && row.reportType === 'LEAVE_BALANCE');
      const salary = reports.find((row) => row.employeeId === employee.id && row.reportType === 'SALARY_SUMMARY');
      const commission = reports.find((row) => row.employeeId === employee.id && row.reportType === 'COMMISSION');
      const mine = deliveries.filter((row) => row.employeeId === employee.id);
      const latest = (channel: 'EMAIL' | 'WHATSAPP' | 'PUSH') => mine.filter((row) => row.channel === channel).sort((a, b) => b.id - a.id)[0];
      const email = latest('EMAIL');
      const whatsapp = latest('WHATSAPP');
      const push = latest('PUSH');
      return {
        employeeId: employee.id,
        employeeCode: employee.employeeCode,
        employeeName: `${employee.firstName} ${employee.lastName}`.trim(),
        department: employee.department?.name || '—',
        designation: employee.designation?.name || '—',
        attendanceStatus: attendance?.status || 'PENDING',
        leaveStatus: leave?.status || 'PENDING',
        salaryStatus: salary?.status || 'PENDING',
        commissionStatus: commission?.status || 'PENDING',
        isProvisional: salary?.isProvisional ?? ((salary?.summary as any)?.isProvisional ?? false),
        netPayable: (salary?.summary as any)?.netPayable ?? null,
        payrollStatus: (salary?.summary as any)?.payrollStatus ?? null,
        salaryFileName: salary?.fileName || null,
        emailStatus: email?.status || 'PENDING',
        whatsappStatus: whatsapp?.status || 'PENDING',
        emailDeliveryId: email?.id || null,
        whatsappDeliveryId: whatsapp?.id || null,
        pushStatus: push?.status || null,
        pushDeliveryId: push?.id || null,
        generatedAt: attendance?.generatedAt || leave?.generatedAt || salary?.generatedAt || null,
        lastAttemptAt: email?.lastAttemptAt || whatsapp?.lastAttemptAt || null,
        attendanceReportId: attendance?.id || null,
        leaveReportId: leave?.id || null,
        salaryReportId: salary?.id || null,
        commissionReportId: commission?.id || null,
      };
    }).filter((row) => {
      if (query.deliveryStatus && row.emailStatus !== query.deliveryStatus && row.whatsappStatus !== query.deliveryStatus) return false;
      if (query.channel === 'EMAIL' && row.emailStatus === 'PENDING' && query.deliveryStatus) return row.emailStatus === query.deliveryStatus;
      return true;
    });
  }

  async generate(customerValue: number | string | undefined, body: Record<string, unknown>) {
    const customerId = await this.customerId(customerValue);
    await this.getSettings(customerId);
    const now = this.istParts();
    const year = Number(body.year || (now.month === 1 ? now.year - 1 : now.year));
    const month = Number(body.month || (now.month === 1 ? 12 : now.month - 1));
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) throw new BadRequestException('Select a valid month and year.');
    if (!this.monthEnded(year, month)) {
      throw new BadRequestException('Reports can be generated only after the month ends (from 12:00 AM IST on the 1st).');
    }
    const key = `monthly:${customerId}:${year}:${month}`;
    const existing = await this.prisma.hrmMonthlyReportRun.findUnique({ where: { idempotencyKey: key } });
    if (existing && body.force !== true && existing.status === 'COMPLETED') {
      return { success: true, message: 'This monthly report batch was already completed.', data: existing };
    }
    const run = existing || await this.prisma.hrmMonthlyReportRun.create({
      data: { customerId, year, month, idempotencyKey: key, status: 'PENDING', updatedAt: new Date() },
    });
    const outboxKey = `generate:${run.id}:${body.employeeIds || 'all'}:${body.send === false ? 'store' : 'send'}${body.force === true ? `:force:${Date.now()}` : ''}`;
    await this.prisma.hrmNotificationOutbox.upsert({
      where: { idempotencyKey: outboxKey },
      update: {},
      create: {
        customerId,
        eventType: 'MONTHLY_GENERATE',
        idempotencyKey: outboxKey,
        payload: { runId: run.id, year, month, employeeIds: body.employeeIds || null, departmentId: body.departmentId || null, types: body.types || ['ATTENDANCE', 'SALARY_SUMMARY', 'COMMISSION'], channels: body.channels || ['EMAIL', 'WHATSAPP'], send: body.send !== false, force: body.force === true } as Prisma.InputJsonValue,
        updatedAt: new Date(),
      },
    });
    await this.processOutbox(10);
    return { success: true, message: 'Monthly report job queued.', data: run };
  }

  async enqueueLeaveDecision(customerId: number, leave: { id: number; employeeId: number; status: string; days?: number; fromDate?: Date; toDate?: Date; rejectionReason?: string | null; leaveType?: { name?: string } | null }, actorName: string) {
    const kind = leave.status === 'APPROVED' ? 'LEAVE_APPROVED' : 'LEAVE_REJECTED';
    const key = `leave:${customerId}:${leave.id}:${kind}`;
    await this.prisma.hrmNotificationOutbox.upsert({
      where: { idempotencyKey: key },
      update: {},
      create: {
        customerId,
        eventType: kind,
        idempotencyKey: key,
        payload: {
          leaveRequestId: leave.id,
          employeeId: leave.employeeId,
          leaveType: leave.leaveType?.name || 'Leave',
          fromDate: leave.fromDate,
          toDate: leave.toDate,
          days: leave.days,
          status: leave.status,
          actorName,
          reason: leave.rejectionReason || '',
        },
        updatedAt: new Date(),
      },
    });
    this.processOutbox(5).catch((error) => this.logger.warn(`Leave notice failed: ${error?.message}`));
  }

  async processOutbox(limit = 5) {
    if (this.working) return;
    this.working = true;
    try {
      const jobs = await this.prisma.hrmNotificationOutbox.findMany({
        where: { status: 'PENDING', availableAt: { lte: new Date() } },
        orderBy: { id: 'asc' },
        take: limit,
      });
      for (const job of jobs) {
        const claimed = await this.prisma.hrmNotificationOutbox.updateMany({ where: { id: job.id, status: 'PENDING' }, data: { status: 'PROCESSING', attemptCount: { increment: 1 } } });
        if (!claimed.count) continue;
        try {
          if (job.eventType === 'MONTHLY_GENERATE') await this.runMonthly(job.customerId, job.payload as Record<string, unknown>);
          else if (job.eventType === 'AUTO_SALARY_PDF') await this.runAutomaticSalaryPdfs(job.customerId, job.payload as Record<string, unknown>);
          else if (job.eventType === 'SALARY_FINAL') await this.runSalaryFinal(job.customerId, job.payload as Record<string, unknown>);
          else if (job.eventType === 'RETRY_DELIVERY') await this.retryDelivery(job.customerId, Number((job.payload as { deliveryId?: number }).deliveryId));
          else await this.sendLeaveNotice(job.customerId, job.payload as Record<string, unknown>, job.eventType);
          await this.prisma.hrmNotificationOutbox.update({ where: { id: job.id }, data: { status: 'SENT' } });
        } catch (error) {
          const attempts = job.attemptCount + 1;
          const failed = attempts >= 5;
          await this.prisma.hrmNotificationOutbox.update({
            where: { id: job.id },
            data: {
              status: failed ? 'FAILED' : 'PENDING',
              lastError: error instanceof Error ? error.message : 'Report job failed',
              availableAt: new Date(Date.now() + Math.min(60, 2 ** attempts) * 60_000),
            },
          });
        }
      }
    } finally {
      this.working = false;
    }
  }

  private async runMonthly(customerId: number, payload: Record<string, unknown>) {
    const year = Number(payload.year);
    const month = Number(payload.month);
    const settings = await this.getSettings(customerId);
    let types = (payload.types as string[]) || ['ATTENDANCE', 'SALARY_SUMMARY', 'COMMISSION'];
    if (settings.attendanceEnabled === false) types = types.filter((type) => type !== 'ATTENDANCE');
    if (settings.leaveEnabled === false) types = types.filter((type) => type !== 'LEAVE_BALANCE');
    if (settings.salaryEnabled === false) types = types.filter((type) => type !== 'SALARY_SUMMARY');
    if (settings.commissionEnabled === false) types = types.filter((type) => type !== 'COMMISSION');
    await this.openCycle(customerId, year, month);
    let payrollStatus = 'OPEN';
    try {
      const payroll = await this.payrollService?.calculatePayroll(customerId, month, year);
      payrollStatus = payroll?.status === 'PAID' || payroll?.status === 'APPROVED' ? 'FINAL' : 'PROVISIONAL';
    } catch (error) {
      payrollStatus = error instanceof BadRequestException ? 'FINAL' : 'PROVISIONAL';
      this.logger.warn(`Payroll period kept unchanged: ${error instanceof Error ? error.message : error}`);
    }
    const period = this.istBounds(year, month);
    const employees = await this.prisma.employee.findMany({
      where: {
        customerId,
        // Everyone employed for any part of the month, including people who left mid-month.
        OR: [
          { status: 'ACTIVE', OR: [{ exitDate: null }, { exitDate: { gte: period.start } }] },
          { exitDate: { gte: period.start } },
        ],
        joiningDate: { lte: period.end },
        ...(Array.isArray(payload.employeeIds) ? { id: { in: payload.employeeIds.map(Number) } } : {}),
        ...(payload.departmentId ? { departmentId: Number(payload.departmentId) } : {}),
      },
      include: { department: true, designation: true, shift: true, customer: true, salaryStructures: { where: { status: 'ACTIVE' }, take: 1 } },
    });
    const company = employees[0]?.customer?.name || 'QB Suite';
    let commissionProvisional = false;
    for (const employee of employees) {
      const built: Array<{ type: ReportType; buffer: Buffer; fileName: string; id: number; note: string; isProvisional?: boolean; version?: number; hasLines?: boolean }> = [];
      const store = { force: payload.force === true };
      if (types.includes('ATTENDANCE')) built.push({ ...(await this.attendancePdf(customerId, employee, company, year, month, store)), note: 'Attendance totals are for this month only.' });
      if (types.includes('LEAVE_BALANCE')) built.push({ ...(await this.leavePdf(customerId, employee, company, year, month, store)), note: 'Leave balances use the stored ledger.' });
      if (types.includes('SALARY_SUMMARY')) built.push(await this.salaryPdf(customerId, employee, year, month, store));
      if (types.includes('COMMISSION')) {
        const commission = await this.commissionPdf(customerId, employee, company, year, month, store);
        if (commission) {
          commissionProvisional = commissionProvisional || commission.provisional;
          built.push({ ...commission.file, hasLines: true });
        }
      }
      if (payload.send !== false) await this.deliverReports(customerId, employee, built, year, month);
    }
    await this.prisma.hrmMonthlyCycle.update({
      where: { idempotencyKey: `cycle:${customerId}:${year}:${month}` },
      data: { attendanceStatus: 'FINAL', payrollStatus, commissionStatus: commissionProvisional ? 'PROVISIONAL' : 'FINAL', finalizedAt: new Date() },
    });
    if (payload.runId) {
      await this.prisma.hrmMonthlyReportRun.update({ where: { id: Number(payload.runId) }, data: { status: 'COMPLETED', finishedAt: new Date() } });
    }
  }

  /** Leave balance lines for the month (IST month, payroll's unpaid rule) and their monthly snapshot. */
  private async leaveBalanceLines(customerId: number, employee: { id: number }, year: number, month: number) {
    const ist = this.istBounds(year, month);
    const monthStart = new Date(Date.UTC(year, month - 1, 1));
    const monthEnd = new Date(Date.UTC(year, month, 0));
    const [balances, requests, adjustments] = await Promise.all([
      this.prisma.employeeLeaveBalance.findMany({ where: { customerId, employeeId: employee.id, year }, include: { leaveType: true } }),
      this.prisma.leaveRequest.findMany({ where: { customerId, employeeId: employee.id, status: 'APPROVED' }, include: { leaveType: true } }),
      this.prisma.leaveAdjustmentHistory.findMany({ where: { customerId, employeeId: employee.id, createdAt: { gte: ist.start, lte: ist.end } } }),
    ]);
    // Unpaid (loss-of-pay) types carry no entitlement, so they have no balance to report.
    const lines = balances.filter((balance) => !isUnpaidLeave(balance.leaveType.code, balance.leaveType.name)).map((balance) => {
      const unpaidType = false;
      const mine = requests.filter((request) => request.leaveTypeId === balance.leaveTypeId);
      const days = mine.reduce((sum, request) => sum + overlapLeaveDays(request, monthStart, monthEnd), 0);
      const taken = unpaidType ? 0 : days;
      const unpaid = unpaidType ? days : 0;
      const forType = adjustments.filter((row) => row.leaveTypeId === balance.leaveTypeId);
      const kind = (row: { adjustmentType: unknown }) => String(row.adjustmentType).toLowerCase();
      const credited = forType.filter((row) => row.adjustmentAmount > 0 && !kind(row).includes('carry')).reduce((sum, row) => sum + row.adjustmentAmount, 0);
      const expired = forType.filter((row) => kind(row).includes('expir')).reduce((sum, row) => sum + Math.abs(row.adjustmentAmount), 0);
      const other = forType.filter((row) => row.adjustmentAmount < 0 && !kind(row).includes('expir')).reduce((sum, row) => sum + row.adjustmentAmount, 0);
      return {
        leaveTypeId: balance.leaveTypeId,
        line: leaveBalanceLine({
          leaveType: balance.leaveType.name,
          allocated: balance.allocatedDays,
          usedBeforeMonth: Math.max(0, balance.usedDays - taken),
          credited,
          carryForward: 0,
          carryAlreadyInOpening: true,
          taken,
          adjustments: other,
          expired,
          unpaid,
        }),
      };
    });
    for (const { leaveTypeId, line } of lines) {
      await this.prisma.hrmLeaveMonthlySnapshot.upsert({
        where: { employeeId_leaveTypeId_year_month: { employeeId: employee.id, leaveTypeId, year, month } },
        update: this.decimalLine(line),
        create: { customerId, employeeId: employee.id, leaveTypeId, year, month, ...this.decimalLine(line) },
      }).catch(() => undefined);
    }
    return lines.map((row) => row.line);
  }

  private async attendancePdf(customerId: number, employee: any, company: string, year: number, month: number, store: { force?: boolean } = {}) {
    const { start, end } = this.istBounds(year, month);
    const day = 86_400_000;
    const [policy, holidays, attendance, leaves, overtime, pendingLeaves, pendingOvertime, leaveBalances] = await Promise.all([
      this.prisma.attendancePolicy.findFirst({ where: { customerId, isActive: true } }),
      this.prisma.publicHoliday.findMany({ where: { customerId, isActive: true, date: { gte: new Date(start.getTime() - day), lte: new Date(end.getTime() + day) } } }),
      this.prisma.attendance.findMany({ where: { customerId, employeeId: employee.id, date: { gte: start, lte: end } } }),
      this.prisma.leaveRequest.findMany({ where: { customerId, employeeId: employee.id, status: 'APPROVED', fromDate: { lte: new Date(end.getTime() + day) }, toDate: { gte: new Date(start.getTime() - day) } }, include: { leaveType: true } }),
      this.prisma.overtimeRequest.findMany({ where: { customerId, employeeId: employee.id, status: 'APPROVED', deletedAt: null, overtimeDate: { gte: start, lte: end } } }),
      this.prisma.leaveRequest.count({ where: { customerId, employeeId: employee.id, status: 'PENDING', fromDate: { lte: end }, toDate: { gte: start } } }),
      this.prisma.overtimeRequest.count({ where: { customerId, employeeId: employee.id, status: 'PENDING', deletedAt: null, overtimeDate: { gte: start, lte: end } } }),
      this.leaveBalanceLines(customerId, employee, year, month),
    ]);
    const report = buildMonthlyAttendanceReport({
      year,
      month,
      joiningDate: employee.joiningDate,
      exitDate: employee.exitDate,
      shift: employee.shift,
      workingDaysPerWeek: policy?.workingDaysPerWeek || 5,
      halfDayDeductionPct: policy?.halfDayDeductionPct ?? 50,
      holidays: holidays.map((holiday) => ({ date: holiday.date, name: holiday.name })),
      attendance,
      leaves,
      overtime,
      pending: { leaveRequests: pendingLeaves, overtimeRequests: pendingOvertime },
      leaveBalances,
    });
    const s = report.summary;
    const istDate = (value?: Date | null) => (value ? new Date(value).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }) : '—');
    const pdf = new ReportPdf({
      title: 'Monthly Attendance Report',
      companyName: company,
      period: `${MONTHS[month - 1]} ${year}`,
      generatedAt: new Date(),
      badge: report.pendingCorrections.length ? { text: 'Some attendance records still need correction or approval. See "Attendance Corrections" below.', color: COLORS.warn } : null,
      employee: {
        name: `${employee.firstName} ${employee.lastName}`.trim(),
        code: employee.employeeCode,
        department: employee.department?.name || '—',
        designation: employee.designation?.name || '—',
        extra: [
          ['Shift', employee.shift ? `${employee.shift.name}` : 'Not assigned'],
          ['Shift timing', employee.shift ? `${employee.shift.startTime} – ${employee.shift.endTime}` : '—'],
          ['Joining date', istDate(employee.joiningDate)],
          ...(employee.exitDate ? [['Last working day', istDate(employee.exitDate)] as [string, string]] : []),
        ],
      },
    });
    pdf.section('Attendance Summary', 'Day counts use the same rules as payroll: weekly off, then public holiday, then approved leave, then attendance.');
    pdf.cards([
      { label: 'Calendar days', value: num(s.calendarDays), sub: s.inServiceDays < s.calendarDays ? `${num(s.inServiceDays)} in service` : undefined },
      { label: 'Scheduled working days', value: num(s.scheduledWorkingDays) },
      { label: 'Present', value: num(s.presentDays), color: COLORS.good },
      { label: 'Absent', value: num(s.absentDays), color: s.absentDays > 0 ? COLORS.bad : undefined },
      { label: 'Half days', value: num(s.halfDays) },
      { label: 'Paid leave', value: num(s.paidLeaveDays), sub: s.halfDayLeaves ? `${s.halfDayLeaves} half-day leave(s)` : undefined },
      { label: 'Unpaid leave', value: num(s.unpaidLeaveDays), color: s.unpaidLeaveDays > 0 ? COLORS.warn : undefined },
      { label: 'Attendance', value: `${num(s.attendancePercentage, 1)}%`, color: s.attendancePercentage >= 90 ? COLORS.good : COLORS.warn },
      { label: 'Weekly offs', value: num(s.weeklyOffs) },
      { label: 'Public holidays', value: num(s.publicHolidays) },
      { label: 'Late marks', value: num(s.lateMarks), sub: `${num(s.totalLateMinutes)} min in total`, color: s.lateMarks > 0 ? COLORS.warn : undefined },
      { label: 'Early departures', value: num(s.earlyDepartures), sub: `${num(s.totalEarlyMinutes)} min in total` },
      { label: 'Working hours', value: num(s.totalWorkingHours) },
      { label: 'Overtime hours', value: num(s.overtimeHours), sub: 'Approved overtime only' },
    ]);
    pdf.stackedBar([
      { label: 'Present', value: s.presentDays, color: '#16A34A' },
      { label: 'Half day', value: s.halfDays, color: '#86EFAC' },
      { label: 'Paid leave', value: s.paidLeaveDays, color: '#2563EB' },
      { label: 'Unpaid leave', value: s.unpaidLeaveDays, color: '#F59E0B' },
      { label: 'Absent', value: s.absentDays, color: '#DC2626' },
      { label: 'Holiday', value: s.publicHolidays, color: '#7C3AED' },
      { label: 'Weekly off', value: s.weeklyOffs, color: '#94A3B8' },
    ]);

    pdf.section('Attendance Corrections', 'Regularization status: incomplete shifts and approvals still pending for this month.');
    pdf.paragraph(report.pendingCorrections.length ? report.pendingCorrections.join('\n') : 'No pending attendance corrections, leave or overtime approvals for this month.', report.pendingCorrections.length ? COLORS.warn : COLORS.muted, 8.5);

    pdf.section('Approved Leave by Type');
    pdf.table([{ title: 'Leave type', width: 3 }, { title: 'Paid / unpaid', width: 1.4 }, { title: 'Days this month', width: 1.4, align: 'right' }],
      report.leaveByType.map((row) => [row.leaveType, row.paid ? 'Paid' : 'Unpaid', num(row.days)]), { empty: 'No approved leave this month.' });

    pdf.section('Leave Balance', 'Remaining balance after this month, from the leave ledger.');
    pdf.table([
      { title: 'Leave type', width: 2.4 }, { title: 'Opening', width: 1, align: 'right' }, { title: 'Credited', width: 1, align: 'right' },
      { title: 'Taken', width: 1, align: 'right' }, { title: 'Unpaid', width: 1, align: 'right' }, { title: 'Adjusted / expired', width: 1.3, align: 'right' },
      { title: 'Remaining', width: 1.1, align: 'right' },
    ], report.leaveBalances.map((line) => [line.leaveType, num(line.opening), num(line.credited), num(line.taken), num(line.unpaid), num(line.adjustments - line.expired), num(line.closing)]),
    { empty: 'No leave balances are configured for this employee.' });

    const late = report.days.filter((row) => row.lateMinutes > 0);
    pdf.section('Late Arrivals', `${s.lateMarks} late mark(s), ${num(s.totalLateMinutes)} minutes in total.`);
    pdf.table([{ title: 'Date', width: 1.3 }, { title: 'Day', width: 0.8 }, { title: 'Check-in', width: 1 }, { title: 'Late by', width: 1, align: 'right' }],
      late.map((row) => [row.date, row.day, row.checkIn, `${row.lateMinutes} min`]), { empty: 'No late arrivals this month.' });

    const early = report.days.filter((row) => row.earlyMinutes > 0);
    pdf.section('Early Departures', 'Compared with the assigned shift end time.');
    pdf.table([{ title: 'Date', width: 1.3 }, { title: 'Day', width: 0.8 }, { title: 'Check-out', width: 1 }, { title: 'Left early by', width: 1.1, align: 'right' }],
      early.map((row) => [row.date, row.day, row.checkOut, `${row.earlyMinutes} min`]), { empty: 'No early departures this month.' });

    pdf.section('Daily Attendance');
    pdf.table([
      { title: 'Date', width: 1.15 }, { title: 'Day', width: 0.55 }, { title: 'Status', width: 1.6 }, { title: 'In', width: 0.65 }, { title: 'Out', width: 0.65 },
      { title: 'Hours', width: 0.65, align: 'right' }, { title: 'Late', width: 0.6, align: 'right' }, { title: 'Early', width: 0.6, align: 'right' },
      { title: 'OT h', width: 0.55, align: 'right' }, { title: 'Leave / remarks', width: 2 },
    ], report.days.map((row) => [
      row.date, row.day, row.status, row.checkIn, row.checkOut, row.workingHours ? num(row.workingHours) : '—',
      row.lateMinutes ? `${row.lateMinutes}m` : '', row.earlyMinutes ? `${row.earlyMinutes}m` : '', row.overtimeHours ? num(row.overtimeHours) : '',
      [row.leaveType, row.remarks].filter(Boolean).join(' · '),
    ]), {
      rowColor: (row) => (row[2] === 'ABSENT' ? '#FEF2F2' : row[2] === 'WEEKLY OFF' || row[2] === 'HOLIDAY' ? '#F1F5F9' : null),
    });

    const buffer = await pdf.finish();
    const fileName = `Attendance_Report_${employee.employeeCode}_${MONTHS[month - 1]}_${year}.pdf`;
    const saved = await this.storeReport(customerId, employee, year, month, 'ATTENDANCE', fileName, buffer, report, { force: store.force });
    return { ...saved, fileName: saved.fileName, type: 'ATTENDANCE' as const };
  }

  /** Legacy stand-alone Leave Balance PDF, only when explicitly requested (the Attendance report now includes it). */
  private async leavePdf(customerId: number, employee: any, company: string, year: number, month: number, store: { force?: boolean } = {}) {
    const lines = await this.leaveBalanceLines(customerId, employee, year, month);
    const pdf = new ReportPdf({
      title: 'Monthly Leave Balance Report',
      companyName: company,
      period: `${MONTHS[month - 1]} ${year}`,
      generatedAt: new Date(),
      employee: { name: `${employee.firstName} ${employee.lastName}`.trim(), code: employee.employeeCode, department: employee.department?.name || '—', designation: employee.designation?.name || '—' },
    });
    pdf.section('Leave Balance');
    pdf.table([
      { title: 'Leave type', width: 2.4 }, { title: 'Opening', width: 1, align: 'right' }, { title: 'Credited', width: 1, align: 'right' },
      { title: 'Taken', width: 1, align: 'right' }, { title: 'Unpaid', width: 1, align: 'right' }, { title: 'Remaining', width: 1.1, align: 'right' },
    ], lines.map((line) => [line.leaveType, num(line.opening), num(line.credited), num(line.taken), num(line.unpaid), num(line.closing)]), { empty: 'No leave balances are configured.' });
    const buffer = await pdf.finish();
    const fileName = `Leave_Balance_${employee.employeeCode}_${MONTHS[month - 1]}_${year}.pdf`;
    const saved = await this.storeReport(customerId, employee, year, month, 'LEAVE_BALANCE', fileName, buffer, { lines }, { force: store.force });
    return { ...saved, fileName: saved.fileName, type: 'LEAVE_BALANCE' as const };
  }

  private decimalLine(line: { opening: number; credited: number; carryForward: number; taken: number; adjustments: number; expired: number; unpaid: number; closing: number }) {
    const value = (amount: number) => new Prisma.Decimal(amount.toFixed(2));
    return { opening: value(line.opening), credited: value(line.credited), carryForward: value(line.carryForward), taken: value(line.taken), adjustments: value(line.adjustments), expired: value(line.expired), unpaid: value(line.unpaid), closing: value(line.closing) };
  }

  /** Stable hash of report content, ignoring generation timestamps, used to skip identical regenerations. */
  private contentHash(summary: unknown, isProvisional: boolean) {
    const stable = (value: unknown): unknown => {
      if (value instanceof Date) return value.toISOString();
      if (Array.isArray(value)) return value.map(stable);
      if (value && typeof value === 'object') {
        return Object.keys(value as Record<string, unknown>).filter((key) => key !== 'generatedAt').sort()
          .reduce((acc, key) => ({ ...acc, [key]: stable((value as Record<string, unknown>)[key]) }), {} as Record<string, unknown>);
      }
      return value;
    };
    return createHash('sha256').update(JSON.stringify({ isProvisional, summary: stable(summary) })).digest('hex');
  }

  private async readStoredPdf(storageKey: string) {
    if (storageKey.startsWith('uploads/')) return fs.readFileSync(path.join(process.cwd(), storageKey));
    if (!this.s3Service) throw new Error('S3 is not configured');
    return this.s3Service.readPrivateObject(storageKey);
  }

  /**
   * Stores a monthly report PDF as a new immutable version.
   * - Identical content (same hash) reuses the stored PDF, so every channel gets the same file.
   * - A finalized (non-provisional) version is never replaced automatically; only a forced
   *   regeneration or payroll finalization may supersede it, and the old version is archived.
   */
  private async storeReport(
    customerId: number,
    employee: { id: number },
    year: number,
    month: number,
    reportType: ReportType,
    fileName: string,
    buffer: Buffer,
    summary: unknown,
    extra?: { payrollId?: number | null; isProvisional?: boolean; force?: boolean; reason?: string },
  ) {
    const isProvisional = extra?.isProvisional ?? false;
    const hash = this.contentHash(summary, isProvisional);
    const where = { customerId_employeeId_year_month_reportType: { customerId, employeeId: employee.id, year, month, reportType } };
    const existing = await this.prisma.hrmEmployeeMonthlyReport.findUnique({ where });
    if (existing?.storageKey && existing.status === 'GENERATED') {
      const reuse = existing.contentHash === hash
        || (!existing.isProvisional && existing.contentHash && !extra?.force && extra?.reason !== 'PAYROLL_FINALIZED');
      if (reuse) {
        if (existing.contentHash !== hash) this.logger.warn(`Finalized ${reportType} report #${existing.id} v${existing.version} kept unchanged although source data changed. Regenerate with force to issue a corrected version.`);
        try {
          return { ...existing, buffer: await this.readStoredPdf(existing.storageKey), changed: false };
        } catch (error) {
          this.logger.warn(`Stored ${reportType} PDF #${existing.id} unreadable, issuing a new version: ${error instanceof Error ? error.message : error}`);
        }
      }
    }
    const version = existing ? existing.version + 1 : 1;
    const localName = reportType === 'ATTENDANCE' ? 'attendance-report.pdf' : reportType === 'LEAVE_BALANCE' ? 'leave-balance-report.pdf' : reportType === 'SALARY_SUMMARY' ? 'salary-summary.pdf' : 'commission-report.pdf';
    const relative = `${customerId}/${employee.id}/${year}/${month}/v${version}`;
    const key = `hrm-reports/${relative}/${localName}`;
    let storageKey = key;
    try {
      if (this.s3Service) await this.s3Service.uploadPrivatePdf(buffer, key);
      else throw new Error('S3 is not configured');
    } catch (error) {
      const directory = path.join(process.cwd(), 'uploads', 'hrm-reports', ...relative.split('/'));
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, localName), buffer);
      storageKey = `uploads/hrm-reports/${relative}/${localName}`;
      this.logger.warn(`Stored HRM PDF locally because S3 was unavailable: ${error instanceof Error ? error.message : error}`);
    }
    const data = {
      status: 'GENERATED' as const,
      fileName,
      storageKey,
      contentHash: hash,
      version,
      summary: summary as Prisma.InputJsonValue,
      payrollId: extra?.payrollId ?? null,
      isProvisional,
      generatedAt: new Date(),
      error: null,
    };
    const record = await this.prisma.$transaction(async (tx) => {
      if (existing) {
        await tx.hrmEmployeeMonthlyReportVersion.upsert({
          where: { reportId_version: { reportId: existing.id, version: existing.version } },
          update: {},
          create: {
            reportId: existing.id, customerId, employeeId: employee.id, year, month, reportType,
            version: existing.version, isProvisional: existing.isProvisional, fileName: existing.fileName,
            storageKey: existing.storageKey, contentHash: existing.contentHash,
            summary: (existing.summary ?? undefined) as Prisma.InputJsonValue | undefined,
            generatedAt: existing.generatedAt,
            reason: extra?.reason || (extra?.force ? 'REGENERATED' : existing.isProvisional ? 'PROVISIONAL_UPDATED' : 'CORRECTION'),
          },
        });
        return tx.hrmEmployeeMonthlyReport.update({ where: { id: existing.id }, data });
      }
      return tx.hrmEmployeeMonthlyReport.create({ data: { ...data, customerId, employeeId: employee.id, year, month, reportType, updatedAt: new Date() } });
    });
    return { ...record, buffer, changed: true };
  }

  private async deliverReports(customerId: number, employee: any, reports: Array<{ type: ReportType; buffer: Buffer; fileName: string; id: number; note: string; isProvisional?: boolean; version?: number; hasLines?: boolean }>, year: number, month: number) {
    const settings = await this.getSettings(customerId);
    const period = `${MONTHS[month - 1]} ${year}`;
    if (settings.emailEnabled) {
      const main = reports.filter((report) => report.type !== 'COMMISSION');
      const commission = reports.find((report) => report.type === 'COMMISSION');
      const salary = reports.find((report) => report.type === 'SALARY_SUMMARY');
      if (main.length) {
        await this.sendChannel(customerId, employee, null, 'EMAIL', 'MONTHLY_REPORTS', `monthly-email:${customerId}:${employee.id}:${year}:${month}`, async () => {
          if (!employee.email) return { status: 'SKIPPED' as const, error: 'Employee email is missing' };
          const email = await this.monthlyEmail(customerId, employee, 'MONTHLY_REPORTS', period, main, salary?.isProvisional === true);
          await this.emailService?.sendEmail({
            to: employee.email,
            subject: email.subject,
            html: email.html,
            attachments: main.map((report) => ({ filename: report.fileName, content: report.buffer, contentType: 'application/pdf' })),
          });
          return { status: 'SENT' as const };
        });
      }
      if (commission) {
        await this.sendChannel(customerId, employee, commission.id, 'EMAIL', 'MONTHLY_COMMISSION', `monthly-commission-email:${customerId}:${employee.id}:${year}:${month}`, async () => {
          if (!employee.email) return { status: 'SKIPPED' as const, error: 'Employee email is missing' };
          const email = await this.monthlyEmail(customerId, employee, 'MONTHLY_COMMISSION', period, [commission], commission.isProvisional === true);
          await this.emailService?.sendEmail({
            to: employee.email,
            subject: email.subject,
            html: email.html,
            attachments: [{ filename: commission.fileName, content: commission.buffer, contentType: 'application/pdf' }],
          });
          return { status: 'SENT' as const };
        });
      }
    }
    if (settings.whatsappEnabled) {
      const summary = reports.map((report) => report.note).join(' ');
      await this.sendChannel(customerId, employee, null, 'WHATSAPP', 'MONTHLY_REPORTS', `monthly-wa-summary:${customerId}:${employee.id}:${year}:${month}`, async () => {
        if (!employee.whatsappReportsOptIn) return { status: 'SKIPPED' as const, error: 'Employee has not opted in to WhatsApp HR reports' };
        if (!employee.phone) return { status: 'SKIPPED' as const, error: 'Employee phone is missing' };
        const result = await this.whatsappService?.sendTemplate(employee.phone, 'monthly_hrm_reports', [{ type: 'text', text: `${employee.firstName} ${period}. ${summary}`.slice(0, 900) }], 'en', `Hello ${employee.firstName}, your ${period} attendance, salary and commission reports are ready. ${summary}`);
        if (!result || result.skipped) return { status: 'SKIPPED' as const, error: result?.reason || 'WhatsApp is not configured' };
        if (!result.success) return { status: 'FAILED' as const, error: result.error || result.reason || 'WhatsApp delivery failed' };
        return { status: 'SENT' as const, messageId: result.messageId };
      });
      for (const report of reports) {
        const kind = report.type === 'ATTENDANCE' ? 'MONTHLY_ATTENDANCE' : report.type === 'LEAVE_BALANCE' ? 'MONTHLY_LEAVE_BALANCE' : report.type === 'SALARY_SUMMARY' ? 'MONTHLY_SALARY' : 'MONTHLY_COMMISSION';
        await this.sendChannel(customerId, employee, report.id, 'WHATSAPP', kind, `monthly-wa:${customerId}:${employee.id}:${year}:${month}:${report.type}`, async () => {
          if (!employee.whatsappReportsOptIn) return { status: 'SKIPPED' as const, error: 'Employee has not opted in to WhatsApp HR reports' };
          if (!employee.phone) return { status: 'SKIPPED' as const, error: 'Employee phone is missing' };
          const result = await this.whatsappService?.sendDocumentMessage({ to: employee.phone, pdfBuffer: report.buffer, filename: report.fileName, caption: report.note });
          if (!result || result.skipped) return { status: 'SKIPPED' as const, error: result?.reason || 'WhatsApp is not configured' };
          if (!result.success) return { status: 'FAILED' as const, error: result.error || result.reason || 'WhatsApp delivery failed' };
          return { status: 'SENT' as const, messageId: result.messageId };
        });
      }
    }
    if (settings.pushEnabled !== false) {
      const report = (type: ReportType) => reports.find((item) => item.type === type);
      const attendance = report('ATTENDANCE');
      if (attendance) {
        await this.sendPush(customerId, employee, attendance.id, 'MONTHLY_ATTENDANCE', `monthly-push:${customerId}:${employee.id}:${year}:${month}:ATTENDANCE`,
          'Monthly Attendance Report Ready', `Your attendance summary for ${period} is available. Check your Email, WhatsApp or App-CRM.`, { reportType: 'ATTENDANCE', year, month });
      }
      const salary = report('SALARY_SUMMARY');
      if (salary && salary.isProvisional === false) await this.pushFinalSalary(customerId, employee, salary, year, month);
      const commission = report('COMMISSION');
      if (commission?.hasLines) {
        await this.sendPush(customerId, employee, commission.id, 'MONTHLY_COMMISSION', `monthly-push:${customerId}:${employee.id}:${year}:${month}:COMMISSION`,
          'Monthly Sales Commission Report', `Your sales commission report for ${period} is ready. View your earnings and commission details.`, { reportType: 'COMMISSION', year, month });
      }
    }
  }

  private async pushFinalSalary(customerId: number, employee: any, salary: { id: number; version?: number }, year: number, month: number) {
    await this.sendPush(customerId, employee, salary.id, 'MONTHLY_SALARY', `salary-push:${customerId}:${employee.id}:${year}:${month}:v${salary.version || 1}`,
      'Salary Slip Generated', `Your salary slip for ${MONTHS[month - 1]} ${year} is ready to view and download.`, { reportType: 'SALARY_SUMMARY', year, month });
  }

  /** Push to the employee's own app login. The in-app notification is always saved; SENT means at least one device received it. */
  private async sendPush(
    customerId: number,
    employee: any,
    reportId: number,
    kind: 'MONTHLY_ATTENDANCE' | 'MONTHLY_SALARY' | 'MONTHLY_COMMISSION',
    idempotencyKey: string,
    title: string,
    body: string,
    meta: { reportType: ReportType; year: number; month: number },
  ) {
    await this.sendChannel(customerId, employee, reportId, 'PUSH', kind, idempotencyKey, async () => {
      if (!employee.userId) return { status: 'SKIPPED' as const, error: 'Employee has no App-CRM login' };
      if (!this.notificationService) return { status: 'SKIPPED' as const, error: 'Push notifications are not configured' };
      const result: any = await this.notificationService.sendPushNotification({
        userId: employee.userId,
        customerId,
        title,
        body,
        type: 'HRM_MONTHLY_REPORT',
        data: { screen: 'monthly_reports', reportId: String(reportId), reportType: meta.reportType, year: String(meta.year), month: String(meta.month) },
      });
      if (result?.delivered) return { status: 'SENT' as const };
      return { status: 'SKIPPED' as const, error: 'No active device token; saved as an in-app notification' };
    });
  }

  private escapeHtml(value: unknown) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
  }

  /**
   * Monthly email: the tenant's saved HrmNotificationTemplate (EMAIL) when present, else a branded default.
   * Variables: {{employee_name}} {{first_name}} {{month_year}} {{company_name}} {{employee_code}} {{report_list}} {{provisional_note}}.
   */
  private async monthlyEmail(
    customerId: number,
    employee: any,
    kind: 'MONTHLY_REPORTS' | 'MONTHLY_COMMISSION',
    period: string,
    reports: Array<{ type: ReportType; fileName: string; note: string; isProvisional?: boolean }>,
    provisional: boolean,
  ) {
    const company = employee.customer?.name || 'QB Suite';
    const label: Record<ReportType, string> = { ATTENDANCE: 'Monthly Attendance Report', LEAVE_BALANCE: 'Leave Balance Report', SALARY_SUMMARY: provisional ? 'Provisional Salary Statement' : 'Salary Slip', COMMISSION: 'Sales Commission Report' };
    const list = reports.map((report) => `<li style="margin:4px 0"><strong>${this.escapeHtml(report.type === 'SALARY_SUMMARY' ? label.SALARY_SUMMARY : label[report.type])}</strong> &middot; ${this.escapeHtml(report.note)}</li>`).join('');
    const provisionalNote = provisional
      ? (kind === 'MONTHLY_COMMISSION'
        ? 'Some commissions are still pending approval, so this report is provisional.'
        : 'Payroll for this month is not yet approved. The attached salary statement is PROVISIONAL; your final salary slip will be sent after approval.')
      : '';
    const vars: Record<string, string> = {
      employee_name: `${employee.firstName || ''} ${employee.lastName || ''}`.trim(),
      first_name: employee.firstName || '',
      month_year: period,
      company_name: company,
      employee_code: employee.employeeCode || '',
      report_list: list,
      provisional_note: provisionalNote,
    };
    const fill = (text: string, html: boolean) => text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, key) => (key === 'report_list' ? (html ? vars.report_list : '') : html ? this.escapeHtml(vars[key] ?? '') : vars[key] ?? ''));
    const template = await this.prisma.hrmNotificationTemplate.findUnique({ where: { customerId_kind_channel: { customerId, kind, channel: 'EMAIL' } } }).catch(() => null);
    const subject = template?.subject
      ? fill(template.subject, false)
      : kind === 'MONTHLY_COMMISSION'
        ? `Your Sales Commission Report - ${period}`
        : `Your Monthly Attendance & ${provisional ? 'Provisional Salary Statement' : 'Salary Slip'} - ${period}`;
    const intro = kind === 'MONTHLY_COMMISSION'
      ? `Your sales commission report for <strong>${this.escapeHtml(period)}</strong> is attached.`
      : `Your attendance summary and ${provisional ? 'provisional salary statement' : 'salary slip'} for <strong>${this.escapeHtml(period)}</strong> are attached.`;
    const body = template?.body
      ? fill(template.body, true)
      : `<p>Hello ${this.escapeHtml(vars.first_name)},</p><p>${intro}</p><ul style="padding-left:18px">${list}</ul>${provisionalNote ? `<p style="padding:10px 12px;background:#FEF3C7;border-left:3px solid #B45309;color:#78350F">${this.escapeHtml(provisionalNote)}</p>` : ''}<p>You can also view and download these reports in the App-CRM under HRM &rsaquo; Monthly Reports.</p><p>Regards,<br/>${this.escapeHtml(company)} HR Department</p>`;
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:620px;margin:0 auto;color:#0F172A;font-size:14px;line-height:1.5"><div style="background:#163A2E;color:#fff;padding:16px 20px;border-radius:8px 8px 0 0"><div style="font-size:18px;font-weight:bold">${this.escapeHtml(company)}</div><div style="font-size:12px;opacity:.85">${this.escapeHtml(kind === 'MONTHLY_COMMISSION' ? 'Monthly Sales Commission' : 'Monthly Attendance & Salary')} &middot; ${this.escapeHtml(period)}</div></div><div style="border:1px solid #E2E8F0;border-top:0;padding:18px 20px;border-radius:0 0 8px 8px">${body}</div><p style="font-size:11px;color:#64748B;text-align:center">This email contains confidential salary information intended only for ${this.escapeHtml(vars.employee_name)} (${this.escapeHtml(vars.employee_code)}).</p></div>`;
    return { subject, html };
  }

  private async sendChannel(customerId: number, employee: { id: number }, reportId: number | null, channel: 'EMAIL' | 'WHATSAPP' | 'PUSH', kind: 'MONTHLY_REPORTS' | 'MONTHLY_ATTENDANCE' | 'MONTHLY_LEAVE_BALANCE' | 'MONTHLY_SALARY' | 'MONTHLY_COMMISSION' | 'LEAVE_APPROVED' | 'LEAVE_REJECTED', idempotencyKey: string, send: () => Promise<{ status: 'SENT' | 'FAILED' | 'SKIPPED'; error?: string; messageId?: string }>) {
    const existing = await this.prisma.hrmNotificationDelivery.findUnique({ where: { idempotencyKey } });
    if (existing && ['SENT', 'DELIVERED', 'READ', 'SKIPPED'].includes(existing.status)) return existing;
    const delivery = existing || await this.prisma.hrmNotificationDelivery.create({
      data: { customerId, employeeId: employee.id, reportId, channel, kind, idempotencyKey, status: 'PROCESSING', updatedAt: new Date() },
    });
      const result = await send().catch((error): { status: 'FAILED'; error: string; messageId?: string } => ({ status: 'FAILED', error: error instanceof Error ? error.message : 'Delivery failed' }));
    return this.prisma.hrmNotificationDelivery.update({
      where: { id: delivery.id },
      data: { status: result.status, error: result.error || null, providerMessageId: result.messageId || null, attemptCount: { increment: 1 }, lastAttemptAt: new Date() },
    });
  }

  private async sendLeaveNotice(customerId: number, payload: Record<string, unknown>, eventType: string) {
    const employee = await this.prisma.employee.findFirst({ where: { id: Number(payload.employeeId), customerId }, include: { customer: true, leaveBalances: true } });
    if (!employee) return;
    const remaining = employee.leaveBalances.reduce((sum, balance) => sum + balance.remainingDays, 0);
    const approved = eventType === 'LEAVE_APPROVED';
    const text = approved
      ? `Hello ${employee.firstName}, your ${payload.leaveType} leave from ${payload.fromDate} to ${payload.toDate} (${payload.days} days) has been approved by ${payload.actorName}. Remaining balance: ${remaining}.`
      : `Hello ${employee.firstName}, your ${payload.leaveType} leave from ${payload.fromDate} to ${payload.toDate} was rejected by ${payload.actorName}. Reason: ${payload.reason || 'Not provided'}.`;
    await this.sendChannel(customerId, employee, null, 'EMAIL', approved ? 'LEAVE_APPROVED' : 'LEAVE_REJECTED', `leave-email:${payload.leaveRequestId}:${eventType}`, async () => {
      if (!employee.email) return { status: 'SKIPPED', error: 'Employee email is missing' };
      await this.emailService?.sendEmail({ to: employee.email, subject: approved ? 'Leave request approved' : 'Leave request rejected', text });
      return { status: 'SENT' };
    });
    await this.sendChannel(customerId, employee, null, 'WHATSAPP', approved ? 'LEAVE_APPROVED' : 'LEAVE_REJECTED', `leave-wa:${payload.leaveRequestId}:${eventType}`, async () => {
      if (!employee.whatsappReportsOptIn) return { status: 'SKIPPED', error: 'Employee has not opted in to WhatsApp HR reports' };
      if (!employee.phone) return { status: 'SKIPPED', error: 'Employee phone is missing' };
      const result = await this.whatsappService?.sendMessage(employee.phone, text);
      if (!result || result.skipped) return { status: 'SKIPPED', error: result?.reason || 'WhatsApp is not configured' };
      if (!result.success) return { status: 'FAILED', error: result.error || 'WhatsApp delivery failed' };
      return { status: 'SENT', messageId: result.messageId };
    });
  }

  private async retryDelivery(customerId: number, deliveryId: number) {
    const delivery = await this.prisma.hrmNotificationDelivery.findFirst({ where: { id: deliveryId, customerId }, include: { report: true } });
    if (!delivery || delivery.status !== 'FAILED') return;
    const employee = await this.prisma.employee.findFirst({ where: { id: delivery.employeeId, customerId }, include: { customer: true } });
    if (!employee) return;
    const reports = delivery.report
      ? [delivery.report]
      : await this.prisma.hrmEmployeeMonthlyReport.findMany({ where: { customerId, employeeId: employee.id, status: 'GENERATED' }, orderBy: { id: 'desc' }, take: 2 });
    const files: Array<{ id: number; fileName: string; buffer: Buffer; type: string }> = [];
    for (const report of reports) {
      if (!report.storageKey) continue;
      const buffer = report.storageKey.startsWith('uploads/')
        ? fs.readFileSync(path.join(process.cwd(), report.storageKey))
        : await this.s3Service!.readPrivateObject(report.storageKey);
      files.push({ id: report.id, fileName: report.fileName, buffer, type: report.reportType });
    }
    await this.prisma.hrmNotificationDelivery.update({ where: { id: delivery.id }, data: { status: 'PENDING' } });
    if (delivery.channel === 'PUSH') {
      const report = delivery.report;
      if (!report || !['MONTHLY_ATTENDANCE', 'MONTHLY_SALARY', 'MONTHLY_COMMISSION'].includes(delivery.kind)) throw new NotFoundException('Report for this push notification is not available to retry');
      const period = `${MONTHS[report.month - 1]} ${report.year}`;
      const copy = delivery.kind === 'MONTHLY_ATTENDANCE'
        ? ['Monthly Attendance Report Ready', `Your attendance summary for ${period} is available. Check your Email, WhatsApp or App-CRM.`]
        : delivery.kind === 'MONTHLY_SALARY'
          ? ['Salary Slip Generated', `Your salary slip for ${period} is ready to view and download.`]
          : ['Monthly Sales Commission Report', `Your sales commission report for ${period} is ready. View your earnings and commission details.`];
      await this.sendPush(customerId, employee, report.id, delivery.kind as 'MONTHLY_ATTENDANCE' | 'MONTHLY_SALARY' | 'MONTHLY_COMMISSION', delivery.idempotencyKey, copy[0], copy[1], { reportType: report.reportType, year: report.year, month: report.month });
      return;
    }
    if (delivery.channel === 'EMAIL') {
      await this.sendChannel(customerId, employee, delivery.reportId, 'EMAIL', delivery.kind, delivery.idempotencyKey, async () => {
        if (!employee.email) return { status: 'SKIPPED' as const, error: 'Employee email is missing' };
        await this.emailService?.sendEmail({
          to: employee.email,
          subject: 'Your Monthly Attendance & Leave Reports',
          html: '<p>Your HR reports are attached.</p>',
          attachments: files.map((file) => ({ filename: file.fileName, content: file.buffer, contentType: 'application/pdf' })),
        });
        return { status: 'SENT' as const };
      });
      return;
    }
    const file = files[0];
    if (!file) throw new NotFoundException('Report file is not available to retry');
    await this.sendChannel(customerId, employee, file.id, 'WHATSAPP', delivery.kind, delivery.idempotencyKey, async () => {
      if (!employee.whatsappReportsOptIn) return { status: 'SKIPPED' as const, error: 'Employee has not opted in to WhatsApp HR reports' };
      if (!employee.phone) return { status: 'SKIPPED' as const, error: 'Employee phone is missing' };
      const result = await this.whatsappService?.sendDocumentMessage({ to: employee.phone, pdfBuffer: file.buffer, filename: file.fileName });
      if (!result || result.skipped) return { status: 'SKIPPED' as const, error: result?.reason || 'WhatsApp is not configured' };
      if (!result.success) return { status: 'FAILED' as const, error: result.error || 'WhatsApp delivery failed' };
      return { status: 'SENT' as const, messageId: result.messageId };
    });
  }

  async retry(customerValue: number | string | undefined, deliveryId: number) {
    const customerId = await this.customerId(customerValue);
    const delivery = await this.prisma.hrmNotificationDelivery.findFirst({ where: { id: deliveryId, customerId } });
    if (!delivery) throw new NotFoundException('Delivery not found');
    if (delivery.status !== 'FAILED') throw new BadRequestException('Only a failed channel can be retried.');
    await this.prisma.hrmNotificationOutbox.create({
      data: {
        customerId,
        eventType: 'RETRY_DELIVERY',
        idempotencyKey: `retry:${delivery.id}:${delivery.attemptCount + 1}`,
        payload: { deliveryId: delivery.id },
        updatedAt: new Date(),
      },
    });
    await this.processOutbox(5);
    return { success: true, message: `${delivery.channel} retry queued. The other channel was not changed.` };
  }

  async download(customerValue: number | string | undefined, reportId: number, user: any) {
    const customerId = await this.customerId(user?.customerId || customerValue);
    const report = await this.prisma.hrmEmployeeMonthlyReport.findFirst({ where: { id: reportId, customerId } });
    if (!report?.storageKey) throw new NotFoundException('Report file not found');
    const admin = isUserAdmin(user);
    const employee = user?.id ? await this.prisma.employee.findFirst({ where: { userId: Number(user.id), customerId } }) : null;
    if (!admin && employee && employee.id !== report.employeeId) throw new ForbiddenException('You can download only your own HR report');
    if (!admin && !employee && !user?.id) throw new ForbiddenException('You can download only your own HR report');
    if (report.storageKey.startsWith('uploads/')) return { url: `/${report.storageKey}`, fileName: report.fileName };
    const url = await this.s3Service?.getPresignedUrl(report.storageKey, 900);
    return { url, fileName: report.fileName, expiresInSeconds: 900 };
  }

  async myReports(user: any) {
    const customerId = await this.customerId(user?.customerId);
    const employee = await this.prisma.employee.findFirst({ where: { userId: Number(user?.id), customerId } });
    if (!employee) throw new ForbiddenException('Employee record not found for this account');
    const reports = await this.prisma.hrmEmployeeMonthlyReport.findMany({ where: { customerId, employeeId: employee.id }, orderBy: [{ year: 'desc' }, { month: 'desc' }] });
    const deliveries = await this.prisma.hrmNotificationDelivery.findMany({ where: { customerId, employeeId: employee.id }, orderBy: { id: 'desc' }, take: 30 });
    const now = this.istParts();
    const commission = await this.commissionSummary(customerId, now.year, now.month, { employeeId: String(employee.id) });
    return { reports, notifications: deliveries, commission };
  }

  async teamLeaves(user: any) {
    const customerId = await this.customerId(user?.customerId);
    const manager = await this.prisma.employee.findFirst({ where: { userId: Number(user?.id), customerId }, include: { ledTeams: { include: { members: true } } } });
    if (!manager) throw new ForbiddenException('Employee record not found for this account');
    const teamMemberIds = manager.ledTeams.flatMap((team) => team.members.map((member) => member.employeeId));
    return this.prisma.leaveRequest.findMany({
      where: { customerId, employeeId: { in: teamMemberIds } },
      include: { employee: true, leaveType: true },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async mySalarySummary(user: any, year?: number, month?: number) {
    const customerId = await this.customerId(user?.customerId);
    const employee = await this.prisma.employee.findFirst({
      where: { userId: Number(user?.id), customerId },
      include: { department: true, designation: true, shift: true, customer: true, salaryStructures: { where: { status: 'ACTIVE' }, take: 1 } },
    });
    if (!employee) throw new ForbiddenException('Employee record not found for this account');
    const now = this.istParts();
    const y = year || now.year;
    const m = month || now.month;

    const existing = await this.prisma.hrmEmployeeMonthlyReport.findFirst({
      where: { customerId, employeeId: employee.id, year: y, month: m, reportType: 'SALARY_SUMMARY' },
    });

    const summaryData = (existing && !existing.isProvisional && existing.summary)
      ? existing.summary as any
      : await calculateEmployeeSalaryReport(this.prisma, customerId, employee, y, m);
    return {
      reportId: existing?.id || null,
      status: existing?.status || 'CALCULATED',
      isProvisional: summaryData.isProvisional ?? existing?.isProvisional ?? true,
      payrollStatus: summaryData.payrollStatus || 'PROVISIONAL',
      summary: summaryData,
    };
  }

  async mySalaryHistory(user: any) {
    const customerId = await this.customerId(user?.customerId);
    const employee = await this.prisma.employee.findFirst({
      where: { userId: Number(user?.id), customerId },
      include: { department: true, designation: true, shift: true, customer: true, salaryStructures: { where: { status: 'ACTIVE' }, take: 1 } },
    });
    if (!employee) throw new ForbiddenException('Employee record not found for this account');
    const now = this.istParts();
    const index = now.year * 12 + (now.month - 1) - 1;
    const year = Math.floor(index / 12);
    const month = (index % 12) + 1;
    if (this.monthEnded(year, month)) {
      const setting = this.prisma.hrmReportSetting?.findUnique
        ? await this.prisma.hrmReportSetting.findUnique({ where: { customerId }, select: { salaryEnabled: true } })
        : null;
      if (setting?.salaryEnabled !== false) {
        await this.salaryPdf(customerId, employee, year, month, { reason: 'MOBILE_HISTORY_REFRESH' });
      }
    }
    const reports = await this.prisma.hrmEmployeeMonthlyReport.findMany({
      where: { customerId, employeeId: employee.id, reportType: 'SALARY_SUMMARY', status: 'GENERATED' },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
      take: 24,
    });
    const payrollHistory = this.payrollService
      ? await this.payrollService.getSalarySlips(customerId, {
          user: { ...user, role: 'EMPLOYEE', employee: { id: employee.id } },
          page: 1,
          limit: 100,
        })
      : null;
    const byPeriod = new Map<string, any>();
    for (const slip of payrollHistory?.data || []) {
      byPeriod.set(`${slip.year}-${slip.month}`, slip);
    }
    // The month-end HRM report is the canonical generated statement when both
    // formats exist; keep legacy payroll slips for months without a report.
    for (const report of reports) {
      const mobileReport = this.presentMobileSalaryReport(report);
      byPeriod.set(`${mobileReport.year}-${mobileReport.month}`, mobileReport);
    }
    return Array.from(byPeriod.values()).sort((left, right) =>
      Number(right.year || 0) - Number(left.year || 0) || Number(right.month || 0) - Number(left.month || 0),
    );
  }

  private presentMobileSalaryReport(report: any) {
    const summary = report.summary && typeof report.summary === 'object' ? report.summary : {};
    const period = summary.period || {};
    const earnings = summary.earnings || {};
    const deductions = summary.deductions || {};
    const payment = summary.payment || {};
    const month = Number(report.month || period.month) || undefined;
    const year = Number(report.year || period.year) || undefined;
    const monthName = String(period.monthName || (month ? MONTHS[month - 1] : ''));
    const isProvisional = Boolean(report.isProvisional ?? summary.isProvisional);
    const status = isProvisional ? 'PROVISIONAL' : payment.status === 'PAID' ? 'PAID' : 'GENERATED';
    return {
      ...report,
      reportId: report.id,
      month,
      year,
      monthName,
      payPeriod: period.periodLabel || (monthName && year ? `${monthName} ${year}` : report.fileName),
      date: report.generatedAt || summary.generatedAt || null,
      status,
      isProvisional,
      payrollStatus: summary.payrollStatus || (isProvisional ? 'PROVISIONAL' : 'GENERATED'),
      paymentDate: payment.paidOn || null,
      employeeName: summary.employee?.name || null,
      employeeCode: summary.employee?.code || null,
      basicSalary: earnings.basicSalary ?? 0,
      hra: earnings.hra ?? 0,
      allowances: earnings.allowances ?? 0,
      specialAllowance: earnings.specialAllowance ?? 0,
      bonus: earnings.bonus ?? 0,
      commission: earnings.commission ?? 0,
      overtime: earnings.overtime ?? 0,
      reimbursement: earnings.reimbursement ?? 0,
      grossSalary: earnings.grossSalary ?? summary.grossSalary ?? 0,
      pf: deductions.pf ?? 0,
      esi: deductions.esi ?? 0,
      professionalTax: deductions.professionalTax ?? 0,
      tds: deductions.tds ?? 0,
      loanDeduction: deductions.loanDeduction ?? 0,
      unpaidLeaveDeduction: deductions.unpaidLeaveDeduction ?? deductions.lopDeduction ?? 0,
      penaltyDeduction: deductions.penaltyDeduction ?? 0,
      otherDeductions: deductions.otherDeductions ?? 0,
      totalDeductions: deductions.totalDeductions ?? summary.totalDeductions ?? 0,
      netSalary: summary.netPayable ?? summary.netSalary ?? 0,
      pdfUrl: report.id ? `/hrm/my-reports/${report.id}/pdf` : null,
    };
  }

  async mySalaryReportPdf(user: any, reportId: number) {
    const customerId = await this.customerId(user?.customerId);
    const employee = await this.prisma.employee.findFirst({ where: { userId: Number(user?.id), customerId }, select: { id: true } });
    if (!employee) throw new ForbiddenException('Employee record not found for this account');
    const report = await this.prisma.hrmEmployeeMonthlyReport.findFirst({
      where: { id: reportId, customerId, employeeId: employee.id, reportType: 'SALARY_SUMMARY', status: 'GENERATED' },
    });
    if (!report?.storageKey) throw new NotFoundException('Salary PDF not found');
    return { buffer: await this.readStoredPdf(report.storageKey), fileName: report.fileName };
  }

  async mySalaryPeriodPdf(user: any, year: number, month: number) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
      throw new BadRequestException('Select a valid salary month and year.');
    }
    if (!this.monthEnded(year, month)) throw new BadRequestException('Salary PDFs are available after the month ends.');
    const customerId = await this.customerId(user?.customerId);
    const employee = await this.prisma.employee.findFirst({
      where: { userId: Number(user?.id), customerId },
      include: { department: true, designation: true, shift: true, customer: true, salaryStructures: { where: { status: 'ACTIVE' }, take: 1 } },
    });
    if (!employee) throw new ForbiddenException('Employee record not found for this account');
    const salary = await this.salaryPdf(customerId, employee, year, month, { reason: 'MOBILE_PDF_DOWNLOAD' });
    return { buffer: salary.buffer, fileName: salary.fileName };
  }

  async employeeSalarySummary(customerIdValue: number | string | undefined, employeeId: number, year: number, month: number, user: any) {
    const customerId = await this.customerId(customerIdValue);
    const admin = isUserAdmin(user);
    const employeeUser = user?.id ? await this.prisma.employee.findFirst({ where: { userId: Number(user.id), customerId } }) : null;
    if (!admin && (!employeeUser || employeeUser.id !== employeeId)) {
      throw new ForbiddenException('You do not have permission to view this employee salary summary.');
    }

    const employee = await this.prisma.employee.findFirst({
      where: { id: employeeId, customerId },
      include: { department: true, designation: true, shift: true, customer: true, salaryStructures: { where: { status: 'ACTIVE' }, take: 1 } },
    });
    if (!employee) throw new NotFoundException('Employee not found');

    const existing = await this.prisma.hrmEmployeeMonthlyReport.findFirst({
      where: { customerId, employeeId: employee.id, year, month, reportType: 'SALARY_SUMMARY' },
    });

    const summaryData = (existing && !existing.isProvisional && existing.summary)
      ? existing.summary as any
      : await calculateEmployeeSalaryReport(this.prisma, customerId, employee, year, month);
    return {
      reportId: existing?.id || null,
      status: existing?.status || 'CALCULATED',
      isProvisional: summaryData.isProvisional ?? existing?.isProvisional ?? true,
      payrollStatus: summaryData.payrollStatus || 'PROVISIONAL',
      summary: summaryData,
    };
  }

  async teamAttendanceAndLeaves(user: any, year?: number, month?: number) {
    const customerId = await this.customerId(user?.customerId);
    const manager = await this.prisma.employee.findFirst({
      where: { userId: Number(user?.id), customerId },
      include: { ledTeams: { include: { members: true } } },
    });
    if (!manager) throw new ForbiddenException('Employee record not found for this account');
    const teamMemberIds = manager.ledTeams.flatMap((team) => team.members.map((member) => member.employeeId));
    const now = this.istParts();
    const y = year || now.year;
    const m = month || now.month;

    const members = await this.prisma.employee.findMany({
      where: {
        customerId,
        id: { in: teamMemberIds },
        status: 'ACTIVE',
      },
      select: {
        id: true,
        employeeCode: true,
        firstName: true,
        lastName: true,
        department: { select: { name: true } },
        designation: { select: { name: true } },
      },
    });

    const reports = await this.prisma.hrmEmployeeMonthlyReport.findMany({
      where: {
        customerId,
        employeeId: { in: members.map((m) => m.id) },
        year: y,
        month: m,
        reportType: { in: ['ATTENDANCE', 'LEAVE_BALANCE'] },
      },
    });

    return members.map((mem) => {
      const att = reports.find((r) => r.employeeId === mem.id && r.reportType === 'ATTENDANCE');
      const lve = reports.find((r) => r.employeeId === mem.id && r.reportType === 'LEAVE_BALANCE');
      return {
        employeeId: mem.id,
        employeeCode: mem.employeeCode,
        employeeName: `${mem.firstName} ${mem.lastName}`.trim(),
        department: mem.department?.name || '—',
        designation: mem.designation?.name || '—',
        attendanceStatus: att?.status || 'PENDING',
        attendanceReportId: att?.id || null,
        attendanceSummary: att?.summary || null,
        leaveStatus: lve?.status || 'PENDING',
        leaveReportId: lve?.id || null,
        leaveSummary: lve?.summary || null,
      };
    });
  }

  async applyWhatsappStatus(messageId: string, status: string, error?: string) {
    const mapped = status === 'read' ? 'READ' : status === 'delivered' ? 'DELIVERED' : status === 'failed' ? 'FAILED' : status === 'sent' ? 'SENT' : null;
    if (!mapped) return;
    await this.prisma.hrmNotificationDelivery.updateMany({
      where: { providerMessageId: messageId, channel: 'WHATSAPP' },
      data: { status: mapped, error: error || null },
    });
  }

  private bounds(year: number, month: number) {
    return { start: new Date(year, month - 1, 1), end: new Date(year, month, 0, 23, 59, 59, 999) };
  }

  private datesBetween(from: Date, to: Date, start: Date, end: Date) {
    const dates: string[] = [];
    const cursor = new Date(Math.max(from.getTime(), start.getTime()));
    const last = new Date(Math.min(to.getTime(), end.getTime()));
    while (cursor <= last) {
      dates.push(cursor.toISOString().slice(0, 10));
      cursor.setDate(cursor.getDate() + 1);
    }
    return dates;
  }

  private istBounds(year: number, month: number) {
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const pad = (value: number) => String(value).padStart(2, '0');
    return {
      start: new Date(`${year}-${pad(month)}-01T00:00:00.000+05:30`),
      end: new Date(`${year}-${pad(month)}-${pad(last)}T23:59:59.999+05:30`),
    };
  }

  async openCycle(customerId: number, year: number, month: number) {
    const bounds = this.istBounds(year, month);
    const idempotencyKey = `cycle:${customerId}:${year}:${month}`;
    return this.prisma.hrmMonthlyCycle.upsert({
      where: { idempotencyKey },
      update: {},
      create: { customerId, year, month, periodStart: bounds.start, periodEnd: bounds.end, idempotencyKey, updatedAt: new Date() },
    });
  }

  private async commissionRows(customerId: number, year: number, month: number, employeeId?: number) {
    const bounds = this.istBounds(year, month);
    const rows = await this.prisma.commission.findMany({
      where: { customerId, deletedAt: null, ...(employeeId ? { employeeId } : {}) },
      include: { employee: true, lead: true, plan: true, purchase: true },
    });
    return rows.filter((row) => commissionInPeriod(row, bounds.start, bounds.end)).map(presentCommission);
  }

  async commissionReport(customerValue: number | string | undefined, query: Record<string, string | undefined>) {
    const customerId = await this.customerId(customerValue);
    const now = this.istParts();
    return this.commissionSummary(customerId, Number(query.year) || now.year, Number(query.month) || now.month, query);
  }

  async openCurrentCycle(customerValue: number | string | undefined, year?: number, month?: number) {
    const customerId = await this.customerId(customerValue);
    const now = this.istParts();
    return this.openCycle(customerId, year || now.year, month || now.month);
  }

  async commissionSummary(customerId: number, year: number, month: number, query: Record<string, string | undefined> = {}) {
    const lines = await this.commissionRows(customerId, year, month, query.employeeId ? Number(query.employeeId) : undefined);
    const filtered = lines.filter((line) => !query.paymentStatus || line.paymentStatus === query.paymentStatus).filter((line) => !query.commissionStatus || line.status === query.commissionStatus);
    return { ...summarizeCommissions(filtered), lines: filtered };
  }

  private async salaryPdf(customerId: number, employee: any, year: number, month: number, store: { force?: boolean; reason?: string } = {}) {
    const data = await calculateEmployeeSalaryReport(this.prisma, customerId, employee, year, month);
    const buffer = await renderSalaryReportPdf(data);
    const saved = await this.storeReport(
      customerId,
      employee,
      year,
      month,
      'SALARY_SUMMARY',
      data.fileName,
      buffer,
      data,
      { payrollId: data.payrollId, isProvisional: data.isProvisional, force: store.force, reason: store.reason },
    );
    return { ...saved, fileName: saved.fileName, type: 'SALARY_SUMMARY' as const, note: `Net salary ₹${Number(data.netPayable || 0).toLocaleString('en-IN')}. ${data.isProvisional ? 'Provisional until payroll is finalized.' : `Payroll ${data.payrollStatus}.`}`, data };
  }

  private isSalesEmployee(employee: any) {
    return [employee.department?.name, employee.department?.code].some((value) => /sales/i.test(String(value || '')));
  }

  /** Active commission policy for the employee: their own, or one linked to a role they hold. */
  private async commissionPolicyFor(customerId: number, employee: { id: number; userId?: number | null }) {
    const now = new Date();
    const config = await this.prisma.commissionConfig.findFirst({
      where: {
        customerId,
        status: 'ACTIVE',
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
        ],
        OR: [
          { employeeId: employee.id },
          ...(employee.userId ? [{ role: { userRoles: { some: { userId: employee.userId } } } }] : []),
        ],
      },
      include: { slabs: { where: { isActive: true }, orderBy: [{ displayOrder: 'asc' }, { minAmount: 'asc' }] } },
      orderBy: { employeeId: 'asc' },
    });
    if (!config) return null;
    const pct = (value: unknown) => `${num(Number(value) || 0)}%`;
    return {
      name: config.name || 'Commission policy',
      basis: String(config.calculationBasis || '').replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()),
      rate: config.slabs.length ? 'Slab-based (see below)' : config.commissionType === 'FIXED' ? `${inr(config.commissionValue)} per payment` : pct(config.commissionValue),
      slabs: config.slabs.map((slab) => ({
        range: `${inr(Number(slab.minAmount))} – ${slab.maxAmount != null ? inr(Number(slab.maxAmount)) : 'and above'}`,
        rate: pct(slab.ratePercent),
      })),
    };
  }

  /** Lead and target figures for the commission report, using payroll's sales-target definition. */
  private async salesFigures(customerId: number, employee: { id: number; userId?: number | null }, year: number, month: number) {
    const { start, end } = this.istBounds(year, month);
    const owner = [{ employeeId: employee.id }, { convertedByEmployeeId: employee.id }, ...(employee.userId ? [{ assignedToId: employee.userId }] : [])];
    const [assigned, converted, target] = await Promise.all([
      this.prisma.lead.count({ where: { customerId, deletedAt: null, createdAt: { gte: start, lte: end }, OR: owner } }),
      this.prisma.lead.findMany({ where: { customerId, deletedAt: null, status: { in: ['WON', 'CONVERTED'] }, convertedAt: { gte: start, lte: end }, OR: owner }, select: { id: true, status: true, value: true, paidAmount: true } }),
      this.salaryTargetService
        ? this.salaryTargetService.monthlySalesTarget(this.prisma, customerId, employee, year, month)
        : Promise.resolve({ target: null, achieved: 0, achievementPct: null }),
    ]);
    return {
      target: target.target,
      achieved: target.achieved,
      achievementPct: target.achievementPct,
      leadsAssigned: assigned,
      leadsConverted: converted.length,
      dealsWon: converted.filter((lead) => lead.status === 'WON').length,
      salesValue: converted.reduce((sum, lead) => sum + (Number(lead.value) || 0), 0),
      paymentsReceived: converted.reduce((sum, lead) => sum + (Number(lead.paidAmount) || 0), 0),
    };
  }

  /**
   * Sales Commission report, only for eligible Sales department employees: an active commission
   * policy, a commission earned or reversed this month, or a sales target. Returns null otherwise.
   */
  private async commissionPdf(customerId: number, employee: any, company: string, year: number, month: number, store: { force?: boolean } = {}) {
    if (!this.isSalesEmployee(employee)) return null;
    const lines = await this.commissionRows(customerId, year, month, employee.id);
    const [policy, sales] = await Promise.all([
      this.commissionPolicyFor(customerId, employee),
      this.salesFigures(customerId, employee, year, month),
    ]);
    if (!policy && !lines.length && sales.target == null) return null;
    const summary = summarizeCommissions(lines);
    const { customers, ...stored } = summary;
    const provisional = lines.some((line) => line.status === 'PENDING');
    const fileName = `Commission_Report_${employee.employeeCode}_${MONTHS[month - 1]}_${year}.pdf`;
    const buffer = await renderCommissionReportPdf({
      company,
      employeeName: `${employee.firstName} ${employee.lastName}`.trim(),
      employeeCode: employee.employeeCode,
      department: employee.department?.name || '—',
      designation: employee.designation?.name || '—',
      period: `${MONTHS[month - 1]} ${year}`,
      provisional,
      generatedAt: new Date(),
      lines,
      summary,
      sales,
      policy,
    });
    const saved = await this.storeReport(customerId, employee, year, month, 'COMMISSION', fileName, buffer, { ...summary, customers, sales, policy, lines }, { isProvisional: provisional, force: store.force });
    const snapshotLines = lines.map((line) => ({ ...line, createdAt: line.createdAt.toISOString(), paidAt: line.paidAt ? new Date(line.paidAt).toISOString() : null })) as unknown as Prisma.InputJsonValue;
    await this.prisma.hrmCommissionMonthlySnapshot.upsert({
      where: { customerId_employeeId_year_month: { customerId, employeeId: employee.id, year, month } },
      update: { ...stored, provisional, lines: snapshotLines },
      create: { customerId, employeeId: employee.id, year, month, ...stored, provisional, lines: snapshotLines, updatedAt: new Date() },
    });
    return {
      provisional,
      file: { ...saved, fileName: saved.fileName, type: 'COMMISSION' as const, note: `Commission earned ${inr(summary.netEarned)}, paid ${inr(summary.paid)}, pending ${inr(summary.pending + summary.outstanding)}.` },
    };
  }


  async myCommission(user: any, year?: number, month?: number) {
    const customerId = await this.customerId(user?.customerId);
    const employee = await this.prisma.employee.findFirst({ where: { userId: Number(user?.id), customerId } });
    if (!employee) throw new ForbiddenException('Employee record not found for this account');
    const now = this.istParts();
    return this.commissionSummary(customerId, year || now.year, month || now.month, { employeeId: String(employee.id) });
  }

  async teamCommissions(user: any, year?: number, month?: number) {
    const customerId = await this.customerId(user?.customerId);
    const manager = await this.prisma.employee.findFirst({ where: { userId: Number(user?.id), customerId }, include: { ledTeams: { include: { members: true } } } });
    if (!manager) throw new ForbiddenException('Employee record not found for this account');
    const teamIds = new Set(manager.ledTeams.flatMap((team) => team.members.map((member) => member.employeeId)));
    const now = this.istParts();
    const summary = await this.commissionSummary(customerId, year || now.year, month || now.month);
    const lines = summary.lines.filter((line) => teamIds.has(line.employeeId) || line.employeeId === manager.id);
    return { ...summarizeCommissions(lines), lines };
  }

  private async tick() {
    const now = this.istParts();
    if (now.day === 1) {
      const tenants = await this.prisma.employee.findMany({ where: { status: 'ACTIVE' }, distinct: ['customerId'], select: { customerId: true } });
      for (const tenant of tenants) await this.openCycle(tenant.customerId, now.year, now.month);
    }
    const settings = await this.prisma.hrmReportSetting.findMany();
    const nowMs = Date.now();
    for (const setting of settings) {
      // The completed month (and the one before, for recovery after downtime across a month boundary).
      for (const back of [1, 2]) {
        const index = now.year * 12 + (now.month - 1) - back;
        const year = Math.floor(index / 12);
        const month = (index % 12) + 1;
        const due = this.autoRunDueAt(year, month, setting.deliveryTime).getTime();
        if (nowMs < due || nowMs - due > AUTO_RUN_CATCH_UP_DAYS * 86_400_000) continue;
        const run = await this.prisma.hrmMonthlyReportRun.findUnique({ where: { idempotencyKey: `monthly:${setting.customerId}:${year}:${month}` } });
        if (run) continue;
        if (nowMs - due > 5 * 60_000) this.logger.warn(`Recovering missed monthly HRM report run for tenant ${setting.customerId} ${year}-${month}.`);
        await this.generate(setting.customerId, { year, month, send: true })
          .catch((error) => this.logger.warn(`Monthly HRM report run failed for tenant ${setting.customerId} ${year}-${month}: ${error?.message}`));
      }
    }
    await this.enqueueAutomaticSalaryPdfs();
    await this.enqueueFinalSalarySlips();
    await this.processOutbox(5);
  }

  /** Store salary PDFs for the just-ended month without sending automatic notifications. */
  private async enqueueAutomaticSalaryPdfs() {
    if (!this.prisma.customer?.findMany || !this.prisma.hrmNotificationOutbox?.upsert) return;
    const now = this.istParts();
    const nowMs = Date.now();
    const customers = await this.prisma.customer.findMany({
      where: { isActive: true, deletedAt: null },
      select: { id: true },
    });
    for (const back of [1, 2]) {
      const index = now.year * 12 + (now.month - 1) - back;
      const year = Math.floor(index / 12);
      const month = (index % 12) + 1;
      const due = this.autoRunDueAt(year, month, '00:00').getTime();
      if (nowMs < due || nowMs - due > AUTO_RUN_CATCH_UP_DAYS * 86_400_000) continue;
      for (const customer of customers) {
        const setting = this.prisma.hrmReportSetting?.findUnique
          ? await this.prisma.hrmReportSetting.findUnique({ where: { customerId: customer.id }, select: { salaryEnabled: true } })
          : null;
        if (setting?.salaryEnabled === false) continue;
        const idempotencyKey = `auto-salary-pdf:${customer.id}:${year}:${month}`;
        await this.prisma.hrmNotificationOutbox.upsert({
          where: { idempotencyKey },
          update: {},
          create: {
            customerId: customer.id,
            eventType: 'AUTO_SALARY_PDF',
            idempotencyKey,
            payload: { year, month } as Prisma.InputJsonValue,
            updatedAt: new Date(),
          },
        });
      }
    }
  }

  private async runAutomaticSalaryPdfs(customerId: number, payload: Record<string, unknown>) {
    const year = Number(payload.year);
    const month = Number(payload.month);
    const setting = this.prisma.hrmReportSetting?.findUnique
      ? await this.prisma.hrmReportSetting.findUnique({ where: { customerId }, select: { salaryEnabled: true } })
      : null;
    if (setting?.salaryEnabled === false) return;
    const period = this.istBounds(year, month);
    const employees = await this.prisma.employee.findMany({
      where: {
        customerId,
        OR: [
          { status: 'ACTIVE', OR: [{ exitDate: null }, { exitDate: { gte: period.start } }] },
          { exitDate: { gte: period.start } },
        ],
        joiningDate: { lte: period.end },
      },
      include: {
        department: true,
        designation: true,
        shift: true,
        customer: true,
        salaryStructures: { where: { status: 'ACTIVE' }, take: 1 },
      },
    });
    for (const employee of employees) {
      try {
        await this.salaryPdf(customerId, employee, year, month, { reason: 'AUTO_MONTH_END' });
      } catch (error) {
        this.logger.warn(`Automatic salary PDF failed for employee ${employee.id}, tenant ${customerId}, ${year}-${month}: ${error instanceof Error ? error.message : error}`);
        throw error;
      }
    }
  }

  /**
   * When payroll for a reported month reaches a final status (APPROVED / GENERATED / PAID),
   * queue one SALARY_FINAL job per status change. The job regenerates the salary slip from
   * the payroll engine and sends it if the employee previously only had a provisional slip.
   */
  private async enqueueFinalSalarySlips() {
    const since = new Date(Date.now() - 120 * 86_400_000);
    const months = await this.prisma.hrmEmployeeMonthlyReport.findMany({
      where: { reportType: 'SALARY_SUMMARY', status: 'GENERATED', generatedAt: { gte: since } },
      distinct: ['customerId', 'year', 'month'],
      select: { customerId: true, year: true, month: true },
    });
    for (const period of months) {
      const payrolls = await this.prisma.payroll.findMany({
        where: { customerId: period.customerId, year: period.year, month: period.month, status: { in: [...FINAL_PAYROLL_STATUSES] } },
        select: { id: true, status: true },
        orderBy: { id: 'asc' },
      });
      if (!payrolls.length) continue;
      const key = `salary-final:${period.customerId}:${period.year}:${period.month}:${payrolls.map((payroll) => `${payroll.id}-${payroll.status}`).join(',')}`;
      await this.prisma.hrmNotificationOutbox.upsert({
        where: { idempotencyKey: key },
        update: {},
        create: { customerId: period.customerId, eventType: 'SALARY_FINAL', idempotencyKey: key, payload: { year: period.year, month: period.month }, updatedAt: new Date() },
      });
    }
  }

  private async runSalaryFinal(customerId: number, payload: Record<string, unknown>) {
    const year = Number(payload.year);
    const month = Number(payload.month);
    const settings = await this.getSettings(customerId);
    const existing = await this.prisma.hrmEmployeeMonthlyReport.findMany({
      where: { customerId, year, month, reportType: 'SALARY_SUMMARY', status: 'GENERATED' },
      select: { employeeId: true, isProvisional: true },
    });
    if (!existing.length) return;
    const wasProvisional = new Map(existing.map((row) => [row.employeeId, row.isProvisional]));
    const employees = await this.prisma.employee.findMany({
      where: { customerId, id: { in: existing.map((row) => row.employeeId) } },
      include: { department: true, designation: true, shift: true, customer: true, salaryStructures: { where: { status: 'ACTIVE' }, take: 1 } },
    });
    const period = `${MONTHS[month - 1]} ${year}`;
    for (const employee of employees) {
      const salary = await this.salaryPdf(customerId, employee, year, month, { reason: 'PAYROLL_FINALIZED' });
      if (salary.isProvisional || !salary.changed || !wasProvisional.get(employee.id)) continue;
      const version = salary.version;
      if (settings.emailEnabled) {
        await this.sendChannel(customerId, employee, salary.id, 'EMAIL', 'MONTHLY_SALARY', `salary-final-email:${customerId}:${employee.id}:${year}:${month}:v${version}`, async () => {
          if (!employee.email) return { status: 'SKIPPED' as const, error: 'Employee email is missing' };
          await this.emailService?.sendEmail({
            to: employee.email,
            subject: `Your Final Salary Slip - ${period}`,
            html: `<p>Hello ${employee.firstName},</p><p>Payroll for ${period} has been finalized. Your final salary slip is attached and replaces the provisional statement sent earlier.</p><p>${salary.note}</p><p>Regards,<br/>${employee.customer?.name || 'QB Suite'} HR Department</p>`,
            attachments: [{ filename: salary.fileName, content: salary.buffer, contentType: 'application/pdf' }],
          });
          return { status: 'SENT' as const };
        });
      }
      if (settings.whatsappEnabled) {
        await this.sendChannel(customerId, employee, salary.id, 'WHATSAPP', 'MONTHLY_SALARY', `salary-final-wa:${customerId}:${employee.id}:${year}:${month}:v${version}`, async () => {
          if (!employee.whatsappReportsOptIn) return { status: 'SKIPPED' as const, error: 'Employee has not opted in to WhatsApp HR reports' };
          if (!employee.phone) return { status: 'SKIPPED' as const, error: 'Employee phone is missing' };
          const result = await this.whatsappService?.sendDocumentMessage({ to: employee.phone, pdfBuffer: salary.buffer, filename: salary.fileName, caption: `Final salary slip for ${period}. ${salary.note}` });
          if (!result || result.skipped) return { status: 'SKIPPED' as const, error: result?.reason || 'WhatsApp is not configured' };
          if (!result.success) return { status: 'FAILED' as const, error: result.error || result.reason || 'WhatsApp delivery failed' };
          return { status: 'SENT' as const, messageId: result.messageId };
        });
      }
      if (settings.pushEnabled !== false) await this.pushFinalSalary(customerId, employee, salary, year, month);
    }
  }
}
