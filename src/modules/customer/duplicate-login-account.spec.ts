import { BadRequestException, ConflictException } from '@nestjs/common';
import { CustomerService } from './customer.service';

describe('CustomerService – Duplicate Login Account Safe Resolution', () => {
  const superAdmin = { id: 1, role: 'SUPER_ADMIN', firstName: 'Super', lastName: 'Admin' };

  function makeService(prisma: any) {
    return new CustomerService(prisma, {} as any, {} as any);
  }

  function makePrisma(overrides: Record<string, any> = {}) {
    const users = new Map<number, any>();
    const customers = new Map<number, any>();
    const roles = new Map<number, any>([[1, { id: 1, customerId: 177, type: 'CUSTOMER_ADMIN' }]]);
    const userRoles: any[] = [];
    const auditLogs: any[] = [];
    let nextUserId = 100;

    const db: any = {
      customer: {
        findFirst: jest.fn(async ({ where }: any) => {
          const c = customers.get(where?.id);
          if (!c) return null;
          return {
            ...c,
            users: Array.from(users.values()).filter((u) => u.customerId === c.id && !u.deletedAt),
          };
        }),
        findUnique: jest.fn(async ({ where }: any) => customers.get(where?.id) ?? null),
      },
      user: {
        findFirst: jest.fn(async ({ where }: any) => {
          for (const u of users.values()) {
            if (u.deletedAt) continue;
            if (where?.email?.equals && String(u.email).toLowerCase() === String(where.email.equals).toLowerCase()) {
              return u;
            }
            if (where?.email && typeof where.email === 'string' && String(u.email).toLowerCase() === where.email.toLowerCase()) {
              return u;
            }
            if (where?.phone && u.phone === where.phone) {
              return u;
            }
          }
          return null;
        }),
        findMany: jest.fn(async ({ where }: any) =>
          Array.from(users.values()).filter((u) => {
            if (u.deletedAt) return false;
            if (where?.NOT?.customerId !== undefined && u.customerId === where.NOT.customerId) return false;
            if (where?.email?.equals) return String(u.email).toLowerCase() === String(where.email.equals).toLowerCase();
            if (where?.phone) return u.phone === where.phone;
            return false;
          }),
        ),
        findUnique: jest.fn(async ({ where }: any) => users.get(where?.id) ?? null),
        create: jest.fn(async ({ data }: any) => {
          const id = ++nextUserId;
          const row = { id, ...data, deletedAt: null };
          users.set(id, row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const cur = users.get(where.id);
          const next = { ...cur, ...data };
          users.set(where.id, next);
          return next;
        }),
      },
      role: {
        findFirst: jest.fn(async ({ where }: any) => {
          for (const r of roles.values()) {
            if (r.customerId === where?.customerId && r.type === where?.type) return r;
          }
          return null;
        }),
        create: jest.fn(async ({ data }: any) => {
          const id = roles.size + 1;
          const row = { id, ...data };
          roles.set(id, row);
          return row;
        }),
      },
      userRole: {
        findFirst: jest.fn(async ({ where }: any) =>
          userRoles.find((ur) => ur.userId === where.userId && ur.roleId === where.roleId) ?? null,
        ),
        create: jest.fn(async ({ data }: any) => {
          userRoles.push(data);
          return data;
        }),
      },
      refreshToken: { updateMany: jest.fn(async () => ({ count: 0 })) },
      session: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      auditLog: {
        create: jest.fn(async ({ data }: any) => {
          auditLogs.push(data);
          return data;
        }),
      },
      $transaction: async (fn: any) => fn(db),
      ...overrides,
    };

    return { db, users, customers, auditLogs };
  }

  it('creates a new login account for a new customer without conflicts', async () => {
    process.env.CUSTOMER_DEFAULT_TEMP_PASSWORD = 'TempPass123!';
    const { db, customers, users } = makePrisma();
    customers.set(177, { id: 177, name: 'Acme Corp', email: 'acme@example.com', phone: '+919876543210', isActive: true });

    const svc = makeService(db);
    const res = await svc.initializeCustomerTempPassword(177, superAdmin);

    expect(res.success).toBe(true);
    expect(res.accountCreated).toBe(true);
    expect(users.size).toBe(1);
  });

  it('reuses existing login account when email belongs to same verified customer (matching phone) and preserves password', async () => {
    process.env.CUSTOMER_DEFAULT_TEMP_PASSWORD = 'TempPass123!';
    const { db, customers, users } = makePrisma();
    customers.set(120, { id: 120, name: 'Acme Old', email: 'owner@acme.com', phone: '+919876543210', isActive: true });
    customers.set(177, { id: 177, name: 'Acme New', email: 'owner@acme.com', phone: '9876543210', isActive: true });
    users.set(55, {
      id: 55,
      customerId: 120,
      email: 'owner@acme.com',
      phone: '+919876543210',
      passwordHash: '$2b$10$existingVerifiedHash',
      isVerified: true,
      isActive: true,
      deletedAt: null,
    });

    const svc = makeService(db);
    const res = await svc.initializeCustomerTempPassword(177, superAdmin);

    expect(res.success).toBe(true);
    expect(res.accountCreated).toBe(false);
    expect(res.reusedExisting).toBe(true);
    expect(res.userId).toBe(55);
    expect(users.get(55)?.customerId).toBe(177);
    expect(users.get(55)?.passwordHash).toBe('$2b$10$existingVerifiedHash');
    expect(users.size).toBe(1);
  });

  it('returns structured DUPLICATE_LOGIN_IDENTIFIER_CONFLICT when another active customer owns the email with different phone', async () => {
    process.env.CUSTOMER_DEFAULT_TEMP_PASSWORD = 'TempPass123!';
    const { db, customers, users } = makePrisma();
    customers.set(111, { id: 111, name: 'Other Biz', email: 'shared@acme.com', phone: '+919111111111', isActive: true });
    customers.set(177, { id: 177, name: 'Target Biz', email: 'shared@acme.com', phone: '+919222222222', isActive: true });
    users.set(99, {
      id: 99,
      customerId: 111,
      email: 'shared@acme.com',
      phone: '+919111111111',
      passwordHash: '$2b$10$hash',
      isVerified: true,
      deletedAt: null,
    });

    const svc = makeService(db);
    await expect(svc.initializeCustomerTempPassword(177, superAdmin)).rejects.toThrow(ConflictException);

    const inspection = await svc.inspectCustomerLoginConflict(177, superAdmin);
    expect(inspection.conflictCount).toBe(1);
    expect(inspection.conflicts[0]).toMatchObject({
      identifierType: 'EMAIL',
      conflictingUserId: 99,
      conflictingCustomerId: 111,
    });
  });

  it('handles concurrent P2002 race gracefully by reusing the concurrently created account for same customer', async () => {
    process.env.CUSTOMER_DEFAULT_TEMP_PASSWORD = 'TempPass123!';
    const { db, customers, users } = makePrisma();
    customers.set(177, { id: 177, name: 'Race Biz', email: 'race@acme.com', phone: '+919333333333', isActive: true });

    let firstLookup = true;
    db.user.findFirst = jest.fn(async () => {
      if (firstLookup) {
        firstLookup = false;
        return null;
      }
      return users.get(888);
    });
    db.user.create = jest.fn(async () => {
      users.set(888, { id: 888, customerId: 177, email: 'race@acme.com', deletedAt: null });
      const err: any = new Error('Unique constraint failed');
      err.code = 'P2002';
      throw err;
    });

    const svc = makeService(db);
    const res = await svc.initializeCustomerTempPassword(177, superAdmin);
    expect(res.success).toBe(true);
    expect(res.userId).toBe(888);
    expect(res.reusedExisting).toBe(true);
  });

  it('allows Admin verified conflict resolution with confirm: true and reason, preserving password and logging audit', async () => {
    const { db, customers, users, auditLogs } = makePrisma();
    customers.set(177, { id: 177, name: 'Target Biz', email: 'shared@acme.com', isActive: true });
    users.set(99, {
      id: 99,
      customerId: 111,
      email: 'shared@acme.com',
      passwordHash: '$2b$10$preserved',
      deletedAt: null,
    });

    const svc = makeService(db);
    await expect(
      svc.resolveCustomerLoginConflict(177, superAdmin, { targetUserId: 99, confirm: false, reason: 'verified' }),
    ).rejects.toThrow(BadRequestException);

    const res = await svc.resolveCustomerLoginConflict(177, superAdmin, {
      targetUserId: 99,
      confirm: true,
      reason: 'Customer verified ownership via phone support',
    });

    expect(res.success).toBe(true);
    expect(res.previousCustomerId).toBe(111);
    expect(users.get(99)?.customerId).toBe(177);
    expect(users.get(99)?.passwordHash).toBe('$2b$10$preserved');
    expect(auditLogs.some((a) => a.action === 'CUSTOMER_LOGIN_CONFLICT_RESOLVED')).toBe(true);
  });
});
