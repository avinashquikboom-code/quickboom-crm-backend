import { planContentSnapshot } from './pos-plan-content.util';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { InvoiceStatus, LeadStatus } from '@prisma/client';
import { decideProposalSentTransition } from './pos.service';
import { Optional } from '@nestjs/common';
import type { Response } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { SubscriptionService } from '../subscription/subscription.service';
import { InvoiceService } from '../invoice/invoice.service';
import {
  allocateNextPaymentReceiptNumber,
  allocateNextTaxInvoiceNumber,
} from '../invoice/invoice-numbering.util';
import { GstInvoiceService } from '../invoice/gst-invoice.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { INDIAN_STATE_CODES, validateAndParseGstin } from '../invoice/gstin.util';
import { syncPosInvoiceRefund, syncPosPlanPurchase } from '../subscription/pos-plan-sync.util';
import { softDeletePurchasesGlobal } from '../invoice/purchase-deletion.util';
import { billingCycleDurationMonths, normalizeBillingCycle } from '../subscription/billing-cycle.util';
import { calculateDefaultNextPaymentDate, calculatePlanExpiry } from '../../common/utils/subscription-date.util';
import {
  isUserAdmin,
  isUserAdminOrStaff,
  isUserSuperAdmin,
} from '../../common/utils/role.util';
import {
  assertPosScopeAccess,
  PosAccessContext,
  PosAction,
} from '../../common/utils/pos-access.util';

const round2 = (v: any) =>
  Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

function resolveDatePresetRange(
  preset?: string,
  fromDate?: string,
  toDate?: string,
): { start?: Date; end?: Date } {
  const now = new Date();
  const startOfDay = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
  const endOfDay = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);

  switch ((preset || '').toUpperCase()) {
    case 'TODAY':
      return { start: startOfDay(now), end: endOfDay(now) };
    case 'YESTERDAY': {
      const y = new Date(now);
      y.setDate(y.getDate() - 1);
      return { start: startOfDay(y), end: endOfDay(y) };
    }
    case 'THIS_WEEK': {
      const s = new Date(now);
      const day = s.getDay();
      const diff = day === 0 ? 6 : day - 1;
      s.setDate(s.getDate() - diff);
      return { start: startOfDay(s), end: endOfDay(now) };
    }
    case 'THIS_MONTH':
      return {
        start: new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0),
        end: endOfDay(now),
      };
    case 'PREVIOUS_MONTH': {
      const start = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
      const end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
      return { start, end };
    }
    default: {
      const start = fromDate ? startOfDay(new Date(fromDate)) : undefined;
      const end = toDate ? endOfDay(new Date(toDate)) : undefined;
      return {
        start: start && !Number.isNaN(start.getTime()) ? start : undefined,
        end: end && !Number.isNaN(end.getTime()) ? end : undefined,
      };
    }
  }
}

@Injectable()
export class PosBillingService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly subscriptionService?: SubscriptionService,
    @Optional() private readonly invoiceService?: InvoiceService,
    @Optional() private readonly gstInvoiceService?: GstInvoiceService,
    @Optional() private readonly whatsappService?: WhatsappService,
    @Optional() private readonly auditLogService?: AuditLogService,
  ) {}

  private assertAdminOrStaff(user: any, action: PosAction = 'VIEW'): PosAccessContext {
    return assertPosScopeAccess(user, action);
  }

  private assertBranchScope(posCtx: PosAccessContext, requestedBranch?: string | null): string | null {
    if (posCtx.canAccessAllBranches || !posCtx.assignedBranch) {
      return requestedBranch ? String(requestedBranch).trim() : null;
    }
    const assigned = posCtx.assignedBranch;
    if (
      requestedBranch &&
      String(requestedBranch).trim() &&
      String(requestedBranch).trim().toUpperCase() !== 'ALL' &&
      String(requestedBranch).trim().toLowerCase() !== assigned.toLowerCase()
    ) {
      throw new ForbiddenException(
        `Access denied for branch "${requestedBranch}". Your assigned branch is "${assigned}".`,
      );
    }
    return assigned;
  }

  private resolveTenantId(user: any): number {
    const cid = Number(user?.customerId);
    if (Number.isInteger(cid) && cid > 0) return cid;
    return 1;
  }

  private resolveUserName(user: any): string {
    const full = [user?.firstName, user?.lastName]
      .filter(Boolean)
      .join(' ')
      .trim();
    return full || user?.name || user?.email || 'Admin Cashier';
  }

  async getCatalog(user: any) {
    this.assertAdminOrStaff(user);
    const isSuper = isUserSuperAdmin(user);
    const tenantId = this.resolveTenantId(user);

    const [products, plans, customers] = await Promise.all([
      this.prisma.product.findMany({
        where: {
          deletedAt: null,
          isActive: true,
          ...(isSuper ? {} : { customerId: tenantId }),
        },
        orderBy: { name: 'asc' },
        take: 250,
      }),
      this.prisma.plan.findMany({
        where: { isActive: true },
        orderBy: { monthlyPrice: 'asc' },
      }),
      this.prisma.customer.findMany({
        where: {
          deletedAt: null,
          isDeleted: false,
          isActive: true,
          OR: [
            { leadId: null },
            { originLead: { deletedAt: null } },
            { invoices: { some: { deletedAt: null } } },
            { subscriptions: { some: { deletedAt: null } } },
          ],
        },
        select: {
          id: true,
          name: true,
          companyName: true,
          phone: true,
          email: true,
          address: true,
          city: true,
          state: true,
          leadId: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 150,
      }),
    ]);

    return { products, plans, customers };
  }

  private async resolvePosCustomerAndContact(
    tx: any,
    tenantId: number,
    body: any,
  ): Promise<{
    customer: any;
    contact: any;
    isWalkIn: boolean;
    walkInName: string | null;
    walkInPhone: string | null;
    leadId: number | null;
  }> {
    let customer: any = null;
    let isWalkIn = false;
    let walkInName: string | null = body?.walkInName?.trim() || null;
    let walkInPhone: string | null = body?.walkInPhone?.trim() || null;
    const leadId =
      Number.isInteger(Number(body?.leadId)) && Number(body.leadId) > 0
        ? Number(body.leadId)
        : null;

    if (Number.isInteger(Number(body?.customerId)) && Number(body.customerId) > 0) {
      customer = await tx.customer.findFirst({
        where: { id: Number(body.customerId), deletedAt: null },
      });
      if (!customer) {
        throw new NotFoundException(`Customer #${body.customerId} not found.`);
      }
    } else if (leadId) {
      const lead = await tx.lead.findFirst({
        where: { id: leadId, deletedAt: null },
      });
      if (!lead) {
        throw new NotFoundException(`Lead #${leadId} not found.`);
      }

      // Link strictly through the Customer.leadId foreign key, never by email/phone/name.
      customer = await tx.customer.findFirst({
        where: { deletedAt: null, leadId: lead.id },
      });

      if (!customer) {
        const fullLeadName = [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim();
        const leadCompany = String(lead.companyName || '').trim() || null;
        customer = await tx.customer.create({
          data: {
            name: leadCompany || fullLeadName || `Lead #${lead.id}`,
            companyName: leadCompany,
            email: lead.email || null,
            phone: lead.phone || null,
            address: lead.address || null,
            city: lead.city || null,
            state: lead.state || null,
            leadId: lead.id,
            source: 'POS',
            customerType: 'RETAIL',
            isActive: true,
          },
        });
      }
    } else {
      isWalkIn = true;
      walkInName = walkInName || 'Walk-In Customer';
      const walkInDomain = `walkin-pos-${tenantId}.quikboom.local`;
      customer = await tx.customer.findFirst({
        where: { domain: walkInDomain, deletedAt: null },
      });
      if (!customer) {
        customer = await tx.customer.create({
          data: {
            name: 'Walk-In Customer',
            companyName: 'Walk-In POS Retail',
            domain: walkInDomain,
            email: `walkin-${tenantId}@pos.quikboom.local`,
            phone: '0000000000',
            customerType: 'RETAIL',
            source: 'POS',
            isActive: true,
          },
        });
      }
    }

    let contact = await tx.contact.findFirst({
      where: { customerId: customer.id, deletedAt: null },
    });
    if (!contact) {
      contact = await tx.contact.create({
        data: {
          customerId: customer.id,
          firstName: customer.name || 'Customer',
          lastName: 'POS',
          email:
            customer.email || `pos-${customer.id}-${Date.now()}@quikboom.local`,
          phone: walkInPhone || customer.phone || '0000000000',
        },
      });
    }

    return { customer, contact, isWalkIn, walkInName, walkInPhone, leadId };
  }

  private async loadPlanContent(tx: any, items: Array<{ planId: number | null }>) {
    const content = new Map<number, ReturnType<typeof planContentSnapshot>>();
    for (const planId of new Set(items.map((i) => i.planId))) {
      if (!planId) continue;
      const plan = await tx.plan?.findFirst({ where: { id: planId, deletedAt: null } });
      if (plan) content.set(planId, planContentSnapshot(plan));
    }
    return content;
  }

  private isTelecallerRequired(): boolean {
    return String(process.env.POS_TELECALLER_REQUIRED || 'true').toLowerCase() !== 'false';
  }

  async listEligibleTelecallers(user: any) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const isSuper = isUserSuperAdmin(user);

    const employees = await this.prisma.employee.findMany({
      where: {
        status: 'ACTIVE',
        ...(!isSuper && tenantId > 0 ? { customerId: tenantId } : {}),
      },
      include: {
        department: { select: { id: true, name: true } },
        designation: {
          select: {
            id: true,
            name: true,
            code: true,
            commissionEnabled: true,
            commissionType: true,
            commissionRate: true,
          },
        },
        user: {
          select: {
            id: true,
            isActive: true,
            deletedAt: true,
            userRoles: {
              include: {
                role: { select: { id: true, name: true, type: true } },
              },
            },
          },
        },
        commissionConfig: {
          select: {
            id: true,
            status: true,
            commissionType: true,
            commissionValue: true,
            calculationBasis: true,
          },
        },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });

    const roleConfigs = await this.prisma.commissionConfig.findMany({
      where: {
        status: 'ACTIVE',
        employeeId: null,
        roleId: { not: null },
        ...(!isSuper && tenantId > 0 ? { customerId: tenantId } : {}),
      },
      include: {
        role: { select: { id: true, name: true } },
        slabs: { orderBy: [{ displayOrder: 'asc' }, { minAmount: 'asc' }] },
      },
    });

    const eligible = employees
      .filter((emp: any) => {
        if (emp.user && (emp.user.deletedAt || !emp.user.isActive)) {
          return false;
        }
        const userRoles = Array.isArray(emp.user?.userRoles) ? emp.user.userRoles : [];
        const isAdminRole = userRoles.some((ur: any) => {
          const rType = String(ur?.role?.type || '').trim().toUpperCase();
          const rName = String(ur?.role?.name || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
          return (
            rType === 'SUPER_ADMIN' ||
            rType === 'ADMIN' ||
            rType === 'TENANT_ADMIN' ||
            rType === 'CUSTOMER_ADMIN' ||
            rName === 'SUPER_ADMIN' ||
            rName === 'SUPER_ADMINISTRATOR' ||
            rName === 'ADMIN'
          );
        });
        if (isAdminRole) return false;

        const desigCode = String(emp.designation?.code || '').trim().toUpperCase();
        const desigName = String(emp.designation?.name || '').trim().toUpperCase();
        const hasTelecallerDesignation =
          desigCode === 'TELECL' ||
          desigCode === 'TELECALLER' ||
          desigName === 'TELECALLER';

        const hasTelecallerRole = userRoles.some((ur: any) => {
          const rName = String(ur?.role?.name || '').trim().toUpperCase();
          return rName === 'TELECALLER';
        });

        return hasTelecallerDesignation || hasTelecallerRole;
      })
      .map((emp: any) => {
        let commissionSummary: {
          configured: boolean;
          type: string | null;
          rate: number | null;
          label: string;
        } = {
          configured: false,
          type: null,
          rate: null,
          label: 'No active commission rule',
        };

        if (emp.commissionConfig?.status === 'ACTIVE') {
          const type = emp.commissionConfig.commissionType;
          const val = Number(emp.commissionConfig.commissionValue || 0);
          commissionSummary = {
            configured: val > 0,
            type,
            rate: val,
            label:
              type === 'FIXED'
                ? `₹${val.toFixed(0)} flat`
                : `${val}% (${emp.commissionConfig.calculationBasis || 'FULL_PAYMENT_AMOUNT'})`,
          };
        } else if (emp.designation?.commissionEnabled && Number(emp.designation?.commissionRate || 0) > 0) {
          const type = emp.designation.commissionType || 'PERCENTAGE';
          const val = Number(emp.designation.commissionRate || 0);
          commissionSummary = {
            configured: true,
            type,
            rate: val,
            label: type === 'FIXED' ? `₹${val.toFixed(0)} flat` : `${val}% (Designation)`,
          };
        } else {
          const matchedRoleCfg = roleConfigs.find((rc: any) =>
            String(rc.role?.name || '').toLowerCase() === String(emp.designation?.name || '').toLowerCase(),
          );
          if (matchedRoleCfg && Array.isArray(matchedRoleCfg.slabs) && matchedRoleCfg.slabs.length > 0) {
            const rates = matchedRoleCfg.slabs.map((s: any) => Number(s.ratePercent || 0));
            const minR = Math.min(...rates);
            const maxR = Math.max(...rates);
            commissionSummary = {
              configured: true,
              type: 'PERCENTAGE',
              rate: minR,
              label: minR === maxR ? `${minR}% (Role slab)` : `${minR}%–${maxR}% (Slab)`,
            };
          }
        }

        const fullName = [emp.firstName, emp.lastName].filter(Boolean).join(' ').trim() || `Employee #${emp.id}`;
        return {
          id: emp.id,
          employeeCode: emp.employeeCode || `EMP-${emp.id}`,
          firstName: emp.firstName,
          lastName: emp.lastName,
          fullName,
          phone: emp.phone || null,
          profileImage: emp.profileImage || null,
          department: emp.department?.name || null,
          designation: emp.designation?.name || null,
          commission: commissionSummary,
        };
      });

    return {
      telecallerSelectionRequired: this.isTelecallerRequired(),
      telecallers: eligible,
    };
  }

  /**
   * Converts a saved POS proposal into an invoice through createBill.
   * Returns the existing invoice when the proposal already has one.
   */
  async generateInvoiceFromProposal(proposalId: number, user: any) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const proposal: any = await this.prisma.posProposal.findFirst({
      where: { id: proposalId, deletedAt: null, ...(isUserSuperAdmin(user) ? {} : { tenantId }) },
      include: { items: { orderBy: { id: 'asc' } } },
    });
    if (!proposal) {
      throw new NotFoundException(`POS Proposal #${proposalId} not found.`);
    }

    const snaps: any[] = proposal.items.map((i: any) => i.planSnapshot || {});
    const snapshotInvoiceIds = snaps.map((s) => Number(s.invoiceId)).filter((id) => id > 0);
    const findExisting = () =>
      this.prisma.invoice.findFirst({
        where: {
          deletedAt: null,
          OR: [{ posProposalId: proposal.id }, { id: { in: snapshotInvoiceIds } }],
        },
        include: { customer: true, contact: true, items: { include: { product: true } }, payments: true },
      });
    const existing = await findExisting();
    if (existing) {
      return { invoice: existing, alreadyExists: true };
    }

    const deletedInvoices = await this.prisma.invoice.count({
      where: { posProposalId: proposal.id, deletedAt: { not: null } },
    });
    const status = String(proposal.status || '').toUpperCase();
    const eligible =
      ['DRAFT', 'SENT', 'PENDING', 'ACCEPTED'].includes(status) ||
      (status === 'CONVERTED' && deletedInvoices > 0);
    if (!eligible) {
      throw new BadRequestException(`An invoice cannot be generated for a ${status || 'unknown'} proposal.`);
    }
    if (!proposal.linkedCustomerId && !proposal.leadId) {
      throw new BadRequestException('This proposal is not linked to a customer or lead.');
    }
    if (!proposal.items.length) {
      throw new BadRequestException('This proposal has no line items.');
    }

    const sum = (key: string) => round2(snaps.reduce((t, s) => t + Number(s[key] || 0), 0));
    // Proposals made in the proposal workspace carry no tax snapshot and no GST.
    const totalTax = sum('taxAmount');
    const first = snaps[0];

    const items = proposal.items.map((item: any, idx: number) => {
      const snap = snaps[idx];
      const net = round2(item.quantity * item.unitPrice - Number(snap.totalDiscount || 0));
      const taxInclusive =
        snap.taxInclusive ??
        (Number(snap.taxAmount || 0) > 0 && Math.abs(Number(snap.taxableAmount || 0) - net) > 0.01);
      return {
        planId: item.planId || undefined,
        productId: snap.productId || undefined,
        itemCode: snap.code || undefined,
        name: item.planName,
        description: snap.description || undefined,
        cycle: item.planType,
        qty: item.quantity,
        price: item.unitPrice,
        discount: Number(snap.discount || 0),
        discountType: 'FLAT',
        manualOverride: true,
        taxClassification: snap.taxClassification || 'TAXABLE',
        taxPct: Number(snap.taxPct || 0),
        taxInclusive,
      };
    });

    const body = {
      idempotencyKey: `pos-proposal-invoice-${proposal.id}-${deletedInvoices}`,
      customerId: proposal.linkedCustomerId || undefined,
      leadId: proposal.leadId || undefined,
      assignedEmployeeId: proposal.assignedEmployeeId || undefined,
      storeName: first.storeName || undefined,
      branchName: first.branchName || undefined,
      notes: proposal.notes || undefined,
      discountType: String(proposal.discountType).toUpperCase() === 'PERCENTAGE' ? 'PERCENTAGE' : 'FLAT',
      discountValue: Number(proposal.discountValue || 0),
      gstEnabled: totalTax > 0,
      taxType: totalTax <= 0 ? 'EXEMPT' : sum('igstAmount') > 0 ? 'IGST' : 'CGST_SGST',
      ...(first.customerGstin !== undefined ? { customerGstin: first.customerGstin || '' } : {}),
      gstProfileId: first.gstProfileId || undefined,
      placeOfSupply: first.placeOfSupply || undefined,
      placeOfSupplyCode: first.placeOfSupplyCode || undefined,
      extraCharges: sum('extraCharges'),
      roundOff: sum('roundOff'),
      paymentMethod: 'PAY_LATER',
      paidAmount: 0,
      skipProposal: true,
      items,
    };

    try {
      return await this.createBill(body, user, {
        id: proposal.id,
        proposalNumber: proposal.proposalNumber,
        netTotal: Number(proposal.netTotal),
      });
    } catch (error: any) {
      // A concurrent request won the unique idempotency key: return its invoice.
      const created = error?.code === 'P2002' ? await findExisting() : null;
      if (created) return { invoice: created, alreadyExists: true };
      throw error;
    }
  }

  async createBill(body: any, user: any, fromProposal?: { id: number; proposalNumber: string; netTotal: number }) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const isSuper = isUserSuperAdmin(user);
    const rawAssignedEmployeeId = body?.assignedEmployeeId != null && body?.assignedEmployeeId !== ''
      ? Number(body.assignedEmployeeId)
      : null;
    if (this.isTelecallerRequired() && (!rawAssignedEmployeeId || !Number.isInteger(rawAssignedEmployeeId) || rawAssignedEmployeeId <= 0)) {
      throw new BadRequestException('Please select an active telecaller before sending the proposal.');
    }
    let validatedTelecaller: { id: number; employeeCode: string; fullName: string; phone: string | null } | null = null;
    if (rawAssignedEmployeeId && Number.isInteger(rawAssignedEmployeeId) && rawAssignedEmployeeId > 0) {
      const emp = await this.prisma.employee.findFirst({
        where: {
          id: rawAssignedEmployeeId,
          status: 'ACTIVE',
          ...(!isSuper && tenantId > 0 ? { customerId: tenantId } : {}),
        },
        select: { id: true, employeeCode: true, firstName: true, lastName: true, phone: true },
      });
      if (!emp) {
        throw new BadRequestException(`Selected telecaller (Employee #${rawAssignedEmployeeId}) is not active or eligible.`);
      }
      validatedTelecaller = {
        id: emp.id,
        employeeCode: emp.employeeCode || `EMP-${emp.id}`,
        fullName: [emp.firstName, emp.lastName].filter(Boolean).join(' ').trim(),
        phone: emp.phone || null,
      };
    }
    const rawItems = Array.isArray(body?.items) ? body.items : [];
    const validItems = rawItems.filter(
      (i: any) => Number(i?.qty || i?.quantity || 0) > 0 && Number(i?.price ?? i?.unitPrice ?? 0) >= 0 && String(i?.name || i?.itemName || '').trim(),
    );

    if (validItems.length === 0) {
      throw new BadRequestException('At least one valid item is required to complete a POS bill.');
    }

    // A subscription plan can only be sold to an existing customer, one plan per bill.
    const planLines = validItems.filter(
      (i: any) =>
        Number.isInteger(Number(i?.planId)) &&
        Number(i.planId) > 0 &&
        String(i?.cycle || i?.billingCycle || '').toUpperCase() !== 'ADD_ON',
    );
    const isProposalPayLater = String(body?.paymentMethod || '').toUpperCase() === 'PAY_LATER';
    if (planLines.length > 1 && !isProposalPayLater) {
      throw new BadRequestException('A POS bill can include only one subscription plan.');
    }
    if (planLines.length >= 1 && !(Number.isInteger(Number(body?.customerId)) && Number(body.customerId) > 0) && !(Number.isInteger(Number(body?.leadId)) && Number(body.leadId) > 0)) {
      throw new BadRequestException('Select an existing customer to sell a subscription plan.');
    }

    const idempotencyKey = body?.idempotencyKey
      ? String(body.idempotencyKey).trim()
      : null;
    if (idempotencyKey) {
      const existing = await this.prisma.invoice.findUnique({
        where: { idempotencyKey },
        include: {
          customer: true,
          contact: true,
          items: { include: { product: true } },
          payments: true,
        },
      });
      if (existing) {
        return { invoice: existing, deduplicated: true };
      }
    }

    const invoice = await this.prisma.$transaction(async (tx) => {
      const { customer, contact, isWalkIn, walkInName, walkInPhone, leadId } =
        await this.resolvePosCustomerAndContact(tx, tenantId, body);

      let subTotal = 0;
      let lineDiscTotal = 0;
      const rawLineInputs: Array<{
        productId: number | null;
        planId: number | null;
        itemName: string;
        itemCode: string | null;
        mrp: number;
        quantity: number;
        unitPrice: number;
        discount: number;
        discountType: string | null;
        discountValue: number | null;
        discountSource: string | null;
        taxRate: number;
        taxClassification: string;
        taxInclusive: boolean;
        sacHsnCode: string | null;
        billingCycle: string | null;
        description: string | null;
      }> = [];

      const nowTime = new Date();

      for (const raw of validItems) {
        const qty = Math.max(1, Math.round(Number(raw.qty || raw.quantity || 1)));
        let unitPrice = Math.max(0, round2(raw.price ?? raw.unitPrice ?? 0));
        const productId =
          Number.isInteger(Number(raw.productId)) && Number(raw.productId) > 0
            ? Number(raw.productId)
            : null;
        const planId =
          Number.isInteger(Number(raw.planId)) && Number(raw.planId) > 0
            ? Number(raw.planId)
            : null;

        let itemCode = raw.itemCode ? String(raw.itemCode) : null;
        let mrp = raw.mrp != null ? round2(raw.mrp) : unitPrice;
        let dbTaxClassification = String(raw.taxClassification || 'TAXABLE').toUpperCase();
        let dbTaxRate: number | null =
          raw.taxPct !== undefined && raw.taxPct !== null
            ? Math.max(0, round2(raw.taxPct))
            : raw.taxRate !== undefined && raw.taxRate !== null
              ? Math.max(0, round2(raw.taxRate))
              : null;
        let dbTaxInclusive = Boolean(raw.taxInclusive);
        let dbSacHsn = raw.sacHsnCode ? String(raw.sacHsnCode).trim() : null;
        let autoDiscount = 0;
        let autoDiscType: string | null = null;
        let autoDiscVal: number | null = null;
        let autoDiscSource: string | null = null;

        if (productId) {
          const prod: any = await tx.product.findFirst({
            where: { id: productId, deletedAt: null },
          });
          if (!prod) {
            throw new NotFoundException(`Product #${productId} not found.`);
          }
          if (prod.stock < qty) {
            throw new BadRequestException(
              `Insufficient stock for "${prod.name}". Available: ${prod.stock}, requested: ${qty}.`,
            );
          }
          await tx.product.update({
            where: { id: prod.id },
            data: { stock: { decrement: qty } },
          });
          itemCode = itemCode || prod.sku;
          mrp = mrp || prod.unitPrice;
          if (!fromProposal) unitPrice = round2(prod.unitPrice);
          // A proposal conversion keeps the tax terms saved on the proposal.
          if (!fromProposal) {
            dbTaxClassification = String(prod.taxClassification || 'TAXABLE').toUpperCase();
            dbTaxRate = dbTaxClassification === 'TAXABLE' ? Math.max(0, round2(prod.taxRate || 0)) : 0;
            dbTaxInclusive = Boolean(prod.taxInclusive);
          }
          dbSacHsn = dbSacHsn || prod.sacHsnCode || null;

          const activeAuto = fromProposal ? null : this.computeActiveEntityDiscount(prod, qty * unitPrice, nowTime);
          if (activeAuto) {
            autoDiscount = activeAuto.amount;
            autoDiscType = activeAuto.type;
            autoDiscVal = activeAuto.value;
            autoDiscSource = 'PRODUCT_AUTO';
          }
        } else if (planId) {
          const plan: any = await tx.plan.findFirst({
            where: { id: planId, deletedAt: null },
          });
          if (plan) {
            if (!fromProposal) dbTaxClassification = String(plan.taxClassification || 'TAXABLE').toUpperCase();
            if (dbTaxRate === null) {
              dbTaxRate = dbTaxClassification === 'TAXABLE' ? Math.max(0, round2(plan.taxRate || 0)) : 0;
            }
            if (!fromProposal) dbTaxInclusive = Boolean(plan.taxInclusive);
            dbSacHsn = dbSacHsn || plan.sacHsnCode || null;
            const activeAuto = fromProposal ? null : this.computeActiveEntityDiscount(plan, qty * unitPrice, nowTime);
            if (activeAuto) {
              autoDiscount = activeAuto.amount;
              autoDiscType = activeAuto.type;
              autoDiscVal = activeAuto.value;
              autoDiscSource = 'PLAN_AUTO';
            }
          }
        }

        const base = round2(qty * unitPrice);
        const manualItemInput = Math.max(0, Number(raw.discount || 0));
        const requestedItemDiscType = String(
          raw.discountType || body?.discountType || 'FLAT',
        ).toUpperCase();
        const isManualPct = requestedItemDiscType === 'PERCENTAGE';
        if (isManualPct && manualItemInput > 100) {
          throw new BadRequestException('Percentage discount cannot exceed 100%.');
        }
        const manualItemDisc = isManualPct
          ? round2((base * Math.min(100, manualItemInput)) / 100)
          : Math.min(base, round2(manualItemInput));

        const appliedDisc =
          manualItemDisc > 0 && raw.manualOverride
            ? Math.min(base, manualItemDisc)
            : autoDiscount > 0
              ? Math.min(base, autoDiscount)
              : Math.min(base, manualItemDisc);

        const discSource =
          manualItemDisc > 0 && raw.manualOverride
            ? 'MANUAL'
            : autoDiscount > 0
              ? autoDiscSource
              : manualItemDisc > 0
                ? 'MANUAL'
                : 'NONE';

        subTotal = round2(subTotal + base);
        lineDiscTotal = round2(lineDiscTotal + appliedDisc);

        rawLineInputs.push({
          productId,
          planId,
          itemName: String(raw.name || raw.itemName || 'POS Item').trim(),
          itemCode,
          mrp,
          quantity: qty,
          unitPrice,
          discount: appliedDisc,
          discountType:
            discSource === 'NONE'
              ? null
              : discSource === 'MANUAL'
                ? isManualPct
                  ? 'PERCENTAGE'
                  : 'FLAT'
                : autoDiscType || 'FLAT',
          discountValue:
            discSource === 'NONE'
              ? null
              : discSource === 'MANUAL'
                ? manualItemInput
                : autoDiscVal ?? appliedDisc,
          discountSource: discSource,
          taxRate: dbTaxClassification === 'TAXABLE' ? (dbTaxRate ?? 0) : 0,
          taxClassification: dbTaxClassification,
          taxInclusive: dbTaxInclusive,
          sacHsnCode: dbSacHsn,
          billingCycle: raw.cycle || raw.billingCycle || null,
          description: raw.description ? String(raw.description).trim() : null,
        });
      }

      const taxCalc = await this.calculatePosTaxSummary(tx, rawLineInputs, body, customer);
      const itemCreateRows = taxCalc.items.map(
        ({ billDiscountShare: _bds, totalDiscount: _td, taxableAmount: _ta, ...dbItem }) =>
          dbItem,
      );
      const taxTotal = taxCalc.totalTax;
      const totalDiscount = taxCalc.totalDiscount;
      const discountType = taxCalc.discountType;
      const rawDiscountVal = taxCalc.discountValue;
      const extraCharges = taxCalc.extraCharges;
      const roundOff = taxCalc.roundOff;
      const grandTotal = taxCalc.grandTotal;
      subTotal = taxCalc.subTotal;

      // Throwing inside the transaction rolls back stock and customer changes.
      if (fromProposal && Math.abs(grandTotal - fromProposal.netTotal) > 0.01) {
        throw new BadRequestException(
          `Invoice total (INR ${grandTotal}) does not match proposal ${fromProposal.proposalNumber} (INR ${fromProposal.netTotal}). No invoice was created.`,
        );
      }

      // Build payment legs (supports Single, Multiple/Split, Partial, and Pay Later)
      const rawIncoming = Array.isArray(body?.payments) ? body.payments : [];
      for (const p of rawIncoming) {
        if (Number(p?.amount || 0) < 0) {
          throw new BadRequestException('Payment component amount cannot be negative.');
        }
      }
      const incomingPayments = rawIncoming.filter((p: any) => Number(p?.amount || 0) > 0);
      const isSubscriptionOrder = planLines.length > 0;

      let paymentLegs: Array<{
        paymentMethod: string;
        amount: number;
        transactionRef: string | null;
        remarks: string | null;
      }> = [];

      if (isSubscriptionOrder) {
        if (
          incomingPayments.length > 0 ||
          (body?.paidAmount !== undefined &&
            body?.paidAmount !== null &&
            Number(body.paidAmount) > 0)
        ) {
          throw new BadRequestException(
            'Subscription plan payments cannot be collected in POS. Send the plan to the Customer App for payment.',
          );
        }
      } else if (incomingPayments.length > 0) {
        paymentLegs = incomingPayments.map((p: any) => ({
          paymentMethod: String(p.paymentMethod || 'CASH').toUpperCase(),
          amount: round2(p.amount),
          transactionRef: p.transactionRef ? String(p.transactionRef).trim() : null,
          remarks: p.remarks ? String(p.remarks).trim() : null,
        }));
      } else {
        const singleMethod = String(body?.paymentMethod || 'CASH').toUpperCase();
        if (singleMethod !== 'PAY_LATER') {
          if (body?.paidAmount !== undefined && body?.paidAmount !== null && Number(body.paidAmount) < 0) {
            throw new BadRequestException('Paid amount cannot be negative.');
          }
          const singleAmt =
            body?.paidAmount !== undefined && body?.paidAmount !== null
              ? round2(body.paidAmount)
              : grandTotal;
          if (singleAmt > 0) {
            paymentLegs = [
              {
                paymentMethod: singleMethod,
                amount: singleAmt,
                transactionRef: body?.transactionRef
                  ? String(body.transactionRef).trim()
                  : null,
                remarks: body?.notes ? String(body.notes).trim() : null,
              },
            ];
          }
        }
      }

      const rawPaidSum = round2(paymentLegs.reduce((s, p) => s + p.amount, 0));
      if (rawPaidSum > grandTotal + 0.01) {
        throw new BadRequestException(
          `Paid amount (₹${rawPaidSum}) cannot exceed total payable amount (₹${grandTotal}).`,
        );
      }

      const paidAmount = Math.min(grandTotal, rawPaidSum);
      const balanceAmount = Math.max(0, round2(grandTotal - paidAmount));

      let status: InvoiceStatus = InvoiceStatus.PENDING;
      if (balanceAmount <= 0.01 && grandTotal > 0) {
        status = InvoiceStatus.PAID;
      } else if (paidAmount > 0) {
        status = InvoiceStatus.PARTIALLY_PAID;
      }

      const paymentModeLabel =
        paymentLegs.length > 1
          ? 'MULTIPLE'
          : paymentLegs.length === 1
            ? paymentLegs[0].paymentMethod
            : 'PAY_LATER';

      const now = new Date();
      const invoiceNo = `POS-${now.getFullYear()}-${String(Date.now()).slice(-6)}${Math.floor(10 + Math.random() * 89)}`;
      const salespersonId = Number(user?.id) || null;
      const salespersonName =
        String(body?.salespersonName || '').trim() || this.resolveUserName(user);
      const storeName =
        String(body?.storeName || '').trim() || 'QB Suite Store';
      const branchName =
        String(body?.branchName || '').trim() || 'Main Branch';

      const hasBalance = balanceAmount > 0.01;
      const firstPlanMonths =
        planLines.length === 1
          ? billingCycleDurationMonths(planLines[0].cycle || planLines[0].billingCycle || 'MONTHLY')
          : 1;
      const fallbackInstDate = hasBalance
        ? (body?.nextInstallmentDate
            ? new Date(body.nextInstallmentDate)
            : calculateDefaultNextPaymentDate(now, firstPlanMonths))
        : null;

      const createdInvoice = await tx.invoice.create({
        data: {
          customerId: customer.id,
          contactId: contact.id,
          invoiceNo,
          status,
          issueDate: now,
          dueDate: fallbackInstDate || now,
          subTotal,
          taxAmount: taxTotal,
          discount: totalDiscount,
          extraCharges,
          roundOff,
          // bill-level discount as entered (type/value) so every channel can show the same breakdown
          discountType: rawDiscountVal > 0 ? discountType : null,
          discountValue: rawDiscountVal > 0 ? rawDiscountVal : null,
          totalAmount: grandTotal,
          paidAmount,
          balanceAmount,
          paymentMode: paymentModeLabel,
          lastPaymentDate: paidAmount > 0 ? now : null,
          nextInstallmentDate: fallbackInstDate,
          nextInstallmentAmount: hasBalance ? balanceAmount : null,
          billingCycle: planLines.length === 1 ? String(planLines[0].cycle || planLines[0].billingCycle || 'MONTHLY').toUpperCase() : 'ONE_TIME',
          planName: itemCreateRows.map((r) => r.itemName).slice(0, 3).join(', '),
          notes: body?.notes ? String(body.notes) : null,
          source: 'POS',
          storeName,
          branchName,
          salespersonId,
          salespersonName,
          orderStatus: 'COMPLETED',
          leadId,
          idempotencyKey,
          ...(fromProposal
            ? { posProposalId: fromProposal.id, proposalRef: fromProposal.proposalNumber }
            : {}),
          ...(status === InvoiceStatus.PAID
            ? {
                taxInvoiceNo: await allocateNextTaxInvoiceNumber(tx, now),
                taxInvoiceIssuedAt: now,
              }
            : {}),
          isWalkIn,
          walkInName,
          walkInPhone,
          isGstInvoice: taxCalc.gstEnabled && taxCalc.taxType !== 'EXEMPT',
          gstin: taxCalc.customerGstin,
          companyGstin: taxCalc.supplierGstin,
          placeOfSupply: taxCalc.placeOfSupply,
          placeOfSupplyCode: taxCalc.placeOfSupplyCode,
          supplyType: taxCalc.supplyType,
          cgstAmount: taxCalc.cgstAmount,
          sgstAmount: taxCalc.sgstAmount,
          igstAmount: taxCalc.igstAmount,
          exemptAmount: taxCalc.exemptAmount,
          manualDiscountReason: body?.manualDiscountReason ? String(body.manualDiscountReason).trim() : null,
          gstRate: taxCalc.effectiveGstRate,
          gstProfileId: taxCalc.gstProfileId,
          assignedEmployeeId: validatedTelecaller?.id ?? null,
          billingSnapshot: {
            ...(taxCalc.billingSnapshot as any),
            ...(validatedTelecaller ? { telecaller: validatedTelecaller } : {}),
          } as any,
          items: { create: itemCreateRows },
        },
        include: {
          customer: true,
          contact: true,
          items: { include: { product: true } },
        },
      });

      const createdPayments: any[] = [];
      for (let idx = 0; idx < paymentLegs.length; idx += 1) {
        const leg = paymentLegs[idx];
        const receiptNo = await allocateNextPaymentReceiptNumber(tx, now);
        const payRow = await tx.invoicePayment.create({
          data: {
            invoiceId: createdInvoice.id,
            customerId: customer.id,
            amount: leg.amount,
            paymentMode: ['UPI', 'CARD', 'RAZORPAY', 'NET_BANKING'].includes(
              leg.paymentMethod,
            )
              ? 'ONLINE'
              : 'OFFLINE',
            paymentMethod: leg.paymentMethod,
            transactionRef: leg.transactionRef,
            receiptNo,
            status: 'CONFIRMED',
            paymentDate: now,
            remarks: leg.remarks,
            recordedById: salespersonId,
            recordedByName: salespersonName,
            idempotencyKey: idempotencyKey
              ? `${idempotencyKey}-leg-${idx}`
              : null,
          },
        });
        createdPayments.push(payRow);
      }

      // Subscription plan / POS proposal: create canonical CustomerSubscription(s) for ALL plan items & persistent PosProposal.
      let planSync: any = null;
      const planSyncs: any[] = [];
      let planProposal: any = null;
      const shouldCreateProposal =
        !body?.skipProposal &&
        (String(body?.paymentMethod || '').toUpperCase() === 'PAY_LATER' || planLines.length >= 1) &&
        !isWalkIn;
      if (planLines.length >= 1) {
        if (isWalkIn) throw new BadRequestException('Select an existing customer to sell a subscription plan.');
        const keepActiveIds: number[] = [];
        for (let pIdx = 0; pIdx < planLines.length; pIdx++) {
          const planRaw = planLines[pIdx];
          const planRow = itemCreateRows.find((r) => r.planId === Number(planRaw.planId));
          const synced = await syncPosPlanPurchase(tx, {
            invoice: createdInvoice,
            legs: createdPayments,
            item: {
              planId: Number(planRaw.planId),
              cycle: planRaw.cycle || planRaw.billingCycle,
              startDate: planRaw.startDate || null,
              endDate: planRaw.endDate || null,
              autoRenew: body?.autoRenew !== false && planRaw?.autoRenew !== false,
              nextInstallmentDate: body?.nextInstallmentDate || null,
            },
            itemBase: round2((planRow?.unitPrice || 0) * (planRow?.quantity || 1)),
            itemDiscount: planRow?.discount || 0,
            actorId: salespersonId,
            allowAdditional: pIdx > 0,
            keepActiveIds,
          });
          if (synced?.subscription?.id) {
            keepActiveIds.push(synced.subscription.id);
            if (pIdx === 0) createdInvoice.subscriptionId = synced.subscription.id;
          }
          planSyncs.push(synced);
        }
        planSync = planSyncs[0] || null;
      }

      if (shouldCreateProposal && typeof (tx as any).posProposal?.create === 'function') {
        const propNumber = `POS-PROP-${now.getFullYear()}-${String(Date.now()).slice(-6)}${Math.floor(10 + Math.random() * 89)}`;
        const propCustomerName = String(customer.companyName || customer.name || 'Customer').trim();
        const planContent = await this.loadPlanContent(tx, taxCalc.items);
        const proposalItemsData = taxCalc.items.map((item, idx) => {
          const rawInput = rawLineInputs[idx];
          const itemCycle = String(item.billingCycle || 'MONTHLY').toUpperCase();
          const itemType =
            itemCycle === 'ADD_ON'
              ? 'ADD_ON'
              : item.planId
                ? 'PLAN'
                : item.productId
                  ? 'PRODUCT'
                  : 'CUSTOM';
          return {
            planId: item.planId ?? null,
            planName: item.itemName,
            planType: itemCycle,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            lineTotal: item.total,
            planSnapshot: {
              itemOrder: idx + 1,
              itemType,
              productId: item.productId ?? null,
              description: rawInput?.description ?? null,
              billingCycle: itemCycle,
              discount: item.discount,
              billDiscountShare: item.billDiscountShare,
              totalDiscount: item.totalDiscount,
              taxableAmount: item.taxableAmount,
              taxClassification: item.taxClassification,
              taxPct: item.taxRate,
              taxAmount: item.taxAmount,
              cgstAmount: item.cgstAmount,
              sgstAmount: item.sgstAmount,
              igstAmount: item.igstAmount,
              extraCharges: idx === 0 ? extraCharges : 0,
              roundOff: idx === 0 ? roundOff : 0,
              invoiceId: createdInvoice.id,
              invoiceNo: createdInvoice.invoiceNo,
              subscriptionId:
                item.planId && planLines.length === 1
                  ? (planSync?.subscription?.id ?? null)
                  : null,
              ...(item.planId ? planContent.get(item.planId) : {}),
              source: 'POS',
              storeName,
              branchName,
            },
          };
        });

        planProposal = await (tx as any).posProposal.create({
          data: {
            proposalNumber: propNumber,
            tenantId: this.resolveTenantId(user),
            leadId: leadId || customer.leadId || null,
            linkedCustomerId: customer.id,
            customerName: propCustomerName,
            customerPhone: customer.phone || null,
            customerEmail: customer.email || null,
            posDate: now,
            packageStartDate: planSync?.subscription?.startDate || null,
            packageEndDate: planSync?.subscription?.endDate || null,
            subtotal: subTotal,
            discountType,
            discountValue: rawDiscountVal,
            discountAmount: totalDiscount,
            netTotal: grandTotal,
            currency: 'INR',
            notes: body?.notes ? String(body.notes) : null,
            status: 'SENT',
            idempotencyKey: idempotencyKey ? `pos-prop-${idempotencyKey}` : null,
            createdById: salespersonId,
            assignedEmployeeId: validatedTelecaller?.id ?? null,
            items: {
              create: proposalItemsData,
            },
          },
          include: { items: true },
        });

        if (typeof (tx as any).invoice?.update === 'function') {
          await (tx as any).invoice.update({
            where: { id: createdInvoice.id },
            data: { posProposalId: planProposal.id },
          }).catch(() => null);
        }

        if (typeof (tx as any).customerNotification?.create === 'function') {
          await (tx as any).customerNotification.create({
            data: {
              customerId: customer.id,
              type: 'POS_PROPOSAL',
              title: 'New Proposal Received',
              message: `Proposal ${propNumber} (${proposalItemsData.map((i) => i.planName).join(', ')}) for INR ${grandTotal.toFixed(2)} is ready for review.`,
              metadata: {
                posProposalId: planProposal.id,
                proposalNumber: propNumber,
                itemCount: proposalItemsData.length,
                netTotal: grandTotal,
                route: '/plans',
              },
            },
          }).catch(() => null);
        }

        const targetLeadId = Number(leadId || customer.leadId || 0);
        if (targetLeadId > 0 && typeof (tx as any).lead?.findFirst === 'function') {
          const crmLead = await (tx as any).lead.findFirst({
            where: { id: targetLeadId, deletedAt: null },
            select: { id: true, customerId: true, status: true, stageId: true, stage: true },
          });
          if (crmLead) {
            const stages = (await (tx as any).leadStage?.findMany?.({
              where: {
                deletedAt: null,
                OR: [{ customerId: crmLead.customerId }, { customerId: null }],
              },
              orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
            })) || [];
            const norm = (v: unknown) => String(v ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');
            const isPropStage = (st: any) =>
              ['PROPOSAL_SENT', 'PROPOSAL_SEND', 'PROPOSAL'].includes(norm(st?.key)) ||
              ['PROPOSAL_SENT', 'PROPOSAL_SEND', 'PROPOSAL'].includes(norm(st?.name));
            const activePropStages = stages.filter((st: any) => st.isActive && isPropStage(st));
            const targetStage =
              activePropStages.find((st: any) => st.customerId === crmLead.customerId && norm(st.key) === 'PROPOSAL_SENT') ||
              activePropStages.find((st: any) => norm(st.key) === 'PROPOSAL_SENT') ||
              activePropStages[0] ||
              null;
            const currentStage =
              crmLead.stage ||
              stages.find((st: any) => norm(st.key) === norm(crmLead.status)) ||
              null;

            let stageOutcome = 'NO_PROPOSAL_SENT_STAGE';
            if (targetStage) {
              const decision = decideProposalSentTransition(crmLead, currentStage, targetStage);
              stageOutcome = decision;
              if (decision === 'MOVE') {
                await (tx as any).lead.update({
                  where: { id: crmLead.id },
                  data: { status: LeadStatus.PROPOSAL_SENT, stageId: targetStage.id },
                });
                stageOutcome = 'MOVED';
              }
            } else if (!['WON', 'CLOSED_WON', 'LOST', 'CLOSED_LOST', 'PROPOSAL_SENT'].includes(norm(crmLead.status))) {
              await (tx as any).lead.update({
                where: { id: crmLead.id },
                data: { status: LeadStatus.PROPOSAL_SENT },
              });
              stageOutcome = 'MOVED';
            }

            await (tx as any).leadActivityTimeline?.create?.({
              data: {
                leadId: crmLead.id,
                action: 'POS_PROPOSAL_SENT',
                description: `Proposal sent from POS (${propNumber}) for INR ${grandTotal}`,
                metadata: {
                  proposalId: planProposal.id,
                  proposalNumber: propNumber,
                  itemCount: proposalItemsData.length,
                  source: 'POS',
                  netTotal: grandTotal,
                  stageOutcome,
                  createdById: salespersonId,
                },
              },
            });
          }
        }
      }

      if (fromProposal) {
        // Stops the same proposal from also being paid separately in the Customer App.
        await (tx as any).posProposal.update({
          where: { id: fromProposal.id },
          data: { status: 'CONVERTED', linkedCustomerId: customer.id },
        });
      }

      if (
        Number.isInteger(Number(body?.holdBillId)) &&
        Number(body.holdBillId) > 0
      ) {
        await tx.posHoldBill.updateMany({
          where: { id: Number(body.holdBillId) },
          data: {
            status: 'CONVERTED',
            convertedInvoiceId: createdInvoice.id,
          },
        });
      }

      await tx.auditLog.create({
        data: {
          customerId: customer.id,
          userId: salespersonId,
          action: 'POS_BILL_CREATED',
          module: 'POS',
          entityType: 'Invoice',
          entityId: String(createdInvoice.id),
          details: {
            invoiceNo: createdInvoice.invoiceNo,
            totalAmount: grandTotal,
            paidAmount,
            balanceAmount,
            paymentMode: paymentModeLabel,
            isWalkIn,
          },
        },
      });

      return { ...createdInvoice, subscriptionId: planSync?.subscription?.id ?? null, proposalId: planProposal?.id ?? null, payments: createdPayments, _planSync: planSync, _planSyncs: planSyncs, _planProposal: planProposal };
    });

    const { _planSync: planSync, _planSyncs: planSyncs = [], _planProposal: planProposal, ...invoiceOut } = invoice as any;
    const syncList = Array.isArray(planSyncs) && planSyncs.length > 0 ? planSyncs : planSync ? [planSync] : [];
    for (const s of syncList) {
      if (s?.subscription) {
        try {
          await this.subscriptionService?.finalizePosPlanPurchase?.(s.subscription.id, s.activated, s.calendarDue);
        } catch (_) {
          // schedule generation / notification failures must never undo a completed payment
        }
      }
    }
    return { invoice: invoiceOut, subscription: planSync?.subscription ?? null, proposal: planProposal ?? null, deduplicated: false };
  }

  /**
   * Idempotent recovery: ensures an eligible POS order has its canonical subscription(s)
   * activated (per policy) and missing calendar activities generated without duplicates.
   */
  async syncOrderCalendar(orderId: number, user: any) {
    this.assertAdminOrStaff(user);
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: Number(orderId), deletedAt: null },
      include: { items: true, payments: true },
    });
    if (!invoice) throw new NotFoundException(`POS Order #${orderId} not found.`);

    const settled = (invoice.payments || []).filter((p: any) =>
      ['CONFIRMED', 'SUCCESS', 'PAID'].includes(String(p.status || '').toUpperCase()),
    );
    const latestLeg = settled[0] || {
      id: 0,
      amount: invoice.paidAmount || 0,
      status: Number(invoice.paidAmount || 0) > 0 ? 'CONFIRMED' : 'PENDING',
      paymentMethod: invoice.paymentMode || 'CASH',
    };

    const { syncPosInvoicePayment } = require('../subscription/pos-plan-sync.util');
    const sync: any = await syncPosInvoicePayment(this.prisma, invoice.id, latestLeg);
    const subIds: number[] = Array.isArray(sync?.subscriptionIds) && sync.subscriptionIds.length > 0
      ? sync.subscriptionIds
      : sync?.subscriptionId
        ? [sync.subscriptionId]
        : [];
    const results = Array.isArray(sync?.results) && sync.results.length > 0
      ? sync.results
      : subIds.map((sid) => ({ subscriptionId: sid, activated: Boolean(sync?.activated), calendarDue: Boolean(sync?.calendarDue) }));

    for (const r of results) {
      await this.subscriptionService?.finalizePosPlanPurchase?.(
        r.subscriptionId,
        Boolean(r.activated),
        Boolean(r.calendarDue),
      );
    }

    return {
      success: true,
      invoiceId: invoice.id,
      subscriptionIds: subIds,
      activated: Boolean(sync?.activated),
      calendarDue: Boolean(sync?.calendarDue),
    };
  }

  async listOrders(query: any, user: any) {
    const posCtx = this.assertAdminOrStaff(user, 'VIEW');
    const isSuper = isUserSuperAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const enforcedBranch = this.assertBranchScope(posCtx, query?.branchName);

    const where: any = {
      deletedAt: null,
      source: query?.source && query.source !== 'ALL' ? String(query.source) : 'POS',
    };

    if (!isSuper && !isUserAdmin(user) && !posCtx.canAccessAllBranches) {
      // Branch-scoped POS employees see their assigned branch orders for their tenant
      if (tenantId > 1) where.customerId = tenantId;
    } else if (!isSuper && query?.customerId) {
      where.customerId = Number(query.customerId);
    } else if (query?.customerId && Number(query.customerId) > 0) {
      where.customerId = Number(query.customerId);
    } else if (query?.leadId && Number(query.leadId) > 0) {
      where.leadId = Number(query.leadId);
    } else if (!isSuper && tenantId > 1) {
      where.customerId = tenantId;
    }

    if (query?.storeName && query.storeName !== 'ALL') {
      where.storeName = String(query.storeName);
    }
    if (enforcedBranch && enforcedBranch.toUpperCase() !== 'ALL') {
      where.branchName = { equals: enforcedBranch, mode: 'insensitive' };
    } else if (query?.branchName && query.branchName !== 'ALL') {
      where.branchName = String(query.branchName);
    }
    if (query?.assignedEmployeeId && Number(query.assignedEmployeeId) > 0) {
      where.assignedEmployeeId = Number(query.assignedEmployeeId);
    }
    if (query?.salespersonId && Number(query.salespersonId) > 0) {
      where.salespersonId = Number(query.salespersonId);
    } else if (query?.createdById && Number(query.createdById) > 0) {
      where.salespersonId = Number(query.createdById);
    }
    if (query?.orderStatus && query.orderStatus !== 'ALL') {
      where.orderStatus = String(query.orderStatus).toUpperCase();
    }
    if (query?.paymentStatus && query.paymentStatus !== 'ALL') {
      const ps = String(query.paymentStatus).toUpperCase();
      if (Object.values(InvoiceStatus).includes(ps as InvoiceStatus)) {
        where.status = ps as InvoiceStatus;
      }
    }

    const { start, end } = resolveDatePresetRange(
      query?.datePreset,
      query?.fromDate,
      query?.toDate,
    );
    if (start || end) {
      where.issueDate = {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {}),
      };
    }

    if (query?.search && String(query.search).trim()) {
      const q = String(query.search).trim();
      where.OR = [
        { invoiceNo: { contains: q, mode: 'insensitive' } },
        { taxInvoiceNo: { contains: q, mode: 'insensitive' } },
        { walkInName: { contains: q, mode: 'insensitive' } },
        { walkInPhone: { contains: q, mode: 'insensitive' } },
        { salespersonName: { contains: q, mode: 'insensitive' } },
        { customer: { name: { contains: q, mode: 'insensitive' } } },
        { customer: { phone: { contains: q, mode: 'insensitive' } } },
        { customer: { companyName: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query?.limit) || 20));
    const skip = (page - 1) * limit;

    const allowedSort: Record<string, string> = {
      issueDate: 'issueDate',
      totalAmount: 'totalAmount',
      paidAmount: 'paidAmount',
      balanceAmount: 'balanceAmount',
      invoiceNo: 'invoiceNo',
    };
    const sortBy = allowedSort[String(query?.sortBy || '')] || 'issueDate';
    const sortDir =
      String(query?.sortDir || '').toLowerCase() === 'asc' ? 'asc' : 'desc';

    const [items, total, agg] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sortBy]: sortDir },
        include: {
          customer: {
            select: {
              id: true,
              name: true,
              companyName: true,
              phone: true,
              email: true,
              address: true,
              leadId: true,
              originLead: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  companyName: true,
                },
              },
            },
          },
          items: { include: { product: { select: { id: true, name: true, sku: true } } } },
          payments: { orderBy: { paymentDate: 'desc' } },
          salesReturns: true,
        },
      }),
      this.prisma.invoice.count({ where }),
      this.prisma.invoice.aggregate({
        where,
        _sum: {
          totalAmount: true,
          paidAmount: true,
          balanceAmount: true,
        },
      }),
    ]);

    const empIds = Array.from(
      new Set(
        items
          .map((inv: any) => inv.assignedEmployeeId)
          .filter((id: any) => Number.isInteger(Number(id)) && Number(id) > 0),
      ),
    );
    const employees =
      empIds.length > 0
        ? await this.prisma.employee.findMany({
            where: { id: { in: empIds } },
            select: { id: true, employeeCode: true, firstName: true, lastName: true },
          })
        : [];
    const empMap = new Map(employees.map((e: any) => [e.id, e]));

    const enrichedItems = items.map((inv: any) => {
      const emp = inv.assignedEmployeeId ? empMap.get(inv.assignedEmployeeId) : null;
      const amounts = this.computeCanonicalOrderAmounts(inv);
      const payDisplay = this.resolveOrderPaymentDisplay(inv, amounts.remainingAmount);
      return {
        ...inv,
        totalAmount: amounts.totalAmount,
        paidAmount: amounts.paidAmount,
        balanceAmount: amounts.remainingAmount,
        remainingAmount: amounts.remainingAmount,
        taxInvoiceNo: inv.taxInvoiceNo || null,
        posOrderNo: inv.invoiceNo,
        finalInvoiceAvailable:
          amounts.remainingAmount <= 0.01 &&
          String(inv.status || '').toUpperCase() === 'PAID',
        paymentModeDisplay: payDisplay.paymentModeDisplay,
        paymentMethodBreakdown: payDisplay.paymentMethodBreakdown,
        customerDisplayName: this.resolveOrderCustomerDisplayName(inv),
        telecallerName: emp
          ? [emp.firstName, emp.lastName].filter(Boolean).join(' ').trim()
          : null,
        createdByName: inv.salespersonName || null,
      };
    });

    return {
      items: enrichedItems,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      summary: {
        totalSales: round2(agg._sum.totalAmount || 0),
        totalPaid: round2(agg._sum.paidAmount || 0),
        totalDue: round2(agg._sum.balanceAmount || 0),
        count: total,
      },
    };
  }

  private resolveOrderCustomerDisplayName(inv: any): string {
    if (inv?.isWalkIn) {
      return String(inv.walkInName || '').trim() || 'Walk-In Customer';
    }
    const c = inv?.customer;
    const ol = c?.originLead;
    const leadFullName = ol
      ? [ol.firstName, ol.lastName].filter(Boolean).join(' ').trim()
      : '';
    const custName = String(c?.name || '').trim();
    const isGenericLeadName = /^Lead #\d+$/i.test(custName);
    return (
      String(c?.companyName || '').trim() ||
      String(ol?.companyName || '').trim() ||
      (!isGenericLeadName ? custName : '') ||
      leadFullName ||
      custName ||
      'Customer'
    );
  }

  async getOrderById(id: number, user: any) {
    const posCtx = this.assertAdminOrStaff(user, 'VIEW');
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, deletedAt: null },
      include: {
        customer: {
          include: {
            originLead: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                companyName: true,
              },
            },
          },
        },
        contact: true,
        items: { include: { product: true } },
        payments: { orderBy: { paymentDate: 'desc' } },
        salesReturns: { orderBy: { createdAt: 'desc' } },
      },
    });
    if (!invoice) {
      throw new NotFoundException(`POS Order / Invoice #${id} not found.`);
    }
    if (invoice.branchName) {
      this.assertBranchScope(posCtx, invoice.branchName);
    }
    const amounts = this.computeCanonicalOrderAmounts(invoice);
    const payDisplay = this.resolveOrderPaymentDisplay(invoice, amounts.remainingAmount);
    return {
      ...invoice,
      totalAmount: amounts.totalAmount,
      paidAmount: amounts.paidAmount,
      balanceAmount: amounts.remainingAmount,
      remainingAmount: amounts.remainingAmount,
      taxInvoiceNo: (invoice as any).taxInvoiceNo || null,
      posOrderNo: invoice.invoiceNo,
      finalInvoiceAvailable:
        amounts.remainingAmount <= 0.01 &&
        String(invoice.status || '').toUpperCase() === 'PAID',
      paymentModeDisplay: payDisplay.paymentModeDisplay,
      paymentMethodBreakdown: payDisplay.paymentMethodBreakdown,
      customerDisplayName: this.resolveOrderCustomerDisplayName(invoice),
    };
  }

  private formatPaymentMethodLabel(raw?: string | null): string | null {
    const code = String(raw || '').trim().toUpperCase();
    if (!code) return null;
    if (code === 'UPI' || code === 'MANUAL_UPI') return 'UPI';
    if (code === 'CASH') return 'Cash';
    if (
      code === 'BANK_TRANSFER' ||
      code === 'NEFT' ||
      code === 'RTGS' ||
      code === 'IMPS'
    ) {
      return 'Bank Transfer';
    }
    if (code === 'CARD' || code === 'CREDIT_CARD' || code === 'DEBIT_CARD') {
      return 'Card';
    }
    if (code === 'CHEQUE') return 'Cheque';
    if (
      code === 'RAZORPAY' ||
      code === 'NET_BANKING' ||
      code === 'WALLET' ||
      code === 'ONLINE' ||
      code === 'PAYMENT_GATEWAY'
    ) {
      return 'Online';
    }
    if (code === 'NOT_PAID' || code === 'PAY_LATER') return null;
    return code
      .split('_')
      .map((w) => w.charAt(0) + w.slice(1).toLowerCase())
      .join(' ');
  }

  private resolveOrderPaymentDisplay(
    inv: any,
    remainingAmount: number,
  ): {
    paymentModeDisplay: string;
    paymentMethodBreakdown: Array<{
      method: string;
      label: string;
      amount: number;
      paymentMode: string;
      status: string;
      paymentDate: any;
      transactionRef: string | null;
    }>;
  } {
    const payments = Array.isArray(inv?.payments) ? inv.payments : [];
    const settled = payments.filter((p: any) => {
      const status = String(p?.status || '').toUpperCase();
      if (status !== 'CONFIRMED' && status !== 'SUCCESS' && status !== 'PAID') {
        return false;
      }
      const net = Math.max(0, Number(p?.amount || 0) - Number(p?.refundedAmount || 0));
      return net > 0;
    });

    const breakdown = settled.map((p: any) => {
      const net = round2(
        Math.max(0, Number(p?.amount || 0) - Number(p?.refundedAmount || 0)),
      );
      const label =
        this.formatPaymentMethodLabel(p?.paymentMethod) ||
        (String(p?.paymentMode || '').toUpperCase() === 'ONLINE' ? 'Online' : '—');
      return {
        method: String(p?.paymentMethod || ''),
        label,
        amount: net,
        paymentMode: String(p?.paymentMode || 'OFFLINE'),
        status: String(p?.status || 'CONFIRMED'),
        paymentDate: p?.paymentDate || p?.createdAt,
        transactionRef: p?.transactionRef || null,
      };
    });

    const distinctLabels: string[] = Array.from(
      new Set<string>(
        breakdown
          .map((b: any) => String(b.label || ''))
          .filter((l: string) => Boolean(l) && l !== '—'),
      ),
    );

    let paymentModeDisplay = '—';
    if (distinctLabels.length > 1) {
      paymentModeDisplay = 'Multiple';
    } else if (distinctLabels.length === 1) {
      paymentModeDisplay = distinctLabels[0];
    } else if (settled.length > 0) {
      // Settled payment exists but method wasn't recorded on historical row
      paymentModeDisplay = '—';
    } else {
      const rawInvMode = String(inv?.paymentMode || '').toUpperCase();
      if (rawInvMode === 'PAY_LATER' || remainingAmount > 0) {
        paymentModeDisplay = 'Pay Later';
      } else {
        paymentModeDisplay = '—';
      }
    }

    return {
      paymentModeDisplay,
      paymentMethodBreakdown: breakdown,
    };
  }

  private computeCanonicalOrderAmounts(inv: any): {
    totalAmount: number;
    paidAmount: number;
    remainingAmount: number;
  } {
    const totalAmount = round2(Number(inv?.totalAmount || 0));
    const payments = Array.isArray(inv?.payments) ? inv.payments : [];

    let paidAmount = 0;
    if (payments.length > 0) {
      const successfulPaid = payments.reduce((sum: number, p: any) => {
        const status = String(p?.status || '').toUpperCase();
        if (status !== 'CONFIRMED' && status !== 'SUCCESS' && status !== 'PAID') {
          return sum;
        }
        const net = Math.max(0, Number(p?.amount || 0) - Number(p?.refundedAmount || 0));
        return sum + net;
      }, 0);
      paidAmount = round2(successfulPaid);
    } else {
      paidAmount = round2(Number(inv?.paidAmount || 0));
    }

    const remainingAmount = Math.max(0, round2(totalAmount - paidAmount));
    return {
      totalAmount,
      paidAmount,
      remainingAmount,
    };
  }

  async generateProposalOnly(body: any, user: any) {
    const posCtx = this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const isSuper = isUserSuperAdmin(user);
    const rawItems = Array.isArray(body?.items) ? body.items : [];
    const validItems = rawItems.filter(
      (i: any) =>
        Number(i?.qty || i?.quantity || 0) > 0 &&
        Number(i?.price ?? i?.unitPrice ?? 0) >= 0 &&
        String(i?.name || i?.itemName || '').trim(),
    );
    if (validItems.length === 0) {
      throw new BadRequestException('At least one valid item is required to generate a proposal.');
    }
    if (
      !(Number.isInteger(Number(body?.customerId)) && Number(body.customerId) > 0) &&
      !(Number.isInteger(Number(body?.leadId)) && Number(body.leadId) > 0)
    ) {
      throw new BadRequestException('Please select a customer or CRM lead before generating a proposal.');
    }

    const rawAssignedEmployeeId =
      body?.assignedEmployeeId != null && body?.assignedEmployeeId !== ''
        ? Number(body.assignedEmployeeId)
        : null;
    if (this.isTelecallerRequired() && (!rawAssignedEmployeeId || !Number.isInteger(rawAssignedEmployeeId) || rawAssignedEmployeeId <= 0)) {
      throw new BadRequestException('Please select an active telecaller before generating the proposal.');
    }
    let validatedTelecaller: { id: number; employeeCode: string; fullName: string; phone: string | null } | null = null;
    if (rawAssignedEmployeeId && Number.isInteger(rawAssignedEmployeeId) && rawAssignedEmployeeId > 0) {
      const emp = await this.prisma.employee.findFirst({
        where: {
          id: rawAssignedEmployeeId,
          status: 'ACTIVE',
          ...(!isSuper && tenantId > 0 ? { customerId: tenantId } : {}),
        },
        select: { id: true, employeeCode: true, firstName: true, lastName: true, phone: true },
      });
      if (!emp) {
        throw new BadRequestException(`Selected telecaller (Employee #${rawAssignedEmployeeId}) is not active or eligible.`);
      }
      validatedTelecaller = {
        id: emp.id,
        employeeCode: emp.employeeCode || `EMP-${emp.id}`,
        fullName: [emp.firstName, emp.lastName].filter(Boolean).join(' ').trim(),
        phone: emp.phone || null,
      };
    }

    const idempotencyKey = body?.idempotencyKey ? `pos-prop-only-${String(body.idempotencyKey).trim()}` : null;
    if (idempotencyKey && typeof (this.prisma as any).posProposal?.findUnique === 'function') {
      const existing = await (this.prisma as any).posProposal.findUnique({
        where: { idempotencyKey },
        include: { items: true, assignedEmployee: true },
      });
      if (existing) {
        return { proposal: existing, deduplicated: true };
      }
    }

    const proposal = await this.prisma.$transaction(async (tx) => {
      const { customer, isWalkIn, leadId } = await this.resolvePosCustomerAndContact(tx, tenantId, body);
      if (isWalkIn) {
        throw new BadRequestException('Select an existing customer or lead to generate a proposal.');
      }
      const rawLineInputs = validItems.map((raw: any) => {
        const qty = Math.max(1, Number(raw.qty || raw.quantity || 1));
        const unitPrice = round2(Number(raw.price ?? raw.unitPrice ?? 0));
        const productId = Number.isInteger(Number(raw.productId)) && Number(raw.productId) > 0 ? Number(raw.productId) : null;
        const planId = Number.isInteger(Number(raw.planId)) && Number(raw.planId) > 0 ? Number(raw.planId) : null;
        const base = round2(qty * unitPrice);
        const manualInput = Math.max(0, Number(raw.discount || 0));
        const discType = String(raw.discountType || body?.discountType || 'FLAT').toUpperCase();
        const discAmt = discType === 'PERCENTAGE'
          ? round2((base * Math.min(100, manualInput)) / 100)
          : Math.min(base, round2(manualInput));
        const taxClass = String(raw.taxClassification || 'TAXABLE').toUpperCase();
        const taxPct = taxClass === 'TAXABLE' ? Math.max(0, round2(raw.taxPct ?? raw.taxRate ?? 0)) : 0;
        return {
          productId,
          planId,
          itemName: String(raw.name || raw.itemName || 'Item').trim(),
          itemCode: raw.itemCode ? String(raw.itemCode) : null,
          mrp: round2(Number(raw.mrp || unitPrice)),
          quantity: qty,
          unitPrice,
          discount: discAmt,
          discountType: discAmt > 0 ? discType : 'FLAT',
          discountValue: discAmt > 0 ? manualInput : null,
          discountSource: discAmt > 0 ? 'MANUAL' : 'NONE',
          taxRate: taxPct,
          taxClassification: taxClass,
          taxInclusive: Boolean(raw.taxInclusive),
          sacHsnCode: raw.sacHsnCode ? String(raw.sacHsnCode) : null,
          billingCycle: raw.cycle || raw.billingCycle || null,
          description: raw.description ? String(raw.description).trim() : null,
        };
      });

      const taxCalc = await this.calculatePosTaxSummary(tx, rawLineInputs, body, customer);

      const now = new Date();
      const propNumber = `POS-PROP-${now.getFullYear()}-${String(Date.now()).slice(-6)}${Math.floor(10 + Math.random() * 89)}`;
      const propCustomerName = String(customer.companyName || customer.name || 'Customer').trim();
      const salespersonId = user?.id ? Number(user.id) : null;
      const storeName = String(body?.storeName || 'QB Suite Store').trim();
      const enforcedBranch = this.assertBranchScope(posCtx, body?.branchName);
      const branchName =
        enforcedBranch ||
        (!posCtx.canAccessAllBranches && posCtx.assignedBranch
          ? posCtx.assignedBranch
          : String(body?.branchName || 'Main Branch').trim());

      const planContent = await this.loadPlanContent(tx, taxCalc.items);

      const proposalItemsData = taxCalc.items.map((item, idx) => {
        const rawInput = validItems[idx];
        const itemCycle = String(item.billingCycle || 'MONTHLY').toUpperCase();
        const itemType =
          itemCycle === 'ADD_ON'
            ? 'ADD_ON'
            : item.planId
              ? 'PLAN'
              : item.productId
                ? 'PRODUCT'
                : 'CUSTOM';
        return {
          planId: item.planId ?? null,
          planName: item.itemName,
          planType: itemCycle,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          lineTotal: item.total,
          planSnapshot: {
            itemOrder: idx + 1,
            itemType,
            productId: item.productId ?? null,
            description: rawInput?.description ?? null,
            billingCycle: itemCycle,
            discount: item.discount,
            billDiscountShare: item.billDiscountShare,
            totalDiscount: item.totalDiscount,
            taxableAmount: item.taxableAmount,
            taxClassification: item.taxClassification,
            taxPct: item.taxRate,
            taxAmount: item.taxAmount,
            cgstAmount: item.cgstAmount,
            sgstAmount: item.sgstAmount,
            igstAmount: item.igstAmount,
            extraCharges: idx === 0 ? taxCalc.extraCharges : 0,
            roundOff: idx === 0 ? taxCalc.roundOff : 0,
            ...(item.planId ? planContent.get(item.planId) : {}),
            telecaller: validatedTelecaller,
            customerGstin: taxCalc.customerGstin,
            gstProfileId: taxCalc.gstProfileId,
            placeOfSupply: taxCalc.placeOfSupply,
            placeOfSupplyCode: taxCalc.placeOfSupplyCode,
            taxInclusive: Boolean(rawLineInputs[idx]?.taxInclusive),
            source: 'POS',
            storeName,
            branchName,
          },
        };
      });

      const created = await (tx as any).posProposal.create({
        data: {
          proposalNumber: propNumber,
          tenantId,
          leadId: leadId || customer.leadId || null,
          linkedCustomerId: customer.id,
          customerName: propCustomerName,
          customerPhone: customer.phone || null,
          customerEmail: customer.email || null,
          posDate: now,
          subtotal: taxCalc.subTotal,
          discountType: taxCalc.discountType,
          discountValue: taxCalc.discountValue,
          discountAmount: taxCalc.totalDiscount,
          netTotal: taxCalc.grandTotal,
          currency: 'INR',
          notes: body?.notes ? String(body.notes) : null,
          status: 'SENT',
          idempotencyKey,
          createdById: salespersonId,
          assignedEmployeeId: validatedTelecaller?.id ?? null,
          items: { create: proposalItemsData },
        },
        include: { items: true, assignedEmployee: true },
      });

      if (typeof (tx as any).customerNotification?.create === 'function') {
        await (tx as any).customerNotification.create({
          data: {
            customerId: customer.id,
            type: 'POS_PROPOSAL',
            title: 'New Proposal Received',
            message: `Proposal ${propNumber} (${proposalItemsData.map((i) => i.planName).join(', ')}) for INR ${taxCalc.grandTotal.toFixed(2)} is ready for review.`,
            metadata: {
              posProposalId: created.id,
              proposalNumber: propNumber,
              itemCount: proposalItemsData.length,
              netTotal: taxCalc.grandTotal,
              route: '/plans',
            },
          },
        }).catch(() => null);
      }

      return created;
    });

    return { proposal, deduplicated: false };
  }

  async createHoldBill(body: any, user: any) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const items = Array.isArray(body?.items) ? body.items : [];
    if (items.length === 0) {
      throw new BadRequestException('Cannot hold an empty bill.');
    }

    const holdNo = `HOLD-${new Date().getFullYear()}-${String(Date.now()).slice(-6)}`;
    const record = await this.prisma.posHoldBill.create({
      data: {
        tenantId,
        holdNo,
        customerId: body?.customerId ? Number(body.customerId) : null,
        leadId: body?.leadId ? Number(body.leadId) : null,
        customerSnapshot: body?.customerSnapshot || null,
        storeName: body?.storeName || 'QB Suite Store',
        branchName: body?.branchName || 'Main Branch',
        salespersonId: Number(user?.id) || null,
        salespersonName: this.resolveUserName(user),
        items,
        discountType: String(body?.discountType || 'PERCENTAGE'),
        discountValue: Number(body?.discountValue || 0),
        extraCharges: Number(body?.extraCharges || 0),
        estimatedTotal: round2(body?.estimatedTotal || 0),
        status: 'HELD',
        notes: body?.notes ? String(body.notes) : null,
      },
    });

    return record;
  }

  async listHoldBills(query: any, user: any) {
    this.assertAdminOrStaff(user);
    const isSuper = isUserSuperAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const status = query?.status && query.status !== 'ALL' ? String(query.status) : 'HELD';

    const items = await this.prisma.posHoldBill.findMany({
      where: {
        ...(isSuper ? {} : { tenantId }),
        ...(status !== 'ALL' ? { status } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    return items;
  }

  async getHoldBillById(id: number, user: any) {
    this.assertAdminOrStaff(user);
    const bill = await this.prisma.posHoldBill.findUnique({ where: { id } });
    if (!bill) {
      throw new NotFoundException(`Held bill #${id} not found.`);
    }
    return bill;
  }

  async resumeHoldBill(id: number, user: any) {
    this.assertAdminOrStaff(user);
    const bill = await this.getHoldBillById(id, user);
    if (bill.status === 'CONVERTED') {
      throw new BadRequestException('This held bill has already been billed.');
    }
    if (bill.status === 'CANCELLED') {
      throw new BadRequestException('Cancelled held bills cannot be resumed.');
    }
    return this.prisma.posHoldBill.update({
      where: { id },
      data: { status: 'RESUMED' },
    });
  }

  async cancelHoldBill(id: number, user: any) {
    this.assertAdminOrStaff(user);
    await this.getHoldBillById(id, user);
    return this.prisma.posHoldBill.update({
      where: { id },
      data: { status: 'CANCELLED' },
    });
  }

  async listPayments(query: any, user: any) {
    this.assertAdminOrStaff(user);
    const isSuper = isUserSuperAdmin(user);
    const tenantId = this.resolveTenantId(user);

    const where: any = {
      invoice: {
        deletedAt: null,
        ...(query?.source && query.source !== 'ALL'
          ? { source: String(query.source) }
          : { source: 'POS' }),
      },
    };

    if (!isSuper && tenantId > 1) {
      where.customerId = tenantId;
    }
    if (query?.paymentMethod && query.paymentMethod !== 'ALL') {
      where.paymentMethod = String(query.paymentMethod).toUpperCase();
    }
    if (query?.status && query.status !== 'ALL') {
      where.status = String(query.status).toUpperCase();
    }

    const { start, end } = resolveDatePresetRange(
      query?.datePreset,
      query?.fromDate,
      query?.toDate,
    );
    if (start || end) {
      where.paymentDate = {
        ...(start ? { gte: start } : {}),
        ...(end ? { lte: end } : {}),
      };
    }

    if (query?.search && String(query.search).trim()) {
      const q = String(query.search).trim();
      where.OR = [
        { receiptNo: { contains: q, mode: 'insensitive' } },
        { transactionRef: { contains: q, mode: 'insensitive' } },
        { invoice: { invoiceNo: { contains: q, mode: 'insensitive' } } },
        { invoice: { walkInName: { contains: q, mode: 'insensitive' } } },
        { invoice: { customer: { name: { contains: q, mode: 'insensitive' } } } },
      ];
    }

    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query?.limit) || 20));
    const skip = (page - 1) * limit;

    const [items, total, agg] = await Promise.all([
      this.prisma.invoicePayment.findMany({
        where,
        skip,
        take: limit,
        orderBy: { paymentDate: 'desc' },
        include: {
          invoice: {
            select: {
              id: true,
              invoiceNo: true,
              totalAmount: true,
              paidAmount: true,
              balanceAmount: true,
              status: true,
              storeName: true,
              isWalkIn: true,
              walkInName: true,
              walkInPhone: true,
              customer: {
                select: { id: true, name: true, companyName: true, phone: true },
              },
            },
          },
        },
      }),
      this.prisma.invoicePayment.count({ where }),
      this.prisma.invoicePayment.aggregate({
        where,
        _sum: { amount: true, refundedAmount: true },
      }),
    ]);

    const enrichedItems = items.map((inv: any) => ({
      ...inv,
      customerDisplayName: this.resolveOrderCustomerDisplayName(inv),
    }));

    return {
      items: enrichedItems,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      summary: {
        totalCollected: round2(agg._sum.amount || 0),
        totalRefunded: round2(agg._sum.refundedAmount || 0),
        count: total,
      },
    };
  }

  async createReturn(body: any, user: any) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const invoiceId = Number(body?.invoiceId);
    if (!Number.isInteger(invoiceId) || invoiceId <= 0) {
      throw new BadRequestException('Valid invoiceId is required for a sales return.');
    }

    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, deletedAt: null },
      include: { items: true, salesReturns: true },
    });
    if (!invoice) {
      throw new NotFoundException(`Invoice #${invoiceId} not found.`);
    }

    const alreadyReturned = round2(
      (invoice.salesReturns || [])
        .filter((r) => r.refundStatus !== 'CANCELLED')
        .reduce((s, r) => s + Number(r.returnAmount || 0), 0),
    );
    const maxReturnable = Math.max(0, round2(invoice.totalAmount - alreadyReturned));
    const returnAmount = round2(body?.returnAmount);

    if (!returnAmount || returnAmount <= 0) {
      throw new BadRequestException('Return amount must be greater than zero.');
    }
    if (returnAmount > maxReturnable + 0.01) {
      throw new BadRequestException(
        `Return amount (₹${returnAmount}) exceeds returnable invoice balance (₹${maxReturnable}).`,
      );
    }

    const returnItems = Array.isArray(body?.items) ? body.items : [];
    const refundMethod = String(body?.refundMethod || 'CASH').toUpperCase();
    const reason = body?.reason ? String(body.reason).trim() : null;
    const returnNo = `RET-${new Date().getFullYear()}-${String(Date.now()).slice(-6)}`;

    return this.prisma.$transaction(async (tx) => {
      for (const ri of returnItems) {
        const prodId = Number(ri?.productId);
        const qty = Math.max(0, Math.round(Number(ri?.quantity || ri?.qty || 0)));
        if (Number.isInteger(prodId) && prodId > 0 && qty > 0) {
          await tx.product.updateMany({
            where: { id: prodId },
            data: { stock: { increment: qty } },
          });
        }
      }

      const created = await tx.posSalesReturn.create({
        data: {
          tenantId,
          returnNo,
          invoiceId: invoice.id,
          customerId: invoice.customerId,
          items: returnItems,
          returnAmount,
          refundMethod,
          refundStatus: 'REFUNDED',
          reason,
          processedById: Number(user?.id) || null,
          processedByName: this.resolveUserName(user),
        },
        include: {
          invoice: {
            select: { id: true, invoiceNo: true, totalAmount: true, customerId: true },
          },
        },
      });

      const newReturnedTotal = round2(alreadyReturned + returnAmount);
      const nextOrderStatus =
        newReturnedTotal >= invoice.totalAmount - 0.01
          ? 'RETURNED'
          : 'PARTIALLY_RETURNED';

      await tx.invoice.update({
        where: { id: invoice.id },
        data: { orderStatus: nextOrderStatus },
      });
      if (nextOrderStatus === 'RETURNED') {
        await syncPosInvoiceRefund(tx, invoice.id, (invoice as any).subscriptionId);
      }

      await tx.auditLog.create({
        data: {
          customerId: invoice.customerId,
          userId: Number(user?.id) || null,
          action: 'POS_SALES_RETURN',
          module: 'POS',
          entityType: 'PosSalesReturn',
          entityId: String(created.id),
          details: { returnNo, invoiceNo: invoice.invoiceNo, returnAmount, refundMethod },
        },
      });

      return created;
    });
  }

  async listReturns(query: any, user: any) {
    this.assertAdminOrStaff(user);
    const isSuper = isUserSuperAdmin(user);
    const tenantId = this.resolveTenantId(user);

    const where: any = {
      ...(isSuper ? {} : { tenantId }),
      invoice: { deletedAt: null },
    };

    if (query?.search && String(query.search).trim()) {
      const q = String(query.search).trim();
      where.OR = [
        { returnNo: { contains: q, mode: 'insensitive' } },
        { reason: { contains: q, mode: 'insensitive' } },
        { invoice: { invoiceNo: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const items = await this.prisma.posSalesReturn.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        invoice: {
          select: {
            id: true,
            invoiceNo: true,
            totalAmount: true,
            storeName: true,
            isWalkIn: true,
            walkInName: true,
            customer: { select: { id: true, name: true, phone: true } },
          },
        },
      },
    });

    return items;
  }

  async deleteOrder(id: number, user: any) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException(
        'Admin or Super Admin permissions required to delete POS orders.',
      );
    }
    const existing = await this.prisma.invoice.findFirst({
      where: { id, deletedAt: null },
    });
    if (!existing) {
      throw new NotFoundException(`POS Order #${id} not found.`);
    }
    const result = await softDeletePurchasesGlobal(this.prisma, [id], user, {
      module: 'POS',
      reason: 'POS order deleted by admin',
    });
    return {
      deleted: result.deletedCount > 0,
      id,
      deletedSubscriptionIds: result.deletedSubscriptionIds,
      deletedWorkCount: result.deletedWorkCount,
    };
  }

  async bulkDeleteOrders(ids: number[], user: any) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException(
        'Admin or Super Admin permissions required to delete POS orders.',
      );
    }
    const validIds = (Array.isArray(ids) ? ids : [])
      .map((x) => Number(x))
      .filter((x) => Number.isInteger(x) && x > 0);
    if (validIds.length === 0) {
      throw new BadRequestException('At least one valid order ID is required.');
    }
    const result = await softDeletePurchasesGlobal(this.prisma, validIds, user, {
      module: 'POS',
      reason: 'POS orders bulk deleted by admin',
    });
    return {
      deletedCount: result.deletedCount,
      ids: result.deletedIds,
      deletedSubscriptionIds: result.deletedSubscriptionIds,
      deletedWorkCount: result.deletedWorkCount,
    };
  }

  async deleteReturn(id: number, user: any) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException(
        'Admin or Super Admin permissions required to delete sales returns.',
      );
    }
    const existing = await this.prisma.posSalesReturn.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException(`Sales Return #${id} not found.`);
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.posSalesReturn.delete({ where: { id } });
      const remaining = await tx.posSalesReturn.findMany({
        where: { invoiceId: existing.invoiceId, refundStatus: { not: 'CANCELLED' } },
      });
      const inv = await tx.invoice.findUnique({ where: { id: existing.invoiceId } });
      if (inv) {
        const remainingSum = round2(
          remaining.reduce((s, r) => s + Number(r.returnAmount || 0), 0),
        );
        const nextStatus =
          remainingSum <= 0.01
            ? 'COMPLETED'
            : remainingSum >= inv.totalAmount - 0.01
              ? 'RETURNED'
              : 'PARTIALLY_RETURNED';
        await tx.invoice.update({
          where: { id: inv.id },
          data: { orderStatus: nextStatus },
        });
      }
      await tx.auditLog.create({
        data: {
          customerId: existing.customerId,
          userId: Number(user?.id) || null,
          action: 'POS_SALES_RETURN_DELETED',
          module: 'POS',
          entityType: 'PosSalesReturn',
          entityId: String(id),
          details: { returnNo: existing.returnNo, invoiceId: existing.invoiceId },
        },
      });
    });
    return { deleted: true, id };
  }

  async bulkDeleteReturns(ids: number[], user: any) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException(
        'Admin or Super Admin permissions required to delete sales returns.',
      );
    }
    const validIds = (Array.isArray(ids) ? ids : [])
      .map((x) => Number(x))
      .filter((x) => Number.isInteger(x) && x > 0);
    if (validIds.length === 0) {
      throw new BadRequestException('At least one valid return ID is required.');
    }
    let deletedCount = 0;
    for (const id of validIds) {
      try {
        await this.deleteReturn(id, user);
        deletedCount += 1;
      } catch {
        // Skip missing IDs
      }
    }
    return { deletedCount, ids: validIds };
  }

  async getReports(query: any, user: any) {
    this.assertAdminOrStaff(user);
    const isSuper = isUserSuperAdmin(user);
    const tenantId = this.resolveTenantId(user);

    const { start, end } = resolveDatePresetRange(
      query?.datePreset || 'THIS_MONTH',
      query?.fromDate,
      query?.toDate,
    );

    const baseWhere: any = {
      deletedAt: null,
      source: 'POS',
      status: { not: InvoiceStatus.CANCELLED },
      ...(!isSuper && tenantId > 1 ? { customerId: tenantId } : {}),
    };

    const todayRange = resolveDatePresetRange('TODAY');
    const monthRange = resolveDatePresetRange('THIS_MONTH');

    const [periodInvoices, todayAgg, monthAgg, returnsAgg, payments] =
      await Promise.all([
        this.prisma.invoice.findMany({
          where: {
            ...baseWhere,
            ...(start || end
              ? {
                  issueDate: {
                    ...(start ? { gte: start } : {}),
                    ...(end ? { lte: end } : {}),
                  },
                }
              : {}),
          },
          include: { items: true },
        }),
        this.prisma.invoice.aggregate({
          where: {
            ...baseWhere,
            issueDate: { gte: todayRange.start, lte: todayRange.end },
          },
          _sum: { totalAmount: true },
          _count: { id: true },
        }),
        this.prisma.invoice.aggregate({
          where: {
            ...baseWhere,
            issueDate: { gte: monthRange.start, lte: monthRange.end },
          },
          _sum: { totalAmount: true },
          _count: { id: true },
        }),
        this.prisma.posSalesReturn.aggregate({
          where: {
            ...(isSuper ? {} : { tenantId }),
            refundStatus: { not: 'CANCELLED' },
            invoice: { deletedAt: null },
            ...(start || end
              ? {
                  createdAt: {
                    ...(start ? { gte: start } : {}),
                    ...(end ? { lte: end } : {}),
                  },
                }
              : {}),
          },
          _sum: { returnAmount: true },
          _count: { id: true },
        }),
        this.prisma.invoicePayment.findMany({
          where: {
            status: 'CONFIRMED',
            invoice: {
              ...baseWhere,
              ...(start || end
                ? {
                    issueDate: {
                      ...(start ? { gte: start } : {}),
                      ...(end ? { lte: end } : {}),
                    },
                  }
                : {}),
            },
          },
          select: { paymentMethod: true, amount: true },
        }),
      ]);

    const totalInvoices = periodInvoices.length;
    const totalSales = round2(
      periodInvoices.reduce((s, inv) => s + Number(inv.totalAmount || 0), 0),
    );
    const paidSales = round2(
      periodInvoices.reduce((s, inv) => s + Number(inv.paidAmount || 0), 0),
    );
    const pendingCollections = round2(
      periodInvoices.reduce((s, inv) => s + Number(inv.balanceAmount || 0), 0),
    );
    const averageBillValue =
      totalInvoices > 0 ? round2(totalSales / totalInvoices) : 0;

    const productMap = new Map<string, { name: string; qty: number; revenue: number }>();
    const storeMap = new Map<string, { storeName: string; invoices: number; sales: number }>();
    const staffMap = new Map<string, { salespersonName: string; invoices: number; sales: number }>();
    const methodMap = new Map<string, { method: string; count: number; amount: number }>();

    for (const inv of periodInvoices) {
      const sKey = inv.storeName || 'QB Suite Store';
      const sEntry = storeMap.get(sKey) || { storeName: sKey, invoices: 0, sales: 0 };
      sEntry.invoices += 1;
      sEntry.sales = round2(sEntry.sales + Number(inv.totalAmount || 0));
      storeMap.set(sKey, sEntry);

      const spKey = inv.salespersonName || 'Admin Cashier';
      const spEntry = staffMap.get(spKey) || { salespersonName: spKey, invoices: 0, sales: 0 };
      spEntry.invoices += 1;
      spEntry.sales = round2(spEntry.sales + Number(inv.totalAmount || 0));
      staffMap.set(spKey, spEntry);

      for (const it of inv.items || []) {
        const pName = it.itemName || 'POS Item';
        const pEntry = productMap.get(pName) || { name: pName, qty: 0, revenue: 0 };
        pEntry.qty += Number(it.quantity || 0);
        pEntry.revenue = round2(pEntry.revenue + Number(it.total || 0));
        productMap.set(pName, pEntry);
      }
    }

    for (const pay of payments) {
      const mKey = pay.paymentMethod || 'CASH';
      const mEntry = methodMap.get(mKey) || { method: mKey, count: 0, amount: 0 };
      mEntry.count += 1;
      mEntry.amount = round2(mEntry.amount + Number(pay.amount || 0));
      methodMap.set(mKey, mEntry);
    }

    return {
      kpis: {
        todaySales: round2(todayAgg._sum.totalAmount || 0),
        todayInvoices: todayAgg._count.id || 0,
        monthlySales: round2(monthAgg._sum.totalAmount || 0),
        monthlyInvoices: monthAgg._count.id || 0,
        totalInvoices,
        totalSales,
        paidSales,
        pendingCollections,
        averageBillValue,
        returnsCount: returnsAgg._count.id || 0,
        returnsAmount: round2(returnsAgg._sum.returnAmount || 0),
      },
      topProducts: Array.from(productMap.values())
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 10),
      storeWiseSales: Array.from(storeMap.values()).sort((a, b) => b.sales - a.sales),
      salespersonWiseSales: Array.from(staffMap.values()).sort(
        (a, b) => b.sales - a.sales,
      ),
      paymentMethodBreakdown: Array.from(methodMap.values()).sort(
        (a, b) => b.amount - a.amount,
      ),
    };
  }

  /**
   * Safely reconciles existing POS subscription invoices that are missing
   * nextBillingDate / nextBillingAmount / nextInstallmentDate using their
   * linked CustomerSubscription or plan billing cycle (never invents dates for
   * one-time, cancelled, or expired purchases).
   */
  async reconcilePosSubscriptionInvoices(user: any) {
    this.assertAdminOrStaff(user);
    const invoices = await this.prisma.invoice.findMany({
      where: {
        deletedAt: null,
        source: 'POS',
        status: { not: InvoiceStatus.CANCELLED },
      },
      include: {
        subscription: { include: { plan: true, installments: true } },
        items: true,
      },
    });

    let updatedCount = 0;
    for (const inv of invoices) {
      const sub = inv.subscription;
      const planItem = (inv.items || []).find((it: any) => Number(it.planId) > 0);
      const rawCycle = String(inv.billingCycle || sub?.billingCycle || planItem?.billingCycle || '').toUpperCase();
      if (!sub && !planItem) continue;
      if (rawCycle === 'ONE_TIME') continue;

      const subStatus = String(sub?.status || '').toUpperCase();
      if (sub && (subStatus === 'CANCELED' || subStatus === 'EXPIRED')) continue;

      const cycle = normalizeBillingCycle(rawCycle || 'MONTHLY');
      const months = billingCycleDurationMonths(cycle);
      const baseStart = sub?.startDate ? new Date(sub.startDate) : new Date(inv.issueDate);
      const nextDate = sub?.endDate ? new Date(sub.endDate) : calculatePlanExpiry(baseStart, months);
      const balance = Math.max(0, round2(inv.balanceAmount ?? Number(inv.totalAmount || 0) - Number(inv.paidAmount || 0)));
      const hasBalance = inv.status !== InvoiceStatus.PAID && balance > 0.01;

      const patch: any = {};
      if (!inv.billingCycle) patch.billingCycle = String(cycle);
      if (!inv.nextBillingDate && (!sub || sub.autoRenew !== false)) {
        patch.nextBillingDate = nextDate;
        patch.nextBillingAmount = round2(inv.totalAmount);
      }
      if (hasBalance && !inv.nextInstallmentDate) {
        patch.nextInstallmentDate = nextDate;
        patch.nextInstallmentAmount = balance;
      }

      if (Object.keys(patch).length > 0) {
        await this.prisma.invoice.update({ where: { id: inv.id }, data: patch });
        updatedCount += 1;
      }
    }

    return { scanned: invoices.length, updatedCount };
  }

  // ── Last Bill Information, Print PDF & Resend WhatsApp ──────────────────

  private async resolveLatestIssuedBill(
    targetId: number,
    kind: string | undefined,
    user: any,
  ) {
    this.assertAdminOrStaff(user);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      throw new BadRequestException('Valid customer ID is required.');
    }

    const normalizedKind = String(kind || 'CUSTOMER').toUpperCase();
    let resolvedCustomer: any = null;
    let resolvedLead: any = null;

    if (normalizedKind === 'LEAD') {
      resolvedLead = await this.prisma.lead.findFirst({
        where: { id: targetId, deletedAt: null },
        include: { convertedCustomer: true },
      });
      if (!resolvedLead) {
        throw new NotFoundException(`Lead #${targetId} not found.`);
      }
      resolvedCustomer =
        resolvedLead.convertedCustomer &&
        !resolvedLead.convertedCustomer.deletedAt &&
        !resolvedLead.convertedCustomer.isDeleted
          ? resolvedLead.convertedCustomer
          : await this.prisma.customer.findFirst({
              where: { leadId: resolvedLead.id, deletedAt: null, isDeleted: false },
            });
    } else {
      resolvedCustomer = await this.prisma.customer.findFirst({
        where: { id: targetId, deletedAt: null, isDeleted: false },
      });
      if (!resolvedCustomer) {
        throw new NotFoundException(`Customer #${targetId} not found.`);
      }
      resolvedLead = resolvedCustomer.leadId
        ? await this.prisma.lead.findFirst({
            where: { id: resolvedCustomer.leadId, deletedAt: null },
          })
        : await this.prisma.lead.findFirst({
            where: { convertedCustomer: { id: resolvedCustomer.id }, deletedAt: null },
          });
    }

    const orFilters: any[] = [];
    if (resolvedCustomer?.id) {
      orFilters.push({ customerId: resolvedCustomer.id });
    }
    if (resolvedLead?.id) {
      orFilters.push({ leadId: resolvedLead.id });
    }

    const invoice =
      orFilters.length > 0
        ? await this.prisma.invoice.findFirst({
            where: {
              deletedAt: null,
              status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.CANCELLED] },
              OR: orFilters,
            },
            include: {
              customer: true,
              contact: true,
              items: true,
              communicationLogs: {
                where: { channel: 'WHATSAPP' },
                orderBy: { sentAt: 'desc' },
                take: 1,
              },
            },
            orderBy: [{ issueDate: 'desc' }, { id: 'desc' }],
          })
        : null;

    return { resolvedCustomer, resolvedLead, invoice };
  }

  async getCustomerLastBill(customerId: number, kind: string | undefined, user: any) {
    const { resolvedCustomer, resolvedLead, invoice } =
      await this.resolveLatestIssuedBill(customerId, kind, user);

    if (!invoice) {
      return { success: true, data: null };
    }

    const lastWaLog = invoice.communicationLogs?.[0] || null;
    const customerName =
      invoice.customer?.companyName ||
      invoice.customer?.name ||
      resolvedCustomer?.companyName ||
      resolvedCustomer?.name ||
      resolvedLead?.company ||
      resolvedLead?.name ||
      'Customer';

    const customerPhone =
      invoice.customer?.phone ||
      invoice.contact?.phone ||
      resolvedCustomer?.phone ||
      resolvedLead?.phone ||
      null;

    return {
      success: true,
      data: {
        invoiceId: invoice.id,
        invoiceNo: invoice.invoiceNo,
        issueDate: invoice.issueDate,
        totalAmount: round2(invoice.totalAmount),
        paidAmount: round2(invoice.paidAmount),
        balanceAmount: round2(invoice.balanceAmount),
        status: invoice.status,
        isGstInvoice: Boolean((invoice as any).isGstInvoice),
        customerId: invoice.customerId ?? resolvedCustomer?.id ?? null,
        customerName,
        customerPhone,
        pdfUrl: `/pos/customers/${customerId}/last-bill/pdf${kind ? `?kind=${encodeURIComponent(kind)}` : ''}`,
        whatsappDeliveryStatus: lastWaLog?.status || null,
        whatsappSentAt: lastWaLog?.sentAt || null,
        whatsappMessageId: lastWaLog?.providerMessageId || null,
      },
    };
  }

  async getLatestPosBill(user: any) {
    this.assertAdminOrStaff(user);
    const isSuper = isUserSuperAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const where: any = {
      deletedAt: null,
      source: 'POS',
      status: { not: InvoiceStatus.CANCELLED },
    };
    if (!isSuper && !isUserAdmin(user)) {
      where.salespersonId = Number(user?.id) || undefined;
    } else if (!isSuper && tenantId > 1) {
      where.customerId = tenantId;
    }

    const invoice = await this.prisma.invoice.findFirst({
      where,
      orderBy: [{ issueDate: 'desc' }, { id: 'desc' }],
      include: {
        customer: { select: { id: true, name: true, companyName: true, phone: true } },
        contact: { select: { firstName: true, lastName: true, phone: true } },
      },
    });
    if (!invoice) {
      return { success: true, data: null };
    }

    const customerName =
      invoice.customer?.companyName ||
      invoice.customer?.name ||
      (invoice.contact
        ? `${invoice.contact.firstName || ''} ${invoice.contact.lastName || ''}`.trim()
        : '') ||
      (invoice as any).walkInName ||
      'Customer';
    const customerPhone =
      invoice.customer?.phone ||
      invoice.contact?.phone ||
      (invoice as any).walkInPhone ||
      null;

    return {
      success: true,
      data: {
        invoiceId: invoice.id,
        invoiceNo: invoice.invoiceNo,
        issueDate: invoice.issueDate,
        totalAmount: round2(invoice.totalAmount),
        paidAmount: round2(invoice.paidAmount),
        balanceAmount: round2(invoice.balanceAmount),
        status: invoice.status,
        isGstInvoice: Boolean((invoice as any).isGstInvoice),
        customerId: invoice.customerId ?? null,
        customerName,
        customerPhone,
        pdfUrl: invoice.customerId
          ? `/pos/customers/${invoice.customerId}/last-bill/pdf?kind=CUSTOMER`
          : null,
        whatsappDeliveryStatus: null,
        whatsappSentAt: null,
        whatsappMessageId: null,
      },
    };
  }

  async downloadCustomerLastBillPdf(
    customerId: number,
    kind: string | undefined,
    invoiceIdParam: number | undefined,
    user: any,
    res: Response,
  ) {
    const { resolvedCustomer, invoice } = await this.resolveLatestIssuedBill(
      customerId,
      kind,
      user,
    );
    if (!invoice) {
      throw new NotFoundException('No previous bill available for this customer.');
    }
    if (invoiceIdParam && invoice.id !== invoiceIdParam) {
      throw new BadRequestException('Selected invoice does not match the customer last bill.');
    }

    if (this.auditLogService) {
      await this.auditLogService
        .create({
          userId: user?.id || user?.userId || null,
          userName: this.resolveUserName(user),
          userRole: user?.role || null,
          source: 'ADMIN_PANEL',
          action: 'PRINT',
          module: 'POS',
          description: `Printed last bill ${invoice.invoiceNo} from POS`,
          entityType: 'Invoice',
          entityId: String(invoice.id),
          customerId: invoice.customerId ?? resolvedCustomer?.id ?? null,
          status: 'SUCCESS',
        })
        .catch(() => {});
    }

    if ((invoice as any).isGstInvoice && this.gstInvoiceService) {
      try {
        return await this.gstInvoiceService.downloadGstInvoicePdf(
          String(invoice.id),
          { user, isCustomerScope: false },
          res,
        );
      } catch (err: any) {
        // Fall back to standard invoice PDF if formal GST company settings are incomplete.
        if (!(err instanceof BadRequestException) || res.headersSent) {
          throw err;
        }
      }
    }

    if (!this.invoiceService) {
      throw new InternalServerErrorException('Invoice PDF service is unavailable.');
    }

    try {
      const enrichedInvoice = await this.invoiceService
        .findOne(invoice.customerId ?? customerId, invoice.id, user)
        .catch(() => invoice);
      const pdfBuffer = await this.invoiceService.generateInvoicePdfBuffer(
        enrichedInvoice,
        enrichedInvoice.invoiceNo || invoice.invoiceNo,
      );
      if (!pdfBuffer || pdfBuffer.length === 0 || pdfBuffer.toString('utf8', 0, 5) !== '%PDF-') {
        throw new Error('Generated PDF document is invalid or empty.');
      }
      const safeInvoiceNo = String(invoice.invoiceNo || `INV-${invoice.id}`).replace(/[^a-zA-Z0-9_-]/g, '_');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Length', pdfBuffer.length);
      res.setHeader('Content-Disposition', `attachment; filename="${safeInvoiceNo}.pdf"`);
      return res.end(pdfBuffer);
    } catch (err: any) {
      if (err?.status && err.status < 500 && err.status !== 400) {
        throw err;
      }
      throw new InternalServerErrorException(
        err?.message || 'Unable to generate invoice PDF.',
      );
    }
  }

  async resendCustomerLastBillWhatsapp(
    customerId: number,
    body: { invoiceId?: number; kind?: string },
    user: any,
  ) {
    const { resolvedCustomer, resolvedLead, invoice } =
      await this.resolveLatestIssuedBill(customerId, body?.kind, user);

    if (!invoice) {
      throw new NotFoundException('No previous bill available for this customer.');
    }
    if (body?.invoiceId && Number(body.invoiceId) !== invoice.id) {
      throw new BadRequestException('Requested invoice does not match customer latest bill.');
    }

    const phone = String(
      invoice.customer?.phone ||
        invoice.customer?.alternatePhone ||
        invoice.contact?.phone ||
        resolvedCustomer?.phone ||
        resolvedLead?.phone ||
        '',
    ).trim();

    if (!phone) {
      throw new BadRequestException(
        'Customer does not have a registered WhatsApp / mobile number.',
      );
    }

    if (!this.whatsappService) {
      throw new BadRequestException('WhatsApp service is not available.');
    }

    if (!this.invoiceService) {
      throw new BadRequestException('Invoice PDF service is not available.');
    }

    const pdfBuffer = await this.invoiceService.generateInvoicePdfBuffer(
      invoice,
      invoice.invoiceNo,
    );
    const filename = `${invoice.invoiceNo.replace(/[^a-zA-Z0-9_-]/g, '-')}.pdf`;
    const caption = `Hello ${invoice.customer?.companyName || invoice.customer?.name || 'Customer'}, please find attached your invoice ${invoice.invoiceNo} for ₹${round2(invoice.totalAmount).toFixed(2)}.`;

    const waRes = await this.whatsappService.sendDocumentMessage({
      to: phone,
      pdfBuffer,
      filename,
      caption,
      requireDocument: true,
    });

    const deliveryStatus = waRes?.success ? 'SENT' : 'FAILED';
    const friendlyReasonMap: Record<string, string> = {
      INTEGRATION_DISABLED:
        'WhatsApp integration is disabled. Enable it in Settings → Integrations.',
      CREDENTIALS_MISSING:
        'WhatsApp API credentials are missing. Configure them in Settings → Integrations.',
      NO_PHONE: 'Customer does not have a valid WhatsApp mobile number.',
    };
    const rawErr = waRes?.error || waRes?.reason || '';
    const errorMsg = waRes?.success
      ? null
      : friendlyReasonMap[String(waRes?.reason || '').toUpperCase()] ||
        rawErr ||
        'WhatsApp provider rejected the delivery.';

    await this.prisma.invoiceCommunicationLog.create({
      data: {
        invoiceId: invoice.id,
        customerId: invoice.customerId || resolvedCustomer?.id || customerId,
        channel: 'WHATSAPP',
        messageType: 'INVOICE_PDF',
        recipient: phone,
        status: deliveryStatus,
        providerMessageId: waRes?.messageId || null,
        errorMessage: errorMsg,
        sentById: user?.id ? Number(user.id) : null,
      },
    });

    if (this.auditLogService) {
      await this.auditLogService
        .create({
          userId: user?.id || user?.userId || null,
          userName: this.resolveUserName(user),
          userRole: user?.role || null,
          source: 'ADMIN_PANEL',
          action: 'RESEND_WHATSAPP',
          module: 'POS',
          description: `Resent invoice ${invoice.invoiceNo} via WhatsApp to ${phone}`,
          entityType: 'Invoice',
          entityId: String(invoice.id),
          customerId: invoice.customerId ?? resolvedCustomer?.id ?? null,
          status: waRes?.success ? 'SUCCESS' : 'FAILED',
          errorMessage: errorMsg,
          details: {
            invoiceNo: invoice.invoiceNo,
            recipient: phone,
            providerMessageId: waRes?.messageId || null,
          },
        })
        .catch(() => {});
    }

    if (!waRes?.success) {
      return {
        success: false,
        data: {
          invoiceId: invoice.id,
          invoiceNo: invoice.invoiceNo,
          recipient: phone,
          status: 'FAILED',
          reason: waRes?.reason || null,
          message: errorMsg || 'Failed to resend invoice via WhatsApp.',
        },
      };
    }

    return {
      success: true,
      data: {
        invoiceId: invoice.id,
        invoiceNo: invoice.invoiceNo,
        recipient: phone,
        status: 'SENT',
        providerMessageId: waRes.messageId || null,
      },
    };
  }

  // ── POS GST Configuration, Customer GST Profiles & Tax Preview ──────────

  async getTaxConfig(user: any) {
    this.assertAdminOrStaff(user);
    const [setting, products] = await Promise.all([
      this.prisma.generalSetting.findUnique({ where: { singletonKey: 'DEFAULT' } }),
      this.prisma.product.findMany({
        where: { deletedAt: null, isActive: true },
        select: { taxRate: true },
        distinct: ['taxRate'],
      }),
    ]);

    const configuredRates = Array.from(
      new Set([
        0,
        5,
        12,
        18,
        28,
        ...products.map((p) => round2(p.taxRate)).filter((r) => r >= 0),
      ]),
    ).sort((a, b) => a - b);

    return {
      success: true,
      data: {
        isCompanyGstConfigured:
          String((setting as any)?.gstRegistrationStatus || 'REGISTERED').toUpperCase() ===
          'UNREGISTERED'
            ? Boolean(setting?.companyLegalName?.trim() && setting?.companyAddress?.trim())
            : Boolean(
                setting?.companyLegalName?.trim() &&
                  setting?.companyGstin?.trim() &&
                  setting?.companyStateCode?.trim(),
              ),
        supplier: {
          companyLegalName: setting?.companyLegalName || 'QB Suite Store',
          companyTradeName: (setting as any)?.companyTradeName || null,
          gstRegistrationStatus: String((setting as any)?.gstRegistrationStatus || 'REGISTERED').toUpperCase(),
          companyGstin:
            String((setting as any)?.gstRegistrationStatus || 'REGISTERED').toUpperCase() ===
            'UNREGISTERED'
              ? null
              : setting?.companyGstin || null,
          companyPan: (setting as any)?.companyPan || null,
          companyState: setting?.companyState || null,
          companyStateCode: setting?.companyStateCode || null,
          companyAddress: setting?.companyAddress || null,
          companyPincode: (setting as any)?.companyPincode || null,
          gstRegistrationType: (setting as any)?.gstRegistrationType || 'REGULAR',
          defaultSacCode: setting?.defaultSacCode || null,
          defaultGstRate: (setting as any)?.defaultGstRate ?? 18,
        },
        supportedTaxTypes: [
          { value: 'CGST_SGST', label: 'CGST + SGST (Intra-State)' },
          { value: 'IGST', label: 'IGST (Inter-State)' },
          { value: 'EXEMPT', label: 'Exempt / Zero-Rated' },
        ],
        gstRates: configuredRates,
        indianStates: Object.entries(INDIAN_STATE_CODES).map(([code, name]) => ({
          code,
          name,
        })),
      },
    };
  }

  async getPosCustomerGstProfiles(customerId: number, kind: string | undefined, user: any) {
    this.assertAdminOrStaff(user);
    const normalizedKind = String(kind || 'CUSTOMER').toUpperCase();
    let resolvedCustomer: any = null;
    let resolvedLead: any = null;

    if (normalizedKind === 'LEAD') {
      resolvedLead = await this.prisma.lead.findFirst({
        where: { id: customerId, deletedAt: null },
      });
      if (!resolvedLead) throw new NotFoundException(`Lead #${customerId} not found.`);
      resolvedCustomer = await this.prisma.customer.findFirst({
        where: { leadId: resolvedLead.id, deletedAt: null, isDeleted: false },
      });
    } else {
      resolvedCustomer = await this.prisma.customer.findFirst({
        where: { id: customerId, deletedAt: null, isDeleted: false },
      });
      if (!resolvedCustomer) throw new NotFoundException(`Customer #${customerId} not found.`);
    }

    const profiles = resolvedCustomer
      ? await this.prisma.customerGstProfile.findMany({
          where: { customerId: resolvedCustomer.id, deletedAt: null },
          orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
        })
      : [];

    return {
      success: true,
      data: {
        customerId: resolvedCustomer?.id ?? null,
        profiles,
        fallbackBilling: {
          legalName:
            resolvedCustomer?.companyName ||
            resolvedCustomer?.name ||
            resolvedLead?.company ||
            resolvedLead?.name ||
            'Walk-In Customer',
          gstin: resolvedCustomer?.gstin || null,
          billingAddress:
            resolvedCustomer?.billingAddress ||
            resolvedCustomer?.address ||
            resolvedLead?.address ||
            null,
          state: resolvedCustomer?.state || resolvedLead?.state || null,
          stateCode: resolvedCustomer?.stateCode || null,
          registrationStatus: resolvedCustomer?.gstin ? 'REGISTERED' : 'UNREGISTERED',
        },
      },
    };
  }

  private async calculatePosTaxSummary(
    tx: any,
    rawLines: Array<{
      productId: number | null;
      planId: number | null;
      itemName: string;
      itemCode: string | null;
      mrp: number;
      quantity: number;
      unitPrice: number;
      discount: number;
      discountType?: string | null;
      discountValue?: number | null;
      discountSource?: string | null;
      taxRate: number;
      taxClassification?: string;
      taxInclusive?: boolean;
      sacHsnCode?: string | null;
      billingCycle: string | null;
    }>,
    body: any,
    customer: any,
  ) {
    const setting = await tx.generalSetting.findUnique({
      where: { singletonKey: 'DEFAULT' },
    });

    const gstEnabled = body?.gstEnabled !== false;
    const taxInclusive = Boolean(body?.taxInclusive);
    const gstProfileId =
      Number.isInteger(Number(body?.gstProfileId)) && Number(body.gstProfileId) > 0
        ? Number(body.gstProfileId)
        : null;

    let selectedProfile: any = null;
    if (gstProfileId && customer?.id) {
      selectedProfile = await tx.customerGstProfile.findFirst({
        where: { id: gstProfileId, customerId: customer.id, deletedAt: null },
      });
    } else if (customer?.id && !body?.customerGstin) {
      selectedProfile = await tx.customerGstProfile.findFirst({
        where: { customerId: customer.id, deletedAt: null, isDefault: true },
      });
    }

    let customerGstin: string | null = null;
    const rawGstin =
      body?.customerGstin !== undefined
        ? String(body.customerGstin || '').trim()
        : selectedProfile?.gstin || customer?.gstin || '';
    if (rawGstin) {
      customerGstin = validateAndParseGstin(rawGstin).normalized;
    }

    const isSupplierRegistered =
      String((setting as any)?.gstRegistrationStatus || 'REGISTERED').toUpperCase() !==
      'UNREGISTERED';
    const supplierGstin: string | null =
      isSupplierRegistered && setting?.companyGstin?.trim()
        ? setting.companyGstin.trim().toUpperCase()
        : null;

    const supplierStateCode = setting?.companyStateCode || null;
    const supplierState = setting?.companyState || null;

    const placeOfSupplyCode =
      String(body?.placeOfSupplyCode || '').trim() ||
      selectedProfile?.stateCode ||
      (customerGstin ? customerGstin.slice(0, 2) : null) ||
      customer?.stateCode ||
      supplierStateCode ||
      null;

    const placeOfSupply =
      String(body?.placeOfSupply || '').trim() ||
      selectedProfile?.state ||
      (placeOfSupplyCode ? INDIAN_STATE_CODES[placeOfSupplyCode] : null) ||
      customer?.state ||
      supplierState ||
      'Local';

    const requestedTaxType = String(body?.taxType || '').toUpperCase();
    let taxType: 'CGST_SGST' | 'IGST' | 'EXEMPT';
    if (!gstEnabled || requestedTaxType === 'EXEMPT') {
      taxType = 'EXEMPT';
    } else if (requestedTaxType === 'CGST_SGST' || requestedTaxType === 'IGST') {
      taxType = requestedTaxType;
    } else if (supplierStateCode && placeOfSupplyCode) {
      taxType = supplierStateCode === placeOfSupplyCode ? 'CGST_SGST' : 'IGST';
    } else if (supplierState && placeOfSupply) {
      taxType =
        supplierState.toLowerCase() === placeOfSupply.toLowerCase()
          ? 'CGST_SGST'
          : 'IGST';
    } else {
      taxType = 'CGST_SGST';
    }

    const overrideRate =
      body?.gstRate !== undefined && body?.gstRate !== null && body?.gstRate !== ''
        ? Math.max(0, round2(Number(body.gstRate)))
        : null;

    const toPaise = (v: unknown) => Math.round((Number(v) || 0) * 100);
    const fromPaise = (p: number) => Math.round(p) / 100;

    const discountType: 'PERCENTAGE' | 'FLAT' =
      String(body?.discountType || 'PERCENTAGE').toUpperCase() === 'FLAT'
        ? 'FLAT'
        : 'PERCENTAGE';
    const rawDiscountVal = Math.max(0, Number(body?.discountValue || 0));

    const stage1 = rawLines.map((l) => {
      const basePaise = l.quantity * toPaise(l.unitPrice);
      const lineDiscPaise = Math.min(basePaise, toPaise(l.discount));
      const lineNetBeforeGlobalPaise = Math.max(0, basePaise - lineDiscPaise);
      return { l, basePaise, lineDiscPaise, lineNetBeforeGlobalPaise };
    });

    const grossSubtotalPaise = stage1.reduce((s, x) => s + x.basePaise, 0);
    const lineDiscTotalPaise = stage1.reduce((s, x) => s + x.lineDiscPaise, 0);
    const afterLineDiscPaise = stage1.reduce((s, x) => s + x.lineNetBeforeGlobalPaise, 0);

    const globalDiscPaise =
      discountType === 'PERCENTAGE'
        ? Math.round((afterLineDiscPaise * Math.min(100, rawDiscountVal)) / 100)
        : Math.min(afterLineDiscPaise, toPaise(rawDiscountVal));

    let remainingGlobalDiscPaise = globalDiscPaise;
    let taxableAmountPaise = 0;
    let gstApplicableAmountPaise = 0;
    let exemptAmountPaise = 0;
    let totalCgstPaise = 0;
    let totalSgstPaise = 0;
    let totalIgstPaise = 0;

    const items = stage1.map(({ l, lineDiscPaise, lineNetBeforeGlobalPaise }, idx) => {
      let billDiscSharePaise = 0;
      if (afterLineDiscPaise > 0 && globalDiscPaise > 0) {
        if (idx === stage1.length - 1) {
          billDiscSharePaise = Math.min(lineNetBeforeGlobalPaise, remainingGlobalDiscPaise);
        } else {
          billDiscSharePaise = Math.min(
            lineNetBeforeGlobalPaise,
            Math.round((lineNetBeforeGlobalPaise / afterLineDiscPaise) * globalDiscPaise),
          );
        }
        remainingGlobalDiscPaise = Math.max(0, remainingGlobalDiscPaise - billDiscSharePaise);
      }

      const netLinePaise = Math.max(0, lineNetBeforeGlobalPaise - billDiscSharePaise);

      const itemClass = String(l.taxClassification || 'TAXABLE').toUpperCase();
      const isItemTaxableClass = itemClass === 'TAXABLE';
      const itemInclusive = l.taxInclusive ?? taxInclusive;

      const rate =
        taxType === 'EXEMPT' || !isItemTaxableClass
          ? 0
          : overrideRate !== null
            ? overrideRate
            : Math.max(0, round2(l.taxRate));

      let lineTaxablePaise = netLinePaise;
      let lineTaxPaise = 0;
      if (rate > 0 && isItemTaxableClass) {
        if (itemInclusive) {
          lineTaxablePaise = Math.round(netLinePaise / (1 + rate / 100));
          lineTaxPaise = Math.max(0, netLinePaise - lineTaxablePaise);
        } else {
          lineTaxablePaise = netLinePaise;
          lineTaxPaise = Math.round((lineTaxablePaise * rate) / 100);
        }
        gstApplicableAmountPaise += lineTaxablePaise;
      } else {
        exemptAmountPaise += netLinePaise;
      }

      const cgstPaise = taxType === 'CGST_SGST' && rate > 0 ? Math.round(lineTaxPaise / 2) : 0;
      const sgstPaise = taxType === 'CGST_SGST' && rate > 0 ? lineTaxPaise - cgstPaise : 0;
      const igstPaise = taxType === 'IGST' && rate > 0 ? lineTaxPaise : 0;

      taxableAmountPaise += lineTaxablePaise;
      totalCgstPaise += cgstPaise;
      totalSgstPaise += sgstPaise;
      totalIgstPaise += igstPaise;

      return {
        productId: l.productId,
        planId: l.planId,
        itemName: l.itemName,
        itemCode: l.itemCode,
        mrp: l.mrp,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        discount: fromPaise(lineDiscPaise),
        billDiscountShare: fromPaise(billDiscSharePaise),
        totalDiscount: fromPaise(lineDiscPaise + billDiscSharePaise),
        discountType: l.discountType || null,
        discountValue: l.discountValue ?? null,
        discountSource: l.discountSource || 'NONE',
        taxClassification: isItemTaxableClass && rate > 0 ? 'TAXABLE' : itemClass === 'TAXABLE' ? 'EXEMPT' : itemClass,
        taxRate: rate,
        taxableAmount: fromPaise(lineTaxablePaise),
        taxAmount: fromPaise(lineTaxPaise),
        cgstAmount: fromPaise(cgstPaise),
        sgstAmount: fromPaise(sgstPaise),
        igstAmount: fromPaise(igstPaise),
        sacHsnCode: l.sacHsnCode || setting?.defaultSacCode || null,
        billingCycle: l.billingCycle,
        total: fromPaise(lineTaxablePaise + lineTaxPaise),
      };
    });

    const allocatedGlobalDiscPaise = globalDiscPaise - remainingGlobalDiscPaise;
    const totalDiscountPaise = lineDiscTotalPaise + allocatedGlobalDiscPaise;
    const totalTaxPaise = totalCgstPaise + totalSgstPaise + totalIgstPaise;
    const extraChargesPaise = Math.max(0, toPaise(body?.extraCharges || 0));
    const rawTotalPaise = taxableAmountPaise + totalTaxPaise + extraChargesPaise;

    const autoRoundOff = Boolean(body?.autoRoundOff);
    const manualRoundOffPaise =
      body?.roundOff !== undefined && body?.roundOff !== null ? toPaise(body.roundOff) : 0;
    const grandTotal = autoRoundOff
      ? Math.round(fromPaise(rawTotalPaise))
      : fromPaise(rawTotalPaise + manualRoundOffPaise);
    const roundOff = autoRoundOff
      ? round2(grandTotal - fromPaise(rawTotalPaise))
      : fromPaise(manualRoundOffPaise);

    const grossSubtotal = fromPaise(grossSubtotalPaise);
    const lineDiscTotal = fromPaise(lineDiscTotalPaise);
    const globalDisc = fromPaise(allocatedGlobalDiscPaise);
    const totalDiscount = fromPaise(totalDiscountPaise);
    const taxableAmountTotal = fromPaise(taxableAmountPaise);
    const gstApplicableAmountTotal = fromPaise(gstApplicableAmountPaise);
    const exemptAmountTotal = fromPaise(exemptAmountPaise);
    const totalCgst = fromPaise(totalCgstPaise);
    const totalSgst = fromPaise(totalSgstPaise);
    const totalIgst = fromPaise(totalIgstPaise);
    const totalTax = fromPaise(totalTaxPaise);
    const extraCharges = fromPaise(extraChargesPaise);

    const distinctRates = Array.from(new Set(items.map((i) => i.taxRate)));
    const effectiveGstRate = distinctRates.length === 1 ? distinctRates[0] : overrideRate;

    const supplyType =
      taxType === 'EXEMPT'
        ? 'EXEMPT'
        : taxType === 'IGST'
          ? 'INTER_STATE'
          : 'INTRA_STATE';

    const billingSnapshot = {
      customer: {
        id: customer?.id ?? null,
        name: customer?.name || body?.walkInName || 'Walk-In Customer',
        companyName:
          selectedProfile?.legalName ||
          customer?.companyName ||
          customer?.name ||
          body?.walkInName ||
          'Walk-In Customer',
        gstin: customerGstin,
        billingAddress:
          selectedProfile?.billingAddress ||
          customer?.billingAddress ||
          customer?.address ||
          null,
        state: placeOfSupply,
        stateCode: placeOfSupplyCode,
      },
      supplier: {
        companyLegalName: setting?.companyLegalName || 'QB Suite Store',
        companyTradeName: (setting as any)?.companyTradeName || null,
        gstRegistrationStatus: isSupplierRegistered ? 'REGISTERED' : 'UNREGISTERED',
        companyGstin: supplierGstin,
        companyPan: (setting as any)?.companyPan || null,
        companyAddress: setting?.companyAddress || null,
        companyPincode: (setting as any)?.companyPincode || null,
        gstRegistrationType: (setting as any)?.gstRegistrationType || 'REGULAR',
        companyState: supplierState,
        companyStateCode: supplierStateCode,
      },
      tax: {
        taxType,
        supplyType,
        effectiveGstRate,
        taxInclusive,
        taxableAmount: taxableAmountTotal,
        cgstAmount: totalCgst,
        sgstAmount: totalSgst,
        igstAmount: totalIgst,
        totalTax,
      },
      itemsBreakdown: items.map((i) => ({
        itemName: i.itemName,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
        discount: i.discount,
        billDiscountShare: i.billDiscountShare,
        totalDiscount: i.totalDiscount,
        taxableAmount: i.taxableAmount,
        taxRate: i.taxRate,
        taxAmount: i.taxAmount,
        cgstAmount: i.cgstAmount,
        sgstAmount: i.sgstAmount,
        igstAmount: i.igstAmount,
        total: i.total,
      })),
    };

    return {
      subTotal: grossSubtotal,
      lineDiscount: lineDiscTotal,
      globalDiscount: globalDisc,
      totalDiscount,
      discountType,
      discountValue: rawDiscountVal,
      taxableAmount: taxableAmountTotal,
      gstApplicableAmount: gstApplicableAmountTotal,
      exemptAmount: exemptAmountTotal,
      gstEnabled,
      taxInclusive,
      taxType,
      supplyType,
      effectiveGstRate,
      cgstAmount: totalCgst,
      sgstAmount: totalSgst,
      igstAmount: totalIgst,
      totalTax,
      extraCharges,
      roundOff,
      grandTotal,
      placeOfSupply,
      placeOfSupplyCode,
      customerGstin,
      supplierGstin,
      gstProfileId: selectedProfile?.id ?? null,
      billingSnapshot,
      items,
    };
  }

  async previewTax(body: any, user: any) {
    this.assertAdminOrStaff(user);
    const rawItems = Array.isArray(body?.items) ? body.items : [];
    const validItems = rawItems.filter(
      (i: any) => Number(i?.qty || i?.quantity || 0) > 0 && Number(i?.price ?? i?.unitPrice ?? 0) >= 0,
    );

    let customer: any = null;
    if (Number.isInteger(Number(body?.customerId)) && Number(body.customerId) > 0) {
      customer = await this.prisma.customer.findFirst({
        where: { id: Number(body.customerId), deletedAt: null },
      });
    } else if (Number.isInteger(Number(body?.leadId)) && Number(body.leadId) > 0) {
      customer = await this.prisma.customer.findFirst({
        where: { leadId: Number(body.leadId), deletedAt: null },
      });
    }

    const rawLines = await Promise.all(
      validItems.map(async (raw: any) => {
        const qty = Math.max(1, Math.round(Number(raw.qty || raw.quantity || 1)));
        const unitPrice = Math.max(0, round2(raw.price ?? raw.unitPrice ?? 0));
        const discount = Math.max(0, round2(raw.discount || 0));
        const productId =
          Number.isInteger(Number(raw.productId)) && Number(raw.productId) > 0
            ? Number(raw.productId)
            : null;
        let taxRate =
          raw.taxPct !== undefined && raw.taxPct !== null
            ? Math.max(0, round2(raw.taxPct))
            : raw.taxRate !== undefined && raw.taxRate !== null
              ? Math.max(0, round2(raw.taxRate))
              : 0;
        if (productId && raw.taxPct === undefined && raw.taxRate === undefined) {
          const prod = await this.prisma.product.findFirst({
            where: { id: productId, deletedAt: null },
            select: { taxRate: true },
          });
          if (prod) taxRate = Math.max(0, round2(prod.taxRate || 0));
        }

        return {
          productId,
          planId: raw.planId ? Number(raw.planId) : null,
          itemName: String(raw.name || raw.itemName || 'POS Item'),
          itemCode: raw.itemCode ? String(raw.itemCode) : null,
          mrp: unitPrice,
          quantity: qty,
          unitPrice,
          discount,
          taxRate,
          sacHsnCode: raw.sacHsnCode ? String(raw.sacHsnCode) : null,
          billingCycle: raw.cycle || null,
        };
      }),
    );

    const calc = await this.calculatePosTaxSummary(this.prisma, rawLines, body, customer);
    return {
      success: true,
      data: {
        subtotal: calc.subTotal,
        originalSubtotal: calc.subTotal,
        discount: calc.totalDiscount,
        taxableAmount: calc.taxableAmount,
        gstApplicableAmount: calc.gstApplicableAmount,
        exemptAmount: calc.exemptAmount,
        gstEnabled: calc.gstEnabled,
        taxInclusive: calc.taxInclusive,
        taxType: calc.taxType,
        supplyType: calc.supplyType,
        gstRate: calc.effectiveGstRate,
        cgstAmount: calc.cgstAmount,
        sgstAmount: calc.sgstAmount,
        igstAmount: calc.igstAmount,
        totalTax: calc.totalTax,
        extraCharges: calc.extraCharges,
        roundOff: calc.roundOff,
        grandTotal: calc.grandTotal,
        placeOfSupply: calc.placeOfSupply,
        placeOfSupplyCode: calc.placeOfSupplyCode,
        items: calc.items,
      },
    };
  }

  // ── Automatic Discount & Product Pricing APIs ────────────────────────────

  private computeActiveEntityDiscount(
    entity: any,
    grossAmount: number,
    now: Date = new Date(),
  ): { amount: number; type: string; value: number } | null {
    if (!entity?.discountIsActive || !entity?.discountValue || Number(entity.discountValue) <= 0) {
      return null;
    }
    if (entity.discountStartsAt && new Date(entity.discountStartsAt) > now) {
      return null;
    }
    if (entity.discountEndsAt && new Date(entity.discountEndsAt) < now) {
      return null;
    }

    const type = String(entity.discountType || 'PERCENTAGE').toUpperCase() === 'FLAT' ? 'FLAT' : 'PERCENTAGE';
    const val = round2(entity.discountValue);
    let amount =
      type === 'PERCENTAGE'
        ? round2((grossAmount * Math.min(100, val)) / 100)
        : Math.min(grossAmount, val);

    if (entity.maxDiscountAmount && Number(entity.maxDiscountAmount) > 0) {
      amount = Math.min(amount, round2(entity.maxDiscountAmount));
    }
    amount = Math.max(0, Math.min(grossAmount, amount));
    if (amount <= 0) return null;
    return { amount, type, value: val };
  }

  async getProductPricing(productId: number, kind: string | undefined, user: any) {
    this.assertAdminOrStaff(user);
    const now = new Date();
    if (String(kind || '').toUpperCase() === 'PLAN') {
      const plan: any = await this.prisma.plan.findFirst({
        where: { id: productId, deletedAt: null },
      });
      if (!plan) throw new NotFoundException(`Plan #${productId} not found.`);
      const taxClass = String(plan.taxClassification || 'TAXABLE').toUpperCase();
      const rate = taxClass === 'TAXABLE' ? Math.max(0, round2(plan.taxRate || 0)) : 0;
      const autoDisc = this.computeActiveEntityDiscount(plan, Number(plan.monthlyPrice || 0), now);
      return {
        success: true,
        data: {
          id: plan.id,
          kind: 'PLAN',
          name: plan.name,
          originalPrice: round2(plan.monthlyPrice),
          taxClassification: taxClass,
          gstApplicable: taxClass === 'TAXABLE' && rate > 0,
          taxRate: rate,
          sacHsnCode: plan.sacHsnCode || null,
          taxInclusive: Boolean(plan.taxInclusive),
          automaticDiscount: autoDisc,
        },
      };
    }

    const prod: any = await this.prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
    });
    if (!prod) throw new NotFoundException(`Product #${productId} not found.`);
    const taxClass = String(prod.taxClassification || 'TAXABLE').toUpperCase();
    const rate = taxClass === 'TAXABLE' ? Math.max(0, round2(prod.taxRate || 0)) : 0;
    const autoDisc = this.computeActiveEntityDiscount(prod, Number(prod.unitPrice || 0), now);
    return {
      success: true,
      data: {
        id: prod.id,
        kind: 'PRODUCT',
        name: prod.name,
        sku: prod.sku,
        originalPrice: round2(prod.unitPrice),
        taxClassification: taxClass,
        gstApplicable: taxClass === 'TAXABLE' && rate > 0,
        taxRate: rate,
        sacHsnCode: prod.sacHsnCode || null,
        taxInclusive: Boolean(prod.taxInclusive),
        automaticDiscount: autoDisc,
      },
    };
  }

  async getProductDiscounts(productId: number, kind: string | undefined, user: any) {
    this.assertAdminOrStaff(user);
    const pricing = await this.getProductPricing(productId, kind, user);
    const now = new Date();
    const coupons = await this.prisma.coupon.findMany({
      where: {
        deletedAt: null,
        isActive: true,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ expiresAt: null }, { expiresAt: { gte: now } }] },
        ],
      },
      select: {
        id: true,
        code: true,
        name: true,
        discountType: true,
        discountValue: true,
        discountPct: true,
        minimumAmount: true,
        maximumDiscountAmount: true,
      },
      take: 25,
    });

    return {
      success: true,
      data: {
        automaticDiscount: pricing.data.automaticDiscount,
        eligibleCoupons: coupons,
      },
    };
  }

  async previewDiscounts(body: any, user: any) {
    this.assertAdminOrStaff(user);
    const billing = await this.previewBilling(body, user);
    return {
      success: true,
      data: {
        originalSubtotal: billing.data.originalSubtotal,
        discountAmount: billing.data.discount,
        appliedCoupon: billing.data.appliedCoupon || null,
        items: billing.data.items.map((it: any) => ({
          itemName: it.itemName,
          originalAmount: round2(it.unitPrice * it.quantity),
          discountType: it.discountType,
          discountValue: it.discountValue,
          discountAmount: it.discount,
          discountSource: it.discountSource,
          netAmount: round2(it.unitPrice * it.quantity - it.discount),
        })),
      },
    };
  }

  async previewBilling(body: any, user: any) {
    this.assertAdminOrStaff(user);
    const rawItems = Array.isArray(body?.items) ? body.items : [];
    const validItems = rawItems.filter(
      (i: any) => Number(i?.qty || i?.quantity || 0) > 0 && Number(i?.price ?? i?.unitPrice ?? 0) >= 0,
    );

    let customer: any = null;
    if (Number.isInteger(Number(body?.customerId)) && Number(body.customerId) > 0) {
      customer = await this.prisma.customer.findFirst({
        where: { id: Number(body.customerId), deletedAt: null },
      });
    } else if (Number.isInteger(Number(body?.leadId)) && Number(body.leadId) > 0) {
      customer = await this.prisma.customer.findFirst({
        where: { leadId: Number(body.leadId), deletedAt: null },
      });
    }

    const now = new Date();
    const rawLines = await Promise.all(
      validItems.map(async (raw: any) => {
        const qty = Math.max(1, Math.round(Number(raw.qty || raw.quantity || 1)));
        let unitPrice = Math.max(0, round2(raw.price ?? raw.unitPrice ?? 0));
        const productId =
          Number.isInteger(Number(raw.productId)) && Number(raw.productId) > 0
            ? Number(raw.productId)
            : null;
        const planId =
          Number.isInteger(Number(raw.planId)) && Number(raw.planId) > 0
            ? Number(raw.planId)
            : null;

        let taxClass = String(raw.taxClassification || 'TAXABLE').toUpperCase();
        let taxRate =
          raw.taxPct !== undefined && raw.taxPct !== null
            ? Math.max(0, round2(raw.taxPct))
            : raw.taxRate !== undefined && raw.taxRate !== null
              ? Math.max(0, round2(raw.taxRate))
              : 0;
        let taxInclusive = Boolean(raw.taxInclusive);
        let sacHsnCode = raw.sacHsnCode ? String(raw.sacHsnCode) : null;
        let autoDisc: { amount: number; type: string; value: number } | null = null;
        let autoSource: string | null = null;

        if (productId) {
          const prod: any = await this.prisma.product.findFirst({
            where: { id: productId, deletedAt: null },
          });
          if (prod) {
            unitPrice = round2(prod.unitPrice);
            taxClass = String(prod.taxClassification || 'TAXABLE').toUpperCase();
            taxRate = taxClass === 'TAXABLE' ? Math.max(0, round2(prod.taxRate || 0)) : 0;
            taxInclusive = Boolean(prod.taxInclusive);
            sacHsnCode = sacHsnCode || prod.sacHsnCode || null;
            autoDisc = this.computeActiveEntityDiscount(prod, qty * unitPrice, now);
            if (autoDisc) autoSource = 'PRODUCT_AUTO';
          }
        } else if (planId) {
          const plan: any = await this.prisma.plan.findFirst({
            where: { id: planId, deletedAt: null },
          });
          if (plan) {
            taxClass = String(plan.taxClassification || 'TAXABLE').toUpperCase();
            if (raw.taxPct === undefined && raw.taxRate === undefined) {
              taxRate = taxClass === 'TAXABLE' ? Math.max(0, round2(plan.taxRate || 0)) : 0;
            }
            taxInclusive = Boolean(plan.taxInclusive);
            sacHsnCode = sacHsnCode || plan.sacHsnCode || null;
            autoDisc = this.computeActiveEntityDiscount(plan, qty * unitPrice, now);
            if (autoDisc) autoSource = 'PLAN_AUTO';
          }
        }

        const base = round2(qty * unitPrice);
        const manualInput = Math.max(0, Number(raw.discount || 0));
        const reqDiscType = String(
          raw.discountType || body?.discountType || 'FLAT',
        ).toUpperCase();
        const isManualPct = reqDiscType === 'PERCENTAGE';
        if (isManualPct && manualInput > 100) {
          throw new BadRequestException('Percentage discount cannot exceed 100%.');
        }
        const manualDisc = isManualPct
          ? round2((base * Math.min(100, manualInput)) / 100)
          : Math.min(base, round2(manualInput));
        const appliedDisc =
          manualDisc > 0 && raw.manualOverride
            ? Math.min(base, manualDisc)
            : autoDisc
              ? Math.min(base, autoDisc.amount)
              : Math.min(base, manualDisc);
        const discSource =
          manualDisc > 0 && raw.manualOverride
            ? 'MANUAL'
            : autoDisc
              ? autoSource
              : manualDisc > 0
                ? 'MANUAL'
                : 'NONE';

        return {
          productId,
          planId,
          itemName: String(raw.name || raw.itemName || 'POS Item'),
          itemCode: raw.itemCode ? String(raw.itemCode) : null,
          mrp: unitPrice,
          quantity: qty,
          unitPrice,
          discount: appliedDisc,
          discountType:
            discSource === 'NONE'
              ? null
              : discSource === 'MANUAL'
                ? isManualPct
                  ? 'PERCENTAGE'
                  : 'FLAT'
                : autoDisc?.type || 'FLAT',
          discountValue:
            discSource === 'NONE'
              ? null
              : discSource === 'MANUAL'
                ? manualInput
                : autoDisc?.value ?? appliedDisc,
          discountSource: discSource,
          taxRate: taxClass === 'TAXABLE' ? taxRate : 0,
          taxClassification: taxClass,
          taxInclusive,
          sacHsnCode,
          billingCycle: raw.cycle || null,
        };
      }),
    );

    const calc = await this.calculatePosTaxSummary(this.prisma, rawLines, body, customer);
    return {
      success: true,
      data: {
        subtotal: calc.subTotal,
        originalSubtotal: calc.subTotal,
        discount: calc.totalDiscount,
        taxableAmount: calc.taxableAmount,
        gstApplicableAmount: calc.gstApplicableAmount,
        exemptAmount: calc.exemptAmount,
        gstEnabled: calc.gstEnabled,
        taxInclusive: calc.taxInclusive,
        taxType: calc.taxType,
        supplyType: calc.supplyType,
        gstRate: calc.effectiveGstRate,
        cgstAmount: calc.cgstAmount,
        sgstAmount: calc.sgstAmount,
        igstAmount: calc.igstAmount,
        totalTax: calc.totalTax,
        extraCharges: calc.extraCharges,
        roundOff: calc.roundOff,
        grandTotal: calc.grandTotal,
        placeOfSupply: calc.placeOfSupply,
        placeOfSupplyCode: calc.placeOfSupplyCode,
        appliedCoupon: null,
        items: calc.items,
      },
    };
  }

  private async resolveCanonicalCustomerAndLeadIds(
    entityId: number,
    kind?: string,
  ): Promise<{ customerId: number | null; leadId: number | null }> {
    const k = String(kind || 'CUSTOMER').trim().toUpperCase();
    if (k === 'LEAD') {
      const lead = await this.prisma.lead.findFirst({
        where: { id: entityId, deletedAt: null },
        select: { id: true, convertedCustomer: { select: { id: true } } },
      });
      let linkedCustomerId = lead?.convertedCustomer?.id
        ? Number(lead.convertedCustomer.id)
        : null;
      if (!linkedCustomerId) {
        const custByLead = await this.prisma.customer.findFirst({
          where: { leadId: entityId, deletedAt: null, isDeleted: false },
          select: { id: true },
        });
        linkedCustomerId = custByLead?.id ? Number(custByLead.id) : null;
      }
      return {
        customerId: linkedCustomerId,
        leadId: lead?.id ?? entityId,
      };
    }
    const customer = await this.prisma.customer.findFirst({
      where: { id: entityId, deletedAt: null },
      select: { id: true, leadId: true },
    });
    let resolvedLeadId = customer?.leadId ? Number(customer.leadId) : null;
    if (!resolvedLeadId) {
      const leadByCustomer = await this.prisma.lead.findFirst({
        where: { convertedCustomer: { id: entityId }, deletedAt: null },
        select: { id: true },
      });
      resolvedLeadId = leadByCustomer?.id ? Number(leadByCustomer.id) : null;
    }
    return {
      customerId: customer?.id ?? entityId,
      leadId: resolvedLeadId,
    };
  }

  private computeInvoiceVerifiedPaymentMetrics(inv: any, now = new Date()) {
    const invoiceTotal = Math.max(0, round2(inv?.totalAmount || 0));
    const payments = Array.isArray(inv?.payments) ? inv.payments : [];
    const returns = Array.isArray(inv?.salesReturns) ? inv.salesReturns : [];

    const isFailedStatus = (s: string) => ['FAILED', 'CANCELLED', 'REJECTED', 'VOID'].includes(s);
    const isPendingStatus = (s: string) => ['PENDING', 'INITIATED', 'PROCESSING'].includes(s);
    const isRefundedStatus = (s: string) => ['REFUNDED', 'REVERSED'].includes(s);

    let capturedSum = 0;
    let refundedSum = 0;
    let hasPending = false;
    let hasFailed = false;

    for (const p of payments) {
      const st = String(p?.status || 'SUCCESS').trim().toUpperCase();
      const amt = Math.max(0, Number(p?.amount || 0));
      if (isFailedStatus(st)) {
        hasFailed = true;
        continue;
      }
      if (isPendingStatus(st)) {
        hasPending = true;
        continue;
      }
      if (isRefundedStatus(st)) {
        refundedSum += amt;
        continue;
      }
      capturedSum += amt;
    }

    for (const r of returns) {
      const rAmt = Math.max(0, Number(r?.refundAmount ?? r?.totalRefund ?? r?.amount ?? 0));
      refundedSum += rAmt;
    }

    const netPaid = Math.max(0, round2(capturedSum - refundedSum));
    const outstanding = Math.max(0, round2(invoiceTotal - netPaid));

    const dueDate = inv?.dueDate ? new Date(inv.dueDate) : null;
    const isOverdue = Boolean(dueDate && !Number.isNaN(dueDate.getTime()) && dueDate.getTime() < now.getTime());

    let paymentStatus = 'UNPAID';
    if (refundedSum > 0 && netPaid <= 0 && capturedSum <= refundedSum) {
      paymentStatus = 'REFUNDED';
    } else if (invoiceTotal > 0 && outstanding <= 0.009) {
      paymentStatus = 'PAID';
    } else if (netPaid > 0 && outstanding > 0.009) {
      paymentStatus = 'PARTIALLY_PAID';
    } else if (hasPending) {
      paymentStatus = 'PENDING';
    } else if (hasFailed) {
      paymentStatus = 'FAILED';
    } else if (isOverdue && outstanding > 0) {
      paymentStatus = 'OVERDUE';
    }

    const latestPayment = payments[0] || null;

    return {
      invoiceTotal,
      amountPaid: netPaid,
      refundedAmount: round2(refundedSum),
      outstandingAmount: outstanding,
      paymentStatus,
      paymentMethod: latestPayment?.paymentMethod || inv?.paymentMode || null,
      transactionReference:
        latestPayment?.referenceNo ||
        latestPayment?.receiptNo ||
        latestPayment?.transactionId ||
        null,
      paymentDate: latestPayment?.paymentDate || inv?.lastPaymentDate || null,
    };
  }

  async getCustomerProposals(entityId: number, query: any, user: any) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const isSuper = isUserSuperAdmin(user);
    const { customerId, leadId } = await this.resolveCanonicalCustomerAndLeadIds(
      entityId,
      query?.kind,
    );

    const orPos: any[] = [];
    if (customerId) orPos.push({ linkedCustomerId: customerId });
    if (leadId) orPos.push({ leadId });

    const posWhere: any = { deletedAt: null };
    if (!isSuper && tenantId > 1) posWhere.tenantId = tenantId;
    if (orPos.length > 0) posWhere.OR = orPos;
    else posWhere.id = -1;

    const [posRows, leadRows] = await Promise.all([
      typeof (this.prisma as any).posProposal?.findMany === 'function'
        ? (this.prisma as any).posProposal.findMany({
            where: posWhere,
            include: { items: true },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          })
        : Promise.resolve([]),
      leadId
        ? this.prisma.leadPlanProposal.findMany({
            where: {
              leadId,
              ...( !isSuper && tenantId > 1 ? { customerId: tenantId } : {}),
            },
            include: { lead: { select: { id: true, companyName: true, firstName: true, lastName: true } } },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          })
        : Promise.resolve([]),
    ]);

    const invoiceIds: number[] = Array.from(
      new Set<number>(
        posRows
          .flatMap((p: any) =>
            (Array.isArray(p.items) ? p.items : []).map((it: any) => Number(it?.planSnapshot?.invoiceId || 0)),
          )
          .filter((id: number) => id > 0),
      ),
    );

    const linkedInvoices =
      invoiceIds.length > 0
        ? await this.prisma.invoice.findMany({
            where: { id: { in: invoiceIds }, deletedAt: null },
            include: { payments: { orderBy: { paymentDate: 'desc' } }, salesReturns: true },
          })
        : [];
    const invoiceById = new Map<number, any>(linkedInvoices.map((inv: any) => [inv.id, inv]));

    const mapPosStatus = (raw: string, paidFlag: boolean) => {
      const s = String(raw || 'SENT').toUpperCase();
      if (s === 'PAID' || paidFlag) return 'CONVERTED';
      if (['SENT', 'PENDING', 'DRAFT'].includes(s)) return 'PENDING';
      if (s === 'ACCEPTED') return 'ACCEPTED';
      if (s === 'REJECTED' || s === 'CANCELLED') return 'REJECTED';
      if (s === 'EXPIRED') return 'EXPIRED';
      return s;
    };

    const normalizedPos = posRows.map((p: any) => {
      const rawItems = Array.isArray(p.items) ? p.items : [];
      const items = rawItems.map((it: any, idx: number) => {
        const snap = it?.planSnapshot && typeof it.planSnapshot === 'object' ? it.planSnapshot : {};
        return {
          id: it.id,
          itemOrder: Number(snap.itemOrder || idx + 1),
          planId: it.planId ?? null,
          productId: snap.productId ?? null,
          itemType: snap.itemType || (it.planId ? 'PLAN' : snap.productId ? 'PRODUCT' : 'CUSTOM'),
          planName: it.planName,
          description: snap.description ?? null,
          billingCycle: it.planType || snap.billingCycle || 'MONTHLY',
          quantity: Number(it.quantity || 1),
          unitPrice: Number(it.unitPrice || 0),
          discount: Number(snap.totalDiscount ?? snap.discount ?? 0),
          taxableAmount: Number(snap.taxableAmount ?? it.lineTotal ?? 0),
          taxPct: Number(snap.taxPct ?? 0),
          taxAmount: Number(snap.taxAmount ?? 0),
          lineTotal: Number(it.lineTotal || 0),
        };
      });

      const firstSnap = rawItems[0]?.planSnapshot || {};
      const inv = firstSnap?.invoiceId ? invoiceById.get(Number(firstSnap.invoiceId)) : null;
      const metrics = inv ? this.computeInvoiceVerifiedPaymentMetrics(inv) : null;
      const finalPayable = round2(p.netTotal || 0);
      const rawPaid = String(p.status || '').toUpperCase() === 'PAID';
      const amountPaid = metrics ? metrics.amountPaid : rawPaid ? finalPayable : 0;
      const outstandingAmount = Math.max(0, round2(finalPayable - amountPaid));
      const paymentStatus = metrics
        ? metrics.paymentStatus
        : rawPaid
          ? 'PAID'
          : 'UNPAID';
      const proposalStatus = mapPosStatus(p.status, paymentStatus === 'PAID');

      return {
        id: `pos-${p.id}`,
        posProposalId: p.id,
        source: 'POS',
        proposalNumber: p.proposalNumber,
        proposalDate: p.posDate || p.createdAt,
        items,
        originalAmount: round2(p.subtotal ?? p.netTotal ?? 0),
        discountAmount: round2(p.discountAmount ?? 0),
        taxableAmount: round2(items.reduce((s: number, it: any) => s + it.taxableAmount, 0)),
        taxAmount: round2(items.reduce((s: number, it: any) => s + it.taxAmount, 0)),
        extraCharges: round2(rawItems.reduce((s: number, it: any) => s + Number(it?.planSnapshot?.extraCharges || 0), 0)),
        finalPayable,
        amountPaid,
        outstandingAmount,
        proposalStatus,
        paymentStatus,
        invoiceId: inv?.id ?? (firstSnap?.invoiceId || null),
        invoiceNo: inv?.invoiceNo ?? (firstSnap?.invoiceNo || null),
        notes: p.notes || null,
      };
    });

    const normalizedLead = leadRows.map((r: any) => {
      const orig = round2(r.planPrice || 0);
      const disc = round2(r.discount || 0);
      const finalPayable = Math.max(0, round2(orig - disc));
      const st = String(r.status || 'SENT').toUpperCase();
      const proposalStatus =
        st === 'ACCEPTED' || st === 'WON'
          ? 'ACCEPTED'
          : st === 'REJECTED' || st === 'DECLINED'
            ? 'REJECTED'
            : st === 'EXPIRED'
              ? 'EXPIRED'
              : 'PENDING';
      return {
        id: `lead-${r.id}`,
        leadProposalId: r.id,
        source: 'ADMIN_PANEL',
        proposalNumber: `PROP-${r.leadId}-v${r.version || 1}`,
        proposalDate: r.createdAt,
        items: [
          {
            id: r.id,
            itemOrder: 1,
            planId: r.planId ?? null,
            itemType: r.proposalType === 'CUSTOM' ? 'CUSTOM' : 'PLAN',
            planName: r.planName || 'Proposed Plan',
            description: r.notes || null,
            billingCycle: r.customConfig?.billingCycle || 'MONTHLY',
            quantity: 1,
            unitPrice: orig,
            discount: disc,
            taxableAmount: finalPayable,
            taxPct: 0,
            taxAmount: 0,
            lineTotal: finalPayable,
          },
        ],
        originalAmount: orig,
        discountAmount: disc,
        taxableAmount: finalPayable,
        taxAmount: 0,
        extraCharges: 0,
        finalPayable,
        amountPaid: 0,
        outstandingAmount: finalPayable,
        proposalStatus,
        paymentStatus: 'UNPAID',
        invoiceId: null,
        invoiceNo: null,
        notes: r.notes || null,
      };
    });

    let all = [...normalizedPos, ...normalizedLead].sort(
      (a, b) => new Date(b.proposalDate).getTime() - new Date(a.proposalDate).getTime(),
    );

    const search = String(query?.search || '').trim().toLowerCase();
    if (search) {
      all = all.filter(
        (p) =>
          p.proposalNumber.toLowerCase().includes(search) ||
          p.items.some((it: any) => String(it.planName || '').toLowerCase().includes(search)),
      );
    }
    const statusFilter = String(query?.status || '').trim().toUpperCase();
    if (statusFilter && statusFilter !== 'ALL') {
      all = all.filter((p) => p.proposalStatus === statusFilter);
    }

    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(query?.limit) || 20));
    const total = all.length;
    const items = all.slice((page - 1) * limit, page * limit);

    await this.prisma.auditLog?.create?.({
      data: {
        customerId: customerId ?? tenantId,
        userId: Number(user?.id) || null,
        action: 'POS_CUSTOMER_PROPOSALS_VIEWED',
        module: 'POS',
        entityType: 'PosProposal',
        entityId: String(customerId ?? leadId ?? entityId),
        details: { count: total },
      },
    }).catch(() => null);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getCustomerPaymentHistory(entityId: number, query: any, user: any) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const isSuper = isUserSuperAdmin(user);
    const { customerId, leadId } = await this.resolveCanonicalCustomerAndLeadIds(
      entityId,
      query?.kind,
    );

    const orInv: any[] = [];
    if (customerId) orInv.push({ customerId });
    if (leadId) orInv.push({ leadId });

    const where: any = { deletedAt: null };
    if (orInv.length > 0) where.OR = orInv;
    else where.id = -1;
    if (!isSuper && tenantId > 1 && customerId !== tenantId) {
      // keep tenant isolation if staff belongs to another tenant
    }

    const invoices = await this.prisma.invoice.findMany({
      where,
      orderBy: [{ issueDate: 'desc' }, { id: 'desc' }],
      include: {
        items: true,
        payments: { orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }] },
        salesReturns: true,
      },
    });

    const orPos: any[] = [];
    if (customerId) orPos.push({ linkedCustomerId: customerId });
    if (leadId) orPos.push({ leadId });
    const posProposals =
      orPos.length > 0 && typeof (this.prisma as any).posProposal?.findMany === 'function'
        ? await (this.prisma as any).posProposal.findMany({
            where: { deletedAt: null, OR: orPos },
            include: { items: true },
          })
        : [];
    const proposalByInvoiceId = new Map<number, string>();
    for (const prop of posProposals) {
      for (const it of prop.items || []) {
        const invId = Number(it?.planSnapshot?.invoiceId || 0);
        if (invId > 0) proposalByInvoiceId.set(invId, prop.proposalNumber);
      }
    }

    const now = new Date();
    let enriched = invoices.map((inv: any) => {
      const m = this.computeInvoiceVerifiedPaymentMetrics(inv, now);
      return {
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNo,
        relatedProposalNumber: proposalByInvoiceId.get(inv.id) || null,
        invoiceDate: inv.issueDate || inv.createdAt,
        dueDate: inv.dueDate || null,
        invoiceTotal: m.invoiceTotal,
        amountPaid: m.amountPaid,
        refundedAmount: m.refundedAmount,
        outstandingAmount: m.outstandingAmount,
        paymentStatus: m.paymentStatus,
        paymentMethod: m.paymentMethod,
        transactionReference: m.transactionReference,
        paymentDate: m.paymentDate,
        payments: (inv.payments || []).map((p: any) => ({
          id: p.id,
          amount: round2(p.amount || 0),
          paymentMethod: p.paymentMethod,
          status: p.status || 'SUCCESS',
          transactionReference: p.referenceNo || p.receiptNo || p.transactionId || null,
          paymentDate: p.paymentDate || p.createdAt,
        })),
      };
    });

    const summary = {
      totalInvoiced: round2(enriched.reduce((s, r) => s + r.invoiceTotal, 0)),
      totalPaid: round2(enriched.reduce((s, r) => s + r.amountPaid, 0)),
      totalOutstanding: round2(enriched.reduce((s, r) => s + r.outstandingAmount, 0)),
      invoiceCount: enriched.length,
    };

    const search = String(query?.search || '').trim().toLowerCase();
    if (search) {
      enriched = enriched.filter(
        (r) =>
          String(r.invoiceNumber || '').toLowerCase().includes(search) ||
          String(r.relatedProposalNumber || '').toLowerCase().includes(search) ||
          String(r.transactionReference || '').toLowerCase().includes(search),
      );
    }
    const statusFilter = String(query?.status || '').trim().toUpperCase();
    if (statusFilter && statusFilter !== 'ALL') {
      enriched = enriched.filter((r) => r.paymentStatus === statusFilter);
    }

    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(query?.limit) || 20));
    const total = enriched.length;
    const items = enriched.slice((page - 1) * limit, page * limit);

    await this.prisma.auditLog?.create?.({
      data: {
        customerId: customerId ?? tenantId,
        userId: Number(user?.id) || null,
        action: 'POS_CUSTOMER_PAYMENT_HISTORY_VIEWED',
        module: 'POS',
        entityType: 'Invoice',
        entityId: String(customerId ?? leadId ?? entityId),
        details: { invoiceCount: summary.invoiceCount },
      },
    }).catch(() => null);

    return {
      summary,
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }
}
