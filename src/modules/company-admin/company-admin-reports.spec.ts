import { CompanyAdminReportsService } from './company-admin-reports.service';

describe('CompanyAdminReportsService exportReport', () => {
  const makePrismaMock = (withEmployee = true) => ({
    employee: {
      count: jest.fn().mockResolvedValue(withEmployee ? 1 : 0),
      findMany: jest.fn().mockResolvedValue(
        withEmployee
          ? [
              {
                id: 1,
                employeeCode: 'EMP001',
                firstName: 'Asha',
                lastName: 'Rao',
                email: 'asha@example.com',
                status: 'ACTIVE',
                department: { id: 1, name: 'Engineering' },
                designation: { id: 1, name: 'Developer' },
              },
            ]
          : [],
      ),
    },
    hrmProjectTask: { findMany: jest.fn().mockResolvedValue([]) },
    hrmProjectAssignment: { findMany: jest.fn().mockResolvedValue([]) },
    attendance: { findMany: jest.fn().mockResolvedValue([]) },
    workSession: { findMany: jest.fn().mockResolvedValue([]) },
  });

  const ctx: any = { customerId: 1, userId: 1 };

  it('generates valid PDF buffer for populated and empty datasets', async () => {
    const svc = new CompanyAdminReportsService(makePrismaMock(true) as any);
    const pdf = await svc.exportReport(ctx, 'employees', 'pdf', {});
    expect(pdf.contentType).toBe('application/pdf');
    expect(pdf.filename).toMatch(/^employees-\d{4}-\d{2}-\d{2}\.pdf$/);
    expect(pdf.buffer.subarray(0, 4).toString('ascii')).toBe('%PDF');

    const emptySvc = new CompanyAdminReportsService(makePrismaMock(false) as any);
    const emptyPdf = await emptySvc.exportReport(ctx, 'employees', 'pdf', {});
    expect(emptyPdf.buffer.subarray(0, 4).toString('ascii')).toBe('%PDF');
  });

  it('generates valid XLSX buffer for populated and empty datasets', async () => {
    const svc = new CompanyAdminReportsService(makePrismaMock(true) as any);
    const xlsx = await svc.exportReport(ctx, 'employees', 'xlsx', {});
    expect(xlsx.contentType).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(xlsx.filename).toMatch(/^employees-\d{4}-\d{2}-\d{2}\.xlsx$/);
    // ZIP/XLSX magic bytes 'PK'
    expect(xlsx.buffer.subarray(0, 2).toString('ascii')).toBe('PK');

    const emptySvc = new CompanyAdminReportsService(makePrismaMock(false) as any);
    const emptyXlsx = await emptySvc.exportReport(ctx, 'employees', 'xlsx', {});
    expect(emptyXlsx.buffer.subarray(0, 2).toString('ascii')).toBe('PK');
  });
});
