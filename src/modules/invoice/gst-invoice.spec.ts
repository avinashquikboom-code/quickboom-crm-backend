import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { GstInvoiceService } from './gst-invoice.service';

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
          gstin: '24ABCDE1234F1Z5',
        }),
        update: jest.fn().mockResolvedValue({}),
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
        customerGstin: '27ABCDE1234F1Z5',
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
