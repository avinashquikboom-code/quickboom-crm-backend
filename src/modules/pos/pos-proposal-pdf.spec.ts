import {
  generatePosProposalPdfBuffer,
  PosProposalPdfInput,
} from '../../common/utils/pos-proposal-pdf.util';

const countPdfPages = (buf: Buffer): number => {
  const str = buf.toString('latin1');
  const matches = str.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches ? matches.length : 0;
};

const extractPdfTextAscii = (buf: Buffer): string => {
  // Raw PDF streams may be compressed, so we check uncompressed / metadata and
  // also verify valid PDF structure + page count.
  return buf.toString('latin1');
};

describe('generatePosProposalPdfBuffer', () => {
  const baseInput: PosProposalPdfInput = {
    proposalNumber: 'PROP-2026-0042',
    status: 'SENT',
    posDate: '2026-12-28T10:00:00.000Z',
    validUntil: '2027-01-15T10:00:00.000Z',
    customerName: 'Acme Retail Pvt Ltd',
    customerPhone: '9876543210',
    customerEmail: 'billing@acmeretail.in',
    customerAddress: '101 MG Road, Vadodara, Gujarat 390001',
    telecallerName: 'Riya Sharma',
    subtotal: 35998,
    discountType: 'PERCENTAGE',
    discountValue: 10,
    discountAmount: 3599.8,
    taxableAmount: 32398.2,
    gstAmount: 5831.68,
    cgstAmount: 2915.84,
    sgstAmount: 2915.84,
    igstAmount: 0,
    extraCharges: 500,
    netTotal: 38729.88,
    notes: 'Onboarding begins within 48 hours of advance payment.',
    companyName: 'QUIK BOOM MARKETING AGENCY',
    companyPhone: '+91 99999 88888',
    companyEmail: 'hello@quikboom.in',
    companyAddress: 'Vadodara, Gujarat',
    companyWebsite: 'https://quikboom.in',
    items: [
      {
        planName: 'Growth Marketing Package',
        planCode: 'GROWTH-M',
        planType: 'MONTHLY',
        billingCycleLabel: 'Monthly',
        quantity: 1,
        unitPrice: 25999,
        discountAmount: 2599.9,
        taxRate: 18,
        taxAmount: 4211.84,
        lineTotal: 27610.94,
        description: 'Full-funnel performance marketing and social media management.',
        features: [
          'Meta & Google Ads Management',
          '15 Reels & Creative Posts',
          'Dedicated Account Manager',
          'Monthly ROI Reporting',
        ],
        userLimit: 10,
        leadLimit: 2500,
        storageLimit: 5368709120,
      },
      {
        planName: 'WhatsApp Automation Add-on',
        planType: 'ADD_ON',
        billingCycleLabel: 'Add-on',
        quantity: 1,
        unitPrice: 9999,
        discountAmount: 999.9,
        taxRate: 18,
        taxAmount: 1619.84,
        lineTotal: 10618.94,
        description: 'Custom CRM WhatsApp API integration.',
        features: ['Automated Follow-ups', 'Broadcast Templates'],
      },
    ],
  };

  it('generates a valid PDF for multi-item proposal with GST, features, and terms', async () => {
    const buf = await generatePosProposalPdfBuffer(baseInput);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(countPdfPages(buf)).toBeGreaterThanOrEqual(1);
    const raw = extractPdfTextAscii(buf);
    expect(raw).toContain('Proposal PROP-2026-0042');
  });

  it('handles missing customer fields and synthetic local email without failing', async () => {
    const buf = await generatePosProposalPdfBuffer({
      ...baseInput,
      customerPhone: null,
      customerEmail: 'walkin-123@pos.quikboom.local',
      customerAddress: '',
      telecallerName: null,
      gstAmount: 0,
      cgstAmount: 0,
      sgstAmount: 0,
      igstAmount: 0,
      extraCharges: 0,
      items: [
        {
          planName: 'Custom SEO Audit',
          planType: 'ONE_TIME',
          billingCycleLabel: 'One-Time',
          quantity: 1,
          unitPrice: 5000,
          discountAmount: 0,
          taxRate: 0,
          taxAmount: 0,
          lineTotal: 5000,
          features: [],
          description: null,
        },
      ],
      termsSections: [],
    });

    expect(buf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(countPdfPages(buf)).toBe(1);
  });

  it('paginates cleanly across multiple pages when many items are present', async () => {
    const manyItems = Array.from({ length: 28 }, (_, idx) => ({
      planName: `Service Package #${idx + 1} - Extended Deliverable Scope`,
      planType: 'MONTHLY',
      billingCycleLabel: 'Monthly',
      quantity: 1,
      unitPrice: 4999,
      discountAmount: 0,
      taxRate: 18,
      taxAmount: 899.82,
      lineTotal: 5898.82,
      features: idx % 5 === 0 ? ['Feature A', 'Feature B'] : [],
    }));

    const buf = await generatePosProposalPdfBuffer({
      ...baseInput,
      items: manyItems,
    });

    expect(buf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    const pages = countPdfPages(buf);
    expect(pages).toBeGreaterThanOrEqual(2);
    expect(pages).toBeLessThanOrEqual(4);
  });
});
