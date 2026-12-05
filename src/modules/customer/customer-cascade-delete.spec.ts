import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ScheduleStatus, SubscriptionStatus, TaskStatus, WorkStatus } from '@prisma/client';
import { CustomerService } from './customer.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ScheduleService } from '../schedule/schedule.service';
import { QBIdGenerator } from '../auth/qb-id.generator';
import { WorkService } from '../work/work.service';

describe('Customer archive lifecycle', () => {
  let service: CustomerService;
  const customer = { id: 101, name: 'Customer A', isActive: true, deletedAt: null };
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const tx = {
    customer: { update: jest.fn(async ({ data }) => Object.assign(customer, data)) },
    customerSubscription: {
      findMany: jest.fn().mockResolvedValue([
        { id: 1, status: SubscriptionStatus.ACTIVE, endDate: new Date(Date.now() + 86400000), deletedAt: null },
        { id: 2, status: SubscriptionStatus.ACTIVE, endDate: new Date(Date.now() + 86400000), deletedAt: null },
      ]),
      updateMany,
    },
    work: {
      findMany: jest.fn().mockResolvedValue([{ id: 11 }, { id: 12 }]),
      updateMany,
    },
    workTask: { updateMany },
    task: {
      findMany: jest.fn().mockResolvedValue([{ id: 21 }]),
      updateMany,
    },
    monthlySchedule: {
      findMany: jest.fn().mockResolvedValue([{ id: 31 }]),
      updateMany,
    },
    leadReminder: { findMany: jest.fn().mockResolvedValue([]), updateMany },
    lead: { updateMany },
    visit: { findMany: jest.fn().mockResolvedValue([]), updateMany },
    influencerBooking: { findMany: jest.fn().mockResolvedValue([]), updateMany },
    contact: { updateMany },
    whatsAppConversation: { updateMany },
    notification: { updateMany },
    sendDetailsDelivery: { findMany: jest.fn().mockResolvedValue([]), updateMany },
    leadStageWhatsAppDelivery: { findMany: jest.fn().mockResolvedValue([]), updateMany },
    leadStageEmailDelivery: { findMany: jest.fn().mockResolvedValue([]), updateMany },
    auditLog: { create: jest.fn().mockResolvedValue({ id: 99 }) },
  };
  const prisma = {
    customer: { findUnique: jest.fn(async () => customer) },
    $transaction: jest.fn(async (callback: (arg: typeof tx) => unknown) => callback(tx)),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    Object.assign(customer, { isActive: true, deletedAt: null });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CustomerService,
        { provide: PrismaService, useValue: prisma },
        { provide: ScheduleService, useValue: {} },
        { provide: QBIdGenerator, useValue: { generateQBUserId: jest.fn() } },
        { provide: WorkService, useValue: {} },
      ],
    }).compile();
    service = module.get(CustomerService);
  });

  it('archives customer, cancels its active schedule rows, and preserves payment history', async () => {
    const response = await service.remove(101, { id: 1, role: 'SUPER_ADMIN' }, 'Duplicate customer record');

    expect(response.deletionStatus).toBe('ARCHIVED');
    expect(response.affectedSubscriptionIds).toEqual([1, 2]);
    expect(response.cancelledScheduleIds).toEqual([31]);
    expect(response.cancelledWorkIds).toEqual([11, 12]);
    expect(response.cancelledTaskIds).toEqual([21]);
    expect(customer.isActive).toBe(false);
    expect(customer.deletedAt).toBeInstanceOf(Date);
    expect(tx.customerSubscription.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 1, deletedAt: null },
      data: expect.objectContaining({ status: SubscriptionStatus.CANCELED }),
    }));
    expect((tx as any).auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'DELETE', entityId: '101', details: expect.objectContaining({ reason: 'Duplicate customer record' }) }),
    }));
    expect(tx.work.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: WorkStatus.CANCELLED },
    }));
    expect(tx.task.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: TaskStatus.CANCELLED },
    }));
    expect(tx.monthlySchedule.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: ScheduleStatus.CANCELLED }),
    }));
    expect((prisma as any).paymentHistory).toBeUndefined();
  });

  it('enforces tenant isolation before changing customer state', async () => {
    await expect(service.remove(101, { id: 2, customerId: 202, role: 'COMPANY_ADMIN' }))
      .rejects.toThrow(ForbiddenException);
    expect(customer.isActive).toBe(true);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each(['-101', -101, 'LEAD-0101'])(
    'rejects lead-row id %p instead of archiving the real customer with the same digits',
    async (leadRowId) => {
      await expect(service.remove(leadRowId as any, { id: 1, role: 'SUPER_ADMIN' }, 'Duplicate'))
        .rejects.toThrow(BadRequestException);
      expect(customer.isActive).toBe(true);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );
});
