import * as bcrypt from 'bcrypt';
import { DataCaptureService } from './data-capture.service';
import { LeadService } from '../lead/lead.service';

describe('Data Capture (Customized Businesses) -> Import Lead -> WON -> Customer App Login', () => {
  const originalDefaultPwd = process.env.CUSTOMER_DEFAULT_PASSWORD;

  afterEach(() => {
    if (originalDefaultPwd === undefined) {
      delete process.env.CUSTOMER_DEFAULT_PASSWORD;
    } else {
      process.env.CUSTOMER_DEFAULT_PASSWORD = originalDefaultPwd;
    }
  });

  it('imports Customized Businesses email/phone from rawData, converts to Customer + User on WON with configured default password, and preserves idempotency', async () => {
    process.env.CUSTOMER_DEFAULT_PASSWORD = 'QbDefaultLogin#2026';

    const users: any[] = [{ id: 10, customerId: 2, email: 'admin@tenant2.test', role: 'COMPANY_ADMIN' }];
    const customers: any[] = [];
    const leads: any[] = [];
    const places: any[] = [
      {
        id: 77,
        customerId: 2,
        jobId: 'job_custom_1',
        source: 'CUSTOMIZED_BUSINESSES',
        businessName: 'Apex Customized Interior',
        phone: null,
        email: null,
        website: 'https://apexinterior.in',
        address: 'MG Road, Pune, Maharashtra 411001',
        category: 'Customized Businesses',
        rawData: {
          email: 'owner@apexinterior.in',
          mobile: '9876543210',
          city: 'Pune',
          state: 'Maharashtra',
          pincode: '411001',
        },
        isImported: false,
        importedLeadId: null,
        deletedAt: null,
      },
    ];

    const prisma: any = {
      user: {
        findFirst: jest.fn(async ({ where }) => {
          if (where?.id) return users.find((u) => u.id === where.id) || null;
          if (where?.email?.equals) {
            const target = String(where.email.equals).toLowerCase();
            return users.find((u) => String(u.email).toLowerCase() === target) || null;
          }
          if (where?.phone) {
            return users.find((u) => u.phone === where.phone) || null;
          }
          return null;
        }),
        create: jest.fn(async ({ data }) => {
          const created = { id: users.length + 100, ...data };
          users.push(created);
          return created;
        }),
        update: jest.fn(async ({ where, data }) => {
          const u = users.find((row) => row.id === where.id);
          if (u) Object.assign(u, data);
          return u;
        }),
      },
      employee: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      role: {
        findFirst: jest.fn().mockResolvedValue({ id: 5, type: 'CUSTOMER_ADMIN' }),
      },
      userRole: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      customer: {
        findFirst: jest.fn(async ({ where }) => {
          if (where?.leadId) return customers.find((c) => c.leadId === where.leadId) || null;
          if (where?.email?.equals) {
            const target = String(where.email.equals).toLowerCase();
            return customers.find((c) => String(c.email || '').toLowerCase() === target) || null;
          }
          return null;
        }),
        create: jest.fn(async ({ data }) => {
          const created = { id: customers.length + 200, ...data };
          customers.push(created);
          return created;
        }),
        update: jest.fn(async ({ where, data }) => {
          const c = customers.find((row) => row.id === where.id);
          if (c) Object.assign(c, data);
          return c;
        }),
      },
      dataCaptureJob: {
        findFirst: jest.fn().mockResolvedValue({ jobId: 'job_custom_1', customerId: 2, userId: 10 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      dataCapturePlace: {
        findFirst: jest.fn(async ({ where }) =>
          places.find((p) => p.id === where.id && p.customerId === where.customerId) || null,
        ),
        update: jest.fn(async ({ where, data }) => {
          const p = places.find((row) => row.id === where.id);
          if (p) Object.assign(p, data);
          return p;
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      leadStage: {
        findFirst: jest.fn().mockResolvedValue({ id: 1, key: 'NEW', name: 'New' }),
      },
      lead: {
        findFirst: jest.fn(async ({ where }) => leads.find((l) => l.id === where.id) || null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }) => {
          const created = { id: leads.length + 500, ...data };
          leads.push(created);
          return created;
        }),
        update: jest.fn(async ({ where, data }) => {
          const l = leads.find((row) => row.id === where.id);
          if (l) Object.assign(l, data);
          return l;
        }),
      },
      leadActivityTimeline: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };

    const dataCaptureService = new DataCaptureService({} as any, prisma, {} as any);
    const importRes = await dataCaptureService.importToLeads(2, { id: 10, customerId: 2, role: 'COMPANY_ADMIN' }, {
      jobId: 'job_custom_1',
      placeIds: ['77'],
    } as any);

    expect(importRes.imported).toBe(1);
    expect(leads).toHaveLength(1);
    expect(leads[0].email).toBe('owner@apexinterior.in');
    expect(leads[0].phone).toBe('+919876543210');
    expect(leads[0].status).toBe('NEW');

    const leadService = new LeadService({} as any, prisma, {} as any);
    const wonRes = await leadService.handleLeadWonCustomerConversion(
      2,
      { ...leads[0], status: 'WON' },
      10,
      'NEW',
      'WON',
    );

    expect(wonRes.success).toBe(true);
    expect(wonRes.userCreated).toBe(true);
    expect(wonRes.accountProvisioned).toBe(true);
    expect(wonRes.loginIdentifiers).toEqual({ email: true, mobile: true });

    const customerUser = users.find((u) => u.email === 'owner@apexinterior.in');
    expect(customerUser).toBeTruthy();
    expect(customerUser.phone).toBe('+919876543210');
    expect(customerUser.customerId).toBe(customers[0].id);
    expect(bcrypt.compareSync('QbDefaultLogin#2026', customerUser.passwordHash)).toBe(true);

    // Repeat WON conversion must be idempotent (no duplicate customer or user)
    const repeatRes = await leadService.handleLeadWonCustomerConversion(
      2,
      { ...leads[0], status: 'WON' },
      10,
      'WON',
      'WON',
    );
    expect(repeatRes.success).toBe(true);
    expect(repeatRes.alreadyConverted).toBe(true);
    expect(customers).toHaveLength(1);
    expect(users.filter((u) => u.email === 'owner@apexinterior.in')).toHaveLength(1);
  });
});
