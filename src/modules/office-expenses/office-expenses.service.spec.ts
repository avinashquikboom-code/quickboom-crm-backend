import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  OfficeExpenseConfigStatus,
  OfficeExpenseFrequency,
  OfficeExpenseStatus,
  OfficeExpenseType,
} from '@prisma/client';
import {
  OfficeExpenseConfigStatusDto,
  OfficeExpenseFrequencyDto,
  OfficeExpenseTypeDto,
} from './dto/office-expense.dto';
import { OfficeExpensesService } from './office-expenses.service';

describe('OfficeExpensesService', () => {
  const adminUser = { id: 1, role: 'ADMIN', customerId: 100 };
  const employeeUser = { id: 25, role: 'EMPLOYEE', customerId: 100 };

  function createPrismaMock() {
    const prisma: any = {
      officeExpenseCategory: {
        count: jest.fn().mockResolvedValue(17),
        createMany: jest.fn().mockResolvedValue({ count: 17 }),
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        create: jest.fn(),
      },
      recurringOfficeExpense: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      officeExpense: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      officeExpenseAuditLog: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    return prisma;
  }

  let prisma: any;
  let notificationService: any;
  let auditLogService: any;
  let service: OfficeExpensesService;

  beforeEach(() => {
    prisma = createPrismaMock();
    notificationService = { create: jest.fn().mockResolvedValue(undefined) };
    auditLogService = { log: jest.fn().mockResolvedValue(undefined) };
    service = new OfficeExpensesService(
      prisma,
      undefined,
      notificationService,
      auditLogService,
    );
  });

  describe('Recurring Fixed Expense Config & Occurrence Generation', () => {
    it('creates a monthly recurring config with initial nextDueDate = startDate', async () => {
      prisma.officeExpenseCategory.findFirst.mockResolvedValue({
        id: 10,
        customerId: 100,
        expenseType: OfficeExpenseType.FIXED,
        name: 'Rent',
      });
      // Future startDate so createRecurringConfig does not auto-generate immediately
      const futureDate = '2099-01-05';
      const createdCfg = {
        id: 1,
        customerId: 100,
        title: 'HQ Office Rent',
        nextDueDate: new Date(`${futureDate}T00:00:00.000Z`),
        status: OfficeExpenseConfigStatus.ACTIVE,
        amount: 75000,
      };
      prisma.recurringOfficeExpense.create.mockResolvedValue(createdCfg);
      prisma.recurringOfficeExpense.findUnique.mockResolvedValue(createdCfg);

      const res = await service.createRecurringConfig(
        100,
        {
          title: 'HQ Office Rent',
          categoryId: 10,
          vendorName: 'Skyline Properties',
          amount: 75000,
          frequency: OfficeExpenseFrequencyDto.MONTHLY,
          startDate: futureDate,
          paymentMethod: 'BANK_TRANSFER',
        },
        adminUser,
      );

      expect(res.title).toBe('HQ Office Rent');
      expect(res.nextDueDate).toEqual(new Date(`${futureDate}T00:00:00.000Z`));
      expect(res.status).toBe(OfficeExpenseConfigStatus.ACTIVE);
    });

    it('generates an occurrence and advances nextDueDate for QUARTERLY frequency', async () => {
      const config = {
        id: 5,
        customerId: 100,
        branchId: null,
        categoryId: 11,
        title: 'Quarterly Maintenance',
        description: 'AC & Elevator',
        vendorName: 'Facility Corp',
        amount: 15000,
        frequency: OfficeExpenseFrequency.QUARTERLY,
        startDate: new Date('2026-01-10T00:00:00.000Z'),
        nextDueDate: new Date('2026-01-10T00:00:00.000Z'),
        paymentMethod: 'NEFT',
        attachmentUrl: null,
        attachmentName: null,
        notes: null,
        status: OfficeExpenseConfigStatus.ACTIVE,
        createdById: 1,
      };
      prisma.recurringOfficeExpense.findFirst.mockResolvedValue(config);
      prisma.officeExpense.findFirst.mockResolvedValue(null);
      prisma.officeExpense.create.mockImplementation(({ data }: any) =>
        Promise.resolve({ id: 201, ...data }),
      );
      prisma.recurringOfficeExpense.update.mockResolvedValue({
        ...config,
        nextDueDate: new Date('2026-04-10T00:00:00.000Z'),
      });

      const result = await service.generateOccurrenceForConfig(5, adminUser);

      expect(result.created).toBe(true);
      expect(result.duplicatePrevented).toBe(false);
      expect(result.expense.id).toBe(201);
      expect(result.expense.periodKey).toBe('2026-Q1');
      expect(result.expense.status).toBe(OfficeExpenseStatus.PENDING_APPROVAL);
      expect(prisma.recurringOfficeExpense.update).toHaveBeenCalledWith({
        where: { id: 5 },
        data: { nextDueDate: new Date('2026-04-10T00:00:00.000Z') },
      });
    });

    it('prevents duplicate occurrence generation for the same periodKey', async () => {
      prisma.recurringOfficeExpense.findFirst.mockResolvedValue({
        id: 5,
        customerId: 100,
        categoryId: 11,
        title: 'Internet',
        amount: 2500,
        frequency: OfficeExpenseFrequency.MONTHLY,
        nextDueDate: new Date('2026-03-01T00:00:00.000Z'),
        status: OfficeExpenseConfigStatus.ACTIVE,
        createdById: 1,
      });
      prisma.officeExpense.findFirst.mockResolvedValue({
        id: 99,
        periodKey: '2026-03',
        amount: 2500,
      });

      const result = await service.generateOccurrenceForConfig(5, adminUser);
      expect(result.created).toBe(false);
      expect(result.duplicatePrevented).toBe(true);
      expect(result.expense.id).toBe(99);
      expect(prisma.officeExpense.create).not.toHaveBeenCalled();
    });

    it('pauses a recurring config without modifying historical paid expense records', async () => {
      prisma.recurringOfficeExpense.findFirst.mockResolvedValue({
        id: 5,
        customerId: 100,
        status: OfficeExpenseConfigStatus.ACTIVE,
      });
      prisma.recurringOfficeExpense.update.mockResolvedValue({
        id: 5,
        customerId: 100,
        status: OfficeExpenseConfigStatus.PAUSED,
      });

      const updated = await service.updateRecurringConfig(
        100,
        5,
        { status: OfficeExpenseConfigStatusDto.PAUSED },
        adminUser,
      );

      expect(updated.status).toBe(OfficeExpenseConfigStatus.PAUSED);
      expect(prisma.officeExpense.update).not.toHaveBeenCalled();
    });
  });

  describe('Regular Expense & Approval Workflow', () => {
    it('creates a regular expense in DRAFT status and logs audit trail', async () => {
      prisma.officeExpenseCategory.findFirst.mockResolvedValue({
        id: 20,
        customerId: 100,
        expenseType: OfficeExpenseType.REGULAR,
        name: 'Stationery',
      });
      const createdRecord = {
        id: 301,
        customerId: 100,
        expenseType: OfficeExpenseType.REGULAR,
        categoryId: 20,
        title: 'Printer Paper & Pens',
        vendorName: 'Staples',
        amount: 1250.5,
        status: OfficeExpenseStatus.DRAFT,
        createdById: 25,
      };
      prisma.officeExpense.create.mockResolvedValue(createdRecord);
      prisma.officeExpense.findFirst.mockResolvedValue(createdRecord);

      const created = await service.createExpense(
        100,
        {
          expenseType: OfficeExpenseTypeDto.REGULAR,
          categoryId: 20,
          title: 'Printer Paper & Pens',
          vendorName: 'Staples',
          amount: 1250.5,
          expenseDate: '2026-03-15',
          submitImmediately: false,
        },
        employeeUser,
      );

      expect(created.id).toBe(301);
      expect(created.expenseType).toBe(OfficeExpenseType.REGULAR);
      expect(created.status).toBe(OfficeExpenseStatus.DRAFT);
      expect(prisma.officeExpenseAuditLog.create).toHaveBeenCalled();
    });

    it('transitions DRAFT -> PENDING_APPROVAL -> APPROVED -> PAID and blocks duplicate payment', async () => {
      const baseExpense = {
        id: 400,
        customerId: 100,
        title: 'Courier Charges',
        amount: 800,
        status: OfficeExpenseStatus.DRAFT,
        createdById: 25,
      };
      const submittedExpense = { ...baseExpense, status: OfficeExpenseStatus.PENDING_APPROVAL };
      const approvedExpense = { ...baseExpense, status: OfficeExpenseStatus.APPROVED };
      const paidExpense = {
        ...baseExpense,
        status: OfficeExpenseStatus.PAID,
        paymentReference: 'TXN-991',
      };

      // submitExpense: 1st findFirst (check) -> update -> 2nd findFirst (getExpenseById)
      prisma.officeExpense.findFirst
        .mockResolvedValueOnce(baseExpense)
        .mockResolvedValueOnce(submittedExpense);
      prisma.officeExpense.update.mockResolvedValueOnce(submittedExpense);

      const submitted = await service.submitExpense(100, 400, employeeUser);
      expect(submitted.status).toBe(OfficeExpenseStatus.PENDING_APPROVAL);

      // approveExpense: 1st findFirst -> update -> 2nd findFirst (getExpenseById)
      prisma.officeExpense.findFirst
        .mockResolvedValueOnce(submittedExpense)
        .mockResolvedValueOnce(approvedExpense);
      prisma.officeExpense.update.mockResolvedValueOnce(approvedExpense);

      const approved = await service.approveExpense(100, 400, { notes: 'OK' }, adminUser);
      expect(approved.status).toBe(OfficeExpenseStatus.APPROVED);

      // payExpense: 1st findFirst -> update -> 2nd findFirst (getExpenseById)
      prisma.officeExpense.findFirst
        .mockResolvedValueOnce(approvedExpense)
        .mockResolvedValueOnce(paidExpense);
      prisma.officeExpense.update.mockResolvedValueOnce(paidExpense);

      const paid = await service.payExpense(
        100,
        400,
        { paidAt: '2026-03-16', paymentMethod: 'UPI', paymentReference: 'TXN-991' },
        adminUser,
      );
      expect(paid.status).toBe(OfficeExpenseStatus.PAID);

      // Duplicate pay attempt must fail
      prisma.officeExpense.findFirst.mockResolvedValueOnce(paidExpense);
      await expect(
        service.payExpense(
          100,
          400,
          { paidAt: '2026-03-16', paymentMethod: 'UPI', paymentReference: 'TXN-992' },
          adminUser,
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('requires rejection reason when rejecting an expense', async () => {
      prisma.officeExpense.findFirst.mockResolvedValueOnce({
        id: 400,
        customerId: 100,
        status: OfficeExpenseStatus.PENDING_APPROVAL,
      });
      await expect(
        service.rejectExpense(100, 400, { reason: '   ' }, adminUser),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('RBAC & Tenant Isolation', () => {
    it('forbids non-admin employee from approving, rejecting, or paying expenses', async () => {
      await expect(service.approveExpense(100, 400, {}, employeeUser)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        service.rejectExpense(100, 400, { reason: 'Invalid' }, employeeUser),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        service.payExpense(
          100,
          400,
          { paidAt: '2026-03-16', paymentMethod: 'UPI', paymentReference: 'TXN-1' },
          employeeUser,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('enforces tenant isolation when fetching an expense from another tenant', async () => {
      prisma.officeExpense.findFirst.mockResolvedValue(null);
      await expect(service.getExpenseById(999, 400, adminUser)).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.officeExpense.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 400, customerId: 999, deletedAt: null },
        }),
      );
    });
  });

  describe('Dashboard Totals & Charts', () => {
    it('computes summary KPIs, monthlyTrend, and categoryBreakdown accurately', async () => {
      const now = new Date();
      const thisMonthIso = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 10),
      ).toISOString();

      prisma.officeExpense.findMany.mockResolvedValue([
        {
          id: 1,
          expenseType: OfficeExpenseType.FIXED,
          amount: 50000,
          paidAmount: 50000,
          status: OfficeExpenseStatus.PAID,
          expenseDate: thisMonthIso,
          dueDate: thisMonthIso,
          category: { name: 'Rent' },
        },
        {
          id: 2,
          expenseType: OfficeExpenseType.REGULAR,
          amount: 2500,
          paidAmount: null,
          status: OfficeExpenseStatus.PENDING_APPROVAL,
          expenseDate: thisMonthIso,
          dueDate: null,
          category: { name: 'Stationery' },
        },
        {
          id: 3,
          expenseType: OfficeExpenseType.REGULAR,
          amount: 1000,
          paidAmount: null,
          status: OfficeExpenseStatus.REJECTED,
          expenseDate: thisMonthIso,
          dueDate: null,
          category: { name: 'Travel' },
        },
        {
          id: 4,
          expenseType: OfficeExpenseType.REGULAR,
          amount: 9999,
          paidAmount: null,
          status: OfficeExpenseStatus.CANCELLED,
          expenseDate: thisMonthIso,
          dueDate: null,
          category: { name: 'Misc' },
        },
      ]);

      const dash = await service.getDashboard(100, {}, adminUser);

      expect(dash.summary.totalExpenses).toBe(53500);
      expect(dash.summary.fixedExpenses).toBe(50000);
      expect(dash.summary.regularExpenses).toBe(3500);
      expect(dash.summary.paidExpenses).toBe(50000);
      expect(dash.summary.pendingExpenses).toBe(2500);
      expect(dash.summary.rejectedExpenses).toBe(1000);
      expect(dash.monthlyTrend.length).toBe(1);
      expect(dash.categoryBreakdown.length).toBe(3);
    });
  });
});
