import type { CommissionLine, CommissionSummary } from './commission-report.calculator';
import { COLORS, inr, num, ReportPdf } from './report-pdf-kit';

export type CommissionReportData = {
  company: string;
  employeeName: string;
  employeeCode: string;
  department: string;
  designation: string;
  period: string;
  provisional: boolean;
  generatedAt: Date;
  lines: CommissionLine[];
  summary: CommissionSummary & { customers: number };
  sales: {
    target: number | null;
    achieved: number;
    achievementPct: number | null;
    leadsAssigned: number;
    leadsConverted: number;
    dealsWon: number;
    salesValue: number;
    paymentsReceived: number;
  };
  policy: { name: string; basis: string; rate: string; slabs: Array<{ range: string; rate: string }> } | null;
};

const STATUS_LABEL: Record<string, string> = { PENDING: 'Pending approval', APPROVED: 'Approved, unpaid', PAID: 'Paid', CANCELLED: 'Reversed' };

export async function renderCommissionReportPdf(input: CommissionReportData) {
  const pdf = new ReportPdf({
    title: 'Monthly Sales Commission Report',
    companyName: input.company,
    period: input.period,
    generatedAt: input.generatedAt,
    badge: input.provisional
      ? { text: 'PROVISIONAL: some commissions are still pending approval. Amounts may change after review.', color: COLORS.warn }
      : null,
    employee: { name: input.employeeName, code: input.employeeCode, department: input.department, designation: input.designation },
  });

  const s = input.sales;
  pdf.section('Sales Performance');
  pdf.cards([
    { label: 'Monthly sales target', value: s.target != null ? inr(s.target) : 'Not set' },
    { label: 'Achieved', value: inr(s.achieved), sub: 'Payments received on won leads', color: COLORS.good },
    { label: 'Target achievement', value: s.achievementPct != null ? `${num(s.achievementPct, 1)}%` : '—', color: s.achievementPct != null && s.achievementPct >= 100 ? COLORS.good : COLORS.warn },
    { label: 'Leads assigned', value: num(s.leadsAssigned) },
    { label: 'Leads converted', value: num(s.leadsConverted) },
    { label: 'Deals won', value: num(s.dealsWon) },
    { label: 'Total sales value', value: inr(s.salesValue) },
    { label: 'Payments received', value: inr(s.paymentsReceived), color: COLORS.good },
  ]);

  const m = input.summary;
  pdf.section('Commission Summary', 'Earned = all commissions created this month (excluding reversals). Approved includes paid.');
  pdf.cards([
    { label: 'Earned', value: inr(m.generated) },
    { label: 'Approved', value: inr(m.approved), color: COLORS.good },
    { label: 'Paid', value: inr(m.paid), color: COLORS.good },
    { label: 'Pending', value: inr(m.pending + m.outstanding), sub: `${inr(m.pending)} awaiting approval · ${inr(m.outstanding)} approved, unpaid`, color: COLORS.warn },
    { label: 'Reversals', value: inr(m.reversed), color: m.reversed > 0 ? COLORS.bad : undefined },
    { label: 'Net earned', value: inr(m.netEarned) },
    { label: 'Customers', value: num(m.customers) },
    { label: 'Eligible for payroll', value: inr(0), sub: 'Settled via Commission Wallet' },
  ]);
  pdf.paragraph('Sales commissions are settled through the Commission Wallet, not through payroll, so they are never paid twice. The salary slip shows them for information only.');

  if (input.policy) {
    pdf.section('Applicable Commission Policy');
    pdf.keyValues([
      { label: 'Policy', value: input.policy.name },
      { label: 'Calculation basis', value: input.policy.basis },
      { label: 'Rate', value: input.policy.rate },
    ]);
    if (input.policy.slabs.length) {
      pdf.table([{ title: 'Payment range', width: 2 }, { title: 'Rate', width: 1, align: 'right' }], input.policy.slabs.map((slab) => [slab.range, slab.rate]));
    }
  }

  pdf.section('Deal-wise Commission', 'Only commissions created under the configured eligibility and payment rules are listed.');
  pdf.table(
    [
      { title: 'Customer', width: 2.2 },
      { title: 'Deal / order ref', width: 1.7 },
      { title: 'Deal value', width: 1.3, align: 'right' },
      { title: 'Payment received', width: 1.4, align: 'right' },
      { title: 'Rate', width: 0.9, align: 'right' },
      { title: 'Earned', width: 1.2, align: 'right' },
      { title: 'Settlement', width: 1.5 },
    ],
    input.lines.map((line) => [
      line.customerName,
      [line.orderNumber, line.invoiceNumber].filter((ref) => ref && ref !== '—').join(' / ') || line.customerRef,
      inr(line.dealValue),
      inr(line.invoiceAmount),
      line.rateLabel,
      inr(line.commissionAmount),
      `${STATUS_LABEL[line.status] || line.status}${line.paidAt ? ` · ${new Date(line.paidAt).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })}` : ''}`,
    ]),
    { empty: 'No commissions were earned or reversed this month.', rowColor: (row) => (row[6].startsWith('Reversed') ? '#FEF2F2' : null) },
  );

  const reversals = input.lines.filter((line) => line.status === 'CANCELLED');
  if (reversals.length) {
    pdf.section('Reversals and Adjustments');
    pdf.table(
      [{ title: 'Customer', width: 2 }, { title: 'Ref', width: 1.6 }, { title: 'Amount reversed', width: 1.3, align: 'right' }],
      reversals.map((line) => [line.customerName, line.orderNumber || line.customerRef, inr(line.commissionAmount)]),
    );
  }
  return pdf.finish();
}
