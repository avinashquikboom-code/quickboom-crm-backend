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
import { generatePosProposalPdfBuffer } from '../../common/utils/pos-proposal-pdf.util';
import { isUserAdmin, isUserAdminOrStaff, isUserSuperAdmin } from '../../common/utils/role.util';

const ELIGIBLE_PIPELINE_STATUSES: LeadStatus[] = [
  LeadStatus.DETAILS_SENT,
  LeadStatus.FOLLOW_UP,
  LeadStatus.VISIT_SCHEDULED,
  LeadStatus.VISIT_DONE,
  LeadStatus.PROPOSAL_SENT,
  LeadStatus.NEGOTIATION,
  LeadStatus.FINAL_CALL,
  LeadStatus.WON,
  LeadStatus.QUALIFIED,
  LeadStatus.PROPOSAL,
  LeadStatus.PAYMENT,
  LeadStatus.WORK_STARTED,
  LeadStatus.CONVERTED,
];

const EXCLUDED_STAGE_KEYS = new Set(['LOST', 'CANCELLED']);

function round2(value: number): number {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function extractPlanFeatures(rawFeatures: any): string[] {
  if (!rawFeatures) return [];
  if (Array.isArray(rawFeatures)) {
    return rawFeatures.map((item) => String(item || '').trim()).filter(Boolean);
  }
  if (typeof rawFeatures === 'object') {
    const listCandidates = [
      rawFeatures.features,
      rawFeatures.inclusions,
      rawFeatures.deliverables,
      rawFeatures.services,
      rawFeatures.benefits,
    ];
    for (const candidate of listCandidates) {
      if (Array.isArray(candidate) && candidate.length > 0) {
        return candidate.map((item) => String(item || '').trim()).filter(Boolean);
      }
    }
    const entries: string[] = [];
    for (const [key, val] of Object.entries(rawFeatures)) {
      if (['quarterlyPrice', 'monthlyPrice', 'yearlyPrice'].includes(key)) continue;
      if (val === true) entries.push(key);
      else if (typeof val === 'string' && val.trim()) entries.push(`${key}: ${val.trim()}`);
      else if (typeof val === 'number' && val > 0) entries.push(`${key}: ${val}`);
    }
    return entries;
  }
  return [];
}

function durationLabelForPlanType(planType?: string | null): string | null {
  const upper = String(planType || '').trim().toUpperCase();
  if (upper === 'MONTHLY') return '1 Month (Monthly)';
  if (upper === 'QUARTERLY') return '3 Months (Quarterly)';
  if (upper === 'YEARLY') return '12 Months (Yearly)';
  if (upper === 'ONE_TIME') return 'One-Time';
  return upper || null;
}

function formatStorageQuota(storageLimit: any): string | null {
  const bytes = Number(storageLimit || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB Storage`;
  const mb = Math.round(bytes / (1024 * 1024));
  return mb > 0 ? `${mb} MB Storage` : null;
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
  ) {}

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

  private async getEligibleStageIds(tenantId: number): Promise<{
    eligibleStageIds: number[];
    eligibleStageKeys: Set<string>;
  }> {
    const stages = await this.prisma.leadStage.findMany({
      where: {
        deletedAt: null,
        isActive: true,
        OR: [{ customerId: tenantId }, { customerId: null }],
      },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });

    const tenantDetailsSent =
      stages.find((s) => s.customerId === tenantId && s.key.toUpperCase() === 'DETAILS_SENT') ||
      stages.find((s) => s.key.toUpperCase() === 'DETAILS_SENT');

    const eligibleStageKeys = new Set<string>(ELIGIBLE_PIPELINE_STATUSES.map((s) => String(s)));
    if (!tenantDetailsSent) {
      const eligibleIds = stages
        .filter((s) => eligibleStageKeys.has(s.key.toUpperCase()))
        .map((s) => s.id);
      return { eligibleStageIds: eligibleIds, eligibleStageKeys };
    }

    const thresholdOrder = tenantDetailsSent.sortOrder;
    const eligibleStages = stages.filter((s) => {
      const upperKey = s.key.toUpperCase();
      if (EXCLUDED_STAGE_KEYS.has(upperKey)) return false;
      return s.sortOrder >= thresholdOrder || eligibleStageKeys.has(upperKey);
    });

    for (const s of eligibleStages) {
      eligibleStageKeys.add(s.key.toUpperCase());
    }

    return {
      eligibleStageIds: eligibleStages.map((s) => s.id),
      eligibleStageKeys,
    };
  }

  async getPlans(user: any) {
    this.assertAdminOrStaff(user);
    const plans = await this.subscriptionService.getPlans(false);

    return (Array.isArray(plans) ? plans : []).map((plan: any) => {
      const features = plan.features && typeof plan.features === 'object' && !Array.isArray(plan.features) ? plan.features : {};
      const monthlyPrice = round2(Number(plan.monthlyPrice || 0));
      const yearlyPrice = round2(Number(plan.yearlyPrice || monthlyPrice * 12));
      const quarterlyPrice = round2(
        Number(features.quarterlyPrice ?? monthlyPrice * 3),
      );
      return {
        id: plan.id,
        name: plan.name,
        code: plan.code,
        description: plan.description || null,
        monthlyPrice,
        quarterlyPrice,
        yearlyPrice,
        currency: 'INR',
        isActive: plan.isActive !== false,
        supportedPlanTypes: ['MONTHLY', 'QUARTERLY', 'YEARLY'],
        durationMonths: {
          MONTHLY: 1,
          QUARTERLY: 3,
          YEARLY: 12,
        },
        userLimit: plan.userLimit,
        leadLimit: plan.leadLimit,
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
    const { eligibleStageIds } = await this.getEligibleStageIds(tenantId);

    const where: any = {
      deletedAt: null,
      AND: [
        {
          OR: [
            ...(eligibleStageIds.length > 0 ? [{ stageId: { in: eligibleStageIds } }] : []),
            { status: { in: ELIGIBLE_PIPELINE_STATUSES } },
          ],
        },
        {
          status: { notIn: [LeadStatus.LOST, LeadStatus.CANCELLED] },
        },
      ],
    };

    if (!isUserSuperAdmin(user)) {
      where.AND.push({ customerId: tenantId });
      if (!isUserAdmin(user)) {
        const empId = Number(user?.employeeId || user?.employee?.id);
        const userId = Number(user?.id);
        where.AND.push({
          OR: [
            ...(Number.isInteger(empId) && empId > 0 ? [{ employeeId: empId }] : []),
            ...(Number.isInteger(userId) && userId > 0 ? [{ assignedToId: userId }] : []),
          ],
        });
      }
    }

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

    // Verify lead eligibility and tenant access
    const lead = await this.prisma.lead.findFirst({
      where: {
        id: leadId,
        deletedAt: null,
        ...(!isUserSuperAdmin(user) ? { customerId: tenantId } : {}),
      },
      include: {
        stage: true,
        convertedCustomer: { select: { id: true, deletedAt: true } },
      },
    });
    if (!lead) {
      throw new NotFoundException(`Eligible lead #${leadId} not found.`);
    }

    const { eligibleStageIds, eligibleStageKeys } = await this.getEligibleStageIds(tenantId);
    const stageKey = String(lead.stage?.key || lead.status || '').toUpperCase();
    const isLeadEligible =
      !EXCLUDED_STAGE_KEYS.has(stageKey) &&
      ((lead.stageId != null && eligibleStageIds.includes(lead.stageId)) ||
        eligibleStageKeys.has(stageKey));

    if (!isLeadEligible) {
      throw new BadRequestException(
        'Selected lead must be in DETAILS_SENT stage or a later pipeline stage.',
      );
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
      const unitPrice = round2(Number(item.unitPrice));
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        throw new BadRequestException(`Row ${idx + 1}: Unit Price must be 0 or greater.`);
      }
      const planType = String(item.planType || 'MONTHLY').trim().toUpperCase();
      const lineTotal = round2(quantity * unitPrice);
      const planId = item.planId && Number.isInteger(Number(item.planId)) ? Number(item.planId) : null;
      const sourcePlan = planId ? planMap.get(planId) : null;
      const planSnapshot = sourcePlan
        ? {
            code: sourcePlan.code || null,
            description: sourcePlan.description || null,
            duration: durationLabelForPlanType(planType),
            userLimit: Number(sourcePlan.userLimit || 0) || null,
            leadLimit: Number(sourcePlan.leadLimit || 0) || null,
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
      fromDate?: string;
      toDate?: string;
    },
    user: any,
  ) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(query?.limit) || 20));
    const skip = (page - 1) * limit;

    const where: any = {
      deletedAt: null,
      ...(!isUserSuperAdmin(user) ? { tenantId } : {}),
    };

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
    }

    if (query?.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { proposalNumber: { contains: s, mode: 'insensitive' } },
        { customerName: { contains: s, mode: 'insensitive' } },
        { customerPhone: { contains: s, mode: 'insensitive' } },
        { customerEmail: { contains: s, mode: 'insensitive' } },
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
          lead: { select: { id: true, firstName: true, lastName: true, status: true } },
          linkedCustomer: { select: { id: true, name: true } },
        },
      }),
      this.prisma.posProposal.count({ where }),
    ]);

    const data = rows.map((row: any) => ({
      ...row,
      sentOn: row.deliveries?.[0]?.sentAt || null,
    }));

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
          select: { id: true, name: true, companyName: true, phone: true, email: true, address: true, city: true, state: true },
        },
        lead: {
          select: { id: true, firstName: true, lastName: true, phone: true, email: true, status: true },
        },
        linkedCustomer: {
          select: { id: true, name: true, phone: true, email: true },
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
    const companyAddress = [tenant.address, tenant.city, tenant.state].filter(Boolean).join(', ') || null;
    const filename = `Proposal-${proposal.proposalNumber}.pdf`;

    const buffer = await generatePosProposalPdfBuffer({
      proposalNumber: proposal.proposalNumber,
      status: proposal.status,
      posDate: proposal.posDate,
      packageStartDate: proposal.packageStartDate,
      packageEndDate: proposal.packageEndDate,
      customerName: proposal.customerName,
      customerPhone: proposal.customerPhone || proposal.lead?.phone || null,
      customerEmail: proposal.customerEmail || proposal.lead?.email || null,
      subtotal: proposal.subtotal,
      discountType: proposal.discountType,
      discountValue: proposal.discountValue,
      discountAmount: proposal.discountAmount,
      netTotal: proposal.netTotal,
      notes: proposal.notes,
      companyName,
      companyPhone: tenant.phone || null,
      companyEmail: tenant.email || null,
      companyAddress,
      items: (proposal.items || []).map((item: any) => {
        const snap = item.planSnapshot && typeof item.planSnapshot === 'object' ? item.planSnapshot : null;
        const planRec = item.plan || null;
        const features = snap
          ? extractPlanFeatures(snap.features)
          : extractPlanFeatures(planRec?.features);
        const description = snap?.description ?? planRec?.description ?? null;
        const code = snap?.code ?? planRec?.code ?? null;
        const userLimit = snap?.userLimit ?? (planRec?.userLimit ? Number(planRec.userLimit) : null);
        const leadLimit = snap?.leadLimit ?? (planRec?.leadLimit ? Number(planRec.leadLimit) : null);
        const storageQuota = snap?.storageQuota ?? formatStorageQuota(planRec?.storageLimit);
        const duration = snap?.duration ?? durationLabelForPlanType(item.planType);

        return {
          planName: item.planName,
          planCode: code,
          planType: item.planType,
          duration,
          description,
          userLimit,
          leadLimit,
          storageQuota,
          features,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          lineTotal: item.lineTotal,
        };
      }),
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

  private normalizeRequestedChannels(input: any): { whatsapp: boolean; email: boolean } {
    if (Array.isArray(input)) {
      const upper = input.map((c) => String(c || '').trim().toUpperCase());
      return {
        whatsapp: upper.includes('WHATSAPP') || upper.includes('BOTH'),
        email: upper.includes('EMAIL') || upper.includes('BOTH'),
      };
    }
    const val = String(input || '').trim().toUpperCase();
    if (val === 'BOTH') return { whatsapp: true, email: true };
    if (val === 'WHATSAPP') return { whatsapp: true, email: false };
    if (val === 'EMAIL') return { whatsapp: false, email: true };
    return {
      whatsapp: Boolean(input?.whatsapp),
      email: Boolean(input?.email),
    };
  }

  async sendProposal(
    id: number,
    dto: { channels?: any; channel?: string; attemptKey?: string; resend?: boolean },
    user: any,
  ) {
    this.assertAdminOrStaff(user);
    const channels = this.normalizeRequestedChannels(dto?.channels ?? dto?.channel ?? dto);
    if (!channels.whatsapp && !channels.email) {
      throw new BadRequestException('Please select at least one delivery channel (WhatsApp or Email).');
    }

    const { buffer: pdfBuffer, filename, proposal, companyName } = await this.generateProposalPdf(id, user);
    const attemptKey = dto?.attemptKey ? String(dto.attemptKey).trim() : null;
    const forceResend = Boolean(dto?.resend);

    const recipientPhone = String(proposal.customerPhone || proposal.lead?.phone || '').trim();
    const recipientEmail = String(proposal.customerEmail || proposal.lead?.email || '').trim();

    const existingDeliveries = await this.prisma.posProposalDelivery.findMany({
      where: { proposalId: proposal.id },
      orderBy: { createdAt: 'desc' },
    });

    const latestByChannel = (ch: 'WHATSAPP' | 'EMAIL') =>
      existingDeliveries.find((d) => d.channel === ch) || null;

    const results: Record<string, any> = {};

    // 1. WhatsApp delivery
    if (channels.whatsapp) {
      const idempKey = attemptKey ? `${proposal.id}:WHATSAPP:${attemptKey}` : null;
      const dup = idempKey
        ? await this.prisma.posProposalDelivery.findUnique({ where: { idempotencyKey: idempKey } })
        : null;
      if (dup) {
        results.whatsapp = dup;
      } else {
        const prevWa = latestByChannel('WHATSAPP');
        if (!forceResend && prevWa && ['SENT', 'DELIVERED', 'READ'].includes(prevWa.status)) {
          results.whatsapp = prevWa;
        } else if (!recipientPhone || recipientPhone.replace(/\D/g, '').length < 10) {
          results.whatsapp = await this.prisma.posProposalDelivery.create({
            data: {
              proposalId: proposal.id,
              channel: 'WHATSAPP',
              recipient: recipientPhone || 'MISSING',
              status: 'FAILED',
              errorMessage: 'Valid customer/lead WhatsApp mobile number is missing.',
              idempotencyKey: idempKey,
            },
          });
        } else if (!this.whatsappService) {
          results.whatsapp = await this.prisma.posProposalDelivery.create({
            data: {
              proposalId: proposal.id,
              channel: 'WHATSAPP',
              recipient: recipientPhone,
              status: 'FAILED',
              errorMessage: 'WhatsApp service is not available.',
              idempotencyKey: idempKey,
            },
          });
        } else {
          const messageText = `Hello ${proposal.customerName},\n\nYour proposal ${proposal.proposalNumber} from ${companyName} is ready.\n\nPlease find your proposal PDF attached.\n\nThank you.`;
          let status = 'FAILED';
          let providerMessageId: string | null = null;
          let errorMessage: string | null = null;
          let sentAt: Date | null = null;

          try {
            const docRes = await this.whatsappService.sendDocumentMessage({
              to: recipientPhone,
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
                docRes?.error ||
                docRes?.reason ||
                docRes?.message ||
                'WhatsApp document delivery failed.';
            }
          } catch (err: any) {
            errorMessage = err?.message || 'WhatsApp delivery failed.';
          }

          results.whatsapp = await this.prisma.posProposalDelivery.create({
            data: {
              proposalId: proposal.id,
              channel: 'WHATSAPP',
              recipient: recipientPhone,
              providerMessageId,
              status,
              errorMessage,
              idempotencyKey: idempKey,
              sentAt,
            },
          });
        }
      }
    }

    // 2. Email delivery
    if (channels.email) {
      const idempKey = attemptKey ? `${proposal.id}:EMAIL:${attemptKey}` : null;
      const dup = idempKey
        ? await this.prisma.posProposalDelivery.findUnique({ where: { idempotencyKey: idempKey } })
        : null;
      if (dup) {
        results.email = dup;
      } else {
        const prevEmail = latestByChannel('EMAIL');
        if (!forceResend && prevEmail && ['SENT', 'DELIVERED'].includes(prevEmail.status)) {
          results.email = prevEmail;
        } else if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
          results.email = await this.prisma.posProposalDelivery.create({
            data: {
              proposalId: proposal.id,
              channel: 'EMAIL',
              recipient: recipientEmail || 'MISSING',
              status: 'FAILED',
              errorMessage: 'Valid customer/lead email address is missing.',
              idempotencyKey: idempKey,
            },
          });
        } else if (!this.emailService) {
          results.email = await this.prisma.posProposalDelivery.create({
            data: {
              proposalId: proposal.id,
              channel: 'EMAIL',
              recipient: recipientEmail,
              status: 'FAILED',
              errorMessage: 'Email service is not available.',
              idempotencyKey: idempKey,
            },
          });
        } else {
          const subject = `Your Proposal ${proposal.proposalNumber} – ${companyName}`;
          const html = `
            <div style="font-family: Arial, sans-serif; color: #0f172a; line-height: 1.6;">
              <p>Hello ${proposal.customerName},</p>
              <p>Thank you for your interest.</p>
              <p>Please find attached your proposal <strong>${proposal.proposalNumber}</strong> with the selected plans, pricing, discount and total amount.</p>
              <p>Please review the attached document and contact us if you have any questions.</p>
              <p>Regards,<br/><strong>${companyName}</strong></p>
            </div>
          `;
          let status = 'FAILED';
          let providerMessageId: string | null = null;
          let errorMessage: string | null = null;
          let sentAt: Date | null = null;

          try {
            const emailRes = await this.emailService.sendEmail(
              {
                to: recipientEmail,
                subject,
                html,
                attachments: [
                  {
                    filename,
                    content: pdfBuffer,
                    contentType: 'application/pdf',
                  },
                ],
              },
              { customerId: proposal.tenantId, id: Number(user?.id) || undefined },
            );
            if (emailRes?.messageId) {
              status = 'SENT';
              providerMessageId = emailRes.messageId;
              sentAt = new Date();
            } else {
              errorMessage = 'Email provider did not confirm delivery.';
            }
          } catch (err: any) {
            errorMessage = err?.message || 'Email delivery failed.';
          }

          results.email = await this.prisma.posProposalDelivery.create({
            data: {
              proposalId: proposal.id,
              channel: 'EMAIL',
              recipient: recipientEmail,
              providerMessageId,
              status,
              errorMessage,
              idempotencyKey: idempKey,
              sentAt,
            },
          });
        }
      }
    }

    // Update proposal status to SENT only if at least one channel succeeded (never ACCEPTED/PAID)
    const anySent =
      results.whatsapp?.status === 'SENT' ||
      results.whatsapp?.status === 'DELIVERED' ||
      results.email?.status === 'SENT' ||
      results.email?.status === 'DELIVERED';
    if (anySent && proposal.status === 'DRAFT') {
      await this.prisma.posProposal.update({
        where: { id: proposal.id },
        data: { status: 'SENT' },
      });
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
        description: `Sent POS Proposal ${proposal.proposalNumber} (WhatsApp: ${results.whatsapp?.status || 'SKIPPED'}, Email: ${results.email?.status || 'SKIPPED'})`,
        entityType: 'PosProposal',
        entityId: String(proposal.id),
        method: 'POST',
        details: {
          whatsappStatus: results.whatsapp?.status || null,
          emailStatus: results.email?.status || null,
        },
      },
    }).catch(() => null);

    return this.getDeliveryStatus(proposal.id, user);
  }

  async getDeliveryStatus(id: number, user: any) {
    const proposal: any = await this.getProposalById(id, user);
    const deliveries = await this.prisma.posProposalDelivery.findMany({
      where: { proposalId: proposal.id },
      orderBy: { createdAt: 'desc' },
    });

    const latestWhatsapp = deliveries.find((d) => d.channel === 'WHATSAPP') || null;
    const latestEmail = deliveries.find((d) => d.channel === 'EMAIL') || null;

    return {
      proposalId: proposal.id,
      proposalNumber: proposal.proposalNumber,
      proposalStatus: proposal.status,
      whatsapp: latestWhatsapp,
      email: latestEmail,
      deliveries,
    };
  }
}
