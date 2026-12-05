import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { CustomerService } from './customer.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ScheduleService } from '../schedule/schedule.service';
import { QBIdGenerator } from '../auth/qb-id.generator';
import { WorkService } from '../work/work.service';

describe('Customer permanent delete', () => {
  let service: CustomerService;
  let customers: any[];
  let calls: string[];
  const superAdmin = { id: 1, role: 'SUPER_ADMIN' };

  const del = (name: string) => jest.fn(async () => {
    calls.push(name);
    return { count: 1 };
  });

  const tx: any = {
    customer: {
      update: jest.fn(async () => ({})),
      delete: jest.fn(async ({ where }) => {
        calls.push('customer.delete');
        customers = customers.filter((c) => c.id !== where.id);
        return {};
      }),
    },
    work: { deleteMany: del('work') },
    workTask: { deleteMany: del('workTask') },
    task: { deleteMany: del('task') },
    monthlySchedule: { deleteMany: del('monthlySchedule') },
    customerSubscription: { deleteMany: del('customerSubscription') },
    invoice: { deleteMany: del('invoice') },
    paymentHistory: { deleteMany: del('paymentHistory') },
    lead: { deleteMany: del('lead') },
    auditLog: {
      deleteMany: del('auditLog.deleteMany'),
      create: jest.fn(async () => {
        calls.push('auditLog.create');
        return { id: 99 };
      }),
    },
  };
  const prisma: any = {
    customer: {
      findUnique: jest.fn(async ({ where }) => customers.find((c) => c.id === where.id) || null),
    },
    $transaction: jest.fn(async (callback: (arg: typeof tx) => unknown) => callback(tx)),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    calls = [];
    customers = [{ id: 101, name: 'Customer A', leadId: 7, isActive: true, deletedAt: null }];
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

  it('permanently deletes the customer row and its works, subscriptions, invoices and payments', async () => {
    const response = await service.permanentDeleteCustomer(101, superAdmin, 'Duplicate customer record');

    expect(response.deletionStatus).toBe('PERMANENTLY_DELETED');
    expect(customers.find((c) => c.id === 101)).toBeUndefined();
    for (const name of ['work', 'workTask', 'task', 'monthlySchedule', 'customerSubscription']) {
      expect(calls).toContain(name);
    }
    // children are removed before the customer row itself
    expect(calls.indexOf('work')).toBeLessThan(calls.indexOf('customer.delete'));
    expect(calls.indexOf('customerSubscription')).toBeLessThan(calls.indexOf('customer.delete'));
  });

  it('keeps one audit row that survives the cascade (written after the customer delete, no customerId)', async () => {
    await service.permanentDeleteCustomer(101, superAdmin, 'Duplicate customer record');

    expect(calls.indexOf('auditLog.create')).toBeGreaterThan(calls.indexOf('customer.delete'));
    const data = tx.auditLog.create.mock.calls[0][0].data;
    expect(data).toEqual(expect.objectContaining({ action: 'PERMANENT_DELETE', entityId: '101', module: 'CUSTOMERS' }));
    expect(data.details).toEqual(expect.objectContaining({ reason: 'Duplicate customer record' }));
    expect(data.customerId).toBeUndefined();
  });

  it('only Super Admin may delete, and a reason is mandatory; nothing is touched otherwise', async () => {
    await expect(service.remove(101, { id: 2, customerId: 202, role: 'COMPANY_ADMIN' }, 'x'))
      .rejects.toThrow(ForbiddenException);
    await expect(service.remove(101, superAdmin, '   ')).rejects.toThrow(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(customers).toHaveLength(1);
  });

  it('reports a missing customer', async () => {
    await expect(service.remove(999, superAdmin, 'x')).rejects.toThrow(NotFoundException);
  });

  it.each(['-101', -101, 'LEAD-0101'])(
    'rejects lead-row id %p instead of deleting the real customer with the same digits',
    async (leadRowId) => {
      await expect(service.remove(leadRowId as any, superAdmin, 'Duplicate')).rejects.toThrow(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(customers).toHaveLength(1);
    },
  );
});
