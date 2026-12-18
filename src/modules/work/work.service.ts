import { ModuleRef } from '@nestjs/core';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { WHATSAPP_EVENT_KEYS } from '../../common/constants/whatsapp-events';
import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  Logger,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateWorkDto, UpdateWorkDto, SubmitWorkDto, ReviewWorkDto, AssignWorkDto } from './dto/work.dto';
import { WorkType, WorkStatus, TaskStatus, SubscriptionStatus, SubscriptionBillingCycle } from '@prisma/client';
import {
  extractDeliverableQuotas,
  extractReelCount,
  generateReelWorkflowActivities,
  generateCyclePlanWorkflowActivities,
  subscriptionQuotaMonths,
} from '../../common/utils/plan-deliverable.util';
import { calculateSubscriptionDates } from '../../common/utils/subscription-date.util';
import {
  ELIGIBLE_SUBSCRIPTION_WORK_WHERE,
  INACTIVE_SUBSCRIPTION_STATUSES,
  cancelUnstartedWorkForSubscriptions,
} from '../../common/utils/subscription-work-lifecycle.util';
import { PlanScheduleGateway } from './plan-schedule.gateway';
import {
  WorkPermissionService,
  normalizeActivityType,
  activityTypeForStep,
  pickStepOwner,
  pickTeamMemberForType,
} from './work-permission.service';
import { NotificationService } from '../notification/notification.service';
import { pickPrimarySubscription, computePaymentGate, PaymentGate } from './calendar-visibility.util';
import { loadPartialPaymentPolicy } from '../subscription/partial-payment-policy.util';

/** Advisory-lock namespace that serializes plan schedule generation per subscription. */
const PLAN_SCHEDULE_LOCK_NAMESPACE = 72_410;

/** What isSalesOrBpoEmployee() needs to read from an Employee row. */
const SALES_CHECK_SELECT = {
  designation: { select: { name: true } },
  department: { select: { name: true } },
  user: { select: { userRoles: { select: { role: { select: { name: true } } } } } },
} as const;

@Injectable()
export class WorkService {
  private readonly logger = new Logger(WorkService.name);

  async isEmployeeAccount(user: any): Promise<boolean> {
    if (!user?.id) return true;
    return Boolean(await this.prisma.employee.findFirst({ where: { userId: Number(user.id) }, select: { id: true } }));
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly workPermissionService: WorkPermissionService,
    @Optional() private readonly planScheduleGateway?: PlanScheduleGateway,
    @Optional() private readonly notificationService?: NotificationService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  /**
   * Helper to emit customer-isolated real-time plan/schedule events
   */
  private emitRealtimeScheduleEvent(
    customerId: number | string,
    event:
      | 'PLAN_SCHEDULE_CREATED'
      | 'PLAN_SCHEDULE_UPDATED'
      | 'PLAN_SCHEDULE_DELETED'
      | 'ACTIVE_PLAN_UPDATED'
      | 'SCHEDULE_STATUS_CHANGED',
    data?: { scheduleId?: number | string; planId?: number | string; date?: string; [key: string]: any },
  ) {
    if (this.planScheduleGateway) {
      try {
        this.planScheduleGateway.emitPlanScheduleEvent(customerId, {
          event,
          ...data,
        });
      } catch (err: any) {
        this.logger.warn(`Failed to emit real-time schedule event: ${err?.message}`);
      }
    }
  }

  /**
   * Self-contained active plan resolver using only PrismaService.
   * Replicates PlanAccessService.getEffectivePlan() without cross-module dependency.
   */
  private async getActivePlanDirect(customerId: number) {
    const sub = await this.prisma.customerSubscription.findFirst({
      where: { customerId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      include: { plan: true },
    });

    if (!sub || !sub.plan) return null;

    const now = new Date();
    const isExpired =
      sub.status === SubscriptionStatus.EXPIRED ||
      (sub.endDate ? now > new Date(sub.endDate) : false);
    const isActive =
      sub.status === SubscriptionStatus.ACTIVE && !isExpired;

    const effectivePrice =
      sub.customPrice !== null && sub.customPrice !== undefined
        ? Number(sub.customPrice)
        : (sub.billingCycle === 'YEARLY'
            ? Number(sub.plan.yearlyPrice)
            : Number(sub.plan.monthlyPrice));

    const isCustomized = Boolean(
      sub.customUserLimit !== null ||
      sub.customLeadLimit !== null ||
      sub.customStorageLimit !== null ||
      sub.customFeatures !== null ||
      sub.customPrice !== null,
    );

    return {
      subscriptionId: sub.id,
      planId: sub.plan.id,
      planName: isCustomized ? 'Custom Plan' : sub.plan.name,
      planCode: isCustomized ? 'CUSTOM' : sub.plan.code,
      status: isExpired ? SubscriptionStatus.EXPIRED : sub.status,
      isExpired,
      isActive,
      billingCycle: sub.billingCycle || 'MONTHLY',
      startDate: sub.startDate || new Date(),
      endDate: sub.endDate || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      price: effectivePrice,
      isCustomized,
    };
  }

  /**
   * Helper to normalize service name matching from workType or input
   */
  private resolveServiceName(workType: WorkType, customServiceName?: string): string {
    if (customServiceName && customServiceName.trim().length > 0) {
      return customServiceName.trim();
    }
    switch (workType) {
      case WorkType.REELS_SHOOT:
      case WorkType.REEL:
      case WorkType.SHOOT:
        return 'Reels';
      case WorkType.POST_DESIGN:
      case WorkType.CREATIVE_POST:
      case WorkType.GRAPHIC_DESIGN:
        return 'Creative Posts';
      case WorkType.STORY_DESIGN:
      case WorkType.STORY:
        return 'Stories';
      case WorkType.INFLUENCER_PROMO:
      case WorkType.INFLUENCER_PROMOTION:
        return 'Influencer Promotion';
      case WorkType.VIDEO_EDITING:
      case WorkType.VIDEO:
      case WorkType.EDITING:
        return 'Video Editing';
      case WorkType.ADS_MANAGEMENT:
      case WorkType.META_ADS:
      case WorkType.GOOGLE_ADS:
        return 'Meta & Google Ads';
      case WorkType.CONTENT_WRITING:
        return 'Content Writing';
      case WorkType.SOCIAL_MEDIA_MANAGEMENT:
        return 'Social Media Management';
      case WorkType.PERFORMANCE_REPORT:
        return 'Performance Report';
      default:
        return 'Reels';
    }
  }

  /**
   * Helper to resolve customer ID from numeric values or clean integers
   */
  private resolveCustomerId(customerId?: number | string): number | undefined {
    if (customerId === null || customerId === undefined) return undefined;
    if (typeof customerId === 'number') {
      return !isNaN(customerId) && customerId > 0 ? customerId : undefined;
    }
    const str = String(customerId).trim();
    if (!str) return undefined;
    const directNum = parseInt(str, 10);
    if (!isNaN(directNum) && String(directNum) === str && directNum > 0) {
      return directNum;
    }

    const qbMatch = str.match(/^(?:QB-)?(?:CUST|CADMIN|USER|EMP|ADMIN|CUSTOMER|CLIENT|TENANT)?[_-]?0*([0-9]+)$/i) ||
                    str.match(/^T0*([0-9]+)$/i);
    if (qbMatch && qbMatch[1]) {
      const extractedNum = parseInt(qbMatch[1], 10);
      if (!isNaN(extractedNum) && extractedNum > 0) {
        return extractedNum;
      }
    }

    return undefined;
  }

  /**
   * List work items with tenant/role scoping, status filtering, and pagination.
   */
  async findAll(
    scopedCustomerId?: number | string,
    query: {
      status?: WorkStatus;
      workType?: WorkType;
      employeeId?: number | string;
      editorId?: number | string;
      search?: string;
      page?: number;
      limit?: number;
    } = {},
  ) {
    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 100);
    const skip = (page - 1) * limit;

    const where: any = {};
    const resolvedCustId = this.resolveCustomerId(scopedCustomerId);
    if (resolvedCustId) {
      where.customerId = resolvedCustId;
    }

    if (query.status) {
      where.status = query.status;
    } else {
      where.status = { not: WorkStatus.CANCELLED };
    }
    if (query.workType) where.workType = query.workType;

    if (query.employeeId && !isNaN(Number(query.employeeId))) {
      where.assignedToId = Number(query.employeeId);
    }

    if (query.editorId && !isNaN(Number(query.editorId))) {
      where.editorId = Number(query.editorId);
    }

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { title: { contains: s, mode: 'insensitive' } },
        { description: { contains: s, mode: 'insensitive' } },
        { notes: { contains: s, mode: 'insensitive' } },
        { customer: { name: { contains: s, mode: 'insensitive' } } },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.work.findMany({
        where,
        skip,
        take: limit,
        orderBy: { scheduledDate: 'desc' },
        include: {
          customer: { select: { id: true, name: true, email: true, phone: true } },
          team: true,
          assignedTo: true,
          editor: true,
          entitlement: true,
          tasks: {
            include: {
              assignedTo: true,
            },
            orderBy: { stepOrder: 'asc' },
          },
        },
      }),
      this.prisma.work.count({ where }),
    ]);

    return {
      items,
      data: items,
      pagination: {
        page,
        pageSize: limit,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  /**
   * Find single work item with tasks, employee, editor, and entitlement details.
   */
  async findOne(scopedCustomerId: number | string | undefined, id: number | string) {
    const numId = Number(id);
    const where: any = { id: numId };

    if (scopedCustomerId && !isNaN(Number(scopedCustomerId)) && Number(scopedCustomerId) > 0) {
      where.customerId = Number(scopedCustomerId);
    }

    const work = await this.prisma.work.findFirst({
      where,
      include: {
        customer: true,
        team: true,
        assignedTo: true,
        editor: true,
        entitlement: true,
        tasks: {
          include: {
            assignedTo: true,
          },
          orderBy: { stepOrder: 'asc' },
        },
      },
    });

    if (!work) {
      throw new NotFoundException(`Work schedule with ID ${id} not found`);
    }

    return work;
  }

  /**
   * Customer Create Schedule with atomic plan quota verification and reservation.
   */
  async create(scopedCustomerId: number | string, dto: CreateWorkDto) {
    const numCustomerId = Number(scopedCustomerId);
    if (!numCustomerId || isNaN(numCustomerId)) {
      throw new BadRequestException('Valid customer context required');
    }

    // 1. Verify Active Subscription & Expiration
    const activePlan = await this.getActivePlanDirect(numCustomerId);
    if (!activePlan || !activePlan.isActive || activePlan.isExpired) {
      throw new BadRequestException('Cannot create schedule. Your plan is inactive or expired. Please renew.');
    }

    // 2. Validate Non-working Day / Sunday Rule
    const schedDate = new Date(dto.scheduledDate);
    if (isNaN(schedDate.getTime())) {
      throw new BadRequestException('Invalid scheduledDate format');
    }
    if (schedDate.getDay() === 0) { // 0 = Sunday
      const customerPolicy = await this.prisma.attendancePolicy.findFirst({
        where: { customerId: numCustomerId, isActive: true },
      });
      if (customerPolicy && customerPolicy.workingDaysPerWeek <= 5) {
        throw new BadRequestException('Scheduling is not allowed on Sundays according to working calendar policy.');
      }
    }

    // 3. Resolve Service Name and Check / Initialize Entitlement
    const serviceName = this.resolveServiceName(dto.workType, dto.serviceName);

    const result = await this.prisma.$transaction(async (tx) => {
      // Find or create PlanEntitlement for this service
      let entitlement = await tx.planEntitlement.findFirst({
        where: { customerId: numCustomerId, serviceName },
      });

      if (!entitlement) {
        // Look up default quota based on active plan features or standard tier defaults
        let defaultQty = 4;
        if (serviceName.toLowerCase().includes('reel')) {
          defaultQty = activePlan.planCode === 'PREMIUM' ? 10 : (activePlan.planCode === 'STANDARD' ? 6 : 4);
        } else if (serviceName.toLowerCase().includes('post') || serviceName.toLowerCase().includes('creative')) {
          defaultQty = activePlan.planCode === 'PREMIUM' ? 6 : (activePlan.planCode === 'STANDARD' ? 4 : 3);
        } else if (serviceName.toLowerCase().includes('story') || serviceName.toLowerCase().includes('stories')) {
          defaultQty = activePlan.planCode === 'PREMIUM' ? 8 : (activePlan.planCode === 'STANDARD' ? 5 : 3);
        } else if (serviceName.toLowerCase().includes('influencer')) {
          defaultQty = activePlan.planCode === 'PREMIUM' ? 3 : (activePlan.planCode === 'STANDARD' ? 2 : 1);
        }

        entitlement = await tx.planEntitlement.create({
          data: {
            customerId: numCustomerId,
            planId: activePlan.planId,
            serviceName,
            totalQty: defaultQty,
            usedQty: 0,
            scheduledQty: 0,
            validUntil: activePlan.endDate,
          },
        });
      }

      // Check remaining quota: remaining = totalQty - (usedQty + scheduledQty)
      const remaining = entitlement.totalQty - (entitlement.usedQty + entitlement.scheduledQty);
      if (remaining <= 0) {
        throw new BadRequestException(
          `No ${serviceName} quota remaining in your current plan. (${entitlement.totalQty} total, ${entitlement.usedQty} used, ${entitlement.scheduledQty} scheduled).`,
        );
      }

      // Reserve 1 quota unit (SCHEDULED -> RESERVED)
      await tx.planEntitlement.update({
        where: { id: entitlement.id },
        data: { scheduledQty: { increment: 1 } },
      });

      // Resolve Purchase (Subscription)
      let resolvedSubscriptionId: number | null = null;
      if (dto.subscriptionId) {
        const sub = await tx.customerSubscription.findUnique({
          where: { id: Number(dto.subscriptionId) },
        });
        if (sub) resolvedSubscriptionId = sub.id;
      } else if (dto.purchaseId) {
        const parsed = Number(dto.purchaseId.replace(/\D/g, ''));
        if (!isNaN(parsed) && parsed > 0) {
          const sub = await tx.customerSubscription.findUnique({
            where: { id: parsed },
          });
          if (sub) resolvedSubscriptionId = sub.id;
        }
      }
      if (!resolvedSubscriptionId) {
        const activeSub = await tx.customerSubscription.findFirst({
          where: { customerId: numCustomerId, deletedAt: null },
          orderBy: { createdAt: 'desc' },
        });
        if (activeSub) resolvedSubscriptionId = activeSub.id;
      }

      // Check if customer has an assigned employee to inherit. A sales / BPO owner (the person who
      // converted the lead) does not do the production work, so it is not inherited.
      const customerRecord = await tx.customer.findUnique({
        where: { id: numCustomerId },
        select: {
          id: true,
          assignedEmployeeId: true,
          assignedEmployeeRel: { select: SALES_CHECK_SELECT },
        },
      });
      const inheritedOwnerId = this.isSalesOrBpoEmployee(customerRecord?.assignedEmployeeRel)
        ? null
        : (customerRecord?.assignedEmployeeId || null);
      const resolvedAssignedToId = dto.assignedToId
        ? Number(dto.assignedToId)
        : inheritedOwnerId;

      type AssigneePerm = Awaited<ReturnType<WorkPermissionService['getAllowedActivityTypesForEmployee']>>;
      let assigneePerm: AssigneePerm | null = null;
      if (resolvedAssignedToId) {
        assigneePerm = await this.workPermissionService.getAllowedActivityTypesForEmployee(
          resolvedAssignedToId,
          numCustomerId,
        );
        const normalizedType = normalizeActivityType({
          workType: dto.workType,
          title: dto.title,
          description: dto.description,
        });
        if (!assigneePerm.isFullAccess && !assigneePerm.allowedTypes.has(normalizedType)) {
          throw new BadRequestException(
            `Cannot assign activity '${dto.title || normalizedType}' to employee #${resolvedAssignedToId}. Their role '${assigneePerm.role}' does not support '${normalizedType}'.`,
          );
        }
      }

      let editorPerm: AssigneePerm | null = null;
      if (dto.editorId) {
        const edId = Number(dto.editorId);
        editorPerm = await this.workPermissionService.getAllowedActivityTypesForEmployee(
          edId,
          numCustomerId,
        );
        if (!editorPerm.isFullAccess && !editorPerm.allowedTypes.has('REEL_EDIT')) {
          throw new BadRequestException(
            `Cannot assign editor role to employee #${edId}. Their role '${editorPerm.role}' does not support Video Editing.`,
          );
        }
      }

      // Create Work deliverable record
      const work = await tx.work.create({
        data: {
          customerId: numCustomerId,
          subscriptionId: resolvedSubscriptionId,
          planId: activePlan.planId,
          entitlementId: entitlement.id,
          teamId: dto.teamId ? Number(dto.teamId) : null,
          assignedToId: resolvedAssignedToId,
          editorId: dto.editorId ? Number(dto.editorId) : null,
          workType: dto.workType,
          title: dto.title,
          description: dto.description,
          scheduledDate: schedDate,
          scheduledTime: dto.scheduledTime || '10:00 AM',
          priority: dto.priority || 'MEDIUM',
          status: resolvedAssignedToId ? WorkStatus.ASSIGNED : WorkStatus.SCHEDULED,
          notes: dto.notes,
        },
        include: {
          customer: true,
          assignedTo: true,
          editor: true,
          entitlement: true,
          subscription: {
            include: { plan: true },
          },
        },
      });

      // Auto-create multi-step deliverable pipeline tasks.
      // A step goes only to someone whose role does that step: the work's assignee or editor, whichever has
      // the role. A step with no matching person stays unassigned (team sync or a manager assigns it later).
      // Steps that need no role (customer review, captions) are never assigned here.
      const stepOwner = (title: string) =>
        pickStepOwner(title, [
          { id: work.assignedToId, perm: assigneePerm },
          { id: work.editorId, perm: editorPerm },
        ]);
      const stepRow = (stepOrder: number, title: string) => ({
        workId: work.id,
        title,
        stepOrder,
        status: TaskStatus.PENDING,
        assignedToId: stepOwner(title),
      });

      if (
        dto.workType === WorkType.REELS_SHOOT ||
        dto.workType === WorkType.REEL ||
        dto.workType === WorkType.SHOOT
      ) {
        await tx.workTask.createMany({
          data: [
            stepRow(1, 'Reels Video Shoot'),
            stepRow(2, 'Video Editing & Color Grading'),
            stepRow(3, 'Customer Review & Approval'),
            stepRow(4, 'Social Media Feed Upload'),
          ],
        });
      } else {
        await tx.workTask.createMany({
          data: [
            stepRow(1, 'Creative Post Design'),
            stepRow(2, 'Captions & Hashtags'),
            stepRow(3, 'Customer Review'),
            stepRow(4, 'Publishing & Boosting'),
          ],
        });
      }

      // Notify customer user
      const customerUser = await tx.user.findFirst({
        where: { customerId: numCustomerId, isActive: true },
      });
      if (customerUser) {
        await tx.notification.create({
          data: {
            customerId: numCustomerId,
            userId: customerUser.id,
            title: 'Schedule Created',
            message: `Your ${serviceName} schedule "${work.title}" on ${schedDate.toLocaleDateString()} has been scheduled successfully.`,
            type: 'SCHEDULE_CREATED',
            data: { workId: work.id, serviceName },
          },
        });
      }

      return work;
    });

    this.emitRealtimeScheduleEvent(result.customerId, 'PLAN_SCHEDULE_CREATED', {
      scheduleId: result.id,
      planId: result.subscriptionId,
      date: result.scheduledDate ? new Date(result.scheduledDate).toISOString().split('T')[0] : undefined,
    });

    this.notifySchedule(result, 'CREATED', { customer: true });

    // Immediate Push Notification to Assigned Employee
    if (this.notificationService && result.assignedToId) {
      this.notificationService
        .sendWorkAssignmentNotification(result.assignedToId, result, false)
        .catch((err) => {
          this.logger.error(`Failed to send work assignment notification: ${err?.message}`);
        });
    }

    return result;
  }

  private scheduleDate(value: any): string {
    return value
      ? new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(new Date(value))
      : 'a new date';
  }

  /**
   * Tells the customer (and, for moves and cancellations, the assigned staff) about a schedule.
   * Runs in the background and never fails the change that triggered it.
   */
  private notifySchedule(
    work: any,
    kind: 'CREATED' | 'UPDATED' | 'CANCELLED' | 'GENERATED',
    audience: { customer?: boolean; staff?: boolean },
  ) {
    void (async () => {
      const date = this.scheduleDate(work.scheduledDate);
      const name = work.title || 'content activity';
      const text = {
        CREATED: ['New Schedule Added', `A new content schedule for ${date} has been added to your calendar.`],
        GENERATED: ['Your Content Calendar Is Ready', 'Your content schedules have been added to your calendar.'],
        UPDATED: ['Schedule Updated', `"${name}" is now scheduled for ${date}${work.scheduledTime ? ` at ${work.scheduledTime}` : ''}.`],
        CANCELLED: ['Schedule Cancelled', `"${name}" planned for ${date} has been cancelled.`],
      }[kind];
      const type = `CALENDAR_SCHEDULE_${kind === 'GENERATED' ? 'CREATED' : kind}`;
      const eventKey =
        kind === 'GENERATED'
          ? `CALENDAR_GENERATED:${work.subscriptionId}`
          : `${type}:${work.id}:${kind === 'UPDATED' ? new Date(work.updatedAt || Date.now()).getTime() : 'once'}`;

      const recipients = [
        ...(audience.customer ? await this.resolveCustomerRecipients(work.customerId) : []),
        ...(audience.staff ? [work.assignedTo?.userId, work.editor?.userId].filter(Boolean) : []),
      ];
      for (const userId of new Set<number>(recipients)) {
        const duplicate = await this.prisma.notification.findFirst({
          where: { userId, type, data: { path: ['eventKey'], equals: eventKey } },
          select: { id: true },
        });
        if (duplicate) continue;
        const data: Record<string, any> = {
          customerId: String(work.customerId),
          screen: 'customer_calendar',
          eventKey,
          ...(kind === 'GENERATED'
            ? { subscriptionId: String(work.subscriptionId) }
            : { workId: String(work.id), scheduleId: String(work.id) }),
        };
        const row = await this.prisma.notification.create({
          data: { customerId: work.customerId, userId, title: text[0], message: text[1], type, data },
        });
        await this.deliverWorkNotification({ id: row.id, userId, customerId: work.customerId, title: text[0], message: text[1], type, data });
      }
      await this.sendScheduleWhatsApp(work, kind, eventKey);
    })().catch((err) => this.logger.warn(`[SCHEDULE_NOTIFY] workId=${work?.id} kind=${kind} error=${err?.message}`));
  }

  /** WhatsApp copy of a schedule event; independent of the in-app and push notifications. */
  private async sendScheduleWhatsApp(work: any, kind: 'CREATED' | 'UPDATED' | 'CANCELLED' | 'GENERATED', eventKey: string) {
    const whatsapp = this.moduleRef?.get(WhatsappService, { strict: false });
    if (!whatsapp) return;
    const customer = await this.prisma.customer.findUnique({
      where: { id: work.customerId },
      include: { assignedEmployeeRel: true },
    });
    const name = customer?.name || customer?.companyName || 'Customer';
    const company = customer?.companyName || name;

    if (kind !== 'GENERATED') {
      await whatsapp.sendCustomerEvent({
        eventKey: WHATSAPP_EVENT_KEYS[`SCHEDULE_${kind}`],
        customerId: work.customerId,
        workId: work.id,
        idempotencyKey: eventKey,
        params: [name, work.title || 'content activity', this.scheduleDate(work.scheduledDate), work.scheduledTime || 'To be confirmed', company],
      });
      return;
    }

    // Loaded lazily to avoid a file import cycle between the work and customer modules.
    const { CustomerService } = require('../customer/customer.service');
    const customers: any = this.moduleRef!.get(CustomerService, { strict: false });
    const pdf = await customers.generateCustomerCalendarSchedulePdf(work.customerId);
    const [sub, first] = await Promise.all([
      this.prisma.customerSubscription.findUnique({ where: { id: work.subscriptionId }, include: { plan: true } }),
      this.prisma.work.findFirst({
        where: { customerId: work.customerId, subscriptionId: work.subscriptionId },
        orderBy: { scheduledDate: 'asc' },
      }),
    ]);
    await whatsapp.sendCustomerEvent({
      eventKey: WHATSAPP_EVENT_KEYS.CALENDAR_PDF,
      customerId: work.customerId,
      subscriptionId: work.subscriptionId,
      idempotencyKey: eventKey,
      document: { buffer: pdf.buffer, filename: pdf.filename },
      params: [
        company,
        sub?.plan?.name || 'Subscription Plan',
        this.scheduleDate(sub?.startDate),
        this.scheduleDate(sub?.endDate),
        this.scheduleDate(first?.scheduledDate || sub?.startDate),
        this.scheduleDate(first?.scheduledDate || sub?.startDate),
        [customer?.assignedEmployeeRel?.firstName, customer?.assignedEmployeeRel?.lastName].filter(Boolean).join(' ') || 'To be assigned',
        await whatsapp.sellerName(WHATSAPP_EVENT_KEYS.CALENDAR_PDF),
      ],
    });
  }

  /** Active customer-side logins (not employees) that should receive notifications about a customer's work. */
  private async resolveCustomerRecipients(customerId: number): Promise<number[]> {
    const users = await this.prisma.user.findMany({
      where: { customerId, isActive: true, deletedAt: null, employee: null },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    return users.map((u) => u.id);
  }

  /**
   * Push a notification row that is already saved, then record the FCM outcome on that row.
   * "FCM_ACCEPTED" only means Firebase accepted the message for at least one device token;
   * it does not prove the device displayed it. Never throws, so a push failure can never roll
   * back or fail the task action that triggered it.
   */
  private async deliverWorkNotification(n: { id: number; userId: number; customerId: number; title: string; message: string; type: string; data: Record<string, any> }) {
    const tag = `[WORK_PUSH] type=${n.type} notificationId=${n.id} userId=${n.userId} workId=${n.data?.workId}`;
    if (!this.notificationService) {
      this.logger.warn(`${tag} status=SERVICE_UNAVAILABLE`);
      return;
    }
    let delivery: any = null;
    let error: string | null = null;
    try {
      const payload: Record<string, string> = {};
      for (const [k, v] of Object.entries(n.data)) {
        if (k !== 'type' && v != null && typeof v !== 'object') payload[k] = String(v);
      }
      delivery = await this.notificationService.sendPushNotification({
        existingNotificationId: n.id,
        userId: n.userId,
        customerId: n.customerId,
        title: n.title,
        body: n.message,
        type: n.type,
        data: payload,
      });
    } catch (err: any) {
      error = err?.message || 'push failed';
    }
    const status = error ? 'ERROR' : delivery?.status === 'DELIVERED' ? 'FCM_ACCEPTED' : delivery?.status || 'UNKNOWN';
    this.logger.log(`${tag} status=${status} accepted=${delivery?.fcm?.successCount ?? 0} failed=${delivery?.fcm?.failureCount ?? 0}${error ? ` error=${error}` : ''}`);
    try {
      await this.prisma.notification.update({
        where: { id: n.id },
        data: {
          data: {
            ...n.data,
            delivery: {
              status,
              fcmAccepted: delivery?.fcm?.successCount ?? 0,
              fcmFailed: delivery?.fcm?.failureCount ?? 0,
              fcmMessageIds: delivery?.fcm?.messageIds ?? [],
              error,
              attemptedAt: new Date().toISOString(),
            },
          },
        },
      });
    } catch (err: any) {
      this.logger.warn(`${tag} could_not_store_delivery_status: ${err?.message}`);
    }
  }

  /**
   * Update work details, dates, or basic metadata.
   */
  async update(
    scopedCustomerId: number | string | undefined,
    id: number | string,
    dto: UpdateWorkDto,
    employeeId?: number,
  ) {
    const numId = Number(id);
    let existing: any;
    if (employeeId) {
      existing = await this.prisma.work.findFirst({
        where: {
          id: numId,
          OR: [
            { assignedToId: employeeId },
            { editorId: employeeId },
            { tasks: { some: { assignedToId: employeeId } } },
            { team: { members: { some: { employeeId } } } },
            { team: { leaderId: employeeId } },
            ...(scopedCustomerId ? [{ customerId: Number(scopedCustomerId) }] : []),
          ],
        },
      });
    }
    if (!existing) {
      existing = await this.findOne(scopedCustomerId, numId);
    }
    if (employeeId && dto.status === WorkStatus.COMPLETED) {
      const assigned = await this.prisma.work.findFirst({ where: { id: numId, OR: [
        { assignedToId: employeeId }, { editorId: employeeId },
        { tasks: { some: { assignedToId: employeeId } } },
        { team: { members: { some: { employeeId } } } }, { team: { leaderId: employeeId } },
      ] }, select: { id: true } });
      if (!assigned) throw new ForbiddenException('Only an assigned employee can submit this work.');
    }
    if (dto.assignedToId) {
      const targetEmpId = Number(dto.assignedToId);
      const perm = await this.workPermissionService.getAllowedActivityTypesForEmployee(targetEmpId, existing.customerId);
      const normalizedType = normalizeActivityType(existing);
      if (!perm.isFullAccess && !perm.allowedTypes.has(normalizedType)) {
        throw new BadRequestException(
          `Cannot assign activity '${existing.title || normalizedType}' to employee #${targetEmpId}. Their role '${perm.role}' does not support '${normalizedType}'.`,
        );
      }
    }
    if (dto.editorId) {
      const targetEditorId = Number(dto.editorId);
      const perm = await this.workPermissionService.getAllowedActivityTypesForEmployee(targetEditorId, existing.customerId);
      if (!perm.isFullAccess && !perm.allowedTypes.has('REEL_EDIT')) {
        throw new BadRequestException(
          `Cannot assign editor role to employee #${targetEditorId}. Their role '${perm.role}' does not support Video Editing.`,
        );
      }
    }

    const updateData: any = {};
    if (dto.title !== undefined) updateData.title = dto.title;
    if (dto.notes !== undefined) updateData.notes = dto.notes;
    if (dto.outputUrl !== undefined) updateData.outputUrl = dto.outputUrl;
    if (dto.priority !== undefined) updateData.priority = dto.priority;
    if (dto.scheduledTime !== undefined) updateData.scheduledTime = dto.scheduledTime;
    if (dto.scheduledDate) updateData.scheduledDate = new Date(dto.scheduledDate);
    if (dto.assignedToId !== undefined) updateData.assignedToId = dto.assignedToId ? Number(dto.assignedToId) : null;
    if (dto.editorId !== undefined) updateData.editorId = dto.editorId ? Number(dto.editorId) : null;

    if (dto.status) {
      updateData.status = dto.status;
      if (dto.status === WorkStatus.COMPLETED && existing.status !== WorkStatus.COMPLETED) {
        updateData.completedAt = new Date();
      }
    }

    const submissionNotifications: Array<{ id: number; userId: number; customerId: number; title: string; message: string; type: string; data: Record<string, any> }> = [];
    const result = await this.prisma.$transaction(async (tx) => {
      if (employeeId && dto.status === WorkStatus.COMPLETED) {
        await tx.$queryRaw`SELECT id FROM "Work" WHERE id = ${numId} FOR UPDATE`;
        const current = await tx.work.findUniqueOrThrow({ where: { id: numId } });
        if (current.status === WorkStatus.CUSTOMER_REVIEW) {
          return tx.work.findUniqueOrThrow({ where: { id: numId }, include: { customer: true, assignedTo: true, editor: true, entitlement: true, tasks: true } });
        }
        if (current.status !== WorkStatus.IN_PROGRESS && current.status !== WorkStatus.REVISION_REQUESTED) {
          throw new BadRequestException('Start the task before submitting it.');
        }
        const recipients = await tx.user.findMany({ where: { customerId: current.customerId, isActive: true, deletedAt: null, employee: null }, orderBy: { id: 'asc' }, select: { id: true } });
        updateData.status = WorkStatus.CUSTOMER_REVIEW;
        updateData.submittedAt = new Date();
        delete updateData.completedAt;
        const work = await tx.work.update({ where: { id: numId }, data: updateData, include: { customer: true, assignedTo: true, editor: true, entitlement: true, tasks: true } });
        if (recipients.length === 0) {
          this.logger.error(`[CUSTOMER_RESOLUTION_FAILED] workId=${current.id} customerId=${current.customerId} no_active_customer_user`);
          return work;
        }
        const submittingEmployee = await tx.employee.findUnique({ where: { id: employeeId }, select: { firstName: true, lastName: true } });
        const employeeName = [submittingEmployee?.firstName, submittingEmployee?.lastName].filter(Boolean).join(' ') || 'your assigned employee';
        const eventKey = `TASK_COMPLETED:${current.id}:${work.submittedAt?.toISOString()}`;
        const completedTitle = 'Work Completed';
        const completedMessage = `${employeeName} has completed "${current.title}". Please review the completed work and provide your approval.`;
        for (const recipient of recipients) {
          const data = { workId: String(current.id), customerId: String(current.customerId), employeeId: String(employeeId), submittedAt: work.submittedAt?.toISOString(), eventKey };
          const notification = await tx.notification.create({ data: { customerId: current.customerId, userId: recipient.id, title: completedTitle, message: completedMessage, type: 'TASK_COMPLETED', data } });
          submissionNotifications.push({ id: notification.id, userId: recipient.id, customerId: current.customerId, title: completedTitle, message: completedMessage, type: 'TASK_COMPLETED', data });
        }
        return work;
      }
      // Handle quota transition if status changed to COMPLETED or CANCELLED
      if (dto.status === WorkStatus.COMPLETED && existing.status !== WorkStatus.COMPLETED && existing.entitlementId) {
        await tx.planEntitlement.update({
          where: { id: existing.entitlementId },
          data: {
            scheduledQty: { decrement: 1 },
            usedQty: { increment: 1 },
          },
        });
      } else if (dto.status === WorkStatus.CANCELLED && existing.status !== WorkStatus.CANCELLED && existing.entitlementId) {
        if (existing.status !== WorkStatus.COMPLETED) {
          await tx.planEntitlement.update({
            where: { id: existing.entitlementId },
            data: {
              scheduledQty: { decrement: 1 },
            },
          });
        }
      }

      return tx.work.update({
        where: { id: numId },
        data: updateData,
        include: {
          customer: true,
          assignedTo: true,
          editor: true,
          entitlement: true,
          tasks: true,
        },
      });
    });

    // Push only after the transaction has committed; FCM problems never undo the task status.
    for (const notification of submissionNotifications) {
      this.logger.log(`[TASK_SUBMISSION_SAVED] workId=${notification.data.workId} customerId=${notification.customerId} userId=${notification.userId} notificationId=${notification.id}`);
      await this.deliverWorkNotification(notification);
    }
    if (submissionNotifications.length === 0 && employeeId && dto.status === WorkStatus.COMPLETED && result.status === WorkStatus.CUSTOMER_REVIEW) {
      this.logger.log(`[TASK_SUBMISSION_SAVED] workId=${result.id} customerId=${result.customerId} notification=not_created_or_existing`);
    }
    this.emitRealtimeScheduleEvent(result.customerId, 'PLAN_SCHEDULE_UPDATED', {
      scheduleId: result.id,
      planId: result.subscriptionId,
      date: result.scheduledDate ? new Date(result.scheduledDate).toISOString().split('T')[0] : undefined,
    });

    if (dto.status === WorkStatus.CANCELLED && existing.status !== WorkStatus.CANCELLED) {
      this.notifySchedule(result, 'CANCELLED', { customer: true, staff: true });
    } else if (
      (dto.scheduledDate && new Date(dto.scheduledDate).getTime() !== new Date(existing.scheduledDate as any).getTime()) ||
      (dto.scheduledTime !== undefined && dto.scheduledTime !== existing.scheduledTime)
    ) {
      this.notifySchedule(result, 'UPDATED', { customer: true, staff: true });
    }
    if (result.assignedToId && result.assignedToId !== existing.assignedToId) {
      this.notificationService
        ?.sendWorkAssignmentNotification(result.assignedToId, result, Boolean(existing.assignedToId))
        .catch((err) => this.logger.warn(`Failed to send work assignment notification: ${err?.message}`));
    }

    // Notification 4: Employee Starts Work -> customer. Sent once per work (event key), after the status commit.
    if (
      this.notificationService &&
      existing.status !== WorkStatus.IN_PROGRESS &&
      dto.status === WorkStatus.IN_PROGRESS
    ) {
      try {
        const nameOf = (e: any) => [e?.firstName, e?.lastName].filter(Boolean).join(' ').trim();
        const actingEmployee = employeeId
          ? await this.prisma.employee.findUnique({ where: { id: employeeId }, select: { firstName: true, lastName: true } })
          : null;
        const employeeName = nameOf(actingEmployee) || nameOf(result.assignedTo) || 'your assigned specialist';
        const workTitle = result.title || 'Work Task';
        const eventKey = `TASK_STARTED:${result.id}`;
        const title = 'Work Started';
        const message = `Your assigned work "${workTitle}" has been started by ${employeeName}.`;
        const recipientIds = await this.resolveCustomerRecipients(result.customerId);
        if (recipientIds.length === 0) {
          this.logger.warn(`[WORK_PUSH] type=TASK_STARTED workId=${result.id} customerId=${result.customerId} status=NO_CUSTOMER_USER`);
        }
        for (const userId of recipientIds) {
          const duplicate = await this.prisma.notification.findFirst({
            where: { userId, type: 'TASK_STARTED', data: { path: ['eventKey'], equals: eventKey } },
            select: { id: true },
          });
          if (duplicate) continue;
          const data = { workId: String(result.id), customerId: String(result.customerId), employeeId: employeeId ? String(employeeId) : '', eventKey };
          const row = await this.prisma.notification.create({
            data: { customerId: result.customerId, userId, title, message, type: 'TASK_STARTED', data },
          });
          await this.deliverWorkNotification({ id: row.id, userId, customerId: result.customerId, title, message, type: 'TASK_STARTED', data });
        }
      } catch (err: any) {
        this.logger.warn(`Failed to dispatch TASK_STARTED notification (non-fatal): ${err?.message}`);
      }
    }

    // Notification 5: Level / Work Approved via update
    if (
      this.notificationService &&
      existing.status !== WorkStatus.COMPLETED &&
      dto.status === WorkStatus.COMPLETED
    ) {
      const staffUserIds = [result.assignedTo?.userId, result.editor?.userId].filter(Boolean) as number[];
      for (const uid of staffUserIds) {
        try {
          const existingNotifs = await this.prisma.notification.findMany({
            where: {
              userId: uid,
              type: 'LEVEL_APPROVED',
            },
            select: { data: true },
            take: 20,
            orderBy: { id: 'desc' },
          });
          const alreadyNotified = existingNotifs.some((n: any) => n.data?.workId === String(result.id));
          if (!alreadyNotified) {
            await this.notificationService.sendPushNotification({
              userId: uid,
              customerId: result.customerId,
              title: '✅ Level Approved',
              body: `Your submitted level for "${result.title}" has been approved by Admin.`,
              type: 'LEVEL_APPROVED',
              data: {
                type: 'WORK',
                workId: String(result.id),
                status: 'APPROVED',
              },
            });
            this.logger.log(`Dispatched LEVEL_APPROVED push notification to staff user #${uid} for work #${result.id}`);
          }
        } catch (err: any) {
          this.logger.warn(`Failed to send level approval push to staff user #${uid} (non-fatal): ${err?.message}`);
        }
      }
    }

    return result;
  }

  /**
   * Employee / Editor Submits Final Deliverable / Content Link
   */
  async submitWork(
    scopedCustomerId: number | string | undefined,
    id: number | string,
    dto: SubmitWorkDto,
    employeeUserId?: number | string,
  ) {
    const numId = Number(id);
    const existing = await this.findOne(scopedCustomerId, numId);

    const updated = await this.prisma.$transaction(async (tx) => {
      const work = await tx.work.update({
        where: { id: numId },
        data: {
          outputUrl: dto.outputUrl,
          notes: dto.notes ? `${existing.notes || ''}\n[Submission Notes]: ${dto.notes}`.trim() : existing.notes,
          status: WorkStatus.CUSTOMER_REVIEW,
          submittedAt: new Date(),
        },
        include: {
          customer: true,
          assignedTo: true,
          editor: true,
        },
      });

      // Update intermediate work tasks
      await tx.workTask.updateMany({
        where: { workId: numId, stepOrder: { in: [1, 2] } },
        data: { status: TaskStatus.COMPLETED },
      });

      // Notify customer for review
      const customerUser = await tx.user.findFirst({
        where: { customerId: work.customerId, isActive: true },
      });
      if (customerUser) {
        await tx.notification.create({
          data: {
            customerId: work.customerId,
            userId: customerUser.id,
            title: 'Content Ready for Review',
            message: `Deliverable for "${work.title}" has been submitted by your creative team. Please review and approve.`,
            type: 'WORK_SUBMITTED',
            data: { workId: work.id, outputUrl: work.outputUrl },
          },
        });
      }

      return work;
    });

    return {
      success: true,
      message: 'Work deliverable submitted for customer review.',
      work: updated,
    };
  }

  /**
   * Customer Approves Deliverable -> Completed & Consumes Quota
   */
  async approveWork(scopedCustomerId: number | string, id: number | string) {
    const numCustomerId = Number(scopedCustomerId);
    const numId = Number(id);
    const existing = await this.findOne(numCustomerId, numId);

    if (existing.status === WorkStatus.COMPLETED) {
      return { success: true, message: 'Work already approved and completed.', work: existing };
    }
    if (existing.status !== WorkStatus.CUSTOMER_REVIEW || !existing.submittedAt) {
      throw new BadRequestException('Only submitted work awaiting customer review can be approved.');
    }

    const approvalNotifications: Array<{ id: number; userId: number; customerId: number; title: string; message: string; type: string; data: Record<string, any> }> = [];
    const result = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.work.updateMany({ where: { id: numId, status: WorkStatus.CUSTOMER_REVIEW, submittedAt: existing.submittedAt }, data: { status: WorkStatus.COMPLETED } });
      if (claimed.count !== 1) throw new BadRequestException('This submission has already been reviewed or changed.');
      // 1. Mark COMPLETED
      const work = await tx.work.update({
        where: { id: numId },
        data: {
          status: WorkStatus.COMPLETED,
          approvedAt: new Date(),
          completedAt: new Date(),
        },
        include: {
          customer: true,
          assignedTo: true,
          editor: true,
          entitlement: true,
        },
      });

      // 2. Complete all tasks
      await tx.workTask.updateMany({
        where: { workId: numId },
        data: { status: TaskStatus.COMPLETED },
      });

      // 3. Consume quota (SCHEDULED -> CONSUMED: scheduledQty - 1, usedQty + 1)
      if (work.entitlementId) {
        await tx.planEntitlement.update({
          where: { id: work.entitlementId },
          data: {
            scheduledQty: { decrement: 1 },
            usedQty: { increment: 1 },
          },
        });
      }

      // 4. Save the "Task Approved" inbox rows for the employee(s) assigned to THIS work only
      //    (assignedTo and editor). Same transaction as the approval; the push is sent after commit.
      const customerName = work.customer?.companyName || work.customer?.name || 'Your customer';
      const approvedTitle = 'Task Approved';
      const approvedMessage = `${customerName} has approved your completed task "${work.title}".`;
      const staff = [
        { userId: work.assignedTo?.userId, employeeId: work.assignedTo?.id },
        { userId: work.editor?.userId, employeeId: work.editor?.id },
      ].filter((x) => x.userId) as Array<{ userId: number; employeeId: number }>;
      const seenUsers = new Set<number>();
      for (const member of staff) {
        if (seenUsers.has(member.userId)) continue;
        seenUsers.add(member.userId);
        const recipient = await tx.user.findUnique({ where: { id: member.userId }, select: { customerId: true } });
        if (!recipient?.customerId) continue;
        const data = {
          workId: String(work.id),
          customerId: String(work.customerId),
          employeeId: String(member.employeeId),
          approvedAt: work.approvedAt?.toISOString(),
          eventKey: `TASK_APPROVED:${work.id}:${work.approvedAt?.toISOString()}`,
        };
        const row = await tx.notification.create({
          data: { customerId: recipient.customerId, userId: member.userId, title: approvedTitle, message: approvedMessage, type: 'TASK_APPROVED', data },
        });
        approvalNotifications.push({ id: row.id, userId: member.userId, customerId: recipient.customerId, title: approvedTitle, message: approvedMessage, type: 'TASK_APPROVED', data });
      }

      return {
        success: true,
        message: 'Content approved successfully! Schedule is now completed.',
        work,
      };
    });

    // Push after commit; FCM failure never affects the approval itself.
    for (const notification of approvalNotifications) {
      await this.deliverWorkNotification(notification);
    }

    return result;
  }

  /**
   * Customer Requests Revision
   */
  async requestRevision(scopedCustomerId: number | string, id: number | string, dto: ReviewWorkDto) {
    const numCustomerId = Number(scopedCustomerId);
    const numId = Number(id);
    const existing = await this.findOne(numCustomerId, numId);

    if (!dto.feedback?.trim()) throw new BadRequestException('Revision feedback is required.');
    if (existing.status !== WorkStatus.CUSTOMER_REVIEW || !existing.submittedAt) {
      throw new BadRequestException('Only submitted work awaiting customer review can be revised.');
    }

    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.work.updateMany({ where: { id: numId, status: WorkStatus.CUSTOMER_REVIEW, submittedAt: existing.submittedAt }, data: { status: WorkStatus.REVISION_REQUESTED } });
      if (claimed.count !== 1) throw new BadRequestException('This submission has already been reviewed or changed.');
      const work = await tx.work.update({
        where: { id: numId },
        data: {
          status: WorkStatus.REVISION_REQUESTED,
          feedback: dto.feedback,
          revisionCount: { increment: 1 },
          notes: `${existing.notes || ''}\n[Revision #${existing.revisionCount + 1}]: ${dto.feedback}`.trim(),
        },
        include: {
          customer: true,
          assignedTo: true,
          editor: true,
        },
      });

      // Notify editor / assigned employee
      const staffUserIds = [work.editor?.userId, work.assignedTo?.userId].filter(Boolean) as number[];
      for (const uid of new Set(staffUserIds)) {
        const recipient = await tx.user.findUnique({ where: { id: uid }, select: { customerId: true } });
        if (!recipient?.customerId) continue;
        await tx.notification.create({
          data: {
            customerId: recipient.customerId,
            userId: uid,
            title: 'Revision Requested',
            message: `Customer requested revision on "${work.title}": "${dto.feedback}"`,
            type: 'REVISION_REQUESTED',
            data: { workId: work.id, feedback: dto.feedback, revisionCount: work.revisionCount },
          },
        });
      }

      return {
        success: true,
        message: 'Revision requested. Your editor has been notified with feedback.',
        work,
      };
    });
  }

  /**
   * Admin / Manager Assign Employee & Editor
   */
  async assignTeam(scopedCustomerId: number | string | undefined, id: number | string, dto: AssignWorkDto) {
    const numId = Number(id);
    const existing = await this.findOne(scopedCustomerId, numId);

    if (dto.assignedToId) {
      const targetEmpId = Number(dto.assignedToId);
      const perm = await this.workPermissionService.getAllowedActivityTypesForEmployee(targetEmpId, existing.customerId);
      const normalizedType = normalizeActivityType(existing);
      if (!perm.isFullAccess && !perm.allowedTypes.has(normalizedType)) {
        throw new BadRequestException(
          `Cannot assign activity '${existing.title || normalizedType}' to employee #${targetEmpId}. Their role '${perm.role}' does not support '${normalizedType}'.`,
        );
      }
    }
    if (dto.editorId) {
      const targetEditorId = Number(dto.editorId);
      const perm = await this.workPermissionService.getAllowedActivityTypesForEmployee(targetEditorId, existing.customerId);
      if (!perm.isFullAccess && !perm.allowedTypes.has('REEL_EDIT')) {
        throw new BadRequestException(
          `Cannot assign editor role to employee #${targetEditorId}. Their role '${perm.role}' does not support Video Editing.`,
        );
      }
    }

    const updateData: any = {};
    if (dto.assignedToId !== undefined) {
      updateData.assignedToId = dto.assignedToId ? Number(dto.assignedToId) : null;
    }
    if (dto.editorId !== undefined) {
      updateData.editorId = dto.editorId ? Number(dto.editorId) : null;
    }
    if (dto.teamId !== undefined) {
      updateData.teamId = dto.teamId ? Number(dto.teamId) : null;
    }

    if (existing.status === WorkStatus.SCHEDULED && (dto.assignedToId || dto.editorId)) {
      updateData.status = WorkStatus.ASSIGNED;
    }

    const updated = await this.prisma.work.update({
      where: { id: numId },
      data: updateData,
      include: {
        customer: true,
        assignedTo: true,
        editor: true,
        team: true,
      },
    });

    if (updated.assignedToId && updated.assignedToId !== existing.assignedToId) {
      this.notificationService
        ?.sendWorkAssignmentNotification(updated.assignedToId, updated, Boolean(existing.assignedToId))
        .catch((err) => this.logger.warn(`Failed to send work assignment notification: ${err?.message}`));
    }

    return {
      success: true,
      message: 'Staff successfully assigned to schedule.',
      work: updated,
    };
  }

  /**
   * Cancel Schedule & Release Reserved Quota
   */
  async cancelWork(scopedCustomerId: number | string | undefined, id: number | string) {
    const numId = Number(id);
    const existing = await this.findOne(scopedCustomerId, numId);

    if (existing.status === WorkStatus.CANCELLED) {
      return { success: true, message: 'Work already cancelled.', work: existing };
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.work.update({
        where: { id: numId },
        data: { status: WorkStatus.CANCELLED },
        include: {
          customer: true,
          entitlement: true,
        },
      });

      // Release reserved quota if it was not already completed
      if (existing.status !== WorkStatus.COMPLETED && existing.entitlementId) {
        await tx.planEntitlement.update({
          where: { id: existing.entitlementId },
          data: {
            scheduledQty: { decrement: 1 },
          },
        });
      }

      return {
        success: true,
        message: 'Schedule cancelled and plan quota reservation released.',
        work: updated,
      };
    });

    this.notifySchedule(existing, 'CANCELLED', { customer: true, staff: true });

    this.emitRealtimeScheduleEvent(existing.customerId, 'PLAN_SCHEDULE_DELETED', {
      scheduleId: existing.id,
      planId: existing.subscriptionId,
    });

    return result;
  }

  /**
   * Calendar query returning database-backed schedules
   */
  async getCalendar(
    scopedCustomerId?: number | string,
    query: {
      date?: string;
      dateFrom?: string;
      dateTo?: string;
      month?: number;
      year?: number;
      employeeId?: number | string;
      status?: WorkStatus;
    } = {},
  ) {
    const startTime = Date.now();
    const where: any = {};
    let numCustomerId = this.resolveCustomerId(scopedCustomerId);
    if (!numCustomerId && scopedCustomerId) {
      const rawStr = String(scopedCustomerId).trim();
      const byAttr = await this.prisma.customer.findFirst({
        where: {
          OR: [
            { domain: rawStr },
            { email: rawStr },
            { name: { equals: rawStr, mode: 'insensitive' } },
            { phone: rawStr },
          ],
          deletedAt: null,
        },
        select: { id: true },
      });
      if (byAttr) numCustomerId = byAttr.id;
    }

    let activeSubForCustomer: any = null;
    let activeSubIds: number[] = [];
    let activeSubs: any[] = [];
    if (numCustomerId) {
      activeSubs = await this.prisma.customerSubscription.findMany({
        where: {
          customerId: numCustomerId,
          deletedAt: null,
          status: SubscriptionStatus.ACTIVE,
          customer: { deletedAt: null, isDeleted: false, isActive: true },
        },
        orderBy: { createdAt: 'desc' },
        include: {
          plan: true,
          invoices: { include: { payments: true } },
          installments: { include: { paymentHistory: true } },
          payments: true,
        },
      });
      // The "current" plan is chosen by its date window, not by creation order.
      activeSubForCustomer = pickPrimarySubscription(activeSubs);
      activeSubIds = activeSubs.map((x: any) => x.id);

      // Strict Active Plan Rule:
      // If customer has no active subscription, return 0 schedules
      if (!activeSubForCustomer) {
        this.logger.log(`[CALENDAR_DEBUG]
authenticatedCustomerId: CUST-${numCustomerId}
requestedDate: ${query.date || 'ALL'}
activePlanId: NONE
subscriptionId: NONE
returnedSchedules: 0`);
        this.logger.log(
          `[CALENDAR_NO_ACTIVE_SUB] customerId: CUST-${numCustomerId} has no active plan. Returning 0 schedules.`,
        );
        return [];
      }

      // Filter exclusively by this customer's active subscription ID
      where.customerId = numCustomerId;
      where.subscriptionId = activeSubIds.length === 1 ? activeSubIds[0] : { in: activeSubIds };

      // Self-heal: any ACTIVE subscription with no calendar entries gets one generated
      // (idempotent; failures are recorded on the subscription so they can be retried).
      for (const sub of activeSubs) {
        await this.ensureCalendarForSubscription(numCustomerId, sub);
      }
    }

    if (query.employeeId && !isNaN(Number(query.employeeId))) {
      where.OR = [
        { assignedToId: Number(query.employeeId) },
        { editorId: Number(query.employeeId) },
      ];
    }

    if (query.status) {
      where.status = query.status;
    } else {
      where.status = { not: WorkStatus.CANCELLED };
    }

    let targetDateStr: string | undefined;
    let targetYear: number | undefined;
    let targetMonth: number | undefined;
    let targetDay: number | undefined;

    if (query.date) {
      targetDateStr = query.date.trim();
      const parts = targetDateStr.split('-').map(Number);
      if (parts.length === 3 && !parts.some(isNaN)) {
        const [y, m, day] = parts;
        targetYear = y;
        targetMonth = m;
        targetDay = day;
        // Expand query window by ±24 hours to ensure capturing any timezone-stored records
        const startWindow = new Date(Date.UTC(y, m - 1, day - 1, 0, 0, 0, 0));
        const endWindow = new Date(Date.UTC(y, m - 1, day + 1, 23, 59, 59, 999));
        where.scheduledDate = { gte: startWindow, lte: endWindow };
      } else {
        const d = new Date(query.date);
        if (!isNaN(d.getTime())) {
          targetYear = d.getFullYear();
          targetMonth = d.getMonth() + 1;
          targetDay = d.getDate();
          const startWindow = new Date(d.getTime() - 24 * 60 * 60 * 1000);
          const endWindow = new Date(d.getTime() + 24 * 60 * 60 * 1000);
          where.scheduledDate = { gte: startWindow, lte: endWindow };
        }
      }
    } else if (query.month && query.year) {
      const startOfMonth = new Date(Date.UTC(query.year, query.month - 1, 1, 0, 0, 0, 0));
      const endOfMonth = new Date(Date.UTC(query.year, query.month, 0, 23, 59, 59, 999));
      where.scheduledDate = { gte: startOfMonth, lte: endOfMonth };
    } else if (query.dateFrom || query.dateTo || (query as any).startDate || (query as any).endDate) {
      where.scheduledDate = {};
      const from = query.dateFrom || (query as any).startDate;
      const to = query.dateTo || (query as any).endDate;
      if (from) where.scheduledDate.gte = new Date(from);
      if (to) {
        const toDate = new Date(to);
        toDate.setHours(23, 59, 59, 999);
        where.scheduledDate.lte = toDate;
      }
    }

    this.logger.log(
      `[CALENDAR_QUERY] authenticatedCustomerId: CUST-${numCustomerId || scopedCustomerId} date: ${query.date || 'ALL'}`,
    );

    const queryStartTime = Date.now();
    const items = await this.prisma.work.findMany({
      where,
      orderBy: { scheduledDate: 'asc' },
      include: {
        customer: { select: { id: true, name: true, address: true, city: true, state: true } },
        team: { select: { name: true } },
        assignedTo: { select: { id: true, firstName: true, lastName: true } },
        editor: { select: { id: true, firstName: true, lastName: true } },
        entitlement: { select: { serviceName: true } },
        subscription: {
          select: {
            id: true,
            plan: { select: { name: true } },
          },
        },
      },
    });
    const queryEndTime = Date.now();

    this.logger.log(
      `[WORKS_CALENDAR_DB_DEBUG]\ncustomerId: ${numCustomerId || scopedCustomerId || 'ALL'}\ndate: ${query.date || 'ALL'}\nqueryStart: ${new Date(queryStartTime).toISOString()}\nqueryEnd: ${new Date(queryEndTime).toISOString()}\ndurationMs: ${queryEndTime - queryStartTime}\nrecordCount: ${items.length}`,
    );

    // Date-only precision filtering to strictly match target day without timezone shifts
    const filteredItems = (targetYear && targetMonth && targetDay)
      ? items.filter((w) => {
          if (!w.scheduledDate) return false;
          const raw = w.scheduledDate;
          const str = typeof raw === 'string' ? raw : (raw instanceof Date ? raw.toISOString() : String(raw));
          const datePart = str.includes('T') ? str.split('T')[0] : str.split(' ')[0];
          const [y, m, d] = datePart.split('-').map(Number);
          if (y === targetYear && m === targetMonth && d === targetDay) return true;

          const dateObj = new Date(w.scheduledDate);
          if (isNaN(dateObj.getTime())) return false;
          const isUtcMatch =
            dateObj.getUTCFullYear() === targetYear &&
            dateObj.getUTCMonth() + 1 === targetMonth &&
            dateObj.getUTCDate() === targetDay;
          const isLocalMatch =
            dateObj.getFullYear() === targetYear &&
            dateObj.getMonth() + 1 === targetMonth &&
            dateObj.getDate() === targetDay;
          return isUtcMatch || isLocalMatch;
        })
      : items;

    let gate: PaymentGate | null = null;
    if (numCustomerId && activeSubForCustomer) {
      const policy = await loadPartialPaymentPolicy(this.prisma, activeSubForCustomer.planId);
      gate = computePaymentGate(activeSubForCustomer, policy.calendarOnPartial);
    }
    const isFullyPaid = gate ? gate.fullyPaid : true;
    const unlockThresholdDate: Date | null = gate?.lockAfter ?? null;

    const result = filteredItems.map((w) => {
      const purchaseRef = w.subscriptionId
        ? `PUR-${String(w.subscriptionId).padStart(3, '0')}`
        : (w.subscription?.id ? `PUR-${String(w.subscription.id).padStart(3, '0')}` : `PUR-${String(w.customerId).padStart(3, '0')}`);
      const startTime = w.scheduledTime || '10:00 AM';
      const endTime = '11:00 AM';
      const prodName = w.entitlement?.serviceName || w.title || w.workType;
      const planName = w.subscription?.plan?.name || (activeSubForCustomer?.plan?.name ?? 'Active Plan');

      const schedDate = w.scheduledDate ? new Date(w.scheduledDate) : new Date();
      let isLocked = false;
      let lockMessage: string | undefined;

      if (numCustomerId && activeSubForCustomer) {
        if (!isFullyPaid && unlockThresholdDate && schedDate > unlockThresholdDate) {
          isLocked = true;
          lockMessage = 'The second installation schedule will be available after the remaining 50% second installment is completed.';
        }
      }
      const isSubExpired = activeSubForCustomer?.endDate ? new Date() > new Date(activeSubForCustomer.endDate) : false;
      const statusStr = (w.status || '').toString().toUpperCase();
      const canReschedule = !isLocked && (statusStr === 'SCHEDULED' || statusStr === 'PENDING') && !isSubExpired;
      const canRequestRework = !isLocked && (statusStr === 'COMPLETED' || statusStr === 'APPROVED' || statusStr === 'DONE');
      let reworkActionLabel = 'Request Rework';
      const titleLower = (w.title || '').toLowerCase();
      if (titleLower.includes('shoot')) reworkActionLabel = 'Request Re-shoot';
      else if (titleLower.includes('edit')) reworkActionLabel = 'Request Re-edit';
      else if (titleLower.includes('design')) reworkActionLabel = 'Request Re-design';
      else if (titleLower.includes('post') || titleLower.includes('publish')) reworkActionLabel = 'Request Re-post';

      const schedDateVal = w.scheduledDate
        ? (w.scheduledDate instanceof Date
            ? w.scheduledDate.toISOString().split('T')[0]
            : String(w.scheduledDate).split('T')[0])
        : null;

      const normalizedType = normalizeActivityType(w);

      return {
        id: String(w.id),
        activityId: String(w.id),
        customerId: String(w.customerId),
        customerName: w.customer?.name || 'Customer',
        purchaseId: purchaseRef,
        productName: isLocked ? 'Schedule Locked' : prodName,
        serviceName: isLocked ? 'Schedule Locked' : prodName,
        planName: planName,
        title: isLocked ? 'Schedule Locked' : w.title,
        scheduledDate: schedDateVal,
        scheduledAt: w.scheduledDate,
        scheduledTime: startTime,
        date: w.scheduledDate,
        scheduleDate: w.scheduledDate,
        time: startTime,
        startTime: startTime,
        endTime: endTime,
        type: isLocked ? 'LOCKED' : normalizedType,
        activityType: isLocked ? 'LOCKED' : normalizedType,
        workType: w.workType,
        status: isLocked ? 'LOCKED' : w.status,
        location: [w.customer?.address, w.customer?.city, w.customer?.state].filter(Boolean).join(', ') || null,
        canReschedule,
        canRequestRework,
        reworkActionLabel,
        isLocked,
        lockMessage,
        assignedToId: w.assignedToId,
        assignedEmployee: isLocked
          ? '—'
          : (w.assignedTo
              ? `${w.assignedTo.firstName} ${w.assignedTo.lastName}`.trim()
              : (w.editor
                  ? `${w.editor.firstName} ${w.editor.lastName}`.trim()
                  : (() => {
                      const t = (w.title || w.workType || '').toLowerCase();
                      if (t.includes('shoot') || t.includes('photo')) return 'Photographer';
                      if (t.includes('edit')) return 'Video Editor';
                      if (t.includes('post design') || t.includes('story design') || t.includes('design')) return 'Graphic Designer';
                      if (t.includes('post') || t.includes('publish')) return 'Social Media Manager';
                      return 'Creative Lead';
                    })())),
        assignedToName: isLocked
          ? '—'
          : (w.assignedTo
              ? `${w.assignedTo.firstName} ${w.assignedTo.lastName}`.trim()
              : 'Photographer'),
        editorId: w.editorId,
        editorName: isLocked ? '—' : (w.editor ? `${w.editor.firstName} ${w.editor.lastName}`.trim() : 'Video Editor'),
        team: w.team?.name || 'SSM Team A',
        notes: isLocked
          ? (lockMessage || 'Complete the remaining 50% payment to unlock your second installation schedule.')
          : (w.description || w.notes || `${w.title} deliverable`),
        outputUrl: isLocked ? null : w.outputUrl,
        feedback: isLocked ? null : w.feedback,
        revisionCount: isLocked ? 0 : w.revisionCount,
      };
    });

    // Detailed debug logs for calendar verification
    this.logger.log(`[CALENDAR_DATE_DEBUG]
requestedDate: ${query.date || 'ALL'}
returnedSchedules: ${result.length}`);

    this.logger.log(`[CALENDAR_DEBUG]
authenticatedCustomerId: ${numCustomerId ? `CUST-${numCustomerId}` : (scopedCustomerId || 'NONE')}
requestedDate: ${query.date || 'ALL'}
activePlanId: ${activeSubForCustomer?.planId ?? 'NONE'}
subscriptionId: ${activeSubForCustomer?.id ?? 'NONE'}
returnedSchedules: ${result.length}`);

    this.logger.log(`[CALENDAR_DEBUG]
DB schedules before filtering: ${items.length}`);

    this.logger.log(`[CALENDAR_DEBUG]
DB schedules after customer filter: ${numCustomerId ? items.filter(i => i.customerId === numCustomerId).length : items.length}`);

    this.logger.log(`[CALENDAR_DEBUG]
DB schedules after active-plan filter: ${activeSubForCustomer ? items.filter(i => i.subscriptionId === activeSubForCustomer.id).length : items.length}`);

    this.logger.log(`[CALENDAR_DEBUG]
DB schedules after date filter: ${filteredItems.length}`);

    this.logger.log(`[CALENDAR_DEBUG]
final response count: ${result.length}`);

    for (const item of result) {
      this.logger.log(`[CALENDAR_SCHEDULE_ITEM]
scheduleId: ${item.id}
customerId: CUST-${item.customerId}
planId: ${activeSubForCustomer?.planId ?? item.planName}
subscriptionId: ${item.purchaseId}
activityId: ${item.activityId}
activityType: ${item.activityType}
scheduledDate: ${item.scheduledDate}
status: ${item.status}`);
    }

    const duration = Date.now() - startTime;
    this.logger.log(
      `[CALENDAR_RESULT] count: ${result.length}`,
    );
    this.logger.log(
      `[API_PERFORMANCE] GET /works/calendar customerId=${scopedCustomerId} DB duration=${duration}ms total=${duration}ms`,
    );
    return result;
  }

  /**
   * Helper to resolve the best-matching employee ID from a team's member list
   * based on activity workType, title, description, or serviceName.
   */
  resolveTeamMemberForActivity(
    act: { workType?: string; title?: string; description?: string; serviceName?: string },
    members: Array<{
      employeeId: number;
      role?: string;
      employee?: {
        id: number;
        firstName?: string;
        lastName?: string;
        designation?: { name: string } | null;
        department?: { name: string } | null;
      };
    }>,
    leaderId?: number | null,
    roundRobinIndex: number = 0,
  ): number | null {
    // A team with no members at all can only hand work to its leader.
    if (!members || members.length === 0) {
      return leaderId || null;
    }

    // No fallback to "any member": an activity goes only to someone whose specialisation fits it.
    // When nobody fits, it stays unassigned (visible to the manager) instead of landing on the wrong role.
    return pickTeamMemberForType(normalizeActivityType(act), members, null, roundRobinIndex);
  }

  /**
   * True for sales / BPO / call-centre staff. They own the lead and the customer relationship,
   * but they do not do the production work, so activities must not be assigned to them.
   * Expects the employee loaded with SALES_CHECK_SELECT; anything else (null, no names) is "not sales".
   */
  private isSalesOrBpoEmployee(employee: any): boolean {
    if (!employee) return false;
    const roles = Array.isArray(employee.user?.userRoles)
      ? employee.user.userRoles.map((r: any) => r?.role?.name || '').join(' ')
      : '';
    return /BPO|SALES|TELECALL|TELESELL|CALL CENTER|CALL CENTRE/i.test(
      `${employee.department?.name || ''} ${employee.designation?.name || ''} ${roles}`,
    );
  }

  /**
   * Synchronize and assign all unassigned or team-less activities for a customer to the customer's assigned team.
   * Matches activities to team members based on their designation/specialization.
   *
   * Activities that were handed to the lead's sales / BPO owner (not on the team) and have not been started
   * are moved to a team member, together with the owner's still-pending steps. Started and finished work,
   * and people assigned by hand, are left alone.
   */
  async syncCustomerTeamWorkAssignments(
    customerId: number | string,
    teamId: number | string,
    txClient?: any,
  ): Promise<number> {
    const numCustomerId = Number(customerId);
    const numTeamId = Number(teamId);
    if (!numCustomerId || !numTeamId || isNaN(numCustomerId) || isNaN(numTeamId)) {
      return 0;
    }

    const prisma = txClient || this.prisma;

    const team = await prisma.team.findUnique({
      where: { id: numTeamId },
      include: {
        leader: { select: { id: true, firstName: true, lastName: true } },
        members: {
          include: {
            employee: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                designation: { select: { name: true } },
                department: { select: { name: true } },
              },
            },
          },
        },
      },
    });

    if (!team) {
      this.logger.warn(`syncCustomerTeamWorkAssignments: Team ${numTeamId} not found.`);
      return 0;
    }

    // People who may already hold this team's work: the members and the leader
    const teamPeopleIds = team.members
      .map((m: any) => m.employeeId)
      .concat(team.leaderId ? [team.leaderId] : []);

    // Find all works for this customer that are not cancelled and need assignment or team update,
    // or that are held by someone outside the team (checked below: only sales / BPO holders are moved)
    const unassignedWorks = await prisma.work.findMany({
      where: {
        customerId: numCustomerId,
        status: { not: WorkStatus.CANCELLED },
        OR: [
          { assignedToId: null },
          { teamId: null },
          { teamId: { not: numTeamId } },
          { assignedToId: { notIn: teamPeopleIds } },
          // Works not yet started whose steps are still open (steps are assigned by role, separately from the work)
          {
            status: { in: [WorkStatus.SCHEDULED, WorkStatus.ASSIGNED] },
            tasks: { some: { assignedToId: null } },
          },
        ],
        // Never hand out leftover work of deleted / cancelled / expired subscriptions
        AND: [ELIGIBLE_SUBSCRIPTION_WORK_WHERE],
      },
      include: { assignedTo: { select: { id: true, ...SALES_CHECK_SELECT } } },
      orderBy: { id: 'asc' },
    });

    if (unassignedWorks.length === 0) {
      return 0;
    }

    let updatedCount = 0;
    for (let i = 0; i < unassignedWorks.length; i++) {
      const work = unassignedWorks[i];
      const { assignedTo: previousAssignee, ...workRow } = work as any;

      const heldBySalesOwner =
        !!workRow.assignedToId &&
        !teamPeopleIds.includes(workRow.assignedToId) &&
        this.isSalesOrBpoEmployee(previousAssignee) &&
        (workRow.status === WorkStatus.SCHEDULED || workRow.status === WorkStatus.ASSIGNED);

      const teamPick = this.resolveTeamMemberForActivity(workRow, team.members, team.leaderId, i);
      const assignedEmpId = heldBySalesOwner
        ? teamPick || workRow.assignedToId
        : workRow.assignedToId || teamPick;

      const newStatus =
        workRow.status === WorkStatus.SCHEDULED && assignedEmpId
          ? WorkStatus.ASSIGNED
          : workRow.status;

      // Work row: left alone when it already matches (e.g. someone outside the team assigned by hand)
      const workChanged = !(
        workRow.teamId === numTeamId &&
        workRow.assignedToId === assignedEmpId &&
        workRow.status === newStatus
      );
      if (workChanged) {
        await prisma.work.update({
          where: { id: workRow.id },
          data: {
            teamId: numTeamId,
            assignedToId: assignedEmpId,
            status: newStatus,
          },
        });
        updatedCount++;
      }

      // Steps are matched by role, not by the work's person. A step that needs a role goes to a team member
      // with that role or stays open; a step that needs no role follows the work's assignee.
      // Steps still waiting on a sales owner move with the work; steps already moved on stay as they are.
      // Work that has already started or finished is not touched.
      const notStarted = workRow.status === WorkStatus.SCHEDULED || workRow.status === WorkStatus.ASSIGNED;
      const moveSalesOwnerSteps = heldBySalesOwner && assignedEmpId !== workRow.assignedToId;
      const openSteps = notStarted
        ? await prisma.workTask.findMany({
            where: {
              workId: workRow.id,
              OR: [
                { assignedToId: null },
                ...(moveSalesOwnerSteps
                  ? [{ assignedToId: workRow.assignedToId, status: TaskStatus.PENDING }]
                  : []),
              ],
            },
            select: { id: true, title: true, assignedToId: true },
            orderBy: { stepOrder: 'asc' },
          })
        : [];
      for (const step of openSteps) {
        const stepType = activityTypeForStep(step.title);
        const owner =
          stepType === null
            ? assignedEmpId
            : pickTeamMemberForType(stepType, team.members, assignedEmpId, i);
        if (owner !== step.assignedToId) {
          await prisma.workTask.update({ where: { id: step.id }, data: { assignedToId: owner } });
        }
      }
    }

    this.logger.log(
      `[WORK_ASSIGNMENT_SYNC] Customer ${numCustomerId}: Synced ${updatedCount} works to Team ${numTeamId} (${team.name}).`,
    );

    return updatedCount;
  }

  /**
   * Get scheduled calendar events assigned to a specific employee.
   * Matches strictly by:
   * 1. Direct work assignment (assignedToId === employeeId || editorId === employeeId)
   * 2. User ID match (assignedToId === employee.userId || editorId === employee.userId)
   * 3. Subtask assignment (tasks.some.assignedToId === employeeId || tasks.some.assignedToId === employee.userId)
   * 4. Customer direct assignment (customer.assignedEmployeeId === employeeId && assignedToId === null)
   *
   * Strict Isolation: Team members do NOT see other team members' activities.
   *
   * Timezone Normalization:
   * Evaluates date queries against UTC, local server, and IST (UTC+05:30) to prevent 1-day shifts.
   */
  async getEmployeeCalendar(
    employeeId: number,
    query: {
      date?: string;
      dateFrom?: string;
      dateTo?: string;
      month?: number;
      year?: number;
      status?: WorkStatus | string;
      customerId?: number;
      employeeId?: number;
      teamId?: number;
      workType?: string;
      search?: string;
    } = {},
  ) {
    const startTime = Date.now();
    const numEmployeeId = Number(employeeId);
    if (!numEmployeeId || isNaN(numEmployeeId)) {
      return [];
    }

    // Auto-sync unassigned team works if employee belongs to any teams
    try {
      const employeeTeams = await this.prisma.teamMember.findMany({
        where: { employeeId: numEmployeeId },
        select: { teamId: true },
      });
      const ledTeams = await this.prisma.team.findMany({
        where: { leaderId: numEmployeeId },
        select: { id: true },
      });
      const allMyTeamIds = Array.from(
        new Set([
          ...employeeTeams.map((t) => t.teamId),
          ...ledTeams.map((t) => t.id),
        ]),
      );

      if (allMyTeamIds.length > 0) {
        const customersWithUnassignedWorks = await this.prisma.customer.findMany({
          where: {
            deletedAt: null,
            isActive: true,
            assignedTeamId: { in: allMyTeamIds },
            works: {
              some: {
                status: { not: WorkStatus.CANCELLED },
                assignedToId: null,
              },
            },
          },
          select: { id: true, assignedTeamId: true },
        });

        for (const c of customersWithUnassignedWorks) {
          if (c.assignedTeamId) {
            await this.syncCustomerTeamWorkAssignments(c.id, c.assignedTeamId);
          }
        }
      }
    } catch (syncErr: any) {
      this.logger.warn(`Auto-sync team works in getEmployeeCalendar warning: ${syncErr?.message}`);
    }

    // Resolve employee details for complete relationship mapping
    const empRecord = this.prisma.employee?.findUnique
      ? await this.prisma.employee.findUnique({
          where: { id: numEmployeeId },
          select: { id: true, userId: true, firstName: true, lastName: true, customerId: true },
        })
      : (this.prisma.employee?.findFirst
          ? await this.prisma.employee.findFirst({
              where: { id: numEmployeeId },
              select: { id: true, userId: true, firstName: true, lastName: true, customerId: true },
            })
          : null);

    // Resolve employee role and allowed activity types for role-based visibility
    const { role: empRole, allowedTypes, isFullAccess, isProductionManager } =
      await this.workPermissionService.getAllowedActivityTypesForEmployee(
        numEmployeeId,
        (empRecord as any)?.customerId,
      );

    const empFullName = empRecord ? `${empRecord.firstName} ${empRecord.lastName}`.trim() : null;
    const tenantCustomerId = (empRecord as any)?.customerId;

    let where: any;

    if (isProductionManager) {
      // Production Manager is a supervisory role!
      // Must be able to see and manage production work across ALL employees and teams under the permitted organization/workspace.
      // Do NOT give Production Manager the same restricted task visibility as a normal Employee.
      where = {
        status: { not: WorkStatus.CANCELLED },
        ...(tenantCustomerId ? { customer: { id: { gt: 0 } } } : {}),
      };

      // Filter by specific customer if requested
      if (query.customerId) {
        where.customerId = Number(query.customerId);
      }

      // Filter by specific employee if requested
      if (query.employeeId) {
        const filterEmpId = Number(query.employeeId);
        where.OR = [
          { assignedToId: filterEmpId },
          { editorId: filterEmpId },
          { tasks: { some: { assignedToId: filterEmpId } } },
        ];
      }

      // Filter by specific team if requested
      if (query.teamId) {
        const filterTeamId = Number(query.teamId);
        const teamCond = [
          { teamId: filterTeamId },
          { customer: { assignedTeamId: filterTeamId } },
          { team: { members: { some: { teamId: filterTeamId } } } },
        ];
        if (where.OR) {
          where.AND = [{ OR: where.OR }, { OR: teamCond }];
          delete where.OR;
        } else {
          where.OR = teamCond;
        }
      }
    } else {
      // NORMAL EMPLOYEE:
      // Employee sees only:
      // - Their own assigned work
      // - Their permitted team work if existing business rules allow it
      // - Their assigned customers
      // - Their own task/status actions
      const orConditions: any[] = [
        { assignedToId: numEmployeeId },
        { editorId: numEmployeeId },
        { tasks: { some: { assignedToId: numEmployeeId } } },
      ];

      // Work.assignedToId, Work.editorId and WorkTask.assignedToId all reference Employee.id.
      // The login user id is a different id space, so it is never matched against them.

      // Direct 1-on-1 customer assignment fallback: activities belonging to customers directly assigned to this employee,
      // provided the activity is not explicitly assigned to a different staff member
      orConditions.push({
        customer: { assignedEmployeeId: numEmployeeId },
        assignedToId: null,
        editorId: null,
      });

      if (empFullName) {
        orConditions.push({
          customer: { assignedEmployee: { equals: empFullName, mode: 'insensitive' } },
          assignedToId: null,
          editorId: null,
        });
      }

      where = {
        OR: orConditions,
        status: { not: WorkStatus.CANCELLED },
      };

      if (query.customerId) {
        where.customerId = Number(query.customerId);
      }
    }

    if (query.status) {
      const qStatus = String(query.status).toUpperCase();
      if (qStatus === 'PENDING') {
        where.status = { in: [WorkStatus.SCHEDULED, WorkStatus.ASSIGNED] };
      } else if (qStatus === 'IN_PROGRESS') {
        where.status = { in: [WorkStatus.IN_PROGRESS, WorkStatus.PROCESSING] };
      } else if (qStatus === 'COMPLETED') {
        where.status = { in: [WorkStatus.COMPLETED, WorkStatus.APPROVED] };
      } else if (qStatus === 'BLOCKED') {
        where.status = 'BLOCKED' as any;
      } else if (Object.values(WorkStatus).includes(qStatus as any)) {
        where.status = qStatus as WorkStatus;
      }
    }

    if (query.workType) {
      where.workType = query.workType;
    }

    let targetDateStr: string | undefined;
    let targetYear: number | undefined;
    let targetMonth: number | undefined;
    let targetDay: number | undefined;

    if (query.date) {
      targetDateStr = query.date.trim();
      const parts = targetDateStr.split('-').map(Number);
      if (parts.length === 3 && !parts.some(isNaN)) {
        const [y, m, day] = parts;
        targetYear = y;
        targetMonth = m;
        targetDay = day;
        // Expand Prisma query window by +/- 1 day to capture UTC/IST timezone offsets
        const startWindow = new Date(Date.UTC(y, m - 1, day - 1, 0, 0, 0, 0));
        const endWindow = new Date(Date.UTC(y, m - 1, day + 1, 23, 59, 59, 999));
        where.scheduledDate = { gte: startWindow, lte: endWindow };
      } else {
        const d = new Date(query.date);
        if (!isNaN(d.getTime())) {
          targetYear = d.getFullYear();
          targetMonth = d.getMonth() + 1;
          targetDay = d.getDate();
          const startWindow = new Date(d.getTime() - 24 * 60 * 60 * 1000);
          const endWindow = new Date(d.getTime() + 24 * 60 * 60 * 1000);
          where.scheduledDate = { gte: startWindow, lte: endWindow };
        }
      }
    } else if (query.month && query.year) {
      targetYear = query.year;
      targetMonth = query.month;
      // Buffer by +/- 1 day on month edges to avoid timezone truncation
      const startOfMonth = new Date(Date.UTC(query.year, query.month - 1, 0, 0, 0, 0, 0));
      const endOfMonth = new Date(Date.UTC(query.year, query.month, 2, 23, 59, 59, 999));
      where.scheduledDate = { gte: startOfMonth, lte: endOfMonth };
    } else if (query.dateFrom || query.dateTo || (query as any).startDate || (query as any).endDate) {
      where.scheduledDate = {};
      const from = query.dateFrom || (query as any).startDate;
      const to = query.dateTo || (query as any).endDate;
      if (from) where.scheduledDate.gte = new Date(new Date(from).getTime() - 24 * 60 * 60 * 1000);
      if (to) {
        const toDate = new Date(to);
        toDate.setHours(23, 59, 59, 999);
        where.scheduledDate.lte = new Date(toDate.getTime() + 24 * 60 * 60 * 1000);
      }
    }

    // Keep tenant, customer, and subscription lifecycle checks at the database boundary.
    const activeTenantCustomerWhere = tenantCustomerId
      ? { customer: { id: { gt: 0 }, deletedAt: null, isActive: true } }
      : { customer: { deletedAt: null, isDeleted: false, isActive: true } };
    where.AND = [
      ...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
      activeTenantCustomerWhere,
      ELIGIBLE_SUBSCRIPTION_WORK_WHERE,
    ];

    const items = await this.prisma.work.findMany({
      where,
      orderBy: { scheduledDate: 'asc' },
      include: {
        customer: {
          select: {
            id: true,
            name: true,
            companyName: true,
            address: true,
            city: true,
            state: true,
            assignedEmployeeId: true,
            assignedEmployee: true,
            assignedTeamId: true,
            assignedTeam: {
              select: { id: true, name: true },
            },
            socialMediaHandlers: {
              take: 5,
              select: { platform: true, accountName: true, accountUrl: true, status: true },
            },
          },
        },
        team: {
          select: {
            id: true,
            name: true,
            leaderId: true,
            members: {
              select: {
                employeeId: true,
                employee: {
                  select: { id: true, firstName: true, lastName: true },
                },
              },
            },
          },
        },
        assignedTo: { select: { id: true, firstName: true, lastName: true } },
        editor: { select: { id: true, firstName: true, lastName: true } },
        entitlement: { select: { serviceName: true } },
        subscription: {
          select: {
            id: true,
            plan: { select: { name: true } },
          },
        },
        tasks: {
          select: { id: true, title: true, status: true, stepOrder: true, assignedToId: true, notes: true, createdAt: true },
          orderBy: { stepOrder: 'asc' },
        },
      },
    });

    // Timezone normalization helpers: check Direct String, UTC, Server Local, and IST (+05:30)
    const matchesTargetDate = (dateVal: any, tY: number, tM: number, tD: number): boolean => {
      if (!dateVal) return false;
      const rawStr = typeof dateVal === 'string' ? dateVal : (dateVal instanceof Date ? dateVal.toISOString() : String(dateVal));
      const datePart = rawStr.includes('T') ? rawStr.split('T')[0] : rawStr.split(' ')[0];
      const [sy, sm, sd] = datePart.split('-').map(Number);
      if (sy === tY && sm === tM && sd === tD) return true;

      const d = new Date(dateVal);
      if (isNaN(d.getTime())) return false;

      // UTC match
      if (d.getUTCFullYear() === tY && d.getUTCMonth() + 1 === tM && d.getUTCDate() === tD) return true;
      // Local server match
      if (d.getFullYear() === tY && d.getMonth() + 1 === tM && d.getDate() === tD) return true;
      // IST match (UTC + 05:30)
      const istDate = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
      if (istDate.getUTCFullYear() === tY && istDate.getUTCMonth() + 1 === tM && istDate.getUTCDate() === tD) return true;

      return false;
    };

    const matchesTargetMonth = (dateVal: any, tY: number, tM: number): boolean => {
      if (!dateVal) return false;
      const rawStr = typeof dateVal === 'string' ? dateVal : (dateVal instanceof Date ? dateVal.toISOString() : String(dateVal));
      const datePart = rawStr.includes('T') ? rawStr.split('T')[0] : rawStr.split(' ')[0];
      const [sy, sm] = datePart.split('-').map(Number);
      if (sy === tY && sm === tM) return true;

      const d = new Date(dateVal);
      if (isNaN(d.getTime())) return false;

      // UTC match
      if (d.getUTCFullYear() === tY && d.getUTCMonth() + 1 === tM) return true;
      // Local server match
      if (d.getFullYear() === tY && d.getMonth() + 1 === tM) return true;
      // IST match (UTC + 05:30)
      const istDate = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
      if (istDate.getUTCFullYear() === tY && istDate.getUTCMonth() + 1 === tM) return true;

      return false;
    };

    // Filter items according to queried date / month
    let filteredItems = items;
    if (targetYear && targetMonth && targetDay) {
      filteredItems = items.filter((w) => matchesTargetDate(w.scheduledDate, targetYear!, targetMonth!, targetDay!));
    } else if (targetYear && targetMonth) {
      filteredItems = items.filter((w) => matchesTargetMonth(w.scheduledDate, targetYear!, targetMonth!));
    }

    const formatScheduleDate = (dateVal: any, explicitTarget?: string): string => {
      if (explicitTarget && /^\d{4}-\d{2}-\d{2}$/.test(explicitTarget)) {
        const [y, m, d] = explicitTarget.split('-').map(Number);
        if (matchesTargetDate(dateVal, y, m, d)) {
          return explicitTarget;
        }
      }
      if (!dateVal) return '';
      const rawStr = typeof dateVal === 'string' ? dateVal : (dateVal instanceof Date ? dateVal.toISOString() : String(dateVal));
      const directPart = rawStr.includes('T') ? rawStr.split('T')[0] : rawStr.split(' ')[0];
      if (/^\d{4}-\d{2}-\d{2}$/.test(directPart)) {
        return directPart;
      }
      const d = new Date(dateVal);
      if (isNaN(d.getTime())) return '';
      const istDate = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
      const y = istDate.getUTCFullYear();
      const m = String(istDate.getUTCMonth() + 1).padStart(2, '0');
      const day = String(istDate.getUTCDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    };

    // Live staff per customer, used to vet the customer's free-text assignee below.
    const liveStaffByCustomer = await this.getLiveStaffForCustomerNames(items);

    // The customer's free-text `assignedEmployee` survives an employee's deletion
    // (only the FK is nulled), so keep it only while it still names a live employee.
    const normName = (v: string) => v.trim().toLowerCase().replace(/\s+/g, ' ');
    const liveCustomerAssigneeName = (w: (typeof items)[number]): string | null => {
      const stored = (w.customer?.assignedEmployee || '').trim();
      if (!stored) return null;
      if (w.customer?.assignedEmployeeId) return stored; // FK still points at a live employee
      const isLive = (liveStaffByCustomer.get(w.customerId) ?? []).some((s) =>
        [`${s.firstName} ${s.lastName}`, s.firstName, s.lastName].some((n) => normName(n) === normName(stored)),
      );
      return isLive ? stored : null;
    };

    const mapped = filteredItems.map((w) => {
      const purchaseRef = w.subscriptionId
        ? `PUR-${String(w.subscriptionId).padStart(3, '0')}`
        : (w.subscription?.id ? `PUR-${String(w.subscription.id).padStart(3, '0')}` : `PUR-${String(w.customerId).padStart(3, '0')}`);
      const startTime = w.scheduledTime || null;
      // Work stores only its scheduled start time; do not invent an end time.
      const endTime = null;
      const prodName = w.entitlement?.serviceName || w.title || w.workType;
      const planName = w.subscription?.plan?.name || 'Active Plan';

      const schedDateVal = w.scheduledDate ? formatScheduleDate(w.scheduledDate, targetDateStr) : null;

      const customerLocation = [w.customer?.address, w.customer?.city, w.customer?.state]
        .filter(Boolean)
        .join(', ') || null;

      const assignedEmpList: string[] = [];
      if (w.assignedTo) {
        const atName = `${w.assignedTo.firstName} ${w.assignedTo.lastName}`.trim();
        if (atName) assignedEmpList.push(atName);
      }
      if (w.editor) {
        const edName = `${w.editor.firstName} ${w.editor.lastName}`.trim();
        if (edName && !assignedEmpList.includes(edName)) assignedEmpList.push(edName);
      }
      if (w.team?.members) {
        for (const tm of w.team.members) {
          if (tm.employee) {
            const memberName = `${tm.employee.firstName} ${tm.employee.lastName}`.trim();
            if (memberName && !assignedEmpList.includes(memberName)) assignedEmpList.push(memberName);
          }
        }
      }

      const assignedEmpName = w.assignedTo
        ? `${w.assignedTo.firstName} ${w.assignedTo.lastName}`.trim()
        : (w.editor
            ? `${w.editor.firstName} ${w.editor.lastName}`.trim()
            : (liveCustomerAssigneeName(w) || (empRecord && w.customer?.assignedEmployeeId === numEmployeeId ? `${empRecord.firstName} ${empRecord.lastName}`.trim() : 'Staff')));

      const smHandler = w.customer?.socialMediaHandlers?.[0];
      const platform = smHandler?.platform || 'Instagram';
      const smAccount = smHandler?.accountName
        ? `${platform} — @${smHandler.accountName}`
        : (w.customer?.name ? `@${w.customer.name.toLowerCase().replace(/\s+/g, '')}` : 'Instagram');

      const normalizedType = normalizeActivityType(w);

      return {
        id: String(w.id),
        activityId: String(w.id),
        customerId: String(w.customerId),
        companyName: w.customer?.companyName || w.customer?.name || 'Customer Workspace',
        businessName: w.customer?.companyName || w.customer?.name || 'Customer Workspace',
        customerName: w.customer?.name || 'Customer',
        customerBusiness: w.customer?.companyName || w.customer?.name || 'Customer Workspace',
        purchaseId: purchaseRef,
        productName: prodName,
        serviceName: prodName,
        planName: planName,
        title: w.title,
        description: w.description || w.notes || null,
        priority: w.priority || null,
        scheduledDate: schedDateVal,
        scheduledAt: w.scheduledDate,
        scheduledTime: startTime,
        date: schedDateVal || w.scheduledDate,
        scheduleDate: schedDateVal || w.scheduledDate,
        time: startTime,
        startTime: startTime,
        endTime: endTime,
        type: normalizedType,
        activityType: normalizedType,
        workType: w.workType,
        status: w.status,
        location: customerLocation,
        canReschedule: false,
        canRequestRework: false,
        reworkActionLabel: null,
        isLocked: false,
        lockMessage: null,
        assignedToId: w.assignedToId || (w.customer?.assignedEmployeeId === numEmployeeId ? numEmployeeId : null),
        assignedEmployee: assignedEmpName,
        assignedToName: assignedEmpName,
        assignedEmployees: assignedEmpList.length > 0 ? assignedEmpList : (assignedEmpName ? [assignedEmpName] : []),
        editorId: w.editorId,
        editorName: w.editor ? `${w.editor.firstName} ${w.editor.lastName}`.trim() : null,
        teamId: w.teamId || w.customer?.assignedTeamId || null,
        team: w.team?.name || w.customer?.assignedTeam?.name || null,
        assignedTeam: w.team?.name || w.customer?.assignedTeam?.name || null,
        notes: w.notes || w.description || null,
        outputUrl: w.outputUrl,
        feedback: w.feedback,
        revisionCount: w.revisionCount,
        approvedAt: w.approvedAt,
        submittedAt: w.submittedAt,
        socialMediaAccount: smAccount,
        platform: platform,
        tasks: w.tasks || [],
        durationDays: w.tasks?.length ? w.tasks.length : (w.workType === 'REEL' || w.workType === 'REELS_SHOOT' || w.workType === 'SHOOT' ? 3 : 1),
      };
    });

    // Role-based visibility. An activity shows when the employee's role supports the activity itself, or when a
    // step assigned to this employee needs a role they have (or no role). Without the second check, an editor
    // given "Video Editing & Color Grading" on a work typed as a post would never see their own step.
    const stepFitsRole = (step: { title?: string | null }): boolean => {
      const stepType = activityTypeForStep(step.title);
      return stepType === null || allowedTypes.has(stepType);
    };
    const result = isFullAccess
      ? mapped
      : mapped.filter(
          (item) =>
            allowedTypes.has(item.activityType) ||
            (item.tasks as Array<{ title?: string | null; assignedToId?: number | null }>).some(
              (step) => step.assignedToId === numEmployeeId && stepFitsRole(step),
            ),
        );

    this.logger.log(`[EMPLOYEE_CALENDAR_ROLE_FILTER]
employeeId: ${employeeId}
role: ${empRole}
isFullAccess: ${isFullAccess}
allowedTypes: ${Array.from(allowedTypes).join(', ')}
beforeFilter: ${mapped.length}
afterFilter: ${result.length}`);

    this.logger.log(`[EMPLOYEE_CALENDAR_DEBUG]
employeeId: ${employeeId}
selectedDate: ${targetDateStr || 'ALL'}
month: ${query.month || 'ALL'}
year: ${query.year || 'ALL'}
returnedCount: ${result.length}
durationMs: ${Date.now() - startTime}`);

    for (const item of result) {
      this.logger.log(`[EMPLOYEE_CALENDAR_ITEM]
activityId: ${item.id}
purchaseId: ${item.purchaseId}
customer: ${item.customerName}
type: ${item.activityType}
scheduledDate: ${item.scheduledDate}
time: ${item.time}
status: ${item.status}
assignedEmployee: ${item.assignedEmployee}`);
    }

    return result;
  }

  /**
   * Live staff per customer, used to vet a customer's free-text `assignedEmployee`.
   * Only customers whose name would be shown without a live FK are looked up.
   * If the lookup fails, the map is empty, so no stale name is shown.
   */
  private async getLiveStaffForCustomerNames(
    items: Array<{ customerId: number; assignedTo: unknown; editor: unknown; customer?: any }>,
  ): Promise<Map<number, Array<{ firstName: string; lastName: string }>>> {
    const byCustomer = new Map<number, Array<{ firstName: string; lastName: string }>>();
    const customerIds = Array.from(
      new Set(
        items
          .filter((w) => !w.assignedTo && !w.editor && !w.customer?.assignedEmployeeId && w.customer?.assignedEmployee)
          .map((w) => w.customerId),
      ),
    );
    if (customerIds.length === 0) return byCustomer;

    try {
      const staff = await this.prisma.employee.findMany({
        where: { customerId: { in: customerIds } },
        select: { customerId: true, firstName: true, lastName: true },
      });
      for (const s of staff) {
        const list = byCustomer.get(s.customerId) ?? [];
        list.push({ firstName: s.firstName, lastName: s.lastName });
        byCustomer.set(s.customerId, list);
      }
    } catch (err: any) {
      this.logger.warn(`Live staff lookup for calendar assignee names failed: ${err?.message}`);
    }
    return byCustomer;
  }

  /**
   * Get production dashboard metrics for supervisory Production Manager.
   * Derives real metrics strictly from the shared Work/Calendar records.
   */
  async getProductionMetrics(
    employeeId: number,
    query: {
      customerId?: number;
      employeeId?: number;
      teamId?: number;
      date?: string;
      dateFrom?: string;
      dateTo?: string;
      month?: number;
      year?: number;
    } = {},
  ) {
    const works = await this.getEmployeeCalendar(employeeId, query);

    const total = works.length;
    let pending = 0;
    let inProgress = 0;
    let completed = 0;
    let blocked = 0;
    let today = 0;
    let overdue = 0;

    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    for (const w of works) {
      const s = String(w.status || '').toUpperCase();
      if (s === 'COMPLETED' || s === 'APPROVED') {
        completed++;
      } else if (s === 'IN_PROGRESS' || s === 'PROCESSING') {
        inProgress++;
      } else if (s === 'BLOCKED') {
        blocked++;
      } else {
        pending++;
      }

      const itemDate = w.scheduledDate || (typeof w.date === 'string' ? w.date.split('T')[0] : '');
      if (itemDate === todayStr) {
        today++;
      }

      if (itemDate && itemDate < todayStr && s !== 'COMPLETED' && s !== 'APPROVED' && s !== 'CANCELLED') {
        overdue++;
      }
    }

    return {
      total,
      pending,
      inProgress,
      completed,
      blocked,
      today,
      overdue,
    };
  }

  /**
   * Get filter options (customers, employees, teams, statuses) for Production Manager dashboard.
   */
  async getProductionFilterOptions(employeeId: number) {
    const works = await this.getEmployeeCalendar(employeeId, {});
    const customerMap = new Map<number, string>();
    const employeeMap = new Map<number, string>();
    const teamMap = new Map<number, string>();

    for (const w of works) {
      if (w.customerId && w.customerName) {
        customerMap.set(Number(w.customerId), w.customerName);
      }
      if (w.assignedToId && w.assignedEmployee) {
        employeeMap.set(Number(w.assignedToId), w.assignedEmployee);
      }
      if (w.editorId && w.editorName) {
        employeeMap.set(Number(w.editorId), w.editorName);
      }
      if (w.assignedTeam) {
        const tId = Number(w.teamId || 0);
        if (tId > 0) {
          teamMap.set(tId, w.assignedTeam);
        }
      }
    }

    const numEmployeeId = Number(employeeId);
    const emp = await this.prisma.employee.findUnique({
      where: { id: numEmployeeId },
      select: { customerId: true },
    });

    if (emp?.customerId) {
      const allEmps = await this.prisma.employee.findMany({
        where: { customerId: emp.customerId, status: 'ACTIVE' },
        select: { id: true, firstName: true, lastName: true },
      });
      for (const e of allEmps) {
        const name = `${e.firstName} ${e.lastName}`.trim();
        if (name && !employeeMap.has(e.id)) {
          employeeMap.set(e.id, name);
        }
      }

      const allTeams = await this.prisma.team.findMany({
        where: { customerId: emp.customerId, isActive: true },
        select: { id: true, name: true },
      });
      for (const t of allTeams) {
        if (t.name && !teamMap.has(t.id)) {
          teamMap.set(t.id, t.name);
        }
      }

      const allCustomers = await this.prisma.customer.findMany({
        where: { deletedAt: null, isActive: true },
        select: { id: true, name: true, companyName: true },
        take: 100,
      });
      for (const c of allCustomers) {
        const name = c.companyName || c.name;
        if (name && !customerMap.has(c.id)) {
          customerMap.set(c.id, name);
        }
      }
    }

    return {
      customers: Array.from(customerMap.entries()).map(([id, name]) => ({ id, name })),
      employees: Array.from(employeeMap.entries()).map(([id, name]) => ({ id, name })),
      teams: Array.from(teamMap.entries()).map(([id, name]) => ({ id, name })),
      statuses: ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'BLOCKED'],
    };
  }

  /**
   * Resolve employee record ID for a user by user ID or email.
   * Checks token payload, user.employee relation, userId, id, email, and phone.
   */
  async resolveEmployeeIdForUser(user: any): Promise<number | null> {
    if (!user) return null;
    if (user.employee?.id) return Number(user.employee.id);
    if (user.employeeId) return Number(user.employeeId);

    const rawId = Number(user.id);
    const email = user.email ? String(user.email).trim().toLowerCase() : undefined;
    const phone = user.phone ? String(user.phone).trim() : undefined;

    const orConditions: any[] = [];
    if (!isNaN(rawId) && rawId > 0) {
      // Match the user's linked employee only. Never compare the user id with Employee.id.
      orConditions.push({ userId: rawId });
    }
    if (email) {
      orConditions.push({ email: { equals: email, mode: 'insensitive' } });
    }
    if (phone) {
      orConditions.push({ phone });
    }

    if (orConditions.length === 0) return null;

    const employee = await this.prisma.employee.findFirst({
      where: { OR: orConditions },
      select: { id: true },
    });
    return employee?.id ?? null;
  }

  /**
   * Get detailed plan service quotas and live usage breakdown for Customer / Admin
   */
  async getCustomerUsage(customerId: number | string) {
    const numCustomerId = Number(customerId);
    const plan = await this.getActivePlanDirect(numCustomerId);

    const entitlements = await this.prisma.planEntitlement.findMany({
      where: { customerId: numCustomerId },
      orderBy: { id: 'asc' },
    });

    const serviceQuotas = entitlements.map((e) => ({
      id: e.id,
      serviceName: e.serviceName,
      totalQty: e.totalQty,
      usedQty: e.usedQty,
      scheduledQty: e.scheduledQty,
      remainingQty: Math.max(0, e.totalQty - (e.usedQty + e.scheduledQty)),
      validUntil: e.validUntil || plan?.endDate,
    }));

    const totalLimit = entitlements.reduce((acc, e) => acc + (e.totalQty || 0), 0);
    const totalUsed = entitlements.reduce((acc, e) => acc + (e.usedQty || 0), 0);
    const totalRemaining = Math.max(0, totalLimit - totalUsed);

    return {
      planName: plan?.planName ?? 'Active Plan',
      planCode: plan?.planCode ?? 'CUSTOM',
      billingCycle: plan?.billingCycle,
      startDate: plan?.startDate,
      endDate: plan?.endDate,
      status: plan?.status,
      price: plan?.price,
      isExpired: plan?.isExpired ?? false,
      services: serviceQuotas,
      totalLimit,
      totalUsed,
      totalRemaining,
    };
  }

  /**
   * Automatically generate plan deliverable schedules dynamically according to the customer's PURCHASED PLAN.
   * Core Business Rules:
   * 1. 1 Reel = 1 Week workflow.
   * 2. Each Reel produces 3 activities:
   *    - Shoot: startDate + (reelIndex * 7 days)
   *    - Editing: shootDate + 2 days
   *    - Post: shootDate + 4 days
   * 3. Total activities = reelCount * 3 (e.g. 1 Reel = 3, 4 Reels = 12, 8 Reels = 24, 12 Reels = 36).
   * 4. Idempotency: Does NOT create duplicate schedules if already processed.
   * 5. Expiry guard: Bounded within subscription.endDate.
   */
  /**
   * Public entry point for calendar generation. Wraps the generator so that a failure
   * is never silent: the subscription is marked FAILED (retryable by the self-heal on
   * calendar read, the admin retry/backfill endpoint) and the error is logged.
   */
  async generatePlanSchedules(customerId: number | string, subscriptionId?: number | string) {
    const subIdNum = subscriptionId != null && !isNaN(Number(subscriptionId)) ? Number(subscriptionId) : null;
    try {
      const res: any = await this.generatePlanSchedulesInner(customerId, subscriptionId);
      if (res && res.success && res.createdCount === 0 && /No deliverable quotas/i.test(res.message || '') && subIdNum) {
        this.logger.warn(`[CALENDAR_GEN] sub=${subIdNum} purchased plan has no deliverable quotas; marking NO_DELIVERABLES`);
        await this.markCalendarStatus(subIdNum, 'NO_DELIVERABLES');
      } else if (res && res.success && res.createdCount > 0) {
        this.logger.log(`[CALENDAR_GEN] sub=${subIdNum ?? 'auto'} generated ${res.createdCount} schedule(s)`);
      }
      return res;
    } catch (e: any) {
      this.logger.error(`[CALENDAR_GEN_FAILED] customer=${customerId} sub=${subIdNum ?? 'auto'}: ${e?.message}`);
      if (subIdNum) await this.markCalendarStatus(subIdNum, 'FAILED');
      throw e;
    }
  }

  private async markCalendarStatus(subscriptionId: number, status: string) {
    try {
      await this.prisma.customerSubscription.updateMany({
        where: { id: subscriptionId, calendarGenerationStatus: { not: 'CANCELLED' } },
        data: { calendarGenerationStatus: status },
      });
    } catch (e: any) {
      this.logger.warn(`[CALENDAR_GEN] could not record status ${status} for sub ${subscriptionId}: ${e?.message}`);
    }
  }

  /**
   * Idempotent "make sure this ACTIVE subscription has its calendar" used by the
   * calendar read path, the retry endpoint and the backfill. Never touches an existing
   * schedule: it only generates when the subscription has zero non-cancelled works,
   * and honours the partial-payment calendar policy.
   */
  async ensureCalendarForSubscription(
    customerId: number,
    sub: any,
  ): Promise<{ subscriptionId: number; action: 'EXISTS' | 'GENERATED' | 'SKIPPED' | 'FAILED'; reason?: string; created?: number }> {
    const subscriptionId = sub.id;
    if (sub.status !== SubscriptionStatus.ACTIVE) return { subscriptionId, action: 'SKIPPED', reason: 'NOT_ACTIVE' };
    if (sub.calendarGenerationStatus === 'CANCELLED') return { subscriptionId, action: 'SKIPPED', reason: 'CANCELLED' };
    if (sub.calendarGenerationStatus === 'NO_DELIVERABLES') return { subscriptionId, action: 'SKIPPED', reason: 'NO_DELIVERABLES' };

    const existing = await this.prisma.work.count({
      where: { customerId, subscriptionId, status: { not: WorkStatus.CANCELLED } },
    });
    if (existing > 0) return { subscriptionId, action: 'EXISTS' };

    try {
      const full = sub.invoices && sub.installments && sub.payments
        ? sub
        : await this.prisma.customerSubscription.findUnique({
            where: { id: subscriptionId },
            include: { invoices: { include: { payments: true } }, installments: { include: { paymentHistory: true } }, payments: true },
          });
      const policy = await loadPartialPaymentPolicy(this.prisma, sub.planId);
      const gate = computePaymentGate(full || sub, policy.calendarOnPartial);
      if (!gate.fullyPaid && !policy.calendarOnPartial && gate.basis !== 'INSTALLMENTS') {
        return { subscriptionId, action: 'SKIPPED', reason: 'AWAITING_PAYMENT_PER_POLICY' };
      }
      const res: any = await this.generatePlanSchedules(customerId, subscriptionId);
      if (res?.success && res.createdCount > 0) return { subscriptionId, action: 'GENERATED', created: res.createdCount };
      return { subscriptionId, action: 'SKIPPED', reason: res?.message || 'NOTHING_GENERATED' };
    } catch (e: any) {
      return { subscriptionId, action: 'FAILED', reason: e?.message };
    }
  }

  private async generatePlanSchedulesInner(customerId: number | string, subscriptionId?: number | string) {
    const numCustomerId = Number(customerId);
    if (!numCustomerId || isNaN(numCustomerId)) {
      throw new BadRequestException('Valid customer context required');
    }

    // 1. Resolve target subscription
    let targetSub: any = null;
    if (subscriptionId && !isNaN(Number(subscriptionId)) && Number(subscriptionId) > 0) {
      targetSub = await this.prisma.customerSubscription.findUnique({
        where: { id: Number(subscriptionId) },
        include: { plan: true, customer: { include: { assignedEmployeeRel: { select: SALES_CHECK_SELECT } } } },
      });
    }

    if (!targetSub) {
      targetSub = await this.prisma.customerSubscription.findFirst({
        where: { customerId: numCustomerId, deletedAt: null, status: SubscriptionStatus.ACTIVE },
        orderBy: { createdAt: 'desc' },
        include: { plan: true, customer: { include: { assignedEmployeeRel: { select: SALES_CHECK_SELECT } } } },
      });
    }

    if (!targetSub || !targetSub.plan) {
      return {
        success: false,
        message: 'Cannot generate schedules. No active or valid subscription found.',
        createdCount: 0,
        schedules: [],
      };
    }

    if (
      targetSub.deletedAt ||
      targetSub.status === SubscriptionStatus.CANCELED ||
      targetSub.status === SubscriptionStatus.EXPIRED ||
      targetSub.customer?.deletedAt ||
      !targetSub.customer?.isActive
    ) {
      return {
        success: false,
        message: 'Cannot generate schedules for a deleted customer or inactive subscription.',
        createdCount: 0,
        schedules: [],
      };
    }

    if (
      targetSub.calendarGenerationStatus === 'CANCELLED'
    ) {
      this.logger.log(`[PLAN_SCHEDULE] skipped subscriptionId=${targetSub.id} reason=cancelled_by_admin`);
      return {
        success: false,
        message: 'Calendar scheduling was cancelled for this subscription.',
        createdCount: 0,
        schedules: [],
      };
    }

    // Only paid (ACTIVE) subscriptions get a content calendar. TRIAL / PENDING / PAST_DUE are
    // unpaid or failed purchases; activation paths set ACTIVE before calling this.
    if (targetSub.status !== SubscriptionStatus.ACTIVE) {
      this.logger.log(`[PLAN_SCHEDULE] skipped subscriptionId=${targetSub.id} status=${targetSub.status} reason=not_active`);
      return {
        success: false,
        message: 'Cannot generate schedules until the subscription is paid and active.',
        createdCount: 0,
        schedules: [],
      };
    }

    const now = new Date();
    const isExpired = targetSub.status === SubscriptionStatus.EXPIRED || (targetSub.endDate ? now > new Date(targetSub.endDate) : false);
    if (isExpired && targetSub.status !== SubscriptionStatus.ACTIVE) {
      return {
        success: false,
        message: 'Cannot generate schedules. Subscription is expired.',
        createdCount: 0,
        schedules: [],
      };
    }

    // 2. Extract All Deliverable Quotas dynamically from purchased plan / custom features
    const effectiveFeatures = targetSub.customFeatures || targetSub.plan.features || [];
    let deliverableQuotas = extractDeliverableQuotas(effectiveFeatures);

    // Fallback: If no quotas found, check generic reel count
    if (deliverableQuotas.length === 0) {
      const reelCount = extractReelCount(effectiveFeatures);
      if (reelCount > 0) {
        deliverableQuotas.push({
          serviceName: 'Reels',
          totalQty: reelCount,
          workType: WorkType.REEL,
        });
      }
    }

    if (deliverableQuotas.length === 0) {
      return {
        success: true,
        message: 'No deliverable quotas configured in purchased plan.',
        createdCount: 0,
        schedules: [],
      };
    }

    // 1. Resolve calendar scheduling configuration (Priority: Customer > Plan > Global Default 2 days)
    const globalSetting = this.prisma.generalSetting?.findFirst
      ? await this.prisma.generalSetting.findFirst({ where: { singletonKey: 'DEFAULT' } }).catch(() => null)
      : null;

    const resolvedConfig = (() => {
      const cust = targetSub.customer;
      const plan = targetSub.plan;
      const globalEnabled = globalSetting?.calendarAutoScheduleEnabled ?? true;
      const globalDelay =
        typeof globalSetting?.calendarDefaultDelayDays === 'number'
          ? globalSetting.calendarDefaultDelayDays
          : 2;

      if (
        cust?.calendarCustomStartDate ||
        typeof cust?.calendarDelayDays === 'number' ||
        typeof cust?.calendarAutoScheduleEnabled === 'boolean'
      ) {
        return {
          enabled: cust?.calendarAutoScheduleEnabled ?? plan?.calendarAutoScheduleEnabled ?? globalEnabled,
          delayDays:
            typeof cust?.calendarDelayDays === 'number'
              ? cust.calendarDelayDays
              : typeof plan?.calendarDelayDays === 'number'
                ? plan.calendarDelayDays
                : globalDelay,
          customStartDate: cust?.calendarCustomStartDate ? new Date(cust.calendarCustomStartDate) : null,
          source: 'CUSTOMER',
        };
      }
      if (
        typeof plan?.calendarDelayDays === 'number' ||
        typeof plan?.calendarAutoScheduleEnabled === 'boolean'
      ) {
        return {
          enabled: plan?.calendarAutoScheduleEnabled ?? globalEnabled,
          delayDays: typeof plan?.calendarDelayDays === 'number' ? plan.calendarDelayDays : globalDelay,
          customStartDate: null,
          source: 'PLAN',
        };
      }
      return {
        enabled: globalEnabled,
        delayDays: globalDelay,
        customStartDate: null,
        source: 'GLOBAL',
      };
    })();

    if (!resolvedConfig.enabled && !targetSub.calendarScheduledStartDate) {
      if (this.prisma.customerSubscription?.update) {
        await this.prisma.customerSubscription
          .update({
            where: { id: targetSub.id },
            data: {
              calendarDelayDaysSnapshot: resolvedConfig.delayDays,
              calendarConfigSource: resolvedConfig.source,
              calendarGenerationStatus: 'DISABLED',
            },
          })
          .catch(() => null);
      }
      return {
        success: false,
        message: 'Automatic calendar scheduling is disabled for this configuration.',
        createdCount: 0,
        schedules: [],
      };
    }

    // 2. Get the actual purchase/subscription start date from backend/database
    const rawPurchaseDate = (targetSub.purchaseDate ?? targetSub.createdAt)
      ? new Date(targetSub.purchaseDate ?? targetSub.createdAt)
      : (targetSub.startDate ? new Date(targetSub.startDate) : new Date());

    const pYear = rawPurchaseDate.getUTCFullYear();
    const pMonth = rawPurchaseDate.getUTCMonth();
    const pDay = rawPurchaseDate.getUTCDate();
    const purchaseDateStr = `${pYear}-${String(pMonth + 1).padStart(2, '0')}-${String(pDay).padStart(2, '0')}`;

    // 3. Calculate: scheduleStartDate = activationDate + configuredDelayDays (default 2 days)
    let scheduleStartDate: Date;
    if (targetSub.calendarScheduledStartDate) {
      scheduleStartDate = new Date(targetSub.calendarScheduledStartDate);
    } else if (resolvedConfig.customStartDate) {
      scheduleStartDate = resolvedConfig.customStartDate;
    } else if (targetSub.startDate) {
      const subStart = new Date(targetSub.startDate);
      const subStartStr = `${subStart.getUTCFullYear()}-${String(subStart.getUTCMonth() + 1).padStart(2, '0')}-${String(subStart.getUTCDate()).padStart(2, '0')}`;
      if (subStartStr !== purchaseDateStr) {
        scheduleStartDate = subStart;
      } else {
        scheduleStartDate = new Date(Date.UTC(pYear, pMonth, pDay + resolvedConfig.delayDays, 10, 0, 0, 0));
      }
    } else {
      scheduleStartDate = new Date(Date.UTC(pYear, pMonth, pDay + resolvedConfig.delayDays, 10, 0, 0, 0));
    }

    const sYear = scheduleStartDate.getUTCFullYear();
    const sMonth = scheduleStartDate.getUTCMonth();
    const sDay = scheduleStartDate.getUTCDate();
    const scheduleStartDateStr = `${sYear}-${String(sMonth + 1).padStart(2, '0')}-${String(sDay).padStart(2, '0')}`;

    let endDate = targetSub.endDate ? new Date(targetSub.endDate) : new Date(scheduleStartDate.getTime() + 30 * 86400000);
    if (endDate <= scheduleStartDate) {
      endDate = new Date(Date.UTC(sYear, sMonth + 1, sDay, 23, 59, 59, 999));
    }
    const endDateStr = `${endDate.getUTCFullYear()}-${String(endDate.getUTCMonth() + 1).padStart(2, '0')}-${String(endDate.getUTCDate()).padStart(2, '0')}`;

    // 3. Generate the plan activities starting from scheduleStartDate
    // Plan feature quantities are monthly quotas: Quarterly / Half-Yearly / Yearly schedule
    // each month's quota inside its own month window (Monthly output is unchanged).
    const quotaMonths = subscriptionQuotaMonths(targetSub.billingCycle, scheduleStartDate, endDate);
    const planActivities = generateCyclePlanWorkflowActivities(scheduleStartDate, endDate, deliverableQuotas, quotaMonths);

    this.logger.log(
      `[PLAN_SCHEDULE]\npurchaseDate: ${purchaseDateStr}\nscheduleStartDate: ${scheduleStartDateStr}\nactivePlanId: ${targetSub.planId || targetSub.id}\ngeneratedActivities: ${planActivities.length}`,
    );

    let totalCreated = 0;

    const allGeneratedWorks = await this.prisma.$transaction(async (tx) => {
      // 0. Serialize generation for this subscription. Payment verify, payment webhook and the
      //    customer calendar can all trigger generation at the same moment; without this lock each
      //    transaction passes the idempotency check below before the other commits and both
      //    insert the full activity set (duplicate "Reel #1: Shoot" cards). The lock is released
      //    automatically at commit/rollback.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PLAN_SCHEDULE_LOCK_NAMESPACE}::int, ${Number(targetSub.id)}::int)`;

      // 0b. A new subscription has its own schedule lifecycle: unstarted work left over from this
      //     customer's deleted / cancelled / superseded subscriptions must not stay on calendars.
      const inactiveSubs = await tx.customerSubscription.findMany({
        where: {
          customerId: numCustomerId,
          id: { not: targetSub.id },
          OR: [{ deletedAt: { not: null } }, { status: { in: INACTIVE_SUBSCRIPTION_STATUSES } }],
        },
        select: { id: true },
      });
      const staleCancelled = await cancelUnstartedWorkForSubscriptions(
        tx,
        inactiveSubs.map((s) => s.id),
      );
      if (staleCancelled > 0) {
        this.logger.log(
          `[PLAN_SCHEDULE] Cancelled ${staleCancelled} unstarted work item(s) of inactive subscriptions for CUST-${numCustomerId}`,
        );
      }

      // 1. Sync or provision PlanEntitlements for all quotas
      const entitlementMap = new Map<string, number>();

      for (const q of deliverableQuotas) {
        let entitlement = await tx.planEntitlement.findFirst({
          where: { customerId: numCustomerId, serviceName: q.serviceName },
        });

        if (entitlement) {
          entitlement = await tx.planEntitlement.update({
            where: { id: entitlement.id },
            data: {
              planId: targetSub.planId,
              totalQty: q.totalQty * quotaMonths,
              validUntil: endDate,
            },
          });
        } else {
          entitlement = await tx.planEntitlement.create({
            data: {
              customerId: numCustomerId,
              planId: targetSub.planId,
              serviceName: q.serviceName,
              totalQty: q.totalQty * quotaMonths,
              usedQty: 0,
              scheduledQty: 0,
              validUntil: endDate,
            },
          });
        }
        entitlementMap.set(q.serviceName.toLowerCase(), entitlement.id);
      }

      // 2. Query existing non-cancelled works for this subscription to ensure strict IDEMPOTENCY
      const existingWorks = await tx.work.findMany({
        where: {
          customerId: numCustomerId,
          subscriptionId: targetSub.id,
          status: { not: WorkStatus.CANCELLED },
        },
        orderBy: { id: 'asc' },
      });

      // If full set of activities already generated for this subscription, do NOT duplicate
      if (existingWorks.length >= planActivities.length) {
        return existingWorks;
      }

      const existingTitles = new Set(existingWorks.map((w) => w.title.toLowerCase().trim()));
      const createdItems: any[] = [];

      // The customer's own employee is only used as the assignee when they are not sales / BPO staff
      const ownerEmployeeId = this.isSalesOrBpoEmployee(targetSub.customer?.assignedEmployeeRel)
        ? null
        : (targetSub.customer?.assignedEmployeeId || null);

      // Resolve team info if customer is assigned to a team
      const assignedTeamId = targetSub.customer?.assignedTeamId || null;
      let teamMembers: any[] = [];
      let teamLeaderId: number | null = null;
      if (assignedTeamId) {
        const team = await tx.team.findUnique({
          where: { id: assignedTeamId },
          include: {
            members: {
              include: {
                employee: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    designation: { select: { name: true } },
                    department: { select: { name: true } },
                  },
                },
              },
            },
          },
        });
        if (team) {
          teamLeaderId = team.leaderId;
          teamMembers = team.members;
        }
      }

      for (const act of planActivities) {
        // Idempotency: Skip if activity with this title already exists for this subscription
        if (existingTitles.has(act.title.toLowerCase().trim())) {
          continue;
        }

        const entId = entitlementMap.get(act.serviceName.toLowerCase()) || null;

        // A lead-converted customer's owner is the sales / BPO employee who won the lead. That person
        // does not produce the content, so the activity goes to the production team (or stays
        // unassigned until a team is set, then syncCustomerTeamWorkAssignments hands it out).
        const assignedEmpId =
          ownerEmployeeId ||
          (assignedTeamId
            ? this.resolveTeamMemberForActivity(act, teamMembers, teamLeaderId, totalCreated)
            : null);

        const createdWork = await tx.work.create({
          data: {
            customerId: numCustomerId,
            subscriptionId: targetSub.id,
            planId: targetSub.planId,
            entitlementId: entId,
            teamId: assignedTeamId,
            assignedToId: assignedEmpId,
            workType: act.workType,
            title: act.title,
            // Same key as the idempotency check above; enforced by a partial unique index
            generationKey: act.title.toLowerCase().trim(),
            description: act.description,
            scheduledDate: act.scheduledDate,
            scheduledTime: act.scheduledTime,
            priority: 'MEDIUM',
            status: assignedEmpId ? WorkStatus.ASSIGNED : WorkStatus.SCHEDULED,
          },
        });

        // Attach workflow task tracking with assigned employee
        await tx.workTask.createMany({
          data: [
            { workId: createdWork.id, title: `1. Asset & Content Preparation`, stepOrder: 1, status: TaskStatus.PENDING, assignedToId: assignedEmpId },
            { workId: createdWork.id, title: `2. Review & Client Approval`, stepOrder: 2, status: TaskStatus.PENDING, assignedToId: assignedEmpId },
            { workId: createdWork.id, title: `3. Final Deliverable Execution`, stepOrder: 3, status: TaskStatus.PENDING, assignedToId: assignedEmpId },
          ],
        });

        createdItems.push(createdWork);
        totalCreated++;
      }

      // Update entitlement scheduled counts
      for (const q of deliverableQuotas) {
        const entId = entitlementMap.get(q.serviceName.toLowerCase());
        if (entId) {
          const activeCount = await tx.work.count({
            where: {
              customerId: numCustomerId,
              subscriptionId: targetSub.id,
              entitlementId: entId,
              status: { not: WorkStatus.CANCELLED },
            },
          });

          await tx.planEntitlement.update({
            where: { id: entId },
            data: { scheduledQty: Math.min(activeCount, q.totalQty * quotaMonths) },
          });
        }
      }

      return [...existingWorks, ...createdItems];
    }, { maxWait: 10000, timeout: 30000 });

    if (this.prisma.customerSubscription?.update) {
      await this.prisma.customerSubscription
        .update({
          where: { id: targetSub.id },
          data: {
            calendarScheduledStartDate: scheduleStartDate,
            calendarDelayDaysSnapshot: resolvedConfig.delayDays,
            calendarConfigSource: resolvedConfig.source,
            calendarGenerationStatus: 'GENERATED',
            calendarLastGeneratedAt: new Date(),
          },
        })
        .catch(() => null);
    }
    if (totalCreated > 0) {
      if (this.prisma.customerCalendarScheduleLog?.create) {
        await this.prisma.customerCalendarScheduleLog
          .create({
            data: {
              customerId: numCustomerId,
              subscriptionId: targetSub.id,
              action: 'AUTO_SCHEDULED',
              newStartDate: scheduleStartDate,
              delayDays: resolvedConfig.delayDays,
              configSource: resolvedConfig.source,
              status: 'SUCCESS',
              notes: `Generated ${totalCreated} calendar activities (${resolvedConfig.source}, delay=${resolvedConfig.delayDays}d)`,
            },
          })
          .catch(() => null);
      }
      this.notifySchedule({ customerId: numCustomerId, subscriptionId: targetSub.id }, 'GENERATED', { customer: true });
    }

    return {
      success: true,
      message: `Successfully generated ${totalCreated} plan workflow activities for customer CUST-${numCustomerId}.`,
      createdCount: totalCreated,
      schedules: allGeneratedWorks,
    };
  }

  /**
   * Reconcile an existing subscription's calendar to a new start date without
   * creating duplicate activities. Eligible pending records (SCHEDULED / ASSIGNED)
   * are updated in place; COMPLETED / IN_PROGRESS records are preserved; any
   * pre-existing duplicate pending copies are cancelled.
   */
  async reconcilePlanSchedules(
    scopedCustomerId: number | string,
    subscriptionId: number,
    newStartDate: Date,
  ) {
    const numCustomerId = this.resolveCustomerId(scopedCustomerId);
    if (!numCustomerId) {
      return {
        success: false,
        message: 'Valid customer ID required.',
        updatedCount: 0,
        createdCount: 0,
        preservedCount: 0,
        deduplicatedCount: 0,
      };
    }

    const targetSub = await this.prisma.customerSubscription.findFirst({
      where: { id: subscriptionId, customerId: numCustomerId, deletedAt: null },
      include: {
        plan: true,
        customer: {
          include: {
            assignedEmployeeRel: {
              include: {
                department: { select: { name: true } },
                designation: { select: { name: true, crmMobileAccess: true } },
              },
            },
          },
        },
      },
    });

    if (!targetSub || targetSub.status !== SubscriptionStatus.ACTIVE) {
      return {
        success: false,
        message: 'Active subscription not found for calendar reconciliation.',
        updatedCount: 0,
        createdCount: 0,
        preservedCount: 0,
        deduplicatedCount: 0,
      };
    }

    const effectiveFeatures = targetSub.customFeatures || targetSub.plan.features || [];
    let deliverableQuotas = extractDeliverableQuotas(effectiveFeatures);
    if (deliverableQuotas.length === 0) {
      const reelCount = extractReelCount(effectiveFeatures);
      if (reelCount > 0) {
        deliverableQuotas.push({
          serviceName: 'Reels',
          totalQty: reelCount,
          workType: WorkType.REEL,
        });
      }
    }

    if (deliverableQuotas.length === 0) {
      return {
        success: true,
        message: 'No deliverable quotas configured in purchased plan.',
        updatedCount: 0,
        createdCount: 0,
        preservedCount: 0,
        deduplicatedCount: 0,
      };
    }

    const scheduleStartDate = new Date(newStartDate);
    const sYear = scheduleStartDate.getUTCFullYear();
    const sMonth = scheduleStartDate.getUTCMonth();
    const sDay = scheduleStartDate.getUTCDate();

    let endDate = targetSub.endDate
      ? new Date(targetSub.endDate)
      : new Date(scheduleStartDate.getTime() + 30 * 86400000);
    if (endDate <= scheduleStartDate) {
      endDate = new Date(Date.UTC(sYear, sMonth + 1, sDay, 23, 59, 59, 999));
    }

    const quotaMonths = subscriptionQuotaMonths(
      targetSub.billingCycle,
      scheduleStartDate,
      endDate,
    );
    const planActivities = generateCyclePlanWorkflowActivities(
      scheduleStartDate,
      endDate,
      deliverableQuotas,
      quotaMonths,
    );

    let updatedCount = 0;
    let createdCount = 0;
    let preservedCount = 0;
    let deduplicatedCount = 0;

    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PLAN_SCHEDULE_LOCK_NAMESPACE}::int, ${Number(targetSub.id)}::int)`;

        const entitlementMap = new Map<string, number>();
        for (const q of deliverableQuotas) {
          let entitlement = await tx.planEntitlement.findFirst({
            where: { customerId: numCustomerId, serviceName: q.serviceName },
          });
          if (entitlement) {
            entitlement = await tx.planEntitlement.update({
              where: { id: entitlement.id },
              data: {
                planId: targetSub.planId,
                totalQty: q.totalQty * quotaMonths,
                validUntil: endDate,
              },
            });
          } else {
            entitlement = await tx.planEntitlement.create({
              data: {
                customerId: numCustomerId,
                planId: targetSub.planId,
                serviceName: q.serviceName,
                totalQty: q.totalQty * quotaMonths,
                usedQty: 0,
                scheduledQty: 0,
                validUntil: endDate,
              },
            });
          }
          entitlementMap.set(q.serviceName.toLowerCase(), entitlement.id);
        }

        const existingWorks = await tx.work.findMany({
          where: {
            customerId: numCustomerId,
            subscriptionId: targetSub.id,
            status: { not: WorkStatus.CANCELLED },
          },
          orderBy: { id: 'asc' },
        });

        const ownerEmployeeId = this.isSalesOrBpoEmployee(
          targetSub.customer?.assignedEmployeeRel,
        )
          ? null
          : targetSub.customer?.assignedEmployeeId || null;
        const assignedTeamId = targetSub.customer?.assignedTeamId || null;
        let teamMembers: any[] = [];
        let teamLeaderId: number | null = null;
        if (assignedTeamId) {
          const team = await tx.team.findUnique({
            where: { id: assignedTeamId },
            include: {
              members: {
                include: {
                  employee: {
                    select: {
                      id: true,
                      firstName: true,
                      lastName: true,
                      designation: { select: { name: true } },
                      department: { select: { name: true } },
                    },
                  },
                },
              },
            },
          });
          if (team) {
            teamLeaderId = team.leaderId;
            teamMembers = team.members;
          }
        }

        const groupedByKey = new Map<string, any[]>();
        for (const w of existingWorks) {
          const key = (w.generationKey || w.title || `work-${w.id}`)
            .toLowerCase()
            .trim();
          const list = groupedByKey.get(key) || [];
          list.push(w);
          groupedByKey.set(key, list);
        }

        const statusPriority = (status: WorkStatus) => {
          if (status === WorkStatus.COMPLETED) return 0;
          if (status === WorkStatus.IN_PROGRESS) return 1;
          if (
            status === WorkStatus.CUSTOMER_REVIEW ||
            status === WorkStatus.SUBMITTED ||
            status === WorkStatus.PROCESSING ||
            status === WorkStatus.APPROVED
          ) {
            return 2;
          }
          if (status === WorkStatus.ASSIGNED) return 3;
          return 4;
        };

        const targetKeys = new Set<string>();
        for (const act of planActivities) {
          const key = act.title.toLowerCase().trim();
          targetKeys.add(key);
          const matches = (groupedByKey.get(key) || []).sort(
            (a, b) =>
              statusPriority(a.status) - statusPriority(b.status) || a.id - b.id,
          );

          if (matches.length > 0) {
            const canonical = matches[0];
            for (const extra of matches.slice(1)) {
              if (
                extra.status === WorkStatus.SCHEDULED ||
                extra.status === WorkStatus.ASSIGNED
              ) {
                await tx.work.update({
                  where: { id: extra.id },
                  data: { status: WorkStatus.CANCELLED },
                });
                deduplicatedCount++;
              }
            }

            if (
              canonical.status === WorkStatus.SCHEDULED ||
              canonical.status === WorkStatus.ASSIGNED
            ) {
              await tx.work.update({
                where: { id: canonical.id },
                data: {
                  scheduledDate: act.scheduledDate,
                  scheduledTime: act.scheduledTime,
                  description: act.description,
                  generationKey: key,
                },
              });
              updatedCount++;
            } else {
              preservedCount++;
            }
          } else {
            const entId = entitlementMap.get(act.serviceName.toLowerCase()) || null;
            const assignedEmpId =
              ownerEmployeeId ||
              (assignedTeamId
                ? this.resolveTeamMemberForActivity(
                    act,
                    teamMembers,
                    teamLeaderId,
                    createdCount,
                  )
                : null);

            const createdWork = await tx.work.create({
              data: {
                customerId: numCustomerId,
                subscriptionId: targetSub.id,
                planId: targetSub.planId,
                entitlementId: entId,
                teamId: assignedTeamId,
                assignedToId: assignedEmpId,
                workType: act.workType,
                title: act.title,
                generationKey: key,
                description: act.description,
                scheduledDate: act.scheduledDate,
                scheduledTime: act.scheduledTime,
                priority: 'MEDIUM',
                status: assignedEmpId ? WorkStatus.ASSIGNED : WorkStatus.SCHEDULED,
              },
            });

            await tx.workTask.createMany({
              data: [
                {
                  workId: createdWork.id,
                  title: `1. Asset & Content Preparation`,
                  stepOrder: 1,
                  status: TaskStatus.PENDING,
                  assignedToId: assignedEmpId,
                },
                {
                  workId: createdWork.id,
                  title: `2. Review & Client Approval`,
                  stepOrder: 2,
                  status: TaskStatus.PENDING,
                  assignedToId: assignedEmpId,
                },
                {
                  workId: createdWork.id,
                  title: `3. Final Deliverable Execution`,
                  stepOrder: 3,
                  status: TaskStatus.PENDING,
                  assignedToId: assignedEmpId,
                },
              ],
            });
            createdCount++;
          }
        }

        // Cancel any obsolete unstarted works whose logical key is no longer in targetKeys
        for (const [key, list] of groupedByKey.entries()) {
          if (targetKeys.has(key)) continue;
          for (const extra of list) {
            if (
              extra.status === WorkStatus.SCHEDULED ||
              extra.status === WorkStatus.ASSIGNED
            ) {
              await tx.work.update({
                where: { id: extra.id },
                data: { status: WorkStatus.CANCELLED },
              });
              deduplicatedCount++;
            }
          }
        }

        for (const q of deliverableQuotas) {
          const entId = entitlementMap.get(q.serviceName.toLowerCase());
          if (entId) {
            const activeCount = await tx.work.count({
              where: {
                customerId: numCustomerId,
                subscriptionId: targetSub.id,
                entitlementId: entId,
                status: { not: WorkStatus.CANCELLED },
              },
            });
            await tx.planEntitlement.update({
              where: { id: entId },
              data: {
                scheduledQty: Math.min(activeCount, q.totalQty * quotaMonths),
              },
            });
          }
        }
      },
      { maxWait: 10000, timeout: 30000 },
    );

    return {
      success: true,
      updatedCount,
      createdCount,
      preservedCount,
      deduplicatedCount,
    };
  }

  /**
   * Customer Reschedule existing schedule with workflow dependency recalculation.
   * Updates the SAME work record without creating duplicates or consuming extra quota.
   */
  async rescheduleWork(
    scopedCustomerId: number | string,
    id: number | string,
    dto: { scheduledDate: string; scheduledTime?: string; notes?: string },
  ) {
    const numCustomerId = Number(scopedCustomerId);
    const numId = Number(id);
    if (!numCustomerId || isNaN(numCustomerId)) {
      throw new ForbiddenException('Authenticated customer context required');
    }

    const existing = await this.findOne(numCustomerId, numId);
    if (existing.customerId !== numCustomerId) {
      throw new ForbiddenException('You do not have permission to reschedule this item.');
    }

    const statusStr = (existing.status || '').toString().toUpperCase();
    if (statusStr === 'COMPLETED' || statusStr === 'CANCELLED' || statusStr === 'DONE' || statusStr === 'APPROVED') {
      throw new BadRequestException(
        `Cannot reschedule a work item with status ${existing.status}. For completed activities, use the Rework option.`,
      );
    }

    const newDate = new Date(dto.scheduledDate);
    if (isNaN(newDate.getTime())) {
      throw new BadRequestException('Invalid scheduledDate format.');
    }

    // Verify Active Plan Validity
    const activePlan = await this.getActivePlanDirect(numCustomerId);
    if (activePlan) {
      if (activePlan.startDate && newDate < new Date(new Date(activePlan.startDate).setHours(0, 0, 0, 0))) {
        throw new BadRequestException('Cannot reschedule prior to your plan start date.');
      }
      if (activePlan.endDate && newDate > new Date(activePlan.endDate)) {
        throw new BadRequestException('Cannot reschedule past your plan expiration date.');
      }
    }

    const oldDateStr = existing.scheduledDate ? new Date(existing.scheduledDate).toISOString().split('T')[0] : 'N/A';
    const newDateStr = newDate.toISOString().split('T')[0];

    this.logger.log(
      `[RESCHEDULE_REQUEST] customerId: ${numCustomerId} activityId: ${numId} title: "${existing.title}" oldDate: ${oldDateStr} newDate: ${newDateStr}`,
    );

    // Validate Sunday / working day rule
    if (newDate.getDay() === 0) {
      const customerPolicy = await this.prisma.attendancePolicy.findFirst({
        where: { customerId: numCustomerId, isActive: true },
      });
      if (customerPolicy && customerPolicy.workingDaysPerWeek <= 5) {
        throw new BadRequestException('Rescheduling is not allowed on Sundays according to working calendar policy.');
      }
    }

    const titleLower = (existing.title || '').toLowerCase();
    const subId = existing.subscriptionId;

    // Execute reschedule & dependent recalculations in an atomic transaction
    const result = await this.prisma.$transaction(async (tx) => {
      // 1. Update the target activity
      const updated = await tx.work.update({
        where: { id: numId },
        data: {
          scheduledDate: newDate,
          scheduledTime: dto.scheduledTime || existing.scheduledTime || '10:00 AM',
          notes: dto.notes ? `${existing.notes || ''}\n[Rescheduled]: ${dto.notes}`.trim() : existing.notes,
        },
        include: {
          customer: true,
          assignedTo: true,
          editor: true,
          entitlement: true,
          tasks: true,
        },
      });

      // 2. Cascading Workflow Dependency Recalculations
      if (subId) {
        const reelMatch = titleLower.match(/reel\s*#?(\d+)/i);
        const storyMatch = titleLower.match(/story\s*#?(\d+)/i);
        const postMatch = titleLower.match(/creative\s*post\s*#?(\d+)/i) || titleLower.match(/post\s*#?(\d+)/i);

        if (reelMatch) {
          const rNum = reelMatch[1];
          // If Shoot was moved:
          if (titleLower.includes('shoot')) {
            const editWork = await tx.work.findFirst({
              where: {
                subscriptionId: subId,
                title: { contains: `Reel #${rNum}: Edit`, mode: 'insensitive' },
                status: { not: WorkStatus.CANCELLED },
              },
            });
            if (editWork) {
              const minEditDate = new Date(newDate.getTime() + 2 * 86400000);
              if (new Date(editWork.scheduledDate) < minEditDate) {
                await tx.work.update({
                  where: { id: editWork.id },
                  data: { scheduledDate: minEditDate },
                });
                this.logger.log(
                  `[DEPENDENCY_UPDATE] parentActivity: "${existing.title}" childActivity: "${editWork.title}" oldDate: ${editWork.scheduledDate} newDate: ${minEditDate.toISOString()}`,
                );

                // Check and shift Post as well
                const postWork = await tx.work.findFirst({
                  where: {
                    subscriptionId: subId,
                    title: { contains: `Reel #${rNum}: Post`, mode: 'insensitive' },
                    status: { not: WorkStatus.CANCELLED },
                  },
                });
                if (postWork) {
                  const minPostDate = new Date(minEditDate.getTime() + 2 * 86400000);
                  if (new Date(postWork.scheduledDate) < minPostDate) {
                    await tx.work.update({
                      where: { id: postWork.id },
                      data: { scheduledDate: minPostDate },
                    });
                    this.logger.log(
                      `[DEPENDENCY_UPDATE] parentActivity: "${editWork.title}" childActivity: "${postWork.title}" oldDate: ${postWork.scheduledDate} newDate: ${minPostDate.toISOString()}`,
                    );
                  }
                }
              }
            }
          } else if (titleLower.includes('edit')) {
            // If Edit was moved, ensure Shoot is before it, and shift Post if necessary
            const shootWork = await tx.work.findFirst({
              where: {
                subscriptionId: subId,
                title: { contains: `Reel #${rNum}: Shoot`, mode: 'insensitive' },
                status: { not: WorkStatus.CANCELLED },
              },
            });
            if (shootWork && newDate < new Date(new Date(shootWork.scheduledDate).getTime() + 2 * 86400000)) {
              throw new BadRequestException(
                `Reel Edit must be scheduled at least 2 days after Reel Shoot (${new Date(shootWork.scheduledDate).toISOString().split('T')[0]}).`,
              );
            }

            const postWork = await tx.work.findFirst({
              where: {
                subscriptionId: subId,
                title: { contains: `Reel #${rNum}: Post`, mode: 'insensitive' },
                status: { not: WorkStatus.CANCELLED },
              },
            });
            if (postWork) {
              const minPostDate = new Date(newDate.getTime() + 2 * 86400000);
              if (new Date(postWork.scheduledDate) < minPostDate) {
                await tx.work.update({
                  where: { id: postWork.id },
                  data: { scheduledDate: minPostDate },
                });
                this.logger.log(
                  `[DEPENDENCY_UPDATE] parentActivity: "${existing.title}" childActivity: "${postWork.title}" oldDate: ${postWork.scheduledDate} newDate: ${minPostDate.toISOString()}`,
                );
              }
            }
          }
        } else if (storyMatch && titleLower.includes('design')) {
          const sNum = storyMatch[1];
          const postWork = await tx.work.findFirst({
            where: {
              subscriptionId: subId,
              title: { contains: `Story #${sNum}: Post`, mode: 'insensitive' },
              status: { not: WorkStatus.CANCELLED },
            },
          });
          if (postWork) {
            const minPostDate = new Date(newDate.getTime() + 1 * 86400000);
            if (new Date(postWork.scheduledDate) < minPostDate) {
              await tx.work.update({
                where: { id: postWork.id },
                data: { scheduledDate: minPostDate },
              });
              this.logger.log(
                `[DEPENDENCY_UPDATE] parentActivity: "${existing.title}" childActivity: "${postWork.title}" oldDate: ${postWork.scheduledDate} newDate: ${minPostDate.toISOString()}`,
              );
            }
          }
        } else if (postMatch && titleLower.includes('design')) {
          const pNum = postMatch[1];
          const pubWork = await tx.work.findFirst({
            where: {
              subscriptionId: subId,
              title: { contains: `Post #${pNum}: Publish`, mode: 'insensitive' },
              status: { not: WorkStatus.CANCELLED },
            },
          });
          if (pubWork) {
            const minPubDate = new Date(newDate.getTime() + 2 * 86400000);
            if (new Date(pubWork.scheduledDate) < minPubDate) {
              await tx.work.update({
                where: { id: pubWork.id },
                data: { scheduledDate: minPubDate },
              });
              this.logger.log(
                `[DEPENDENCY_UPDATE] parentActivity: "${existing.title}" childActivity: "${pubWork.title}" oldDate: ${pubWork.scheduledDate} newDate: ${minPubDate.toISOString()}`,
              );
            }
          }
        }
      }

      return updated;
    });

    // The customer made this change, so only the assigned staff need to hear about it.
    this.notifySchedule(result, 'UPDATED', { staff: true });

    return {
      success: true,
      message: 'Schedule updated successfully.',
      work: result,
    };
  }

  /**
   * Customer Request Rework for completed activity.
   * Preserves historical completed record and provisions a new rework deliverable.
   */
  async requestRework(
    scopedCustomerId: number | string,
    id: number | string,
    dto: { reason?: string },
  ) {
    const numCustomerId = Number(scopedCustomerId);
    const numId = Number(id);
    if (!numCustomerId || isNaN(numCustomerId)) {
      throw new ForbiddenException('Authenticated customer context required');
    }

    const existing = await this.findOne(numCustomerId, numId);
    if (existing.customerId !== numCustomerId) {
      throw new ForbiddenException('You do not have permission to request rework for this item.');
    }

    const statusStr = (existing.status || '').toString().toUpperCase();
    if (statusStr !== 'COMPLETED' && statusStr !== 'APPROVED' && statusStr !== 'DONE') {
      throw new BadRequestException(
        `Cannot request rework for an item with status ${existing.status}. Rework is only available for completed activities.`,
      );
    }

    const reason = (dto.reason || '').trim();
    if (!reason) throw new BadRequestException('A reason is required for rework.');
    const revisionNumber = (existing.revisionCount || 0) + 1;

    this.logger.log(
      `[REWORK_REQUEST] customerId: ${numCustomerId} activityId: ${numId} title: "${existing.title}" type: ${existing.workType} revision: ${revisionNumber} reason: "${reason}"`,
    );

    const notifications: Array<{ id: number; userId: number; customerId: number; title: string; message: string; workId: number }> = [];
    const reworkItem = await this.prisma.$transaction(async (tx) => {
      // 1. Update original item with feedback/notes
      const claimed = await tx.work.updateMany({
        where: { id: numId, customerId: numCustomerId, revisionCount: existing.revisionCount, status: existing.status },
        data: {
          feedback: reason || 'Rework requested by client',
          revisionCount: revisionNumber,
        },
      });
      if (claimed.count !== 1) throw new BadRequestException('This work was already updated. Please refresh and try again.');

      // 2. Create new linked rework activity
      const newWork = await tx.work.create({
        data: {
          customerId: numCustomerId,
          subscriptionId: existing.subscriptionId,
          planId: existing.planId,
          entitlementId: existing.entitlementId,
          assignedToId: existing.assignedToId,
          editorId: existing.editorId,
          teamId: existing.teamId,
          workType: existing.workType,
          title: `${existing.title} (Rework #${revisionNumber})`,
          description: reason ? `Rework requested: ${reason}` : `Rework for ${existing.title}`,
          scheduledDate: new Date(),
          scheduledTime: existing.scheduledTime || '10:00 AM',
          priority: 'HIGH',
          status: WorkStatus.SCHEDULED,
          notes: `Rework for completed Work #${existing.id}. Reason: ${reason || 'N/A'}`,
          revisionCount: revisionNumber,
        },
        include: {
          customer: true,
          assignedTo: true,
          editor: true,
          entitlement: true,
        },
      });

      // 3. Attach workflow tasks to the rework activity
      await tx.workTask.createMany({
        data: [
          { workId: newWork.id, title: `1. Review Client Feedback & Scope`, stepOrder: 1, status: TaskStatus.PENDING },
          { workId: newWork.id, title: `2. Execute Rework / Re-edit / Redesign`, stepOrder: 2, status: TaskStatus.PENDING },
          { workId: newWork.id, title: `3. Client Final Review & Approval`, stepOrder: 3, status: TaskStatus.PENDING },
        ],
      });

      for (const uid of new Set([newWork.assignedTo?.userId, newWork.editor?.userId].filter((id): id is number => Boolean(id)))) {
        const recipient = await tx.user.findUnique({ where: { id: uid }, select: { customerId: true, isActive: true, deletedAt: true } });
        if (!recipient?.customerId || !recipient.isActive || recipient.deletedAt) continue;
        const notification = await tx.notification.create({ data: {
          customerId: recipient.customerId, userId: uid,
          title: 'Rework Requested by Customer',
          message: `Customer requested changes for ${existing.title}. Please review and resubmit.`,
          type: 'REWORK_REQUESTED',
          data: { workId: newWork.id, originalWorkId: existing.id },
        } });
        notifications.push({ id: notification.id, userId: uid, customerId: recipient.customerId, title: notification.title, message: notification.message, workId: newWork.id });
      }

      return newWork;
    });

    for (const notification of notifications) {
      if (!this.notificationService) continue;
      try {
        const delivery = await this.notificationService.sendPushNotification({ existingNotificationId: notification.id, userId: notification.userId, customerId: notification.customerId, title: notification.title, body: notification.message, type: 'REWORK_REQUESTED', data: { workId: String(notification.workId), originalWorkId: String(existing.id) } });
        if (!delivery.delivered) this.logger.warn(`[REWORK_PUSH_FAILED] workId=${notification.workId} notificationId=${notification.id} status=${delivery.status}`);
      } catch (error: any) {
        this.logger.warn(`[REWORK_PUSH_FAILED] workId=${notification.workId} notificationId=${notification.id} error=${error?.message}`);
      }
    }

    this.emitRealtimeScheduleEvent(numCustomerId, 'PLAN_SCHEDULE_CREATED', {
      scheduleId: reworkItem.id,
      planId: existing.subscriptionId,
      date: reworkItem.scheduledDate ? new Date(reworkItem.scheduledDate).toISOString().split('T')[0] : undefined,
    });

    return {
      success: true,
      message: 'Rework request submitted successfully.',
      rework: reworkItem,
    };
  }

  /**
   * Auto-create activity schedules when customer buys a plan
   */
  async purchaseSubscription(
    customerId: number | string,
    planId: number | string,
  ) {
    const numCustomerId = Number(customerId);
    const numPlanId = Number(planId);
    if (!numCustomerId || isNaN(numCustomerId)) {
      throw new BadRequestException('Valid customer context required');
    }
    if (!numPlanId || isNaN(numPlanId)) {
      throw new BadRequestException('Valid planId required');
    }

    const plan = await this.prisma.plan.findUnique({
      where: { id: numPlanId },
    });
    if (!plan) {
      throw new NotFoundException(`Plan with ID ${numPlanId} not found`);
    }

    const { startDate, endDate } = calculateSubscriptionDates(new Date(), 1);

    const subscription = await this.prisma.customerSubscription.create({
      data: {
        customerId: numCustomerId,
        planId: numPlanId,
        startDate,
        endDate,
        status: SubscriptionStatus.ACTIVE,
        billingCycle: SubscriptionBillingCycle.MONTHLY,
      },
      include: { plan: true },
    });

    const scheduleGenResult = await this.generatePlanSchedules(numCustomerId, subscription.id);

    this.emitRealtimeScheduleEvent(numCustomerId, 'ACTIVE_PLAN_UPDATED', {
      planId: subscription.planId,
      scheduleId: subscription.id,
    });

    return {
      success: true,
      subscriptionId: subscription.id,
      schedulesCreated: scheduleGenResult.createdCount,
      message: `Subscription created with ${scheduleGenResult.createdCount} activities scheduled`,
      schedules: scheduleGenResult.schedules,
    };
  }

  /**
   * Mark activity schedule as completed
   */
  async completeActivity(
    activityScheduleId: number | string,
    customerId?: number | string,
  ) {
    const numWorkId = Number(activityScheduleId);
    if (!numWorkId || isNaN(numWorkId)) {
      throw new BadRequestException('Valid activityScheduleId required');
    }

    const whereClause: any = { id: numWorkId };
    if (customerId && !isNaN(Number(customerId))) {
      whereClause.customerId = Number(customerId);
    }

    const existing = await this.prisma.work.findFirst({
      where: whereClause,
    });
    if (!existing) {
      throw new NotFoundException(`Activity with ID ${numWorkId} not found or unauthorized`);
    }

    const updated = await this.prisma.work.update({
      where: { id: numWorkId },
      data: {
        status: WorkStatus.COMPLETED,
        completedAt: new Date(),
      },
    });

    this.emitRealtimeScheduleEvent(existing.customerId, 'SCHEDULE_STATUS_CHANGED', {
      scheduleId: updated.id,
      status: 'completed',
    });

    return {
      success: true,
      activity: {
        id: updated.id,
        status: 'completed',
        completedAt: updated.completedAt,
      },
    };
  }

  /**
   * Skip an activity schedule
   */
  async skipActivity(activityScheduleId: number | string) {
    const numWorkId = Number(activityScheduleId);
    if (!numWorkId || isNaN(numWorkId)) {
      throw new BadRequestException('Valid activityScheduleId required');
    }

    const updated = await this.prisma.work.update({
      where: { id: numWorkId },
      data: {
        status: WorkStatus.CANCELLED,
      },
    });

    this.emitRealtimeScheduleEvent(updated.customerId, 'SCHEDULE_STATUS_CHANGED', {
      scheduleId: updated.id,
      status: 'cancelled',
    });

    return {
      success: true,
      activity: updated,
    };
  }

  /**
   * Get month calendar view grouped by date
   */
  async getMonthCalendar(
    customerId: number | string | undefined,
    year: number,
    month: number,
  ) {
    const calendarItems = await this.getCalendar(customerId, {
      year,
      month,
    });

    const calendarMap: Record<string, any[]> = {};
    for (const item of calendarItems) {
      const dateStr = item.scheduledDate || (item.date ? new Date(item.date).toISOString().split('T')[0] : '');
      if (dateStr) {
        if (!calendarMap[dateStr]) {
          calendarMap[dateStr] = [];
        }
        calendarMap[dateStr].push({
          id: item.id,
          activity: item.title || item.notes || item.type,
          status: (item.status || 'pending').toLowerCase(),
          time: item.time || item.scheduledTime || '10:00 AM',
        });
      }
    }

    return {
      year,
      month,
      calendar: calendarMap,
    };
  }

  /**
   * Update intermediate task progress status
   */
  async updateTaskStatus(
    scopedCustomerId: number | string | undefined,
    workId: number | string,
    taskId: number | string,
    status: TaskStatus,
  ) {
    const numWorkId = Number(workId);
    const numTaskId = Number(taskId);

    await this.findOne(scopedCustomerId, numWorkId);

    const task = await this.prisma.workTask.findFirst({
      where: { id: numTaskId, workId: numWorkId },
    });

    if (!task) {
      throw new NotFoundException(`Task with ID ${taskId} not found for work ${workId}`);
    }

    return this.prisma.workTask.update({
      where: { id: numTaskId },
      data: { status },
      include: {
        assignedTo: true,
      },
    });
  }
}

