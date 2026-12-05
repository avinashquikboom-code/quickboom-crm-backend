import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PayrollService } from './payroll.service';
import { SalaryTargetService } from './salary-target.service';
import { PrismaService } from '../../prisma/prisma.service';

describe('PayrollService (HRM Payroll)', () => {
  let service: PayrollService;
  let prisma: any;

  const mockPayroll = {
    id: 101,
    customerId: 3,
    month: 8,
    year: 2026,
    departmentId: null,
    status: 'CALCULATED',
    grossSalary: 65000,
    totalDeductions: 8500,
    netSalary: 56500,
    totalEmployees: 1,
    processedAt: new Date(),
    approvedAt: null,
    disbursedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    items: [
      {
        id: 1,
        payrollId: 101,
        customerId: 3,
        employeeId: 10,
        basicSalary: 35000,
        hra: 14000,
        allowances: 6000,
        specialAllowance: 5000,
        bonus: 0,
        commission: 0,
        overtime: 0,
        otherEarnings: 0,
        pf: 4200,
        esi: 260,
        professionalTax: 200,
        tds: 1500,
        otherDeductions: 0,
        grossSalary: 60000,
        totalDeductions: 6160,
        netSalary: 53840,
        status: 'CALCULATED',
      },
    ],
  };

  const mockEmployee = {
    id: 10,
    customerId: 3,
    employeeCode: 'EMP001',
    firstName: 'John',
    lastName: 'Doe',
    email: 'john@example.com',
    status: 'ACTIVE',
    departmentId: 1,
    salaryStructures: [
      {
        id: 1,
        customerId: 3,
        employeeId: 10,
        basicSalary: 35000,
        hra: 14000,
        allowances: 6000,
        specialAllowance: 5000,
        bonus: 0,
        commission: 0,
        overtime: 0,
        otherEarnings: 0,
        pf: 4200,
        esi: 260,
        professionalTax: 200,
        tds: 1500,
        otherDeductions: 0,
        grossSalary: 60000,
        totalDeductions: 6160,
        netSalary: 53840,
        status: 'ACTIVE',
      },
    ],
  };

  beforeEach(async () => {
    prisma = {
      customer: {
        findFirst: jest.fn().mockResolvedValue({ id: 3 }),
      },
      employee: {
        findMany: jest.fn().mockResolvedValue([mockEmployee]),
        findFirst: jest.fn().mockResolvedValue(mockEmployee),
      },
      payroll: {
        findFirst: jest.fn().mockResolvedValue(mockPayroll),
        findMany: jest.fn().mockResolvedValue([mockPayroll]),
        count: jest.fn().mockResolvedValue(1),
        create: jest.fn().mockResolvedValue(mockPayroll),
        update: jest.fn().mockResolvedValue({ ...mockPayroll, status: 'APPROVED', approvedAt: new Date() }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      payrollItem: {
        findFirst: jest.fn().mockResolvedValue(null),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      salarySlip: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 1, slipNumber: 'SLIP-202608-0010' }),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      salaryStructure: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 1 }),
        update: jest.fn().mockResolvedValue({ id: 1 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      attendance: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      payrollPolicy: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
        upsert: jest.fn().mockResolvedValue({}),
      },
      salaryPolicy: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      attendancePolicy: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      lateMarkPolicy: {
        findUnique: jest.fn().mockResolvedValue({ isEnabled: true, deductionRatePerMin: 1.0, gracePeriodMinutes: 0 }),
        create: jest.fn().mockResolvedValue({ isEnabled: true, deductionRatePerMin: 1.0, gracePeriodMinutes: 0 }),
        upsert: jest.fn().mockResolvedValue({ isEnabled: true, deductionRatePerMin: 1.0, gracePeriodMinutes: 0 }),
      },
      leaveRequest: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      employeeClaim: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      employeeLoan: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      employeeDeduction: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      overtimeRequest: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn(async (fn) => (typeof fn === 'function' ? fn(prisma) : fn)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PayrollService,
        { provide: PrismaService, useValue: prisma },
        { provide: SalaryTargetService, useValue: { resolveForPayroll: jest.fn().mockResolvedValue(null) } },
      ],
    }).compile();

    service = module.get<PayrollService>(PayrollService);
  });

  describe('approvePayroll', () => {
    it('approves payroll with string/identifier "pr-current" without 500 error', async () => {
      prisma.payroll.findFirst.mockResolvedValue(mockPayroll);
      prisma.payroll.update.mockResolvedValue({
        ...mockPayroll,
        status: 'APPROVED',
        approvedAt: new Date(),
      });

      const result = await service.approvePayroll(3, 'pr-current');

      expect(result.success).toBe(true);
      expect(result.data.status).toBe('APPROVED');
      expect(prisma.payroll.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 101 },
          data: expect.objectContaining({
            status: 'APPROVED',
            approvedAt: expect.any(Date),
          }),
        }),
      );
    });

    it('approves payroll with numeric ID', async () => {
      prisma.payroll.findFirst.mockResolvedValue(mockPayroll);
      prisma.payroll.update.mockResolvedValue({
        ...mockPayroll,
        status: 'APPROVED',
        approvedAt: new Date(),
      });

      const result = await service.approvePayroll(3, 101);

      expect(result.success).toBe(true);
      expect(prisma.payroll.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 101 },
          data: expect.objectContaining({
            status: 'APPROVED',
          }),
        }),
      );
    });
  });

  describe('disbursePayroll', () => {
    it('disburses payroll with "pr-current" without 500 error', async () => {
      prisma.payroll.findFirst.mockResolvedValue(mockPayroll);
      prisma.payroll.update.mockResolvedValue({
        ...mockPayroll,
        status: 'PAID',
        disbursedAt: new Date(),
      });

      const result = await service.disbursePayroll(3, 'pr-current');

      expect(result.success).toBe(true);
      expect(result.data.status).toBe('PAID');
      expect(prisma.payroll.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 101 },
          data: expect.objectContaining({
            status: 'PAID',
            disbursedAt: expect.any(Date),
          }),
        }),
      );
    });
  });

  describe('calculatePayroll', () => {
    it.each([true, false])('applies only the minute penalty when enabled=%s', async (isEnabled) => {
      prisma.employee.findMany.mockResolvedValue([{
        ...mockEmployee,
        shift: { startTime: '09:30', endTime: '18:30', workingDays: ['Monday'] },
      }]);
      prisma.lateMarkPolicy.findUnique.mockResolvedValue({
        isEnabled, deductionRatePerMin: 2, gracePeriodMinutes: 0,
      });
      prisma.salaryPolicy.findFirst.mockResolvedValue({ lateArrivalDeductionPct: 50 });
      // Auto-checkout has no open records. Payroll receives one completed late day.
      prisma.attendance.findMany.mockImplementation(({ where }) => Promise.resolve(
        where.punchOut === null ? [] : [{
          id: 1, date: new Date('2026-08-03T00:00:00Z'), status: 'LATE',
          punchIn: new Date('2026-08-03T11:23:00+05:30'), isLate: true,
          lateMinutes: 113, lateDeduction: 226, lateRatePerMinute: 2,
        }],
      ));
      await service.calculatePayroll(3, 8, 2026);
      const item = prisma.payrollItem.createMany.mock.calls[0][0].data[0];
      expect(item.halfDays).toBe(0);
      expect(item.lateDeduction).toBe(isEnabled ? 226 : 0);
    });

    it('calculates gross, deductions, and net salary for active employees', async () => {
      prisma.payroll.findFirst.mockResolvedValue(null);
      prisma.payroll.create.mockResolvedValue(mockPayroll);
      prisma.payroll.update.mockResolvedValue(mockPayroll);

      const result = await service.calculatePayroll(3, 8, 2026);

      expect(result).toBeDefined();
      expect(prisma.employee.findMany).toHaveBeenCalled();
      expect(prisma.payrollItem.createMany).toHaveBeenCalled();
    });
  });

  describe('getSalarySlips employee isolation', () => {
    it('uses the authenticated employee relation and sorts by payroll period', async () => {
      prisma.employee.findFirst.mockResolvedValue({ id: 10 });
      prisma.salarySlip.findMany.mockResolvedValue([]);
      prisma.salarySlip.count.mockResolvedValue(0);

      await service.getSalarySlips(3, {
        user: { id: 77, role: 'EMPLOYEE', email: 'shared@example.com', employee: { id: 10 } },
      });

      expect(prisma.employee.findFirst).toHaveBeenCalledWith({
        where: { customerId: 3, id: 10, userId: 77 },
        select: { id: true },
      });
      expect(prisma.salarySlip.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { customerId: 3, employeeId: 10 },
        orderBy: [
          { payrollItem: { payroll: { year: 'desc' } } },
          { payrollItem: { payroll: { month: 'desc' } } },
          { generatedAt: 'desc' },
        ],
      }));
    });

    it('rejects a salary slip owned by another employee even if email matches', async () => {
      prisma.salarySlip.findFirst.mockResolvedValue({
        id: 200,
        customerId: 3,
        employeeId: 11,
      });
      prisma.employee.findFirst.mockResolvedValue({ id: 10 });

      await expect(service.getSalarySlipById(3, 200, {
        id: 77,
        role: 'EMPLOYEE',
        email: 'shared@example.com',
        employee: { id: 10 },
      })).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.employee.findFirst).toHaveBeenCalledWith({
        where: { customerId: 3, id: 10, userId: 77 },
        select: { id: true },
      });
    });
  });

  describe('generatePayroll', () => {
    it('generates salary slips for payroll batch', async () => {
      prisma.payroll.findFirst.mockResolvedValue(mockPayroll);
      prisma.payroll.update.mockResolvedValue({
        ...mockPayroll,
        status: 'GENERATED',
      });

      const result = await service.generatePayroll(3, 101);

      expect(result.success).toBe(true);
      expect(prisma.salarySlip.create).toHaveBeenCalled();
    });
  });

  describe('payPayrollItem', () => {
    it('marks one payroll item paid without disbursing the batch', async () => {
      const item = { ...mockPayroll.items[0], payroll: { year: 2026, month: 8 }, reimbursement: 0, loanDeduction: 0 };
      prisma.payrollItem.findFirst = jest.fn().mockResolvedValue(item);
      prisma.payrollItem.update = jest.fn().mockResolvedValue({ ...item, status: 'PAID' });
      prisma.payrollItem.count = jest.fn().mockResolvedValue(1);
      prisma.salarySlip.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      prisma.$transaction = jest.fn(async (fn) => fn(prisma));

      const result = await service.payPayrollItem(3, 1);

      expect(result.success).toBe(true);
      expect(prisma.payrollItem.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { status: 'PAID' } });
      expect(prisma.payroll.update).not.toHaveBeenCalled();
    });
  });
});
