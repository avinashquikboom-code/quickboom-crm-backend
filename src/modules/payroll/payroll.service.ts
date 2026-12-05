import { Injectable, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { getBusinessMonthRange } from '../../common/utils/timezone.util';
import { agreedMonthlySalary, countPayableAttendance, calculatePerMinuteLateDeduction, lopDeduction, settleMonthlySalary, isUnpaidLeaveType } from './salary-calculation';

function otHours(rows: Array<{ totalMinutes?: number | null; approvedMinutes?: number | null; actualMinutes?: number | null }> | undefined, kind: 'actual' | 'approved' | 'payable') {
  const minutes = (rows || []).reduce((sum, row) => {
    const actual = Number(row.actualMinutes) || 0;
    const approved = Number(row.approvedMinutes ?? row.totalMinutes ?? actual) || 0;
    if (kind === 'actual') return sum + actual;
    if (kind === 'approved') return sum + approved;
    return sum + Math.min(actual, approved);
  }, 0);
  return Math.round((minutes / 60) * 100) / 100;
}
import { SalaryTargetService } from './salary-target.service';
import { classifyPunchOut, scheduledCheckout } from '../attendance/attendance-classification';

@Injectable()
export class PayrollService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly salaryTargets: SalaryTargetService,
  ) {}

  private async resolveCustomerId(customerId?: number | string): Promise<number> {
    const parsed = Number(customerId);
    if (!isNaN(parsed) && parsed > 0) {
      return parsed;
    }
    const defaultCust = await this.prisma.customer.findFirst({
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return defaultCust ? defaultCust.id : 1;
  }

  private async autoCheckOutOpenAttendances(customerId: number, periodEnd: Date) {
    const now = new Date();
    const safetyHoursMs = 12 * 60 * 60 * 1000;
    const safetyDate = new Date(now.getTime() - safetyHoursMs);

    const openRecords = await this.prisma.attendance.findMany({
      where: {
        customerId,
        punchIn: { not: null },
        punchOut: null,
        OR: [
          { date: { lte: periodEnd } },
          { punchIn: { lte: safetyDate } },
        ],
      },
      include: {
        breaks: true,
        employee: { include: { shift: true } },
      },
    });

    for (const att of openRecords) {
      try {
        const punchInDate = new Date(att.punchIn!);
        const policy = await this.prisma.attendancePolicy.findFirst({
          where: { customerId: att.customerId, isActive: true },
          orderBy: { officeId: 'desc' },
        });

        const scheduledEnd = scheduledCheckout(punchInDate, now, policy ?? {}, att.employee?.shift);

        let totalBreakMins = 0;
        for (const b of att.breaks) {
          if (!b.breakEnd) {
            let bEnd = new Date(new Date(b.breakStart).getTime() + (policy?.maxBreakDurationMins || 60) * 60 * 1000);
            if (bEnd.getTime() > scheduledEnd.getTime()) bEnd = scheduledEnd;
            if (bEnd.getTime() < new Date(b.breakStart).getTime()) bEnd = new Date(b.breakStart);
            const bDuration = Math.max(0, Math.round((bEnd.getTime() - new Date(b.breakStart).getTime()) / (1000 * 60)));
            await this.prisma.attendanceBreak.update({
              where: { id: b.id },
              data: { breakEnd: bEnd, duration: bDuration },
            });
            totalBreakMins += bDuration;
          } else {
            totalBreakMins += (b.duration || Math.max(0, Math.round((new Date(b.breakEnd).getTime() - new Date(b.breakStart).getTime()) / (1000 * 60))));
          }
        }

        const grossMins = Math.max(0, Math.round((scheduledEnd.getTime() - punchInDate.getTime()) / (1000 * 60)));
        const netWorkingMins = Math.max(0, grossMins - totalBreakMins);
        const actualHours = Math.round((netWorkingMins / 60) * 100) / 100;
        const wasPunchInLate = Boolean(att.isLate || att.status === 'LATE');
        const { status: finalStatus } = classifyPunchOut({
          currentStatus: att.status,
          isLate: wasPunchInLate,
          workedHours: actualHours,
          policy: policy ?? {},
          shift: att.employee?.shift,
        });

        await this.prisma.attendance.update({
          where: { id: att.id },
          data: {
            punchOut: scheduledEnd,
            locationOut: 'Auto Check-out (Forgot Punch-Out)',
            workingMinutes: netWorkingMins,
            workingHours: actualHours,
            status: finalStatus,
            isLate: wasPunchInLate,
            lateMinutes: wasPunchInLate ? (att.lateMinutes || 0) : 0,
          },
        });
      } catch (err) {
        // Continue loop
      }
    }
  }

  /**
   * Calculates actual calendar working days for a given month & year
   * taking into account company AttendancePolicy or employee Shift working days.
   */
  calculateWorkingDays(year: number, month: number, workingDaysPerWeek = 5, shiftDays?: string[]): number {
    const daysInMonth = new Date(year, month, 0).getDate();
    let workingDays = 0;
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

    for (let day = 1; day <= daysInMonth; day++) {
      const date = new Date(year, month - 1, day);
      const dayOfWeek = date.getDay(); // 0 = Sunday, 1 = Monday, ..., 6 = Saturday

      if (shiftDays && Array.isArray(shiftDays) && shiftDays.length > 0) {
        const dayName = dayNames[dayOfWeek];
        if (shiftDays.some((sd) => sd.toLowerCase() === dayName.toLowerCase())) {
          workingDays++;
        }
      } else if (workingDaysPerWeek === 6) {
        // Mon-Sat
        if (dayOfWeek >= 1 && dayOfWeek <= 6) {
          workingDays++;
        }
      } else if (workingDaysPerWeek === 7) {
        workingDays++;
      } else {
        // Default 5-day work week: Monday to Friday
        if (dayOfWeek >= 1 && dayOfWeek <= 5) {
          workingDays++;
        }
      }
    }
    return workingDays;
  }

  private formatSalarySlip(slip: any) {
    if (!slip) return null;
    const pi = slip.payrollItem;
    const p = pi?.payroll;

    const FULL_MONTH_NAMES = [
      '',
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ];

    let month = p?.month;
    let year = p?.year;

    if (!month || !year) {
      const parts = (slip.payPeriod || '').split(' ');
      if (parts.length >= 2) {
        const mStr = parts[0].toLowerCase();
        const yNum = parseInt(parts[1], 10);
        if (!isNaN(yNum)) year = yNum;
        const foundMonthIdx = FULL_MONTH_NAMES.findIndex((m) => m.toLowerCase().startsWith(mStr.slice(0, 3)));
        if (foundMonthIdx > 0) month = foundMonthIdx;
      }
    }

    const monthName = month ? (FULL_MONTH_NAMES[month] || `Month ${month}`) : 'Current Month';
    const payPeriod = month && year ? `${monthName} ${year}` : (slip.payPeriod || 'Current Period');
    const daysInMonth = month && year ? new Date(year, month, 0).getDate() : 30;
    const formattedDate = slip.generatedAt
      ? slip.generatedAt.toISOString().split('T')[0]
      : (month && year ? `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}` : new Date().toISOString().split('T')[0]);

    return {
      ...slip,
      month,
      year,
      monthName,
      payPeriod,
      date: formattedDate,
      workingDays: pi?.workingDays ?? 0,
      presentDays: pi?.presentDays ?? 0,
      absentDays: pi?.absentDays ?? 0,
      halfDays: pi?.halfDays ?? 0,
      paidLeaveDays: pi?.paidLeaveDays ?? 0,
      unpaidLeaveDays: pi?.unpaidLeaveDays ?? 0,
      wfhDays: pi?.wfhDays ?? 0,
      basicSalary: pi?.basicSalary ?? slip.grossSalary,
      hra: pi?.hra ?? 0,
      allowances: (pi?.allowances ?? 0) + (pi?.specialAllowance ?? 0),
      specialAllowance: pi?.specialAllowance ?? 0,
      bonus: pi?.bonus ?? 0,
      commission: pi?.commission ?? 0,
      overtime: pi?.overtime ?? 0,
      reimbursement: pi?.reimbursement ?? 0,
      telecallerIncentive: Number(pi?.telecallerIncentive ?? 0),
      telecallerIncentiveDetails: pi?.telecallerIncentiveDetails ?? null,
      pf: pi?.pf ?? 0,
      esi: pi?.esi ?? 0,
      professionalTax: pi?.professionalTax ?? 0,
      tds: pi?.tds ?? 0,
      otherDeductions: pi?.otherDeductions ?? 0,
      loanDeduction: pi?.loanDeduction ?? 0,
      penaltyDeduction: Number(pi?.penaltyDeduction || 0),
      penaltyDeductions: Array.isArray(pi?.employeeDeductions)
        ? pi.employeeDeductions.map((d: any) => ({
            id: d.id,
            reason: d.reason,
            amount: Number(d.amount || 0),
            payrollMonth: d.payrollMonth,
            payrollYear: d.payrollYear,
          }))
        : [],
      unpaidLeaveDeduction: lopDeduction(
        Math.max(0, Number(pi?.grossSalary ?? slip.grossSalary ?? 0) - Number(pi?.overtime ?? 0) - Number(pi?.reimbursement ?? 0)),
        Number(pi?.unpaidLeaveDays ?? 0) + Number(pi?.absentDays ?? 0) + Number(pi?.halfDays ?? 0) * 0.5,
      ),
      monthlySalary: Math.max(0, Number(pi?.grossSalary ?? slip.grossSalary ?? 0) - Number(pi?.overtime ?? 0) - Number(pi?.reimbursement ?? 0)),
      attendanceSalary: Math.max(
        0,
        Math.max(0, Number(pi?.grossSalary ?? slip.grossSalary ?? 0) - Number(pi?.overtime ?? 0) - Number(pi?.reimbursement ?? 0))
          - lopDeduction(
            Math.max(0, Number(pi?.grossSalary ?? slip.grossSalary ?? 0) - Number(pi?.overtime ?? 0) - Number(pi?.reimbursement ?? 0)),
            Number(pi?.unpaidLeaveDays ?? 0) + Number(pi?.absentDays ?? 0) + Number(pi?.halfDays ?? 0) * 0.5,
          ),
      ),
      calendarDays: daysInMonth,
      weeklyOffDays: 0,
      holidayDays: 0,
      compensationMode: pi?.compensationMode || 'FIXED',
      monthlyTarget: Number(pi?.monthlyTarget || 0),
      achievedAmount: Number(pi?.achievedAmount || 0),
      eligibleSalary: Number(pi?.eligibleSalary || 0),
      registeredSalary: Number(pi?.registeredSalary || 0),
      belowTargetSalary: Number(pi?.belowTargetSalary || 0),
      targetStatus: pi?.targetStatus || null,
      lateMarks: pi?.lateMarks ?? 0,
      lateDeduction: Number(pi?.lateDeduction || 0),
      totalLateMinutes: Number(pi?.totalLateMinutes || 0),
      lateRatePerMinute: Number(pi?.lateRatePerMinute ?? 1.0),
      lateMarkBreakdown: pi?.lateMarkBreakdown || [],
      otPayout: Number(pi?.overtime || 0),
      otActualHours: otHours(pi?.overtimeRequests, 'actual'),
      otApprovedHours: otHours(pi?.overtimeRequests, 'approved'),
      otPayableHours: otHours(pi?.overtimeRequests, 'payable'),
      remainingAmount: Math.max(0, Number(pi?.monthlyTarget || 0) - Number(pi?.achievedAmount || 0)),
      achievementPercent: Number(pi?.monthlyTarget) > 0 ? Math.round((Number(pi.achievedAmount || 0) / Number(pi.monthlyTarget)) * 10000) / 100 : 0,
    };
  }

  async calculatePayroll(customerId: number | string | undefined, month: number, year: number, departmentId?: number | string) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const numDeptId = departmentId && !isNaN(Number(departmentId)) ? Number(departmentId) : undefined;

    // Period date bounds (strictly covers the selected calendar month)
    const daysInMonth = new Date(year, month, 0).getDate();
    const periodStart = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
    const periodEnd = new Date(Date.UTC(year, month - 1, daysInMonth, 23, 59, 59, 999));
    const attendancePeriod = getBusinessMonthRange(new Date(Date.UTC(year, month - 1, 15)));

    // Auto-checkout any open attendance records in or before this period
    await this.autoCheckOutOpenAttendances(numCustomerId, periodEnd);

    // 1. Fetch Policy for Customer
    const [payrollPolicy, salaryPolicy, attendancePolicy, lateMarkPolicy, publicHolidays] = await Promise.all([
      this.prisma.payrollPolicy.findUnique({ where: { customerId: numCustomerId } }),
      this.prisma.salaryPolicy.findFirst({ where: { customerId: numCustomerId, isActive: true } }),
      this.prisma.attendancePolicy.findFirst({ where: { customerId: numCustomerId, isActive: true } }),
      this.getLateMarkPolicy(numCustomerId),
      (this.prisma as any).publicHoliday
        ? (this.prisma as any).publicHoliday.findMany({
            // Holiday dates may be stored at IST midnight (previous UTC day), so widen by a day;
            // countPayableAttendance keys them by IST date and ignores days outside the month.
            where: {
              customerId: numCustomerId,
              isActive: true,
              date: { gte: new Date(periodStart.getTime() - 86_400_000), lte: new Date(periodEnd.getTime() + 86_400_000) },
            },
          })
        : [],
    ]);

    const pfPctConfig = payrollPolicy?.pfPercent ?? salaryPolicy?.pfPercent ?? 12.0;
    const esiPctConfig = payrollPolicy?.esiPercent ?? salaryPolicy?.esiPercent ?? 0.75;

    // 2. Fetch active employees
    // Everyone employed for any part of the month: active staff, plus people whose
    // last working day (exitDate) falls in or after this month. nonServiceDays prorates both ends.
    const whereClause: any = {
      customerId: numCustomerId,
      OR: [
        { status: 'ACTIVE', OR: [{ exitDate: null }, { exitDate: { gte: periodStart } }] },
        { exitDate: { gte: periodStart } },
      ],
      joiningDate: { lte: periodEnd },
    };
    if (numDeptId) {
      whereClause.departmentId = numDeptId;
    }

    const employees = await this.prisma.employee.findMany({
      where: whereClause,
      include: {
        salaryStructures: {
          where: { status: 'ACTIVE' },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        department: true,
        designation: true,
        shift: true,
      },
    });

    if (!employees || employees.length === 0) {
      throw new NotFoundException('No active employees found for payroll calculation');
    }

    return this.prisma.$transaction(async (tx) => {
      // 3. Fetch or create Payroll record (Idempotent)
      let payroll = await tx.payroll.findFirst({
        where: { customerId: numCustomerId, month, year, departmentId: numDeptId || null },
      });

      if (!payroll) {
        payroll = await tx.payroll.create({
          data: {
            customerId: numCustomerId,
            month,
            year,
            departmentId: numDeptId || null,
            status: 'CALCULATED',
          },
        });
      }

      if (payroll.status === 'PAID') {
        throw new BadRequestException('Paid payroll cannot be recalculated.');
      }
      // Recreating items cascades to their slips and can erase partially paid records.
      // Refuse recalculation whenever either exists, even if the batch status is stale.
      const [existingSlip, paidItem] = await Promise.all([
        tx.salarySlip.findFirst({ where: { customerId: numCustomerId, payrollItem: { payrollId: payroll.id } }, select: { id: true } }),
        tx.payrollItem.findFirst({ where: { customerId: numCustomerId, payrollId: payroll.id, status: 'PAID' }, select: { id: true } }),
      ]);
      if (existingSlip || paidItem || payroll.status === 'GENERATED' || payroll.status === 'APPROVED') {
        throw new BadRequestException('Payroll with generated salary slips or paid items cannot be recalculated.');
      }

      let totalGross = 0;
      let totalDeductions = 0;
      let totalNet = 0;
      const itemsData: any[] = [];

      for (const emp of employees) {
        const structure = emp.salaryStructures[0];
        const registeredSalary = agreedMonthlySalary(structure);
        const targetPay = this.salaryTargets
          ? await this.salaryTargets.resolveForPayroll(tx, numCustomerId, emp, structure, year, month, { persist: true })
          : null;
        const monthlySalary = targetPay?.eligibleSalary ?? registeredSalary;
        const basic = structure?.basicSalary ?? monthlySalary;
        const hra = structure?.hra ?? 0;
        const allowances = structure?.allowances ?? 0;
        const specialAllowance = structure?.specialAllowance ?? 0;
        const bonus = structure?.bonus ?? 0;
        const structureOvertime = structure?.overtime ?? 0;
        let overtime = structureOvertime;
        const overtimeRequestIds: number[] = [];
        if (tx.overtimeRequest?.findMany) {
          const overtimeRequests = await tx.overtimeRequest.findMany({
            where: {
              customerId: numCustomerId,
              employeeId: emp.id,
              status: 'APPROVED',
              deletedAt: null,
              actualEndAt: { not: null },
              overtimeDate: { gte: periodStart, lte: periodEnd },
              OR: [
                { payrollStatus: 'READY_FOR_PAYROLL' },
                { payrollStatus: 'PROCESSED', payrollId: payroll.id },
              ],
            },
          });
          if (overtimeRequests.length) {
            overtime = overtimeRequests.reduce((sum, request) => sum + (Number(request.calculatedAmount) || 0), 0);
            overtimeRequestIds.push(...overtimeRequests.map((request) => request.id));
          }
        }
        (emp as any)._overtimeRequestIds = overtimeRequestIds;
        const otherEarnings = structure?.otherEarnings ?? 0;
        const commission = structure?.commission ?? 0;

        const attendances = await tx.attendance.findMany({
          where: {
            customerId: numCustomerId,
            employeeId: emp.id,
            date: { gte: attendancePeriod.start, lte: attendancePeriod.end },
          },
        });
        const approvedLeaves = await tx.leaveRequest.findMany({
          where: {
            customerId: numCustomerId,
            employeeId: emp.id,
            status: 'APPROVED',
            fromDate: { lte: periodEnd },
            toDate: { gte: periodStart },
          },
          include: { leaveType: true },
        });
        const attendance = countPayableAttendance({
          year,
          month,
          joiningDate: emp.joiningDate,
          exitDate: emp.exitDate,
          holidays: publicHolidays.map((holiday: { date: Date }) => holiday.date),
          shiftDays: emp.shift?.workingDays,
          workingDaysPerWeek: attendancePolicy?.workingDaysPerWeek || 5,
          halfDayDeductionPct: attendancePolicy?.halfDayDeductionPct ?? 50,
          attendance: attendances.map((row) => ({ date: row.date, status: row.status })),
          leaves: approvedLeaves.map((leave) => {
            return {
              from: leave.fromDate,
              to: leave.toDate,
              unpaid: isUnpaidLeaveType(leave.leaveType?.code, leave.leaveType?.name),
              durationType: leave.durationType,
              halfDaySession: leave.halfDaySession,
              days: leave.days,
            };
          }),
        });
        const wfhCount = attendances.filter((row) => row.workMode === 'WFH' || row.workMode === 'REMOTE').length;

        const approvedClaims = await tx.employeeClaim.findMany({
          where: {
            customerId: numCustomerId,
            employeeId: emp.id,
            status: 'APPROVED',
            paymentStatus: { in: ['UNPAID', 'PENDING'] },
            claimDate: { lte: periodEnd },
          },
        });
        const reimbursement = approvedClaims.reduce((sum, claim) => sum + (claim.approvedAmount ?? claim.amount ?? 0), 0);

        const activeLoans = await tx.employeeLoan.findMany({
          where: {
            customerId: numCustomerId,
            employeeId: emp.id,
            status: { in: ['ACTIVE', 'APPROVED'] },
            remainingBalance: { gt: 0 },
          },
        });
        let loanDeduction = 0;
        for (const loan of activeLoans) {
          if (loan.startDate && loan.startDate > periodEnd) continue;
          const emi = loan.monthlyEmi > 0 ? loan.monthlyEmi : (loan.approvedAmount || loan.loanAmount) / (loan.termMonths || 12);
          loanDeduction += Math.round(Math.min(emi, loan.remainingBalance || emi));
        }

        const pf = structure ? structure.pf : Math.round(monthlySalary * (pfPctConfig / 100));
        const esi = structure ? structure.esi : Math.round(monthlySalary * (esiPctConfig / 100));
        const profTax = structure?.professionalTax ?? 0;
        const tds = structure?.tds ?? 0;
        const otherDeductions = structure?.otherDeductions ?? 0;
        const penaltyRows = tx.employeeDeduction?.findMany
          ? await tx.employeeDeduction.findMany({
              where: {
                customerId: numCustomerId,
                employeeId: emp.id,
                status: 'APPROVED',
                payrollMonth: month,
                payrollYear: year,
              },
              select: { amount: true },
            })
          : [];
        const penaltyDeduction = Math.round(penaltyRows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0) * 100) / 100;

        // Calculate per-minute late mark deduction based on assigned shift & late mark policy
        const lateCalc = calculatePerMinuteLateDeduction({
          attendances,
          shift: emp.shift,
          policy: lateMarkPolicy,
          employeeId: emp.id,
          employeeRole: emp.designation?.name || emp.designation?.code,
          leaves: approvedLeaves.map((leave) => ({
            from: leave.fromDate,
            to: leave.toDate,
            unpaid: isUnpaidLeaveType(leave.leaveType?.code, leave.leaveType?.name),
            durationType: leave.durationType,
            halfDaySession: leave.halfDaySession,
            days: leave.days,
          })),
          holidays: publicHolidays,
          workingDaysPerWeek: attendancePolicy?.workingDaysPerWeek || 5,
        });

        // Disabling the minute policy must not activate a second salary penalty.
        const lateMarks = lateCalc.lateDaysCount;
        const lateDeduction = lateCalc.totalLateDeduction;
        const totalLateMinutes = lateCalc.totalLateMinutes;
        const lateRatePerMinute = lateCalc.lateRatePerMinute;
        const lateMarkBreakdown = lateCalc.breakdown;

        const rewardRows = (tx as any).telecallerRewardLedger?.findMany
          ? await (tx as any).telecallerRewardLedger.findMany({
              where: {
                customerId: numCustomerId,
                employeeId: emp.id,
                payrollMonth: month,
                payrollYear: year,
                OR: [
                  { status: { in: ['EARNED', 'CREDITED'] } },
                  { status: 'INCLUDED_IN_PAYROLL', payrollId: payroll.id },
                ],
              },
            })
          : [];
        const allEarnedLedgers = (tx as any).telecallerRewardLedger?.findMany
          ? await (tx as any).telecallerRewardLedger.findMany({
              where: {
                customerId: numCustomerId,
                employeeId: emp.id,
                status: { in: ['EARNED', 'INCLUDED_IN_PAYROLL', 'PAID', 'CREDITED'] },
              },
              select: { incentiveAmount: true, status: true, payrollId: true },
            })
          : [];
        const withdrawalRows = (tx as any).rewardWithdrawalRequest?.findMany
          ? await (tx as any).rewardWithdrawalRequest.findMany({
              where: {
                customerId: numCustomerId,
                employeeId: emp.id,
                status: { in: ['PENDING', 'APPROVED', 'PROCESSING', 'PAID'] },
              },
              select: { amount: true, status: true },
            })
          : [];

        const rawMonthIncentive = Math.round(
          rewardRows.reduce((sum: number, row: any) => sum + (Number(row.incentiveAmount) || 0), 0) * 100,
        ) / 100;
        const totalEarnedIncentives = Math.round(
          allEarnedLedgers.reduce((sum: number, row: any) => sum + (Number(row.incentiveAmount) || 0), 0) * 100,
        ) / 100;
        const otherPayrollLocked = Math.round(
          allEarnedLedgers
            .filter((row: any) => (row.status === 'INCLUDED_IN_PAYROLL' || row.status === 'PAID') && row.payrollId !== payroll.id)
            .reduce((sum: number, row: any) => sum + (Number(row.incentiveAmount) || 0), 0) * 100,
        ) / 100;
        const withdrawnAmount = Math.round(
          withdrawalRows
            .filter((w: any) => w.status === 'PAID')
            .reduce((sum: number, w: any) => sum + (Number(w.amount) || 0), 0) * 100,
        ) / 100;
        const pendingWithdrawals = Math.round(
          withdrawalRows
            .filter((w: any) => w.status !== 'PAID')
            .reduce((sum: number, w: any) => sum + (Number(w.amount) || 0), 0) * 100,
        ) / 100;

        const availableWalletForPayroll = Math.max(
          0,
          Math.round((totalEarnedIncentives - otherPayrollLocked - withdrawnAmount - pendingWithdrawals) * 100) / 100,
        );
        const telecallerIncentive = Math.min(rawMonthIncentive, availableWalletForPayroll);
        const totalRewardPoints = rewardRows.reduce((sum: number, row: any) => sum + (Number(row.points) || 0), 0);
        const adjustmentIncentive = Math.round(
          rewardRows
            .filter((row: any) => row.isAdjustment)
            .reduce((sum: number, row: any) => sum + (Number(row.incentiveAmount) || 0), 0) * 100,
        ) / 100;
        const completedTargetDays = new Set(
          rewardRows.filter((row: any) => !row.isAdjustment).map((row: any) => row.businessDate),
        ).size;
        const pointsPerRupeeUsed = rewardRows.length > 0 ? Number(rewardRows[0].pointsPerRupee || 10) : 10;
        const conversionInrAmountUsed = rewardRows.length > 0 ? Number(rewardRows[0].conversionInrAmount || 1) : 1;
        const telecallerIncentiveDetails =
          rewardRows.length > 0 || withdrawnAmount > 0 || pendingWithdrawals > 0
            ? {
                eligibleWorkingDays: attendance.workingDays,
                completedDays: completedTargetDays,
                totalEarnedPoints: totalRewardPoints,
                pointsPerRupee: pointsPerRupeeUsed,
                conversionInrAmount: conversionInrAmountUsed,
                grossIncentive: Math.round((rawMonthIncentive - adjustmentIncentive) * 100) / 100,
                adjustments: adjustmentIncentive,
                totalEarnedIncentives: rawMonthIncentive,
                withdrawnAmount,
                pendingWithdrawals,
                finalIncentive: telecallerIncentive,
              }
            : null;
        (emp as any)._rewardLedgerIds = telecallerIncentive > 0 ? rewardRows.map((r: any) => r.id) : [];

        const statutory = pf + esi + profTax + tds + otherDeductions + loanDeduction + lateDeduction + penaltyDeduction;
        const extraOvertime = overtimeRequestIds.length ? Math.max(0, overtime - structureOvertime) : 0;
        const settlement = settleMonthlySalary({
          monthlySalary,
          lopDays: attendance.lopDays,
          otherDeductions: statutory,
          extraEarnings: reimbursement + extraOvertime + telecallerIncentive,
        });

        totalGross += settlement.gross;
        totalDeductions += settlement.totalDeductions;
        totalNet += settlement.net;

        itemsData.push({
          payrollId: payroll.id,
          customerId: numCustomerId,
          employeeId: emp.id,
          basicSalary: basic,
          hra,
          allowances,
          specialAllowance,
          bonus,
          commission,
          overtime: structureOvertime + extraOvertime,
          otherEarnings,
          reimbursement,
          telecallerIncentive,
          telecallerIncentiveDetails: telecallerIncentiveDetails as any,
          pf,
          esi,
          professionalTax: profTax,
          tds,
          otherDeductions,
          loanDeduction,
          penaltyDeduction,
          grossSalary: settlement.gross,
          totalDeductions: settlement.totalDeductions,
          netSalary: settlement.net,
          workingDays: attendance.workingDays,
          presentDays: attendance.presentDays,
          absentDays: attendance.absentDays + attendance.nonServiceDays,
          halfDays: attendance.halfDays,
          paidLeaveDays: attendance.paidLeaveDays,
          unpaidLeaveDays: attendance.unpaidLeaveDays,
          wfhDays: wfhCount,
          lateMarks,
          lateDeduction,
          totalLateMinutes,
          lateRatePerMinute,
          lateMarkBreakdown,
          compensationMode: targetPay ? 'TARGET' : 'FIXED',
          monthlyTarget: targetPay?.monthlyTarget || 0,
          achievedAmount: targetPay?.achievedAmount || 0,
          eligibleSalary: targetPay?.eligibleSalary || monthlySalary,
          registeredSalary: targetPay?.fullSalary || registeredSalary,
          belowTargetSalary: targetPay?.belowTargetSalary || 0,
          targetStatus: targetPay?.targetStatus || null,
          status: 'CALCULATED',
        });
      }

      // Recreate items idempotently
      await tx.payrollItem.deleteMany({
        where: { payrollId: payroll.id },
      });

      await tx.payrollItem.createMany({
        data: itemsData,
      });

      if (tx.payrollItem?.findMany) {
        const savedItems = await tx.payrollItem.findMany({ where: { payrollId: payroll.id }, select: { id: true, employeeId: true } });
        for (const item of savedItems) {
          const empObj = employees.find((employee) => employee.id === item.employeeId) as any;
          const requestIds = empObj?._overtimeRequestIds || [];
          if (requestIds.length && tx.overtimeRequest?.updateMany) {
            await tx.overtimeRequest.updateMany({
              where: { id: { in: requestIds }, payrollStatus: { not: 'PAID' } },
              data: { payrollStatus: 'PROCESSED', payrollItemId: item.id, payrollId: payroll.id },
            });
          }
          const rewardLedgerIds = empObj?._rewardLedgerIds || [];
          if (rewardLedgerIds.length && (tx as any).telecallerRewardLedger?.updateMany) {
            await (tx as any).telecallerRewardLedger.updateMany({
              where: { id: { in: rewardLedgerIds }, status: { not: 'PAID' } },
              data: { status: 'INCLUDED_IN_PAYROLL', payrollItemId: item.id, payrollId: payroll.id },
            });
          }
        }
      }

      const updatedPayroll = await tx.payroll.update({
        where: { id: payroll.id },
        data: {
          status: 'CALCULATED',
          grossSalary: totalGross,
          totalDeductions,
          netSalary: totalNet,
          totalEmployees: employees.length,
          processedAt: new Date(),
        },
        include: {
          items: {
            include: {
              employee: {
                include: {
                  department: true,
                  designation: true,
                },
              },
            },
          },
        },
      });

      return updatedPayroll;
    });
  }

  async previewPayroll(customerId: number | string | undefined, month: number, year: number, departmentId?: number | string) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const numDeptId = departmentId && !isNaN(Number(departmentId)) ? Number(departmentId) : undefined;
    const whereClause: any = { customerId: numCustomerId, status: 'ACTIVE' };
    if (numDeptId) {
      whereClause.departmentId = numDeptId;
    }

    const employees = await this.prisma.employee.findMany({
      where: whereClause,
      include: {
        salaryStructures: {
          where: { status: 'ACTIVE' },
          take: 1,
        },
        department: true,
      },
    });

    let estGross = 0;
    let estDeductions = 0;
    let estNet = 0;

    const list = await Promise.all(employees.map(async (e) => {
      const st = e.salaryStructures[0];
      const registered = agreedMonthlySalary(st);
      const targetPay = this.salaryTargets
        ? await this.salaryTargets.resolveForPayroll(this.prisma, numCustomerId, e, st, year, month, { persist: false })
        : null;
      const monthly = targetPay?.eligibleSalary ?? registered;
      const statutory = st
        ? Number(st.pf || 0) + Number(st.esi || 0) + Number(st.professionalTax || 0) + Number(st.tds || 0) + Number(st.otherDeductions || 0)
        : 0;
      const settlement = settleMonthlySalary({ monthlySalary: monthly, lopDays: 0, otherDeductions: statutory });

      estGross += settlement.gross;
      estDeductions += settlement.totalDeductions;
      estNet += settlement.net;

      return {
        id: e.id,
        code: e.employeeCode,
        name: `${e.firstName} ${e.lastName}`,
        department: e.department?.name || 'General',
        basic: monthly,
        net: settlement.net,
      };
    }));

    return {
      month,
      year,
      totalEmployees: employees.length,
      estimatedGross: Math.round(estGross),
      estimatedDeductions: Math.round(estDeductions),
      estimatedNet: Math.round(estNet),
      employees: list,
    };
  }

  async approvePayroll(customerId: number | string | undefined, payrollId?: number | string) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const numPayrollId = Number(payrollId);

    let payroll: any;
    if (!isNaN(numPayrollId) && numPayrollId > 0) {
      payroll = await this.prisma.payroll.findFirst({
        where: { id: numPayrollId, customerId: numCustomerId },
      });
    } else {
      payroll = await this.prisma.payroll.findFirst({
        where: { customerId: numCustomerId },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (!payroll) {
      const currentMonth = new Date().getMonth() + 1;
      const currentYear = new Date().getFullYear();
      payroll = await this.calculatePayroll(numCustomerId, currentMonth, currentYear);
    }

    const updated = await this.prisma.payroll.update({
      where: { id: payroll.id },
      data: {
        status: 'APPROVED',
        approvedAt: new Date(),
      },
      include: {
        items: {
          include: {
            employee: true,
          },
        },
      },
    });

    return {
      success: true,
      message: `Payroll batch #${payroll.id} approved successfully`,
      data: updated,
    };
  }

  async generatePayroll(
    customerId: number | string | undefined,
    payrollId?: number | string,
    options?: { month?: number; year?: number; employeeId?: number },
  ) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const numPayrollId = Number(payrollId);

    let payroll: any;
    if (!isNaN(numPayrollId) && numPayrollId > 0) {
      payroll = await this.prisma.payroll.findFirst({
        where: { id: numPayrollId, customerId: numCustomerId },
        include: { items: true },
      });
    } else if (options?.month && options?.year) {
      payroll = await this.prisma.payroll.findFirst({
        where: { customerId: numCustomerId, month: options.month, year: options.year },
        include: { items: true },
      });
      if (!payroll) {
        payroll = await this.calculatePayroll(numCustomerId, options.month, options.year);
        payroll = await this.prisma.payroll.findFirst({
          where: { id: payroll.id },
          include: { items: true },
        });
      }
    } else {
      payroll = await this.prisma.payroll.findFirst({
        where: { customerId: numCustomerId },
        orderBy: { createdAt: 'desc' },
        include: { items: true },
      });
    }

    if (!payroll) {
      throw new NotFoundException('Payroll record not found. Please calculate payroll first.');
    }

    const FULL_MONTH_NAMES = [
      '',
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ];
    const payPeriod = `${FULL_MONTH_NAMES[payroll.month] || `Month ${payroll.month}`} ${payroll.year}`;
    const daysInMonth = new Date(payroll.year, payroll.month, 0).getDate();
    const slipDate = new Date(Date.UTC(payroll.year, payroll.month - 1, daysInMonth, 12, 0, 0));

    const targetItems = options?.employeeId
      ? payroll.items.filter((it: any) => it.employeeId === Number(options.employeeId))
      : payroll.items;

    return this.prisma.$transaction(async (tx) => {
      for (const item of targetItems) {
        const slipNum = `SLIP-${payroll.year}${payroll.month.toString().padStart(2, '0')}-${item.employeeId.toString().padStart(4, '0')}`;

        // Apply approved employee deductions for this payroll period exactly once.
        // Covers deductions approved after payroll calculation; the payrollItemId
        // link plus the APPLIED status makes re-application idempotent.
        const pendingPenaltyRows = tx.employeeDeduction?.findMany
          ? await tx.employeeDeduction.findMany({
              where: {
                customerId: numCustomerId,
                employeeId: item.employeeId,
                status: 'APPROVED',
                payrollMonth: payroll.month,
                payrollYear: payroll.year,
                payrollItemId: null,
              },
              select: { id: true, amount: true },
            })
          : [];
        let itemTotalDeductions = item.totalDeductions;
        let itemNetSalary = item.netSalary;
        if (pendingPenaltyRows.length) {
          const pendingPenalty = Math.round(pendingPenaltyRows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0) * 100) / 100;
          const diff = Math.round((pendingPenalty - (Number(item.penaltyDeduction) || 0)) * 100) / 100;
          if (diff !== 0) {
            itemTotalDeductions = Math.round((itemTotalDeductions + diff) * 100) / 100;
            itemNetSalary = Math.round((itemNetSalary - diff) * 100) / 100;
            await tx.payrollItem.update({
              where: { id: item.id },
              data: {
                penaltyDeduction: pendingPenalty,
                totalDeductions: itemTotalDeductions,
                netSalary: itemNetSalary,
              },
            });
          }
          await tx.employeeDeduction.updateMany({
            where: { id: { in: pendingPenaltyRows.map((row) => row.id) } },
            data: { status: 'APPLIED', payrollItemId: item.id, appliedAt: new Date() },
          });
        }

        const existing = await tx.salarySlip.findFirst({
          where: { payrollItemId: item.id, customerId: numCustomerId },
        });

        if (!existing) {
          await tx.salarySlip.create({
            data: {
              customerId: numCustomerId,
              payrollItemId: item.id,
              employeeId: item.employeeId,
              slipNumber: slipNum,
              payPeriod,
              grossSalary: item.grossSalary,
              totalDeductions: itemTotalDeductions,
              netSalary: itemNetSalary,
              generatedAt: slipDate,
              status: 'GENERATED',
            },
          });
        } else {
          await tx.salarySlip.update({
            where: { id: existing.id },
            data: {
              payPeriod,
              grossSalary: item.grossSalary,
              totalDeductions: itemTotalDeductions,
              netSalary: itemNetSalary,
              generatedAt: slipDate,
              status: 'GENERATED',
            },
          });
        }
      }

      const updated = await tx.payroll.update({
        where: { id: payroll.id },
        data: {
          status: 'GENERATED',
        },
        include: {
          items: {
            include: {
              employee: true,
              salarySlips: true,
            },
          },
        },
      });

      return {
        success: true,
        message: `Salary slips generated for ${payPeriod} (Payroll #${payroll.id})`,
        data: updated,
      };
    });
  }

  async disbursePayroll(customerId: number | string | undefined, payrollId?: number | string) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const numPayrollId = Number(payrollId);

    let payroll: any;
    if (!isNaN(numPayrollId) && numPayrollId > 0) {
      payroll = await this.prisma.payroll.findFirst({
        where: { id: numPayrollId, customerId: numCustomerId },
        include: { items: true },
      });
    } else {
      payroll = await this.prisma.payroll.findFirst({
        where: { customerId: numCustomerId },
        orderBy: { createdAt: 'desc' },
        include: { items: true },
      });
    }

    if (!payroll) {
      throw new NotFoundException('No payroll batch found to disburse. Please calculate and approve payroll first.');
    }

    return this.prisma.$transaction(async (tx) => {
      const periodEnd = new Date(payroll.year, payroll.month, 0, 23, 59, 59, 999);

      // Process each payroll item to settle claims and loans
      for (const item of payroll.items) {
        // Settle approved claims that were reimbursed
        if (item.reimbursement && item.reimbursement > 0) {
          await tx.employeeClaim.updateMany({
            where: {
              customerId: numCustomerId,
              employeeId: item.employeeId,
              status: 'APPROVED',
              paymentStatus: { in: ['UNPAID', 'PENDING'] },
              claimDate: { lte: periodEnd },
            },
            data: {
              paymentStatus: 'PAID',
              status: 'PAID',
              paidAt: new Date(),
            },
          });
        }

        // Apply loan deductions to remaining balances
        if (item.loanDeduction && item.loanDeduction > 0) {
          const activeLoans = await tx.employeeLoan.findMany({
            where: {
              customerId: numCustomerId,
              employeeId: item.employeeId,
              status: { in: ['ACTIVE', 'APPROVED'] },
              remainingBalance: { gt: 0 },
            },
          });

          let pendingDeduction = item.loanDeduction;
          for (const loan of activeLoans) {
            if (pendingDeduction <= 0) break;
            const currentBalance = loan.remainingBalance || 0;
            const deduct = Math.min(pendingDeduction, currentBalance);
            const newBalance = Math.max(0, currentBalance - deduct);
            pendingDeduction -= deduct;

            await tx.employeeLoan.update({
              where: { id: loan.id },
              data: {
                remainingBalance: newBalance,
                status: newBalance <= 0 ? 'PAID' : loan.status,
              },
            });
          }
        }

        // Mark salary slip status as PAID
        await tx.salarySlip.updateMany({
          where: { payrollItemId: item.id },
          data: { status: 'PAID' },
        });

        if (tx.overtimeRequest?.updateMany) {
          await tx.overtimeRequest.updateMany({
            where: { payrollItemId: item.id, payrollStatus: 'PROCESSED' },
            data: { payrollStatus: 'PAID' },
          });
        }

        if ((tx as any).telecallerRewardLedger?.updateMany) {
          await (tx as any).telecallerRewardLedger.updateMany({
            where: { payrollItemId: item.id, status: 'INCLUDED_IN_PAYROLL' },
            data: { status: 'PAID' },
          });
        }
      }

      const updated = await tx.payroll.update({
        where: { id: payroll.id },
        data: {
          status: 'PAID',
          disbursedAt: new Date(),
        },
        include: {
          items: {
            include: {
              employee: true,
            },
          },
        },
      });

      return {
        success: true,
        message: `Payroll batch #${payroll.id} disbursed successfully. Reimbursed expenses and loan installments marked as settled.`,
        data: updated,
      };
    });
  }

  async payPayrollItem(customerId: number | string | undefined, itemId: number | string) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const id = Number(itemId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException('Payroll item id is required.');
    }

    const item = await this.prisma.payrollItem.findFirst({
      where: { id, customerId: numCustomerId },
      include: { payroll: true },
    });
    if (!item) {
      throw new NotFoundException('Payroll item not found.');
    }
    if (String(item.status || '').toUpperCase() === 'PAID') {
      return { success: true, message: 'This payroll item is already paid.', data: { id: item.id, status: 'PAID' } };
    }

    return this.prisma.$transaction(async (tx) => {
      await this.settlePayrollItem(tx, item, numCustomerId);
      await tx.payrollItem.update({
        where: { id: item.id },
        data: { status: 'PAID' },
      });

      const unpaid = await tx.payrollItem.count({
        where: { payrollId: item.payrollId, status: { not: 'PAID' } },
      });
      if (unpaid === 0) {
        await tx.payroll.update({
          where: { id: item.payrollId },
          data: { status: 'PAID', disbursedAt: new Date() },
        });
      }

      return {
        success: true,
        message: `Payroll item #${item.id} marked paid.`,
        data: { id: item.id, status: 'PAID' },
      };
    });
  }

  private async settlePayrollItem(tx: any, item: { id: number; employeeId: number; reimbursement?: number | null; loanDeduction?: number | null; payroll?: { year: number; month: number } | null }, customerId: number) {
    const payroll = item.payroll;
    const periodEnd = payroll ? new Date(payroll.year, payroll.month, 0, 23, 59, 59, 999) : new Date();

    if (Number(item.reimbursement) > 0) {
      await tx.employeeClaim.updateMany({
        where: {
          customerId,
          employeeId: item.employeeId,
          status: 'APPROVED',
          paymentStatus: { in: ['UNPAID', 'PENDING'] },
          claimDate: { lte: periodEnd },
        },
        data: { paymentStatus: 'PAID', status: 'PAID', paidAt: new Date() },
      });
    }

    if (Number(item.loanDeduction) > 0) {
      const activeLoans = await tx.employeeLoan.findMany({
        where: {
          customerId,
          employeeId: item.employeeId,
          status: { in: ['ACTIVE', 'APPROVED'] },
          remainingBalance: { gt: 0 },
        },
      });
      let pendingDeduction = Number(item.loanDeduction);
      for (const loan of activeLoans) {
        if (pendingDeduction <= 0) break;
        const currentBalance = loan.remainingBalance || 0;
        const deduct = Math.min(pendingDeduction, currentBalance);
        const newBalance = Math.max(0, currentBalance - deduct);
        pendingDeduction -= deduct;
        await tx.employeeLoan.update({
          where: { id: loan.id },
          data: { remainingBalance: newBalance, status: newBalance <= 0 ? 'PAID' : loan.status },
        });
      }
    }

    await tx.salarySlip.updateMany({
      where: { payrollItemId: item.id },
      data: { status: 'PAID' },
    });

    if (tx.overtimeRequest?.updateMany) {
      await tx.overtimeRequest.updateMany({
        where: { payrollItemId: item.id, payrollStatus: 'PROCESSED' },
        data: { payrollStatus: 'PAID' },
      });
    }
  }

  async getPayrolls(
    customerId?: number | string,
    query?: { page?: number; limit?: number; month?: number; year?: number; status?: string; departmentId?: number },
  ) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const page = Math.max(Number(query?.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query?.limit) || 20, 1), 100);
    const skip = (page - 1) * limit;

    const where: any = { customerId: numCustomerId };
    if (query?.month) where.month = Number(query.month);
    if (query?.year) where.year = Number(query.year);
    if (query?.status && query.status !== 'ALL') where.status = query.status;
    if (query?.departmentId) where.departmentId = Number(query.departmentId);

    const [items, total] = await Promise.all([
      this.prisma.payroll.findMany({
        where,
        orderBy: [{ year: 'desc' }, { month: 'desc' }],
        skip,
        take: limit,
        include: {
          items: {
            include: {
              employee: {
                include: {
                  department: true,
                  designation: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.payroll.count({ where }),
    ]);

    const totalPages = Math.ceil(total / limit) || 1;

    return {
      data: items,
      items,
      pagination: {
        page,
        pageSize: limit,
        total,
        totalPages,
      },
      meta: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  async getPayrollById(customerId: number | string | undefined, id: number | string) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const numId = Number(id);
    return this.prisma.payroll.findFirst({
      where: { id: numId, customerId: numCustomerId },
      include: {
        items: {
          include: {
            employee: {
              include: {
                department: true,
                designation: true,
              },
            },
            salarySlips: true,
          },
        },
      },
    });
  }

  async getSalarySlips(
    customerId?: number | string,
    query?: { user?: any; page?: number; limit?: number; search?: string; month?: number; year?: number },
  ) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const page = Math.max(Number(query?.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query?.limit) || 20, 1), 100);
    const skip = (page - 1) * limit;

    const where: any = { customerId: numCustomerId };

    const role = String(query?.user?.role || query?.user?.roleType || '').toUpperCase();
    const payrollAdmin = ['SUPER_ADMIN', 'COMPANY_ADMIN', 'TENANT_ADMIN', 'ADMIN'].includes(role);
    if (query?.user && !payrollAdmin) {
      const authenticatedEmployeeId = Number(query.user.employee?.id || query.user.employeeId);
      const emp = await this.prisma.employee.findFirst({
        where: {
          customerId: numCustomerId,
          ...(Number.isInteger(authenticatedEmployeeId) && authenticatedEmployeeId > 0
            ? { id: authenticatedEmployeeId }
            : { userId: Number(query.user.id) || 0 }),
          userId: Number(query.user.id) || 0,
        },
        select: { id: true },
      });
      if (!emp) {
        return { data: [], items: [], pagination: { page, pageSize: limit, total: 0, totalPages: 1 }, meta: { page, limit, total: 0, totalPages: 1 } };
      }
      where.employeeId = emp.id;
    }

    if (query?.month || query?.year) {
      where.payrollItem = {
        payroll: {
          ...(query?.month ? { month: Number(query.month) } : {}),
          ...(query?.year ? { year: Number(query.year) } : {}),
        },
      };
    }

    if (query?.search && query.search.trim()) {
      const s = query.search.trim();
      where.employee = {
        OR: [
          { firstName: { contains: s, mode: 'insensitive' } },
          { lastName: { contains: s, mode: 'insensitive' } },
          { employeeCode: { contains: s, mode: 'insensitive' } },
        ],
      };
    }

    const [rawItems, total] = await Promise.all([
      this.prisma.salarySlip.findMany({
        where,
        orderBy: [
          { payrollItem: { payroll: { year: 'desc' } } },
          { payrollItem: { payroll: { month: 'desc' } } },
          { generatedAt: 'desc' },
        ],
        skip,
        take: limit,
        include: {
          employee: {
            include: {
              department: true,
              designation: true,
            },
          },
          payrollItem: {
            include: {
              payroll: true,
              overtimeRequests: { where: { deletedAt: null, actualEndAt: { not: null } }, select: { totalMinutes: true, approvedMinutes: true, actualMinutes: true } },
              employeeDeductions: { where: { status: 'APPLIED' }, select: { id: true, amount: true, reason: true, payrollMonth: true, payrollYear: true } },
            },
          },
        },
      }),
      this.prisma.salarySlip.count({ where }),
    ]);

    const items = rawItems.map((slip) => this.formatSalarySlip(slip));
    const totalPages = Math.ceil(total / limit) || 1;

    return {
      data: items,
      items,
      pagination: {
        page,
        pageSize: limit,
        total,
        totalPages,
      },
      meta: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  async getSalarySlipById(customerId: number | string | undefined, id: number | string, user?: any) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const numId = Number(id);
    const role = String(user?.role || user?.roleType || '').toUpperCase();
    const payrollAdmin = ['SUPER_ADMIN', 'COMPANY_ADMIN', 'TENANT_ADMIN', 'ADMIN'].includes(role);
    const slip = await this.prisma.salarySlip.findFirst({
      where: { id: numId, customerId: numCustomerId },
      include: {
        employee: {
          include: {
            department: true,
            designation: true,
          },
        },
        payrollItem: {
          include: {
            payroll: true,
            overtimeRequests: { where: { deletedAt: null, actualEndAt: { not: null } }, select: { totalMinutes: true, approvedMinutes: true, actualMinutes: true } },
            employeeDeductions: { where: { status: 'APPLIED' }, select: { id: true, amount: true, reason: true, payrollMonth: true, payrollYear: true } },
          },
        },
      },
    });
    if (slip && user && !payrollAdmin) {
      const emp = await this.prisma.employee.findFirst({
        where: {
          customerId: numCustomerId,
          ...(Number.isInteger(Number(user.employee?.id || user.employeeId)) && Number(user.employee?.id || user.employeeId) > 0
            ? { id: Number(user.employee?.id || user.employeeId) }
            : { userId: Number(user.id) || 0 }),
          userId: Number(user.id) || 0,
        },
        select: { id: true },
      });
      if (!emp || emp.id !== slip.employeeId) {
        throw new ForbiddenException('You can only access your own payslips.');
      }
    }
    return this.formatSalarySlip(slip);
  }

  async getPayrollHistory(customerId?: number | string) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const payrolls = await this.prisma.payroll.findMany({
      where: { customerId: numCustomerId },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
      take: 12,
      include: {
        items: true,
      },
    });

    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    if (!payrolls || payrolls.length === 0) {
      const currentYear = new Date().getFullYear();
      const currentMonth = new Date().getMonth() + 1;
      const result = [];

      for (let i = 5; i >= 0; i--) {
        let m = currentMonth - i;
        let y = currentYear;
        if (m <= 0) {
          m += 12;
          y -= 1;
        }
        result.push({
          month: monthNames[m - 1],
          year: y,
          gross: 0,
          net: 0,
          deductions: 0,
          employees: 0,
          status: 'UNPROCESSED',
        });
      }
      return result;
    }

    return payrolls.map((p) => ({
      month: monthNames[p.month - 1] || `M${p.month}`,
      year: p.year,
      gross: Math.round(p.grossSalary),
      net: Math.round(p.netSalary),
      deductions: Math.round(p.totalDeductions),
      employees: p.totalEmployees,
      status: p.status,
    }));
  }

  async getMySalary(customerId: number | string | undefined, user: any) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const employee = await this.prisma.employee.findFirst({
      where: { userId: Number(user?.id), customerId: numCustomerId },
      include: { salaryStructures: { where: { status: 'ACTIVE' }, orderBy: { effectiveFrom: 'desc' }, take: 1 } },
    });
    if (!employee) throw new ForbiddenException('Employee record not found for this account');
    const structure = employee.salaryStructures[0] || null;
    if (!structure) return { salaryStructure: null, registeredSalary: null, monthlySalary: null };
    const registeredSalary = agreedMonthlySalary(structure);
    return { salaryStructure: { ...structure, registeredSalary, monthlySalary: registeredSalary }, registeredSalary, monthlySalary: registeredSalary };
  }

  async getSalaryStructures(customerId?: number | string) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    return this.prisma.salaryStructure.findMany({
      where: { customerId: numCustomerId },
      include: {
        employee: {
          select: {
            id: true,
            employeeCode: true,
            firstName: true,
            lastName: true,
            department: { select: { name: true } },
            designation: { select: { name: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async saveSalaryStructure(customerId: number | string | undefined, data: any) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const basicSalary = Number(data.basicSalary) || 0;
    const hra = Number(data.hra) || 0;
    const allowances = Number(data.allowances) || 0;
    const specialAllowance = Number(data.specialAllowance) || 0;
    const bonus = Number(data.bonus) || 0;
    const commission = Number(data.commission) || 0;
    const overtime = Number(data.overtime) || 0;
    const otherEarnings = Number(data.otherEarnings) || 0;

    const pf = Number(data.pf) || Math.round(basicSalary * 0.12);
    const esi = Number(data.esi) || Math.round(basicSalary * 0.0075);
    const professionalTax = Number(data.professionalTax) || 200;
    const tds = Number(data.tds) || 0;
    const otherDeductions = Number(data.otherDeductions) || 0;

    const grossSalary = basicSalary + hra + allowances + specialAllowance + bonus + commission + overtime + otherEarnings;
    const totalDeductions = pf + esi + professionalTax + tds + otherDeductions;
    const netSalary = Math.max(0, grossSalary - totalDeductions);

    if (data.id) {
      return this.prisma.salaryStructure.update({
        where: { id: Number(data.id) },
        data: {
          basicSalary,
          hra,
          allowances,
          specialAllowance,
          bonus,
          commission,
          overtime,
          otherEarnings,
          pf,
          esi,
          professionalTax,
          tds,
          otherDeductions,
          grossSalary,
          totalDeductions,
          netSalary,
          status: data.status || 'ACTIVE',
        },
      });
    }

    return this.prisma.salaryStructure.create({
      data: {
        customerId: numCustomerId,
        employeeId: Number(data.employeeId),
        basicSalary,
        hra,
        allowances,
        specialAllowance,
        bonus,
        commission,
        overtime,
        otherEarnings,
        pf,
        esi,
        professionalTax,
        tds,
        otherDeductions,
        grossSalary,
        totalDeductions,
        netSalary,
        status: 'ACTIVE',
      },
    });
  }

  async deleteSalaryStructure(customerId: number | string | undefined, id: number | string) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    return this.prisma.salaryStructure.deleteMany({
      where: { id: Number(id), customerId: numCustomerId },
    });
  }

  async getPayrollPolicy(customerId?: number | string) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    let policy = await this.prisma.payrollPolicy.findUnique({
      where: { customerId: numCustomerId },
    });

    if (!policy) {
      const salaryPol = await this.prisma.salaryPolicy.findFirst({
        where: { customerId: numCustomerId, isActive: true },
      });

      policy = await this.prisma.payrollPolicy.create({
        data: {
          customerId: numCustomerId,
          workingDaysPerMonth: salaryPol?.workingDaysPerMonth || 30,
          overtimeMultiplier: salaryPol?.overtimeMultiplier || 1.5,
          pfPercent: salaryPol?.pfPercent || 12.0,
          esiPercent: salaryPol?.esiPercent || 0.75,
          taxExemptionLimit: 300000,
        },
      });
    }

    return policy;
  }

  async savePayrollPolicy(customerId: number | string | undefined, data: any) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const workingDaysPerMonth = Number(data.workingDaysPerMonth) || 30;
    const overtimeMultiplier = Number(data.overtimeMultiplier) || 1.5;
    const pfPercent = Number(data.pfPercent) || 12.0;
    const esiPercent = Number(data.esiPercent) || 0.75;
    const taxExemptionLimit = Number(data.taxExemptionLimit) || 300000;

    const policy = await this.prisma.payrollPolicy.upsert({
      where: { customerId: numCustomerId },
      create: {
        customerId: numCustomerId,
        workingDaysPerMonth,
        overtimeMultiplier,
        pfPercent,
        esiPercent,
        taxExemptionLimit,
      },
      update: {
        workingDaysPerMonth,
        overtimeMultiplier,
        pfPercent,
        esiPercent,
        taxExemptionLimit,
      },
    });

    // Also sync to SalaryPolicy if it exists
    await this.prisma.salaryPolicy.updateMany({
      where: { customerId: numCustomerId, isActive: true },
      data: {
        workingDaysPerMonth,
        overtimeMultiplier,
        pfPercent,
        esiPercent,
      },
    });

    return policy;
  }

  async getLateMarkPolicy(customerId?: number | string) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    let policy = (this.prisma as any).lateMarkPolicy
      ? await (this.prisma as any).lateMarkPolicy.findUnique({
          where: { customerId: numCustomerId },
        })
      : null;

    if (!policy) {
      if ((this.prisma as any).lateMarkPolicy?.create) {
        policy = await (this.prisma as any).lateMarkPolicy.create({
          data: {
            customerId: numCustomerId,
            isEnabled: true,
            deductionRatePerMin: 1.0,
            currency: 'INR',
            calculationMethod: 'PER_MINUTE',
            applyTo: 'ALL',
            maxDailyDeduction: null,
            maxMonthlyDeduction: null,
            effectiveFrom: new Date(),
            requireApproval: false,
          },
        });
      } else {
        policy = {
          customerId: numCustomerId,
          isEnabled: true,
          deductionRatePerMin: 1.0,
          currency: 'INR',
          gracePeriodMinutes: 0,
          calculationMethod: 'PER_MINUTE',
          applyTo: 'ALL',
          maxDailyDeduction: null,
          maxMonthlyDeduction: null,
          effectiveFrom: new Date(),
          requireApproval: false,
        };
      }
    }

    return { ...policy, gracePeriodMinutes: 0 };
  }

  async saveLateMarkPolicy(customerId: number | string | undefined, data: any) {
    const numCustomerId = await this.resolveCustomerId(customerId);
    const isEnabled = data.isEnabled !== undefined ? Boolean(data.isEnabled) : true;
    const deductionRatePerMin = Number(data.deductionRatePerMin ?? data.ratePerMinute ?? 1.0);
    const currency = String(data.currency || 'INR');
    const gracePeriodMinutes = 0;
    const calculationMethod = String(data.calculationMethod || 'PER_MINUTE');
    const applyTo = String(data.applyTo || 'ALL');
    const applicableRoles = Array.isArray(data.applicableRoles) ? data.applicableRoles : [];
    const applicableEmpIds = Array.isArray(data.applicableEmpIds) ? data.applicableEmpIds.map(Number) : [];
    const maxDailyDeduction = data.maxDailyDeduction != null && !isNaN(Number(data.maxDailyDeduction)) ? Number(data.maxDailyDeduction) : null;
    const maxMonthlyDeduction = data.maxMonthlyDeduction != null && !isNaN(Number(data.maxMonthlyDeduction)) ? Number(data.maxMonthlyDeduction) : null;
    const effectiveFrom = data.effectiveFrom ? new Date(data.effectiveFrom) : new Date();
    const requireApproval = Boolean(data.requireApproval);

    if (!(this.prisma as any).lateMarkPolicy?.upsert) {
      return {
        customerId: numCustomerId,
        isEnabled,
        deductionRatePerMin,
        currency,
        calculationMethod,
        applyTo,
        applicableRoles,
        applicableEmpIds,
        maxDailyDeduction,
        maxMonthlyDeduction,
        effectiveFrom,
        requireApproval,
      };
    }

    const policy = await (this.prisma as any).lateMarkPolicy.upsert({
      where: { customerId: numCustomerId },
      create: {
        customerId: numCustomerId,
        isEnabled,
        deductionRatePerMin,
        currency,
        calculationMethod,
        applyTo,
        applicableRoles,
        applicableEmpIds,
        maxDailyDeduction,
        maxMonthlyDeduction,
        effectiveFrom,
        requireApproval,
      },
      update: {
        isEnabled,
        deductionRatePerMin,
        currency,
        calculationMethod,
        applyTo,
        applicableRoles,
        applicableEmpIds,
        maxDailyDeduction,
        maxMonthlyDeduction,
        effectiveFrom,
        requireApproval,
      },
    });

    return policy;
  }
}
