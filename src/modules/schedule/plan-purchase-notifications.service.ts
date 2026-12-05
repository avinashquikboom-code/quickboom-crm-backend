import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { S3Service } from '../s3/s3.service';
import { ScheduleService } from './schedule.service';
import {
  CustomerCalendarScheduleActivity,
  generateCustomerWorkCalendarPdfBuffer,
} from '../../common/utils/calendar-pdf.util';
import { BUSINESS_TIMEZONE } from '../../common/utils/timezone.util';

export type PlanPurchaseNotificationType =
  | 'PLAN_PURCHASE_CONFIRMATION'
  | 'CALENDAR_SCHEDULE_PDF';

export type PlanPurchaseNotificationChannel = 'WHATSAPP' | 'EMAIL';

export type PlanPurchaseNotificationStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'SENT'
  | 'DELIVERED'
  | 'FAILED'
  | 'SKIPPED';

export interface PlanPurchaseNotificationParams {
  customerId: number;
  subscriptionId: number;
  paymentId?: number | string;
  transactionId?: string;
  orderId?: string;
  receiptNumber?: string;
  paymentMode: 'ONLINE' | 'OFFLINE';
  amountPaid?: number;
  totalAmount?: number;
  isFullyPaid?: boolean;
}

export interface PlanPurchaseNotificationRecord {
  id?: number;
  idempotencyKey: string;
  customerId: number;
  subscriptionId: number;
  paymentId: string | null;
  notificationType: PlanPurchaseNotificationType;
  channel: PlanPurchaseNotificationChannel;
  recipient: string | null;
  templateName: string;
  pdfS3Key: string | null;
  pdfFilename: string | null;
  providerMessageId: string | null;
  providerHttpStatus?: number | null;
  providerResponse?: any;
  customerEmail?: string | null;
  customerMobile?: string | null;
  pdfMetadata?: { contentType: string; sizeBytes: number } | null;
  paymentMode?: 'ONLINE' | 'OFFLINE';
  paymentStatus?: 'FULLY_PAID' | 'PARTIALLY_PAID';
  amountPaid?: number;
  totalAmount?: number;
  status: PlanPurchaseNotificationStatus;
  sentAt: string | null;
  deliveredAt: string | null;
  errorResponse: string | null;
  retryCount: number;
}

@Injectable()
export class PlanPurchaseNotificationsService {
  private readonly logger = new Logger(PlanPurchaseNotificationsService.name);
  private readonly MODULE = 'PLAN_PURCHASE_NOTIFICATIONS';
  private readonly ACTION = 'PLAN_PURCHASE_NOTIFICATION_RECORD';

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly whatsappService?: WhatsappService,
    @Optional() private readonly s3Service?: S3Service,
    @Optional() private readonly scheduleService?: ScheduleService,
  ) {}

  private formatDate(dt?: Date | string | null): string {
    if (!dt) return 'N/A';
    const d = new Date(dt);
    if (Number.isNaN(d.getTime())) return 'N/A';
    return d.toLocaleDateString('en-IN', {
      timeZone: BUSINESS_TIMEZONE,
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  }

  private escapeHtml(v: string): string {
    return String(v || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  private sanitizeFilenamePart(name: string): string {
    const clean = String(name || 'Customer')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return clean || 'Customer';
  }

  private buildIdempotencyKey(
    subscriptionId: number,
    paymentId: number | string | undefined,
    type: PlanPurchaseNotificationType,
    channel: PlanPurchaseNotificationChannel,
  ): string {
    return `PLAN_PURCHASE:${subscriptionId}:${paymentId || 'SUB'}:${type}:${channel}`;
  }

  private async findExistingByKey(idempotencyKey: string): Promise<any | null> {
    if (!this.prisma?.auditLog?.findMany) return null;
    const rows = await this.prisma.auditLog
      .findMany({
        where: { module: this.MODULE, action: this.ACTION },
        orderBy: { createdAt: 'desc' },
        take: 100,
      })
      .catch((err: any) => { this.logger.warn(`[PLAN_PURCHASE_NOTIF_LOG_READ] ${err?.message}`); return []; });
    return rows.find((r: any) => r?.details?.idempotencyKey === idempotencyKey) || null;
  }

  private async upsertNotificationRecord(
    record: PlanPurchaseNotificationRecord,
    existingRow?: any,
  ): Promise<PlanPurchaseNotificationRecord> {
    if (!this.prisma?.auditLog) return record;
    try {
      if (existingRow?.id && this.prisma.auditLog.update) {
        const updated = await this.prisma.auditLog.update({
          where: { id: existingRow.id },
          data: { details: record as any },
        });
        return { ...record, id: updated.id };
      }
      if (this.prisma.auditLog.create) {
        const created = await this.prisma.auditLog.create({
          data: {
            action: this.ACTION,
            module: this.MODULE,
            customerId: record.customerId,
            details: record as any,
          },
        });
        return { ...record, id: created.id };
      }
    } catch (err: any) {
      this.logger.warn(`[PLAN_PURCHASE_NOTIF_LOG] ${err?.message}`);
    }
    return record;
  }

  private async markProcessing(
    key: string,
    existingRow: any,
    values: Pick<PlanPurchaseNotificationRecord, 'customerId' | 'subscriptionId' | 'paymentId' | 'notificationType' | 'channel' | 'recipient' | 'templateName' | 'pdfS3Key' | 'pdfFilename'>,
  ) {
    const current = existingRow?.details || {};
    return this.upsertNotificationRecord({
      ...current,
      ...values,
      paymentMode: current.paymentMode,
      paymentStatus: current.paymentStatus,
      amountPaid: current.amountPaid,
      totalAmount: current.totalAmount,
      idempotencyKey: key,
      providerMessageId: current.providerMessageId || null,
      providerHttpStatus: null,
      providerResponse: null,
      customerEmail: values.channel === 'EMAIL' ? values.recipient : current.customerEmail || null,
      customerMobile: values.channel === 'WHATSAPP' ? values.recipient : current.customerMobile || null,
      pdfMetadata: current.pdfMetadata || (values.pdfS3Key ? { contentType: 'application/pdf', sizeBytes: 0 } : null),
      status: 'PROCESSING',
      sentAt: null,
      deliveredAt: current.deliveredAt || null,
      errorResponse: null,
      retryCount: Number(current.retryCount || 0),
    } as PlanPurchaseNotificationRecord, existingRow);
  }

  async getNotificationHistory(subscriptionId: number, customerId?: number) {
    if (!this.prisma?.auditLog?.findMany) return [];
    const rows = await this.prisma.auditLog
      .findMany({
        where: {
          module: this.MODULE,
          action: this.ACTION,
          ...(customerId ? { customerId: Number(customerId) } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
      })
      .catch((err: any) => { this.logger.warn(`[PLAN_PURCHASE_NOTIF_LOG_READ] ${err?.message}`); return []; });
    return rows
      .filter((r: any) => Number(r?.details?.subscriptionId) === Number(subscriptionId))
      .map((r: any) => ({ id: r.id, createdAt: r.createdAt, ...(r.details || {}) }));
  }

  async listRecentNotificationHistory(customerId?: number, limit = 50) {
    if (!this.prisma?.auditLog?.findMany) return [];
    const rows = await this.prisma.auditLog
      .findMany({
        where: {
          module: this.MODULE,
          action: this.ACTION,
          ...(customerId ? { customerId: Number(customerId) } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
      })
      .catch(() => []);
    return rows.map((r: any) => ({
      id: r.id,
      createdAt: r.createdAt,
      ...(r.details || {}),
    }));
  }

  async retryNotification(
    subscriptionId: number,
    notificationId: number,
    customerId?: number,
  ) {
    const row = await this.prisma.auditLog?.findFirst?.({
      where: {
        id: Number(notificationId),
        module: this.MODULE,
        action: this.ACTION,
        ...(customerId ? { customerId: Number(customerId) } : {}),
      },
    });
    if (!row || Number((row.details as any)?.subscriptionId) !== Number(subscriptionId)) {
      throw new NotFoundException('Plan purchase notification record not found.');
    }
    const details = (row.details || {}) as unknown as PlanPurchaseNotificationRecord;
    if (details.status === 'SENT' || details.status === 'DELIVERED') {
      return { id: row.id, ...details, skippedDuplicate: true };
    }
    if (details.status === 'PROCESSING') {
      return { id: row.id, ...details, skippedDuplicate: true };
    }
    if (details.status !== 'FAILED') {
      throw new NotFoundException('Only failed notification records can be retried.');
    }
    const [subscription, payments] = await Promise.all([
      this.prisma.customerSubscription.findUnique({ where: { id: Number(subscriptionId) } }),
      this.prisma.paymentHistory.findMany({
        where: { subscriptionId: Number(subscriptionId), customerId: Number(details.customerId), status: 'SUCCESS' },
      }),
    ]);
    const verifiedPayment = payments?.find((payment: any) =>
      Number(payment.id) === Number(details.paymentId) ||
      String(payment.paymentId || '') === String(details.paymentId || '') ||
      String(payment.transactionId || '') === String(details.paymentId || ''),
    ) || payments?.[0];
    if (!subscription || !verifiedPayment) {
      throw new NotFoundException('Verified purchase payment was not found for this notification.');
    }
    return this.dispatchAllForPurchase(
      {
        customerId: details.customerId,
        subscriptionId: details.subscriptionId,
        paymentId: details.paymentId || verifiedPayment?.id,
        paymentMode: details.paymentMode || 'ONLINE',
        amountPaid: details.amountPaid,
        totalAmount: details.totalAmount,
        isFullyPaid: details.paymentStatus === 'FULLY_PAID',
      },
      {
        onlyType: details.notificationType,
        onlyChannel: details.channel,
        forceRetry: true,
      },
    );
  }

  async dispatchAllForPurchase(
    params: PlanPurchaseNotificationParams,
    options?: {
      onlyType?: PlanPurchaseNotificationType;
      onlyChannel?: PlanPurchaseNotificationChannel;
      forceRetry?: boolean;
    },
  ) {
    const customerId = Number(params.customerId);
    const subscriptionId = Number(params.subscriptionId);

    const [customer, subscription] = await Promise.all([
      this.prisma.customer.findUnique({
        where: { id: customerId },
        include: { assignedEmployeeRel: true },
      }),
      this.prisma.customerSubscription.findUnique({
        where: { id: subscriptionId },
        include: { plan: true },
      }),
    ]);

    if (!customer || !subscription) {
      this.logger.warn(
        `[PLAN_PURCHASE_NOTIF] Missing customer=${customerId} or subscription=${subscriptionId}`,
      );
      return { records: [] };
    }

    // Never send purchase communications unless a successful payment exists.
    if (!this.prisma.paymentHistory?.findMany) {
      this.logger.error('[PLAN_PURCHASE_NOTIF] Payment history is unavailable; refusing to dispatch.');
      return { records: [] };
    }
    let payments: any[];
    try {
      payments = await this.prisma.paymentHistory.findMany({
      where: { subscriptionId, customerId, status: 'SUCCESS' },
      orderBy: { createdAt: 'desc' },
      });
    } catch (error: any) {
      this.logger.error(`[PLAN_PURCHASE_NOTIF] Payment verification lookup failed subscription=${subscriptionId}: ${error?.message}`);
      return { records: [] };
    }
    if (!payments.length) {
      this.logger.warn(`[PLAN_PURCHASE_NOTIF] No successful payment for customer=${customerId}, subscription=${subscriptionId}; refusing to dispatch.`);
      return { records: [] };
    }

    const plan = subscription.plan;
    const planName = plan?.name || 'Subscription Plan';
    const customerName =
      String(customer.companyName || customer.name || '').trim() || 'Valued Customer';
    const customerEmail = String(customer.email || '').trim();
    const customerPhone = String(customer.phone || '').trim();
    const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail);
    const phoneDigits = customerPhone.replace(/\D/g, '');
    const phoneValid = phoneDigits.length >= 8 && phoneDigits.length <= 15;

    const assignedEmployeeName =
      (customer.assignedEmployeeRel
        ? `${customer.assignedEmployeeRel.firstName || ''} ${customer.assignedEmployeeRel.lastName || ''}`.trim()
        : '') ||
      String(customer.assignedEmployee || '').trim() ||
      'Assigned Account Manager';

    const companyName =
      String(customer.companyName || customer.name || '').trim() || 'QuickBoom CRM';

    const totalAmount = Number(
      params.totalAmount ??
        (subscription.billingCycle === 'YEARLY'
          ? plan?.yearlyPrice
          : plan?.monthlyPrice) ??
        params.amountPaid ??
        0,
    );
    const computedPaidFromHistory = payments.reduce(
      (sum: number, p: any) => sum + Number(p.totalAmount || 0),
      0,
    );
    const amountPaid = Number(
      params.amountPaid ?? (computedPaidFromHistory || totalAmount),
    );
    const remainingBalance = Math.max(
      0,
      Math.round((totalAmount - amountPaid) * 100) / 100,
    );
    const isFullyPaid =
      params.isFullyPaid ?? (totalAmount <= 0 || remainingBalance <= 0);
    const paymentStatusLabel = isFullyPaid ? 'FULLY_PAID' : 'PARTIALLY_PAID';
    const paymentModeLabel = params.paymentMode;
    const txRef =
      params.receiptNumber ||
      params.transactionId ||
      (payments[0]?.transactionId as string) ||
      (params.paymentId ? String(params.paymentId) : `SUB-${subscriptionId}`);

    const purchaseDateStr = this.formatDate(subscription.createdAt || new Date());
    const planStartDateStr = this.formatDate(subscription.startDate);
    const planEndDateStr = this.formatDate(subscription.endDate);

    // Fetch real chronological calendar activities from Work + MonthlySchedule
    const [works, monthlySchedules] = await Promise.all([
      (this.prisma as any).work?.findMany
        ? (this.prisma as any).work
            .findMany({
              where: { customerId, subscriptionId },
              include: { assignedTo: true },
              orderBy: { scheduledDate: 'asc' },
            })
        .catch((err: any) => { throw new Error(`Could not fetch subscription work calendar: ${err?.message || err}`); })
        : Promise.resolve([]),
      this.prisma.monthlySchedule?.findMany
        ? this.prisma.monthlySchedule
            .findMany({
              where: { customerId, subscriptionId, deletedAt: null },
              include: { assignedEmployee: true },
              orderBy: [{ year: 'asc' }, { month: 'asc' }, { startDate: 'asc' }],
            })
            .catch((err: any) => { throw new Error(`Could not fetch subscription monthly schedule: ${err?.message || err}`); })
        : Promise.resolve([]),
    ]);

    const activities: CustomerCalendarScheduleActivity[] = [];
    for (const w of works || []) {
      const emp = w.assignedTo
        ? `${w.assignedTo.firstName || ''} ${w.assignedTo.lastName || ''}`.trim()
        : assignedEmployeeName;
      activities.push({
        date: this.formatDate(w.scheduledDate),
        startTime: w.scheduledTime || '10:00 AM',
        endTime: '11:00 AM',
        activityName: w.title || String(w.workType || 'Scheduled Work'),
        workDescription: w.description || w.notes || `${planName} deliverable`,
        assignedEmployee: emp || assignedEmployeeName,
        status: String(w.status || 'SCHEDULED'),
        instructions: w.notes || undefined,
      });
    }
    if (activities.length === 0) {
      for (const ms of monthlySchedules || []) {
        const emp = ms.assignedEmployee
          ? `${ms.assignedEmployee.firstName || ''} ${ms.assignedEmployee.lastName || ''}`.trim()
          : assignedEmployeeName;
        activities.push({
          date: this.formatDate(ms.startDate),
          startTime: '10:00 AM',
          endTime: '11:00 AM',
          activityName: ms.title || `${planName} Monthly Schedule`,
          workDescription: ms.notes || `${planName} scheduled cycle`,
          assignedEmployee: emp || assignedEmployeeName,
          status: String(ms.status || 'PLANNED'),
          instructions: ms.notes || undefined,
        });
      }
    }

    // Monthly schedules are real customer schedule records; never fabricate a PDF when
    // both the work calendar and monthly schedule are empty.

    const workStartDateStr =
      activities[0]?.date ||
      this.formatDate(monthlySchedules?.[0]?.startDate || subscription.startDate);
    const firstScheduledDateStr = activities[0]?.date || 'Pending Scheduling';
    const calendarScheduleDateStr = firstScheduledDateStr;

    // Check WhatsApp Opt-in
    let whatsappOptedOut = false;
    if ((this.prisma as any)?.whatsAppConversation?.findFirst) {
      const conv = await (this.prisma as any).whatsAppConversation
        .findFirst({
          where: { customerId, linkedCustomerId: customerId },
          select: { optInStatus: true },
        })
        .catch(() => null);
      if (conv && conv.optInStatus === false) whatsappOptedOut = true;
    }
    if (!whatsappOptedOut && (this.prisma as any)?.contact?.findFirst) {
      const ct = await (this.prisma as any).contact
        .findFirst({
          where: { customerId, linkedCustomerId: customerId, deletedAt: null },
          select: { whatsappOptIn: true },
        })
        .catch(() => null);
      if (ct && ct.whatsappOptIn === false) whatsappOptedOut = true;
    }

    // Generate Calendar PDF & store in private S3 (only if activities exist)
    const pdfFilename = `${this.sanitizeFilenamePart(customerName)}_Work_Calendar_Schedule.pdf`;
    const pdfS3Key = `plan-purchase-calendars/${customerId}/subscription-${subscriptionId}-calendar.pdf`;
    let pdfBuffer: Buffer | null = null;
    let pdfError: string | null = null;

    if (activities.length === 0) {
      pdfError = 'No calendar schedule records found for this subscription.';
    } else {
      try {
        pdfBuffer = await generateCustomerWorkCalendarPdfBuffer({
          customerName,
          customerPhone: customerPhone || 'N/A',
          customerEmail: customerEmail || 'N/A',
          subscriptionId,
          companyName,
          planName,
          purchaseDate: purchaseDateStr,
          planStartDate: planStartDateStr,
          planEndDate: planEndDateStr,
          workStartDate: workStartDateStr,
          timezone: BUSINESS_TIMEZONE,
          activities,
        });
        if (!this.s3Service?.uploadPrivatePdf) throw new Error('Private S3 PDF upload service is unavailable.');
        await this.s3Service.uploadPrivatePdf(pdfBuffer, pdfS3Key, 'application/pdf');
      } catch (err: any) {
        pdfBuffer = null;
        pdfError = err?.message || 'Failed to generate or store Calendar Schedule PDF.';
        this.logger.warn(`[PLAN_PURCHASE_PDF_ERR] sub=${subscriptionId} ${pdfError}`);
      }
    }

    const records: PlanPurchaseNotificationRecord[] = [];
    const shouldRun = (
      t: PlanPurchaseNotificationType,
      c: PlanPurchaseNotificationChannel,
    ) =>
      (!options?.onlyType || options.onlyType === t) &&
      (!options?.onlyChannel || options.onlyChannel === c);

    // 1. WhatsApp: Plan Purchase Confirmation
    if (shouldRun('PLAN_PURCHASE_CONFIRMATION', 'WHATSAPP')) {
      const key = this.buildIdempotencyKey(
        subscriptionId,
        params.paymentId,
        'PLAN_PURCHASE_CONFIRMATION',
        'WHATSAPP',
      );
      const existing = await this.findExistingByKey(key);
      if (
        existing?.details &&
        ['SENT', 'DELIVERED'].includes(existing.details.status)
      ) {
        records.push({ id: existing.id, ...existing.details });
      } else {
        const rec = await this.sendWhatsAppPurchaseConfirmation({
          key,
          existingRow: existing,
          customerId,
          subscriptionId,
          paymentId: params.paymentId ? String(params.paymentId) : null,
          customerPhone,
          customerEmail,
          phoneValid,
          whatsappOptedOut,
          customerName,
          planName,
          companyName,
          purchaseDateStr,
          planStartDateStr,
          planEndDateStr,
          workStartDateStr,
          calendarScheduleDateStr,
          totalAmount,
          amountPaid,
          remainingBalance,
          paymentModeLabel,
          paymentStatusLabel,
          assignedEmployeeName,
        });
        records.push(rec);
      }
    }

    // 2. Email: Plan Purchase Confirmation
    if (shouldRun('PLAN_PURCHASE_CONFIRMATION', 'EMAIL')) {
      const key = this.buildIdempotencyKey(
        subscriptionId,
        params.paymentId,
        'PLAN_PURCHASE_CONFIRMATION',
        'EMAIL',
      );
      const existing = await this.findExistingByKey(key);
      if (
        existing?.details &&
        ['SENT', 'DELIVERED'].includes(existing.details.status)
      ) {
        records.push({ id: existing.id, ...existing.details });
      } else {
        const rec = await this.sendEmailPurchaseConfirmation({
          key,
          existingRow: existing,
          customerId,
          subscriptionId,
          paymentId: params.paymentId ? String(params.paymentId) : null,
          customerEmail,
          customerPhone,
          emailValid,
          customerName,
          planName,
          companyName,
          purchaseDateStr,
          planStartDateStr,
          planEndDateStr,
          workStartDateStr,
          calendarScheduleDateStr,
          totalAmount,
          amountPaid,
          remainingBalance,
          paymentModeLabel,
          paymentStatusLabel,
          txRef,
          assignedEmployeeName,
        });
        records.push(rec);
      }
    }

    // 3. WhatsApp: Calendar Schedule PDF Notification
    if (shouldRun('CALENDAR_SCHEDULE_PDF', 'WHATSAPP')) {
      const key = this.buildIdempotencyKey(
        subscriptionId,
        params.paymentId,
        'CALENDAR_SCHEDULE_PDF',
        'WHATSAPP',
      );
      const existing = await this.findExistingByKey(key);
      if (
        existing?.details &&
        ['SENT', 'DELIVERED'].includes(existing.details.status)
      ) {
        records.push({ id: existing.id, ...existing.details });
      } else {
        const rec = await this.sendWhatsAppCalendarPdf({
          key,
          existingRow: existing,
          customerId,
          subscriptionId,
          paymentId: params.paymentId ? String(params.paymentId) : null,
          customerPhone,
          customerEmail,
          phoneValid,
          whatsappOptedOut,
          pdfBuffer,
          pdfError,
          pdfS3Key: pdfBuffer && !pdfError ? pdfS3Key : null,
          pdfSizeBytes: pdfBuffer?.length || 0,
          pdfFilename,
          customerName,
          companyName,
          planName,
          planStartDateStr,
          planEndDateStr,
          workStartDateStr,
          firstScheduledDateStr,
          assignedEmployeeName,
        });
        records.push(rec);
      }
    }

    // 4. Email: Calendar Schedule PDF Notification
    if (shouldRun('CALENDAR_SCHEDULE_PDF', 'EMAIL')) {
      const key = this.buildIdempotencyKey(
        subscriptionId,
        params.paymentId,
        'CALENDAR_SCHEDULE_PDF',
        'EMAIL',
      );
      const existing = await this.findExistingByKey(key);
      if (
        existing?.details &&
        ['SENT', 'DELIVERED'].includes(existing.details.status)
      ) {
        records.push({ id: existing.id, ...existing.details });
      } else {
        const rec = await this.sendEmailCalendarPdf({
          key,
          existingRow: existing,
          customerId,
          subscriptionId,
          paymentId: params.paymentId ? String(params.paymentId) : null,
          customerEmail,
          customerPhone,
          emailValid,
          pdfBuffer,
          pdfError,
          pdfS3Key: pdfBuffer && !pdfError ? pdfS3Key : null,
          pdfSizeBytes: pdfBuffer?.length || 0,
          pdfFilename,
          customerName,
          companyName,
          planName,
          purchaseDateStr,
          planStartDateStr,
          planEndDateStr,
          workStartDateStr,
          firstScheduledDateStr,
          totalActivities: activities.length,
          assignedEmployeeName,
        });
        records.push(rec);
      }
    }

    return { records };
  }

  private async getApprovedMetaTemplate(customerId: number, templateName: string) {
    if (!(this.prisma as any)?.metaTemplate?.findFirst) return null;
    return (this.prisma as any).metaTemplate
      .findFirst({
        where: {
          templateName,
          deletedAt: null,
          OR: [{ customerId }, { customerId: null }],
        },
        orderBy: { customerId: 'desc' },
      })
      .catch(() => null);
  }

  private async sendWhatsAppPurchaseConfirmation(args: {
    key: string;
    existingRow: any;
    customerId: number;
    subscriptionId: number;
    paymentId: string | null;
    customerPhone: string;
    customerEmail: string;
    phoneValid: boolean;
    whatsappOptedOut: boolean;
    customerName: string;
    planName: string;
    companyName: string;
    purchaseDateStr: string;
    planStartDateStr: string;
    planEndDateStr: string;
    workStartDateStr: string;
    calendarScheduleDateStr: string;
    totalAmount: number;
    amountPaid: number;
    remainingBalance: number;
    paymentModeLabel: string;
    paymentStatusLabel: string;
    assignedEmployeeName: string;
  }): Promise<PlanPurchaseNotificationRecord> {
    const prevRetry = Number(args.existingRow?.details?.retryCount || 0);
    const base: PlanPurchaseNotificationRecord = {
      idempotencyKey: args.key,
      customerId: args.customerId,
      subscriptionId: args.subscriptionId,
      paymentId: args.paymentId,
      notificationType: 'PLAN_PURCHASE_CONFIRMATION',
      channel: 'WHATSAPP',
      recipient: args.customerPhone || null,
      customerMobile: args.customerPhone || null,
      customerEmail: args.customerEmail || null,
      templateName: 'customer_plan_purchase_confirmation',
      pdfS3Key: null,
      pdfFilename: null,
      providerMessageId: null,
      status: 'PENDING',
      sentAt: null,
      deliveredAt: null,
      errorResponse: null,
      retryCount: args.existingRow ? prevRetry + 1 : 0,
    };

    if (!args.phoneValid) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'SKIPPED',
          errorResponse: 'Customer WhatsApp phone number is missing or invalid.',
        },
        args.existingRow,
      );
    }
    if (args.whatsappOptedOut) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'SKIPPED',
          errorResponse: 'Customer has opted out of WhatsApp notifications.',
        },
        args.existingRow,
      );
    }
    if (!this.whatsappService?.sendTemplate) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'SKIPPED',
          errorResponse: 'WhatsApp service is not configured.',
        },
        args.existingRow,
      );
    }

    const dbTpl = await this.getApprovedMetaTemplate(
      args.customerId,
      'customer_plan_purchase_confirmation',
    );
    if (!dbTpl || String(dbTpl.status || '').toUpperCase() !== 'APPROVED') {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'FAILED',
          errorResponse: dbTpl
            ? `Template "customer_plan_purchase_confirmation" status is ${dbTpl.status} (must be APPROVED).`
            : 'Approved Meta template "customer_plan_purchase_confirmation" not found.',
        },
        args.existingRow,
      );
    }

    const paymentSummary = `${args.paymentStatusLabel} (${args.paymentModeLabel}) — Paid ₹${args.amountPaid} of ₹${args.totalAmount}${args.remainingBalance > 0 ? `, Balance ₹${args.remainingBalance}` : ''}`;
    await this.markProcessing(args.key, args.existingRow, base);
    await this.markProcessing(args.key, args.existingRow, base);
    const parameters = [
      args.customerName,
      args.planName,
      args.companyName,
      args.purchaseDateStr,
      args.planStartDateStr,
      args.planEndDateStr,
      args.workStartDateStr,
      args.calendarScheduleDateStr,
      `₹${args.totalAmount}`,
      `₹${args.amountPaid}`,
      `₹${args.remainingBalance}`,
      args.paymentModeLabel,
      args.paymentStatusLabel,
      args.assignedEmployeeName,
      `#${args.subscriptionId}`,
      paymentSummary,
    ].map((t) => ({ type: 'text' as const, text: String(t || 'N/A').trim() || 'N/A' }));

    try {
      const res = await this.whatsappService.sendTemplate(
        args.customerPhone,
        'customer_plan_purchase_confirmation',
        parameters,
        dbTpl.language || 'en',
        paymentSummary,
        'PLAN_PURCHASE_CONFIRMATION',
        args.customerId,
        undefined,
        {
          templateId: dbTpl.id,
          providerTemplateId: dbTpl.metaTemplateId,
          templateStatus: dbTpl.status,
          isApproved: true,
        },
      );
      if (res?.success) {
        const responseStatus = Number(res.providerStatus || 0);
        return this.upsertNotificationRecord(
          {
            ...base,
            status: 'SENT',
            providerMessageId: res.messageId || null,
      providerHttpStatus: null,
            providerResponse: res,
            sentAt: new Date().toISOString(),
          },
          args.existingRow,
        );
      }
      return this.upsertNotificationRecord(
        {
          ...base,
          status: res?.skipped ? 'SKIPPED' : 'FAILED',
          errorResponse: res?.message || res?.reason || 'WhatsApp template send failed.',
          providerHttpStatus: res?.providerStatus || null,
          providerResponse: res,
        },
        args.existingRow,
      );
    } catch (err: any) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'FAILED',
          errorResponse: err?.message || 'WhatsApp template send failed.',
        },
        args.existingRow,
      );
    }
  }

  private async sendEmailPurchaseConfirmation(args: {
    key: string;
    existingRow: any;
    customerId: number;
    subscriptionId: number;
    paymentId: string | null;
    customerEmail: string;
    customerPhone: string;
    emailValid: boolean;
    customerName: string;
    planName: string;
    companyName: string;
    purchaseDateStr: string;
    planStartDateStr: string;
    planEndDateStr: string;
    workStartDateStr: string;
    calendarScheduleDateStr: string;
    totalAmount: number;
    amountPaid: number;
    remainingBalance: number;
    paymentModeLabel: string;
    paymentStatusLabel: string;
    txRef: string;
    assignedEmployeeName: string;
  }): Promise<PlanPurchaseNotificationRecord> {
    const prevRetry = Number(args.existingRow?.details?.retryCount || 0);
    const base: PlanPurchaseNotificationRecord = {
      idempotencyKey: args.key,
      customerId: args.customerId,
      subscriptionId: args.subscriptionId,
      paymentId: args.paymentId,
      notificationType: 'PLAN_PURCHASE_CONFIRMATION',
      channel: 'EMAIL',
      recipient: args.customerEmail || null,
      customerEmail: args.customerEmail || null,
      customerMobile: args.customerPhone || null,
      templateName: 'PLAN_PURCHASE_CONFIRMATION_EMAIL',
      pdfS3Key: null,
      pdfFilename: null,
      providerMessageId: null,
      status: 'PENDING',
      sentAt: null,
      deliveredAt: null,
      errorResponse: null,
      retryCount: args.existingRow ? prevRetry + 1 : 0,
    };

    if (!args.emailValid) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'SKIPPED',
          errorResponse: 'Customer email address is missing or invalid.',
        },
        args.existingRow,
      );
    }
    if (!this.emailService?.sendEmail) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'SKIPPED',
          errorResponse: 'Email service is not configured.',
        },
        args.existingRow,
      );
    }

    const subject = `Plan Purchase and Payment Confirmation – ${args.companyName}`;
    const e = this.escapeHtml;
    const html = `
      <div style="font-family:Arial,sans-serif;color:#0F172A;line-height:1.6;max-width:620px;margin:0 auto;">
        <h2 style="color:#16A34A;margin-bottom:8px;">Plan Purchase &amp; Payment Confirmation</h2>
        <p>Dear ${e(args.customerName)},</p>
        <p>Thank you for purchasing <strong>${e(args.planName)}</strong> with <strong>${e(args.companyName)}</strong>.</p>
        <ul>
          <li><strong>Subscription ID:</strong> #${args.subscriptionId}</li>
          <li><strong>Plan Name:</strong> ${e(args.planName)}</li>
          <li><strong>Purchase Date:</strong> ${e(args.purchaseDateStr)}</li>
          <li><strong>Plan Validity:</strong> ${e(args.planStartDateStr)} to ${e(args.planEndDateStr)}</li>
          <li><strong>Work Start Date:</strong> ${e(args.workStartDateStr)}</li>
          <li><strong>Calendar Schedule Date:</strong> ${e(args.calendarScheduleDateStr)}</li>
          <li><strong>Payment Mode:</strong> ${e(args.paymentModeLabel)}</li>
          <li><strong>Total Amount:</strong> ₹${args.totalAmount}</li>
          <li><strong>Amount Paid:</strong> ₹${args.amountPaid}</li>
          <li><strong>Remaining Balance:</strong> ₹${args.remainingBalance}</li>
          <li><strong>Payment Status:</strong> ${e(args.paymentStatusLabel)}</li>
          <li><strong>Transaction / Receipt Reference:</strong> ${e(args.txRef)}</li>
          <li><strong>Assigned Representative:</strong> ${e(args.assignedEmployeeName)}</li>
        </ul>
        <p>Best regards,<br/><strong>${e(args.companyName)}</strong></p>
      </div>
    `.trim();
    const text = `Dear ${args.customerName}, your purchase of ${args.planName} (Subscription #${args.subscriptionId}) is confirmed. Paid ₹${args.amountPaid} of ₹${args.totalAmount} (${args.paymentStatusLabel}, ${args.paymentModeLabel}). Ref: ${args.txRef}.`;

    try {
      await this.markProcessing(args.key, args.existingRow, base);
      const res = await this.emailService.sendEmail({
        to: args.customerEmail,
        subject,
        html,
        text,
        recordType: 'customer',
        recordId: args.customerId,
        planId: undefined,
        channel: 'EMAIL',
        identifierKey: args.key,
        eventType: 'PLAN_PURCHASE_CONFIRMATION',
      });
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'SENT',
          providerMessageId: res?.messageId || null,
          providerResponse: { envelope: res?.envelope || null, response: res?.response || null, message: res?.message || null },
          sentAt: new Date().toISOString(),
        },
        args.existingRow,
      );
    } catch (err: any) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'FAILED',
          errorResponse: err?.message || 'Failed to send plan purchase confirmation email.',
        },
        args.existingRow,
      );
    }
  }

  private async sendWhatsAppCalendarPdf(args: {
    key: string;
    existingRow: any;
    customerId: number;
    subscriptionId: number;
    paymentId: string | null;
    customerPhone: string;
    customerEmail: string;
    phoneValid: boolean;
    whatsappOptedOut: boolean;
    pdfBuffer: Buffer | null;
    pdfError: string | null;
    pdfS3Key: string | null;
    pdfFilename: string;
    pdfSizeBytes: number;
    customerName: string;
    companyName: string;
    planName: string;
    planStartDateStr: string;
    planEndDateStr: string;
    workStartDateStr: string;
    firstScheduledDateStr: string;
    assignedEmployeeName: string;
  }): Promise<PlanPurchaseNotificationRecord> {
    const prevRetry = Number(args.existingRow?.details?.retryCount || 0);
    const base: PlanPurchaseNotificationRecord = {
      idempotencyKey: args.key,
      customerId: args.customerId,
      subscriptionId: args.subscriptionId,
      paymentId: args.paymentId,
      notificationType: 'CALENDAR_SCHEDULE_PDF',
      channel: 'WHATSAPP',
      recipient: args.customerPhone || null,
      customerMobile: args.customerPhone || null,
      templateName: 'customer_calendar_schedule_pdf',
      pdfS3Key: args.pdfS3Key,
      pdfFilename: args.pdfFilename,
      providerMessageId: null,
      status: 'PENDING',
      sentAt: null,
      deliveredAt: null,
      errorResponse: null,
      retryCount: args.existingRow ? prevRetry + 1 : 0,
      pdfMetadata: { contentType: 'application/pdf', sizeBytes: args.pdfSizeBytes },
    };

    if (!args.pdfBuffer) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: args.pdfError?.includes('No calendar schedule') ? 'SKIPPED' : 'FAILED',
          errorResponse: args.pdfError || 'Calendar PDF buffer is unavailable.',
        },
        args.existingRow,
      );
    }
    if (!args.phoneValid) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'SKIPPED',
          errorResponse: 'Customer WhatsApp phone number is missing or invalid.',
        },
        args.existingRow,
      );
    }
    if (args.whatsappOptedOut) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'SKIPPED',
          errorResponse: 'Customer has opted out of WhatsApp notifications.',
        },
        args.existingRow,
      );
    }
    if (!this.whatsappService?.sendTemplate || !this.whatsappService?.uploadMediaBuffer) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'SKIPPED',
          errorResponse: 'WhatsApp service is not configured.',
        },
        args.existingRow,
      );
    }

    const dbTpl = await this.getApprovedMetaTemplate(
      args.customerId,
      'customer_calendar_schedule_pdf',
    );
    if (!dbTpl || String(dbTpl.status || '').toUpperCase() !== 'APPROVED') {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'FAILED',
          errorResponse: dbTpl
            ? `Template "customer_calendar_schedule_pdf" status is ${dbTpl.status} (must be APPROVED).`
            : 'Approved Meta template "customer_calendar_schedule_pdf" not found.',
        },
        args.existingRow,
      );
    }

    const uploadRes = await this.whatsappService.uploadMediaBuffer(
      args.pdfBuffer,
      args.pdfFilename,
      'application/pdf',
    );
    if (!uploadRes?.success || !uploadRes.mediaId) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: uploadRes?.skipped ? 'SKIPPED' : 'FAILED',
          errorResponse: uploadRes?.error || 'Failed to upload Calendar PDF to Meta Media API.',
        },
        args.existingRow,
      );
    }

    const bodyParams = [
      args.customerName,
      args.companyName,
      args.planName,
      args.planStartDateStr,
      args.planEndDateStr,
      args.workStartDateStr,
      args.firstScheduledDateStr,
      args.assignedEmployeeName,
    ].map((t) => ({ type: 'text' as const, text: String(t || 'N/A').trim() || 'N/A' }));

    const components = [
      {
        type: 'header',
        parameters: [
          {
            type: 'document',
            document: { id: uploadRes.mediaId, filename: args.pdfFilename },
          },
        ],
      },
      {
        type: 'body',
        parameters: bodyParams,
      },
    ];

    try {
      await this.markProcessing(args.key, args.existingRow, base);
      const res = await this.whatsappService.sendTemplate(
        args.customerPhone,
        'customer_calendar_schedule_pdf',
        bodyParams,
        dbTpl.language || 'en',
        `Your Work Calendar Schedule PDF for ${args.planName} is attached.`,
        'CALENDAR_SCHEDULE_PDF',
        args.customerId,
        undefined,
        {
          templateId: dbTpl.id,
          providerTemplateId: dbTpl.metaTemplateId,
          templateStatus: dbTpl.status,
          isApproved: true,
          components,
        },
      );
      if (res?.success) {
        const responseStatus = Number(res.providerStatus || 0);
        return this.upsertNotificationRecord(
          {
            ...base,
            status: 'SENT',
            providerMessageId: res.messageId || null,
            providerHttpStatus: res.providerStatus || null,
            providerResponse: res,
            sentAt: new Date().toISOString(),
          },
          args.existingRow,
        );
      }
      return this.upsertNotificationRecord(
        {
          ...base,
          status: res?.skipped ? 'SKIPPED' : 'FAILED',
          errorResponse: res?.message || res?.reason || 'WhatsApp PDF template send failed.',
          providerHttpStatus: res?.providerStatus || null,
          providerResponse: res,
        },
        args.existingRow,
      );
    } catch (err: any) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'FAILED',
          errorResponse: err?.message || 'WhatsApp PDF template send failed.',
        },
        args.existingRow,
      );
    }
  }

  private async sendEmailCalendarPdf(args: {
    key: string;
    existingRow: any;
    customerId: number;
    subscriptionId: number;
    paymentId: string | null;
    customerEmail: string;
    customerPhone: string;
    emailValid: boolean;
    pdfBuffer: Buffer | null;
    pdfError: string | null;
    pdfS3Key: string | null;
    pdfFilename: string;
    pdfSizeBytes: number;
    customerName: string;
    companyName: string;
    planName: string;
    purchaseDateStr: string;
    planStartDateStr: string;
    planEndDateStr: string;
    workStartDateStr: string;
    firstScheduledDateStr: string;
    totalActivities: number;
    assignedEmployeeName: string;
  }): Promise<PlanPurchaseNotificationRecord> {
    const prevRetry = Number(args.existingRow?.details?.retryCount || 0);
    const base: PlanPurchaseNotificationRecord = {
      idempotencyKey: args.key,
      customerId: args.customerId,
      subscriptionId: args.subscriptionId,
      paymentId: args.paymentId,
      notificationType: 'CALENDAR_SCHEDULE_PDF',
      channel: 'EMAIL',
      recipient: args.customerEmail || null,
      customerEmail: args.customerEmail || null,
      customerMobile: args.customerPhone || null,
      templateName: 'CALENDAR_SCHEDULE_PDF_EMAIL',
      pdfS3Key: args.pdfS3Key,
      pdfFilename: args.pdfFilename,
      providerMessageId: null,
      status: 'PENDING',
      sentAt: null,
      deliveredAt: null,
      errorResponse: null,
      retryCount: args.existingRow ? prevRetry + 1 : 0,
      pdfMetadata: { contentType: 'application/pdf', sizeBytes: args.pdfSizeBytes },
    };

    if (!args.pdfBuffer) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: args.pdfError?.includes('No calendar schedule') ? 'SKIPPED' : 'FAILED',
          errorResponse: args.pdfError || 'Calendar PDF buffer is unavailable.',
        },
        args.existingRow,
      );
    }
    if (!args.emailValid) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'SKIPPED',
          errorResponse: 'Customer email address is missing or invalid.',
        },
        args.existingRow,
      );
    }
    if (!this.emailService?.sendEmail) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'SKIPPED',
          errorResponse: 'Email service is not configured.',
        },
        args.existingRow,
      );
    }

    const subject = `Your Work Calendar Schedule PDF Is Ready – ${args.companyName}`;
    const e = this.escapeHtml;
    const html = `
      <div style="font-family:Arial,sans-serif;color:#0F172A;line-height:1.6;max-width:620px;margin:0 auto;">
        <h2 style="color:#16A34A;margin-bottom:8px;">Your Work Calendar Schedule PDF Is Ready</h2>
        <p>Dear ${e(args.customerName)},</p>
        <p>Please find attached your official work calendar schedule PDF for <strong>${e(args.planName)}</strong>.</p>
        <ul>
          <li><strong>Subscription ID:</strong> #${args.subscriptionId}</li>
          <li><strong>Purchase Date:</strong> ${e(args.purchaseDateStr)}</li>
          <li><strong>Plan Validity:</strong> ${e(args.planStartDateStr)} to ${e(args.planEndDateStr)}</li>
          <li><strong>Work Start Date:</strong> ${e(args.workStartDateStr)}</li>
          <li><strong>First Scheduled Date:</strong> ${e(args.firstScheduledDateStr)}</li>
          <li><strong>Total Scheduled Activities:</strong> ${args.totalActivities}</li>
          <li><strong>Assigned Representative:</strong> ${e(args.assignedEmployeeName)}</li>
        </ul>
        <p>Best regards,<br/><strong>${e(args.companyName)}</strong></p>
      </div>
    `.trim();
    const text = `Dear ${args.customerName}, your Work Calendar Schedule PDF for ${args.planName} (${args.totalActivities} scheduled activities starting ${args.firstScheduledDateStr}) is attached.`;

    try {
      await this.markProcessing(args.key, args.existingRow, base);
      const res = await this.emailService.sendEmail({
        to: args.customerEmail,
        subject,
        html,
        text,
        recordType: 'customer',
        recordId: args.customerId,
        channel: 'EMAIL',
        identifierKey: args.key,
        eventType: 'CALENDAR_SCHEDULE_PDF',
        attachments: [
          {
            filename: args.pdfFilename,
            content: args.pdfBuffer,
            contentType: 'application/pdf',
          },
        ],
      });
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'SENT',
          providerMessageId: res?.messageId || null,
          providerResponse: { envelope: res?.envelope || null, response: res?.response || null, message: res?.message || null },
          sentAt: new Date().toISOString(),
        },
        args.existingRow,
      );
    } catch (err: any) {
      return this.upsertNotificationRecord(
        {
          ...base,
          status: 'FAILED',
          errorResponse: err?.message || 'Failed to send Calendar Schedule PDF email.',
        },
        args.existingRow,
      );
    }
  }
}
