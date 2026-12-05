import { SubscriptionStatus, TaskStatus, WorkStatus } from '@prisma/client';

/**
 * Subscription → production Work lifecycle rules.
 *
 * Plan schedules are Work rows linked to a CustomerSubscription. When that subscription is
 * deleted, deactivated, or superseded by a new purchase, its not-yet-started Work must leave
 * the active calendars. Started/finished Work is kept untouched as history.
 */

/** Work that has not been started yet: safe to cancel when its subscription ends. */
export const UNSTARTED_WORK_STATUSES: WorkStatus[] = [WorkStatus.SCHEDULED, WorkStatus.ASSIGNED];

/** Subscription states whose unstarted Work must not appear in active calendars. */
export const INACTIVE_SUBSCRIPTION_STATUSES: SubscriptionStatus[] = [
  SubscriptionStatus.CANCELED,
  SubscriptionStatus.EXPIRED,
];

/**
 * Prisma `Work` where-fragment: Work that belongs in an active calendar from the subscription's
 * point of view. Keeps manual Work (no subscription), Work of live subscriptions, and any Work
 * already started or finished (history), and drops unstarted Work of deleted/cancelled/expired
 * subscriptions.
 */
export const ELIGIBLE_SUBSCRIPTION_WORK_WHERE = {
  OR: [
    { subscriptionId: null },
    { subscription: { deletedAt: null, status: { notIn: INACTIVE_SUBSCRIPTION_STATUSES } } },
    { status: { notIn: UNSTARTED_WORK_STATUSES } },
  ],
};

/**
 * Cancel the unstarted Work (and its pending workflow steps) of the given subscriptions.
 * `db` is a PrismaService or a transaction client. Returns the number of Work rows cancelled.
 */
export async function cancelUnstartedWorkForSubscriptions(
  db: any,
  subscriptionIds: number[],
): Promise<number> {
  const ids = Array.from(new Set((subscriptionIds || []).map(Number).filter((n) => n > 0)));
  if (ids.length === 0 || !db?.work?.findMany) return 0;

  const works = await db.work.findMany({
    where: { subscriptionId: { in: ids }, status: { in: UNSTARTED_WORK_STATUSES } },
    select: { id: true },
  });
  const workIds = works.map((w: { id: number }) => w.id);
  if (workIds.length === 0) return 0;

  await db.work.updateMany({
    where: { id: { in: workIds }, status: { in: UNSTARTED_WORK_STATUSES } },
    data: { status: WorkStatus.CANCELLED },
  });
  await db.workTask.updateMany({
    where: { workId: { in: workIds }, status: TaskStatus.PENDING },
    data: { status: TaskStatus.CANCELLED },
  });
  return workIds.length;
}
