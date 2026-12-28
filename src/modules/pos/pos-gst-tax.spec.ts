import { BadRequestException } from '@nestjs/common';
import { PosBillingService } from './pos-billing.service';
import { InvoiceService } from '../invoice/invoice.service';
import { computeGstinChecksumChar } from '../invoice/gstin.util';

const validGstin = (first14: string) => `${first14}${computeGstinChecksumChar(first14)}`;

describe('PosBillingService - GST Configuration & Tax Preview', () => {
  const adminUser = { id: 1, name: 'Cashier', role: 'ADMIN', roleType: 'ADMIN', customerId: 1 };

  const makeDeps = () => {
    const generalSetting = {
      id: 1,
      singletonKey: 'DEFAULT',
      companyLegalName: 'QuikBoom Marketing Pvt Ltd',
      companyGstin: validGstin('24AABCU9603R1Z'),
      companyState: 'Gujarat',
      companyStateCode: '24',
      companyAddress: 'Vadodara, Gujarat',
      defaultSacCode: '998311',
    };

    const customers: Record<number, any> = {
      10: {
        id: 10,
        name: 'Gujarat Buyer',
        companyName: 'Shreelaxmihall',
        state: 'Gujarat',
        stateCode: '24',
        gstin: '24AHXPS1640L1ZR',
      },
      20: {
        id: 20,
        name: 'Maharashtra Buyer',
        companyName: 'Mumbai Co',
        state: 'Maharashtra',
        stateCode: '27',
        gstin: validGstin('27AABCU9603R1Z'),
      },
    };

    const prisma: any = {
      generalSetting: {
        findUnique: jest.fn().mockResolvedValue(generalSetting),
      },
      product: {
        findMany: jest.fn().mockResolvedValue([{ taxRate: 5 }, { taxRate: 12 }, { taxRate: 18 }]),
        findFirst: jest.fn().mockResolvedValue({ id: 1, taxRate: 12 }),
      },
      customer: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => customers[where.id] || null),
      },
      customerGstProfile: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    const service = new PosBillingService(prisma);
    return { service, prisma };
  };

  it('returns supplier tax config and distinct DB product GST slabs', async () => {
    const { service } = makeDeps();
    const res = await service.getTaxConfig(adminUser);
    expect(res.data.isCompanyGstConfigured).toBe(true);
    expect(res.data.supplier.companyStateCode).toBe('24');
    expect(res.data.gstRates).toEqual([0, 5, 12, 18, 28]);
  });

  it('calculates intra-state CGST + SGST (9% + 9%) on ₹10,000 taxable amount', async () => {
    const { service } = makeDeps();
    const res = await service.previewTax(
      {
        customerId: 10,
        gstEnabled: true,
        gstRate: 18,
        items: [{ name: 'Consulting', qty: 1, price: 10000 }],
      },
      adminUser,
    );
    expect(res.data.taxType).toBe('CGST_SGST');
    expect(res.data.taxableAmount).toBe(10000);
    expect(res.data.cgstAmount).toBe(900);
    expect(res.data.sgstAmount).toBe(900);
    expect(res.data.igstAmount).toBe(0);
    expect(res.data.totalTax).toBe(1800);
    expect(res.data.grandTotal).toBe(11800);
  });

  it('calculates inter-state IGST (18%) when customer state code differs from supplier', async () => {
    const { service } = makeDeps();
    const res = await service.previewTax(
      {
        customerId: 20,
        gstEnabled: true,
        gstRate: 18,
        items: [{ name: 'Consulting', qty: 1, price: 10000 }],
      },
      adminUser,
    );
    expect(res.data.taxType).toBe('IGST');
    expect(res.data.cgstAmount).toBe(0);
    expect(res.data.sgstAmount).toBe(0);
    expect(res.data.igstAmount).toBe(1800);
    expect(res.data.grandTotal).toBe(11800);
  });

  it('extracts tax without double-charging when taxInclusive is true', async () => {
    const { service } = makeDeps();
    const res = await service.previewTax(
      {
        customerId: 10,
        gstEnabled: true,
        taxInclusive: true,
        gstRate: 18,
        items: [{ name: 'Inclusive Pack', qty: 1, price: 11800 }],
      },
      adminUser,
    );
    expect(res.data.taxableAmount).toBe(10000);
    expect(res.data.totalTax).toBe(1800);
    expect(res.data.grandTotal).toBe(11800);
  });

  it('returns zero tax when gstEnabled is false or taxType is EXEMPT', async () => {
    const { service } = makeDeps();
    const res = await service.previewTax(
      {
        customerId: 10,
        gstEnabled: false,
        gstRate: 18,
        items: [{ name: 'Exempt Service', qty: 1, price: 5000 }],
      },
      adminUser,
    );
    expect(res.data.taxType).toBe('EXEMPT');
    expect(res.data.totalTax).toBe(0);
    expect(res.data.grandTotal).toBe(5000);
  });

  it('rejects invalid GSTIN in tax preview', async () => {
    const { service } = makeDeps();
    await expect(
      service.previewTax(
        {
          customerGstin: 'BAD-GSTIN',
          items: [{ name: 'Test', qty: 1, price: 1000 }],
        },
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('PosBillingService - Automatic GST Applicability & Dynamic Discounts', () => {
  const adminUser = { id: 1, name: 'Cashier', role: 'ADMIN', roleType: 'ADMIN', customerId: 1 };

  const makeAutoDeps = () => {
    const now = Date.now();
    const products: Record<number, any> = {
      1: {
        id: 1,
        name: 'Taxable Design Pack',
        sku: 'DSG-01',
        unitPrice: 10000,
        taxClassification: 'TAXABLE',
        taxRate: 18,
        taxInclusive: false,
        sacHsnCode: '998311',
        discountIsActive: true,
        discountType: 'PERCENTAGE',
        discountValue: 10,
        discountStartsAt: new Date(now - 86400000),
        discountEndsAt: new Date(now + 86400000),
      },
      2: {
        id: 2,
        name: 'Exempt Training Service',
        sku: 'TRN-01',
        unitPrice: 2000,
        taxClassification: 'EXEMPT',
        taxRate: 18,
        taxInclusive: false,
        sacHsnCode: '999293',
        discountIsActive: false,
      },
      3: {
        id: 3,
        name: 'Expired Promo Product',
        sku: 'EXP-01',
        unitPrice: 5000,
        taxClassification: 'TAXABLE',
        taxRate: 12,
        taxInclusive: false,
        discountIsActive: true,
        discountType: 'FLAT',
        discountValue: 500,
        discountStartsAt: new Date(now - 10 * 86400000),
        discountEndsAt: new Date(now - 2 * 86400000), // expired
      },
    };

    const prisma: any = {
      generalSetting: {
        findUnique: jest.fn().mockResolvedValue({
          singletonKey: 'DEFAULT',
          companyLegalName: 'QuikBoom Pvt Ltd',
          companyState: 'Gujarat',
          companyStateCode: '24',
        }),
      },
      product: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => products[where.id] || null),
      },
      plan: { findFirst: jest.fn().mockResolvedValue(null) },
      customer: { findFirst: jest.fn().mockResolvedValue(null) },
      customerGstProfile: { findFirst: jest.fn().mockResolvedValue(null) },
    };

    const service = new PosBillingService(prisma);
    return { service };
  };

  it('fetches product pricing with automatic discount and GST classification', async () => {
    const { service } = makeAutoDeps();
    const p1 = await service.getProductPricing(1, 'PRODUCT', adminUser);
    expect(p1.data.taxClassification).toBe('TAXABLE');
    expect(p1.data.taxRate).toBe(18);
    expect(p1.data.automaticDiscount).toEqual({ amount: 1000, type: 'PERCENTAGE', value: 10 });

    const p2 = await service.getProductPricing(2, 'PRODUCT', adminUser);
    expect(p2.data.taxClassification).toBe('EXEMPT');
    expect(p2.data.gstApplicable).toBe(false);
    expect(p2.data.taxRate).toBe(0);
  });

  it('calculates mixed bill (Taxable 18% with 10% auto discount + Exempt 0%) and ignores expired discounts', async () => {
    const { service } = makeAutoDeps();
    const res = await service.previewBilling(
      {
        gstEnabled: true,
        items: [
          { productId: 1, name: 'Taxable Design Pack', qty: 1, price: 10000 },
          { productId: 2, name: 'Exempt Training Service', qty: 1, price: 2000 },
          { productId: 3, name: 'Expired Promo Product', qty: 1, price: 5000 },
        ],
      },
      adminUser,
    );

    expect(res.data.originalSubtotal).toBe(17000);
    // Only product 1 gets 10% (1000); product 3 expired so 0
    expect(res.data.discount).toBe(1000);
    // Product 1: 9000 taxable @18% = 1620; Product 2: 2000 exempt @0% = 0; Product 3: 5000 taxable @12% = 600
    expect(res.data.gstApplicableAmount).toBe(14000);
    expect(res.data.exemptAmount).toBe(2000);
    expect(res.data.totalTax).toBe(2220);
    expect(res.data.grandTotal).toBe(18220);
  });

  it('interprets item manual discount as percentage when discountType is PERCENTAGE and rupees when FLAT', async () => {
    const { service } = makeAutoDeps();

    const pctRes = await service.previewBilling(
      {
        gstEnabled: false,
        discountType: 'PERCENTAGE',
        items: [
          { name: 'Custom Plan', qty: 1, price: 9999, discount: 50, manualOverride: true },
        ],
      },
      adminUser,
    );
    expect(pctRes.data.originalSubtotal).toBe(9999);
    expect(pctRes.data.discount).toBe(4999.5);
    expect(pctRes.data.roundOff).toBe(0);
    expect(pctRes.data.grandTotal).toBe(4999.5);

    const flatRes = await service.previewBilling(
      {
        gstEnabled: false,
        discountType: 'FLAT',
        items: [
          { name: 'Custom Plan', qty: 1, price: 9999, discount: 50, manualOverride: true },
        ],
      },
      adminUser,
    );
    expect(flatRes.data.originalSubtotal).toBe(9999);
    expect(flatRes.data.discount).toBe(50);
    expect(flatRes.data.grandTotal).toBe(9949);

    await expect(
      service.previewBilling(
        {
          gstEnabled: false,
          discountType: 'PERCENTAGE',
          items: [
            { name: 'Custom Plan', qty: 1, price: 9999, discount: 150, manualOverride: true },
          ],
        },
        adminUser,
      ),
    ).rejects.toThrow('Percentage discount cannot exceed 100%.');
  });
});

describe('PosBillingService - Discount, GST & Final Payable Synchronization', () => {
  const adminUser = { id: 1, name: 'Cashier', role: 'ADMIN', roleType: 'ADMIN', customerId: 1 };

  const makeSyncDeps = () => {
    const createdInvoices: any[] = [];
    const createdProposals: any[] = [];
    const prisma: any = {
      generalSetting: {
        findUnique: jest.fn().mockResolvedValue({
          singletonKey: 'DEFAULT',
          companyLegalName: 'QuikBoom Pvt Ltd',
          companyState: 'Gujarat',
          companyStateCode: '24',
          defaultSacCode: '998311',
        }),
      },
      product: {
        findFirst: jest.fn().mockResolvedValue({
          id: 101,
          name: 'Website Pack',
          sku: 'WEB-01',
          unitPrice: 9999,
          stock: 10,
          taxClassification: 'TAXABLE',
          taxRate: 18,
          taxInclusive: true,
          sacHsnCode: '998311',
        }),
        update: jest.fn().mockResolvedValue({ id: 101, stock: 9 }),
      },
      plan: {
        findFirst: jest.fn().mockResolvedValue({
          id: 201,
          name: 'Growth Plan',
          code: 'GROWTH',
          monthlyPrice: 9999,
          taxClassification: 'TAXABLE',
          taxRate: 18,
          taxInclusive: true,
          sacHsnCode: '998311',
        }),
      },
      customer: {
        findFirst: jest.fn().mockResolvedValue({
          id: 10,
          name: 'Acme Store',
          companyName: 'Acme Store',
          state: 'Gujarat',
          stateCode: '24',
          phone: '9999999999',
          email: 'acme@example.com',
          isActive: true,
        }),
        findUnique: jest.fn().mockResolvedValue({
          id: 10,
          name: 'Acme Store',
          companyName: 'Acme Store',
          isActive: true,
          deletedAt: null,
        }),
      },
      customerGstProfile: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      contact: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 55 }),
      },
      invoice: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          const inv = { id: 901 + createdInvoices.length, ...data, items: data.items?.create || [] };
          createdInvoices.push(inv);
          return inv;
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      invoicePayment: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      customerNotification: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      posProposal: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          const prop = { id: 801 + createdProposals.length, ...data };
          createdProposals.push(prop);
          return prop;
        }),
      },
      subscription: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 701 }),
        update: jest.fn().mockResolvedValue({ id: 701 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      customerSubscription: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 701, status: 'PENDING' }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      lead: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn().mockImplementation(async (fn: any) => fn(prisma)),
    };

    const service = new PosBillingService(prisma);
    return { service, prisma, createdInvoices, createdProposals };
  };

  it('1. ₹9,999 with 10% bill-level discount and 18% inclusive GST reconciles to ₹8,999.10', async () => {
    const { service } = makeSyncDeps();
    const res = await service.previewBilling(
      {
        gstEnabled: true,
        taxType: 'CGST_SGST',
        taxInclusive: true,
        discountType: 'PERCENTAGE',
        discountValue: 10,
        items: [
          {
            name: 'Basic Plan',
            qty: 1,
            price: 9999,
            discount: 0,
            taxClassification: 'TAXABLE',
            taxInclusive: true,
            taxPct: 18,
          },
        ],
      },
      adminUser,
    );

    expect(res.data.originalSubtotal).toBe(9999);
    expect(res.data.discount).toBe(999.9);
    expect(res.data.items[0].billDiscountShare).toBe(999.9);
    expect(res.data.items[0].totalDiscount).toBe(999.9);
    expect(res.data.items[0].total).toBe(8999.1);
    expect(res.data.taxableAmount).toBe(7626.36);
    expect(res.data.cgstAmount).toBe(686.37);
    expect(res.data.sgstAmount).toBe(686.37);
    expect(res.data.totalTax).toBe(1372.74);
    expect(res.data.roundOff).toBe(0);
    expect(res.data.grandTotal).toBe(8999.1);
    expect(
      Math.round((res.data.taxableAmount + res.data.cgstAmount + res.data.sgstAmount) * 100),
    ).toBe(Math.round(res.data.grandTotal * 100));
  });

  it('2. ₹9,999 with ₹50 fixed discount', async () => {
    const { service } = makeSyncDeps();
    const res = await service.previewBilling(
      {
        gstEnabled: false,
        discountType: 'FLAT',
        discountValue: 50,
        items: [{ name: 'Basic Plan', qty: 1, price: 9999, discount: 0 }],
      },
      adminUser,
    );
    expect(res.data.discount).toBe(50);
    expect(res.data.grandTotal).toBe(9949);
  });

  it('3 & 4. Multiple items with percentage discounts and different GST rates', async () => {
    const { service } = makeSyncDeps();
    const res = await service.previewBilling(
      {
        gstEnabled: true,
        taxType: 'CGST_SGST',
        taxInclusive: false,
        discountType: 'PERCENTAGE',
        discountValue: 0,
        items: [
          { name: 'Item A', qty: 1, price: 1000, discount: 10, discountType: 'PERCENTAGE', manualOverride: true, taxPct: 18 },
          { name: 'Item B', qty: 2, price: 500, discount: 20, discountType: 'PERCENTAGE', manualOverride: true, taxPct: 5 },
        ],
      },
      adminUser,
    );
    // Item A: 1000 - 100 = 900 @18% = 162 -> 1062
    // Item B: 1000 - 200 = 800 @5% = 40 -> 840
    expect(res.data.discount).toBe(300);
    expect(res.data.taxableAmount).toBe(1700);
    expect(res.data.totalTax).toBe(202);
    expect(res.data.grandTotal).toBe(1902);
  });

  it('5. Item-level plus bill-level discounts stack cleanly without double counting', async () => {
    const { service } = makeSyncDeps();
    const res = await service.previewBilling(
      {
        gstEnabled: false,
        discountType: 'PERCENTAGE',
        discountValue: 10,
        items: [
          { name: 'Item A', qty: 1, price: 1000, discount: 10, discountType: 'PERCENTAGE', manualOverride: true },
        ],
      },
      adminUser,
    );
    // 1000 -> 10% item (100) -> 900 -> 10% bill (90) -> 810
    expect(res.data.discount).toBe(190);
    expect(res.data.items[0].discount).toBe(100);
    expect(res.data.items[0].billDiscountShare).toBe(90);
    expect(res.data.items[0].totalDiscount).toBe(190);
    expect(res.data.grandTotal).toBe(810);
  });

  it('6, 7, 8, 9, 10. Tax-exclusive, tax-inclusive, zero discount, exempt, extra charges & round-off', async () => {
    const { service } = makeSyncDeps();

    const excl = await service.previewBilling(
      {
        gstEnabled: true,
        taxInclusive: false,
        items: [{ name: 'Svc', qty: 1, price: 1000, taxPct: 18 }],
      },
      adminUser,
    );
    expect(excl.data.taxableAmount).toBe(1000);
    expect(excl.data.totalTax).toBe(180);
    expect(excl.data.grandTotal).toBe(1180);

    const exempt = await service.previewBilling(
      {
        gstEnabled: false,
        extraCharges: 50.25,
        autoRoundOff: true,
        items: [{ name: 'Svc', qty: 1, price: 1000, taxPct: 18 }],
      },
      adminUser,
    );
    expect(exempt.data.totalTax).toBe(0);
    expect(exempt.data.extraCharges).toBe(50.25);
    expect(exempt.data.roundOff).toBe(-0.25);
    expect(exempt.data.grandTotal).toBe(1050);
  });

  it('11 & 12. Complete Sale and Send Plan to Customer persist exact ₹8,999.10 totals', async () => {
    const { service, createdInvoices, createdProposals } = makeSyncDeps();

    await service.createBill(
      {
        customerId: 10,
        gstEnabled: true,
        taxType: 'CGST_SGST',
        taxInclusive: true,
        discountType: 'PERCENTAGE',
        discountValue: 10,
        paymentMethod: 'CASH',
        paidAmount: 8999.1,
        items: [{ productId: 101, name: 'Website Pack', qty: 1, price: 9999, discount: 0, taxPct: 18, taxInclusive: true }],
      },
      adminUser,
    );
    expect(createdInvoices[0].discount).toBe(999.9);
    expect(createdInvoices[0].totalAmount).toBe(8999.1);
    expect(createdInvoices[0].roundOff).toBe(0);
    expect(createdInvoices[0].taxAmount).toBe(1372.74);

    await service.createBill(
      {
        customerId: 10,
        gstEnabled: true,
        taxType: 'CGST_SGST',
        taxInclusive: true,
        discountType: 'PERCENTAGE',
        discountValue: 10,
        paymentMethod: 'PAY_LATER',
        paidAmount: 0,
        items: [{ planId: 201, name: 'Growth Plan', cycle: 'MONTHLY', qty: 1, price: 9999, discount: 0, taxPct: 18, taxInclusive: true }],
      },
      adminUser,
    );
    expect(createdInvoices[1].discount).toBe(999.9);
    expect(createdInvoices[1].totalAmount).toBe(8999.1);
    expect(createdProposals[0].discountType).toBe('PERCENTAGE');
    expect(createdProposals[0].discountValue).toBe(10);
    expect(createdProposals[0].discountAmount).toBe(999.9);
    expect(createdProposals[0].netTotal).toBe(8999.1);
  });

  it('13. Multi-plan and custom Add Row items are all persisted in PosProposalItem in order', async () => {
    const { service, createdProposals } = makeSyncDeps();
    await service.createBill(
      {
        customerId: 10,
        gstEnabled: true,
        taxType: 'CGST_SGST',
        taxInclusive: true,
        discountType: 'FLAT',
        discountValue: 0,
        paymentMethod: 'PAY_LATER',
        paidAmount: 0,
        items: [
          { planId: 201, name: 'Premium Package', cycle: 'MONTHLY', qty: 1, price: 25999, discount: 0, taxPct: 18, taxInclusive: true },
          { planId: 201, name: 'Basic Package', cycle: 'MONTHLY', qty: 1, price: 9999, discount: 0, taxPct: 18, taxInclusive: true },
          { name: 'Custom Onboarding', description: 'Setup & training', cycle: 'ONE_TIME', qty: 1, price: 2000, discount: 0, taxPct: 18, taxInclusive: true },
        ],
      },
      adminUser,
    );

    expect(createdProposals).toHaveLength(1);
    const propItems = createdProposals[0].items.create;
    expect(propItems).toHaveLength(3);
    expect(propItems.map((i: any) => i.planName)).toEqual([
      'Premium Package',
      'Basic Package',
      'Custom Onboarding',
    ]);
    expect(propItems[2].planId).toBeNull();
    expect(propItems[2].planSnapshot.description).toBe('Setup & training');
    expect(propItems[2].planSnapshot.itemType).toBe('CUSTOM');
    expect(createdProposals[0].netTotal).toBe(37998);
  });

  it('14. getCustomerProposals & getCustomerPaymentHistory return scoped, verified records', async () => {
    const mockPrisma: any = {
      customer: {
        findFirst: jest.fn().mockResolvedValue({ id: 10, leadId: 50 }),
      },
      lead: { findFirst: jest.fn().mockResolvedValue({ id: 50, convertedCustomerId: 10 }) },
      posProposal: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            proposalNumber: 'POS-PROP-2026-001',
            linkedCustomerId: 10,
            leadId: 50,
            posDate: new Date('2026-12-20'),
            subtotal: 10000,
            discountAmount: 1000,
            netTotal: 9000,
            status: 'SENT',
            items: [
              {
                id: 11,
                planId: 201,
                planName: 'Basic Plan',
                planType: 'MONTHLY',
                quantity: 1,
                unitPrice: 10000,
                lineTotal: 9000,
                planSnapshot: { invoiceId: 501, taxAmount: 1372.88, totalDiscount: 1000 },
              },
            ],
          },
          {
            id: 2,
            proposalNumber: 'POS-PROP-2026-002',
            linkedCustomerId: 10,
            leadId: 50,
            posDate: new Date('2026-12-10'),
            subtotal: 5000,
            discountAmount: 0,
            netTotal: 5000,
            status: 'EXPIRED',
            items: [
              {
                id: 12,
                planId: null,
                planName: 'Custom Setup',
                planType: 'ONE_TIME',
                quantity: 1,
                unitPrice: 5000,
                lineTotal: 5000,
                planSnapshot: { invoiceId: 502 },
              },
            ],
          },
        ]),
      },
      leadPlanProposal: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 3,
            leadId: 50,
            planId: 201,
            planName: 'CRM Proposal',
            proposalType: 'DEFAULT',
            planPrice: 12000,
            discount: 2000,
            status: 'ACCEPTED',
            createdAt: new Date('2026-12-15'),
          },
        ]),
      },
      invoice: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 501,
            invoiceNo: 'INV-501',
            issueDate: new Date('2026-12-20'),
            dueDate: new Date('2026-12-30'),
            totalAmount: 9000,
            payments: [
              { id: 1, amount: 4500, status: 'SUCCESS', paymentMethod: 'UPI', referenceNo: 'UTR-1', paymentDate: new Date('2026-12-21') },
              { id: 2, amount: 4500, status: 'FAILED', paymentMethod: 'UPI', referenceNo: 'UTR-FAIL', paymentDate: new Date('2026-12-22') },
              { id: 3, amount: 1000, status: 'PENDING', paymentMethod: 'CASH', referenceNo: 'PEND-1', paymentDate: new Date('2026-12-23') },
            ],
            salesReturns: [],
          },
          {
            id: 502,
            invoiceNo: 'INV-502',
            issueDate: new Date('2026-12-10'),
            dueDate: new Date('2026-12-15'),
            totalAmount: 5000,
            payments: [
              { id: 4, amount: 5000, status: 'SUCCESS', paymentMethod: 'CARD', referenceNo: 'TXN-502', paymentDate: new Date('2026-12-10') },
            ],
            salesReturns: [{ refundAmount: 5000 }],
          },
        ]),
      },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    };

    const svc = new PosBillingService(mockPrisma);

    const propsRes = await svc.getCustomerProposals(10, { kind: 'CUSTOMER' }, adminUser);
    expect(propsRes.total).toBe(3);
    expect(propsRes.items[0].proposalNumber).toBe('POS-PROP-2026-001');
    expect(propsRes.items[0].proposalStatus).toBe('PENDING');
    expect(propsRes.items[0].paymentStatus).toBe('PARTIALLY_PAID');
    expect(propsRes.items[0].amountPaid).toBe(4500);
    expect(propsRes.items[0].outstandingAmount).toBe(4500);

    const histRes = await svc.getCustomerPaymentHistory(10, { kind: 'CUSTOMER' }, adminUser);
    expect(histRes.summary).toEqual({
      totalInvoiced: 14000,
      totalPaid: 4500,
      totalOutstanding: 9500,
      invoiceCount: 2,
    });
    expect(histRes.items[0].paymentStatus).toBe('PARTIALLY_PAID');
    expect(histRes.items[0].relatedProposalNumber).toBe('POS-PROP-2026-001');
    expect(histRes.items[1].paymentStatus).toBe('REFUNDED');
    expect(histRes.items[1].amountPaid).toBe(0);
    expect(histRes.items[1].outstandingAmount).toBe(5000);
  });

  it('15. getCustomerLastBill resolves latest invoice across Customer and Lead links', async () => {
    const mockPrisma: any = {
      customer: {
        findFirst: jest.fn().mockResolvedValue({
          id: 10,
          name: 'Acme Store',
          companyName: 'Acme Store',
          phone: '9999999999',
          leadId: 50,
          deletedAt: null,
          isDeleted: false,
        }),
      },
      lead: {
        findFirst: jest.fn().mockResolvedValue({
          id: 50,
          name: 'Acme Lead',
          phone: '9999999999',
          deletedAt: null,
        }),
      },
      invoice: {
        findFirst: jest.fn().mockResolvedValue({
          id: 501,
          invoiceNo: 'INV-501',
          issueDate: new Date('2026-12-20'),
          totalAmount: 9000,
          paidAmount: 4500,
          balanceAmount: 4500,
          status: 'PARTIALLY_PAID',
          isGstInvoice: true,
          customerId: 10,
          customer: { companyName: 'Acme Store', phone: '9999999999' },
          communicationLogs: [],
        }),
      },
    };

    const svc = new PosBillingService(mockPrisma);
    const res = await svc.getCustomerLastBill(10, 'CUSTOMER', adminUser);
    expect(res.data).toMatchObject({
      invoiceId: 501,
      invoiceNo: 'INV-501',
      totalAmount: 9000,
      paidAmount: 4500,
      balanceAmount: 4500,
      customerPhone: '9999999999',
    });
    expect(mockPrisma.invoice.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ customerId: 10 }, { leadId: 50 }],
        }),
      }),
    );
  });

  it('16. downloadCustomerLastBillPdf falls back from incomplete GST config 400, returns 404 when missing, and 500 on PDF failure', async () => {
    const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF');
    const mockPrisma: any = {
      customer: {
        findFirst: jest.fn().mockResolvedValue({
          id: 122,
          name: 'Test Customer',
          leadId: null,
          deletedAt: null,
          isDeleted: false,
        }),
      },
      lead: { findFirst: jest.fn().mockResolvedValue(null) },
      invoice: {
        findFirst: jest.fn().mockResolvedValue({
          id: 700,
          invoiceNo: 'INV-700',
          isGstInvoice: true,
          customerId: 122,
          items: [],
          customer: { id: 122, name: 'Test Customer' },
          communicationLogs: [],
        }),
      },
    };
    const mockInvoiceService: any = {
      generateInvoicePdfBuffer: jest.fn().mockResolvedValue(fakePdf),
    };
    const mockGstInvoiceService: any = {
      downloadGstInvoicePdf: jest
        .fn()
        .mockRejectedValue(new BadRequestException('Company GST configuration is incomplete.')),
    };
    const mockRes: any = {
      headersSent: false,
      setHeader: jest.fn(),
      end: jest.fn(),
    };

    const svc = new PosBillingService(
      mockPrisma,
      undefined,
      mockInvoiceService,
      mockGstInvoiceService,
    );

    await svc.downloadCustomerLastBillPdf(122, 'CUSTOMER', 700, adminUser, mockRes);
    expect(mockRes.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
    expect(mockRes.end).toHaveBeenCalledWith(fakePdf);

    // Genuine PDF failure -> HTTP 500 (not 400)
    mockInvoiceService.generateInvoicePdfBuffer.mockRejectedValueOnce(new Error('Font load failed'));
    await expect(
      svc.downloadCustomerLastBillPdf(122, 'CUSTOMER', 700, adminUser, mockRes),
    ).rejects.toThrow('Font load failed');

    // No invoice -> HTTP 404
    mockPrisma.invoice.findFirst.mockResolvedValueOnce(null);
    await expect(
      svc.downloadCustomerLastBillPdf(122, 'CUSTOMER', undefined, adminUser, mockRes),
    ).rejects.toThrow('No previous bill available for this customer.');
  });

  it('17. InvoiceService.generateInvoicePdfBuffer renders 1, 2, 5, and 10 separate package rows with pagination', async () => {
    const invSvc = new InvoiceService({} as any, {} as any, {} as any);

    const makeItems = (count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const qty = (idx % 3) + 1;
        const unitPrice = 5000 + idx * 1000;
        const discount = idx % 2 === 0 ? 500 : 0;
        const taxRate = idx % 2 === 0 ? 18 : 12;
        const taxable = qty * unitPrice - discount;
        const taxAmount = Math.round((taxable * taxRate) / 100);
        return {
          id: idx + 1,
          itemName: `Package #${idx + 1}`,
          sacHsnCode: '998311',
          quantity: qty,
          unitPrice,
          discount,
          taxRate,
          taxAmount,
          billingCycle: 'MONTHLY',
          total: taxable + taxAmount,
        };
      });

    for (const count of [1, 2, 5, 10]) {
      const items = makeItems(count);
      const subTotal = items.reduce((s, i) => s + i.unitPrice * i.quantity, 0);
      const discount = items.reduce((s, i) => s + i.discount, 0);
      const taxAmount = items.reduce((s, i) => s + i.taxAmount, 0);
      const totalAmount = subTotal - discount + taxAmount;
      const paidAmount = Math.round(totalAmount * 0.5);

      const buf = await invSvc.generateInvoicePdfBuffer(
        {
          id: 900 + count,
          invoiceNo: `INV-MULTI-${count}`,
          issueDate: new Date('2026-12-28'),
          dueDate: new Date('2027-01-28'),
          status: 'PARTIALLY_PAID',
          planName: items.map((i) => i.itemName).join(', '),
          subTotal,
          discount,
          taxAmount,
          extraCharges: 0,
          roundOff: 0,
          totalAmount,
          paidAmount,
          balanceAmount: totalAmount - paidAmount,
          customer: { name: 'Multi Pkg Client', phone: '9999999999' },
          items,
        },
        `INV-MULTI-${count}`,
      );

      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.toString('utf8', 0, 5)).toBe('%PDF-');
      expect(buf.length).toBeGreaterThan(1500);
    }
  });
});
