import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  ForbiddenException,
  UnauthorizedException,
  Logger,
  Optional,
} from '@nestjs/common';
import { PaymentMethod, InvoiceStatus, WorkStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isUserSuperAdmin, isUserAdmin } from '../../common/utils/role.util';
import {
  SubscriptionBillingCycle,
  SubscriptionStatus,
  CreateOrderDto,
  RenewSubscriptionDto,
} from './dto/subscription.dto';
import { ScheduleService } from '../schedule/schedule.service';
import { WorkService } from '../work/work.service';
import { NotificationService } from '../notification/notification.service';
import { EmailService } from '../email/email.service';
import { EmailTemplateService, renderEmailTemplate } from '../email/email-template.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { InvoiceService } from '../invoice/invoice.service';
import { CommissionService } from '../commission/commission.service';
import { PlanPurchaseNotificationsService } from '../schedule/plan-purchase-notifications.service';
import { extractDeliverableQuotas } from '../../common/utils/plan-deliverable.util';
import { cancelUnstartedWorkForSubscriptions } from '../../common/utils/subscription-work-lifecycle.util';
import { removeSubscriptionDependents } from './subscription-purge.util';
import { computeAmounts, isCustomBuilderSubscription, pickPosInvoice, resolveSource } from '../customer/customer-plans.util';
import {
  billingCycleDurationMonths,
  normalizeBillingCycle,
  resolvePlanPriceForCycle,
} from './billing-cycle.util';
import {
  calculateDefaultNextPaymentDate,
  calculateSecondInstallmentDate,
  calculatePlanExpiry,
  calculateSubscriptionStartDate,
  calculateSubscriptionDates,
  resolvePlanSubscriptionDates,
  resolveSubscriptionActivationDate,
  resolveSubscriptionExpiryDate,
  calculateDaysRemaining,
  deriveSubscriptionStatus,
  getExpiryNotificationPayload,
} from '../../common/utils/subscription-date.util';

@Injectable()
export class SubscriptionService {
  private readonly logger = new Logger(SubscriptionService.name);

  constructor(
    private prisma: PrismaService,
    private scheduleService?: ScheduleService,
    private workService?: WorkService,
    @Optional() private notificationService?: NotificationService,
    @Optional() private emailService?: EmailService,
    @Optional() private emailTemplateService?: EmailTemplateService,
    @Optional() private whatsappService?: WhatsappService,
    @Optional() private invoiceService?: InvoiceService,
    @Optional() private commissionService?: CommissionService,
    @Optional() private planPurchaseNotificationsService?: PlanPurchaseNotificationsService,
  ) {}

  static calculateExpiryDate(startDate: Date, cycle: SubscriptionBillingCycle, durationMonths?: number): Date {
    const months = durationMonths || (cycle === SubscriptionBillingCycle.YEARLY ? 12 : 1);
    return calculatePlanExpiry(startDate, months);
  }

  async getPlans(includeInactive = false, platform?: string) {
    this.logger.log(`[PLAN_API_DEBUG]\nendpoint: /plans\nincludeInactive: ${includeInactive}\nplatform: ${platform || 'all'}`);

    const totalCount = await this.prisma.plan.count();
    if (totalCount === 0) {
      // Seed standard QuikBoom subscription packages on initial empty database
      const standardPlans = [
        {
          name: 'Basic Package',
          code: 'BASIC',
          description: 'Starter Plan for emerging businesses',
          monthlyPrice: 9999,
          yearlyPrice: 95990,
          userLimit: 5,
          leadLimit: 500,
          storageLimit: BigInt(5368709120),
          features: [
            '4 Reels',
            '3 Creative Posts',
            '1 Influencer Promotion',
            '3 Stories',
            'Social Media Account Management',
            'Content Writing & Captions',
            'Trending Hashtags',
            'Meta Ads Campaign Setup & Management',
            'Google Ads Campaign Setup & Management',
            'Monthly Performance Report',
            'Ads will run only during the content execution period.',
            'Meta & Google Ads Budget will be paid by the client.',
          ],
        },
        {
          name: 'Standard Package',
          code: 'STANDARD',
          description: 'Growth Plan for expanding companies',
          monthlyPrice: 14999,
          yearlyPrice: 143990,
          userLimit: 25,
          leadLimit: 5000,
          storageLimit: BigInt(26843545600),
          features: [
            '6 Reels',
            '4 Creative Posts',
            '2 Influencer Promotions',
            '5 Stories',
            'Social Media Account Management',
            'Trending Hashtags',
            'Meta Ads Campaign Setup & Management',
            'Google Ads Campaign Setup & Management',
            'Monthly Performance Report',
            'Ads will run only during the content execution period.',
            'Meta & Google Ads Budget will be paid by the client.',
          ],
        },
        {
          name: 'Premium Package',
          code: 'PREMIUM',
          description: 'Scale Plan for enterprise-level growth',
          monthlyPrice: 25999,
          yearlyPrice: 249590,
          userLimit: 100,
          leadLimit: 50000,
          storageLimit: BigInt(107374182400),
          features: [
            '2 Product Reels',
            '8 Influencer Reels (Total 10 Reels)',
            '8 Creative Posts',
            '30 Stories',
            'Complete Social Media Management',
            'Premium Content Strategy & Caption Writing',
            'Advanced Hashtag Research',
            'Meta Ads Campaign Setup & Management',
            'Google Ads Campaign Setup & Management',
            'Detailed Monthly Analytics Report',
            'Priority Graphic Designing',
            'Ads will run throughout the campaign/content execution period.',
            'Meta & Google Ads Budget will be paid by the client.',
          ],
        },
      ];

      for (const p of standardPlans) {
        await this.prisma.plan.create({ data: p });
      }
    }

    const where: any = { deletedAt: null };
    if (!includeInactive) {
      where.isActive = true;
      const pNorm = String(platform || '').trim().toLowerCase();
      if (pNorm === 'website') {
        where.showOnWebsite = true;
      } else if (pNorm === 'customer_app' || pNorm === 'app') {
        where.showOnCustomerApp = true;
      }
    }

    const plans = await this.prisma.plan.findMany({
      where,
      orderBy: { monthlyPrice: 'asc' },
    });

    this.logger.log(`[PLAN_API_DEBUG]\ndatabaseResult count: ${plans.length}`);

    const mapped = plans.map((p) => {
      let subtitle = 'Custom Plan';
      if (p.code === 'BASIC') subtitle = 'Starter Plan';
      else if (p.code === 'STANDARD') subtitle = 'Growth Plan';
      else if (p.code === 'PREMIUM') subtitle = 'Scale Plan';
      else if (p.description) subtitle = p.description;

      return {
        id: p.id,
        name: p.name,
        code: p.code,
        subtitle,
        description: p.description,
        monthlyPrice: Number(p.monthlyPrice),
        quarterlyPrice: p.quarterlyPrice != null ? Number(p.quarterlyPrice) : null,
        halfYearlyPrice: p.halfYearlyPrice != null ? Number(p.halfYearlyPrice) : null,
        yearlyPrice: Number(p.yearlyPrice),
        userLimit: p.userLimit ?? null,
        leadLimit: p.leadLimit ?? null,
        storageLimitBytes: p.storageLimit != null ? Number(p.storageLimit) : null,
        features: p.features,
        isActive: p.isActive,
        showOnCustomerApp: p.showOnCustomerApp,
        showOnWebsite: p.showOnWebsite,
        isDefaultCustomerApp: p.isDefaultCustomerApp,
        isDefaultWebsite: p.isDefaultWebsite,
        isRecommended: p.code === 'STANDARD',
      };
    });

    this.logger.log(`[PLAN_API_DEBUG]\nresponseData count: ${mapped.length}`);
    return mapped;
  }

  /** Admin management view; does not seed or change the shared catalog. */
  async getPlanManagement(query: { search?: string; status?: string; visibility?: string; planType?: string; sort?: string; page?: string; limit?: string }) {
    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit) || 12)));
    if (!Number.isSafeInteger(page)) throw new BadRequestException('Invalid page.');
    const all = await this.prisma.plan.findMany({
      include: { _count: { select: { subscriptions: { where: { deletedAt: null, status: { in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIAL] }, endDate: { gte: new Date() }, customer: { deletedAt: null, isDeleted: false, isActive: true } } } } } },
    });
    const normalized = all.map((plan) => {
      const isDefaultPlan = Boolean(plan.isDefaultCustomerApp || plan.isDefaultWebsite);
      return {
        id: plan.id, name: plan.name, code: plan.code,
        planType: isDefaultPlan ? 'DEFAULT' : 'CUSTOMIZED',
        description: plan.description,
        monthlyPrice: plan.monthlyPrice,
        quarterlyPrice: plan.quarterlyPrice != null ? Number(plan.quarterlyPrice) : null,
        halfYearlyPrice: plan.halfYearlyPrice != null ? Number(plan.halfYearlyPrice) : null,
        yearlyPrice: plan.yearlyPrice,
        userLimit: plan.userLimit ?? null,
        leadLimit: plan.leadLimit ?? null, storageLimitBytes: plan.storageLimit != null ? plan.storageLimit.toString() : null, features: plan.features,
        isActive: plan.isActive,
        showOnCustomerApp: plan.showOnCustomerApp,
        showOnWebsite: plan.showOnWebsite,
        isDefaultCustomerApp: plan.isDefaultCustomerApp,
        isDefaultWebsite: plan.isDefaultWebsite,
        deletedAt: plan.deletedAt, createdAt: plan.createdAt, updatedAt: plan.updatedAt,
        subscriberCount: plan._count.subscriptions,
      };
    });
    const current = normalized.filter((plan) => !plan.deletedAt);
    const summary = {
      totalPlans: current.length,
      activePlans: current.filter((plan) => plan.isActive).length,
      inactivePlans: current.filter((plan) => !plan.isActive).length,
      defaultPlans: current.filter((plan) => Boolean(plan.isDefaultCustomerApp || plan.isDefaultWebsite)).length,
      customizedPlans: current.filter((plan) => !plan.isDefaultCustomerApp && !plan.isDefaultWebsite).length,
      subscribers: normalized.reduce((sum, plan) => sum + plan.subscriberCount, 0),
    };
    const search = String(query.search || '').trim().toLowerCase();
    const status = String(query.status || 'all').toLowerCase();
    if (!['all', 'active', 'inactive', 'archived'].includes(status)) throw new BadRequestException('Invalid status.');
    const sort = String(query.sort || 'name');
    if (!['name', 'subscribers', 'seats', 'created'].includes(sort)) throw new BadRequestException('Invalid sort.');
    const visibility = String(query.visibility || 'all').toLowerCase();
    const planTypeFilter = String(query.planType || 'all').toLowerCase();
    if (!['all', 'default', 'standard', 'customized', 'custom'].includes(planTypeFilter)) {
      throw new BadRequestException('Invalid planType filter.');
    }
    const rows = normalized.filter((plan) => {
      if (status === 'archived' ? !plan.deletedAt : plan.deletedAt) return false;
      if (status === 'active' && !plan.isActive) return false;
      if (status === 'inactive' && plan.isActive) return false;
      if (visibility === 'app_visible' && !plan.showOnCustomerApp) return false;
      if (visibility === 'website_visible' && !plan.showOnWebsite) return false;
      if (visibility === 'default' && !plan.isDefaultCustomerApp && !plan.isDefaultWebsite) return false;
      const isDefaultPlan = Boolean(plan.isDefaultCustomerApp || plan.isDefaultWebsite);
      if ((planTypeFilter === 'default' || planTypeFilter === 'standard') && !isDefaultPlan) return false;
      if ((planTypeFilter === 'customized' || planTypeFilter === 'custom') && isDefaultPlan) return false;
      return !search || [plan.name, plan.code, plan.description || ''].some((value) => value.toLowerCase().includes(search));
    });
    rows.sort((a, b) => sort === 'name' ? a.name.localeCompare(b.name) : sort === 'subscribers' ? b.subscriberCount - a.subscriberCount : sort === 'seats' ? (a.userLimit ?? -1) - (b.userLimit ?? -1) : +b.createdAt - +a.createdAt);
    return { data: rows.slice((page - 1) * limit, page * limit), meta: { page, limit, total: rows.length }, summary };
  }

  async getPlanById(id: number | string, includeInactive = false) {
    const numId = Number(id);
    if (!numId || isNaN(numId)) {
      throw new BadRequestException('Valid Plan ID is required');
    }

    const where: any = { id: numId, deletedAt: null };
    if (!includeInactive) {
      where.isActive = true;
    }

    const plan = await this.prisma.plan.findFirst({
      where,
    });

    if (!plan) {
      throw new NotFoundException('This subscription plan is no longer available.');
    }

    let subtitle = 'Custom Plan';
    if (plan.code === 'BASIC') subtitle = 'Starter Plan';
    else if (plan.code === 'STANDARD') subtitle = 'Growth Plan';
    else if (plan.code === 'PREMIUM') subtitle = 'Scale Plan';
    else if (plan.description) subtitle = plan.description;

    return {
      id: plan.id,
      name: plan.name,
      code: plan.code,
      planType: Boolean(plan.isDefaultCustomerApp || plan.isDefaultWebsite) ? 'DEFAULT' : 'CUSTOMIZED',
      subtitle,
      description: plan.description,
      monthlyPrice: Number(plan.monthlyPrice),
      quarterlyPrice: plan.quarterlyPrice != null ? Number(plan.quarterlyPrice) : null,
      halfYearlyPrice: plan.halfYearlyPrice != null ? Number(plan.halfYearlyPrice) : null,
      yearlyPrice: Number(plan.yearlyPrice),
      userLimit: plan.userLimit ?? null,
      leadLimit: plan.leadLimit ?? null,
      storageLimitBytes: plan.storageLimit != null ? Number(plan.storageLimit) : null,
      features: plan.features,
      isActive: plan.isActive,
      isRecommended: plan.code === 'STANDARD',
    };
  }

  async getCurrentSubscription(customerId: number | string) {
    if (!customerId) {
      throw new BadRequestException('customerId is required');
    }
    const numCustomerId = Number(customerId);

    const subInclude = {
      plan: true,
      customPlanOrders: {
        orderBy: { createdAt: 'desc' as const },
        take: 1,
      },
      invoices: {
        where: { deletedAt: null },
        include: { payments: true, items: true },
      },
      installments: {
        where: { deletedAt: null },
        include: { paymentHistory: { select: { status: true } } },
      },
      payments: {
        where: { deletedAt: null },
      },
    };

    const activeSub: any = await this.prisma.customerSubscription.findFirst({
      where: { customerId: numCustomerId, status: SubscriptionStatus.ACTIVE, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      include: subInclude,
    });

    const sub: any = activeSub || (await this.prisma.customerSubscription.findFirst({
      where: {
        customerId: numCustomerId,
        status: { in: [SubscriptionStatus.PENDING, SubscriptionStatus.PAST_DUE] },
        deletedAt: null,
      },
      orderBy: { createdAt: 'desc' },
      include: subInclude,
    }));

    if (!sub) {
      return null;
    }

    const latestCustomOrder = sub.customPlanOrders?.[0] || null;
    const posInvoice = pickPosInvoice(sub);

    const daysRemaining = calculateDaysRemaining(sub.endDate);
    const derivedStatus = deriveSubscriptionStatus(sub.status, sub.endDate);
    const isExpired = derivedStatus === 'EXPIRED';

    const planMonthlyPrice = sub.plan ? Number(sub.plan.monthlyPrice) : 999;
    const planYearlyPrice = sub.plan ? Number(sub.plan.yearlyPrice) : 9599;

    const effectivePrice = sub.customPrice !== null && sub.customPrice !== undefined
      ? Number(sub.customPrice)
      : (latestCustomOrder?.totalAmount !== undefined
          ? Number(latestCustomOrder.totalAmount)
          : (sub.plan ? resolvePlanPriceForCycle(sub.plan, sub.billingCycle, { allowFallback: true }) : planMonthlyPrice));

    const effectiveUserLimit = sub.customUserLimit !== null && sub.customUserLimit !== undefined
      ? sub.customUserLimit
      : (sub.plan?.userLimit ?? null);

    const effectiveLeadLimit = sub.customLeadLimit !== null && sub.customLeadLimit !== undefined
      ? sub.customLeadLimit
      : (sub.plan?.leadLimit ?? null);

    const effectiveFeatures = sub.customFeatures || (latestCustomOrder?.selectedFeatures as any) || sub.plan?.features || [];

    // Price/feature overrides (POS proposal, negotiated price) do not make a plan "custom".
    const isCustomPlan = Boolean(latestCustomOrder) || isCustomBuilderSubscription(sub);

    const planType = isCustomPlan ? 'CUSTOM' : 'DEFAULT';
    const planName = isCustomPlan
      ? (sub.plan?.name === 'Custom Plan' ? 'Custom Plan' : (sub.plan?.name || 'Custom Plan'))
      : (sub.plan?.name || 'Starter Plan');

    let reminder: '10_DAYS' | '5_DAYS' | '1_DAY' | 'EXPIRED' | null = null;
    let statusMessage = 'Your plan is active.';

    if (daysRemaining < 0 || isExpired) {
      reminder = 'EXPIRED';
      statusMessage = 'Your plan has expired. Please renew your subscription.';
    } else if (daysRemaining === 0) {
      reminder = '1_DAY';
      statusMessage = 'Your plan expires today.';
    } else if (daysRemaining === 1) {
      reminder = '1_DAY';
      statusMessage = 'Your plan expires tomorrow.';
    } else if (daysRemaining <= 5) {
      reminder = '5_DAYS';
      statusMessage = `Your plan expires in ${daysRemaining} days.`;
    } else if (daysRemaining <= 10) {
      reminder = '10_DAYS';
      statusMessage = `Your plan expires in ${daysRemaining} days.`;
    }

    const purchaseSource = resolveSource(sub, posInvoice);
    const canonicalAmounts = computeAmounts(sub, posInvoice);

    const directPayments = Array.isArray(sub.payments)
      ? sub.payments.filter((p: any) => ['SUCCESS', 'PAID', 'COMPLETED'].includes(String(p.status || '').toUpperCase()))
      : [];
    const paidFromHistory = directPayments.reduce(
      (sum: number, p: any) => sum + Number(p.totalAmount || 0),
      0,
    );

    const totalAmount =
      posInvoice || canonicalAmounts.total > 0
        ? canonicalAmounts.total
        : Number(sub.originalAmount ?? effectivePrice);
    const paidAmount = posInvoice
      ? canonicalAmounts.paid
      : Math.max(canonicalAmounts.paid, Number(sub.paidAmount || 0), paidFromHistory);
    const pendingAmount = Math.max(0, Math.round((totalAmount - paidAmount + Number.EPSILON) * 100) / 100);

    const refundCheckInvoice =
      posInvoice ||
      (Array.isArray(sub.invoices)
        ? sub.invoices.find(
            (i: any) => !i.deletedAt && String(i.source || '').toUpperCase() === 'POS',
          )
        : null) ||
      null;

    const hasRefundedOnly =
      refundCheckInvoice &&
      Array.isArray(refundCheckInvoice.payments) &&
      refundCheckInvoice.payments.length > 0 &&
      refundCheckInvoice.payments.every((p: any) => String(p.status || '').toUpperCase() === 'REFUNDED');

    const today = new Date();
    const startOfTodayUtc = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 0, 0, 0, 0),
    );
    const nextScheduledPaymentDate =
      pendingAmount > 0.01 && !hasRefundedOnly
        ? canonicalAmounts.nextDueDate ||
          calculateSecondInstallmentDate({
            purchaseDate: sub.purchaseDate ?? sub.createdAt ?? sub.startDate,
            startDate: sub.startDate,
            endDate: sub.endDate,
            durationMonths: sub.duration || billingCycleDurationMonths(sub.billingCycle),
          }).toISOString()
        : null;

    const unpaidInstallments = Array.isArray(sub.installments)
      ? sub.installments.filter(
          (i: any) =>
            !i.deletedAt &&
            !['PAID', 'CANCELLED'].includes(String(i.status || '').toUpperCase()),
        )
      : [];
    const hasOverdueInstallment = unpaidInstallments.some(
      (i: any) =>
        String(i.status || '').toUpperCase() === 'OVERDUE' ||
        (i.dueDate && new Date(i.dueDate) < startOfTodayUtc),
    );
    const isNextDueOverdue =
      pendingAmount > 0.01 &&
      nextScheduledPaymentDate != null &&
      new Date(nextScheduledPaymentDate) < startOfTodayUtc;

    const paymentStatus = hasRefundedOnly
      ? 'REFUNDED'
      : pendingAmount <= 0.01 && totalAmount > 0
        ? 'PAID'
        : hasOverdueInstallment || isNextDueOverdue || isExpired
          ? 'OVERDUE'
          : paidAmount > 0
            ? 'PARTIALLY_PAID'
            : 'PENDING';

    return {
      id: sub.id,
      subscriptionId: sub.id,
      orderId: posInvoice?.invoiceNo ?? latestCustomOrder?.orderNumber ?? null,
      invoiceId: posInvoice?.id ?? null,
      customerId: sub.customerId,
      planId: sub.planId,
      proposalId: sub.proposalId ?? null,
      purchaseSource,
      planName,
      planCode: sub.plan?.code || 'CUSTOM',
      planType,
      status: derivedStatus,
      subscriptionStatus: derivedStatus,
      rawStatus: sub.status,
      billingCycle: sub.billingCycle || SubscriptionBillingCycle.MONTHLY,
      startDate: sub.startDate,
      purchaseDate: (sub as any).purchaseDate ?? sub.startDate,
      expiryDate: sub.endDate,
      endDate: sub.endDate,
      dueDate: nextScheduledPaymentDate,
      nextPaymentDue: nextScheduledPaymentDate,
      duration: sub.duration || 1,
      durationUnit: sub.durationUnit || 'MONTH',
      daysRemaining,
      reminder,
      statusMessage,
      price: posInvoice ? totalAmount : effectivePrice,
      totalAmount,
      paidAmount,
      pendingAmount,
      outstandingBalance: pendingAmount,
      paymentStatus,
      purchasedPrice: effectivePrice,
      basePrice: sub.billingCycle === SubscriptionBillingCycle.YEARLY ? planYearlyPrice : planMonthlyPrice,
      customPrice: sub.customPrice !== null ? Number(sub.customPrice) : (latestCustomOrder ? Number(latestCustomOrder.totalAmount) : null),
      isCustomized: isCustomPlan,
      userLimit: effectiveUserLimit,
      leadLimit: effectiveLeadLimit,
      features: Array.isArray(effectiveFeatures)
        ? effectiveFeatures
        : (typeof effectiveFeatures === 'object' && effectiveFeatures !== null
            ? Object.entries(effectiveFeatures).map(([k, v]: [string, any]) => `${v?.name || k}: ${v?.quantity || v}`)
            : (sub.plan?.features || [])),
      isExpired,
      customOrder: latestCustomOrder ? {
        orderNumber: latestCustomOrder.orderNumber,
        totalAmount: Number(latestCustomOrder.totalAmount),
        selectedFeatures: latestCustomOrder.selectedFeatures,
        duration: latestCustomOrder.duration,
        status: latestCustomOrder.status,
      } : null,
    };
  }

  async getCustomerOrders(
    customerId: number | string,
    query: { page?: number; limit?: number; search?: string; status?: string } = {},
  ) {
    if (!customerId) {
      throw new BadRequestException('customerId is required');
    }
    const numCustomerId = Number(customerId);
    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);

    const [payments, customOrders, currentSub, customer, invoices] = await Promise.all([
      this.prisma.paymentHistory.findMany({
        where: { customerId: numCustomerId, deletedAt: null },
        orderBy: { createdAt: 'desc' },
        include: {
          subscription: {
            include: { plan: true },
          },
        },
      }),
      this.prisma.customPlanOrder.findMany({
        where: { customerId: numCustomerId, deletedAt: null },
        orderBy: { createdAt: 'desc' },
        include: {
          subscription: {
            include: { plan: true },
          },
        },
      }),
      this.prisma.customerSubscription.findFirst({
        where: { customerId: numCustomerId, deletedAt: null },
        orderBy: { createdAt: 'desc' },
        include: { plan: true },
      }),
      this.prisma.customer.findUnique({
        where: { id: numCustomerId },
      }),
      this.prisma.invoice.findMany({
        where: { customerId: numCustomerId, deletedAt: null },
        orderBy: { createdAt: 'desc' },
        include: { payments: { orderBy: { paymentDate: 'asc' } } },
      }),
    ]);

    // Ensure paid payments have matching invoices in DB
    if (invoices.length === 0 && payments.some((p) => p.status === 'SUCCESS' || p.status === 'PAID')) {
      for (const p of payments) {
        if (p.status === 'SUCCESS' || p.status === 'PAID') {
          let contact = await this.prisma.contact.findFirst({
            where: { customerId: numCustomerId, deletedAt: null },
          });
          if (!contact) {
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
          const invNo = p.orderNumber?.startsWith('INV-')
            ? p.orderNumber
            : (p.invoiceUrl?.startsWith('INV-')
                ? p.invoiceUrl
                : (p.orderNumber
                    ? p.orderNumber.replace('#QB-', 'INV-2026-')
                    : `INV-${p.createdAt.getFullYear()}-${String(p.id).padStart(6, '0')}`));
          const baseAmt = Number(p.amount) || Math.round((Number(p.totalAmount || 0) / 1.18) * 100) / 100;
          const taxAmt = Number(p.taxAmount) || Math.round((Number(p.totalAmount || 0) - baseAmt) * 100) / 100;
          const totAmt = Number(p.totalAmount) || Math.round((baseAmt + taxAmt) * 100) / 100;
          const newInv = await this.prisma.invoice.create({
            data: {
              customerId: numCustomerId,
              contactId: contact.id,
              invoiceNo: invNo,
              status: InvoiceStatus.PAID,
              issueDate: p.createdAt,
              dueDate: p.createdAt,
              subTotal: baseAmt,
              taxAmount: taxAmt,
              discount: 0,
              totalAmount: totAmt,
              notes: `Subscription payment for ${p.planName || 'CRM Plan'}. Total Paid: ₹${totAmt}, Balance: ₹0. Order: ${p.orderNumber || p.id}`,
            },
          });
          invoices.push({ ...newInv, payments: [] });
        }
      }
    }

    const combinedOrders: any[] = [];

    // Map standard / package payments
    for (const p of payments) {
      const isPaid = p.status === 'SUCCESS' || p.status === 'PAID';
      const isPending = p.status === 'PENDING';
      const billingCycle = (p.billingCycle as SubscriptionBillingCycle) || SubscriptionBillingCycle.MONTHLY;
      const baseAmount = Number(p.amount);
      const taxAmount = p.taxAmount != null ? Number(p.taxAmount) : (baseAmount * 0.18);
      const totalAmount = p.totalAmount != null ? Number(p.totalAmount) : (baseAmount + taxAmount);

      const sub = p.subscription;
      // Admin-set business purchase date wins; the payment timestamp (p.createdAt) is never altered.
      const purchaseDate = (sub as any)?.purchaseDate ?? p.createdAt;
      const durationMonths = billingCycleDurationMonths(billingCycle);
      // Order details activation date is the stored subscription start date.
      const startDate = sub?.startDate
        ? new Date(sub.startDate)
        : resolveSubscriptionActivationDate(purchaseDate, null);
      const activationDate = startDate;
      const expiryDate = resolveSubscriptionExpiryDate(
        activationDate,
        durationMonths,
        sub?.endDate,
      );

      const receiptNo = p.invoiceUrl?.startsWith('REC-')
        ? p.invoiceUrl
        : `REC-${p.createdAt.getFullYear()}-${String(p.id).padStart(6, '0')}`;

      // Check if this is an installment payment or full payment
      const planPrice = billingCycle === SubscriptionBillingCycle.YEARLY
        ? Number(p.subscription?.plan?.yearlyPrice || 0)
        : Number(p.subscription?.plan?.monthlyPrice || 0);
      const isAdvance = (p.billingCycle as any) === 'ADVANCE' || (planPrice > 0 && Number(p.amount) < planPrice);
      const matchingInvoice = invoices.find((inv) =>
        (inv.invoiceNo && p.orderNumber && inv.invoiceNo === p.orderNumber) ||
        (p.invoiceUrl && inv.invoiceNo === p.invoiceUrl) ||
        (inv.notes && p.orderNumber && inv.notes.includes(p.orderNumber)) ||
        (inv.notes && inv.notes.includes(`Order: ${p.id}`)) ||
        (inv.notes && inv.notes.includes('Subscription payment for') && Math.abs(inv.totalAmount - totalAmount) < 1)
      ) || (isPaid && invoices.length > 0 ? invoices[0] : null);

      // Installments structure
      const installments: any[] = [];
      if (isAdvance) {
        // 2 Installments: 50% + 50%
        installments.push({
          number: 1,
          title: 'First Installment (50% Advance)',
          amount: totalAmount,
          status: isPaid ? 'PAID' : (isPending ? 'PENDING' : 'FAILED'),
          receiptAvailable: isPaid,
          receiptId: isPaid ? receiptNo : null,
          receiptNumber: isPaid ? receiptNo : null,
          downloadUrl: isPaid ? `/receipts/${receiptNo}/download` : null,
          lockReason: isPaid ? null : (isPending ? 'Pending admin approval' : 'Payment required'),
        });
        installments.push({
          number: 2,
          title: 'Second Installment (50% Balance)',
          amount: totalAmount,
          status: 'PENDING',
          receiptAvailable: false,
          receiptId: null,
          receiptNumber: null,
          downloadUrl: null,
          lockReason: 'Available after second installment',
        });
      } else {
        // 100% Full Payment
        installments.push({
          number: 1,
          title: 'Full Payment (100%)',
          amount: totalAmount,
          status: isPaid ? 'PAID' : (isPending ? 'PENDING' : 'FAILED'),
          receiptAvailable: isPaid,
          receiptId: isPaid ? receiptNo : null,
          receiptNumber: isPaid ? receiptNo : null,
          downloadUrl: isPaid ? `/receipts/${receiptNo}/download` : null,
          lockReason: isPaid ? null : (isPending ? 'Pending admin approval' : 'Payment required'),
        });
      }

      const invoiceAvailable = isPaid && !isAdvance && !!matchingInvoice;

      combinedOrders.push({
        id: p.id,
        orderId: `ORD-PAY-${p.id}`,
        orderNumber: p.orderNumber || `#QB-${String(p.id).padStart(6, '0')}`,
        planId: p.planId || p.subscription?.planId || currentSub?.planId || 1,
        planName: p.planName || p.subscription?.plan?.name || currentSub?.plan?.name || 'Standard Package',
        planType: 'DEFAULT',
        billingCycle,
        billingDuration: billingCycle,
        amount: baseAmount,
        subtotal: baseAmount,
        discount: 0,
        taxAmount,
        totalAmount,
        paidAmount: isPaid ? totalAmount : 0,
        remainingAmount: isPaid ? (isAdvance ? totalAmount : 0) : totalAmount,
        status: isPaid ? 'PAID' : (p.status === 'FAILED' ? 'FAILED' : 'PENDING'),
        paymentStatus: isPaid ? (isAdvance ? 'PARTIALLY_PAID' : 'FULLY_PAID') : (p.status === 'FAILED' ? 'FAILED' : 'PENDING'),
        paymentMethod: p.paymentMethod || 'RAZORPAY',
        transactionId: p.transactionId || `TXN-${p.id.toString().padStart(8, '0')}`,
        purchaseDate,
        activationDate,
        startDate,
        expiryDate,
        customerName: customer?.name || 'Customer Account',
        customerEmail: customer?.email || '',
        features: p.subscription?.plan?.features || currentSub?.plan?.features || [],
        receiptAvailable: isPaid,
        receiptId: isPaid ? receiptNo : null,
        receiptNumber: isPaid ? receiptNo : null,
        documentNumber: isPaid ? receiptNo : `DOC-${p.id}`,
        receiptDownloadUrl: isPaid ? `/receipts/${receiptNo}/download` : null,
        receiptLockReason: isPaid ? null : (isPending ? 'Pending admin approval' : 'Payment required'),
        invoiceAvailable,
        invoiceId: invoiceAvailable ? matchingInvoice.id : null,
        invoiceNumber: invoiceAvailable ? matchingInvoice.invoiceNo : null,
        invoiceDownloadUrl: invoiceAvailable ? `/invoices/${matchingInvoice.id}/download` : null,
        invoiceLockReason: isAdvance
          ? 'Available after complete payment'
          : (!isPaid ? (isPending ? 'Pending admin approval' : 'Payment required') : null),
        installments,
      });
    }

    // POS plan sales: the POS Invoice is authoritative for totals, balance and document links.
    for (const p of payments) {
      const posInv: any = invoices.find((inv: any) => inv.source === 'POS' && p.orderNumber && inv.invoiceNo === p.orderNumber);
      if (!posInv) continue;
      const order = combinedOrders.find((o) => o.orderId === `ORD-PAY-${p.id}`);
      if (!order) continue;
      const balance = Math.max(0, Number(posInv.balanceAmount || 0));
      const fullyPaid = balance <= 0.01 && posInv.status === 'PAID';
      const invoiceReady = fullyPaid;
      const posPayments = Array.isArray(posInv.payments) ? posInv.payments : [];
      const posInstallments: any[] = posPayments.map((leg: any, idx: number) => {
        const legPaid = String(leg.status || 'CONFIRMED').toUpperCase() === 'CONFIRMED';
        const legReceipt = leg.receiptNo || leg.transactionRef || order.receiptNumber || posInv.invoiceNo;
        return {
          number: idx + 1,
          title: `Payment #${idx + 1} (${leg.paymentMethod || 'POS'})`,
          amount: Number(leg.amount || 0),
          paymentMethod: leg.paymentMethod || 'POS',
          transactionRef: leg.transactionRef || null,
          status: legPaid ? 'PAID' : String(leg.status || 'PENDING').toUpperCase(),
          receiptAvailable: legPaid,
          receiptId: legPaid ? legReceipt : null,
          receiptNumber: legPaid ? legReceipt : null,
          downloadUrl: legPaid ? `/receipts/${encodeURIComponent(legReceipt)}/download` : null,
          lockReason: legPaid ? null : 'Payment pending verification',
        };
      });
      if (balance > 0.01) {
        posInstallments.push({
          number: posInstallments.length + 1,
          title: 'Remaining Outstanding Balance',
          amount: balance,
          status: 'PENDING',
          receiptAvailable: false,
          receiptId: null,
          receiptNumber: null,
          downloadUrl: null,
          lockReason: 'Available after payment',
        });
      }
      Object.assign(order, {
        source: 'POS',
        totalAmount: Number(posInv.totalAmount),
        paidAmount: Number(posInv.paidAmount),
        remainingAmount: balance,
        paymentStatus: fullyPaid ? 'FULLY_PAID' : (Number(posInv.paidAmount) > 0 ? 'PARTIALLY_PAID' : 'PENDING'),
        paymentMethod: posInv.paymentMode || order.paymentMethod,
        invoiceAvailable: invoiceReady,
        invoiceId: invoiceReady ? posInv.id : null,
        invoiceNumber: posInv.invoiceNo,
        invoiceDownloadUrl: invoiceReady ? `/invoices/${posInv.id}/download` : null,
        invoiceLockReason: invoiceReady ? null : 'Available after complete payment',
        subscriptionId: posInv.subscriptionId || order.subscriptionId || null,
        calendarGenerationStatus: (p.subscription as any)?.calendarGenerationStatus || null,
        calendarScheduledStartDate: (p.subscription as any)?.calendarScheduledStartDate || null,
        ...(posInstallments.length > 0 ? { installments: posInstallments } : {}),
      });
    }

    // Include POS invoices that have no PaymentHistory row (e.g. one-time product sales or Pay-Later POS orders).
    for (const inv of invoices as any[]) {
      if (inv.source !== 'POS') continue;
      const alreadyMapped = combinedOrders.some((o) => o.orderNumber === inv.invoiceNo || o.invoiceNumber === inv.invoiceNo);
      if (alreadyMapped) continue;

      const totalAmt = Number(inv.totalAmount || 0);
      const paidAmt = Number(inv.paidAmount || 0);
      const balanceAmt = Math.max(0, Number(inv.balanceAmount ?? totalAmt - paidAmt));
      const fullyPaid = balanceAmt <= 0.01 && inv.status === 'PAID';
      const isCancelled = inv.status === 'CANCELLED';

      combinedOrders.push({
        id: inv.id,
        orderId: `POS-INV-${inv.id}`,
        orderNumber: inv.invoiceNo,
        source: 'POS',
        planId: null,
        planName: inv.planName || 'POS Purchase',
        planType: 'POS',
        billingCycle: inv.billingCycle || 'ONE_TIME',
        billingDuration: inv.billingCycle || 'ONE_TIME',
        amount: Number(inv.subTotal || totalAmt),
        subtotal: Number(inv.subTotal || totalAmt),
        discount: Number(inv.discount || 0),
        taxAmount: Number(inv.taxAmount || 0),
        totalAmount: totalAmt,
        paidAmount: paidAmt,
        remainingAmount: balanceAmt,
        status: isCancelled ? 'CANCELLED' : (fullyPaid ? 'PAID' : (paidAmt > 0 ? 'PARTIALLY_PAID' : 'PENDING')),
        paymentStatus: isCancelled ? 'CANCELLED' : (fullyPaid ? 'FULLY_PAID' : (paidAmt > 0 ? 'PARTIALLY_PAID' : 'PENDING')),
        paymentMethod: inv.paymentMode || 'POS',
        transactionId: inv.invoiceNo,
        purchaseDate: inv.issueDate,
        activationDate: inv.issueDate,
        startDate: inv.issueDate,
        expiryDate: inv.dueDate,
        customerName: customer?.name || 'Customer Account',
        customerEmail: customer?.email || '',
        features: [],
        receiptAvailable: paidAmt > 0,
        receiptId: paidAmt > 0 ? inv.invoiceNo : null,
        receiptNumber: paidAmt > 0 ? inv.invoiceNo : null,
        documentNumber: inv.invoiceNo,
        receiptDownloadUrl: paidAmt > 0 ? `/invoices/${inv.id}/download` : null,
        receiptLockReason: paidAmt > 0 ? null : 'Payment required',
        invoiceAvailable: fullyPaid,
        invoiceId: fullyPaid ? inv.id : null,
        invoiceNumber: inv.invoiceNo,
        invoiceDownloadUrl: fullyPaid ? `/invoices/${inv.id}/download` : null,
        invoiceLockReason: fullyPaid ? null : 'Available after complete payment',
        installments: [],
      });
    }

    // Map custom plan orders
    for (const co of customOrders) {
      const isPaid = co.status === 'PAID' || co.status === 'ACTIVATED';
      const isPending = co.status === 'PENDING_PAYMENT' || co.status === 'PENDING';
      const duration = co.duration || 1;
      const durationUnit = co.durationUnit || 'MONTH';

      const purchaseDate = co.createdAt;
      const startDate = co.startDate || co.createdAt;
      const expiryDate = co.expiryDate || (durationUnit === 'YEAR'
        ? SubscriptionService.calculateExpiryDate(startDate, SubscriptionBillingCycle.YEARLY)
        : SubscriptionService.calculateExpiryDate(startDate, SubscriptionBillingCycle.MONTHLY));

      const selectedFeats = co.selectedFeatures as any;
      const featureList = Array.isArray(selectedFeats)
        ? selectedFeats
        : (typeof selectedFeats === 'object' && selectedFeats !== null
            ? Object.entries(selectedFeats).map(([k, v]: [string, any]) => `${v?.name || k}: ${v?.quantity || v}`)
            : []);

      const receiptNo = `REC-${co.createdAt.getFullYear()}-CP${String(co.id).padStart(4, '0')}`;
      const matchingInvoice = invoices.find((inv) => inv.status === 'PAID');
      const invoiceAvailable = isPaid && !!matchingInvoice;

      combinedOrders.push({
        id: co.id + 100000, // Namespace ID for custom orders
        customOrderId: co.id,
        orderId: `ORD-CUST-${co.id}`,
        orderNumber: co.orderNumber,
        planId: co.subscriptionId || 999,
        planName: `Custom Plan (${duration} ${durationUnit.toLowerCase()}${duration > 1 ? 's' : ''})`,
        planType: 'CUSTOM',
        billingCycle: duration >= 12 ? SubscriptionBillingCycle.YEARLY : SubscriptionBillingCycle.MONTHLY,
        billingDuration: `${duration} ${durationUnit}`,
        amount: Number(co.subtotal),
        subtotal: Number(co.subtotal),
        discount: Number(co.discount || 0),
        taxAmount: Number(co.tax || (co.subtotal * 0.18)),
        totalAmount: Number(co.totalAmount),
        paidAmount: isPaid ? Number(co.totalAmount) : 0,
        remainingAmount: isPaid ? 0 : Number(co.totalAmount),
        status: isPaid ? 'PAID' : (isPending ? 'PENDING' : co.status),
        paymentStatus: isPaid ? 'FULLY_PAID' : (isPending ? 'PENDING' : co.status),
        paymentMethod: co.paymentMethod || 'RAZORPAY',
        transactionId: co.transactionId || `TXN-CP-${co.id}`,
        purchaseDate,
        activationDate: startDate,
        startDate,
        expiryDate,
        customerName: customer?.name || 'Customer Account',
        customerEmail: customer?.email || '',
        features: featureList,
        receiptAvailable: isPaid,
        receiptId: isPaid ? receiptNo : null,
        receiptNumber: isPaid ? receiptNo : null,
        documentNumber: isPaid ? receiptNo : `DOC-${co.id + 100000}`,
        receiptDownloadUrl: isPaid ? `/receipts/${receiptNo}/download` : null,
        receiptLockReason: isPaid ? null : (isPending ? 'Pending admin approval' : 'Payment required'),
        invoiceAvailable,
        invoiceId: invoiceAvailable ? matchingInvoice.id : null,
        invoiceNumber: invoiceAvailable ? matchingInvoice.invoiceNo : null,
        invoiceDownloadUrl: invoiceAvailable ? `/invoices/${matchingInvoice.id}/download` : null,
        invoiceLockReason: !isPaid ? (isPending ? 'Pending admin approval' : 'Payment required') : null,
        installments: [
          {
            number: 1,
            title: 'Custom Plan Payment',
            amount: Number(co.totalAmount),
            status: isPaid ? 'PAID' : (isPending ? 'PENDING' : 'FAILED'),
            receiptAvailable: isPaid,
            receiptId: isPaid ? receiptNo : null,
            receiptNumber: isPaid ? receiptNo : null,
            downloadUrl: isPaid ? `/receipts/${receiptNo}/download` : null,
            lockReason: isPaid ? null : (isPending ? 'Pending admin approval' : 'Payment required'),
          },
        ],
      });
    }

    // Sort by purchaseDate desc
    combinedOrders.sort((a, b) => new Date(b.purchaseDate).getTime() - new Date(a.purchaseDate).getTime());

    // Filter by search
    let filtered = combinedOrders;
    if (query.search && query.search.trim()) {
      const s = query.search.trim().toLowerCase();
      filtered = filtered.filter(
        (o) =>
          o.orderNumber.toLowerCase().includes(s) ||
          o.planName.toLowerCase().includes(s) ||
          (o.transactionId && o.transactionId.toLowerCase().includes(s)),
      );
    }

    // Filter by status
    if (query.status && query.status !== 'ALL') {
      const targetStatus = query.status.toUpperCase();
      filtered = filtered.filter((o) => {
        if (targetStatus === 'PAID') return o.paymentStatus === 'PAID';
        if (targetStatus === 'PENDING') return o.paymentStatus === 'PENDING';
        if (targetStatus === 'FAILED') return o.paymentStatus === 'FAILED';
        if (targetStatus === 'MONTHLY') return o.billingCycle === SubscriptionBillingCycle.MONTHLY;
        if (targetStatus === 'YEARLY') return o.billingCycle === SubscriptionBillingCycle.YEARLY;
        return o.status === targetStatus || o.paymentStatus === targetStatus;
      });
    }

    const total = filtered.length;
    const totalPages = Math.ceil(total / limit) || 1;
    const skip = (page - 1) * limit;
    const paginatedItems = filtered.slice(skip, skip + limit);

    return {
      success: true,
      items: paginatedItems,
      data: paginatedItems,
      orders: paginatedItems,
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
      meta: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  async getOrderInvoice(customerId: number | string, orderIdOrNumber: string | number) {
    const numCustomerId = Number(customerId);
    const searchVal = String(orderIdOrNumber).trim();

    // Check payment history
    const payment = await this.prisma.paymentHistory.findFirst({
      where: {
        customerId: numCustomerId,
        OR: [
          { orderNumber: searchVal },
          { id: !isNaN(Number(searchVal)) ? Number(searchVal) : undefined },
        ],
      },
      include: {
        customer: true,
        subscription: { include: { plan: true } },
      },
    });

    if (payment) {
      const baseAmount = Number(payment.amount);
      const taxAmount = payment.taxAmount != null ? Number(payment.taxAmount) : (baseAmount * 0.18);
      const totalAmount = payment.totalAmount != null ? Number(payment.totalAmount) : (baseAmount + taxAmount);
      const billingCycle = (payment.billingCycle as SubscriptionBillingCycle) || SubscriptionBillingCycle.MONTHLY;
      const expiryDate = payment.subscription?.endDate || SubscriptionService.calculateExpiryDate(payment.createdAt, billingCycle);

      return {
        success: true,
        invoiceNumber: `INV-${payment.orderNumber ? payment.orderNumber.replace(/[^A-Za-z0-9]/g, '') : payment.id}`,
        orderNumber: payment.orderNumber || `#QB-${String(payment.id).padStart(6, '0')}`,
        customerName: payment.customer.name,
        customerEmail: payment.customer.email,
        planName: payment.planName || payment.subscription?.plan?.name || 'Standard Package',
        planType: 'DEFAULT',
        features: payment.subscription?.plan?.features || [],
        purchaseDate: payment.createdAt,
        startDate: payment.createdAt,
        expiryDate,
        subtotal: baseAmount,
        discount: 0,
        tax: taxAmount,
        totalAmount,
        currency: payment.currency,
        paymentStatus: payment.status === 'SUCCESS' ? 'PAID' : payment.status,
        paymentMethod: payment.paymentMethod,
        transactionId: payment.transactionId || `TXN-${payment.id}`,
      };
    }

    // Check custom plan order
    const customOrder = await this.prisma.customPlanOrder.findFirst({
      where: {
        customerId: numCustomerId,
        OR: [
          { orderNumber: searchVal },
          { id: !isNaN(Number(searchVal)) ? Number(searchVal) : undefined },
        ],
      },
      include: {
        customer: true,
        subscription: { include: { plan: true } },
      },
    });

    if (customOrder) {
      const selectedFeats = customOrder.selectedFeatures as any;
      const featureList = Array.isArray(selectedFeats)
        ? selectedFeats
        : (typeof selectedFeats === 'object' && selectedFeats !== null
            ? Object.entries(selectedFeats).map(([k, v]: [string, any]) => `${v?.name || k}: ${v?.quantity || v}`)
            : []);

      return {
        success: true,
        invoiceNumber: `INV-${customOrder.orderNumber.replace(/[^A-Za-z0-9]/g, '')}`,
        orderNumber: customOrder.orderNumber,
        customerName: customOrder.customer.name,
        customerEmail: customOrder.customer.email,
        planName: `Custom Plan (${customOrder.duration} ${customOrder.durationUnit.toLowerCase()})`,
        planType: 'CUSTOM',
        features: featureList,
        purchaseDate: customOrder.createdAt,
        startDate: customOrder.startDate || customOrder.createdAt,
        expiryDate: customOrder.expiryDate,
        subtotal: Number(customOrder.subtotal),
        discount: Number(customOrder.discount || 0),
        tax: Number(customOrder.tax || (customOrder.subtotal * 0.18)),
        totalAmount: Number(customOrder.totalAmount),
        currency: customOrder.currency,
        paymentStatus: customOrder.status === 'ACTIVATED' || customOrder.status === 'PAID' ? 'PAID' : customOrder.status,
        paymentMethod: customOrder.paymentMethod,
        transactionId: customOrder.transactionId || `TXN-${customOrder.id}`,
      };
    }

    throw new NotFoundException(`Order or invoice matching "${orderIdOrNumber}" not found for this customer.`);
  }

  async createOrder(customerId: number | string, dto: CreateOrderDto) {
    const numCustomerId = Number(customerId);
    const numPlanId = Number(dto.planId);
    const plan = await this.prisma.plan.findFirst({
      where: { id: numPlanId, deletedAt: null, isActive: true },
    });
    if (!plan) {
      throw new BadRequestException('This subscription plan is no longer available. Please refresh the plans.');
    }

    const cycle = normalizeBillingCycle(dto.billingCycle);
    const basePrice = resolvePlanPriceForCycle(plan, cycle);
    const tax = basePrice * 0.18;
    const total = basePrice + tax;

    const durationMonths = billingCycleDurationMonths(cycle);
    const purchaseDate = new Date();
    const subscriptionDates = resolvePlanSubscriptionDates(purchaseDate, durationMonths, null);
    const startDate = subscriptionDates.startDate;
    const expiryDate = subscriptionDates.endDate;
    const orderNumber = `#QB-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    const transactionId = `TXN-${Date.now().toString().substring(3)}`;

    const result = await this.prisma.$transaction(async (tx) => {
      // 1. Create or update customer subscription
      const existingSub = await tx.customerSubscription.findFirst({
        where: { customerId: numCustomerId, deletedAt: null },
        orderBy: { createdAt: 'desc' },
      });

      let updatedSub;
      if (existingSub) {
        updatedSub = await tx.customerSubscription.update({
          where: { id: existingSub.id },
          data: {
            planId: plan.id,
            status: 'ACTIVE',
            billingCycle: cycle,
            startDate,
            endDate: expiryDate,
            customPrice: null,
            customFeatures: null,
            customUserLimit: null,
            customLeadLimit: null,
            customStorageLimit: null,
          },
          include: { plan: true },
        });
      } else {
        updatedSub = await tx.customerSubscription.create({
          data: {
            customerId: numCustomerId,
            planId: plan.id,
            status: 'ACTIVE',
            billingCycle: cycle,
            startDate,
            endDate: expiryDate,
            customPrice: null,
            customFeatures: null,
            customUserLimit: null,
            customLeadLimit: null,
            customStorageLimit: null,
          },
          include: { plan: true },
        });
      }

      // Mark other subscriptions for this customer as EXPIRED
      await tx.customerSubscription.updateMany({
        where: {
          customerId: numCustomerId,
          id: { not: updatedSub.id },
          status: { in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIAL] },
        },
        data: {
          status: SubscriptionStatus.EXPIRED,
        },
      });

      // 2. Create Payment / Order Record
      const payment = await tx.paymentHistory.create({
        data: {
          customerId: numCustomerId,
          planId: plan.id,
          planName: plan.name,
          orderNumber,
          billingCycle: cycle,
          amount: basePrice,
          taxAmount: tax,
          totalAmount: total,
          status: 'SUCCESS',
          paymentMethod: (dto.paymentMethod as PaymentMethod) || PaymentMethod.RAZORPAY,
          transactionId,
        },
      });

      // Generate Invoice record for this subscription transaction
      const invoiceNo = `INV-${new Date(startDate).getFullYear()}-${String(payment.id).padStart(6, '0')}`;
      let contact = await tx.contact.findFirst({
        where: { customerId: numCustomerId, deletedAt: null },
      });
      if (!contact) {
        const cust = await tx.customer.findUnique({ where: { id: numCustomerId } });
        contact = await tx.contact.create({
          data: {
            customerId: numCustomerId,
            firstName: cust?.name || 'Customer',
            lastName: 'Account',
            email: cust?.email || 'billing@customer.com',
            phone: cust?.phone || 'N/A',
          },
        });
      }
      await tx.invoice.create({
        data: {
          customerId: numCustomerId,
          contactId: contact.id,
          invoiceNo,
          status: InvoiceStatus.PAID,
          issueDate: startDate,
          dueDate: startDate,
          subTotal: basePrice,
          taxAmount: tax,
          discount: 0,
          totalAmount: total,
          notes: `Subscription payment for ${plan.name} (${cycle} billing). Payment Method: ${(dto.paymentMethod as PaymentMethod) || PaymentMethod.RAZORPAY}. Order: ${orderNumber}`,
        },
      });
      await tx.paymentHistory.update({
        where: { id: payment.id },
        data: { invoiceUrl: invoiceNo },
      });

      // Generate 3 Installments for subscription
      const totalInstallments = 3;
      const rawInstAmt = Math.round((total / totalInstallments) * 100) / 100;
      const baseInstAmt = Math.round((basePrice / totalInstallments) * 100) / 100;
      const taxInstAmt = Math.round((tax / totalInstallments) * 100) / 100;

      await tx.subscriptionInstallment.deleteMany({
        where: { subscriptionId: updatedSub.id },
      });

      const inst1Expiry = new Date(startDate);
      inst1Expiry.setDate(inst1Expiry.getDate() + 30);
      const inst1BufferEnd = new Date(inst1Expiry);
      inst1BufferEnd.setDate(inst1BufferEnd.getDate() + 3);

      const createdInvoice = await tx.invoice.findFirst({ where: { invoiceNo } });

      await tx.subscriptionInstallment.create({
        data: {
          customerId: numCustomerId,
          subscriptionId: updatedSub.id,
          installmentNumber: 1,
          totalInstallments,
          title: 'Installment 1 of 3 (Advance)',
          amount: baseInstAmt,
          taxAmount: taxInstAmt,
          totalAmount: rawInstAmt,
          status: 'PAID',
          dueDate: startDate,
          expiryDate: inst1Expiry,
          bufferDays: 3,
          bufferEndDate: inst1BufferEnd,
          paidAt: startDate,
          paymentHistoryId: payment.id,
          invoiceId: createdInvoice?.id,
          notes: 'Initial advance installment payment',
        },
      });

      const inst2Start = new Date(inst1Expiry);
      const inst2Expiry = new Date(inst2Start);
      inst2Expiry.setDate(inst2Expiry.getDate() + 30);
      const inst2BufferEnd = new Date(inst2Expiry);
      inst2BufferEnd.setDate(inst2BufferEnd.getDate() + 3);

      await tx.subscriptionInstallment.create({
        data: {
          customerId: numCustomerId,
          subscriptionId: updatedSub.id,
          installmentNumber: 2,
          totalInstallments,
          title: 'Installment 2 of 3',
          amount: baseInstAmt,
          taxAmount: taxInstAmt,
          totalAmount: rawInstAmt,
          status: 'DUE',
          dueDate: inst2Start,
          expiryDate: inst2Expiry,
          bufferDays: 3,
          bufferEndDate: inst2BufferEnd,
        },
      });

      const inst3Start = new Date(inst2Expiry);
      const inst3Expiry = new Date(inst3Start);
      inst3Expiry.setDate(inst3Expiry.getDate() + 30);
      const inst3BufferEnd = new Date(inst3Expiry);
      inst3BufferEnd.setDate(inst3BufferEnd.getDate() + 3);

      await tx.subscriptionInstallment.create({
        data: {
          customerId: numCustomerId,
          subscriptionId: updatedSub.id,
          installmentNumber: 3,
          totalInstallments,
          title: 'Installment 3 of 3',
          amount: baseInstAmt,
          taxAmount: taxInstAmt,
          totalAmount: rawInstAmt,
          status: 'UPCOMING',
          dueDate: inst3Start,
          expiryDate: inst3Expiry,
          bufferDays: 3,
          bufferEndDate: inst3BufferEnd,
        },
      });

      // 3. Initialize or refresh service entitlements based on plan features
      const featureList = Array.isArray(plan.features) ? plan.features : [];
      const serviceQuotas: { serviceName: string; totalQty: number }[] = [];

      for (const item of featureList) {
        const text = typeof item === 'string' ? item : ((item as any)?.name || (item as any)?.title || '');
        const match = text.match(/^(\d+)\s+(.+)$/i);
        if (match) {
          const qty = parseInt(match[1], 10);
          const name = match[2].trim();
          serviceQuotas.push({ serviceName: name, totalQty: qty });
        }
      }

      if (!serviceQuotas.some((s) => s.serviceName.toLowerCase().includes('reel'))) {
        serviceQuotas.push({ serviceName: 'Reels', totalQty: plan.code === 'PREMIUM' ? 10 : (plan.code === 'STANDARD' ? 6 : 4) });
      }
      if (!serviceQuotas.some((s) => s.serviceName.toLowerCase().includes('post') || s.serviceName.toLowerCase().includes('creative'))) {
        serviceQuotas.push({ serviceName: 'Creative Posts', totalQty: plan.code === 'PREMIUM' ? 6 : (plan.code === 'STANDARD' ? 4 : 3) });
      }
      if (!serviceQuotas.some((s) => s.serviceName.toLowerCase().includes('story') || s.serviceName.toLowerCase().includes('stories'))) {
        serviceQuotas.push({ serviceName: 'Stories', totalQty: plan.code === 'PREMIUM' ? 8 : (plan.code === 'STANDARD' ? 5 : 3) });
      }
      if (!serviceQuotas.some((s) => s.serviceName.toLowerCase().includes('influencer'))) {
        serviceQuotas.push({ serviceName: 'Influencer Promotion', totalQty: plan.code === 'PREMIUM' ? 3 : (plan.code === 'STANDARD' ? 2 : 1) });
      }

      for (const sq of serviceQuotas) {
        const existingEnt = await tx.planEntitlement.findFirst({
          where: { customerId: numCustomerId, serviceName: sq.serviceName },
        });
        if (existingEnt) {
          await tx.planEntitlement.update({
            where: { id: existingEnt.id },
            data: {
              planId: plan.id,
              totalQty: sq.totalQty,
              validUntil: expiryDate,
            },
          });
        } else {
          await tx.planEntitlement.create({
            data: {
              customerId: numCustomerId,
              planId: plan.id,
              serviceName: sq.serviceName,
              totalQty: sq.totalQty,
              usedQty: 0,
              scheduledQty: 0,
              validUntil: expiryDate,
            },
          });
        }
      }

      return {
        order: {
          id: payment.id,
          orderNumber: payment.orderNumber,
          planId: plan.id,
          planName: plan.name,
          billingCycle: cycle,
          amount: basePrice,
          taxAmount: tax,
          totalAmount: total,
          paymentStatus: 'PAID',
          paymentMethod: dto.paymentMethod || 'RAZORPAY',
          transactionId,
          purchaseDate: startDate,
          activationDate: startDate,
          expiryDate,
          features: plan.features,
        },
        subscription: {
          id: updatedSub.id,
          customerId: updatedSub.customerId,
          planId: plan.id,
          planName: plan.name,
          planCode: plan.code,
          status: SubscriptionStatus.ACTIVE,
          billingCycle: cycle,
          startDate,
          endDate: expiryDate,
          price: basePrice,
          userLimit: plan.userLimit,
          leadLimit: plan.leadLimit,
          features: plan.features,
          isExpired: false,
        },
      };
    });

    // 4. Trigger Automatic Dynamic Schedule Generation for admin activated subscription
    try {
      if (this.scheduleService) {
        await this.scheduleService.generateSchedulesForSubscription(result.subscription.id);
      }
      if (this.workService) {
        await this.workService.generatePlanSchedules(numCustomerId, result.subscription.id);
      }
    } catch (schedErr: any) {
      this.logger.warn(`[AUTO_SCHEDULE_WARNING] Schedule generation notice: ${schedErr?.message}`);
    }

    return result;
  }

  async renewSubscription(customerId: number | string, dto: RenewSubscriptionDto) {
    const numCustomerId = Number(customerId);
    const sub = await this.prisma.customerSubscription.findFirst({
      where: { customerId: numCustomerId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      include: { plan: true },
    });

    if (!sub) {
      throw new NotFoundException('No existing subscription to renew');
    }

    const cycle = dto.billingCycle || (sub.billingCycle as SubscriptionBillingCycle) || SubscriptionBillingCycle.MONTHLY;
    return this.createOrder(numCustomerId, {
      planId: sub.planId,
      billingCycle: cycle,
      paymentMethod: dto.paymentMethod,
    });
  }

  private parseOptionalLimit(value: unknown, fieldLabel: string): number | null {
    if (value === undefined || value === null || value === '') return null;
    const num = Number(value);
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) {
      throw new BadRequestException(`${fieldLabel} must be a non-negative integer.`);
    }
    return num;
  }

  private parseOptionalStorageLimit(value: unknown): bigint | null {
    if (value === undefined || value === null || value === '') return null;
    const num = Number(value);
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) {
      throw new BadRequestException('Storage (Bytes) must be a non-negative integer.');
    }
    return BigInt(num);
  }

  private normalizePlanCode(raw: string): string {
    const cleaned = String(raw || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return cleaned || 'PLAN';
  }

  /**
   * True when a Prisma P2002 was raised by the unique index on `field`.
   * Only `code` is unique on Plan now (Plan_name_key was dropped), but checking the target keeps a
   * future unique column from being mistaken for a code clash and retried forever.
   */
  private isUniqueConflictOn(err: any, field: 'name' | 'code'): boolean {
    if (err?.code !== 'P2002') return false;
    const target = err?.meta?.target;
    const targets: string[] = Array.isArray(target) ? target.map(String) : target ? [String(target)] : [];
    if (targets.length > 0) {
      return targets.some((t) => t === field || t === `Plan_${field}_key` || t.endsWith(`_${field}_key`));
    }
    return String(err?.message || '').includes(`(\`${field}\`)`);
  }

  private isUniqueCodeConflict(err: any): boolean {
    return this.isUniqueConflictOn(err, 'code');
  }

  private parseOptionalPrice(value: unknown, fieldLabel: string): number | null {
    if (value === undefined || value === null || value === '') return null;
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) {
      throw new BadRequestException(`${fieldLabel} must be a non-negative number.`);
    }
    return num;
  }

  private computeAutoDurationPrice(monthlyPrice: number, months: 3 | 6 | 12, discountPct?: number | null): number {
    const pct = Number(discountPct || 0);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      throw new BadRequestException('Duration discount percentage must be between 0 and 100.');
    }
    const base = Math.round((monthlyPrice * months + Number.EPSILON) * 100) / 100;
    return Math.round((base * (1 - pct / 100) + Number.EPSILON) * 100) / 100;
  }

  async createPlan(dto: {
    name: string;
    code?: string;
    planType?: string;
    description?: string;
    monthlyPrice: number;
    quarterlyPrice?: number | null;
    halfYearlyPrice?: number | null;
    yearlyPrice?: number;
    quarterlyMode?: string;
    halfYearlyMode?: string;
    yearlyMode?: string;
    quarterlyDiscountPct?: number | null;
    halfYearlyDiscountPct?: number | null;
    yearlyDiscountPct?: number | null;
    userLimit?: number | null;
    leadLimit?: number | null;
    storageLimitBytes?: number | null;
    storageLimit?: number | null;
    features?: string[];
  }) {
    const name = String(dto.name || '').trim();
    if (!name) {
      throw new BadRequestException('Plan name is required.');
    }
    const hasManualCode = typeof dto.code === 'string' && dto.code.trim().length > 0;
    const baseCode = this.normalizePlanCode(hasManualCode ? dto.code! : name);
    const monthlyPrice = Number(dto.monthlyPrice);
    if (!Number.isFinite(monthlyPrice) || monthlyPrice < 0) {
      throw new BadRequestException('Monthly price must be a non-negative number.');
    }
    const qMode = String(dto.quarterlyMode || (dto.quarterlyPrice !== undefined ? 'MANUAL' : 'AUTO')).toUpperCase();
    const hMode = String(dto.halfYearlyMode || (dto.halfYearlyPrice !== undefined ? 'MANUAL' : 'AUTO')).toUpperCase();
    const yMode = String(dto.yearlyMode || (dto.yearlyPrice !== undefined ? 'MANUAL' : 'AUTO')).toUpperCase();

    const quarterlyPrice =
      qMode === 'AUTO'
        ? this.computeAutoDurationPrice(monthlyPrice, 3, dto.quarterlyDiscountPct)
        : this.parseOptionalPrice(dto.quarterlyPrice, 'Quarterly Price');
    const halfYearlyPrice =
      hMode === 'AUTO'
        ? this.computeAutoDurationPrice(monthlyPrice, 6, dto.halfYearlyDiscountPct)
        : this.parseOptionalPrice(dto.halfYearlyPrice, 'Half-Yearly Price');
    const yearlyPrice =
      yMode === 'AUTO'
        ? this.computeAutoDurationPrice(monthlyPrice, 12, dto.yearlyDiscountPct)
        : dto.yearlyPrice !== undefined && dto.yearlyPrice !== null && String(dto.yearlyPrice) !== ''
          ? Math.round((Number(dto.yearlyPrice) + Number.EPSILON) * 100) / 100
          : this.computeAutoDurationPrice(monthlyPrice, 12, 0);
    if (!Number.isFinite(yearlyPrice) || yearlyPrice < 0) {
      throw new BadRequestException('Yearly price must be a non-negative number.');
    }
    const userLimit = this.parseOptionalLimit(dto.userLimit, 'Seat Capacity');
    const leadLimit = this.parseOptionalLimit(dto.leadLimit, 'Lead Limit');
    const rawStorage = dto.storageLimitBytes !== undefined ? dto.storageLimitBytes : dto.storageLimit;
    const storageLimit = this.parseOptionalStorageLimit(rawStorage);
    const features = Array.isArray(dto.features) ? dto.features : ['CRM', 'HRM', 'Payroll Automation'];

    const rawPlanType = String(dto.planType || '').trim().toUpperCase();
    const planType = rawPlanType === 'CUSTOMIZED' ? 'CUSTOMIZED' : 'STANDARD';

    const data = {
      name,
      planType,
      description: dto.description || '',
      monthlyPrice,
      quarterlyPrice,
      halfYearlyPrice,
      yearlyPrice,
      userLimit,
      leadLimit,
      storageLimit,
      features,
      isActive: true,
    };

    if (hasManualCode) {
      if ((await this.findPlanCodesLike(baseCode, false)).length > 0) {
        throw new BadRequestException(
          `Plan code "${baseCode}" is already in use. Choose another code or leave it blank to auto-generate.`,
        );
      }
      try {
        const plan = await this.prisma.plan.create({ data: { ...data, code: baseCode } });
        return this.toCreatedPlanResponse(plan);
      } catch (err: any) {
        if (this.isUniqueCodeConflict(err)) {
          throw new BadRequestException(
            `Plan code "${baseCode}" is already in use. Choose another code or leave it blank to auto-generate.`,
          );
        }
        throw err;
      }
    }

    // Auto-generate: BASE, BASE_2, BASE_3, ... using the next free suffix after the highest one in use.
    // A P2002 on `code` only happens when a concurrent request just took the candidate, so each retry
    // re-reads the taken codes and moves past it; there is no fixed attempt limit.
    const autoBase = this.planCodeBaseFromName(name);
    const conflicted = new Set<string>();
    for (;;) {
      const taken = [...(await this.findPlanCodesLike(autoBase, true)), ...conflicted];
      const candidate = this.nextFreePlanCode(autoBase, taken);
      try {
        const plan = await this.prisma.plan.create({ data: { ...data, code: candidate } });
        return this.toCreatedPlanResponse(plan);
      } catch (err: any) {
        if (this.isUniqueCodeConflict(err)) {
          conflicted.add(candidate); // never retry the same candidate
          continue;
        }
        throw err;
      }
    }
  }

  /** Auto-generated code base from a plan name: "Premium Growth Plan" -> "PREMIUM_GROWTH". */
  private planCodeBaseFromName(name: string): string {
    const normalized = this.normalizePlanCode(name);
    const withoutSuffix = normalized.replace(/_PLAN$/, '');
    return withoutSuffix || normalized;
  }

  /**
   * Existing codes (case-insensitive, soft-deleted plans included, since the unique index covers them)
   * equal to `base` or, when `withSuffixes`, starting with `base_`.
   */
  private async findPlanCodesLike(base: string, withSuffixes: boolean): Promise<string[]> {
    const rows = await this.prisma.plan.findMany({
      where: {
        OR: [
          { code: { equals: base, mode: 'insensitive' } },
          ...(withSuffixes ? [{ code: { startsWith: `${base}_`, mode: 'insensitive' as const } }] : []),
        ],
      },
      select: { code: true },
    });
    return rows.map((r: any) => String(r.code || '').toUpperCase());
  }

  /** BASE if free, otherwise the smallest free BASE_n (n >= 2). */
  private nextFreePlanCode(base: string, takenCodes: Iterable<string>): string {
    const taken = new Set(takenCodes);
    if (!taken.has(base)) return base;
    let n = 2;
    while (taken.has(`${base}_${n}`)) n++;
    return `${base}_${n}`;
  }

  private toCreatedPlanResponse(plan: any) {
    return {
      id: plan.id,
      name: plan.name,
      code: plan.code,
      planType: Boolean(plan.isDefaultCustomerApp || plan.isDefaultWebsite) ? 'DEFAULT' : 'CUSTOMIZED',
      description: plan.description,
      monthlyPrice: Number(plan.monthlyPrice),
      quarterlyPrice: plan.quarterlyPrice != null ? Number(plan.quarterlyPrice) : null,
      halfYearlyPrice: plan.halfYearlyPrice != null ? Number(plan.halfYearlyPrice) : null,
      yearlyPrice: Number(plan.yearlyPrice),
      userLimit: plan.userLimit ?? null,
      leadLimit: plan.leadLimit ?? null,
      storageLimitBytes: plan.storageLimit != null ? Number(plan.storageLimit) : null,
      features: plan.features,
    };
  }

  async updatePlan(id: number | string, dto: any) {
    const planId = Number(id);
    if (!planId || isNaN(planId)) {
      throw new BadRequestException('Valid Plan ID is required');
    }

    const existing = await this.prisma.plan.findUnique({
      where: { id: planId },
    });
    if (!existing || existing.deletedAt) {
      throw new NotFoundException(`Plan with ID ${planId} not found`);
    }

    const updateData: any = {};
    if (dto.name !== undefined) {
      const trimmed = typeof dto.name === 'string' ? dto.name.trim() : '';
      if (!trimmed) throw new BadRequestException('Plan name cannot be empty.');
      updateData.name = trimmed;
    }
    if (dto.planType !== undefined) {
      const pt = String(dto.planType || '').trim().toUpperCase();
      if (pt === 'CUSTOMIZED' || pt === 'STANDARD') {
        updateData.planType = pt;
      }
    }
    if (dto.code !== undefined) {
      const rawCode = typeof dto.code === 'string' ? dto.code.trim() : '';
      if (!rawCode) throw new BadRequestException('Plan code cannot be empty.');
      const normalizedCode = this.normalizePlanCode(rawCode);
      if (normalizedCode !== existing.code) {
        const conflict =
          typeof this.prisma.plan.findUnique === 'function'
            ? await this.prisma.plan.findUnique({ where: { code: normalizedCode } }).catch(() => null)
            : null;
        if (conflict && Number(conflict.id) !== planId) {
          throw new BadRequestException(`Plan code "${normalizedCode}" is already in use by another plan.`);
        }
      }
      updateData.code = normalizedCode;
    }
    if (dto.description !== undefined) {
      updateData.description = typeof dto.description === 'string' ? dto.description.trim() : '';
    }
    if (dto.monthlyPrice !== undefined) {
      const val = Number(dto.monthlyPrice);
      if (!Number.isFinite(val) || val < 0) {
        throw new BadRequestException('Monthly price must be a non-negative number.');
      }
      updateData.monthlyPrice = val;
    }
    const effectiveMonthly =
      updateData.monthlyPrice !== undefined
        ? Number(updateData.monthlyPrice)
        : Number(existing.monthlyPrice || 0);

    if (String(dto.quarterlyMode || '').toUpperCase() === 'AUTO') {
      updateData.quarterlyPrice = this.computeAutoDurationPrice(
        effectiveMonthly,
        3,
        dto.quarterlyDiscountPct,
      );
    } else if (dto.quarterlyPrice !== undefined) {
      updateData.quarterlyPrice = this.parseOptionalPrice(dto.quarterlyPrice, 'Quarterly Price');
    }

    if (String(dto.halfYearlyMode || '').toUpperCase() === 'AUTO') {
      updateData.halfYearlyPrice = this.computeAutoDurationPrice(
        effectiveMonthly,
        6,
        dto.halfYearlyDiscountPct,
      );
    } else if (dto.halfYearlyPrice !== undefined) {
      updateData.halfYearlyPrice = this.parseOptionalPrice(dto.halfYearlyPrice, 'Half-Yearly Price');
    }

    if (String(dto.yearlyMode || '').toUpperCase() === 'AUTO') {
      updateData.yearlyPrice = this.computeAutoDurationPrice(
        effectiveMonthly,
        12,
        dto.yearlyDiscountPct,
      );
    } else if (dto.yearlyPrice !== undefined) {
      const val = Number(dto.yearlyPrice);
      if (!Number.isFinite(val) || val < 0) {
        throw new BadRequestException('Yearly price must be a non-negative number.');
      }
      updateData.yearlyPrice = Math.round((val + Number.EPSILON) * 100) / 100;
    }
    if (dto.userLimit !== undefined) {
      updateData.userLimit = this.parseOptionalLimit(dto.userLimit, 'Seat Capacity');
    }
    if (dto.leadLimit !== undefined) {
      updateData.leadLimit = this.parseOptionalLimit(dto.leadLimit, 'Lead Limit');
    }
    if (dto.storageLimit !== undefined || dto.storageLimitBytes !== undefined) {
      const storage = dto.storageLimitBytes !== undefined ? dto.storageLimitBytes : dto.storageLimit;
      updateData.storageLimit = this.parseOptionalStorageLimit(storage);
    }
    if (dto.features !== undefined) {
      if (Array.isArray(dto.features)) {
        updateData.features = dto.features;
      } else if (typeof dto.features === 'string') {
        try {
          const parsed = JSON.parse(dto.features);
          updateData.features = Array.isArray(parsed) ? parsed : [dto.features];
        } catch {
          updateData.features = [dto.features];
        }
      }
    }
    if (dto.isActive !== undefined) {
      updateData.isActive = Boolean(dto.isActive);
    }

    let plan: any;
    try {
      plan = await this.prisma.plan.update({
        where: { id: planId },
        data: updateData,
      });
    } catch (err: any) {
      if (this.isUniqueCodeConflict(err)) {
        throw new BadRequestException(
          `Plan code "${updateData.code || ''}" is already in use by another plan.`,
        );
      }
      throw err;
    }

    if (
      dto.showOnCustomerApp !== undefined ||
      dto.showOnWebsite !== undefined ||
      dto.isDefaultCustomerApp !== undefined ||
      dto.isDefaultWebsite !== undefined ||
      dto.isActive !== undefined
    ) {
      const vis = await this.updatePlanVisibility(planId, {
        showOnCustomerApp: dto.showOnCustomerApp,
        showOnWebsite: dto.showOnWebsite,
        isDefaultCustomerApp: dto.isDefaultCustomerApp,
        isDefaultWebsite: dto.isDefaultWebsite,
        isActive: dto.isActive,
      });
      plan = { ...plan, ...vis };
    }

    return {
      id: plan.id,
      name: plan.name,
      code: plan.code,
      planType: Boolean(plan.isDefaultCustomerApp || plan.isDefaultWebsite) ? 'DEFAULT' : 'CUSTOMIZED',
      description: plan.description,
      monthlyPrice: Number(plan.monthlyPrice),
      quarterlyPrice: plan.quarterlyPrice != null ? Number(plan.quarterlyPrice) : null,
      halfYearlyPrice: plan.halfYearlyPrice != null ? Number(plan.halfYearlyPrice) : null,
      yearlyPrice: Number(plan.yearlyPrice),
      userLimit: plan.userLimit ?? null,
      leadLimit: plan.leadLimit ?? null,
      storageLimitBytes: plan.storageLimit != null ? Number(plan.storageLimit) : null,
      features: plan.features,
      isActive: plan.isActive,
      showOnCustomerApp: plan.showOnCustomerApp,
      showOnWebsite: plan.showOnWebsite,
      isDefaultCustomerApp: plan.isDefaultCustomerApp,
      isDefaultWebsite: plan.isDefaultWebsite,
    };
  }

  async updatePlanVisibility(
    id: number | string,
    dto: {
      showOnCustomerApp?: boolean;
      showOnWebsite?: boolean;
      isDefaultCustomerApp?: boolean;
      isDefaultWebsite?: boolean;
      isActive?: boolean;
    },
  ) {
    const planId = Number(id);
    if (!planId || isNaN(planId)) throw new BadRequestException('Valid Plan ID is required');
    const existing = await this.prisma.plan.findUnique({ where: { id: planId } });
    if (!existing || existing.deletedAt) throw new NotFoundException(`Plan #${planId} not found`);

    const nextActive = dto.isActive !== undefined ? Boolean(dto.isActive) : existing.isActive;
    const nextApp =
      dto.showOnCustomerApp !== undefined ? Boolean(dto.showOnCustomerApp) : existing.showOnCustomerApp;
    const nextWeb =
      dto.showOnWebsite !== undefined ? Boolean(dto.showOnWebsite) : existing.showOnWebsite;

    let nextDefApp =
      dto.isDefaultCustomerApp !== undefined
        ? Boolean(dto.isDefaultCustomerApp)
        : existing.isDefaultCustomerApp;
    let nextDefWeb =
      dto.isDefaultWebsite !== undefined ? Boolean(dto.isDefaultWebsite) : existing.isDefaultWebsite;

    if (dto.isDefaultCustomerApp === true && (!nextActive || !nextApp)) {
      throw new BadRequestException(
        'Default Customer App plan must be active and visible on Customer App.',
      );
    }
    if (dto.isDefaultWebsite === true && (!nextActive || !nextWeb)) {
      throw new BadRequestException(
        'Default Website plan must be active and visible on Website.',
      );
    }
    if (!nextActive || !nextApp) nextDefApp = false;
    if (!nextActive || !nextWeb) nextDefWeb = false;

    const updated = await this.prisma.plan.update({
      where: { id: planId },
      data: {
        isActive: nextActive,
        showOnCustomerApp: nextApp,
        showOnWebsite: nextWeb,
        isDefaultCustomerApp: nextDefApp,
        isDefaultWebsite: nextDefWeb,
      },
    });

    return {
      id: updated.id,
      name: updated.name,
      isActive: updated.isActive,
      showOnCustomerApp: updated.showOnCustomerApp,
      showOnWebsite: updated.showOnWebsite,
      isDefaultCustomerApp: updated.isDefaultCustomerApp,
      isDefaultWebsite: updated.isDefaultWebsite,
    };
  }

  async setDefaultPlan(id: number | string, platform: 'customer_app' | 'website') {
    if (platform !== 'customer_app' && platform !== 'website') {
      throw new BadRequestException('platform must be "customer_app" or "website".');
    }
    return this.updatePlanVisibility(
      id,
      platform === 'customer_app' ? { isDefaultCustomerApp: true } : { isDefaultWebsite: true },
    );
  }

  async updatePlanStatus(id: number | string, isActive: boolean) {
    return this.updatePlanVisibility(id, { isActive });
  }

  async getPlanFeatures(id: number | string) {
    const plan = await this.getPlanById(id);
    return Array.isArray(plan.features) ? plan.features : [];
  }

  async addPlanFeature(id: number | string, feature: string) {
    const plan = await this.prisma.plan.findUnique({ where: { id: Number(id) } });
    if (!plan) throw new NotFoundException(`Plan with ID ${id} not found`);
    const features = Array.isArray(plan.features) ? [...(plan.features as string[]), feature] : [feature];
    const updated = await this.prisma.plan.update({
      where: { id: Number(id) },
      data: { features },
    });
    return updated.features;
  }

  async updatePlanFeature(id: number | string, featureIndex: number, newFeature: string) {
    const plan = await this.prisma.plan.findUnique({ where: { id: Number(id) } });
    if (!plan) throw new NotFoundException(`Plan with ID ${id} not found`);
    const features = Array.isArray(plan.features) ? [...(plan.features as string[])] : [];
    if (featureIndex >= 0 && featureIndex < features.length) {
      features[featureIndex] = newFeature;
    }
    const updated = await this.prisma.plan.update({
      where: { id: Number(id) },
      data: { features },
    });
    return updated.features;
  }

  async deletePlanFeature(id: number | string, featureIndex: number) {
    const plan = await this.prisma.plan.findUnique({ where: { id: Number(id) } });
    if (!plan) throw new NotFoundException(`Plan with ID ${id} not found`);
    const features = Array.isArray(plan.features) ? [...(plan.features as string[])] : [];
    if (featureIndex >= 0 && featureIndex < features.length) {
      features.splice(featureIndex, 1);
    }
    const updated = await this.prisma.plan.update({
      where: { id: Number(id) },
      data: { features },
    });
    return updated.features;
  }

  async deletePlan(id: number | string) {
    const planId = Number(id);
    if (!planId || isNaN(planId)) {
      throw new BadRequestException('Valid Plan ID is required');
    }

    const existing = await this.prisma.plan.findFirst({
      where: { id: planId, deletedAt: null },
    });
    if (!existing) {
      throw new NotFoundException(`Plan with ID ${planId} not found or already deleted`);
    }

    const now = new Date();
    const activeSubscriptions = await this.prisma.customerSubscription.count({
      where: {
        planId,
        deletedAt: null,
        status: { in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIAL] },
        startDate: { lte: now },
        endDate: { gte: now },
        customer: { deletedAt: null, isDeleted: false, isActive: true },
      },
    });
    if (activeSubscriptions > 0) {
      throw new BadRequestException(
        'This plan has active subscribers. Reassign or expire their subscriptions before deleting it.',
      );
    }

    // Soft-delete / deactivate plan and cancel any upcoming or unpaid pending assignments
    // while preserving completed subscriptions and historical payment/invoice records.
    const { plan, cancelledUpcomingCount } = await this.prisma.$transaction(async (tx) => {
      const updatedPlan = await tx.plan.update({
        where: { id: planId },
        data: {
          isActive: false,
          deletedAt: now,
        },
      });

      const cancelled = await tx.customerSubscription.updateMany({
        where: {
          planId,
          deletedAt: null,
          OR: [
            { startDate: { gt: now } },
            { status: SubscriptionStatus.PENDING },
          ],
        },
        data: {
          status: SubscriptionStatus.CANCELED,
          deletedAt: now,
        },
      });

      return { plan: updatedPlan, cancelledUpcomingCount: cancelled.count };
    });

    this.logger.log(
      `[PLAN_DELETE_DEBUG]\nplanId: ${planId}\ndeleteResponse: SUCCESS\ncancelledUpcomingCount: ${cancelledUpcomingCount}\ndatabaseStatusAfterDelete: isActive=${plan.isActive}, deletedAt=${plan.deletedAt}`,
    );

    return {
      id: plan.id,
      name: plan.name,
      code: plan.code,
      isActive: plan.isActive,
      deletedAt: plan.deletedAt,
      cancelledUpcomingCount,
      message: `Plan "${plan.name}" (${planId}) deactivated successfully`,
    };
  }

  /**
   * Get all subscriptions for Admin/Super Admin with search, pagination, and derived expiry status
   */
  async getAllSubscriptions(query: {
    search?: string;
    status?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const skip = (page - 1) * limit;

    const where: any = { deletedAt: null, customer: { deletedAt: null, isDeleted: false, isActive: true } };

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { customer: { name: { contains: s, mode: 'insensitive' } } },
        { customer: { email: { contains: s, mode: 'insensitive' } } },
        { plan: { name: { contains: s, mode: 'insensitive' } } },
      ];
    }

    const now = new Date();
    const tenDaysFromNow = new Date(now.getTime() + 10 * 24 * 60 * 60 * 1000);
    const fiveDaysFromNow = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000);

    const [items, total, totalActive, expiredCount, expiring10Count, expiring5Count] = await Promise.all([
      this.prisma.customerSubscription.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { select: { id: true, name: true, email: true, phone: true, assignedEmployee: true } },
          plan: { select: { id: true, name: true, code: true, monthlyPrice: true } },
        },
      }),
      this.prisma.customerSubscription.count({ where }),
      this.prisma.customerSubscription.count({
        where: { deletedAt: null, status: SubscriptionStatus.ACTIVE, endDate: { gte: now }, customer: { deletedAt: null, isDeleted: false, isActive: true } },
      }),
      this.prisma.customerSubscription.count({
        where: { deletedAt: null, OR: [{ status: SubscriptionStatus.EXPIRED }, { endDate: { lt: now } }], customer: { deletedAt: null, isDeleted: false, isActive: true } },
      }),
      this.prisma.customerSubscription.count({
        where: { deletedAt: null, status: SubscriptionStatus.ACTIVE, endDate: { gte: fiveDaysFromNow, lte: tenDaysFromNow }, customer: { deletedAt: null, isDeleted: false, isActive: true } },
      }),
      this.prisma.customerSubscription.count({
        where: { deletedAt: null, status: SubscriptionStatus.ACTIVE, endDate: { gte: now, lte: fiveDaysFromNow }, customer: { deletedAt: null, isDeleted: false, isActive: true } },
      }),
    ]);

    const formatted = items.map((s) => {
      const daysRemaining = calculateDaysRemaining(s.endDate);
      const derivedStatus = deriveSubscriptionStatus(s.status, s.endDate);

      return {
        id: s.id,
        customerId: s.customerId,
        customerName: s.customer?.name || 'N/A',
        customerEmail: s.customer?.email || 'N/A',
        assignedEmployee: s.customer?.assignedEmployee || 'Unassigned',
        planId: s.planId,
        planName: s.plan?.name || (s.planId ? `Plan #${s.planId}` : 'Not Purchased'),
        startDate: s.startDate,
        purchaseDate: s.purchaseDate ?? s.startDate,
        expiryDate: s.endDate,
        endDate: s.endDate,
        duration: s.duration || 1,
        durationUnit: s.durationUnit || 'MONTH',
        billingCycle: s.billingCycle,
        daysRemaining,
        status: derivedStatus,
        rawStatus: s.status,
        price: s.customPrice !== null ? Number(s.customPrice) : Number(s.plan?.monthlyPrice || 0),
        isExpired: derivedStatus === 'EXPIRED',
        createdAt: s.createdAt,
      };
    });

    let filtered = formatted;
    if (query.status && query.status !== 'ALL') {
      filtered = formatted.filter((s) => s.status === query.status || s.rawStatus === query.status);
    }

    const totalPages = Math.ceil(total / limit) || 1;

    return {
      data: filtered,
      items: filtered,
      counts: {
        total,
        totalActive,
        expired: expiredCount,
        expiring10: expiring10Count,
        expiring5: expiring5Count,
      },
      pagination: {
        page,
        pageSize: limit,
        limit,
        total,
        totalPages,
      },
      meta: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  /**
   * Get subscriptions expiring in <= days (e.g. 10 days, 5 days, 1 day, 0 days)
   */
  async getExpiringSubscriptions(days = 10) {
    const numDays = Math.max(0, Number(days) || 10);
    const now = new Date();
    const targetThreshold = new Date(now.getTime() + (numDays + 1) * 24 * 60 * 60 * 1000);

    const subscriptions = await this.prisma.customerSubscription.findMany({
      where: {
        deletedAt: null,
        status: { in: ['ACTIVE', 'TRIAL'] },
        customer: { deletedAt: null, isDeleted: false, isActive: true },
        endDate: {
          gte: new Date(now.getFullYear(), now.getMonth(), now.getDate()),
          lte: targetThreshold,
        },
      },
      include: {
        customer: { select: { id: true, name: true, email: true, phone: true, assignedEmployee: true } },
        plan: { select: { id: true, name: true, code: true, monthlyPrice: true } },
      },
      orderBy: { endDate: 'asc' },
    });

    return subscriptions.map((s) => {
      const daysRemaining = calculateDaysRemaining(s.endDate);
      const derivedStatus = deriveSubscriptionStatus(s.status, s.endDate);

      return {
        id: s.id,
        customerId: s.customerId,
        customerName: s.customer?.name || 'N/A',
        customerEmail: s.customer?.email || 'N/A',
        assignedEmployee: s.customer?.assignedEmployee || 'Unassigned',
        planId: s.planId,
        planName: s.plan?.name || (s.planId ? `Plan #${s.planId}` : 'Not Purchased'),
        startDate: s.startDate,
        expiryDate: s.endDate,
        daysRemaining,
        status: derivedStatus,
        price: s.customPrice !== null ? Number(s.customPrice) : Number(s.plan?.monthlyPrice || 0),
      };
    });
  }

  /**
   * Get expired subscriptions
   */
  async getExpiredSubscriptions() {
    const now = new Date();
    const subscriptions = await this.prisma.customerSubscription.findMany({
      where: {
        deletedAt: null,
        OR: [
          { status: 'EXPIRED' },
          { endDate: { lt: now } },
        ],
        customer: { deletedAt: null, isDeleted: false, isActive: true },
      },
      include: {
        customer: { select: { id: true, name: true, email: true, phone: true, assignedEmployee: true } },
        plan: { select: { id: true, name: true, code: true, monthlyPrice: true } },
      },
      orderBy: { endDate: 'desc' },
    });

    return subscriptions.map((s) => {
      const daysRemaining = calculateDaysRemaining(s.endDate);
      return {
        id: s.id,
        customerId: s.customerId,
        customerName: s.customer?.name || 'N/A',
        customerEmail: s.customer?.email || 'N/A',
        assignedEmployee: s.customer?.assignedEmployee || 'Unassigned',
        planId: s.planId,
        planName: s.plan?.name || (s.planId ? `Plan #${s.planId}` : 'Not Purchased'),
        startDate: s.startDate,
        expiryDate: s.endDate,
        daysRemaining,
        status: 'EXPIRED',
        price: s.customPrice !== null ? Number(s.customPrice) : Number(s.plan?.monthlyPrice || 0),
      };
    });
  }

  /**
   * Daily expiry runner: checks days remaining, dispatches multi-stage notifications with idempotency, and updates statuses.
   */
  async runDailyExpiryCheck() {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

    this.logger.log('Starting daily plan expiry and reminder scan...');

    const activeSubscriptions = await this.prisma.customerSubscription.findMany({
      where: {
        deletedAt: null,
        status: { in: ['ACTIVE', 'TRIAL'] },
        customer: { deletedAt: null, isDeleted: false, isActive: true },
      },
      include: {
        customer: {
          include: {
            users: { where: { deletedAt: null }, take: 5 },
          },
        },
        plan: true,
      },
    });

    let remindersDispatched = 0;
    let expiredUpdated = 0;

    for (const sub of activeSubscriptions) {
      const daysRemaining = calculateDaysRemaining(sub.endDate, now);
      const payload = getExpiryNotificationPayload(sub.plan?.name || 'Your Plan', daysRemaining, sub.endDate);

      if (payload) {
        // Idempotency: verify this specific reminder hasn't already been sent today
        const existingNotification = await this.prisma.notification.findFirst({
          where: {
            customerId: sub.customerId,
            type: payload.type,
            createdAt: {
              gte: todayStart,
              lte: todayEnd,
            },
          },
        });

        if (!existingNotification) {
          // Dispatch notification to customer users
          const targetUsers = sub.customer?.users || [];
          for (const user of targetUsers) {
            await this.prisma.notification.create({
              data: {
                customerId: sub.customerId,
                userId: user.id,
                title: payload.title,
                message: payload.message,
                type: payload.type,
                data: {
                  subscriptionId: sub.id,
                  planId: sub.planId,
                  daysRemaining,
                  expiryDate: sub.endDate,
                },
              },
            });
            remindersDispatched++;
          }
        }
      }

      // Mark expired subscriptions
      if (daysRemaining < 0 && sub.status !== 'EXPIRED') {
        await this.prisma.$transaction(async (tx) => {
          await tx.customerSubscription.update({
            where: { id: sub.id },
            data: { status: 'EXPIRED' },
          });
          // Expired plan: its not-yet-started schedules are cancelled (no rollover).
          // Started / completed work is kept as history.
          await cancelUnstartedWorkForSubscriptions(tx, [sub.id]);
        });
        expiredUpdated++;
      }
    }

    this.logger.log(`Daily scan completed: ${remindersDispatched} reminders dispatched, ${expiredUpdated} subscriptions expired.`);

    return {
      success: true,
      checkedCount: activeSubscriptions.length,
      remindersDispatched,
      expiredUpdated,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Admin: Get all subscription details for a specific customer
   */
  async getAdminCustomerSubscriptions(customerId: number | string) {
    const numCustomerId = Number(customerId);
    if (!numCustomerId || isNaN(numCustomerId)) {
      throw new BadRequestException('Invalid customerId');
    }

    const customer = await this.prisma.customer.findUnique({
      where: { id: numCustomerId },
      include: {
        _count: { select: { users: true, leads: true, works: true } },
      },
    });

    if (!customer) {
      throw new NotFoundException(`Customer #${customerId} not found`);
    }

    // Fetch all non-deleted subscriptions for this customer
    const subscriptions = await this.prisma.customerSubscription.findMany({
      where: { customerId: numCustomerId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      include: {
        plan: true,
        payments: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
        },
        customPlanOrders: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        _count: {
          select: { works: true },
        },
      },
    });

    const now = new Date();

    // Map each subscription to formatted object with exact quota snapshot and payment data
    const formattedList = subscriptions.map((sub) => {
      const isExpired = sub.status === SubscriptionStatus.EXPIRED || (sub.endDate ? now > new Date(sub.endDate) : false);
      const isCanceled = sub.status === SubscriptionStatus.CANCELED;
      const isPastDue = sub.status === SubscriptionStatus.PAST_DUE;
      const isTrial = sub.status === SubscriptionStatus.TRIAL;

      let displayStatus = 'ACTIVE';
      if (isCanceled) {
        displayStatus = 'DEACTIVATED';
      } else if (isExpired) {
        displayStatus = 'EXPIRED';
      } else if (isPastDue) {
        displayStatus = 'PAST_DUE';
      } else if (isTrial) {
        displayStatus = isExpired ? 'EXPIRED' : 'TRIAL';
      } else if (sub.status === SubscriptionStatus.ACTIVE) {
        displayStatus = isExpired ? 'EXPIRED' : 'ACTIVE';
      }

      const customOrder = sub.customPlanOrders?.[0];
      const isCustomPlan = Boolean(customOrder) || isCustomBuilderSubscription(sub);

      const planType = isCustomPlan ? 'CUSTOM' : 'STANDARD';
      const planName = sub.plan?.name || (isCustomPlan ? 'Custom Plan' : (sub.planId ? `Plan #${sub.planId}` : 'Not Purchased'));

      const planMonthlyPrice = sub.plan ? Number(sub.plan.monthlyPrice) : 0;
      const planYearlyPrice = sub.plan ? Number(sub.plan.yearlyPrice) : 0;
      const basePrice = sub.customPrice !== null && sub.customPrice !== undefined
        ? Number(sub.customPrice)
        : (customOrder?.totalAmount !== undefined
            ? Number(customOrder.totalAmount)
            : (sub.plan ? resolvePlanPriceForCycle(sub.plan, sub.billingCycle, { allowFallback: true }) : 0));

      const gst = Math.round(basePrice * 0.18);
      const totalAmount = basePrice + gst;

      const latestPayment = sub.payments?.[0];
      const paymentStatus = latestPayment?.status || (sub.status === SubscriptionStatus.ACTIVE ? 'PAID' : 'PENDING');
      const paymentMethod = latestPayment?.paymentMethod || 'RAZORPAY';
      const paymentId = latestPayment?.paymentId || latestPayment?.transactionId || (latestPayment ? `TXN-${latestPayment.id}` : null);
      const orderId = latestPayment?.orderId || latestPayment?.orderNumber || (customOrder?.orderNumber || null);

      const userLimit = sub.customUserLimit ?? sub.plan?.userLimit ?? null;
      const leadLimit = sub.customLeadLimit ?? sub.plan?.leadLimit ?? null;
      const storageLimit =
        sub.customStorageLimit != null
          ? Number(sub.customStorageLimit)
          : sub.plan?.storageLimit != null
            ? Number(sub.plan.storageLimit)
            : null;

      // Quotas / Deliverables calculation
      let deliverablesQuota: Array<{ name: string; total: number; used: number; remaining: number }> = [];

      if (customOrder && customOrder.selectedFeatures && typeof customOrder.selectedFeatures === 'object') {
        const feats = customOrder.selectedFeatures as any[];
        if (Array.isArray(feats)) {
          deliverablesQuota = feats.map((f: any) => ({
            name: f.name || f.optionName || f.optionId || 'Deliverable',
            total: Number(f.quantity || f.qty || 1),
            used: 0,
            remaining: Number(f.quantity || f.qty || 1),
          }));
        }
      }

      if (deliverablesQuota.length === 0 && sub.plan?.features) {
        const feats = sub.plan.features as any;
        if (Array.isArray(feats)) {
          deliverablesQuota = feats.map((f: any) => ({
            name: String(f),
            total: 1,
            used: 0,
            remaining: 1,
          }));
        } else if (typeof feats === 'object' && feats !== null) {
          deliverablesQuota = Object.entries(feats).map(([k, v]: [string, any]) => ({
            name: v?.name || k,
            total: Number(v?.quantity || v || 1),
            used: 0,
            remaining: Number(v?.quantity || v || 1),
          }));
        }
      }

      return {
        id: sub.id,
        subscriptionId: `SUB-${String(sub.id).padStart(4, '0')}`,
        customerId: sub.customerId,
        planId: sub.planId,
        planName,
        planCode: sub.plan?.code || 'CUSTOM',
        planType,
        billingCycle: sub.billingCycle || SubscriptionBillingCycle.MONTHLY,
        startDate: sub.startDate,
        expiryDate: sub.endDate,
        endDate: sub.endDate,
        baseAmount: basePrice,
        gst,
        totalAmount,
        paymentStatus,
        paymentMethod,
        paymentId,
        orderId,
        paymentDate: latestPayment?.createdAt || sub.createdAt,
        subscriptionStatus: displayStatus,
        rawStatus: sub.status,
        isActive: displayStatus === 'ACTIVE',
        isCurrent: false,
        includedUsers: userLimit != null ? `${customer._count.users || 1} / ${userLimit} Users` : `${customer._count.users || 1} Users`,
        userLimit,
        leadLimit,
        storageLimit,
        quotas: deliverablesQuota,
        createdAt: sub.createdAt,
        updatedAt: sub.updatedAt,
      };
    });

    // Determine current subscription:
    // Prefer the first one that is ACTIVE, otherwise latest created
    let currentSub = formattedList.find((s) => s.subscriptionStatus === 'ACTIVE');
    if (!currentSub && formattedList.length > 0) {
      currentSub = formattedList[0];
    }

    if (currentSub) {
      currentSub.isCurrent = true;
    }

    const previousSubscriptions = formattedList.filter((s) => s.id !== currentSub?.id);

    return {
      success: true,
      currentSubscription: currentSub || null,
      subscriptionHistory: formattedList,
      previousSubscriptions,
      totalCount: formattedList.length,
    };
  }

  /**
   * Admin: Create and Activate a subscription manually for a customer
   */
  async createOrActivateCustomerSubscription(
    customerId: number | string,
    dto: {
      planId: number | string;
      billingCycle?: SubscriptionBillingCycle | string;
      startDate?: string;
      endDate?: string;
      customPrice?: number;
      customUserLimit?: number;
      customLeadLimit?: number;
      customStorageLimit?: number | bigint;
      customFeatures?: any;
      notes?: string;
    },
    adminUserId?: number,
  ) {
    const numCustomerId = Number(customerId);
    const customer = await this.prisma.customer.findUnique({
      where: { id: numCustomerId },
    });
    if (!customer) {
      throw new NotFoundException(`Customer #${customerId} not found`);
    }
    if (customer.deletedAt || !customer.isActive) {
      throw new BadRequestException('Cannot create or activate a subscription for an archived or inactive customer.');
    }

    const numPlanId = Number(dto.planId);
    const plan = await this.prisma.plan.findUnique({
      where: { id: numPlanId },
    });
    if (!plan) {
      throw new NotFoundException(`Plan #${dto.planId} not found`);
    }

    const cycle = normalizeBillingCycle(dto.billingCycle);
    const durationMonths = billingCycleDurationMonths(cycle);
    const startDate = dto.startDate ? new Date(dto.startDate) : calculateSubscriptionStartDate(new Date());
    const endDate = dto.endDate
      ? new Date(dto.endDate)
      : calculatePlanExpiry(startDate, durationMonths);

    const basePrice =
      dto.customPrice !== undefined && dto.customPrice !== null
        ? Number(dto.customPrice)
        : resolvePlanPriceForCycle(plan, cycle);

    const gst = Math.round(basePrice * 0.18);
    const totalAmount = basePrice + gst;

    const newSub = await this.prisma.$transaction(async (tx) => {
      // 1. Deactivate any existing active subscriptions for this customer
      await tx.customerSubscription.updateMany({
        where: {
          customerId: numCustomerId,
          status: SubscriptionStatus.ACTIVE,
        },
        data: {
          status: SubscriptionStatus.EXPIRED,
        },
      });

      // 2. Create the new active subscription
      const sub = await tx.customerSubscription.create({
        data: {
          customerId: numCustomerId,
          planId: plan.id,
          billingCycle: cycle,
          status: SubscriptionStatus.ACTIVE,
          startDate,
          endDate,
          duration: durationMonths,
          customPrice: dto.customPrice !== undefined ? dto.customPrice : null,
          customUserLimit: dto.customUserLimit || null,
          customLeadLimit: dto.customLeadLimit || null,
          customStorageLimit: dto.customStorageLimit ? BigInt(dto.customStorageLimit) : null,
          customFeatures: dto.customFeatures || null,
        },
        include: { plan: true },
      });

      // 3. Record payment history as PAID / SUCCESS
      await tx.paymentHistory.create({
        data: {
          customerId: numCustomerId,
          subscriptionId: sub.id,
          planId: plan.id,
          planName: plan.name,
          billingCycle: cycle,
          amount: totalAmount,
          taxAmount: gst,
          totalAmount,
          currency: 'INR',
          status: 'SUCCESS',
          paymentMethod: PaymentMethod.BANK_TRANSFER,
          transactionId: `ADMIN-MANUAL-${Date.now()}`,
          orderId: `ORD-${Date.now()}`,
          orderNumber: `#QB-MANUAL-${Date.now().toString(36).toUpperCase()}`,
        },
      });

      // 4. Update customer active status
      await tx.customer.update({
        where: { id: numCustomerId },
        data: {
          isActive: true,
        },
      });

      return sub;
    });

    // 5. Generate Monthly Schedules and Work deliverables for the subscription period
    try {
      if (this.scheduleService) {
        await this.scheduleService.generateSchedulesForSubscription(newSub.id, { force: true });
      }
      if (this.workService) {
        await this.workService.generatePlanSchedules(numCustomerId, newSub.id);
      }
    } catch (err: any) {
      this.logger.warn(`[SCHEDULE_GEN_WARN] Failed auto-generating schedule: ${err?.message}`);
    }

    // 6. Write audit log
    try {
      await this.prisma.auditLog.create({
        data: {
          action: 'MANUAL_ACTIVATE_SUBSCRIPTION',
          module: 'SUBSCRIPTIONS',
          userId: adminUserId,
          customerId: numCustomerId,
          details: {
            subscriptionId: newSub.id,
            planName: plan.name,
            billingCycle: cycle,
            totalAmount,
            startDate: startDate.toISOString(),
            endDate: endDate.toISOString(),
            mode: 'ADMIN_MANUAL',
          },
        },
      });
    } catch (_) {}

    // Send plan-activated in-app notification to the customer.
    // Wrapped in try/catch — notification failure must never break activation.
    try {
      if (this.notificationService) {
        await this.notificationService.sendPushNotification({
          customerId: numCustomerId,
          title: '🎉 Plan Activated Successfully!',
          body: `Your ${plan.name} plan has been activated successfully. Thank you for choosing QB Suite!`,
          type: 'PLAN_ACTIVATED',
          data: {
            type: 'PLAN_ACTIVATED',
            subscriptionId: String(newSub.id),
            planId: String(plan.id),
            planName: plan.name,
          },
        });
        this.logger.log(
          `[NOTIFICATION] Plan-activated notification dispatched for customerId=${numCustomerId}, planName=${plan.name}`,
        );
      }
    } catch (notifErr: any) {
      this.logger.warn(
        `[NOTIFICATION] Plan-activated notification failed (non-fatal): ${notifErr?.message}`,
      );
    }

    return this.getAdminCustomerSubscriptions(numCustomerId);
  }

  /**
   * Post-commit side effects for a plan sold through POS: schedules/work generation and the
   * customer's plan-activated notification. Safe to call repeatedly; never throws to the caller.
   */
  /**
   * Admin edits that leave a subscription ACTIVE must still produce its calendar.
   * Idempotent and policy-aware (see WorkService.ensureCalendarForSubscription);
   * failures are recorded on the subscription instead of being lost.
   */
  async ensureCalendarAfterAdminChange(subscriptionId: number) {
    if (!this.workService) return null;
    const sub = await this.prisma.customerSubscription.findUnique({ where: { id: subscriptionId } });
    if (!sub || sub.status !== 'ACTIVE') return null;
    return this.workService.ensureCalendarForSubscription(sub.customerId, sub);
  }

  async finalizePosPlanPurchase(subscriptionId: number, activated: boolean, calendarDue: boolean = activated) {
    const sub = await this.prisma.customerSubscription.findUnique({ where: { id: Number(subscriptionId) }, include: { plan: true } });
    if (!sub) return;
    // Calendar generation follows the partial-payment calendar policy, independent of activation.
    if (calendarDue && sub.status === 'ACTIVE') {
      if (this.scheduleService) {
        try {
          await this.scheduleService.generateSchedulesForSubscription(sub.id, { force: true });
        } catch (err: any) {
          this.logger.error(
            `[POS_PLAN_MONTHLY_SCHEDULE_ERROR] customerId=${sub.customerId} subscriptionId=${sub.id}: ${err?.message}`,
            err?.stack,
          );
        }
      }
      if (this.workService) {
        try {
          const workRes: any = await this.workService.generatePlanSchedules(sub.customerId, sub.id);
          if (workRes && workRes.success === false) {
            this.logger.warn(
              `[POS_PLAN_WORK_SCHEDULE_SKIPPED] customerId=${sub.customerId} subscriptionId=${sub.id} reason=${workRes.message}`,
            );
          }
        } catch (err: any) {
          this.logger.error(
            `[POS_PLAN_WORK_SCHEDULE_ERROR] customerId=${sub.customerId} subscriptionId=${sub.id}: ${err?.message}`,
            err?.stack,
          );
          await this.prisma.customerSubscription
            .updateMany({
              where: { id: sub.id, calendarGenerationStatus: { notIn: ['CANCELLED', 'NO_DELIVERABLES', 'DISABLED'] } },
              data: { calendarGenerationStatus: 'FAILED' },
            })
            .catch(() => null);
        }
      }
    }
    if (!activated && calendarDue) return; // calendar start only: no misleading "pending payment" notice
    try {
      await this.notificationService?.sendPushNotification({
        customerId: sub.customerId,
        title: activated ? '🎉 Plan Activated Successfully!' : 'Plan purchase recorded',
        body: activated
          ? `Your ${sub.plan?.name} plan has been activated successfully. Thank you for choosing QB Suite!`
          : `Your ${sub.plan?.name} plan will activate once the payment is complete.`,
        type: activated ? 'PLAN_ACTIVATED' : 'PLAN_PAYMENT_PENDING',
        data: { type: activated ? 'PLAN_ACTIVATED' : 'PLAN_PAYMENT_PENDING', subscriptionId: String(sub.id), planId: String(sub.planId), planName: sub.plan?.name || '' },
      });
    } catch (err: any) {
      this.logger.warn(`[POS_PLAN_NOTIFY_WARN] ${err?.message}`);
    }
  }

  /**
   * Admin: Change customer's subscription plan
   */
  async changeCustomerPlan(
    subscriptionId: number | string,
    dto: {
      newPlanId: number | string;
      billingCycle?: SubscriptionBillingCycle | string;
      startDate?: string;
      customPrice?: number;
      notes?: string;
    },
    adminUserId?: number,
  ) {
    const numSubId = Number(subscriptionId);
    const oldSub = await this.prisma.customerSubscription.findUnique({
      where: { id: numSubId },
      include: { plan: true, customer: { select: { id: true, isActive: true, deletedAt: true } } },
    });

    if (!oldSub) {
      throw new NotFoundException(`Subscription #${subscriptionId} not found`);
    }
    if (oldSub.deletedAt || oldSub.customer?.deletedAt || !oldSub.customer?.isActive) {
      throw new BadRequestException('Cannot change the plan for an archived or inactive customer subscription.');
    }

    const numNewPlanId = Number(dto.newPlanId);
    const newPlan = await this.prisma.plan.findUnique({
      where: { id: numNewPlanId },
    });

    if (!newPlan) {
      throw new NotFoundException(`New Plan #${dto.newPlanId} not found`);
    }

    const cycle = dto.billingCycle
      ? normalizeBillingCycle(dto.billingCycle)
      : oldSub.billingCycle || SubscriptionBillingCycle.MONTHLY;

    const durationMonths = billingCycleDurationMonths(cycle);
    const startDate = dto.startDate ? new Date(dto.startDate) : calculateSubscriptionStartDate(new Date());
    const endDate = calculatePlanExpiry(startDate, durationMonths);

    const basePrice =
      dto.customPrice !== undefined && dto.customPrice !== null
        ? Number(dto.customPrice)
        : resolvePlanPriceForCycle(newPlan, cycle);

    const gst = Math.round(basePrice * 0.18);
    const totalAmount = basePrice + gst;

    const newSub = await this.prisma.$transaction(async (tx) => {
      // 1. Mark current and older subscriptions as EXPIRED
      await tx.customerSubscription.updateMany({
        where: {
          customerId: oldSub.customerId,
          status: SubscriptionStatus.ACTIVE,
        },
        data: {
          status: SubscriptionStatus.EXPIRED,
        },
      });

      // 2. Create the new subscription
      const sub = await tx.customerSubscription.create({
        data: {
          customerId: oldSub.customerId,
          planId: newPlan.id,
          billingCycle: cycle,
          status: SubscriptionStatus.ACTIVE,
          startDate,
          endDate,
          duration: durationMonths,
          customPrice: dto.customPrice !== undefined ? dto.customPrice : null,
        },
        include: { plan: true },
      });

      // 3. Record payment history
      await tx.paymentHistory.create({
        data: {
          customerId: oldSub.customerId,
          subscriptionId: sub.id,
          planId: newPlan.id,
          planName: newPlan.name,
          billingCycle: cycle,
          amount: totalAmount,
          taxAmount: gst,
          totalAmount,
          currency: 'INR',
          status: 'SUCCESS',
          paymentMethod: PaymentMethod.BANK_TRANSFER,
          transactionId: `PLAN-CHANGE-${Date.now()}`,
          orderId: `ORD-${Date.now()}`,
          orderNumber: `#QB-CHG-${Date.now().toString(36).toUpperCase()}`,
        },
      });

      // 4. Update customer active status
      await tx.customer.update({
        where: { id: oldSub.customerId },
        data: {
          isActive: true,
        },
      });

      return sub;
    });

    // 5. Generate schedules for new plan
    try {
      if (this.scheduleService) {
        await this.scheduleService.generateSchedulesForSubscription(newSub.id, { force: true });
      }
      if (this.workService) {
        await this.workService.generatePlanSchedules(oldSub.customerId, newSub.id);
      }
    } catch (err: any) {
      this.logger.warn(`[SCHEDULE_GEN_WARN] Failed generating schedule on plan change: ${err?.message}`);
    }

    // 6. Write audit log
    try {
      await this.prisma.auditLog.create({
        data: {
          action: 'CHANGE_PLAN',
          module: 'SUBSCRIPTIONS',
          userId: adminUserId,
          customerId: oldSub.customerId,
          details: {
            oldSubscriptionId: oldSub.id,
            oldPlanName: oldSub.plan?.name,
            newSubscriptionId: newSub.id,
            newPlanName: newPlan.name,
            billingCycle: cycle,
            totalAmount,
            startDate: startDate.toISOString(),
            endDate: endDate.toISOString(),
          },
        },
      });
    } catch (_) {}

    return this.getAdminCustomerSubscriptions(oldSub.customerId);
  }

  /**
   * Admin: Renew a customer subscription
   */
  async renewCustomerSubscription(
    subscriptionId: number | string,
    dto: {
      billingCycle?: SubscriptionBillingCycle | string;
      customPrice?: number;
      notes?: string;
    },
    adminUserId?: number,
  ) {
    const numSubId = Number(subscriptionId);
    const sub = await this.prisma.customerSubscription.findUnique({
      where: { id: numSubId },
      include: { plan: true, customer: { select: { id: true, isActive: true, deletedAt: true } } },
    });

    if (!sub) {
      throw new NotFoundException(`Subscription #${subscriptionId} not found`);
    }
    if (sub.deletedAt || sub.customer?.deletedAt || !sub.customer?.isActive) {
      throw new BadRequestException('Cannot renew an archived or inactive customer subscription.');
    }

    const cycle = dto.billingCycle
      ? normalizeBillingCycle(dto.billingCycle)
      : sub.billingCycle || SubscriptionBillingCycle.MONTHLY;

    const durationMonths = billingCycleDurationMonths(cycle);
    const now = new Date();

    // If currently expired, start from today. If currently active, extend from existing endDate.
    const isCurrentlyExpired = now > new Date(sub.endDate);
    const newStartDate = isCurrentlyExpired ? now : sub.startDate;
    const newEndDate = isCurrentlyExpired
      ? calculatePlanExpiry(now, durationMonths)
      : calculatePlanExpiry(new Date(sub.endDate), durationMonths);

    const basePrice =
      dto.customPrice !== undefined && dto.customPrice !== null
        ? Number(dto.customPrice)
        : resolvePlanPriceForCycle(sub.plan, cycle);

    const gst = Math.round(basePrice * 0.18);
    const totalAmount = basePrice + gst;

    await this.prisma.$transaction(async (tx) => {
      await tx.customerSubscription.update({
        where: { id: sub.id },
        data: {
          status: SubscriptionStatus.ACTIVE,
          startDate: newStartDate,
          endDate: newEndDate,
          billingCycle: cycle,
          deletedAt: null,
        },
      });

      await tx.paymentHistory.create({
        data: {
          customerId: sub.customerId,
          subscriptionId: sub.id,
          planId: sub.planId,
          planName: sub.plan.name,
          billingCycle: cycle,
          amount: totalAmount,
          taxAmount: gst,
          totalAmount,
          currency: 'INR',
          status: 'SUCCESS',
          paymentMethod: PaymentMethod.BANK_TRANSFER,
          transactionId: `RENEWAL-${Date.now()}`,
          orderId: `ORD-RNW-${Date.now()}`,
          orderNumber: `#QB-RNW-${Date.now().toString(36).toUpperCase()}`,
        },
      });

      await tx.customer.update({
        where: { id: sub.customerId },
        data: {
          isActive: true,
        },
      });
    });

    // Generate schedules
    try {
      if (this.scheduleService) {
        await this.scheduleService.generateSchedulesForSubscription(sub.id, { force: true });
      }
      if (this.workService) {
        await this.workService.generatePlanSchedules(sub.customerId, sub.id);
      }
    } catch (err: any) {
      this.logger.warn(`[SCHEDULE_GEN_WARN] Failed generating schedule on renewal: ${err?.message}`);
    }

    // Write audit log
    try {
      await this.prisma.auditLog.create({
        data: {
          action: 'RENEW_SUBSCRIPTION',
          module: 'SUBSCRIPTIONS',
          userId: adminUserId,
          customerId: sub.customerId,
          details: {
            subscriptionId: sub.id,
            planName: sub.plan.name,
            billingCycle: cycle,
            totalAmount,
            startDate: newStartDate.toISOString(),
            endDate: newEndDate.toISOString(),
          },
        },
      });
    } catch (_) {}

    return this.getAdminCustomerSubscriptions(sub.customerId);
  }

  /**
   * Admin: Manually activate a customer subscription
   */
  async activateCustomerSubscription(subscriptionId: number | string, adminUserId?: number) {
    const numSubId = Number(subscriptionId);

    this.logger.log(
      `[SUBSCRIPTION_ACTIVATE_REQUEST]\nmethod: PATCH/POST\nsubscriptionId: ${subscriptionId}`,
    );

    const sub = await this.prisma.customerSubscription.findUnique({
      where: { id: numSubId },
      include: { plan: true, customer: { select: { id: true, isActive: true, deletedAt: true } } },
    });

    if (!sub) {
      throw new NotFoundException(`Subscription #${subscriptionId} not found`);
    }
    if (sub.deletedAt || sub.customer?.deletedAt || !sub.customer?.isActive) {
      throw new BadRequestException('Cannot activate a subscription for an archived or inactive customer.');
    }

    const now = new Date();
    const durationMonths = sub.duration || billingCycleDurationMonths(sub.billingCycle);
    let startDate = sub.startDate;
    let endDate = sub.endDate;

    if (now > new Date(sub.endDate)) {
      startDate = now;
      endDate = calculatePlanExpiry(now, durationMonths);
    }

    const oldStatus = sub.status;

    this.logger.log(
      `[SUBSCRIPTION_ACTIVATE_DEBUG]\nsubscriptionId: ${sub.id}\ncustomerId: ${sub.customerId}\noldStatus: ${oldStatus}\nnewStatus: ${SubscriptionStatus.ACTIVE}\nplanId: ${sub.planId}\nplanName: ${sub.plan?.name}\nstartDate: ${startDate.toISOString()}\nexpiryDate: ${endDate.toISOString()}`,
    );

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.customerSubscription.updateMany({
        where: {
          customerId: sub.customerId,
          id: { not: sub.id },
          status: SubscriptionStatus.ACTIVE,
        },
        data: {
          status: SubscriptionStatus.EXPIRED,
        },
      });

      await tx.paymentHistory.updateMany({
        where: {
          subscriptionId: sub.id,
          status: 'PENDING',
        },
        data: {
          status: 'SUCCESS',
        },
      });

      await tx.customer.update({
        where: { id: sub.customerId },
        data: {
          isActive: true,
        },
      });

      return tx.customerSubscription.update({
        where: { id: sub.id },
        data: {
          status: SubscriptionStatus.ACTIVE,
          startDate,
          endDate,
          deletedAt: null,
        },
        include: { plan: true },
      });
    });

    try {
      if (this.scheduleService) {
        await this.scheduleService.generateSchedulesForSubscription(sub.id, { force: true });
      }
      if (this.workService) {
        await this.workService.generatePlanSchedules(sub.customerId, sub.id);
      }
    } catch (err: any) {
      this.logger.warn(`[SCHEDULE_GEN_WARN] Failed generating schedule on activation: ${err?.message}`);
    }

    try {
      await this.prisma.auditLog.create({
        data: {
          action: 'ACTIVATE_SUBSCRIPTION',
          module: 'SUBSCRIPTIONS',
          userId: adminUserId,
          customerId: sub.customerId,
          details: {
            subscriptionId: sub.id,
            planName: sub.plan.name,
            startDate: updated.startDate.toISOString(),
            endDate: updated.endDate.toISOString(),
            mode: 'MANUAL_ADMIN_ACTIVATION',
            timestamp: new Date().toISOString(),
          },
        },
      });
    } catch (_) {}

    // Send plan-activated in-app notification to the customer.
    // Wrapped in try/catch — notification failure must never break activation.
    try {
      if (this.notificationService) {
        await this.notificationService.sendPushNotification({
          customerId: sub.customerId,
          title: '🎉 Plan Activated Successfully!',
          body: `Your ${sub.plan.name} plan has been activated successfully. Thank you for choosing QB Suite!`,
          type: 'PLAN_ACTIVATED',
          data: {
            type: 'PLAN_ACTIVATED',
            subscriptionId: String(sub.id),
            planId: String(sub.planId),
            planName: sub.plan.name,
          },
        });
        this.logger.log(
          `[NOTIFICATION] Plan-activated notification dispatched for customerId=${sub.customerId}, planName=${sub.plan.name}`,
        );
      }
    } catch (notifErr: any) {
      this.logger.warn(
        `[NOTIFICATION] Plan-activated notification failed (non-fatal): ${notifErr?.message}`,
      );
    }

    this.logger.log(
      `[SUBSCRIPTION_ACTIVATE_RESPONSE]\nsuccess: true\nsubscriptionId: ${updated.id}\nstatus: ${updated.status}`,
    );

    return this.getAdminCustomerSubscriptions(sub.customerId);
  }

  /**
   * Admin: Deactivate an active subscription
   */
  async deactivateCustomerSubscription(subscriptionId: number | string, adminUserId?: number) {
    const numSubId = Number(subscriptionId);
    const sub = await this.prisma.customerSubscription.findUnique({
      where: { id: numSubId },
      include: { plan: true },
    });

    if (!sub) {
      throw new NotFoundException(`Subscription #${subscriptionId} not found`);
    }

    const cancelledWorkCount = await this.prisma.$transaction(async (tx) => {
      await tx.customerSubscription.update({
        where: { id: numSubId },
        data: {
          status: SubscriptionStatus.CANCELED,
        },
      });
      // Remove this plan's not-yet-started schedules from employee & customer calendars
      return cancelUnstartedWorkForSubscriptions(tx, [numSubId]);
    });

    // Write audit log
    try {
      await this.prisma.auditLog.create({
        data: {
          action: 'DEACTIVATE_SUBSCRIPTION',
          module: 'SUBSCRIPTIONS',
          userId: adminUserId,
          customerId: sub.customerId,
          details: {
            subscriptionId: sub.id,
            planName: sub.plan.name,
            previousStatus: sub.status,
            newStatus: 'CANCELED',
            cancelledWorkCount,
            timestamp: new Date().toISOString(),
          },
        },
      });
    } catch (_) {}

    return this.getAdminCustomerSubscriptions(sub.customerId);
  }

  /**
   * Admin: Permanently delete a customer subscription and its unstarted calendar schedules,
   * while preserving Plan master records, invoices, and payment audit records.
   */
  async deleteCustomerSubscription(subscriptionId: number | string, userOrAdminId?: any) {
    const numSubId = Number(subscriptionId);
    if (!numSubId || isNaN(numSubId) || numSubId <= 0) {
      throw new BadRequestException('A valid subscription ID is required');
    }

    const user = typeof userOrAdminId === 'object' && userOrAdminId !== null ? userOrAdminId : null;
    const adminUserId = user?.id ? Number(user.id) : (typeof userOrAdminId === 'number' ? userOrAdminId : undefined);
    const adminName = String(user?.name || user?.email || '').trim() || (adminUserId ? `Admin #${adminUserId}` : 'Admin');

    if (user) {
      const isSuperAdmin = isUserSuperAdmin(user);
      const isAdmin = isUserAdmin(user);
      if (!isSuperAdmin && !isAdmin) {
        throw new ForbiddenException('Admin or Super Admin permissions required to delete customer subscriptions');
      }
    }

    const sub = await this.prisma.customerSubscription.findFirst({
      where: { id: numSubId },
      include: {
        plan: true,
        payments: { select: { id: true, status: true, totalAmount: true } },
        invoices: { select: { id: true, invoiceNo: true, status: true, source: true } },
      },
    });

    if (!sub) {
      throw new NotFoundException(`Subscription #${subscriptionId} not found or already deleted`);
    }

    if (user && !isUserSuperAdmin(user)) {
      const callerCustomerId = Number(user.customerId);
      if (!callerCustomerId || callerCustomerId !== sub.customerId) {
        throw new ForbiddenException('Cross-tenant data access forbidden. This subscription belongs to another organization');
      }
    }

    // Financial safeguard: block permanent deletion if linked to an App Store IAP receipt.
    const paymentIds = (sub.payments || []).map((p: any) => p.id).filter((n: number) => n > 0);
    if (paymentIds.length > 0 && (this.prisma as any).appStoreTransaction?.findFirst) {
      const iapTx = await (this.prisma as any).appStoreTransaction.findFirst({
        where: { paymentHistoryId: { in: paymentIds } },
        select: { transactionId: true },
      });
      if (iapTx) {
        throw new BadRequestException(
          `Cannot permanently delete subscription linked to App Store transaction ${iapTx.transactionId}.`,
        );
      }
    }

    const now = new Date();
    let deletedWorkCount = 0;
    let deletedScheduleCount = 0;
    try {
      ({ deletedWorkCount, deletedScheduleCount } = await this.prisma.$transaction(async (tx: any) => {
        const removed = await removeSubscriptionDependents(tx, [numSubId]);

        // Preserve immutable audit log before deleting the subscription row.
        // Invoices, InvoicePayments, PaymentHistory, and Plan master records are preserved.
        try {
          await tx.auditLog?.create?.({
            data: {
              action: 'DELETE_SUBSCRIPTION_PERMANENT',
              module: 'SUBSCRIPTIONS',
              userId: adminUserId ?? null,
              userName: adminName,
              customerId: sub.customerId,
              entityType: 'CustomerSubscription',
              entityId: String(sub.id),
              details: {
                subscriptionId: sub.id,
                planId: sub.planId,
                planName: sub.plan?.name,
                billingCycle: sub.billingCycle,
                startDate: sub.startDate,
                endDate: sub.endDate,
                linkedInvoices: (sub.invoices || []).map((i: any) => i.invoiceNo),
                deletedWorkCount: removed.deletedWorkCount,
                deletedScheduleCount: removed.deletedScheduleCount,
                deletedBy: adminName,
                deletedAt: now.toISOString(),
              },
            },
          });
        } catch (_) {}

        await tx.customerSubscription.delete({ where: { id: numSubId } });
        return removed;
      }));
    } catch (err: any) {
      this.logger.error(
        `[SUBSCRIPTION_DELETE] outcome=FAILED actor=${adminName}(${adminUserId ?? 'n/a'}) subscriptionId=${numSubId} at=${now.toISOString()} error=${err?.message || err}`,
      );
      throw err;
    }
    this.logger.log(
      `[SUBSCRIPTION_DELETE] outcome=SUCCESS actor=${adminName}(${adminUserId ?? 'n/a'}) subscriptionId=${numSubId} customerId=${sub.customerId} works=${deletedWorkCount} schedules=${deletedScheduleCount} at=${now.toISOString()}`,
    );

    return {
      success: true,
      deleted: true,
      subscriptionId: numSubId,
      deletedWorkCount,
      deletedScheduleCount,
      message: `Subscription #${subscriptionId} permanently deleted`,
    };
  }

  /**
   * Admin: Bulk permanently delete customer subscriptions (same semantics as the single delete)
   */
  async bulkDeleteCustomerSubscriptions(rawIds: (number | string)[], user: any) {
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      throw new BadRequestException('An array of subscription IDs is required');
    }

    const numericIds = Array.from(
      new Set(
        rawIds
          .map((id) => Number(id))
          .filter((n) => !isNaN(n) && n > 0)
      )
    );

    if (numericIds.length === 0) {
      throw new BadRequestException('No valid subscription IDs provided');
    }

    if (!user) {
      throw new UnauthorizedException('Authentication required');
    }

    const isSuperAdmin = isUserSuperAdmin(user);
    const isAdmin = isUserAdmin(user);
    if (!isSuperAdmin && !isAdmin) {
      throw new ForbiddenException('Admin or Super Admin permissions required to delete customer subscriptions');
    }

    // Same semantics as the single delete: permanent, so the Customer App can never see them again.
    // (Rows soft-deleted by older versions are included so they can be purged too.)
    const subscriptions = await this.prisma.customerSubscription.findMany({
      where: { id: { in: numericIds } },
      include: {
        plan: true,
        payments: { select: { id: true } },
        invoices: { select: { invoiceNo: true } },
      },
    });

    if (subscriptions.length === 0) {
      throw new NotFoundException('None of the selected subscriptions were found or they have already been deleted');
    }

    // Tenant / Customer Isolation for every record
    if (!isSuperAdmin) {
      const callerCustomerId = Number(user.customerId);
      const crossTenant = subscriptions.find((s) => s.customerId !== callerCustomerId);
      if (crossTenant || !callerCustomerId) {
        throw new ForbiddenException('Cross-tenant data access forbidden. One or more selected subscriptions belong to another organization');
      }
    }

    // Financial safeguard: statutory App Store receipts block permanent deletion.
    const paymentIds = subscriptions.flatMap((s: any) => (s.payments || []).map((p: any) => p.id));
    if (paymentIds.length > 0 && (this.prisma as any).appStoreTransaction?.findFirst) {
      const iapTx = await (this.prisma as any).appStoreTransaction.findFirst({
        where: { paymentHistoryId: { in: paymentIds } },
        select: { transactionId: true },
      });
      if (iapTx) {
        throw new BadRequestException(
          `Cannot permanently delete subscription linked to App Store transaction ${iapTx.transactionId}.`,
        );
      }
    }

    const foundIds = subscriptions.map((s) => s.id);
    const now = new Date();
    const actorId = user.id ? Number(user.id) : undefined;
    const actorName = String(user.name || user.email || '').trim() || (actorId ? `Admin #${actorId}` : 'Admin');

    // One atomic transaction: either every selected subscription is gone or none is.
    let removed: { deletedWorkCount: number; deletedScheduleCount: number };
    try {
      removed = await this.prisma.$transaction(async (tx: any) => {
        const result = await removeSubscriptionDependents(tx, foundIds);

        for (const s of subscriptions) {
          try {
            await tx.auditLog?.create?.({
              data: {
                action: 'BULK_DELETE_SUBSCRIPTION',
                module: 'SUBSCRIPTIONS',
                userId: actorId ?? null,
                userName: actorName,
                customerId: s.customerId,
                entityType: 'CustomerSubscription',
                entityId: String(s.id),
                details: {
                  subscriptionId: s.id,
                  planId: s.planId,
                  planName: s.plan?.name,
                  linkedInvoices: (s.invoices || []).map((i: any) => i.invoiceNo),
                  deletedBy: actorName,
                  deletedAt: now.toISOString(),
                },
              },
            });
          } catch (_) {}
        }

        await tx.customerSubscription.deleteMany({ where: { id: { in: foundIds } } });
        return result;
      });
    } catch (err: any) {
      this.logger.error(
        `[SUBSCRIPTION_DELETE] outcome=FAILED actor=${actorName}(${actorId ?? 'n/a'}) subscriptionIds=[${foundIds.join(',')}] at=${now.toISOString()} error=${err?.message || err}`,
      );
      throw err;
    }
    this.logger.log(
      `[SUBSCRIPTION_DELETE] outcome=SUCCESS actor=${actorName}(${actorId ?? 'n/a'}) subscriptionIds=[${foundIds.join(',')}] works=${removed.deletedWorkCount} schedules=${removed.deletedScheduleCount} at=${now.toISOString()}`,
    );

    return {
      success: true,
      message: `Successfully deleted ${foundIds.length} subscription(s)`,
      deletedCount: foundIds.length,
      deletedIds: foundIds,
    };
  }

  /**
   * Admin: List all Offline Payment Requests with status filter & pagination
   */
  async getAdminOfflinePaymentRequests(query: { status?: string; search?: string; page?: number; limit?: number } = {}) {
    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const skip = (page - 1) * limit;

    const where: any = {
      paymentMethod: { in: [PaymentMethod.BANK_TRANSFER, PaymentMethod.CASH, PaymentMethod.OTHER] },
      deletedAt: null,
    };

    if (query.status && query.status !== 'ALL') {
      where.status = query.status;
    }

    if (query.search && query.search.trim()) {
      const q = query.search.trim();
      where.OR = [
        { orderNumber: { contains: q, mode: 'insensitive' } },
        { paymentId: { contains: q, mode: 'insensitive' } },
        { planName: { contains: q, mode: 'insensitive' } },
        { customer: { name: { contains: q, mode: 'insensitive' } } },
        { customer: { companyName: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const baseWhere: any = {
      paymentMethod: { in: [PaymentMethod.BANK_TRANSFER, PaymentMethod.CASH, PaymentMethod.OTHER] },
      deletedAt: null,
    };
    if (where.OR) {
      baseWhere.OR = where.OR;
    }

    const [items, total, pendingCount, approvedCount, rejectedCount] = await Promise.all([
      this.prisma.paymentHistory.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: true,
          subscription: {
            include: { plan: true },
          },
        },
      }),
      this.prisma.paymentHistory.count({ where }),
      this.prisma.paymentHistory.count({
        where: { ...baseWhere, status: 'PENDING' },
      }),
      this.prisma.paymentHistory.count({
        where: { ...baseWhere, status: { in: ['SUCCESS', 'PAID'] } },
      }),
      this.prisma.paymentHistory.count({
        where: { ...baseWhere, status: { in: ['REJECTED', 'FAILED', 'CANCELED'] } },
      }),
    ]);

    const formatted = items.map((p) => {
      const sub = p.subscription;
      const plan = sub?.plan;
      return {
        id: p.id,
        paymentId: p.id,
        subscriptionId: p.subscriptionId,
        orderNumber: p.orderNumber || `#QB-OFFLINE-${p.id}`,
        transactionId: p.transactionId || p.paymentId,
        customerId: p.customerId,
        customerName: p.customer?.name || 'Customer',
        businessName: p.customer?.companyName || p.customer?.name || 'Customer Business',
        planId: p.planId || plan?.id,
        planName: p.planName || plan?.name || 'Custom Plan',
        billingCycle: p.billingCycle || sub?.billingCycle || 'MONTHLY',
        baseAmount: p.amount,
        gst: p.taxAmount != null ? Number(p.taxAmount) : Math.round(p.amount * 0.18),
        totalAmount: p.totalAmount != null ? Number(p.totalAmount) : (p.amount + (p.taxAmount != null ? Number(p.taxAmount) : Math.round(p.amount * 0.18))),
        paymentMethod: 'OFFLINE',
        paymentMethodDetail: p.paymentMethod,
        paymentStatus: p.status, // PENDING, SUCCESS, REJECTED, FAILED
        subscriptionStatus: sub?.status || 'PENDING',
        requestDate: p.createdAt,
        startDate: sub?.startDate,
        endDate: sub?.endDate,
        receiptId: (p.status === 'SUCCESS' || p.status === 'PAID')
          ? (p.invoiceUrl?.startsWith('REC-') ? p.invoiceUrl : `REC-${new Date(p.createdAt).getFullYear()}-${String(p.id).padStart(6, '0')}`)
          : null,
        receiptNumber: (p.status === 'SUCCESS' || p.status === 'PAID')
          ? (p.invoiceUrl?.startsWith('REC-') ? p.invoiceUrl : `REC-${new Date(p.createdAt).getFullYear()}-${String(p.id).padStart(6, '0')}`)
          : null,
        documentNumber: (p.status === 'SUCCESS' || p.status === 'PAID')
          ? (p.invoiceUrl?.startsWith('REC-') ? p.invoiceUrl : `REC-${new Date(p.createdAt).getFullYear()}-${String(p.id).padStart(6, '0')}`)
          : `DOC-${p.id}`,
        receiptDownloadUrl: (p.status === 'SUCCESS' || p.status === 'PAID')
          ? `/receipts/${p.invoiceUrl?.startsWith('REC-') ? p.invoiceUrl : `REC-${new Date(p.createdAt).getFullYear()}-${String(p.id).padStart(6, '0')}`}/download`
          : null,
        invoiceNumber: p.invoiceUrl || (p.status === 'SUCCESS' ? `INV-${new Date(p.createdAt).getFullYear()}-${String(p.id).padStart(6, '0')}` : null),
      };
    });

    return {
      success: true,
      items: formatted,
      data: formatted,
      counts: {
        total: (pendingCount + approvedCount + rejectedCount),
        pending: pendingCount,
        approved: approvedCount,
        rejected: rejectedCount,
      },
      pagination: {
        page,
        pageSize: limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  /**
   * Admin: Approve Offline Payment Request
   * 1. Sets paymentStatus = PAID (SUCCESS), subscriptionStatus = ACTIVE, paymentMethod = OFFLINE
   * 2. Sets startDate = now, calculates endDate from duration & billing cycle
   * 3. Activates the customer plan, provisions quotas & 1:1 calendar deliverables
   * 4. Generates Paid Invoice (INV-YYYY-XXXXXX)
   */
  async approveOfflinePaymentRequest(requestIdOrSubId: number | string, adminUserId?: number) {
    const numId = Number(requestIdOrSubId);
    if (!numId || isNaN(numId)) {
      throw new BadRequestException('Valid payment request ID is required');
    }

    const payment = await this.findOfflinePaymentRequest(numId);

    if (!payment) {
      throw new NotFoundException(`Offline payment request #${requestIdOrSubId} not found`);
    }
    if (payment.customer?.deletedAt || !payment.customer?.isActive) {
      throw new BadRequestException('Cannot activate a subscription for an archived or inactive customer.');
    }

    // ── State Transition Guard ───────────────────────────────────────────────
    // Only PENDING requests can be approved. Enforce strict state machine:
    //   PENDING → APPROVED  ✅
    //   SUCCESS → APPROVED  ❌  (already processed)
    //   REJECTED → APPROVED ❌  (invalid transition)
    const currentStatus = (payment.status || '').toUpperCase();
    if (currentStatus === 'SUCCESS' || currentStatus === 'PAID') {
      throw new ConflictException(
        `This offline payment request has already been approved (status: ${payment.status}). Duplicate approval is not allowed.`,
      );
    }
    if (currentStatus === 'REJECTED' || currentStatus === 'FAILED' || currentStatus === 'CANCELED') {
      throw new ConflictException(
        `Cannot approve a rejected offline payment request (status: ${payment.status}). Only PENDING requests can be approved.`,
      );
    }
    if (currentStatus !== 'PENDING') {
      throw new BadRequestException(
        `Offline payment request is in an unexpected state: ${payment.status}. Expected PENDING.`,
      );
    }
    // ────────────────────────────────────────────────────────────────────────

    const sub = payment.subscription;
    if (!sub) {
      throw new NotFoundException(`Subscription linked to payment request #${payment.id} not found`);
    }

    const plan = sub.plan;
    if (!plan) {
      throw new NotFoundException(`Plan linked to subscription #${sub.id} not found`);
    }

    const cycle = sub.billingCycle || SubscriptionBillingCycle.MONTHLY;
    const durationMonths = sub.duration || billingCycleDurationMonths(cycle);
    const purchaseDate = payment.createdAt || new Date();
    const startDate = sub.startDate
      ? new Date(sub.startDate)
      : resolvePlanSubscriptionDates(purchaseDate, durationMonths, null).startDate;
    const endDate = calculatePlanExpiry(startDate, durationMonths);

    const fullBaseAmount = resolvePlanPriceForCycle(plan, cycle, { allowFallback: true });
    const fullGstAmount = Math.round(fullBaseAmount * 0.18);
    const fullTotalAmount = fullBaseAmount + fullGstAmount;

    const receiptNo = `REC-${purchaseDate.getFullYear()}-${String(payment.id).padStart(6, '0')}`;
    let finalInvoiceNo: string | null = null;
    let isFullyPaid = false;

    // Execute atomic transaction
    await this.prisma.$transaction(async (tx) => {
      // 1. Expire other active subscriptions for this customer
      await tx.customerSubscription.updateMany({
        where: {
          customerId: sub.customerId,
          id: { not: sub.id },
          status: SubscriptionStatus.ACTIVE,
        },
        data: { status: SubscriptionStatus.EXPIRED },
      });

      // 2. Activate target subscription
      await tx.customerSubscription.update({
        where: { id: sub.id },
        data: {
          status: SubscriptionStatus.ACTIVE,
          startDate,
          endDate,
          updatedAt: new Date(),
        },
      });

      // 3. Mark payment as SUCCESS (PAID) & attach receipt number
      await tx.paymentHistory.update({
        where: { id: payment.id },
        data: {
          status: 'SUCCESS',
          invoiceUrl: receiptNo,
          updatedAt: new Date(),
        },
      });

      // 4. Calculate total paid across all approved payments for this subscription
      const allPayments = await tx.paymentHistory.findMany({
        where: { subscriptionId: sub.id, status: 'SUCCESS' },
      });
      const totalPaid = allPayments.reduce((sum, p) => sum + Number(p.totalAmount || 0), 0);
      isFullyPaid = totalPaid >= fullTotalAmount;

      // 5. Create or Update Authoritative Invoice for BOTH Full & Partial Offline Payments
      finalInvoiceNo = `INV-${startDate.getFullYear()}-${String(payment.id).padStart(6, '0')}`;
      let contact = await tx.contact.findFirst({
        where: { customerId: sub.customerId, deletedAt: null },
      });

      if (!contact) {
        contact = await tx.contact.create({
          data: {
            customerId: sub.customerId,
            firstName: payment.customer?.name || 'Customer',
            lastName: 'Account',
            email: payment.customer?.email || `billing-${sub.customerId}@quikboom.com`,
            phone: payment.customer?.phone || 'N/A',
          },
        });
      }

      const existingSubInvoice = await tx.invoice.findFirst({
        where: {
          customerId: sub.customerId,
          deletedAt: null,
          OR: [{ subscriptionId: sub.id }, { invoiceNo: finalInvoiceNo }],
        },
        include: { payments: true },
      });

      const clampedPaid = Math.min(totalPaid, fullTotalAmount);
      const remainingBal = Math.max(0, Math.round((fullTotalAmount - clampedPaid) * 100) / 100);
      const invoiceStatus = isFullyPaid ? InvoiceStatus.PAID : InvoiceStatus.PARTIALLY_PAID;
      const secondDue = !isFullyPaid
        ? calculateSecondInstallmentDate({ purchaseDate: (sub as any).purchaseDate ?? purchaseDate, startDate, endDate, durationMonths })
        : null;
      const nextBillingAmt = sub.autoRenew ? fullTotalAmount : null;

      let targetInvoiceId: number;
      if (existingSubInvoice) {
        finalInvoiceNo = existingSubInvoice.invoiceNo;
        const hasOnline = (existingSubInvoice.payments || []).some((ip) => ip.paymentMode === 'ONLINE');
        const resolvedMode = hasOnline ? 'MIXED' : 'OFFLINE';
        const updated = await tx.invoice.update({
          where: { id: existingSubInvoice.id },
          data: {
            subscriptionId: sub.id,
            status: invoiceStatus,
            paidAmount: clampedPaid,
            balanceAmount: remainingBal,
            paymentMode: resolvedMode,
            lastPaymentDate: new Date(),
            nextInstallmentDate: secondDue,
            nextInstallmentAmount: !isFullyPaid ? remainingBal : null,
            nextBillingDate: endDate,
            nextBillingAmount: nextBillingAmt,
            billingCycle: String(cycle),
            planName: plan.name,
            notes: `Subscription payment for ${plan.name} (${cycle} billing). Payment Method: OFFLINE. Total Paid: ₹${clampedPaid}, Balance: ₹${remainingBal}. Order: ${payment.orderNumber || payment.orderId}`,
          },
        });
        targetInvoiceId = updated.id;
      } else {
        const created = await tx.invoice.create({
          data: {
            customerId: sub.customerId,
            contactId: contact.id,
            subscriptionId: sub.id,
            invoiceNo: finalInvoiceNo,
            status: invoiceStatus,
            issueDate: startDate,
            dueDate: secondDue || startDate,
            subTotal: fullBaseAmount,
            taxAmount: fullGstAmount,
            discount: 0,
            totalAmount: fullTotalAmount,
            paidAmount: clampedPaid,
            balanceAmount: remainingBal,
            paymentMode: 'OFFLINE',
            lastPaymentDate: new Date(),
            nextInstallmentDate: secondDue,
            nextInstallmentAmount: !isFullyPaid ? remainingBal : null,
            nextBillingDate: endDate,
            nextBillingAmount: nextBillingAmt,
            billingCycle: String(cycle),
            planName: plan.name,
            notes: `Subscription payment for ${plan.name} (${cycle} billing). Payment Method: OFFLINE. Total Paid: ₹${clampedPaid}, Balance: ₹${remainingBal}. Order: ${payment.orderNumber || payment.orderId}`,
          },
        });
        targetInvoiceId = created.id;
      }

      const existingIp = await tx.invoicePayment.findFirst({
        where: { invoiceId: targetInvoiceId, paymentHistoryId: payment.id },
      });
      if (!existingIp) {
        await tx.invoicePayment.create({
          data: {
            invoiceId: targetInvoiceId,
            customerId: sub.customerId,
            paymentHistoryId: payment.id,
            amount: Number(payment.totalAmount || fullTotalAmount),
            paymentMode: 'OFFLINE',
            paymentMethod: String(payment.paymentMethod || 'BANK_TRANSFER'),
            transactionRef: payment.transactionId || receiptNo,
            receiptNo,
            status: 'CONFIRMED',
            paymentDate: new Date(),
            verifiedById: adminUserId || null,
            verifiedAt: new Date(),
            remarks: isFullyPaid ? 'Approved offline full payment' : 'Approved offline partial payment',
            idempotencyKey: `payhist-${payment.id}`,
          },
        });
      }

      this.logger.log(
        `[INVOICE_STATUS] totalAmount: ${fullTotalAmount} totalPaid: ${clampedPaid} balance: ${remainingBal} status: ${invoiceStatus} invoiceNo: ${finalInvoiceNo}`,
      );

      // 6. Provision Plan Entitlements strictly from purchased plan features
      const deliverableFeatures = sub.customFeatures || plan.features;
      const quotas = extractDeliverableQuotas(deliverableFeatures);

      for (const q of quotas) {
        if (q.totalQty <= 0) continue;
        const existingEnt = await tx.planEntitlement.findFirst({
          where: { customerId: sub.customerId, serviceName: q.serviceName },
        });

        if (existingEnt) {
          await tx.planEntitlement.update({
            where: { id: existingEnt.id },
            data: {
              planId: plan.id,
              totalQty: q.totalQty,
              validUntil: endDate,
            },
          });
        } else {
          await tx.planEntitlement.create({
            data: {
              customerId: sub.customerId,
              planId: plan.id,
              serviceName: q.serviceName,
              totalQty: q.totalQty,
              usedQty: 0,
              scheduledQty: 0,
              validUntil: endDate,
            },
          });
        }
      }
    });

    // 7. Auto-generate Schedules, Calendar Email Automation & Work Deliverables
    try {
      if (this.scheduleService) {
        await this.scheduleService.generateSchedulesForSubscription(sub.id, { force: true });
      }
      if (this.workService) {
        await this.workService.generatePlanSchedules(sub.customerId, sub.id);
      }
      if (this.planPurchaseNotificationsService) {
        await this.planPurchaseNotificationsService.dispatchAllForPurchase({
          customerId: sub.customerId,
          subscriptionId: sub.id,
          paymentId: payment.id,
          transactionId: payment.transactionId || receiptNo,
          orderId: payment.orderNumber || payment.orderId || String(payment.id),
          receiptNumber: receiptNo,
          paymentMode: 'OFFLINE',
          amountPaid: Number(payment.totalAmount || fullTotalAmount),
          totalAmount: fullTotalAmount,
          isFullyPaid,
        });
      }
    } catch (err: any) {
      this.logger.warn(`[OFFLINE_APPROVE_SCHEDULE_WARN] ${err?.message}`);
    }

    // 7b. Trigger Employee Commission Calculation for BPO/Telecaller/Telesales
    try {
      if (this.commissionService && payment) {
        await this.commissionService.calculateAndAwardCommission({
          customerId: sub.customerId,
          purchaseId: payment.id,
          purchaseAmount: Number(payment.amount || fullBaseAmount),
          planId: plan.id,
          orderId: payment.orderId,
          posProposalId: ((payment as any).metadata?.posProposalId || (payment as any).paymentDetails?.posProposalId)
            ? Number((payment as any).metadata?.posProposalId || (payment as any).paymentDetails?.posProposalId)
            : undefined,
        });
      }
    } catch (commErr: any) {
      this.logger.error(
        `[COMMISSION_WARNING] Failed to award commission on offline payment approve: ${commErr?.message}`,
        commErr?.stack,
      );
    }

    // 8. Write Audit Log
    try {
      await this.prisma.auditLog.create({
        data: {
          action: 'APPROVE_OFFLINE_PAYMENT',
          module: 'PAYMENTS',
          userId: adminUserId,
          customerId: sub.customerId,
          details: {
            paymentId: payment.id,
            subscriptionId: sub.id,
            planName: plan.name,
            totalAmount: fullTotalAmount,
            receiptNo,
            invoiceNo: finalInvoiceNo,
            approvedAt: new Date().toISOString(),
          },
        },
      });
    } catch (_) {}

    this.logger.log(
      `[PAYMENT] Payment verified: customerId=${sub.customerId}, paymentId=${payment.id}`,
    );
    this.logger.log(
      `[SUBSCRIPTION] Subscription activated: customerId=${sub.customerId}, subscriptionId=${sub.id}, status=ACTIVE`,
    );

    // Send plan purchase success in-app & FCM notification to the customer.
    // Wrapped in try/catch — notification failure must never break activation.
    try {
      if (this.notificationService) {
        await this.notificationService.sendPlanPurchaseSuccessNotification({
          customerId: sub.customerId,
          subscriptionId: sub.id,
          planId: plan.id,
          planName: plan.name,
          paymentId: payment.id,
        });
      }
    } catch (notifErr: any) {
      this.logger.warn(
        `[NOTIFICATION] Failed to create plan purchase notification: ${notifErr?.message}`,
      );
    }

    // Trigger Payment Success & Invoice PDF communications (Email + WhatsApp)
    try {
      await this.sendOfflinePaymentCommunications({
        customerId: sub.customerId,
        paymentId: payment.id,
        amount: Number(payment.totalAmount || fullTotalAmount),
        planName: plan.name,
        transactionId: payment.transactionId || receiptNo,
        orderId: payment.orderNumber || payment.orderId || String(payment.id),
        paymentMethod: 'Offline / Manual Approval',
        invoiceNo: finalInvoiceNo,
      });
    } catch (commErr: any) {
      this.logger.warn(`Non-fatal: Offline payment communications warning: ${commErr?.message}`);
    }

    return {
      success: true,
      message: isFullyPaid
        ? `Offline payment request approved. Subscription for ${plan.name} is now ACTIVE and invoice ${finalInvoiceNo} generated.`
        : `Offline payment request approved. Receipt ${receiptNo} issued. Subscription is ACTIVE with 50% advance.`,
      receiptNumber: receiptNo,
      invoiceNumber: finalInvoiceNo,
      subscriptionId: sub.id,
      paymentStatus: isFullyPaid ? 'FULLY_PAID' : 'PARTIALLY_PAID',
      subscriptionStatus: 'ACTIVE',
    };
  }

  /**
   * Helper to dispatch Offline Payment Success Email + WhatsApp and Invoice PDF Email + WhatsApp
   */
  async sendOfflinePaymentCommunications(params: {
    customerId: number;
    paymentId: number | string;
    amount: number | string;
    planName: string;
    transactionId?: string;
    orderId?: string;
    paymentMethod?: string;
    invoiceNo?: string | null;
  }) {
    const { customerId, paymentId, amount, planName, transactionId, orderId, paymentMethod, invoiceNo } = params;

    try {
      const customer = await this.prisma.customer.findUnique({
        where: { id: customerId },
        include: {
          users: { where: { deletedAt: null }, select: { email: true, phone: true }, take: 1 },
        },
      });
      if (!customer) return;

      const customerEmail = customer.email || customer.users[0]?.email;
      const customerPhone = customer.phone || customer.users[0]?.phone;
      const customerName = customer.name || customer.companyName || 'Valued Customer';
      const companyName = customer.companyName || customer.name || 'QUIKBOOM Digital Marketing Agency';
      const formattedDate = new Date().toLocaleDateString('en-IN');

      // 1. Payment Success Email
      if (customerEmail && this.emailService && this.emailTemplateService) {
        try {
          const template = await this.emailTemplateService.findByKey('PAYMENT_SUCCESS', customerId);
          const rendered = renderEmailTemplate(
            { subject: template?.subject || 'Payment Confirmation: ₹{{amount}} for {{planName}} – {{companyName}}', body: template?.body || '' },
            {
              customerName,
              amount: String(amount),
              planName,
              paymentMethod: paymentMethod || 'Offline / Bank Transfer',
              transactionId: transactionId || String(paymentId),
              orderId: orderId || 'N/A',
              paymentDate: formattedDate,
              companyName,
            },
          );

          await this.emailService.sendEmail({
            to: customerEmail,
            subject: rendered.subject,
            html: rendered.body,
            text: rendered.body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
            recordType: 'customer',
            recordId: customerId,
            eventType: 'PAYMENT_SUCCESS',
            templateId: template?.id,
          });
          this.logger.log(`[EMAIL] Offline payment success confirmation email sent to ${customerEmail}`);
        } catch (emailErr: any) {
          this.logger.warn(`[EMAIL] Offline payment success email notice: ${emailErr?.message}`);
        }
      }

      // 2. Payment Success WhatsApp
      if (this.whatsappService && customerPhone) {
        try {
          await this.whatsappService.sendPaymentSuccessMessage({
            to: customerPhone,
            customerId,
            customerName,
            amount,
            planName,
            transactionId,
            paymentMethod,
          });
        } catch (waErr: any) {
          this.logger.warn(`[WHATSAPP] Offline payment success WhatsApp notice: ${waErr?.message}`);
        }
      }

      // 3. Invoice Email & WhatsApp with PDF
      if (invoiceNo && this.invoiceService) {
        try {
          const invoice = await this.prisma.invoice.findFirst({
            where: { customerId, invoiceNo },
            include: { contact: true },
          });

          if (invoice) {
            let pdfBuffer: Buffer | null = null;
            try {
              pdfBuffer = await this.invoiceService.generateInvoicePdfBuffer(invoice, invoiceNo);
            } catch (pdfErr: any) {
              this.logger.warn(`[PDF_GEN_WARN] Invoice PDF generation notice: ${pdfErr?.message}`);
            }

            // Invoice Email with PDF attachment
            if (customerEmail && this.emailService && this.emailTemplateService) {
              const invTemplate = await this.emailTemplateService.findByKey('INVOICE_GENERATED', customerId);
              const invRendered = renderEmailTemplate(
                { subject: invTemplate?.subject || 'Tax Invoice #{{invoiceNo}} from {{companyName}}', body: invTemplate?.body || '' },
                {
                  customerName,
                  invoiceNo,
                  amount: String(amount),
                  dueDate: formattedDate,
                  issueDate: formattedDate,
                  companyName,
                },
              );

              await this.emailService.sendEmail({
                to: customerEmail,
                subject: invRendered.subject,
                html: invRendered.body,
                text: invRendered.body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
                recordType: 'invoice',
                recordId: invoice.id,
                eventType: 'INVOICE_GENERATED',
                templateId: invTemplate?.id,
                attachments: pdfBuffer ? [{ filename: `Invoice-${invoiceNo}.pdf`, content: pdfBuffer, contentType: 'application/pdf' }] : undefined,
              });
              this.logger.log(`[EMAIL] Offline invoice PDF email sent to ${customerEmail}`);
            }

            // Invoice WhatsApp with Document
            if (this.whatsappService && customerPhone) {
              await this.whatsappService.sendDocumentMessage({
                to: customerPhone,
                pdfBuffer: pdfBuffer || undefined,
                filename: `Invoice-${invoiceNo}.pdf`,
                caption: `Invoice #${invoiceNo} for ₹${amount} from ${companyName}.`,
              });
            }
          }
        } catch (invErr: any) {
          this.logger.warn(`[INVOICE_COMMUNICATION_WARN] ${invErr?.message}`);
        }
      }
    } catch (err: any) {
      this.logger.warn(`[OFFLINE_PAYMENT_COMMUNICATION_ERROR] ${err?.message}`);
    }
  }

  /**
   * Resolve an offline request by payment id first.
   * Falling back to subscriptionId must not pick an older approved payment
   * when a pending offline request exists for that subscription.
   */
  private async findOfflinePaymentRequest(numId: number) {
    const include = {
      customer: true,
      subscription: { include: { plan: true } },
    } as const;

    const exact = await this.prisma.paymentHistory.findFirst({
      where: { id: numId, deletedAt: null },
      include,
    });

    const pendingOffline = await this.prisma.paymentHistory.findFirst({
      where: {
        OR: [{ id: numId }, { subscriptionId: numId }],
        status: 'PENDING',
        paymentMethod: { in: [PaymentMethod.BANK_TRANSFER, PaymentMethod.CASH, PaymentMethod.OTHER] },
        deletedAt: null,
      },
      orderBy: { createdAt: 'desc' },
      include,
    });

    if (pendingOffline) {
      return pendingOffline;
    }
    return exact;
  }

  /**
   * Admin: Reject Offline Payment Request
   * Sets paymentStatus = REJECTED, subscriptionStatus = REJECTED
   */
  async rejectOfflinePaymentRequest(requestIdOrSubId: number | string, adminUserId?: number, reason?: string) {
    const numId = Number(requestIdOrSubId);
    if (!numId || isNaN(numId)) {
      throw new BadRequestException('Valid payment request ID is required');
    }

    const payment = await this.findOfflinePaymentRequest(numId);

    if (!payment) {
      throw new NotFoundException(`Offline payment request #${requestIdOrSubId} not found`);
    }

    // ── State Transition Guard ───────────────────────────────────────────────
    // Only PENDING requests can be rejected. Enforce strict state machine:
    //   PENDING → REJECTED  ✅
    //   SUCCESS → REJECTED  ❌  (cannot reject an approved payment)
    //   REJECTED → REJECTED ❌  (already rejected)
    const currentStatus = (payment.status || '').toUpperCase();
    if (currentStatus === 'SUCCESS' || currentStatus === 'PAID') {
      throw new ConflictException(
        `Cannot reject an already approved payment request (status: ${payment.status}). Only PENDING requests can be rejected.`,
      );
    }
    if (currentStatus === 'REJECTED' || currentStatus === 'FAILED' || currentStatus === 'CANCELED') {
      throw new ConflictException(
        `This offline payment request has already been rejected (status: ${payment.status}).`,
      );
    }
    if (currentStatus !== 'PENDING') {
      throw new BadRequestException(
        `Offline payment request is in an unexpected state: ${payment.status}. Expected PENDING.`,
      );
    }
    // ────────────────────────────────────────────────────────────────────────

    await this.prisma.$transaction(async (tx) => {
      await tx.paymentHistory.update({
        where: { id: payment.id },
        data: {
          status: 'REJECTED',
          transactionId: reason ? `REJECTED: ${reason}` : payment.transactionId,
          updatedAt: new Date(),
        },
      });

      if (payment.subscriptionId) {
        await tx.customerSubscription.update({
          where: { id: payment.subscriptionId },
          data: {
            status: SubscriptionStatus.CANCELED,
            updatedAt: new Date(),
          },
        });
      }
    });

    // Write audit log
    try {
      await this.prisma.auditLog.create({
        data: {
          action: 'REJECT_OFFLINE_PAYMENT',
          module: 'PAYMENTS',
          userId: adminUserId,
          customerId: payment.customerId,
          details: {
            paymentId: payment.id,
            subscriptionId: payment.subscriptionId,
            reason: reason || 'Offline payment details could not be verified',
            rejectedAt: new Date().toISOString(),
          },
        },
      });
    } catch (_) {}

    return {
      success: true,
      message: 'Offline payment request has been rejected.',
      paymentStatus: 'REJECTED',
      subscriptionStatus: 'REJECTED',
    };
  }

  /**
   * Admin: Safely delete a single Offline Payment Request
   * Enforces role authorization, tenant isolation, and subscription safety.
   * Performs soft deletion on PaymentHistory, preserving customer and invoice data.
   */
  async deleteOfflinePaymentRequest(requestId: number | string, user: any) {
    const numId = Number(requestId);
    if (!numId || isNaN(numId)) {
      throw new BadRequestException('Valid payment request ID is required');
    }

    if (!user) {
      throw new UnauthorizedException('Authentication required');
    }

    const isSuperAdmin = isUserSuperAdmin(user);
    const isAdmin = isUserAdmin(user);
    if (!isSuperAdmin && !isAdmin) {
      throw new ForbiddenException('Admin or Super Admin permissions required to delete offline payment requests');
    }

    const payment = await this.prisma.paymentHistory.findFirst({
      where: {
        id: numId,
        paymentMethod: { in: [PaymentMethod.BANK_TRANSFER, PaymentMethod.CASH, PaymentMethod.OTHER] },
        deletedAt: null,
      },
      include: {
        customer: true,
        subscription: true,
      },
    });

    if (!payment) {
      throw new NotFoundException(`Offline payment request #${requestId} not found or already deleted`);
    }

    // Tenant / Customer Isolation
    if (!isSuperAdmin) {
      const callerCustomerId = Number(user.customerId);
      if (!callerCustomerId || callerCustomerId !== payment.customerId) {
        throw new ForbiddenException('Cross-tenant data access forbidden. You cannot delete payment requests belonging to another organization');
      }
    }

    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      // 1. Soft delete payment request
      await tx.paymentHistory.update({
        where: { id: payment.id },
        data: {
          deletedAt: now,
          updatedAt: now,
        },
      });

      // 2. If the linked subscription is still in PENDING status, cancel it so it does not linger
      if (payment.subscriptionId && payment.subscription?.status === SubscriptionStatus.PENDING) {
        await tx.customerSubscription.update({
          where: { id: payment.subscriptionId },
          data: {
            status: SubscriptionStatus.CANCELED,
            updatedAt: now,
          },
        });
      }

      // 3. Audit Log
      try {
        await tx.auditLog.create({
          data: {
            action: 'DELETE_OFFLINE_PAYMENT',
            module: 'PAYMENTS',
            userId: user.id ? Number(user.id) : undefined,
            customerId: payment.customerId,
            details: {
              paymentId: payment.id,
              subscriptionId: payment.subscriptionId,
              orderNumber: payment.orderNumber,
              totalAmount: payment.totalAmount || payment.amount,
              paymentStatus: payment.status,
              deletedAt: now.toISOString(),
              deletedBy: user.email || user.name || user.id,
            },
          },
        });
      } catch (_) {}
    });

    return {
      success: true,
      message: 'Offline payment request deleted successfully.',
      deletedId: payment.id,
    };
  }

  /**
   * Admin: Safely bulk delete Offline Payment Requests
   * Enforces role authorization and tenant isolation across ALL selected records.
   * Performs atomic database transaction.
   */
  async bulkDeleteOfflinePaymentRequests(rawIds: (number | string)[], user: any) {
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      throw new BadRequestException('An array of offline payment request IDs is required');
    }

    const numericIds = Array.from(
      new Set(
        rawIds
          .map((id) => Number(id))
          .filter((n) => !isNaN(n) && n > 0)
      )
    );

    if (numericIds.length === 0) {
      throw new BadRequestException('No valid offline payment request IDs provided');
    }

    if (!user) {
      throw new UnauthorizedException('Authentication required');
    }

    const isSuperAdmin = isUserSuperAdmin(user);
    const isAdmin = isUserAdmin(user);
    if (!isSuperAdmin && !isAdmin) {
      throw new ForbiddenException('Admin or Super Admin permissions required to delete offline payment requests');
    }

    // Find all matching active offline payment requests
    const payments = await this.prisma.paymentHistory.findMany({
      where: {
        id: { in: numericIds },
        paymentMethod: { in: [PaymentMethod.BANK_TRANSFER, PaymentMethod.CASH, PaymentMethod.OTHER] },
        deletedAt: null,
      },
      include: {
        subscription: true,
      },
    });

    if (payments.length === 0) {
      throw new NotFoundException('None of the selected offline payment requests were found or they have already been deleted');
    }

    // Tenant / Customer Isolation for every record
    if (!isSuperAdmin) {
      const callerCustomerId = Number(user.customerId);
      const crossTenant = payments.find((p) => p.customerId !== callerCustomerId);
      if (crossTenant || !callerCustomerId) {
        throw new ForbiddenException('Cross-tenant data access forbidden. One or more selected requests belong to another organization');
      }
    }

    const foundIds = payments.map((p) => p.id);
    const now = new Date();

    // Atomic database transaction
    await this.prisma.$transaction(async (tx) => {
      // 1. Soft delete all matching payment history records
      await tx.paymentHistory.updateMany({
        where: { id: { in: foundIds } },
        data: {
          deletedAt: now,
          updatedAt: now,
        },
      });

      // 2. For any associated subscriptions that are still PENDING, mark them CANCELED
      const pendingSubIds = payments
        .filter((p) => p.subscriptionId && p.subscription?.status === SubscriptionStatus.PENDING)
        .map((p) => p.subscriptionId as number);

      if (pendingSubIds.length > 0) {
        await tx.customerSubscription.updateMany({
          where: {
            id: { in: pendingSubIds },
            status: SubscriptionStatus.PENDING,
          },
          data: {
            status: SubscriptionStatus.CANCELED,
            updatedAt: now,
          },
        });
      }

      // 3. Write Audit Logs for deleted items
      for (const p of payments) {
        try {
          await tx.auditLog.create({
            data: {
              action: 'BULK_DELETE_OFFLINE_PAYMENT',
              module: 'PAYMENTS',
              userId: user.id ? Number(user.id) : undefined,
              customerId: p.customerId,
              details: {
                paymentId: p.id,
                subscriptionId: p.subscriptionId,
                orderNumber: p.orderNumber,
                totalAmount: p.totalAmount || p.amount,
                paymentStatus: p.status,
                deletedAt: now.toISOString(),
                deletedBy: user.email || user.name || user.id,
                bulkBatchSize: foundIds.length,
              },
            },
          });
        } catch (_) {}
      }
    });

    return {
      success: true,
      message: `${foundIds.length} offline payment ${foundIds.length === 1 ? 'request' : 'requests'} deleted successfully.`,
      deletedCount: foundIds.length,
      deletedIds: foundIds,
    };
  }
}



