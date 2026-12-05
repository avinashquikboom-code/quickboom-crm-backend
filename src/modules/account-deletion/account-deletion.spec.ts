import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { AccountDeletionService } from './account-deletion.service';
import { AccountDeletionWorker } from './account-deletion.worker';
import { TaskStatus, WorkStatus } from '@prisma/client';
import { FINISHED_TASK_STATUSES, FINISHED_WORK_STATUSES } from './account-deletion.service';

describe('status filters match the real Prisma enums (regression: prod 500 on TaskStatus APPROVED)', () => {
  it('only uses valid enum members', () => {
    FINISHED_TASK_STATUSES.forEach((s) => expect(Object.values(TaskStatus)).toContain(s));
    FINISHED_WORK_STATUSES.forEach((s) => expect(Object.values(WorkStatus)).toContain(s));
  });
});

const owner = { id: 10, customerId: 5, role: 'CUSTOMER_ADMIN', roles: ['CUSTOMER_ADMIN'], email: 'o@x.com', employee: null };
const employee = { ...owner, id: 11, roles: ['EMPLOYEE'], role: 'EMPLOYEE', employee: { id: 1 } };
const superAdmin = { id: 1, role: 'SUPER_ADMIN', roles: ['SUPER_ADMIN'], firstName: 'Root' };
const staff = { id: 2, role: 'COMPANY_ADMIN', roles: ['COMPANY_ADMIN'] };

function makePrisma(overrides: any = {}) {
  const requests: any[] = [];
  let seq = 1;
  const match = (r: any, where: any) =>
    Object.entries(where || {}).every(([k, v]: any) => {
      if (k === 'OR') return v.some((w: any) => match(r, w));
      if (v && typeof v === 'object' && 'in' in v) return v.in.includes(r[k]);
      if (v && typeof v === 'object' && 'lt' in v) return r[k] && r[k] < v.lt;
      return r[k] === v;
    });
  const prisma: any = {
    customer: { findUnique: jest.fn(async () => ({ id: 5, name: 'Acme', email: 'a@acme.com', phone: '1', isDeleted: false })) },
    customerDeletionRequest: {
      findFirst: jest.fn(async ({ where }: any = {}) => requests.filter((r) => match(r, where)).slice(-1)[0] || null),
      findUnique: jest.fn(async ({ where }: any) => requests.find((r) => r.id === where.id) || null),
      create: jest.fn(async ({ data }: any) => {
        if (requests.some((r) => r.customerId === data.customerId && ['PENDING', 'APPROVED', 'PROCESSING', 'FAILED'].includes(r.status))) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const row = { id: seq++, createdAt: new Date(), attemptCount: 0, ...data };
        requests.push(row);
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        requests.forEach((r) => {
          if (match(r, where)) {
            Object.assign(r, data, data.attemptCount?.increment ? { attemptCount: r.attemptCount + 1 } : {});
            count++;
          }
        });
        return { count };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const r = requests.find((x) => x.id === where.id);
        Object.assign(r, data);
        return r;
      }),
    },
    auditLog: { create: jest.fn(async () => ({})) },
    customerSubscription: { count: jest.fn(async () => 2) },
    work: { count: jest.fn(async () => 3) },
    task: { count: jest.fn(async () => 1) },
    monthlySchedule: { count: jest.fn(async () => 0) },
    visit: { count: jest.fn(async () => 0) },
    employee: { count: jest.fn(async () => 4) },
    paymentHistory: { count: jest.fn(async () => 7) },
    invoice: { count: jest.fn(async () => 7) },
    user: { updateMany: jest.fn(async () => ({ count: 1 })), count: jest.fn(async () => 0) },
    refreshToken: { updateMany: jest.fn(async () => ({ count: 1 })) },
    userDeviceToken: { deleteMany: jest.fn(async () => ({ count: 1 })) },
    ...overrides,
  };
  return { prisma, requests };
}

describe('AccountDeletionService (customer side)', () => {
  it('rejects employees and platform admins (ownership derived from JWT)', async () => {
    const { prisma } = makePrisma();
    const svc = new AccountDeletionService(prisma);
    await expect(svc.createRequest(employee, { confirmed: true })).rejects.toThrow(ForbiddenException);
    await expect(svc.createRequest(superAdmin, { confirmed: true })).rejects.toThrow(ForbiddenException);
  });

  it('requires the confirmation flag', async () => {
    const { prisma } = makePrisma();
    await expect(new AccountDeletionService(prisma).createRequest(owner, { confirmed: false })).rejects.toThrow(BadRequestException);
  });

  it('creates a PENDING request for the JWT customer and blocks duplicates', async () => {
    const { prisma, requests } = makePrisma();
    const svc = new AccountDeletionService(prisma);
    const res: any = await svc.createRequest(owner, { confirmed: true, reason: 'bye' });
    expect(res.request.status).toBe('PENDING');
    expect(requests[0].customerId).toBe(5);
    await expect(svc.createRequest(owner, { confirmed: true })).rejects.toThrow(ConflictException);
  });

  it('cancels only a pending request', async () => {
    const { prisma, requests } = makePrisma();
    const svc = new AccountDeletionService(prisma);
    await svc.createRequest(owner, { confirmed: true });
    const res: any = await svc.cancelOwnRequest(owner);
    expect(res.request.status).toBe('CANCELLED');
    await expect(svc.cancelOwnRequest(owner)).rejects.toThrow(BadRequestException);
    requests[0].status = 'APPROVED';
    await expect(svc.cancelOwnRequest(owner)).rejects.toThrow(BadRequestException);
  });
});

describe('AccountDeletionService (admin side)', () => {
  it('only Super Admin may approve/reject/list', async () => {
    const { prisma } = makePrisma();
    const svc = new AccountDeletionService(prisma);
    await expect(svc.approve(staff, 1, { confirm: true })).rejects.toThrow(ForbiddenException);
    await expect(svc.reject(owner, 1, { reason: 'no' })).rejects.toThrow(ForbiddenException);
    await expect(svc.list(staff, {})).rejects.toThrow(ForbiddenException);
  });

  it('approve requires confirm=true, is atomic and cannot be repeated', async () => {
    const { prisma, requests } = makePrisma();
    const svc = new AccountDeletionService(prisma);
    await svc.createRequest(owner, { confirmed: true });
    await expect(svc.approve(superAdmin, 1, { confirm: false })).rejects.toThrow(BadRequestException);
    await svc.approve(superAdmin, 1, { confirm: true });
    expect(requests[0]).toMatchObject({ status: 'APPROVED', reviewedBy: 1 });
    expect(requests[0].approvedAt).toBeInstanceOf(Date);
    await expect(svc.approve(superAdmin, 1, { confirm: true })).rejects.toThrow(ConflictException);
  });

  it('cannot approve a cancelled request or reject an approved one', async () => {
    const { prisma } = makePrisma();
    const svc = new AccountDeletionService(prisma);
    await svc.createRequest(owner, { confirmed: true });
    await svc.cancelOwnRequest(owner);
    await expect(svc.approve(superAdmin, 1, { confirm: true })).rejects.toThrow(ConflictException);
    await expect(svc.reject(superAdmin, 1, { reason: 'later' })).rejects.toThrow(ConflictException);
  });

  it('reject stores the reason and leaves the account untouched', async () => {
    const { prisma, requests } = makePrisma();
    const svc = new AccountDeletionService(prisma);
    await svc.createRequest(owner, { confirmed: true });
    await svc.reject(superAdmin, 1, { reason: 'Open invoice' });
    expect(requests[0]).toMatchObject({ status: 'REJECTED', rejectionReason: 'Open invoice' });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    // a rejected request is terminal, so the customer may file a new one
    await expect(svc.createRequest(owner, { confirmed: true })).resolves.toBeDefined();
  });
});

describe('AccountDeletionWorker', () => {
  const build = (customersMock: any, prismaOverrides: any = {}) => {
    const { prisma, requests } = makePrisma(prismaOverrides);
    // a clean post-deletion database: nothing left for VERIFY to find
    ['work', 'task', 'customerSubscription'].forEach((m) => (prisma[m].count = jest.fn(async () => 0)));
    const svc = new AccountDeletionService(prisma);
    const worker = new AccountDeletionWorker(prisma, customersMock, svc);
    return { prisma, requests, svc, worker };
  };
  const approved = async (svc: AccountDeletionService, requests: any[]) => {
    await svc.createRequest(owner, { confirmed: true });
    await svc.approve(superAdmin, 1, { confirm: true });
    expect(requests[0].status).toBe('APPROVED');
  };

  it('runs every stage in order via the existing customer service and marks COMPLETED only after VERIFY', async () => {
    const calls: string[] = [];
    const customersMock = {
      remove: jest.fn(async (): Promise<any> => undefined),
      permanentDeleteCustomer: jest.fn(async (): Promise<any> => undefined),
    };
    const { prisma, requests, svc, worker } = build(customersMock);
    await approved(svc, requests);
    // after permanent delete the customer is tombstoned
    let deleted = false;
    prisma.customer.findUnique = jest.fn(async () => ({ id: 5, isDeleted: deleted, deletedAt: null, permanentlyDeletedAt: deleted ? new Date() : null }));
    customersMock.remove.mockImplementation(async () => { calls.push('remove'); deleted = false; });
    customersMock.permanentDeleteCustomer.mockImplementation(async () => { calls.push('permanent'); deleted = true; });
    await worker.drain();
    expect(calls).toEqual(['remove', 'permanent']);
    expect(requests[0].status).toBe('COMPLETED');
    expect(requests[0].completedStages).toEqual(['REVOKE_ACCESS', 'PERMANENT_DELETE', 'VERIFY']);
    expect(requests[0].customerSnapshot.scrubbed).toBe(true);
    expect(requests[0].customerSnapshot.email).toBeUndefined();
  });

  it('marks FAILED (never COMPLETED) when a stage fails, locks the login, and a retry resumes without repeating finished stages', async () => {
    const customersMock = {
      remove: jest.fn(async (): Promise<any> => undefined),
      permanentDeleteCustomer: jest.fn(async (): Promise<any> => undefined).mockRejectedValueOnce(new Error('db down')),
    };
    const { prisma, requests, svc, worker } = build(customersMock);
    await approved(svc, requests);
    let deleted = false;
    prisma.customer.findUnique = jest.fn(async () => ({ id: 5, isDeleted: true, deletedAt: new Date(), permanentlyDeletedAt: deleted ? new Date() : null }));
    await worker.drain();
    expect(requests[0].status).toBe('FAILED');
    expect(requests[0].failureReason).toContain('PERMANENT_DELETE');
    expect(requests[0].completedStages).toEqual(['REVOKE_ACCESS']);
    expect(prisma.user.updateMany).toHaveBeenCalledWith({ where: { customerId: 5 }, data: { isActive: false } });

    customersMock.permanentDeleteCustomer.mockImplementation(async () => { deleted = true; });
    await svc.retry(superAdmin, 1);
    await worker.drain();
    expect(requests[0].status).toBe('COMPLETED');
    expect(customersMock.remove).not.toHaveBeenCalled(); // already soft-deleted: not repeated
    expect(customersMock.permanentDeleteCustomer).toHaveBeenCalledTimes(2);
  });

  it('fails VERIFY (not COMPLETED) if residue remains', async () => {
    const customersMock = { remove: jest.fn(), permanentDeleteCustomer: jest.fn() };
    const { prisma, requests, svc, worker } = build(customersMock, { user: { updateMany: jest.fn(async () => ({})), count: jest.fn(async () => 2) } });
    await approved(svc, requests);
    prisma.customer.findUnique = jest.fn(async () => ({ id: 5, isDeleted: true, deletedAt: new Date(), permanentlyDeletedAt: new Date() }));
    await worker.drain();
    expect(requests[0].status).toBe('FAILED');
    expect(requests[0].failureReason).toContain('2 user account(s) remain');
  });

  it('never executes a PENDING / REJECTED request', async () => {
    const customersMock = { remove: jest.fn(), permanentDeleteCustomer: jest.fn() };
    const { requests, svc, worker } = build(customersMock);
    await svc.createRequest(owner, { confirmed: true });
    await worker.drain();
    expect(requests[0].status).toBe('PENDING');
    expect(customersMock.remove).not.toHaveBeenCalled();
  });
});
