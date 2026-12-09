import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { CustomerService } from './customer.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ScheduleService } from '../schedule/schedule.service';
import { QBIdGenerator } from '../auth/qb-id.generator';
import { WorkService } from '../work/work.service';
import { JwtStrategy } from '../auth/jwt.strategy';
import { ConfigService } from '@nestjs/config';

describe('Customer Recycle Bin, Soft Delete, Restore, Permanent Delete & Auth Protection', () => {
  let service: CustomerService;
  let customers: any[];
  let users: any[];
  let refreshTokens: any[];
  let subscriptions: any[];
  let schedules: any[];
  let payments: any[];
  let auditLogs: any[];
  const superAdmin = { id: 1, role: 'SUPER_ADMIN', firstName: 'Root', lastName: 'Admin' };

  const createTx = () => ({
    customer: {
      update: jest.fn(async ({ where, data }) => {
        const idx = customers.findIndex((c) => c.id === where.id);
        customers[idx] = { ...customers[idx], ...data };
        return customers[idx];
      }),
      delete: jest.fn(async ({ where }) => {
        const idx = customers.findIndex((c) => c.id === where.id);
        const [removed] = customers.splice(idx, 1);
        return removed;
      }),
    },
    user: {
      updateMany: jest.fn(async ({ where, data }) => {
        let count = 0;
        users = users.map((u) => {
          if (where.customerId && u.customerId !== where.customerId) return u;
          if (where.isVerified !== undefined && u.isVerified !== where.isVerified) return u;
          count++;
          return { ...u, ...data };
        });
        return { count };
      }),
      deleteMany: jest.fn(async ({ where }) => {
        const before = users.length;
        users = users.filter((u) => u.customerId !== where.customerId);
        return { count: before - users.length };
      }),
    },
    refreshToken: {
      updateMany: jest.fn(async ({ where, data }) => {
        if (where.user?.employee) return { count: 0 }; // employee-linked users: none in this fixture
        let count = 0;
        refreshTokens = refreshTokens.map((t) => {
          const user = users.find((u) => u.id === t.userId);
          if (where.user?.customerId && user?.customerId !== where.user.customerId) return t;
          count++;
          return { ...t, ...data };
        });
        return { count };
      }),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
    session: { deleteMany: jest.fn(async () => ({ count: 1 })) },
    userDeviceToken: { deleteMany: jest.fn(async () => ({ count: 1 })) },
    userRole: { deleteMany: jest.fn(async () => ({ count: 1 })) },
    customerSubscription: {
      updateMany: jest.fn(async ({ where, data }) => {
        let count = 0;
        subscriptions = subscriptions.map((s) => {
          if (s.customerId !== where.customerId) return s;
          count++;
          return { ...s, ...data };
        });
        return { count };
      }),
      deleteMany: jest.fn(async ({ where }) => {
        const before = subscriptions.length;
        subscriptions = subscriptions.filter((s) => s.customerId !== where.customerId);
        return { count: before - subscriptions.length };
      }),
    },
    monthlySchedule: {
      updateMany: jest.fn(async ({ where, data }) => {
        let count = 0;
        schedules = schedules.map((sc) => {
          if (sc.customerId !== where.customerId) return sc;
          count++;
          return { ...sc, ...data };
        });
        return { count };
      }),
      deleteMany: jest.fn(async ({ where }) => {
        const before = schedules.length;
        schedules = schedules.filter((sc) => sc.customerId !== where.customerId);
        return { count: before - schedules.length };
      }),
    },
    work: { updateMany: jest.fn(async () => ({ count: 0 })), deleteMany: jest.fn(async () => ({ count: 0 })) },
    workTask: { deleteMany: jest.fn(async () => ({ count: 0 })) },
    taskReview: { deleteMany: jest.fn(async () => ({ count: 0 })) },
    taskProof: { deleteMany: jest.fn(async () => ({ count: 0 })) },
    taskHistory: { deleteMany: jest.fn(async () => ({ count: 0 })) },
    task: { deleteMany: jest.fn(async () => ({ count: 0 })) },
    visit: { deleteMany: jest.fn(async () => ({ count: 0 })) },
    notification: { deleteMany: jest.fn(async () => ({ count: 0 })) },
    whatsAppConversation: { updateMany: jest.fn(async () => ({ count: 0 })) },
    leadReminder: { updateMany: jest.fn(async () => ({ count: 0 })) },
    auditLog: {
      updateMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async ({ data }) => {
        const row = { id: auditLogs.length + 1, ...data };
        auditLogs.push(row);
        return row;
      }),
    },
  });

  let tx: ReturnType<typeof createTx>;
  let prisma: any;

  beforeEach(async () => {
    jest.clearAllMocks();
    customers = [
      {
        id: 101,
        name: 'Acme Client',
        companyName: 'Acme Pvt Ltd',
        phone: '9876543210',
        email: 'acme@example.com',
        isActive: true,
        isDeleted: false,
        deletedAt: null,
        permanentlyDeletedAt: null,
        assignedEmployeeId: 5,
        assignedTeamId: 2,
      },
      {
        id: 102,
        name: 'Other Active Client',
        companyName: 'Beta Corp',
        phone: '9999988888',
        email: 'beta@example.com',
        isActive: true,
        isDeleted: false,
        deletedAt: null,
        permanentlyDeletedAt: null,
      },
    ];
    users = [
      { id: 10, customerId: 101, email: 'acme@example.com', isActive: true, isVerified: true, deletedAt: null },
      { id: 11, customerId: 102, email: 'beta@example.com', isActive: true, isVerified: true, deletedAt: null },
    ];
    refreshTokens = [
      { id: 1, userId: 10, token: 'tok-101', isRevoked: false },
      { id: 2, userId: 11, token: 'tok-102', isRevoked: false },
    ];
    subscriptions = [
      { id: 50, customerId: 101, status: 'ACTIVE', deletedAt: null, autoRenew: true, plan: { id: 1, name: 'Pro' } },
    ];
    schedules = [
      { id: 70, customerId: 101, status: 'PENDING', deletedAt: null },
    ];
    payments = [];
    auditLogs = [];
    tx = createTx();

    prisma = {
      customer: {
        findUnique: jest.fn(async ({ where }) => customers.find((c) => c.id === where.id) || null),
        findMany: jest.fn(async () =>
          customers.filter((c) => (c.isDeleted || c.deletedAt) && !c.permanentlyDeletedAt),
        ),
        count: jest.fn(async () =>
          customers.filter((c) => (c.isDeleted || c.deletedAt) && !c.permanentlyDeletedAt).length,
        ),
      },
      paymentHistory: {
        count: jest.fn(async ({ where }) => payments.filter((p) => p.customerId === where.customerId).length),
      },
      invoice: { count: jest.fn(async () => 0) },
      subscriptionInstallment: { count: jest.fn(async () => 0) },
      commission: { count: jest.fn(async () => 0) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };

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

  it('soft-deletes customer into Recycle Bin, revokes tokens, cancels subscriptions/schedules, and leaves other accounts intact', async () => {
    const res = await service.remove(101, superAdmin, 'Requested cancellation');

    expect(res.deletionStatus).toBe('SOFT_DELETED');
    const c101 = customers.find((c) => c.id === 101);
    expect(c101.isDeleted).toBe(true);
    expect(c101.isActive).toBe(false);
    expect(c101.deletedAt).toBeInstanceOf(Date);
    expect(c101.deletionReason).toBe('Requested cancellation');
    expect(c101.deletedByName).toBe('Root Admin');

    expect(users.find((u) => u.id === 10)?.isActive).toBe(false);
    expect(refreshTokens.find((t) => t.id === 1)?.isRevoked).toBe(true);
    expect(subscriptions[0].status).toBe('CANCELED');
    expect(schedules[0].status).toBe('CANCELLED');

    // Other customer unaffected
    expect(customers.find((c) => c.id === 102)?.isDeleted).toBe(false);
    expect(users.find((u) => u.id === 11)?.isActive).toBe(true);
    expect(refreshTokens.find((t) => t.id === 2)?.isRevoked).toBe(false);

    // Appears in Recycle Bin
    const bin = await service.getRecycleBin({}, superAdmin);
    expect(bin.total).toBe(1);
    expect(bin.data[0].id).toBe(101);
    expect(bin.data[0].deletionReason).toBe('Requested cancellation');
  });

  it('restores soft-deleted customer with original ID while keeping cancelled subscriptions cancelled', async () => {
    await service.remove(101, superAdmin, 'Temporary removal');
    const restored = await service.restoreCustomer(101, superAdmin);

    expect(restored.success).toBe(true);
    const c101 = customers.find((c) => c.id === 101);
    expect(c101.isDeleted).toBe(false);
    expect(c101.deletedAt).toBeNull();
    expect(c101.isActive).toBe(true);
    expect(users.find((u) => u.id === 10)?.isActive).toBe(true);
    expect(subscriptions[0].status).toBe('CANCELED');
    expect(auditLogs.some((a) => a.action === 'RESTORE' && a.entityId === '101')).toBe(true);
  });

  it('permanently deletes customer with financial records by anonymizing PII and preserving financial & audit history', async () => {
    payments.push({ id: 500, customerId: 101, amount: 4999 });
    await service.remove(101, superAdmin, 'Soft delete first');

    const perm = await service.permanentDeleteCustomer(101, superAdmin, 'GDPR erasure');
    expect(perm.deletionStatus).toBe('PERMANENTLY_DELETED');
    expect(perm.preservedFinancialRecords).toBe(true);

    const c101 = customers.find((c) => c.id === 101);
    expect(c101.name).toBe('Deleted Customer #101');
    expect(c101.email).toBeNull();
    expect(c101.phone).toBeNull();
    expect(c101.permanentlyDeletedAt).toBeInstanceOf(Date);
    expect(payments).toHaveLength(1);
    expect(auditLogs.some((a) => a.action === 'PERMANENT_DELETE' && a.entityId === '101')).toBe(true);

    const bin = await service.getRecycleBin({}, superAdmin);
    expect(bin.total).toBe(0);
  });

  it('JwtStrategy rejects soft-deleted customer with 403 CUSTOMER_ACCOUNT_DELETED', async () => {
    const strategy = new JwtStrategy(
      { get: jest.fn(() => 'test-secret') } as unknown as ConfigService,
      {
        user: {
          findUnique: jest.fn(async () => ({
            id: 10,
            isActive: false,
            deletedAt: new Date(),
            customerId: 101,
            employee: null,
            customer: { id: 101, isActive: false, isDeleted: true, deletedAt: new Date() },
            userRoles: [],
          })),
        },
      } as unknown as PrismaService,
    );

    await expect(strategy.validate({ sub: 10, role: 'CUSTOMER_ADMIN' })).rejects.toThrow(ForbiddenException);
    try {
      await strategy.validate({ sub: 10, role: 'CUSTOMER_ADMIN' });
    } catch (err: any) {
      expect(err.getResponse()).toEqual(
        expect.objectContaining({
          statusCode: 403,
          code: 'CUSTOMER_ACCOUNT_DELETED',
          message: 'Your account has been deleted or deactivated. Please contact the administrator for assistance.',
        }),
      );
    }
  });

  it('requires Super Admin and valid reason for soft delete and permanent delete', async () => {
    await expect(service.remove(101, { id: 2, role: 'COMPANY_ADMIN' }, 'reason')).rejects.toThrow(ForbiddenException);
    await expect(service.remove(101, superAdmin, '   ')).rejects.toThrow(BadRequestException);
    await expect(service.permanentDeleteCustomer(101, { id: 2, role: 'COMPANY_ADMIN' }, 'reason')).rejects.toThrow(
      ForbiddenException,
    );
    await expect(service.permanentDeleteCustomer(999, superAdmin, 'reason')).rejects.toThrow(NotFoundException);
  });

  it('rejects permanent deletion of active customers when requireSoftDeleted is enabled', async () => {
    await expect(
      service.permanentDeleteCustomer(101, superAdmin, 'Should fail for active', { requireSoftDeleted: true }),
    ).rejects.toThrow(BadRequestException);
    expect(customers.find((c) => c.id === 101)?.isDeleted).toBe(false);
  });

  it('bulk permanently deletes soft-deleted customers, deduplicates IDs, and handles partial failures', async () => {
    customers.push(
      { id: 103, name: 'Active C', email: 'c@example.com', phone: '9999999993', isActive: true, isDeleted: false, deletedAt: null, permanentlyDeletedAt: null },
    );
    await service.remove(101, superAdmin, 'Soft delete 101');
    await service.remove(102, superAdmin, 'Soft delete 102');

    // Non-Super Admin rejected
    await expect(
      service.bulkPermanentDeleteCustomers([101, 102], { id: 2, role: 'COMPANY_ADMIN' }, 'Bulk cleanup'),
    ).rejects.toThrow(ForbiddenException);

    // Empty array rejected
    await expect(
      service.bulkPermanentDeleteCustomers([], superAdmin, 'Bulk cleanup'),
    ).rejects.toThrow(BadRequestException);

    // Partial failure: 101 (soft-deleted), 101 (duplicate), 102 (soft-deleted), 103 (active), 'LEAD-999' (invalid), 999 (missing)
    const bulkRes = await service.bulkPermanentDeleteCustomers(
      [101, 101, 102, 103, 'LEAD-999', 999],
      superAdmin,
      'Bulk cleanup',
    );

    expect(bulkRes.deletedCount).toBe(2);
    expect(bulkRes.failedCount).toBe(3);
    expect(bulkRes.partialSuccess).toBe(true);
    expect(bulkRes.deletedIds).toEqual([101, 102]);
    expect(customers.find((c) => c.id === 101)).toBeUndefined();
    expect(customers.find((c) => c.id === 102)).toBeUndefined();
    // Active customer 103 must be preserved
    expect(customers.find((c) => c.id === 103)?.isDeleted).toBe(false);
    expect(bulkRes.results.find((r) => r.id === 103)?.success).toBe(false);
    expect(bulkRes.results.find((r) => r.id === 103)?.reason).toContain('active');
    expect(bulkRes.results.find((r) => r.id === 'LEAD-999')?.success).toBe(false);
    expect(bulkRes.results.find((r) => r.id === 999)?.success).toBe(false);
  });
});
