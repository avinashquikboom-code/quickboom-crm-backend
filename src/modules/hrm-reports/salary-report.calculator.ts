import { PrismaService } from '../../prisma/prisma.service';
import { getBusinessMonthRange } from '../../common/utils/timezone.util';
import {
  agreedMonthlySalary,
  countPayableAttendance,
  isUnpaidLeaveType,
  calculatePerMinuteLateDeduction,
  lopDeduction,
  settleMonthlySalary,
} from '../payroll/salary-calculation';

export interface SalaryReportData {
  employee: {
    id: number;
    code: string;
    name: string;
    email?: string | null;
    phone?: string | null;
    department: string;
    designation: string;
    joiningDate?: Date | null;
  };
  company: {
    name: string;
    logo?: string | null;
  };
  period: {
    year: number;
    month: number;
    monthName: string;
    startDate: Date;
    endDate: Date;
    periodLabel: string;
  };
  isProvisional: boolean;
  payrollStatus: string;
  payrollId: number | null;
  /** PAYROLL: figures are payroll's saved item. ESTIMATE: payroll could not be calculated yet. */
  basis: 'PAYROLL' | 'ESTIMATE';
  /** Salary is PAID only once payroll records the settlement. */
  payment: { status: 'PAID' | 'APPROVED_UNPAID' | 'NOT_FINAL'; label: string; paidOn: Date | null };
  /** Sales commissions are settled via the Commission Wallet, never in payroll; shown for information. */
  salesCommission?: { earned: number; approved: number; paid: number; pending: number } | null;
  attendance: {
    calendarDays: number;
    scheduledDays: number;
    presentDays: number;
    absentDays: number;
    halfDays: number;
    paidLeaveDays: number;
    unpaidLeaveDays: number;
    weeklyOffDays: number;
    holidayDays: number;
    lateArrivals: number;
    totalLateMinutes?: number;
    earlyDepartures: number;
    totalWorkingHours: number;
    totalBreakHours: number;
    approvedOvertimeHours: number;
  };
  earnings: {
    registeredSalary: number;
    basicSalary: number;
    hra: number;
    allowances: number;
    specialAllowance: number;
    bonus: number;
    commission: number;
    overtime: number;
    reimbursement: number;
    otherEarnings: number;
    telecallerIncentive?: number;
    grossSalary: number;
  };
  performanceIncentives?: {
    eligibleWorkingDays: number;
    completedDays: number;
    totalEarnedPoints: number;
    pointsPerRupee: number;
    conversionInrAmount: number;
    grossIncentive: number;
    adjustments: number;
    finalIncentive: number;
  } | null;
  deductions: {
    lopDays: number;
    lopDeduction: number;
    /** Split of lopDeduction by cause, using payroll's per-day rate. */
    absentDeduction?: number;
    unpaidLeaveDeduction?: number;
    halfDayDeduction?: number;
    /** Payroll has no early-departure deduction; always 0 until such a policy exists. */
    earlyDepartureDeduction?: number;
    penaltyDeduction?: number;
    lateMarks: number;
    lateDeductions: number;
    pf: number;
    esi: number;
    professionalTax: number;
    tds: number;
    loanDeduction: number;
    otherDeductions: number;
    totalDeductions: number;
  };
  netPayable: number;
  fileName: string;
  generatedAt: Date;
}

export async function calculateEmployeeSalaryReport(
  prisma: PrismaService,
  customerId: number,
  employee: any,
  year: number,
  month: number,
): Promise<SalaryReportData> {
  const numEmpId = Number(employee.id);
  const employeeCode = employee.employeeCode || `EMP${String(numEmpId).padStart(3, '0')}`;
  const employeeName = [employee.firstName, employee.lastName].filter(Boolean).join(' ') || employee.name || 'Employee';
  const departmentName = employee.department?.name || 'Operations';
  const designationName = employee.designation?.name || 'Staff';

  const daysInCalendarMonth = new Date(year, month, 0).getDate();
  const startDate = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
  const endDate = new Date(Date.UTC(year, month - 1, daysInCalendarMonth, 23, 59, 59, 999));
  const attendancePeriod = getBusinessMonthRange(new Date(Date.UTC(year, month - 1, 15)));
  const monthName = new Date(year, month - 1, 1).toLocaleString('en-US', { month: 'long' });
  const periodLabel = `${monthName} ${year} (01 ${monthName.slice(0, 3)} - ${daysInCalendarMonth} ${monthName.slice(0, 3)} ${year})`;

  // Company info
  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { name: true, companyName: true, logo: true },
  });
  const companyName = customer?.companyName || customer?.name || 'QB Suite';

  // Payroll's own saved item for this month (the monthly run calculates payroll first).
  // Final when the payroll batch is APPROVED / GENERATED / PAID, a slip exists, or the item is PAID.
  const payrollItem = await prisma.payrollItem.findFirst({
    where: { customerId, employeeId: numEmpId, payroll: { month, year } },
    include: { payroll: true, salarySlips: { select: { id: true } } },
    orderBy: { id: 'desc' },
  });

  const fileName = `Salary_Summary_${employeeCode}_${monthName}_${year}.pdf`;
  const generatedAt = new Date();

  if (payrollItem) {
    const item: any = payrollItem;
    const p = item.payroll;
    const isFinal = ['PAID', 'APPROVED', 'GENERATED'].includes(String(p.status)) || item.status === 'PAID' || (item.salarySlips?.length ?? 0) > 0;
    const paid = p.status === 'PAID' || item.status === 'PAID';
    const structure = employee.salaryStructures?.[0];
    const registered = Number(item.registeredSalary) || agreedMonthlySalary(structure) || item.basicSalary;
    const monthlySalary = Number(item.eligibleSalary) || registered;

    // LOP is what payroll deducted beyond the itemised components it stores.
    const itemised = ['pf', 'esi', 'professionalTax', 'tds', 'otherDeductions', 'loanDeduction', 'lateDeduction', 'penaltyDeduction']
      .reduce((sum, key) => sum + (Number(item[key]) || 0), 0);
    const lop = Math.max(0, Math.round((Number(item.totalDeductions) - itemised) * 100) / 100);
    const absentDeduction = Math.min(lop, lopDeduction(monthlySalary, Number(item.absentDays) || 0));
    const unpaidLeaveDeduction = Math.min(lop - absentDeduction, lopDeduction(monthlySalary, Number(item.unpaidLeaveDays) || 0));
    const halfDayDeduction = Math.max(0, Math.round((lop - absentDeduction - unpaidLeaveDeduction) * 100) / 100);
    const perDay = lopDeduction(monthlySalary, 1);
    const lopDays = perDay > 0 ? Math.round((lop / perDay) * 100) / 100 : 0;

    // Calendar context and actual hours (display only; every amount above comes from payroll).
    const db: any = prisma;
    const [attendancePolicy, holidays, attendances, overtime] = await Promise.all([
      db.attendancePolicy?.findFirst ? db.attendancePolicy.findFirst({ where: { customerId, isActive: true } }) : null,
      db.publicHoliday?.findMany
        ? db.publicHoliday.findMany({ where: { customerId, isActive: true, date: { gte: new Date(attendancePeriod.start.getTime() - 86_400_000), lte: new Date(attendancePeriod.end.getTime() + 86_400_000) } } })
        : [],
      db.attendance?.findMany
        ? db.attendance.findMany({ where: { customerId, employeeId: numEmpId, date: { gte: attendancePeriod.start, lte: attendancePeriod.end } }, select: { workingHours: true, breakDuration: true } })
        : [],
      db.overtimeRequest?.findMany
        ? db.overtimeRequest.findMany({ where: { payrollItemId: item.id }, select: { approvedMinutes: true, totalMinutes: true } })
        : [],
    ]);
    const calendar = countPayableAttendance({
      year, month, joiningDate: employee.joiningDate, exitDate: employee.exitDate, shiftDays: employee.shift?.workingDays,
      workingDaysPerWeek: attendancePolicy?.workingDaysPerWeek || 5, attendance: [], leaves: [],
      holidays: (holidays || []).map((holiday: any) => holiday.date),
    });
    const hours = (rows: any[], key: string, divisor = 1) => Math.round((rows || []).reduce((sum, row) => sum + (Number(row[key]) || 0), 0) / divisor * 10) / 10;
    const otMinutes = (overtime || []).reduce((sum: number, row: any) => sum + (Number(row.approvedMinutes ?? row.totalMinutes) || 0), 0);
    const salesCommission = await commissionInfo(prisma, customerId, numEmpId, year, month);

    return {
      employee: {
        id: numEmpId,
        code: employeeCode,
        name: employeeName,
        email: employee.email,
        phone: employee.phone,
        department: departmentName,
        designation: designationName,
        joiningDate: employee.joiningDate,
      },
      company: { name: companyName, logo: customer?.logo || null },
      period: { year, month, monthName, startDate, endDate, periodLabel },
      isProvisional: !isFinal,
      payrollStatus: p.status,
      payrollId: p.id,
      basis: 'PAYROLL',
      payment: {
        status: paid ? 'PAID' : isFinal ? 'APPROVED_UNPAID' : 'NOT_FINAL',
        label: paid ? 'Paid' : isFinal ? `Payroll ${String(p.status).toLowerCase()}, payment pending` : 'Payroll not yet approved',
        paidOn: paid ? (p.disbursedAt ?? null) : null,
      },
      salesCommission,
      attendance: {
        calendarDays: daysInCalendarMonth,
        scheduledDays: item.workingDays,
        presentDays: item.presentDays,
        absentDays: item.absentDays,
        halfDays: item.halfDays ?? 0,
        paidLeaveDays: item.paidLeaveDays ?? 0,
        unpaidLeaveDays: item.unpaidLeaveDays ?? 0,
        weeklyOffDays: calendar.weeklyOffDays,
        holidayDays: calendar.holidayDays,
        lateArrivals: item.lateMarks ?? 0,
        totalLateMinutes: item.totalLateMinutes ?? 0,
        earlyDepartures: 0,
        totalWorkingHours: hours(attendances, 'workingHours'),
        totalBreakHours: hours(attendances, 'breakDuration', 60),
        approvedOvertimeHours: Math.round((otMinutes / 60) * 10) / 10,
      },
      earnings: {
        registeredSalary: registered,
        basicSalary: item.basicSalary,
        hra: item.hra,
        allowances: item.allowances,
        specialAllowance: item.specialAllowance,
        bonus: item.bonus,
        commission: item.commission,
        overtime: item.overtime,
        reimbursement: item.reimbursement,
        otherEarnings: item.otherEarnings,
        telecallerIncentive: item.telecallerIncentive ?? 0,
        grossSalary: item.grossSalary,
      },
      performanceIncentives: item.telecallerIncentiveDetails ?? null,
      deductions: {
        lopDays,
        lopDeduction: lop,
        absentDeduction,
        unpaidLeaveDeduction,
        halfDayDeduction,
        earlyDepartureDeduction: 0,
        penaltyDeduction: Number(item.penaltyDeduction) || 0,
        lateMarks: item.lateMarks ?? 0,
        lateDeductions: item.lateDeduction ?? 0,
        pf: item.pf,
        esi: item.esi,
        professionalTax: item.professionalTax,
        tds: item.tds,
        loanDeduction: item.loanDeduction,
        otherDeductions: item.otherDeductions,
        totalDeductions: item.totalDeductions,
      },
      netPayable: item.netSalary,
      fileName,
      generatedAt,
    };
  }

  // -------------------------------------------------------------
  // PROVISIONAL ATTENDANCE-BASED CALCULATION
  // -------------------------------------------------------------
  const [payrollPolicy, salaryPolicy, attendancePolicy] = await Promise.all([
    prisma.payrollPolicy.findUnique({ where: { customerId } }),
    prisma.salaryPolicy.findFirst({ where: { customerId, isActive: true } }),
    prisma.attendancePolicy.findFirst({ where: { customerId, isActive: true } }),
  ]);

  const structure = employee.salaryStructures?.[0];
  const registeredSalary = agreedMonthlySalary(structure);
  const basicSalary = structure?.basicSalary ?? registeredSalary;
  const hra = structure?.hra ?? 0;
  const allowances = structure?.allowances ?? 0;
  const specialAllowance = structure?.specialAllowance ?? 0;
  const bonus = structure?.bonus ?? 0;
  const commission = structure?.commission ?? 0;
  const structureOvertime = structure?.overtime ?? 0;
  const otherEarnings = structure?.otherEarnings ?? 0;

  // Attendance records
  const attendances = await prisma.attendance.findMany({
    where: {
      customerId,
      employeeId: numEmpId,
      date: { gte: attendancePeriod.start, lte: attendancePeriod.end },
    },
    orderBy: { date: 'asc' },
  });

  // Approved leaves
  const approvedLeaves = await prisma.leaveRequest.findMany({
    where: {
      customerId,
      employeeId: numEmpId,
      status: 'APPROVED',
      fromDate: { lte: endDate },
      toDate: { gte: startDate },
    },
    include: { leaveType: true },
  });

  const estimateHolidays = (prisma as any).publicHoliday?.findMany
    ? await (prisma as any).publicHoliday.findMany({ where: { customerId, isActive: true, date: { gte: new Date(attendancePeriod.start.getTime() - 86_400_000), lte: new Date(attendancePeriod.end.getTime() + 86_400_000) } } })
    : [];
  const attendanceMetrics = countPayableAttendance({
    year,
    month,
    joiningDate: employee.joiningDate,
    exitDate: employee.exitDate,
    holidays: (estimateHolidays || []).map((holiday: any) => holiday.date),
    shiftDays: employee.shift?.workingDays,
    workingDaysPerWeek: attendancePolicy?.workingDaysPerWeek || 5,
    halfDayDeductionPct: attendancePolicy?.halfDayDeductionPct ?? 50,
    attendance: attendances.map((r) => ({ date: r.date, status: r.status })),
    leaves: approvedLeaves.map((l) => ({
      from: l.fromDate,
      to: l.toDate,
      unpaid: isUnpaidLeaveType(l.leaveType?.code, l.leaveType?.name),
      durationType: l.durationType,
      halfDaySession: l.halfDaySession,
      days: l.days,
    })),
  });

  // Calculate working hours & breaks
  let totalWorkingHours = 0;
  let totalBreakMinutes = 0;
  let earlyDepartures = 0;

  for (const att of attendances) {
    totalWorkingHours += Number(att.workingHours) || 0;
    totalBreakMinutes += Number(att.breakDuration) || 0;
    if (String(att.status || '').toUpperCase().includes('EARLY')) earlyDepartures += 1;
  }
  totalWorkingHours = Math.round(totalWorkingHours * 10) / 10;
  const totalBreakHours = Math.round((totalBreakMinutes / 60) * 10) / 10;

  // Approved overtime
  let approvedOvertimeHours = 0;
  let overtimeEarnings = structureOvertime;
  if ((prisma as any).overtimeRequest) {
    const overtimeRequests = await (prisma as any).overtimeRequest.findMany({
      where: {
        customerId,
        employeeId: numEmpId,
        status: 'APPROVED',
        deletedAt: null,
        overtimeDate: { gte: startDate, lte: endDate },
      },
    });
    if (overtimeRequests.length > 0) {
      const extraOtAmt = overtimeRequests.reduce((sum: number, r: any) => sum + (Number(r.calculatedAmount) || 0), 0);
      const extraOtMins = overtimeRequests.reduce((sum: number, r: any) => sum + (Number(r.approvedMinutes) || 0), 0);
      overtimeEarnings += extraOtAmt;
      approvedOvertimeHours = Math.round((extraOtMins / 60) * 10) / 10;
    }
  }

  // Approved claims (Reimbursements)
  let approvedReimbursements = 0;
  const approvedClaims = await prisma.employeeClaim.findMany({
    where: {
      customerId,
      employeeId: numEmpId,
      status: 'APPROVED',
      claimDate: { lte: endDate },
      paymentStatus: { in: ['UNPAID', 'PENDING'] },
    },
  });
  approvedReimbursements = approvedClaims.reduce((sum, c) => sum + (c.approvedAmount ?? c.amount ?? 0), 0);

  // Active Loans
  const activeLoans = await prisma.employeeLoan.findMany({
    where: {
      customerId,
      employeeId: numEmpId,
      status: { in: ['ACTIVE', 'APPROVED'] },
      remainingBalance: { gt: 0 },
    },
  });
  let loanDeduction = 0;
  for (const loan of activeLoans) {
    if (loan.startDate && loan.startDate > endDate) continue;
    const emi = loan.monthlyEmi > 0 ? loan.monthlyEmi : (loan.approvedAmount || loan.loanAmount) / (loan.termMonths || 12);
    loanDeduction += Math.round(Math.min(emi, loan.remainingBalance || emi));
  }

  // Statutory deductions
  const pfPct = payrollPolicy?.pfPercent ?? salaryPolicy?.pfPercent ?? 12.0;
  const esiPct = payrollPolicy?.esiPercent ?? salaryPolicy?.esiPercent ?? 0.75;
  const pf = structure ? structure.pf : Math.round(registeredSalary * (pfPct / 100));
  const esi = structure ? structure.esi : Math.round(registeredSalary * (esiPct / 100));
  const professionalTax = structure?.professionalTax ?? 0;
  const tds = structure?.tds ?? 0;
  const otherDeductions = structure?.otherDeductions ?? 0;

  // Late mark deductions
  const [latePolicy, holidays] = await Promise.all([
    prisma.lateMarkPolicy.findUnique({ where: { customerId } }),
    prisma.publicHoliday.findMany({ where: { customerId, isActive: true, date: { gte: startDate, lte: endDate } } }),
  ]);
  const lateCalculation = calculatePerMinuteLateDeduction({
    attendances,
    shift: employee.shift,
    policy: latePolicy,
    employeeId: numEmpId,
    employeeRole: employee.designation?.name || employee.designation?.code,
    workingDaysPerWeek: attendancePolicy?.workingDaysPerWeek ?? 5,
    holidays,
    leaves: approvedLeaves.map((leave) => ({ from: leave.fromDate, to: leave.toDate })),
  });
  const lateMarks = lateCalculation.lateDaysCount;
  const lateDeduction = lateCalculation.totalLateDeduction;

  const rewardRows = (prisma as any).telecallerRewardLedger?.findMany
    ? await (prisma as any).telecallerRewardLedger.findMany({
        where: {
          customerId,
          employeeId: numEmpId,
          payrollMonth: month,
          payrollYear: year,
          status: { in: ['EARNED', 'INCLUDED_IN_PAYROLL', 'PAID', 'CREDITED'] },
        },
      })
    : [];
  const withdrawalRows = (prisma as any).rewardWithdrawalRequest?.findMany
    ? await (prisma as any).rewardWithdrawalRequest.findMany({
        where: {
          customerId,
          employeeId: numEmpId,
          status: { in: ['PENDING', 'APPROVED', 'PROCESSING', 'PAID'] },
        },
        select: { amount: true, status: true },
      })
    : [];
  const rawMonthIncentive = Math.round(
    rewardRows.reduce((s: number, r: any) => s + (Number(r.incentiveAmount) || 0), 0) * 100,
  ) / 100;
  const withdrawnAmount = Math.round(
    withdrawalRows
      .filter((w: any) => w.status === 'PAID')
      .reduce((s: number, w: any) => s + (Number(w.amount) || 0), 0) * 100,
  ) / 100;
  const pendingWithdrawals = Math.round(
    withdrawalRows
      .filter((w: any) => w.status !== 'PAID')
      .reduce((s: number, w: any) => s + (Number(w.amount) || 0), 0) * 100,
  ) / 100;
  const telecallerIncentive = Math.max(
    0,
    Math.round((rawMonthIncentive - withdrawnAmount - pendingWithdrawals) * 100) / 100,
  );
  const totalEarnedPoints = rewardRows.reduce((s: number, r: any) => s + (Number(r.points) || 0), 0);
  const adjustmentIncentive = Math.round(
    rewardRows
      .filter((r: any) => r.isAdjustment)
      .reduce((s: number, r: any) => s + (Number(r.incentiveAmount) || 0), 0) * 100,
  ) / 100;
  const completedDays = new Set(
    rewardRows.filter((r: any) => !r.isAdjustment).map((r: any) => r.businessDate),
  ).size;
  const pointsPerRupee = rewardRows.length > 0 ? Number(rewardRows[0].pointsPerRupee || 10) : 10;
  const conversionInrAmount = rewardRows.length > 0 ? Number(rewardRows[0].conversionInrAmount || 1) : 1;
  const performanceIncentives =
    rewardRows.length > 0 || withdrawnAmount > 0 || pendingWithdrawals > 0
      ? {
          eligibleWorkingDays: attendanceMetrics.workingDays,
          completedDays,
          totalEarnedPoints,
          pointsPerRupee,
          conversionInrAmount,
          grossIncentive: Math.round((rawMonthIncentive - adjustmentIncentive) * 100) / 100,
          adjustments: adjustmentIncentive,
          totalEarnedIncentives: rawMonthIncentive,
          withdrawnAmount,
          pendingWithdrawals,
          finalIncentive: telecallerIncentive,
        }
      : null;

  const statutory = pf + esi + professionalTax + tds + otherDeductions + loanDeduction + lateDeduction;
  const extraEarnings = approvedReimbursements + (overtimeEarnings - structureOvertime) + telecallerIncentive;

  const settlement = settleMonthlySalary({
    monthlySalary: registeredSalary,
    lopDays: attendanceMetrics.lopDays,
    otherDeductions: statutory,
    extraEarnings,
  });

  return {
    employee: {
      id: numEmpId,
      code: employeeCode,
      name: employeeName,
      email: employee.email,
      phone: employee.phone,
      department: departmentName,
      designation: designationName,
      joiningDate: employee.joiningDate,
    },
    company: {
      name: companyName,
      logo: customer?.logo || null,
    },
    period: {
      year,
      month,
      monthName,
      startDate,
      endDate,
      periodLabel,
    },
    isProvisional: true,
    payrollStatus: 'PROVISIONAL',
    payrollId: null,
    basis: 'ESTIMATE',
    payment: { status: 'NOT_FINAL', label: 'Payroll not yet calculated', paidOn: null },
    salesCommission: await commissionInfo(prisma, customerId, numEmpId, year, month),
    attendance: {
      calendarDays: attendanceMetrics.calendarDays,
      scheduledDays: attendanceMetrics.workingDays,
      presentDays: attendanceMetrics.presentDays,
      absentDays: attendanceMetrics.absentDays + attendanceMetrics.nonServiceDays,
      halfDays: attendanceMetrics.halfDays,
      paidLeaveDays: attendanceMetrics.paidLeaveDays,
      unpaidLeaveDays: attendanceMetrics.unpaidLeaveDays,
      weeklyOffDays: attendanceMetrics.weeklyOffDays,
      holidayDays: attendanceMetrics.holidayDays,
      lateArrivals: lateMarks,
      earlyDepartures,
      totalWorkingHours,
      totalBreakHours,
      approvedOvertimeHours,
    },
    earnings: {
      registeredSalary,
      basicSalary,
      hra,
      allowances,
      specialAllowance,
      bonus,
      commission,
      overtime: overtimeEarnings,
      reimbursement: approvedReimbursements,
      otherEarnings,
      telecallerIncentive,
      grossSalary: settlement.gross,
    },
    performanceIncentives,
    deductions: {
      lopDays: attendanceMetrics.lopDays,
      lopDeduction: settlement.lopDeduction,
      earlyDepartureDeduction: 0,
      lateMarks,
      lateDeductions: lateDeduction,
      pf,
      esi,
      professionalTax,
      tds,
      loanDeduction,
      otherDeductions,
      totalDeductions: settlement.totalDeductions,
    },
    netPayable: settlement.net,
    fileName,
    generatedAt,
  };
}

/** Commissions earned this month (IST), for information on the salary slip. Not part of net pay. */
async function commissionInfo(prisma: PrismaService, customerId: number, employeeId: number, year: number, month: number) {
  const db: any = prisma;
  if (!db.commission?.findMany) return null;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const pad = (value: number) => String(value).padStart(2, '0');
  const rows = await db.commission.findMany({
    where: {
      customerId,
      employeeId,
      createdAt: { gte: new Date(`${year}-${pad(month)}-01T00:00:00.000+05:30`), lte: new Date(`${year}-${pad(month)}-${pad(last)}T23:59:59.999+05:30`) },
      status: { not: 'CANCELLED' },
    },
    select: { commissionAmount: true, status: true },
  });
  if (!rows.length) return null;
  const sum = (filter: (row: any) => boolean) => Math.round(rows.filter(filter).reduce((total: number, row: any) => total + (Number(row.commissionAmount) || 0), 0) * 100) / 100;
  return {
    earned: sum(() => true),
    approved: sum((row) => row.status === 'APPROVED' || row.status === 'PAID'),
    paid: sum((row) => row.status === 'PAID'),
    pending: sum((row) => row.status === 'PENDING' || row.status === 'APPROVED'),
  };
}
