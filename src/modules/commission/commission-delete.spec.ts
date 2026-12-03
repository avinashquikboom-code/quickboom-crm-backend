import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CommissionStatus } from '@prisma/client';
import { CommissionService } from './commission.service';

describe('CommissionService - Delete & Mobile Sync', () => {
  const makeService = (overrides: Record<string, any> = {}) => {
    const prisma: any = {
      commission: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        groupBy: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockImplementation(async ({ where, data }: any) => ({
          id: where.id,
          ...data,
        })),
      },
      employee: {
        findFirst: jest.fn().mockResolvedValue({ id: 25, userId: 7, customerId: 10, designation: null }),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      ...overrides,
    };

    const rulesService: any = {};
    const service = new CommissionService(prisma, rulesService);
    return { service, prisma };
  };

  it('soft-deletes a PENDING commission and records audit history without touching unrelated records', async () => {
    const { service, prisma } = makeService();
    prisma.commission.findUnique.mockResolvedValue({
      id: 101,
      customerId: 10,
      employeeId: 25,
      leadId: 500,
      orderId: 'ORD-101',
      commissionAmount: 1500,
      status: CommissionStatus.PENDING,
      deletedAt: null,
      employee: { id: 25, firstName: 'Riya', lastName: 'Shah' },
      lead: { id: 500, companyName: 'Acme Pvt Ltd' },
    });

    const result = await service.deleteCommission(10, 101, { id: 99 }, 'Duplicate entry');

    expect(result.success).toBe(true);
    expect(result.previousStatus).toBe(CommissionStatus.PENDING);
    expect(prisma.commission.update).toHaveBeenCalledWith({
      where: { id: 101 },
      data: expect.objectContaining({
        deletedAt: expect.any(Date),
        deletedById: 99,
        deletionReason: 'Duplicate entry',
      }),
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        customerId: 10,
        userId: 99,
        action: 'DELETE',
        entityType: 'COMMISSION',
        entityId: '101',
      }),
    });
  });

  it('soft-deletes an APPROVED but unpaid commission and preserves audit history', async () => {
    const { service, prisma } = makeService();
    prisma.commission.findUnique.mockResolvedValue({
      id: 102,
      customerId: 10,
      employeeId: 25,
      leadId: 501,
      orderId: 'ORD-102',
      commissionAmount: 2200,
      status: CommissionStatus.APPROVED,
      deletedAt: null,
      employee: { id: 25, firstName: 'Riya', lastName: 'Shah' },
      lead: null,
    });

    const result = await service.deleteCommission(10, 102, { id: 99 });

    expect(result.success).toBe(true);
    expect(result.previousStatus).toBe(CommissionStatus.APPROVED);
    expect(prisma.commission.update).toHaveBeenCalledTimes(1);
    expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it('rejects deletion of a PAID commission to protect financial and payroll history', async () => {
    const { service, prisma } = makeService();
    prisma.commission.findUnique.mockResolvedValue({
      id: 103,
      customerId: 10,
      employeeId: 25,
      commissionAmount: 3000,
      status: CommissionStatus.PAID,
      deletedAt: null,
      employee: { id: 25, firstName: 'Riya', lastName: 'Shah' },
      lead: null,
    });

    await expect(service.deleteCommission(10, 103, { id: 99 })).rejects.toThrow(BadRequestException);
    expect(prisma.commission.update).not.toHaveBeenCalled();
  });

  it('enforces tenant isolation and rejects already-deleted commissions', async () => {
    const { service, prisma } = makeService();
    prisma.commission.findUnique.mockResolvedValue({
      id: 104,
      customerId: 999, // different tenant
      employeeId: 25,
      status: CommissionStatus.PENDING,
      deletedAt: null,
    });

    await expect(service.deleteCommission(10, 104, { id: 99 })).rejects.toThrow(NotFoundException);

    prisma.commission.findUnique.mockResolvedValue({
      id: 105,
      customerId: 10,
      employeeId: 25,
      status: CommissionStatus.PENDING,
      deletedAt: new Date(), // already deleted
    });

    await expect(service.deleteCommission(10, 105, { id: 99 })).rejects.toThrow(NotFoundException);
    expect(prisma.commission.update).not.toHaveBeenCalled();
  });

  it('excludes soft-deleted records from Admin Panel list and dashboard totals', async () => {
    const { service, prisma } = makeService();
    await service.getAdminCommissions(10, { page: 1, limit: 20 } as any);

    expect(prisma.commission.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ customerId: 10, deletedAt: null }),
      }),
    );
    expect(prisma.commission.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { customerId: 10, deletedAt: null },
      }),
    );
  });

  it('excludes soft-deleted records from Employee Mobile App /commissions/me list and summary', async () => {
    const { service, prisma } = makeService();
    await service.getEmployeeCommissions(10, 7, { page: 1, limit: 20 } as any);

    expect(prisma.commission.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ customerId: 10, employeeId: 25, deletedAt: null }),
      }),
    );
    expect(prisma.commission.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { customerId: 10, employeeId: 25, deletedAt: null },
      }),
    );
  });
});
