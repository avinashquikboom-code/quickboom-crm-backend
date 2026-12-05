import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { SubscriptionStatus } from '@prisma/client';
import { CustomerController } from './customer.controller';
import { CustomerService } from './customer.service';

describe('Customer Calendar Schedule PDF', () => {
  const futureDate = new Date(Date.now() + 30 * 86400_000);
  const pastDate = new Date(Date.now() - 10 * 86400_000);

  function createService(opts?: {
    customer?: any;
    subscriptions?: any[];
    works?: any[];
    monthlySchedules?: any[];
  }) {
    const prisma: any = {
      customer: {
        findFirst: jest.fn(async () =>
          opts && 'customer' in opts
            ? opts.customer
            : {
                id: 101,
                name: 'Acme Tech',
                companyName: 'Acme Tech Pvt Ltd',
                phone: '+919876543210',
                email: 'acme@test.com',
                deletedAt: null,
                assignedEmployee: 'Rohan Sharma',
                assignedEmployeeRel: { firstName: 'Rohan', lastName: 'Sharma' },
              },
        ),
      },
      customerSubscription: {
        findMany: jest.fn(async () =>
          opts?.subscriptions !== undefined
            ? opts.subscriptions
            : [
                {
                  id: 201,
                  customerId: 101,
                  status: SubscriptionStatus.ACTIVE,
                  startDate: pastDate,
                  endDate: futureDate,
                  createdAt: pastDate,
                  plan: { id: 1, name: 'Growth Plan' },
                },
              ],
        ),
      },
      work: {
        findMany: jest.fn(async () =>
          opts?.works !== undefined
            ? opts.works
            : [
                {
                  id: 1,
                  title: 'Kickoff Strategy Call',
                  description: 'Initial onboarding',
                  scheduledDate: new Date('2026-12-07T00:00:00.000Z'),
                  scheduledTime: '10:00 AM',
                  status: 'COMPLETED',
                  assignedTo: { firstName: 'Rohan', lastName: 'Sharma' },
                },
                {
                  id: 2,
                  title: 'Reel Shoot (Rescheduled)',
                  description: 'Product shoot',
                  scheduledDate: new Date('2027-01-12T00:00:00.000Z'),
                  scheduledTime: '03:30 PM',
                  status: 'SCHEDULED',
                  assignedTo: { firstName: 'Amit', lastName: 'Patel' },
                },
              ],
        ),
      },
      monthlySchedule: {
        findMany: jest.fn(async () => opts?.monthlySchedules ?? []),
      },
    };

    return new CustomerService(prisma, {} as any, {} as any, {} as any);
  }

  it('generates a valid multi-month PDF buffer for active subscription with completed & rescheduled activities', async () => {
    const service = createService();
    const res = await service.generateCustomerCalendarSchedulePdf(101);
    expect(res.activityCount).toBe(2);
    expect(res.filename).toBe('Acme_Tech_Pvt_Ltd_Work_Calendar_Schedule.pdf');
    expect(res.buffer.slice(0, 5).toString('utf8')).toBe('%PDF-');
    expect(res.buffer.length).toBeGreaterThan(1000);
  });

  it('throws NotFoundException when customer is deleted, subscription expired, or no schedules exist', async () => {
    const deletedSvc = createService({ customer: null });
    await expect(deletedSvc.generateCustomerCalendarSchedulePdf(101)).rejects.toThrow(NotFoundException);

    const expiredSvc = createService({
      subscriptions: [
        {
          id: 202,
          customerId: 101,
          status: SubscriptionStatus.ACTIVE,
          startDate: new Date('2025-01-01T00:00:00.000Z'),
          endDate: pastDate,
          plan: { id: 1, name: 'Old Plan' },
        },
      ],
    });
    await expect(expiredSvc.generateCustomerCalendarSchedulePdf(101)).rejects.toThrow(NotFoundException);

    const emptySvc = createService({ works: [], monthlySchedules: [] });
    await expect(emptySvc.generateCustomerCalendarSchedulePdf(101)).rejects.toThrow(NotFoundException);
  });

  it('prevents a customer from downloading another customer PDF and sets Content-Type application/pdf', async () => {
    const mockCustomerSvc = {
      generateCustomerCalendarSchedulePdf: jest.fn(async () => ({
        buffer: Buffer.from('%PDF-1.4\n'),
        filename: 'Acme_Work_Calendar_Schedule.pdf',
        activityCount: 1,
      })),
    };
    const controller = new CustomerController(
      mockCustomerSvc as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const mockRes: any = { set: jest.fn(), send: jest.fn((b) => b) };

    await expect(
      controller.downloadCalendarSchedulePdf(
        { id: 10, customerId: 101, role: 'CUSTOMER' },
        mockRes,
        '999',
      ),
    ).rejects.toThrow(ForbiddenException);

    await controller.downloadCalendarSchedulePdf(
      { id: 10, customerId: 101, role: 'CUSTOMER' },
      mockRes,
    );
    expect(mockCustomerSvc.generateCustomerCalendarSchedulePdf).toHaveBeenCalledWith(101, {
      month: undefined,
      year: undefined,
    });
    expect(mockRes.set).toHaveBeenCalledWith(
      expect.objectContaining({
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="Acme_Work_Calendar_Schedule.pdf"',
      }),
    );
  });
});
