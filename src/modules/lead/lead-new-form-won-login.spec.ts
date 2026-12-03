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

  it('enforces NEW stage even if a stale HOT_DEAL stageId is sent on manual createLead, and resolves S3 presigned URLs', async () => {
    let createdData: any = null;
    const mockRepo: any = {
      findStageById: jest.fn().mockResolvedValue({ id: 9, key: 'HOT_DEAL', name: 'Hot Deal' }),
      create: jest.fn(async (_custId, _userId, data) => {
        createdData = { id: 50, ...data };
        return createdData;
      }),
      isVisitorUser: jest.fn().mockResolvedValue(false),
      findOne: jest.fn(async () => ({
        id: 50,
        customerId: 1,
        status: 'NEW',
        imageUrl: 'https://bucket.s3.ap-south-1.amazonaws.com/leads/1/50/photo.jpg',
        images: [{ id: 1, key: 'leads/1/50/photo.jpg', url: 'https://bucket.s3.ap-south-1.amazonaws.com/leads/1/50/photo.jpg' }],
      })),
      logTimeline: jest.fn(),
    };
    const mockPrisma: any = {
      leadStage: {
        findFirst: jest.fn().mockResolvedValue({ id: 1, key: 'NEW', name: 'New' }),
      },
      lead: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }) => {
          createdData = { id: 50, ...data };
          return createdData;
        }),
      },
      $transaction: jest.fn(async (fn: any) => fn(mockPrisma)),
    };
    const mockS3: any = {
      getPresignedUrl: jest.fn(async (keyOrUrl: string) => `https://signed.s3.test/${keyOrUrl}?X-Amz-Signature=ok`),
    };

    const service = new LeadService(mockRepo, mockPrisma, undefined, undefined, undefined, undefined, undefined, mockS3);
    const created = await service.createLead(1, { id: 2, role: 'ADMIN' }, {
      companyName: 'Fresh Bakery',
      stageId: 9, // stale HOT_DEAL stageId
      status: 'NEW' as any,
    });

    expect(created.status).toBe('NEW');
    expect(createdData.stageId).toBe(1);

    const fetched = await service.getLeadById(1, 50, { id: 2, role: 'ADMIN' });
    expect(fetched.imageUrl).toContain('X-Amz-Signature=ok');
    expect(fetched.images[0].url).toContain('X-Amz-Signature=ok');
  });

  it('marks employee-created mobile leads with source "Employee App", createdFrom "MOBILE_APP", and NEW stage', async () => {
    let createdData: any = null;
    const mockRepo: any = {
      create: jest.fn(async (_custId, _userId, data) => {
        createdData = { id: 60, ...data };
        return createdData;
      }),
      logTimeline: jest.fn(),
    };
    const mockPrisma: any = {
      leadStage: {
        findFirst: jest.fn().mockResolvedValue({ id: 1, key: 'NEW', name: 'New' }),
      },
      lead: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn(async (fn: any) => fn(mockPrisma)),
    };

    const service = new LeadService(mockRepo, mockPrisma);
    const created = await service.createLead(
      1,
      { id: 12, role: 'EMPLOYEE', employee: { id: 7, firstName: 'Riya', lastName: 'Sharma' } },
      { companyName: 'Metro Mart', createdFrom: 'MOBILE_APP' } as any,
    );

    expect(created.status).toBe('NEW');
    expect(createdData.source).toBe('Employee App');
    expect(createdData.createdFrom).toBe('MOBILE_APP');
  });
});
