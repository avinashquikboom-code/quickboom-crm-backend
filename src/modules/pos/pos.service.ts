import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { LeadStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SubscriptionService } from '../subscription/subscription.service';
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

@Injectable()
export class PosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly subscriptionService: SubscriptionService,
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

    // Validate plan IDs & compute decimal-safe line totals
    const planIds = Array.from(
      new Set(
        dto.items
          .map((item) => Number(item.planId))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    );
    if (planIds.length > 0) {
      const validPlans = await this.prisma.plan.findMany({
        where: { id: { in: planIds }, deletedAt: null },
        select: { id: true },
      });
      const validSet = new Set(validPlans.map((p) => p.id));
      for (const pid of planIds) {
        if (!validSet.has(pid)) {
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

      return {
        planId,
        planName,
        planType,
        quantity,
        unitPrice,
        lineTotal,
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
    query: { page?: number; limit?: number; search?: string },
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

    if (query?.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { proposalNumber: { contains: s, mode: 'insensitive' } },
        { customerName: { contains: s, mode: 'insensitive' } },
        { customerPhone: { contains: s, mode: 'insensitive' } },
        { customerEmail: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [data, total] = await Promise.all([
      this.prisma.posProposal.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: {
          items: true,
          lead: { select: { id: true, firstName: true, lastName: true, status: true } },
          linkedCustomer: { select: { id: true, name: true } },
        },
      }),
      this.prisma.posProposal.count({ where }),
    ]);

    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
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
          include: { plan: { select: { id: true, name: true, code: true } } },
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
}
