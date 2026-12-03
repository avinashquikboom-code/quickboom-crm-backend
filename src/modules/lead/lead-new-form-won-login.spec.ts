import * as bcrypt from 'bcrypt';
import { LeadService } from './lead.service';
import { LeadController } from './lead.controller';

describe('New Lead Form -> Optional Images & WON Customer Default-Password Login', () => {
  const originalEnv = process.env.CUSTOMER_DEFAULT_PASSWORD;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.CUSTOMER_DEFAULT_PASSWORD;
    } else {
      process.env.CUSTOMER_DEFAULT_PASSWORD = originalEnv;
    }
  });

  it('provisions CUSTOMER_ADMIN login with configured CUSTOMER_DEFAULT_PASSWORD hash on WON without exposing it', async () => {
    process.env.CUSTOMER_DEFAULT_PASSWORD = 'ConfiguredDefault#2026';

    let createdUser: any = null;
    const mockPrisma: any = {
      customer: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }) => ({ id: 88, ...data })),
      },
      user: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }) => {
          createdUser = { id: 99, ...data };
          return createdUser;
        }),
      },
      role: {
        findFirst: jest.fn().mockResolvedValue({ id: 5, type: 'CUSTOMER_ADMIN' }),
      },
      userRole: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      lead: {
        update: jest.fn().mockResolvedValue({ id: 10, status: 'WON' }),
      },
    };

    const service = new LeadService({} as any, mockPrisma, {} as any);
    const result = await service.handleLeadWonCustomerConversion(
      1,
      {
        id: 10,
        companyName: 'Sunrise Studio',
        email: 'owner@sunrisestudio.test',
        phone: '+91 9876543210',
        status: 'WON',
      },
      2,
      'NEW',
      'WON',
    );

    expect(result.success).toBe(true);
    expect(result.userCreated).toBe(true);
    expect(result.accountProvisioned).toBe(true);
    expect(createdUser).toBeTruthy();
    expect(
      bcrypt.compareSync('ConfiguredDefault#2026', createdUser.passwordHash),
    ).toBe(true);
    expect((result as any).defaultPassword).toBeUndefined();
    expect((result as any).passwordHash).toBeUndefined();
  });

  it('respects isPrimary flag on POST /leads/:id/images for single and multiple uploads', async () => {
    const mockLeadService: any = {
      addImage: jest.fn().mockResolvedValue({ id: 1, url: 'https://cdn.test/1.jpg' }),
    };
    const controller = new LeadController(mockLeadService);
    const fakeFile: any = {
      mimetype: 'image/jpeg',
      originalname: 'shop.jpg',
      buffer: Buffer.from('abc'),
    };

    await controller.addImage('1', '10', fakeFile, undefined, undefined, { id: 2 });
    expect(mockLeadService.addImage).toHaveBeenLastCalledWith(
      '1',
      '10',
      fakeFile,
      { isPrimary: true, caption: undefined },
      { id: 2 },
    );

    await controller.addImage('1', '10', fakeFile, 'false', 'Interior', { id: 2 });
    expect(mockLeadService.addImage).toHaveBeenLastCalledWith(
      '1',
      '10',
      fakeFile,
      { isPrimary: false, caption: 'Interior' },
      { id: 2 },
    );
  });
});
