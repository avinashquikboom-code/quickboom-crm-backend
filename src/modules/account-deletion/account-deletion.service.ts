import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma, ScheduleStatus, SubscriptionStatus, TaskStatus, VisitStatus, WorkStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { EmailService } from '../email/email.service';
import { isUserSuperAdmin } from '../../common/utils/role.util';
import {
  ApproveAccountDeletionDto,
  CreateAccountDeletionRequestDto,
  ListAccountDeletionRequestsDto,
  RejectAccountDeletionDto,
} from './dto/account-deletion.dto';
import { OPEN_STATUSES, RETENTION_POLICY } from './account-deletion.constants';

// Typed with the Prisma enums (no `as any`) so an invalid status fails at compile time.
export const FINISHED_WORK_STATUSES: WorkStatus[] = [WorkStatus.COMPLETED, WorkStatus.APPROVED, WorkStatus.CANCELLED];
export const FINISHED_TASK_STATUSES: TaskStatus[] = [TaskStatus.COMPLETED, TaskStatus.CANCELLED];
const OPEN_SCHEDULE_STATUSES: ScheduleStatus[] = [ScheduleStatus.PLANNED, ScheduleStatus.IN_PROGRESS, ScheduleStatus.OVERDUE];
const OPEN_VISIT_STATUSES: VisitStatus[] = [VisitStatus.SCHEDULED, VisitStatus.IN_PROGRESS];

function maskEmail(v?: string | null) {
  if (!v) return null;
  const [u, d] = String(v).split('@');
  return `${(u || '').slice(0, 1)}***@${d || ''}`;
}

@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly notifications?: NotificationService,
    @Optional() private readonly email?: EmailService,
  ) {}

  // ───────────────────────── customer side ─────────────────────────

  /**
   * The customer identity ALWAYS comes from the authenticated user. Only the workspace
   * owner (a customer account, never an employee or platform admin) may request deletion.
   */
  private resolveOwnCustomerId(user: any): number {
    const roles: string[] = Array.isArray(user?.roles) ? user.roles.map((r: any) => String(r).toUpperCase()) : [];
    const isCustomerOwner = roles.includes('CUSTOMER') || roles.includes('CUSTOMER_ADMIN');
    const customerId = Number(user?.customerId);
    if (!user || user.employee || isUserSuperAdmin(user) || !isCustomerOwner || !Number.isInteger(customerId) || customerId <= 0) {
      this.logger.warn(
        `[ACCOUNT_DELETION_AUTH_DENIED] userId=${user?.id ?? 'unknown'} customerId=${user?.customerId ?? 'none'} roles=${JSON.stringify(roles)}`,
      );
      throw new ForbiddenException('Only the customer account owner can request account deletion.');
    }
    return customerId;
  }

  async createRequest(user: any, dto: CreateAccountDeletionRequestDto) {
    const customerId = this.resolveOwnCustomerId(user);
    if (dto.confirmed !== true) {
      throw new BadRequestException('You must confirm the deletion statement to submit the request.');
    }
    const customer = await this.prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer || customer.isDeleted || customer.deletedAt || customer.permanentlyDeletedAt) {
      throw new ForbiddenException({ statusCode: 403, message: 'Your account has been deleted or deactivated. Please contact the administrator for assistance.', code: 'CUSTOMER_ACCOUNT_DELETED' });
    }
    const open = await this.prisma.customerDeletionRequest.findFirst({
      where: { customerId, status: { in: OPEN_STATUSES as any } },
    });
    if (open) {
      throw new ConflictException({
        statusCode: 409,
        message: 'An account deletion request already exists for this account.',
        code: 'DELETION_REQUEST_EXISTS',
        status: open.status,
      });
    }

    const impact = await this.computeImpact(customerId);
    let created;
    try {
      created = await this.prisma.customerDeletionRequest.create({
        data: {
          customerId,
          requestedByUserId: Number(user.id) || null,
          reason: dto.reason?.trim() || null,
          status: 'PENDING',
          customerSnapshot: {
            name: customer.name,
            companyName: customer.companyName,
            email: customer.email || user.email || null,
            phone: customer.phone || null,
          },
          impactSnapshot: impact as any,
        },
      });
    } catch (e: any) {
      // Partial unique index: a concurrent request won the race.
      if (e?.code === 'P2002') {
        this.logger.warn(`[ACCOUNT_DELETION_DUPLICATE] customerId=${customerId} userId=${user?.id ?? 'unknown'}`);
        throw new ConflictException({ statusCode: 409, message: 'An account deletion request already exists for this account.', code: 'DELETION_REQUEST_EXISTS' });
      }
      this.logger.error(`[ACCOUNT_DELETION_CREATE_FAILED] customerId=${customerId} error=${e?.message}`);
      throw e;
    }

    this.logger.log(
      `[ACCOUNT_DELETION_CREATED] requestId=${created.id} customerId=${customerId} userId=${user?.id ?? 'unknown'} status=${created.status}`,
    );

    await this.audit(customerId, user, 'ACCOUNT_DELETION_REQUESTED', `Customer requested account deletion (request #${created.id}).`, { requestId: created.id });
    await this.notifyCustomer(customerId, created.id, 'Account deletion request submitted',
      'We received your account deletion request. It is pending administrator approval.', 'ACCOUNT_DELETION_SUBMITTED', true);
    return this.toCustomerView(created);
  }

  async getOwnStatus(user: any) {
    const customerId = this.resolveOwnCustomerId(user);
    const latest = await this.prisma.customerDeletionRequest.findFirst({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
    });
    return latest ? this.toCustomerView(latest) : { hasRequest: false, request: null };
  }

  async cancelOwnRequest(user: any) {
    const customerId = this.resolveOwnCustomerId(user);
    // Atomic: only a still-PENDING request of THIS customer can be cancelled.
    const res = await this.prisma.customerDeletionRequest.updateMany({
      where: { customerId, status: 'PENDING' },
      data: { status: 'CANCELLED' },
    });
    if (res.count === 0) {
      throw new BadRequestException('Only a pending request can be cancelled.');
    }
    const latest = await this.prisma.customerDeletionRequest.findFirst({ where: { customerId }, orderBy: { createdAt: 'desc' } });
    await this.audit(customerId, user, 'ACCOUNT_DELETION_CANCELLED', `Customer cancelled account deletion request #${latest?.id}.`, { requestId: latest?.id });
    return this.toCustomerView(latest!);
  }

  private toCustomerView(r: any) {
    return {
      hasRequest: true,
      request: {
        id: r.id,
        status: r.status,
        reason: r.reason,
        rejectionReason: r.rejectionReason,
        requestedAt: r.createdAt,
        reviewedAt: r.reviewedAt,
        completedAt: r.completedAt,
        canCancel: r.status === 'PENDING',
      },
    };
  }

  // ───────────────────────── admin side ─────────────────────────

  private assertSuperAdmin(user: any) {
    if (!isUserSuperAdmin(user)) {
      this.logger.warn(
        `[ACCOUNT_DELETION_ADMIN_DENIED] userId=${user?.id ?? 'unknown'} role=${user?.role ?? 'unknown'}`,
      );
      throw new ForbiddenException('Only a Super Admin can manage account deletion requests.');
    }
  }

  async list(user: any, q: ListAccountDeletionRequestsDto) {
    this.assertSuperAdmin(user);
    const page = q.page || 1;
    const limit = q.limit || 20;
    const where: Prisma.CustomerDeletionRequestWhereInput = {};
    if (q.status) where.status = q.status;
    if (q.from || q.to) {
      where.createdAt = { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lte: new Date(q.to) } : {}) };
    }
    const s = q.search?.trim();
    if (s) {
      const num = /^\d+$/.test(s) ? Number(s) : null;
      where.OR = [
        ...(num ? [{ customerId: num }, { id: num }] : []),
        { customer: { is: { OR: [{ name: { contains: s, mode: 'insensitive' } }, { email: { contains: s, mode: 'insensitive' } }, { phone: { contains: s } }, { companyName: { contains: s, mode: 'insensitive' } }] } } },
        { customerSnapshot: { path: ['name'], string_contains: s } },
      ];
    }

    const [total, rows, grouped] = await Promise.all([
      this.prisma.customerDeletionRequest.count({ where }),
      this.prisma.customerDeletionRequest.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: { customer: { select: { id: true, name: true, companyName: true, email: true, phone: true, permanentlyDeletedAt: true } } },
      }),
      this.prisma.customerDeletionRequest.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);

    const counts: Record<string, number> = {};
    grouped.forEach((g) => (counts[g.status] = g._count._all));
    const sum = (k: string) => counts[k] || 0;

    const data = await Promise.all(rows.map((r) => this.toAdminRow(r)));
    this.logger.log(
      `[ACCOUNT_DELETION_ADMIN_LIST] actorUserId=${user?.id ?? 'unknown'} statusFilter=${q.status || 'ALL'} returned=${data.length} total=${total}`,
    );
    return {
      data,
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
      summary: {
        total: Object.values(counts).reduce((a, b) => a + b, 0),
        pending: sum('PENDING'),
        approved: sum('APPROVED'),
        processing: sum('PROCESSING'),
        rejected: sum('REJECTED'),
        completed: sum('COMPLETED'),
        failed: sum('FAILED'),
        cancelled: sum('CANCELLED'),
      },
    };
  }

  private async toAdminRow(r: any) {
    const snap: any = r.customerSnapshot || {};
    const live = r.customer && !r.customer.permanentlyDeletedAt ? r.customer : null;
    // After permanent deletion the live counts are gone: fall back to the impact captured at request time.
    const impact = live ? await this.computeImpact(r.customerId) : (r.impactSnapshot as any) || {};
    return {
      id: r.id,
      customerId: r.customerId,
      customerName: live?.name || snap.name || 'Deleted customer',
      companyName: live?.companyName || snap.companyName || null,
      registeredEmail: live?.email || snap.email || null,
      mobileNumber: live?.phone || snap.phone || null,
      requestedAt: r.createdAt,
      updatedAt: r.updatedAt,
      reason: r.reason,
      subscriptionCount: impact.activeSubscriptions ?? 0,
      pendingWorkCount: impact.openWorks ?? 0,
      status: r.status,
      currentStage: r.currentStage,
      failureReason: r.failureReason,
      rejectionReason: r.rejectionReason,
      reviewedByName: r.reviewedByName,
      reviewedAt: r.reviewedAt,
    };
  }

  async detail(user: any, id: number) {
    this.assertSuperAdmin(user);
    const r = await this.prisma.customerDeletionRequest.findUnique({
      where: { id },
      include: { customer: true },
    });
    if (!r) throw new NotFoundException(`Deletion request #${id} not found.`);
    const row = await this.toAdminRow(r);
    const cid = r.customerId;
    const live = r.customer && !r.customer.permanentlyDeletedAt;
    const now = new Date();
    let related: any = null;
    if (cid && live) {
      const [subscriptions, payments, invoices, assignments, schedules, works, tasks, visits, notificationCount] = await Promise.all([
        this.prisma.customerSubscription.findMany({ where: { customerId: cid, deletedAt: null }, include: { plan: { select: { name: true } } }, orderBy: { endDate: 'desc' }, take: 50 }),
        this.prisma.paymentHistory.aggregate({ where: { customerId: cid }, _count: { _all: true }, _sum: { amount: true } }),
        this.prisma.invoice.aggregate({ where: { customerId: cid }, _count: { _all: true }, _sum: { totalAmount: true } }),
        this.prisma.work.findMany({ where: { customerId: cid, status: { notIn: FINISHED_WORK_STATUSES }, assignedToId: { not: null } }, select: { assignedToId: true }, distinct: ['assignedToId'], take: 100 }),
        this.prisma.monthlySchedule.findMany({ where: { customerId: cid, deletedAt: null, endDate: { gte: now }, status: { in: OPEN_SCHEDULE_STATUSES } }, orderBy: { startDate: 'asc' }, take: 50, select: { id: true, title: true, startDate: true, endDate: true, status: true } }),
        this.prisma.work.findMany({ where: { customerId: cid, status: { notIn: FINISHED_WORK_STATUSES } }, orderBy: { scheduledDate: 'asc' }, take: 50, select: { id: true, title: true, scheduledDate: true, status: true, assignedToId: true } }),
        this.prisma.task.findMany({ where: { customerId: cid, deletedAt: null, status: { notIn: FINISHED_TASK_STATUSES } }, orderBy: { dueDate: 'asc' }, take: 50, select: { id: true, title: true, dueDate: true, status: true } }),
        this.prisma.visit.findMany({ where: { customerId: cid, status: { in: OPEN_VISIT_STATUSES } }, orderBy: { date: 'asc' }, take: 50, select: { id: true, date: true, status: true, employeeId: true } }),
        this.prisma.notification.count({ where: { customerId: cid } }),
      ]);
      related = {
        profile: { id: r.customer!.id, name: r.customer!.name, companyName: r.customer!.companyName, email: r.customer!.email, phone: r.customer!.phone, city: r.customer!.city, createdAt: r.customer!.createdAt },
        subscriptions: subscriptions.map((s: any) => ({ id: s.id, plan: s.plan?.name, status: s.status, startDate: s.startDate, endDate: s.endDate })),
        paymentSummary: { count: payments._count._all, totalPaid: payments._sum.amount ?? 0 },
        invoiceSummary: { count: invoices._count._all, totalInvoiced: invoices._sum.totalAmount ?? 0 },
        employeeAssignments: assignments.map((a) => a.assignedToId),
        upcomingSchedules: schedules,
        openWorks: works,
        openTasks: tasks,
        visits,
        notificationCount,
      };
    }
    return {
      ...row,
      approvedAt: r.approvedAt,
      completedAt: r.completedAt,
      attemptCount: r.attemptCount,
      completedStages: r.completedStages || [],
      stageLog: r.stageLog || [],
      impact: live ? await this.computeImpact(cid!) : r.impactSnapshot,
      related,
      retentionPolicy: RETENTION_POLICY,
    };
  }

  async approve(user: any, id: number, dto: ApproveAccountDeletionDto) {
    this.assertSuperAdmin(user);
    if (dto.confirm !== true) throw new BadRequestException('Explicit confirmation is required to approve a permanent deletion.');
    const reviewerName = this.actorName(user);
    // Atomic transition: a second approver / a cancelled / completed request simply matches nothing.
    const res = await this.prisma.customerDeletionRequest.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'APPROVED', reviewedBy: Number(user.id) || null, reviewedByName: reviewerName, reviewedAt: new Date(), approvedAt: new Date(), failureReason: null },
    });
    if (res.count === 0) {
      const r = await this.prisma.customerDeletionRequest.findUnique({ where: { id } });
      if (!r) throw new NotFoundException(`Deletion request #${id} not found.`);
      throw new ConflictException(`Request #${id} is ${r.status} and cannot be approved.`);
    }
    const r = (await this.prisma.customerDeletionRequest.findUnique({ where: { id } }))!;
    await this.audit(r.customerId, user, 'ACCOUNT_DELETION_APPROVED', `Account deletion request #${id} approved by ${reviewerName}.`, { requestId: id });
    if (r.customerId) {
      await this.notifyCustomer(r.customerId, id, 'Account deletion approved',
        'Your account deletion request was approved. Your account and associated services will now be permanently deleted.', 'ACCOUNT_DELETION_APPROVED', true, r.customerSnapshot);
    }
    return { id, status: 'APPROVED', message: 'Approved. The deletion job will start shortly.' };
  }

  async reject(user: any, id: number, dto: RejectAccountDeletionDto) {
    this.assertSuperAdmin(user);
    const res = await this.prisma.customerDeletionRequest.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'REJECTED', rejectionReason: dto.reason.trim(), reviewedBy: Number(user.id) || null, reviewedByName: this.actorName(user), reviewedAt: new Date() },
    });
    if (res.count === 0) {
      const r = await this.prisma.customerDeletionRequest.findUnique({ where: { id } });
      if (!r) throw new NotFoundException(`Deletion request #${id} not found.`);
      throw new ConflictException(`Request #${id} is ${r.status} and cannot be rejected.`);
    }
    const r = (await this.prisma.customerDeletionRequest.findUnique({ where: { id } }))!;
    // Access is never restricted while a request is PENDING, so there is nothing to restore.
    await this.audit(r.customerId, user, 'ACCOUNT_DELETION_REJECTED', `Account deletion request #${id} rejected.`, { requestId: id, reason: dto.reason });
    if (r.customerId) {
      await this.notifyCustomer(r.customerId, id, 'Account deletion request rejected',
        `Your account deletion request was rejected. Reason: ${dto.reason.trim()}`, 'ACCOUNT_DELETION_REJECTED', true, r.customerSnapshot);
    }
    return { id, status: 'REJECTED' };
  }

  /** Re-queue a FAILED request. Completed stages are kept and never repeated. */
  async retry(user: any, id: number) {
    this.assertSuperAdmin(user);
    const res = await this.prisma.customerDeletionRequest.updateMany({
      where: { id, status: 'FAILED' },
      data: { status: 'APPROVED', lockedAt: null, failureReason: null },
    });
    if (res.count === 0) throw new ConflictException(`Request #${id} is not in FAILED state.`);
    const r = await this.prisma.customerDeletionRequest.findUnique({ where: { id } });
    await this.audit(r?.customerId ?? null, user, 'ACCOUNT_DELETION_RETRY', `Account deletion request #${id} re-queued.`, { requestId: id });
    return { id, status: 'APPROVED' };
  }

  // ───────────────────────── shared helpers ─────────────────────────

  async computeImpact(customerId: number | null) {
    if (!customerId) return {};
    const now = new Date();
    const [activeSubscriptions, openWorks, openTasks, upcomingSchedules, pendingVisits, employees, payments, invoices] = await Promise.all([
      this.prisma.customerSubscription.count({ where: { customerId, deletedAt: null, status: { in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIAL, SubscriptionStatus.PENDING] } } }),
      this.prisma.work.count({ where: { customerId, status: { notIn: FINISHED_WORK_STATUSES } } }),
      this.prisma.task.count({ where: { customerId, deletedAt: null, status: { notIn: FINISHED_TASK_STATUSES } } }),
      this.prisma.monthlySchedule.count({ where: { customerId, deletedAt: null, endDate: { gte: now }, status: { in: OPEN_SCHEDULE_STATUSES } } }),
      this.prisma.visit.count({ where: { customerId, status: { in: OPEN_VISIT_STATUSES } } }),
      this.prisma.employee.count({ where: { customerId } }),
      this.prisma.paymentHistory.count({ where: { customerId } }),
      this.prisma.invoice.count({ where: { customerId } }),
    ]);
    return { activeSubscriptions, openWorks, openTasks, upcomingSchedules, pendingVisits, employeeAccounts: employees, paymentRecordsRetained: payments, invoicesRetained: invoices };
  }

  private actorName(user: any) {
    return [user?.firstName, user?.lastName].filter(Boolean).join(' ') || user?.email || 'Super Admin';
  }

  async audit(customerId: number | null, user: any, action: string, description: string, details: any) {
    try {
      await this.prisma.auditLog.create({
        data: {
          customerId: customerId ?? undefined,
          userId: Number(user?.id) || undefined,
          userName: this.actorName(user),
          userRole: String(user?.role || 'CUSTOMER'),
          source: 'ACCOUNT_DELETION',
          action,
          module: 'CUSTOMERS',
          description,
          entityType: 'CustomerDeletionRequest',
          entityId: String(details?.requestId ?? ''),
          method: 'POST',
          details,
        },
      });
    } catch (e: any) {
      this.logger.warn(`Audit write failed for ${action}: ${e?.message}`);
    }
  }

  /**
   * Best-effort FCM + email. Never throws: a notification problem must not break the workflow.
   * When the customer's device tokens are already revoked only the email (to the address
   * captured at request time) is attempted.
   */
  async notifyCustomer(customerId: number, requestId: number, title: string, body: string, type: string, push: boolean, snapshot?: any) {
    try {
      let snap = snapshot;
      if (!snap) {
        snap = (await this.prisma.customerDeletionRequest.findUnique({ where: { id: requestId }, select: { customerSnapshot: true } }))?.customerSnapshot;
      }
      if (push && this.notifications && type !== 'ACCOUNT_DELETION_COMPLETED' && type !== 'ACCOUNT_DELETION_FAILED') {
        await this.notifications
          .sendPushNotification({ customerId, title, body, type, data: { type, requestId: String(requestId) } } as any)
          .catch((e: any) => this.logger.warn(`Push skipped for request #${requestId}: ${e?.message}`));
      }
      const to = (snap as any)?.email;
      if (to && this.email) {
        await this.email
          .sendEmail({ to, subject: title, html: `<p>${body}</p>`, text: body, recordType: 'account-deletion', recordId: requestId, eventType: type } as any)
          .catch((e: any) => this.logger.warn(`Email skipped for request #${requestId} (${maskEmail(to)}): ${e?.message}`));
      }
    } catch (e: any) {
      this.logger.warn(`notifyCustomer failed for request #${requestId}: ${e?.message}`);
    }
  }
}
