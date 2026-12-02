import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';

describe('Employee ID login when the same ID exists in several companies', () => {
  let hashA: string;
  let hashB: string;
  beforeAll(async () => {
    hashA = await bcrypt.hash('krunal@1', 4);
    hashB = await bcrypt.hash('other#2', 4);
  });

  const make = (users: any[]) => {
    const prisma: any = { user: { findMany: jest.fn().mockResolvedValue(users) } };
    const service: any = Object.create(AuthService.prototype);
    service.prisma = prisma;
    return { service, prisma };
  };
  const userIn = (id: number, customerId: number, passwordHash: string) => ({ id, customerId, passwordHash, employee: { employeeCode: 'EMP-011', customerId } });

  it('picks the employee whose password matches, not the first EMP-011 found', async () => {
    const { service, prisma } = make([userIn(1, 10, hashB), userIn(2, 20, hashA)]);
    const user = await service.resolveSharedEmployeeId('emp-011', 'krunal@1');
    expect(user.id).toBe(2);
    expect(prisma.user.findMany.mock.calls[0][0].where.employee.is).toMatchObject({
      status: 'ACTIVE', mobileLoginEnabled: true, employeeCode: { equals: 'emp-011', mode: 'insensitive' },
    });
  });

  it('returns null when the ID is not shared, so the normal login lookup is unchanged', async () => {
    const { service } = make([userIn(2, 20, hashA)]);
    await expect(service.resolveSharedEmployeeId('EMP-011', 'krunal@1')).resolves.toBeNull();
  });

  it('returns null when no password matches (normal flow then says Invalid credentials)', async () => {
    const { service } = make([userIn(1, 10, hashB), userIn(2, 20, hashA)]);
    await expect(service.resolveSharedEmployeeId('EMP-011', 'wrong')).resolves.toBeNull();
  });

  it('refuses to guess when the same ID and password match in two companies', async () => {
    const { service } = make([userIn(1, 10, hashA), userIn(2, 20, hashA)]);
    await expect(service.resolveSharedEmployeeId('EMP-011', 'krunal@1')).rejects.toMatchObject({ response: { code: 'AMBIGUOUS_EMPLOYEE_ID' } });
  });
});
