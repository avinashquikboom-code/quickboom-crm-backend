import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { LeadPlanProposal, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { LeadRepository } from './lead.repository';
import { EmailService } from '../email/email.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import {
  CreateCustomPlanProposalDto,
  CreateStandardPlanProposalDto,
  CustomPlanProposalConfigDto,
  ResendPlanProposalDto,
  SetPlanPreferenceDto,
} from './dto/lead-plan-proposal.dto';
import { generatePlanProposalPdfBuffer } from '../../common/utils/plan-proposal-pdf.util';
import {
  composeProposalDocument,
  formatProposalItem,
  hasLostFeatureData,
  loadProposalDocument,
  normalizeProposalItems,
  ProposalDocument,
  ProposalDocumentSource,
  ProposalParties,
} from '../../common/utils/plan-proposal-document.util';
import { normalizeStageToken } from './lead-stage-automation.util';

const DEFAULT_PLAN_CODE = 'STANDARD';

type PlanProposalWorkflowState = {
  planPreferenceType: string | null;
  customerRequirements: string | null;
  planPreferenceReady: boolean;
  activePlanProposalType: string | null;
  planProposalWorkflowAt: Date | null;
};

type PlanProposalLeadContext = {
  id: number;
  customerId: number;
  email: string | null;
  phone: string | null;
  firstName: string;
  lastName: string;
  title: string;
  companyName?: string | null;
  customerRequirements: string | null;
  planPreferenceReady: boolean;
  planPreferenceType: string | null;
  activePlanProposalType: string | null;
};

export interface PlanProposalSnapshot {
  planId?: number;
  planName: string;
  planPrice: number;
  features?: string[];
  requirements?: string | null;
  validUntil?: string;
  terms?: string;
  customConfig?: Record<string, unknown>;
}

@Injectable()
export class LeadPlanProposalService {
  private readonly logger = new Logger(LeadPlanProposalService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly leadRepository: LeadRepository,
    private readonly emailService: EmailService,
    private readonly whatsappService: WhatsappService,
  ) {}

  private parsePlanFeatures(features: unknown): string[] {
    if (Array.isArray(features)) {
      return normalizeProposalItems(features).map(formatProposalItem);
    }
    if (features && typeof features === 'object') {
      return Object.values(features as Record<string, unknown>)
        .map((item) => String(item))
        .filter(Boolean);
    }
    if (typeof features === 'string' && features.trim()) {
      return normalizeProposalItems(features).map(formatProposalItem);
    }
    return [];
  }

  async listForLead(customerId: number, leadId: number) {
    await this.assertLead(customerId, leadId);
    const workflow = await this.prisma.lead.findFirst({
      where: { id: leadId, customerId, deletedAt: null },
      select: { planPreferenceType: true, customerRequirements: true, planPreferenceReady: true, activePlanProposalType: true, planProposalWorkflowAt: true },
    });
    const proposals = await this.prisma.leadPlanProposal.findMany({
      where: { customerId, leadId }, orderBy: [{ version: 'desc' }],
      include: { createdBy: { select: { id: true, firstName: true, lastName: true } } },
    });
    return { workflow, proposals };
  }

  async initiateWorkflow(customerId: number, lead: { id: number; title?: string; companyName?: string }) {
    const row = await this.prisma.lead.findFirst({
      where: { id: lead.id, customerId, deletedAt: null },
      select: { planProposalWorkflowAt: true, id: true },
    });
    if (!row) return;
    if (row.planProposalWorkflowAt) return;
    try {
      await this.prisma.lead.update({
        where: { id: lead.id },
        data: {
          planProposalWorkflowAt: new Date(),
          planPreferenceReady: false,
        },
      });
    } catch (err: any) {
      this.logger.warn(`[PLAN_PROPOSAL] Workflow init skipped (schema not ready?): ${err?.message || err}`);
      return;
    }
    await this.leadRepository.logTimeline(
      lead.id,
      'PLAN_PROPOSAL_WORKFLOW',
      'Plan proposal workflow started. Capture plan preference and requirements before sending.',
      { trigger: 'STAGE_PROPOSAL' },
    );
  }

  async setPreference(customerId: number, leadId: number, _userId: number, dto: SetPlanPreferenceDto) {
    await this.assertLead(customerId, leadId);
    const requirements = dto.customerRequirements.trim();
    if (!requirements) {
      throw new BadRequestException('Customer requirements are required before proposing a plan.');
    }
    const ready = dto.readyToPropose !== false;
    await this.prisma.lead.update({
      where: { id: leadId },
      data: {
        planPreferenceType: dto.planPreferenceType,
        customerRequirements: requirements,
        planPreferenceReady: ready,
        activePlanProposalType: dto.planPreferenceType === 'CUSTOM' ? 'CUSTOM' : null,
      },
    });
    await this.leadRepository.logTimeline(leadId, 'PLAN_PREFERENCE_SET', `Plan preference recorded: ${dto.planPreferenceType}`, {
      planPreferenceType: dto.planPreferenceType,
      ready,
    });
    return this.listForLead(customerId, leadId);
  }

  async listForTenant(customerId: number, query: { page?: string; limit?: string; search?: string; type?: string; source?: string; status?: string; startDate?: string; endDate?: string; createdById?: number }) {
    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const limit = Math.max(1, Math.min(50, Math.floor(Number(query.limit) || 20)));
    if (!Number.isSafeInteger(page)) throw new BadRequestException('Invalid page.');

    let start: Date | undefined;
    let end: Date | undefined;
    if (query.startDate || query.endDate) {
      start = query.startDate ? new Date(query.startDate) : undefined;
      end = query.endDate ? new Date(query.endDate) : undefined;
      if ((start && !Number.isFinite(+start)) || (end && !Number.isFinite(+end))) throw new BadRequestException('Invalid date range.');
      if (end) end.setUTCHours(23, 59, 59, 999);
      if (start && end && start > end) throw new BadRequestException('Invalid date range.');
    }

    const sourceFilter = String(query.source || '').trim().toUpperCase();
    const typeFilter = String(query.type || '').trim().toUpperCase();
    const includeLead =
      sourceFilter !== 'POS' && typeFilter !== 'POS';
    const includePos =
      sourceFilter !== 'ADMIN_PANEL' &&
      typeFilter !== 'DEFAULT' &&
      typeFilter !== 'CUSTOM' &&
      typeof (this.prisma as any).posProposal?.findMany === 'function';

    const leadWhere: Prisma.LeadPlanProposalWhereInput = { customerId };
    if (query.createdById) leadWhere.createdById = query.createdById;
    if (typeFilter === 'DEFAULT' || typeFilter === 'CUSTOM') leadWhere.proposalType = typeFilter;
    if (query.status) {
      leadWhere.status =
        String(query.status).toUpperCase() === 'SENT'
          ? { in: ['SENT', 'PARTIAL'] }
          : query.status;
    }
    if (query.search?.trim()) {
      const search = query.search.trim();
      leadWhere.OR = [
        { planName: { contains: search, mode: 'insensitive' } },
        { lead: { companyName: { contains: search, mode: 'insensitive' } } },
        { lead: { firstName: { contains: search, mode: 'insensitive' } } },
        { lead: { lastName: { contains: search, mode: 'insensitive' } } },
      ];
    }
    if (start || end) {
      leadWhere.createdAt = { gte: start, lte: end };
    }

    const posWhere: any = { deletedAt: null };
    if (customerId > 1) posWhere.tenantId = customerId;
    if (query.createdById) posWhere.createdById = query.createdById;
    if (query.status) {
      const st = String(query.status).trim().toUpperCase();
      posWhere.status = st === 'SENT' ? { in: ['SENT', 'PENDING'] } : st;
    }
    if (query.search?.trim()) {
      const search = query.search.trim();
      posWhere.OR = [
        { proposalNumber: { contains: search, mode: 'insensitive' } },
        { customerName: { contains: search, mode: 'insensitive' } },
        { customerPhone: { contains: search, mode: 'insensitive' } },
        { customerEmail: { contains: search, mode: 'insensitive' } },
        { items: { some: { planName: { contains: search, mode: 'insensitive' } } } },
      ];
    }
    if (start || end) {
      posWhere.createdAt = { gte: start, lte: end };
    }

    const fetchTake = page * limit;
    const [leadRows, leadTotal, posRows, posTotal] = await Promise.all([
      includeLead
        ? this.prisma.leadPlanProposal.findMany({
            where: leadWhere,
            take: includePos ? fetchTake : limit,
            skip: includePos ? 0 : (page - 1) * limit,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            include: {
              lead: { select: { id: true, companyName: true, firstName: true, lastName: true, email: true, phone: true } },
              createdBy: { select: { id: true, firstName: true, lastName: true } },
            },
          })
        : Promise.resolve([]),
      includeLead ? this.prisma.leadPlanProposal.count({ where: leadWhere }) : Promise.resolve(0),
      includePos
        ? (this.prisma as any).posProposal.findMany({
            where: posWhere,
            take: includeLead ? fetchTake : limit,
            skip: includeLead ? 0 : (page - 1) * limit,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            include: {
              items: true,
              lead: { select: { id: true, companyName: true, firstName: true, lastName: true, email: true, phone: true } },
              linkedCustomer: { select: { id: true, name: true, companyName: true, phone: true, email: true } },
              createdBy: { select: { id: true, firstName: true, lastName: true } },
              assignedEmployee: {
                select: {
                  id: true,
                  employeeCode: true,
                  firstName: true,
                  lastName: true,
                  profileImage: true,
                  designation: { select: { id: true, name: true } },
                },
              },
            },
          })
        : Promise.resolve([]),
      includePos ? (this.prisma as any).posProposal.count({ where: posWhere }) : Promise.resolve(0),
    ]);

    const normalizedLeads = leadRows.map((r: any) => ({
      ...r,
      source: 'ADMIN_PANEL',
      proposalNumber: `PROP-${r.leadId}-v${r.version || 1}`,
      billingCycle: r.customConfig?.billingCycle || null,
      originalAmount: r.planPrice ?? 0,
      discountAmount: r.discount ?? 0,
      taxAmount: 0,
      finalAmount: Math.max(0, Number(r.planPrice || 0) - Number(r.discount || 0)),
      customerName:
        r.lead?.companyName ||
        [r.lead?.firstName, r.lead?.lastName].filter(Boolean).join(' ') ||
        `Lead #${r.leadId}`,
      customerPhone: r.lead?.phone || null,
      customerEmail: r.lead?.email || null,
    }));

    const normalizedPos = posRows.map((p: any) => {
      const rawItems = Array.isArray(p.items) ? p.items : [];
      const firstItem = rawItems[0] || null;
      const snap = firstItem?.planSnapshot && typeof firstItem.planSnapshot === 'object' ? firstItem.planSnapshot : {};
      const items = rawItems.map((it: any, idx: number) => {
        const itSnap = it?.planSnapshot && typeof it.planSnapshot === 'object' ? it.planSnapshot : {};
        return {
          id: it.id,
          itemOrder: Number(itSnap.itemOrder || idx + 1),
          planId: it.planId ?? null,
          productId: itSnap.productId ?? null,
          itemType: itSnap.itemType || (it.planId ? 'PLAN' : itSnap.productId ? 'PRODUCT' : 'CUSTOM'),
          planName: it.planName,
          description: itSnap.description ?? null,
          billingCycle: it.planType || itSnap.billingCycle || 'MONTHLY',
          quantity: Number(it.quantity || 1),
          unitPrice: Number(it.unitPrice || 0),
          discount: Number(itSnap.totalDiscount ?? itSnap.discount ?? 0),
          taxableAmount: Number(itSnap.taxableAmount ?? it.lineTotal ?? 0),
          taxPct: Number(itSnap.taxPct ?? 0),
          taxAmount: Number(itSnap.taxAmount ?? 0),
          lineTotal: Number(it.lineTotal || 0),
        };
      });
      const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
      const totalTax = round2(items.reduce((s: number, it: any) => s + it.taxAmount, 0));
      const totalTaxable = round2(items.reduce((s: number, it: any) => s + it.taxableAmount, 0));
      const totalExtraCharges = round2(
        rawItems.reduce((s: number, it: any) => s + Number(it?.planSnapshot?.extraCharges || 0), 0),
      );
      return {
        id: `pos-${p.id}`,
        posProposalId: p.id,
        source: 'POS',
        proposalType: 'POS',
        proposalNumber: p.proposalNumber,
        version: 1,
        leadId: p.leadId || null,
        linkedCustomerId: p.linkedCustomerId || null,
        planId: firstItem?.planId || null,
        planName:
          items.length > 0
            ? items.map((it: any) => it.planName).join(', ')
            : 'POS Plan Proposal',
        billingCycle: firstItem?.planType || snap.billingCycle || null,
        planPrice: p.netTotal,
        originalAmount: p.subtotal ?? p.netTotal ?? 0,
        discount: p.discountAmount ?? 0,
        discountAmount: p.discountAmount ?? 0,
        discountType: p.discountType || 'PERCENTAGE',
        taxableAmount: totalTaxable,
        taxAmount: totalTax,
        taxPct: Number(snap.taxPct || 0),
        extraCharges: totalExtraCharges,
        finalAmount: p.netTotal ?? 0,
        invoiceId: snap.invoiceId || null,
        invoiceNo: snap.invoiceNo || null,
        subscriptionId: snap.subscriptionId || null,
        customerName:
          p.linkedCustomer?.companyName ||
          p.linkedCustomer?.name ||
          p.customerName ||
          'Customer',
        customerPhone: p.customerPhone || p.linkedCustomer?.phone || null,
        customerEmail: p.customerEmail || p.linkedCustomer?.email || null,
        status: p.status || 'SENT',
        emailStatus: 'PENDING',
        whatsappStatus: 'PENDING',
        createdAt: p.createdAt,
        createdBy: p.createdBy || null,
        assignedEmployeeId: p.assignedEmployeeId ?? null,
        assignedEmployee: p.assignedEmployee || null,
        lead: p.lead || null,
        linkedCustomer: p.linkedCustomer || null,
        items,
        notes: p.notes || null,
      };
    });

    let data: any[];
    if (includeLead && includePos) {
      data = [...normalizedLeads, ...normalizedPos]
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        .slice((page - 1) * limit, page * limit);
    } else {
      data = includePos ? normalizedPos : normalizedLeads;
    }

    return { data, meta: { page, limit, total: leadTotal + posTotal } };
  }

  async availablePlans(customerId: number, leadId: number) {
    await this.assertLead(customerId, leadId);
    // Plans are global catalog entries in the current schema; no tenant-specific
    // availability setting exists. Return only active, non-deleted plans.
    const rows = await this.prisma.plan.findMany({
      where: { isActive: true, deletedAt: null },
      select: {
        id: true,
        name: true,
        code: true,
        description: true,
        monthlyPrice: true,
        yearlyPrice: true,
        userLimit: true,
        leadLimit: true,
        storageLimit: true,
        features: true,
      },
      orderBy: { name: 'asc' },
    });
    return rows.map((row) => {
      const storageLimitBytes = row.storageLimit != null ? Number(row.storageLimit) : null;
      return {
        ...row,
        storageLimit: storageLimitBytes,
        storageLimitBytes,
      };
    });
  }

  async createStandardDraft(customerId: number, leadId: number, userId: number, dto: CreateStandardPlanProposalDto) {
    const lead = await this.assertLead(customerId, leadId);
    if (dto.idempotencyKey.length > 128) throw new BadRequestException('Invalid request key.');
    const relationshipManager = await this.relationshipManager(customerId, leadId);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Lead" WHERE id = ${leadId} AND "customerId" = ${customerId} FOR UPDATE`;
      const previous = await tx.leadPlanProposal.findUnique({ where: { idempotencyKey: dto.idempotencyKey } });
      if (previous) {
        if (previous.customerId !== customerId || previous.leadId !== leadId || previous.planId !== dto.planId || (previous.customConfig as any)?.billingCycle !== dto.billingCycle) {
          throw new BadRequestException('Request key is already in use.');
        }
        return { proposal: previous };
      }
      const plan = await tx.plan.findFirst({ where: { id: dto.planId, isActive: true, deletedAt: null } });
      if (!plan) throw new BadRequestException('Selected plan is not active.');
      const latest = await tx.leadPlanProposal.findFirst({ where: { customerId, leadId }, orderBy: { version: 'desc' }, select: { version: true } });
      const company = await tx.customer.findUnique({ where: { id: customerId }, select: { name: true, companyName: true } });
      const version = (latest?.version || 0) + 1;
      const draft = {
        customerId, leadId, createdById: userId, version,
        proposalType: 'DEFAULT', status: 'DRAFT', planId: plan.id, planName: plan.name,
        planPrice: dto.billingCycle === 'YEARLY' ? plan.yearlyPrice : plan.monthlyPrice,
        customerRequirements: lead.customerRequirements, idempotencyKey: dto.idempotencyKey,
      };
      const proposal = await tx.leadPlanProposal.create({ data: {
        ...draft,
        customConfig: this.withDocument(draft, {
          planCode: plan.code,
          monthlyPrice: plan.monthlyPrice,
          yearlyPrice: plan.yearlyPrice,
          userLimit: plan.userLimit,
          leadLimit: plan.leadLimit,
          storageLimitBytes: plan.storageLimit != null ? Number(plan.storageLimit) : null,
          features: this.parsePlanFeatures(plan.features),
          description: plan.description,
          billingCycle: dto.billingCycle,
          recipientName: `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || lead.title,
          businessName: lead.companyName || lead.title,
          issuerName: company?.companyName || company?.name || '',
        }, { relationshipManager }),
      } });
      if (!lead.planPreferenceReady) {
        await tx.lead.update({
          where: { id: leadId },
          data: {
            planPreferenceType: 'DEFAULT',
            planPreferenceReady: true,
            activePlanProposalType: 'DEFAULT',
          },
        });
      }
      return { proposal };
    });
  }

  async pdfForProposal(customerId: number, leadId: number, proposalId: number) {
    await this.assertLead(customerId, leadId);
    const record = await this.getProposal(customerId, leadId, proposalId);
    return generatePlanProposalPdfBuffer(await loadProposalDocument(this.prisma, record));
  }

  async previewDefault(customerId: number, leadId: number) {
    const lead = await this.assertLead(customerId, leadId);
    const plan = await this.resolveDefaultPlan();
    const snapshot = this.buildDefaultSnapshot(plan, lead.customerRequirements);
    return { proposalType: 'DEFAULT', preview: snapshot };
  }

  async previewCustom(customerId: number, leadId: number, config: CustomPlanProposalConfigDto) {
    const lead = await this.assertLead(customerId, leadId);
    return { proposalType: 'CUSTOM', preview: this.buildCustomSnapshot(config, lead.customerRequirements) };
  }

  async sendDefaultPlan(customerId: number, leadId: number, userId: number) {
    const lead = await this.assertLead(customerId, leadId);
    this.assertReadyToSend(lead, 'DEFAULT');
    if (lead.activePlanProposalType === 'CUSTOM') {
      throw new BadRequestException('A customized plan is selected. Send the custom proposal instead of the default package.');
    }
    const plan = await this.resolveDefaultPlan();
    const version = await this.nextVersion(leadId);
    const snapshot = this.buildDefaultSnapshot(plan, lead.customerRequirements);
    const company = await this.prisma.customer.findUnique({ where: { id: customerId }, select: { name: true, companyName: true } });
    const frozen = {
      leadId,
      version,
      proposalType: 'DEFAULT',
      planName: snapshot.planName,
      planPrice: snapshot.planPrice,
      customerRequirements: lead.customerRequirements,
      discount: 0,
      validUntil: snapshot.validUntil,
      terms: snapshot.terms,
    };
    const customConfig = this.withDocument(
      frozen,
      {
        features: snapshot.features ?? [],
        description: plan.description,
        billingCycle: 'MONTHLY',
        userLimit: plan.userLimit,
        leadLimit: plan.leadLimit,
        storageLimitBytes: plan.storageLimit != null ? Number(plan.storageLimit) : null,
        recipientName: `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || lead.title,
        businessName: lead.companyName || lead.title,
        issuerName: company?.companyName || company?.name || '',
      },
      { relationshipManager: await this.relationshipManager(customerId, leadId) },
    );
    const record = await this.prisma.leadPlanProposal.create({
      data: {
        customerId,
        leadId,
        version,
        proposalType: 'DEFAULT',
        status: 'DRAFT',
        planId: plan.id,
        planName: snapshot.planName,
        planPrice: snapshot.planPrice,
        currency: 'INR',
        customerRequirements: lead.customerRequirements,
        discount: 0,
        validUntil: snapshot.validUntil ? new Date(snapshot.validUntil) : undefined,
        terms: snapshot.terms,
        customConfig,
        createdById: userId || null,
        idempotencyKey: `plan-proposal:${leadId}:v${version}:default`,
      },
    });
    return this.deliverProposal(customerId, leadId, userId, record.id, { email: true, whatsapp: true });
  }

  async createCustomProposal(customerId: number, leadId: number, userId: number, dto: CreateCustomPlanProposalDto) {
    const lead = await this.assertLead(customerId, leadId);
    const items = normalizeProposalItems(dto.config.features);
    if (dto.config.features?.length && !items.length) {
      throw new BadRequestException('Each included service needs a name.');
    }
    // Older app builds send the plan description as "requirements"; never let that replace the lead's own.
    const sent = dto.customerRequirements?.trim() || '';
    const isDescriptionEcho = !!sent && sent === (dto.config.description || '').trim();
    const reqText = ((isDescriptionEcho ? '' : sent) || lead.customerRequirements || '').trim();
    const company = await this.prisma.customer.findUnique({ where: { id: customerId }, select: { name: true, companyName: true } });
    const recipientName = `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || lead.title;
    const businessName = lead.companyName || lead.title || recipientName;
    const issuerName = company?.companyName || company?.name || '';
    const relationshipManager = await this.relationshipManager(customerId, leadId);
    const meta = { recipientName, businessName, issuerName };

    const record = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Lead" WHERE id = ${leadId} AND "customerId" = ${customerId} FOR UPDATE`;
      if (dto.idempotencyKey && !dto.proposalId) {
        const existingByKey = await tx.leadPlanProposal.findUnique({ where: { idempotencyKey: dto.idempotencyKey } });
        if (existingByKey) {
          if (existingByKey.customerId !== customerId || existingByKey.leadId !== leadId) {
            throw new BadRequestException('Request key is already in use.');
          }
          return existingByKey;
        }
      }

      let existing: LeadPlanProposal | null = null;
      if (dto.proposalId) {
        existing = await tx.leadPlanProposal.findFirst({ where: { id: dto.proposalId, customerId, leadId } });
        if (!existing) throw new NotFoundException('Plan proposal not found');
      }

      const snapshot = this.buildCustomSnapshot(
        {
          ...dto.config,
          features: items,
          // Re-saving without a date must not look like an edit just because a day has passed.
          validUntil:
            dto.config.validUntil ||
            (existing?.validUntil ? new Date(existing.validUntil).toISOString().slice(0, 10) : undefined),
        },
        reqText || null,
        meta,
      );
      const content = {
        planId: dto.config.planId || null,
        planName: snapshot.planName,
        planPrice: snapshot.planPrice,
        customerRequirements: reqText || null,
        discount: dto.config.discount || 0,
        validUntil: snapshot.validUntil ? new Date(snapshot.validUntil) : null,
        terms: snapshot.terms || null,
      };
      const config = snapshot.customConfig ?? {};
      const build = (version: number) =>
        this.withDocument({ ...content, leadId, version, proposalType: 'CUSTOM' }, config, { relationshipManager });

      if (existing?.proposalType === 'CUSTOM') {
        if (this.contentKey(existing) === this.contentKey({ ...existing, ...content, customConfig: build(existing.version) })) {
          return existing;
        }
        // Only a draft that no delivery has ever touched may be rewritten. Anything else gets a new version.
        if (existing.status === 'DRAFT' && existing.emailStatus === 'PENDING' && existing.whatsappStatus === 'PENDING') {
          return tx.leadPlanProposal.update({
            where: { id: existing.id },
            data: { ...content, customConfig: build(existing.version) },
          });
        }
      }

      const latest = await tx.leadPlanProposal.findFirst({
        where: { leadId },
        orderBy: { version: 'desc' },
        select: { version: true },
      });
      const version = (latest?.version || 0) + 1;
      let idempotencyKey = dto.idempotencyKey || `plan-proposal:${leadId}:v${version}:custom`;
      if (dto.proposalId && dto.idempotencyKey) idempotencyKey = `${dto.idempotencyKey}:v${version}`;
      const created = await tx.leadPlanProposal.create({
        data: {
          ...content,
          customerId,
          leadId,
          version,
          proposalType: 'CUSTOM',
          status: 'DRAFT',
          currency: 'INR',
          customConfig: build(version),
          createdById: userId || null,
          idempotencyKey,
        },
      });
      await tx.lead.update({
        where: { id: leadId },
        data: {
          activePlanProposalType: 'CUSTOM',
          planPreferenceType: 'CUSTOM',
          planPreferenceReady: true,
          ...(reqText ? { customerRequirements: reqText } : {}),
        },
      });
      return created;
    });

    if (dto.sendImmediately === false) {
      return { proposal: record, delivered: false };
    }
    const hasExplicitChannel = dto.email !== undefined || dto.whatsapp !== undefined;
    const channels = hasExplicitChannel
      ? { email: dto.email === true, whatsapp: dto.whatsapp === true }
      : { email: true, whatsapp: true };
    return this.deliverProposal(customerId, leadId, userId, record.id, channels, false, {
      emailAddress: dto.emailAddress,
      phoneNumber: dto.phoneNumber,
    });
  }

  async sendDraft(customerId: number, leadId: number, proposalId: number, userId: number) {
    const record = await this.getProposal(customerId, leadId, proposalId);
    if (record.status === 'SENT' && record.emailStatus === 'SENT' && record.whatsappStatus === 'SENT') {
      throw new BadRequestException('This proposal version was already sent. Use resend to retry failed channels.');
    }
    return this.deliverProposal(customerId, leadId, userId, record.id, { email: true, whatsapp: true });
  }

  async resend(customerId: number, leadId: number, proposalId: number, userId: number, dto: ResendPlanProposalDto) {
    const record = await this.getProposal(customerId, leadId, proposalId);
    return this.deliverProposal(
      customerId,
      leadId,
      userId,
      record.id,
      { email: dto.email !== false, whatsapp: dto.whatsapp !== false },
      true,
      { emailAddress: dto.emailAddress, phoneNumber: dto.phoneNumber },
    );
  }

  private async deliverProposal(
    customerId: number,
    leadId: number,
    userId: number,
    proposalId: number,
    channels: { email: boolean; whatsapp: boolean },
    isResend = false,
    contact?: { emailAddress?: string; phoneNumber?: string },
  ) {
    const lead = await this.assertLead(customerId, leadId);
    const record = await this.getProposal(customerId, leadId, proposalId);
    if (hasLostFeatureData(record.customConfig)) {
      throw new BadRequestException(
        'The included services of this proposal were not saved. Create a new custom plan, enter the services again, and send that version.',
      );
    }
    // A retry must never send a channel already accepted by its provider.
    channels = {
      email: channels.email && record.emailStatus !== 'SENT',
      whatsapp: channels.whatsapp && record.whatsappStatus !== 'SENT',
    };
    if (!channels.email && !channels.whatsapp) {
      throw new BadRequestException('No unsent delivery channel selected.');
    }
    const emailRecipient = (contact?.emailAddress || lead.email || '').trim();
    const phoneRecipient = (contact?.phoneNumber || lead.phone || '').trim();
    if (channels.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRecipient)) {
      throw new BadRequestException('Enter a valid email address for email delivery.');
    }
    if (channels.whatsapp && (phoneRecipient.replace(/\D/g, '').length < 10 || phoneRecipient.replace(/\D/g, '').length > 15)) {
      throw new BadRequestException('Enter a valid phone number for WhatsApp delivery.');
    }
    if (!channels.email && record.emailStatus === 'PENDING') {
      await this.prisma.leadPlanProposal.updateMany({ where: { id: proposalId, customerId, leadId, emailStatus: 'PENDING' }, data: { emailStatus: 'SKIPPED' } });
    }
    if (!channels.whatsapp && record.whatsappStatus === 'PENDING') {
      await this.prisma.leadPlanProposal.updateMany({ where: { id: proposalId, customerId, leadId, whatsappStatus: 'PENDING' }, data: { whatsappStatus: 'SKIPPED' } });
    }
    const company = await this.prisma.customer.findUnique({ where: { id: customerId }, select: { name: true, companyName: true } });
    const companyName = company?.companyName || company?.name || 'QUIKBOOM';

    const leadName = `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || lead.title || 'Valued Customer';
    const pdfBuffer = await this.pdfForProposal(customerId, leadId, proposalId);
    const document = await loadProposalDocument(this.prisma, record);
    const proposalNo = document.proposalNo;

    let emailStatus = record.emailStatus;
    let emailMessageId = record.emailMessageId;
    let emailError = record.emailError;
    let emailSentAt = record.emailSentAt;
    let whatsappStatus = record.whatsappStatus;
    let whatsappMessageId = record.whatsappMessageId;
    let whatsappError = record.whatsappError;
    let whatsappSentAt = record.whatsappSentAt;

    const htmlBody = this.buildEmailHtml({ leadName, companyName, document });

    if (channels.email) {
      const claim = await this.prisma.leadPlanProposal.updateMany({ where: { id: proposalId, customerId, leadId, emailStatus: { in: ['PENDING', 'FAILED', 'SKIPPED'] } }, data: { emailStatus: 'PROCESSING' } });
      if (!claim.count) throw new BadRequestException('Email delivery is already in progress or has been sent.');
      const recipient = emailRecipient;
      if (!recipient) {
        emailStatus = 'FAILED';
        emailError = 'Lead email address is missing.';
      } else {
        try {
          const tpl = await this.prisma.emailTemplate.findFirst({
            where: { key: 'QUIKBOOM_PROPOSAL_SENT', deletedAt: null, isActive: true },
          }).catch(() => null);
          const subject = tpl?.subject?.replace(/\{\{\s*leadTitle\s*\}\}/g, leadName) || `Your Plan Proposal from ${companyName}`;
          const res = await this.emailService.sendEmail(
            {
              to: recipient,
              subject,
              html: htmlBody,
              attachments: [{ filename: `${proposalNo}.pdf`, content: pdfBuffer, contentType: 'application/pdf' }],
            },
            { customerId, id: userId },
          );
          emailStatus = res?.messageId ? 'SENT' : 'FAILED';
          emailMessageId = res?.messageId || null;
          emailError = res?.messageId ? null : 'Email provider did not confirm delivery.';
          emailSentAt = res?.messageId ? new Date() : null;
        } catch (err: any) {
          emailStatus = 'FAILED';
          emailError = err?.message || 'Email delivery failed';
        }
      }
    }

    if (channels.email) {
      await this.prisma.leadPlanProposal.update({ where: { id: proposalId }, data: { emailStatus, emailMessageId, emailError, emailSentAt } });
    }
    if (channels.whatsapp) {
      const claim = await this.prisma.leadPlanProposal.updateMany({ where: { id: proposalId, customerId, leadId, whatsappStatus: { in: ['PENDING', 'FAILED', 'SKIPPED'] } }, data: { whatsappStatus: 'PROCESSING' } });
      if (!claim.count) throw new BadRequestException('WhatsApp delivery is already in progress or has been sent.');
      const phone = phoneRecipient;
      if (!phone) {
        whatsappStatus = 'FAILED';
        whatsappError = 'Lead phone number is missing.';
      } else {
        try {
          const summary = `${document.planName} – INR ${document.finalPrice.toLocaleString('en-IN')}`;
          const customMessage = `Hi ${leadName}, your ${record.proposalType === 'CUSTOM' ? 'customized' : 'standard'} plan proposal (${summary}) from ${companyName} is ready. Please see the attached PDF. Reply here if you have questions.`;
          const wa = record.whatsappMessageId && record.whatsappStatus === 'FAILED'
            ? { success: true, messageId: record.whatsappMessageId, message: undefined, details: undefined }
            : await this.whatsappService.sendLeadStageMessage({
            to: phone,
            stageKey: 'PROPOSAL',
            variables: {
              leadName,
              leadTitle: lead.title || leadName,
              companyName,
              userName: companyName,
            },
            customMessage,
            customerId,
            userId,
          });
          whatsappStatus = wa.success ? 'SENT' : 'FAILED';
          whatsappMessageId = wa.messageId || null;
          whatsappError = wa.success ? null : wa.message || wa.details || 'WhatsApp delivery failed';
          whatsappSentAt = wa.success ? new Date() : null;
          if (wa.success && pdfBuffer?.length) {
            const attachment = await this.whatsappService.sendDocumentMessage({
              to: phone, pdfBuffer, filename: `${proposalNo}.pdf`,
              caption: `${document.planName} proposal`, requireDocument: true,
            });
            if (!attachment.success || !attachment.messageId) {
              whatsappStatus = 'FAILED';
              whatsappError = attachment.error || attachment.message || attachment.reason || 'WhatsApp document delivery failed';
              whatsappSentAt = null;
            } else {
              whatsappMessageId = attachment.messageId;
            }
          }
        } catch (err: any) {
          whatsappStatus = 'FAILED';
          whatsappError = err?.message || 'WhatsApp delivery failed';
        }
      }
    }

    if (channels.whatsapp) {
      await this.prisma.leadPlanProposal.update({ where: { id: proposalId }, data: { whatsappStatus, whatsappMessageId, whatsappError, whatsappSentAt } });
    }
    // Reload channel results so concurrent requests cannot overwrite each other.
    const actual = await this.getProposal(customerId, leadId, proposalId);
    emailStatus = actual.emailStatus;
    whatsappStatus = actual.whatsappStatus;
    const overall = (emailStatus === 'SENT' || whatsappStatus === 'SENT') && ['SENT', 'SKIPPED'].includes(emailStatus) && ['SENT', 'SKIPPED'].includes(whatsappStatus) ? 'SENT'
      : emailStatus === 'SENT' || whatsappStatus === 'SENT' ? 'PARTIAL' : 'FAILED';
    const updated = await this.prisma.leadPlanProposal.update({
      where: { id: proposalId },
      data: {
        status: overall === 'FAILED' ? actual.status : overall,
        sentAt: overall === 'SENT' || overall === 'PARTIAL' ? actual.sentAt ?? new Date() : actual.sentAt,
        ...(isResend ? { retryCount: { increment: 1 } } : {}),
      },
    });

    await this.leadRepository.logTimeline(
      leadId,
      'PLAN_PROPOSAL_SENT',
      `Plan proposal v${record.version} (${record.proposalType}) delivery: email=${emailStatus}, whatsapp=${whatsappStatus}`,
      { proposalId, version: record.version, emailStatus, whatsappStatus, isResend },
    );

    return { proposal: updated, emailStatus, whatsappStatus, overall };
  }

  private buildEmailHtml(params: { leadName: string; companyName: string; document: ProposalDocument }) {
    const { document } = params;
    const esc = (value: string) =>
      value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const leadName = esc(params.leadName);
    const companyName = esc(params.companyName);
    const featureHtml = document.items.length
      ? `<ul style="padding-left:18px;margin:12px 0;">${document.items.map((item) => `<li style="margin-bottom:6px;">${esc(formatProposalItem(item))}</li>`).join('')}</ul>`
      : '';
    const cycle = document.billingCycle === 'YEARLY' ? 'year' : 'month';
    return `
      <div style="font-family:Arial,sans-serif;max-width:640px;margin:0 auto;color:#0f172a;padding:24px;">
        <h2 style="color:#163A2E;margin:0 0 12px 0;">Your Plan Proposal</h2>
        <p>Dear <strong>${leadName}</strong>,</p>
        <p>Thank you for sharing your requirements. Please find below our recommended <strong>${esc(document.planName)}</strong> package.</p>
        ${document.description ? `<p style="font-size:14px;color:#334155;white-space:pre-line;">${esc(document.description)}</p>` : ''}
        ${document.requirements ? `<p style="background:#f8fafc;border-left:4px solid #23C45E;padding:12px 16px;font-size:14px;color:#334155;white-space:pre-line;"><strong>Your requirements:</strong><br/>${esc(document.requirements)}</p>` : ''}
        <p style="font-size:16px;font-weight:700;color:#163A2E;">Investment: INR ${document.finalPrice.toLocaleString('en-IN')} per ${cycle}, plus applicable taxes</p>
        ${featureHtml}
        <p style="font-size:14px;color:#475569;">The detailed proposal PDF is attached. Reply to this email or message us on WhatsApp for clarifications.</p>
        <p style="margin-top:24px;">Regards,<br/><strong>${companyName}</strong></p>
      </div>`;
  }

  private buildDefaultSnapshot(plan: { id: number; name: string; monthlyPrice: number; features: unknown }, requirements?: string | null): PlanProposalSnapshot {
    const features = this.parsePlanFeatures(plan.features);
    const validUntil = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    return {
      planId: plan.id,
      planName: plan.name,
      planPrice: plan.monthlyPrice,
      features,
      requirements,
      validUntil,
      terms: 'Pricing is exclusive of applicable taxes. Meta & Google ad spends are billed separately unless noted in the plan features.',
    };
  }

  private buildCustomSnapshot(
    config: CustomPlanProposalConfigDto,
    requirements?: string | null,
    meta?: { recipientName?: string; businessName?: string; issuerName?: string },
  ): PlanProposalSnapshot {
    const discount = Number(config.discount || 0);
    const billingCycle = config.billingCycle === 'YEARLY' ? 'YEARLY' : 'MONTHLY';
    const rawBasePrice =
      config.customPrice !== undefined && config.customPrice !== null
        ? Number(config.customPrice)
        : billingCycle === 'YEARLY'
          ? Number(config.yearlyPrice ?? config.monthlyPrice ?? 0)
          : Number(config.monthlyPrice ?? config.yearlyPrice ?? 0);
    const price = Math.max(0, rawBasePrice - discount);
    const formattedFeatures = normalizeProposalItems(config.features).map(formatProposalItem);
    return {
      planId: config.planId,
      planName: config.planName,
      planPrice: price,
      features: formattedFeatures,
      validUntil: config.validUntil || new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
      terms:
        config.terms ||
        'Pricing is exclusive of applicable taxes. This customized proposal is valid exclusively for the named customer.',
      customConfig: {
        planId: config.planId,
        planCode: config.planCode,
        description: config.description,
        monthlyPrice: config.monthlyPrice ?? rawBasePrice,
        yearlyPrice: config.yearlyPrice ?? rawBasePrice,
        billingCycle,
        modules: config.modules,
        userLimit: config.userLimit,
        leadLimit: config.leadLimit,
        storageLimit: config.storageLimit,
        storageUnit: config.storageUnit || 'GB',
        whatsappLimit: config.whatsappLimit,
        emailLimit: config.emailLimit,
        additionalServices: config.additionalServices,
        // Plain objects only, so every saved field survives JSON storage.
        features: normalizeProposalItems(config.features),
        ...(meta?.recipientName ? { recipientName: meta.recipientName } : {}),
        ...(meta?.businessName ? { businessName: meta.businessName } : {}),
        ...(meta?.issuerName ? { issuerName: meta.issuerName } : {}),
      },
      requirements,
    };
  }

  private async resolveDefaultPlan() {
    const plan =
      (await this.prisma.plan.findFirst({ where: { code: DEFAULT_PLAN_CODE, deletedAt: null, isActive: true } })) ||
      (await this.prisma.plan.findFirst({ where: { deletedAt: null, isActive: true }, orderBy: { monthlyPrice: 'asc' } }));
    if (!plan) throw new BadRequestException('No active default plan is configured in the system.');
    return plan;
  }

  private async nextVersion(leadId: number) {
    const latest = await this.prisma.leadPlanProposal.findFirst({
      where: { leadId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    return (latest?.version || 0) + 1;
  }

  private toJson(value: Record<string, unknown>): Prisma.InputJsonValue {
    return value as Prisma.InputJsonValue;
  }

  /** Returns customConfig with the immutable document snapshot embedded. */
  private withDocument(
    record: Omit<ProposalDocumentSource, 'customConfig'>,
    customConfig: Record<string, unknown>,
    parties: ProposalParties,
  ): Prisma.InputJsonValue {
    const base = JSON.parse(JSON.stringify(customConfig));
    delete base.document;
    const document = composeProposalDocument({ ...record, customConfig: base }, parties);
    return this.toJson(JSON.parse(JSON.stringify({ ...base, document })));
  }

  /** Order-independent fingerprint of what the customer would see and later buy. */
  private contentKey(record: any): string {
    const { document, ...config } = (record.customConfig || {}) as Record<string, any>;
    const { proposalNo, proposalDate, relationshipManager, ...content } = (document || {}) as Record<string, any>;
    const stable = (value: any): any =>
      Array.isArray(value)
        ? value.map(stable)
        : value && typeof value === 'object'
          ? Object.keys(value).sort().reduce((out: any, key) => ((out[key] = stable(value[key])), out), {})
          : value;
    return JSON.stringify(
      stable(JSON.parse(JSON.stringify({
        config,
        content,
        planId: record.planId ?? null,
        planPrice: record.planPrice,
        validUntil: record.validUntil ? new Date(record.validUntil).toISOString().slice(0, 10) : null,
      }))),
    );
  }

  private async relationshipManager(customerId: number, leadId: number): Promise<ProposalDocument['relationshipManager']> {
    const lead: any = await this.prisma.lead.findFirst({
      where: { id: leadId, customerId },
      select: {
        assignedTo: { select: { firstName: true, lastName: true, phone: true, email: true } },
        employee: { select: { firstName: true, lastName: true, phone: true, email: true } },
      },
    });
    const person = lead?.employee || lead?.assignedTo;
    const name = `${person?.firstName || ''} ${person?.lastName || ''}`.trim();
    if (!name) return undefined;
    return { name, phone: person.phone || undefined, email: person.email || undefined };
  }

  private assertReadyToSend(lead: Pick<PlanProposalLeadContext, 'planPreferenceReady' | 'customerRequirements' | 'planPreferenceType'>, mode: 'DEFAULT' | 'CUSTOM') {
    if (!lead.planPreferenceReady) {
      throw new BadRequestException('Record the customer plan preference and requirements before sending a proposal.');
    }
    if (!String(lead.customerRequirements || '').trim()) {
      throw new BadRequestException('Customer requirements must be documented before sending a proposal.');
    }
    if (mode === 'DEFAULT' && lead.planPreferenceType === 'CUSTOM') {
      throw new BadRequestException('Customer requested a customized plan. Create and send a custom proposal.');
    }
  }

  private async assertLead(customerId: number, leadId: number): Promise<PlanProposalLeadContext> {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, customerId, deletedAt: null },
      select: {
        id: true,
        customerId: true,
        email: true,
        phone: true,
        firstName: true,
        lastName: true,
        title: true,
        companyName: true,
        customerRequirements: true,
        planPreferenceReady: true,
        planPreferenceType: true,
        activePlanProposalType: true,
      },
    });
    if (!lead) throw new NotFoundException('Lead not found');
    return lead;
  }

  private async getProposal(customerId: number, leadId: number, proposalId: number) {
    const record = await this.prisma.leadPlanProposal.findFirst({ where: { id: proposalId, customerId, leadId } });
    if (!record) throw new NotFoundException('Plan proposal not found');
    return record;
  }

  isProposalStageToken(stageKey?: string | null, status?: string | null): boolean {
    const token = normalizeStageToken(stageKey || status || '');
    return token === 'PROPOSAL' || token === 'PROPOSAL_SEND' || token === 'PROPOSAL_SENT';
  }
}
