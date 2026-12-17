import { Test, TestingModule } from '@nestjs/testing';
import { AuthService } from './auth.service';
import { MobileAuthController } from './mobile-auth.controller';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { QBIdGenerator } from './qb-id.generator';
import { Msg91Service } from '../msg91/msg91.service';
import { RoleType, SubscriptionStatus } from '@prisma/client';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';

describe('Customer Mobile Login Role Validation', () => {
  let authService: AuthService;
  let mobileAuthController: MobileAuthController;
  let prisma: any;
  let jwtService: any;

  const mockHashedPassword = bcrypt.hashSync('validPassword123', 10);

  beforeEach(async () => {
    prisma = {
      user: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      role: {
        create: jest.fn(),
        findMany: jest.fn(),
      },
      userRole: {
        create: jest.fn(),
      },
      customer: {
        create: jest.fn(),
        findFirst: jest.fn(),
      },
      employee: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
      },
      refreshToken: {
        create: jest.fn().mockResolvedValue({ id: 1, token: 'mock-refresh-token' }),
      },
    };

    jwtService = {
      sign: jest.fn().mockReturnValue('mock-jwt-token'),
      verify: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [MobileAuthController],
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: jwtService },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'JWT_SECRET') return 'test_jwt_secret';
              if (key === 'JWT_ACCESS_EXPIRES_IN') return '7d';
              if (key === 'JWT_REFRESH_SECRET') return 'test_refresh_secret';
              if (key === 'JWT_REFRESH_EXPIRES_IN') return '30d';
              return null;
            }),
          },
        },
        QBIdGenerator,
        {
          provide: Msg91Service,
          useValue: {
            sendOtp: jest.fn(),
            verifyOtp: jest.fn(),
          },
        },
      ],
    }).compile();

    authService = module.get<AuthService>(AuthService);
    mobileAuthController = module.get<MobileAuthController>(MobileAuthController);
  });

  it('1. Allows CUSTOMER_ADMIN (test@gmail.com, User 10, Customer 11, Role 7) to login via customer mobile endpoint', async () => {
    const mockUser = {
      id: 10,
      customerId: 11,
      email: 'test@gmail.com',
      phone: null,
      firstName: 'Customer',
      lastName: 'Administrator',
      passwordHash: mockHashedPassword,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      customer: {
        id: 11,
        name: 'Test Customer Workspace',
        isActive: true,
        deletedAt: null,
        source: 'APP_REGISTRATION',
      },
      userRoles: [
        {
          roleId: 7,
          role: {
            id: 7,
            customerId: 11,
            name: 'Customer Administrator',
            type: RoleType.CUSTOMER_ADMIN,
            description: 'Full administrative access to customer workspace',
          },
        },
      ],
    };

    prisma.user.findFirst.mockResolvedValue(mockUser);

    const response = await mobileAuthController.loginCustomer({
      email: 'test@gmail.com',
      password: 'validPassword123',
    });

    expect(response.success).toBe(true);
    expect(response.user.id).toBe(10);
    expect(response.user.customerId).toBe(11);
    expect(response.user.roleId).toBe(7);
    expect(response.user.role).toBe('CUSTOMER_ADMIN');
    expect(response.user.roleType).toBe(RoleType.CUSTOMER_ADMIN);
    expect(response.tokens).toBeDefined();

    // Verify JWT payload generated with userId, customerId, roleId
    expect(jwtService.sign).toHaveBeenCalledWith(
      expect.objectContaining({
        sub: 10,
        userId: 10,
        customerId: 11,
        roleId: 7,
        role: 'CUSTOMER_ADMIN',
        roleType: RoleType.CUSTOMER_ADMIN,
      }),
      expect.any(Object),
    );
  });

  it('Accepts a registered mobile number as the customer login identifier', async () => {
    const mockUser = {
      id: 12,
      customerId: 13,
      email: 'mobile-customer@example.org',
      phone: '+919876543210',
      firstName: 'Mobile',
      lastName: 'Customer',
      passwordHash: mockHashedPassword,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      customer: { id: 13, name: 'Mobile Customer', isActive: true, deletedAt: null },
      userRoles: [{ role: { id: 8, type: RoleType.CUSTOMER_ADMIN, name: 'Customer Administrator' } }],
    };
    prisma.user.findFirst.mockResolvedValue(mockUser);
    prisma.customerSubscription = { findMany: jest.fn().mockResolvedValue([]) };

    const result = await mobileAuthController.loginCustomer({
      email: '+919876543210',
      password: 'validPassword123',
    });

    expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: expect.arrayContaining([
          { phone: { equals: '+919876543210', mode: 'insensitive' } },
        ]),
      }),
    }));
    expect(result.success).toBe(true);
    expect(result.data.user.email).toBe('mobile-customer@example.org');
  });

  it('2. Allows normal CUSTOMER role user to login via customer mobile endpoint', async () => {
    const mockUser = {
      id: 20,
      customerId: 11,
      email: 'member@test.com',
      firstName: 'Member',
      lastName: 'User',
      passwordHash: mockHashedPassword,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      customer: {
        id: 11,
        name: 'Test Customer Workspace',
        isActive: true,
        leadId: 651,
        source: 'LEAD_CONVERSION',
      },
      userRoles: [
        {
          roleId: 15,
          role: {
            id: 15,
            customerId: 11,
            name: 'Customer User',
            type: RoleType.CUSTOM,
          },
        },
      ],
    };

    prisma.user.findFirst.mockResolvedValue(mockUser);

    const response = await mobileAuthController.loginCustomer({
      email: 'member@test.com',
      password: 'validPassword123',
    });

    expect(response.success).toBe(true);
    expect(response.user.id).toBe(20);
    expect(response.user.customerId).toBe(11);
    expect(response.user.role).toBe('CUSTOMER');
  });

  it('2c. Customer still flagged mustChangePassword (default/admin-reset password) logs in directly: flag is not surfaced, no password leak', async () => {
    const flagged = (roleType: RoleType, id: number) => ({
      id,
      customerId: 11,
      email: `flagged${id}@test.com`,
      firstName: 'Flagged',
      lastName: 'User',
      passwordHash: mockHashedPassword,
      mustChangePassword: true,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      customer: { id: 11, name: 'Test Customer Workspace', isActive: true, leadId: 651, source: 'LEAD_CONVERSION' },
      userRoles: [{ roleId: 15, role: { id: 15, customerId: 11, name: 'Customer', type: roleType } }],
    });

    for (const [roleType, id] of [[RoleType.CUSTOM, 31], [RoleType.CUSTOMER_ADMIN, 32]] as const) {
      prisma.user.findFirst.mockResolvedValue(flagged(roleType, id));
      const response: any = await mobileAuthController.loginCustomer({
        email: `flagged${id}@test.com`,
        password: 'validPassword123',
      });
      expect(response.success).toBe(true);
      expect(response.user.mustChangePassword).toBe(false);
      expect(JSON.stringify(response)).not.toContain('validPassword123');
      expect(JSON.stringify(response)).not.toContain(mockHashedPassword);
    }

    // password verification is unchanged: wrong password on a flagged account is still 401
    prisma.user.findFirst.mockResolvedValue(flagged(RoleType.CUSTOM, 33));
    await expect(
      mobileAuthController.loginCustomer({ email: 'flagged33@test.com', password: 'nope' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('2b. Rejects a customer who was not created from a lead or mobile registration', async () => {
    const mockUser = {
      id: 21,
      customerId: 11,
      email: 'direct@test.com',
      firstName: 'Direct',
      lastName: 'Customer',
      passwordHash: mockHashedPassword,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      customer: {
        id: 11,
        name: 'Direct Workspace',
        isActive: true,
        source: 'DIRECT',
        leadId: null,
      },
      userRoles: [
        {
          roleId: 7,
          role: {
            id: 7,
            customerId: 11,
            name: 'Customer Administrator',
            type: RoleType.CUSTOMER_ADMIN,
          },
        },
      ],
    };

    prisma.user.findFirst.mockResolvedValue(mockUser);

    await expect(
      mobileAuthController.loginCustomer({
        email: 'direct@test.com',
        password: 'validPassword123',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('3. Rejects EMPLOYEE role from customer mobile endpoint with HTTP 403 Forbidden', async () => {
    const mockEmployee = {
      id: 30,
      customerId: 11,
      email: 'sales@test.com',
      firstName: 'Sales',
      lastName: 'Executive',
      passwordHash: mockHashedPassword,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      employee: {
        id: 5,
        employeeCode: 'EMP-005',
        status: 'ACTIVE',
        mobileLoginEnabled: true,
      },
      customer: {
        id: 11,
        isActive: true,
      },
      userRoles: [
        {
          roleId: 3,
          role: {
            id: 3,
            name: 'Sales Executive',
            type: RoleType.SALES_EXECUTIVE,
          },
        },
      ],
    };

    prisma.user.findFirst.mockResolvedValue(mockEmployee);

    await expect(
      mobileAuthController.loginCustomer({
        email: 'sales@test.com',
        password: 'validPassword123',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('4. Rejects SUPER_ADMIN from customer mobile endpoint with HTTP 403 Forbidden', async () => {
    const mockSuperAdmin = {
      id: 1,
      customerId: null,
      email: 'superadmin@quikboom.com',
      firstName: 'Super',
      lastName: 'Admin',
      passwordHash: mockHashedPassword,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      userRoles: [
        {
          roleId: 1,
          role: {
            id: 1,
            name: 'Super Administrator',
            type: RoleType.SUPER_ADMIN,
          },
        },
      ],
    };

    prisma.user.findFirst.mockResolvedValue(mockSuperAdmin);

    await expect(
      mobileAuthController.loginCustomer({
        email: 'superadmin@quikboom.com',
        password: 'validPassword123',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('5. Throws clear suspension UnauthorizedException if customer workspace is inactive', async () => {
    const mockSuspendedUser = {
      id: 10,
      customerId: 11,
      email: 'test@gmail.com',
      firstName: 'Customer',
      lastName: 'Admin',
      passwordHash: mockHashedPassword,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      customer: {
        id: 11,
        name: 'Suspended Workspace',
        isActive: false, // Suspended!
      },
      userRoles: [
        {
          roleId: 7,
          role: {
            id: 7,
            name: 'Customer Administrator',
            type: RoleType.CUSTOMER_ADMIN,
          },
        },
      ],
    };

    prisma.user.findFirst.mockResolvedValue(mockSuspendedUser);

    try {
      await mobileAuthController.loginCustomer({
        email: 'test@gmail.com',
        password: 'validPassword123',
      });
      fail('Should have thrown UnauthorizedException');
    } catch (err: any) {
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(err.getResponse()).toMatchObject({
        code: 'WORKSPACE_SUSPENDED',
      });
    }
  });

  it('5b. Rejects CUSTOMER_ADMIN when subscription is expired with SUBSCRIPTION_EXPIRED code', async () => {
    const mockCustomerWithExpiredSub = {
      id: 10,
      customerId: 11,
      email: 'test_expired@gmail.com',
      firstName: 'Customer',
      lastName: 'Admin',
      passwordHash: mockHashedPassword,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      customer: {
        id: 11,
        name: 'Active Workspace But Expired Sub',
        isActive: true,
        deletedAt: null,
      },
      userRoles: [
        {
          roleId: 7,
          role: {
            id: 7,
            name: 'Customer Administrator',
            type: RoleType.CUSTOMER_ADMIN,
          },
        },
      ],
    };

    prisma.user.findFirst.mockResolvedValue(mockCustomerWithExpiredSub);
    prisma.customerSubscription = {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 1,
          customerId: 11,
          status: SubscriptionStatus.EXPIRED,
          endDate: new Date(Date.now() - 10000),
        },
      ]),
    };

    try {
      await mobileAuthController.loginCustomer({
        email: 'test_expired@gmail.com',
        password: 'validPassword123',
      });
      fail('Should have thrown UnauthorizedException');
    } catch (err: any) {
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(err.getResponse()).toMatchObject({
        code: 'SUBSCRIPTION_EXPIRED',
      });
    }
  });

  it('5b-2. Lets an INACTIVE converted customer log in when the only subscription is an unpaid PENDING proposal (even past its end date)', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 10,
      customerId: 11,
      email: 'won_lead@gmail.com',
      phone: null,
      firstName: 'Won',
      lastName: 'Lead',
      passwordHash: mockHashedPassword,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      customer: { id: 11, name: 'Converted Lead Workspace', isActive: true, deletedAt: null, source: 'LEAD_CONVERSION', leadId: 651 },
      userRoles: [{ roleId: 7, role: { id: 7, customerId: 11, name: 'Customer Administrator', type: RoleType.CUSTOMER_ADMIN } }],
    });
    prisma.customerSubscription = {
      findMany: jest.fn().mockResolvedValue([
        { id: 1, customerId: 11, status: SubscriptionStatus.PENDING, endDate: new Date(Date.now() - 86400000) },
      ]),
    };

    const response = await mobileAuthController.loginCustomer({
      email: 'won_lead@gmail.com',
      password: 'validPassword123',
    });
    expect(response.success).toBe(true);
    expect(response.user.customerId).toBe(11);
  });

  it('5c. Rejects login with invalid password with INVALID_CREDENTIALS code', async () => {
    const mockCustomerUser = {
      id: 10,
      customerId: 11,
      email: 'test@gmail.com',
      passwordHash: mockHashedPassword,
      isActive: true,
      deletedAt: null,
      customer: { id: 11, isActive: true },
      userRoles: [{ role: { type: RoleType.CUSTOMER_ADMIN } }],
    };

    prisma.user.findFirst.mockResolvedValue(mockCustomerUser);

    try {
      await mobileAuthController.loginCustomer({
        email: 'test@gmail.com',
        password: 'wrong_password',
      });
      fail('Should have thrown UnauthorizedException');
    } catch (err: any) {
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(err.getResponse()).toMatchObject({
        code: 'INVALID_CREDENTIALS',
      });
    }
  });

  it('6. Rejects CUSTOMER_ADMIN (test@gmail.com) from Employee mobile endpoint with HTTP 403 Forbidden', async () => {
    const mockCustomerAdmin = {
      id: 10,
      customerId: 11,
      email: 'test@gmail.com',
      firstName: 'Customer',
      lastName: 'Administrator',
      passwordHash: mockHashedPassword,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      customer: {
        id: 11,
        name: 'Test Customer Workspace',
        isActive: true,
      },
      userRoles: [
        {
          roleId: 7,
          role: {
            id: 7,
            customerId: 11,
            name: 'Customer Administrator',
            type: RoleType.CUSTOMER_ADMIN,
          },
        },
      ],
    };

    prisma.user.findFirst.mockResolvedValue(mockCustomerAdmin);

    await expect(
      mobileAuthController.loginEmployee({
        email: 'test@gmail.com',
        password: 'validPassword123',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('7. Rejects normal CUSTOMER from Employee mobile endpoint with HTTP 403 Forbidden', async () => {
    const mockCustomer = {
      id: 20,
      customerId: 11,
      email: 'member@test.com',
      firstName: 'Member',
      lastName: 'User',
      passwordHash: mockHashedPassword,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      customer: {
        id: 11,
        name: 'Test Customer Workspace',
        isActive: true,
      },
      userRoles: [
        {
          roleId: 15,
          role: {
            id: 15,
            customerId: 11,
            name: 'Customer User',
            type: RoleType.CUSTOM,
          },
        },
      ],
    };

    prisma.user.findFirst.mockResolvedValue(mockCustomer);

    await expect(
      mobileAuthController.loginEmployee({
        email: 'member@test.com',
        password: 'validPassword123',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('8. Allows valid EMPLOYEE to login via Employee mobile endpoint with HTTP 200 OK', async () => {
    const mockEmployee = {
      id: 30,
      customerId: 11,
      email: 'employee@test.com',
      firstName: 'Emp',
      lastName: 'Loyee',
      passwordHash: mockHashedPassword,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      employee: {
        id: 5,
        employeeCode: 'EMP-005',
        status: 'ACTIVE',
        mobileLoginEnabled: true,
      },
      customer: {
        id: 11,
        name: 'Test Customer Workspace',
        isActive: true,
      },
      userRoles: [
        {
          roleId: 3,
          role: {
            id: 3,
            name: 'Sales Executive',
            type: RoleType.SALES_EXECUTIVE,
          },
        },
      ],
    };

    prisma.user.findFirst.mockResolvedValue(mockEmployee);

    const response = await mobileAuthController.loginEmployee({
      email: 'employee@test.com',
      password: 'validPassword123',
    });

    expect(response.success).toBe(true);
    expect(response.user.id).toBe(30);
    expect(response.user.role).toBe('EMPLOYEE');
    expect(response.user.employee).toBeDefined();
  });

  it('9. Rejects SUPER_ADMIN from Employee mobile endpoint with HTTP 403 Forbidden', async () => {
    const mockSuperAdmin = {
      id: 1,
      customerId: null,
      email: 'superadmin@quikboom.com',
      firstName: 'Super',
      lastName: 'Admin',
      passwordHash: mockHashedPassword,
      isActive: true,
      isVerified: true,
      deletedAt: null,
      userRoles: [
        {
          roleId: 1,
          role: {
            id: 1,
            name: 'Super Administrator',
            type: RoleType.SUPER_ADMIN,
          },
        },
      ],
    };

    prisma.user.findFirst.mockResolvedValue(mockSuperAdmin);

    await expect(
      mobileAuthController.loginEmployee({
        email: 'superadmin@quikboom.com',
        password: 'validPassword123',
      }),
    ).rejects.toThrow(ForbiddenException);
  });
});
