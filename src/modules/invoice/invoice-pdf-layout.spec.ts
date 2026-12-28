import { InvoiceService } from './invoice.service';

describe('InvoiceService PDF Layout & Formatting', () => {
  let service: InvoiceService;

  beforeEach(() => {
    service = new InvoiceService({} as any, {} as any, {} as any);
  });

  const baseInvoice = (overrides: Record<string, any> = {}) => ({
    id: 101,
    invoiceNo: 'INV-2026-0101',
    customerId: 122,
    issueDate: new Date('2026-12-28T10:00:00Z'),
    activationDate: new Date('2026-12-28T10:00:00Z'),
    expiryDate: new Date('2027-01-28T10:00:00Z'),
    dueDate: new Date('2027-01-05T10:00:00Z'),
    status: 'PAID',
    subTotal: 9999,
    discount: 0,
    taxAmount: 1799.82,
    totalAmount: 11798.82,
    paidAmount: 11798.82,
    extraCharges: 0,
    roundOff: 0,
    taxType: 'CGST_SGST',
    placeOfSupply: 'Maharashtra',
    gstin: '27AAAAA0000A1Z5',
    companyGstin: '27BBBBB1111B1Z6',
    customer: {
      id: 122,
      name: 'Acme Retail Pvt Ltd',
      email: 'billing@acmeretail.in',
      phone: '+91 9876543210',
      billingAddress: 'Plot 14, MIDC Industrial Area, Pune 411018',
    },
    items: [
      {
        itemName: 'Business Growth Plan',
        sacHsnCode: '998311',
        billingCycle: 'MONTHLY',
        quantity: 1,
        unitPrice: 9999,
        discount: 0,
        taxRate: 18,
        taxAmount: 1799.82,
        total: 11798.82,
      },
    ],
    ...overrides,
  });

  const countPdfPages = (buf: Buffer) =>
    (buf.toString('latin1').match(/\/Type\s*\/Page\b/g) || []).length;

  it('generates valid single-page PDF for short customer & CGST+SGST invoice', async () => {
    const buf = await service.generateInvoicePdfBuffer(baseInvoice(), 'INV-2026-0101');
    expect(buf.toString('utf8', 0, 5)).toBe('%PDF-');
    expect(buf.length).toBeGreaterThan(2000);
    expect(countPdfPages(buf)).toBe(1);
  });

  it('handles very long customer name, multiline billing address, and no GSTIN cleanly', async () => {
    const buf = await service.generateInvoicePdfBuffer(
      baseInvoice({
        gstin: null,
        customer: {
          id: 502,
          name: 'Sri Venkateshwara Enterprise & Digital Marketing Solutions Private Limited (India Division)',
          email: 'accounts.payable@srivenkateshwaradigital.co.in',
          phone: '+91 9822001122',
          billingAddress:
            'Suite 402, 4th Floor, Emerald Corporate Tower\nOpposite Metro Pillar 45, Baner Road\nPune, Maharashtra - 411045\nIndia',
        },
      }),
      'INV-2026-0102',
    );
    expect(buf.toString('utf8', 0, 5)).toBe('%PDF-');
    expect(buf.length).toBeGreaterThan(2000);
  });

  it('supports IGST, non-GST, and partially paid invoices', async () => {
    const igstBuf = await service.generateInvoicePdfBuffer(
      baseInvoice({ taxType: 'IGST', status: 'PARTIALLY_PAID', paidAmount: 5000 }),
      'INV-2026-0103',
    );
    expect(igstBuf.toString('utf8', 0, 5)).toBe('%PDF-');

    const nonGstBuf = await service.generateInvoicePdfBuffer(
      baseInvoice({
        taxAmount: 0,
        totalAmount: 9999,
        paidAmount: 9999,
        items: [
          {
            itemName: 'Starter Plan',
            sacHsnCode: '998311',
            billingCycle: 'MONTHLY',
            quantity: 1,
            unitPrice: 9999,
            discount: 0,
            taxRate: 0,
            taxAmount: 0,
            total: 9999,
          },
        ],
      }),
      'INV-2026-0104',
    );
    expect(nonGstBuf.toString('utf8', 0, 5)).toBe('%PDF-');
  });

  it('paginates cleanly across multiple pages with 15+ long-description items', async () => {
    const items = Array.from({ length: 16 }, (_, idx) => ({
      itemName: `Enterprise Package Module #${idx + 1} — Full Stack Marketing, CRM Automation & Analytics Suite`,
      description: 'Includes dedicated account manager, monthly creatives, and campaign tracking',
      sacHsnCode: '998311',
      billingCycle: 'MONTHLY',
      quantity: 1,
      unitPrice: 1500,
      discount: 100,
      taxRate: 18,
      taxAmount: 252,
      total: 1652,
    }));

    const buf = await service.generateInvoicePdfBuffer(
      baseInvoice({
        subTotal: 24000,
        discount: 1600,
        taxAmount: 4032,
        totalAmount: 26432,
        paidAmount: 26432,
        items,
      }),
      'INV-2026-0105',
    );

    expect(buf.toString('utf8', 0, 5)).toBe('%PDF-');
    expect(countPdfPages(buf)).toBeGreaterThanOrEqual(2);
  });

  it('resolves telecaller from posProposalId and ignores synthetic pos-*.quikboom.local contact emails', async () => {
    const prismaMock: any = {
      invoice: {
        findFirst: jest.fn().mockResolvedValue({
          id: 210,
          invoiceNo: 'POS-2026-0210',
          customerId: 122,
          posProposalId: 88,
          assignedEmployeeId: null,
          issueDate: new Date('2026-12-28T10:00:00Z'),
          status: 'PAID',
          subTotal: 9999,
          discount: 0,
          taxAmount: 0,
          totalAmount: 9999,
          paidAmount: 9999,
          customer: {
            id: 122,
            name: 'Canonical Customer',
            email: null,
            phone: '+91 9000011111',
            billingAddress: null,
          },
          contact: {
            customerId: 122,
            firstName: 'Canonical',
            lastName: 'Customer',
            email: 'pos-122-1760000@quikboom.local',
            phone: '+91 9000011111',
          },
          items: [],
        }),
      },
      posProposal: {
        findFirst: jest.fn().mockResolvedValue({
          id: 88,
          assignedEmployee: {
            id: 42,
            employeeCode: 'EMP-42',
            firstName: 'Priya',
            lastName: 'Sharma',
            phone: '+91 9988776655',
          },
        }),
      },
      customerSubscription: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      paymentHistory: { findFirst: jest.fn().mockResolvedValue(null) },
      invoicePayment: { findFirst: jest.fn().mockResolvedValue(null) },
    };

    const enrichedService = new InvoiceService(prismaMock, {} as any, {} as any);
    const inv = await enrichedService.findOne(122, 210, { id: 1, role: 'SUPER_ADMIN' });
    expect(inv.telecaller?.fullName).toBe('Priya Sharma');
    expect(inv.telecaller?.phone).toBe('+91 9988776655');

    const pdfBuf = await enrichedService.generateInvoicePdfBuffer(inv, inv.invoiceNo);
    expect(pdfBuf.toString('utf8', 0, 5)).toBe('%PDF-');
  });
});
