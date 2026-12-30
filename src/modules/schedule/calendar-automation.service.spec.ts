import { WorkStatus } from '@prisma/client';
import { CalendarAutomationService } from './calendar-automation.service';

describe('CalendarAutomationService.getCustomerScheduleOverview', () => {
  const makeService = ({
    customer,
    subs = [],
    works = [],
    globalDelay = 2,
  }: {
    customer: any;
    subs?: any[];
    works?: any[];
    globalDelay?: number;
  }) => {
    const prismaMock: any = {
      customer: {
        findFirst: jest.fn(async () => customer),
      },
      customerSubscription: {
        findMany: jest.fn(async () => subs),
      },
      customerCalendarScheduleLog: {
        findMany: jest.fn(async () => []),
      },
      generalSetting: {
        findFirst: jest.fn(async () => ({ calendarDefaultDelayDays: globalDelay })),
      },
      work: {
        findMany: jest.fn(async () => works),
      },
      user: {
        findMany: jest.fn(async () => []),
      },
    };
    return new CalendarAutomationService(prismaMock, {} as any);
  };

  it('resolves active monthly plan dates, delay, and activity counts including null-subscriptionId fallback', async () => {
    const svc = makeService({
      customer: {
        id: 122,
        name: 'Acme Gym',
        calendarAutoScheduleEnabled: true,
        calendarDelayDays: 3,
        calendarCustomStartDate: null,
      },
      subs: [
        {
          id: 55,
          status: 'ACTIVE',
          purchaseDate: new Date('2026-12-20T00:00:00.000Z'),
          startDate: new Date('2026-12-21T00:00:00.000Z'),
          createdAt: new Date('2026-12-20T00:00:00.000Z'),
          plan: { id: 1, name: 'Growth Monthly', calendarDelayDays: 2 },
          invoices: [{ id: 10, status: 'PAID', paidAmount: 9999, totalAmount: 9999, source: 'POS' }],
        },
      ],
      works: [
        { id: 1, status: WorkStatus.SCHEDULED, subscriptionId: 55, scheduledDate: new Date('2026-12-24T10:00:00.000Z') },
        { id: 2, status: WorkStatus.COMPLETED, subscriptionId: 55, scheduledDate: new Date('2026-12-25T10:00:00.000Z') },
        { id: 3, status: WorkStatus.CANCELLED, subscriptionId: 55, scheduledDate: new Date('2026-12-26T10:00:00.000Z') },
        { id: 3, status: WorkStatus.CANCELLED, subscriptionId: 55, scheduledDate: new Date('2026-12-26T10:00:00.000Z') }, // duplicate
      ],
    });

    const res = await svc.getCustomerScheduleOverview(122);
    expect(res.subscriptionId).toBe(55);
    expect(res.planName).toBe('Growth Monthly');
    expect(res.planPurchaseDate).toEqual(new Date('2026-12-20T00:00:00.000Z'));
    expect(res.planActivationDate).toEqual(new Date('2026-12-21T00:00:00.000Z'));
    expect(res.calculatedScheduledStartDate).toEqual(new Date('2026-12-24T10:00:00.000Z'));
    expect(res.actualCalendarStartDate).toEqual(new Date('2026-12-24T10:00:00.000Z'));
    expect(res.delayDays).toBe(3);
    expect(res.configSource).toBe('CUSTOMER');
    expect(res.generationStatus).toBe('GENERATED');
    expect(res.activityCounts).toEqual({ active: 1, completed: 1, cancelled: 1 });
  });

  it('resolves partially paid PENDING POS subscription when no ACTIVE subscription exists', async () => {
    const svc = makeService({
      customer: {
        id: 123,
        name: 'Beta Studio',
        calendarAutoScheduleEnabled: true,
        calendarDelayDays: null,
        calendarCustomStartDate: null,
      },
      subs: [
        {
          id: 77,
          status: 'PENDING',
          purchaseDate: new Date('2026-12-28T00:00:00.000Z'),
          startDate: null,
          createdAt: new Date('2026-12-28T00:00:00.000Z'),
          plan: { id: 2, name: 'Pro Plan', calendarDelayDays: 2 },
          invoices: [{ id: 12, status: 'PARTIALLY_PAID', paidAmount: 5000, totalAmount: 15000, source: 'POS' }],
        },
      ],
      works: [],
    });

    const res = await svc.getCustomerScheduleOverview(123);
    expect(res.subscriptionId).toBe(77);
    expect(res.planPurchaseDate).toEqual(new Date('2026-12-28T00:00:00.000Z'));
    expect(res.planActivationDate).toBeNull();
    expect(res.calculatedScheduledStartDate).toEqual(new Date('2026-12-30T10:00:00.000Z'));
    expect(res.generationStatus).toBe('PENDING');
  });

  it('returns NO_ACTIVE_PLAN and zero counts when customer has no active/pending subscription', async () => {
    const svc = makeService({
      customer: {
        id: 124,
        name: 'No Plan Customer',
        calendarAutoScheduleEnabled: true,
        calendarDelayDays: null,
        calendarCustomStartDate: null,
      },
      subs: [],
      works: [],
    });

    const res = await svc.getCustomerScheduleOverview(124);
    expect(res.subscriptionId).toBeNull();
    expect(res.planPurchaseDate).toBeNull();
    expect(res.planActivationDate).toBeNull();
    expect(res.calculatedScheduledStartDate).toBeNull();
    expect(res.actualCalendarStartDate).toBeNull();
    expect(res.generationStatus).toBe('NO_ACTIVE_PLAN');
    expect(res.activityCounts).toEqual({ active: 0, completed: 0, cancelled: 0 });
  });
});
