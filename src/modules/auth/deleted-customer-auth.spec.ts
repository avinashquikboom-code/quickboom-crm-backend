import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { RoleType } from '@prisma/client';
import { AuthService } from './auth.service';
import { JwtStrategy } from './jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { QBIdGenerator } from './qb-id.generator';
import { Msg91Service } from '../msg91/msg91.service';
import {
  CUSTOMER_ACCOUNT_DELETED_MESSAGE,
  isUserOfDeletedCustomer,
} from '../../common/utils/customer-account-state.util';

/**
 * Regression: a customer deleted from the Admin Panel could still authenticate because every
 * check keyed off User.customerId (and login additionally required User.deletedAt). Employees
 * (tenant = Employee.customerId), half-deleted workspaces and approved deletion requests slipped
 * through. All flows now share isUserOfDeletedCustomer().
 */

const owner = (customer: any, over: any = {}) => ({
  id: 10, email: 'owner@acme.com', phone: '9999999999', customerId: customer.id, customer,
  isActive: true, deletedAt: null, employee: null,
  userRoles: [{ role: { type: RoleType.CUSTOMER_ADMIN, name: 'Customer Admin' } }], ...over,
});
const employeeOf = (tenantId: number, driftedUserCustomerId: number | null, over: any = {}) => ({
  id: 20, email: 'emp@acme.com', customerId: driftedUserCustomerId, customer: null,
  isActive: true, deletedAt: null,
  employee: { id: 5, userId: 20, customerId: tenantId, status: 'ACTIVE', mobileLoginEnabled: true },
  userRoles: [], ...over,
});
const live = { id: 1, isActive: true, isDeleted: false, deletedAt: null, permanentlyDeletedAt: null };

function prismaFor(opts: { deletedCustomerIds?: number[]; deletionRequestCustomerIds?: number[] } = {}) {
  const deleted = opts.deletedCustomerIds || [];
  const requests = opts.deletionRequestCustomerIds || [];
  return {
    customer: {
      findFirst: jest.fn(async ({ where }: any) => (where.id && deleted.includes(where.id) ? { id: where.id } : null)),
    },
    customerDeletionRequest: {
      findFirst: jest.fn(async ({ where }: any) => (requests.includes(where.customerId) ? { id: 1 } : null)),
    },
  };
}

describe('isUserOfDeletedCustomer', () => {
  it('flags a soft-deleted customer even when the User row itself is not deleted', async () => {
    const c = { ...live, isDeleted: true, deletedAt: new Date() };
    expect(await isUserOfDeletedCustomer(prismaFor(), owner(c))).toBe(true);
  });
  it('flags permanently deleted customers', async () => {
    expect(await isUserOfDeletedCustomer(prismaFor(), owner({ ...live, permanentlyDeletedAt: new Date() }))).toBe(true);
  });
  it('flags an employee whose TENANT (Employee.customerId) is deleted, even if User.customerId drifted', async () => {
    expect(await isUserOfDeletedCustomer(prismaFor({ deletedCustomerIds: [7] }), employeeOf(7, 1))).toBe(true);
    expect(await isUserOfDeletedCustomer(prismaFor({ deletedCustomerIds: [7] }), employeeOf(7, null))).toBe(true);
  });
  it('does not block an employee whose drifted User.customerId points to a deleted customer but whose tenant is live', async () => {
    expect(await isUserOfDeletedCustomer(prismaFor({ deletedCustomerIds: [99] }), employeeOf(7, 99))).toBe(false);
  });
  it('treats approved / processing / failed / completed requests as deleted, but not pending', async () => {
    expect(await isUserOfDeletedCustomer(prismaFor({ deletionRequestCustomerIds: [1] }), owner(live))).toBe(true);
    expect(await isUserOfDeletedCustomer(prismaFor(), owner(live))).toBe(false); // PENDING is filtered out by the query
  });
  it('never blocks other customers or platform admins', async () => {
    const p = prismaFor({ deletedCustomerIds: [1], deletionRequestCustomerIds: [1] });
    expect(await isUserOfDeletedCustomer(p, owner({ ...live, id: 2 }))).toBe(false);
    expect(await isUserOfDeletedCustomer(p, employeeOf(2, 2))).toBe(false);
    expect(await isUserOfDeletedCustomer(p, owner(live, { userRoles: [{ role: { type: RoleType.SUPER_ADMIN } }] }))).toBe(false);
  });
  it('restored customer (flags cleared, no request) is allowed again', async () => {
    expect(await isUserOfDeletedCustomer(prismaFor(), owner(live))).toBe(false);
  });
});

describe('JwtStrategy.validate: previously issued access tokens', () => {
  const strategyWith = (prisma: any) =>
    new JwtStrategy({ get: () => 'secret' } as unknown as ConfigService, prisma as unknown as PrismaService);
  const withUser = (user: any, extra: any = {}) => ({
    user: { findUnique: jest.fn().mockResolvedValue(user) },
    role: { findFirst: jest.fn().mockResolvedValue(null) },
    designation: { findFirst: jest.fn().mockResolvedValue(null) },
    ...extra,
  });

  const expectDeleted = async (strategy: JwtStrategy, payload: any) => {
    await expect(strategy.validate(payload)).rejects.toBeInstanceOf(ForbiddenException);
    await strategy.validate(payload).catch((e: any) =>
      expect(e.getResponse()).toMatchObject({ statusCode: 403, code: 'CUSTOMER_ACCOUNT_DELETED', message: CUSTOMER_ACCOUNT_DELETED_MESSAGE }),
    );
  };

  it('rejects a soft-deleted customer even if the user row is still active', async () => {
    const c = { ...live, isDeleted: true, deletedAt: new Date() };
    await expectDeleted(strategyWith(withUser(owner(c))), { sub: 10, role: 'CUSTOMER_ADMIN' });
  });

  it('rejects an employee of a deleted tenant (drifted User.customerId)', async () => {
    const prisma = { ...withUser(employeeOf(7, 1)), ...prismaFor({ deletedCustomerIds: [7] }) };
    await expectDeleted(strategyWith(prisma), { sub: 20, role: 'EMPLOYEE' });
  });

  it('rejects once a deletion request is approved, even before the customer row changes', async () => {
    const prisma = { ...withUser(owner(live)), ...prismaFor({ deletionRequestCustomerIds: [1] }) };
    await expectDeleted(strategyWith(prisma), { sub: 10, role: 'CUSTOMER_ADMIN' });
  });

  it('still authenticates an active customer (pending request does not restrict access)', async () => {
    const prisma = { ...withUser(owner(live)), ...prismaFor() };
    prisma.customer.findFirst = jest.fn().mockResolvedValue(null);
    const res = await strategyWith(prisma).validate({ sub: 10, role: 'CUSTOMER_ADMIN' });
    expect(res.id).toBe(10);
  });
});

describe('AuthService login / refresh for deleted workspaces', () => {
  let auth: AuthService;
  let prisma: any;
  let jwt: any;

  beforeEach(async () => {
    prisma = {
      user: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
      employee: { findFirst: jest.fn() },
      customer: { findFirst: jest.fn(async () => ({ id: 7 })), findUnique: jest.fn() },
      customerDeletionRequest: { findFirst: jest.fn(async () => null) },
      refreshToken: {
        findUnique: jest.fn(async () => null),
        create: jest.fn(),
        update: jest.fn(async () => ({})),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
    };
    jwt = { sign: jest.fn().mockReturnValue('tok'), verify: jest.fn() };
    const mod = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: jwt },
        { provide: ConfigService, useValue: { get: jest.fn((k: string) => (k === 'JWT_SECRET' ? 's' : k === 'JWT_REFRESH_SECRET' ? 'r' : null)) } },
        { provide: QBIdGenerator, useValue: {} },
        { provide: Msg91Service, useValue: {} },
      ],
    }).compile();
    auth = mod.get(AuthService);
  });

  it('login: no tokens are issued to an employee of a deleted tenant with a valid password', async () => {
    const passwordHash = await bcrypt.hash('Passw0rd!', 4);
    const user = employeeOf(7, 1, { passwordHash });
    prisma.user.findFirst.mockResolvedValue(user);
    await expect(auth.login({ email: 'emp@acme.com', password: 'Passw0rd!' } as any, 'EMPLOYEE_MOBILE')).rejects.toMatchObject({
      response: expect.objectContaining({ statusCode: 403, code: 'CUSTOMER_ACCOUNT_DELETED' }),
    });
    expect(jwt.sign).not.toHaveBeenCalled();
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  it('login: wrong password stays a plain 401 (deletion state is not leaked)', async () => {
    const passwordHash = await bcrypt.hash('Passw0rd!', 4);
    prisma.user.findFirst.mockResolvedValue(employeeOf(7, 1, { passwordHash }));
    await expect(auth.login({ email: 'emp@acme.com', password: 'wrong' } as any, 'EMPLOYEE_MOBILE')).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'INVALID_CREDENTIALS' }),
    });
  });

  it('refresh: rejects, revokes the presented token and all of the user\'s tokens, issues nothing', async () => {
    jwt.verify.mockReturnValue({ sub: 20 });
    const user = employeeOf(7, 1);
    prisma.refreshToken.findUnique.mockResolvedValue({ id: 3, isRevoked: false, expiresAt: new Date(Date.now() + 1e9), user });
    await expect(auth.refreshToken({ refreshToken: 'old-refresh' } as any)).rejects.toMatchObject({
      response: expect.objectContaining({ statusCode: 403, code: 'CUSTOMER_ACCOUNT_DELETED' }),
    });
    expect(prisma.refreshToken.update).toHaveBeenCalledWith({ where: { id: 3 }, data: { isRevoked: true } });
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({ where: { userId: 20, isRevoked: false }, data: { isRevoked: true } });
    expect(jwt.sign).not.toHaveBeenCalled();
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });
});
