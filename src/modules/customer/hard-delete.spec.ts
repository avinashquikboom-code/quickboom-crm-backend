import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { CustomerService } from './customer.service';
import { LeadService } from '../lead/lead.service';

describe('Permanent Hard Delete – Customer & Lead', () => {
  const superAdmin = { id: 1, role: 'SUPER_ADMIN', firstName: 'Super', lastName: 'Admin' };
  const regularAdmin = { id: 2, role: 'ADMIN', firstName: 'Tenant', lastName: 'Admin' };

  function makeStatefulDb() {
    const leads = new Map<number, any>();
    const customers = new Map<number, any>();
    const users = new Map<number, any>();
    const subscriptions = new Map<number, any>();
    const schedules = new Map<number, any>();
    const installments = new Map<number, any>();
    const invoices = new Map<number, any>();
    const payments = new Map<number, any>();
    const posProposals = new Map<number, any>();
    const dataCaptures = new Map<number, any>();
    const deletionAudits: any[] = [];
    const auditLogs: any[] = [];

    const db: any = {
      lead: {
        findUnique: jest.fn(async ({ where }: any) => leads.get(where.id) ?? null),
        findMany: jest.fn(async ({ where }: any) =>
          Array.from(leads.values()).filter((l) => (where?.id?.in ? where.id.in.includes(l.id) : true)),
        ),
        deleteMany: jest.fn(async ({ where }: any) => {
          const ids = where?.id?.in ?? (where?.id !== undefined ? [where.id] : []);
          let count = 0;
          for (const id of ids) {
            if (leads.delete(id)) count++;
          }
          return { count };
        }),
      },
      customer: {
        findUnique: jest.fn(async ({ where }: any) => customers.get(where.id) ?? null),
        update: jest.fn(async ({ where, data }: any) => {
          const cur = customers.get(where.id);
          if (!cur) throw new Error('Not found');
          const next = { ...cur, ...data };
          customers.set(where.id, next);
          return next;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          for (const [id, c] of customers.entries()) {
            if (where?.leadId?.in ? where.leadId.in.includes(c.leadId) : c.leadId === where?.leadId) {
              customers.set(id, { ...c, ...data });
              count++;
            }
          }
          return { count };
        }),
        delete: jest.fn(async ({ where }: any) => {
          const cur = customers.get(where.id);
          if (!cur) throw new Error('Not found');
          customers.delete(where.id);
          return cur;
        }),
      },
      user: {
        deleteMany: jest.fn(async ({ where }: any) => {
          let count = 0;
          for (const [id, u] of users.entries()) {
            if (u.customerId === where?.customerId) {
              users.delete(id);
              count++;
            }
          }
          return { count };
        }),
      },
      userRole: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      userDeviceToken: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      refreshToken: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      session: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      customerSubscription: {
        deleteMany: jest.fn(async ({ where }: any) => {
          let count = 0;
          for (const [id, s] of subscriptions.entries()) {
            if (s.customerId === where?.customerId) {
              subscriptions.delete(id);
              count++;
            }
          }
          return { count };
        }),
      },
      monthlySchedule: {
        deleteMany: jest.fn(async ({ where }: any) => {
          let count = 0;
          for (const [id, s] of schedules.entries()) {
            if (s.customerId === where?.customerId) {
              schedules.delete(id);
              count++;
            }
          }
          return { count };
        }),
      },
      customPlanOrder: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      subscriptionInstallment: {
        count: jest.fn(async ({ where }: any) =>
          Array.from(installments.values()).filter((i) => i.customerId === where?.customerId).length,
        ),
        deleteMany: jest.fn(async ({ where }: any) => {
          let count = 0;
          for (const [id, inst] of installments.entries()) {
            if (
              inst.customerId === where?.customerId &&
              (!where?.status?.in || where.status.in.includes(inst.status))
            ) {
              installments.delete(id);
              count++;
            }
          }
          return { count };
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          for (const [id, inst] of installments.entries()) {
            if (inst.customerId === where?.customerId) {
              installments.set(id, { ...inst, ...data });
              count++;
            }
          }
          return { count };
        }),
      },
      invoice: {
        count: jest.fn(async ({ where }: any) =>
          Array.from(invoices.values()).filter((i) => i.customerId === where?.customerId).length,
        ),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          for (const [id, inv] of invoices.entries()) {
            const matchCust = where?.customerId !== undefined && inv.customerId === where.customerId;
            const matchLead = where?.leadId?.in ? where.leadId.in.includes(inv.leadId) : where?.leadId !== undefined && inv.leadId === where.leadId;
            if (matchCust || matchLead) {
              invoices.set(id, { ...inv, ...data });
              count++;
            }
          }
          return { count };
        }),
      },
      paymentHistory: {
        count: jest.fn(async ({ where }: any) =>
          Array.from(payments.values()).filter((p) => p.customerId === where?.customerId).length,
        ),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          for (const [id, p] of payments.entries()) {
            if (p.customerId === where?.customerId) {
              payments.set(id, { ...p, ...data });
              count++;
            }
          }
          return { count };
        }),
      },
      commission: {
        count: jest.fn(async () => 0),
        updateMany: jest.fn(async () => ({ count: 0 })),
      },
      posProposal: {
        deleteMany: jest.fn(async ({ where }: any) => {
          let count = 0;
          for (const [id, p] of posProposals.entries()) {
            const byLead = where?.leadId?.in ? where.leadId.in.includes(p.leadId) : where?.leadId !== undefined && p.leadId === where.leadId;
            const byCust = where?.linkedCustomerId !== undefined && p.linkedCustomerId === where.linkedCustomerId;
            if (byLead || byCust) {
              posProposals.delete(id);
              count++;
            }
          }
          return { count };
        }),
      },
      dataCapturePlace: {
        findMany: jest.fn(async ({ where }: any) =>
          Array.from(dataCaptures.values()).filter(
            (dc) => dc.importedLeadId === where.importedLeadId && dc.customerId === where.customerId && !dc.deletedAt,
          ),
        ),
        update: jest.fn(async ({ where, data }: any) => {
          const cur = dataCaptures.get(where.id);
          const next = { ...cur, ...data };
          dataCaptures.set(where.id, next);
          return next;
        }),
      },
      quotation: { updateMany: jest.fn(async () => ({ count: 0 })) },
      whatsAppConversation: { updateMany: jest.fn(async () => ({ count: 0 })) },
      emailLog: { updateMany: jest.fn(async () => ({ count: 0 })) },
      visitPhoto: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      visit: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      leadNote: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      leadActivityTimeline: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      leadReminder: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      leadStatusHistory: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      leadSocialProfile: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      leadImage: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      employeeLeadFavourite: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      leadPlanProposal: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      sendDetailsDelivery: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      leadStageWhatsAppDelivery: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      leadStageEmailDelivery: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      workTask: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      work: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      taskReview: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      taskProof: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      taskHistory: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      task: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      notification: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      deletionAuditLog: {
        create: jest.fn(async ({ data }: any) => {
          const entry = { id: deletionAudits.length + 1, ...data };
          deletionAudits.push(entry);
          return entry;
        }),
      },
      auditLog: {
        updateMany: jest.fn(async () => ({ count: 0 })),
        create: jest.fn(async ({ data }: any) => {
          auditLogs.push(data);
          return data;
        }),
      },
      $transaction: async (fn: any) => fn(db),
    };

    return {
      db,
      leads,
      customers,
      users,
      subscriptions,
      schedules,
      installments,
      invoices,
      payments,
      posProposals,
      dataCaptures,
      deletionAudits,
      auditLogs,
    };
  }

  function makeCustomerService(db: any) {
    return new CustomerService(
      db,
      {} as any,
      {} as any,
    );
  }

  function makeLeadService(db: any) {
    return new LeadService(
      {} as any,
      db,
    );
  }

  it('rejects non-Super-Admin and unconfirmed hard-delete requests', async () => {
    const { db, leads, customers } = makeStatefulDb();
    leads.set(10, { id: 10, customerId: 1, firstName: 'A', lastName: 'B' });
    customers.set(20, { id: 20, name: 'Acme' });

    const leadSvc = makeLeadService(db);
    const custSvc = makeCustomerService(db);

    await expect(leadSvc.deleteLead(1, 10, regularAdmin, { confirm: true })).rejects.toThrow(ForbiddenException);
    await expect(leadSvc.deleteLead(1, 10, superAdmin, { confirm: false })).rejects.toThrow(BadRequestException);

    await expect(custSvc.deleteCustomerPermanently(20, regularAdmin, 'cleanup', { confirm: true })).rejects.toThrow(
      ForbiddenException,
    );
    await expect(custSvc.deleteCustomerPermanently(20, superAdmin, 'cleanup', { confirm: false })).rejects.toThrow(
      BadRequestException,
    );

    expect(leads.has(10)).toBe(true);
    expect(customers.has(20)).toBe(true);
  });

  it('permanently hard-deletes a normal CRM lead, syncs Data Capture, and writes DeletionAuditLog', async () => {
    const { db, leads, posProposals, dataCaptures, deletionAudits } = makeStatefulDb();
    leads.set(50, {
      id: 50,
      customerId: 1,
      firstName: 'Ravi',
      lastName: 'Patel',
      companyName: 'Ravi Electronics',
      phone: '+919999999999',
    });
    posProposals.set(700, { id: 700, leadId: 50, linkedCustomerId: null });
    dataCaptures.set(900, { id: 900, customerId: 1, importedLeadId: 50, status: 'IMPORTED', deletedAt: null });

    const leadSvc = makeLeadService(db);
    const res = await leadSvc.deleteLead(1, 50, superAdmin, {
      confirm: true,
      reason: 'Duplicate test lead',
    });

    expect(res.deletionStatus).toBe('PERMANENTLY_DELETED');
    expect(leads.has(50)).toBe(false);
    expect(posProposals.has(700)).toBe(false);
    expect(dataCaptures.get(900)?.status).toBe('LEAD_DELETED');
    expect(deletionAudits).toHaveLength(1);
    expect(deletionAudits[0]).toMatchObject({
      deletedRecordId: 50,
      recordType: 'LEAD',
      previousName: 'Ravi Electronics',
      deletedById: 1,
      reason: 'Duplicate test lead',
    });
  });

  it('permanently hard-deletes customer with lead, POS proposals, subscriptions, invoices, payments, and app user', async () => {
    const {
      db,
      leads,
      customers,
      users,
      subscriptions,
      schedules,
      installments,
      invoices,
      payments,
      posProposals,
      deletionAudits,
    } = makeStatefulDb();

    leads.set(3875, { id: 3875, customerId: 1, firstName: 'Sangam', lastName: 'Owner', companyName: 'Sangam Shoes' });
    customers.set(177, {
      id: 177,
      name: 'Sangam Owner',
      companyName: 'Sangam Shoes',
      email: 'sangam@example.com',
      leadId: 3875,
    });
    users.set(801, { id: 801, customerId: 177, email: 'sangam@example.com' });
    subscriptions.set(301, { id: 301, customerId: 177 });
    schedules.set(401, { id: 401, customerId: 177 });
    installments.set(501, { id: 501, customerId: 177, subscriptionId: 301, status: 'PENDING' });
    installments.set(502, { id: 502, customerId: 177, subscriptionId: 301, status: 'PAID' });
    invoices.set(601, { id: 601, customerId: 177, contactId: 99, leadId: 3875 });
    payments.set(701, { id: 701, customerId: 177, subscriptionId: 301 });
    posProposals.set(801, { id: 801, leadId: 3875, linkedCustomerId: 177 });

    const custSvc = makeCustomerService(db);
    const res = await custSvc.deleteCustomerPermanently(177, superAdmin, 'Account closure', { confirm: true });

    expect(res.deletionStatus).toBe('PERMANENTLY_DELETED');
    expect(customers.has(177)).toBe(false);
    expect(leads.has(3875)).toBe(false);
    expect(users.has(801)).toBe(false);
    expect(subscriptions.has(301)).toBe(false);
    expect(schedules.has(401)).toBe(false);
    expect(posProposals.has(801)).toBe(false);
    expect(installments.has(501)).toBe(false); // pending installment deleted
    expect(installments.get(502)).toMatchObject({ id: 502, customerId: null, subscriptionId: null }); // paid retained
    expect(invoices.get(601)).toMatchObject({ id: 601, customerId: null, contactId: null, leadId: null }); // invoice retained
    expect(payments.get(701)).toMatchObject({ id: 701, customerId: null, subscriptionId: null }); // payment retained
    expect(deletionAudits).toHaveLength(1);
    expect(deletionAudits[0]).toMatchObject({
      deletedRecordId: 177,
      recordType: 'CUSTOMER',
      previousName: 'Sangam Shoes',
      deletedById: 1,
      reason: 'Account closure',
    });
  });
});
