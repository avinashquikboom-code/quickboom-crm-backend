import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { PrismaService } from '../../prisma/prisma.service';
import { QBIdGenerator } from './qb-id.generator';
import { Msg91Service } from '../msg91/msg91.service';

/**
 * State left behind by EmployeeService.remove() for a removed employee's User row:
 * the employee record is gone, the credential is kept (isActive/deletedAt as set by remove()).
 * Login must reject this credential on every path.
 */
describe('Removed employee credentials cannot log in', () => {
  let authService: AuthService;
  let prisma: any;
  const password = 'Correct-Horse-1';

  const removedUser = (overrides: Record<string, unknown> = {}) => ({
    id: 42,
    email: 'removed.employee@example.com',
    phone: null,
    customerId: 1,
    passwordHash: bcrypt.hashSync(password, 4),
    isActive: false,
    deletedAt: null,
    employee: null,
    customer: { id: 1, isActive: true, deletedAt: null, name: 'Tenant' },
    userRoles: [],
    ...overrides,
  });

  const buildPrisma = (user: any) => {
    const generic = () =>
      new Proxy(
        {},
        { get: () => jest.fn().mockResolvedValue(null) },
      );
    return {
      user: {
        findFirst: jest.fn().mockResolvedValue(user),
        findUnique: jest.fn().mockResolvedValue(user),
        findMany: jest.fn().mockResolvedValue([user]),
        update: jest.fn().mockResolvedValue(user),
      },
      employee: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null) },
      customer: { findUnique: jest.fn().mockResolvedValue(user.customer), findFirst: jest.fn().mockResolvedValue(user.customer) },
      role: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
      userRole: { upsert: jest.fn().mockResolvedValue({}), findFirst: jest.fn().mockResolvedValue(null) },
      refreshToken: generic(),
      session: generic(),
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(async (cb: any) => cb(buildTx())),
      __raw: generic,
    };
  };

  const buildTx = () => ({});

  const createService = async (user: any) => {
    prisma = buildPrisma(user);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: new JwtService({ secret: 'test-access-secret' }) },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              ({
                JWT_SECRET: 'test-access-secret',
                JWT_REFRESH_SECRET: 'test-refresh-secret',
                JWT_ACCESS_SECRET: 'test-access-secret',
              })[key] ?? undefined,
          },
        },
        { provide: QBIdGenerator, useValue: {} },
        { provide: Msg91Service, useValue: {} },
      ],
    }).compile();
    authService = module.get<AuthService>(AuthService);
  };

  it('rejects the password of a removed employee whose credential was deactivated', async () => {
    await createService(removedUser({ isActive: false }));
    await expect(authService.login({ email: 'removed.employee@example.com', password } as any)).rejects.toMatchObject({
      status: 401,
    });
  });
});
