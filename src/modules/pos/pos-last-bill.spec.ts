import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PosBillingService } from './pos-billing.service';

describe('PosBillingService - Last Bill Information', () => {
  const adminUser = { id: 1, name: 'Cashier', role: 'ADMIN', roleType: 'ADMIN', customerId: 1 };

  const makeDeps = (overrides: Record<string, any> = {}) => {
    const customers: Record<number, any> = {
      10: { id: 10, name: 'Customer A', companyName: 'Shreelaxmihall', phone: '+919876543210' },
      20: { id: 20, name: 'Customer B', companyName: 'No Bill Co', phone: '+919111111111' },
      30: { id: 30, name: 'Customer C', companyName: 'No Phone Co', phone: null },
    };

    const invoicesByCustomer: Record<number, any> = {
      10: {
        id: 701,
        invoiceNo: 'INV-2026-0001',
        customerId: 10,
        issueDate: new Date('2026-12-28T10:00:00Z'),
        totalAmount: 2598,
        paidAmount: 2598,
        balanceAmount: 0,
        status: 'PAID',
        isGstInvoice: false,
        customer: customers[10],
        contact: null,
        items: [],
        communicationLogs: [{ status: 'SENT', sentAt: new Date(), providerMessageId: 'wamid.123' }],
      },
      30: {
        id: 702,
        invoiceNo: 'INV-2026-0002',
        customerId: 30,
        issueDate: new Date('2026-12-28T11:00:00Z'),
        totalAmount: 1500,
        paidAmount: 0,
        balanceAmount: 1500,
        status: 'PENDING',
        isGstInvoice: false,
        customer: customers[30],
        contact: null,
        items: [],
        communicationLogs: [],
      },
    };

    const prisma: any = {
      customer: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => customers[where.id] || null),
      },
      lead: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      invoice: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
          const cid = where?.OR?.[0]?.customerId;
          return invoicesByCustomer[cid] || null;
        }),
      },
      invoiceCommunicationLog: {
        create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 1, ...data })),
      },
    };

    const invoiceService: any = {
      downloadInvoicePdf: jest.fn().mockResolvedValue(undefined),
      generateInvoicePdfBuffer: jest.fn().mockResolvedValue(Buffer.from('%PDF-1.4 invoice')),
    };

    const whatsappService: any = {
      sendDocumentMessage: jest.fn().mockResolvedValue(
        overrides.waResponse || { success: true, messageId: 'wamid.999' },
      ),
    };

    const auditLogService: any = {
      create: jest.fn().mockResolvedValue({}),
    };

    const service = new PosBillingService(
      prisma,
      undefined,
      invoiceService,
      undefined,
      whatsappService,
      auditLogService,
    );

    return { service, prisma, invoiceService, whatsappService, auditLogService };
  };

  it('returns latest issued bill for a customer with existing bill', async () => {
    const { service } = makeDeps();
    const res = await service.getCustomerLastBill(10, 'CUSTOMER', adminUser);
    expect(res.data?.invoiceNo).toBe('INV-2026-0001');
    expect(res.data?.totalAmount).toBe(2598);
    expect(res.data?.whatsappDeliveryStatus).toBe('SENT');
  });

  it('returns null when customer has no previous bill', async () => {
    const { service } = makeDeps();
    const res = await service.getCustomerLastBill(20, 'CUSTOMER', adminUser);
    expect(res.data).toBeNull();
  });

  it('streams PDF and logs PRINT audit event', async () => {
    const { service, invoiceService, auditLogService } = makeDeps();
    const fakeRes: any = {};
    await service.downloadCustomerLastBillPdf(10, 'CUSTOMER', 701, adminUser, fakeRes);
    expect(invoiceService.downloadInvoicePdf).toHaveBeenCalledWith('10', '701', adminUser, fakeRes);
    expect(auditLogService.create).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'PRINT', entityId: '701' }),
    );
  });

  it('resends invoice PDF via WhatsApp and records communication log + audit event', async () => {
    const { service, whatsappService, prisma, auditLogService } = makeDeps();
    const res = await service.resendCustomerLastBillWhatsapp(
      10,
      { invoiceId: 701, kind: 'CUSTOMER' },
      adminUser,
    );
    expect(res.data.status).toBe('SENT');
    expect(res.data.providerMessageId).toBe('wamid.999');
    expect(whatsappService.sendDocumentMessage).toHaveBeenCalledTimes(1);
    expect(prisma.invoiceCommunicationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ channel: 'WHATSAPP', status: 'SENT', providerMessageId: 'wamid.999' }),
      }),
    );
    expect(auditLogService.create).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'RESEND_WHATSAPP', status: 'SUCCESS' }),
    );
  });

  it('rejects WhatsApp resend when customer has no registered mobile number', async () => {
    const { service } = makeDeps();
    await expect(
      service.resendCustomerLastBillWhatsapp(30, { invoiceId: 702 }, adminUser),
    ).rejects.toThrow(BadRequestException);
  });

  it('throws and logs FAILED when WhatsApp provider rejects delivery', async () => {
    const { service, prisma, auditLogService } = makeDeps({
      waResponse: { success: false, error: 'META_API_ERROR' },
    });
    await expect(
      service.resendCustomerLastBillWhatsapp(10, { invoiceId: 701 }, adminUser),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.invoiceCommunicationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'FAILED' }) }),
    );
    expect(auditLogService.create).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'RESEND_WHATSAPP', status: 'FAILED' }),
    );
  });

  it('rejects unauthorized non-admin/staff user', async () => {
    const { service } = makeDeps();
    await expect(
      service.getCustomerLastBill(10, 'CUSTOMER', { id: 99, role: 'CUSTOMER', roleType: 'CUSTOMER' }),
    ).rejects.toThrow(ForbiddenException);
  });
});
