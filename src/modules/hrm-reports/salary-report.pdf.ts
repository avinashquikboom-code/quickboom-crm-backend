import type { SalaryReportData } from './salary-report.calculator';
import { COLORS, inr, num, ReportPdf } from './report-pdf-kit';

/**
 * Monthly salary slip / provisional salary statement.
 * Every amount comes from SalaryReportData, which is payroll's saved item (or, only when payroll
 * could not be calculated, a clearly labelled estimate). Nothing is recalculated here.
 */
export async function renderSalaryReportPdf(data: SalaryReportData): Promise<Buffer> {
  const basis = data.basis ?? (data.isProvisional ? 'ESTIMATE' : 'PAYROLL');
  const payment = data.payment ?? { status: data.isProvisional ? 'NOT_FINAL' : 'APPROVED_UNPAID', label: data.payrollStatus, paidOn: null };
  const badge = data.isProvisional
    ? {
        text: basis === 'ESTIMATE'
          ? 'PROVISIONAL SALARY STATEMENT · Estimate from attendance; payroll has not been calculated yet. Not a salary slip.'
          : `PROVISIONAL SALARY STATEMENT · Payroll is ${String(data.payrollStatus).toLowerCase()} and awaiting approval. The final salary slip follows after approval.`,
        color: COLORS.warn,
      }
    : payment.status === 'PAID'
      ? { text: `SALARY SLIP · Payroll ${data.payrollStatus} · Paid${payment.paidOn ? ` on ${new Date(payment.paidOn).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })}` : ''}`, color: COLORS.good }
      : { text: `SALARY SLIP · Payroll ${data.payrollStatus} · Payment pending settlement`, color: COLORS.info };

  const pdf = new ReportPdf({
    title: data.isProvisional ? 'Provisional Salary Statement' : 'Monthly Salary Slip',
    companyName: data.company.name || 'QB Suite',
    period: `${data.period.monthName} ${data.period.year}`,
    generatedAt: data.generatedAt instanceof Date ? data.generatedAt : new Date(data.generatedAt),
    badge,
    employee: {
      name: data.employee.name,
      code: data.employee.code,
      department: data.employee.department,
      designation: data.employee.designation,
      extra: [
        ['Payroll ref', data.payrollId ? `#${data.payrollId}` : '—'],
        ['Payment status', payment.label],
      ],
    },
  });

  const a = data.attendance;
  pdf.section('Pay Summary');
  pdf.cards([
    { label: 'Gross earnings', value: inr(data.earnings.grossSalary) },
    { label: 'Total deductions', value: inr(data.deductions.totalDeductions), color: COLORS.bad },
    { label: 'Net payable', value: inr(data.netPayable), color: COLORS.good, sub: data.isProvisional ? 'Provisional' : payment.label },
    { label: 'Payable days', value: num(Math.max(0, (a.scheduledDays || 0) - (data.deductions.lopDays || 0))), sub: `of ${num(a.scheduledDays)} working days` },
  ]);

  pdf.section('Attendance Basis');
  pdf.cards([
    { label: 'Calendar days', value: num(a.calendarDays) },
    { label: 'Working days', value: num(a.scheduledDays) },
    { label: 'Present', value: num(a.presentDays), color: COLORS.good },
    { label: 'Absent', value: num(a.absentDays), color: a.absentDays > 0 ? COLORS.bad : undefined },
    { label: 'Half days', value: num(a.halfDays) },
    { label: 'Paid leave', value: num(a.paidLeaveDays) },
    { label: 'Unpaid leave', value: num(a.unpaidLeaveDays), color: a.unpaidLeaveDays > 0 ? COLORS.warn : undefined },
    { label: 'Late marks', value: num(a.lateArrivals), sub: a.totalLateMinutes ? `${num(a.totalLateMinutes)} min` : undefined },
    { label: 'Weekly offs', value: num(a.weeklyOffDays) },
    { label: 'Public holidays', value: num(a.holidayDays) },
    { label: 'Working hours', value: num(a.totalWorkingHours) },
    { label: 'Overtime hours', value: num(a.approvedOvertimeHours), sub: 'Approved overtime' },
  ]);

  const e = data.earnings;
  pdf.section('Earnings');
  pdf.keyValues([
    { label: 'Basic salary', value: inr(e.basicSalary) },
    { label: 'House rent allowance (HRA)', value: inr(e.hra) },
    { label: 'Allowances', value: inr(e.allowances) },
    { label: 'Special allowance', value: inr(e.specialAllowance) },
    { label: 'Bonus', value: inr(e.bonus) },
    { label: 'Fixed commission (salary structure)', value: inr(e.commission) },
    { label: 'Overtime earnings', value: inr(e.overtime) },
    { label: 'Daily call reward incentive', value: inr(e.telecallerIncentive ?? 0), note: 'payroll-eligible reward wallet amount' },
    { label: 'Reimbursements', value: inr(e.reimbursement) },
    { label: 'Other earnings', value: inr(e.otherEarnings) },
    { label: 'Gross earnings', value: inr(e.grossSalary), strong: true },
  ]);

  const d = data.deductions;
  pdf.section('Deductions');
  pdf.keyValues([
    { label: 'Absent-day deduction', value: inr(d.absentDeduction ?? 0), note: `${num(a.absentDays)} day(s)` },
    { label: 'Unpaid leave deduction', value: inr(d.unpaidLeaveDeduction ?? 0), note: `${num(a.unpaidLeaveDays)} day(s)` },
    { label: 'Half-day deduction', value: inr(d.halfDayDeduction ?? 0), note: `${num(a.halfDays)} half day(s)` },
    ...(d.absentDeduction == null ? [{ label: 'Loss of pay (total)', value: inr(d.lopDeduction), note: `${num(d.lopDays)} day(s)` }] : []),
    { label: 'Late mark deduction', value: inr(d.lateDeductions), note: `${num(d.lateMarks)} mark(s)` },
    { label: 'Early departure deduction', value: inr(d.earlyDepartureDeduction ?? 0), note: 'no early-departure deduction policy' },
    { label: 'Provident fund (PF)', value: inr(d.pf) },
    { label: 'Employee state insurance (ESI)', value: inr(d.esi) },
    { label: 'Professional tax', value: inr(d.professionalTax) },
    { label: 'Income tax (TDS)', value: inr(d.tds) },
    { label: 'Loan / advance recovery', value: inr(d.loanDeduction) },
    { label: 'Approved penalties', value: inr(d.penaltyDeduction ?? 0) },
    { label: 'Other deductions', value: inr(d.otherDeductions) },
    { label: 'Total deductions', value: inr(d.totalDeductions), strong: true },
  ]);

  pdf.section('Net Pay');
  pdf.keyValues([
    { label: 'Gross earnings', value: inr(e.grossSalary) },
    { label: 'Less: total deductions', value: `− ${inr(d.totalDeductions)}` },
    { label: data.isProvisional ? 'Net payable (provisional)' : 'Net payable', value: inr(data.netPayable), strong: true },
  ]);

  const pi: any = data.performanceIncentives;
  if (pi) {
    pdf.section('Daily Call Rewards', 'Only payroll-eligible reward amounts are paid in salary; withdrawn, paid and reserved amounts are excluded.');
    pdf.keyValues([
      { label: 'Target-completed days', value: `${num(pi.completedDays)} of ${num(pi.eligibleWorkingDays)}` },
      { label: 'Reward points earned', value: num(pi.totalEarnedPoints) },
      { label: 'Conversion rate (at time of earning)', value: `${num(pi.pointsPerRupee)} pts = ${inr(pi.conversionInrAmount, 2)}` },
      { label: 'Incentive earned this month', value: inr(pi.totalEarnedIncentives ?? pi.grossIncentive, 2) },
      { label: 'Adjustments', value: inr(pi.adjustments ?? 0, 2) },
      { label: 'Already withdrawn', value: `− ${inr(pi.withdrawnAmount ?? 0, 2)}` },
      { label: 'Reserved for pending withdrawals', value: `− ${inr(pi.pendingWithdrawals ?? 0, 2)}` },
      { label: 'Included in this salary', value: inr(pi.finalIncentive, 2), strong: true },
    ]);
  }

  if (data.salesCommission) {
    const c = data.salesCommission;
    pdf.section('Sales Commission (for information)', 'Settled through the Commission Wallet, not in this salary, so it is never paid twice.');
    pdf.keyValues([
      { label: 'Earned this month', value: inr(c.earned) },
      { label: 'Approved', value: inr(c.approved) },
      { label: 'Paid', value: inr(c.paid) },
      { label: 'Pending', value: inr(c.pending) },
      { label: 'Included in this salary', value: inr(0), strong: true },
    ]);
  }

  pdf.section('Payroll Status');
  pdf.keyValues([
    { label: 'Payroll status', value: String(data.payrollStatus) },
    { label: 'Payment', value: payment.label },
    ...(payment.paidOn ? [{ label: 'Paid on', value: new Date(payment.paidOn).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) }] : []),
  ]);
  pdf.paragraph(
    data.isProvisional
      ? 'This is a provisional statement. Amounts can change until payroll is approved. Salary is marked paid only after the payment settlement is recorded.'
      : 'This salary slip reflects the approved payroll. Salary is marked paid only after the payment settlement is recorded.',
  );
  return pdf.finish();
}
