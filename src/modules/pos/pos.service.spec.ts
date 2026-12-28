import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { LeadStatus } from '@prisma/client';
import * as request from 'supertest';
import { PosService, decideProposalSentTransition, isProposalSentStage } from './pos.service';
import { LeadRepository } from '../lead/lead.repository';
import { generatePosProposalPdfBuffer } from '../../common/utils/pos-proposal-pdf.util';
import * as zlib from 'zlib';
import { buildPosProposalVariables, mappingUsesPosProposalVariables, resolveProposalBusinessName } from './pos-template-variables.util';
import { buildStageTemplateComponents, classifyWhatsAppError, formatMetaWebhookFailureReason, formatMetaGraphErrorDetails, WHATSAPP_ERROR_CODES } from '../whatsapp/whatsapp.util';
import { getStageVariableFieldRegistry } from '../whatsapp/whatsapp-field-registry';
import { PosController } from './pos.controller';
import { PrismaService } from '../../prisma/prisma.service';
import { SubscriptionService } from '../subscription/subscription.service';
import { EmailService } from '../email/email.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { S3Service } from '../s3/s3.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { TransformInterceptor } from '../../common/interceptors/transform.interceptor';

describe('PosService', () => {
  let service: PosService;
  let proposals: any[];
  let deliveries: any[];
  let leads: any[];
  let plans: any[];
  let stages: any[];
  let auditLogs: any[];
  let subscriptionsCreated: number;
  let paymentsCreated: number;
  let emailServiceMock: any;
  let whatsappServiceMock: any;
  let timeline: any[];
  let statusHistory: any[];
  let leadRepositoryMock: any;

  const adminUser = { id: 1, customerId: 1, role: 'SUPER_ADMIN', firstName: 'Super', lastName: 'Admin' };

  beforeEach(async () => {
    proposals = [];
    deliveries = [];
    auditLogs = [];
    timeline = [];
    statusHistory = [];
    subscriptionsCreated = 0;
    paymentsCreated = 0;

    stages = [
      { id: 1, customerId: null, key: 'NEW', name: 'New', sortOrder: 1, isActive: true, deletedAt: null },
      { id: 2, customerId: null, key: 'CONTACTED', name: 'Contacted', sortOrder: 2, isActive: true, deletedAt: null },
      { id: 3, customerId: null, key: 'DETAILS_SENT', name: 'Details Sent', sortOrder: 3, isActive: true, deletedAt: null },
      { id: 4, customerId: null, key: 'PROPOSAL_SENT', name: 'Proposal Sent', sortOrder: 4, isActive: true, deletedAt: null },
      { id: 5, customerId: null, key: 'WON', name: 'Won', sortOrder: 5, isActive: true, deletedAt: null },
      { id: 6, customerId: null, key: 'LOST', name: 'Lost', sortOrder: 6, isActive: true, deletedAt: null },
    ];

    plans = [
      {
        id: 10,
        name: 'Growth Plan',
        code: 'GROWTH',
        description: 'Monthly growth',
        monthlyPrice: 2999,
        yearlyPrice: 29990,
        userLimit: 10,
        leadLimit: 1000,
        features: { quarterlyPrice: 8499 },
        isActive: true,
        deletedAt: null,
      },
    ];

    leads = [
      {
        id: 100,
        customerId: 1,
        firstName: 'Earlier',
        lastName: 'Lead',
        phone: '9000000001',
        email: 'early@example.com',
        status: LeadStatus.CONTACTED,
        stageId: 2,
        stage: stages[1],
        deletedAt: null,
        updatedAt: new Date('2026-12-01T00:00:00Z'),
        convertedCustomer: null,
      },
      {
        id: 101,
        customerId: 1,
        firstName: 'Aarav',
        lastName: 'Sharma',
        companyName: 'Sharma Dental',
        phone: '9876543210',
        email: 'aarav@sharmadental.in',
        status: LeadStatus.DETAILS_SENT,
        stageId: 3,
        stage: stages[2],
        deletedAt: null,
        updatedAt: new Date('2026-12-01T00:00:00Z'),
        convertedCustomer: null,
      },
      {
        id: 102,
        customerId: 1,
        firstName: 'Priya',
        lastName: 'Verma',
        companyName: 'Verma Clinic',
        phone: '9876500000',
        email: 'priya@vermaclinic.in',
        status: LeadStatus.WON,
        stageId: 5,
        stage: stages[4],
        deletedAt: null,
        updatedAt: new Date('2026-12-01T00:00:00Z'),
        convertedCustomer: { id: 501, name: 'Verma Clinic', phone: '9876500000', email: 'priya@vermaclinic.in', deletedAt: null },
      },
    ];

    // Mirrors LeadRepository.updateStatus: optimistic concurrency on updatedAt/status/stageId,
    // one LeadStatusHistory row per real transition.
    leadRepositoryMock = {
      updateStatus: jest.fn(
        async (customerId: any, id: any, fromStatus: any, toStatus: any, userId: any, notes: any, stageId: any, fromStageId: any, stageName: any, _inline: any, expectedUpdatedAt: any, outbox: any) => {
          await new Promise((r) => setImmediate(r));
          const lead = leads.find((l) => l.id === Number(id) && l.customerId === Number(customerId));
          if (
            !lead ||
            (expectedUpdatedAt && lead.updatedAt.getTime() !== new Date(expectedUpdatedAt).getTime()) ||
            lead.status !== fromStatus ||
            (lead.stageId ?? null) !== (fromStageId ?? null)
          ) {
            throw new BadRequestException('Lead changed while saving. Refresh the lead before trying again.');
          }
          lead.status = toStatus;
          lead.stageId = stageId;
          lead.stage = stages.find((st) => st.id === stageId) || null;
          lead.updatedAt = new Date(lead.updatedAt.getTime() + 1000);
          statusHistory.push({ leadId: lead.id, fromStatus, toStatus, fromStageId, toStageId: stageId, notes, outbox });
          timeline.push({ leadId: lead.id, action: 'STATUS_CHANGED' });
          return statusHistory.length;
        },
      ),
    };

    emailServiceMock = {
      sendEmail: jest.fn(async () => ({ messageId: 'email-msg-1' })),
    };
    whatsappServiceMock = {
      sendDocumentMessage: jest.fn(async () => ({ success: true, messageId: 'wamid-doc-1' })),
      uploadMediaBuffer: jest.fn(async () => ({ success: true, mediaId: '9988776655' })),
      sendLeadStageMessage: jest.fn(async () => ({ success: true, messageId: 'wamid-tpl-1' })),
    };

    const prisma: any = {
      leadStage: {
        findMany: jest.fn(async () => stages),
      },
      plan: {
        findMany: jest.fn(async ({ where }: any) => {
          if (where?.id?.in) return plans.filter((p) => where.id.in.includes(p.id));
          return plans;
        }),
      },
      lead: {
        findMany: jest.fn(async ({ where }: any) => {
          const tenant = (where?.AND || []).find((f: any) => f.customerId != null)?.customerId;
          return leads.filter((l) => !l.deletedAt && (tenant == null || l.customerId === tenant));
        }),
        findFirst: jest.fn(async ({ where }: any) => leads.find((l) => l.id === where.id) || null),
      },
      posProposal: {
        findMany: jest.fn(async ({ where }: any) =>
          proposals
            .filter((p) => !p.deletedAt)
            .filter((p) => !where?.status || p.status === where.status)
            .map((p) => ({
              ...p,
              deliveries: deliveries.filter(
                (d) => d.proposalId === p.id && ['SENT', 'DELIVERED', 'READ'].includes(d.status),
              ),
            })),
        ),
        count: jest.fn(async ({ where }: any) =>
          proposals
            .filter((p) => !p.deletedAt)
            .filter((p) => !where?.status || p.status === where.status).length,
        ),
        findUnique: jest.fn(async ({ where }: any) =>
          proposals.find((p) => p.idempotencyKey && p.idempotencyKey === where.idempotencyKey) || null,
        ),
        findFirst: jest.fn(async ({ where }: any) => {
          const p = proposals.find((row) => row.id === where.id && !row.deletedAt);
          if (!p) return null;
          return {
            ...p,
            tenant: { id: 1, name: 'QB Suite', companyName: 'QB Suite Pvt Ltd', phone: '9999999999', email: 'hello@qbsuite.in' },
            lead: leads.find((l) => l.id === p.leadId) || null,
            deliveries: deliveries.filter((d) => d.proposalId === p.id),
          };
        }),
        create: jest.fn(async ({ data }: any) => {
          const created = {
            id: proposals.length + 1,
            ...data,
            items: data.items?.create || [],
          };
          proposals.push(created);
          return created;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = proposals.findIndex((p) => p.id === where.id);
          if (idx >= 0) proposals[idx] = { ...proposals[idx], ...data };
          return proposals[idx];
        }),
      },
      posProposalDelivery: {
        findMany: jest.fn(async ({ where }: any) =>
          deliveries
            .filter((d) => (where.proposalId?.in ? where.proposalId.in.includes(d.proposalId) : d.proposalId === where.proposalId))
            .slice()
            .reverse(),
        ),
        findUnique: jest.fn(async ({ where }: any) =>
          deliveries.find((d) => d.idempotencyKey && d.idempotencyKey === where.idempotencyKey) || null,
        ),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: deliveries.length + 1, createdAt: new Date(), ...data };
          deliveries.push(row);
          return row;
        }),
      },
      auditLog: {
        create: jest.fn(async ({ data }: any) => {
          auditLogs.push(data);
          return data;
        }),
      },
      leadActivityTimeline: {
        create: jest.fn(async ({ data }: any) => {
          timeline.push(data);
          return data;
        }),
      },
      customerSubscription: {
        create: jest.fn(async () => {
          subscriptionsCreated++;
          return {};
        }),
      },
      paymentHistory: {
        create: jest.fn(async () => {
          paymentsCreated++;
          return {};
        }),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };

    const subscriptionService = {
      getPlans: jest.fn(async () => plans),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PosService,
        { provide: PrismaService, useValue: prisma },
        { provide: SubscriptionService, useValue: subscriptionService },
        { provide: LeadRepository, useValue: leadRepositoryMock },
        { provide: EmailService, useValue: emailServiceMock },
        { provide: WhatsappService, useValue: whatsappServiceMock },
        { provide: S3Service, useValue: {} },
      ],
    }).compile();

    service = module.get(PosService);
  });

  it('fetches active plans with monthly, quarterly, and yearly pricing', async () => {
    const result = await service.getPlans(adminUser);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(
      expect.objectContaining({
        id: 10,
        name: 'Growth Plan',
        monthlyPrice: 2999,
        quarterlyPrice: 8499,
        yearlyPrice: 29990,
      }),
    );
  });

  it('returns null (unavailable) for billing cycles without a saved price instead of deriving one', async () => {
    const result = await service.getPlans(adminUser);
    expect(result[0].halfYearlyPrice).toBeNull();
    expect(result[0].availablePlanTypes).toEqual(['MONTHLY', 'QUARTERLY', 'YEARLY']);
  });

  it.each([
    ['MONTHLY', 2999, 1],
    ['QUARTERLY', 8499, 3],
    ['YEARLY', 29990, 12],
  ])('creates a %s proposal using the saved plan price and snapshots cycle, duration and price', async (cycle, price, months) => {
    const created = await service.createProposal(
      {
        leadId: 101,
        customerName: 'Aarav Sharma',
        posDate: '2026-12-07',
        // a stale/tampered client price must not be used for a plan-linked row
        items: [{ planId: 10, planName: 'Growth Plan', planType: cycle, quantity: 1, unitPrice: 1 }],
      },
      adminUser,
    );
    expect(created.items[0].planType).toBe(cycle);
    expect(created.items[0].unitPrice).toBe(price);
    expect(created.subtotal).toBe(price);
    expect(created.items[0].planSnapshot).toEqual(
      expect.objectContaining({
        planName: 'Growth Plan',
        billingCycle: cycle,
        durationMonths: months,
        planPrice: price,
      }),
    );

    // Later plan price edits must not change the historical proposal
    plans[0].monthlyPrice = 1;
    plans[0].yearlyPrice = 1;
    plans[0].features = {};
    const pdf = await service.generateProposalPdf(created.id, adminUser);
    expect(pdf.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdf.proposal.items[0].unitPrice).toBe(price);
  });

  it('rejects a plan-linked billing cycle that has no configured price', async () => {
    await expect(
      service.createProposal(
        {
          leadId: 101,
          customerName: 'Aarav Sharma',
          posDate: '2026-12-07',
          items: [{ planId: 10, planName: 'Growth Plan', planType: 'HALF_YEARLY', quantity: 1, unitPrice: 15000 }],
        },
        adminUser,
      ),
    ).rejects.toThrow('Half-Yearly billing is not configured');
  });

  it('lists leads at every pipeline stage (no DETAILS_SENT gate)', async () => {
    const result = await service.getEligibleLeads({}, adminUser);
    expect(result.map((l: any) => l.id)).toEqual([100, 101, 102]);
  });

  it('calculates subtotal, percentage/fixed discounts, net total server-side, reuses linkedCustomerId, and avoids creating subscriptions/payments', async () => {
    const created = await service.createProposal(
      {
        leadId: 102,
        customerName: 'Priya Verma',
        posDate: '2026-12-06',
        packageStartDate: '2026-12-06',
        packageEndDate: '2027-03-06',
        discountType: 'PERCENTAGE',
        discountValue: 10,
        idempotencyKey: 'idem-1',
        items: [
          { planId: 10, planName: 'Growth Plan', planType: 'MONTHLY', quantity: 2, unitPrice: 2999 },
          { planId: null, planName: 'Onboarding', planType: 'ONE_TIME', quantity: 1, unitPrice: 1002 },
        ],
      },
      adminUser,
    );

    expect(created.subtotal).toBe(7000);
    expect(created.discountAmount).toBe(700);
    expect(created.netTotal).toBe(6300);
    expect(created.linkedCustomerId).toBe(501);
    expect(created.items[0].planSnapshot).toEqual(
      expect.objectContaining({
        code: 'GROWTH',
        description: 'Monthly growth',
        duration: null,
        userLimit: 10,
        leadLimit: 1000,
      }),
    );
    expect(subscriptionsCreated).toBe(0);
    expect(paymentsCreated).toBe(0);
    expect(auditLogs).toHaveLength(1);
  });

  it('generates a valid PDF buffer and sends via WhatsApp & Email without resending succeeded WhatsApp on Email retry', async () => {
    const created = await service.createProposal(
      {
        leadId: 101,
        customerName: 'Aarav Sharma',
        customerPhone: '9876543210',
        customerEmail: 'aarav@sharmadental.in',
        posDate: '2026-12-06',
        items: [{ planId: 10, planName: 'Growth Plan', planType: 'MONTHLY', quantity: 1, unitPrice: 2999 }],
      },
      adminUser,
    );

    const pdf = await service.generateProposalPdf(created.id, adminUser);
    expect(pdf.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.filename).toBe(`Proposal-${created.proposalNumber}.pdf`);

    // Simulate Email failing on first attempt while WhatsApp succeeds
    emailServiceMock.sendEmail.mockRejectedValueOnce(new Error('SMTP timeout'));
    const firstSend = await service.sendProposal(
      created.id,
      { channels: ['WHATSAPP', 'EMAIL'], attemptKey: 'try-1' },
      adminUser,
    );
    expect(firstSend.whatsapp?.status).toBe('SENT');
    expect(firstSend.email?.status).toBe('FAILED');
    expect(firstSend.email?.errorMessage).toContain('Provider temporarily unavailable');
    expect(whatsappServiceMock.sendDocumentMessage).toHaveBeenCalledTimes(1);
    expect(emailServiceMock.sendEmail).toHaveBeenCalledTimes(1);

    // Retry both channels without forceResend: WhatsApp is skipped (already SENT), Email succeeds
    const retrySend = await service.sendProposal(
      created.id,
      { channels: ['WHATSAPP', 'EMAIL'], attemptKey: 'try-2' },
      adminUser,
    );
    expect(whatsappServiceMock.sendDocumentMessage).toHaveBeenCalledTimes(1);
    expect(emailServiceMock.sendEmail).toHaveBeenCalledTimes(2);
    expect(retrySend.email?.status).toBe('SENT');
  });

  it('accepts earlier-stage leads but rejects invalid dates and excessive discounts', async () => {
    const early = await service.createProposal(
      {
        leadId: 100,
        customerName: 'Earlier Lead',
        posDate: '2026-12-06',
        items: [{ planName: 'Growth Plan', planType: 'MONTHLY', quantity: 1, unitPrice: 1000 }],
      },
      adminUser,
    );
    expect(early.leadId).toBe(100);

    await expect(
      service.createProposal(
        {
          leadId: 101,
          customerName: 'Aarav Sharma',
          posDate: '2026-12-06',
          packageStartDate: '2026-12-10',
          packageEndDate: '2026-12-05',
          items: [{ planName: 'Growth Plan', planType: 'MONTHLY', quantity: 1, unitPrice: 1000 }],
        },
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.createProposal(
        {
          leadId: 101,
          customerName: 'Aarav Sharma',
          posDate: '2026-12-06',
          discountType: 'FIXED',
          discountValue: 1500,
          items: [{ planName: 'Growth Plan', planType: 'MONTHLY', quantity: 1, unitPrice: 1000 }],
        },
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.getPlans({ id: 99, role: 'CUSTOMER' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('registers GET /api/v1/admin/pos/plans and returns standard response wrapper (and handles empty list)', async () => {
    let activeUser: any = adminUser;
    const subSvc = { getPlans: jest.fn(async () => plans) };
    const moduleRef = await Test.createTestingModule({
      controllers: [PosController],
      providers: [
        PosService,
        { provide: PrismaService, useValue: {} },
        { provide: SubscriptionService, useValue: subSvc },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          const req = ctx.switchToHttp().getRequest();
          req.user = activeUser;
          return true;
        },
      })
      .compile();

    const app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.init();

    const res = await request(app.getHttpServer()).get('/api/v1/admin/pos/plans').expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe('Subscription plans retrieved successfully');
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].name).toBe('Growth Plan');

    subSvc.getPlans.mockResolvedValueOnce([]);
    const emptyRes = await request(app.getHttpServer()).get('/api/v1/admin/pos/plans').expect(200);
    expect(emptyRes.body.success).toBe(true);
    expect(emptyRes.body.data).toEqual([]);

    activeUser = { id: 99, role: 'CUSTOMER' };
    await request(app.getHttpServer()).get('/api/v1/admin/pos/plans').expect(403);

    await app.close();
  });

  it('returns summary counts, duplicates as draft, and soft-deletes proposal while preserving audit history', async () => {
    const p1 = await service.createProposal(
      {
        leadId: 101,
        customerName: 'Aarav Sharma',
        posDate: '2026-12-06',
        items: [{ planId: 10, planName: 'Growth Plan', planType: 'MONTHLY', quantity: 1, unitPrice: 2999 }],
      },
      adminUser,
    );

    const summaryBefore = await service.getProposalSummary(adminUser);
    expect(summaryBefore.total).toBe(1);
    expect(summaryBefore.pending).toBe(1);

    const cloned = await service.duplicateProposal(p1.id, adminUser);
    expect(cloned.id).not.toBe(p1.id);
    expect(cloned.status).toBe('DRAFT');

    const delRes = await service.deleteProposal(p1.id, adminUser);
    expect(delRes.success).toBe(true);
    expect(proposals.find((x) => x.id === p1.id)?.deletedAt).toBeInstanceOf(Date);

    const summaryAfter = await service.getProposalSummary(adminUser);
    expect(summaryAfter.total).toBe(1);
    expect(auditLogs.some((a) => a.action === 'DELETE' && a.entityId === String(p1.id))).toBe(true);
  });

  it('streams valid binary PDF bytes with Content-Type, Content-Disposition, and Content-Length on GET /api/v1/admin/pos/proposals/:id/pdf', async () => {
    const proposalRecord = {
      id: 4255,
      proposalNumber: 'POS-20261206-4255',
      tenantId: 1,
      status: 'DRAFT',
      posDate: new Date('2026-12-06'),
      packageStartDate: new Date('2026-12-06'),
      packageEndDate: new Date('2027-01-06'),
      customerName: 'Body Mechanics Gym',
      customerPhone: '+917990109322',
      customerEmail: 'gym@example.com',
      subtotal: 4999,
      discountType: 'PERCENTAGE',
      discountValue: 0,
      discountAmount: 0,
      netTotal: 4999,
      notes: 'test purpose',
      deletedAt: null,
      tenant: { id: 1, name: 'QB Suite', companyName: 'QB Suite Pvt Ltd', phone: '9999999999', email: 'hello@qbsuite.in' },
      items: [{ id: 1, planName: 'Spark', planType: 'MONTHLY', quantity: 1, unitPrice: 4999, lineTotal: 4999 }],
      deliveries: [],
    };
    const prismaMock: any = {
      posProposal: {
        findFirst: jest.fn(async () => proposalRecord),
      },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [PosController],
      providers: [
        PosService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: SubscriptionService, useValue: { getPlans: jest.fn(async () => []) } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          const req = ctx.switchToHttp().getRequest();
          req.user = adminUser;
          return true;
        },
      })
      .compile();

    const app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.init();

    const res = await request(app.getHttpServer())
      .get('/api/v1/admin/pos/proposals/4255/pdf')
      .buffer(true)
      .parse((resStream: any, cb: any) => {
        const chunks: Buffer[] = [];
        resStream.on('data', (chunk: Buffer) => chunks.push(chunk));
        resStream.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);

    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['content-disposition']).toBe('attachment; filename="Proposal-POS-20261206-4255.pdf"');
    const bodyBuf = res.body as Buffer;
    expect(Number(res.headers['content-length'])).toBe(bodyBuf.length);
    expect(bodyBuf.length).toBeGreaterThan(1000);
    expect(bodyBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    await app.close();
  });

  it('sends to multiple WhatsApp & Email recipients independently, isolates failures, and retries only failed recipients', async () => {
    const created = await service.createProposal(
      {
        leadId: 101,
        customerName: 'Aarav Sharma',
        customerPhone: '9876543210',
        customerEmail: 'aarav@sharmadental.in',
        posDate: '2026-12-06',
        items: [{ planId: 10, planName: 'Growth Plan', planType: 'MONTHLY', quantity: 1, unitPrice: 2999 }],
      },
      adminUser,
    );

    whatsappServiceMock.sendDocumentMessage
      .mockResolvedValueOnce({ success: true, messageId: 'wamid-1' })
      .mockResolvedValueOnce({ success: false, error: 'Not on WhatsApp' });
    emailServiceMock.sendEmail
      .mockResolvedValueOnce({ messageId: 'email-1' })
      .mockRejectedValueOnce(new Error('Mailbox full'));

    const res = await service.sendProposal(
      created.id,
      {
        channels: {
          whatsapp: ['+919876543210', '+919999988888'],
          email: ['aarav@sharmadental.in', 'accounts@sharmadental.in'],
        },
        attemptKey: 'multi-1',
      },
      adminUser,
    );

    expect(res.whatsappRecipients).toHaveLength(2);
    expect(res.emailRecipients).toHaveLength(2);
    expect(res.whatsappRecipients.find((r: any) => r.recipient === '+919876543210')?.status).toBe('SENT');
    expect(res.whatsappRecipients.find((r: any) => r.recipient === '+919999988888')?.status).toBe('FAILED');
    expect(res.emailRecipients.find((r: any) => r.recipient === 'aarav@sharmadental.in')?.status).toBe('SENT');
    expect(res.emailRecipients.find((r: any) => r.recipient === 'accounts@sharmadental.in')?.status).toBe('FAILED');

    // Individual emails sent separately (each call has single `to`, no CC)
    expect(emailServiceMock.sendEmail).toHaveBeenCalledTimes(2);
    expect(emailServiceMock.sendEmail.mock.calls[0][0].to).toBe('aarav@sharmadental.in');
    expect(emailServiceMock.sendEmail.mock.calls[1][0].to).toBe('accounts@sharmadental.in');

    // Retry all failed: only the 2 failed recipients are retried; successful ones are NOT resent
    whatsappServiceMock.sendDocumentMessage.mockResolvedValueOnce({ success: true, messageId: 'wamid-2' });
    emailServiceMock.sendEmail.mockResolvedValueOnce({ messageId: 'email-2' });

    const retryRes = await service.retryFailedRecipients(created.id, { attemptKey: 'retry-1' }, adminUser);
    expect(whatsappServiceMock.sendDocumentMessage).toHaveBeenCalledTimes(3);
    expect(emailServiceMock.sendEmail).toHaveBeenCalledTimes(3);
    expect(retryRes.whatsappRecipients.every((r: any) => r.status === 'SENT')).toBe(true);
    expect(retryRes.emailRecipients.every((r: any) => r.status === 'SENT')).toBe(true);
  });

  it('isolates an invalid email among valid recipients and classifies SMTP auth/timeout errors safely', async () => {
    const created = await service.createProposal(
      {
        leadId: 101,
        customerName: 'Aarav Sharma',
        customerEmail: 'aarav@sharmadental.in',
        posDate: '2026-12-06',
        items: [{ planId: 10, planName: 'Growth Plan', planType: 'MONTHLY', quantity: 1, unitPrice: 2999 }],
      },
      adminUser,
    );

    emailServiceMock.sendEmail
      .mockResolvedValueOnce({ messageId: 'email-valid-1' })
      .mockRejectedValueOnce(new Error('535 5.7.8 Authentication failed'));

    const res = await service.sendProposal(
      created.id,
      {
        channels: {
          email: ['aarav@sharmadental.in', 'bad-email', 'accounts@sharmadental.in'],
        },
        attemptKey: 'mixed-email-1',
      },
      adminUser,
    );

    expect(res.emailRecipients.find((r: any) => r.recipient === 'aarav@sharmadental.in')?.status).toBe('SENT');
    expect(res.emailRecipients.find((r: any) => r.recipient === 'bad-email')?.status).toBe('FAILED');
    expect((res.emailRecipients.find((r: any) => r.recipient === 'bad-email') as any)?.errorMessage).toContain('Invalid recipient email');
    expect(res.emailRecipients.find((r: any) => r.recipient === 'accounts@sharmadental.in')?.status).toBe('FAILED');
    expect((res.emailRecipients.find((r: any) => r.recipient === 'accounts@sharmadental.in') as any)?.errorMessage).toContain('Authentication failed');
  });

  it('resolves POS proposal variables cleanly and uploads PDF as DOCUMENT header when sending via WhatsApp template', async () => {
    const vars = buildPosProposalVariables({
      proposalNumber: 'POS-20261206-4255',
      customerName: 'Aarav Sharma',
      proposalDate: '2026-12-06T00:00:00.000Z',
      packageStartDate: '2026-12-07T00:00:00.000Z',
      packageEndDate: '2027-01-06T00:00:00.000Z',
      subtotal: 15000,
      discountAmount: 1500,
      netTotal: 13500,
      validUntil: '2026-12-13T00:00:00.000Z',
      items: [{ planName: 'QB Growth Plan' }, { planName: 'SEO Add-on' }],
    });

    expect(vars.proposal_number).toBe('POS-20261206-4255');
    expect(vars.customer_name).toBe('Aarav Sharma');
    expect(vars.package_name).toBe('QB Growth Plan, SEO Add-on');
    expect(vars.subtotal).toContain('15,000.00');
    expect(vars.discount).toContain('1,500.00');
    expect(vars.net_total).toContain('13,500.00');
    expect((vars as any).proposal_pdf).toBeUndefined();
    expect(mappingUsesPosProposalVariables({ '1': 'proposal_number', header_document: 'proposal_pdf' })).toBe(true);
    expect(mappingUsesPosProposalVariables({ '1': 'leadName' })).toBe(false);

    const components = buildStageTemplateComponents(
      [
        { type: 'HEADER', format: 'DOCUMENT' },
        { type: 'BODY', text: 'Hi {{1}}, proposal {{2}} total {{3}}' },
      ],
      {
        '1': vars.customer_name,
        '2': vars.proposal_number,
        '3': vars.net_total,
        header_media_id: '9988776655',
        header_filename: 'Proposal-POS-20261206-4255.pdf',
      },
    );
    expect(components[0]).toEqual({
      type: 'header',
      parameters: [
        {
          type: 'document',
          document: { id: '9988776655', filename: 'Proposal-POS-20261206-4255.pdf' },
        },
      ],
    });

    const created = await service.createProposal(
      {
        leadId: 101,
        customerName: 'Aarav Sharma',
        posDate: '2026-12-06',
        packageStartDate: '2026-12-07',
        discountType: 'FIXED',
        discountValue: 500,
        items: [{ planId: 10, planName: 'Growth Plan', planType: 'MONTHLY', quantity: 1, unitPrice: 2999 }],
      },
      adminUser,
    );

    const res = await service.sendProposal(
      created.id,
      {
        channels: { whatsapp: ['+919876543210'] },
        whatsappTemplateId: 42,
        variableMapping: {
          '1': 'customer_name',
          '2': 'proposal_number',
          '3': 'net_total',
          header_document: 'proposal_pdf',
        },
        attemptKey: 'wa-tpl-1',
      },
      adminUser,
    );

    expect(whatsappServiceMock.uploadMediaBuffer).toHaveBeenCalledTimes(1);
    expect(whatsappServiceMock.sendLeadStageMessage).toHaveBeenCalledTimes(1);
    expect(whatsappServiceMock.sendLeadStageMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '+919876543210',
        metaTemplateId: 42,
        variables: expect.objectContaining({
          '1': 'Aarav Sharma',
          '2': created.proposalNumber,
          header_media_id: '9988776655',
          header_filename: `Proposal-${created.proposalNumber}.pdf`,
        }),
      }),
    );
    expect(res.whatsappRecipients[0].status).toBe('SENT');
    expect((res.whatsappRecipients[0] as any).providerMessageId).toBe('wamid-tpl-1');

    const registry = getStageVariableFieldRegistry();
    const waKeys = registry.whatsapp.map((f) => f.key);
    expect(waKeys).toEqual(
      expect.arrayContaining([
        'leadName',
        'businessName',
        'phone',
        'assignedEmployeeName',
        'assignedEmployeePhone',
        'companyName',
        'stage',
        'proposal_number',
        'customer_name',
        'proposal_date',
        'package_name',
        'package_start_date',
        'package_end_date',
        'subtotal',
        'discount',
        'net_total',
        'valid_until',
      ]),
    );
    expect(waKeys).not.toContain('proposal_pdf');
  });

  it('captures detailed Meta webhook & Graph API error diagnostics, isolates mixed WhatsApp recipients, and retries failed only', async () => {
    const webhookErr = formatMetaWebhookFailureReason({
      code: 131026,
      title: 'Message undeliverable',
      error_data: { details: 'Message Undeliverable' },
    });
    expect(webhookErr).toContain('Meta #131026');
    expect(webhookErr).toContain('Message undeliverable');
    expect(webhookErr).toContain('WhatsApp could not deliver this message. Please verify that the number is registered on WhatsApp, the recipient can receive messages, and their app is updated.');
    expect(classifyWhatsAppError(400, '131026')).toBe(WHATSAPP_ERROR_CODES.MESSAGE_UNDELIVERABLE);

    const graphErr = formatMetaGraphErrorDetails({
      response: {
        status: 400,
        data: {
          error: {
            code: 131030,
            error_subcode: 2494002,
            message: 'Recipient phone number not in allowed list',
          },
        },
      },
    });
    expect(graphErr.httpStatus).toBe(400);
    expect(graphErr.code).toBe('131030');
    expect(graphErr.subcode).toBe('2494002');
    expect(graphErr.formatted).toContain('HTTP 400 / Meta #131030.2494002');

    const created = await service.createProposal(
      {
        leadId: 101,
        customerName: 'Aarav Sharma',
        posDate: '2026-12-06',
        items: [{ planId: 10, planName: 'Growth Plan', planType: 'MONTHLY', quantity: 1, unitPrice: 2999 }],
      },
      adminUser,
    );

    await expect(
      service.updateRecipients(created.id, { whatsapp: ['1234567890'] }, adminUser),
    ).rejects.toThrow('Invalid WhatsApp phone number');

    whatsappServiceMock.sendDocumentMessage
      .mockResolvedValueOnce({ success: true, messageId: 'wamid-ok-1' })
      .mockResolvedValueOnce({
        success: false,
        errorCode: '131026',
        providerStatus: 400,
        message: webhookErr,
      });

    const firstSend = await service.sendProposal(
      created.id,
      {
        channels: { whatsapp: ['+919876543210', '+917990109322'] },
        attemptKey: 'mixed-wa-1',
      },
      adminUser,
    );

    expect(firstSend.whatsappRecipients.find((r: any) => r.recipient === '+919876543210')?.status).toBe('SENT');
    const failedRec: any = firstSend.whatsappRecipients.find((r: any) => r.recipient === '+917990109322');
    expect(failedRec?.status).toBe('FAILED');
    expect(failedRec?.errorMessage).toContain('Meta #131026');

    whatsappServiceMock.sendDocumentMessage.mockClear();
    whatsappServiceMock.sendDocumentMessage.mockResolvedValueOnce({ success: true, messageId: 'wamid-retry-1' });

    const retryRes = await service.retryFailedRecipients(
      created.id,
      { channel: 'WHATSAPP', attemptKey: 'retry-wa-1' },
      adminUser,
    );
    expect(whatsappServiceMock.sendDocumentMessage).toHaveBeenCalledTimes(1);
    expect(whatsappServiceMock.sendDocumentMessage).toHaveBeenCalledWith(
      expect.objectContaining({ to: '+917990109322' }),
    );
    expect(retryRes.whatsappRecipients.find((r: any) => r.recipient === '+917990109322')?.status).toBe('SENT');
  });

  it('keeps WhatsApp 131026 failures strictly isolated from Email delivery records and retries', async () => {
    const created = await service.createProposal(
      {
        leadId: 101,
        customerName: 'Aarav Sharma',
        customerPhone: '+917990109322',
        customerEmail: 'aarav@sharmadental.in',
        posDate: '2026-12-06',
        items: [{ planId: 10, planName: 'Growth Plan', planType: 'MONTHLY', quantity: 1, unitPrice: 2999 }],
      },
      adminUser,
    );

    whatsappServiceMock.sendDocumentMessage.mockResolvedValueOnce({
      success: false,
      errorCode: '131026',
      message: 'Meta #131026: Message undeliverable',
    });
    emailServiceMock.sendEmail.mockResolvedValueOnce({ messageId: 'email-ok-99' });

    const res = await service.sendProposal(
      created.id,
      {
        channels: {
          whatsapp: ['+917990109322'],
          email: ['aarav@sharmadental.in'],
        },
        attemptKey: 'wa-fail-email-ok',
      },
      adminUser,
    );

    expect(res.whatsapp?.status).toBe('FAILED');
    expect(res.whatsapp?.errorMessage).toContain('Meta #131026');
    expect(res.email?.status).toBe('SENT');
    expect(res.email?.errorMessage ?? null).toBeNull();
    expect(res.emailRecipients).toHaveLength(1);
    expect(res.emailRecipients[0].recipient).toBe('aarav@sharmadental.in');
    expect(res.emailRecipients[0].channel).toBe('EMAIL');

    // Retrying WHATSAPP must never re-trigger Email
    emailServiceMock.sendEmail.mockClear();
    whatsappServiceMock.sendDocumentMessage.mockResolvedValueOnce({ success: true, messageId: 'wamid-fixed-1' });
    await service.retryFailedRecipients(created.id, { channel: 'WHATSAPP', attemptKey: 'wa-only-retry' }, adminUser);
    expect(emailServiceMock.sendEmail).not.toHaveBeenCalled();
  });

  it('resolves businessName from linked lead.companyName (e.g. Body Mechanics Gym) instead of literal key or agency name, with safe fallback', async () => {
    const vars = buildPosProposalVariables({
      proposalNumber: 'POS-20261207-1001',
      customerName: 'Rahul Verma',
      proposalDate: '2026-12-07T00:00:00.000Z',
      packageStartDate: '2026-12-07T00:00:00.000Z',
      packageEndDate: '2027-01-06T00:00:00.000Z',
      subtotal: 10000,
      discountAmount: 1000,
      netTotal: 9000,
      tenant: { name: 'Quik Boom Marketing Agency', companyName: 'Quik Boom Marketing Agency' },
      lead: { firstName: 'Rahul', lastName: 'Verma', companyName: 'Body Mechanics Gym' },
      items: [{ planName: 'Gym Pro Plan' }],
    });

    expect(vars.businessName).toBe('Body Mechanics Gym');
    expect(vars.businessName).not.toBe('businessName');
    expect(vars.businessName).not.toBe('Quik Boom Marketing Agency');
    expect(vars.customer_name).toBe('Rahul Verma');

    // Fallback to customerName when companyName is missing, and to 'Customer' when both are missing
    expect(resolveProposalBusinessName({ customerName: 'Aarav Sharma', tenant: { companyName: 'Quik Boom Marketing Agency' } })).toBe('Aarav Sharma');
    expect(resolveProposalBusinessName({ tenant: { companyName: 'Quik Boom Marketing Agency' } })).toBe('Customer');

    const created = await service.createProposal(
      {
        leadId: 101,
        customerName: 'Aarav Sharma',
        posDate: '2026-12-07',
        items: [{ planId: 10, planName: 'Growth Plan', planType: 'MONTHLY', quantity: 1, unitPrice: 2999 }],
      },
      adminUser,
    );

    await service.sendProposal(
      created.id,
      {
        channels: { whatsapp: ['+919876543210'] },
        whatsappTemplateId: 42,
        variableMapping: {
          '1': 'businessName',
          '2': 'proposal_number',
          '3': 'net_total',
        },
        attemptKey: 'wa-biz-name-1',
      },
      adminUser,
    );

    expect(whatsappServiceMock.sendLeadStageMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '+919876543210',
        metaTemplateId: 42,
        variables: expect.objectContaining({
          '1': 'Sharma Dental',
          '2': created.proposalNumber,
          header_media_id: '9988776655',
        }),
      }),
    );
  });

  it('renders only actual selected plan details (Plan A with limits, Plan B without limits, Plan C name/price only) and preserves historical snapshots', async () => {
    // Add Plan B (description + features, no limits) and Plan C (name + price only)
    plans.push(
      {
        id: 20,
        name: 'Social Media Retainer',
        code: 'SMM',
        description: 'Monthly reels and creative management',
        monthlyPrice: 12000,
        yearlyPrice: 120000,
        userLimit: null,
        leadLimit: null,
        storageLimit: null,
        features: ['12 Reels / Month', '15 Static Posts'],
        isActive: true,
        deletedAt: null,
      },
      {
        id: 30,
        name: 'One-Time Audit',
        code: 'AUDIT',
        description: null,
        monthlyPrice: 2500,
        yearlyPrice: 2500,
        userLimit: null,
        leadLimit: null,
        storageLimit: null,
        features: [],
        isActive: true,
        deletedAt: null,
      },
    );

    // 1. Plan A (Growth Plan: userLimit 10, leadLimit 1000) + Plan B (no limits)
    const propAB = await service.createProposal(
      {
        leadId: 101,
        customerName: 'Aarav Sharma',
        posDate: '2026-12-07',
        items: [
          { planId: 10, planName: 'Growth Plan', planType: 'MONTHLY', quantity: 1, unitPrice: 2999 },
          { planId: 20, planName: 'Social Media Retainer', planType: 'MONTHLY', quantity: 1, unitPrice: 12000 },
        ],
      },
      adminUser,
    );

    expect(propAB.items[0].planSnapshot).toEqual(
      expect.objectContaining({ userLimit: 10, leadLimit: 1000, description: 'Monthly growth' }),
    );
    expect(propAB.items[1].planSnapshot).toEqual(
      expect.objectContaining({
        userLimit: null,
        leadLimit: null,
        storageQuota: null,
        description: 'Monthly reels and creative management',
        features: ['12 Reels / Month', '15 Static Posts'],
      }),
    );

    // Mutate Plan A in DB later; historical proposal PDF must NOT pick up the edited plan limits
    plans[0].userLimit = 999;
    plans[0].leadLimit = 999999;
    const pdfAB = await service.generateProposalPdf(propAB.id, adminUser);
    expect(pdfAB.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    // 2. Plan C (name + price only -> no SUBSCRIPTION PLAN DETAILS section)
    const propC = await service.createProposal(
      {
        leadId: 101,
        customerName: 'Aarav Sharma',
        posDate: '2026-12-07',
        items: [{ planId: 30, planName: 'One-Time Audit', planType: 'MONTHLY', quantity: 1, unitPrice: 2500 }],
      },
      adminUser,
    );
    expect(propC.items[0].planSnapshot).toEqual(
      expect.objectContaining({
        description: null,
        duration: null,
        userLimit: null,
        leadLimit: null,
        storageQuota: null,
        features: [],
      }),
    );
    const pdfC = await service.generateProposalPdf(propC.id, adminUser);
    expect(pdfC.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    // Direct PDF utility check: Plan C uncompresses without SUBSCRIPTION PLAN DETAILS or Users Limit
    const directC = await generatePosProposalPdfBuffer({
      proposalNumber: 'POS-TEST-C',
      status: 'DRAFT',
      posDate: '2026-12-07',
      customerName: 'Aarav Sharma',
      subtotal: 2500,
      discountType: 'FIXED',
      discountValue: 0,
      discountAmount: 0,
      netTotal: 2500,
      companyName: 'QB Suite',
      items: [
        {
          planName: 'One-Time Audit',
          planType: 'ONE_TIME',
          quantity: 1,
          unitPrice: 2500,
          lineTotal: 2500,
        },
      ],
    });
    expect(directC.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(directC.toString('latin1')).not.toContain('SUBSCRIPTION PLAN DETAILS');
    expect(directC.toString('latin1')).not.toContain('Users Limit');
  });

  it('sends email-only POS proposal with PDF attachment, resolves all 10 POS variables, handles SMTP timeout, and retries failed email only', async () => {
    const created = await service.createProposal(
      {
        leadId: 101,
        customerName: 'Aarav Sharma',
        customerEmail: 'aarav@sharmadental.in',
        posDate: '2026-12-07',
        packageStartDate: '2026-12-07',
        packageEndDate: '2027-01-06',
        discountType: 'FIXED',
        discountValue: 500,
        items: [{ planId: 10, planName: 'Growth Plan', planType: 'MONTHLY', quantity: 1, unitPrice: 2999 }],
      },
      adminUser,
    );

    emailServiceMock.sendEmail
      .mockResolvedValueOnce({ messageId: 'smtp-msg-1' })
      .mockRejectedValueOnce(new Error('ETIMEDOUT connection timeout'));
    whatsappServiceMock.sendDocumentMessage.mockClear();

    const firstRes = await service.sendProposal(
      created.id,
      {
        channels: { email: ['aarav@sharmadental.in', 'finance@sharmadental.in'] },
        attemptKey: 'email-only-1',
      },
      adminUser,
    );

    expect(whatsappServiceMock.sendDocumentMessage).not.toHaveBeenCalled();
    expect(emailServiceMock.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'aarav@sharmadental.in',
        attachments: [
          expect.objectContaining({
            filename: `Proposal-${created.proposalNumber}.pdf`,
            contentType: 'application/pdf',
          }),
        ],
      }),
      expect.any(Object),
    );
    const attachedBuf = emailServiceMock.sendEmail.mock.calls[0][0].attachments[0].content as Buffer;
    expect(attachedBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    expect(firstRes.emailRecipients.find((r: any) => r.recipient === 'aarav@sharmadental.in')?.status).toBe('SENT');
    const timedOut: any = firstRes.emailRecipients.find((r: any) => r.recipient === 'finance@sharmadental.in');
    expect(timedOut?.status).toBe('FAILED');
    expect(timedOut?.errorMessage).toContain('connection timeout');

    // Retry EMAIL only -> must NOT resend aarav@sharmadental.in and must NOT touch WhatsApp
    emailServiceMock.sendEmail.mockClear();
    emailServiceMock.sendEmail.mockResolvedValueOnce({ messageId: 'smtp-retry-2' });
    const retryRes = await service.retryFailedRecipients(
      created.id,
      { channel: 'EMAIL', attemptKey: 'email-retry-only' },
      adminUser,
    );

    expect(whatsappServiceMock.sendDocumentMessage).not.toHaveBeenCalled();
    expect(emailServiceMock.sendEmail).toHaveBeenCalledTimes(1);
    expect(emailServiceMock.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'finance@sharmadental.in' }),
      expect.any(Object),
    );
    expect(retryRes.emailRecipients.find((r: any) => r.recipient === 'finance@sharmadental.in')?.status).toBe('SENT');
  });

  it('includes all four exact Terms & Conditions clauses in single-plan, multi-plan, and multi-page POS proposal PDFs without duplication', async () => {
    const extractPdfText = (pdfBuf: Buffer): string => {
      const raw = pdfBuf.toString('latin1');
      const parts: string[] = [];
      const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
      let match: RegExpExecArray | null;
      while ((match = streamRegex.exec(raw)) !== null) {
        try {
          const inflated = zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1');
          parts.push(inflated);
          const decodedLines = inflated
            .split(/\r?\n/)
            .map((line) => {
              const hexChunks = Array.from(line.matchAll(/<([0-9a-fA-F]+)>/g), (m) =>
                m[1].length % 2 === 0 ? Buffer.from(m[1], 'hex').toString('latin1') : '',
              );
              return hexChunks.join('');
            })
            .filter(Boolean);
          parts.push(decodedLines.join('\n'));
        } catch {
          // Non-deflated stream
        }
      }
      return parts.join('\n');
    };

    const expectedClauses = [
      'TERMS & CONDITIONS',
      'All services will be provided as per the agreed package.',
      '50% advance payment is mandatory to initiate the project.',
      'Project timelines are subject to the timely submission of required information',
      'agency does not guarantee specific results, sales, leads, or business growth.',
    ];

    // 1. Single plan (no details)
    const singlePdf = await generatePosProposalPdfBuffer({
      proposalNumber: 'POS-TC-1',
      status: 'DRAFT',
      posDate: '2026-12-07',
      customerName: 'Aarav Sharma',
      subtotal: 2500,
      discountType: 'FIXED',
      discountValue: 0,
      discountAmount: 0,
      netTotal: 2500,
      companyName: 'QB Suite',
      items: [{ planName: 'One-Time Audit', planType: 'ONE_TIME', quantity: 1, unitPrice: 2500, lineTotal: 2500 }],
    });
    expect(singlePdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    const singleText = extractPdfText(singlePdf);
    for (const clause of expectedClauses) {
      expect(singleText).toContain(clause);
    }
    expect(singleText.match(/TERMS & CONDITIONS/g)?.length).toBe(1);
    expect(singleText).not.toContain('Page 1 of');

    // 1b. Standard proposal with plan description, limits, and features fits on ONE A4 page with all 4 Terms
    const standardOnePage = await generatePosProposalPdfBuffer({
      proposalNumber: 'POS-TC-STD',
      status: 'SENT',
      posDate: '2026-12-07',
      customerName: 'Body Mechanics Gym',
      subtotal: 15000,
      discountType: 'FIXED',
      discountValue: 1500,
      discountAmount: 1500,
      netTotal: 13500,
      companyName: 'QUIK BOOM MARKETING AGENCY',
      items: [
        {
          planName: 'Growth Plan',
          planCode: 'GROWTH',
          planType: 'MONTHLY',
          description: 'Monthly digital marketing and lead generation retainer.',
          userLimit: 10,
          leadLimit: 1000,
          storageQuota: '10 GB Storage',
          features: ['Meta & Google Ads Management', '12 Reels / Month', 'Weekly Performance Report', 'CRM Access'],
          quantity: 1,
          unitPrice: 15000,
          lineTotal: 15000,
        },
      ],
    });
    const stdText = extractPdfText(standardOnePage);
    for (const clause of expectedClauses) {
      expect(stdText).toContain(clause);
    }
    expect(stdText).not.toContain('Page 1 of');

    // 2. Multiple plans + long feature descriptions spanning multiple pages
    const longFeatures = Array.from({ length: 28 }, (_, i) => `Deliverable item #${i + 1}: Full campaign setup, weekly reporting, and optimization support.`);
    const multiPagePdf = await generatePosProposalPdfBuffer({
      proposalNumber: 'POS-TC-MULTI',
      status: 'SENT',
      posDate: '2026-12-07',
      customerName: 'Body Mechanics Gym',
      subtotal: 25000,
      discountType: 'FIXED',
      discountValue: 0,
      discountAmount: 0,
      netTotal: 25000,
      companyName: 'Quik Boom Marketing Agency',
      items: [
        {
          planName: 'Growth Plan',
          planType: 'MONTHLY',
          description: 'Comprehensive digital marketing package',
          features: longFeatures,
          quantity: 1,
          unitPrice: 15000,
          lineTotal: 15000,
        },
        {
          planName: 'Lead Generation Add-on',
          planType: 'MONTHLY',
          description: 'Paid ads management',
          features: ['Meta Ads', 'Google Search Ads'],
          quantity: 1,
          unitPrice: 10000,
          lineTotal: 10000,
        },
      ],
    });
    expect(multiPagePdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    const multiText = extractPdfText(multiPagePdf);
    for (const clause of expectedClauses) {
      expect(multiText).toContain(clause);
    }
    expect(multiText.match(/TERMS & CONDITIONS/g)?.length).toBe(1);
    expect(multiText).toMatch(/Page 2 of \d+/);
  });

  it('conditionally displays Seat Capacity, Lead Limit, and Storage in PDFs only when configured (including 0 vs null)', async () => {
    const extractPdfText = (pdfBuf: Buffer): string => {
      const raw = pdfBuf.toString('latin1');
      const parts: string[] = [];
      const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
      let match: RegExpExecArray | null;
      while ((match = streamRegex.exec(raw)) !== null) {
        try {
          const inflated = zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1');
          const decodedLines = inflated
            .split(/\r?\n/)
            .map((line) =>
              Array.from(line.matchAll(/<([0-9a-fA-F]+)>/g), (m) =>
                m[1].length % 2 === 0 ? Buffer.from(m[1], 'hex').toString('latin1') : '',
              ).join(''),
            )
            .filter(Boolean);
          parts.push(decodedLines.join('\n'));
        } catch {
          // ignore
        }
      }
      return parts.join('\n');
    };

    // Plan with Seat Capacity + Storage only (no Lead Limit) and another plan with 0 Seat Capacity
    const pdf = await generatePosProposalPdfBuffer({
      proposalNumber: 'POS-QUOTA-1',
      status: 'DRAFT',
      posDate: '2026-12-07',
      customerName: 'Body Mechanics Gym',
      subtotal: 15000,
      discountType: 'FIXED',
      discountValue: 0,
      discountAmount: 0,
      netTotal: 15000,
      companyName: 'QUIK BOOM MARKETING AGENCY',
      items: [
        {
          planName: 'Plan B',
          planType: 'MONTHLY',
          description: 'Two quotas only',
          userLimit: 10,
          leadLimit: null,
          storageQuota: '5 GB',
          quantity: 1,
          unitPrice: 10000,
          lineTotal: 10000,
        },
        {
          planName: 'Plan Zero',
          planType: 'MONTHLY',
          description: 'Explicit zero seat capacity',
          userLimit: 0,
          leadLimit: null,
          storageQuota: null,
          quantity: 1,
          unitPrice: 5000,
          lineTotal: 5000,
        },
      ],
    });
    const text = extractPdfText(pdf);
    expect(text).toContain('QUOTAS & LIMITS: Seat Capacity: 10');
    expect(text).toContain('Storage: 5 GB');
    expect(text).not.toContain('Lead Limit');
    expect(text).toContain('QUOTAS & LIMITS: Seat Capacity: 0');
  });

  describe('lead stage after proposal delivery', () => {
    const create = (leadId: number) =>
      service.createProposal(
        {
          leadId,
          customerName: 'Test Lead',
          customerPhone: '9876543210',
          customerEmail: 'lead@example.com',
          posDate: '2026-12-08',
          items: [{ planId: 10, planName: 'Growth Plan', planType: 'QUARTERLY', quantity: 1, unitPrice: 0 }],
        },
        adminUser,
      );
    const lead = (id: number) => leads.find((l) => l.id === id);

    beforeEach(() => {
      leads.push({
        id: 103, customerId: 1, firstName: 'New', lastName: 'Lead', phone: '9876543210', email: 'lead@example.com',
        status: LeadStatus.NEW, stageId: 1, stage: stages[0], deletedAt: null,
        updatedAt: new Date('2026-12-01T00:00:00Z'), convertedCustomer: null,
      });
    });

    it.each([
      [103, 'NEW'],
      [100, 'CONTACTED'],
      [101, 'DETAILS_SENT'],
    ])('creates a proposal for a %s-stage lead without changing its stage', async (leadId) => {
      const before = { status: lead(leadId).status, stageId: lead(leadId).stageId };
      const created = await create(leadId);
      expect(created.items[0].unitPrice).toBe(8499);
      expect(lead(leadId).status).toBe(before.status);
      expect(lead(leadId).stageId).toBe(before.stageId);
      expect(leadRepositoryMock.updateStatus).not.toHaveBeenCalled();
      expect(timeline).toEqual([
        expect.objectContaining({
          leadId,
          action: 'POS_PROPOSAL_CREATED',
          metadata: expect.objectContaining({
            proposalNumber: created.proposalNumber,
            items: [expect.objectContaining({ planName: 'Growth Plan', billingCycle: 'Quarterly' })],
            netTotal: 8499,
          }),
        }),
      ]);
    });

    it('moves the lead to PROPOSAL_SENT after a successful WhatsApp send, without triggering stage automation', async () => {
      const created = await create(103);
      await service.sendProposal(created.id, { channels: ['WHATSAPP'] }, adminUser);
      expect(lead(103).status).toBe(LeadStatus.PROPOSAL_SENT);
      expect(lead(103).stageId).toBe(4);
      expect(statusHistory).toHaveLength(1);
      expect(statusHistory[0]).toEqual(
        expect.objectContaining({ fromStatus: LeadStatus.NEW, toStatus: LeadStatus.PROPOSAL_SENT, fromStageId: 1, toStageId: 4, outbox: undefined }),
      );
      expect(statusHistory[0].notes).toContain(created.proposalNumber);
      expect(timeline.find((t) => t.action === 'POS_PROPOSAL_SENT')?.metadata).toEqual(
        expect.objectContaining({
          proposalId: created.id,
          whatsappStatus: 'SENT',
          emailStatus: 'NOT_SELECTED',
          channels: ['WHATSAPP'],
          stageOutcome: 'MOVED',
          previousStage: 'New',
          newStage: 'Proposal Sent',
        }),
      );
    });

    it('moves the lead after a successful Email-only send', async () => {
      const created = await create(100);
      await service.sendProposal(created.id, { channels: ['EMAIL'] }, adminUser);
      expect(lead(100).status).toBe(LeadStatus.PROPOSAL_SENT);
      expect(statusHistory).toHaveLength(1);
    });

    it('moves once when both channels are selected and only one succeeds', async () => {
      whatsappServiceMock.sendDocumentMessage.mockResolvedValueOnce({ success: false, error: 'Not on WhatsApp' });
      const created = await create(101);
      await service.sendProposal(created.id, { channels: ['WHATSAPP', 'EMAIL'] }, adminUser);
      expect(lead(101).status).toBe(LeadStatus.PROPOSAL_SENT);
      expect(statusHistory).toHaveLength(1);
      expect(timeline.find((t) => t.action === 'POS_PROPOSAL_SENT')?.metadata).toEqual(
        expect.objectContaining({ whatsappStatus: 'FAILED', emailStatus: 'SENT', channels: ['EMAIL'] }),
      );
    });

    it('keeps the stage when all channels fail, then moves exactly once on retry with no duplicate history', async () => {
      whatsappServiceMock.sendDocumentMessage.mockResolvedValueOnce({ success: false, error: 'Provider down' });
      emailServiceMock.sendEmail.mockRejectedValueOnce(new Error('SMTP timeout'));
      const created = await create(103);
      await service.sendProposal(created.id, { channels: ['WHATSAPP', 'EMAIL'], attemptKey: 'a1' }, adminUser);
      expect(lead(103).status).toBe(LeadStatus.NEW);
      expect(statusHistory).toHaveLength(0);
      expect(proposals.find((p) => p.id === created.id)?.status).toBe('DRAFT');
      expect(timeline.find((t) => t.action === 'POS_PROPOSAL_SEND_FAILED')?.metadata).toEqual(
        expect.objectContaining({ whatsappStatus: 'FAILED', emailStatus: 'FAILED', stageOutcome: 'NOT_ATTEMPTED_ALL_CHANNELS_FAILED' }),
      );

      await service.retryFailedRecipients(created.id, { attemptKey: 'a2' }, adminUser);
      expect(lead(103).status).toBe(LeadStatus.PROPOSAL_SENT);
      expect(statusHistory).toHaveLength(1);

      // Replaying the same attempt and re-sending to already-sent recipients adds nothing
      await service.sendProposal(created.id, { channels: ['WHATSAPP', 'EMAIL'], attemptKey: 'a2' }, adminUser);
      await service.sendProposal(created.id, { channels: ['WHATSAPP', 'EMAIL'] }, adminUser);
      expect(statusHistory).toHaveLength(1);
      expect(proposals.filter((p) => p.leadId === 103)).toHaveLength(1);
      expect(timeline.filter((t) => t.action === 'POS_PROPOSAL_SENT')).toHaveLength(1);
    });

    it('records one transition when two sends race for the same lead', async () => {
      const a = await create(100);
      const b = await create(100);
      await Promise.all([
        service.sendProposal(a.id, { channels: ['EMAIL'] }, adminUser),
        service.sendProposal(b.id, { channels: ['EMAIL'] }, adminUser),
      ]);
      expect(lead(100).status).toBe(LeadStatus.PROPOSAL_SENT);
      expect(statusHistory).toHaveLength(1);
      const outcomes = timeline.filter((t) => t.action === 'POS_PROPOSAL_SENT').map((t) => t.metadata.stageOutcome).sort();
      expect(outcomes).toEqual(['ALREADY_PROPOSAL_SENT', 'MOVED']);
    });

    it('does not overwrite a terminal (WON) lead or downgrade a later-stage lead, but still records the activity', async () => {
      const won = await create(102);
      await service.sendProposal(won.id, { channels: ['EMAIL'] }, adminUser);
      expect(lead(102).status).toBe(LeadStatus.WON);

      stages.push({ id: 7, customerId: null, key: 'NEGOTIATION', name: 'Negotiation', sortOrder: 4.5, isActive: true, deletedAt: null });
      leads.push({
        id: 104, customerId: 1, firstName: 'Neg', lastName: 'Lead', phone: '9876543210', email: 'neg@example.com',
        status: LeadStatus.NEGOTIATION, stageId: 7, stage: stages[6], deletedAt: null,
        updatedAt: new Date('2026-12-01T00:00:00Z'), convertedCustomer: null,
      });
      const neg = await create(104);
      await service.sendProposal(neg.id, { channels: ['EMAIL'] }, adminUser);
      expect(lead(104).status).toBe(LeadStatus.NEGOTIATION);

      expect(statusHistory).toHaveLength(0);
      const outcomes = timeline.filter((t) => t.action === 'POS_PROPOSAL_SENT').map((t) => t.metadata.stageOutcome);
      expect(outcomes).toEqual(['TERMINAL_STAGE', 'LATER_STAGE']);
    });

    it('moves the lead when the tenant names its Proposal Sent stage PROPOSAL_SEND / PROPOSAL (no exact PROPOSAL_SENT key)', async () => {
      const row = stages.find((st) => st.key === 'PROPOSAL_SENT')!;
      row.key = 'PROPOSAL_SEND';
      const created = await create(103);
      await service.sendProposal(created.id, { channels: ['WHATSAPP'] }, adminUser);
      expect(lead(103).stageId).toBe(4);
      expect(timeline.find((t) => t.action === 'POS_PROPOSAL_SENT')?.metadata).toEqual(
        expect.objectContaining({ stageOutcome: 'MOVED', newStage: 'Proposal Sent' }),
      );
      row.key = 'PROPOSAL';
      const created2 = await create(100);
      await service.sendProposal(created2.id, { channels: ['EMAIL'] }, adminUser);
      expect(lead(100).stageId).toBe(4);
    });

    it('recognises Proposal Sent stage by key or name', () => {
      expect(isProposalSentStage({ key: 'proposal-sent', name: 'x' })).toBe(true);
      expect(isProposalSentStage({ key: 'CUSTOM_1', name: 'Proposal Sent' })).toBe(true);
      expect(isProposalSentStage({ key: 'WON', name: 'Won' })).toBe(false);
    });

    it('decides transitions from configured pipeline order', () => {
      const target = { id: 4, sortOrder: 8 };
      expect(decideProposalSentTransition({ status: 'NEW' }, { id: 1, key: 'NEW', sortOrder: 1 }, target)).toBe('MOVE');
      expect(decideProposalSentTransition({ status: 'PROPOSAL_SENT' }, { id: 4, key: 'PROPOSAL_SENT', sortOrder: 8 }, target)).toBe('ALREADY_PROPOSAL_SENT');
      expect(decideProposalSentTransition({ status: 'NEGOTIATION' }, { id: 9, key: 'NEGOTIATION', sortOrder: 9 }, target)).toBe('LATER_STAGE');
      expect(decideProposalSentTransition({ status: 'LOST' }, { id: 12, key: 'LOST', sortOrder: 12 }, target)).toBe('TERMINAL_STAGE');
      expect(decideProposalSentTransition({ status: 'WON' }, null, target)).toBe('TERMINAL_STAGE');
      // A custom tenant stage placed after Proposal Sent is not downgraded
      expect(decideProposalSentTransition({ status: 'FOLLOW_UP' }, { id: 50, key: 'DEMO_DONE', sortOrder: 8.5 }, target)).toBe('LATER_STAGE');
      // No stage row and no order information -> allowed
      expect(decideProposalSentTransition({ status: 'CONTACTED' }, null, target)).toBe('MOVE');
    });
  });
});
