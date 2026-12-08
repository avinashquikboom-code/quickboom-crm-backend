import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';

describe('Customer App login for lead-converted customers', () => {
  const account = async (password: string, over: any = {}) => ({
    id: 1, email: 'owner@shop.in', phone: null, customerId: 7, isActive: true, isVerified: false,
    deletedAt: null, employee: null, userRoles: [],
    passwordHash: await bcrypt.hash(password, 4),
    customer: { id: 7, leadId: 11, phone: '+919876543210' },
    ...over,
  });
  const service = (prisma: any) => Object.assign(Object.create(AuthService.prototype), { prisma }) as AuthService;
  const prismaFor = (user: any, extra: any = {}) => ({
    user: { findFirst: jest.fn().mockResolvedValue(user), findMany: jest.fn().mockResolvedValue([]) },
    employee: { findFirst: jest.fn().mockResolvedValue(null) },
    customer: { findFirst: jest.fn().mockResolvedValue(null) },
    ...extra,
  });
  const login = (prisma: any, id: string, password: string) =>
    service(prisma).login({ email: id, password }, 'mobile', undefined, false, true);
  const code = (value: string) => ({ response: expect.objectContaining({ code: value }) });

  it('reports password not set for an unverified lead account', async () => {
    const prisma = prismaFor(await account('random-secret'));
    await expect(login(prisma, 'Owner@Shop.in', 'guess')).rejects.toMatchObject(code('PASSWORD_NOT_SET'));
  });

  it('keeps invalid credentials once the password was set, or for non-lead accounts', async () => {
    for (const over of [{ isVerified: true }, { customer: { id: 7, leadId: null } }]) {
      const prisma = prismaFor(await account('Chosen@123', over));
      await expect(login(prisma, 'owner@shop.in', 'wrong')).rejects.toMatchObject(code('INVALID_CREDENTIALS'));
    }
  });

  it('distinguishes a missing account from a customer without a login', async () => {
    const prisma = prismaFor(null);
    await expect(login(prisma, 'none@shop.in', 'x')).rejects.toMatchObject(code('CUSTOMER_ACCOUNT_NOT_FOUND'));
    prisma.customer.findFirst.mockResolvedValue({ id: 7 });
    await expect(login(prisma, '9876543210', 'x')).rejects.toMatchObject(code('CUSTOMER_LOGIN_NOT_SET_UP'));
  });

  it('resolves mobile login through Customer.phone, even if another user holds the number', async () => {
    const mine = await account('Chosen@123', { isVerified: true });
    const other = await account('Other@123', { id: 2 });
    for (const first of [null, other]) {
      const prisma = prismaFor(first);
      prisma.user.findMany.mockResolvedValue([mine]);
      const resolved = await (service(prisma) as any).resolveCustomerPhoneAccount(first, '919876543210', 'Chosen@123');
      expect(resolved.id).toBe(1);
    }
  });

  it('reports a deactivated customer', async () => {
    const prisma = prismaFor(await account('Chosen@123', { isActive: false }));
    await expect(login(prisma, 'owner@shop.in', 'Chosen@123')).rejects.toMatchObject(code('ACCOUNT_DEACTIVATED'));
  });
});
