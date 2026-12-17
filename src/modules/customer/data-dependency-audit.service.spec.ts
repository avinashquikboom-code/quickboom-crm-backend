import { ForbiddenException } from '@nestjs/common';
import { DataDependencyAuditService } from './data-dependency-audit.service';

describe('DataDependencyAuditService', () => {
  const superAdmin = { id: 1, role: 'SUPER_ADMIN' };
  const nonSuperAdmin = { id: 2, role: 'ADMIN' };

  function makeCountFindMock(rows: any[]) {
    return {
      count: jest.fn(async () => rows.length),
      findMany: jest.fn(async () => rows),
    };
  }

  function makeEmptyDelegate() {
    return makeCountFindMock([]);
  }

  it('rejects non-Super-Admin audit requests', async () => {
    const svc = new DataDependencyAuditService({} as any);
    await expect(svc.auditCustomer(177, nonSuperAdmin)).rejects.toThrow(ForbiddenException);
    await expect(svc.auditLead(50, nonSuperAdmin)).rejects.toThrow(ForbiddenException);
  });

  it('audits a lead without customer conversion (read-only)', async () => {
    const now = new Date('2026-12-17T10:00:00Z');
    const prisma: any = {
      lead: {
        findUnique: jest.fn(async () => ({
          id: 50,
          firstName: 'Ravi',
          lastName: 'Patel',
          companyName: 'Ravi Electronics',
          email: 'ravi@example.com',
          phone: '+919999999999',
          createdAt: now,
          updatedAt: now,
          convertedCustomer: null,
        })),
        ...makeCountFindMock([{ id: 50, createdAt: now, updatedAt: now }]),
      },
      leadNote: makeCountFindMock([{ id: 1, createdAt: now, updatedAt: now }]),
      leadActivityTimeline: makeCountFindMock([{ id: 2, createdAt: now }, { id: 3, createdAt: now }]),
      leadReminder: makeEmptyDelegate(),
      leadStatusHistory: makeEmptyDelegate(),
      leadSocialProfile: makeEmptyDelegate(),
      leadPlanProposal: makeEmptyDelegate(),
      employeeLeadFavourite: makeEmptyDelegate(),
      sendDetailsDelivery: makeEmptyDelegate(),
      leadStageWhatsAppDelivery: makeEmptyDelegate(),
      leadStageEmailDelivery: makeEmptyDelegate(),
      dataCapturePlace: makeCountFindMock([{ id: 900, createdAt: now, updatedAt: now }]),
      quotation: makeEmptyDelegate(),
      visit: makeEmptyDelegate(),
      whatsAppConversation: makeEmptyDelegate(),
      posProposal: makeCountFindMock([{ id: 700, pdfStorageKey: 'pos/700.pdf', createdAt: now, updatedAt: now }]),
      leadImage: makeCountFindMock([{ id: 81, key: 'leads/50/img.jpg', url: 'https://cdn/img.jpg', createdAt: now }]),
      visitPhoto: makeEmptyDelegate(),
      user: makeEmptyDelegate(),
    };

    const svc = new DataDependencyAuditService(prisma);
    const res = await svc.auditLead(50, superAdmin);

    expect(res.readOnly).toBe(true);
    expect(res.target).toMatchObject({ type: 'LEAD', id: 50, linkedCustomerId: null });
    expect(res.summary.eligibleForDeletionCount).toBe(6); // Lead(1) + Note(1) + Timeline(2) + PosProposal(1) + LeadImage(1)
    expect(res.summary.retainedCount).toBe(1); // DataCapturePlace(1)
    expect(res.summary.externalFilesCount).toBe(2); // pdfStorageKey + LeadImage
    expect(res.summary.status).toBe('DELETE_WITH_RETENTION');
  });

  it('audits a WON customer with POS orders, subscriptions, installments, invoices, payments, calendar, and duplicate email conflict', async () => {
    const now = new Date('2026-12-17T10:00:00Z');
    const prisma: any = {
      customer: {
        findUnique: jest.fn(async () => ({
          id: 177,
          name: 'Sangam Owner',
          companyName: 'Sangam Shoes',
          email: 'sangam@example.com',
          phone: '+917778883888',
          logo: 'logos/177.png',
          createdAt: now,
          updatedAt: now,
          originLead: { id: 3875, firstName: 'Sangam', lastName: 'Owner', createdAt: now, updatedAt: now },
        })),
        ...makeCountFindMock([{ id: 177, createdAt: now, updatedAt: now }]),
      },
      lead: {
        count: jest.fn(async ({ where }: any) => (where?.id?.not === 3875 ? 0 : 1)),
        findMany: jest.fn(async () => [{ id: 3875, createdAt: now, updatedAt: now }]),
      },
      leadNote: makeEmptyDelegate(),
      leadActivityTimeline: makeEmptyDelegate(),
      leadReminder: makeEmptyDelegate(),
      leadStatusHistory: makeEmptyDelegate(),
      leadSocialProfile: makeEmptyDelegate(),
      leadPlanProposal: makeEmptyDelegate(),
      employeeLeadFavourite: makeEmptyDelegate(),
      sendDetailsDelivery: makeEmptyDelegate(),
      leadStageWhatsAppDelivery: makeEmptyDelegate(),
      leadStageEmailDelivery: makeEmptyDelegate(),
      dataCapturePlace: makeEmptyDelegate(),
      quotation: makeEmptyDelegate(),
      visit: makeEmptyDelegate(),
      whatsAppConversation: makeEmptyDelegate(),
      work: makeEmptyDelegate(),
      task: makeEmptyDelegate(),
      notification: makeEmptyDelegate(),
      customerDeletionRequest: makeEmptyDelegate(),
      employee: { count: jest.fn(async () => 0) },
      posProposal: makeCountFindMock([{ id: 801, pdfStorageKey: null, createdAt: now, updatedAt: now }]),
      invoice: makeCountFindMock([{ id: 601, createdAt: now, updatedAt: now }]),
      posSalesReturn: makeEmptyDelegate(),
      customerSubscription: makeCountFindMock([{ id: 301, createdAt: now, updatedAt: now }]),
      customPlanOrder: makeEmptyDelegate(),
      subscriptionInstallment: {
        count: jest.fn(async ({ where }: any) => (where?.status === 'PAID' ? 1 : 1)),
        findMany: jest.fn(async ({ where }: any) =>
          where?.status === 'PAID' ? [{ id: 502, createdAt: now, updatedAt: now }] : [{ id: 501, createdAt: now, updatedAt: now }],
        ),
      },
      paymentHistory: makeCountFindMock([{ id: 701, invoiceUrl: 'https://cdn/inv701.pdf', createdAt: now, updatedAt: now }]),
      commission: makeEmptyDelegate(),
      monthlySchedule: makeCountFindMock([{ id: 401, createdAt: now, updatedAt: now }]),
      leadImage: makeEmptyDelegate(),
      visitPhoto: makeEmptyDelegate(),
      user: {
        count: jest.fn(async () => 1),
        findMany: jest.fn(async ({ where }: any) =>
          where?.NOT ? [{ id: 999, customerId: 120, email: 'sangam@example.com' }] : [{ id: 801, createdAt: now, updatedAt: now }],
        ),
      },
      userDeviceToken: makeEmptyDelegate(),
      refreshToken: makeEmptyDelegate(),
      session: makeEmptyDelegate(),
    };

    const svc = new DataDependencyAuditService(prisma);
    const res = await svc.auditCustomer(177, superAdmin);

    expect(res.target).toMatchObject({ type: 'CUSTOMER', id: 177, linkedLeadId: 3875 });
    expect(res.summary.sharedConflictCount).toBe(1);
    expect(res.sharedConflicts[0]).toMatchObject({
      type: 'DUPLICATE_EMAIL_OTHER_ACCOUNT',
      conflictingCustomerId: 120,
      conflictingUserId: 999,
    });
    expect(res.groups.CALENDAR_DATA[0].count).toBe(1);
    expect(res.groups.SUBSCRIPTION_DATA.find((i) => i.tableName === 'CustomerSubscription')?.count).toBe(1);
    expect(res.groups.PAYMENT_INVOICE_DATA.find((i) => i.tableName === 'Invoice')?.actionPolicy).toBe('RETAIN_DETACH');
    expect(res.externalFiles.map((f) => f.source)).toEqual(
      expect.arrayContaining(['PaymentHistory.invoiceUrl', 'Customer.logo']),
    );
    expect(res.summary.safeToDelete).toBe(true);
  });
});
