import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import * as ExcelJS from 'exceljs';
import { LeadStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { EmailTemplateService, PREDEFINED_SYSTEM_TEMPLATES, resolvePublicLogoUrl } from '../email/email-template.service';
import { renderEmailTemplate } from '../email/email-template.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { S3Service } from '../s3/s3.service';
import { NotificationService } from '../notification/notification.service';
import { isUserAdmin, isUserSuperAdmin } from '../../common/utils/role.util';
import {
  formatTimeInTimezone,
  getBusinessDate,
  getBusinessDayRange,
  BUSINESS_TIMEZONE,
} from '../../common/utils/timezone.util';
import { computeShiftHalfDayBreakdown } from '../leave/half-day-leave.util';
import {
  AdjustTelecallerRewardDto,
  AssignTelecallerTargetDto,
  RecordCallEventDto,
  ReverseTelecallerRewardDto,
  UpdateTelecallerTargetDto,
  UpsertRewardSlabsDto,
  UpsertTelecallerTargetPolicyDto,
} from './dto/telecaller-targets.dto';
import {
  TELECALLER_METRIC_CATALOG,
  CallOutcomeCounts,
  CallOutcomeStage,
  calculateTelecallerPerformance,
  classifyLegacyStatus,
  classifyStage,
  round2,
  summarizeCallOutcomes,
  summarizeDailyCallTarget,
} from './telecaller-targets.calculator';
import { renderDailyPerformancePdf } from './telecaller-performance-pdf';
import { applyExcelBranding } from '../../common/utils/report-branding.util';

const CALL_VERIFICATION_LIMITATION =
  'External telephony/dialer webhook is not configured; connected calls and durations rely on verified CRM call-log statuses rather than carrier CDR webhooks.';

@Injectable()
export class TelecallerTargetsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelecallerTargetsService.name);
  private retryTimer: NodeJS.Timeout | null = null;
  private scheduleTimer: NodeJS.Timeout | null = null;
  private startupRecoveryTimer: NodeJS.Timeout | null = null;
  private retryBusy = false;
  private scheduleBusy = false;
  private rolloverBusy = false;
  private dayCloseStartedFor: string | null = null;
  private rolledOverDate: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly whatsappService?: WhatsappService,
    @Optional() private readonly s3Service?: S3Service,
    @Optional() private readonly notificationService?: NotificationService,
    @Optional() private readonly emailTemplateService?: EmailTemplateService,
  ) {}

  onModuleInit() {
    this.retryTimer = setInterval(() => {
      this.processPendingReportRetries().catch((err) =>
        this.logger.warn(`Telecaller report retry tick failed: ${err?.message}`),
      );
    }, 5 * 60_000);

    this.scheduleTimer = setInterval(() => {
      this.checkAndRunScheduledDailyReports().catch((err) =>
        this.logger.warn(`Telecaller 10PM scheduler tick failed: ${err?.message}`),
      );
      this.checkAndRunDayRollover().catch((err) =>
        this.logger.warn(`Telecaller day rollover tick failed: ${err?.message}`),
      );
    }, 60_000);

    // Recover missed scheduled runs after server restart
    this.startupRecoveryTimer = setTimeout(() => {
      this.checkAndRunScheduledDailyReports().catch((err) =>
        this.logger.warn(`Telecaller startup schedule recovery failed: ${err?.message}`),
      );
      this.checkAndRunDayRollover().catch((err) =>
        this.logger.warn(`Telecaller startup rollover recovery failed: ${err?.message}`),
      );
    }, 10_000);
  }

  onModuleDestroy() {
    if (this.retryTimer) clearInterval(this.retryTimer);
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
    if (this.startupRecoveryTimer) clearTimeout(this.startupRecoveryTimer);
  }

  private async resolveCustomerId(user: any, customerId?: number | string): Promise<number> {
    // Only a super admin may choose another company; everyone else is pinned to their own.
    const own = Number(user?.customerId);
    if (!isUserSuperAdmin(user) && Number.isInteger(own) && own > 0) return own;
    const parsed = Number(customerId ?? user?.customerId);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
    const customer = await this.prisma.customer.findFirst({
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return customer?.id || 1;
  }

  private async resolveEmployeeForUser(user: any, customerId: number) {
    if (user?.id) {
      // A login can be linked to more than one employee row (e.g. a re-hire). Use the active,
      // most recent one so the app always reads the same employee the admin assigns targets to.
      const include = { shift: true, department: true, designation: true } as const;
      const byUser =
        (await this.prisma.employee.findFirst({ where: { userId: Number(user.id), customerId, status: 'ACTIVE' }, include, orderBy: { id: 'desc' } })) ??
        (await this.prisma.employee.findFirst({ where: { userId: Number(user.id), customerId }, include, orderBy: { id: 'desc' } }));
      if (byUser) return byUser;
    }
    if (user?.employeeId) {
      const byId = await this.prisma.employee.findFirst({
        where: { id: Number(user.employeeId), customerId },
        include: { shift: true, department: true, designation: true },
      });
      if (byId && (!user?.id || !byId.userId || byId.userId === Number(user.id))) {
        return byId;
      }
    }
    return null;
  }

  private metricLabelFor(key: string, customLabel?: string): string {
    if (customLabel?.trim()) return customLabel.trim();
    const found = TELECALLER_METRIC_CATALOG.find((m) => m.key === key);
    return found ? found.label : key.replace(/_/g, ' ');
  }

  getMetricCatalog() {
    return TELECALLER_METRIC_CATALOG;
  }

  async getPolicy(user: any, customerId?: number | string) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const existing = await this.prisma.telecallerTargetPolicy.findFirst({ where: { customerId: numCustomerId, employeeId: null, departmentId: null } });
    return (
      existing || {
        customerId: numCustomerId,
        adjustForHalfDayLeave: true,
        excludeFullDayLeave: true,
        excludeHolidays: true,
        excludeWeeklyOff: true,
        autoSendOnFinalPunchOut: false,
        reportDeliveryTime: '22:00',
        reportTimezone: 'Asia/Kolkata',
        poorThresholdPct: 70,
        goodThresholdPct: 100,
        emailEnabled: true,
        whatsappEnabled: true,
        pushEnabled: true,
        emailTemplateKey: null,
        emailSubjectTemplate: 'Daily Performance Report - {{employeeName}} ({{reportDate}})',
        emailTemplatePoor: 'daily_performance_poor',
        emailTemplateAverage: 'daily_performance_average',
        emailTemplateGood: 'daily_performance_good',
        whatsappTemplateName: null,
        whatsappTemplatePoor: 'daily_performance_poor',
        whatsappTemplateAverage: 'daily_performance_average',
        whatsappTemplateGood: 'daily_performance_good',
        whatsappLanguageCode: 'en_US',
        whatsappVariableMapping: {
          '1': 'employeeName',
          '2': 'reportDate',
          '3': 'overallScore',
        },
        pushTitlePoor: '🚨 Poor Performance',
        pushBodyPoor:
          'You achieved {{achievement}}% of your daily target. Your target is incomplete. Check WhatsApp and Email for your detailed report.',
        pushTitleAverage: '⭐ Average Performance',
        pushBodyAverage:
          'You achieved {{achievement}}% of your daily target. Keep improving! Check WhatsApp and Email for your detailed report.',
        pushTitleGood: '🏆 Target Achieved!',
        pushBodyGood:
          'Congratulations! You completed {{achievement}}% of your target and earned {{points}} points worth ₹{{incentive}}. Check WhatsApp and Email for details.',
        maxRetryAttempts: 3,
        connectedStageId: null,
        inquiryStageId: null,
        visitStageId: null,
        rewardsEnabled: true,
        rewardPointsPerDay: 0,
        pointsPerRupee: 10,
        conversionInrAmount: 1,
        employeeId: null,
        departmentId: null,
        rewardEligibilityMode: 'ALL_MANDATORY',
        rewardEffectiveDate: null,
        minWithdrawalAmount: 100,
        maxWithdrawalAmount: 50000,
        withdrawalTerms:
          'Withdrawals are verified by HR/Accounts and settled via registered Bank Account or UPI. Pending and approved requests are reserved and excluded from monthly payroll.',
      }
    );
  }

  async listRewardPolicies(user: any, customerId?: number | string) {
    const tenantId = await this.resolveCustomerId(user, customerId);
    return this.prisma.telecallerTargetPolicy.findMany({
      where: { customerId: tenantId }, orderBy: [{ departmentId: 'asc' }, { employeeId: 'asc' }],
    });
  }

  async resolveRewardPolicy(customerId: number, employeeId: number) {
    const employee = await this.prisma.employee?.findFirst?.({ where: { id: employeeId, customerId }, select: { departmentId: true } });
    const rows = await this.prisma.telecallerTargetPolicy.findMany({
      where: { customerId, OR: [{ employeeId }, ...(employee?.departmentId ? [{ departmentId: employee.departmentId }] : []), { employeeId: null, departmentId: null }] },
    });
    const active = (p: any) => p && p.rewardsEnabled !== false && (!p.rewardEffectiveDate || getBusinessDate(new Date(p.rewardEffectiveDate)) <= getBusinessDate(new Date()));
    return (rows.find((p: any) => p.employeeId === employeeId && active(p))
      || rows.find((p: any) => p.departmentId === employee?.departmentId && active(p))
      || rows.find((p: any) => p.employeeId == null && p.departmentId == null && active(p))
      || rows.find((p: any) => p.employeeId == null && p.departmentId == null)
      || await this.getPolicy({ customerId }, customerId));
  }

  async upsertScopedPolicy(user: any, customerId: number | string | undefined, dto: UpsertTelecallerTargetPolicyDto) {
    const tenantId = await this.resolveCustomerId(user, customerId);
    if (dto.employeeId != null && !(await this.prisma.employee.findFirst({ where: { id: dto.employeeId, customerId: tenantId } }))) throw new BadRequestException('Employee does not belong to this company.');
    if (dto.departmentId != null && !(await this.prisma.department.findFirst({ where: { id: dto.departmentId, customerId: tenantId } }))) throw new BadRequestException('Department does not belong to this company.');
    const selector = dto.employeeId != null
      ? { customerId: tenantId, employeeId: dto.employeeId }
      : { customerId: tenantId, employeeId: null, departmentId: dto.departmentId ?? null };
    const data: any = { customerId: tenantId, employeeId: dto.employeeId ?? null, departmentId: dto.employeeId != null ? null : dto.departmentId ?? null };
    const fields = ['rewardsEnabled','rewardPointsPerDay','pointsPerRupee','conversionInrAmount','rewardEligibilityMode','rewardEffectiveDate','minConnectedCalls','maxConnectedCalls'];
    for (const field of fields) if ((dto as any)[field] !== undefined) data[field] = field === 'rewardEffectiveDate' && (dto as any)[field] ? new Date((dto as any)[field]) : (dto as any)[field];
    if (data.pointsPerRupee !== undefined && (!Number.isFinite(Number(data.pointsPerRupee)) || Number(data.pointsPerRupee) <= 0)) throw new BadRequestException('Conversion points must be greater than zero.');
    if (data.conversionInrAmount !== undefined && (!Number.isFinite(Number(data.conversionInrAmount)) || Number(data.conversionInrAmount) <= 0)) throw new BadRequestException('Conversion INR amount must be greater than zero.');
    const existing = await this.prisma.telecallerTargetPolicy.findFirst({ where: selector });
    return existing
      ? this.prisma.telecallerTargetPolicy.update({ where: { id: existing.id }, data })
      : this.prisma.telecallerTargetPolicy.create({ data: { ...data, adjustForHalfDayLeave: true, excludeFullDayLeave: true, excludeHolidays: true, excludeWeeklyOff: true } });
  }

  async upsertBulkRewardPolicy(user: any, customerId: number | string | undefined, dto: any) {
    const tenantId = await this.resolveCustomerId(user, customerId);
    const ids: number[] = Array.from(new Set<number>((dto.employeeIds || []).map((id: any) => Number(id))));
    if (!ids.length) throw new BadRequestException('Select at least one employee.');
    const employees = await this.prisma.employee.findMany({ where: { customerId: tenantId, id: { in: ids } }, select: { id: true } });
    if (employees.length !== ids.length) throw new BadRequestException('All employees must belong to this company.');
    return this.prisma.$transaction(async tx => Promise.all(ids.map(async employeeId => {
      const where = { customerId: tenantId, employeeId };
      const update: any = { rewardPointsPerDay: dto.rewardPointsPerDay, pointsPerRupee: dto.pointsPerRupee, conversionInrAmount: dto.conversionInrAmount, rewardEffectiveDate: new Date(dto.effectiveDate), rewardsEnabled: dto.rewardsEnabled };
      const existing = await tx.telecallerTargetPolicy.findFirst({ where });
      return existing ? tx.telecallerTargetPolicy.update({ where: { id: existing.id }, data: update }) : tx.telecallerTargetPolicy.create({ data: { ...where, departmentId: null, ...update, adjustForHalfDayLeave: true, excludeFullDayLeave: true, excludeHolidays: true, excludeWeeklyOff: true } });
    })));
  }

  async upsertPolicy(user: any, customerId: number | string | undefined, dto: UpsertTelecallerTargetPolicyDto) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    for (const stageId of [dto.connectedStageId, dto.inquiryStageId, dto.visitStageId]) {
      if (stageId != null && !(await this.findUsableStage(numCustomerId, stageId))) {
        throw new BadRequestException('Selected lead stage does not exist for this company.');
      }
    }
    const existingDefault = await this.prisma.telecallerTargetPolicy.findFirst({ where: { customerId: numCustomerId, employeeId: null, departmentId: null } });
    const defaultData: any = {
      create: {
        customerId: numCustomerId,
        adjustForHalfDayLeave: dto.adjustForHalfDayLeave ?? true,
        excludeFullDayLeave: dto.excludeFullDayLeave ?? true,
        excludeHolidays: dto.excludeHolidays ?? true,
        excludeWeeklyOff: dto.excludeWeeklyOff ?? true,
        autoSendOnFinalPunchOut: dto.autoSendOnFinalPunchOut ?? false,
        reportDeliveryTime: dto.reportDeliveryTime ?? '22:00',
        reportTimezone: dto.reportTimezone ?? 'Asia/Kolkata',
        poorThresholdPct: dto.poorThresholdPct ?? 70,
        goodThresholdPct: dto.goodThresholdPct ?? 100,
        emailEnabled: dto.emailEnabled ?? true,
        whatsappEnabled: dto.whatsappEnabled ?? true,
        pushEnabled: dto.pushEnabled ?? true,
        emailTemplateKey: dto.emailTemplateKey ?? null,
        emailSubjectTemplate: dto.emailSubjectTemplate ?? null,
        emailTemplatePoor: dto.emailTemplatePoor ?? 'daily_performance_poor',
        emailTemplateAverage: dto.emailTemplateAverage ?? 'daily_performance_average',
        emailTemplateGood: dto.emailTemplateGood ?? 'daily_performance_good',
        whatsappTemplateName: dto.whatsappTemplateName ?? null,
        whatsappTemplatePoor: dto.whatsappTemplatePoor ?? 'daily_performance_poor',
        whatsappTemplateAverage: dto.whatsappTemplateAverage ?? 'daily_performance_average',
        whatsappTemplateGood: dto.whatsappTemplateGood ?? 'daily_performance_good',
        whatsappLanguageCode: dto.whatsappLanguageCode ?? 'en_US',
        whatsappVariableMapping: dto.whatsappVariableMapping ?? undefined,
        pushTitlePoor: dto.pushTitlePoor ?? null,
        pushBodyPoor: dto.pushBodyPoor ?? null,
        pushTitleAverage: dto.pushTitleAverage ?? null,
        pushBodyAverage: dto.pushBodyAverage ?? null,
        pushTitleGood: dto.pushTitleGood ?? null,
        pushBodyGood: dto.pushBodyGood ?? null,
        maxRetryAttempts: dto.maxRetryAttempts ?? 3,
        connectedStageId: dto.connectedStageId ?? null,
        inquiryStageId: dto.inquiryStageId ?? null,
        visitStageId: dto.visitStageId ?? null,
        rewardsEnabled: dto.rewardsEnabled ?? true,
        rewardPointsPerDay: dto.rewardPointsPerDay ?? 0,
        pointsPerRupee: dto.pointsPerRupee ?? 10,
        conversionInrAmount: dto.conversionInrAmount ?? 1,
        rewardEligibilityMode: dto.rewardEligibilityMode ?? 'ALL_MANDATORY',
        rewardEffectiveDate: dto.rewardEffectiveDate ? new Date(dto.rewardEffectiveDate) : null,
        minWithdrawalAmount: dto.minWithdrawalAmount ?? 100,
        maxWithdrawalAmount: dto.maxWithdrawalAmount ?? 50000,
        withdrawalTerms: dto.withdrawalTerms ?? null,
      },
      update: {
        ...(dto.adjustForHalfDayLeave !== undefined ? { adjustForHalfDayLeave: dto.adjustForHalfDayLeave } : {}),
        ...(dto.excludeFullDayLeave !== undefined ? { excludeFullDayLeave: dto.excludeFullDayLeave } : {}),
        ...(dto.excludeHolidays !== undefined ? { excludeHolidays: dto.excludeHolidays } : {}),
        ...(dto.excludeWeeklyOff !== undefined ? { excludeWeeklyOff: dto.excludeWeeklyOff } : {}),
        ...(dto.autoSendOnFinalPunchOut !== undefined ? { autoSendOnFinalPunchOut: dto.autoSendOnFinalPunchOut } : {}),
        ...(dto.reportDeliveryTime !== undefined ? { reportDeliveryTime: dto.reportDeliveryTime } : {}),
        ...(dto.reportTimezone !== undefined ? { reportTimezone: dto.reportTimezone } : {}),
        ...(dto.poorThresholdPct !== undefined ? { poorThresholdPct: dto.poorThresholdPct } : {}),
        ...(dto.goodThresholdPct !== undefined ? { goodThresholdPct: dto.goodThresholdPct } : {}),
        ...(dto.emailEnabled !== undefined ? { emailEnabled: dto.emailEnabled } : {}),
        ...(dto.whatsappEnabled !== undefined ? { whatsappEnabled: dto.whatsappEnabled } : {}),
        ...(dto.pushEnabled !== undefined ? { pushEnabled: dto.pushEnabled } : {}),
        ...(dto.emailTemplateKey !== undefined ? { emailTemplateKey: dto.emailTemplateKey } : {}),
        ...(dto.emailSubjectTemplate !== undefined ? { emailSubjectTemplate: dto.emailSubjectTemplate } : {}),
        ...(dto.emailTemplatePoor !== undefined ? { emailTemplatePoor: dto.emailTemplatePoor } : {}),
        ...(dto.emailTemplateAverage !== undefined ? { emailTemplateAverage: dto.emailTemplateAverage } : {}),
        ...(dto.emailTemplateGood !== undefined ? { emailTemplateGood: dto.emailTemplateGood } : {}),
        ...(dto.whatsappTemplateName !== undefined ? { whatsappTemplateName: dto.whatsappTemplateName } : {}),
        ...(dto.whatsappTemplatePoor !== undefined ? { whatsappTemplatePoor: dto.whatsappTemplatePoor } : {}),
        ...(dto.whatsappTemplateAverage !== undefined ? { whatsappTemplateAverage: dto.whatsappTemplateAverage } : {}),
        ...(dto.whatsappTemplateGood !== undefined ? { whatsappTemplateGood: dto.whatsappTemplateGood } : {}),
        ...(dto.whatsappLanguageCode !== undefined ? { whatsappLanguageCode: dto.whatsappLanguageCode } : {}),
        ...(dto.whatsappVariableMapping !== undefined ? { whatsappVariableMapping: dto.whatsappVariableMapping } : {}),
        ...(dto.pushTitlePoor !== undefined ? { pushTitlePoor: dto.pushTitlePoor } : {}),
        ...(dto.pushBodyPoor !== undefined ? { pushBodyPoor: dto.pushBodyPoor } : {}),
        ...(dto.pushTitleAverage !== undefined ? { pushTitleAverage: dto.pushTitleAverage } : {}),
        ...(dto.pushBodyAverage !== undefined ? { pushBodyAverage: dto.pushBodyAverage } : {}),
        ...(dto.pushTitleGood !== undefined ? { pushTitleGood: dto.pushTitleGood } : {}),
        ...(dto.pushBodyGood !== undefined ? { pushBodyGood: dto.pushBodyGood } : {}),
        ...(dto.maxRetryAttempts !== undefined ? { maxRetryAttempts: dto.maxRetryAttempts } : {}),
        ...(dto.connectedStageId !== undefined ? { connectedStageId: dto.connectedStageId } : {}),
        ...(dto.inquiryStageId !== undefined ? { inquiryStageId: dto.inquiryStageId } : {}),
        ...(dto.visitStageId !== undefined ? { visitStageId: dto.visitStageId } : {}),
        ...(dto.rewardsEnabled !== undefined ? { rewardsEnabled: dto.rewardsEnabled } : {}),
        ...(dto.rewardPointsPerDay !== undefined ? { rewardPointsPerDay: dto.rewardPointsPerDay } : {}),
        ...(dto.pointsPerRupee !== undefined ? { pointsPerRupee: dto.pointsPerRupee } : {}),
        ...(dto.conversionInrAmount !== undefined ? { conversionInrAmount: dto.conversionInrAmount } : {}),
        ...(dto.rewardEligibilityMode !== undefined ? { rewardEligibilityMode: dto.rewardEligibilityMode } : {}),
        ...(dto.rewardEffectiveDate !== undefined ? { rewardEffectiveDate: dto.rewardEffectiveDate ? new Date(dto.rewardEffectiveDate) : null } : {}),
        ...(dto.minWithdrawalAmount !== undefined ? { minWithdrawalAmount: dto.minWithdrawalAmount } : {}),
        ...(dto.maxWithdrawalAmount !== undefined ? { maxWithdrawalAmount: dto.maxWithdrawalAmount } : {}),
        ...(dto.withdrawalTerms !== undefined ? { withdrawalTerms: dto.withdrawalTerms } : {}),
      },
    };
    return existingDefault
      ? this.prisma.telecallerTargetPolicy.update({ where: { id: existingDefault.id }, data: defaultData.update })
      : this.prisma.telecallerTargetPolicy.create({ data: defaultData.create });
  }

  async getRewardSlabs(user: any, customerId?: number | string, employeeId?: number, departmentId?: number) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    let scope: any = { employeeId: null, departmentId: null };
    if (departmentId) {
      if (!(await this.prisma.department.findFirst({ where: { id: departmentId, customerId: numCustomerId } }))) throw new BadRequestException('Department does not belong to this company.');
      scope = { employeeId: null, departmentId };
      return { success: true, data: await this.prisma.telecallerRewardSlab.findMany({ where: { customerId: numCustomerId, isActive: true, ...scope }, orderBy: [{ sortOrder: 'asc' }, { minCalls: 'asc' }] }) };
    }
    if (employeeId) {
      const employee = await this.prisma.employee.findFirst({ where: { id: employeeId, customerId: numCustomerId }, select: { departmentId: true } });
      const scoped = await this.prisma.telecallerRewardSlab.findMany({ where: { customerId: numCustomerId, isActive: true, employeeId } });
      if (scoped.length) return { success: true, data: scoped };
      if (employee?.departmentId) {
        const dept = await this.prisma.telecallerRewardSlab.findMany({ where: { customerId: numCustomerId, isActive: true, departmentId: employee.departmentId, employeeId: null } });
        if (dept.length) return { success: true, data: dept };
      }
    }
    const rows = await this.prisma.telecallerRewardSlab.findMany({ where: { customerId: numCustomerId, isActive: true, ...scope }, orderBy: [{ sortOrder: 'asc' }, { minCalls: 'asc' }] });
    if (rows.length === 0 && !departmentId) {
      return {
        success: true,
        data: [
          { id: 0, label: '100% of Target', thresholdPct: 100, minCalls: 120, maxCalls: 120, rewardPoints: 100, sortOrder: 1, isActive: true },
          { id: 0, label: '125% of Target', thresholdPct: 125, minCalls: 121, maxCalls: 150, rewardPoints: 150, sortOrder: 2, isActive: true },
          { id: 0, label: '150% of Target', thresholdPct: 150, minCalls: 151, maxCalls: 200, rewardPoints: 250, sortOrder: 3, isActive: true },
          { id: 0, label: '175% of Target', thresholdPct: 175, minCalls: 201, maxCalls: null, rewardPoints: 400, sortOrder: 4, isActive: true },
        ],
      };
    }
    return { success: true, data: rows };
  }

  /** Percent-of-target slabs, turned into call counts for one employee. Call-count slabs are not used. */
  private slabsForTarget(slabs: any[], callTarget: number, totalCalls: number) {
    const rows = slabs
      .filter((s) => Number(s.thresholdPct) > 0)
      .sort((a, b) => Number(a.thresholdPct) - Number(b.thresholdPct))
      .map((s) => ({
        id: s.id,
        thresholdPct: Number(s.thresholdPct),
        rewardPoints: Number(s.rewardPoints || 0),
        minCalls: callTarget > 0 ? Math.max(1, Math.ceil((callTarget * Number(s.thresholdPct)) / 100 - 1e-9)) : null,
      }));
    let current = -1;
    rows.forEach((row, index) => {
      if (row.minCalls !== null && totalCalls >= row.minCalls) current = index;
    });
    return rows.map((row, index) => ({
      ...row,
      label:
        row.minCalls === null
          ? `${row.thresholdPct}% of target`
          : `${row.minCalls}${index === rows.length - 1 ? '+' : ''} Calls (${row.thresholdPct}%)`,
      isCurrent: index === current,
    }));
  }

  async upsertRewardSlabs(user: any, customerId: number | string | undefined, dto: UpsertRewardSlabsDto) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const slabs = Array.isArray(dto.slabs) ? dto.slabs : [];
    const thresholds = slabs.map((s) => Number(s.thresholdPct));
    if (thresholds.some((t) => !Number.isFinite(t) || t <= 0)) {
      throw new BadRequestException('Each reward slab needs a target percentage greater than 0.');
    }
    if (new Set(thresholds).size !== thresholds.length) {
      throw new BadRequestException('Two reward slabs cannot use the same target percentage.');
    }
    const saved = await this.prisma.$transaction(async (tx) => {
      const employeeId = (dto as any).employeeId ?? null;
      const departmentId = employeeId ? null : ((dto as any).departmentId ?? null);
      if (employeeId && !(await tx.employee.findFirst({ where: { id: employeeId, customerId: numCustomerId } }))) throw new BadRequestException('Employee does not belong to this company.');
      if (departmentId && !(await tx.department.findFirst({ where: { id: departmentId, customerId: numCustomerId } }))) throw new BadRequestException('Department does not belong to this company.');
      await tx.telecallerRewardSlab.updateMany({
        where: { customerId: numCustomerId, employeeId, departmentId, isActive: true },
        data: { isActive: false },
      });
      const created = [];
      const ordered = [...slabs].sort((a, b) => Number(a.thresholdPct) - Number(b.thresholdPct));
      for (let i = 0; i < ordered.length; i++) {
        const slab = ordered[i];
        const row = await tx.telecallerRewardSlab.create({
          data: {
            customerId: numCustomerId,
            employeeId,
            departmentId,
            label: String(slab.label || `${slab.thresholdPct}% of target`).trim(),
            thresholdPct: Number(slab.thresholdPct),
            minCalls: 0, // legacy column; call counts come from each employee's own target
            maxCalls: null,
            rewardPoints: Math.max(0, Math.round(Number(slab.rewardPoints) || 0)),
            sortOrder: i + 1,
            isActive: slab.isActive !== false,
          },
        });
        created.push(row);
      }
      return created;
    });
    return { success: true, data: saved };
  }

  private async computeAvailableWalletBalance(db: any, customerId: number, employeeId: number): Promise<number> {
    const policy = await this.resolveRewardPolicy(customerId, employeeId);
    const pointsPerRupee = Math.max(0.0001, Number(policy.pointsPerRupee ?? 10));
    const conversionInrAmount = Number(policy.conversionInrAmount ?? 1);
    const [ledgers, withdrawals] = await Promise.all([
      db.telecallerRewardLedger?.findMany
        ? db.telecallerRewardLedger.findMany({
            where: {
              customerId,
              employeeId,
              status: { in: ['PENDING', 'EARNED', 'INCLUDED_IN_PAYROLL', 'PAID', 'CREDITED'] },
            },
            select: { incentiveAmount: true, points: true, status: true },
          })
        : Promise.resolve([]),
      db.rewardWithdrawalRequest?.findMany
        ? db.rewardWithdrawalRequest.findMany({
            where: {
              customerId,
              employeeId,
              status: { in: ['PENDING', 'APPROVED', 'PROCESSING', 'PAID'] },
            },
            select: { amount: true },
          })
        : Promise.resolve([]),
    ]);

    let lifetimePaise = 0;
    let salaryPaise = 0;
    for (const row of ledgers) {
      const effectiveInr =
        Number(row.incentiveAmount || 0) > 0
          ? Number(row.incentiveAmount)
          : Number(row.points || 0) > 0
            ? (Number(row.points) * conversionInrAmount) / pointsPerRupee
            : 0;
      const p = Math.round(effectiveInr * 100);
      lifetimePaise += p;
      if (row.status === 'INCLUDED_IN_PAYROLL' || row.status === 'PAID') {
        salaryPaise += p;
      }
    }
    const withdrawalPaise = withdrawals.reduce(
      (sum: number, w: any) => sum + Math.round((Number(w.amount) || 0) * 100),
      0,
    );
    return Math.max(0, Math.round(lifetimePaise - salaryPaise - withdrawalPaise)) / 100;
  }

  private async evaluateAndCreditCallRewards(
    customerId: number,
    employeeId: number,
    businessDate: string,
    totalCalls: number,
    connectedCalls: number,
    callTarget: number,
    opts?: {
      allMandatoryCompleted?: boolean;
      assignedTargetSum?: number;
      actualAchievementSum?: number;
      achievementPct?: number;
      isFinalized?: boolean;
      creditToWallet?: boolean;
    },
  ) {
    const policy = await this.resolveRewardPolicy(customerId, employeeId);
    if (policy.rewardsEnabled === false) return null;
    if (policy.rewardEffectiveDate) {
      const effStr = getBusinessDate(new Date(policy.rewardEffectiveDate));
      if (businessDate < effStr) return null;
    }

    const { data: configured } = await this.getRewardSlabs({ customerId }, customerId, employeeId);
    const slabs = this.slabsForTarget(configured, callTarget, totalCalls);
    // Without a configured slab nothing is awarded, and nothing already recorded is touched.
    if (slabs.length === 0) return null;

    const matched = slabs.find((slab) => slab.isCurrent) ?? null;
    const mode = (policy.rewardEligibilityMode || 'ALL_MANDATORY').toUpperCase();
    const mandatoryMet = mode === 'CALL_TARGET_ONLY' || opts?.allMandatoryCompleted !== false;
    const points = matched && mandatoryMet ? matched.rewardPoints : 0;

    const idempotencyKey = `call_reward:${customerId}:${employeeId}:${businessDate}`;
    const existing = await this.prisma.telecallerRewardLedger.findUnique({
      where: { idempotencyKey },
    });
    if (existing && ['INCLUDED_IN_PAYROLL', 'PAID', 'REVERSED'].includes(existing.status)) {
      return existing;
    }

    if (points <= 0) {
      // A not-yet-earned reward must follow a raised target; earned rewards are never taken back here.
      if (existing && existing.status === 'PENDING' && existing.points > 0) {
        await this.prisma.telecallerRewardLedger.update({
          where: { idempotencyKey },
          data: { points: 0, incentiveAmount: 0, slabId: null, totalCalls, connectedCalls, assignedTarget: callTarget },
        });
      }
      return null;
    }

    const pointsPerRupee = Number(policy.pointsPerRupee ?? 0);
    const conversionInrAmount = Number(policy.conversionInrAmount ?? 1);
    if (!(pointsPerRupee > 0) || !(conversionInrAmount > 0)) return null;
    const incentiveAmount = round2((points * conversionInrAmount) / pointsPerRupee);
    const payrollYear = Number(businessDate.slice(0, 4));
    const payrollMonth = Number(businessDate.slice(5, 7));
    const title = matched!.thresholdPct > 100 ? 'Extra Calls Bonus' : 'Daily Call Target Completed';

    const nextStatus =
      opts?.creditToWallet || opts?.isFinalized || existing?.status === 'EARNED' ? 'EARNED' : 'PENDING';

    if (!opts?.creditToWallet) {
      return this.prisma.telecallerRewardLedger.upsert({
        where: { idempotencyKey },
        create: {
          customerId,
          employeeId,
          businessDate,
          title,
          totalCalls,
          connectedCalls,
          assignedTarget: opts?.assignedTargetSum ?? callTarget,
          actualAchievement: opts?.actualAchievementSum ?? totalCalls,
          achievementPct: opts?.achievementPct ?? (callTarget > 0 ? round2((totalCalls / callTarget) * 100) : 100),
          points,
          pointsPerRupee,
          conversionInrAmount,
          incentiveAmount,
          status: nextStatus,
          slabId: matched!.id,
          payrollMonth,
          payrollYear,
          idempotencyKey,
        },
        update: {
          title,
          totalCalls,
          connectedCalls,
          assignedTarget: opts?.assignedTargetSum ?? callTarget,
          actualAchievement: opts?.actualAchievementSum ?? totalCalls,
          achievementPct: opts?.achievementPct ?? (callTarget > 0 ? round2((totalCalls / callTarget) * 100) : 100),
          points,
          pointsPerRupee,
          conversionInrAmount,
          incentiveAmount,
          status: nextStatus,
          slabId: matched!.id,
        },
      });
    }

    const { ledger, creditedDelta } = await this.prisma.$transaction(async (tx) => {
      const upserted = await tx.telecallerRewardLedger.upsert({
        where: { idempotencyKey },
        create: {
          customerId,
          employeeId,
          businessDate,
          title,
          totalCalls,
          connectedCalls,
          assignedTarget: opts?.assignedTargetSum ?? callTarget,
          actualAchievement: opts?.actualAchievementSum ?? totalCalls,
          achievementPct: opts?.achievementPct ?? (callTarget > 0 ? round2((totalCalls / callTarget) * 100) : 100),
          points,
          pointsPerRupee,
          conversionInrAmount,
          incentiveAmount,
          status: nextStatus,
          slabId: matched!.id,
          payrollMonth,
          payrollYear,
          idempotencyKey,
        },
        update: {
          title,
          totalCalls,
          connectedCalls,
          assignedTarget: opts?.assignedTargetSum ?? callTarget,
          actualAchievement: opts?.actualAchievementSum ?? totalCalls,
          achievementPct: opts?.achievementPct ?? (callTarget > 0 ? round2((totalCalls / callTarget) * 100) : 100),
          points,
          pointsPerRupee,
          conversionInrAmount,
          incentiveAmount,
          status: nextStatus,
          slabId: matched!.id,
        },
      });

      const existingTxns = await tx.rewardWalletTransaction.findMany({
        where: {
          customerId,
          employeeId,
          type: 'EARNED',
          referenceType: 'TELECALLER_REWARD_LEDGER',
          referenceId: upserted.id,
        },
        select: { amount: true, points: true },
      });

      const alreadyAmount = round2(existingTxns.reduce((s, r) => s + Number(r.amount || 0), 0));
      const alreadyPoints = existingTxns.reduce((s, r) => s + Number(r.points || 0), 0);
      const deltaAmount = round2(incentiveAmount - alreadyAmount);
      const deltaPoints = Math.max(0, points - alreadyPoints);

      if (deltaAmount > 0 || deltaPoints > 0) {
        const balanceAfter = await this.computeAvailableWalletBalance(tx, customerId, employeeId);
        await tx.rewardWalletTransaction.create({
          data: {
            customerId,
            employeeId,
            type: 'EARNED',
            amount: deltaAmount,
            points: deltaPoints,
            balanceAfter,
            referenceType: 'TELECALLER_REWARD_LEDGER',
            referenceId: upserted.id,
            description:
              alreadyAmount > 0
                ? `End-of-day reward reconciliation (${businessDate}): +${deltaPoints} pts (₹${deltaAmount.toFixed(2)})`
                : `Daily reward credited (${businessDate}): ${deltaPoints} pts (₹${deltaAmount.toFixed(2)})`,
          },
        });
        return {
          ledger: upserted,
          creditedDelta: { points: deltaPoints, amount: deltaAmount, balanceAfter },
        };
      }

      return { ledger: upserted, creditedDelta: null };
    });

    if (creditedDelta && this.notificationService) {
      const emp = await this.prisma.employee.findUnique({
        where: { id: employeeId },
        select: { userId: true },
      });
      if (emp?.userId) {
        await this.notificationService
          .sendPushNotification({
            userId: emp.userId,
            customerId,
            title: '🎉 Reward Credited!',
            body: `Congratulations! You earned ${creditedDelta.points} reward points worth ₹${creditedDelta.amount.toFixed(2)}. Your reward has been credited to your wallet.`,
            type: 'REWARD_WALLET_CREDIT',
            data: {
              type: 'REWARD_WALLET_CREDIT',
              route: '/rewards-wallet',
              businessDate,
              points: String(creditedDelta.points),
              amount: creditedDelta.amount.toFixed(2),
              balanceAfter: creditedDelta.balanceAfter.toFixed(2),
            },
          })
          .catch((err) => this.logger.warn(`Wallet credit push failed for emp=${employeeId}: ${err?.message}`));
      }
    }

    return ledger;
  }

  private async getMonthlyRewardSummary(customerId: number, employeeId: number, businessDate: string) {
    const payrollYear = Number(businessDate.slice(0, 4));
    const payrollMonth = Number(businessDate.slice(5, 7));
    const rows = await this.prisma.telecallerRewardLedger.findMany({
      where: {
        customerId,
        employeeId,
        payrollYear,
        payrollMonth,
        status: { not: 'REVERSED' },
      },
    });
    const monthlyPoints = rows.reduce((s, r) => s + Number(r.points || 0), 0);
    const monthlyIncentive = round2(rows.reduce((s, r) => s + Number(r.incentiveAmount || 0), 0));
    const paidIncentive = round2(
      rows.filter((r) => r.status === 'PAID').reduce((s, r) => s + Number(r.incentiveAmount || 0), 0),
    );
    const pendingIncentive = round2(
      rows
        .filter((r) => ['PENDING', 'EARNED', 'INCLUDED_IN_PAYROLL', 'CREDITED'].includes(r.status))
        .reduce((s, r) => s + Number(r.incentiveAmount || 0), 0),
    );
    const completedTargetDays = new Set(
      rows.filter((r) => !r.isAdjustment && Number(r.points) > 0).map((r) => r.businessDate),
    ).size;
    return { monthlyPoints, monthlyIncentive, paidIncentive, pendingIncentive, completedTargetDays };
  }

  async adjustReward(user: any, customerId: number | string | undefined, dto: AdjustTelecallerRewardDto) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    if (!dto.reason?.trim()) throw new BadRequestException('Adjustment reason is required');
    const policy = await this.resolveRewardPolicy(numCustomerId, Number(dto.employeeId));
    const pointsPerRupee = Math.max(0.0001, Number(policy.pointsPerRupee ?? 10));
    const conversionInrAmount = Number(policy.conversionInrAmount ?? 1);
    const incentiveAmount =
      dto.incentiveAmount !== undefined ? round2(dto.incentiveAmount) : round2((dto.points * conversionInrAmount) / pointsPerRupee);
    const payrollYear = Number(dto.businessDate.slice(0, 4));
    const payrollMonth = Number(dto.businessDate.slice(5, 7));

    const entry = await this.prisma.telecallerRewardLedger.create({
      data: {
        customerId: numCustomerId,
        employeeId: Number(dto.employeeId),
        businessDate: dto.businessDate,
        title: 'Admin Reward Adjustment',
        points: Number(dto.points),
        pointsPerRupee,
        conversionInrAmount,
        incentiveAmount,
        status: 'EARNED',
        payrollMonth,
        payrollYear,
        isAdjustment: true,
        adjustmentReason: dto.reason.trim(),
        updatedById: user?.id ? Number(user.id) : null,
        idempotencyKey: `reward_adj:${numCustomerId}:${dto.employeeId}:${Date.now()}`,
      },
    });

    if ((this.prisma as any).auditLog?.create) {
      await (this.prisma as any).auditLog.create({
        data: {
          customerId: numCustomerId,
          userId: user?.id || null,
          userName: `${user?.firstName || ''} ${user?.lastName || ''}`.trim() || user?.email || 'Admin',
          userRole: user?.role || 'ADMIN',
          source: 'ADMIN_PANEL',
          action: 'ADJUST',
          module: 'TelecallerRewards',
          entityType: 'TelecallerRewardLedger',
          entityId: String(entry.id),
          description: `Adjusted reward by ${dto.points} pts (₹${incentiveAmount}) for emp #${dto.employeeId}: ${dto.reason.trim()}`,
          details: entry as any,
        },
      }).catch(() => {});
    }
    return { success: true, data: entry };
  }

  async reverseReward(user: any, customerId: number | string | undefined, id: number, dto: ReverseTelecallerRewardDto) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    if (!dto.reason?.trim()) throw new BadRequestException('Reversal reason is required');
    const existing = await this.prisma.telecallerRewardLedger.findFirst({
      where: { id, customerId: numCustomerId },
    });
    if (!existing) throw new NotFoundException(`Reward entry #${id} not found`);

    const updated = await this.prisma.telecallerRewardLedger.update({
      where: { id },
      data: {
        status: 'REVERSED',
        adjustmentReason: dto.reason.trim(),
        updatedById: user?.id ? Number(user.id) : null,
      },
    });

    if ((this.prisma as any).auditLog?.create) {
      await (this.prisma as any).auditLog.create({
        data: {
          customerId: numCustomerId,
          userId: user?.id || null,
          userName: `${user?.firstName || ''} ${user?.lastName || ''}`.trim() || user?.email || 'Admin',
          userRole: user?.role || 'ADMIN',
          source: 'ADMIN_PANEL',
          action: 'REVERSE',
          module: 'TelecallerRewards',
          entityType: 'TelecallerRewardLedger',
          entityId: String(id),
          description: `Reversed reward #${id} (${existing.points} pts / ₹${existing.incentiveAmount}): ${dto.reason.trim()}`,
        },
      }).catch(() => {});
    }
    return { success: true, data: updated };
  }

  async getMyDailyRewards(user: any, customerId?: number | string) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const employee = await this.resolveEmployeeForUser(user, numCustomerId);
    if (!employee) {
      throw new ForbiddenException('No employee profile is linked to this account.');
    }
    const policy = await this.resolveRewardPolicy(numCustomerId, employee.id);
    const { data: slabs } = await this.getRewardSlabs({ customerId: numCustomerId }, numCustomerId, employee.id);
    const pointsPerRupee = Number(policy.pointsPerRupee ?? 10);

    const businessDate = this.resolveShiftBusinessDate(new Date(), employee.shift);
    const { perf, stats, attendance } = await this.computeAndSaveDailySnapshot(
      numCustomerId,
      employee.id,
      businessDate,
    );

    const targetCalls = stats.dailyTarget;
    const totalCalls = stats.completedCalls;
    const connectedCalls = stats.connectedCalls;
    const progress = summarizeDailyCallTarget(targetCalls, totalCalls);
    const achievementPct = progress.achievementPct;
    const allMandatoryCompleted =
      perf.assignedTargetsCount > 0 && perf.completedTargetsCount === perf.assignedTargetsCount;
    // The card shows "Target Completed" from the call count alone; whether a reward
    // is earned still follows the employee's reward policy (all targets vs call target).
    const targetCompleted = progress.targetCompleted;
    const rewardEligible =
      (policy.rewardEligibilityMode || 'ALL_MANDATORY').toUpperCase() === 'CALL_TARGET_ONLY'
        ? targetCompleted
        : allMandatoryCompleted;

    const assignedTargetSum = perf.metrics
      .filter((m) => !m.excluded)
      .reduce((s, m) => s + Number(m.effectiveTarget || 0), 0);
    const actualAchievementSum = perf.metrics
      .filter((m) => !m.excluded)
      .reduce((s, m) => s + Number(m.actual || 0), 0);

    await this.evaluateAndCreditCallRewards(
      numCustomerId,
      employee.id,
      businessDate,
      totalCalls,
      connectedCalls,
      targetCalls,
      {
        allMandatoryCompleted,
        assignedTargetSum,
        actualAchievementSum,
        achievementPct: perf.overallScore,
        isFinalized: Boolean(attendance?.punchOut),
      },
    );

    const todayLedger = await this.prisma.telecallerRewardLedger.findFirst({
      where: { customerId: numCustomerId, employeeId: employee.id, businessDate, status: { not: 'REVERSED' } },
    });

    const monthly = await this.getMonthlyRewardSummary(numCustomerId, employee.id, businessDate);

    const history = await this.prisma.telecallerRewardLedger.findMany({
      where: {
        customerId: numCustomerId,
        employeeId: employee.id,
        OR: [{ points: { not: 0 } }, { isAdjustment: true }],
      },
      orderBy: [{ businessDate: 'desc' }, { createdAt: 'desc' }],
      take: 30,
    });

    return {
      success: true,
      data: {
        businessDate,
        timezone: BUSINESS_TIMEZONE,
        hasTargets: targetCalls > 0,
        targetCalls,
        exclusionReason: perf.exclusionReason,
        // ASSIGNED | NOT_ASSIGNED | WEEKLY_OFF | PUBLIC_HOLIDAY | APPROVED_FULL_DAY_LEAVE
        targetStatus: targetCalls > 0
          ? 'ASSIGNED'
          : ['WEEKLY_OFF', 'PUBLIC_HOLIDAY', 'APPROVED_FULL_DAY_LEAVE'].includes(String(perf.exclusionReason))
            ? perf.exclusionReason
            : 'NOT_ASSIGNED',
        assignedTarget: perf.metrics.find((metric) => metric.metricKey === 'OUTGOING_CALLS')?.baseTarget ?? null,
        // Why dailyTarget differs from assignedTarget today (null when it does not).
        targetAdjustment: (() => {
          const call = perf.metrics.find((metric) => metric.metricKey === 'OUTGOING_CALLS');
          if (!call || call.excluded || call.effectiveTarget === call.baseTarget) return null;
          return { reason: 'APPROVED_HALF_DAY_LEAVE', assignedTarget: call.baseTarget, effectiveTarget: call.effectiveTarget };
        })(),
        targetAssignmentId: perf.metrics.find((metric) => metric.metricKey === 'OUTGOING_CALLS')?.assignmentId ?? null,
        // Card metrics: DT, C, NC, L, C/NC/L, N.
        dailyTarget: targetCalls,
        connected: stats.connectedCalls,
        notConnected: stats.notConnectedCalls,
        lost: stats.lostCalls,
        completed: totalCalls,
        newStage: stats.newStageLeads,
        remaining: progress.remaining,
        achievementPct,
        targetCompleted,
        rewardEligible,
        // Kept for older app builds.
        totalCalls,
        connectedCalls,
        dialedCalls: stats.dialedCalls,
        todayInquiries: stats.inquiryLeads,
        todayVisits: stats.visitsScheduled,
        earnedPoints: todayLedger?.points ?? 0,
        earnedIncentive: todayLedger?.incentiveAmount ?? 0,
        rewardStatus: todayLedger?.status || 'NOT_ELIGIBLE',
        monthlyPoints: monthly.monthlyPoints,
        monthlyIncentive: monthly.monthlyIncentive,
        completedTargetDays: monthly.completedTargetDays,
        paidIncentive: monthly.paidIncentive,
        pendingIncentive: monthly.pendingIncentive,
        withdrawalEligibility: { minimumAmount: Number(policy.minWithdrawalAmount ?? 100) },
        pointsPerRupee,
        conversionInrAmount: Number(policy.conversionInrAmount ?? 1),
        conversionRate: { points: Number(policy.pointsPerRupee ?? 10), inr: Number(policy.conversionInrAmount ?? 1) },
        policyScope: policy.employeeId === employee.id ? 'EMPLOYEE' : policy.departmentId === employee.departmentId ? 'DEPARTMENT' : 'DEFAULT',
        minWithdrawalAmount: Number(policy.minWithdrawalAmount ?? 100),
        rewardsEnabled: policy.rewardsEnabled !== false,
        slabs: (() => {
          const pctSlabs = this.slabsForTarget(slabs, targetCalls, totalCalls);
          if (pctSlabs.length > 0) return pctSlabs;
          const legacy = slabs.filter((s: any) => Number(s.minCalls) > 0).sort((a: any, b: any) => Number(a.minCalls) - Number(b.minCalls));
          let cur = -1;
          legacy.forEach((s: any, i: number) => {
            if (totalCalls >= Number(s.minCalls) && (s.maxCalls == null || totalCalls <= Number(s.maxCalls))) cur = i;
          });
          return legacy.map((s: any, i: number) => ({
            id: s.id,
            label: s.label || (s.maxCalls ? `${s.minCalls} – ${s.maxCalls} Calls` : `${s.minCalls}+ Calls`),
            minCalls: Number(s.minCalls),
            maxCalls: s.maxCalls != null ? Number(s.maxCalls) : null,
            rewardPoints: Number(s.rewardPoints || 0),
            isCurrent: i === cur,
          }));
        })(),
        history,
        callVerificationLimitation: CALL_VERIFICATION_LIMITATION,
      },
    };
  }

  async getRewardHistory(
    user: any,
    customerId?: number | string,
    query?: { employeeId?: number; fromDate?: string; toDate?: string },
  ) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const admin = isUserAdmin(user);
    const selfEmp = await this.resolveEmployeeForUser(user, numCustomerId);
    const employeeId = admin && query?.employeeId ? Number(query.employeeId) : (!admin ? selfEmp?.id : undefined);

    const rows = await this.prisma.telecallerRewardLedger.findMany({
      where: {
        customerId: numCustomerId,
        ...(employeeId ? { employeeId } : {}),
        ...(query?.fromDate || query?.toDate
          ? {
              businessDate: {
                ...(query.fromDate ? { gte: query.fromDate } : {}),
                ...(query.toDate ? { lte: query.toDate } : {}),
              },
            }
          : {}),
      },
      orderBy: [{ businessDate: 'desc' }, { createdAt: 'desc' }],
      take: 100,
    });
    return { success: true, data: rows };
  }

  async assignTargets(user: any, customerId: number | string | undefined, dto: AssignTelecallerTargetDto) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const metricKey = dto.metricKey.trim().toUpperCase();
    const metricLabel = this.metricLabelFor(metricKey, dto.metricLabel);
    const periodType = 'DAILY';
    const effectiveDate = new Date(dto.effectiveDate);
    if (isNaN(effectiveDate.getTime())) {
      throw new BadRequestException('Invalid effectiveDate');
    }
    let expiryDate = dto.expiryDate
      ? /^\d{4}-\d{2}-\d{2}$/.test(String(dto.expiryDate).trim())
        ? new Date(`${String(dto.expiryDate).trim()}T23:59:59.999+05:30`)
        : new Date(dto.expiryDate)
      : null;
    // Older clients may still send recurrence=ONE_TIME. Keep its meaning (that
    // single day only) instead of silently turning it into a permanent target.
    if (!expiryDate && String(dto.recurrence || '').toUpperCase() === 'ONE_TIME') {
      expiryDate = getBusinessDayRange(getBusinessDate(effectiveDate)).end;
    }
    if (expiryDate && expiryDate < effectiveDate) {
      throw new BadRequestException('expiryDate cannot be before effectiveDate');
    }

    const targetsToCreate: Array<{ employeeId: number | null; departmentId: number | null }> = [];
    if (Array.isArray(dto.employeeIds) && dto.employeeIds.length > 0) {
      for (const empId of dto.employeeIds) {
        targetsToCreate.push({ employeeId: Number(empId), departmentId: null });
      }
    } else if (dto.employeeId) {
      targetsToCreate.push({ employeeId: Number(dto.employeeId), departmentId: null });
    } else if (dto.departmentId) {
      targetsToCreate.push({ employeeId: null, departmentId: Number(dto.departmentId) });
    } else {
      throw new BadRequestException('Provide employeeId, employeeIds, or departmentId');
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const rows = [];
      for (const scope of targetsToCreate) {
        // A new standing (open-ended) target replaces the scope's previous standing target for
        // this metric, so only one is ever active. Past days keep the old value via expiryDate.
        if (!expiryDate) {
          const newStart = getBusinessDate(effectiveDate);
          const previous = await tx.telecallerTargetAssignment.findMany({
            where: {
              customerId: numCustomerId,
              metricKey,
              isActive: true,
              expiryDate: null,
              ...(scope.employeeId ? { employeeId: scope.employeeId } : { employeeId: null, departmentId: scope.departmentId }),
            },
          });
          for (const old of previous) {
            const startsLater = getBusinessDate(new Date(old.effectiveDate)) >= newStart;
            const dayBefore = new Date(getBusinessDayRange(newStart).start.getTime() - 1);
            const updated = await tx.telecallerTargetAssignment.update({
              where: { id: old.id },
              data: startsLater ? { isActive: false } : { expiryDate: dayBefore },
            });
            await tx.telecallerTargetHistory.create({
              data: {
                assignmentId: old.id,
                customerId: numCustomerId,
                changedById: user?.id ? Number(user.id) : null,
                action: startsLater ? 'DEACTIVATED' : 'UPDATED',
                previousData: old as any,
                newData: updated as any,
                reason: `Superseded by new ${metricKey} target ${Number(dto.targetValue)} effective ${newStart}`,
              },
            });
          }
        }
        const assignment = await tx.telecallerTargetAssignment.create({
          data: {
            customerId: numCustomerId,
            employeeId: scope.employeeId,
            departmentId: scope.departmentId,
            metricKey,
            metricLabel,
            periodType,
            targetValue: Number(dto.targetValue),
            weightage: dto.weightage != null ? Number(dto.weightage) : null,
            effectiveDate,
            expiryDate,
            recurrence: 'RECURRING',
            isOverride: Boolean(dto.isOverride),
            isActive: true,
            assignedById: user?.id ? Number(user.id) : null,
            notes: dto.notes?.trim() || null,
          },
        });
        await tx.telecallerTargetHistory.create({
          data: {
            assignmentId: assignment.id,
            customerId: numCustomerId,
            changedById: user?.id ? Number(user.id) : null,
            action: dto.isOverride ? 'OVERRIDE_SET' : 'CREATED',
            previousData: undefined,
            newData: assignment as any,
            reason: dto.notes?.trim() || 'Target assigned',
          },
        });
        rows.push(assignment);
      }
      return rows;
    });

    this.refreshSnapshotsForTargetScope(numCustomerId, created.map((c) => ({ employeeId: c.employeeId, departmentId: c.departmentId }))).catch(() => {});
    return { success: true, count: created.length, data: created };
  }

  private async refreshSnapshotsForTargetScope(
    customerId: number,
    scopes: Array<{ employeeId?: number | null; departmentId?: number | null }>,
  ) {
    const todayStr = getBusinessDate(new Date());
    const empIds = new Set<number>();
    for (const s of scopes) {
      if (s.employeeId) empIds.add(Number(s.employeeId));
      else if (s.departmentId) {
        const deptEmps = await this.prisma.employee.findMany({
          where: { customerId, departmentId: Number(s.departmentId), status: 'ACTIVE' },
          select: { id: true },
        });
        deptEmps.forEach((e) => empIds.add(e.id));
      }
    }
    for (const empId of empIds) {
      await this.computeAndSaveDailySnapshot(customerId, empId, todayStr).catch(() => {});
    }
  }

  async listTargets(
    user: any,
    customerId: number | string | undefined,
    query: { employeeId?: number; departmentId?: number; periodType?: string; activeOnly?: boolean },
  ) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const items = await this.prisma.telecallerTargetAssignment.findMany({
      where: {
        customerId: numCustomerId,
        ...(query.employeeId ? { employeeId: Number(query.employeeId) } : {}),
        ...(query.departmentId ? { departmentId: Number(query.departmentId) } : {}),
        ...(query.periodType ? { periodType: query.periodType.toUpperCase() } : {}),
        ...(query.activeOnly !== false ? { isActive: true } : {}),
      },
      include: {
        employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true, departmentId: true } },
      },
      orderBy: [{ isOverride: 'desc' }, { effectiveDate: 'desc' }, { id: 'desc' }],
    });
    return { success: true, data: items };
  }

  async updateTarget(
    user: any,
    customerId: number | string | undefined,
    id: number,
    dto: UpdateTelecallerTargetDto,
  ) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const existing = await this.prisma.telecallerTargetAssignment.findFirst({
      where: { id, customerId: numCustomerId },
    });
    if (!existing) throw new NotFoundException(`Target assignment #${id} not found`);
    // Weekly/monthly assignments were retired when targets became daily-only.
    // Reactivating one would show an "active" target that never applies.
    if (dto.isActive === true && String(existing.periodType || 'DAILY').toUpperCase() !== 'DAILY') {
      throw new BadRequestException(
        'This is a retired weekly/monthly target and cannot be reactivated. Assign a new daily target instead.',
      );
    }
    const nextEffective = dto.effectiveDate !== undefined ? new Date(dto.effectiveDate) : existing.effectiveDate;
    if (isNaN(new Date(nextEffective).getTime())) throw new BadRequestException('Invalid effectiveDate');

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.telecallerTargetAssignment.update({
        where: { id },
        data: {
          ...(dto.targetValue !== undefined ? { targetValue: Number(dto.targetValue) } : {}),
          ...(dto.weightage !== undefined ? { weightage: dto.weightage != null ? Number(dto.weightage) : null } : {}),
          ...(dto.effectiveDate !== undefined ? { effectiveDate: new Date(dto.effectiveDate) } : {}),
          ...(dto.expiryDate !== undefined
            ? {
                expiryDate: dto.expiryDate
                  ? /^\d{4}-\d{2}-\d{2}$/.test(String(dto.expiryDate).trim())
                    ? new Date(`${String(dto.expiryDate).trim()}T23:59:59.999+05:30`)
                    : new Date(dto.expiryDate)
                  : null,
              }
            : {}),
          // `recurrence` is deprecated and no longer read; the stored value is left as history.
          ...(dto.isOverride !== undefined ? { isOverride: dto.isOverride } : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
          ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
        },
      });
      await tx.telecallerTargetHistory.create({
        data: {
          assignmentId: id,
          customerId: numCustomerId,
          changedById: user?.id ? Number(user.id) : null,
          action: dto.isActive === false ? 'DEACTIVATED' : 'UPDATED',
          previousData: existing as any,
          newData: row as any,
          reason: dto.reason?.trim() || 'Target updated',
        },
      });
      return row;
    });

    this.refreshSnapshotsForTargetScope(numCustomerId, [{ employeeId: updated.employeeId, departmentId: updated.departmentId }]).catch(() => {});
    return { success: true, data: updated };
  }

  async deleteTarget(
    user: any,
    customerId: number | string | undefined,
    id: number,
  ) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const existing = await this.prisma.telecallerTargetAssignment.findFirst({
      where: { id, customerId: numCustomerId },
    });
    if (!existing) throw new NotFoundException(`Target assignment #${id} not found`);

    await this.prisma.telecallerTargetAssignment.delete({
      where: { id },
    });

    this.refreshSnapshotsForTargetScope(numCustomerId, [
      { employeeId: existing.employeeId, departmentId: existing.departmentId },
    ]).catch(() => {});
    return { success: true, message: 'Target assignment deleted' };
  }

  async getTargetHistory(user: any, customerId: number | string | undefined, assignmentId?: number) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const rows = await this.prisma.telecallerTargetHistory.findMany({
      where: {
        customerId: numCustomerId,
        ...(assignmentId ? { assignmentId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return { success: true, data: rows };
  }

  /**
   * Idempotent activity ingestion used by CRM Lead, Visit, Proposal, and Call endpoints.
   */
  async recordActivityEvent(params: {
    customerId: number;
    employeeId?: number | null;
    metricKey: string;
    eventType: string;
    entityType: string;
    entityId: string | number;
    idempotencyKey: string;
    occurredAt?: Date;
    callStatus?: string | null;
    durationSeconds?: number | null;
    isVerified?: boolean;
    metadata?: Record<string, any>;
  }) {
    if (!params.employeeId) return null;
    const occurredAt = params.occurredAt || new Date();
    const emp = await this.prisma.employee.findFirst({
      where: { id: Number(params.employeeId), customerId: Number(params.customerId) },
      include: { shift: true },
    });
    if (!emp) return null;

    const businessDate = this.resolveShiftBusinessDate(occurredAt, emp.shift);

    try {
      const event = await this.prisma.telecallerActivityEvent.create({
        data: {
          customerId: Number(params.customerId),
          employeeId: Number(params.employeeId),
          metricKey: params.metricKey,
          eventType: params.eventType,
          entityType: params.entityType,
          entityId: String(params.entityId),
          idempotencyKey: params.idempotencyKey,
          occurredAt,
          businessDate,
          callStatus: params.callStatus ?? null,
          durationSeconds: params.durationSeconds ?? null,
          isVerified: params.isVerified ?? true,
          metadata: params.metadata ?? undefined,
        },
      });

      const refresh =
        businessDate < getBusinessDate(new Date())
          ? this.closeDayForEmployee(Number(params.customerId), emp.id, businessDate)
          : this.computeAndSaveDailySnapshot(Number(params.customerId), emp.id, businessDate);
      refresh.catch((err) => this.logger.warn(`Snapshot refresh failed for emp=${emp.id}: ${err?.message}`));
      return event;
    } catch (error: any) {
      // Unique constraint on idempotencyKey -> safely ignore duplicate retry/webhook
      if (error?.code === 'P2002') {
        return null;
      }
      this.logger.warn(`recordActivityEvent skipped (${params.idempotencyKey}): ${error?.message}`);
      return null;
    }
  }

  async recordCallEvent(user: any, customerId: number | string | undefined, dto: RecordCallEventDto) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const employee = await this.resolveEmployeeForUser(user, numCustomerId);
    if (!employee) {
      throw new ForbiddenException('Only authenticated employees can log call activity.');
    }

    const occurredAt = dto.occurredAt ? new Date(dto.occurredAt) : new Date();
    const isWebhook = Boolean(dto.isVerifiedWebhook);
    const outEvent = await this.recordActivityEvent({
      customerId: numCustomerId,
      employeeId: employee.id,
      metricKey: 'OUTGOING_CALLS',
      eventType: 'CALL_RECORDED',
      entityType: dto.leadId ? 'Lead' : 'Call',
      entityId: dto.leadId || dto.idempotencyKey,
      idempotencyKey: `call_out:${numCustomerId}:${employee.id}:${dto.idempotencyKey}`,
      occurredAt,
      callStatus: dto.callStatus,
      durationSeconds: dto.durationSeconds ?? null,
      isVerified: true,
      metadata: { ...(dto.metadata || {}), source: isWebhook ? 'VERIFIED_WEBHOOK' : 'CRM_CALL_LOG' },
    });

    let connectedEvent: any = null;
    if (dto.callStatus === 'CONNECTED') {
      connectedEvent = await this.recordActivityEvent({
        customerId: numCustomerId,
        employeeId: employee.id,
        metricKey: 'CONNECTED_CALLS',
        eventType: 'CALL_CONNECTED',
        entityType: dto.leadId ? 'Lead' : 'Call',
        entityId: dto.leadId || dto.idempotencyKey,
        idempotencyKey: `call_conn:${numCustomerId}:${employee.id}:${dto.idempotencyKey}`,
        occurredAt,
        callStatus: dto.callStatus,
        durationSeconds: dto.durationSeconds ?? null,
        isVerified: isWebhook || dto.callStatus === 'CONNECTED',
        metadata: { ...(dto.metadata || {}), source: isWebhook ? 'VERIFIED_WEBHOOK' : 'CRM_CALL_LOG' },
      });
    }

    return {
      success: true,
      outgoingRecorded: Boolean(outEvent),
      connectedRecorded: Boolean(connectedEvent),
      callVerificationLimitation: isWebhook ? null : CALL_VERIFICATION_LIMITATION,
    };
  }

  /**
   * Daily counters follow the Asia/Kolkata calendar day: they restart at 12:00 AM for every shift.
   */
  resolveShiftBusinessDate(occurredAt: Date, _shift?: unknown): string {
    return getBusinessDate(occurredAt);
  }

  private findUsableStage(customerId: number, stageId: number) {
    return this.prisma.leadStage.findFirst({
      where: { id: stageId, deletedAt: null, OR: [{ customerId }, { customerId: null }] },
      select: { id: true },
    });
  }

  /**
   * Unique leads this employee moved into each mapped stage on the day, from stage history.
   * `null` means the company has not mapped (or has since deleted) that stage.
   */
  private async resolvePipelineStageIds(
    customerId: number,
    policy?: { connectedStageId?: number | null; inquiryStageId?: number | null; visitStageId?: number | null },
  ) {
    const stages = (this.prisma as any).leadStage?.findMany
      ? await (this.prisma as any).leadStage.findMany({
          where: {
            OR: [{ customerId }, { customerId: null }],
            deletedAt: null,
            isActive: true,
          },
          select: { id: true, key: true, name: true },
        })
      : [];

    const connectedIds = new Set<number>();
    const inquiryIds = new Set<number>();
    const visitIds = new Set<number>();

    if (policy?.connectedStageId) connectedIds.add(Number(policy.connectedStageId));
    if (policy?.inquiryStageId) inquiryIds.add(Number(policy.inquiryStageId));
    if (policy?.visitStageId) visitIds.add(Number(policy.visitStageId));

    for (const s of stages) {
      const key = String(s.key || '').trim().toUpperCase();
      const name = String(s.name || '').trim().toLowerCase();

      if (
        key === 'CONNECTED' ||
        (name.includes('connected') && !name.includes('not connected') && !name.includes('disconnect'))
      ) {
        connectedIds.add(s.id);
      }

      if (
        key === 'FOLLOW_UP' ||
        key === 'FOLLOWUP' ||
        key === 'INQUIRY' ||
        /follow[\s_-]?up|inquiry/i.test(name)
      ) {
        inquiryIds.add(s.id);
      }

      if (
        (key === 'VISIT_SCHEDULED' ||
          key === 'VISIT_SCHEDULE' ||
          key === 'SCHEDULE_VISIT' ||
          key === 'VISIT' ||
          name.includes('visit schedule') ||
          name.includes('visit')) &&
        !name.includes('done') &&
        !name.includes('cancel') &&
        !name.includes('lost')
      ) {
        visitIds.add(s.id);
      }
    }

    return {
      connectedIds: Array.from(connectedIds),
      inquiryIds: Array.from(inquiryIds),
      visitIds: Array.from(visitIds),
    };
  }

  private async getStageLeadCounts(
    customerId: number,
    userId: number | null | undefined,
    businessDate: string,
    policy: { connectedStageId?: number | null; inquiryStageId?: number | null; visitStageId?: number | null },
  ) {
    const { start, end } = getBusinessDayRange(businessDate);
    const { connectedIds, inquiryIds, visitIds } = await this.resolvePipelineStageIds(customerId, policy);

    const validEnumValues = new Set<string>(Object.values(LeadStatus));
    const countByStageIds = async (stageIds: number[], fallbackStatuses: string[]): Promise<number> => {
      if (!userId) return 0;
      const validFallbacks = fallbackStatuses.filter((s) => validEnumValues.has(s));
      const orStageCond: any[] = [];
      if (stageIds.length > 0) {
        orStageCond.push({ toStageId: { in: stageIds } });
      }
      if (validFallbacks.length > 0) {
        orStageCond.push({ toStageId: null, toStatus: { in: validFallbacks as LeadStatus[] } });
      }
      if (orStageCond.length === 0) return 0;

      const entries = await this.prisma.leadStatusHistory.findMany({
        where: {
          changedById: userId,
          createdAt: { gte: start, lte: end },
          lead: { customerId },
          AND: [
            { OR: orStageCond },
            ...(stageIds.length > 0
              ? [{ OR: [{ fromStageId: null }, { fromStageId: { notIn: stageIds } }] }]
              : []),
          ],
        },
        select: { leadId: true },
        distinct: ['leadId'],
      });
      return entries.length;
    };

    const [connected, inquiry, visit] = await Promise.all([
      countByStageIds(connectedIds, ['CONTACTED']),
      countByStageIds(inquiryIds, ['FOLLOW_UP']),
      countByStageIds(visitIds, ['VISIT_SCHEDULED']),
    ]);
    return { connected, inquiry, visit };
  }

  /**
   * Single source for DT/C/NC/L/N used by the app card, admin dashboard,
   * performance analysis, rewards and the 10 PM reports.
   * - C/NC/L: stage changes made by this employee on the IST business day,
   *   one per lead (its latest qualifying stage that day).
   * - N: leads owned by the employee, created during the IST business day and
   *   still in a New stage. Earlier-day New leads are pipeline, not today's N.
   *   A lead already counted in today's C/NC/L is not counted again in N, so
   *   Total Calls (C + NC + L + N) never counts a lead twice.
   * Stages are resolved from the workspace pipeline automatically; ids an admin
   * set on the policy are honoured as extra matches but are never required.
   */
  async getCallOutcomeCounts(
    customerId: number,
    employee: { id: number; userId?: number | null },
    businessDate: string,
    policy?: { connectedStageId?: number | null } | null,
  ): Promise<CallOutcomeCounts & { newStage: number }> {
    const { start, end } = getBusinessDayRange(businessDate);
    // Deleted/inactive stages are kept so older history still classifies.
    const stages: Array<{ id: number; key: string; name: string; isActive: boolean; deletedAt: Date | null }> =
      await this.prisma.leadStage.findMany({
        where: { OR: [{ customerId }, { customerId: null }] },
        select: { id: true, key: true, name: true, isActive: true, deletedAt: true },
      });
    const outcomeByStageId = new Map<number, CallOutcomeStage>();
    for (const s of stages) {
      const outcome = classifyStage(s);
      if (outcome) outcomeByStageId.set(s.id, outcome);
    }
    if (policy?.connectedStageId) outcomeByStageId.set(Number(policy.connectedStageId), 'CONNECTED');
    const newStageIds = stages
      .filter((s) => s.isActive && !s.deletedAt && outcomeByStageId.get(s.id) === 'NEW')
      .map((s) => s.id);

    const userId = employee.userId ? Number(employee.userId) : null;
    const [history, newLeads] = await Promise.all([
      userId
        ? this.prisma.leadStatusHistory.findMany({
            where: { changedById: userId, createdAt: { gte: start, lte: end }, lead: { customerId } },
            select: { id: true, leadId: true, createdAt: true, toStageId: true, toStatus: true },
          })
        : Promise.resolve([]),
      // N = this employee's leads created during this IST business day that
      // are still in New. Leads carried forward from earlier days are not N.
      this.prisma.lead.findMany({
        where: {
          customerId,
          deletedAt: null,
          createdAt: { gte: start, lte: end },
          AND: [
            { OR: [{ employeeId: employee.id }, ...(userId ? [{ assignedToId: userId }] : [])] },
            {
              OR: [
                ...(newStageIds.length ? [{ stageId: { in: newStageIds } }] : []),
                { stageId: null, status: 'NEW' as any },
              ],
            },
          ],
        },
        select: { id: true },
      }),
    ]);

    const entries = history.map((h) => ({
      id: h.id,
      leadId: h.leadId,
      createdAt: h.createdAt,
      outcome: h.toStageId != null ? outcomeByStageId.get(h.toStageId) ?? null : classifyLegacyStatus(h.toStatus),
    }));
    const counts = summarizeCallOutcomes(entries);
    const calledToday = new Set(
      entries
        .filter((e) => e.outcome === 'CONNECTED' || e.outcome === 'NOT_CONNECTED' || e.outcome === 'LOST')
        .map((e) => e.leadId),
    );
    const newStageLeadIds = (newLeads as Array<{ id: number }>)
      .map((lead) => lead.id)
      .filter((id) => !calledToday.has(id));
    this.logger.log(
      `[DAILY_CALL_COUNTS] customer=${customerId} employee=${employee.id} date=${businessDate} ` +
        `C=${counts.connected} NC=${counts.notConnected} L=${counts.lost} N=${newStageLeadIds.length} newLeadIds=[${newStageLeadIds.slice(0, 50).join(',')}]`,
    );
    return { ...counts, newStage: newStageLeadIds.length };
  }

  private async resolveActiveAssignmentsForDate(
    customerId: number,
    employee: { id: number; departmentId?: number | null },
    businessDate: string,
    periodType = 'DAILY',
  ) {
    const { end } = getBusinessDayRange(businessDate);
    const all = await this.prisma.telecallerTargetAssignment.findMany({
      where: {
        customerId,
        periodType,
        isActive: true,
        effectiveDate: { lte: end },
        AND: [
          {
            OR: [
              { employeeId: employee.id },
              ...(employee.departmentId ? [{ departmentId: employee.departmentId, employeeId: null }] : []),
            ],
          },
        ],
      },
      orderBy: [{ effectiveDate: 'desc' }, { id: 'desc' }],
    });

    // Persistent daily target: applies from effectiveDate to every working day until deactivated or expiryDate
    const eligible = all.filter((row) => {
      const effStr = getBusinessDate(new Date(row.effectiveDate));
      const expStr = row.expiryDate ? getBusinessDate(new Date(row.expiryDate)) : null;
      if (businessDate < effStr) return false;
      if (expStr && businessDate > expStr) return false;
      return true;
    });

    // Deterministic priority (single source of truth = the admin's latest assignment):
    // 1. Individual employee assignment > department assignment.
    // 2. A date-limited assignment (has expiryDate) temporarily beats the standing open-ended one.
    // 3. Newer effectiveDate, then newer id (the admin's latest change).
    // isOverride is only a tie-breaker; an old open-ended "override" must never hide a newer target.
    eligible.sort((a, b) => {
      const aEmp = a.employeeId === employee.id ? 1 : 0;
      const bEmp = b.employeeId === employee.id ? 1 : 0;
      if (aEmp !== bEmp) return bEmp - aEmp;

      const aBoxed = a.expiryDate ? 1 : 0;
      const bBoxed = b.expiryDate ? 1 : 0;
      if (aBoxed !== bBoxed) return bBoxed - aBoxed;

      const aEff = new Date(a.effectiveDate).getTime();
      const bEff = new Date(b.effectiveDate).getTime();
      if (aEff !== bEff) return bEff - aEff;

      const aOvr = a.isOverride ? 1 : 0;
      const bOvr = b.isOverride ? 1 : 0;
      if (aOvr !== bOvr) return bOvr - aOvr;

      return b.id - a.id;
    });

    const byMetric = new Map<string, typeof all[number]>();
    for (const row of eligible) {
      if (!byMetric.has(row.metricKey)) {
        byMetric.set(row.metricKey, row);
      }
    }
    return Array.from(byMetric.values());
  }

  private async getActualCountsForRange(customerId: number, employeeId: number, fromDate: string, toDate: string) {
    const rows = await this.prisma.telecallerActivityEvent.groupBy({
      by: ['metricKey'],
      where: {
        customerId,
        employeeId,
        businessDate: { gte: fromDate, lte: toDate },
      },
      _count: { _all: true },
    });

    const map: Record<string, number> = {};
    for (const r of rows) {
      map[r.metricKey] = r._count._all;
    }

    const webhookEvents = await this.prisma.telecallerActivityEvent.count({
      where: {
        customerId,
        employeeId,
        businessDate: { gte: fromDate, lte: toDate },
        metricKey: 'CONNECTED_CALLS',
      },
    });
    return { counts: map, hasConnectedCalls: webhookEvents > 0 };
  }

  async computeAndSaveDailySnapshot(
    customerId: number,
    employeeId: number,
    businessDate: string,
    options: { rewritePastDay?: boolean } = {},
  ) {
    const employee = await this.prisma.employee.findFirst({
      where: { id: employeeId, customerId },
      include: { shift: true, department: true, designation: true },
    });
    if (!employee) throw new NotFoundException(`Employee #${employeeId} not found`);

    const policy = await this.getPolicy({ customerId }, customerId);
    const { start, end } = getBusinessDayRange(businessDate);

    const [attendance, leaves, holiday, attPolicy, assignments, actuals] = await Promise.all([
      this.prisma.attendance.findFirst({
        where: { employeeId, date: { gte: start, lte: end } },
        orderBy: { id: 'desc' },
      }),
      this.prisma.leaveRequest.findMany({
        where: { employeeId, status: 'APPROVED', fromDate: { lte: end }, toDate: { gte: start } },
        select: { id: true, durationType: true, halfDaySession: true, days: true },
      }),
      (this.prisma as any).publicHoliday?.findFirst
        ? (this.prisma as any).publicHoliday.findFirst({
            where: { customerId, isActive: true, date: { gte: start, lte: end } },
            select: { id: true },
          })
        : Promise.resolve(null),
      this.prisma.attendancePolicy.findFirst({
        where: { customerId, isActive: true },
        orderBy: { updatedAt: 'desc' },
      }),
      this.resolveActiveAssignmentsForDate(customerId, employee, businessDate, 'DAILY'),
      this.getActualCountsForRange(customerId, employeeId, businessDate, businessDate),
    ]);

    const [stageCounts, callOutcomes] = await Promise.all([
      this.getStageLeadCounts(customerId, employee.userId, businessDate, policy),
      this.getCallOutcomeCounts(customerId, employee, businessDate, policy),
    ]);
    // The daily call target (OUTGOING_CALLS) is achieved by completed call outcomes
    // (C + NC + L, one per lead) everywhere: app, admin panel, rewards and reports.
    // Raw dialer events are kept as `dialedCalls` for reference.
    const dialedCalls = actuals.counts['OUTGOING_CALLS'] ?? 0;
    actuals.counts['OUTGOING_CALLS'] = callOutcomes.completed;
    actuals.counts['CONNECTED_CALLS'] = callOutcomes.connected;
    actuals.counts['VISITS_SCHEDULED'] = stageCounts.visit ?? 0;

    const isFullDayLeave =
      leaves.some((l) => l.durationType !== 'HALF_DAY' && Number(l.days) !== 0.5) ||
      (leaves.some((l) => l.halfDaySession === 'FIRST_HALF') &&
        leaves.some((l) => l.halfDaySession === 'SECOND_HALF'));
    // Leave state comes only from live APPROVED leave requests. The attendance row's
    // isHalfDayLeave is a copy that is not cleared on every path (e.g. a leave rejected or
    // cancelled outside LeaveService), and a stale copy silently halved the daily target.
    const isHalfDayLeave = !isFullDayLeave &&
      leaves.some((l) => l.durationType === 'HALF_DAY' || Number(l.days) === 0.5);

    const breakdown = computeShiftHalfDayBreakdown(businessDate, employee.shift, attPolicy);
    const halfDayRatio =
      breakdown.totalWorkingHours > 0
        ? breakdown.halfWorkingHours / breakdown.totalWorkingHours
        : 0.5;

    const weekdayName = new Date(`${businessDate}T00:00:00Z`).toLocaleDateString('en-US', {
      weekday: 'long',
      timeZone: 'UTC',
    });
    const shiftWorkingDays: string[] = Array.isArray(employee.shift?.workingDays)
      ? (employee.shift!.workingDays as string[])
      : [];
    const isWeeklyOff =
      shiftWorkingDays.length > 0 &&
      !shiftWorkingDays.some((d) => d.toLowerCase() === weekdayName.toLowerCase());

    const connectedCount = callOutcomes.connected;
    const visitCount = stageCounts.visit ?? actuals.counts['VISITS_SCHEDULED'] ?? 0;
    const inquiryCount = stageCounts.inquiry ?? 0;
    actuals.counts['VISITS_SCHEDULED'] = Math.max(actuals.counts['VISITS_SCHEDULED'] ?? 0, visitCount);

    const perf = calculateTelecallerPerformance({
      targets: assignments.map((a) => ({
        assignmentId: a.id,
        metricKey: a.metricKey,
        metricLabel: a.metricLabel,
        periodType: a.periodType,
        baseTarget: a.targetValue,
        actual: actuals.counts[a.metricKey] ?? 0,
        weightage: a.weightage,
      })),
      isFullDayLeave,
      isHalfDayLeave,
      halfDayRatio,
      isHoliday: Boolean(holiday),
      isWeeklyOff,
      policy,
      totalsByMetric: actuals.counts,
    });

    const callMetric = perf.metrics.find((m) => m.metricKey === 'OUTGOING_CALLS' && !m.excluded);
    const stats = {
      // DT / C / NC / L / C+NC+L / N — see getCallOutcomeCounts.
      dailyTarget: callMetric ? Number(callMetric.effectiveTarget || 0) : 0,
      outgoingCalls: callOutcomes.completed,
      completedCalls: callOutcomes.completed,
      connectedCalls: connectedCount,
      notConnectedCalls: callOutcomes.notConnected,
      lostCalls: callOutcomes.lost,
      newStageLeads: callOutcomes.newStage,
      dialedCalls,
      followUpsCompleted: actuals.counts['FOLLOW_UPS_COMPLETED'] ?? 0,
      newLeadsCreated: actuals.counts['NEW_LEADS_CREATED'] ?? 0,
      visitsScheduled: visitCount,
      visitsCompleted: actuals.counts['VISITS_COMPLETED'] ?? 0,
      proposalsSent: actuals.counts['PROPOSALS_SENT'] ?? 0,
      leadsWon: actuals.counts['LEADS_WON'] ?? 0,
      inquiryLeads: inquiryCount,
    };

    // Reading an older day (dashboard, report PDF) must not rewrite its stored record.
    if (!options.rewritePastDay && businessDate < getBusinessDate(new Date())) {
      const stored = await this.prisma.dailyPerformanceSnapshot.findUnique({
        where: { customerId_employeeId_businessDate: { customerId, employeeId, businessDate } },
      });
      if (stored) {
        // "N" is a point-in-time count; for a closed day keep the value recorded on that day.
        const storedN = Number((stored.totals as any)?.newStageLeads);
        if (Number.isFinite(storedN)) stats.newStageLeads = storedN;
        return { employee, attendance, perf, stats, stageCounts, snapshot: stored, breakdown };
      }
    }

    const snapshot = await this.prisma.dailyPerformanceSnapshot.upsert({
      where: {
        customerId_employeeId_businessDate: { customerId, employeeId, businessDate },
      },
      create: {
        customerId,
        employeeId,
        businessDate,
        shiftId: employee.shiftId ?? null,
        shiftName: employee.shift?.name ?? null,
        attendanceStatus: attendance?.status ?? (isFullDayLeave ? 'LEAVE' : isHalfDayLeave ? 'HALF_DAY' : null),
        punchIn: attendance?.punchIn ?? null,
        punchOut: attendance?.punchOut ?? null,
        workingHours: Number(attendance?.workingHours ?? 0),
        isHalfDayLeave,
        isFullDayLeave,
        isHoliday: Boolean(holiday),
        isWeeklyOff,
        overallScore: perf.overallScore,
        callConnectionRate: perf.callConnectionRate,
        leadConversionRate: perf.leadConversionRate,
        metricBreakdown: perf.metrics as any,
        totals: stats as any,
      },
      update: {
        shiftId: employee.shiftId ?? null,
        shiftName: employee.shift?.name ?? null,
        attendanceStatus: attendance?.status ?? (isFullDayLeave ? 'LEAVE' : isHalfDayLeave ? 'HALF_DAY' : null),
        punchIn: attendance?.punchIn ?? null,
        punchOut: attendance?.punchOut ?? null,
        workingHours: Number(attendance?.workingHours ?? 0),
        isHalfDayLeave,
        isFullDayLeave,
        isHoliday: Boolean(holiday),
        isWeeklyOff,
        overallScore: perf.overallScore,
        callConnectionRate: perf.callConnectionRate,
        leadConversionRate: perf.leadConversionRate,
        metricBreakdown: perf.metrics as any,
        totals: stats as any,
        snapshotVersion: { increment: 1 },
      },
    });

    return { employee, attendance, perf, stats, stageCounts, snapshot, breakdown };
  }

  /** Writes the complete record of a finished day and settles that day's reward. */
  async closeDayForEmployee(customerId: number, employeeId: number, businessDate: string) {
    const computed = await this.computeAndSaveDailySnapshot(customerId, employeeId, businessDate, {
      rewritePastDay: true,
    });
    const active = computed.perf.metrics.filter((m) => !m.excluded);
    const callMetric = active.find((m) => m.metricKey === 'OUTGOING_CALLS');
    await this.evaluateAndCreditCallRewards(
      customerId,
      employeeId,
      businessDate,
      computed.stats.outgoingCalls,
      computed.stats.connectedCalls,
      callMetric ? Number(callMetric.effectiveTarget || 0) : 0,
      {
        allMandatoryCompleted:
          computed.perf.assignedTargetsCount > 0 &&
          computed.perf.completedTargetsCount === computed.perf.assignedTargetsCount,
        assignedTargetSum: active.reduce((sum, m) => sum + Number(m.effectiveTarget || 0), 0),
        actualAchievementSum: active.reduce((sum, m) => sum + Number(m.actual || 0), 0),
        achievementPct: computed.perf.overallScore,
        isFinalized: true,
        creditToWallet: true,
      },
    );
    await this.prisma.dailyPerformanceSnapshot.update({
      where: { customerId_employeeId_businessDate: { customerId, employeeId, businessDate } },
      data: { finalizedAt: new Date() },
    });
  }

  /**
   * Server-side day rollover (the app does not need to be open). From 11:59 PM IST today's records
   * are refreshed; after midnight the finished day is finalised. A restart catches up on yesterday.
   */
  async checkAndRunDayRollover(now = new Date()) {
    if (this.rolloverBusy) return;
    this.rolloverBusy = true;
    try {
      const { businessDate: today, timeHHmm } = this.getIstDateAndTime(now);
      const yesterday = getBusinessDate(new Date(now.getTime() - 86_400_000));
      const closing = this.rolledOverDate !== yesterday;
      const starting = timeHHmm >= '23:59' && this.dayCloseStartedFor !== today;
      if (!closing && !starting) return;

      const employees = await this.prisma.employee.findMany({
        where: { status: 'ACTIVE' },
        select: { id: true, customerId: true },
      });

      if (starting) {
        for (const emp of employees) {
          await this.computeAndSaveDailySnapshot(emp.customerId, emp.id, today).catch((err) =>
            this.logger.warn(`End-of-day refresh failed for emp=${emp.id}: ${err?.message}`),
          );
        }
        this.dayCloseStartedFor = today;
      }

      if (closing) {
        let failures = 0;
        for (const emp of employees) {
          try {
            const stored = await this.prisma.dailyPerformanceSnapshot.findUnique({
              where: {
                customerId_employeeId_businessDate: {
                  customerId: emp.customerId,
                  employeeId: emp.id,
                  businessDate: yesterday,
                },
              },
              select: { finalizedAt: true },
            });
            if (!stored?.finalizedAt) await this.closeDayForEmployee(emp.customerId, emp.id, yesterday);
          } catch (err: any) {
            failures += 1;
            this.logger.warn(`Day finalisation failed for emp=${emp.id} date=${yesterday}: ${err?.message}`);
          }
        }
        // Retried on the next tick until every employee is finalised.
        if (failures === 0) this.rolledOverDate = yesterday;
      }
    } finally {
      this.rolloverBusy = false;
    }
  }

  async getMyTodayTargets(user: any, customerId?: number | string) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const employee = await this.resolveEmployeeForUser(user, numCustomerId);
    if (!employee) {
      return {
        success: true,
        data: {
          hasTargets: false,
          targets: [],
          overallScore: 0,
          callVerificationLimitation: CALL_VERIFICATION_LIMITATION,
        },
      };
    }

    const businessDate = this.resolveShiftBusinessDate(new Date(), employee.shift);
    const { perf, stats, attendance } = await this.computeAndSaveDailySnapshot(
      numCustomerId,
      employee.id,
      businessDate,
    );

    const activeTargets = perf.metrics.filter((m) => !m.excluded);
    const policy = await this.resolveRewardPolicy(numCustomerId, employee.id);
    const todayLedger = await this.prisma.telecallerRewardLedger.findFirst({
      where: { customerId: numCustomerId, employeeId: employee.id, businessDate, status: { not: 'REVERSED' } },
    });
    const monthly = await this.getMonthlyRewardSummary(numCustomerId, employee.id, businessDate);
    return {
      success: true,
      data: {
        businessDate,
        shiftName: employee.shift?.name || 'Standard Shift',
        attendanceStatus: attendance?.status || null,
        hasTargets: activeTargets.length > 0,
        excludedDay: perf.excludedDay,
        exclusionReason: perf.exclusionReason,
        overallScore: perf.overallScore,
        callConnectionRate: perf.callConnectionRate,
        leadConversionRate: perf.leadConversionRate,
        completedTargetsCount: perf.completedTargetsCount,
        assignedTargetsCount: perf.assignedTargetsCount,
        todayPoints: todayLedger?.points ?? 0,
        todayIncentive: todayLedger?.incentiveAmount ?? 0,
        rewardStatus: todayLedger?.status || 'NOT_ELIGIBLE',
        monthlyPoints: monthly.monthlyPoints,
        monthlyIncentive: monthly.monthlyIncentive,
        completedTargetDays: monthly.completedTargetDays,
        paidIncentive: monthly.paidIncentive,
        pendingIncentive: monthly.pendingIncentive,
        pointsPerRupee: Math.max(0.0001, Number(policy.pointsPerRupee ?? 0)),
        conversionInrAmount: Number(policy.conversionInrAmount ?? 1),
        rewardsEnabled: policy.rewardsEnabled !== false,
        targets: activeTargets,
        stats,
        callVerificationLimitation: CALL_VERIFICATION_LIMITATION,
      },
    };
  }

  async getEmployeeAnalysis(
    user: any,
    customerId: number | string | undefined,
    query: { range?: string; fromDate?: string; toDate?: string; employeeId?: number },
  ) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const admin = isUserAdmin(user);
    const selfEmp = await this.resolveEmployeeForUser(user, numCustomerId);
    const targetEmpId = admin && query.employeeId ? Number(query.employeeId) : selfEmp?.id;
    if (!targetEmpId) throw new ForbiddenException('Employee profile not found');
    if (!admin && selfEmp && targetEmpId !== selfEmp.id) {
      throw new ForbiddenException('You can only view your own performance analysis.');
    }

    const todayStr = getBusinessDate(new Date());
    let fromDate = query.fromDate || todayStr;
    let toDate = query.toDate || todayStr;

    const range = (query.range || 'today').toLowerCase();
    if (range === 'yesterday') {
      const y = getBusinessDate(new Date(Date.now() - 86_400_000));
      fromDate = y;
      toDate = y;
    } else if (range === 'week') {
      fromDate = getBusinessDate(new Date(Date.now() - 6 * 86_400_000));
      toDate = todayStr;
    } else if (range === 'month') {
      fromDate = `${todayStr.slice(0, 8)}01`;
      toDate = todayStr;
    } else if (range === 'today') {
      fromDate = todayStr;
      toDate = todayStr;
    }

    if (fromDate === todayStr && toDate === todayStr) {
      await this.computeAndSaveDailySnapshot(numCustomerId, targetEmpId, todayStr);
    }

    const snapshots = await this.prisma.dailyPerformanceSnapshot.findMany({
      where: {
        customerId: numCustomerId,
        employeeId: targetEmpId,
        businessDate: { gte: fromDate, lte: toDate },
      },
      orderBy: { businessDate: 'asc' },
    });

    const metricAgg = new Map<string, { metricKey: string; metricLabel: string; target: number; actual: number }>();
    let outgoingCalls = 0;
    let connectedCalls = 0;
    let newLeads = 0;
    let leadsWon = 0;
    let completedTargets = 0;
    let missedTargets = 0;

    for (const snap of snapshots) {
      const totals = (snap.totals as Record<string, number>) || {};
      outgoingCalls += Number(totals.outgoingCalls || 0);
      connectedCalls += Number(totals.connectedCalls || 0);
      newLeads += Number(totals.newLeadsCreated || 0);
      leadsWon += Number(totals.leadsWon || 0);

      const breakdown = Array.isArray(snap.metricBreakdown) ? (snap.metricBreakdown as any[]) : [];
      for (const m of breakdown) {
        if (m.excluded) continue;
        if (Number(m.achievementPct || 0) >= 100) completedTargets += 1;
        else missedTargets += 1;

        const cur = metricAgg.get(m.metricKey) || {
          metricKey: m.metricKey,
          metricLabel: m.metricLabel,
          target: 0,
          actual: 0,
        };
        cur.target += Number(m.effectiveTarget || 0);
        cur.actual += Number(m.actual || 0);
        metricAgg.set(m.metricKey, cur);
      }
    }

    const avgScore =
      snapshots.length > 0
        ? round2(snapshots.reduce((s, r) => s + Number(r.overallScore || 0), 0) / snapshots.length)
        : 0;

    const reports = await this.prisma.dailyPerformanceReport.findMany({
      where: {
        customerId: numCustomerId,
        employeeId: targetEmpId,
        businessDate: { gte: fromDate, lte: toDate },
      },
      orderBy: [{ businessDate: 'desc' }, { reportVersion: 'desc' }],
    });

    return {
      success: true,
      data: {
        employeeId: targetEmpId,
        fromDate,
        toDate,
        overallScore: avgScore,
        completedTargets,
        missedTargets,
        callConnectionRate: outgoingCalls > 0 ? round2((connectedCalls / outgoingCalls) * 100) : 0,
        leadConversionRate: newLeads > 0 ? round2((leadsWon / newLeads) * 100) : 0,
        metricsSummary: Array.from(metricAgg.values()).map((m) => ({
          ...m,
          achievementPct: m.target > 0 ? round2((m.actual / m.target) * 100) : 0,
        })),
        trends: snapshots.map((s) => ({
          businessDate: s.businessDate,
          overallScore: s.overallScore,
          callConnectionRate: s.callConnectionRate,
          leadConversionRate: s.leadConversionRate,
          workingHours: s.workingHours,
        })),
        reports: reports.map((r) => ({
          id: r.id,
          businessDate: r.businessDate,
          reportVersion: r.reportVersion,
          emailStatus: r.emailStatus,
          whatsappStatus: r.whatsappStatus,
        })),
        callVerificationLimitation: CALL_VERIFICATION_LIMITATION,
      },
    };
  }

  async getAdminDashboard(
    user: any,
    customerId: number | string | undefined,
    query: {
      employeeId?: number;
      departmentId?: number;
      fromDate?: string;
      toDate?: string;
      achievementStatus?: string;
    },
  ) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const todayStr = getBusinessDate(new Date());
    const fromDate = query.fromDate || todayStr;
    const toDate = query.toDate || todayStr;

    const employees = await this.prisma.employee.findMany({
      where: {
        customerId: numCustomerId,
        status: 'ACTIVE',
        ...(query.employeeId ? { id: Number(query.employeeId) } : {}),
        ...(query.departmentId ? { departmentId: Number(query.departmentId) } : {}),
      },
      include: { department: true, shift: true },
      orderBy: { firstName: 'asc' },
    });

    if (fromDate === todayStr && toDate === todayStr) {
      for (const emp of employees) {
        const hasTargets = await this.prisma.telecallerTargetAssignment.count({
          where: {
            customerId: numCustomerId,
            isActive: true,
            OR: [{ employeeId: emp.id }, ...(emp.departmentId ? [{ departmentId: emp.departmentId }] : [])],
          },
        });
        if (hasTargets > 0) {
          await this.computeAndSaveDailySnapshot(numCustomerId, emp.id, todayStr);
        }
      }
    }

    const snapshots = await this.prisma.dailyPerformanceSnapshot.findMany({
      where: {
        customerId: numCustomerId,
        employeeId: { in: employees.map((e) => e.id) },
        businessDate: { gte: fromDate, lte: toDate },
      },
      orderBy: { businessDate: 'asc' },
    });

    const reports = await this.prisma.dailyPerformanceReport.findMany({
      where: {
        customerId: numCustomerId,
        employeeId: { in: employees.map((e) => e.id) },
        businessDate: { gte: fromDate, lte: toDate },
      },
      orderBy: [{ businessDate: 'desc' }, { reportVersion: 'desc' }],
    });

    const rewardLedgers = await this.prisma.telecallerRewardLedger.findMany({
      where: {
        customerId: numCustomerId,
        employeeId: { in: employees.map((e) => e.id) },
        businessDate: { gte: fromDate, lte: toDate },
      },
    });

    const rows = employees
      .map((emp) => {
        const empSnaps = snapshots.filter((s) => s.employeeId === emp.id);
        let assigned = 0;
        let achieved = 0;
        for (const s of empSnaps) {
          const list = Array.isArray(s.metricBreakdown) ? (s.metricBreakdown as any[]) : [];
          for (const m of list) {
            if (m.excluded) continue;
            assigned += Number(m.effectiveTarget || 0);
            achieved += Number(m.actual || 0);
          }
        }
        const pending = Math.max(0, round2(assigned - achieved));
        const overallScore =
          empSnaps.length > 0
            ? round2(empSnaps.reduce((a, b) => a + Number(b.overallScore || 0), 0) / empSnaps.length)
            : 0;
        const latest = empSnaps[empSnaps.length - 1];
        const status =
          assigned === 0
            ? 'UNASSIGNED'
            : overallScore > 100
              ? 'EXCEEDED'
              : overallScore >= 100
                ? 'COMPLETED'
                : achieved > 0
                  ? 'IN_PROGRESS'
                  : 'NOT_STARTED';

        const latestReport = reports.find((r) => r.employeeId === emp.id);
        const rewardPoints = rewardLedgers
          .filter((rl) => rl.employeeId === emp.id)
          .reduce((sum, rl) => sum + Number(rl.points || 0), 0);
        const total = (key: string) =>
          empSnaps.reduce((sum, snap) => sum + Number((snap.totals as any)?.[key] || 0), 0);
        return {
          employeeId: emp.id,
          totalCalls: total('outgoingCalls'),
          connectedCalls: total('connectedCalls'),
          inquiries: total('inquiryLeads'),
          visits: total('visitsScheduled'),
          // DT / C / NC / L / C+NC+L / N over the range (N is the latest day's value).
          dailyTarget: total('dailyTarget'),
          connected: total('connectedCalls'),
          notConnected: total('notConnectedCalls'),
          lost: total('lostCalls'),
          completed: total('outgoingCalls'),
          newStage: Number((latest?.totals as any)?.newStageLeads || 0),
          dialedCalls: total('dialedCalls'),
          employeeCode: emp.employeeCode,
          employeeName: `${emp.firstName} ${emp.lastName}`.trim(),
          department: emp.department?.name || 'General',
          shiftName: emp.shift?.name || 'Standard Shift',
          attendanceStatus: latest?.attendanceStatus || 'NOT_RECORDED',
          assignedTargets: round2(assigned),
          actualAchievements: round2(achieved),
          pendingTargets: pending,
          overallScore,
          rewardPoints,
          callConnectionRate: latest?.callConnectionRate ?? 0,
          leadConversionRate: latest?.leadConversionRate ?? 0,
          status,
          latestReportId: latestReport?.id ?? null,
          emailStatus: latestReport?.emailStatus ?? null,
          whatsappStatus: latestReport?.whatsappStatus ?? null,
        };
      })
      .filter((r) => {
        if (query.achievementStatus && query.achievementStatus !== 'ALL') {
          return r.status === query.achievementStatus;
        }
        return r.assignedTargets > 0 || r.actualAchievements > 0;
      });

    return {
      success: true,
      data: {
        fromDate,
        toDate,
        rows,
        callVerificationLimitation: CALL_VERIFICATION_LIMITATION,
      },
    };
  }

  async exportAdminDashboard(
    user: any,
    customerId: number | string | undefined,
    query: {
      format?: string;
      employeeId?: number;
      departmentId?: number;
      fromDate?: string;
      toDate?: string;
      achievementStatus?: string;
    },
  ): Promise<{ buffer: Buffer; mimeType: string; filename: string }> {
    const dashboard = await this.getAdminDashboard(user, customerId, query);
    const { rows, fromDate, toDate } = dashboard.data;
    const format = (query.format || 'csv').toLowerCase();

    if (format === 'xlsx' || format === 'excel') {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Telecaller Performance');
      const startRow = applyExcelBranding(
        wb,
        ws,
        'Telecaller Performance Report',
        `Period: ${fromDate} to ${toDate}`,
      );
      const headers = [
        'Employee ID',
        'Employee Name',
        'Department',
        'Shift',
        'Attendance',
        'Assigned',
        'Achieved',
        'Pending',
        'Overall %',
        'Status',
      ];
      const headerRow = ws.getRow(startRow);
      headerRow.values = headers;
      headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF107569' } };
      [14, 24, 18, 18, 14, 12, 12, 12, 12, 14].forEach((w, idx) => {
        ws.getColumn(idx + 1).width = w;
      });
      rows.forEach((r) =>
        ws.addRow([
          r.employeeCode,
          r.employeeName,
          r.department,
          r.shiftName,
          r.attendanceStatus,
          r.assignedTargets,
          r.actualAchievements,
          r.pendingTargets,
          r.overallScore,
          r.status,
        ]),
      );
      const buffer = Buffer.from(await wb.xlsx.writeBuffer());
      return {
        buffer,
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        filename: `telecaller-performance-${fromDate}-to-${toDate}.xlsx`,
      };
    }

    if (format === 'pdf') {
      const numCustomerId = await this.resolveCustomerId(user, customerId);
      const customer = await this.prisma.customer.findUnique({
        where: { id: numCustomerId },
        select: { companyName: true, name: true },
      });
      const buffer = await renderDailyPerformancePdf({
        companyName: customer?.companyName || customer?.name || 'QB Suite',
        reportDate: `${fromDate} to ${toDate}`,
        reportVersion: 1,
        generatedAt: new Date(),
        employeeName: `Team Performance Summary (${rows.length} Employees)`,
        employeeCode: 'ALL',
        department: 'Telecalling & CRM',
        designation: 'Admin Export',
        shiftName: 'All Shifts',
        shiftTimings: '-',
        punchInText: '-',
        punchOutText: '-',
        workingHoursText: '-',
        overallScore:
          rows.length > 0
            ? round2(rows.reduce((s, r) => s + r.overallScore, 0) / rows.length)
            : 0,
        callConnectionRate:
          rows.length > 0
            ? round2(rows.reduce((s, r) => s + r.callConnectionRate, 0) / rows.length)
            : 0,
        leadConversionRate:
          rows.length > 0
            ? round2(rows.reduce((s, r) => s + r.leadConversionRate, 0) / rows.length)
            : 0,
        metrics: rows.map((r) => ({
          metricKey: r.employeeCode,
          metricLabel: `${r.employeeName} (${r.department})`,
          periodType: 'RANGE',
          baseTarget: r.assignedTargets,
          effectiveTarget: r.assignedTargets,
          actual: r.actualAchievements,
          remaining: r.pendingTargets,
          achievementPct: r.overallScore,
          cappedContributionPct: Math.min(100, r.overallScore),
          weightage: null,
          status: (r.status === 'UNASSIGNED' ? 'NOT_STARTED' : r.status) as any,
          excluded: false,
        })),
        stats: {
          outgoingCalls: 0,
          connectedCalls: 0,
          followUpsCompleted: 0,
          newLeadsCreated: 0,
          visitsScheduled: 0,
          visitsCompleted: 0,
          proposalsSent: 0,
          leadsWon: 0,
        },
        callVerificationLimitation: CALL_VERIFICATION_LIMITATION,
      });
      return {
        buffer,
        mimeType: 'application/pdf',
        filename: `telecaller-performance-${fromDate}-to-${toDate}.pdf`,
      };
    }

    const header = [
      'Employee ID',
      'Employee Name',
      'Department',
      'Shift',
      'Attendance',
      'Assigned',
      'Achieved',
      'Pending',
      'Overall %',
      'Status',
    ].join(',');
    const lines = rows.map((r) =>
      [
        r.employeeCode,
        `"${r.employeeName.replace(/"/g, '""')}"`,
        `"${r.department.replace(/"/g, '""')}"`,
        `"${r.shiftName.replace(/"/g, '""')}"`,
        r.attendanceStatus,
        r.assignedTargets,
        r.actualAchievements,
        r.pendingTargets,
        r.overallScore,
        r.status,
      ].join(','),
    );
    return {
      buffer: Buffer.from([header, ...lines].join('\n'), 'utf8'),
      mimeType: 'text/csv',
      filename: `telecaller-performance-${fromDate}-to-${toDate}.csv`,
    };
  }

  classifyPerformance(overallScore: number, policy?: any): 'POOR' | 'AVERAGE' | 'GOOD' {
    const poorThreshold = Number(policy?.poorThresholdPct ?? 70);
    const goodThreshold = Number(policy?.goodThresholdPct ?? 100);
    if (overallScore >= goodThreshold) return 'GOOD';
    if (overallScore >= poorThreshold) return 'AVERAGE';
    return 'POOR';
  }

  private getIstDateAndTime(now = new Date()): { businessDate: string; timeHHmm: string } {
    const datePart = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    const timePart = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(now);
    return { businessDate: datePart, timeHHmm: timePart };
  }

  private applyVars(template: string, vars: Record<string, string | number>): string {
    let out = template || '';
    for (const [k, v] of Object.entries(vars)) {
      out = out.replace(new RegExp(`{{\\s*${k}\\s*}}`, 'g'), String(v ?? ''));
    }
    return out;
  }

  async checkAndRunScheduledDailyReports(now = new Date()) {
    if (this.scheduleBusy) return;
    this.scheduleBusy = true;
    try {
      const { businessDate, timeHHmm } = this.getIstDateAndTime(now);
      const customers = await this.prisma.customer.findMany({
        select: { id: true },
      });

      for (const c of customers) {
        const policy = await this.getPolicy({ customerId: c.id }, c.id);
        const deliveryTime = policy.reportDeliveryTime || '22:00';
        if (timeHHmm < deliveryTime) continue;

        const existingRun = await this.prisma.dailyPerformanceScheduleRun.findUnique({
          where: { customerId_businessDate: { customerId: c.id, businessDate } },
        });
        if (existingRun && (existingRun.status === 'COMPLETED' || existingRun.status === 'RUNNING')) {
          continue;
        }

        await this.runScheduledDailyReportsForTenant(c.id, businessDate, { deliveryTime });
      }
    } finally {
      this.scheduleBusy = false;
    }
  }

  async runScheduledDailyReportsForTenant(
    customerId: number,
    businessDate: string,
    opts?: { deliveryTime?: string; force?: boolean },
  ) {
    const policy = await this.getPolicy({ customerId }, customerId);
    const deliveryTime = opts?.deliveryTime || policy.reportDeliveryTime || '22:00';

    if (!opts?.force) {
      const existingRun = await this.prisma.dailyPerformanceScheduleRun.findUnique({
        where: { customerId_businessDate: { customerId, businessDate } },
      });
      if (existingRun && existingRun.status === 'COMPLETED') {
        return { skipped: true, reason: 'Already completed for this date', run: existingRun };
      }
    }

    const runRow = await this.prisma.dailyPerformanceScheduleRun.upsert({
      where: { customerId_businessDate: { customerId, businessDate } },
      create: {
        customerId,
        businessDate,
        scheduledTime: deliveryTime,
        status: 'RUNNING',
      },
      update: {
        scheduledTime: deliveryTime,
        status: 'RUNNING',
        errorMessage: null,
      },
    });

    let processedCount = 0;
    let skippedCount = 0;

    try {
      const employees = await this.prisma.employee.findMany({
        where: { customerId, status: 'ACTIVE' },
        include: { shift: true, department: true, designation: true },
      });

      for (const emp of employees) {
        const computed = await this.computeAndSaveDailySnapshot(customerId, emp.id, businessDate);
        const activeMetrics = computed.perf.metrics.filter((m) => !m.excluded);
        if (activeMetrics.length === 0) {
          skippedCount++;
          continue;
        }

        const shiftEnd = computed.breakdown?.shiftEndTime || emp.shift?.endTime || '19:00';
        const att = computed.attendance;
        const shiftContinuesBeyond = Boolean(att && !att.punchOut && shiftEnd > deliveryTime);
        const isProvisional = shiftContinuesBeyond;

        const callMetric = activeMetrics.find((m) => m.metricKey === 'OUTGOING_CALLS');
        const allMandatoryCompleted =
          computed.perf.assignedTargetsCount > 0 &&
          computed.perf.completedTargetsCount === computed.perf.assignedTargetsCount;

        const assignedTargetSum = activeMetrics.reduce((s, m) => s + Number(m.effectiveTarget || 0), 0);
        const actualAchievementSum = activeMetrics.reduce((s, m) => s + Number(m.actual || 0), 0);

        await this.evaluateAndCreditCallRewards(
          customerId,
          emp.id,
          businessDate,
          computed.stats.outgoingCalls,
          computed.stats.connectedCalls,
          callMetric ? Number(callMetric.effectiveTarget || 0) : 0,
          {
            allMandatoryCompleted,
            assignedTargetSum,
            actualAchievementSum,
            achievementPct: computed.perf.overallScore,
            isFinalized: !isProvisional,
            creditToWallet: true,
          },
        );

        const classification = this.classifyPerformance(computed.perf.overallScore, policy);
        const triggerKey = `scheduled:${customerId}:${emp.id}:${businessDate}`;

        const existingReport = await this.prisma.dailyPerformanceReport.findUnique({
          where: { triggerKey },
        });
        if (existingReport) {
          skippedCount++;
          continue;
        }

        const latestVersionRow = await this.prisma.dailyPerformanceReport.findFirst({
          where: { customerId, employeeId: emp.id, businessDate },
          orderBy: { reportVersion: 'desc' },
          select: { reportVersion: true },
        });
        const nextVersion = latestVersionRow ? latestVersionRow.reportVersion + 1 : 1;

        const report = await this.prisma.dailyPerformanceReport.create({
          data: {
            customerId,
            employeeId: emp.id,
            businessDate,
            reportVersion: nextVersion,
            triggerKey,
            classification,
            isProvisional,
            finalizedAt: isProvisional ? null : new Date(),
            emailStatus: policy.emailEnabled === false ? 'SKIPPED' : 'PENDING',
            whatsappStatus: policy.whatsappEnabled === false ? 'SKIPPED' : 'PENDING',
            pushStatus: policy.pushEnabled === false ? 'SKIPPED' : 'PENDING',
            snapshotData: {
              overallScore: computed.perf.overallScore,
              classification,
              isProvisional,
              callConnectionRate: computed.perf.callConnectionRate,
              leadConversionRate: computed.perf.leadConversionRate,
              metrics: computed.perf.metrics,
              stats: computed.stats,
            } as any,
          },
        });

        await this.dispatchReportDeliveries(report.id);
        processedCount++;
      }

      const completed = await this.prisma.dailyPerformanceScheduleRun.update({
        where: { id: runRow.id },
        data: {
          status: 'COMPLETED',
          processedCount,
          skippedCount,
          completedAt: new Date(),
        },
      });
      return { success: true, run: completed };
    } catch (error: any) {
      await this.prisma.dailyPerformanceScheduleRun.update({
        where: { id: runRow.id },
        data: {
          status: 'FAILED',
          processedCount,
          skippedCount,
          errorMessage: error?.message || 'Scheduled run failed',
          completedAt: new Date(),
        },
      });
      throw error;
    }
  }

  /**
   * Called on final punch-out: does NOT send duplicate reports (replaced by 10:00 PM schedule).
   * Only finalizes a provisional report and its reward ledger if the shift continued past 10:00 PM.
   */
  async finalizeProvisionalReportAfterShift(customerId: number, employeeId: number, businessDate: string) {
    const provisionalReport = await this.prisma.dailyPerformanceReport.findFirst({
      where: { customerId, employeeId, businessDate, isProvisional: true },
      orderBy: { reportVersion: 'desc' },
    });
    if (!provisionalReport) return null;

    const computed = await this.computeAndSaveDailySnapshot(customerId, employeeId, businessDate);
    const activeMetrics = computed.perf.metrics.filter((m) => !m.excluded);
    const callMetric = activeMetrics.find((m) => m.metricKey === 'OUTGOING_CALLS');
    const allMandatoryCompleted =
      computed.perf.assignedTargetsCount > 0 &&
      computed.perf.completedTargetsCount === computed.perf.assignedTargetsCount;

    await this.evaluateAndCreditCallRewards(
      customerId,
      employeeId,
      businessDate,
      computed.stats.outgoingCalls,
      computed.stats.connectedCalls,
      callMetric ? Number(callMetric.effectiveTarget || 0) : 0,
      {
        allMandatoryCompleted,
        achievementPct: computed.perf.overallScore,
        isFinalized: true,
      },
    );

    const policy = await this.getPolicy({ customerId }, customerId);
    const classification = this.classifyPerformance(computed.perf.overallScore, policy);

    return this.prisma.dailyPerformanceReport.update({
      where: { id: provisionalReport.id },
      data: {
        isProvisional: false,
        finalizedAt: new Date(),
        classification,
        snapshotData: {
          overallScore: computed.perf.overallScore,
          classification,
          isProvisional: false,
          callConnectionRate: computed.perf.callConnectionRate,
          leadConversionRate: computed.perf.leadConversionRate,
          metrics: computed.perf.metrics,
          stats: computed.stats,
        } as any,
      },
    });
  }

  /**
   * Legacy hook kept for backwards compatibility; punch-out report delivery is replaced by 10:00 PM schedule.
   */
  async onFinalShiftPunchOut(customerId: number, employeeId: number, businessDate: string) {
    return this.finalizeProvisionalReportAfterShift(customerId, employeeId, businessDate);
  }

  async generateReportPdfBuffer(reportId: number): Promise<{ buffer: Buffer; filename: string; report: any }> {
    const report = await this.prisma.dailyPerformanceReport.findUnique({
      where: { id: reportId },
      include: {
        customer: { select: { id: true, name: true, companyName: true, logo: true } },
        employee: { include: { shift: true, department: true, designation: true } },
      },
    });
    if (!report) throw new NotFoundException(`Report #${reportId} not found`);

    const computed = await this.computeAndSaveDailySnapshot(
      report.customerId,
      report.employeeId,
      report.businessDate,
    );
    const emp = report.employee;
    const att = computed.attendance;
    const improvementAreas = computed.perf.metrics
      .filter((m) => !m.excluded && m.achievementPct < 100)
      .map((m) => `${m.metricLabel}: achieved ${m.actual}/${m.effectiveTarget} (${m.achievementPct.toFixed(1)}%)`);

    const summaryNotes = [
      `Overall daily performance score: ${computed.perf.overallScore.toFixed(1)}% across ${computed.perf.assignedTargetsCount} active target(s).`,
      `Completed ${computed.perf.completedTargetsCount} target(s); ${computed.perf.missedTargetsCount} target(s) below 100%.`,
    ];

    const policy = await this.getPolicy({ customerId: report.customerId }, report.customerId);
    const todayLedger = await this.prisma.telecallerRewardLedger.findFirst({
      where: {
        customerId: report.customerId,
        employeeId: report.employeeId,
        businessDate: report.businessDate,
        status: { not: 'REVERSED' },
      },
    });
    const monthly = await this.getMonthlyRewardSummary(
      report.customerId,
      report.employeeId,
      report.businessDate,
    );
    const walletBalance = await this.computeAvailableWalletBalance(
      this.prisma,
      report.customerId,
      report.employeeId,
    );

    const classification = this.classifyPerformance(computed.perf.overallScore, policy);
    const buffer = await renderDailyPerformancePdf({
      companyName: report.customer?.companyName || report.customer?.name || 'QB Suite',
      reportDate: report.businessDate,
      reportVersion: report.reportVersion,
      generatedAt: new Date(),
      employeeName: `${emp.firstName} ${emp.lastName}`.trim(),
      employeeCode: emp.employeeCode || `EMP-${emp.id}`,
      department: emp.department?.name || 'General',
      designation: emp.designation?.name || 'Telecaller',
      shiftName: emp.shift?.name || 'Standard Shift',
      shiftTimings: `${computed.breakdown.shiftStartTime} - ${computed.breakdown.shiftEndTime}`,
      punchInText: att?.punchIn ? `${formatTimeInTimezone(new Date(att.punchIn))} IST` : 'N/A',
      punchOutText: att?.punchOut ? `${formatTimeInTimezone(new Date(att.punchOut))} IST` : 'N/A',
      workingHoursText: `${Number(att?.workingHours || 0).toFixed(2)} hrs`,
      overallScore: computed.perf.overallScore,
      classification,
      isProvisional: Boolean(report.isProvisional),
      callConnectionRate: computed.perf.callConnectionRate,
      leadConversionRate: computed.perf.leadConversionRate,
      metrics: computed.perf.metrics,
      stats: computed.stats,
      callVerificationLimitation: CALL_VERIFICATION_LIMITATION,
      summaryNotes,
      improvementAreas,
      rewardSummary: {
        eligibility: todayLedger ? todayLedger.status : 'NOT ELIGIBLE',
        pointsToday: todayLedger?.points ?? 0,
        incentiveToday: todayLedger?.incentiveAmount ?? 0,
        monthlyPoints: monthly.monthlyPoints,
        monthlyIncentive: monthly.monthlyIncentive,
        pointsPerRupee: Math.max(0.1, Number(policy.pointsPerRupee ?? 10)),
        conversionInrAmount: Number(policy.conversionInrAmount ?? 1),
        walletBalance,
      },
    });

    return {
      buffer,
      filename: `daily-performance-${emp.employeeCode || emp.id}-${report.businessDate}-v${report.reportVersion}.pdf`,
      report,
    };
  }

  /** Staff see only their own reports; admins only their company's. */
  async assertReportAccess(user: any, reportId: number) {
    const customerId = await this.resolveCustomerId(user);
    const report = await this.prisma.dailyPerformanceReport.findFirst({
      where: { id: reportId, ...(isUserSuperAdmin(user) ? {} : { customerId }) },
      select: { employeeId: true },
    });
    if (!report) throw new NotFoundException(`Report #${reportId} not found`);
    if (!isUserAdmin(user)) {
      const self = await this.resolveEmployeeForUser(user, customerId);
      if (self?.id !== report.employeeId) throw new NotFoundException(`Report #${reportId} not found`);
    }
  }

  async dispatchReportDeliveries(reportId: number, channels?: Array<'EMAIL' | 'WHATSAPP' | 'PUSH'>) {
    const { buffer, filename, report } = await this.generateReportPdfBuffer(reportId);
    const policy = await this.getPolicy({ customerId: report.customerId }, report.customerId);
    const emp = report.employee;

    let pdfUrl = report.pdfUrl;
    if (!pdfUrl && this.s3Service) {
      try {
        const uploaded = await (this.s3Service as any).uploadBuffer?.(
          buffer,
          `telecaller-reports/${report.customerId}/${filename}`,
          'application/pdf',
        );
        if (uploaded?.url) pdfUrl = uploaded.url;
      } catch (err: any) {
        this.logger.warn(`S3 upload skipped for report #${reportId}: ${err?.message}`);
      }
    }

    const sendEmail = (!channels || channels.includes('EMAIL')) && policy.emailEnabled !== false;
    const sendWa = (!channels || channels.includes('WHATSAPP')) && policy.whatsappEnabled !== false;
    const sendPush = (!channels || channels.includes('PUSH')) && policy.pushEnabled !== false;

    const snapshotData = (report.snapshotData as any) || {};
    const scoreNum = Number(snapshotData.overallScore ?? 0);
    const score = scoreNum.toFixed(1);
    const classification: 'POOR' | 'AVERAGE' | 'GOOD' =
      (report.classification as any) || this.classifyPerformance(scoreNum, policy);

    const metricsList = Array.isArray(snapshotData.metrics) ? snapshotData.metrics.filter((m: any) => !m.excluded) : [];
    const st = snapshotData.stats || {};
    const callMetric = metricsList.find((m: any) => m.metricKey === 'OUTGOING_CALLS');
    // DT is the daily call target only (not the sum of every metric's target).
    const assignedTarget = Number(st.dailyTarget ?? callMetric?.effectiveTarget ?? 0);
    const completedCalls = Number(st.completedCalls ?? st.outgoingCalls ?? callMetric?.actual ?? 0);
    const remainingTarget = summarizeDailyCallTarget(assignedTarget, completedCalls).remaining;

    const todayLedger = await this.prisma.telecallerRewardLedger.findFirst({
      where: {
        customerId: report.customerId,
        employeeId: report.employeeId,
        businessDate: report.businessDate,
        status: { not: 'REVERSED' },
      },
    });
    const points = todayLedger?.points ?? 0;
    const incentive = Number(todayLedger?.incentiveAmount ?? 0).toFixed(2);
    const walletBalance = (
      await this.computeAvailableWalletBalance(this.prisma, report.customerId, report.employeeId)
    ).toFixed(2);
    const employeeName = `${emp.firstName} ${emp.lastName}`.trim();
    const companyName = report.customer?.companyName || report.customer?.name || 'QB Suite';
    const logoUrl = resolvePublicLogoUrl(report.customer?.logo);

    const vars: Record<string, string | number> = {
      companyName,
      employeeName,
      reportDate: report.businessDate,
      assignedTarget,
      completedCalls,
      remainingTarget,
      dailyTarget: assignedTarget,
      connectedCalls: Number(st.connectedCalls ?? 0),
      notConnectedCalls: Number(st.notConnectedCalls ?? 0),
      lostCalls: Number(st.lostCalls ?? 0),
      newStageLeads: Number(st.newStageLeads ?? 0),
      inquiries: Number(st.inquiryLeads ?? 0),
      visits: Number(st.visitsScheduled ?? 0),
      achievement: score,
      overallScore: score,
      points,
      incentive,
      creditedAmount: incentive,
      walletBalance,
      classification,
      logoUrl,
    };

    if (sendEmail && report.emailStatus !== 'SENT') {
      if (!emp.email || !this.emailService) {
        await this.prisma.dailyPerformanceReport.update({
          where: { id: reportId },
          data: { emailStatus: 'SKIPPED', emailError: !emp.email ? 'No employee email registered' : 'Email service unavailable' },
        });
      } else {
        try {
          const emailTplKey =
            classification === 'POOR'
              ? policy.emailTemplatePoor || 'daily_performance_poor'
              : classification === 'AVERAGE'
                ? policy.emailTemplateAverage || 'daily_performance_average'
                : policy.emailTemplateGood || 'daily_performance_good';

          let subject = this.applyVars(
            policy.emailSubjectTemplate || 'Daily Performance Report - {{employeeName}} ({{reportDate}})',
            vars,
          );
          let html = '';

          if (this.emailTemplateService) {
            const dbTpl = await this.emailTemplateService.findByKey(emailTplKey, report.customerId).catch(() => null);
            if (dbTpl) {
              const rendered = renderEmailTemplate(
                { subject: dbTpl.subject || subject, body: dbTpl.body },
                vars as Record<string, any>,
              );
              subject = rendered.subject;
              html = rendered.body;
            }
          }
          if (!html) {
            const sysTpl = PREDEFINED_SYSTEM_TEMPLATES.find((t) => t.key === emailTplKey);
            if (sysTpl) {
              const rendered = renderEmailTemplate(
                { subject: sysTpl.subject, body: sysTpl.body },
                vars as Record<string, any>,
              );
              subject = rendered.subject;
              html = rendered.body;
            } else {
              html = `<p>Hello ${employeeName},</p><p>Please find attached your Daily Target &amp; Performance Report for <strong>${report.businessDate}</strong>.</p><p><strong>Classification:</strong> ${classification} (${score}%)</p>`;
            }
          }

          await this.emailService.sendEmail({
            to: emp.email,
            subject,
            html,
            attachments: [{ filename, content: buffer }],
          } as any);

          await this.prisma.dailyPerformanceReport.update({
            where: { id: reportId },
            data: {
              pdfUrl: pdfUrl || report.pdfUrl,
              emailStatus: 'SENT',
              emailAttempts: { increment: 1 },
              emailSentAt: new Date(),
              emailError: null,
            },
          });
        } catch (err: any) {
          await this.prisma.dailyPerformanceReport.update({
            where: { id: reportId },
            data: {
              emailStatus: 'FAILED',
              emailAttempts: { increment: 1 },
              emailError: err?.message || 'Email delivery failed',
              nextRetryAt: new Date(Date.now() + 5 * 60_000),
            },
          });
        }
      }
    }

    if (sendWa && report.whatsappStatus !== 'SENT') {
      if (!emp.phone || !this.whatsappService) {
        await this.prisma.dailyPerformanceReport.update({
          where: { id: reportId },
          data: { whatsappStatus: 'SKIPPED', whatsappError: !emp.phone ? 'No employee phone registered' : 'WhatsApp service unavailable' },
        });
      } else {
        try {
          const waTplName =
            classification === 'POOR'
              ? policy.whatsappTemplatePoor || policy.whatsappTemplateName || 'daily_performance_poor'
              : classification === 'AVERAGE'
                ? policy.whatsappTemplateAverage || policy.whatsappTemplateName || 'daily_performance_average'
                : policy.whatsappTemplateGood || policy.whatsappTemplateName || 'daily_performance_good';

          let waRes: any;
          if (waTplName) {
            const params = [
              { type: 'text' as const, text: employeeName },
              { type: 'text' as const, text: report.businessDate },
              { type: 'text' as const, text: String(assignedTarget) },
              { type: 'text' as const, text: String(completedCalls) },
              { type: 'text' as const, text: String(remainingTarget) },
              { type: 'text' as const, text: `${score}%` },
              { type: 'text' as const, text: String(points) },
              { type: 'text' as const, text: `₹${incentive}` },
            ];
            waRes = await this.whatsappService.sendTemplate(
              emp.phone,
              waTplName,
              params,
              policy.whatsappLanguageCode || 'en_US',
              undefined,
              'DAILY_PERFORMANCE_REPORT',
              report.customerId,
              undefined,
              pdfUrl
                ? {
                    components: [
                      {
                        type: 'header',
                        parameters: [{ type: 'document', document: { link: pdfUrl, filename } }],
                      },
                    ],
                  }
                : undefined,
            );
          }

          if (!waRes?.success && (!waTplName || waRes?.error?.toLowerCase?.().includes('template'))) {
            waRes = await this.whatsappService.sendDocumentMessage({
              to: emp.phone,
              pdfBuffer: buffer,
              pdfUrl: pdfUrl || undefined,
              filename,
              caption: `Daily Performance Report (${report.businessDate}) - ${classification} (${score}%) | Points: ${points} | Incentive: ₹${incentive}`,
              requireDocument: true,
            });
          }

          if (waRes?.success) {
            await this.prisma.dailyPerformanceReport.update({
              where: { id: reportId },
              data: {
                whatsappStatus: 'SENT',
                whatsappAttempts: { increment: 1 },
                whatsappSentAt: new Date(),
                whatsappError: null,
              },
            });
          } else {
            await this.prisma.dailyPerformanceReport.update({
              where: { id: reportId },
              data: {
                whatsappStatus: waRes?.skipped ? 'SKIPPED' : 'FAILED',
                whatsappAttempts: { increment: 1 },
                whatsappError: waRes?.error || waRes?.message || waRes?.reason || 'WhatsApp delivery failed',
                nextRetryAt: waRes?.skipped ? null : new Date(Date.now() + 5 * 60_000),
              },
            });
          }
        } catch (err: any) {
          await this.prisma.dailyPerformanceReport.update({
            where: { id: reportId },
            data: {
              whatsappStatus: 'FAILED',
              whatsappAttempts: { increment: 1 },
              whatsappError: err?.message || 'WhatsApp delivery failed',
              nextRetryAt: new Date(Date.now() + 5 * 60_000),
            },
          });
        }
      }
    }

    if (sendPush && report.pushStatus !== 'SENT') {
      if (!emp.userId || !this.notificationService) {
        await this.prisma.dailyPerformanceReport.update({
          where: { id: reportId },
          data: {
            pushStatus: 'SKIPPED',
            pushError: !emp.userId ? 'No employee user account linked' : 'Notification service unavailable',
          },
        });
      } else {
        try {
          const defaultPush =
            classification === 'POOR'
              ? {
                  title: '🚨 Poor Performance',
                  body: '{{completedCalls}}/{{dailyTarget}} calls (C {{connectedCalls}} · NC {{notConnectedCalls}} · L {{lostCalls}}). You achieved {{achievement}}% of your daily target. Your target is incomplete. Check WhatsApp and Email for your detailed report.',
                }
              : classification === 'AVERAGE'
                ? {
                    title: '⭐ Average Performance',
                    body: '{{completedCalls}}/{{dailyTarget}} calls (C {{connectedCalls}} · NC {{notConnectedCalls}} · L {{lostCalls}}). You achieved {{achievement}}% of your daily target. Keep improving! Check WhatsApp and Email for your detailed report.',
                  }
                : {
                    title: '🏆 Target Achieved!',
                    body: 'Congratulations! {{completedCalls}}/{{dailyTarget}} calls (C {{connectedCalls}} · NC {{notConnectedCalls}} · L {{lostCalls}}). You completed {{achievement}}% of your target and earned {{points}} points worth ₹{{incentive}}. Check WhatsApp and Email for details.',
                  };

          const rawTitle =
            classification === 'POOR'
              ? policy.pushTitlePoor || defaultPush.title
              : classification === 'AVERAGE'
                ? policy.pushTitleAverage || defaultPush.title
                : policy.pushTitleGood || defaultPush.title;

          const rawBody =
            classification === 'POOR'
              ? policy.pushBodyPoor || defaultPush.body
              : classification === 'AVERAGE'
                ? policy.pushBodyAverage || defaultPush.body
                : policy.pushBodyGood || defaultPush.body;

          const title = this.applyVars(rawTitle, vars);
          const body = this.applyVars(rawBody, vars);

          await this.notificationService.sendPushNotification({
            userId: emp.userId,
            customerId: report.customerId,
            title,
            body,
            type: 'DAILY_PERFORMANCE_REPORT',
            data: {
              type: 'DAILY_PERFORMANCE_REPORT',
              route: '/telecaller-performance',
              businessDate: report.businessDate,
              classification,
              reportId: String(report.id),
            },
          });

          await this.prisma.dailyPerformanceReport.update({
            where: { id: reportId },
            data: {
              pushStatus: 'SENT',
              pushAttempts: { increment: 1 },
              pushSentAt: new Date(),
              pushError: null,
            },
          });
        } catch (err: any) {
          await this.prisma.dailyPerformanceReport.update({
            where: { id: reportId },
            data: {
              pushStatus: 'FAILED',
              pushAttempts: { increment: 1 },
              pushError: err?.message || 'Push delivery failed',
              nextRetryAt: new Date(Date.now() + 5 * 60_000),
            },
          });
        }
      }
    }

    return this.prisma.dailyPerformanceReport.findUnique({ where: { id: reportId } });
  }

  async getReportDeliveryHistory(
    user: any,
    customerId: number | string | undefined,
    query: { businessDate?: string; employeeId?: number; classification?: string },
  ) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const reports = await this.prisma.dailyPerformanceReport.findMany({
      where: {
        customerId: numCustomerId,
        ...(query.businessDate ? { businessDate: query.businessDate } : {}),
        ...(query.employeeId ? { employeeId: Number(query.employeeId) } : {}),
        ...(query.classification ? { classification: query.classification } : {}),
      },
      include: {
        employee: {
          select: { id: true, firstName: true, lastName: true, employeeCode: true, email: true, phone: true },
        },
      },
      orderBy: [{ businessDate: 'desc' }, { id: 'desc' }],
      take: 100,
    });
    return { success: true, data: reports };
  }

  async triggerScheduledReportsManually(user: any, customerId: number | string | undefined, businessDate?: string) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const targetDate = businessDate || this.getIstDateAndTime().businessDate;
    return this.runScheduledDailyReportsForTenant(numCustomerId, targetDate, { force: true });
  }

  async processPendingReportRetries() {
    if (this.retryBusy) return;
    this.retryBusy = true;
    try {
      const now = new Date();
      const pending = await this.prisma.dailyPerformanceReport.findMany({
        where: {
          nextRetryAt: { lte: now },
          OR: [{ emailStatus: 'FAILED' }, { whatsappStatus: 'FAILED' }, { pushStatus: 'FAILED' }],
        },
        take: 10,
      });

      for (const r of pending) {
        const policy = await this.getPolicy({ customerId: r.customerId }, r.customerId);
        const maxAttempts = Number(policy.maxRetryAttempts || 3);
        const channels: Array<'EMAIL' | 'WHATSAPP' | 'PUSH'> = [];
        if (r.emailStatus === 'FAILED' && r.emailAttempts < maxAttempts) channels.push('EMAIL');
        if (r.whatsappStatus === 'FAILED' && r.whatsappAttempts < maxAttempts) channels.push('WHATSAPP');
        if (r.pushStatus === 'FAILED' && r.pushAttempts < maxAttempts) channels.push('PUSH');

        if (channels.length === 0) {
          await this.prisma.dailyPerformanceReport.update({
            where: { id: r.id },
            data: { nextRetryAt: null },
          });
          continue;
        }
        await this.dispatchReportDeliveries(r.id, channels);
      }
    } finally {
      this.retryBusy = false;
    }
  }
}
