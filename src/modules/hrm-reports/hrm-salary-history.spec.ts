import { HrmReportsService } from './hrm-reports.service';

describe('mobile HRM salary history presentation', () => {
  const service = new HrmReportsService({} as any);

  it('returns month-end provisional statements with amounts and the saved PDF reference', () => {
    const row = service['presentMobileSalaryReport']({
      id: 73,
      month: 11,
      year: 2026,
      status: 'GENERATED',
      isProvisional: true,
      fileName: 'salary-summary.pdf',
      generatedAt: new Date('2026-12-01T00:10:00.000Z'),
      summary: {
        period: { month: 11, year: 2026, monthName: 'November', periodLabel: 'November 2026' },
        employee: { name: 'Employee One', code: 'EMP-001' },
        isProvisional: true,
        payrollStatus: 'PROVISIONAL',
        earnings: { basicSalary: 30000, hra: 5000, grossSalary: 35000 },
        deductions: { pf: 1800, totalDeductions: 1800 },
        netPayable: 33200,
      },
    });

    expect(row).toMatchObject({
      id: 73,
      reportId: 73,
      month: 11,
      year: 2026,
      monthName: 'November',
      payPeriod: 'November 2026',
      status: 'PROVISIONAL',
      isProvisional: true,
      employeeName: 'Employee One',
      employeeCode: 'EMP-001',
      basicSalary: 30000,
      grossSalary: 35000,
      totalDeductions: 1800,
      netSalary: 33200,
      pdfUrl: '/hrm/my-reports/73/pdf',
    });
  });

  it('marks a finalized paid period as paid', () => {
    const row = service['presentMobileSalaryReport']({
      id: 74,
      month: 10,
      year: 2026,
      status: 'GENERATED',
      isProvisional: false,
      fileName: 'salary-summary.pdf',
      summary: {
        period: { month: 10, year: 2026, monthName: 'October' },
        isProvisional: false,
        payment: { status: 'PAID', paidOn: '2026-11-05T00:00:00.000Z' },
        earnings: { grossSalary: 35000 },
        deductions: { totalDeductions: 1800 },
        netPayable: 33200,
      },
    });

    expect(row.status).toBe('PAID');
    expect(row.paymentDate).toBe('2026-11-05T00:00:00.000Z');
  });
});
