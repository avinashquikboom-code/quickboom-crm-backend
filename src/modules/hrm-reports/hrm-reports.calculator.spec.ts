import { buildMonthlyAttendanceReport } from './attendance-report.calculator';
import { countPayableAttendance, isUnpaidLeaveType } from '../payroll/salary-calculation';
import { isUnpaidLeave, leaveBalanceLine, overlapLeaveDays } from './leave-report.calculator';
import { calculateEmployeeSalaryReport } from './salary-report.calculator';

describe('salary report late deduction consistency', () => {
  const employee = { id: 7, salaryStructures: [{ basicSalary: 30000, pf: 0, esi: 0 }],
    shift: { startTime: '09:30', workingDays: ['Tuesday'] } };

  it('uses stored finalized amounts without consulting current attendance or policies', async () => {
    const db: any = {
      customer: { findUnique: jest.fn().mockResolvedValue({ name: 'Test' }) },
      payrollItem: { findFirst: jest.fn().mockResolvedValue({
        payroll: { id: 2, status: 'GENERATED' }, workingDays: 22, presentDays: 20,
        halfDays: 1, lateMarks: 3, lateDeduction: 99, netSalary: 28001, totalDeductions: 1999,
      }) },
      attendance: { findMany: jest.fn() },
      lateMarkPolicy: { findUnique: jest.fn() },
    };
    const report = await calculateEmployeeSalaryReport(db, 1, employee, 2026, 11);
    expect(report.isProvisional).toBe(false);
    expect(report.netPayable).toBe(28001);
    expect(report.deductions.lateDeductions).toBe(99);
    expect(report.attendance.lateArrivals).toBe(3);
    expect(report.deductions.lateMarks).toBe(3);
    // Attendance may be read only for display hours, never to recalculate amounts or late marks.
    for (const [args] of db.attendance.findMany.mock.calls) expect(Object.keys(args.select).sort()).toEqual(['breakDuration', 'workingHours']);
    expect(db.lateMarkPolicy.findUnique).not.toHaveBeenCalled();
  });

  const payrollDb = (item: any) => ({
    customer: { findUnique: jest.fn().mockResolvedValue({ name: 'Test' }) },
    payrollItem: { findFirst: jest.fn().mockResolvedValue(item) },
    attendance: { findMany: jest.fn().mockResolvedValue([{ workingHours: 9, breakDuration: 60 }, { workingHours: 8.5, breakDuration: 30 }]) },
    publicHoliday: { findMany: jest.fn().mockResolvedValue([{ date: new Date('2026-11-03T00:00:00.000+05:30') }]) }, // a Tuesday, the fixture's working day
    attendancePolicy: { findFirst: jest.fn().mockResolvedValue({ workingDaysPerWeek: 5 }) },
    overtimeRequest: { findMany: jest.fn().mockResolvedValue([{ approvedMinutes: 90 }]) },
    commission: { findMany: jest.fn().mockResolvedValue([]) },
  });
  const item = (payrollStatus: string, extra: any = {}) => ({
    id: 11, status: 'CALCULATED', salarySlips: [], payroll: { id: 5, status: payrollStatus, disbursedAt: null },
    registeredSalary: 30000, eligibleSalary: 30000, basicSalary: 30000, hra: 0, allowances: 0, specialAllowance: 0, bonus: 0, commission: 0,
    overtime: 0, reimbursement: 0, otherEarnings: 0, telecallerIncentive: 250, telecallerIncentiveDetails: { finalIncentive: 250 },
    workingDays: 21, presentDays: 18, absentDays: 2, halfDays: 1, paidLeaveDays: 0, unpaidLeaveDays: 0, lateMarks: 0, totalLateMinutes: 0,
    pf: 1800, esi: 0, professionalTax: 200, tds: 0, otherDeductions: 0, loanDeduction: 0, lateDeduction: 0, penaltyDeduction: 0,
    grossSalary: 30250, totalDeductions: 4500, netSalary: 25750, ...extra,
  });

  it('a CALCULATED (unapproved) payroll gives a provisional statement from payroll, not a second calculation', async () => {
    const report = await calculateEmployeeSalaryReport(payrollDb(item('CALCULATED')) as any, 1, employee, 2026, 11);
    expect(report).toMatchObject({ isProvisional: true, basis: 'PAYROLL', payment: { status: 'NOT_FINAL' }, netPayable: 25750 });
    expect(report.earnings.telecallerIncentive).toBe(250);
  });

  it('derives loss of pay from payroll totals and splits it by cause at payroll\'s per-day rate', async () => {
    const report = await calculateEmployeeSalaryReport(payrollDb(item('APPROVED')) as any, 1, employee, 2026, 11);
    // 4500 total - 1800 PF - 200 PT = 2500 LOP; 30000/30 = 1000 per day → 2 absent days = 2000, half day = 500.
    expect(report.deductions).toMatchObject({ lopDeduction: 2500, absentDeduction: 2000, unpaidLeaveDeduction: 0, halfDayDeduction: 500, lopDays: 2.5 });
    expect(report.attendance).toMatchObject({ holidayDays: 1, totalWorkingHours: 17.5, totalBreakHours: 1.5, approvedOvertimeHours: 1.5 });
  });

  it('marks salary paid only when payroll records the payment', async () => {
    const approved = await calculateEmployeeSalaryReport(payrollDb(item('APPROVED')) as any, 1, employee, 2026, 11);
    expect(approved.payment.status).toBe('APPROVED_UNPAID');
    const disbursedAt = new Date('2026-12-05T10:00:00Z');
    const paid = await calculateEmployeeSalaryReport(payrollDb(item('PAID', { payroll: { id: 5, status: 'PAID', disbursedAt } })) as any, 1, employee, 2026, 11);
    expect(paid.payment).toEqual({ status: 'PAID', label: 'Paid', paidOn: disbursedAt });
  });

  it('shows sales commission for information only, never in net pay', async () => {
    const db = payrollDb(item('APPROVED'));
    db.commission.findMany.mockResolvedValue([{ commissionAmount: 1000, status: 'APPROVED' }, { commissionAmount: 500, status: 'PAID' }]);
    const report = await calculateEmployeeSalaryReport(db as any, 1, employee, 2026, 11);
    expect(report.salesCommission).toEqual({ earned: 1500, approved: 1500, paid: 500, pending: 1000 });
    expect(report.netPayable).toBe(25750);
  });

  it('uses minute deductions rather than a percentage in the provisional report', async () => {
    const db: any = {
      customer: { findUnique: jest.fn().mockResolvedValue({ name: 'Test' }) },
      payrollItem: { findFirst: jest.fn().mockResolvedValue(null) },
      payrollPolicy: { findUnique: jest.fn().mockResolvedValue(null) },
      salaryPolicy: { findFirst: jest.fn().mockResolvedValue({ lateArrivalDeductionPct: 50 }) },
      attendancePolicy: { findFirst: jest.fn().mockResolvedValue(null) },
      lateMarkPolicy: { findUnique: jest.fn().mockResolvedValue({ isEnabled: true, deductionRatePerMin: 2 }) },
      publicHoliday: { findMany: jest.fn().mockResolvedValue([]) },
      attendance: { findMany: jest.fn().mockResolvedValue([{
        id: 1, date: new Date('2026-11-17T00:00:00Z'), status: 'HALF_DAY', isLate: true,
        lateMinutes: 113, lateDeduction: 226, lateRatePerMinute: 2,
        punchIn: new Date('2026-11-17T11:23:00+05:30'),
      }, {
        id: 2, date: new Date('2026-11-17T00:00:00Z'), status: 'HALF_DAY', isLate: true,
        lateMinutes: 113, lateDeduction: 226, lateRatePerMinute: 2,
        punchIn: new Date('2026-11-17T11:23:00+05:30'),
      }]) },
      leaveRequest: { findMany: jest.fn().mockResolvedValue([]) },
      employeeClaim: { findMany: jest.fn().mockResolvedValue([]) },
      employeeLoan: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const report = await calculateEmployeeSalaryReport(db, 1, employee, 2026, 11);
    expect(report.attendance.halfDays).toBe(1);
    expect(report.deductions.lateDeductions).toBe(226);
    expect(report.attendance.lateArrivals).toBe(1);
    expect(report.deductions.lateMarks).toBe(1);
    expect(db.attendance.findMany.mock.calls[0][0].where.date).toEqual({
      gte: new Date('2026-10-31T18:30:00.000Z'),
      lte: new Date('2026-11-30T18:29:59.999Z'),
    });
  });
});

describe('HRM monthly attendance report (IST, payroll-consistent)', () => {
  // Attendance rows are stored at IST midnight, i.e. 18:30 UTC on the previous day.
  const istDay = (iso: string) => new Date(`${iso}T00:00:00.000+05:30`);
  const at = (iso: string, hhmm: string) => new Date(`${iso}T${hhmm}:00.000+05:30`);
  const utcDay = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const shift = { name: 'General', startTime: '09:30 AM', endTime: '06:30 PM', workingDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'] };
  const base = {
    year: 2026,
    month: 11,
    joiningDate: utcDay('2026-01-01'),
    shift,
    workingDaysPerWeek: 6,
    holidays: [] as Array<{ date: Date; name: string }>,
    attendance: [] as any[],
    leaves: [] as any[],
    overtime: [] as any[],
  };
  const dayOf = (report: ReturnType<typeof buildMonthlyAttendanceReport>, date: string) => report.days.find((row) => row.date === date)!;

  it('keys every day by its IST date (1 Nov is 1 Nov, not 31 Oct)', () => {
    const report = buildMonthlyAttendanceReport({
      ...base,
      attendance: [{ date: istDay('2026-11-02'), punchIn: at('2026-11-02', '09:20'), punchOut: at('2026-11-02', '18:40'), workingHours: 9.3, status: 'PRESENT' }],
    });
    expect(report.days).toHaveLength(30);
    expect(report.days[0].date).toBe('2026-11-01');
    expect(dayOf(report, '2026-11-02')).toMatchObject({ status: 'PRESENT', checkIn: '09:20', checkOut: '18:40' });
  });

  it("uses the employee's shift days for weekly offs, not the tenant default", () => {
    const report = buildMonthlyAttendanceReport({ ...base });
    expect(dayOf(report, '2026-11-07').status).toBe('WEEKLY OFF'); // Saturday is off in this shift
    expect(report.summary.weeklyOffs).toBe(9); // 5 Saturdays + 4 Sundays in Nov 2026
    expect(report.summary.scheduledWorkingDays).toBe(21);
  });

  it('counts a public holiday as a holiday, never as an absence', () => {
    const report = buildMonthlyAttendanceReport({ ...base, holidays: [{ date: istDay('2026-11-04'), name: 'Foundation Day' }] });
    expect(dayOf(report, '2026-11-04')).toMatchObject({ status: 'HOLIDAY', remarks: 'Foundation Day' });
    expect(report.summary.publicHolidays).toBe(1);
    expect(report.summary.absentDays).toBe(20);
  });

  it('does not count leave on a weekly off or holiday, and splits paid / unpaid by leave type', () => {
    const report = buildMonthlyAttendanceReport({
      ...base,
      holidays: [{ date: istDay('2026-11-11'), name: 'Festival' }],
      leaves: [
        { fromDate: utcDay('2026-11-06'), toDate: utcDay('2026-11-09'), days: 4, durationType: 'FULL_DAY', leaveType: { name: 'Casual Leave', code: 'CL' } },
        { fromDate: utcDay('2026-11-10'), toDate: utcDay('2026-11-11'), days: 2, durationType: 'FULL_DAY', leaveType: { name: 'Leave Without Pay', code: 'LWP' } },
      ],
    });
    expect(report.summary.paidLeaveDays).toBe(2); // Fri 6 + Mon 9; Sat/Sun are weekly offs
    expect(report.summary.unpaidLeaveDays).toBe(1); // Tue 10; Wed 11 is a holiday
    expect(report.leaveByType).toEqual([
      { leaveType: 'Casual Leave', paid: true, days: 2 },
      { leaveType: 'Leave Without Pay', paid: false, days: 1 },
    ]);
    expect(dayOf(report, '2026-11-11').status).toBe('HOLIDAY');
  });

  it('handles a half-day leave with attendance for the other half without double counting', () => {
    const report = buildMonthlyAttendanceReport({
      ...base,
      leaves: [{ fromDate: utcDay('2026-11-03'), toDate: utcDay('2026-11-03'), days: 0.5, durationType: 'HALF_DAY', halfDaySession: 'FIRST_HALF', leaveType: { name: 'Casual Leave', code: 'CL' } }],
      attendance: [{ date: istDay('2026-11-03'), punchIn: at('2026-11-03', '14:00'), punchOut: at('2026-11-03', '18:30'), workingHours: 4.5, status: 'PRESENT' }],
    });
    expect(dayOf(report, '2026-11-03').status).toBe('HALF-DAY LEAVE + PRESENT');
    expect(report.summary.halfDayLeaves).toBe(1);
    expect(report.summary.paidLeaveDays).toBe(0.5);
    expect(report.summary.presentDays).toBe(0.5);
    expect(report.summary.earlyDepartures).toBe(0);
  });

  it('records late minutes per date and early departures against the shift end', () => {
    const report = buildMonthlyAttendanceReport({
      ...base,
      attendance: [
        { date: istDay('2026-11-02'), punchIn: at('2026-11-02', '09:55'), punchOut: at('2026-11-02', '18:30'), workingHours: 8.5, isLate: true, lateMinutes: 25, status: 'LATE' },
        { date: istDay('2026-11-03'), punchIn: at('2026-11-03', '09:30'), punchOut: at('2026-11-03', '17:45'), workingHours: 8.25, status: 'PRESENT' },
        { date: istDay('2026-11-04'), punchIn: at('2026-11-04', '09:30'), punchOut: null, workingHours: 0, status: 'PRESENT' },
      ],
    });
    expect(dayOf(report, '2026-11-02').lateMinutes).toBe(25);
    expect(dayOf(report, '2026-11-03').earlyMinutes).toBe(45);
    expect(report.summary).toMatchObject({ lateMarks: 1, totalLateMinutes: 25, earlyDepartures: 1, totalEarlyMinutes: 45, missingPunchOuts: 1 });
    expect(report.pendingCorrections[0]).toMatch(/missing check-out/);
  });

  it('does not flag an overnight shift that ends the next morning as an early departure', () => {
    const report = buildMonthlyAttendanceReport({
      ...base,
      shift: { name: 'Night', startTime: '10:00 PM', endTime: '06:00 AM', workingDays: shift.workingDays, isNightShift: true } as any,
      attendance: [{ date: istDay('2026-11-02'), punchIn: at('2026-11-02', '22:00'), punchOut: at('2026-11-03', '06:05'), workingHours: 8, status: 'PRESENT' }],
    });
    expect(dayOf(report, '2026-11-02').earlyMinutes).toBe(0);
  });

  it('respects joining and exit dates', () => {
    const report = buildMonthlyAttendanceReport({ ...base, joiningDate: utcDay('2026-11-16'), exitDate: utcDay('2026-11-25') });
    expect(dayOf(report, '2026-11-02').status).toBe('NOT JOINED');
    expect(dayOf(report, '2026-11-26').status).toBe('EXITED');
    expect(report.summary.inServiceDays).toBe(10);
    expect(report.summary.absentDays).toBe(8); // 16–25 Nov minus the weekend of 21–22
  });

  it('handles February in a leap year', () => {
    const report = buildMonthlyAttendanceReport({ ...base, year: 2028, month: 2 });
    expect(report.days).toHaveLength(29);
    expect(report.days[28].date).toBe('2028-02-29');
  });

  it('uses approved overtime only and reports pending approvals as corrections', () => {
    const report = buildMonthlyAttendanceReport({
      ...base,
      overtime: [{ overtimeDate: istDay('2026-11-05'), approvedMinutes: 90, totalMinutes: 120 }],
      pending: { leaveRequests: 1, overtimeRequests: 2 },
    });
    expect(report.summary.overtimeHours).toBe(1.5);
    expect(dayOf(report, '2026-11-05').overtimeHours).toBe(1.5);
    expect(report.pendingCorrections).toHaveLength(2);
  });

  it('matches payroll day counts exactly', () => {
    const input = {
      ...base,
      holidays: [{ date: istDay('2026-11-04'), name: 'Foundation Day' }],
      leaves: [{ fromDate: utcDay('2026-11-10'), toDate: utcDay('2026-11-10'), days: 1, durationType: 'FULL_DAY', leaveType: { name: 'LOP', code: 'LOP' } }],
      attendance: [
        { date: istDay('2026-11-02'), punchIn: at('2026-11-02', '09:30'), punchOut: at('2026-11-02', '18:30'), workingHours: 9, status: 'PRESENT' },
        { date: istDay('2026-11-03'), punchIn: at('2026-11-03', '09:30'), punchOut: at('2026-11-03', '13:30'), workingHours: 4, status: 'HALF_DAY' },
      ],
    };
    const report = buildMonthlyAttendanceReport(input);
    const payroll = countPayableAttendance({
      year: 2026, month: 11, joiningDate: input.joiningDate, shiftDays: shift.workingDays, workingDaysPerWeek: 6,
      attendance: input.attendance.map((row) => ({ date: row.date, status: row.status })),
      leaves: input.leaves.map((leave) => ({ from: leave.fromDate, to: leave.toDate, unpaid: true, durationType: leave.durationType, days: leave.days })),
      holidays: input.holidays.map((holiday) => holiday.date),
    });
    expect(report.summary).toMatchObject({
      presentDays: payroll.presentDays, absentDays: payroll.absentDays, halfDays: payroll.halfDays,
      unpaidLeaveDays: payroll.unpaidLeaveDays, publicHolidays: payroll.holidayDays, weeklyOffs: payroll.weeklyOffDays,
    });
  });
});

describe('payroll counts public holidays as paid days', () => {
  it('a holiday without an attendance row is not a loss-of-pay day', () => {
    const args = { year: 2026, month: 11, joiningDate: new Date('2026-01-01T00:00:00Z'), shiftDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], attendance: [] };
    const without = countPayableAttendance(args);
    const withHoliday = countPayableAttendance({ ...args, holidays: [new Date('2026-11-04T00:00:00.000+05:30')] });
    expect(withHoliday.holidayDays).toBe(1);
    expect(withHoliday.lopDays).toBe(without.lopDays - 1);
  });

  it('prorates up to the exit date', () => {
    const result = countPayableAttendance({ year: 2026, month: 11, joiningDate: new Date('2026-01-01T00:00:00Z'), exitDate: new Date('2026-11-15T00:00:00Z'), shiftDays: ['Monday'], attendance: [] });
    expect(result.nonServiceDays).toBe(15);
  });
});

describe('one unpaid-leave rule for payroll and reports', () => {
  it.each([
    ['UL', 'Unpaid Leave', true], ['LOP', 'Loss of Pay', true], ['LWP', 'Leave Without Pay', true],
    ['XX', 'LWP - special', true], ['CL', 'Casual Leave', false], ['SL', 'Sick Leave', false], ['EL', 'Earned leave (paid)', false],
  ])('%s / %s → unpaid=%s', (code, name, unpaid) => {
    expect(isUnpaidLeaveType(code, name)).toBe(unpaid);
    expect(isUnpaidLeave(code, name)).toBe(unpaid);
  });
});

describe('HRM leave balance', () => {
  it('keeps pending and rejected leave out of the closing balance', () => {
    const line = leaveBalanceLine({
      leaveType: 'Casual',
      allocated: 12,
      usedBeforeMonth: 2,
      credited: 1,
      carryForward: 3,
      carryAlreadyInOpening: true,
      taken: 2,
      adjustments: 0,
      expired: 1,
      unpaid: 4,
    });
    expect(line.carryForward).toBe(0);
    expect(line.opening).toBe(10);
    expect(line.closing).toBe(8);
    expect(line.unpaid).toBe(4);
  });

  it('counts a half-day request once and ignores dates outside the month', () => {
    expect(overlapLeaveDays({ fromDate: new Date(2026, 10, 30), toDate: new Date(2026, 11, 2), days: 0.5 }, new Date(2026, 10, 1), new Date(2026, 10, 30))).toBe(0.5);
    expect(overlapLeaveDays({ fromDate: new Date(2026, 9, 1), toDate: new Date(2026, 9, 2), days: 2 }, new Date(2026, 10, 1), new Date(2026, 10, 30))).toBe(0);
  });

  it('recognises unpaid leave without reducing paid closing balance', () => {
    expect(isUnpaidLeave('UL', 'Unpaid Leave')).toBe(true);
    const line = leaveBalanceLine({ leaveType: 'Unpaid', allocated: 0, usedBeforeMonth: 0, credited: 0, carryForward: 0, carryAlreadyInOpening: true, taken: 0, adjustments: 0, expired: 0, unpaid: 1 });
    expect(line.closing).toBe(0);
    expect(line.unpaid).toBe(1);
  });
});

describe('HRM salary report PDF generation', () => {
  it('renders a valid PDF buffer for monthly salary report', async () => {
    const { renderSalaryReportPdf } = await import('./salary-report.pdf');
    const pdfBuffer = await renderSalaryReportPdf({
      employee: {
        id: 1,
        code: 'EMP001',
        name: 'Avinash Magar',
        department: 'Engineering',
        designation: 'Senior Developer',
      },
      company: {
        name: 'QuickBoom CRM',
      },
      period: {
        year: 2026,
        month: 11,
        monthName: 'November',
        startDate: new Date('2026-11-01'),
        endDate: new Date('2026-11-30'),
        periodLabel: 'November 2026 (01 Nov - 30 Nov 2026)',
      },
      isProvisional: true,
      basis: 'PAYROLL',
      payment: { status: 'APPROVED_UNPAID', label: 'Payroll approved, payment pending', paidOn: null },
      payrollStatus: 'PROVISIONAL',
      payrollId: null,
      attendance: {
        calendarDays: 30,
        scheduledDays: 22,
        presentDays: 20,
        absentDays: 2,
        halfDays: 0,
        paidLeaveDays: 2,
        unpaidLeaveDays: 0,
        weeklyOffDays: 8,
        holidayDays: 0,
        lateArrivals: 1,
        earlyDepartures: 0,
        totalWorkingHours: 160,
        totalBreakHours: 20,
        approvedOvertimeHours: 5,
      },
      earnings: {
        registeredSalary: 50000,
        basicSalary: 25000,
        hra: 15000,
        allowances: 10000,
        specialAllowance: 0,
        bonus: 0,
        commission: 0,
        overtime: 1500,
        reimbursement: 500,
        otherEarnings: 0,
        grossSalary: 52000,
      },
      deductions: {
        lopDays: 0,
        lopDeduction: 0,
        lateMarks: 1,
        lateDeductions: 0,
        pf: 1800,
        esi: 0,
        professionalTax: 200,
        tds: 0,
        loanDeduction: 0,
        otherDeductions: 0,
        totalDeductions: 2000,
      },
      netPayable: 50000,
      fileName: 'Salary_Summary_EMP001_November_2026.pdf',
      generatedAt: new Date(),
    });
    expect(pdfBuffer).toBeDefined();
    expect(pdfBuffer.length).toBeGreaterThan(1000);
    expect(pdfBuffer.slice(0, 5).toString()).toBe('%PDF-');
  });
});
