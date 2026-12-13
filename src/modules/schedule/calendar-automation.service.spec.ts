import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CalendarAutomationService } from './calendar-automation.service';

describe('CalendarAutomationService', () => {
  const makeService = (overrides: Record<string, any> = {}) => {
    const prisma = {
      generalSetting: {
        findFirst: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockImplementation(async ({ create }) => create),
      },
      plan: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 10,
            name: 'Pro Plan',
            code: 'PRO',
            isActive: true,
            calendarAutoScheduleEnabled: null,
            calendarDelayDays: null,
          },
        ]),
        findFirst: jest.fn().mockResolvedValue({ id: 10, name: 'Pro Plan' }),
        update: jest.fn().mockImplementation(async ({ data }) => ({ id: 10, ...data })),
      },
      customer: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue({
          id: 5,
          name: 'Acme',
          calendarAutoScheduleEnabled: null,
          calendarDelayDays: null,
          calendarCustomStartDate: null,
        }),
        update: jest.fn().mockImplementation(async ({ data }) => ({ id: 5, ...data })),
      },
      customerSubscription: {
        findFirst: jest.fn().mockResolvedValue({
          id: 99,
          customerId: 5,
          planId: 10,
          status: 'ACTIVE',
          createdAt: new Date('2026-12-10T10:00:00Z'),
          startDate: new Date('2026-12-10T10:00:00Z'),
          calendarScheduledStartDate: new Date('2026-12-12T10:00:00Z'),
          calendarDelayDaysSnapshot: 2,
          calendarConfigSource: 'GLOBAL',
          calendarGenerationStatus: 'GENERATED',
          plan: { id: 10, name: 'Pro Plan', calendarDelayDays: null },
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      work: {
        findFirst: jest.fn().mockResolvedValue({
          scheduledDate: new Date('2026-12-12T10:00:00Z'),
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 3 }),
      },
      customerCalendarScheduleLog: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      ...overrides,
    };

    const workService = {
      generatePlanSchedules: jest.fn().mockResolvedValue({
        success: true,
        createdCount: 4,
      }),
      reconcilePlanSchedules: jest.fn().mockResolvedValue({
        success: true,
        updatedCount: 4,
        createdCount: 0,
        preservedCount: 0,
        deduplicatedCount: 0,
      }),
    };

    return {
      service: new CalendarAutomationService(prisma as any, workService as any),
      prisma,
      workService,
    };
  };

  it('returns default 2-day global setting when no custom config exists', async () => {
    const { service } = makeService();
    const res = await service.getSettings();
    expect(res.global.enabled).toBe(true);
    expect(res.global.defaultDelayDays).toBe(2);
    expect(res.plans[0].effectiveDelayDays).toBe(2);
  });

  it('supports immediate (0 day) and custom global delays and validates bounds', async () => {
    const { service, prisma } = makeService();
    await service.updateGlobalSettings({ enabled: true, defaultDelayDays: 0 }, 1);
    expect(prisma.generalSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ calendarDefaultDelayDays: 0 }),
      }),
    );

    await expect(
      service.updateGlobalSettings({ defaultDelayDays: -1 }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.updateGlobalSettings({ defaultDelayDays: 400 }),
    ).rejects.toThrow(BadRequestException);
  });

  it('configures plan-level and customer-level overrides and logs audit entries', async () => {
    const { service, prisma } = makeService();
    await service.updatePlanConfig(10, { enabled: true, delayDays: 3 });
    expect(prisma.plan.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { calendarAutoScheduleEnabled: true, calendarDelayDays: 3 },
      }),
    );

    await service.updateCustomerConfig(5, { delayDays: 7 }, 1);
    expect(prisma.customer.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { calendarDelayDays: 7 },
      }),
    );
    expect(prisma.customerCalendarScheduleLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'CONFIG_UPDATED', delayDays: 7 }),
      }),
    );
  });

  it('triggers immediate rescheduling via reconciliation without duplicating works', async () => {
    const { service, prisma, workService } = makeService();
    const res = await service.rescheduleCustomerCalendar(5, { immediate: true }, 1);
    expect(res.success).toBe(true);
    expect(res.updatedCount).toBe(4);
    expect(res.createdCount).toBe(0);
    expect(prisma.work.updateMany).not.toHaveBeenCalled();
    expect(workService.reconcilePlanSchedules).toHaveBeenCalledWith(
      5,
      99,
      expect.any(Date),
    );
    expect(prisma.customerCalendarScheduleLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'IMMEDIATE_TRIGGER', delayDays: 0 }),
      }),
    );
  });

  it('throws NotFoundException when cancelling without an active subscription', async () => {
    const { service } = makeService({
      customerSubscription: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    });
    await expect(service.cancelPendingSchedule(5, 1)).rejects.toThrow(
      NotFoundException,
    );
  });
});
