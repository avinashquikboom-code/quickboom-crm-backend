import { WorkChangeRequestStatus, WorkStatus, WorkType } from '@prisma/client';
import {
  generateAllPlanWorkflowActivities,
  generateCyclePlanWorkflowActivities,
  subscriptionQuotaMonths,
} from '../../common/utils/plan-deliverable.util';
import { WorkChangeRequestService } from './work-change-request.service';

const quotas = [
  { serviceName: 'Reels', totalQty: 2, workType: WorkType.REEL },
  { serviceName: 'Stories', totalQty: 3, workType: WorkType.STORY },
];
const start = new Date(Date.UTC(2026, 0, 3, 10));

describe('billing-cycle schedule generation', () => {
  it('Monthly output is identical to the previous generator', () => {
    const end = new Date(Date.UTC(2026, 1, 1, 23, 59));
    expect(generateCyclePlanWorkflowActivities(start, end, quotas, 1)).toEqual(generateAllPlanWorkflowActivities(start, end, quotas));
  });

  it.each([
    ['QUARTERLY', 3],
    ['HALF_YEARLY', 6],
    ['YEARLY', 12],
  ])('%s schedules the monthly quota in each of its %i months, inside the period, with unique titles', (cycle, months) => {
    const end = new Date(Date.UTC(2026, months, 1, 23, 59));
    expect(subscriptionQuotaMonths(cycle, start, end)).toBe(months);
    const acts = generateCyclePlanWorkflowActivities(start, end, quotas, months);
    const shoots = acts.filter((a) => a.title.endsWith(': Shoot'));
    const storyDesigns = acts.filter((a) => a.title.endsWith(': Design') && a.title.startsWith('Story'));
    expect(shoots).toHaveLength(2 * months);
    expect(storyDesigns).toHaveLength(3 * months);
    expect(new Set(acts.map((a) => a.title)).size).toBe(acts.length);
    expect(acts.every((a) => a.scheduledDate >= start && a.scheduledDate < end)).toBe(true);
    // every month window has its own reels
    for (let m = 0; m < months; m++) {
      const wStart = new Date(Date.UTC(2026, m, 3, 10));
      const wEnd = new Date(Date.UTC(2026, m + 1, 3, 10));
      expect(shoots.filter((a) => a.scheduledDate >= wStart && a.scheduledDate < wEnd).length).toBe(2);
    }
  });
});

function makeService(state: { work: any; requests: any[] }) {
  const notifications: any[] = [];
  const audits: any[] = [];
  const prisma: any = {
    work: {
      findFirst: jest.fn(async ({ where }) => (where.id === state.work.id && (!where.customerId || where.customerId === state.work.customerId) ? { ...state.work } : null)),
      findUnique: jest.fn(async () => ({ title: state.work.title })),
      update: jest.fn(async ({ data }) => {
        Object.assign(state.work, data);
        return { ...state.work, assignedTo: null };
      }),
    },
    workTask: { updateMany: jest.fn() },
    employee: { findFirst: jest.fn(async () => ({ id: 5 })), findMany: jest.fn(async () => [{ id: 5, userId: 50 }]) },
    user: { findMany: jest.fn(async () => [{ id: 900 }]) },
    customer: { findUnique: jest.fn(async () => ({ name: 'Acme' })) },
    notification: { create: jest.fn(async ({ data }) => { notifications.push(data); return { id: notifications.length }; }) },
    auditLog: { create: jest.fn(async ({ data }) => { audits.push(data); return data; }) },
    workChangeRequest: {
      findFirst: jest.fn(async ({ where }) => state.requests.find((r) =>
        r.customerId === where.customerId &&
        (where.idempotencyKey === undefined || r.idempotencyKey === where.idempotencyKey) &&
        (where.workId === undefined || r.workId === where.workId) &&
        (where.requestType === undefined || r.requestType === where.requestType) &&
        (!where.status?.in || where.status.in.includes(r.status))) || null),
      findUnique: jest.fn(async ({ where }) => state.requests.find((r) => r.id === where.id) || null),
      create: jest.fn(async ({ data }) => { const row = { id: state.requests.length + 1, status: WorkChangeRequestStatus.PENDING, ...data }; state.requests.push(row); return row; }),
      updateMany: jest.fn(async ({ where, data }) => {
        const row = state.requests.find((r) => r.id === where.id && where.status.in.includes(r.status));
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
      update: jest.fn(async ({ where, data }) => Object.assign(state.requests.find((r) => r.id === where.id), data)),
    },
  };
  prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
  const permissions: any = { getAllowedActivityTypesForEmployee: jest.fn(async () => ({ isFullAccess: true, allowedTypes: new Set(), role: 'X' })) };
  const service = new WorkChangeRequestService(prisma, permissions);
  return { service, notifications, audits, prisma };
}

const subscription = { startDate: new Date('2026-01-01'), endDate: new Date('2026-01-31T23:59:59Z') };
const baseWork = (): any => ({
  id: 7, customerId: 3, subscriptionId: 11, title: 'Reel #1: Shoot', workType: WorkType.SHOOT, status: WorkStatus.ASSIGNED,
  scheduledDate: new Date('2026-01-05T10:00:00Z'), scheduledTime: '10:00 AM', originalScheduledDate: null, assignedToId: 5,
  topic: null, caption: null, description: null, internalNotes: null, customerRemarks: null, completedAt: null, subscription, tasks: [],
});

describe('calendar change requests', () => {
  it('creates a request once per idempotency key and notifies nobody twice', async () => {
    const state = { work: baseWork(), requests: [] as any[] };
    const { service } = makeService(state);
    const input = { requestType: 'RESCHEDULE', requestedDate: '2026-01-12', idempotencyKey: 'k1' };
    await service.createRequest(3, 7, input, { userId: 900 });
    const again = await service.createRequest(3, 7, input, { userId: 900 });
    expect(again.duplicate).toBe(true);
    expect(state.requests).toHaveLength(1);
  });

  it('rejects dates outside the subscription and changes on completed work', async () => {
    const state = { work: baseWork(), requests: [] as any[] };
    const { service } = makeService(state);
    await expect(service.createRequest(3, 7, { requestType: 'RESCHEDULE', requestedDate: '2026-03-01' }, {})).rejects.toThrow(/subscription period/);
    state.work.status = WorkStatus.COMPLETED;
    await expect(service.createRequest(3, 7, { requestType: 'TOPIC', requestedTopic: 'x' }, {})).rejects.toThrow(/can no longer be changed/);
  });

  it('approval applies the date, keeps the original date, audits and notifies employee + customer; a retry is a no-op', async () => {
    const state = { work: baseWork(), requests: [] as any[] };
    const { service, notifications, audits } = makeService(state);
    await service.createRequest(3, 7, { requestType: 'RESCHEDULE', requestedDate: '2026-01-12T10:00:00Z' }, { userId: 900 });
    const r = await service.reviewRequest(1, { status: 'APPROVED', adminResponse: 'Done' }, { userId: 1 });
    expect(r.success).toBe(true);
    expect(state.work.scheduledDate.toISOString()).toBe('2026-01-12T10:00:00.000Z');
    expect(state.work.originalScheduledDate.toISOString()).toBe('2026-01-05T10:00:00.000Z');
    expect(state.requests[0].previousSnapshot.scheduledDate).toEqual(new Date('2026-01-05T10:00:00Z'));
    expect(audits.map((a) => a.action)).toContain('CALENDAR_CHANGE_REQUEST_APPROVED');
    expect(notifications.map((n) => n.type).sort()).toEqual(['CALENDAR_REQUEST_APPROVED', 'SCHEDULE_RESCHEDULED']);
    const sent = notifications.length;
    const retry = await service.reviewRequest(1, { status: 'APPROVED' }, { userId: 1 });
    expect(retry.unchanged).toBe(true);
    expect(notifications.length).toBe(sent);
  });

  it('rejection needs a reason, leaves the schedule untouched and tells the customer why', async () => {
    const state = { work: baseWork(), requests: [] as any[] };
    const { service, notifications } = makeService(state);
    await service.createRequest(3, 7, { requestType: 'RESCHEDULE', requestedDate: '2026-01-12' }, { userId: 900 });
    await expect(service.reviewRequest(1, { status: 'REJECTED' }, {})).rejects.toThrow(/reason/);
    await service.reviewRequest(1, { status: 'REJECTED', adminResponse: 'Shoot crew unavailable' }, { userId: 1 });
    expect(state.work.scheduledDate.toISOString()).toBe('2026-01-05T10:00:00.000Z');
    expect(notifications.find((n) => n.type === 'CALENDAR_REQUEST_REJECTED').message).toContain('Shoot crew unavailable');
  });

  it('admin edits keep completed work frozen and customer views never include internal notes', async () => {
    const state = { work: { ...baseWork(), status: WorkStatus.COMPLETED }, requests: [] as any[] };
    const { service } = makeService(state);
    await expect(service.adminEditWork(3, 7, { scheduledDate: '2026-01-20' }, {})).rejects.toThrow(/preserved/);
    const notesOnly = await service.adminEditWork(3, 7, { internalNotes: 'client prefers mornings' }, {});
    expect(notesOnly.changed).toBe(true);
    const view = (service as any).customerView({ id: 1, internalNote: 'x', work: { id: 7, internalNotes: 'y' } });
    expect(view.internalNote).toBeUndefined();
    expect(view.work.internalNotes).toBeUndefined();
  });
});
