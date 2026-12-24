import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { GstInvoiceService } from './gst-invoice.service';
import { computeGstinChecksumChar } from './gstin.util';

const validGstin = (first14: string) => `${first14}${computeGstinChecksumChar(first14)}`;

describe('GstInvoiceService', () => {
  const adminUser = { id: 1, name: 'Super Admin', role: 'SUPER_ADMIN', roleType: 'SUPER_ADMIN' };

  const makeMockDeps = (overrides: Record<string, any> = {}) => {
    const generalSetting = {
      id: 1,
      singletonKey: 'DEFAULT',
      companyLegalName: 'QuikBoom Marketing Pvt Ltd',
      companyGstin: '24AABCU9603R1ZM',
      companyState: 'Gujarat',
      companyStateCode: '24',
      companyAddress: 'Vadodara, Gujarat',
      companyEmail: 'billing@quikboom.in',
      companyPhone: '+91 92842 16276',
      invoicePrefix: 'INV',
      nextInvoiceSequence: 2,
      defaultSacCode: '998311',
      ...overrides.generalSetting,
    };

    const prisma: any = {
      generalSetting: {
        findUnique: jest.fn().mockResolvedValue(
          overrides.missingCompanyConfig ? null : generalSetting,
        ),
        upsert: jest.fn().mockResolvedValue(generalSetting),
        update: jest.fn().mockResolvedValue({ ...generalSetting, nextInvoiceSequence: 3 }),
      },
      customer: {
        findFirst: jest.fn().mockResolvedValue({
          id: 10,
          name: 'Sangam Shoes',
          companyName: 'Sangam Shoes Akota',
          address: 'Akota, Vadodara',
          state: 'Gujarat',
          stateCode: '24',
          email: 'sangam@example.com',
          phone: '+919999999999',
          gstin: validGstin('24ABCDE1234F1Z'),
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      customerGstProfile: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      work: {
        findFirst: jest.fn().mockResolvedValue({
          id: 50,
          customerId: 10,
          title: 'Reels Campaign',
          status: 'COMPLETED',
        }),
      },
      posProposal: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      leadPlanProposal: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      gstInvoiceRequest: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(overrides.duplicateRequest || null),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 101, ...data })),
        update: jest.fn().mockResolvedValue({}),
      },
      invoice: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(overrides.existingInvoice || null),
        create: jest.fn().mockImplementation(async ({ data }) => ({
          id: 501,
          ...data,
          items: data.items?.create || [],
          customer: {
            id: 10,
            name: 'Sangam Shoes',
            companyName: 'Sangam Shoes Akota',
            address: 'Akota, Vadodara',
            state: 'Gujarat',
            stateCode: '24',
            email: 'sangam@example.com',
            phone: '+919999999999',
            gstin: '24ABCDE1234F1Z5',
          },
        })),
        update: jest.fn().mockImplementation(async ({ data }) => ({
          id: 501,
          invoiceNo: 'INV-2026-0002',
          customerId: 10,
          totalAmount: 11200,
          ...data,
          customer: { id: 10, name: 'Sangam Shoes', email: 'sangam@example.com' },
        })),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };

    const s3Service: any = {
      uploadPrivatePdf: jest.fn().mockResolvedValue(undefined),
      readPrivateObject: jest.fn().mockResolvedValue(Buffer.from('%PDF-1.4 test')),
    };

    const auditLogService: any = {
      create: jest.fn().mockResolvedValue({}),
    };

    const notificationService: any = {
      sendPushNotification: jest.fn().mockResolvedValue({}),
    };

    const emailService: any = {
      sendEmail: jest.fn().mockResolvedValue({}),
    };

    const service = new GstInvoiceService(
      prisma,
      s3Service,
      auditLogService,
      notificationService,
      emailService,
    );

    return { service, prisma, s3Service, auditLogService, notificationService, emailService };
  };

  it('rejects GST invoice generation when company GST configuration is missing', async () => {
    const { service } = makeMockDeps({ missingCompanyConfig: true });
    await expect(
      service.generateGstInvoice(
        {
          customerId: 10,
          gstRate: 12,
          items: [{ description: 'Design Work', quantity: 1, unitPrice: 10000, taxRate: 12 }],
        },
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects invalid GSTIN format', async () => {
    const { service } = makeMockDeps();
    await expect(
      service.generateGstInvoice(
        {
          customerId: 10,
          customerGstin: 'INVALID-GSTIN',
          gstRate: 12,
          items: [{ description: 'Design Work', quantity: 1, unitPrice: 10000, taxRate: 12 }],
        },
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('calculates intra-state CGST + SGST using actual configured rate (12%, not hardcoded 18%)', async () => {
    const { service } = makeMockDeps();
    const res = await service.generateGstInvoice(
      {
        customerId: 10,
        placeOfSupply: 'Gujarat',
        placeOfSupplyCode: '24',
        gstRate: 12,
        items: [{ description: 'Social Media Management', quantity: 1, unitPrice: 10000, taxRate: 12 }],
      },
      adminUser,
    );

    expect(res.data.supplyType).toBe('INTRA_STATE');
    expect(res.data.cgstAmount).toBe(600);
    expect(res.data.sgstAmount).toBe(600);
    expect(res.data.igstAmount).toBe(0);
    expect(res.data.taxAmount).toBe(1200);
    expect(res.data.totalAmount).toBe(11200);
  });

  it('calculates inter-state IGST when place of supply state code differs from company state code', async () => {
    const { service } = makeMockDeps();
    const res = await service.generateGstInvoice(
      {
        customerId: 10,
        customerGstin: validGstin('27ABCDE1234F1Z'),
        placeOfSupply: 'Maharashtra',
        placeOfSupplyCode: '27',
        gstRate: 5,
        items: [{ description: 'Print Collateral', quantity: 1, unitPrice: 2000, taxRate: 5 }],
      },
      adminUser,
    );

    expect(res.data.supplyType).toBe('INTER_STATE');
    expect(res.data.cgstAmount).toBe(0);
    expect(res.data.sgstAmount).toBe(0);
    expect(res.data.igstAmount).toBe(100);
    expect(res.data.totalAmount).toBe(2100);
  });

  it('prevents duplicate active GST invoice request for same completed work', async () => {
    const { service } = makeMockDeps({
      duplicateRequest: { id: 99, requestNo: 'GSTR-2026-100001', status: 'REQUESTED' },
    });
    await expect(
      service.createCustomerRequest(10, { workId: 50 }, { id: 7 }),
    ).rejects.toThrow(ConflictException);
  });

  it('issues GST invoice idempotently, uploads private PDF to S3, and notifies customer once', async () => {
    const { service, s3Service, notificationService } = makeMockDeps({
      existingInvoice: {
        id: 501,
        invoiceNo: 'INV-2026-0002',
        customerId: 10,
        status: 'DRAFT',
        issueDate: new Date(),
        dueDate: new Date(),
        subTotal: 10000,
        discount: 0,
        taxAmount: 1200,
        cgstAmount: 600,
        sgstAmount: 600,
        igstAmount: 0,
        extraCharges: 0,
        roundOff: 0,
        totalAmount: 11200,
        paidAmount: 0,
        balanceAmount: 11200,
        supplyType: 'INTRA_STATE',
        placeOfSupply: 'Gujarat',
        placeOfSupplyCode: '24',
        isImmutable: false,
        issuedAt: null,
        pdfS3Key: null,
        items: [
          {
            itemName: 'Social Media Management',
            sacHsnCode: '998311',
            quantity: 1,
            unitPrice: 10000,
            discount: 0,
            taxRate: 12,
            cgstAmount: 600,
            sgstAmount: 600,
            igstAmount: 0,
            total: 11200,
          },
        ],
        customer: {
          id: 10,
          name: 'Sangam Shoes',
          companyName: 'Sangam Shoes Akota',
          address: 'Akota, Vadodara',
          state: 'Gujarat',
          stateCode: '24',
          email: 'sangam@example.com',
          phone: '+919999999999',
          gstin: '24ABCDE1234F1Z5',
        },
      },
    });

    const issued = await service.issueGstInvoice('501', adminUser);
    expect(issued.data.isImmutable).toBe(true);
    expect(s3Service.uploadPrivatePdf).toHaveBeenCalledTimes(1);
    expect(notificationService.sendPushNotification).toHaveBeenCalledTimes(1);
  });

  it('blocks cross-customer invoice PDF download', async () => {
    const { service } = makeMockDeps({ existingInvoice: null });
    const fakeRes: any = { setHeader: jest.fn(), end: jest.fn() };
    await expect(
      service.downloadGstInvoicePdf('501', { customerId: 999, isCustomerScope: true }, fakeRes),
    ).rejects.toThrow(NotFoundException);
  });
});

describe('Customer-Wise GST Profiles & Checksum Validation', () => {
  const adminUser = { id: 1, name: 'Super Admin', role: 'SUPER_ADMIN', roleType: 'SUPER_ADMIN' };

  const makeProfileDeps = () => {
    const generalSetting = {
      id: 1,
      singletonKey: 'DEFAULT',
      companyLegalName: 'QuikBoom Marketing Pvt Ltd',
      companyGstin: '24AABCU9603R1ZM',
      companyState: 'Gujarat',
      companyStateCode: '24',
      companyAddress: 'Vadodara, Gujarat',
      invoicePrefix: 'INV',
      nextInvoiceSequence: 10,
      defaultSacCode: '998311',
    };

    const profiles: Record<number, any> = {
      1: {
        id: 1,
        customerId: 101,
        legalName: 'Shreelaxmihall',
        gstin: '24AHXPS1640L1ZR',
        billingAddress: 'Akota, Vadodara, Gujarat',
        state: 'Gujarat',
        stateCode: '24',
        isDefault: true,
      },
      2: {
        id: 2,
        customerId: 102,
        legalName: 'Mumbai Retail LLP',
        gstin: validGstin('27AABCU9603R1Z'),
        billingAddress: 'Andheri West, Mumbai, Maharashtra',
        state: 'Maharashtra',
        stateCode: '27',
        isDefault: true,
      },
    };

    const customers: Record<number, any> = {
      101: { id: 101, name: 'Shreelaxmihall', companyName: 'Shreelaxmihall', state: 'Gujarat', stateCode: '24' },
      102: { id: 102, name: 'Mumbai Retail', companyName: 'Mumbai Retail LLP', state: 'Maharashtra', stateCode: '27' },
      103: { id: 103, name: 'Unregistered Client', companyName: 'Local Shop', state: 'Gujarat', stateCode: '24' },
    };

    const prisma: any = {
      generalSetting: {
        findUnique: jest.fn().mockResolvedValue(generalSetting),
        update: jest.fn().mockResolvedValue({ ...generalSetting, nextInvoiceSequence: 11 }),
      },
      customer: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => customers[where.id] || null),
      },
      customerGstProfile: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
          if (where.id) {
            const p = profiles[where.id];
            return p && p.customerId === where.customerId ? p : null;
          }
          return Object.values(profiles).find((p) => p.customerId === where.customerId && p.isDefault) || null;
        }),
        count: jest.fn().mockResolvedValue(0),
        updateMany: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 99, ...data })),
      },
      invoice: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: Math.floor(Math.random() * 1000),
          ...data,
          items: data.items?.create || [],
        })),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };

    const service = new GstInvoiceService(
      prisma,
      { uploadPrivatePdf: jest.fn() } as any,
      { create: jest.fn() } as any,
    );

    return { service, prisma };
  };

  it('validates 24AHXPS1640L1ZR format & checksum and marks official verification as pending', () => {
    const { service } = makeProfileDeps();
    const res = service.validateGstin('24AHXPS1640L1ZR');
    expect(res.data.stateCode).toBe('24');
    expect(res.data.stateName).toBe('Gujarat');
    expect(res.data.checksumValid).toBe(true);
    expect(res.data.verificationStatus).toBe('FORMAT_VALIDATED');
    expect(res.data.officialVerificationStatus).toBe('OFFICIAL_VERIFICATION_PENDING');
  });

  it('generates independent customer-wise GST invoices with immutable billingSnapshot for Gujarat, Maharashtra, and Unregistered customers', async () => {
    const { service } = makeProfileDeps();

    // Customer A: Gujarat (Intra-state CGST + SGST)
    const invA = await service.generateGstInvoice(
      {
        customerId: 101,
        gstProfileId: 1,
        gstRate: 18,
        items: [{ description: 'Event Marketing', quantity: 1, unitPrice: 10000, taxRate: 18 }],
      },
      adminUser,
    );
    expect(invA.data.gstin).toBe('24AHXPS1640L1ZR');
    expect(invA.data.supplyType).toBe('INTRA_STATE');
    expect(invA.data.cgstAmount).toBe(900);
    expect(invA.data.sgstAmount).toBe(900);
    expect((invA.data.billingSnapshot as any).customer.companyName).toBe('Shreelaxmihall');
    expect((invA.data.billingSnapshot as any).supplier.companyGstin).toBe('24AABCU9603R1ZM');

    // Customer B: Maharashtra (Inter-state IGST)
    const invB = await service.generateGstInvoice(
      {
        customerId: 102,
        gstProfileId: 2,
        gstRate: 18,
        items: [{ description: 'App Development', quantity: 1, unitPrice: 10000, taxRate: 18 }],
      },
      adminUser,
    );
    expect(invB.data.gstin).toBe(validGstin('27AABCU9603R1Z'));
    expect(invB.data.supplyType).toBe('INTER_STATE');
    expect(invB.data.igstAmount).toBe(1800);
    expect((invB.data.billingSnapshot as any).customer.companyName).toBe('Mumbai Retail LLP');

    // Customer C: Unregistered (No GSTIN)
    const invC = await service.generateGstInvoice(
      {
        customerId: 103,
        gstRate: 12,
        items: [{ description: 'Local Design', quantity: 1, unitPrice: 5000, taxRate: 12 }],
      },
      adminUser,
    );
    expect(invC.data.gstin).toBeNull();
    expect((invC.data.billingSnapshot as any).customer.companyName).toBe('Local Shop');
  });
});
