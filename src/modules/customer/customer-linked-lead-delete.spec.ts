import { Test } from '@nestjs/testing';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { CustomerService } from './customer.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ScheduleService } from '../schedule/schedule.service';
import { QBIdGenerator } from '../auth/qb-id.generator';
import { WorkService } from '../work/work.service';

describe('Admin customer delete: permanent, removes only the explicitly linked lead (Customer.leadId)', () => {
  let service: CustomerService;
  let customers: any[];
  let leads: any[];
  let proposals: any[];
  let invoiceCount = 0;
  let failAudit = false;
  const superAdmin = { id: 1, role: 'SUPER_ADMIN' };
  const admin = { id: 2, role: 'ADMIN' };

  const noop = () => ({ updateMany: jest.fn(async () => ({ count: 0 })), deleteMany: jest.fn(async () => ({ count: 0 })) });

  const buildTx = () => {
    // transaction works on copies and commits only on success, mimicking rollback
    const c = customers.map((x) => ({ ...x }));
    const l = leads.map((x) => ({ ...x }));
    const tx: any = {
      customer: {
        update: jest.fn(async ({ where, data }) => Object.assign(c.find((x) => x.id === where.id), data)),
        delete: jest.fn(async ({ where }) => { c.splice(c.findIndex((x) => x.id === where.id), 1); return {}; }),
      },
      lead: {
        deleteMany: jest.fn(async ({ where }) => {
          const i = l.findIndex((x) => x.id === where.id);
          if (i < 0) return { count: 0 };
          l.splice(i, 1);
          return { count: 1 };
        }),
        updateMany: jest.fn(async ({ where, data }) => {
          const rows = l.filter((x) => x.id === where.id && x.deletedAt == null);
          rows.forEach((r) => Object.assign(r, data));
          return { count: rows.length };
        }),
      },
      posProposal: { count: jest.fn(async ({ where }) => proposals.filter((p) => p.leadId === where.leadId).length) },
      auditLog: { updateMany: jest.fn(async () => ({})), create: jest.fn(async () => { if (failAudit) throw new Error('audit failed'); return {}; }) },
    };
    for (const m of ['userRole', 'userDeviceToken', 'refreshToken', 'session', 'user', 'monthlySchedule', 'workTask', 'work', 'taskReview', 'taskProof', 'taskHistory', 'task', 'visit', 'notification', 'whatsAppConversation', 'customerSubscription']) tx[m] = noop();
    return { tx, commit: () => { customers = c; leads = l; } };
  };

  const prisma: any = {
    customer: { findUnique: jest.fn(async ({ where }) => customers.find((x) => x.id === where.id) || null) },
    lead: { findMany: jest.fn(async ({ where }) => leads.filter((x) => x.id === where.id && x.deletedAt == null)) },
    invoice: { count: jest.fn(async () => invoiceCount) },
    $transaction: jest.fn(async (cb: any) => {
      const { tx, commit } = buildTx();
      const r = await cb(tx);
      commit();
      return r;
    }),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    failAudit = false;
    invoiceCount = 0;
    proposals = [];
    customers = [
      { id: 101, name: 'A', leadId: 7, isDeleted: false, deletedAt: null },
      { id: 102, name: 'A2', leadId: 8, isDeleted: false, deletedAt: null }, // similar email to 101
      { id: 103, name: 'NoLead', leadId: null, isDeleted: false, deletedAt: null },
    ];
    leads = [
      { id: 7, email: 'a@x.com', deletedAt: null },
      { id: 8, email: 'a@x.com', deletedAt: null },
      { id: 9, email: 'a@x.com', deletedAt: null }, // unlinked, same email
    ];
    const module = await Test.createTestingModule({
      providers: [
        CustomerService,
        { provide: PrismaService, useValue: prisma },
        { provide: ScheduleService, useValue: {} },
        { provide: QBIdGenerator, useValue: { generateQBUserId: jest.fn() } },
        { provide: WorkService, useValue: {} },
      ],
    }).compile();
    service = module.get(CustomerService);
  });

  it('Admin permanently deletes the customer and hard-deletes only its linked lead', async () => {
    const res: any = await service.deleteCustomerPermanently(101, admin, 'cleanup');
    expect(res.deletionStatus).toBe('PERMANENTLY_DELETED');
    expect(res.linkedLeadsDeleted).toBe(1);
    expect(customers.find((c) => c.id === 101)).toBeUndefined();
    expect(leads.find((l) => l.id === 7)).toBeUndefined();
    expect(leads.map((l) => l.id)).toEqual([8, 9]); // same-email leads untouched
    expect(customers.find((c) => c.id === 102)).toBeDefined();
  });

  it('Super Admin can delete too; customer with no linked lead touches no lead', async () => {
    const res: any = await service.deleteCustomerPermanently(103, superAdmin, 'cleanup');
    expect(res.linkedLeadsDeleted).toBe(0);
    expect(leads).toHaveLength(3);
  });

  it('customer with invoices is kept as an anonymized tombstone; lead is still removed', async () => {
    invoiceCount = 2;
    const res: any = await service.deleteCustomerPermanently(101, admin, 'cleanup');
    expect(res.preservedFinancialRecords).toBe(true);
    const row = customers.find((c) => c.id === 101);
    expect(row.permanentlyDeletedAt).toBeInstanceOf(Date);
    expect(row.leadId).toBeNull();
    expect(leads.find((l) => l.id === 7)).toBeUndefined();
  });

  it('a lead owning POS proposals is soft-deleted, not hard-deleted', async () => {
    proposals = [{ id: 1, leadId: 7 }];
    const res: any = await service.deleteCustomerPermanently(101, admin, 'cleanup');
    expect(res.linkedLeadsDeleted).toBe(0);
    expect(res.linkedLeadsRetained).toBe(1);
    expect(leads.find((l) => l.id === 7).deletedAt).toBeInstanceOf(Date);
  });

  it('rolls back customer and lead when the transaction fails', async () => {
    failAudit = true;
    await expect(service.deleteCustomerPermanently(101, admin, 'cleanup')).rejects.toThrow('audit failed');
    expect(customers.find((c) => c.id === 101)).toBeDefined();
    expect(leads.find((l) => l.id === 7)).toBeDefined();
  });

  it('rejects tenant admins / non-admins and a missing reason before touching data', async () => {
    for (const u of [{ id: 3, customerId: 101, role: 'TENANT_ADMIN' }, { id: 4, role: 'CUSTOMER' }, undefined]) {
      await expect(service.deleteCustomerPermanently(101, u, 'x')).rejects.toBeInstanceOf(ForbiddenException);
    }
    await expect(service.deleteCustomerPermanently(101, admin, '  ')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(leads).toHaveLength(3);
  });

  it('bulk delete removes each customer with its own linked lead', async () => {
    const res: any = await service.bulkDeleteCustomersPermanently([101, 102, 101], admin, 'cleanup');
    expect(res.deletedCount).toBe(2);
    expect(leads.map((l) => l.id)).toEqual([9]);
    await expect(service.bulkDeleteCustomersPermanently([103], { id: 3, role: 'TENANT_ADMIN' }, 'x')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('deletion impact is available to Admin and counts only the FK-linked lead', async () => {
    expect((await service.getDeletionImpact(101, admin)).linkedLeadCount).toBe(1);
    expect((await service.getDeletionImpact(103, admin)).linkedLeadCount).toBe(0);
    await expect(service.getDeletionImpact(101, { id: 3, role: 'TENANT_ADMIN' })).rejects.toBeInstanceOf(ForbiddenException);
  });
});
