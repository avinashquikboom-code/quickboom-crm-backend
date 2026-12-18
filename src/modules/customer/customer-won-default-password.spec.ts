import { ConflictException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { LeadService } from '../lead/lead.service';
import { CustomerService } from './customer.service';
import { SelfProfileService } from '../auth/self-profile.service';

describe('Lead Won Default Temporary Password Provisioning', () => {
  const origTemp = process.env.CUSTOMER_DEFAULT_TEMP_PASSWORD;
  const origLegacy = process.env.CUSTOMER_DEFAULT_PASSWORD;

  beforeEach(() => {
    process.env.CUSTOMER_DEFAULT_TEMP_PASSWORD = 'QbTemp#2026';
    delete process.env.CUSTOMER_DEFAULT_PASSWORD;
  });

  afterEach(() => {
    if (origTemp === undefined) delete process.env.CUSTOMER_DEFAULT_TEMP_PASSWORD;
    else process.env.CUSTOMER_DEFAULT_TEMP_PASSWORD = origTemp;
    if (origLegacy === undefined) delete process.env.CUSTOMER_DEFAULT_PASSWORD;
    else process.env.CUSTOMER_DEFAULT_PASSWORD = origLegacy;
  });

  it('provisions email Won lead with hashed temp password, isVerified=true, mustChangePassword=false (no forced change), and no secret leak', async () => {
    let createdUser: any = null;
    const mockPrisma: any = {
      customer: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }) => ({ id: 201, ...data })),
      },
      user: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }) => {
          createdUser = { id: 301, ...data };
          return createdUser;
        }),
      },
      role: {
        findFirst: jest.fn().mockResolvedValue({ id: 9, type: 'CUSTOMER_ADMIN' }),
      },
      userRole: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      lead: { update: jest.fn().mockResolvedValue({ id: 11, status: 'WON' }) },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    };

    const service = new LeadService({} as any, mockPrisma, {} as any);
    const result: any = await service.handleLeadWonCustomerConversion(
      1,
      {
        id: 11,
        companyName: 'Alpha Tech',
        email: 'alpha@tech.test',
        phone: '+91 9811122233',
        status: 'WON',
      },
      2,
      'NEW',
      'WON',
    );

    expect(result.success).toBe(true);
    expect(result.loginStatus).toBe('TEMP_PASSWORD_READY');
    expect(createdUser.isActive).toBe(true);
    expect(createdUser.isVerified).toBe(true);
    expect(createdUser.mustChangePassword).toBe(false);
    expect(bcrypt.compareSync('QbTemp#2026', createdUser.passwordHash)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('QbTemp#2026');
  });

  it('provisions mobile-only Won lead so customer can log in with mobile + temp password', async () => {
    let createdUser: any = null;
    const mockPrisma: any = {
      customer: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }) => ({ id: 202, ...data })),
      },
      user: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }) => {
          createdUser = { id: 302, ...data };
          return createdUser;
        }),
      },
      role: {
        findFirst: jest.fn().mockResolvedValue({ id: 9, type: 'CUSTOMER_ADMIN' }),
      },
      userRole: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      lead: { update: jest.fn().mockResolvedValue({ id: 12, status: 'WON' }) },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    };

    const service = new LeadService({} as any, mockPrisma, {} as any);
    const result: any = await service.handleLeadWonCustomerConversion(
      1,
      {
        id: 12,
        name: 'Mobile Only Lead',
        email: null,
        phone: '9876501234',
        status: 'WON',
      },
      2,
      'NEW',
      'WON',
    );

    expect(result.success).toBe(true);
    expect(result.loginStatus).toBe('TEMP_PASSWORD_READY');
    expect(createdUser.phone).toBe('+919876501234');
    expect(createdUser.email).toBe('mobile-919876501234@customer.quikboom.local');
    expect(createdUser.mustChangePassword).toBe(false);
    expect(bcrypt.compareSync('QbTemp#2026', createdUser.passwordHash)).toBe(true);
  });

  it('does not overwrite an existing verified customer password on duplicate Won conversion', async () => {
    const existingHash = bcrypt.hashSync('ExistingStrong#99', 10);
    const existingUser = {
      id: 401,
      customerId: 203,
      email: 'existing@corp.test',
      phone: '9998887776',
      passwordHash: existingHash,
      isActive: true,
      isVerified: true,
      mustChangePassword: false,
      userRoles: [{ roleId: 9, role: { id: 9, type: 'CUSTOMER_ADMIN' } }],
    };

    const mockPrisma: any = {
      customer: {
        findFirst: jest.fn().mockResolvedValue({ id: 203, name: 'Existing Corp', deletedAt: null }),
        update: jest.fn().mockResolvedValue({ id: 203 }),
      },
      user: {
        findFirst: jest.fn().mockResolvedValue(existingUser),
        update: jest.fn(),
        create: jest.fn(),
      },
      employee: { findFirst: jest.fn().mockResolvedValue(null) },
      role: { findFirst: jest.fn().mockResolvedValue({ id: 9, type: 'CUSTOMER_ADMIN' }) },
      lead: { update: jest.fn().mockResolvedValue({ id: 13, status: 'WON' }) },
    };

    const service = new LeadService({} as any, mockPrisma, {} as any);
    const result: any = await service.handleLeadWonCustomerConversion(
      1,
      { id: 13, companyName: 'Existing Corp', email: 'existing@corp.test', status: 'WON' },
      2,
      'NEW',
      'WON',
    );

    expect(result.userExisted).toBe(true);
    expect(result.userCreated).toBe(false);
    expect(mockPrisma.user.create).not.toHaveBeenCalled();
    expect(existingUser.passwordHash).toBe(existingHash);
  });

  it('allows Admin to initialize temp password when customer has no active password, but blocks overwriting verified passwords', async () => {
    const state = {
      customer: {
        id: 500,
        name: 'NoPwd Customer',
        companyName: 'NoPwd Co',
        email: 'nopwd@co.test',
        phone: '9123456789',
        isActive: true,
      },
      user: {
        id: 600,
        customerId: 500,
        email: 'nopwd@co.test',
        passwordHash: '',
        isActive: true,
        isVerified: false,
        mustChangePassword: false,
        userRoles: [{ role: { id: 1, type: 'CUSTOMER_ADMIN' } }],
      },
    };

    const mockPrisma: any = {
      customer: {
        findFirst: jest.fn().mockResolvedValue({ ...state.customer, users: [state.user] }),
      },
      user: {
        findUnique: jest.fn(async () => ({ ...state.user })),
        update: jest.fn(async ({ data }) => {
          Object.assign(state.user, data);
          return state.user;
        }),
      },
      refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      session: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $transaction: jest.fn(async (cb) => cb(mockPrisma)),
    };

    const customerSvc = new CustomerService(
      mockPrisma,
      {} as any,
      { create: jest.fn().mockResolvedValue({}) } as any,
    );

    const initRes = await customerSvc.initializeCustomerTempPassword(500, {
      id: 1,
      role: 'SUPER_ADMIN',
    });

    expect(initRes.success).toBe(true);
    expect(initRes.mustChangePassword).toBe(false);
    expect(state.user.isVerified).toBe(true);
    expect(bcrypt.compareSync('QbTemp#2026', state.user.passwordHash)).toBe(true);

    // Calling again once verified with password must be rejected
    await expect(
      customerSvc.initializeCustomerTempPassword(500, { id: 1, role: 'SUPER_ADMIN' }),
    ).rejects.toThrow(ConflictException);
  });

  it('clears mustChangePassword after first-login password change', async () => {
    const initialHash = bcrypt.hashSync('QbTemp#2026', 10);
    const userState = {
      id: 700,
      passwordHash: initialHash,
      mustChangePassword: true,
    };

    const mockPrisma: any = {
      user: {
        findUnique: jest.fn(async () => ({ ...userState })),
        updateMany: jest.fn(async ({ data }) => {
          Object.assign(userState, data);
          return { count: 1 };
        }),
      },
      refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      session: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $transaction: jest.fn(async (cb) => cb(mockPrisma)),
    };

    const selfProfile = new SelfProfileService(mockPrisma, {} as any);
    const res = await selfProfile.password(700, {
      currentPassword: 'QbTemp#2026',
      newPassword: 'CustomerNew#2026',
    });

    expect(res).toEqual({ success: true, mustChangePassword: false });
    expect(userState.mustChangePassword).toBe(false);
    expect(bcrypt.compareSync('CustomerNew#2026', userState.passwordHash)).toBe(true);
  });
});
