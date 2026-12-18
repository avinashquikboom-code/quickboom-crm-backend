import { CustomerLoginProvisioningService } from './customer-login-provisioning.service';

describe('CustomerLoginProvisioningService – Duplicate Email & WON Linking', () => {
  const makePrisma = (opts: {
    existingUser?: any;
    existingCustomer?: any;
  }) => {
    const prisma: any = {
      role: {
        findFirst: jest.fn(async () => ({ id: 2, name: 'Customer', type: 'CUSTOMER' })),
      },
      user: {
        findFirst: jest.fn(async () => opts.existingUser ?? null),
        findMany: jest.fn(async () => []),
        create: jest.fn(async ({ data }: any) => ({ id: 500, ...data })),
        update: jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
      },
      employee: {
        findFirst: jest.fn(async () => null),
      },
      customer: {
        findUnique: jest.fn(async () => opts.existingCustomer ?? null),
        update: jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
      },
      userRole: {
        findFirst: jest.fn(async () => ({ id: 1 })),
        create: jest.fn(async () => ({ id: 1 })),
      },
      auditLog: {
        create: jest.fn(async () => ({ id: 1 })),
      },
    };
    return prisma;
  };

  it('safely links and reuses canonical customer when duplicate email matches same phone', async () => {
    const prisma = makePrisma({
      existingUser: {
        id: 88,
        customerId: 120,
        email: 'owner@acme.com',
        phone: '+919876543210',
        passwordHash: 'existing-hash',
        isActive: true,
        isVerified: true,
        userRoles: [],
      },
      existingCustomer: {
        id: 120,
        phone: '9876543210',
        email: 'owner@acme.com',
        leadId: null,
        deletedAt: null,
        isDeleted: false,
      },
    });

    const svc = new CustomerLoginProvisioningService(prisma);
    const res = await svc.provision({
      customerId: 177,
      leadId: 4001,
      loginEmail: 'owner@acme.com',
      phone: '+91 9876543210',
      source: 'LEAD_WON',
    });

    expect(res.status).toBe('PROVISIONED');
    expect(res.canonicalCustomerId).toBe(120);
    expect(res.userId).toBe(88);
    expect(res.passwordInitialized).toBe(false);
    expect(prisma.customer.update).toHaveBeenCalledWith({
      where: { id: 120 },
      data: { leadId: 4001 },
    });
  });

  it('rejects with DUPLICATE_EMAIL_OWNERSHIP_MISMATCH and conflict details when phone differs', async () => {
    const prisma = makePrisma({
      existingUser: {
        id: 99,
        customerId: 111,
        email: 'shared@acme.com',
        phone: '9999999999',
        passwordHash: 'existing-hash',
        isActive: true,
        isVerified: true,
        userRoles: [],
      },
      existingCustomer: {
        id: 111,
        phone: '9999999999',
        email: 'shared@acme.com',
        leadId: 2000,
        deletedAt: null,
        isDeleted: false,
      },
    });

    const svc = new CustomerLoginProvisioningService(prisma);
    const res = await svc.provision({
      customerId: 177,
      leadId: 4002,
      loginEmail: 'shared@acme.com',
      phone: '8888888888',
      source: 'LEAD_WON',
    });

    expect(res.status).toBe('FAILED');
    expect(res.errorCode).toBe('DUPLICATE_EMAIL_OWNERSHIP_MISMATCH');
    expect(res.duplicateConflict).toMatchObject({
      leadId: 4002,
      newCustomerId: 177,
      existingCustomerId: 111,
      existingUserId: 99,
    });
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('reattaches user cleanly when existing customer was soft-deleted', async () => {
    const prisma = makePrisma({
      existingUser: {
        id: 77,
        customerId: 105,
        email: 'rejoin@acme.com',
        phone: '7777777777',
        passwordHash: 'existing-hash',
        isActive: true,
        isVerified: true,
        userRoles: [],
      },
      existingCustomer: {
        id: 105,
        phone: '7777777777',
        email: 'rejoin@acme.com',
        leadId: 1001,
        deletedAt: new Date(),
        isDeleted: true,
      },
    });

    const svc = new CustomerLoginProvisioningService(prisma);
    const res = await svc.provision({
      customerId: 177,
      leadId: 4003,
      loginEmail: 'rejoin@acme.com',
      phone: '7777777777',
      source: 'LEAD_WON',
    });

    expect(res.status).toBe('PROVISIONED');
    expect(res.canonicalCustomerId).toBe(177);
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 77 },
      data: { customerId: 177, isActive: true, isVerified: true },
    });
  });
});
