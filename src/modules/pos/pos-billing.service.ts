import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InvoiceStatus, LeadStatus } from '@prisma/client';
import { decideProposalSentTransition } from './pos.service';
import { Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SubscriptionService } from '../subscription/subscription.service';
import { syncPosInvoiceRefund, syncPosPlanPurchase } from '../subscription/pos-plan-sync.util';
import { softDeletePurchasesGlobal } from '../invoice/purchase-deletion.util';
import { billingCycleDurationMonths, normalizeBillingCycle } from '../subscription/billing-cycle.util';
import { calculateDefaultNextPaymentDate, calculatePlanExpiry } from '../../common/utils/subscription-date.util';
import {
  isUserAdmin,
  isUserAdminOrStaff,
  isUserSuperAdmin,
} from '../../common/utils/role.util';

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
  ) {}

  private assertAdminOrStaff(user: any) {
    if (!isUserSuperAdmin(user) && !isUserAdminOrStaff(user)) {
      throw new ForbiddenException(
        'Only authorized Admin or Staff users can access Point of Sale.',
      );
    }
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

  async createBill(body: any, user: any) {
    this.assertAdminOrStaff(user);
    const tenantId = this.resolveTenantId(user);
    const rawItems = Array.isArray(body?.items) ? body.items : [];
    const validItems = rawItems.filter(
      (i: any) => Number(i?.qty || i?.quantity || 0) > 0 && Number(i?.price ?? i?.unitPrice ?? 0) >= 0 && String(i?.name || i?.itemName || '').trim(),
    );

    if (validItems.length === 0) {
      throw new BadRequestException('At least one valid item is required to complete a POS bill.');
    }

    // A subscription plan can only be sold to an existing customer, one plan per bill.
    const planLines = validItems.filter((i: any) => Number.isInteger(Number(i?.planId)) && Number(i.planId) > 0);
    if (planLines.length > 1) {
      throw new BadRequestException('A POS bill can include only one subscription plan.');
    }
    if (planLines.length === 1 && !(Number.isInteger(Number(body?.customerId)) && Number(body.customerId) > 0) && !(Number.isInteger(Number(body?.leadId)) && Number(body.leadId) > 0)) {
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
      let taxTotal = 0;
      const itemCreateRows: any[] = [];

      for (const raw of validItems) {
        const qty = Math.max(1, Math.round(Number(raw.qty || raw.quantity || 1)));
        const unitPrice = Math.max(0, round2(raw.price ?? raw.unitPrice ?? 0));
        const itemDisc = Math.max(0, round2(raw.discount || 0));
        const taxRate = Math.max(0, round2(raw.taxPct ?? raw.taxRate ?? 0));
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

        if (productId) {
          const prod = await tx.product.findFirst({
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
        }

        const base = round2(qty * unitPrice);
        const appliedDisc = Math.min(base, itemDisc);
        const taxable = Math.max(0, round2(base - appliedDisc));
        const taxAmt = round2((taxable * taxRate) / 100);
        const lineTotal = round2(taxable + taxAmt);

        subTotal = round2(subTotal + base);
        lineDiscTotal = round2(lineDiscTotal + appliedDisc);
        taxTotal = round2(taxTotal + taxAmt);

        itemCreateRows.push({
          productId,
          planId,
          itemName: String(raw.name || raw.itemName || 'POS Item').trim(),
          itemCode,
          mrp,
          quantity: qty,
          unitPrice,
          discount: appliedDisc,
          taxRate,
          taxAmount: taxAmt,
          billingCycle: raw.cycle || raw.billingCycle || null,
          total: lineTotal,
        });
      }

      const discountType =
        String(body?.discountType || 'PERCENTAGE').toUpperCase() === 'FLAT'
          ? 'FLAT'
          : 'PERCENTAGE';
      const rawDiscountVal = Math.max(0, Number(body?.discountValue || 0));
      const taxableSubtotal = Math.max(0, round2(subTotal - lineDiscTotal));
      const globalDisc =
        discountType === 'PERCENTAGE'
          ? round2((taxableSubtotal * Math.min(100, rawDiscountVal)) / 100)
          : Math.min(taxableSubtotal, round2(rawDiscountVal));

      const totalDiscount = round2(lineDiscTotal + globalDisc);
      const extraCharges = Math.max(0, round2(body?.extraCharges || 0));
      const rawTotal = round2(
        Math.max(0, subTotal - totalDiscount) + taxTotal + extraCharges,
      );
      const grandTotal = Math.round(rawTotal);
      const roundOff = round2(grandTotal - rawTotal);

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
          isWalkIn,
          walkInName,
          walkInPhone,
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
        const receiptNo = `POS-RCPT-${now.getFullYear()}-${String(Date.now()).slice(-6)}-${idx + 1}`;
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

      // Subscription plan proposal: create pending subscription & persistent PosProposal (no payment in POS).
      let planSync: any = null;
      let planProposal: any = null;
      if (planLines.length === 1) {
        if (isWalkIn) throw new BadRequestException('Select an existing customer to sell a subscription plan.');
        const planRaw = planLines[0];
        const planRow = itemCreateRows.find((r) => r.planId === Number(planRaw.planId));
        planSync = await syncPosPlanPurchase(tx, {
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
        });

        if (typeof (tx as any).posProposal?.create === 'function') {
          const propNumber = `POS-PROP-${now.getFullYear()}-${String(Date.now()).slice(-6)}${Math.floor(10 + Math.random() * 89)}`;
          const propCycle = String(planRaw.cycle || planRaw.billingCycle || 'MONTHLY').toUpperCase();
          const propCustomerName = String(customer.companyName || customer.name || 'Customer').trim();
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
              items: {
                create: [
                  {
                    planId: Number(planRaw.planId),
                    planName: planRow?.itemName || planSync?.subscription?.plan?.name || 'Subscription Plan',
                    planType: propCycle,
                    quantity: planRow?.quantity || 1,
                    unitPrice: planRow?.unitPrice || 0,
                    lineTotal: planRow?.total || grandTotal,
                    planSnapshot: {
                      taxPct: planRow?.taxRate || 0,
                      taxAmount: taxTotal,
                      roundOff,
                      extraCharges,
                      invoiceId: createdInvoice.id,
                      invoiceNo: createdInvoice.invoiceNo,
                      subscriptionId: planSync?.subscription?.id ?? null,
                      billingCycle: propCycle,
                      features: planSync?.subscription?.plan?.features ?? null,
                      source: 'POS',
                    },
                  },
                ],
              },
            },
            include: { items: true },
          });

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

      return { ...createdInvoice, subscriptionId: planSync?.subscription?.id ?? null, proposalId: planProposal?.id ?? null, payments: createdPayments, _planSync: planSync, _planProposal: planProposal };
    });

    const { _planSync: planSync, _planProposal: planProposal, ...invoiceOut } = invoice as any;
    if (planSync?.subscription) {
      try {
        await this.subscriptionService?.finalizePosPlanPurchase?.(planSync.subscription.id, planSync.activated, planSync.calendarDue);
      } catch (_) {
        // schedule generation / notification failures must never undo a completed payment
      }
    }
    return { invoice: invoiceOut, subscription: planSync?.subscription ?? null, proposal: planProposal ?? null, deduplicated: false };
  }

  async listOrders(query: any, user: any) {
    this.assertAdminOrStaff(user);
    const isSuper = isUserSuperAdmin(user);
    const tenantId = this.resolveTenantId(user);

    const where: any = {
      deletedAt: null,
      source: query?.source && query.source !== 'ALL' ? String(query.source) : 'POS',
    };

    if (!isSuper && !isUserAdmin(user)) {
      where.salespersonId = Number(user?.id) || undefined;
    } else if (!isSuper && query?.customerId) {
      where.customerId = Number(query.customerId);
    } else if (query?.customerId && Number(query.customerId) > 0) {
      where.customerId = Number(query.customerId);
    } else if (!isSuper && tenantId > 1) {
      where.customerId = tenantId;
    }

    if (query?.storeName && query.storeName !== 'ALL') {
      where.storeName = String(query.storeName);
    }
    if (query?.salespersonId && Number(query.salespersonId) > 0) {
      where.salespersonId = Number(query.salespersonId);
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
    this.assertAdminOrStaff(user);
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
    return {
      ...invoice,
      customerDisplayName: this.resolveOrderCustomerDisplayName(invoice),
    };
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
}
