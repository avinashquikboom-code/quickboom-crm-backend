/**
 * DB-backed verification of Lead-Won login provisioning (real Prisma + real transactions).
 * Runs only against a LOCAL Postgres; skipped otherwise so it can never touch a shared DB.
 */
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../prisma/prisma.service';
import { CustomerLoginProvisioningService } from './customer-login-provisioning.service';
import { CustomerService } from './customer.service';
import { hashCustomerPassword } from '../../common/utils/customer-default-password.util';

const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL || '');
const d = isLocal ? describe : describe.skip;
const DEFAULT_PW = 'QbDbTest#2026';

d('CustomerLoginProvisioningService (local DB)', () => {
  const prisma = new PrismaService();
  const svc = new CustomerLoginProvisioningService(prisma);
  const tag = `prov${Date.now()}`;
  const customerIds: number[] = [];
  const leadIds: number[] = [];
  const origEnv = {
    a: process.env.CUSTOMER_DEFAULT_PASSWORD,
    b: process.env.CUSTOMER_DEFAULT_TEMP_PASSWORD,
  };

  const newCustomer = async (n: string, extra: any = {}) => {
    const c = await prisma.customer.create({
      data: { name: `${tag}-${n}`, email: `${tag}-${n}@prov.test`, ...extra },
    });
    customerIds.push(c.id);
    return c;
  };
  const params = (c: any, over: any = {}) => ({
    customerId: c.id,
    loginEmail: c.email,
    phone: null,
    firstName: 'Test',
    lastName: 'User',
    source: 'LEAD_WON' as const,
    ...over,
  });
  const userOf = (email: string) =>
    prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });

  beforeAll(() => {
    delete process.env.CUSTOMER_DEFAULT_TEMP_PASSWORD;
    process.env.CUSTOMER_DEFAULT_PASSWORD = DEFAULT_PW;
  });

  afterAll(async () => {
    process.env.CUSTOMER_DEFAULT_PASSWORD = origEnv.a as any;
    if (origEnv.a === undefined) delete process.env.CUSTOMER_DEFAULT_PASSWORD;
    if (origEnv.b !== undefined) process.env.CUSTOMER_DEFAULT_TEMP_PASSWORD = origEnv.b;
    const users = await prisma.user.findMany({ where: { email: { startsWith: tag } }, select: { id: true } });
    const uids = users.map((u) => u.id);
    await prisma.userRole.deleteMany({ where: { userId: { in: uids } } });
    await prisma.auditLog.deleteMany({ where: { customerId: { in: customerIds } } });
    await prisma.customer.updateMany({ where: { id: { in: customerIds } }, data: { leadId: null } });
    await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
    await prisma.user.deleteMany({ where: { id: { in: uids } } });
    await prisma.role.deleteMany({ where: { customerId: { in: customerIds } } });
    await prisma.customer.deleteMany({ where: { id: { in: customerIds } } });
    await prisma.$disconnect();
  });

  it('1/6: new WON customer gets hash that the login compare accepts, verified+active+mustChange, status PROVISIONED', async () => {
    const c = await newCustomer('new');
    const r = await svc.provision(params(c));
    expect(r.success).toBe(true);
    expect(r.userCreated).toBe(true);
    expect(JSON.stringify(r)).not.toContain(DEFAULT_PW);
    const u = await userOf(c.email!);
    expect(await bcrypt.compare(DEFAULT_PW, u!.passwordHash)).toBe(true);
    expect(u).toMatchObject({ isVerified: true, isActive: true, mustChangePassword: false, customerId: c.id });
    const fresh = await prisma.customer.findUnique({ where: { id: c.id } });
    expect(fresh).toMatchObject({ loginProvisioningStatus: 'PROVISIONED', loginProvisioningError: null });
  });

  it('2: existing verified customer password is never changed', async () => {
    const c = await newCustomer('existing');
    const own = await hashCustomerPassword('MyOwnPassword#1');
    const u0 = await prisma.user.create({
      data: { email: c.email!, firstName: 'A', lastName: 'B', passwordHash: own, isVerified: true, isActive: true, customerId: c.id },
    });
    const r = await svc.provision(params(c));
    expect(r.success).toBe(true);
    expect(r.passwordInitialized).toBe(false);
    const u = await prisma.user.findUnique({ where: { id: u0.id } });
    expect(u!.passwordHash).toBe(own);
    expect(u!.mustChangePassword).toBe(false);
  });

  it('3: legacy never-set-up account (unverified, random secret) gets the default password', async () => {
    const c = await newCustomer('legacy');
    const u0 = await prisma.user.create({
      data: { email: c.email!, firstName: 'A', lastName: 'B', passwordHash: await hashCustomerPassword('random-unguessable'), isVerified: false, isActive: true, customerId: c.id },
    });
    const r = await svc.provision(params(c));
    expect(r.passwordInitialized).toBe(true);
    const u = await prisma.user.findUnique({ where: { id: u0.id } });
    expect(await bcrypt.compare(DEFAULT_PW, u!.passwordHash)).toBe(true);
    expect(u).toMatchObject({ isVerified: true, mustChangePassword: false });
  });

  it('4: repeated / concurrent provisioning creates one user and never resets the password', async () => {
    const c = await newCustomer('repeat');
    const results = await Promise.all([svc.provision(params(c)), svc.provision(params(c)), svc.provision(params(c))]);
    expect(results.every((r) => r.success)).toBe(true);
    expect(await prisma.user.count({ where: { email: { equals: c.email!, mode: 'insensitive' } } })).toBe(1);
    // customer changes the password, then WON is repeated
    const u = await userOf(c.email!);
    const changed = await hashCustomerPassword('ChangedByCustomer#9');
    await prisma.user.update({ where: { id: u!.id }, data: { passwordHash: changed, mustChangePassword: false } });
    const again = await svc.provision(params(c));
    expect(again.passwordInitialized).toBe(false);
    expect((await prisma.user.findUnique({ where: { id: u!.id } }))!.passwordHash).toBe(changed);
  });

  it('mobile-only lead provisions a synthetic-email account with phone', async () => {
    const c = await newCustomer('mobile', { email: null });
    const phone = `+91${String(Date.now()).slice(-10)}`;
    const r = await svc.provision(params(c, { loginEmail: null, phone }));
    expect(r.success).toBe(true);
    expect(r.loginPhoneAvailable).toBe(true);
    const u = await prisma.user.findFirst({ where: { phone } });
    expect(u!.email).toMatch(/^mobile-\d+@customer\.quikboom\.local$/);
    await prisma.user.deleteMany({ where: { id: u!.id } }).catch(() => null);
  });

  it('7: failure is recorded as FAILED with a safe message and a retry succeeds', async () => {
    const c = await newCustomer('fail');
    // another tenant already owns this login email -> blocked, status FAILED
    const other = await newCustomer('other');
    const foreign = await prisma.user.create({
      data: { email: c.email!, firstName: 'F', lastName: 'G', passwordHash: await hashCustomerPassword('x12345'), isVerified: true, isActive: true, customerId: other.id },
    });
    const r = await svc.provision(params(c));
    expect(r.success).toBe(false);
    expect(r.status).toBe('FAILED');
    expect(r.error).toMatch(/another customer account/);
    expect(r.error).not.toContain(DEFAULT_PW);
    let fresh = await prisma.customer.findUnique({ where: { id: c.id } });
    expect(fresh).toMatchObject({ loginProvisioningStatus: 'FAILED' });
    expect(fresh!.loginProvisioningAttempts).toBe(1);
    expect((await prisma.user.findUnique({ where: { id: foreign.id } }))!.passwordHash).not.toContain(DEFAULT_PW);

    // fix the data, then retry
    await prisma.user.delete({ where: { id: foreign.id } });
    const retry = await svc.provision(params(c, { source: 'RETRY' }));
    expect(retry.success).toBe(true);
    fresh = await prisma.customer.findUnique({ where: { id: c.id } });
    expect(fresh).toMatchObject({ loginProvisioningStatus: 'PROVISIONED', loginProvisioningError: null, loginProvisioningAttempts: 2 });
  });

  it('reuses the customer\'s existing portal user created under a different (lead) email — no duplicate', async () => {
    const c = await newCustomer('diffemail');
    const leadEmail = `${tag}-lead-diff@prov.test`;
    const u0 = await prisma.user.create({
      data: { email: leadEmail, firstName: 'A', lastName: 'B', passwordHash: await hashCustomerPassword('rand'), isVerified: false, isActive: true, customerId: c.id },
    });
    const r = await svc.provision(params(c, { loginEmail: c.email }));
    expect(r.success).toBe(true);
    expect(r.userId).toBe(u0.id);
    expect(await prisma.user.count({ where: { customerId: c.id } })).toBe(1);
    expect(await bcrypt.compare(DEFAULT_PW, (await prisma.user.findUnique({ where: { id: u0.id } }))!.passwordHash)).toBe(true);
  });

  it('PENDING when neither valid email nor phone exists', async () => {
    const c = await newCustomer('nocontact', { email: null });
    const r = await svc.provision(params(c, { loginEmail: null, phone: null }));
    expect(r.status).toBe('PENDING');
    expect((await prisma.customer.findUnique({ where: { id: c.id } }))!.loginProvisioningStatus).toBe('PENDING');
  });

  it('repair: dry run lists only never-set-up lead customers; real run fixes them and leaves real passwords alone', async () => {
    const mk = async (n: string) => {
      const c = await newCustomer(n);
      const lead = await prisma.lead.create({
        data: { customerId: c.id, title: `${tag}-${n}`, firstName: 'L', lastName: n, email: c.email, status: 'WON' as any, createdById: (await prisma.user.findFirst({ where: { NOT: { email: { startsWith: tag } } }, orderBy: { id: 'asc' }, select: { id: true } }))!.id },
      });
      leadIds.push(lead.id);
      await prisma.customer.update({ where: { id: c.id }, data: { leadId: lead.id } });
      return c;
    };
    const broken = await mk('rbroken');
    const good = await mk('rgood');
    const goodHash = await hashCustomerPassword('GoodPassword#1');
    await prisma.user.create({ data: { email: broken.email!, firstName: 'a', lastName: 'b', passwordHash: await hashCustomerPassword('rand'), isVerified: false, isActive: true, customerId: broken.id } });
    await prisma.user.create({ data: { email: good.email!, firstName: 'a', lastName: 'b', passwordHash: goodHash, isVerified: true, isActive: true, customerId: good.id } });

    const cs = new CustomerService(prisma as any, {} as any, {} as any);
    const admin = { id: 1, roles: ['SUPER_ADMIN'], role: 'SUPER_ADMIN', isSuperAdmin: true };
    const dry: any = await cs.repairLoginProvisioning(admin, { dryRun: true, limit: 2000 });
    expect(dry.needsProvisioning).toContain(broken.id);
    expect(dry.needsProvisioning).not.toContain(good.id);
    expect((await userOf(broken.email!))!.isVerified).toBe(false);

    const real: any = await cs.repairLoginProvisioning(admin, { dryRun: false, tenantId: broken.id });
    expect(real.repaired).toEqual([broken.id]);
    expect(await bcrypt.compare(DEFAULT_PW, (await userOf(broken.email!))!.passwordHash)).toBe(true);
    expect((await userOf(good.email!))!.passwordHash).toBe(goodHash);
  });
});
