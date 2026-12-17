import { ScheduleStatus, WorkStatus } from '@prisma/client';

const UNSTARTED_WORK_STATUSES: WorkStatus[] = [
  WorkStatus.SCHEDULED,
  WorkStatus.ASSIGNED,
];

/** Schedules nobody has started: safe to remove together with the plan that generated them. */
const UNSTARTED_SCHEDULE_STATUSES: ScheduleStatus[] = [
  ScheduleStatus.PLANNED,
  ScheduleStatus.CANCELLED,
  ScheduleStatus.OVERDUE,
];

export interface SubscriptionDependentsResult {
  deletedWorkCount: number;
  deletedScheduleCount: number;
}

/**
 * Remove the calendar/schedule data that only exists because of the given subscriptions. Must run
 * inside the caller's transaction, BEFORE the CustomerSubscription rows are deleted.
 *
 * Removed:  unstarted Work (+ WorkTask), unstarted MonthlySchedule, schedule logs, installments.
 * Preserved: Plan master rows, started/completed Work and schedules (service history), invoices,
 *            PaymentHistory, InvoicePayment, coupon redemptions and audit logs. Their FK to the
 *            subscription is ON DELETE SET NULL, so nothing is left dangling.
 */
export async function removeSubscriptionDependents(
  tx: any,
  subscriptionIds: number[],
): Promise<SubscriptionDependentsResult> {
  const ids = Array.from(new Set(subscriptionIds.filter((n) => Number.isInteger(n) && n > 0)));
  if (ids.length === 0) return { deletedWorkCount: 0, deletedScheduleCount: 0 };

  let deletedWorkCount = 0;
  if (tx.work?.findMany) {
    const unstarted: Array<{ id: number }> = await tx.work.findMany({
      where: { subscriptionId: { in: ids }, status: { in: UNSTARTED_WORK_STATUSES } },
      select: { id: true },
    });
    const workIds = unstarted.map((w) => w.id);
    if (workIds.length > 0) {
      await tx.workTask?.deleteMany?.({ where: { workId: { in: workIds } } });
      const res = await tx.work.deleteMany({ where: { id: { in: workIds } } });
      deletedWorkCount = Number(res?.count ?? workIds.length);
    }
  }

  let deletedScheduleCount = 0;
  if (tx.monthlySchedule?.deleteMany) {
    const res = await tx.monthlySchedule.deleteMany({
      where: { subscriptionId: { in: ids }, status: { in: UNSTARTED_SCHEDULE_STATUSES } },
    });
    deletedScheduleCount = Number(res?.count ?? 0);
  }

  await tx.customerCalendarScheduleLog?.deleteMany?.({ where: { subscriptionId: { in: ids } } });
  await tx.subscriptionInstallment?.deleteMany?.({ where: { subscriptionId: { in: ids } } });

  return { deletedWorkCount, deletedScheduleCount };
}
