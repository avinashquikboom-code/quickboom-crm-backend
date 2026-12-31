import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { LeadStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SubscriptionService } from '../subscription/subscription.service';
import { EmailService } from '../email/email.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { S3Service } from '../s3/s3.service';
import { extractPlanDuration, extractPlanFeatures, formatStorageQuota } from './pos-plan-content.util';
import { INVOICE_ISSUER } from '../invoice/invoice.service';
import { generatePosProposalPdfBuffer } from '../../common/utils/pos-proposal-pdf.util';
import { isUserAdmin, isUserAdminOrStaff, isUserSuperAdmin } from '../../common/utils/role.util';
import { buildPosProposalVariables } from './pos-template-variables.util';
import { applyWhatsappVariableMapping } from '../lead/lead-stage-automation.util';
import { LeadRepository } from '../lead/lead.repository';

/**
 * Stages a successful proposal delivery must never overwrite automatically
 * (same terminal policy as the visit auto-stage: Won / Lost / Cancelled, plus legacy Converted).
 */
const PROPOSAL_AUTO_STAGE_TERMINAL_KEYS = new Set([
  'WON',
  'LOST',
  'CANCELLED',
  'CONVERTED',
  'CLOSED_WON',
  'CLOSED_LOST',
]);

function normalizeStageKey(value: any): string {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
}

/** Keys/names a tenant may use for its "Proposal Sent" pipeline stage (same tokens the lead-proposal flow accepts). */
const PROPOSAL_SENT_STAGE_TOKENS = new Set(['PROPOSAL_SENT', 'PROPOSAL_SEND', 'PROPOSAL']);

export function isProposalSentStage(stage: { key?: string | null; name?: string | null } | null | undefined): boolean {
  if (!stage) return false;
  return (
    PROPOSAL_SENT_STAGE_TOKENS.has(normalizeStageKey(stage.key)) ||
    PROPOSAL_SENT_STAGE_TOKENS.has(normalizeStageKey(stage.name))
  );
}

export type ProposalSentStageDecision = 'MOVE' | 'ALREADY_PROPOSAL_SENT' | 'LATER_STAGE' | 'TERMINAL_STAGE';

/**
 * Decide whether a successful proposal delivery may move a lead to the Proposal Sent stage,
 * using the configured pipeline order (sortOrder) rather than a hardcoded stage list.
 */
export function decideProposalSentTransition(
  lead: { stageId?: number | null; status?: string | null },
  currentStage: { id: number; key?: string | null; sortOrder?: number | null } | null,
  targetStage: { id: number; sortOrder?: number | null },
): ProposalSentStageDecision {
  const currentKey = normalizeStageKey(currentStage?.key || lead.status);
  if (PROPOSAL_AUTO_STAGE_TERMINAL_KEYS.has(currentKey) || PROPOSAL_AUTO_STAGE_TERMINAL_KEYS.has(normalizeStageKey(lead.status))) {
    return 'TERMINAL_STAGE';
  }
  if ((currentStage && currentStage.id === targetStage.id) || (!currentStage && PROPOSAL_SENT_STAGE_TOKENS.has(currentKey))) {
    return 'ALREADY_PROPOSAL_SENT';
  }
  if (
    currentStage?.sortOrder != null &&
    targetStage.sortOrder != null &&
    Number(currentStage.sortOrder) > Number(targetStage.sortOrder)
  ) {
    return 'LATER_STAGE';
  }
  return 'MOVE';
}

function escapeHtml(value: any): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function classifyEmailError(err: any): string {
  const raw = String(
    err?.response?.data?.message ||
      err?.message ||
      err?.stageProviderOutcome?.reason ||
      '',
  ).trim();
  const lower = raw.toLowerCase();

  if (lower.includes('invalid recipient') || lower.includes('550 5.1.1') || lower.includes('user unknown') || lower.includes('no such user')) {
    return 'Invalid recipient email address.';
  }
  if (lower.includes('domain') && (lower.includes('not verified') || lower.includes('unverified') || lower.includes('dkim') || lower.includes('spf'))) {
    return 'Sender domain not verified.';
  }
  if (lower.includes('535') || lower.includes('eauth') || lower.includes('authentication') || lower.includes('invalid login') || lower.includes('username and password')) {
    return 'Authentication failed. Check SMTP credentials in Settings.';
  }
  if (lower.includes('552') || lower.includes('emsgsize') || lower.includes('too large') || lower.includes('size limit')) {
    return 'Attachment too large for email provider.';
  }
  if (lower.includes('rate limit') || lower.includes('too many') || lower.includes('429') || lower.includes('421') || lower.includes('quota')) {
    return 'Rate limit exceeded. Please retry shortly.';
  }
  if (lower.includes('timeout') || lower.includes('etimedout') || lower.includes('econnrefused') || lower.includes('enotfound') || lower.includes('econnreset')) {
    return 'Provider temporarily unavailable (connection timeout).';
  }
  if (lower.includes('not configured') || lower.includes('disabled')) {
    return raw;
  }
  // Never expose raw secrets; return sanitized provider error
  return raw ? raw.slice(0, 220) : 'Email delivery failed.';
}

function round2(value: number): number {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/** Subscription billing cycles a plan-linked POS item may use. */
export const POS_BILLING_CYCLES: Record<string, { label: string; months: number }> = {
  MONTHLY: { label: 'Monthly', months: 1 },
  QUARTERLY: { label: 'Quarterly', months: 3 },
  HALF_YEARLY: { label: 'Half-Yearly', months: 6 },
  YEARLY: { label: 'Yearly', months: 12 },
};

/**
 * Return the saved price of a plan for one billing cycle, or null when that
 * cycle has no configured price. Never derives one cycle's price from another.
 */
export function resolvePlanCyclePrice(plan: any, cycle: string): number | null {
  if (!plan) return null;
  const features =
    plan.features && typeof plan.features === 'object' && !Array.isArray(plan.features) ? plan.features : {};
  const pick = (...candidates: any[]): number | null => {
    for (const raw of candidates) {
      if (raw === null || raw === undefined || raw === '') continue;
      const num = Number(raw);
      if (Number.isFinite(num) && num >= 0) return round2(num);
    }
    return null;
  };
  switch (String(cycle || '').toUpperCase()) {
    case 'MONTHLY':
      return pick(plan.monthlyPrice);
    case 'QUARTERLY':
      return pick(plan.quarterlyPrice, features.quarterlyPrice);
    case 'HALF_YEARLY':
      return pick(plan.halfYearlyPrice, features.halfYearlyPrice);
    case 'YEARLY':
      return pick(plan.yearlyPrice);
    default:
      return null;
  }
}

@Injectable()
export class PosService {
  private readonly logger = new Logger(PosService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly subscriptionService: SubscriptionService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly whatsappService?: WhatsappService,
    @Optional() private readonly s3Service?: S3Service,
    @Optional() private readonly leadRepository?: LeadRepository,
  ) {}

  /** Plan / billing-cycle summary of a proposal's items, for lead activity metadata. */
  private summarizeProposalItems(items: any[]): Array<{ planName: string; billingCycle: string | null; quantity: number; lineTotal: number }> {
    return (Array.isArray(items) ? items : []).map((item: any) => {
      const snap = item?.planSnapshot && typeof item.planSnapshot === 'object' ? item.planSnapshot : null;
      const cycle = POS_BILLING_CYCLES[String(snap?.billingCycle || item?.planType || '').toUpperCase()];
      return {
        planName: String(item?.planName || ''),
        billingCycle: cycle ? cycle.label : item?.planType || null,
        quantity: Number(item?.quantity || 1),
        lineTotal: Number(item?.lineTotal || 0),
      };
    });
  }

  private assertAdminOrStaff(user: any) {
    if (!isUserSuperAdmin(user) && !isUserAdminOrStaff(user)) {
      throw new ForbiddenException('Only authorized Admin or Staff users can access Point of Sale.');
    }
  }

  private resolveTenantId(user: any): number {
    const cid = Number(user?.customerId);
    if (Number.isInteger(cid) && cid > 0) return cid;
    return 1;
  }

  /** Tenant isolation + (for non-admin staff) own/assigned leads only. Never filters by stage. */
  private leadAccessFilters(user: any, tenantId: number): any[] {
    if (isUserSuperAdmin(user)) return [];
    const filters: any[] = [{ customerId: tenantId }];
    if (!isUserAdmin(user)) {
      const empId = Number(user?.employeeId || user?.employee?.id);
      const userId = Number(user?.id);
      filters.push({
        OR: [
          ...(Number.isInteger(empId) && empId > 0 ? [{ employeeId: empId }] : []),
          ...(Number.isInteger(userId) && userId > 0 ? [{ assignedToId: userId }] : []),
        ],
      });
    }
    return filters;
  }

  async getPlans(user: any) {
    this.assertAdminOrStaff(user);
    const plans = await this.subscriptionService.getPlans(false);

    return (Array.isArray(plans) ? plans : []).map((plan: any) => {
      // null = billing cycle not configured on the plan (never substituted from another cycle)
      const monthlyPrice = resolvePlanCyclePrice(plan, 'MONTHLY');
      const quarterlyPrice = resolvePlanCyclePrice(plan, 'QUARTERLY');
      const halfYearlyPrice = resolvePlanCyclePrice(plan, 'HALF_YEARLY');
      const yearlyPrice = resolvePlanCyclePrice(plan, 'YEARLY');
      return {
        id: plan.id,
        name: plan.name,
        code: plan.code,
        description: plan.description || null,
        monthlyPrice,
        quarterlyPrice,
        halfYearlyPrice,
        yearlyPrice,
        currency: 'INR',
        isActive: plan.isActive !== false,
        supportedPlanTypes: ['MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'YEARLY'],
        availablePlanTypes: Object.keys(POS_BILLING_CYCLES).filter(
          (cycle) => resolvePlanCyclePrice(plan, cycle) !== null,
        ),
        durationMonths: {
          MONTHLY: 1,
          QUARTERLY: 3,
          HALF_YEARLY: 6,
          YEARLY: 12,
        },
        userLimit: plan.userLimit ?? null,
        leadLimit: plan.leadLimit ?? null,
        storageLimitBytes: plan.storageLimitBytes ?? null,
        duration: extractPlanDuration(plan.features),
        features: extractPlanFeatures(plan.features),
      };
    });
  }

  async getEligibleLeads(
    query: { search?: string; limit?: number },
    user: any,
  ) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const limit = Math.min(50, Math.max(1, Number(query?.limit) || 25));
    // Any pipeline stage may receive a proposal; only tenant + ownership access applies.
    const where: any = {
      deletedAt: null,
      AND: [...this.leadAccessFilters(user, tenantId)],
    };

    if (query?.search && query.search.trim()) {
      const s = query.search.trim();
      where.AND.push({
        OR: [
          { firstName: { contains: s, mode: 'insensitive' } },
          { lastName: { contains: s, mode: 'insensitive' } },
          { companyName: { contains: s, mode: 'insensitive' } },
          { phone: { contains: s, mode: 'insensitive' } },
          { email: { contains: s, mode: 'insensitive' } },
        ],
      });
    }

    const leads = await this.prisma.lead.findMany({
      where,
      take: limit,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      include: {
        stage: { select: { id: true, name: true, key: true, sortOrder: true } },
        convertedCustomer: {
          select: { id: true, name: true, phone: true, email: true, deletedAt: true },
        },
      },
    });

    return leads.map((lead: any) => {
      const fullName = [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim();
      const linkedCustomer =
        lead.convertedCustomer && !lead.convertedCustomer.deletedAt
          ? lead.convertedCustomer
          : null;
      return {
        id: lead.id,
        name: fullName || lead.companyName || `Lead #${lead.id}`,
        companyName: lead.companyName || null,
        phone: lead.phone || '',
        email: lead.email || '',
        status: lead.status,
        stageKey: lead.stage?.key || lead.status,
        stageName: lead.stage?.name || lead.status,
        linkedCustomerId: linkedCustomer?.id ?? null,
      };
    });
  }

  async createProposal(
    dto: {
      leadId: number;
      customerName: string;
      customerPhone?: string;
      customerEmail?: string;
      posDate: string;
      packageStartDate?: string;
      packageEndDate?: string;
      discountType?: string;
      discountValue?: number;
      notes?: string;
      idempotencyKey?: string;
      items: Array<{
        planId?: number | null;
        planName: string;
        planType: string;
        quantity: number;
        unitPrice: number;
      }>;
    },
    user: any,
  ) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);

    const idempotencyKey = dto?.idempotencyKey ? String(dto.idempotencyKey).trim() : null;
    if (idempotencyKey) {
      const existing = await this.prisma.posProposal.findUnique({
        where: { idempotencyKey },
        include: { items: true, lead: true, linkedCustomer: true },
      });
      if (existing) {
        return existing;
      }
    }

    const customerName = String(dto?.customerName || '').trim();
    if (!customerName) {
      throw new BadRequestException('Customer Name is required.');
    }

    const leadId = Number(dto?.leadId);
    if (!Number.isInteger(leadId) || leadId <= 0) {
      throw new BadRequestException('Please select an eligible CRM lead.');
    }

    const posDate = new Date(dto?.posDate);
    if (!dto?.posDate || Number.isNaN(posDate.getTime())) {
      throw new BadRequestException('A valid POS Date is required.');
    }

    const packageStartDate = dto?.packageStartDate ? new Date(dto.packageStartDate) : null;
    const packageEndDate = dto?.packageEndDate ? new Date(dto.packageEndDate) : null;
    if (packageStartDate && Number.isNaN(packageStartDate.getTime())) {
      throw new BadRequestException('Invalid Package Start Date.');
    }
    if (packageEndDate && Number.isNaN(packageEndDate.getTime())) {
      throw new BadRequestException('Invalid Package End Date.');
    }
    if (packageStartDate && packageEndDate && packageEndDate.getTime() < packageStartDate.getTime()) {
      throw new BadRequestException('Package End Date cannot be earlier than Package Start Date.');
    }

    if (!Array.isArray(dto?.items) || dto.items.length === 0) {
      throw new BadRequestException('At least one item row is required.');
    }

    // Verify tenant / ownership access only — proposals are allowed for leads at any pipeline stage
    const lead = await this.prisma.lead.findFirst({
      where: {
        id: leadId,
        deletedAt: null,
        AND: this.leadAccessFilters(user, tenantId),
      },
      include: {
        stage: true,
        convertedCustomer: { select: { id: true, deletedAt: true } },
      },
    });
    if (!lead) {
      throw new NotFoundException(`Lead #${leadId} was not found or you do not have access to it.`);
    }

    // Validate plan IDs & capture immutable plan snapshots
    const planIds = Array.from(
      new Set(
        dto.items
          .map((item) => Number(item.planId))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    );
    const planMap = new Map<number, any>();
    if (planIds.length > 0) {
      const validPlans = await this.prisma.plan.findMany({
        where: { id: { in: planIds }, deletedAt: null },
        select: {
          id: true,
          name: true,
          code: true,
          description: true,
          userLimit: true,
          leadLimit: true,
          storageLimit: true,
          features: true,
          monthlyPrice: true,
          quarterlyPrice: true,
          halfYearlyPrice: true,
          yearlyPrice: true,
        },
      });
      for (const p of validPlans) {
        planMap.set(p.id, p);
      }
      for (const pid of planIds) {
        if (!planMap.has(pid)) {
          throw new BadRequestException(`Subscription plan #${pid} was not found.`);
        }
      }
    }

    const normalizedItems = dto.items.map((item, idx) => {
      const planName = String(item.planName || '').trim();
      if (!planName) {
        throw new BadRequestException(`Row ${idx + 1}: Plan Name is required.`);
      }
      const quantity = Number(item.quantity);
      if (!Number.isInteger(quantity) || quantity <= 0) {
        throw new BadRequestException(`Row ${idx + 1}: Quantity must be at least 1.`);
      }
      let unitPrice = round2(Number(item.unitPrice));
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        throw new BadRequestException(`Row ${idx + 1}: Unit Price must be 0 or greater.`);
      }
      const planType = String(item.planType || 'MONTHLY').trim().toUpperCase();
      const planId = item.planId && Number.isInteger(Number(item.planId)) ? Number(item.planId) : null;
      const sourcePlan = planId ? planMap.get(planId) : null;

      // Plan-linked rows: billing cycle must be one the plan has a saved price for,
      // and that saved price is used (custom rows keep their entered price).
      let billingCycle: { label: string; months: number } | null = null;
      if (sourcePlan) {
        billingCycle = POS_BILLING_CYCLES[planType] || null;
        if (!billingCycle) {
          throw new BadRequestException(
            `Row ${idx + 1}: Billing cycle must be Monthly, Quarterly, Half-Yearly or Yearly.`,
          );
        }
        const configuredPrice = resolvePlanCyclePrice(sourcePlan, planType);
        if (configuredPrice === null) {
          throw new BadRequestException(
            `Row ${idx + 1}: ${billingCycle.label} billing is not configured for plan "${sourcePlan.name}".`,
          );
        }
        unitPrice = configuredPrice;
      }
      const lineTotal = round2(quantity * unitPrice);
      const planSnapshot = sourcePlan
        ? {
            planId: sourcePlan.id,
            planName: String(sourcePlan.name || planName).trim(),
            billingCycle: planType,
            billingCycleLabel: billingCycle!.label,
            durationMonths: billingCycle!.months,
            planPrice: unitPrice,
            priceCapturedAt: new Date().toISOString(),
            code: sourcePlan.code ? String(sourcePlan.code).trim() : null,
            description: String(sourcePlan.description || '').trim() || null,
            duration: extractPlanDuration(sourcePlan.features),
            userLimit: sourcePlan.userLimit != null ? Number(sourcePlan.userLimit) : null,
            leadLimit: sourcePlan.leadLimit != null ? Number(sourcePlan.leadLimit) : null,
            storageQuota: formatStorageQuota(sourcePlan.storageLimit),
            features: extractPlanFeatures(sourcePlan.features),
          }
        : undefined;

      return {
        planId,
        planName,
        planType,
        quantity,
        unitPrice,
        lineTotal,
        ...(planSnapshot ? { planSnapshot } : {}),
      };
    });

    const subtotal = round2(
      normalizedItems.reduce((sum, row) => sum + row.lineTotal, 0),
    );

    const discountType =
      String(dto?.discountType || 'PERCENTAGE').trim().toUpperCase() === 'FIXED'
        ? 'FIXED'
        : 'PERCENTAGE';
    const discountValue = round2(Number(dto?.discountValue ?? 0));

    if (!Number.isFinite(discountValue) || discountValue < 0) {
      throw new BadRequestException('Discount value cannot be negative.');
    }
    if (discountType === 'PERCENTAGE' && discountValue > 100) {
      throw new BadRequestException('Percentage discount must be between 0 and 100.');
    }

    const discountAmount =
      discountType === 'PERCENTAGE'
        ? round2((subtotal * discountValue) / 100)
        : round2(discountValue);

    if (discountAmount > subtotal) {
      throw new BadRequestException('Discount amount cannot exceed subtotal.');
    }

    const netTotal = round2(Math.max(0, subtotal - discountAmount));
    const linkedCustomerId =
      lead.convertedCustomer && !lead.convertedCustomer.deletedAt
        ? lead.convertedCustomer.id
        : null;

    const dateStamp = posDate.toISOString().slice(0, 10).replace(/-/g, '');
    const randomSuffix = Math.floor(1000 + Math.random() * 9000);
    const proposalNumber = `POS-${dateStamp}-${randomSuffix}`;

    const actorName =
      [user?.firstName, user?.lastName].filter(Boolean).join(' ') ||
      user?.name ||
      user?.email ||
      'Admin';

    const created = await this.prisma.$transaction(async (tx) => {
      const proposal = await tx.posProposal.create({
        data: {
          proposalNumber,
          tenantId,
          leadId: lead.id,
          linkedCustomerId,
          customerName,
          customerPhone: dto.customerPhone?.trim() || lead.phone || null,
          customerEmail: dto.customerEmail?.trim() || lead.email || null,
          posDate,
          packageStartDate,
          packageEndDate,
          subtotal,
          discountType,
          discountValue,
          discountAmount,
          netTotal,
          currency: 'INR',
          notes: dto.notes?.trim() || null,
          status: 'DRAFT',
          idempotencyKey,
          createdById: Number(user?.id) || null,
          items: {
            create: normalizedItems,
          },
        },
        include: {
          items: true,
          lead: {
            select: { id: true, firstName: true, lastName: true, phone: true, email: true, status: true },
          },
          linkedCustomer: {
            select: { id: true, name: true, phone: true, email: true },
          },
        },
      });

      // Lead activity: proposal created (does NOT change the lead stage)
      const itemSummary = this.summarizeProposalItems(proposal.items);
      await tx.leadActivityTimeline?.create?.({
        data: {
          leadId: lead.id,
          action: 'POS_PROPOSAL_CREATED',
          description: `POS Proposal ${proposal.proposalNumber} created (${itemSummary
            .map((i) => `${i.planName}${i.billingCycle ? ` – ${i.billingCycle}` : ''}`)
            .join(', ')}) for INR ${netTotal}`,
          metadata: {
            proposalId: proposal.id,
            proposalNumber: proposal.proposalNumber,
            items: itemSummary,
            netTotal,
            createdById: Number(user?.id) || null,
          },
        },
      });

      await tx.auditLog?.create?.({
        data: {
          customerId: tenantId,
          userId: Number(user?.id) || undefined,
          userName: actorName,
          userRole: String(user?.role || 'ADMIN'),
          source: 'ADMIN_PANEL',
          action: 'CREATE',
          module: 'POS',
          description: `Created POS Proposal ${proposal.proposalNumber} for ${customerName} (Net Total: INR ${netTotal})`,
          entityType: 'PosProposal',
          entityId: String(proposal.id),
          method: 'POST',
          details: {
            proposalNumber: proposal.proposalNumber,
            leadId: lead.id,
            linkedCustomerId,
            subtotal,
            discountType,
            discountValue,
            discountAmount,
            netTotal,
            itemCount: normalizedItems.length,
          },
        },
      });

      return proposal;
    });

    return created;
  }

  async listProposals(
    query: {
      page?: number;
      limit?: number;
      search?: string;
      status?: string;
      paymentStatus?: string;
      fromDate?: string;
      toDate?: string;
      datePreset?: string;
      customerId?: number;
      leadId?: number;
      assignedEmployeeId?: number;
      createdById?: number;
      branchName?: string;
    },
    user: any,
  ) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query?.limit) || 20));
    const skip = (page - 1) * limit;

    const where: any = {
      deletedAt: null,
      ...(!isUserSuperAdmin(user) ? { tenantId } : {}),
    };

    if (Number.isInteger(Number(query?.customerId)) && Number(query?.customerId) > 0) {
      where.linkedCustomerId = Number(query.customerId);
    }

    if (Number.isInteger(Number(query?.leadId)) && Number(query?.leadId) > 0) {
      where.leadId = Number(query.leadId);
    }

    if (
      Number.isInteger(Number(query?.assignedEmployeeId)) &&
      Number(query?.assignedEmployeeId) > 0
    ) {
      where.assignedEmployeeId = Number(query.assignedEmployeeId);
    }

    if (Number.isInteger(Number(query?.createdById)) && Number(query?.createdById) > 0) {
      where.createdById = Number(query.createdById);
    }

    if (query?.status && String(query.status).toUpperCase() !== 'ALL') {
      where.status = String(query.status).trim().toUpperCase();
    }

    if (query?.fromDate || query?.toDate) {
      where.createdAt = {};
      if (query.fromDate) {
        const d = new Date(query.fromDate);
        if (!Number.isNaN(d.getTime())) where.createdAt.gte = d;
      }
      if (query.toDate) {
        const d = new Date(query.toDate);
        if (!Number.isNaN(d.getTime())) {
          d.setHours(23, 59, 59, 999);
          where.createdAt.lte = d;
        }
      }
      if (Object.keys(where.createdAt).length === 0) delete where.createdAt;
    } else if (query?.datePreset && String(query.datePreset).toUpperCase() !== 'ALL') {
      const preset = String(query.datePreset).toUpperCase();
      const now = new Date();
      let start: Date | null = null;
      let end: Date | null = null;
      if (preset === 'TODAY') {
        start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
      } else if (preset === 'YESTERDAY') {
        const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
        start = new Date(y.getFullYear(), y.getMonth(), y.getDate(), 0, 0, 0, 0);
        end = new Date(y.getFullYear(), y.getMonth(), y.getDate(), 23, 59, 59, 999);
      } else if (preset === 'THIS_WEEK') {
        const day = now.getDay();
        const diff = day === 0 ? 6 : day - 1;
        start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - diff, 0, 0, 0, 0);
        end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
      } else if (preset === 'THIS_MONTH') {
        start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
        end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
      } else if (preset === 'PREVIOUS_MONTH') {
        start = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
        end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
      }
      if (start || end) {
        where.createdAt = { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) };
      }
    }

    if (query?.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { proposalNumber: { contains: s, mode: 'insensitive' } },
        { customerName: { contains: s, mode: 'insensitive' } },
        { customerPhone: { contains: s, mode: 'insensitive' } },
        { customerEmail: { contains: s, mode: 'insensitive' } },
        { assignedEmployee: { firstName: { contains: s, mode: 'insensitive' } } },
        { assignedEmployee: { lastName: { contains: s, mode: 'insensitive' } } },
        { createdBy: { firstName: { contains: s, mode: 'insensitive' } } },
        { createdBy: { lastName: { contains: s, mode: 'insensitive' } } },
      ];
    }

    const [rows, total] = await Promise.all([
      this.prisma.posProposal.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: {
          items: true,
          deliveries: {
            where: { status: { in: ['SENT', 'DELIVERED', 'READ'] } },
            orderBy: { sentAt: 'desc' },
            take: 1,
          },
          tenant: { select: { id: true, name: true, companyName: true, city: true } },
          lead: { select: { id: true, firstName: true, lastName: true, status: true } },
          linkedCustomer: { select: { id: true, name: true, phone: true } },
          assignedEmployee: {
            select: { id: true, employeeCode: true, firstName: true, lastName: true, phone: true },
          },
          createdBy: {
            select: { id: true, firstName: true, lastName: true, email: true },
          },
        },
      }),
      this.prisma.posProposal.count({ where }),
    ]);

    const proposalIds = rows.map((r: any) => r.id);
    const snapshotInvoiceIds: number[] = rows
      .flatMap((r: any) => (r.items || []).map((it: any) => Number(it?.planSnapshot?.invoiceId || 0)))
      .filter((id: number) => id > 0);
    const linkedInvoices =
      proposalIds.length > 0
        ? await this.prisma.invoice.findMany({
            // Bills raised directly at POS record their invoice on the item snapshot.
            where: {
              deletedAt: null,
              OR: [{ posProposalId: { in: proposalIds } }, { id: { in: snapshotInvoiceIds } }],
            },
            select: {
              id: true,
              invoiceNo: true,
              posProposalId: true,
              status: true,
              taxAmount: true,
              totalAmount: true,
              paidAmount: true,
              balanceAmount: true,
            },
          })
        : [];
    const invoiceByPropId = new Map<number, any>();
    for (const inv of linkedInvoices) {
      if (inv.posProposalId != null && !invoiceByPropId.has(inv.posProposalId)) {
        invoiceByPropId.set(inv.posProposalId, inv);
      }
    }

    // Latest WhatsApp / Email delivery status per proposal (additive fields for history views)
    const channelRows =
      rows.length > 0
        ? await this.prisma.posProposalDelivery.findMany({
            where: { proposalId: { in: proposalIds } },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { proposalId: true, channel: true, status: true },
          })
        : [];
    const latestChannelStatus = (proposalId: number, channel: string) =>
      channelRows.find((d: any) => d.proposalId === proposalId && d.channel === channel)?.status || null;

    let data = rows.map((row: any) => {
      const inv =
        invoiceByPropId.get(row.id) ||
        linkedInvoices.find((l: any) =>
          (row.items || []).some((it: any) => Number(it?.planSnapshot?.invoiceId) === l.id),
        ) ||
        null;
      const itemGst = round2(
        (row.items || []).reduce(
          (sum: number, it: any) => sum + Number(it?.planSnapshot?.taxAmount || 0),
          0,
        ),
      );
      const gstAmount = inv ? round2(Number(inv.taxAmount || 0)) : itemGst;
      const paymentStatus = inv ? String(inv.status || 'UNPAID') : 'UNPAID';
      const telecallerName = row.assignedEmployee
        ? [row.assignedEmployee.firstName, row.assignedEmployee.lastName].filter(Boolean).join(' ').trim()
        : null;
      const createdByName = row.createdBy
        ? [row.createdBy.firstName, row.createdBy.lastName].filter(Boolean).join(' ').trim() || row.createdBy.email
        : null;
      const branchName =
        row.items?.[0]?.planSnapshot?.branchName ||
        row.tenant?.city ||
        row.tenant?.companyName ||
        row.tenant?.name ||
        null;
      return {
        ...row,
        gstAmount,
        paymentStatus,
        invoiceId: inv?.id ?? null,
        invoiceNo: inv?.invoiceNo ?? null,
        paidAmount: inv ? round2(Number(inv.paidAmount || 0)) : 0,
        balanceAmount: inv ? round2(Number(inv.balanceAmount || 0)) : round2(Number(row.netTotal || 0)),
        telecallerName,
        createdByName,
        branchName,
        sentOn: row.deliveries?.[0]?.sentAt || null,
        whatsappStatus: latestChannelStatus(row.id, 'WHATSAPP'),
        emailStatus: latestChannelStatus(row.id, 'EMAIL'),
      };
    });

    if (query?.branchName && String(query.branchName).toUpperCase() !== 'ALL') {
      const bn = String(query.branchName).trim().toLowerCase();
      data = data.filter((d: any) => String(d.branchName || '').toLowerCase() === bn);
    }

    if (query?.paymentStatus && String(query.paymentStatus).toUpperCase() !== 'ALL') {
      const ps = String(query.paymentStatus).trim().toUpperCase();
      data = data.filter((d: any) => String(d.paymentStatus || '').toUpperCase() === ps);
    }

    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getProposalSummary(user: any) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const baseWhere: any = {
      deletedAt: null,
      ...(!isUserSuperAdmin(user) ? { tenantId } : {}),
    };

    const [total, sent, draftCount, pendingOnly, accepted, rejected, expired, cancelled] =
      await Promise.all([
        this.prisma.posProposal.count({ where: baseWhere }),
        this.prisma.posProposal.count({ where: { ...baseWhere, status: 'SENT' } }),
        this.prisma.posProposal.count({ where: { ...baseWhere, status: 'DRAFT' } }),
        this.prisma.posProposal.count({ where: { ...baseWhere, status: 'PENDING' } }),
        this.prisma.posProposal.count({ where: { ...baseWhere, status: 'ACCEPTED' } }),
        this.prisma.posProposal.count({ where: { ...baseWhere, status: 'REJECTED' } }),
        this.prisma.posProposal.count({ where: { ...baseWhere, status: 'EXPIRED' } }),
        this.prisma.posProposal.count({ where: { ...baseWhere, status: 'CANCELLED' } }),
      ]);

    return {
      total,
      sent,
      pending: draftCount + pendingOnly,
      draft: draftCount,
      accepted,
      rejected,
      expired,
      cancelled,
    };
  }

  async deleteProposal(id: number, user: any) {
    this.assertAdminOrStaff(user);
    const existing = await this.getProposalById(id, user);

    await this.prisma.posProposal.update({
      where: { id: existing.id },
      data: { deletedAt: new Date() },
    });

    await this.prisma.auditLog?.create?.({
      data: {
        customerId: existing.tenantId,
        userId: Number(user?.id) || undefined,
        userName:
          [user?.firstName, user?.lastName].filter(Boolean).join(' ') ||
          user?.email ||
          'Admin',
        userRole: String(user?.role || 'ADMIN'),
        source: 'ADMIN_PANEL',
        action: 'DELETE',
        module: 'POS',
        description: `Archived POS Proposal ${existing.proposalNumber} for ${existing.customerName}`,
        entityType: 'PosProposal',
        entityId: String(existing.id),
        method: 'DELETE',
        details: {
          proposalNumber: existing.proposalNumber,
          customerName: existing.customerName,
        },
      },
    }).catch(() => null);

    return {
      success: true,
      id: existing.id,
      proposalNumber: existing.proposalNumber,
      message: `Proposal ${existing.proposalNumber} deleted successfully.`,
    };
  }

  async duplicateProposal(id: number, user: any) {
    this.assertAdminOrStaff(user);
    const existing: any = await this.getProposalById(id, user);

    const now = new Date();
    const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, '');
    const randomSuffix = Math.floor(1000 + Math.random() * 9000);
    const proposalNumber = `POS-${dateStamp}-${randomSuffix}`;

    const cloned = await this.prisma.posProposal.create({
      data: {
        proposalNumber,
        tenantId: existing.tenantId,
        leadId: existing.leadId,
        linkedCustomerId: existing.linkedCustomerId,
        customerName: existing.customerName,
        customerPhone: existing.customerPhone,
        customerEmail: existing.customerEmail,
        posDate: now,
        packageStartDate: existing.packageStartDate,
        packageEndDate: existing.packageEndDate,
        subtotal: existing.subtotal,
        discountType: existing.discountType,
        discountValue: existing.discountValue,
        discountAmount: existing.discountAmount,
        netTotal: existing.netTotal,
        currency: existing.currency || 'INR',
        notes: existing.notes,
        status: 'DRAFT',
        createdById: Number(user?.id) || null,
        items: {
          create: (existing.items || []).map((item: any) => ({
            planId: item.planId || null,
            planName: item.planName,
            planType: item.planType,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            lineTotal: item.lineTotal,
            // Keep the original plan/price snapshot so the copy never re-reads live plan prices
            ...(item.planSnapshot && typeof item.planSnapshot === 'object'
              ? { planSnapshot: item.planSnapshot }
              : {}),
          })),
        },
      },
      include: { items: true },
    });

    return cloned;
  }

  async getProposalById(id: number, user: any) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const proposal = await this.prisma.posProposal.findFirst({
      where: {
        id: Number(id),
        deletedAt: null,
        ...(!isUserSuperAdmin(user) ? { tenantId } : {}),
      },
      include: {
        items: {
          include: {
            plan: {
              select: {
                id: true,
                name: true,
                code: true,
                description: true,
                userLimit: true,
                leadLimit: true,
                storageLimit: true,
                features: true,
              },
            },
          },
        },
        deliveries: {
          orderBy: { createdAt: 'desc' },
        },
        tenant: {
          select: {
            id: true,
            name: true,
            companyName: true,
            phone: true,
            email: true,
            address: true,
            city: true,
            state: true,
            pincode: true,
            domain: true,
          },
        },
        lead: {
          select: {
            id: true,
            title: true,
            firstName: true,
            lastName: true,
            companyName: true,
            phone: true,
            email: true,
            address: true,
            city: true,
            state: true,
            pincode: true,
            status: true,
            stage: { select: { name: true } },
            assignedTo: { select: { firstName: true, lastName: true, phone: true } },
          },
        },
        linkedCustomer: {
          select: {
            id: true,
            name: true,
            companyName: true,
            phone: true,
            email: true,
            address: true,
            billingAddress: true,
            city: true,
            state: true,
            pincode: true,
          },
        },
        assignedEmployee: {
          select: { id: true, employeeCode: true, firstName: true, lastName: true, phone: true },
        },
        createdBy: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
      },
    });

    if (!proposal) {
      throw new NotFoundException(`POS Proposal #${id} not found.`);
    }
    return proposal;
  }

  async generateProposalPdf(id: number, user: any) {
    const proposal: any = await this.getProposalById(id, user);
    const tenant = proposal.tenant || {};
    const companyName = tenant.companyName || tenant.name || 'QB Suite';
    const filename = `Proposal-${proposal.proposalNumber}.pdf`;

    const cleanEmail = (val?: string | null): string | null => {
      if (!val) return null;
      const trimmed = String(val).trim();
      const lower = trimmed.toLowerCase();
      if (
        !trimmed ||
        lower.endsWith('@pos.quikboom.local') ||
        lower.endsWith('@quikboom.local') ||
        lower.endsWith('.local')
      ) {
        return null;
      }
      return trimmed;
    };

    const linkedCust = proposal.linkedCustomer || null;
    const linkedLead = proposal.lead || null;

    const customerName =
      linkedCust?.companyName ||
      linkedCust?.name ||
      proposal.customerName ||
      linkedLead?.companyName ||
      [linkedLead?.firstName, linkedLead?.lastName].filter(Boolean).join(' ') ||
      '-';
    const customerPhone =
      proposal.customerPhone || linkedCust?.phone || linkedLead?.phone || null;
    const customerEmail =
      cleanEmail(linkedCust?.email) ||
      cleanEmail(proposal.customerEmail) ||
      cleanEmail(linkedLead?.email) ||
      null;

    const custAddrSource = linkedCust || linkedLead;
    const customerAddress = custAddrSource
      ? [
          custAddrSource.billingAddress || custAddrSource.address,
          custAddrSource.city,
          custAddrSource.state,
          custAddrSource.pincode,
        ]
          .filter(Boolean)
          .join(', ') || null
      : null;

    const telecallerName = proposal.assignedEmployee
      ? [proposal.assignedEmployee.firstName, proposal.assignedEmployee.lastName]
          .filter(Boolean)
          .join(' ')
          .trim() || null
      : null;

    const rawItems = (proposal.items || []) as any[];
    let taxableSum = 0;
    let gstSum = 0;
    let cgstSum = 0;
    let sgstSum = 0;
    let igstSum = 0;
    let extraChargesSum = 0;

    const mappedItems = rawItems.map((item: any) => {
      const snap = item.planSnapshot && typeof item.planSnapshot === 'object' ? item.planSnapshot : null;
      const planRec = !snap ? (item.plan || null) : null;
      // Older POS proposals saved no feature copy: use the linked plan for those.
      const features = extractPlanFeatures(snap?.features ?? item.plan?.features);
      const description = snap
        ? (String(snap.description || '').trim() || null)
        : (String(planRec?.description || '').trim() || null);
      const code = snap
        ? (String(snap.code || '').trim() || null)
        : (String(planRec?.code || '').trim() || null);
      const userLimit = snap
        ? (snap.userLimit != null ? Number(snap.userLimit) : null)
        : (planRec?.userLimit != null ? Number(planRec.userLimit) : null);
      const leadLimit = snap
        ? (snap.leadLimit != null ? Number(snap.leadLimit) : null)
        : (planRec?.leadLimit != null ? Number(planRec.leadLimit) : null);
      const storageLimit = snap
        ? (snap.storageLimit ?? snap.storageQuota ?? null)
        : (planRec?.storageLimit ?? null);
      const duration = snap
        ? (String(snap.duration || '').trim() || null)
        : extractPlanDuration(planRec?.features);
      const cycleKey = String(snap?.billingCycle || item.planType || '').toUpperCase();
      const cycle = POS_BILLING_CYCLES[cycleKey] || null;
      const durationMonths =
        snap?.durationMonths != null ? Number(snap.durationMonths) : cycle ? cycle.months : null;

      const itemDiscount = Number(
        snap?.totalDiscount ?? snap?.discountAmount ?? snap?.discount ?? 0,
      );
      const itemTaxAmt = Number(snap?.taxAmount ?? 0);
      const itemTaxRate = Number(snap?.taxPct ?? snap?.gstRate ?? 0);
      const itemTaxable = Number(
        snap?.taxableAmount ??
          Math.max(0, Number(item.unitPrice || 0) * Number(item.quantity || 1) - itemDiscount),
      );

      taxableSum += itemTaxable;
      gstSum += itemTaxAmt;
      cgstSum += Number(snap?.cgstAmount ?? 0);
      sgstSum += Number(snap?.sgstAmount ?? 0);
      igstSum += Number(snap?.igstAmount ?? 0);
      if (snap?.extraCharges != null) {
        extraChargesSum = Math.max(extraChargesSum, Number(snap.extraCharges || 0));
      }

      return {
        planName: item.planName,
        planCode: code,
        planType: item.planType,
        billingCycleLabel: String(snap?.billingCycleLabel || cycle?.label || '').trim() || null,
        billingDuration:
          durationMonths != null && Number.isFinite(durationMonths)
            ? `${durationMonths} ${durationMonths === 1 ? 'Month' : 'Months'}`
            : null,
        planPrice: snap?.planPrice != null ? Number(snap.planPrice) : null,
        duration,
        description,
        userLimit,
        leadLimit,
        storageLimit,
        features,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        discountAmount: itemDiscount,
        taxRate: itemTaxRate,
        taxAmount: itemTaxAmt,
        lineTotal: item.lineTotal,
      };
    });

    const buffer = await generatePosProposalPdfBuffer({
      proposalNumber: proposal.proposalNumber,
      status: proposal.status,
      posDate: proposal.posDate,
      packageStartDate: proposal.packageStartDate,
      packageEndDate: proposal.packageEndDate,
      validUntil: proposal.validUntil || proposal.packageEndDate || null,
      customerName,
      customerPhone,
      customerEmail,
      customerAddress,
      telecallerName,
      subtotal: proposal.subtotal,
      discountType: proposal.discountType,
      discountValue: proposal.discountValue,
      discountAmount: proposal.discountAmount,
      taxableAmount:
        rawItems.length > 0
          ? taxableSum
          : Math.max(0, Number(proposal.subtotal || 0) - Number(proposal.discountAmount || 0)),
      gstAmount: gstSum,
      cgstAmount: cgstSum,
      sgstAmount: sgstSum,
      igstAmount: igstSum,
      extraCharges: extraChargesSum,
      netTotal: proposal.netTotal,
      notes: proposal.notes,
      companyName: INVOICE_ISSUER.companyName,
      companyPhone: tenant.phone || null,
      companyEmail: cleanEmail(tenant.email),
      companyAddress: INVOICE_ISSUER.address,
      companyWebsite: tenant.domain || null,
      items: mappedItems,
    });

    if (!buffer || buffer.length === 0 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('Generated proposal PDF buffer is empty or invalid.');
    }

    if (this.s3Service?.uploadBuffer && !proposal.pdfStorageKey) {
      try {
        const uploaded = await this.s3Service.uploadBuffer(
          buffer,
          filename,
          'application/pdf',
          `pos-proposals/${proposal.tenantId}`,
        );
        if (uploaded?.imageKey) {
          await this.prisma.posProposal.update({
            where: { id: proposal.id },
            data: { pdfStorageKey: uploaded.imageKey },
          });
        }
      } catch (err: any) {
        this.logger.warn(`[POS_PDF_S3_SKIP] ${err?.message || 'S3 storage unavailable'}`);
      }
    }

    return { buffer, filename, proposal, companyName };
  }

  private normalizeWhatsappPhone(raw: string): string | null {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return null;
    const hasPlus = trimmed.startsWith('+');
    const digits = trimmed.replace(/\D/g, '');
    if (!hasPlus && digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) {
      return `+91${digits}`;
    }
    if (digits.length === 12 && digits.startsWith('91') && /^[6-9]\d{9}$/.test(digits.slice(2))) {
      return `+${digits}`;
    }
    if (hasPlus && /^[1-9]\d{7,14}$/.test(digits)) {
      return `+${digits}`;
    }
    if (!hasPlus && digits.length >= 11 && digits.length <= 15 && /^[1-9]\d{10,14}$/.test(digits)) {
      return `+${digits}`;
    }
    return null;
  }

  private normalizeEmail(raw: string): string | null {
    const trimmed = String(raw || '').trim().toLowerCase();
    if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return null;
    return trimmed;
  }

  private parseRecipientsPayload(
    dto: any,
    primaryPhone: string,
    primaryEmail: string,
  ): { whatsapp: string[]; email: string[] } {
    const rawChannels = dto?.channels ?? dto?.channel ?? dto;
    const whatsappList: string[] = [];
    const emailList: string[] = [];

    if (rawChannels && typeof rawChannels === 'object' && !Array.isArray(rawChannels)) {
      if (Array.isArray(rawChannels.whatsapp)) {
        for (const p of rawChannels.whatsapp) {
          const norm = this.normalizeWhatsappPhone(p);
          if (!norm) {
            throw new BadRequestException(`Invalid WhatsApp phone number: ${p}`);
          }
          if (!whatsappList.includes(norm)) whatsappList.push(norm);
        }
      } else if (rawChannels.whatsapp === true && primaryPhone) {
        const norm = this.normalizeWhatsappPhone(primaryPhone);
        if (norm) whatsappList.push(norm);
      }

      if (Array.isArray(rawChannels.email)) {
        for (const e of rawChannels.email) {
          const rawStr = String(e || '').trim().toLowerCase();
          if (rawStr && !emailList.includes(rawStr)) emailList.push(rawStr);
        }
      } else if (rawChannels.email === true && primaryEmail) {
        const norm = this.normalizeEmail(primaryEmail);
        if (norm) emailList.push(norm);
      }
    } else if (Array.isArray(rawChannels)) {
      const upper = rawChannels.map((c) => String(c || '').trim().toUpperCase());
      if (upper.includes('WHATSAPP') || upper.includes('BOTH')) {
        const norm = this.normalizeWhatsappPhone(primaryPhone);
        if (norm) whatsappList.push(norm);
        else whatsappList.push(primaryPhone || '');
      }
      if (upper.includes('EMAIL') || upper.includes('BOTH')) {
        const norm = this.normalizeEmail(primaryEmail);
        if (norm) emailList.push(norm);
        else emailList.push(primaryEmail || '');
      }
    } else {
      const val = String(rawChannels || '').trim().toUpperCase();
      if (val === 'WHATSAPP' || val === 'BOTH') {
        const norm = this.normalizeWhatsappPhone(primaryPhone);
        whatsappList.push(norm || primaryPhone || '');
      }
      if (val === 'EMAIL' || val === 'BOTH') {
        const norm = this.normalizeEmail(primaryEmail);
        emailList.push(norm || primaryEmail || '');
      }
    }

    return { whatsapp: whatsappList, email: emailList };
  }

  async updateRecipients(
    id: number,
    dto: { whatsapp?: string[]; email?: string[] },
    user: any,
  ) {
    this.assertAdminOrStaff(user);
    const proposal: any = await this.getProposalById(id, user);
    const primaryPhone = this.normalizeWhatsappPhone(proposal.customerPhone || proposal.lead?.phone || '');
    const primaryEmail = this.normalizeEmail(proposal.customerEmail || proposal.lead?.email || '');

    const whatsapp: string[] = [];
    for (const p of Array.isArray(dto?.whatsapp) ? dto.whatsapp : []) {
      const norm = this.normalizeWhatsappPhone(p);
      if (!norm) throw new BadRequestException(`Invalid WhatsApp phone number: ${p}`);
      if (norm !== primaryPhone && !whatsapp.includes(norm)) whatsapp.push(norm);
    }

    const email: string[] = [];
    for (const e of Array.isArray(dto?.email) ? dto.email : []) {
      const norm = this.normalizeEmail(e);
      if (!norm) throw new BadRequestException(`Invalid email address: ${e}`);
      if (norm !== primaryEmail && !email.includes(norm)) email.push(norm);
    }

    await this.prisma.posProposal.update({
      where: { id: proposal.id },
      data: { extraRecipients: { whatsapp, email } },
    });

    return this.getDeliveryStatus(proposal.id, user);
  }

  async sendProposal(
    id: number,
    dto: {
      channels?: any;
      channel?: string;
      attemptKey?: string;
      resend?: boolean;
      templateId?: number | string;
      whatsappTemplateId?: number | string;
      emailTemplateId?: number | string;
      variableMapping?: Record<string, string>;
      emailVariableMapping?: Record<string, string>;
    },
    user: any,
  ) {
    this.assertAdminOrStaff(user);
    const { buffer: pdfBuffer, filename, proposal, companyName } = await this.generateProposalPdf(id, user);
    const primaryPhoneRaw = String(proposal.customerPhone || proposal.lead?.phone || '').trim();
    const primaryEmailRaw = String(proposal.customerEmail || proposal.lead?.email || '').trim();
    const primaryPhoneNorm = this.normalizeWhatsappPhone(primaryPhoneRaw);
    const primaryEmailNorm = this.normalizeEmail(primaryEmailRaw);

    const parsed = this.parseRecipientsPayload(dto, primaryPhoneRaw, primaryEmailRaw);
    if (parsed.whatsapp.length === 0 && parsed.email.length === 0) {
      throw new BadRequestException('Please select at least one recipient for WhatsApp or Email.');
    }

    // Persist any additional recipients onto PosProposal.extraRecipients without altering Lead/Customer
    const existingExtra =
      proposal.extraRecipients && typeof proposal.extraRecipients === 'object'
        ? proposal.extraRecipients
        : { whatsapp: [], email: [] };
    const mergedExtraWa = Array.from(
      new Set([
        ...(Array.isArray(existingExtra.whatsapp) ? existingExtra.whatsapp : []),
        ...parsed.whatsapp.filter((p) => p && p !== primaryPhoneNorm),
      ]),
    );
    const mergedExtraEmail = Array.from(
      new Set([
        ...(Array.isArray(existingExtra.email) ? existingExtra.email : []),
        ...parsed.email.filter((e) => this.normalizeEmail(e) && e !== primaryEmailNorm),
      ]),
    );
    await this.prisma.posProposal.update({
      where: { id: proposal.id },
      data: { extraRecipients: { whatsapp: mergedExtraWa, email: mergedExtraEmail } },
    });

    const attemptKey = dto?.attemptKey ? String(dto.attemptKey).trim() : null;
    const forceResend = Boolean(dto?.resend);

    const existingDeliveries = await this.prisma.posProposalDelivery.findMany({
      where: { proposalId: proposal.id },
      orderBy: { createdAt: 'desc' },
    });

    // Deliveries that existed before this call (idempotent replays / already-sent recipients)
    const preExistingDeliveryIds = new Set(existingDeliveries.map((d) => d.id));

    const latestForRecipient = (ch: 'WHATSAPP' | 'EMAIL', recipient: string) =>
      existingDeliveries.find(
        (d) => d.channel === ch && String(d.recipient).toLowerCase() === recipient.toLowerCase(),
      ) || null;

    const waResults: any[] = [];
    const emailResults: any[] = [];

    let selectedTemplateId = Number(dto?.whatsappTemplateId ?? dto?.templateId ?? 0) || null;
    let effectiveMapping: Record<string, unknown> | null = dto?.variableMapping || null;
    let selectedEmailTemplateId = Number(dto?.emailTemplateId ?? 0) || null;
    let effectiveEmailMapping: Record<string, unknown> | null = dto?.emailVariableMapping || null;
    if (
      ((!selectedTemplateId && parsed.whatsapp.length > 0) || (!selectedEmailTemplateId && parsed.email.length > 0)) &&
      typeof (this.prisma as any).leadStage?.findFirst === 'function'
    ) {
      const proposalStage = await (this.prisma as any).leadStage.findFirst({
        where: {
          key: 'PROPOSAL_SENT',
          isActive: true,
          deletedAt: null,
          ...(proposal.customerId ? { customerId: Number(proposal.customerId) } : {}),
        },
        orderBy: { id: 'asc' },
      });
      if (!selectedTemplateId && proposalStage?.whatsappEnabled && proposalStage?.whatsappTemplateId) {
        selectedTemplateId = Number(proposalStage.whatsappTemplateId);
        if (!effectiveMapping && proposalStage.whatsappVariableMapping && typeof proposalStage.whatsappVariableMapping === 'object') {
          effectiveMapping = proposalStage.whatsappVariableMapping as Record<string, unknown>;
        }
      }
      if (!selectedEmailTemplateId && proposalStage?.emailEnabled && proposalStage?.emailTemplateId) {
        selectedEmailTemplateId = Number(proposalStage.emailTemplateId);
        if (!effectiveEmailMapping && proposalStage.emailVariableMapping && typeof proposalStage.emailVariableMapping === 'object') {
          effectiveEmailMapping = proposalStage.emailVariableMapping as Record<string, unknown>;
        }
      }
    }
    let uploadedMediaId: string | undefined;
    let posTemplateVars: Record<string, string> | null = null;

    if (selectedTemplateId && parsed.whatsapp.length > 0 && this.whatsappService) {
      if (typeof this.whatsappService.uploadMediaBuffer === 'function') {
        const uploadRes = await this.whatsappService.uploadMediaBuffer(
          pdfBuffer,
          filename,
          'application/pdf',
        );
        if (uploadRes?.success && uploadRes?.mediaId) {
          uploadedMediaId = uploadRes.mediaId;
        } else if (!uploadRes?.skipped && uploadRes?.error) {
          this.logger.warn(`[POS_WHATSAPP] Media upload warning for ${proposal.proposalNumber}: ${uploadRes.error}`);
        }
      }
      const basePosVars = buildPosProposalVariables(proposal);
      const mapped = applyWhatsappVariableMapping(basePosVars, effectiveMapping);
      posTemplateVars = {
        ...mapped,
        ...(uploadedMediaId ? { header_media_id: uploadedMediaId } : {}),
        header_filename: filename,
      };
    }

    // 1. WhatsApp delivery (independent per recipient)
    for (const phone of parsed.whatsapp) {
      const recipientType = phone === primaryPhoneNorm ? 'PRIMARY' : 'ADDITIONAL';
      const idempKey = attemptKey ? `${proposal.id}:WHATSAPP:${phone}:${attemptKey}` : null;
      const dup = idempKey
        ? await this.prisma.posProposalDelivery.findUnique({ where: { idempotencyKey: idempKey } })
        : null;
      if (dup) {
        waResults.push(dup);
        continue;
      }

      const prevWa = latestForRecipient('WHATSAPP', phone);
      if (!forceResend && prevWa && ['SENT', 'DELIVERED', 'READ'].includes(prevWa.status)) {
        waResults.push(prevWa);
        continue;
      }

      if (!phone || phone.replace(/\D/g, '').length < 10) {
        waResults.push(
          await this.prisma.posProposalDelivery.create({
            data: {
              proposalId: proposal.id,
              channel: 'WHATSAPP',
              recipient: phone || 'MISSING',
              recipientType,
              status: 'FAILED',
              errorMessage: 'Valid WhatsApp mobile number is missing.',
              idempotencyKey: idempKey,
            },
          }),
        );
        continue;
      }

      if (!this.whatsappService) {
        waResults.push(
          await this.prisma.posProposalDelivery.create({
            data: {
              proposalId: proposal.id,
              channel: 'WHATSAPP',
              recipient: phone,
              recipientType,
              status: 'FAILED',
              errorMessage: 'WhatsApp service is not available.',
              idempotencyKey: idempKey,
            },
          }),
        );
        continue;
      }

      const messageText = `Hello ${proposal.customerName},\n\nYour proposal ${proposal.proposalNumber} from ${companyName} is ready.\n\nPlease find your proposal PDF attached.\n\nThank you.`;
      let status = 'FAILED';
      let providerMessageId: string | null = null;
      let errorMessage: string | null = null;
      let sentAt: Date | null = null;

      // Check 24-hour customer service window separately when sending without an approved template
      let windowClosedWithoutTemplate = false;
      if (!selectedTemplateId && typeof (this.prisma as any).whatsAppConversation?.findFirst === 'function') {
        const last10 = phone.replace(/\D/g, '').slice(-10);
        const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const openConv = await (this.prisma as any).whatsAppConversation.findFirst({
          where: {
            ...(proposal.customerId ? { tenantId: Number(proposal.customerId) } : {}),
            ...(last10 ? { phone: { endsWith: last10 } } : { phone }),
            lastCustomerMessageAt: { gte: cutoff },
          },
          orderBy: { lastCustomerMessageAt: 'desc' },
        });
        if (!openConv) {
          windowClosedWithoutTemplate = true;
          errorMessage =
            '24-hour customer service window is closed for this recipient. Configure an approved WhatsApp template on the Proposal Sent stage (with a DOCUMENT header) to send outside the 24-hour window.';
          this.logger.warn(
            `[POS_WHATSAPP_WINDOW_CLOSED] proposal=${proposal.proposalNumber} recipient=***${phone.slice(-4)}`,
          );
        }
      }

      if (!windowClosedWithoutTemplate) {
        try {
          const docRes =
            selectedTemplateId && posTemplateVars && typeof this.whatsappService.sendLeadStageMessage === 'function'
              ? await this.whatsappService.sendLeadStageMessage({
                  to: phone,
                  stageKey: 'POS_PROPOSAL',
                  variables: posTemplateVars,
                  stageName: 'POS Proposal',
                  customerId: proposal.customerId ? Number(proposal.customerId) : undefined,
                  userId: user?.id ? Number(user.id) : undefined,
                  metaTemplateId: selectedTemplateId,
                  validateOnMeta: true,
                })
              : await this.whatsappService.sendDocumentMessage({
                  to: phone,
                  pdfBuffer,
                  filename,
                  caption: messageText,
                  requireDocument: true,
                });
          if (docRes?.success && docRes?.messageId) {
            status = 'SENT';
            providerMessageId = docRes.messageId;
            sentAt = new Date();
          } else {
            errorMessage =
              docRes?.message ||
              docRes?.error ||
              docRes?.details ||
              docRes?.providerMessage ||
              docRes?.reason ||
              'WhatsApp document delivery failed.';
            this.logger.warn(
              `[POS_WHATSAPP_SEND_FAIL] proposal=${proposal.proposalNumber} recipient=***${phone.slice(-4)} templateId=${selectedTemplateId || 'NONE'} code=${docRes?.errorCode || 'NONE'} http=${docRes?.providerStatus || 'N/A'} reason=${errorMessage}`,
            );
          }
        } catch (err: any) {
          errorMessage = err?.message || 'WhatsApp delivery failed.';
        }
      }

      waResults.push(
        await this.prisma.posProposalDelivery.create({
          data: {
            proposalId: proposal.id,
            channel: 'WHATSAPP',
            recipient: phone,
            recipientType,
            providerMessageId,
            status,
            errorMessage,
            idempotencyKey: idempKey,
            sentAt,
          },
        }),
      );
    }

    // 2. Email delivery (separate individual emails per recipient; never CC/expose other recipients)
    for (const emailAddr of parsed.email) {
      const recipientType = emailAddr === primaryEmailNorm ? 'PRIMARY' : 'ADDITIONAL';
      const idempKey = attemptKey ? `${proposal.id}:EMAIL:${emailAddr}:${attemptKey}` : null;
      const dup = idempKey
        ? await this.prisma.posProposalDelivery.findUnique({ where: { idempotencyKey: idempKey } })
        : null;
      if (dup) {
        emailResults.push(dup);
        continue;
      }

      const prevEmail = latestForRecipient('EMAIL', emailAddr);
      if (!forceResend && prevEmail && ['SENT', 'DELIVERED'].includes(prevEmail.status)) {
        emailResults.push(prevEmail);
        continue;
      }

      if (!emailAddr || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAddr)) {
        emailResults.push(
          await this.prisma.posProposalDelivery.create({
            data: {
              proposalId: proposal.id,
              channel: 'EMAIL',
              recipient: emailAddr || 'MISSING',
              recipientType,
              status: 'FAILED',
              errorMessage: `Invalid recipient email: "${emailAddr || 'missing'}"`,
              idempotencyKey: idempKey,
            },
          }),
        );
        continue;
      }

      if (!this.emailService) {
        emailResults.push(
          await this.prisma.posProposalDelivery.create({
            data: {
              proposalId: proposal.id,
              channel: 'EMAIL',
              recipient: emailAddr,
              recipientType,
              status: 'FAILED',
              errorMessage: 'Email service is not available.',
              idempotencyKey: idempKey,
            },
          }),
        );
        continue;
      }

      const posVars = buildPosProposalVariables(proposal);
      const emailVars = applyWhatsappVariableMapping(
        {
          ...posVars,
          companyName,
        },
        effectiveEmailMapping,
      );
      const interpolateEmailTemplate = (tpl: string) =>
        String(tpl || '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, key) => {
          const val = emailVars[key];
          return val !== undefined && val !== null && String(val).trim() !== '' ? String(val) : '';
        });

      let configuredEmailTpl: any = null;
      if (selectedEmailTemplateId && typeof (this.prisma as any).emailTemplate?.findFirst === 'function') {
        configuredEmailTpl = await (this.prisma as any).emailTemplate.findFirst({
          where: { id: selectedEmailTemplateId, deletedAt: null, isActive: true },
        });
      }

      const packageNames = posVars.package_name && posVars.package_name !== '-' ? posVars.package_name : 'Subscription Plan';
      const safeCustomer = escapeHtml(posVars.customer_name || 'Customer');
      const safeProposalNo = escapeHtml(posVars.proposal_number);
      const safeCompany = escapeHtml(companyName);
      const safePackages = escapeHtml(packageNames);
      const formattedNet = posVars.net_total;

      const subject = configuredEmailTpl?.subject
        ? interpolateEmailTemplate(configuredEmailTpl.subject)
        : `Your Proposal ${posVars.proposal_number} – ${companyName}`;
      const text = configuredEmailTpl?.body
        ? interpolateEmailTemplate(configuredEmailTpl.body).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
        : [
            `Hello ${posVars.customer_name || 'Customer'},`,
            '',
            'Thank you for your interest.',
            `Please find attached your proposal ${posVars.proposal_number} (${packageNames}) for ${formattedNet}.`,
            `Proposal Date: ${posVars.proposal_date}`,
            posVars.package_start_date !== '-' ? `Package Start: ${posVars.package_start_date}` : null,
            posVars.package_end_date !== '-' ? `Package End: ${posVars.package_end_date}` : null,
            posVars.valid_until !== '-' ? `Valid Until: ${posVars.valid_until}` : null,
            '',
            'Please review the attached document and contact us if you have any questions.',
            '',
            'Regards,',
            companyName,
          ]
            .filter((line) => line !== null)
            .join('\n');

      const html = configuredEmailTpl?.body
        ? interpolateEmailTemplate(configuredEmailTpl.body)
        : `
        <div style="font-family: Arial, sans-serif; color: #0f172a; line-height: 1.6;">
          <p>Hello ${safeCustomer},</p>
          <p>Thank you for your interest.</p>
          <p>Please find attached your proposal <strong>${safeProposalNo}</strong> (${safePackages}) with the selected plans, pricing, discount (${escapeHtml(posVars.discount)}) and total amount of <strong>${escapeHtml(formattedNet)}</strong>.</p>
          <p><strong>Proposal Date:</strong> ${escapeHtml(posVars.proposal_date)}${
            posVars.package_start_date !== '-' ? ` &nbsp;|&nbsp; <strong>Start:</strong> ${escapeHtml(posVars.package_start_date)}` : ''
          }${
            posVars.package_end_date !== '-' ? ` &nbsp;|&nbsp; <strong>End:</strong> ${escapeHtml(posVars.package_end_date)}` : ''
          }${
            posVars.valid_until !== '-' ? ` &nbsp;|&nbsp; <strong>Valid Until:</strong> ${escapeHtml(posVars.valid_until)}` : ''
          }</p>
          <p>Please review the attached document and contact us if you have any questions.</p>
          <p>Regards,<br/><strong>${safeCompany}</strong></p>
        </div>
      `;
      let status = 'FAILED';
      let providerMessageId: string | null = null;
      let errorMessage: string | null = null;
      let sentAt: Date | null = null;

      if (!pdfBuffer?.length || pdfBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
        errorMessage = 'Proposal PDF attachment buffer is empty or invalid.';
      } else {
        try {
          const emailRes = await this.emailService.sendEmail(
            {
              to: emailAddr,
              subject,
              text,
              html,
              companyName,
              templateId: configuredEmailTpl?.id ? Number(configuredEmailTpl.id) : undefined,
              recordType: 'pos_proposal',
              recordId: String(proposal.id),
              leadId: proposal.leadId,
              attachments: [
                {
                  filename,
                  content: pdfBuffer,
                  contentType: 'application/pdf',
                },
              ],
            } as any,
            { customerId: proposal.tenantId, id: Number(user?.id) || undefined },
          );
          if (emailRes?.messageId) {
            status = 'SENT';
            providerMessageId = emailRes.messageId;
            sentAt = new Date();
            this.logger.log(
              `[POS_EMAIL_SENT] proposal=${proposal.proposalNumber} recipient=${emailAddr.replace(/(^.).*(@.*$)/, '$1***$2')} messageId=${emailRes.messageId}`,
            );
          } else {
            errorMessage = 'Email provider did not confirm delivery.';
            this.logger.warn(
              `[POS_EMAIL_SEND_FAIL] proposal=${proposal.proposalNumber} recipient=${emailAddr.replace(/(^.).*(@.*$)/, '$1***$2')} reason=${errorMessage}`,
            );
          }
        } catch (err: any) {
          errorMessage = classifyEmailError(err);
          this.logger.warn(
            `[POS_EMAIL_SEND_FAIL] proposal=${proposal.proposalNumber} recipient=${emailAddr.replace(/(^.).*(@.*$)/, '$1***$2')} reason=${errorMessage}`,
          );
        }
      }

      emailResults.push(
        await this.prisma.posProposalDelivery.create({
          data: {
            proposalId: proposal.id,
            channel: 'EMAIL',
            recipient: emailAddr,
            recipientType,
            providerMessageId,
            status,
            errorMessage,
            idempotencyKey: idempKey,
            sentAt,
          },
        }),
      );
    }

    const isSuccess = (r: any) => r?.status === 'SENT' || r?.status === 'DELIVERED' || r?.status === 'READ';
    const anySent = [...waResults, ...emailResults].some(isSuccess);
    if (anySent && proposal.status === 'DRAFT') {
      await this.prisma.posProposal.update({
        where: { id: proposal.id },
        data: { status: 'SENT' },
      });
    }

    // Only deliveries actually attempted in this call drive the lead stage / activity, so an
    // idempotent replay or a retry of already-sent recipients never duplicates history.
    const newWa = waResults.filter((r) => r?.id != null && !preExistingDeliveryIds.has(r.id));
    const newEmail = emailResults.filter((r) => r?.id != null && !preExistingDeliveryIds.has(r.id));
    if (newWa.length > 0 || newEmail.length > 0) {
      const succeededChannels = [
        ...(newWa.some(isSuccess) ? ['WHATSAPP'] : []),
        ...(newEmail.some(isSuccess) ? ['EMAIL'] : []),
      ];
      const stageResult =
        succeededChannels.length > 0
          ? await this.advanceLeadToProposalSent(proposal, succeededChannels, user)
          : { outcome: 'NOT_ATTEMPTED_ALL_CHANNELS_FAILED' as const };
      await this.recordProposalSendActivity(proposal, newWa, newEmail, succeededChannels, stageResult, user);
    }

    await this.prisma.auditLog?.create?.({
      data: {
        customerId: proposal.tenantId,
        userId: Number(user?.id) || undefined,
        userName:
          [user?.firstName, user?.lastName].filter(Boolean).join(' ') ||
          user?.email ||
          'Admin',
        userRole: String(user?.role || 'ADMIN'),
        source: 'ADMIN_PANEL',
        action: 'SEND',
        module: 'POS',
        description: `Sent POS Proposal ${proposal.proposalNumber} to ${waResults.length} WhatsApp and ${emailResults.length} Email recipient(s)`,
        entityType: 'PosProposal',
        entityId: String(proposal.id),
        method: 'POST',
        details: {
          whatsappRecipients: waResults.map((r) => ({ recipient: r.recipient, status: r.status })),
          emailRecipients: emailResults.map((r) => ({ recipient: r.recipient, status: r.status })),
        },
      },
    }).catch(() => null);

    return this.getDeliveryStatus(proposal.id, user);
  }

  /**
   * After a provider-confirmed delivery (WhatsApp message id / SMTP message id), move the lead to the
   * configured Proposal Sent stage through the existing LeadRepository.updateStatus transition
   * (LeadStatusHistory + timeline in one transaction, optimistic concurrency on updatedAt).
   * Never downgrades a later stage or overwrites a terminal one, and never fails the send itself.
   * Stage automation (outbox) is intentionally not triggered: the proposal message was just delivered.
   */
  private async advanceLeadToProposalSent(
    proposal: any,
    channels: string[],
    user: any,
  ): Promise<{
    outcome: ProposalSentStageDecision | 'MOVED' | 'NO_PROPOSAL_SENT_STAGE' | 'LEAD_NOT_FOUND' | 'ERROR';
    fromStage?: string | null;
    toStage?: string | null;
    error?: string;
  }> {
    if (!this.leadRepository) {
      this.logger.warn(`[POS_LEAD_STAGE] LeadRepository unavailable; lead stage not updated for ${proposal.proposalNumber}`);
      return { outcome: 'ERROR', error: 'Lead stage service unavailable.' };
    }
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const lead = await this.prisma.lead.findFirst({
          where: { id: Number(proposal.leadId), deletedAt: null },
          select: { id: true, customerId: true, status: true, stageId: true, updatedAt: true, stage: true },
        });
        if (!lead) return { outcome: 'LEAD_NOT_FOUND' };

        // The lead's own tenant pipeline (tenant stages take precedence over shared ones)
        const stages = await this.prisma.leadStage.findMany({
          where: {
            deletedAt: null,
            OR: [{ customerId: lead.customerId }, { customerId: null }],
          },
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        });
        const byKey = (key: string, activeOnly: boolean) =>
          stages.find((st: any) => st.customerId === lead.customerId && normalizeStageKey(st.key) === key && (!activeOnly || st.isActive)) ||
          stages.find((st: any) => st.customerId == null && normalizeStageKey(st.key) === key && (!activeOnly || st.isActive)) ||
          null;
        // Tenant stage first, then shared; exact PROPOSAL_SENT key first, then PROPOSAL_SEND / PROPOSAL / by name.
        const activeStages = stages.filter((st: any) => st.isActive && isProposalSentStage(st));
        const rank = (st: any) =>
          (st.customerId === lead.customerId ? 0 : 10) + (normalizeStageKey(st.key) === 'PROPOSAL_SENT' ? 0 : 1);
        const target: any =
          byKey('PROPOSAL_SENT', true) || [...activeStages].sort((a: any, b: any) => rank(a) - rank(b))[0] || null;
        const fromStageName = lead.stage?.name || lead.status || null;
        if (!target) {
          this.logger.warn(
            `[POS_LEAD_STAGE] No active Proposal Sent stage (key PROPOSAL_SENT/PROPOSAL_SEND/PROPOSAL or that name) for tenant=${lead.customerId}; lead #${lead.id} stage unchanged. Existing stages: ${stages.map((st: any) => `${st.key}${st.isActive ? '' : '(inactive)'}`).join(', ')}`,
          );
          return { outcome: 'NO_PROPOSAL_SENT_STAGE', fromStage: fromStageName };
        }
        const current: any = lead.stage || (lead.stageId == null ? byKey(normalizeStageKey(lead.status), false) : null);

        const decision = decideProposalSentTransition(lead, current, target);
        if (decision !== 'MOVE') {
          this.logger.log(
            `[POS_LEAD_STAGE] lead #${lead.id} kept at "${fromStageName}" (${decision}) after ${proposal.proposalNumber}`,
          );
          return { outcome: decision, fromStage: fromStageName, toStage: fromStageName };
        }

        await this.leadRepository.updateStatus(
          lead.customerId,
          lead.id,
          lead.status as LeadStatus,
          LeadStatus.PROPOSAL_SENT,
          Number(user?.id) || 0,
          `POS Proposal ${proposal.proposalNumber} (#${proposal.id}) sent via ${channels.join(' & ')}`,
          target.id,
          lead.stageId ?? null,
          target.name,
          false,
          lead.updatedAt,
          undefined,
        );
        this.logger.log(
          `[POS_LEAD_STAGE] lead #${lead.id} "${fromStageName}" -> "${target.name}" via ${proposal.proposalNumber} (${channels.join(',')})`,
        );
        return { outcome: 'MOVED', fromStage: fromStageName, toStage: target.name };
      } catch (err: any) {
        // Optimistic-concurrency conflict (another request changed the lead): re-read and re-decide
        const conflict = String(err?.message || '').includes('Lead changed while saving');
        if (conflict && attempt < maxAttempts) continue;
        this.logger.error(
          `[POS_LEAD_STAGE] Failed to update lead stage for ${proposal.proposalNumber}: ${err?.message || err}`,
        );
        return { outcome: 'ERROR', error: String(err?.message || 'Lead stage update failed.').slice(0, 200) };
      }
    }
    return { outcome: 'ERROR', error: 'Lead stage update failed.' };
  }

  private async recordProposalSendActivity(
    proposal: any,
    newWa: any[],
    newEmail: any[],
    succeededChannels: string[],
    stageResult: { outcome: string; fromStage?: string | null; toStage?: string | null },
    user: any,
  ) {
    const channelStatus = (rows: any[]) =>
      rows.length === 0
        ? 'NOT_SELECTED'
        : rows.some((r) => ['SENT', 'DELIVERED', 'READ'].includes(r?.status))
          ? rows.every((r) => ['SENT', 'DELIVERED', 'READ'].includes(r?.status))
            ? 'SENT'
            : 'PARTIAL'
          : 'FAILED';
    const whatsappStatus = channelStatus(newWa);
    const emailStatus = channelStatus(newEmail);
    const sent = succeededChannels.length > 0;
    const items = this.summarizeProposalItems(proposal.items);
    try {
      await this.prisma.leadActivityTimeline.create({
        data: {
          leadId: Number(proposal.leadId),
          action: sent ? 'POS_PROPOSAL_SENT' : 'POS_PROPOSAL_SEND_FAILED',
          description: sent
            ? `POS Proposal ${proposal.proposalNumber} sent (WhatsApp: ${whatsappStatus}, Email: ${emailStatus})`
            : `POS Proposal ${proposal.proposalNumber} sending failed (WhatsApp: ${whatsappStatus}, Email: ${emailStatus})`,
          metadata: {
            proposalId: proposal.id,
            proposalNumber: proposal.proposalNumber,
            leadId: Number(proposal.leadId),
            items,
            netTotal: Number(proposal.netTotal || 0),
            whatsappStatus,
            emailStatus,
            channels: succeededChannels,
            sentAt: sent ? new Date().toISOString() : null,
            stageOutcome: stageResult.outcome,
            previousStage: stageResult.fromStage ?? null,
            newStage: stageResult.toStage ?? null,
            sentById: Number(user?.id) || null,
            sentByName:
              [user?.firstName, user?.lastName].filter(Boolean).join(' ') ||
              user?.name ||
              user?.email ||
              null,
            proposalStatus: sent && proposal.status === 'DRAFT' ? 'SENT' : proposal.status,
            posReference: `POS-PROPOSAL:${proposal.proposalNumber}`,
          },
        },
      });
    } catch (err: any) {
      this.logger.warn(`[POS_LEAD_ACTIVITY] Could not record send activity for ${proposal.proposalNumber}: ${err?.message || err}`);
    }
  }

  async retryFailedRecipients(
    id: number,
    dto: { channel?: 'WHATSAPP' | 'EMAIL'; recipient?: string; attemptKey?: string },
    user: any,
  ) {
    this.assertAdminOrStaff(user);
    const statusData = await this.getDeliveryStatus(id, user);

    const waToRetry = statusData.whatsappRecipients
      .filter((r: any) => r.status === 'FAILED')
      .filter((r: any) => !dto?.channel || dto.channel === 'WHATSAPP')
      .filter((r: any) => !dto?.recipient || r.recipient === this.normalizeWhatsappPhone(dto.recipient))
      .map((r: any) => r.recipient);

    const emailToRetry = statusData.emailRecipients
      .filter((r: any) => r.status === 'FAILED')
      .filter((r: any) => !dto?.channel || dto.channel === 'EMAIL')
      .filter((r: any) => !dto?.recipient || r.recipient.toLowerCase() === String(dto.recipient).trim().toLowerCase())
      .map((r: any) => r.recipient);

    if (waToRetry.length === 0 && emailToRetry.length === 0) {
      throw new BadRequestException('No failed recipients found to retry.');
    }

    return this.sendProposal(
      id,
      {
        channels: {
          whatsapp: waToRetry,
          email: emailToRetry,
        },
        attemptKey: dto?.attemptKey,
        resend: false,
      },
      user,
    );
  }

  async getDeliveryStatus(id: number, user: any) {
    const proposal: any = await this.getProposalById(id, user);
    const deliveries = await this.prisma.posProposalDelivery.findMany({
      where: { proposalId: proposal.id },
      orderBy: { createdAt: 'desc' },
    });

    const primaryPhone = this.normalizeWhatsappPhone(proposal.customerPhone || proposal.lead?.phone || '');
    const primaryEmail = this.normalizeEmail(proposal.customerEmail || proposal.lead?.email || '');
    const extra =
      proposal.extraRecipients && typeof proposal.extraRecipients === 'object'
        ? proposal.extraRecipients
        : { whatsapp: [], email: [] };

    const allWaRecipients = Array.from(
      new Set([
        ...(primaryPhone ? [primaryPhone] : []),
        ...(Array.isArray(extra.whatsapp) ? extra.whatsapp : []),
        ...deliveries.filter((d) => d.channel === 'WHATSAPP').map((d) => d.recipient),
      ]),
    ).filter((r) => r && !String(r).includes('@'));
    const allEmailRecipients = Array.from(
      new Set([
        ...(primaryEmail ? [primaryEmail] : []),
        ...(Array.isArray(extra.email) ? extra.email.map((e: string) => e.toLowerCase()) : []),
        ...deliveries.filter((d) => d.channel === 'EMAIL').map((d) => String(d.recipient).toLowerCase()),
      ]),
    ).filter((r) => r && !/^\+?\d{10,15}$/.test(String(r).trim()));

    const whatsappRecipients = allWaRecipients.map((recipient) => {
      const latest = deliveries.find((d) => d.channel === 'WHATSAPP' && d.recipient === recipient);
      return (
        latest || {
          proposalId: proposal.id,
          channel: 'WHATSAPP',
          recipient,
          recipientType: recipient === primaryPhone ? 'PRIMARY' : 'ADDITIONAL',
          status: 'NOT_SENT',
        }
      );
    });

    const emailRecipients = allEmailRecipients.map((recipient) => {
      const latest = deliveries.find(
        (d) => d.channel === 'EMAIL' && String(d.recipient).toLowerCase() === recipient,
      );
      return (
        latest || {
          proposalId: proposal.id,
          channel: 'EMAIL',
          recipient,
          recipientType: recipient === primaryEmail ? 'PRIMARY' : 'ADDITIONAL',
          status: 'NOT_SENT',
        }
      );
    });

    const latestWhatsapp = deliveries.find((d) => d.channel === 'WHATSAPP') || null;
    const latestEmail = deliveries.find((d) => d.channel === 'EMAIL') || null;

    return {
      proposalId: proposal.id,
      proposalNumber: proposal.proposalNumber,
      proposalStatus: proposal.status,
      primaryPhone,
      primaryEmail,
      savedRecipients: {
        whatsapp: Array.isArray(extra.whatsapp) ? extra.whatsapp : [],
        email: Array.isArray(extra.email) ? extra.email : [],
      },
      whatsappRecipients,
      emailRecipients,
      whatsapp: latestWhatsapp,
      email: latestEmail,
      deliveries,
    };
  }
}
