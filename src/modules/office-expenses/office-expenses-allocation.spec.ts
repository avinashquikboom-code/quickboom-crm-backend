import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { OfficeExpenseStatus, OfficeExpenseType } from '@prisma/client';
import { OfficeExpensesService } from './office-expenses.service';
import {
  OfficeExpenseAllocationMethodDto,
  OfficeExpenseAllocationScopeDto,
  OfficeExpenseTypeDto,
} from './dto/office-expense.dto';
import { HrmProjectsService } from '../hrm-projects/hrm-projects.service';

describe('Project-wise & Common Expense Allocations + Reconciliation', () => {
  const adminUser = { id: 1, role: 'ADMIN', customerId: 100, name: 'Admin' };
  const employeeUser = { id: 25, role: 'EMPLOYEE', customerId: 100, name: 'Dev' };

  function createPrismaMock() {
    const prisma: any = {
      officeExpenseCategory: {
        count: jest.fn().mockResolvedValue(17),
        findFirst: jest.fn().mockResolvedValue({ id: 5, customerId: 100, name: 'Cloud' }),
      },
      officeExpense: {
        create: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      officeExpenseProjectAllocation: {
        createMany: jest.fn().mockResolvedValue({ count: 3 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      officeExpenseAuditLog: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      hrmProject: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([{ id: 1 }, { id: 2 }, { id: 3 }]),
      },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    return prisma;
  }

  it('requires projectId for PROJECT_SPECIFIC expenses', async () => {
    const prisma = createPrismaMock();
    const svc = new OfficeExpensesService(prisma);

    await expect(
      svc.createExpense(
        100,
        {
          expenseType: OfficeExpenseTypeDto.REGULAR,
          categoryId: 5,
          title: 'AWS Hosting',
          amount: 5000,
          expenseDate: '2026-04-01',
          allocationScope: OfficeExpenseAllocationScopeDto.PROJECT_SPECIFIC,
        },
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('allocates ALL_PROJECTS equally with exact paise rounding reconciliation', async () => {
    const prisma = createPrismaMock();
    const svc = new OfficeExpensesService(prisma);

    const createdExpense = {
      id: 501,
      customerId: 100,
      amount: 100,
      status: OfficeExpenseStatus.DRAFT,
      allocationScope: 'ALL_PROJECTS',
      allocationMethod: 'EQUAL',
      auditLogs: [],
      projectAllocations: [],
    };
    prisma.officeExpense.create.mockResolvedValue(createdExpense);
    prisma.officeExpense.findFirst.mockResolvedValue(createdExpense);

    await svc.createExpense(
      100,
      {
        expenseType: OfficeExpenseTypeDto.FIXED,
        categoryId: 5,
        title: 'Shared Internet',
        amount: 100,
        expenseDate: '2026-04-01',
        allocationScope: OfficeExpenseAllocationScopeDto.ALL_PROJECTS,
        allocationMethod: OfficeExpenseAllocationMethodDto.EQUAL,
      },
      adminUser,
    );

    const rows = prisma.officeExpenseProjectAllocation.createMany.mock.calls[0][0].data;
    expect(rows).toHaveLength(3);
    expect(rows.map((r: any) => r.allocatedAmount)).toEqual([33.34, 33.33, 33.33]);
    const sum = rows.reduce((acc: number, r: any) => acc + r.allocatedAmount, 0);
    expect(Math.round(sum * 100) / 100).toBe(100);
  });

  it('rejects PERCENTAGE allocation when percentages do not sum to 100%', async () => {
    const prisma = createPrismaMock();
    const svc = new OfficeExpensesService(prisma);

    await expect(
      svc.createExpense(
        100,
        {
          expenseType: OfficeExpenseTypeDto.REGULAR,
          categoryId: 5,
          title: 'Common Software',
          amount: 10000,
          expenseDate: '2026-04-01',
          allocationScope: OfficeExpenseAllocationScopeDto.SELECTED_PROJECTS,
          allocationMethod: OfficeExpenseAllocationMethodDto.PERCENTAGE,
          allocations: [
            { projectId: 1, allocationPercent: 50 },
            { projectId: 2, allocationPercent: 40 },
          ],
        },
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects CUSTOM_AMOUNT allocation when amounts do not equal expense amount', async () => {
    const prisma = createPrismaMock();
    const svc = new OfficeExpensesService(prisma);

    await expect(
      svc.createExpense(
        100,
        {
          expenseType: OfficeExpenseTypeDto.REGULAR,
          categoryId: 5,
          title: 'Common Equipment',
          amount: 10000,
          expenseDate: '2026-04-01',
          allocationScope: OfficeExpenseAllocationScopeDto.SELECTED_PROJECTS,
          allocationMethod: OfficeExpenseAllocationMethodDto.CUSTOM_AMOUNT,
          allocations: [
            { projectId: 1, allocatedAmount: 4000 },
            { projectId: 2, allocatedAmount: 4000 },
          ],
        },
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('blocks modifying allocations on an already PAID historical expense and logs audit on unpaid update', async () => {
    const prisma = createPrismaMock();
    const svc = new OfficeExpensesService(prisma);

    prisma.officeExpense.findFirst.mockResolvedValueOnce({
      id: 600,
      customerId: 100,
      amount: 30000,
      status: OfficeExpenseStatus.PAID,
    });

    await expect(
      svc.updateExpenseAllocations(
        100,
        600,
        {
          allocationScope: OfficeExpenseAllocationScopeDto.ALL_PROJECTS,
          allocationMethod: OfficeExpenseAllocationMethodDto.EQUAL,
        },
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);

    // Unpaid expense succeeds and writes audit log
    const unpaid = {
      id: 601,
      customerId: 100,
      amount: 30000,
      status: OfficeExpenseStatus.APPROVED,
      auditLogs: [],
      projectAllocations: [],
    };
    prisma.officeExpense.findFirst.mockResolvedValue(unpaid);
    await svc.updateExpenseAllocations(
      100,
      601,
      {
        allocationScope: OfficeExpenseAllocationScopeDto.ALL_PROJECTS,
        allocationMethod: OfficeExpenseAllocationMethodDto.EQUAL,
      },
      adminUser,
    );
    expect(prisma.officeExpenseAuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'ALLOCATION_UPDATED' }),
      }),
    );
  });

  it('reconciles direct + allocated common + unallocated === total eligible without double counting', async () => {
    const prisma = createPrismaMock();
    const svc = new OfficeExpensesService(prisma);

    prisma.officeExpense.findMany.mockResolvedValue([
      {
        id: 1,
        amount: 45000,
        paidAmount: 45000,
        allocationScope: 'PROJECT_SPECIFIC',
        projectId: 1,
        projectAllocations: [],
      },
      {
        id: 2,
        amount: 30000,
        paidAmount: null,
        allocationScope: 'ALL_PROJECTS',
        projectId: null,
        projectAllocations: [
          { projectId: 1, allocatedAmount: 10000 },
          { projectId: 2, allocatedAmount: 10000 },
          { projectId: 3, allocatedAmount: 10000 },
        ],
      },
      {
        id: 3,
        amount: 25000,
        paidAmount: 25000,
        allocationScope: 'UNALLOCATED',
        projectId: null,
        projectAllocations: [],
      },
    ]);

    const rec = await svc.getCompanyReconciliationSummary(100, adminUser);
    expect(rec.totalDirectProjectExpenses).toBe(45000);
    expect(rec.totalAllocatedCommonExpenses).toBe(30000);
    expect(rec.totalUnallocatedOfficeExpenses).toBe(25000);
    expect(rec.totalEligibleOfficeExpenses).toBe(100000);
    expect(rec.reconciled).toBe(true);
    expect(rec.discrepancyAmount).toBe(0);
  });

  it('computes Project Financial Overview separating Paid, Approved Unpaid, and Pending, and enforces RBAC', async () => {
    const prisma = createPrismaMock();
    const projSvc = new HrmProjectsService(prisma);

    await expect(projSvc.getProjectFinancialOverview(100, 1, {}, employeeUser)).rejects.toThrow(
      ForbiddenException,
    );

    prisma.hrmProject.findFirst.mockResolvedValue({
      id: 1,
      name: 'Customer App',
      code: 'CUST-APP',
      estimatedBudget: 200000,
      actualCost: 0,
      status: 'ACTIVE',
    });
    prisma.officeExpense.findMany.mockResolvedValue([
      {
        id: 10,
        expenseType: OfficeExpenseType.REGULAR,
        amount: 45000,
        paidAmount: 45000,
        status: OfficeExpenseStatus.PAID,
        expenseDate: new Date('2026-04-02'),
        category: { name: 'Cloud' },
      },
      {
        id: 11,
        expenseType: OfficeExpenseType.REGULAR,
        amount: 5000,
        paidAmount: null,
        status: OfficeExpenseStatus.PENDING_APPROVAL,
        expenseDate: new Date('2026-04-03'),
        category: { name: 'Testing' },
      },
    ]);
    prisma.officeExpenseProjectAllocation.findMany.mockResolvedValue([
      {
        id: 90,
        expenseId: 20,
        projectId: 1,
        allocationPercent: 50,
        allocatedAmount: 15000,
        expense: {
          id: 20,
          expenseType: OfficeExpenseType.FIXED,
          amount: 30000,
          paidAmount: null,
          status: OfficeExpenseStatus.APPROVED,
          expenseDate: new Date('2026-04-01'),
          category: { name: 'Rent' },
        },
      },
    ]);

    const overview = await projSvc.getProjectFinancialOverview(100, 1, {}, adminUser);
    expect(overview.summary.estimatedBudget).toBe(200000);
    expect(overview.summary.directProjectExpenses).toBe(50000);
    expect(overview.summary.allocatedCommonExpenses).toBe(15000);
    expect(overview.summary.totalProjectExpenses).toBe(65000);
    expect(overview.summary.remainingBudget).toBe(135000);
    expect(overview.summary.budgetUtilizationPercent).toBe(32.5);
    expect(overview.summary.actualPaidCost).toBe(45000);
    expect(overview.summary.approvedUnpaidCost).toBe(15000);
    expect(overview.summary.pendingApprovalAmount).toBe(5000);
  });
});
