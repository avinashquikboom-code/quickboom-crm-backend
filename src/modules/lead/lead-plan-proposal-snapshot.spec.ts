import * as zlib from 'zlib';
import { ValidationPipe } from '@nestjs/common';
import { CreateCustomPlanProposalDto } from './dto/lead-plan-proposal.dto';
import { LeadPlanProposalService } from './lead-plan-proposal.service';

/** Joins the text PDFKit draws, so assertions run against what the customer reads. */
function pdfText(buf: Buffer): string {
  const out: string[] = [];
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  const latin = buf.toString('latin1');
  let match: RegExpExecArray | null;
  while ((match = re.exec(latin)) !== null) {
    let chunk = match[1];
    try {
      chunk = zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1');
    } catch {
      continue;
    }
    for (const line of chunk.matchAll(/\[([^\]]+)\]\s*TJ/g)) {
      out.push([...line[1].matchAll(/<([0-9a-fA-F]+)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join(''));
    }
  }
  return out.join(' ');
}

/** Round-trips through JSON, as a Postgres jsonb column does. */
const stored = <T>(value: T): T => JSON.parse(JSON.stringify(value));

describe('custom plan proposal: request → storage → PDF', () => {
  const rows: any[] = [];
  const lead = {
    id: 1642, customerId: 1, firstName: 'Asha', lastName: 'Rao', title: 'Asha Boutique', companyName: 'Asha Boutique',
    customerRequirements: 'Wants more walk-in customers', planPreferenceReady: true,
    employee: { firstName: 'Neha', lastName: 'Shah', phone: '9000000000', email: 'neha@example.com' },
  };
  const proposals = {
    findUnique: jest.fn(async ({ where }) => rows.find((r) => r.idempotencyKey === where.idempotencyKey) ?? null),
    findFirst: jest.fn(async ({ where }) =>
      where.id ? rows.find((r) => r.id === where.id) ?? null : [...rows].sort((a, b) => b.version - a.version)[0] ?? null),
    create: jest.fn(async ({ data }) => {
      const row = { id: rows.length + 1, emailStatus: 'PENDING', whatsappStatus: 'PENDING', createdAt: new Date('2026-11-28T05:00:00Z'), ...data, customConfig: stored(data.customConfig) };
      rows.push(row);
      return row;
    }),
    update: jest.fn(async ({ where, data }) =>
      Object.assign(rows.find((r) => r.id === where.id), data, data.customConfig ? { customConfig: stored(data.customConfig) } : {})),
  };
  const prisma: any = {
    $queryRaw: jest.fn(),
    $transaction: jest.fn(async (fn) => fn(prisma)),
    lead: { findFirst: jest.fn(async () => lead), update: jest.fn() },
    customer: { findUnique: jest.fn(async () => ({ name: 'QuikBoom' })) },
    leadPlanProposal: proposals,
  };
  const service = new LeadPlanProposalService(prisma, {} as any, {} as any, {} as any);

  const submit = async (config: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true, transformOptions: { enableImplicitConversion: true } });
    const dto = await pipe.transform(
      { config, sendImmediately: false, idempotencyKey: 'req-1', ...extra },
      { type: 'body', metatype: CreateCustomPlanProposalDto },
    );
    return ((await service.createCustomProposal(1, 1642, 7, dto)) as any).proposal;
  };

  const config = {
    planName: 'Business Growth Plan', planCode: 'CUST-1642-1', description: 'Digital marketing for a boutique.',
    monthlyPrice: 9000, yearlyPrice: 99000, billingCycle: 'MONTHLY', customPrice: 9000, discount: 500,
    userLimit: 5, leadLimit: 1000, storageLimit: 5, storageUnit: 'GB', terms: 'Ad spend billed separately.',
    features: [
      { name: 'Instagram Reels', quantity: '5', frequency: 'Per month', description: 'Shoot and edit' },
      { name: 'Influencer Promotion', quantity: '1', price: '2000' },
      { name: 'Trending Hashtags' },
    ],
  };

  it('keeps every entered service field in storage and in the PDF, without technical details', async () => {
    const row = await submit(config);
    expect(row.customConfig.features).toEqual([
      { name: 'Instagram Reels', quantity: '5', frequency: 'Per month', description: 'Shoot and edit' },
      { name: 'Influencer Promotion', quantity: '1', price: 2000 },
      { name: 'Trending Hashtags' },
    ]);
    const text = pdfText(await service.pdfForProposal(1, 1642, row.id));
    for (const expected of [
      'PLAN-1642-1', 'Asha Rao', 'Asha Boutique', 'Business Growth Plan', 'Digital marketing for a boutique.',
      'Wants more walk-in customers', 'Instagram Reels', 'Per month', 'Shoot and edit', 'Influencer Promotion',
      '2,000', 'Trending Hashtags', 'INR 8,500', '- INR 500', 'INR 10,030', 'Ad spend billed separately.', 'Neha Shah',
    ]) expect(text).toContain(expected);
    for (const hidden of ['CUST-1642-1', 'Lead #', 'seats', 'Lead limit', 'Storage', '99,000', 'INR 8,000']) {
      expect(text).not.toContain(hidden);
    }
  });

  it('does not version an unchanged re-save, and versions an edit after any delivery attempt', async () => {
    const same = await submit(config, { proposalId: 1 });
    expect(same.id).toBe(1);
    expect(rows).toHaveLength(1);

    const editedDraft = await submit({ ...config, description: 'Edited before sending.' }, { proposalId: 1 });
    expect(editedDraft.version).toBe(1);

    rows[0].status = 'SENT';
    rows[0].emailStatus = 'SENT';
    const before = stored(rows[0].customConfig.document);
    const edited = await submit({ ...config, features: [{ name: 'Posts', quantity: '8' }] }, { proposalId: 1 });
    expect(edited.version).toBe(2);
    expect(edited.idempotencyKey).toBe('req-1:v2');
    expect(rows[0].customConfig.document).toEqual(before);
    expect(pdfText(await service.pdfForProposal(1, 1642, edited.id))).toContain('Posts');
  });

  it('refuses to send a proposal whose services were lost by the old mapping bug', async () => {
    rows.push({ id: 50, version: 9, leadId: 1642, customerId: 1, proposalType: 'CUSTOM', emailStatus: 'PENDING', whatsappStatus: 'PENDING', customConfig: { features: [[], []] } });
    await expect(service.resend(1, 1642, 50, 7, { email: true })).rejects.toThrow('were not saved');
  });
});
