import { BadRequestException, NotFoundException } from '@nestjs/common';
import { validatePlanDateEdit } from './plan-date-edit.util';
import { CalendarAutomationService } from './calendar-automation.service';

const d = (s: string) => new Date(s);
const NOW = d('2026-12-16T10:00:00Z');
const sub = (over: any = {}) => ({ status: 'ACTIVE', billingCycle: 'MONTHLY', startDate: d('2026-12-10T00:00:00Z'), endDate: d('2027-01-10T23:59:59.999Z'), ...over });
const R = 'Customer requested later start';

describe('validatePlanDateEdit', () => {
  it('requires a reason', () => {
    expect(() => validatePlanDateEdit(sub(), { startDate: '2026-12-20', reason: '  ' }, NOW)).toThrow(/reason/i);
  });
  it('start change alone keeps the end date (no silent recalculation)', () => {
    const r = validatePlanDateEdit(sub(), { startDate: '2026-12-20', reason: R }, NOW);
    expect(r.startDate.toISOString()).toBe('2026-12-20T00:00:00.000Z');
    expect(r.endDate.toISOString()).toBe('2027-01-10T23:59:59.999Z');
    expect(r.endChanged).toBe(false);
    expect(r.suggestedEndDate.toISOString().slice(0, 10)).toBe('2027-01-20');
  });
  it('recalculateEndDate derives end from billing cycle only when asked', () => {
    const r = validatePlanDateEdit(sub({ billingCycle: 'YEARLY' }), { startDate: '2026-12-20', recalculateEndDate: true, reason: R }, NOW);
    expect(r.endDate.toISOString()).toBe('2027-12-20T23:59:59.999Z');
    expect(r.endIsOverride).toBe(false);
  });
  it('explicit end date is an override and normalised to end of day UTC', () => {
    const r = validatePlanDateEdit(sub(), { endDate: '2027-03-01', reason: R }, NOW);
    expect(r.endDate.toISOString()).toBe('2027-03-01T23:59:59.999Z');
    expect(r.endIsOverride).toBe(true);
  });
  it('rejects invalid ranges, past end for live plans, >60 months, no-op, cancelled', () => {
    expect(() => validatePlanDateEdit(sub(), { startDate: '2027-02-01', reason: R }, NOW)).toThrow(/after the start/);
    expect(() => validatePlanDateEdit(sub(), { endDate: '2026-12-01', reason: R }, NOW)).toThrow(BadRequestException);
    expect(() => validatePlanDateEdit(sub(), { endDate: '2035-01-01', reason: R }, NOW)).toThrow(/60 months/);
    expect(() => validatePlanDateEdit(sub(), { startDate: '2026-12-10', reason: R }, NOW)).toThrow(/No date change/);
    expect(() => validatePlanDateEdit(sub({ status: 'CANCELED' }), { startDate: '2026-12-20', reason: R }, NOW)).toThrow(/cancelled/);
    expect(() => validatePlanDateEdit(sub(), { startDate: 'garbage', reason: R }, NOW)).toThrow(/Invalid/);
  });
  it('expired plan may still have its history corrected', () => {
    const r = validatePlanDateEdit(sub({ status: 'EXPIRED', endDate: d('2026-11-10T23:59:59.999Z'), startDate: d('2026-10-10T00:00:00Z') }), { endDate: '2026-11-12', reason: R }, NOW);
    expect(r.endChanged).toBe(true);
  });
});

function build(subRow: any) {
  const prisma: any = {
    customerSubscription: {
      findFirst: jest.fn(async ({ where }: any) => (subRow && where.customerId === subRow.customerId && (!where.id || where.id === subRow.id) && (!where.status || where.status === subRow.status) ? subRow : null)),
      update: jest.fn(async ({ data }: any) => ({ ...subRow, ...data })),
    },
    customer: { update: jest.fn(async () => ({})) },
    work: { updateMany: jest.fn(), update: jest.fn(), create: jest.fn() },
    customerCalendarScheduleLog: { create: jest.fn(async () => ({})) },
    auditLog: { create: jest.fn(async () => ({})) },
  };
  const work: any = { reconcilePlanSchedules: jest.fn(async () => ({ success: true, updatedCount: 3, createdCount: 0, preservedCount: 2, deduplicatedCount: 0 })) };
  return { service: new CalendarAutomationService(prisma, work), prisma, work };
}
const row = (over: any = {}) => ({ id: 10, customerId: 5, status: 'ACTIVE', billingCycle: 'MONTHLY', startDate: d('2026-12-10T00:00:00Z'), endDate: d('2027-01-10T23:59:59.999Z'), createdAt: d('2026-12-09T00:00:00Z'), calendarDelayDaysSnapshot: 2, ...over });

describe('subscription date + calendar management', () => {
  it('plan date edit updates only that subscription, leaves schedules/customer alone, and audits with reason', async () => {
    const { service, prisma, work } = build(row());
    const res: any = await service.updateSubscriptionDates(5, 10, { startDate: '2026-12-20', reason: R }, 99, 'Admin A');
    expect(prisma.customerSubscription.update).toHaveBeenCalledTimes(1);
    expect(prisma.customerSubscription.update.mock.calls[0][0].data).toEqual({ startDate: d('2026-12-20T00:00:00Z'), endDate: d('2027-01-10T23:59:59.999Z') });
    expect(work.reconcilePlanSchedules).not.toHaveBeenCalled();
    expect(prisma.work.updateMany).not.toHaveBeenCalled();
    expect(prisma.customer.update).not.toHaveBeenCalled();
    expect(res.calendarUnchanged).toBe(true);
    const log = prisma.customerCalendarScheduleLog.create.mock.calls[0][0].data;
    expect(log).toMatchObject({ action: 'PLAN_DATES_UPDATED', subscriptionId: 10, actorUserId: 99, previousStartDate: d('2026-12-10T00:00:00Z'), newStartDate: d('2026-12-20T00:00:00Z') });
    expect(log.notes).toContain(R);
    expect(prisma.auditLog.create.mock.calls[0][0].data.details).toMatchObject({ reason: R, oldEndDate: d('2027-01-10T23:59:59.999Z') });
  });

  it("another customer's subscription is not found", async () => {
    const { service } = build(row());
    await expect(service.updateSubscriptionDates(6, 10, { startDate: '2026-12-20', reason: R })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('per-subscription calendar reschedule reconciles that plan, keeps customer-wide date untouched, logs reason', async () => {
    const { service, prisma, work } = build(row());
    const res: any = await service.rescheduleCustomerCalendar(5, { newStartDate: '2026-12-22' }, 99, { subscriptionId: 10, reason: R });
    expect(work.reconcilePlanSchedules).toHaveBeenCalledWith(5, 10, d('2026-12-22T10:00:00Z'));
    expect(prisma.customer.update).not.toHaveBeenCalled();
    expect(prisma.customerSubscription.update.mock.calls.every((c: any) => !('startDate' in c[0].data) && !('endDate' in c[0].data))).toBe(true);
    expect(prisma.customerCalendarScheduleLog.create.mock.calls[0][0].data.notes).toContain(`Reason: ${R}`);
    expect(res).toMatchObject({ success: true, updatedCount: 3, preservedCount: 2 });
  });

  it('calendar of a non-active (unpaid/pending) plan cannot be scheduled', async () => {
    const { service, work } = build(row({ status: 'PENDING' }));
    await expect(service.rescheduleCustomerCalendar(5, { newStartDate: '2026-12-22' }, 1, { subscriptionId: 10, reason: R })).rejects.toThrow(/ACTIVE/);
    expect(work.reconcilePlanSchedules).not.toHaveBeenCalled();
  });

  it('legacy customer-wide reschedule still records the customer date (unchanged behaviour)', async () => {
    const { service, prisma } = build(row());
    await service.rescheduleCustomerCalendar(5, { newStartDate: '2026-12-22' }, 1);
    expect(prisma.customer.update).toHaveBeenCalled();
  });
});
