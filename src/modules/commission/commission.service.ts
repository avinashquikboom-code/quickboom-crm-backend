import { CommissionRulesService } from './commission-rules.service';
import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CommissionType,
  CommissionConfigStatus,
  CommissionStatus,
  Prisma,
} from '@prisma/client';
import {
  CommissionFilterDto,
  UpdateCommissionStatusDto,
  UpsertEmployeeCommissionConfigDto,
  UpdateDesignationCommissionDto,
} from './dto/commission.dto';

@Injectable()
export class CommissionService {
  private readonly logger = new Logger(CommissionService.name);

  constructor(private readonly prisma: PrismaService, private readonly rules: CommissionRulesService) {}

  /**
   * Main commission generator triggered when a Customer Plan Purchase payment is successful.
   * STRICT IDEMPOTENCY: Duplicate payment webhooks/calls will NOT generate duplicate commissions.
   */
  async calculateAndAwardCommission(params: {
    customerId: number;
    purchaseId: number;
    purchaseAmount: number;
    planId?: number | null;
    orderId?: string | null;
    posProposalId?: number | null;
    invoiceId?: number | null;
    assignedEmployeeId?: number | null;
    tx?: Prisma.TransactionClient;
  }): Promise<any> {
    if (!params.tx) return this.prisma.$transaction(tx => this.calculateAndAwardCommission({ ...params, tx }));
    const { customerId, purchaseId, planId, orderId } = params;
    const db = params.tx || this.prisma;

    if (!purchaseId) {
      this.logger.warn(`[COMMISSION] Missing purchaseId for customer #${customerId}`);
      return null;
    }

    await db.$queryRaw`SELECT id FROM "PaymentHistory" WHERE id = ${purchaseId} FOR UPDATE`;
    const payment = await db.paymentHistory.findFirst({ where: { id: purchaseId, customerId, status: 'SUCCESS', deletedAt: null } });
    if (!payment) throw new BadRequestException('Commission requires a successful authoritative payment.');
    const purchaseAmount = Number(payment.amount);
    if (!Number.isFinite(purchaseAmount) || purchaseAmount < 0) throw new BadRequestException('Invalid payment amount.');

    // 1. Idempotency Check: prevent duplicate commission for same purchaseId
    const existingCommission = await db.commission.findUnique({
      where: { purchaseId },
    });

    if (existingCommission) {
      this.logger.log(
        `[COMMISSION] Commission already exists for purchaseId #${purchaseId} (Commission #${existingCommission.id}). Skipping duplicate creation.`,
      );
      return existingCommission;
    }

    // 2. Fetch Customer and trace Lead conversion / assigned employee
    const customer = await db.customer.findUnique({
      where: { id: customerId },
      include: {
        originLead: true,
        assignedEmployeeRel: {
          include: {
            commissionConfig: true,
            designation: true,
          },
        },
        createdByEmployeeRel: {
          include: {
            commissionConfig: true,
            designation: true,
          },
        },
      },
    });

    if (!customer) {
      this.logger.warn(`[COMMISSION] Customer #${customerId} not found`);
      return null;
    }

    // 3. Resolve Employee:
    // Priority 0: Explicit POS Proposal / Invoice telecaller attribution (selected telecaller)
    // Priority 1: customer.originLead.convertedByEmployeeId (employee who actually WON the lead)
    // Priority 2: customer.assignedEmployeeId
    // Priority 3: customer.createdByEmployeeId
    // Priority 4: customer.originLead.employeeId
    // Priority 5: employee linked to customer.originLead.assignedToId
    const rawMeta = (payment as any).metadata ?? (payment as any).paymentDetails;
    const paymentMeta =
      rawMeta && typeof rawMeta === 'object'
        ? (rawMeta as Record<string, any>)
        : {};
    let resolvedPosProposalId: number | null =
      params.posProposalId != null && Number(params.posProposalId) > 0
        ? Number(params.posProposalId)
        : paymentMeta.posProposalId != null && Number(paymentMeta.posProposalId) > 0
          ? Number(paymentMeta.posProposalId)
          : null;
    let resolvedInvoiceId: number | null =
      params.invoiceId != null && Number(params.invoiceId) > 0
        ? Number(params.invoiceId)
        : paymentMeta.invoiceId != null && Number(paymentMeta.invoiceId) > 0
          ? Number(paymentMeta.invoiceId)
          : null;
    let attributedTelecallerId: number | null =
      params.assignedEmployeeId != null && Number(params.assignedEmployeeId) > 0
        ? Number(params.assignedEmployeeId)
        : null;

    if (!attributedTelecallerId && resolvedPosProposalId && typeof (db as any).posProposal?.findFirst === 'function') {
      const prop = await (db as any).posProposal.findFirst({
        where: { id: resolvedPosProposalId, deletedAt: null },
        select: { id: true, assignedEmployeeId: true },
      });
      if (prop?.assignedEmployeeId) attributedTelecallerId = prop.assignedEmployeeId;
    }

    if ((!attributedTelecallerId || !resolvedInvoiceId) && payment.subscriptionId && typeof db.invoice?.findFirst === 'function') {
      const inv = await db.invoice.findFirst({
        where: { subscriptionId: payment.subscriptionId, deletedAt: null },
        orderBy: [{ id: 'desc' }],
        select: { id: true, posProposalId: true, assignedEmployeeId: true },
      });
      if (inv) {
        if (!resolvedInvoiceId) resolvedInvoiceId = inv.id;
        if (!resolvedPosProposalId && inv.posProposalId) resolvedPosProposalId = inv.posProposalId;
        if (!attributedTelecallerId && inv.assignedEmployeeId) attributedTelecallerId = inv.assignedEmployeeId;
        if (!attributedTelecallerId && resolvedPosProposalId && typeof (db as any).posProposal?.findFirst === 'function') {
          const prop = await (db as any).posProposal.findFirst({
            where: { id: resolvedPosProposalId, deletedAt: null },
            select: { id: true, assignedEmployeeId: true },
          });
          if (prop?.assignedEmployeeId) attributedTelecallerId = prop.assignedEmployeeId;
        }
      }
    }

    let employeeId: number | null =
      attributedTelecallerId ||
      customer.originLead?.convertedByEmployeeId ||
      customer.assignedEmployeeId ||
      customer.createdByEmployeeId;
    let employee =
      attributedTelecallerId || customer.originLead?.convertedByEmployeeId
        ? null
        : (customer.assignedEmployeeRel || customer.createdByEmployeeRel);

    if (!employeeId && customer.originLead?.employeeId) {
      employeeId = customer.originLead.employeeId;
    }

    if (!employee && employeeId) {
      employee = await db.employee.findUnique({
        where: { id: employeeId },
        include: {
          commissionConfig: true,
          designation: true,
        },
      });
    }

    if (!employee && customer.originLead?.assignedToId) {
      employee = await db.employee.findFirst({
        where: {
          userId: Number(customer.originLead.assignedToId),
          status: 'ACTIVE',
        },
        include: {
          commissionConfig: true,
          designation: true,
        },
      });
      if (employee) {
        employeeId = employee.id;
      }
    }

    if (!employee || !employeeId) {
      this.logger.log(
        `[COMMISSION] No converting employee found for Customer #${customerId}. No commission awarded.`,
      );
      return null;
    }

    const tenantId = employee.customerId;
    if (!Number.isSafeInteger(tenantId) || tenantId <= 0 || (customer.originLead?.customerId && customer.originLead.customerId !== tenantId)) {
      throw new BadRequestException('Commission employee does not belong to the source lead tenant.');
    }

    // 4. Resolve the effective employee override or role-based commission rule.
    let commissionType: CommissionType = CommissionType.PERCENTAGE;
    let commissionRate = 0;
    let isEligible = false;
    let role: any = null;
    let roleConfiguration: any = null;

    if (employee.commissionConfig) {
      if (employee.commissionConfig.status === CommissionConfigStatus.ACTIVE) {
        commissionType = employee.commissionConfig.commissionType;
        commissionRate = employee.commissionConfig.commissionValue;
        if (commissionType === CommissionType.FIXED) {
          isEligible = commissionRate > 0;
        } else {
          role = await this.rules.resolveRole(employee, db);
          roleConfiguration = await this.rules.applicable(tenantId, role.id, payment.createdAt, db);
          isEligible = Boolean(roleConfiguration?.slabs?.length);
        }
      } else {
        this.logger.log(
          `[COMMISSION] Employee #${employeeId} (${employee.firstName} ${employee.lastName}) has INACTIVE commission config. Skipping commission.`,
        );
        return null;
      }
    } else if (employee.designation?.commissionEnabled && employee.designation.commissionType === CommissionType.FIXED) {
      commissionType = employee.designation.commissionType;
      commissionRate = employee.designation.commissionRate;
      isEligible = commissionRate > 0;
    } else {
      role = await this.rules.resolveRole(employee, db);
      roleConfiguration = await this.rules.applicable(tenantId, role.id, payment.createdAt, db);
      if (roleConfiguration?.slabs?.length) {
        commissionType = CommissionType.PERCENTAGE;
        isEligible = true;
      } else if (employee.designation?.commissionEnabled) {
        commissionType = employee.designation.commissionType;
        commissionRate = employee.designation.commissionRate;
        isEligible = commissionRate > 0;
      }
    }

    if (!isEligible || (commissionType === CommissionType.FIXED && commissionRate <= 0)) {
      this.logger.log(
        `[COMMISSION] Employee #${employeeId} (${employee.firstName} ${employee.lastName}, designation: ${employee.designation?.name || 'None'}) is not commission eligible (Rate: ${commissionRate}). Skipping.`,
      );
      return null;
    }

    let selection: Awaited<ReturnType<CommissionRulesService['select']>> = null;
    let commissionAmount: number;
    try {
      if (commissionType === CommissionType.PERCENTAGE) {
        role ||= await this.rules.resolveRole(employee, db);
        selection = await this.rules.select(tenantId, role.id, purchaseAmount, payment.createdAt, db);
        commissionRate = Number(selection.slab.ratePercent);
        commissionAmount = selection.total;
      } else {
        commissionAmount = new Prisma.Decimal(commissionRate).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber();
      }
    } catch (error) {
      this.logger.error(JSON.stringify({ event: 'COMMISSION_CONFIGURATION_FAILURE', purchaseId, employeeId, tenantId, message: error.message }));
      throw error;
    }

    // 6. Persist Commission Record
    const leadId = customer.leadId || customer.originLead?.id || null;
    const resolvedPlanId = planId || null;

    try {
      const commission = await db.commission.create({
        data: {
          customerId: tenantId,
          employeeId,
          calculationSnapshot: {
            configurationId: selection?.configuration.id ?? null, configurationName: selection?.configuration.name ?? null,
            slabId: selection?.slab.id ?? null, slabName: selection?.slab.name ?? null,
            roleId: role?.id ?? null, roleName: role?.name ?? null, employeeId, teamLeaderId: null,
            buyerCustomerId: customerId,
            customerName: String(customer.companyName || customer.name || '').trim() || null,
            tenantId, paymentId: purchaseId, leadId,
            posProposalId: resolvedPosProposalId, invoiceId: resolvedInvoiceId,
            attributionSource: attributedTelecallerId ? 'POS_TELECALLER' : 'LEAD_CONVERSION',
            saleAmount: new Prisma.Decimal(purchaseAmount).toFixed(2), appliedRate: String(commissionRate),
            totalCommission: String(commissionAmount), employeeAmount: String(commissionAmount), leaderAmount: '0',
            basis: commissionType === 'PERCENTAGE' ? 'FULL_PAYMENT_AMOUNT' : 'FIXED',
            paymentDate: payment.createdAt.toISOString(), calculatedAt: new Date().toISOString(),
            allocationPolicy: 'EXISTING_SINGLE_RECIPIENT',
          },
          leadId,
          planId: resolvedPlanId,
          purchaseId,
          posProposalId: resolvedPosProposalId,
          invoiceId: resolvedInvoiceId,
          orderId: orderId || null,
          commissionType,
          commissionRate,
          purchaseAmount,
          commissionAmount,
          status: CommissionStatus.APPROVED, // Approved / Earned upon confirmed plan purchase
        },
        include: {
          employee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              designation: { select: { id: true, name: true } },
            },
          },
          lead: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              companyName: true,
              title: true,
            },
          },
          plan: { select: { id: true, name: true, monthlyPrice: true, yearlyPrice: true } },
        },
      });

      this.logger.log(
        `[COMMISSION] Commission generated: #${commission.id} for Employee #${employeeId} (${employee.firstName} ${employee.lastName}) | Amount: ₹${commissionAmount} (${commissionRate}${commissionType === 'PERCENTAGE' ? '%' : ' Fixed'}) on Purchase ₹${purchaseAmount}`,
      );
      return commission;
    } catch (err: any) {
      // Payment-row locking serializes duplicate events. Propagate database errors so
      // the transaction rolls back; never query a PostgreSQL transaction after a constraint error.
      this.logger.error(`[COMMISSION] Failed to create commission: ${err.message}`, err.stack);
      throw err;
    }
  }

  /**
   * Handle payment refund or cancellation by invalidating the commission record.
   */
  async handleRefundOrCancellation(purchaseId: number, customerId: number): Promise<void> {
    try {
      const commission = await this.prisma.commission.findUnique({
        where: { purchaseId },
      });

      if (commission && (commission.customerId === customerId || (commission.calculationSnapshot as any)?.buyerCustomerId === customerId) && commission.status !== CommissionStatus.CANCELLED) {
        await this.prisma.commission.update({
          where: { id: commission.id },
          data: { status: CommissionStatus.CANCELLED },
        });
        this.logger.log(`[COMMISSION] Commission #${commission.id} CANCELLED due to refund/cancellation of purchase #${purchaseId}`);
      }
    } catch (err: any) {
      this.logger.error(`[COMMISSION] Error handling refund for purchase #${purchaseId}: ${err.message}`, err.stack);
    }
  }

  /**
   * Admin API: Get full details for a single commission transaction.
   */
  async getAdminCommissionById(customerId: number, commissionId: number) {
    const c = await this.prisma.commission.findFirst({
      where: { id: commissionId, customerId, deletedAt: null },
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            department: { select: { id: true, name: true } },
            designation: { select: { id: true, name: true } },
          },
        },
        lead: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            companyName: true,
            title: true,
            deletedAt: true,
          },
        },
        plan: {
          select: { id: true, name: true, code: true, monthlyPrice: true, yearlyPrice: true },
        },
        purchase: {
          select: {
            id: true,
            customerId: true,
            subscriptionId: true,
            orderNumber: true,
            invoiceUrl: true,
            createdAt: true,
          },
        },
      },
    });

    if (!c) {
      throw new NotFoundException(`Commission transaction #${commissionId} not found.`);
    }

    const snap =
      c.calculationSnapshot && typeof c.calculationSnapshot === 'object'
        ? (c.calculationSnapshot as Record<string, any>)
        : {};

    const [inv, pos, withdrawals, relatedRaw] = await Promise.all([
      c.invoiceId
        ? this.prisma.invoice.findUnique({
            where: { id: c.invoiceId },
            select: {
              id: true,
              customerId: true,
              invoiceNo: true,
              taxInvoiceNo: true,
              subscriptionId: true,
              totalAmount: true,
              paidAmount: true,
              status: true,
            },
          })
        : Promise.resolve(null),
      c.posProposalId
        ? this.prisma.posProposal.findFirst({
            where: { id: c.posProposalId, tenantId: customerId, deletedAt: null },
            select: {
              id: true,
              proposalNumber: true,
              customerName: true,
              leadId: true,
              linkedCustomerId: true,
            },
          })
        : Promise.resolve(null),
      this.prisma.commissionWithdrawal.findMany({
        where: { customerId, employeeId: c.employeeId },
        orderBy: { requestedAt: 'desc' },
        take: 5,
        select: {
          id: true,
          amount: true,
          method: true,
          status: true,
          requestedAt: true,
        },
      }),
      this.prisma.commission.findMany({
        where: {
          customerId,
          deletedAt: null,
          id: { not: c.id },
          OR: [
            ...(c.orderId ? [{ orderId: c.orderId }] : []),
            ...(c.invoiceId ? [{ invoiceId: c.invoiceId }] : []),
            ...(c.leadId ? [{ leadId: c.leadId }] : []),
            { employeeId: c.employeeId },
          ],
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 5,
        select: {
          id: true,
          orderId: true,
          commissionType: true,
          commissionRate: true,
          commissionAmount: true,
          purchaseAmount: true,
          status: true,
          createdAt: true,
          plan: { select: { name: true } },
        },
      }),
    ]);

    const buyerCustomerId =
      (snap.buyerCustomerId ? Number(snap.buyerCustomerId) : null) ||
      c.purchase?.customerId ||
      inv?.customerId ||
      pos?.linkedCustomerId ||
      null;

    const buyerCustomer =
      buyerCustomerId && buyerCustomerId !== customerId
        ? await this.prisma.customer.findUnique({
            where: { id: buyerCustomerId },
            select: { id: true, name: true, companyName: true, deletedAt: true },
          })
        : null;

    const isDeletedPlaceholder = (name?: string | null) =>
      /^deleted\s+(customer|lead)\b/i.test(String(name || '').trim());

    const activeBuyerCustomer =
      buyerCustomer && !buyerCustomer.deletedAt ? buyerCustomer : null;
    const activeLead = c.lead && !c.lead.deletedAt ? c.lead : null;

    const buyerCustomerName = activeBuyerCustomer
      ? String(activeBuyerCustomer.companyName || '').trim() ||
        String(activeBuyerCustomer.name || '').trim()
      : '';
    const posCustomerName = pos ? String(pos.customerName || '').trim() : '';
    const leadName = activeLead
      ? String(activeLead.companyName || '').trim() ||
        [activeLead.firstName, activeLead.lastName].filter(Boolean).join(' ').trim()
      : '';
    const snapshotCustomerName = String(
      snap.customerName || snap.leadName || snap.businessName || '',
    ).trim();

    const rawResolvedName =
      buyerCustomerName || posCustomerName || leadName || snapshotCustomerName || '—';
    const customerName = isDeletedPlaceholder(rawResolvedName) ? '—' : rawResolvedName;

    return {
      id: c.id,
      employee: {
        id: c.employee.id,
        name: `${c.employee.firstName || ''} ${c.employee.lastName || ''}`.trim(),
        employeeCode: c.employee.employeeCode || `EMP-${c.employee.id}`,
        department: c.employee.department?.name || '—',
        designation: c.employee.designation?.name || '—',
      },
      customerName,
      customerId: buyerCustomerId || c.customerId || null,
      leadId: c.leadId || pos?.leadId || null,
      subscriptionPackage: c.plan?.name || (snap.planName ? String(snap.planName) : '—'),
      planId: c.planId || null,
      subscriptionId:
        c.purchase?.subscriptionId ||
        inv?.subscriptionId ||
        (snap.subscriptionId ? Number(snap.subscriptionId) : null) ||
        null,
      invoiceId: c.invoiceId || null,
      invoiceNumber:
        inv?.taxInvoiceNo ||
        inv?.invoiceNo ||
        (snap.invoiceNo ? String(snap.invoiceNo) : null) ||
        c.orderId ||
        c.purchase?.orderNumber ||
        null,
      orderId: c.orderId || c.purchase?.orderNumber || inv?.invoiceNo || null,
      posProposalNumber: pos?.proposalNumber || null,
      purchaseAmount: Number(c.purchaseAmount || 0),
      commissionType: c.commissionType,
      commissionRate: Number(c.commissionRate || 0),
      commissionAmount: Number(c.commissionAmount || 0),
      commissionRule:
        String(snap.ruleName || snap.slabName || snap.configurationName || '').trim() ||
        (c.commissionType === 'FIXED' ? 'Fixed Amount Rule' : 'Percentage Slab Rule'),
      status: c.status,
      createdAt: c.createdAt,
      paidAt: c.paidAt,
      calculationSnapshot: snap,
      payout: {
        status: c.status,
        paidAt: c.paidAt,
        withdrawals,
      },
      history: relatedRaw.map((h) => ({
        id: h.id,
        orderId: h.orderId,
        planName: h.plan?.name || '—',
        commissionType: h.commissionType,
        commissionRate: Number(h.commissionRate || 0),
        commissionAmount: Number(h.commissionAmount || 0),
        purchaseAmount: Number(h.purchaseAmount || 0),
        status: h.status,
        createdAt: h.createdAt,
      })),
    };
  }

  /**
   * Admin API: List all commissions with filters, pagination, and KPI totals.
   */
  async getAdminCommissions(customerId: number, query: CommissionFilterDto) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.CommissionWhereInput = {
      customerId,
      deletedAt: null,
    };

    if (query.status) {
      where.status = query.status;
    }

    if (query.employeeId) {
      where.employeeId = Number(query.employeeId);
    }

    if (query.designationId) {
      where.employee = {
        designationId: Number(query.designationId),
      };
    }

    if (query.startDate || query.endDate) {
      where.createdAt = {};
      if (query.startDate) {
        where.createdAt.gte = new Date(query.startDate);
      }
      if (query.endDate) {
        const end = new Date(query.endDate);
        end.setHours(23, 59, 59, 999);
        where.createdAt.lte = end;
      }
    }

    if (query.search && query.search.trim()) {
      const search = query.search.trim();
      where.OR = [
        { employee: { firstName: { contains: search, mode: 'insensitive' } } },
        { employee: { lastName: { contains: search, mode: 'insensitive' } } },
        { employee: { employeeCode: { contains: search, mode: 'insensitive' } } },
        { customer: { name: { contains: search, mode: 'insensitive' } } },
        { customer: { companyName: { contains: search, mode: 'insensitive' } } },
        { lead: { firstName: { contains: search, mode: 'insensitive' } } },
        { lead: { lastName: { contains: search, mode: 'insensitive' } } },
        { lead: { companyName: { contains: search, mode: 'insensitive' } } },
        { orderId: { contains: search, mode: 'insensitive' } },
      ];
    }

    // Fetch items with relations
    const [commissions, total] = await Promise.all([
      this.prisma.commission.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          employee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              email: true,
              designation: {
                select: { id: true, name: true, code: true },
              },
            },
          },
          lead: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              companyName: true,
              title: true,
              phone: true,
              email: true,
            },
          },
          customer: {
            select: {
              id: true,
              name: true,
              companyName: true,
              email: true,
              phone: true,
            },
          },
          plan: {
            select: {
              id: true,
              name: true,
              monthlyPrice: true,
              yearlyPrice: true,
            },
          },
          purchase: {
            select: {
              id: true,
              orderNumber: true,
              paymentId: true,
              amount: true,
              totalAmount: true,
              status: true,
            },
          },
        },
      }),
      this.prisma.commission.count({ where }),
    ]);

    // Summary totals calculated across entire tenant dataset (excluding soft-deleted records)
    const summaryAgg = await this.prisma.commission.groupBy({
      by: ['status'],
      where: { customerId, deletedAt: null },
      _sum: {
        commissionAmount: true,
      },
      _count: {
        id: true,
      },
    });

    let totalAmount = 0;
    let pendingAmount = 0;
    let approvedAmount = 0; // Earned
    let paidAmount = 0;
    let totalCount = 0;
    let pendingCount = 0;
    let approvedCount = 0;
    let paidCount = 0;

    for (const group of summaryAgg) {
      const amount = group._sum.commissionAmount || 0;
      const count = group._count.id || 0;
      totalCount += count;
      totalAmount += amount;

      if (group.status === CommissionStatus.PENDING) {
        pendingAmount += amount;
        pendingCount += count;
      } else if (group.status === CommissionStatus.APPROVED) {
        approvedAmount += amount;
        approvedCount += count;
      } else if (group.status === CommissionStatus.PAID) {
        paidAmount += amount;
        paidCount += count;
      }
    }

    return {
      data: commissions,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      summary: {
        totalCommission: totalAmount,
        pendingCommission: pendingAmount,
        approvedCommission: approvedAmount,
        paidCommission: paidAmount,
        totalCount,
        pendingCount,
        approvedCount,
        paidCount,
      },
    };
  }

  /**
   * Employee Self-Service API: List authenticated employee's commissions only.
   */
  async getEmployeeCommissions(customerId: number, userId: number, query: CommissionFilterDto) {
    const employee = await this.prisma.employee.findFirst({
      where: { userId: Number(userId), customerId },
      include: { designation: true },
    });

    if (!employee) {
      throw new NotFoundException('Employee profile not found for authenticated user');
    }

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.CommissionWhereInput = {
      customerId,
      employeeId: employee.id,
      deletedAt: null,
    };

    if (query.status) {
      where.status = query.status;
    }

    if (query.startDate || query.endDate) {
      where.createdAt = {};
      if (query.startDate) where.createdAt.gte = new Date(query.startDate);
      if (query.endDate) {
        const end = new Date(query.endDate);
        end.setHours(23, 59, 59, 999);
        where.createdAt.lte = end;
      }
    }

    const [commissions, total] = await Promise.all([
      this.prisma.commission.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          lead: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              companyName: true,
              title: true,
            },
          },
          customer: {
            select: {
              id: true,
              name: true,
              companyName: true,
            },
          },
          plan: {
            select: {
              id: true,
              name: true,
              monthlyPrice: true,
              yearlyPrice: true,
            },
          },
          purchase: {
            select: {
              id: true,
              orderNumber: true,
              paymentId: true,
              amount: true,
              totalAmount: true,
            },
          },
        },
      }),
      this.prisma.commission.count({ where }),
    ]);

    // Employee summary totals (excluding soft-deleted records)
    const summaryAgg = await this.prisma.commission.groupBy({
      by: ['status'],
      where: { customerId, employeeId: employee.id, deletedAt: null },
      _sum: {
        commissionAmount: true,
      },
      _count: {
        id: true,
      },
    });

    let totalAmount = 0;
    let pendingAmount = 0;
    let approvedAmount = 0;
    let paidAmount = 0;
    let totalCount = 0;
    let pendingCount = 0;
    let approvedCount = 0;
    let paidCount = 0;

    for (const group of summaryAgg) {
      const amount = group._sum.commissionAmount || 0;
      const count = group._count.id || 0;
      totalCount += count;
      totalAmount += amount;

      if (group.status === CommissionStatus.PENDING) {
        pendingAmount += amount;
        pendingCount += count;
      } else if (group.status === CommissionStatus.APPROVED) {
        approvedAmount += amount;
        approvedCount += count;
      } else if (group.status === CommissionStatus.PAID) {
        paidAmount += amount;
        paidCount += count;
      }
    }

    return {
      data: commissions,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      summary: {
        totalCommission: totalAmount,
        pendingCommission: pendingAmount,
        approvedCommission: approvedAmount,
        paidCommission: paidAmount,
        totalCount,
        pendingCount,
        approvedCount,
        paidCount,
      },
      employee: {
        id: employee.id,
        name: `${employee.firstName} ${employee.lastName || ''}`.trim(),
        employeeCode: employee.employeeCode,
        designation: employee.designation?.name || 'Staff',
      },
    };
  }

  /**
   * Update commission status (e.g. Mark as PAID, APPROVE, or CANCEL).
   */
  async updateCommissionStatus(
    customerId: number,
    commissionId: number,
    dto: UpdateCommissionStatusDto,
    adminUser: any,
  ) {
    const commission = await this.prisma.commission.findUnique({
      where: { id: commissionId },
      include: { employee: true },
    });

    if (!commission || commission.customerId !== customerId || commission.deletedAt) {
      throw new NotFoundException('Commission record not found');
    }

    const updateData: Prisma.CommissionUpdateInput = {
      status: dto.status,
    };

    if (dto.status === CommissionStatus.PAID) {
      updateData.paidAt = new Date();
    } else if (commission.paidAt) {
      updateData.paidAt = null;
    }

    const updated = await this.prisma.commission.update({
      where: { id: commissionId },
      data: updateData,
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            designation: { select: { id: true, name: true } },
          },
        },
        lead: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            companyName: true,
          },
        },
        plan: true,
        purchase: true,
      },
    });

    this.logger.log(
      `[COMMISSION] Admin #${adminUser?.id || 'Unknown'} updated Commission #${commissionId} status to ${dto.status}`,
    );

    return updated;
  }

  /**
   * Admin: Securely soft-delete an eligible commission record (PENDING, APPROVED, CANCELLED).
   * Paid financial transactions are protected and cannot be deleted.
   */
  async deleteCommission(
    customerId: number,
    commissionId: number,
    adminUser: any,
    reason?: string,
  ) {
    if (!Number.isInteger(commissionId) || commissionId <= 0) {
      throw new BadRequestException('Invalid commission ID');
    }

    const commission = await this.prisma.commission.findUnique({
      where: { id: commissionId },
      include: {
        employee: { select: { id: true, firstName: true, lastName: true } },
        lead: { select: { id: true, companyName: true, title: true } },
      },
    });

    if (!commission || commission.customerId !== customerId || commission.deletedAt) {
      throw new NotFoundException('Commission record not found');
    }

    if (commission.status === CommissionStatus.PAID) {
      throw new BadRequestException(
        'Paid commission records cannot be deleted because financial and payroll history must be preserved. Use an authorized reversal or adjustment workflow instead.',
      );
    }

    const deletedAt = new Date();
    const deletedById = Number(adminUser?.id) || null;
    const deletionReason = reason?.trim() || 'Deleted by admin from HRM Commission';

    const updated = await this.prisma.commission.update({
      where: { id: commissionId },
      data: {
        deletedAt,
        deletedById,
        deletionReason,
      },
    });

    try {
      if ((this.prisma as any).auditLog?.create) {
        const employeeName = commission.employee
          ? `${commission.employee.firstName || ''} ${commission.employee.lastName || ''}`.trim()
          : `Employee #${commission.employeeId}`;
        await (this.prisma as any).auditLog.create({
          data: {
            customerId,
            userId: deletedById,
            action: 'DELETE',
            entityType: 'COMMISSION',
            entityId: String(commissionId),
            metadata: {
              commissionId,
              employeeId: commission.employeeId,
              employeeName,
              leadId: commission.leadId,
              orderId: commission.orderId,
              commissionAmount: commission.commissionAmount,
              previousStatus: commission.status,
              deletedAt: deletedAt.toISOString(),
              deletedById,
              reason: deletionReason,
            },
          },
        });
      }
    } catch (err) {
      this.logger.warn(`[COMMISSION] Audit log creation skipped for delete #${commissionId}: ${err?.message || err}`);
    }

    this.logger.log(
      `[COMMISSION] Admin #${deletedById || 'Unknown'} deleted Commission #${commissionId} (previous status: ${commission.status})`,
    );

    return {
      success: true,
      message: 'Commission record deleted successfully',
      id: updated.id,
      deletedAt: updated.deletedAt,
      deletedById: updated.deletedById,
      previousStatus: commission.status,
    };
  }

  /**
   * Get all Designations with commission settings for Admin Panel configuration.
   */
  async getDesignationCommissionConfigs(customerId: number) {
    const designations = await this.prisma.designation.findMany({
      where: { customerId, isActive: true },
      orderBy: { name: 'asc' },
      include: {
        _count: {
          select: { employees: true },
        },
      },
    });

    return designations.map((d) => ({
      id: d.id,
      name: d.name,
      code: d.code,
      description: d.description,
      commissionEnabled: d.commissionEnabled,
      commissionType: d.commissionType,
      commissionRate: d.commissionRate,
      employeeCount: d._count.employees,
      crmMobileAccess: d.crmMobileAccess,
    }));
  }

  /**
   * Update designation commission settings.
   */
  async updateDesignationCommission(
    customerId: number,
    designationId: number,
    dto: UpdateDesignationCommissionDto,
  ) {
    const designation = await this.prisma.designation.findUnique({
      where: { id: designationId },
    });

    if (!designation || designation.customerId !== customerId) {
      throw new NotFoundException('Designation not found');
    }

    const updated = await this.prisma.designation.update({
      where: { id: designationId },
      data: {
        commissionEnabled: dto.commissionEnabled,
        commissionType: dto.commissionType || CommissionType.PERCENTAGE,
        commissionRate: Number(dto.commissionRate) || 0,
      },
    });

    return updated;
  }

  /**
   * Get all employee-level commission overrides.
   */
  async getEmployeeCommissionConfigs(customerId: number) {
    const configs = await this.prisma.commissionConfig.findMany({
      where: { customerId, employeeId: { not: null } },
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            designation: {
              select: { id: true, name: true, commissionEnabled: true, commissionRate: true },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return configs;
  }

  /**
   * Upsert employee-level commission config override.
   */
  async upsertEmployeeCommissionConfig(
    customerId: number,
    dto: UpsertEmployeeCommissionConfigDto,
  ) {
    const employee = await this.prisma.employee.findUnique({
      where: { id: dto.employeeId },
    });

    if (!employee || employee.customerId !== customerId) {
      throw new NotFoundException('Employee not found in this company');
    }

    const config = await this.prisma.commissionConfig.upsert({
      where: { employeeId: dto.employeeId },
      create: {
        customerId,
        employeeId: dto.employeeId,
        commissionType: dto.commissionType,
        commissionValue: Number(dto.commissionValue) || 0,
        status: dto.status || CommissionConfigStatus.ACTIVE,
      },
      update: {
        commissionType: dto.commissionType,
        commissionValue: Number(dto.commissionValue) || 0,
        status: dto.status || CommissionConfigStatus.ACTIVE,
      },
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            designation: true,
          },
        },
      },
    });

    return config;
  }
}
