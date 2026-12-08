import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Prisma, SubscriptionStatus, TaskStatus, WorkChangeRequestStatus, WorkStatus, WorkType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { PlanScheduleGateway } from './plan-schedule.gateway';
import { WorkPermissionService, normalizeActivityType } from './work-permission.service';

export const CHANGE_REQUEST_TYPES = ['RESCHEDULE', 'CONTENT_TYPE', 'TOPIC', 'CAPTION', 'CREATIVE', 'OTHER'] as const;
export type ChangeRequestType = (typeof CHANGE_REQUEST_TYPES)[number];

/** Work items whose delivery is finished or withdrawn: their schedule and content are frozen. */
const FROZEN_WORK_STATUSES: WorkStatus[] = [WorkStatus.COMPLETED, WorkStatus.APPROVED, WorkStatus.CANCELLED];
const OPEN_REQUEST_STATUSES: WorkChangeRequestStatus[] = [WorkChangeRequestStatus.PENDING, WorkChangeRequestStatus.UNDER_REVIEW];

/** Allowed review transitions: target status -> statuses it may come from. */
const REVIEW_TRANSITIONS: Partial<Record<WorkChangeRequestStatus, WorkChangeRequestStatus[]>> = {
  UNDER_REVIEW: [WorkChangeRequestStatus.PENDING],
  APPROVED: [WorkChangeRequestStatus.PENDING, WorkChangeRequestStatus.UNDER_REVIEW],
  REJECTED: [WorkChangeRequestStatus.PENDING, WorkChangeRequestStatus.UNDER_REVIEW],
  COMPLETED: [WorkChangeRequestStatus.APPROVED],
};

export interface CreateChangeRequestInput {
  requestType: string;
  requestedDate?: string;
  requestedTime?: string;
  requestedWorkType?: string;
  requestedTopic?: string;
  requestedCaption?: string;
  instructions?: string;
  referenceUrl?: string;
  idempotencyKey?: string;
}

export interface AdminCalendarEditInput {
  scheduledDate?: string;
  scheduledTime?: string;
  workType?: string;
  title?: string;
  topic?: string | null;
  caption?: string | null;
  description?: string | null;
  assignedToId?: number | string | null;
  status?: string;
  internalNotes?: string | null;
  customerRemarks?: string | null;
  /** Explicit admin authorization to place the item outside the subscription period. */
  allowOutsidePeriod?: boolean;
}

export interface ReviewChangeRequestInput {
  status: string;
  adminResponse?: string;
  internalNote?: string;
  /** Admin overrides applied together with an approval (e.g. a different date than requested). */
  changes?: AdminCalendarEditInput;
}

interface Actor {
  userId?: number | null;
  name?: string | null;
  role?: string | null;
}

type NotificationDraft = { userId: number; customerId: number; title: string; message: string; type: string; data: Record<string, any> };

const trimOrNull = (value: unknown, max = 2000): string | null => {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text.slice(0, max) : null;
};

const dayStr = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString().slice(0, 10) : null);

/**
 * Content-calendar customization: customer change requests against plan-generated Work items,
 * and admin edits / approvals that update the same Work rows (no separate calendar model).
 * Every applied change is written to AuditLog (entityType "Work") with before/after values.
 */
@Injectable()
export class WorkChangeRequestService {
  private readonly logger = new Logger(WorkChangeRequestService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly workPermissionService: WorkPermissionService,
    @Optional() private readonly planScheduleGateway?: PlanScheduleGateway,
    @Optional() private readonly notificationService?: NotificationService,
  ) {}

  // ────────────────────────────── Customer ──────────────────────────────

  async createRequest(customerId: number, workId: number, input: CreateChangeRequestInput, actor: Actor) {
    if (!customerId) throw new ForbiddenException('Authenticated customer context required');
    const requestType = String(input?.requestType || '').trim().toUpperCase() as ChangeRequestType;
    if (!CHANGE_REQUEST_TYPES.includes(requestType)) {
      throw new BadRequestException(`requestType must be one of ${CHANGE_REQUEST_TYPES.join(', ')}`);
    }
    const idempotencyKey = trimOrNull(input?.idempotencyKey, 120);
    if (idempotencyKey) {
      const existing = await this.prisma.workChangeRequest.findFirst({ where: { customerId, idempotencyKey } });
      if (existing) return { success: true, duplicate: true, request: this.customerView(existing) };
    }

    const work = await this.prisma.work.findFirst({
      where: { id: workId, customerId },
      include: { subscription: true },
    });
    if (!work) throw new NotFoundException('Calendar item not found');
    if (FROZEN_WORK_STATUSES.includes(work.status)) {
      throw new BadRequestException(`This item is ${work.status.toLowerCase()} and can no longer be changed.`);
    }

    let requestedDate: Date | null = null;
    if (input.requestedDate) {
      requestedDate = new Date(input.requestedDate);
      if (isNaN(requestedDate.getTime())) throw new BadRequestException('Invalid requestedDate');
      this.assertWithinSubscription(requestedDate, work.subscription, false);
    }
    let requestedWorkType: WorkType | null = null;
    if (input.requestedWorkType) {
      requestedWorkType = this.parseWorkType(input.requestedWorkType);
    }
    const data = {
      requestedDate,
      requestedTime: trimOrNull(input.requestedTime, 20),
      requestedWorkType,
      requestedTopic: trimOrNull(input.requestedTopic, 500),
      requestedCaption: trimOrNull(input.requestedCaption),
      instructions: trimOrNull(input.instructions),
      referenceUrl: trimOrNull(input.referenceUrl, 1000),
    };
    if (requestType === 'RESCHEDULE' && !requestedDate) throw new BadRequestException('requestedDate is required to reschedule');
    if (requestType === 'CONTENT_TYPE' && !requestedWorkType) throw new BadRequestException('requestedWorkType is required');
    if (requestType === 'TOPIC' && !data.requestedTopic) throw new BadRequestException('requestedTopic is required');
    if (requestType === 'CAPTION' && !data.requestedCaption) throw new BadRequestException('requestedCaption is required');
    if (!Object.values(data).some((v) => v !== null)) throw new BadRequestException('Describe the change you need');

    const open = await this.prisma.workChangeRequest.findFirst({
      where: { customerId, workId, requestType, status: { in: OPEN_REQUEST_STATUSES } },
      select: { id: true },
    });
    if (open) throw new ConflictException('A request of this type is already open for this item.');

    let request;
    try {
      request = await this.prisma.workChangeRequest.create({
        data: {
          customerId,
          workId,
          subscriptionId: work.subscriptionId,
          requestedByUserId: actor.userId ?? null,
          requestType,
          ...data,
          idempotencyKey,
        },
      });
    } catch (err) {
      // Same idempotency key submitted concurrently: return the stored request, no second notification.
      if (idempotencyKey && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const existing = await this.prisma.workChangeRequest.findFirst({ where: { customerId, idempotencyKey } });
        if (existing) return { success: true, duplicate: true, request: this.customerView(existing) };
      }
      throw err;
    }

    await this.audit(customerId, actor, 'CALENDAR_CHANGE_REQUESTED', work.id, `Change request #${request.id} (${requestType}) for "${work.title}"`, {
      requestId: request.id,
      requestType,
    }, 'MOBILE_APP');
    await this.notifyAdmins(customerId, request.id, work.title, requestType);
    this.emit(customerId, 'SCHEDULE_STATUS_CHANGED', { scheduleId: work.id, changeRequestId: request.id, changeRequestStatus: request.status });
    return { success: true, request: this.customerView(request) };
  }

  async listForCustomer(customerId: number, filters: { status?: string; workId?: number }) {
    if (!customerId) throw new ForbiddenException('Authenticated customer context required');
    const rows = await this.prisma.workChangeRequest.findMany({
      where: {
        customerId,
        ...(filters.workId ? { workId: filters.workId } : {}),
        ...(this.parseStatusFilter(filters.status) ? { status: this.parseStatusFilter(filters.status)! } : {}),
      },
      include: { work: { select: this.customerWorkSelect() } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return rows.map((row) => this.customerView(row));
  }

  // ─────────────────────────────── Admin ────────────────────────────────

  /** Customers with an ACTIVE subscription, with open request counts, for the admin calendar list. */
  async listSubscribedCustomers(search?: string) {
    const subs = await this.prisma.customerSubscription.findMany({
      where: {
        deletedAt: null,
        status: SubscriptionStatus.ACTIVE,
        customer: {
          deletedAt: null,
          ...(search?.trim() ? { name: { contains: search.trim(), mode: 'insensitive' as const } } : {}),
        },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        customerId: true,
        billingCycle: true,
        startDate: true,
        endDate: true,
        plan: { select: { id: true, name: true, code: true } },
        customer: { select: { id: true, name: true, email: true, phone: true } },
      },
      take: 500,
    });
    const seen = new Set<number>();
    const latest = subs.filter((s) => (seen.has(s.customerId) ? false : (seen.add(s.customerId), true)));
    const counts = latest.length
      ? await this.prisma.workChangeRequest.groupBy({
          by: ['customerId'],
          where: { customerId: { in: latest.map((s) => s.customerId) }, status: { in: OPEN_REQUEST_STATUSES } },
          _count: { _all: true },
        })
      : [];
    const openByCustomer = new Map(counts.map((c) => [c.customerId, c._count._all]));
    return latest.map((s) => ({
      customer: s.customer,
      subscription: { id: s.id, billingCycle: s.billingCycle, startDate: s.startDate, endDate: s.endDate, plan: s.plan },
      openRequestCount: openByCustomer.get(s.customerId) || 0,
    }));
  }

  async listForAdmin(filters: { customerId?: number; status?: string; workId?: number }) {
    const status = this.parseStatusFilter(filters.status);
    return this.prisma.workChangeRequest.findMany({
      where: {
        ...(filters.customerId ? { customerId: filters.customerId } : {}),
        ...(filters.workId ? { workId: filters.workId } : {}),
        ...(status ? { status } : {}),
      },
      include: {
        work: {
          select: {
            ...this.customerWorkSelect(),
            internalNotes: true,
            assignedToId: true,
            assignedTo: { select: { id: true, firstName: true, lastName: true } },
            customer: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
  }

  async reviewRequest(requestId: number, input: ReviewChangeRequestInput, actor: Actor) {
    const target = String(input?.status || '').trim().toUpperCase() as WorkChangeRequestStatus;
    const from = REVIEW_TRANSITIONS[target];
    if (!from) throw new BadRequestException('status must be UNDER_REVIEW, APPROVED, REJECTED or COMPLETED');
    const adminResponse = trimOrNull(input.adminResponse);
    const internalNote = trimOrNull(input.internalNote);
    if (target === WorkChangeRequestStatus.REJECTED && !adminResponse) {
      throw new BadRequestException('A reason (adminResponse) is required to reject a request');
    }

    const request = await this.prisma.workChangeRequest.findUnique({ where: { id: requestId } });
    if (!request) throw new NotFoundException('Change request not found');
    if (request.status === target) {
      // Retried operation: already applied, nothing re-sent.
      return { success: true, unchanged: true, request };
    }
    if (!from.includes(request.status)) {
      throw new BadRequestException(`Cannot move a ${request.status} request to ${target}`);
    }

    const notifications: NotificationDraft[] = [];
    const result = await this.prisma.$transaction(async (tx) => {
      // Conditional claim: a concurrent or retried review of the same request loses here.
      const claimed = await tx.workChangeRequest.updateMany({
        where: { id: requestId, status: { in: from } },
        data: {
          status: target,
          ...(adminResponse !== null ? { adminResponse } : {}),
          ...(internalNote !== null ? { internalNote } : {}),
          reviewedByUserId: actor.userId ?? null,
          reviewedAt: new Date(),
          ...(target === WorkChangeRequestStatus.COMPLETED ? { completedAt: new Date() } : {}),
        },
      });
      if (claimed.count === 0) return null;

      let workChange: Awaited<ReturnType<WorkChangeRequestService['applyWorkEdit']>> | null = null;
      if (target === WorkChangeRequestStatus.APPROVED) {
        const requested: AdminCalendarEditInput = {
          ...(request.requestedDate ? { scheduledDate: request.requestedDate.toISOString() } : {}),
          ...(request.requestedTime ? { scheduledTime: request.requestedTime } : {}),
          ...(request.requestedWorkType ? { workType: request.requestedWorkType } : {}),
          ...(request.requestedTopic ? { topic: request.requestedTopic } : {}),
          ...(request.requestedCaption ? { caption: request.requestedCaption } : {}),
          ...(adminResponse ? { customerRemarks: adminResponse } : {}),
          ...(input.changes || {}),
        };
        workChange = await this.applyWorkEdit(tx, request.customerId, request.workId, requested, actor, `change request #${request.id}`);
        await tx.workChangeRequest.update({ where: { id: requestId }, data: { previousSnapshot: workChange.before as any } });
        notifications.push(...workChange.notifications);
      }
      await this.audit(request.customerId, actor, `CALENDAR_CHANGE_REQUEST_${target}`, request.workId, `Change request #${request.id} ${target.toLowerCase()}`, {
        requestId: request.id,
        from: request.status,
        to: target,
        ...(workChange?.changed ? { before: workChange.before, after: workChange.after } : {}),
      }, 'ADMIN_PANEL', tx);
      return { workChange, request: await tx.workChangeRequest.findUnique({ where: { id: requestId } }) };
    }, { maxWait: 10000, timeout: 30000 });

    if (!result) {
      const current = await this.prisma.workChangeRequest.findUnique({ where: { id: requestId } });
      return { success: true, unchanged: true, request: current };
    }

    if (target !== WorkChangeRequestStatus.UNDER_REVIEW) {
      const work = await this.prisma.work.findUnique({ where: { id: request.workId }, select: { title: true } });
      const verb = target === WorkChangeRequestStatus.APPROVED ? 'approved' : target === WorkChangeRequestStatus.REJECTED ? 'rejected' : 'completed';
      const recipients = await this.customerRecipients(request.customerId, request.requestedByUserId);
      for (const userId of recipients) {
        notifications.push({
          userId,
          customerId: request.customerId,
          title: `Calendar request ${verb}`,
          message: `Your change request for "${work?.title || 'calendar item'}" was ${verb}.${adminResponse ? ` ${adminResponse}` : ''}`,
          type: `CALENDAR_REQUEST_${target}`,
          data: { workId: request.workId, changeRequestId: request.id, status: target },
        });
      }
    }
    await this.sendNotifications(this.dedupeNotifications(notifications));
    this.emit(request.customerId, result.workChange?.changed ? 'PLAN_SCHEDULE_UPDATED' : 'SCHEDULE_STATUS_CHANGED', {
      scheduleId: request.workId,
      changeRequestId: request.id,
      changeRequestStatus: target,
      date: dayStr(result.workChange?.after?.scheduledDate as any) || undefined,
      data: {
        employeeIds: [(request as any).work?.assignedToId, result.workChange?.work?.assignedToId].filter(Boolean),
      },
    });
    return { success: true, request: result.request, work: result.workChange?.work ?? null };
  }

  /** Admin direct edit of one calendar item (date, content, assignment, status, notes). */
  async adminEditWork(customerId: number | undefined, workId: number, input: AdminCalendarEditInput, actor: Actor) {
    const scope = await this.prisma.work.findFirst({ where: { id: workId, ...(customerId ? { customerId } : {}) }, select: { customerId: true } });
    if (!scope) throw new NotFoundException('Calendar item not found');
    const result = await this.prisma.$transaction(async (tx) => {
      const edit = await this.applyWorkEdit(tx, scope.customerId, workId, input, actor, 'admin edit');
      if (edit.changed) {
        await this.audit(scope.customerId, actor, 'CALENDAR_ITEM_UPDATED', workId, `Calendar item "${edit.work.title}" updated by admin`, {
          before: edit.before,
          after: edit.after,
        }, 'ADMIN_PANEL', tx);
      }
      return edit;
    }, { maxWait: 10000, timeout: 30000 });
    if (result.changed) {
      await this.sendNotifications(this.dedupeNotifications(result.notifications));
      const employeeIds = [
        ...new Set(
          [
            result.work.assignedToId,
            (result.before as any)?.assignedToId,
          ].filter(Boolean),
        ),
      ];
      this.emit(scope.customerId, 'PLAN_SCHEDULE_UPDATED', {
        scheduleId: workId,
        date: dayStr(result.work.scheduledDate) || undefined,
        data: { employeeIds },
      });
    }
    return { success: true, changed: result.changed, work: result.work };
  }

  // ───────────────────────────── Internals ──────────────────────────────

  /**
   * Apply an admin-authorised change to one Work row inside the caller's transaction.
   * Returns before/after of the changed fields and the employee / customer notifications to send.
   * No-op edits change nothing and produce no notifications (safe retries).
   */
  private async applyWorkEdit(tx: Prisma.TransactionClient, customerId: number, workId: number, input: AdminCalendarEditInput, actor: Actor, reason: string) {
    const work = await tx.work.findFirst({ where: { id: workId, customerId }, include: { subscription: true, tasks: true } });
    if (!work) throw new NotFoundException('Calendar item not found');

    const data: Prisma.WorkUncheckedUpdateInput = {};
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const set = (field: string, current: unknown, next: unknown) => {
      const same = current instanceof Date || next instanceof Date
        ? (current ? new Date(current as any).getTime() : null) === (next ? new Date(next as any).getTime() : null)
        : (current ?? null) === (next ?? null);
      if (same) return;
      (data as any)[field] = next;
      before[field] = current ?? null;
      after[field] = next ?? null;
    };

    const frozen = FROZEN_WORK_STATUSES.includes(work.status);
    const touchesDelivery = ['scheduledDate', 'scheduledTime', 'workType', 'title', 'topic', 'caption', 'description', 'assignedToId', 'status']
      .some((key) => (input as any)[key] !== undefined);
    if (frozen && touchesDelivery) {
      throw new BadRequestException(`"${work.title}" is ${work.status.toLowerCase()}; its schedule and content are preserved. Only notes and remarks can change.`);
    }

    if (input.scheduledDate !== undefined) {
      const next = new Date(input.scheduledDate);
      if (isNaN(next.getTime())) throw new BadRequestException('Invalid scheduledDate');
      this.assertWithinSubscription(next, work.subscription, Boolean(input.allowOutsidePeriod));
      set('scheduledDate', work.scheduledDate, next);
      if (data.scheduledDate && !work.originalScheduledDate) {
        data.originalScheduledDate = work.scheduledDate;
      }
    }
    if (input.scheduledTime !== undefined) set('scheduledTime', work.scheduledTime, trimOrNull(input.scheduledTime, 20));
    if (input.workType !== undefined) set('workType', work.workType, this.parseWorkType(input.workType));
    if (input.title !== undefined) {
      const title = trimOrNull(input.title, 300);
      if (!title) throw new BadRequestException('Title cannot be empty');
      if (title.toLowerCase() !== work.title.toLowerCase() && work.subscriptionId) {
        const clash = await tx.work.findFirst({
          where: { subscriptionId: work.subscriptionId, id: { not: work.id }, status: { not: WorkStatus.CANCELLED }, title: { equals: title, mode: 'insensitive' } },
          select: { id: true },
        });
        if (clash) throw new ConflictException(`Another calendar item is already titled "${title}".`);
      }
      set('title', work.title, title);
    }
    if (input.topic !== undefined) set('topic', work.topic, trimOrNull(input.topic, 500));
    if (input.caption !== undefined) set('caption', work.caption, trimOrNull(input.caption));
    if (input.description !== undefined) set('description', work.description, trimOrNull(input.description));
    if (input.internalNotes !== undefined) set('internalNotes', work.internalNotes, trimOrNull(input.internalNotes, 4000));
    if (input.customerRemarks !== undefined) set('customerRemarks', work.customerRemarks, trimOrNull(input.customerRemarks));
    if (input.status !== undefined) {
      const status = String(input.status).toUpperCase() as WorkStatus;
      if (!Object.values(WorkStatus).includes(status)) throw new BadRequestException('Invalid status');
      set('status', work.status, status);
      if (status === WorkStatus.COMPLETED && !work.completedAt) data.completedAt = new Date();
    }

    let newAssignee: number | null | undefined;
    if (input.assignedToId !== undefined) {
      newAssignee = input.assignedToId === null || input.assignedToId === '' ? null : Number(input.assignedToId);
      if (newAssignee !== null && (!Number.isInteger(newAssignee) || newAssignee <= 0)) throw new BadRequestException('Invalid assignedToId');
      if (newAssignee !== null && newAssignee !== work.assignedToId) {
        const employee = await tx.employee.findFirst({ where: { id: newAssignee }, select: { id: true } });
        if (!employee) throw new BadRequestException('Employee not found');
        const perm = await this.workPermissionService.getAllowedActivityTypesForEmployee(newAssignee, customerId);
        const activityType = normalizeActivityType({ ...work, workType: (data.workType as WorkType) || work.workType });
        if (!perm.isFullAccess && !perm.allowedTypes.has(activityType)) {
          throw new BadRequestException(`Employee #${newAssignee} (${perm.role}) cannot be assigned '${activityType}' work.`);
        }
      }
      set('assignedToId', work.assignedToId, newAssignee);
      if (newAssignee && work.status === WorkStatus.SCHEDULED && data.status === undefined) data.status = WorkStatus.ASSIGNED;
      if (newAssignee === null && work.status === WorkStatus.ASSIGNED && data.status === undefined) data.status = WorkStatus.SCHEDULED;
    }

    if (!Object.keys(after).length) {
      return { changed: false, work, before, after, notifications: [] as NotificationDraft[] };
    }

    const updated = await tx.work.update({ where: { id: work.id }, data, include: { assignedTo: { select: { id: true, userId: true, firstName: true, lastName: true } } } });

    // Reassignment: open steps of the previous assignee move to the new one; finished steps keep
    // their original assignee as history.
    if ('assignedToId' in after) {
      await tx.workTask.updateMany({
        where: { workId: work.id, status: { not: TaskStatus.COMPLETED }, ...(work.assignedToId ? { assignedToId: work.assignedToId } : { assignedToId: null }) },
        data: { assignedToId: newAssignee ?? null },
      });
    }

    const notifications: NotificationDraft[] = [];
    const employeeIds = [...new Set([work.assignedToId, updated.assignedToId].filter((id): id is number => Boolean(id)))];
    const employees = employeeIds.length
      ? await tx.employee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, userId: true } })
      : [];
    const userOf = new Map(employees.map((e) => [e.id, e.userId]));
    const when = dayStr(updated.scheduledDate);
    const scheduleChanged = 'scheduledDate' in after || 'scheduledTime' in after;
    const detailsChanged = ['workType', 'title', 'topic', 'caption', 'description', 'status'].some((k) => k in after);

    if ('assignedToId' in after) {
      const oldUser = work.assignedToId ? userOf.get(work.assignedToId) : null;
      const newUser = updated.assignedToId ? userOf.get(updated.assignedToId) : null;
      if (oldUser && oldUser !== newUser) {
        notifications.push({ userId: oldUser, customerId, title: 'Task reassigned', message: `"${updated.title}" has been reassigned to another team member.`, type: 'WORK_UNASSIGNED', data: { workId: work.id } });
      }
      if (newUser) {
        notifications.push({ userId: newUser, customerId, title: 'New task assigned', message: `"${updated.title}" is assigned to you for ${when}.`, type: 'WORK_ASSIGNED', data: { workId: work.id, scheduledDate: when } });
      }
    } else if ((scheduleChanged || detailsChanged) && updated.assignedToId && userOf.get(updated.assignedToId)) {
      notifications.push({
        userId: userOf.get(updated.assignedToId)!,
        customerId,
        title: scheduleChanged ? 'Task rescheduled' : 'Task updated',
        message: scheduleChanged ? `"${updated.title}" moved to ${when}${updated.scheduledTime ? ` ${updated.scheduledTime}` : ''}.` : `Details of "${updated.title}" were updated.`,
        type: scheduleChanged ? 'SCHEDULE_RESCHEDULED' : 'WORK_UPDATED',
        data: { workId: work.id, scheduledDate: when },
      });
    }

    const customerVisible = ['scheduledDate', 'scheduledTime', 'workType', 'title', 'topic', 'caption', 'description', 'status', 'customerRemarks'].some((k) => k in after);
    if (customerVisible && reason === 'admin edit') {
      for (const userId of await this.customerRecipients(customerId, null, tx)) {
        notifications.push({
          userId,
          customerId,
          title: scheduleChanged ? 'Content calendar rescheduled' : 'Content calendar updated',
          message: scheduleChanged ? `"${updated.title}" is now scheduled for ${when}.` : `"${updated.title}" was updated by our team.`,
          type: 'CALENDAR_SCHEDULE_UPDATED',
          data: { workId: work.id, scheduledDate: when },
        });
      }
    }

    this.logger.log(`[CALENDAR_EDIT] customerId=${customerId} workId=${work.id} reason="${reason}" actorUserId=${actor.userId ?? 'NONE'} fields=${Object.keys(after).join(',')}`);
    return { changed: true, work: updated, before, after, notifications };
  }

  private assertWithinSubscription(date: Date, subscription: { startDate: Date; endDate: Date } | null | undefined, allowOutside: boolean) {
    if (!subscription || allowOutside) return;
    const start = new Date(subscription.startDate);
    start.setUTCHours(0, 0, 0, 0);
    if (date < start || date > new Date(subscription.endDate)) {
      throw new BadRequestException(
        `Date must be within the subscription period (${dayStr(subscription.startDate)} to ${dayStr(subscription.endDate)}).`,
      );
    }
  }

  private parseWorkType(value: string): WorkType {
    const type = String(value).trim().toUpperCase() as WorkType;
    if (!Object.values(WorkType).includes(type)) throw new BadRequestException('Invalid content type');
    return type;
  }

  private parseStatusFilter(value?: string): WorkChangeRequestStatus | null {
    if (!value) return null;
    const status = String(value).trim().toUpperCase() as WorkChangeRequestStatus;
    return Object.values(WorkChangeRequestStatus).includes(status) ? status : null;
  }

  private customerWorkSelect() {
    return {
      id: true,
      title: true,
      workType: true,
      status: true,
      scheduledDate: true,
      scheduledTime: true,
      originalScheduledDate: true,
      topic: true,
      caption: true,
      description: true,
      customerRemarks: true,
      subscriptionId: true,
    } as const;
  }

  /** Customer-safe projection: admin-only fields never leave the backend. */
  private customerView<T extends Record<string, any>>(row: T) {
    const { internalNote: _internal, reviewedByUserId: _reviewer, previousSnapshot: _snapshot, ...rest } = row as any;
    if (rest.work) {
      const { internalNotes: _notes, ...work } = rest.work;
      rest.work = work;
    }
    return rest;
  }

  private async customerRecipients(customerId: number, requesterUserId?: number | null, client: Prisma.TransactionClient | PrismaService = this.prisma) {
    const users = await client.user.findMany({
      where: { customerId, isActive: true, deletedAt: null, employee: null },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    const ids = users.map((u) => u.id);
    if (requesterUserId && !ids.includes(requesterUserId)) ids.push(requesterUserId);
    return ids;
  }

  private dedupeNotifications(list: NotificationDraft[]) {
    const seen = new Set<string>();
    return list.filter((n) => {
      const key = `${n.userId}:${n.type}:${n.data?.workId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** Save the in-app row, then push it. Never throws: delivery problems must not fail the change. */
  private async sendNotifications(list: NotificationDraft[]) {
    for (const n of list) {
      try {
        const row = await this.prisma.notification.create({
          data: { customerId: n.customerId, userId: n.userId, title: n.title, message: n.message, type: n.type, data: n.data },
        });
        if (this.notificationService) {
          const payload: Record<string, string> = {};
          for (const [k, v] of Object.entries(n.data)) if (v != null && typeof v !== 'object') payload[k] = String(v);
          await this.notificationService.sendPushNotification({
            existingNotificationId: row.id,
            userId: n.userId,
            customerId: n.customerId,
            title: n.title,
            body: n.message,
            type: n.type,
            data: payload,
          });
        }
      } catch (err: any) {
        this.logger.warn(`[CALENDAR_NOTIFY] type=${n.type} userId=${n.userId} workId=${n.data?.workId} status=FAILED error=${err?.message}`);
      }
    }
  }

  private async notifyAdmins(customerId: number, requestId: number, workTitle: string, requestType: string) {
    if (!this.notificationService) return;
    try {
      const customer = await this.prisma.customer.findUnique({ where: { id: customerId }, select: { name: true } });
      await this.notificationService.notifyAdmins({
        title: 'New calendar change request',
        body: `${customer?.name || `Customer #${customerId}`} requested a ${requestType.toLowerCase().replace('_', ' ')} change for "${workTitle}".`,
        type: 'CALENDAR_CHANGE_REQUESTED',
        data: { changeRequestId: String(requestId), customerId: String(customerId) },
      });
    } catch (err: any) {
      this.logger.warn(`[CALENDAR_NOTIFY] admin notification failed requestId=${requestId}: ${err?.message}`);
    }
  }

  private emit(customerId: number, event: 'PLAN_SCHEDULE_UPDATED' | 'SCHEDULE_STATUS_CHANGED', data: Record<string, any>) {
    try {
      this.planScheduleGateway?.emitPlanScheduleEvent(customerId, { event, ...data });
    } catch (err: any) {
      this.logger.warn(`[CALENDAR_REALTIME] emit failed: ${err?.message}`);
    }
  }

  private async audit(customerId: number, actor: Actor, action: string, workId: number, description: string, details: Record<string, any>, source = 'ADMIN_PANEL', tx?: Prisma.TransactionClient) {
    const write = (client: Prisma.TransactionClient | PrismaService) => client.auditLog.create({
        data: {
          customerId,
          userId: actor.userId ?? null,
          userName: actor.name ?? null,
          userRole: actor.role ?? null,
          source,
          action,
          module: 'Content Calendar',
          description,
          entityType: 'Work',
          entityId: String(workId),
          details: details as any,
        },
      });
    // Inside a transaction the history row commits (or rolls back) together with the change.
    if (tx) {
      await write(tx);
      return;
    }
    try {
      await write(this.prisma);
    } catch (err: any) {
      this.logger.warn(`[CALENDAR_AUDIT] failed action=${action} workId=${workId}: ${err?.message}`);
    }
  }
}
