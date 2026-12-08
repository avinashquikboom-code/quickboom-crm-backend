import { TaskStatus, WorkStatus } from '@prisma/client';
import {
  ActivityPermission,
  activityTypeForStep,
  permissionAllows,
  pickStepOwner,
} from './work-permission.service';

/**
 * Clean-up of pipeline steps that were given to someone whose role does not do them, by the old allocation
 * (the work's assignee took every step, and the editing step fell back to the shooter).
 *
 * Only steps that have not started are touched: the step is PENDING and its work is SCHEDULED or ASSIGNED.
 * Each fix moves the step to the work's assignee or editor if their role does it, otherwise to nobody
 * (the team sync assigns it later). Nothing else about the step or the work changes.
 */

export const OPEN_WORK_STATUSES: WorkStatus[] = [WorkStatus.SCHEDULED, WorkStatus.ASSIGNED];

export type OpenStepRow = {
  id: number;
  title: string;
  status: TaskStatus;
  assignedToId: number | null;
  work: {
    id: number;
    status: WorkStatus;
    customerId: number;
    assignedToId: number | null;
    editorId: number | null;
  };
};

export type StepFix = {
  stepId: number;
  workId: number;
  customerId: number;
  title: string;
  activityType: string;
  from: number;
  /** null = nobody on the work has the role; the step is opened for the team sync / a manager. */
  to: number | null;
};

export type StepSkip = { stepId: number; reason: string };

/** Returns the role for an employee in a customer, or null when it cannot be read (the step is then skipped). */
export type PermissionLookup = (employeeId: number, customerId: number) => Promise<ActivityPermission | null>;

export async function planRoleStepFixes(
  rows: OpenStepRow[],
  lookup: PermissionLookup,
): Promise<{ fixes: StepFix[]; skipped: StepSkip[] }> {
  // Each (employee, customer) role is read once, however many steps they hold.
  const cache = new Map<string, Promise<ActivityPermission | null>>();
  const permOf = (employeeId: number, customerId: number) => {
    const key = `${employeeId}:${customerId}`;
    if (!cache.has(key)) cache.set(key, lookup(employeeId, customerId));
    return cache.get(key)!;
  };

  const fixes: StepFix[] = [];
  const skipped: StepSkip[] = [];

  for (const row of rows) {
    if (row.status !== TaskStatus.PENDING || !OPEN_WORK_STATUSES.includes(row.work.status)) {
      skipped.push({ stepId: row.id, reason: 'already started or finished' });
      continue;
    }
    const activityType = activityTypeForStep(row.title);
    if (!activityType) continue; // needs no role, so it cannot be mismatched
    if (row.assignedToId === null) continue; // open already

    const { customerId } = row.work;
    const assigneePerm = await permOf(row.assignedToId, customerId);
    if (!assigneePerm) {
      skipped.push({ stepId: row.id, reason: 'role could not be read' });
      continue;
    }
    if (permissionAllows(assigneePerm, activityType)) continue; // correct already

    const candidates = await Promise.all([
      row.work.assignedToId
        ? permOf(row.work.assignedToId, customerId).then((perm) => ({ id: row.work.assignedToId, perm }))
        : Promise.resolve({ id: null, perm: null }),
      row.work.editorId
        ? permOf(row.work.editorId, customerId).then((perm) => ({ id: row.work.editorId, perm }))
        : Promise.resolve({ id: null, perm: null }),
    ]);

    fixes.push({
      stepId: row.id,
      workId: row.work.id,
      customerId,
      title: row.title,
      activityType,
      from: row.assignedToId,
      to: pickStepOwner(row.title, candidates),
    });
  }

  return { fixes, skipped };
}

/**
 * Applies fixes one by one. Each update is guarded: it only changes a step that still has the assignee the plan
 * saw, is still PENDING, and whose work has not started. Anything that changed since the plan is counted as a conflict.
 */
export async function applyRoleStepFixes(
  prisma: { workTask: { updateMany: (args: any) => Promise<{ count: number }> } },
  fixes: StepFix[],
): Promise<{ updated: number; conflicts: number }> {
  let updated = 0;
  let conflicts = 0;
  for (const fix of fixes) {
    const result = await prisma.workTask.updateMany({
      where: {
        id: fix.stepId,
        assignedToId: fix.from,
        status: TaskStatus.PENDING,
        work: { status: { in: OPEN_WORK_STATUSES } },
      },
      data: { assignedToId: fix.to },
    });
    if (result.count === 1) updated += 1;
    else conflicts += 1;
  }
  return { updated, conflicts };
}
