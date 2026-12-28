import { BadRequestException } from '@nestjs/common';
import { PosBillingService } from './pos-billing.service';

describe('PosBillingService - generate invoice from a saved proposal', () => {
  const user = { id: 1, name: 'Cashier', role: 'ADMIN', roleType: 'ADMIN', customerId: 1 };

  const makeDeps = (proposal: any) => {
    const invoices: any[] = [];
    const prisma: any = {
      generalSetting: {
        findUnique: jest.fn().mockResolvedValue({ companyState: 'Gujarat', companyStateCode: '24' }),
      },
      // Current catalogue price differs from the price saved on the proposal.
      product: {
        findFirst: jest.fn().mockResolvedValue({
          id: 101, name: 'Website Pack', unitPrice: 9999, stock: 10,
          taxClassification: 'TAXABLE', taxRate: 5, taxInclusive: true,
        }),
        update: jest.fn(),
      },
      customer: { findFirst: jest.fn().mockResolvedValue({ id: 10, name: 'Acme', stateCode: '24' }) },
      customerGstProfile: { findFirst: jest.fn().mockResolvedValue(null) },
      contact: { findFirst: jest.fn().mockResolvedValue({ id: 55 }) },
      invoice: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockImplementation(async () => invoices[0] || null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          const inv = { id: 901, ...data, items: data.items.create };
          invoices.push(inv);
          return inv;
        }),
      },
      employee: { findFirst: jest.fn().mockResolvedValue({ id: 3, firstName: 'Asha', lastName: 'K' }) },
      auditLog: { create: jest.fn() },
      posProposal: {
        findFirst: jest.fn().mockResolvedValue(proposal),
        update: jest.fn(),
        create: jest.fn(),
      },
      $transaction: jest.fn().mockImplementation(async (fn: any) => fn(prisma)),
    };
    return { service: new PosBillingService(prisma), prisma, invoices };
  };

  // 2 x 1000, 100 line discount, 10% bill discount, 18% IGST, 50 extra charges.
  const proposal = (over: any = {}) => ({
    id: 7,
    proposalNumber: 'POS-PROP-7',
    status: 'SENT',
    linkedCustomerId: 10,
    assignedEmployeeId: 3,
    leadId: null,
    discountType: 'PERCENTAGE',
    discountValue: 10,
    netTotal: 2067.8,
    items: [
      {
        planId: null, planName: 'Website Pack', planType: 'ONE_TIME', quantity: 2, unitPrice: 1000,
        planSnapshot: {
          productId: 101, discount: 100, totalDiscount: 290, taxableAmount: 1710,
          taxClassification: 'TAXABLE', taxPct: 18, taxAmount: 307.8, igstAmount: 307.8,
          extraCharges: 50,
        },
      },
      {
        planId: null, planName: 'Custom Setup', planType: 'ONE_TIME', quantity: 1, unitPrice: 0,
        planSnapshot: { taxClassification: 'TAXABLE', taxPct: 0, taxAmount: 0 },
      },
    ],
    ...over,
  });

  it('keeps saved prices, discounts, IGST and extra charges and links the invoice', async () => {
    const { service, prisma, invoices } = makeDeps(proposal());
    await service.generateInvoiceFromProposal(7, user);

    expect(invoices[0]).toMatchObject({
      posProposalId: 7, proposalRef: 'POS-PROP-7', totalAmount: 2067.8, taxAmount: 307.8,
      igstAmount: 307.8, extraCharges: 50, paidAmount: 0, status: 'PENDING', assignedEmployeeId: 3,
    });
    expect(invoices[0].items[0].unitPrice).toBe(1000);
    expect(invoices[0].items).toHaveLength(2);
    expect(prisma.posProposal.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'CONVERTED', linkedCustomerId: 10 } }),
    );
    expect(prisma.posProposal.create).not.toHaveBeenCalled();
  });

  it('returns the existing invoice on a second click', async () => {
    const { service, invoices } = makeDeps(proposal());
    await service.generateInvoiceFromProposal(7, user);
    const again: any = await service.generateInvoiceFromProposal(7, user);
    expect(again.alreadyExists).toBe(true);
    expect(again.invoice.id).toBe(901);
    expect(invoices).toHaveLength(1);
  });

  it('refuses closed proposals', async () => {
    const { service, invoices } = makeDeps(proposal({ status: 'REJECTED' }));
    await expect(service.generateInvoiceFromProposal(7, user)).rejects.toThrow(BadRequestException);
    expect(invoices).toHaveLength(0);
  });

  it('creates nothing when the total would differ from the proposal', async () => {
    const { service, invoices } = makeDeps(proposal({ netTotal: 1500 }));
    await expect(service.generateInvoiceFromProposal(7, user)).rejects.toThrow('does not match');
    expect(invoices).toHaveLength(0);
  });
});
