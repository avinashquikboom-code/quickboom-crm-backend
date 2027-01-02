import { ModuleRef } from '@nestjs/core';
import { syncPosInvoicePayment } from '../subscription/pos-plan-sync.util';
import { Injectable, Logger, NotFoundException, UnauthorizedException, ForbiddenException, BadRequestException, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CreateInvoiceDto,
  UpdateInvoiceDto,
  BulkDeleteInvoiceDto,
  RecordInvoicePaymentDto,
  VerifyInvoicePaymentDto,
  RescheduleInstallmentDto,
  GeneratePaymentLinkDto,
  CancelInvoiceDto,
  SendInvoiceCommunicationDto,
} from './dto/invoice.dto';
import { InvoiceStatus, WorkStatus } from '@prisma/client';
import { assertPosScopeAccess } from '../../common/utils/pos-access.util';
import { isUserSuperAdmin, isUserAdmin, isUserAdminOrStaff } from '../../common/utils/role.util';
import { Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import PDFDocument = require('pdfkit');
import { drawPdfHeaderLogo } from '../../common/utils/report-branding.util';
import { formatInrCurrency } from '../receipt/receipt.service';
import {
  allocateNextPaymentReceiptNumber,
  allocateNextTaxInvoiceNumber,
} from './invoice-numbering.util';
import { EmailService } from '../email/email.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { FinancialMetricsService } from './financial-metrics.service';
import { resolveExpectedInvoiceNo, softDeletePurchasesGlobal } from './purchase-deletion.util';
import { billingCycleDurationMonths } from '../subscription/billing-cycle.util';
import { calculateDefaultNextPaymentDate } from '../../common/utils/subscription-date.util';
import { getBusinessDayRange } from '../../common/utils/timezone.util';
import {
  roundCurrency,
  isOnlinePaymentMethod,
  resolvePaymentModeFromTransactions,
  computeNextBillingFromSubscription,
  resolveInvoiceDisplayStatus,
  generateInvoicePaymentReceiptPdfBuffer,
} from './invoice-billing.helper';
import {
  parseCalendarDateInput,
  resolveSubscriptionActivationDate,
  resolveSubscriptionExpiryDate,
  calculatePlanExpiry,
  utcCalendarDateKey,
} from '../../common/utils/subscription-date.util';

export const INVOICE_ISSUER = Object.freeze({
  brand: 'QB SUITE',
  companyName: 'QUIK BOOM MARKETING AGENCY',
  address: [
    'FP 68, Gorwa Ankodia, 30MTRS, Canal Ring Road,',
    'near Shivanta Iris, Gorwa,',
    'Vadodara, Gujarat 391330',
  ].join('\n'),
  supportEmail: 'support@quikboom.in',
});

@Injectable()
export class InvoiceService {
  private readonly logger = new Logger(InvoiceService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly whatsappService?: WhatsappService,
    @Optional() private readonly financialMetrics?: FinancialMetricsService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  private parsePlanActivationFromNotes(notes?: string | null): Date | null {
    if (!notes) return null;
    const match = notes.match(/Plan activation:\s*(\d{4}-\d{2}-\d{2})/i);
    return match ? parseCalendarDateInput(match[1]) : null;
  }

  private toUtcCalendarDate(date: Date): Date {
    const d = new Date(date);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));
  }

  /**
   * First applicable calendar/service date for a purchased plan (customer Work or monthly schedule).
   */
  private async resolveFirstCalendarScheduleStartDate(
    customerId: number,
    subscriptionId?: number | null,
  ): Promise<Date | null> {
    if (!subscriptionId) return null;

    const firstWork = await this.prisma.work.findFirst({
      where: {
        customerId,
        subscriptionId,
        status: { not: WorkStatus.CANCELLED },
      },
      orderBy: { scheduledDate: 'asc' },
      select: { scheduledDate: true },
    });
    if (firstWork?.scheduledDate) {
      return this.toUtcCalendarDate(firstWork.scheduledDate);
    }

    const firstMonthly = await this.prisma.monthlySchedule.findFirst({
      where: {
        customerId,
        subscriptionId,
        deletedAt: null,
      },
      orderBy: { startDate: 'asc' },
      select: { startDate: true },
    });
    if (firstMonthly?.startDate) {
      return this.toUtcCalendarDate(firstMonthly.startDate);
    }

    return null;
  }

  /** Authoritative plan start/end for tax invoice (subscription), separate from issueDate (purchase). */
  async resolveInvoicePlanDates(inv: {
    invoiceNo: string;
    customerId: number;
    issueDate: Date;
    notes?: string | null;
    subscription?: any;
  }): Promise<{ purchaseDate: Date; activationDate: Date; expiryDate: Date }> {
    if (inv.subscription) {
      const sub = inv.subscription;
      const purchaseDate = new Date(sub.purchaseDate ?? sub.startDate ?? inv.issueDate);
      const activationDate = new Date(sub.startDate ?? purchaseDate);
      const durationMonths =
        sub.billingCycle === 'YEARLY'
          ? 12
          : sub.billingCycle === 'HALF_YEARLY'
            ? 6
            : sub.billingCycle === 'QUARTERLY'
              ? 3
              : 1;
      const expiryDate = resolveSubscriptionExpiryDate(activationDate, durationMonths, sub.endDate);
      return { purchaseDate, activationDate, expiryDate };
    }

    const purchaseDate = new Date(inv.issueDate);
    let activationDate = this.parsePlanActivationFromNotes(inv.notes);
    let expiryDate: Date | null = null;

    const invPaymentIdMatch = inv.invoiceNo.match(/^INV-\d{4}-0*(\d+)$/i);
    const linkedPaymentId = invPaymentIdMatch ? Number(invPaymentIdMatch[1]) : null;

    const payment = await this.prisma.paymentHistory.findFirst({
      where: {
        customerId: inv.customerId,
        deletedAt: null,
        status: { in: ['SUCCESS', 'PAID'] },
        OR: [
          ...(linkedPaymentId ? [{ id: linkedPaymentId }] : []),
          { invoiceUrl: inv.invoiceNo },
        ],
      },
      include: { subscription: true },
      orderBy: { createdAt: 'desc' },
    });

    if (payment?.subscription) {
      const sub = payment.subscription;
      const durationMonths = sub.billingCycle === 'YEARLY' || payment.billingCycle === 'YEARLY' ? 12 : 1;

      activationDate = resolveSubscriptionActivationDate(payment.createdAt, sub.startDate);
      expiryDate = resolveSubscriptionExpiryDate(activationDate, durationMonths, sub.endDate);
    } else if (activationDate) {
      expiryDate = calculatePlanExpiry(activationDate, 1);
    }

    if (!activationDate) {
      activationDate = resolveSubscriptionActivationDate(purchaseDate, null);
    }
    if (!expiryDate) {
      expiryDate = calculatePlanExpiry(activationDate, 1);
    }

    return { purchaseDate, activationDate, expiryDate };
  }

  async reconcileCustomerInvoices(customerId: number): Promise<void> {
    if (!customerId || isNaN(customerId) || customerId <= 0) return;
    try {
      const successfulPayments = await this.prisma.paymentHistory.findMany({
        where: {
          customerId,
          deletedAt: null,
          status: { in: ['SUCCESS', 'PAID'] },
        },
        include: {
          subscription: {
            include: { plan: true, coupon: true, installments: { orderBy: { installmentNumber: 'asc' } } },
          },
          customer: true,
        },
        orderBy: { createdAt: 'asc' },
      });

      if (!Array.isArray(successfulPayments) || !successfulPayments.length) return;

      const allInvoices = await this.prisma.invoice.findMany({
        where: { customerId },
        include: { payments: true },
      });

      // Group payments by subscriptionId when present so partial payments consolidate into one invoice
      const groupedBySub = new Map<string, typeof successfulPayments>();
      for (const p of successfulPayments) {
        const key = p.subscriptionId ? `sub-${p.subscriptionId}` : `pay-${p.id}`;
        const arr = groupedBySub.get(key) || [];
        arr.push(p);
        groupedBySub.set(key, arr);
      }

      for (const [key, paymentsGroup] of groupedBySub.entries()) {
        const firstPay = paymentsGroup[0];
        const latestPay = paymentsGroup[paymentsGroup.length - 1];
        const sub = firstPay.subscription;

        const expectedInvoiceNo = resolveExpectedInvoiceNo(firstPay);

        const matchingInvoices = allInvoices.filter(
          (inv) =>
            (sub && inv.subscriptionId === sub.id) ||
            inv.invoiceNo === expectedInvoiceNo ||
            paymentsGroup.some(
              (p) =>
                (p.orderNumber && inv.invoiceNo === p.orderNumber) ||
                (p.invoiceUrl && inv.invoiceNo === p.invoiceUrl) ||
                (p.orderNumber && inv.notes && inv.notes.includes(p.orderNumber)) ||
                (inv.notes && inv.notes.includes(`Order: ${p.id}`)),
            ),
        );

        // A soft-deleted invoice is never recreated. Permanently deleted invoices have no row left, so
        // their PaymentHistory rows are retired (deletedAt) by hardDeletePurchasesGlobal and excluded above.
        if (matchingInvoices.some((inv) => inv.deletedAt !== null)) {
          continue;
        }

        // POS invoices are the source of truth (their PaymentHistory/InvoicePayment links are created
        // at sale time) and must never be recomputed from plan list prices.
        if (matchingInvoices.some((inv) => (inv as any).source === 'POS')) {
          continue;
        }

        const totalPaid = roundCurrency(
          paymentsGroup.reduce((sum, p) => sum + Number(p.totalAmount || p.amount || 0), 0),
        );

        let fullBase = Number(firstPay.amount) || 0;
        let fullTax = Number(firstPay.taxAmount) || 0;
        let fullTotal = roundCurrency(fullBase + fullTax);

        if (sub && sub.proposalId == null && firstPay.taxAmount == null) {
          const cycle = String(sub.billingCycle || firstPay.billingCycle || 'MONTHLY').toUpperCase();
          const planBase =
            sub.customPrice != null && Number(sub.customPrice) > 0
              ? Number(sub.customPrice)
              : sub.plan
                ? cycle === 'YEARLY'
                  ? Number(sub.plan.yearlyPrice || 0)
                  : Number(sub.plan.monthlyPrice || 0)
                : fullBase;
          const discountAmt = Number(sub.discountAmount || 0);
          const taxable = Math.max(0, roundCurrency(planBase - discountAmt));
          const computedTax = roundCurrency(taxable * 0.18);
          const computedTotal = roundCurrency(taxable + computedTax);
          if (computedTotal > 0) {
            fullBase = taxable;
            fullTax = computedTax;
            fullTotal = computedTotal;
          }
        }

        if (fullTotal <= 0) {
          fullTotal = roundCurrency(
            paymentsGroup.reduce((sum, p) => sum + Number(p.totalAmount || p.amount || 0), 0),
          );
          if (firstPay.taxAmount != null || sub?.proposalId != null) {
            fullTax = Number(firstPay.taxAmount ?? 0);
            fullBase = roundCurrency(Math.max(0, fullTotal - fullTax));
          } else {
            fullBase = roundCurrency(fullTotal / 1.18);
            fullTax = roundCurrency(fullTotal - fullBase);
          }
        }

        const effectivePaid = Math.min(totalPaid, fullTotal);
        const balanceAmount = Math.max(0, roundCurrency(fullTotal - effectivePaid));
        const isFullyPaid = balanceAmount <= 0.01;
        const resolvedMode = resolvePaymentModeFromTransactions(
          paymentsGroup.map((p) => ({
            paymentMode: isOnlinePaymentMethod(p.paymentMethod) ? 'ONLINE' : 'OFFLINE',
            paymentMethod: p.paymentMethod,
            status: 'CONFIRMED',
            amount: Number(p.totalAmount || p.amount || 0),
          })),
        );

        const pendingInst = sub?.installments?.find((inst: any) =>
          ['PENDING', 'DUE', 'OVERDUE'].includes(String(inst.status || '').toUpperCase()),
        );
        const nextInstDate = !isFullyPaid
          ? pendingInst?.dueDate ||
            (() => {
              const d = new Date(firstPay.createdAt);
              d.setDate(d.getDate() + 30);
              return d;
            })()
          : null;
        const nextInstAmt = !isFullyPaid ? Number(pendingInst?.totalAmount || balanceAmount) : null;
        const billingInfo = computeNextBillingFromSubscription(sub);

        const planName = firstPay.planName || sub?.plan?.name || 'CRM Subscription Plan';
        const cycle = String(firstPay.billingCycle || sub?.billingCycle || 'MONTHLY');
        const planActivation = resolveSubscriptionActivationDate(firstPay.createdAt, sub?.startDate);

        let targetInvoice = matchingInvoices.find((inv) => inv.deletedAt === null);

        if (!targetInvoice) {
          let contact = await this.prisma.contact.findFirst({
            where: { customerId, deletedAt: null },
          });
          if (!contact) {
            contact = await this.prisma.contact.create({
              data: {
                customerId,
                firstName: firstPay.customer?.companyName || firstPay.customer?.name || 'Customer',
                lastName: 'Billing',
                email: firstPay.customer?.email || `billing-${customerId}@quikboom.com`,
                phone: firstPay.customer?.phone || 'N/A',
              },
            });
          }

          targetInvoice = await this.prisma.invoice.create({
            data: {
              customerId,
              contactId: contact.id,
              subscriptionId: sub?.id || null,
              invoiceNo: expectedInvoiceNo,
              status: isFullyPaid ? InvoiceStatus.PAID : InvoiceStatus.PARTIALLY_PAID,
              issueDate: firstPay.createdAt,
              dueDate: nextInstDate || firstPay.createdAt,
              subTotal: fullBase,
              taxAmount: fullTax,
              discount: Number(sub?.discountAmount || 0),
              totalAmount: fullTotal,
              paidAmount: Math.min(totalPaid, fullTotal),
              balanceAmount,
              paymentMode: resolvedMode,
              lastPaymentDate: latestPay.createdAt,
              nextInstallmentDate: nextInstDate,
              nextInstallmentAmount: nextInstAmt,
              nextBillingDate: billingInfo.nextBillingDate,
              nextBillingAmount: billingInfo.nextBillingAmount,
              billingCycle: cycle,
              planName,
              notes: `Subscription payment for ${planName} (${cycle} billing). Purchase: ${utcCalendarDateKey(firstPay.createdAt)}. Plan activation: ${utcCalendarDateKey(planActivation)}. Payment Method: ${latestPay.paymentMethod || 'RAZORPAY'}. Total Paid: ₹${totalPaid}, Balance: ₹${balanceAmount}. Order: ${firstPay.orderNumber || firstPay.id}`,
            },
            include: { payments: true },
          });
        } else if (
          Number(targetInvoice.paidAmount || 0) === 0 ||
          (sub && !targetInvoice.subscriptionId) ||
          (!isFullyPaid && targetInvoice.status === InvoiceStatus.PAID && balanceAmount > 0.01)
        ) {
          targetInvoice = await this.prisma.invoice.update({
            where: { id: targetInvoice.id },
            data: {
              subscriptionId: sub?.id || targetInvoice.subscriptionId,
              totalAmount: Math.max(Number(targetInvoice.totalAmount || 0), fullTotal),
              paidAmount: Math.min(totalPaid, Math.max(Number(targetInvoice.totalAmount || 0), fullTotal)),
              balanceAmount,
              status: isFullyPaid ? InvoiceStatus.PAID : InvoiceStatus.PARTIALLY_PAID,
              paymentMode: resolvedMode,
              lastPaymentDate: latestPay.createdAt,
              nextInstallmentDate: nextInstDate,
              nextInstallmentAmount: nextInstAmt,
              nextBillingDate: billingInfo.nextBillingDate,
              nextBillingAmount: billingInfo.nextBillingAmount,
              billingCycle: cycle,
              planName,
            },
            include: { payments: true },
          });
        }

        // Backfill InvoicePayment rows for any PaymentHistory not yet linked
        if (this.prisma.invoicePayment && targetInvoice) {
          for (const p of paymentsGroup) {
            const existsIp = await this.prisma.invoicePayment.findFirst({
              where: {
                OR: [
                  { idempotencyKey: `payhist-${p.id}` },
                  { invoiceId: targetInvoice.id, paymentHistoryId: p.id },
                ],
              },
            });
            if (!existsIp) {
              const mode = isOnlinePaymentMethod(p.paymentMethod) ? 'ONLINE' : 'OFFLINE';
              await this.prisma.invoicePayment.create({
                data: {
                  invoiceId: targetInvoice.id,
                  customerId,
                  paymentHistoryId: p.id,
                  amount: Number(p.totalAmount || p.amount || 0),
                  paymentMode: mode,
                  paymentMethod: String(p.paymentMethod || 'RAZORPAY'),
                  transactionRef: p.transactionId || p.paymentId || p.orderNumber,
                  gatewayPaymentId: p.paymentId,
                  gatewayOrderId: p.orderId,
                  receiptNo: p.invoiceUrl || `QUIKBOOM-RECEIPT-${p.createdAt.getFullYear()}-${String(p.id).padStart(6, '0')}`,
                  status: 'CONFIRMED',
                  paymentDate: p.createdAt,
                  remarks: `Reconciled ${mode.toLowerCase()} payment`,
                  idempotencyKey: `payhist-${p.id}`,
                },
              });
            }
          }
        }
      }
    } catch (err: any) {
      console.error('[RECONCILE_INVOICES_ERROR]', err?.message || err);
    }
  }

  async reconcileAllCustomerInvoices(): Promise<void> {
    try {
      const customersWithPayments = await this.prisma.paymentHistory.findMany({
        where: { status: { in: ['SUCCESS', 'PAID'] } },
        select: { customerId: true },
        distinct: ['customerId'],
      });

      for (const row of customersWithPayments) {
        if (row.customerId) {
          await this.reconcileCustomerInvoices(row.customerId);
        }
      }
    } catch (err: any) {
      console.error('[RECONCILE_ALL_INVOICES_ERROR]', err?.message || err);
    }
  }

  async findAll(
    customerId: number | string,
    query: {
      status?: InvoiceStatus | string;
      page?: number;
      limit?: number;
      search?: string;
      customerId?: number | string;
      clientId?: number | string;
      fromDate?: string;
      toDate?: string;
      dateFrom?: string;
      dateTo?: string;
      paymentMode?: string;
      subscriptionPlanId?: number | string;
    },
    user?: any,
  ) {
    const isSuperAdmin = user ? isUserSuperAdmin(user) : false;
    const rawCustId = query?.customerId || query?.clientId || customerId;
    const numCustomerId = Number(rawCustId);

    const where: any = { deletedAt: null };

    if (numCustomerId && !Number.isNaN(numCustomerId) && numCustomerId > 0) {
      where.customerId = numCustomerId;
      await this.reconcileCustomerInvoices(numCustomerId);
    } else if (!isSuperAdmin) {
      throw new UnauthorizedException('Customer context is required');
    } else {
      await this.reconcileAllCustomerInvoices();
    }

    const fromStr = query.fromDate || query.dateFrom;
    const toStr = query.toDate || query.dateTo;
    if (fromStr || toStr) {
      const start = fromStr ? getBusinessDayRange(fromStr).start : undefined;
      const end = toStr ? getBusinessDayRange(toStr).end : undefined;
      where.issueDate = {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {}),
      };
    }

    if (query.subscriptionPlanId && Number(query.subscriptionPlanId) > 0) {
      where.subscription = { planId: Number(query.subscriptionPlanId) };
    }

    if (query.paymentMode && query.paymentMode !== 'ALL') {
      where.paymentMode = String(query.paymentMode).toUpperCase();
    }

    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const skip = (page - 1) * limit;

    if (query.status && (query.status as string) !== 'ALL') {
      const rawStatus = (query.status as string).trim().toUpperCase();
      if (rawStatus === 'OVERDUE') {
        where.OR = [
          { status: InvoiceStatus.OVERDUE },
          {
            status: { in: [InvoiceStatus.PENDING, InvoiceStatus.SENT, InvoiceStatus.PARTIALLY_PAID] },
            dueDate: { lt: new Date() },
            balanceAmount: { gt: 0.01 },
          },
        ];
      } else if (rawStatus === 'PENDING' || rawStatus === 'UNPAID') {
        where.status = {
          in: [InvoiceStatus.PENDING, InvoiceStatus.DRAFT, InvoiceStatus.SENT],
        };
      } else if (Object.values(InvoiceStatus).includes(rawStatus as InvoiceStatus)) {
        where.status = rawStatus as InvoiceStatus;
      }
    }

    if (query.search && query.search.trim()) {
      const q = query.search.trim();
      const searchConds = [
        { invoiceNo: { contains: q, mode: 'insensitive' } },
        { contact: { firstName: { contains: q, mode: 'insensitive' } } },
        { contact: { lastName: { contains: q, mode: 'insensitive' } } },
        { contact: { email: { contains: q, mode: 'insensitive' } } },
        { customer: { name: { contains: q, mode: 'insensitive' } } },
        { customer: { companyName: { contains: q, mode: 'insensitive' } } },
        { planName: { contains: q, mode: 'insensitive' } },
      ];
      if (where.OR) {
        where.AND = [{ OR: where.OR }, { OR: searchConds }];
        delete where.OR;
      } else {
        where.OR = searchConds;
      }
    }

    const [items, total, financialSummary, upcomingBillingCount] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        skip,
        take: limit,
        orderBy: { issueDate: 'desc' },
        include: {
          contact: true,
          customer: true,
          items: true,
          payments: { orderBy: { paymentDate: 'desc' } },
          subscription: {
            include: {
              plan: true,
              coupon: true,
              installments: { orderBy: { installmentNumber: 'asc' } },
            },
          },
        },
      }),
      this.prisma.invoice.count({ where }),
      this.financialMetrics
        ? this.financialMetrics.getFinancialSummary({
            customerId: numCustomerId > 0 ? numCustomerId : null,
            fromDate: fromStr,
            toDate: toStr,
            paymentMode: query.paymentMode,
            subscriptionPlanId: query.subscriptionPlanId ? Number(query.subscriptionPlanId) : null,
          })
        : Promise.resolve(null),
      this.prisma.customerSubscription?.count
        ? this.prisma.customerSubscription.count({
            where: {
              ...(numCustomerId && !Number.isNaN(numCustomerId) && numCustomerId > 0 ? { customerId: numCustomerId } : {}),
              status: 'ACTIVE',
              autoRenew: true,
            },
          })
        : Promise.resolve(0),
    ]);

    const now = new Date();
    const formatted = await Promise.all((items as any[]).map(async (inv: any) => {
      const planDates = await this.resolveInvoicePlanDates(inv);
      const contactFullName = inv.contact
        ? `${inv.contact.firstName || ''} ${inv.contact.lastName || ''}`.trim()
        : '';
      const clientDisplayName = contactFullName || inv.customer?.name || inv.customer?.companyName || 'General Client';

      const calc = this.financialMetrics
        ? this.financialMetrics.computeAuthoritativeInvoice(inv, now)
        : {
            subTotal: Number(inv.subTotal || 0),
            discountAmount: Number(inv.discountAmount || 0),
            taxAmount: Number(inv.taxAmount || 0),
            totalAmount: Number(inv.totalAmount || 0),
            paidAmount: Number(inv.paidAmount || 0),
            balanceAmount: Number(inv.balanceAmount ?? Math.max(0, Number(inv.totalAmount || 0) - Number(inv.paidAmount || 0))),
            status: inv.status,
            isOverdue: Boolean(inv.isOverdue),
            paymentMode: inv.paymentMode || 'NOT_PAID',
            paymentMethod: null,
            paymentMethods: [],
            lastPaymentDate: inv.lastPaymentDate || null,
            planName: inv.planName || 'CRM Subscription Plan',
            billingCycle: inv.billingCycle || null,
            nextInstallmentDate: inv.nextInstallmentDate || null,
            nextInstallmentAmount: inv.nextInstallmentAmount != null ? Number(inv.nextInstallmentAmount) : null,
            nextBillingDate: inv.nextBillingDate || null,
            nextBillingAmount: inv.nextBillingAmount != null ? Number(inv.nextBillingAmount) : null,
          };

      return {
        id: inv.id,
        invoiceNumber: inv.invoiceNo,
        invoiceNo: inv.invoiceNo,
        customerId: inv.customerId,
        subscriptionId: inv.subscriptionId,
        clientName: clientDisplayName,
        customerName: inv.customer?.name || 'General Client',
        companyName: inv.customer?.companyName || inv.customer?.name || 'General Client',
        issueDate: inv.issueDate,
        invoiceDate: inv.issueDate,
        purchaseDate: planDates.purchaseDate,
        activationDate: planDates.activationDate,
        planStartDate: planDates.activationDate,
        expiryDate: planDates.expiryDate,
        planEndDate: planDates.expiryDate,
        dueDate: inv.dueDate,
        amount: `₹${calc.totalAmount.toLocaleString('en-IN')}`,
        subTotal: calc.subTotal,
        discountAmount: calc.discountAmount,
        taxAmount: calc.taxAmount,
        tax: calc.taxAmount,
        totalAmount: calc.totalAmount,
        total: calc.totalAmount,
        paidAmount: calc.paidAmount,
        balanceAmount: calc.balanceAmount,
        outstandingBalance: calc.balanceAmount,
        status: calc.status,
        paymentStatus: calc.status,
        isOverdue: calc.isOverdue,
        paymentMode: calc.paymentMode,
        paymentMethod: calc.paymentMethod,
        paymentMethods: calc.paymentMethods,
        lastPaymentDate: calc.lastPaymentDate,
        paymentDate: calc.lastPaymentDate,
        nextInstallmentDate: calc.nextInstallmentDate,
        nextInstallmentAmount: calc.nextInstallmentAmount,
        nextBillingDate: calc.nextBillingDate,
        nextBillingAmount: calc.nextBillingAmount,
        billingCycle: calc.billingCycle,
        planName: calc.planName,
        notes: inv.notes,
        contact: inv.contact,
        customer: inv.customer,
        items: inv.items || [],
        payments: inv.payments || [],
      };
    }));

    const totalPages = Math.ceil(total / limit) || 1;
    const c = financialSummary?.counts || {
      total,
      paid: 0,
      partiallyPaid: 0,
      pending: 0,
      overdue: 0,
      draft: 0,
      cancelled: 0,
    };

    return {
      data: formatted,
      items: formatted,
      summary: {
        totalInvoices: c.total,
        paidInvoices: c.paid,
        partiallyPaidInvoices: c.partiallyPaid,
        pendingPayments: c.pending,
        pendingInvoices: c.pending,
        overdueInvoices: c.overdue,
        draftInvoices: c.draft,
        cancelledInvoices: c.cancelled,
        totalInvoiceAmount: financialSummary?.totalInvoicedAmount ?? 0,
        totalBilledAmount: financialSummary?.totalInvoicedAmount ?? 0,
        totalCollected: financialSummary?.totalCollectedAmount ?? 0,
        totalCollectedAmount: financialSummary?.totalCollectedAmount ?? 0,
        outstandingBalance: financialSummary?.outstandingReceivables ?? 0,
        overdueAmount: financialSummary?.overdueAmount ?? 0,
        upcomingBillingAmount: financialSummary?.upcomingBillingAmount ?? 0,
        upcomingCollectionsTotal: financialSummary?.upcomingCollectionsTotal ?? 0,
        onlineCollections: financialSummary?.onlineCollections ?? 0,
        offlineCollections: financialSummary?.offlineCollections ?? 0,
        refundedAmount: financialSummary?.refundedAmount ?? 0,
      },
      counts: {
        ...c,
        upcomingBilling: upcomingBillingCount,
      },
      pagination: {
        page,
        pageSize: limit,
        limit,
        total,
        totalPages,
      },
      meta: {
        total,
        page,
        limit,
        totalPages,
      },
    };
  }

  async findOne(customerId: number | string, id: number | string, user?: any) {
    const isSuperAdmin = user ? isUserSuperAdmin(user) : false;
    const isAdminOrStaff = user ? isUserAdminOrStaff(user) : false;
    const numCustomerId = Number(customerId);
    const rawId = String(id || '').trim();

    if (numCustomerId && !Number.isNaN(numCustomerId) && numCustomerId > 0) {
      await this.reconcileCustomerInvoices(numCustomerId);
    }

    const lookupInvoice = async (scopedCustomerId?: number) => {
      const custFilter =
        scopedCustomerId && !Number.isNaN(scopedCustomerId) && scopedCustomerId > 0
          ? { customerId: scopedCustomerId }
          : {};

      // 1. If numeric ID
      const numId = Number(rawId);
      if (!isNaN(numId) && numId > 0) {
        const byId = await this.prisma.invoice.findFirst({
          where: { id: numId, deletedAt: null, ...custFilter },
          include: { contact: true, items: true, customer: true },
        });
        if (byId) return byId;
      }

      // 2. Exact invoiceNo match
      if (rawId) {
        const byNo = await this.prisma.invoice.findFirst({
          where: { invoiceNo: rawId, deletedAt: null, ...custFilter },
          include: { contact: true, items: true, customer: true },
        });
        if (byNo) return byNo;
      }

      // 3. Pattern / prefix extraction (e.g. INV-2026-000002 -> 2, DOC-2 -> 2)
      if (rawId) {
        const match = rawId.match(/(\d+)(?!.*\d)/);
        if (match) {
          const extractedNum = parseInt(match[1], 10);
          if (extractedNum > 0) {
            const byExtracted = await this.prisma.invoice.findFirst({
              where: { id: extractedNum, deletedAt: null, ...custFilter },
              include: { contact: true, items: true, customer: true },
            });
            if (byExtracted) return byExtracted;
          }
        }
      }

      return null;
    };

    let invoice = await lookupInvoice(numCustomerId > 0 ? numCustomerId : undefined);
    if (!invoice && numCustomerId > 0 && (isSuperAdmin || isAdminOrStaff)) {
      invoice = await lookupInvoice(undefined);
    }

    if (!invoice) {
      throw new NotFoundException(`Invoice with ID ${rawId} not found`);
    }

    // Role-based security validation
    if (!isSuperAdmin && !isAdminOrStaff && user?.role === 'CUSTOMER') {
      const authCustId = numCustomerId || user?.customerId;
      if (authCustId && invoice.customerId !== authCustId) {
        throw new ForbiddenException('Access to this invoice is forbidden');
      }
    }

    const contactFullName = invoice.contact
      ? `${invoice.contact.firstName || ''} ${invoice.contact.lastName || ''}`.trim()
      : '';
    const clientDisplayName =
      invoice.customer?.companyName ||
      invoice.customer?.name ||
      contactFullName ||
      '—';
    const planDates = await this.resolveInvoicePlanDates(invoice);

    let telecaller: {
      id: number | null;
      employeeCode: string | null;
      fullName: string;
      phone: string | null;
    } | null = null;
    const snapTc = (invoice as any).billingSnapshot?.telecaller;
    if (snapTc?.fullName) {
      telecaller = {
        id: snapTc.id ?? null,
        employeeCode: snapTc.employeeCode ?? null,
        fullName: String(snapTc.fullName).trim(),
        phone: snapTc.phone ? String(snapTc.phone).trim() : null,
      };
    } else if ((invoice as any).assignedEmployeeId && typeof this.prisma.employee?.findUnique === 'function') {
      const emp = await this.prisma.employee.findUnique({
        where: { id: Number((invoice as any).assignedEmployeeId) },
        select: { id: true, employeeCode: true, firstName: true, lastName: true, phone: true },
      });
      if (emp) {
        telecaller = {
          id: emp.id,
          employeeCode: emp.employeeCode || `EMP-${emp.id}`,
          fullName: [emp.firstName, emp.lastName].filter(Boolean).join(' ').trim(),
          phone: emp.phone || null,
        };
      }
    } else {
      const linkedPropId = (invoice as any).posProposalId || (invoice as any).proposalId || null;
      if (linkedPropId && typeof (this.prisma as any).posProposal?.findFirst === 'function') {
        const prop = await (this.prisma as any).posProposal.findFirst({
          where: { id: Number(linkedPropId), deletedAt: null },
          include: {
            assignedEmployee: {
              select: { id: true, employeeCode: true, firstName: true, lastName: true, phone: true },
            },
          },
        });
        if (prop?.assignedEmployee) {
          const emp = prop.assignedEmployee;
          telecaller = {
            id: emp.id,
            employeeCode: emp.employeeCode || `EMP-${emp.id}`,
            fullName: [emp.firstName, emp.lastName].filter(Boolean).join(' ').trim(),
            phone: emp.phone || null,
          };
        }
      }
    }

    return {
      ...invoice,
      invoiceNumber: invoice.invoiceNo,
      clientName: clientDisplayName,
      customerName: invoice.customer?.name || '—',
      companyName: invoice.customer?.companyName || invoice.customer?.name || '—',
      telecaller,
      purchaseDate: planDates.purchaseDate,
      activationDate: planDates.activationDate,
      planStartDate: planDates.activationDate,
      expiryDate: planDates.expiryDate,
      planEndDate: planDates.expiryDate,
    };
  }

  async create(customerId: number | string, dto: CreateInvoiceDto, user?: any) {
    const isSuperAdmin = user ? isUserSuperAdmin(user) : false;
    let numCustomerId = Number(dto.customerId || customerId);

    if (!numCustomerId || Number.isNaN(numCustomerId) || numCustomerId <= 0) {
      if (dto.contactId) {
        const contact = await this.prisma.contact.findUnique({
          where: { id: Number(dto.contactId) },
        });
        if (contact?.customerId) {
          numCustomerId = contact.customerId;
        }
      }
    }

    if (!numCustomerId || Number.isNaN(numCustomerId) || numCustomerId <= 0) {
      if (!isSuperAdmin) {
        throw new UnauthorizedException('Customer context is required to create an invoice.');
      } else {
        throw new BadRequestException('Valid customer context or customer-linked contact is required to create an invoice.');
      }
    }

    // Role-based check: if normal customer, cannot create invoice for another customer
    if (!isSuperAdmin && user?.role === 'CUSTOMER') {
      const authCustId = Number(customerId || user?.customerId);
      if (authCustId && numCustomerId !== authCustId) {
        throw new ForbiddenException('Cannot create invoice for another customer');
      }
    }

    // Find contact or auto-create a primary contact for this customer
    let contactId: number | null = null;
    if (dto.contactId) {
      const contact = await this.prisma.contact.findFirst({
        where: {
          id: Number(dto.contactId),
          deletedAt: null,
        },
      });
      if (contact) {
        contactId = contact.id;
      }
    }

    if (!contactId) {
      let contact = await this.prisma.contact.findFirst({
        where: { customerId: numCustomerId, deletedAt: null },
      });
      if (!contact) {
        const customer = await this.prisma.customer.findUnique({ where: { id: numCustomerId } });
        contact = await this.prisma.contact.create({
          data: {
            customerId: numCustomerId,
            firstName: customer?.companyName || customer?.name || 'Customer',
            lastName: 'Billing',
            email: customer?.email || `billing-${numCustomerId}@quikboom.com`,
            phone: customer?.phone || 'N/A',
          },
        });
      }
      contactId = contact.id;
    }

    const totalAmount = Number(dto.totalAmount) || 0;
    const subTotal =
      dto.subTotal !== undefined && dto.subTotal !== null
        ? Number(dto.subTotal)
        : dto.taxAmount !== undefined && dto.taxAmount !== null
          ? Math.round((totalAmount - Number(dto.taxAmount)) * 100) / 100
          : Math.round((totalAmount / 1.18) * 100) / 100;
    const taxAmount =
      dto.taxAmount !== undefined && dto.taxAmount !== null
        ? Number(dto.taxAmount)
        : Math.round((totalAmount - subTotal) * 100) / 100;
    const now = new Date();
    const issueDate = dto.issueDate ? new Date(dto.issueDate) : now;
    const dueDate = dto.dueDate ? new Date(dto.dueDate) : new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const invoiceNo = dto.invoiceNo || `INV-${issueDate.getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;
    const status = dto.status || InvoiceStatus.PENDING;

    return this.prisma.invoice.create({
      data: {
        customerId: numCustomerId,
        contactId: contactId,
        invoiceNo,
        issueDate,
        dueDate,
        subTotal,
        taxAmount,
        totalAmount,
        notes: dto.notes,
        status,
      },
      include: {
        contact: true,
        customer: true,
        items: true,
      },
    });
  }

  async update(customerId: number | string, id: number | string, dto: UpdateInvoiceDto, user?: any) {
    const numId = Number(id);
    const existing = await this.findOne(customerId, numId, user);
    if ((existing as any)?.isImmutable) {
      throw new ForbiddenException(
        'Issued GST invoices are immutable and cannot be modified directly. Cancel with a credit note instead.',
      );
    }

    return this.prisma.invoice.update({
      where: { id: numId },
      data: {
        ...(dto.status && { status: dto.status }),
      },
      include: {
        contact: true,
      },
    });
  }

  /**
   * Delete a single invoice (soft-delete)
   * Enforces role authorization and tenant isolation.
   * Preserves customer and unrelated financial data.
   */
  async remove(customerId: number | string, id: number | string, user?: any) {
    const numId = Number(id);
    if (!numId || isNaN(numId)) {
      throw new BadRequestException('Valid invoice ID is required');
    }

    if (!user) {
      throw new UnauthorizedException('Authentication required');
    }

    const isSuperAdmin = isUserSuperAdmin(user);
    const isAdmin = isUserAdmin(user);
    if (!isSuperAdmin && !isAdmin) {
      throw new ForbiddenException('Admin or Super Admin permissions required to delete invoices');
    }

    const invoice = await this.prisma.invoice.findFirst({
      where: { id: numId, deletedAt: null },
      include: { customer: true },
    });

    if (!invoice) {
      throw new NotFoundException(`Invoice #${id} not found or already deleted`);
    }

    // Tenant / Customer Isolation
    if (!isSuperAdmin) {
      const callerCustomerId = Number(user.customerId);
      if (!callerCustomerId || callerCustomerId !== invoice.customerId) {
        throw new ForbiddenException('Cross-tenant data access forbidden. You cannot delete invoices belonging to another organization');
      }
    }

    const result = await softDeletePurchasesGlobal(this.prisma, [numId], user, {
      module: 'INVOICES',
      reason: 'Invoice deleted by admin',
    });

    return {
      success: true,
      message: 'Invoice deleted permanently',
      deletedId: numId,
      deletedSubscriptionIds: result.deletedSubscriptionIds,
      deletedWorkCount: result.deletedWorkCount,
    };
  }

  /**
   * Bulk delete invoices (atomic soft-delete)
   * Enforces role authorization and tenant isolation across ALL selected records.
   */
  async bulkRemove(rawIds: (number | string)[], user?: any) {
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      throw new BadRequestException('An array of invoice IDs is required');
    }

    const numericIds = Array.from(
      new Set(
        rawIds
          .map((id) => Number(id))
          .filter((n) => !isNaN(n) && n > 0)
      )
    );

    if (numericIds.length === 0) {
      throw new BadRequestException('No valid invoice IDs provided');
    }

    if (!user) {
      throw new UnauthorizedException('Authentication required');
    }

    const isSuperAdmin = isUserSuperAdmin(user);
    const isAdmin = isUserAdmin(user);
    if (!isSuperAdmin && !isAdmin) {
      throw new ForbiddenException('Admin or Super Admin permissions required to delete invoices');
    }

    const invoices = await this.prisma.invoice.findMany({
      where: {
        id: { in: numericIds },
        deletedAt: null,
      },
    });

    if (invoices.length === 0) {
      throw new NotFoundException('None of the selected invoices were found or they have already been deleted');
    }

    // Tenant / Customer Isolation for every record
    if (!isSuperAdmin) {
      const callerCustomerId = Number(user.customerId);
      const crossTenant = invoices.find((inv) => inv.customerId !== callerCustomerId);
      if (crossTenant || !callerCustomerId) {
        throw new ForbiddenException('Cross-tenant data access forbidden. One or more selected invoices belong to another organization');
      }
    }

    const foundIds = invoices.map((inv) => inv.id);
    const result = await softDeletePurchasesGlobal(this.prisma, foundIds, user, {
      module: 'INVOICES',
      reason: `Bulk delete (${foundIds.length} invoices) by admin`,
    });

    return {
      success: true,
      message: `${result.deletedCount} ${result.deletedCount === 1 ? 'invoice' : 'invoices'} deleted permanently.`,
      deletedCount: result.deletedCount,
      deletedIds: result.deletedIds,
      deletedSubscriptionIds: result.deletedSubscriptionIds,
      deletedWorkCount: result.deletedWorkCount,
    };
  }

  private resolveFontPaths(): { regular: string; bold: string } | null {
    const candidateDirs = [
      path.join(__dirname, '../../assets/fonts'),
      path.join(__dirname, '../assets/fonts'),
      path.join(process.cwd(), 'src/assets/fonts'),
      path.join(process.cwd(), 'dist/src/assets/fonts'),
      path.join(process.cwd(), 'dist/assets/fonts'),
      path.join(process.cwd(), 'assets/fonts'),
    ];

    for (const dir of candidateDirs) {
      const regular = path.join(dir, 'Roboto-Regular.ttf');
      const bold = path.join(dir, 'Roboto-Bold.ttf');
      if (fs.existsSync(regular) && fs.existsSync(bold)) {
        return { regular, bold };
      }
    }
    return null;
  }

  private resolveInvoicePlanName(invoice: any): string {
    const explicitPlanName = String(invoice?.planName || '').trim();
    if (explicitPlanName) return explicitPlanName;

    const notes = String(invoice?.notes || '');
    const subscriptionMatch = notes.match(
      /Subscription payment for\s+(.+?)(?:\s*\(|\.|$)/i,
    );
    return subscriptionMatch?.[1]?.trim() || 'QB Suite Plan & Growth Package';
  }

  async generateInvoicePdfBuffer(invoice: any, invoiceNo: string): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      try {
        console.log(`[PDF_GENERATION_START]\ndocumentId: ${invoiceNo}`);
        const doc = new PDFDocument({ margin: 40, size: 'A4', bufferPages: true });
        const chunks: Buffer[] = [];

        doc.on('data', (chunk) => chunks.push(chunk));
        doc.on('end', () => {
          const pdfBuffer = Buffer.concat(chunks);
          console.log(`[PDF_GENERATION_COMPLETE]\ndocumentId: ${invoiceNo}\nbufferSize: ${pdfBuffer.length}`);
          console.log(`[PDF_GENERATION]\nstatus: SUCCESS\nbufferSize: ${pdfBuffer.length}`);
          resolve(pdfBuffer);
        });
        doc.on('error', (err) => {
          console.error(`[PDF_GENERATION_ERROR]\ndocumentId: ${invoiceNo}\nerror: ${err.message}`);
          console.error(`[PDF_ERROR]\ndocumentType: INVOICE\ndocumentId: ${invoiceNo}\nerror: ${err.message}`);
          reject(err);
        });

        // Register Unicode Font supporting ₹ (U+20B9)
        const fontPaths = this.resolveFontPaths();
        let regularFont = 'Helvetica';
        let boldFont = 'Helvetica-Bold';

        if (fontPaths) {
          doc.registerFont('InvoiceFont', fontPaths.regular);
          doc.registerFont('InvoiceFont-Bold', fontPaths.bold);
          regularFont = 'InvoiceFont';
          boldFont = 'InvoiceFont-Bold';
        }

        const primaryColor = '#22C55E';
        const darkColor = '#0F172A';
        const grayColor = '#64748B';
        const borderCol = '#E2E8F0';
        const lightBg = '#F8FAFC';

        const leftX = 40;
        const leftWidth = 245;
        const rightX = 325;
        const rightWidth = 230;

        // Reusable Company Header:
        // Row 1: Full Quikboom logo (from dev_app/assets/images/logo.png)
        // Row 2: "QUIK BOOM MARKETING AGENCY"
        // Row 3: Registered Business Address
        const resolveFullLogoPath = (): string | null => {
          const candidates = [
            path.resolve(__dirname, '../../assets/images/full_logo.png'),
            path.resolve(__dirname, '../../src/assets/images/full_logo.png'),
            path.resolve(process.cwd(), 'dist/src/assets/images/full_logo.png'),
            path.resolve(process.cwd(), 'src/assets/images/full_logo.png'),
            path.resolve(process.cwd(), '../dev_app/assets/images/logo.png'),
          ];
          return candidates.find((p) => fs.existsSync(p)) || null;
        };

        const snapCustomer = (invoice as any).billingSnapshot?.customer;
        const snapSupplier =
          (invoice as any).resolvedSupplierSnapshot ||
          (invoice as any).billingSnapshot?.supplier ||
          null;
        const supplierRegStatus = String(
          snapSupplier?.gstRegistrationStatus || 'REGISTERED',
        ).toUpperCase();
        const isSupplierUnregistered = supplierRegStatus === 'UNREGISTERED';
        const supplierLegalName =
          String(snapSupplier?.companyLegalName || '').trim() || INVOICE_ISSUER.companyName;
        const supplierTradeName = String(snapSupplier?.companyTradeName || '').trim();
        const supplierAddressBase =
          String(snapSupplier?.companyAddress || '').trim() || INVOICE_ISSUER.address;
        const supplierStatePincode = [
          snapSupplier?.companyState,
          snapSupplier?.companyPincode,
        ]
          .filter(Boolean)
          .join(' - ');
        const supplierAddress =
          supplierStatePincode &&
          !supplierAddressBase.toLowerCase().includes(String(snapSupplier?.companyPincode || '').toLowerCase())
            ? `${supplierAddressBase}, ${supplierStatePincode}`
            : supplierAddressBase;
        const supplierGstin =
          String(snapSupplier?.companyGstin || (invoice as any).companyGstin || '').trim();
        const supplierPan = String(snapSupplier?.companyPan || '').trim();
        const supplierRegType = String(snapSupplier?.gstRegistrationType || '').trim();

        const drawCompanyHeader = (topY: number): number => {
          const logoWidth = 148;
          const logoHeight = 46;
          const fullLogoPath = resolveFullLogoPath();
          let curY = topY;

          if (fullLogoPath) {
            doc.image(fullLogoPath, leftX, curY, {
              fit: [logoWidth, logoHeight],
            });
            curY += logoHeight + 6;
          } else {
            drawPdfHeaderLogo(doc, {
              x: leftX,
              y: curY,
              maxWidth: 42,
              maxHeight: 42,
            });
            curY += 48;
          }

          const companyW = 270;
          const companyTitle =
            supplierTradeName && supplierTradeName.toLowerCase() !== supplierLegalName.toLowerCase()
              ? `${supplierLegalName} (${supplierTradeName})`
              : supplierLegalName;
          const companyH = doc
            .fontSize(9.5)
            .font(boldFont)
            .heightOfString(companyTitle, { width: companyW, lineGap: 1 });
          doc
            .fillColor(darkColor)
            .fontSize(9.5)
            .font(boldFont)
            .text(companyTitle, leftX, curY, {
              width: companyW,
              lineGap: 1,
            });
          curY += companyH + 3;

          const addrH = doc
            .fontSize(8)
            .font(regularFont)
            .heightOfString(supplierAddress, { width: companyW, lineGap: 1.5 });
          doc
            .fillColor(grayColor)
            .fontSize(8)
            .font(regularFont)
            .text(supplierAddress, leftX, curY, {
              width: companyW,
              lineGap: 1.5,
            });
          curY += addrH + 2;

          const taxMetaParts: string[] = [];
          if (supplierGstin) taxMetaParts.push(`GSTIN: ${supplierGstin}`);
          if (supplierPan) taxMetaParts.push(`PAN: ${supplierPan}`);
          if (supplierRegType && !isSupplierUnregistered) {
            taxMetaParts.push(`Reg: ${supplierRegType}`);
          } else if (isSupplierUnregistered) {
            taxMetaParts.push('Unregistered Supplier');
          }
          if (taxMetaParts.length > 0) {
            const taxMetaText = taxMetaParts.join('  |  ');
            const taxMetaH = doc
              .fontSize(7.8)
              .font(boldFont)
              .heightOfString(taxMetaText, { width: companyW, lineGap: 1 });
            doc
              .fillColor(darkColor)
              .fontSize(7.8)
              .font(boldFont)
              .text(taxMetaText, leftX, curY, { width: companyW, lineGap: 1 });
            curY += taxMetaH;
          }

          return curY;
        };

        const leftHeaderBottom = drawCompanyHeader(40);

        const invoiceHeading = isSupplierUnregistered ? 'FINAL INVOICE' : 'TAX INVOICE';
        doc
          .fillColor(darkColor)
          .fontSize(16)
          .font(boldFont)
          .text(invoiceHeading, rightX, 40, {
            width: rightWidth,
            align: 'right',
          });
        doc
          .fillColor(primaryColor)
          .fontSize(10)
          .font(boldFont)
          .text(`Invoice No.: ${invoiceNo}`, rightX, 62, {
            width: rightWidth,
            align: 'right',
          });
        const ddmmyyyy = (value: Date | string) =>
          new Date(value).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
        const purchaseDateLabel = ddmmyyyy(invoice.issueDate);
        const planStartLabel = invoice.activationDate ? ddmmyyyy(invoice.activationDate) : purchaseDateLabel;
        const planEndLabel = invoice.expiryDate ? ddmmyyyy(invoice.expiryDate) : null;

        const invoiceStatus = String(invoice.status || 'ISSUED').toUpperCase();
        const isPaid = invoiceStatus === 'PAID';
        const posOrderRef =
          invoice.invoiceNo && invoice.invoiceNo !== invoiceNo ? String(invoice.invoiceNo) : null;
        doc
          .fillColor(grayColor)
          .fontSize(8.5)
          .font(regularFont)
          .text(`Invoice Date: ${purchaseDateLabel}`, rightX, 77, {
            width: rightWidth,
            align: 'right',
          })
          .text(
            posOrderRef
              ? `POS Reference: ${posOrderRef}`
              : `Status / Type: ${invoiceStatus} • Original`,
            rightX,
            91,
            {
              width: rightWidth,
              align: 'right',
            },
          );

        const headerBottom = Math.max(leftHeaderBottom, 108) + 12;
        doc
          .moveTo(40, headerBottom)
          .lineTo(555, headerBottom)
          .strokeColor(borderCol)
          .lineWidth(1)
          .stroke();

        // Customer & Invoice Details 2-Column Section (dynamic height, zero overlap)
        const metaTop = headerBottom + 12;
        doc
          .fillColor(grayColor)
          .fontSize(8.5)
          .font(boldFont)
          .text('BILLED TO (CUSTOMER)', leftX, metaTop, { width: leftWidth });
        doc
          .fillColor(grayColor)
          .fontSize(8.5)
          .font(boldFont)
          .text('INVOICE METRICS', rightX, metaTop, { width: rightWidth });

        const snapTelecaller =
          (invoice as any).telecaller ||
          (invoice as any).billingSnapshot?.telecaller ||
          ((invoice as any).assignedEmployee
            ? {
                fullName: [
                  (invoice as any).assignedEmployee.firstName,
                  (invoice as any).assignedEmployee.lastName,
                ]
                  .filter(Boolean)
                  .join(' ')
                  .trim(),
                phone: (invoice as any).assignedEmployee.phone || null,
              }
            : null);

        const isSyntheticEmail = (email: unknown): boolean => {
          const s = String(email || '').trim().toLowerCase();
          return !s || s.endsWith('@pos.quikboom.local') || s.endsWith('@quikboom.local');
        };
        const cleanText = (val: unknown): string | null => {
          const s = String(val ?? '').trim();
          return s ? s : null;
        };

        const clientName =
          cleanText(snapCustomer?.companyName) ||
          cleanText(snapCustomer?.name) ||
          cleanText((invoice as any).customer?.companyName) ||
          cleanText((invoice as any).customer?.name) ||
          (invoice.contact && invoice.contact.customerId === invoice.customerId
            ? cleanText(`${invoice.contact.firstName || ''} ${invoice.contact.lastName || ''}`)
            : null) ||
          cleanText((invoice as any).walkInName) ||
          '—';

        const customerEmailCandidates = [
          snapCustomer?.email,
          (invoice as any).customer?.email,
          invoice.contact && invoice.contact.customerId === invoice.customerId
            ? invoice.contact?.email
            : null,
        ];
        const customerEmail =
          customerEmailCandidates.find((e) => !isSyntheticEmail(e)) || '—';

        const customerPhone =
          cleanText(snapCustomer?.phone) ||
          cleanText((invoice as any).customer?.phone) ||
          (invoice.contact && invoice.contact.customerId === invoice.customerId
            ? cleanText(invoice.contact?.phone)
            : null) ||
          cleanText((invoice as any).walkInPhone) ||
          '—';

        const customerGstin =
          cleanText((invoice as any).gstin) ||
          cleanText(snapCustomer?.gstin) ||
          cleanText((invoice as any).customer?.gstin) ||
          '—';

        const billingAddr =
          cleanText(snapCustomer?.billingAddress) ||
          cleanText((invoice as any).customer?.billingAddress) ||
          cleanText((invoice as any).customer?.address) ||
          '—';

        const placeOfSupply =
          cleanText((invoice as any).placeOfSupply) ||
          cleanText(snapCustomer?.state) ||
          cleanText((invoice as any).customer?.state) ||
          cleanText((invoice as any).customer?.city) ||
          '—';

        const customerRows: Array<{ label: string; value: string; bold?: boolean }> = [
          { label: 'Customer Name:', value: clientName, bold: true },
          { label: 'Email:', value: String(customerEmail) },
          { label: 'Phone:', value: customerPhone },
          { label: 'Customer GSTIN:', value: customerGstin },
          { label: 'Billing Address:', value: billingAddr },
        ];
        const metricRows: Array<{ label: string; value: string }> = [
          {
            label: 'Due Date:',
            value: invoice.dueDate
              ? new Date(invoice.dueDate).toLocaleDateString('en-IN')
              : 'Settled',
          },
          { label: 'Payment Status:', value: invoiceStatus },
          { label: 'Place of Supply:', value: placeOfSupply },
          { label: 'Supplier GSTIN:', value: supplierGstin || '—' },
          { label: 'Billing Mode:', value: 'Full Plan Settlement' },
          { label: 'Purchase Date:', value: purchaseDateLabel },
          { label: 'Plan Start Date:', value: planStartLabel },
          {
            label: 'Plan Validity:',
            value: `${planStartLabel}${planEndLabel ? ` - ${planEndLabel}` : ''}`,
          },
          {
            label: 'Telecaller:',
            value: cleanText(snapTelecaller?.fullName) || '—',
          },
        ];

        const renderKeyValueColumn = (
          startX: number,
          colWidth: number,
          labelWidth: number,
          startY: number,
          rows: Array<{ label: string; value: string; bold?: boolean }>,
          valueAlign: 'left' | 'right' = 'left',
        ) => {
          let curY = startY;
          const valX = startX + labelWidth + 6;
          const valWidth = Math.max(60, colWidth - labelWidth - 6);
          for (const row of rows) {
            const valFont = row.bold ? boldFont : regularFont;
            const valSize = row.bold ? 9 : 8.5;
            const valHeight = doc
              .fontSize(valSize)
              .font(valFont)
              .heightOfString(row.value, { width: valWidth, lineGap: 1.5 });
            const labelHeight = doc
              .fontSize(8)
              .font(regularFont)
              .heightOfString(row.label, { width: labelWidth });

            doc
              .fillColor(grayColor)
              .fontSize(8)
              .font(regularFont)
              .text(row.label, startX, curY, { width: labelWidth });
            doc
              .fillColor(darkColor)
              .fontSize(valSize)
              .font(valFont)
              .text(row.value, valX, curY, {
                width: valWidth,
                align: valueAlign,
                lineGap: 1.5,
              });

            curY += Math.max(15, Math.max(valHeight, labelHeight) + 5);
          }
          return curY;
        };

        const leftEndY = renderKeyValueColumn(
          leftX,
          leftWidth,
          76,
          metaTop + 16,
          customerRows,
          'left',
        );
        const rightEndY = renderKeyValueColumn(
          rightX,
          rightWidth,
          84,
          metaTop + 16,
          metricRows,
          'right',
        );

        const metaBottom = Math.max(leftEndY, rightEndY) + 8;
        doc
          .moveTo(40, metaBottom)
          .lineTo(555, metaBottom)
          .strokeColor(borderCol)
          .stroke();

        // Itemized Table Header helper (reused on page breaks)
        const drawTableHeader = (topY: number) => {
          doc.rect(40, topY, 515, 22).fill(primaryColor);
          doc.fillColor('#FFFFFF').fontSize(7.5).font(boldFont);
          doc.text('ITEM / SERVICE', 44, topY + 7, { width: 180 });
          doc.text('CYCLE', 228, topY + 7, { width: 52, align: 'center' });
          doc.text('QTY', 282, topY + 7, { width: 24, align: 'right' });
          doc.text('BASE AMT', 308, topY + 7, { width: 60, align: 'right' });
          doc.text('DISC', 370, topY + 7, { width: 48, align: 'right' });
          doc.text('GST', 420, topY + 7, { width: 64, align: 'right' });
          doc.text('TOTAL', 486, topY + 7, { width: 65, align: 'right' });
          return topY + 22;
        };

        // Itemized Table Rows (persisted POS/backend figures, zero recalculation)
        const subTotal = Number(invoice.subTotal || 0);
        const taxAmount = Number(invoice.taxAmount || 0);
        const discountAmount = Math.max(0, Number(invoice.discount || 0));
        const taxableAmount =
          (invoice as any).taxableAmount != null
            ? Number((invoice as any).taxableAmount)
            : (invoice as any).billingSnapshot?.taxableAmount != null
              ? Number((invoice as any).billingSnapshot.taxableAmount)
              : roundCurrency(Math.max(0, subTotal - discountAmount));
        const extraCharges = Math.max(0, Number(invoice.extraCharges || 0));
        const roundOffAmount = Number(invoice.roundOff || 0);
        const totalAmount = Number(invoice.totalAmount || subTotal - discountAmount + taxAmount + extraCharges + roundOffAmount);
        const paidSoFar = isPaid ? totalAmount : Math.min(totalAmount, Math.max(0, Number(invoice.paidAmount || 0)));
        const balanceDue = Math.max(0, roundCurrency(totalAmount - paidSoFar));
        const isTaxCharged = taxAmount > 0.005;
        const resolvedTaxType = String(
          (invoice as any).taxType ||
            (invoice as any).billingSnapshot?.taxType ||
            'CGST_SGST',
        ).toUpperCase();
        const isIgst = resolvedTaxType === 'IGST';
        const cgst = isIgst ? 0 : roundCurrency(taxAmount / 2);
        const sgst = isIgst ? 0 : roundCurrency(taxAmount - cgst);
        const itemRates = Array.from(
          new Set(((invoice.items || []) as any[]).filter((i) => Number(i.taxRate || 0) > 0).map((i) => Number(i.taxRate))),
        );
        const gstRate: number | null = itemRates.length === 1 ? itemRates[0] : itemRates.length === 0 ? 18 : null;
        const gstLabel = gstRate != null ? `GST ${gstRate}%` : 'GST';
        const money = (n: number) => formatInrCurrency(n);
        const discountLabel =
          invoice.discountType && Number(invoice.discountValue || 0) > 0
            ? `Discount (${String(invoice.discountType).toUpperCase() === 'PERCENTAGE' ? `${Number(invoice.discountValue)}%` : 'Flat'}):`
            : 'Discount:';
        const settlementRows: Array<{ label: string; value: string }> = [
          { label: 'Original Price:', value: money(subTotal) },
          { label: discountLabel, value: discountAmount > 0.005 ? `- ${money(discountAmount)}` : money(0) },
          { label: 'Taxable Amount:', value: money(taxableAmount) },
          ...(isTaxCharged
            ? isIgst
              ? [{ label: `IGST (${gstLabel}):`, value: `+ ${money(taxAmount)}` }]
              : [
                  { label: 'CGST:', value: `+ ${money(cgst)}` },
                  { label: 'SGST:', value: `+ ${money(sgst)}` },
                  { label: `Total GST (${gstLabel}):`, value: `+ ${money(taxAmount)}` },
                ]
            : []),
          ...(extraCharges > 0.005 ? [{ label: 'Extra Charges:', value: `+ ${money(extraCharges)}` }] : []),
          ...(Math.abs(roundOffAmount) > 0.005 ? [{ label: 'Round Off:', value: `${roundOffAmount > 0 ? '+' : '-'} ${money(Math.abs(roundOffAmount))}` }] : []),
        ];
        const summaryBoxHeight = Math.max(106, 26 + settlementRows.length * 14 + 8 + 3 * 15 + 10);

        const rawItems = Array.isArray(invoice.items) ? invoice.items : [];
        const pdfLineItems =
          rawItems.length > 0
            ? rawItems.map((it: any) => {
                const qty = Math.max(1, Number(it.quantity || 1));
                const unitPrice = Number(it.unitPrice || 0);
                const baseAmt = roundCurrency(unitPrice * qty);
                const lineDisc = Math.max(0, Number(it.discount || 0));
                const lineTaxRate = Math.max(0, Number(it.taxRate || 0));
                const lineTaxAmt = Math.max(0, Number(it.taxAmount || 0));
                const lineTotal =
                  it.total != null
                    ? Number(it.total)
                    : roundCurrency(baseAmt - lineDisc + lineTaxAmt);
                const rawCycle = it.billingCycle ? String(it.billingCycle).toUpperCase() : 'ONE-TIME';
                const cycleText = rawCycle === 'ADD_ON' ? 'Add-on' : rawCycle;
                const descLine =
                  it.description && String(it.description).trim() !== String(it.itemName || '').trim()
                    ? String(it.description).trim()
                    : rawCycle === 'ADD_ON'
                      ? 'Billing Type: Add-on'
                      : rawItems.length === 1 && planEndLabel
                        ? `Validity: ${planStartLabel} - ${planEndLabel}`
                        : '';
                return {
                  name: String(it.itemName || it.description || 'Service').trim(),
                  subLine: descLine,
                  sacCode: String(it.sacHsnCode || '998311').trim(),
                  cycle: cycleText,
                  qty,
                  baseAmt,
                  discount: lineDisc,
                  taxRate: lineTaxRate,
                  taxAmt: lineTaxAmt,
                  total: lineTotal,
                };
              })
            : [
                {
                  name: this.resolveInvoicePlanName(invoice),
                  subLine: planEndLabel
                    ? `Validity: ${planStartLabel} - ${planEndLabel}`
                    : `Invoice Reference: ${invoiceNo}`,
                  sacCode: '998311',
                  cycle: 'PLAN',
                  qty: 1,
                  baseAmt: subTotal,
                  discount: discountAmount,
                  taxRate: gstRate || 0,
                  taxAmt: taxAmount,
                  total: roundCurrency(subTotal - discountAmount + taxAmount),
                },
              ];

        const pageBottom = 770;
        let cursorY = drawTableHeader(metaBottom + 12) + 6;

        for (const item of pdfLineItems) {
          const nameHeight = doc
            .fontSize(8.5)
            .font(boldFont)
            .heightOfString(item.name, { width: 180, lineGap: 1 });
          const subLineHeight = item.subLine
            ? doc.fontSize(7.2).font(regularFont).heightOfString(item.subLine, { width: 180, lineGap: 1 })
            : 0;
          const rowHeight = Math.max(26, nameHeight + (subLineHeight > 0 ? subLineHeight + 3 : 0) + 10);

          if (cursorY + rowHeight > pageBottom) {
            doc.addPage();
            cursorY = drawTableHeader(40) + 6;
          }

          doc
            .fillColor(darkColor)
            .fontSize(8.5)
            .font(boldFont)
            .text(item.name, 44, cursorY, { width: 180, lineGap: 1 });

          if (item.subLine) {
            doc
              .fontSize(7.2)
              .font(regularFont)
              .fillColor(grayColor)
              .text(item.subLine, 44, cursorY + nameHeight + 2, { width: 180, lineGap: 1 });
          }

          doc.fillColor(darkColor).fontSize(7.8).font(regularFont);
          doc.text(item.cycle, 228, cursorY, { width: 52, align: 'center' });
          doc.text(String(item.qty), 282, cursorY, { width: 24, align: 'right' });
          doc.text(money(item.baseAmt), 308, cursorY, { width: 60, align: 'right' });
          doc.text(item.discount > 0 ? `-${money(item.discount)}` : money(0), 370, cursorY, {
            width: 48,
            align: 'right',
          });
          doc.text(
            item.taxRate > 0 ? `${money(item.taxAmt)} (${item.taxRate}%)` : money(item.taxAmt),
            420,
            cursorY,
            { width: 64, align: 'right' },
          );
          doc.font(boldFont).text(money(item.total), 486, cursorY, {
            width: 65,
            align: 'right',
          });

          cursorY += rowHeight;
          doc
            .moveTo(40, cursorY - 2)
            .lineTo(555, cursorY - 2)
            .strokeColor(borderCol)
            .stroke();
        }

        const taxTerms = isTaxCharged
          ? 'GST is charged and collected as detailed on this invoice.'
          : '';
        const terms =
          `Terms & Conditions: This is a computer-generated invoice. ${taxTerms} ` +
          'Payment once made is non-refundable. Services are provided as per the agreed plan package and validity. ' +
          `For support or billing queries, contact ${INVOICE_ISSUER.supportEmail}`;
        const termsHeight = doc
          .fontSize(7.5)
          .font(regularFont)
          .heightOfString(terms, { width: 499, align: 'center', lineGap: 2 });

        // Summary & Tax Breakdown Box (keep together; move to next page if insufficient room)
        const footerSectionHeight = summaryBoxHeight + 15 + 65 + 10 + termsHeight + 12;
        if (cursorY + 12 + footerSectionHeight > pageBottom) {
          doc.addPage();
          cursorY = 30;
        }
        const summaryTop = cursorY + 12;

        // Left Box: GST Breakdown - only when the bill actually carries GST
        if (isTaxCharged) {
          doc.rect(40, summaryTop, 245, summaryBoxHeight).fill(lightBg);
          doc.rect(40, summaryTop, 245, summaryBoxHeight).strokeColor(borderCol).stroke();

          doc
            .fillColor(darkColor)
            .fontSize(8.5)
            .font(boldFont)
            .text(`GST BREAKDOWN (${gstLabel})`, 50, summaryTop + 10);

          let taxY = summaryTop + 28;
          doc.fillColor(grayColor).fontSize(8).font(regularFont);
          if (isIgst) {
            doc
              .text(gstRate != null ? `IGST (${gstRate}%):` : 'IGST:', 50, taxY)
              .text(formatInrCurrency(taxAmount), 160, taxY, { width: 115, align: 'right' });
            taxY += 16;
          } else {
            doc
              .text(gstRate != null ? `CGST (${gstRate / 2}%):` : 'CGST:', 50, taxY)
              .text(formatInrCurrency(cgst), 160, taxY, { width: 115, align: 'right' });
            taxY += 16;
            doc
              .text(gstRate != null ? `SGST (${gstRate / 2}%):` : 'SGST:', 50, taxY)
              .text(formatInrCurrency(sgst), 160, taxY, { width: 115, align: 'right' });
            taxY += 16;
          }

          doc
            .text('Total GST:', 50, taxY)
            .fillColor(darkColor)
            .font(boldFont)
            .text(formatInrCurrency(taxAmount), 160, taxY, { width: 115, align: 'right' });

          doc
            .moveTo(50, taxY + 16)
            .lineTo(275, taxY + 16)
            .strokeColor(borderCol)
            .stroke();
          doc
            .fillColor(isPaid ? primaryColor : '#B45309')
            .fontSize(8.2)
            .font(boldFont)
            .text(
              isPaid ? 'Tax Status: Paid in Full' : 'Tax Status: Included in Balance Due',
              50,
              taxY + 24,
              { width: 225 },
            );
        }

        // Right Box: Payment Settlement
        doc.rect(310, summaryTop, 245, summaryBoxHeight).fill(lightBg);
        doc.rect(310, summaryTop, 245, summaryBoxHeight).strokeColor(borderCol).stroke();

        doc.fillColor(darkColor).fontSize(8.5).font(boldFont).text('PAYMENT SETTLEMENT', 320, summaryTop + 10);
        let rowY = summaryTop + 26;
        doc.fontSize(8.2).font(regularFont);
        for (const row of settlementRows) {
          doc.fillColor(grayColor).text(row.label, 320, rowY, { width: 110 })
            .fillColor(darkColor).text(row.value, 432, rowY, { width: 113, align: 'right' });
          rowY += 14;
        }
        doc.moveTo(320, rowY + 2).lineTo(545, rowY + 2).strokeColor('#CBD5E1').stroke();
        rowY += 8;
        doc.fillColor(darkColor).fontSize(9.5).font(boldFont).text('Total Payable:', 320, rowY)
          .text(money(totalAmount), 432, rowY, { width: 113, align: 'right' });
        rowY += 15;
        doc.fillColor(primaryColor).fontSize(9).font(boldFont).text('Amount Paid:', 320, rowY)
          .text(money(paidSoFar), 432, rowY, { width: 113, align: 'right' });
        rowY += 15;
        doc.fillColor(grayColor).fontSize(8.5).font(regularFont).text('Balance Due:', 320, rowY);
        doc
          .fillColor(balanceDue <= 0.005 ? '#059669' : '#B45309')
          .font(boldFont)
          .text(balanceDue <= 0.005 ? `${money(0)} (PAID)` : money(balanceDue), 432, rowY, { width: 113, align: 'right' });

        // Official Verification Stamp & Signature Section
        const signTop = summaryTop + summaryBoxHeight + 15;

        doc
          .rect(40, signTop, 140, 48)
          .fillAndStroke(isPaid ? '#ECFDF5' : '#F8FAFC', isPaid ? '#10B981' : '#94A3B8');
        doc
          .fillColor(isPaid ? '#065F46' : darkColor)
          .fontSize(14)
          .font(boldFont)
          .text(isPaid ? 'PAID' : invoiceStatus, 48, signTop + 11, {
            width: 124,
            align: 'center',
          });
        doc
          .fontSize(7.5)
          .font(regularFont)
          .text('Official Invoice • Digitally Verified', 48, signTop + 31, {
            width: 124,
            align: 'center',
          });

        doc.fillColor(darkColor).fontSize(8.5).font(boldFont)
          .text(`For ${INVOICE_ISSUER.companyName}`, 310, signTop + 8, { width: 245, align: 'right' });
        doc.fillColor(grayColor).fontSize(8.5).font(regularFont)
          .text('Authorized Signatory', 310, signTop + 34, { width: 245, align: 'right' });

        // Terms & Conditions Footer
        const footerTop = signTop + 65;
        doc.moveTo(40, footerTop).lineTo(555, footerTop).strokeColor(borderCol).stroke();
        doc
          .fillColor(grayColor)
          .fontSize(7.5)
          .font(regularFont)
          .text(terms, 48, footerTop + 10, {
            width: 499,
            align: 'center',
            lineGap: 2,
          });

        // Stamp page numbers + invoice number in footer across all pages (y=784 stays safely within maxY=801.89)
        const range = doc.bufferedPageRange();
        for (let i = range.start; i < range.start + range.count; i++) {
          doc.switchToPage(i);
          doc
            .fillColor(grayColor)
            .fontSize(7.5)
            .font(regularFont)
            .text(
              `${INVOICE_ISSUER.brand} • Invoice ${invoiceNo} • Page ${i + 1} of ${range.count}`,
              40,
              784,
              { width: 515, align: 'center', lineBreak: false },
            );
        }

        doc.end();
      } catch (err: any) {
        console.error(`[PDF_GENERATION_ERROR]\ndocumentId: ${invoiceNo}\nerror: ${err.message}`);
        console.error(`[PDF_ERROR]\ndocumentType: INVOICE\ndocumentId: ${invoiceNo}\nerror: ${err.message}`);
        reject(err);
      }
    });
  }

  async downloadInvoicePdf(
    customerId: number | string,
    id: number | string,
    user: any,
    res: Response,
  ) {
    console.log(`[PDF_REQUEST]\ndocumentType: INVOICE\ndocumentId: ${id}`);
    try {
      const invoiceRecord = await this.findOne(customerId, id, user);
      if (String(user?.posScope || '').toUpperCase() === 'POS_ONLY') {
        const posCtx = assertPosScopeAccess(user, 'VIEW');
        const isPosDoc =
          String(invoiceRecord.source || '').toUpperCase() === 'POS' ||
          Boolean(invoiceRecord.posProposalId);
        if (!isPosDoc) {
          throw new ForbiddenException('POS-only session can only download POS invoices.');
        }
        if (
          !posCtx.canAccessAllBranches &&
          posCtx.assignedBranch &&
          invoiceRecord.branchName &&
          String(invoiceRecord.branchName).trim().toLowerCase() !== posCtx.assignedBranch.toLowerCase()
        ) {
          throw new ForbiddenException(
            `Access denied for branch "${invoiceRecord.branchName}". Your assigned branch is "${posCtx.assignedBranch}".`,
          );
        }
      }
      const invoiceNo = invoiceRecord.invoiceNo || `INV-${invoiceRecord.id}`;

      // Enforce Final Tax Invoice lifecycle for POS orders: only allow download after full payment
      const isPosOrder =
        String(invoiceRecord.source || '').toUpperCase() === 'POS' ||
        Boolean(invoiceRecord.posProposalId);
      if (isPosOrder) {
        const calc = this.financialMetrics
          ? this.financialMetrics.computeAuthoritativeInvoice(invoiceRecord)
          : {
              paidAmount: Number(invoiceRecord.paidAmount || 0),
              balanceAmount: Number(invoiceRecord.balanceAmount ?? invoiceRecord.totalAmount ?? 0),
              status: invoiceRecord.status,
            };
        const isFullyPaid =
          String(calc.status || invoiceRecord.status || '').toUpperCase() === 'PAID' &&
          Number(calc.balanceAmount || 0) <= 0.01;
        if (!isFullyPaid) {
          throw new ForbiddenException(
            'Final Tax Invoice is generated only after full payment is received. Please use Payment Receipts for partial payments.',
          );
        }
        if (!(invoiceRecord as any).taxInvoiceNo) {
          const allocatedNo = await allocateNextTaxInvoiceNumber(
            this.prisma,
            (invoiceRecord as any).lastPaymentDate || invoiceRecord.issueDate || new Date(),
          );
          const issuedAt = new Date();
          await this.prisma.invoice.update({
            where: { id: invoiceRecord.id },
            data: { taxInvoiceNo: allocatedNo, taxInvoiceIssuedAt: issuedAt } as any,
          });
          (invoiceRecord as any).taxInvoiceNo = allocatedNo;
          (invoiceRecord as any).taxInvoiceIssuedAt = issuedAt;
        }
      }

      const finalDisplayInvoiceNo = (invoiceRecord as any).taxInvoiceNo || invoiceNo;
      const safeInvoiceNo = finalDisplayInvoiceNo.replace(/[^a-zA-Z0-9_-]/g, '_');

      // Resolve Company GST snapshot: preserve historical billingSnapshot.supplier if present;
      // otherwise load GeneralSetting (never infer or fabricate GSTIN if absent).
      const existingSupplierSnap = (invoiceRecord as any)?.billingSnapshot?.supplier;
      if (existingSupplierSnap?.companyLegalName) {
        (invoiceRecord as any).resolvedSupplierSnapshot = existingSupplierSnap;
      } else {
        const setting = await this.prisma.generalSetting.findUnique({
          where: { singletonKey: 'DEFAULT' },
        });
        const regStatus = String((setting as any)?.gstRegistrationStatus || 'REGISTERED').toUpperCase();
        if (setting) {
          (invoiceRecord as any).resolvedSupplierSnapshot = {
            companyLegalName: setting.companyLegalName || INVOICE_ISSUER.companyName,
            companyTradeName: (setting as any).companyTradeName || null,
            gstRegistrationStatus: regStatus,
            companyGstin: regStatus === 'UNREGISTERED' ? null : (setting.companyGstin || null),
            companyPan: (setting as any).companyPan || null,
            companyAddress: setting.companyAddress || INVOICE_ISSUER.address,
            companyPincode: (setting as any).companyPincode || null,
            gstRegistrationType: (setting as any).gstRegistrationType || 'REGULAR',
            companyState: setting.companyState || null,
            companyStateCode: setting.companyStateCode || null,
          };
        }
      }

      const pdfBuffer = await this.generateInvoicePdfBuffer(invoiceRecord, finalDisplayInvoiceNo);

      if (!pdfBuffer || pdfBuffer.length === 0 || pdfBuffer.toString('utf8', 0, 5) !== '%PDF-') {
        throw new Error('Generated PDF document is invalid or empty');
      }

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Length', pdfBuffer.length);
      res.setHeader('Content-Disposition', `attachment; filename="${safeInvoiceNo}.pdf"`);

      console.log(`[PDF_RESPONSE]\nstatus: 200\ncontentType: application/pdf\nsize: ${pdfBuffer.length}`);

      return res.end(pdfBuffer);
    } catch (err: any) {
      console.error(`[PDF_ERROR]\ndocumentType: INVOICE\ndocumentId: ${id}\nerror: ${err.message}`);
      if (!res.headersSent) {
        res.status(err.status || 500).json({
          statusCode: err.status || 500,
          message: err.message || 'Unable to generate PDF invoice. Please try again.',
        });
      }
    }
  }

  async getUpcomingBilling(customerId: number | string | undefined, user?: any) {
    const isSuperAdmin = user ? isUserSuperAdmin(user) : false;
    const numCust = Number(customerId);
    const where: any = {
      status: 'ACTIVE',
      autoRenew: true,
      ...(numCust > 0 ? { customerId: numCust } : !isSuperAdmin ? { customerId: -1 } : {}),
    };

    const subs = await this.prisma.customerSubscription.findMany({
      where,
      include: { customer: true, plan: true, coupon: true },
      orderBy: { endDate: 'asc' },
    });

    return subs.map((sub) => {
      const next = computeNextBillingFromSubscription(sub);
      const baseAmount =
        sub.customPrice != null && Number(sub.customPrice) > 0
          ? Number(sub.customPrice)
          : String(sub.billingCycle || 'MONTHLY').toUpperCase() === 'YEARLY'
            ? Number(sub.plan?.yearlyPrice || 0)
            : Number(sub.plan?.monthlyPrice || 0);
      const discount = Number(sub.discountAmount || 0);
      const taxable = Math.max(0, roundCurrency(baseAmount - discount));
      const tax = roundCurrency(taxable * 0.18);
      return {
        subscriptionId: sub.id,
        customerId: sub.customerId,
        customerName: sub.customer?.name || sub.customer?.companyName || 'Customer',
        companyName: sub.customer?.companyName || sub.customer?.name || 'Customer',
        planName: sub.plan?.name || 'CRM Plan',
        billingCycle: sub.billingCycle || 'MONTHLY',
        nextBillingDate: next.nextBillingDate || sub.endDate,
        estimatedAmount: next.nextBillingAmount ?? roundCurrency(taxable + tax),
        taxAmount: tax,
        discountAmount: discount,
        renewalStatus: sub.autoRenew ? 'AUTO_RENEW' : 'MANUAL',
        status: sub.status,
      };
    });
  }

  async recordPayment(customerId: number | string, id: number | string, dto: RecordInvoicePaymentDto, user: any) {
    const invoice = await this.findOne(customerId, id, user);
    if (String(user?.posScope || '').toUpperCase() === 'POS_ONLY') {
      const posCtx = assertPosScopeAccess(user, 'RECORD_PAYMENT');
      if (
        !posCtx.canAccessAllBranches &&
        posCtx.assignedBranch &&
        invoice.branchName &&
        String(invoice.branchName).trim().toLowerCase() !== posCtx.assignedBranch.toLowerCase()
      ) {
        throw new ForbiddenException(
          `Access denied for branch "${invoice.branchName}". Your assigned branch is "${posCtx.assignedBranch}".`,
        );
      }
    }
    const amount = roundCurrency(Number(dto.amount));
    if (!amount || amount <= 0) {
      throw new BadRequestException('Payment amount must be greater than zero.');
    }

    const existingPayments = await this.prisma.invoicePayment.findMany({
      where: { invoiceId: invoice.id },
      orderBy: { paymentDate: 'desc' },
    });

    const calc = this.financialMetrics
      ? this.financialMetrics.computeAuthoritativeInvoice({ ...invoice, payments: existingPayments })
      : { totalAmount: Number(invoice.totalAmount || 0), paidAmount: Number(invoice.paidAmount || 0), balanceAmount: Number(invoice.balanceAmount || 0) };

    if (amount > calc.balanceAmount + 0.01) {
      throw new BadRequestException(`Payment amount (₹${amount}) exceeds remaining balance (₹${calc.balanceAmount}).`);
    }

    // Idempotency guard: prevent duplicate submissions on double-click/retry
    const idemKey = String(dto.idempotencyKey || '').trim();
    if (idemKey) {
      const existingByIdem = existingPayments.find(
        (p: any) => String(p.idempotencyKey || '').trim() === idemKey,
      );
      if (existingByIdem) {
        return {
          payment: existingByIdem,
          invoiceStatus: invoice.status,
          paidAmount: calc.paidAmount,
          balanceAmount: calc.balanceAmount,
          deduplicated: true,
        };
      }
    }

    // The same reference on the same invoice is a duplicate submission, not a new payment.
    const ref = String(dto.transactionRef || '').trim();
    if (ref && existingPayments.some((p: any) => String(p.transactionRef || '').trim().toLowerCase() === ref.toLowerCase() && !['FAILED', 'REVERSED'].includes(String(p.status).toUpperCase()))) {
      throw new BadRequestException(`A payment with reference "${ref}" is already recorded on this invoice.`);
    }

    const paymentMode = dto.paymentMode || (isOnlinePaymentMethod(dto.paymentMethod) ? 'ONLINE' : 'OFFLINE');
    const gwPayId = String(dto.gatewayPaymentId || '').trim();
    if (paymentMode === 'ONLINE' && !gwPayId && !ref) {
      throw new BadRequestException(
        'Gateway Payment ID or Transaction Reference is required for Online payment verification.',
      );
    }
    if (
      gwPayId &&
      existingPayments.some(
        (p: any) =>
          String(p.gatewayPaymentId || '').trim() === gwPayId &&
          !['FAILED', 'REVERSED'].includes(String(p.status).toUpperCase()),
      )
    ) {
      throw new BadRequestException(`Gateway payment "${gwPayId}" is already recorded on this invoice.`);
    }

    const paymentDate = dto.paymentDate ? new Date(dto.paymentDate) : new Date();
    const receiptNo = dto.pendingVerification
      ? null
      : await allocateNextPaymentReceiptNumber(this.prisma, paymentDate);

    const resolvedCustomerId =
      invoice.customerId ?? (Number(user?.customerId || user?.tenantId || 1) || 1);
    const recordedByName =
      [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() ||
      user?.name ||
      user?.email ||
      null;

    const created = await this.prisma.invoicePayment.create({
      data: {
        invoiceId: invoice.id,
        customerId: resolvedCustomerId,
        amount,
        paymentMode,
        paymentMethod: dto.paymentMethod || (paymentMode === 'ONLINE' ? 'RAZORPAY' : 'BANK_TRANSFER'),
        transactionRef: ref || null,
        gatewayPaymentId: gwPayId || null,
        gatewayOrderId: dto.gatewayOrderId ? String(dto.gatewayOrderId).trim() : null,
        idempotencyKey: idemKey || null,
        receiptNo,
        proofUrl: dto.proofUrl || null,
        remarks: dto.remarks || null,
        status: dto.pendingVerification ? 'PENDING' : 'CONFIRMED',
        paymentDate,
        recordedById: user?.id ? Number(user.id) : null,
        recordedByName,
      },
    });

    await this.prisma.auditLog
      .create({
        data: {
          customerId: invoice.customerId,
          userId: user?.id ? Number(user.id) : null,
          action: 'INVOICE_PAYMENT_RECORDED',
          module: 'Invoices',
          entityType: 'Invoice',
          entityId: String(invoice.id),
          details: { paymentId: created.id, amount, paymentMethod: created.paymentMethod, transactionRef: created.transactionRef, receiptNo, balanceBefore: calc.balanceAmount },
        },
      })
      .catch(() => null);

    const allPayments = [created, ...existingPayments];
    const updatedCalc = this.financialMetrics
      ? this.financialMetrics.computeAuthoritativeInvoice({ ...invoice, payments: allPayments })
      : {
          paidAmount: roundCurrency(calc.paidAmount + amount),
          balanceAmount: Math.max(0, roundCurrency(calc.balanceAmount - amount)),
          status: calc.balanceAmount - amount <= 0.01 ? InvoiceStatus.PAID : InvoiceStatus.PARTIALLY_PAID,
          paymentMode: resolvePaymentModeFromTransactions(allPayments),
          isOverdue: false,
        };

    let allocatedTaxInvoiceNo: string | null = (invoice as any).taxInvoiceNo || null;
    if (
      String(updatedCalc.status).toUpperCase() === 'PAID' &&
      updatedCalc.balanceAmount <= 0.01 &&
      !allocatedTaxInvoiceNo
    ) {
      allocatedTaxInvoiceNo = await allocateNextTaxInvoiceNumber(this.prisma, paymentDate);
    }

    await this.prisma.invoice.update({
      where: { id: invoice.id },
      data: {
        paidAmount: updatedCalc.paidAmount,
        balanceAmount: updatedCalc.balanceAmount,
        status: updatedCalc.status,
        paymentMode: updatedCalc.paymentMode,
        lastPaymentDate: paymentDate,
        ...(allocatedTaxInvoiceNo && !(invoice as any).taxInvoiceNo
          ? { taxInvoiceNo: allocatedTaxInvoiceNo, taxInvoiceIssuedAt: paymentDate }
          : {}),
        nextInstallmentDate: dto.nextInstallmentDate
          ? new Date(dto.nextInstallmentDate)
          : updatedCalc.balanceAmount <= 0.01
            ? null
            : Number(invoice.paidAmount || 0) <= 0.01
              ? calculateDefaultNextPaymentDate(
                  paymentDate,
                  billingCycleDurationMonths(invoice.billingCycle),
                )
              : invoice.nextInstallmentDate,
        nextInstallmentAmount: dto.nextInstallmentAmount != null ? Number(dto.nextInstallmentAmount) : updatedCalc.balanceAmount <= 0.01 ? null : updatedCalc.balanceAmount,
      },
    });

    // Subscription / POS plan sale: mirror confirmed payment into PaymentHistory, allocate across all
    // order subscriptions, activate per policy, and trigger calendar generation for each activated plan.
    if (
      (invoice.subscriptionId || String(invoice.source || '').toUpperCase() === 'POS') &&
      String(created.status).toUpperCase() === 'CONFIRMED'
    ) {
      const sync: any = await syncPosInvoicePayment(this.prisma, invoice.id, created);
      const targets: Array<{ subscriptionId: number; activated: boolean; calendarDue: boolean }> =
        Array.isArray(sync?.results) && sync.results.length > 0
          ? sync.results
          : sync?.subscriptionId
            ? [{ subscriptionId: sync.subscriptionId, activated: Boolean(sync.activated), calendarDue: Boolean(sync.calendarDue) }]
            : [];
      if (targets.some((t) => t.activated || t.calendarDue)) {
        try {
          // Resolved lazily: SubscriptionModule already imports InvoiceModule (avoids a module cycle).
          const { SubscriptionService } = require('../subscription/subscription.service');
          const subs = this.moduleRef?.get(SubscriptionService, { strict: false });
          if (!subs?.finalizePosPlanPurchase) {
            throw new Error('SubscriptionService.finalizePosPlanPurchase unavailable via ModuleRef');
          }
          for (const target of targets) {
            if (target.activated || target.calendarDue) {
              await subs.finalizePosPlanPurchase(
                target.subscriptionId,
                Boolean(target.activated),
                Boolean(target.calendarDue),
              );
            }
          }
        } catch (err: any) {
          this.logger?.error?.(
            `[POS_PAYMENT_FINALIZE_ERROR] invoiceId=${invoice.id} customerId=${invoice.customerId} targets=${JSON.stringify(targets.map((t) => t.subscriptionId))} error=${err?.message}`,
            err?.stack,
          );
          const failedSubIds = targets.filter((t) => t.calendarDue).map((t) => t.subscriptionId);
          if (failedSubIds.length > 0) {
            await this.prisma.customerSubscription
              .updateMany({
                where: { id: { in: failedSubIds }, calendarGenerationStatus: { not: 'CANCELLED' } },
                data: { calendarGenerationStatus: 'FAILED' },
              })
              .catch(() => null);
          }
        }
      }
    }

    return { payment: created, invoiceStatus: updatedCalc.status, paidAmount: updatedCalc.paidAmount, balanceAmount: updatedCalc.balanceAmount };
  }

  async getInvoicePayments(customerId: number | string, id: number | string, user: any) {
    const invoice = await this.findOne(customerId, id, user);
    return this.prisma.invoicePayment.findMany({
      where: { invoiceId: invoice.id },
      orderBy: { paymentDate: 'desc' },
    });
  }

  async getPaymentReceiptPdf(customerId: number | string, id: number | string, paymentId: number | string, user: any, res: Response) {
    const invoice = await this.findOne(customerId, id, user);
    if (String(user?.posScope || '').toUpperCase() === 'POS_ONLY') {
      const posCtx = assertPosScopeAccess(user, 'VIEW');
      const isPosDoc =
        String(invoice.source || '').toUpperCase() === 'POS' ||
        Boolean(invoice.posProposalId);
      if (!isPosDoc) {
        throw new ForbiddenException('POS-only session can only download POS payment receipts.');
      }
      if (
        !posCtx.canAccessAllBranches &&
        posCtx.assignedBranch &&
        invoice.branchName &&
        String(invoice.branchName).trim().toLowerCase() !== posCtx.assignedBranch.toLowerCase()
      ) {
        throw new ForbiddenException(
          `Access denied for branch "${invoice.branchName}". Your assigned branch is "${posCtx.assignedBranch}".`,
        );
      }
    }
    const payment = await this.prisma.invoicePayment.findFirst({
      where: { id: Number(paymentId), invoiceId: invoice.id },
    });
    if (!payment) throw new NotFoundException('Payment receipt not found.');
    const paymentStatusUpper = String(payment.status || '').toUpperCase();
    if (!['CONFIRMED', 'SUCCESS', 'PAID'].includes(paymentStatusUpper)) {
      throw new BadRequestException(
        `Payment receipt is not available for payment with status "${payment.status}".`,
      );
    }

    // Compute point-in-time cumulative totals up to and including this payment
    const confirmedPayments = await this.prisma.invoicePayment.findMany({
      where: {
        invoiceId: invoice.id,
        status: { in: ['CONFIRMED', 'SUCCESS', 'PAID'] as any },
      },
      orderBy: [{ paymentDate: 'asc' }, { id: 'asc' }],
    });
    const currentAmount = roundCurrency(Number(payment.amount || 0));
    let previouslyPaid = 0;
    let foundSelf = false;
    for (const cp of confirmedPayments) {
      if (cp.id === payment.id) {
        foundSelf = true;
        break;
      }
      previouslyPaid = roundCurrency(previouslyPaid + Number(cp.amount || 0));
    }
    const totalPaidAtReceipt = foundSelf
      ? roundCurrency(previouslyPaid + currentAmount)
      : roundCurrency(Number(invoice.paidAmount || currentAmount));
    const invoiceTotal = roundCurrency(Number(invoice.totalAmount || 0));
    const remainingAtReceipt = Math.max(0, roundCurrency(invoiceTotal - totalPaidAtReceipt));
    const statusAtReceipt =
      remainingAtReceipt <= 0.01 ? 'PAID' : totalPaidAtReceipt > 0 ? 'PARTIALLY PAID' : 'PENDING';

    const resolvedReceiptNo =
      payment.receiptNo || `QUIKBOOM-RECEIPT-${new Date(payment.paymentDate || payment.createdAt).getFullYear()}-${String(payment.id).padStart(6, '0')}`;

    const pdfBuffer = await generateInvoicePaymentReceiptPdfBuffer({
      receiptNo: resolvedReceiptNo,
      invoiceNo: invoice.invoiceNo,
      customerName:
        invoice.customer?.companyName ||
        invoice.customer?.name ||
        invoice.walkInName ||
        'Customer',
      customerEmail: invoice.customer?.email || '',
      customerPhone: invoice.customer?.phone || invoice.walkInPhone || '',
      customerGstin:
        (invoice as any).customerGstin ||
        (invoice as any).gstNumber ||
        invoice.customer?.gstin ||
        null,
      planName: invoice.planName || 'CRM Subscription Plan',
      billingCycle: invoice.billingCycle || 'MONTHLY',
      items: invoice.items || [],
      paymentDate: payment.paymentDate || payment.createdAt,
      amountPaid: currentAmount,
      previouslyPaid,
      invoiceTotal,
      totalPaidToDate: totalPaidAtReceipt,
      remainingBalance: remainingAtReceipt,
      paymentStatus: statusAtReceipt,
      paymentMode: payment.paymentMode,
      paymentMethod: payment.paymentMethod,
      transactionRef: payment.transactionRef,
    });

    const filename = `${resolvedReceiptNo.replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.end(pdfBuffer);
  }

  async rescheduleInstallment(customerId: number | string, id: number | string, dto: RescheduleInstallmentDto, user: any) {
    const invoice = await this.findOne(customerId, id, user);
    return this.prisma.invoice.update({
      where: { id: invoice.id },
      data: {
        nextInstallmentDate: new Date(dto.dueDate),
        ...(dto.amount != null ? { nextInstallmentAmount: Number(dto.amount) } : {}),
      },
    });
  }

  async generatePaymentLink(customerId: number | string, id: number | string, dto: GeneratePaymentLinkDto, user: any) {
    const invoice = await this.findOne(customerId, id, user);
    const token = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + (dto.expiresInHours || 72) * 3600000);
    await this.prisma.invoice.update({
      where: { id: invoice.id },
      data: {
        paymentLinkToken: token,
        paymentLinkExpiresAt: expiresAt,
        paymentLinkAllowPartial: Boolean(dto.allowPartial),
      },
    });
    const baseUrl = process.env.CUSTOMER_PORTAL_URL || 'https://app.qbapp.online';
    return {
      token,
      url: `${baseUrl}/pay/invoice/${invoice.id}?token=${token}`,
      expiresAt,
      allowPartial: Boolean(dto.allowPartial),
    };
  }

  async sendCommunication(customerId: number | string, id: number | string, dto: SendInvoiceCommunicationDto, user: any) {
    const invoice = await this.findOne(customerId, id, user);
    const recipient = invoice.customer?.email || invoice.customer?.phone || '';
    const log = await this.prisma.invoiceCommunicationLog.create({
      data: {
        invoiceId: invoice.id,
        customerId: invoice.customerId,
        channel: dto.channel || 'EMAIL',
        messageType: dto.messageType || 'INVOICE_PDF',
        recipient,
        status: recipient ? 'SENT' : 'FAILED',
        sentById: user?.id ? Number(user.id) : null,
      },
    });
    return log;
  }

  async cancelInvoice(customerId: number | string, id: number | string, dto: CancelInvoiceDto, user: any) {
    const invoice = await this.findOne(customerId, id, user);
    if (Number(invoice.paidAmount || 0) > 0 || invoice.status === InvoiceStatus.PAID) {
      throw new BadRequestException('Cannot cancel an invoice that already has verified payments.');
    }
    return this.prisma.invoice.update({
      where: { id: invoice.id },
      data: {
        status: InvoiceStatus.CANCELLED,
        cancelledAt: new Date(),
        cancelReason: dto.reason || 'Cancelled by administrator',
      },
    });
  }
}
