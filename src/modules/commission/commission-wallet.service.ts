import { CommissionRulesService } from './commission-rules.service';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { LeadLimitService } from '../lead-limit/lead-limit.service';

const EARNED = ['APPROVED', 'PAID'] as const;
const isDeletedPlaceholderName = (name?: string | null) =>
  /^deleted\s+(customer|lead)\b/i.test(String(name || '').trim());

@Injectable()
export class CommissionWalletService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly leadLimits: LeadLimitService,
    private readonly ruleEngine: CommissionRulesService,
  ) {}

  private round(value: number) {
    return Math.round((Number(value) || 0) * 100) / 100;
  }

  private async employee(customerId: number, userId: number) {
    const row = await this.prisma.employee.findFirst({
      where: { customerId, userId },
      include: { designation: true },
    });
    if (!row) throw new NotFoundException('Employee profile not found');
    return row;
  }

  private range(query: { period?: string; startDate?: string; endDate?: string }) {
    if (query.startDate || query.endDate) {
      const gte = query.startDate ? new Date(query.startDate) : undefined;
      const lte = query.endDate ? new Date(query.endDate) : undefined;
      if ((gte && !Number.isFinite(+gte)) || (lte && !Number.isFinite(+lte))) throw new BadRequestException('Invalid date range.');
      if (lte) lte.setHours(23, 59, 59, 999);
      if (gte && lte && gte > lte) throw new BadRequestException('Start date must precede end date.');
      return { gte, lte };
    }
    const now = new Date();
    const start = new Date(now);
    const period = String(query.period || 'this_month');
    if (period === 'today') {
      start.setHours(0, 0, 0, 0);
      return { gte: start };
    }
    if (period === 'this_week') {
      start.setDate(start.getDate() - start.getDay());
      start.setHours(0, 0, 0, 0);
      return { gte: start };
    }
    if (period === 'last_month') {
      return {
        gte: new Date(now.getFullYear(), now.getMonth() - 1, 1),
        lte: new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999),
      };
    }
    if (period !== 'this_month') throw new BadRequestException('Unsupported earnings period.');
    return { gte: new Date(now.getFullYear(), now.getMonth(), 1) };
  }

  private async summary(customerId: number, employeeId: number, createdAt?: { gte?: Date; lte?: Date }, db: Prisma.TransactionClient = this.prisma) {
    const earnedWhere: Prisma.CommissionWhereInput = {
      customerId,
      employeeId,
      deletedAt: null,
      status: { in: [...EARNED] },
      ...(createdAt ? { createdAt } : {}),
    };
    const withdrawalWhere: Prisma.CommissionWithdrawalWhereInput = {
      customerId,
      employeeId,
      ...(createdAt ? { requestedAt: createdAt } : {}),
    };
    const [earned, reserved, paidOut, closed, leadSales] = await Promise.all([
      db.commission.aggregate({ where: earnedWhere, _sum: { commissionAmount: true, purchaseAmount: true }, _count: { id: true } }),
      db.commissionWithdrawal.aggregate({ where: { ...withdrawalWhere, status: { in: ['PENDING', 'APPROVED'] } }, _sum: { amount: true } }),
      db.commissionWithdrawal.aggregate({ where: { ...withdrawalWhere, status: 'PAID' }, _sum: { amount: true } }),
      db.commission.groupBy({ by: ['leadId'], where: { ...earnedWhere, leadId: { not: null } } }),
      db.commission.aggregate({ where: { ...earnedWhere, leadId: { not: null } }, _sum: { purchaseAmount: true, commissionAmount: true } }),
    ]);
    const totalEarned = this.round(earned._sum.commissionAmount || 0);
    const totalWithdrawn = this.round(paidOut._sum.amount || 0);
    const pendingWithdrawal = this.round(reserved._sum.amount || 0);
    const sales = this.round(leadSales._sum.purchaseAmount || 0);
    return {
      currency: 'INR',
      totalEarned,
      totalWithdrawn,
      pendingWithdrawal,
      availableBalance: this.round(Math.max(0, totalEarned - pendingWithdrawal - totalWithdrawn)),
      leadsClosed: closed.length,
      totalSalesValue: sales,
      averageCommissionRate: sales > 0 ? this.round(((leadSales._sum.commissionAmount || 0) / sales) * 100) : 0,
    };
  }

  private accounts(bankDetails: unknown) {
    const bank = bankDetails && typeof bankDetails === 'object' ? bankDetails as Record<string, unknown> : {};
    const rows = [];
    const upi = String(bank.upiId || bank.upi || bank.vpa || '').trim();
    const account = String(bank.accountNumber || bank.accountNo || '').trim();
    if (upi) rows.push({ id: 'upi', paymentMethod: 'UPI', label: `UPI ${upi.slice(0, 2)}•••${upi.slice(-3)}` });
    if (account) rows.push({ id: 'bank', paymentMethod: 'BANK', label: `Bank ••••${account.slice(-4)}` });
    return rows;
  }

  async wallet(customerId: number, userId: number) {
    const employee = await this.employee(customerId, userId);
    return { ...(await this.summary(customerId, employee.id)), paymentAccounts: this.accounts(employee.bankDetails) };
  }

  async earnings(customerId: number, userId: number, query: { period?: string; startDate?: string; endDate?: string }) {
    const employee = await this.employee(customerId, userId);
    const createdAt = this.range(query);
    const totals = await this.summary(customerId, employee.id, createdAt);
    const rows = await this.prisma.commission.findMany({
      where: { customerId, employeeId: employee.id, deletedAt: null, status: { in: [...EARNED] }, createdAt },
      select: { commissionAmount: true, createdAt: true },
    });
    const byDay = new Map<string, number>();
    for (const row of rows) {
      const key = row.createdAt.toISOString().slice(0, 10);
      byDay.set(key, this.round((byDay.get(key) || 0) + row.commissionAmount));
    }
    const current = await this.summary(customerId, employee.id);
    return { ...totals, availableBalance: current.availableBalance, period: query.period || 'this_month', daily: [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, amount]) => ({ date, amount })) };
  }

  async rules(customerId: number, userId: number) {
    const employee = await this.employee(customerId, userId);
    let role: any = null, configuration: any = null, configurationError = '';
    try {
      role = await this.ruleEngine.resolveRole(employee);
      configuration = await this.ruleEngine.applicable(customerId, role.id, new Date());
      if (!configuration) configurationError = 'No active commission configuration exists for your role.';
    } catch (error) { configurationError = error.message; }
    const employeeOverride = await this.prisma.commissionConfig.findUnique({ where: { employeeId: employee.id } });
    const roleSlabs = configuration?.slabs || [];
    const roleHasActiveSlabs = roleSlabs.length > 0;
    const designationRate = employee.designation?.commissionEnabled
      ? { type: employee.designation.commissionType, value: employee.designation.commissionRate, status: 'ACTIVE' }
      : null;
    const rate = employeeOverride
      ? { type: employeeOverride.commissionType, value: employeeOverride.commissionValue, status: employeeOverride.status }
      : designationRate?.type === 'FIXED'
        ? designationRate
        : roleHasActiveSlabs
        ? { type: 'PERCENTAGE', value: null, status: 'ACTIVE', source: 'ROLE_CONFIGURATION' }
        : designationRate;
    const eligible = employeeOverride
      ? employeeOverride.status === 'ACTIVE' && (employeeOverride.commissionType === 'FIXED'
        ? Number(employeeOverride.commissionValue) > 0
        : roleHasActiveSlabs)
      : designationRate?.type === 'FIXED'
        ? Number(designationRate.value) > 0
        : roleHasActiveSlabs || Boolean(designationRate && designationRate.value > 0);
    const roleSlabsVisible = eligible && rate?.type === 'PERCENTAGE' &&
      (!employeeOverride || employeeOverride.status === 'ACTIVE');
    return {
      source: 'ROLE_CONFIGURATION',
      eligibleRole: role ? { id: role.id, name: role.name } : null,
      configuration: configuration ? { id: configuration.id, name: configuration.name, calculationBasis: configuration.calculationBasis } : null,
      eligible,
      note: !eligible
        ? 'Your current employee or designation configuration does not make you eligible for commission.'
        : rate.type === 'FIXED'
          ? 'Your fixed commission amount applies; percentage slabs are not used.'
          : configurationError || 'Your role-specific slab percentage applies to the full confirmed payment amount. Existing earned credits retain their original rates.',
      slabs: roleSlabsVisible ? roleSlabs : [],
      employeeRate: rate,
      calculationMethod: rate?.type === 'FIXED'
        ? 'Fixed configured amount per eligible purchase.'
        : 'Purchase amount × recorded commission percentage ÷ 100, rounded to two decimal places.',
      conditions: [
        'An active employee override takes precedence over designation eligibility. An inactive override disables commission.',
        'Commission is generated after successful customer plan payment and attributed to the converting or assigned employee. Closing a lead alone does not create a wallet credit.',
        'Only approved and paid commission records contribute to earnings. Cancelled records are excluded.',
        'This commission engine records one recipient per purchase; no team distribution is configured in this model.',
      ],
      withdrawalRules: 'Use a saved bank or UPI account. Amount must be positive and cannot exceed available funds. Pending and approved requests reserve funds. No additional withdrawal limits or processing SLA are configured. Supported statuses: PENDING, APPROVED, REJECTED, PAID.',
    };
  }

  async transactions(customerId: number, userId: number, query: { page?: string; limit?: string; type?: string; status?: string }) {
    const employee = await this.employee(customerId, userId);
    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const limit = Math.max(1, Math.min(50, Math.floor(Number(query.limit) || 20)));
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger(limit)) throw new BadRequestException('Invalid pagination.');
    if (query.type && !['COMMISSION_EARNED', 'WITHDRAWAL'].includes(query.type)) throw new BadRequestException('Invalid transaction type.');
    if (query.status && !['PENDING', 'APPROVED', 'REJECTED', 'PAID', 'CANCELLED'].includes(query.status)) throw new BadRequestException('Invalid transaction status.');
    // UNION pagination avoids truncating either ledger at an arbitrary row cap.
    const ledger = Prisma.sql`
      SELECT 'earn-' || c.id::text AS id, 'COMMISSION_EARNED' AS type, c."leadId", c."commissionAmount" AS amount, c.status::text AS status,
        CASE WHEN c.status = 'CANCELLED' THEN 'REVERSAL' ELSE 'CREDIT' END AS direction, c."createdAt",
        c."purchaseAmount" AS "saleAmount", c."commissionRate" AS "appliedRate", c.purchase_id AS "paymentId",
        COALESCE(
          NULLIF(TRIM(COALESCE(NULLIF(bc."companyName", ''), bc.name)), ''),
          NULLIF(TRIM(pp."customerName"), ''),
          NULLIF(TRIM(COALESCE(NULLIF(l."companyName", ''), l.title)), ''),
          NULLIF(TRIM(c."calculationSnapshot"->>'customerName'), '')
        ) AS "businessName"
      FROM commissions c
      LEFT JOIN "Lead" l ON l.id = c."leadId"
      LEFT JOIN "PaymentHistory" ph ON ph.id = c.purchase_id
      LEFT JOIN "Customer" bc ON bc.id = COALESCE(
        CASE WHEN (c."calculationSnapshot"->>'buyerCustomerId') ~ '^[0-9]+$' THEN (c."calculationSnapshot"->>'buyerCustomerId')::integer ELSE NULL END,
        ph."customerId"
      )
      LEFT JOIN pos_proposals pp ON pp.id = c.pos_proposal_id
      WHERE c."customerId" = ${customerId}
        AND c."employeeId" = ${employee.id}
        AND c."deletedAt" IS NULL
        AND c.status IN ('APPROVED', 'PAID', 'CANCELLED')
        AND (l.id IS NULL OR (l."deletedAt" IS NULL AND COALESCE(l."companyName", l."firstName", l.title, '') !~* '^deleted\\s+(customer|lead)\\b'))
        AND (bc.id IS NULL OR bc.id = ${customerId} OR (bc."deletedAt" IS NULL AND COALESCE(bc."companyName", bc.name, '') !~* '^deleted\\s+(customer|lead)\\b'))
        AND (pp.id IS NULL OR (pp."deletedAt" IS NULL AND COALESCE(pp."customerName", '') !~* '^deleted\\s+(customer|lead)\\b'))
        AND COALESCE(c."calculationSnapshot"->>'customerName', '') !~* '^deleted\\s+(customer|lead)\\b'
      UNION ALL
      SELECT 'wd-' || id::text, 'WITHDRAWAL', NULL::integer, amount, status::text, 'DEBIT', "requestedAt", NULL::double precision, NULL::double precision, NULL::integer, NULL::text
      FROM commission_withdrawals WHERE "customerId" = ${customerId} AND "employeeId" = ${employee.id}
    `;
    const filter = Prisma.sql`WHERE (${query.type || null}::text IS NULL OR type = ${query.type || null}) AND (${query.status || null}::text IS NULL OR status = ${query.status || null})`;
    const [data, count] = await Promise.all([
      this.prisma.$queryRaw<any[]>(Prisma.sql`SELECT * FROM (${ledger}) ledger ${filter} ORDER BY "createdAt" DESC, id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`),
      this.prisma.$queryRaw<{ total: bigint }[]>(Prisma.sql`SELECT COUNT(*) AS total FROM (${ledger}) ledger ${filter}`),
    ]);
    return { data, meta: { page, limit, total: Number(count[0].total) } };
  }

  async withdrawals(customerId: number, userId: number) {
    const employee = await this.employee(customerId, userId);
    return { data: await this.prisma.commissionWithdrawal.findMany({ where: { customerId, employeeId: employee.id }, orderBy: { requestedAt: 'desc' }, take: 50 }) };
  }

  async requestWithdrawal(customerId: number, userId: number, body: { amount?: number; paymentMethod?: string; paymentAccountId?: string; idempotencyKey?: string }) {
    const employee = await this.employee(customerId, userId);
    const accounts = this.accounts(employee.bankDetails);
    const account = accounts.find((item) => item.id === body.paymentAccountId);
    if (!account) throw new BadRequestException('Select a saved UPI or bank account from your employee profile.');
    if (body.paymentMethod && (typeof body.paymentMethod !== 'string' || body.paymentMethod.toUpperCase() !== account.paymentMethod)) {
      throw new BadRequestException('Payment method does not match the saved account.');
    }
    const rawAmount = Number(body.amount);
    if (!Number.isFinite(rawAmount) || Math.abs(rawAmount * 100 - Math.round(rawAmount * 100)) > 0.00001) throw new BadRequestException('Amount must have at most two decimal places.');
    const amount = this.round(rawAmount);
    if (typeof body.idempotencyKey !== 'string' || !body.idempotencyKey.trim() || body.idempotencyKey.length > 128) throw new BadRequestException('A valid idempotency key is required.');
    if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('Enter a valid withdrawal amount.');
    return this.prisma.$transaction(async (tx) => {
      // Serialize balance checks and reservations for this employee, including retries.
      await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${employee.id} AND "customerId" = ${customerId} FOR UPDATE`;
      if (body.idempotencyKey) {
        const existing = await tx.commissionWithdrawal.findUnique({ where: { idempotencyKey: body.idempotencyKey } });
        if (existing) {
          if (existing.customerId !== customerId || existing.employeeId !== employee.id || existing.amount !== amount || existing.accountRef !== account.id) {
            throw new ConflictException('Idempotency key is already in use for another request.');
          }
          return existing;
        }
      }
      const balance = await this.summary(customerId, employee.id, undefined, tx);
      if (amount > balance.availableBalance) throw new BadRequestException('Amount exceeds the available commission balance.');
      const created = await tx.commissionWithdrawal.create({
        data: {
          customerId,
          employeeId: employee.id,
          amount,
          method: account.paymentMethod,
          accountRef: account.id,
          accountLabel: account.label,
          idempotencyKey: body.idempotencyKey || null,
          status: 'PENDING',
        },
      });
      return { ...created, availableBalance: this.round(balance.availableBalance - amount) };
    });
  }

  async quota(customerId: number, user: any) {
    const raw = await this.leadLimits.getMyLeadLimit(customerId, user);
    return {
      dailyLimit: raw.daily.limit,
      dailyUsed: raw.daily.used,
      dailyRemaining: raw.daily.remaining,
      monthlyLimit: raw.monthly.limit,
      monthlyUsed: raw.monthly.used,
      monthlyRemaining: raw.monthly.remaining,
      reset: { daily: 'Start of the next calendar day', monthly: 'First day of the next calendar month' },
      source: raw.source,
    };
  }

  async adminDashboard(customerId: number) {
    const [earned, paidOut, pending, closed] = await Promise.all([
      this.prisma.commission.aggregate({ where: { customerId, deletedAt: null, status: { in: [...EARNED] } }, _sum: { commissionAmount: true, purchaseAmount: true } }),
      this.prisma.commissionWithdrawal.aggregate({ where: { customerId, status: 'PAID' }, _sum: { amount: true } }),
      this.prisma.commissionWithdrawal.aggregate({ where: { customerId, status: { in: ['PENDING', 'APPROVED'] } }, _sum: { amount: true }, _count: { id: true } }),
      this.prisma.commission.count({ where: { customerId, deletedAt: null, status: { in: [...EARNED] }, leadId: { not: null } } }),
    ]);
    const totalGenerated = this.round(earned._sum.commissionAmount || 0);
    const totalPaid = this.round(paidOut._sum.amount || 0);
    const pendingWithdrawals = this.round(pending._sum.amount || 0);
    return {
      totalGenerated,
      totalPaid,
      pendingWithdrawals,
      pendingCount: pending._count.id,
      availableLiability: this.round(Math.max(0, totalGenerated - totalPaid - pendingWithdrawals)),
      totalClosedLeads: closed,
      totalSalesValue: this.round(earned._sum.purchaseAmount || 0),
    };
  }

  async adminEmployees(customerId: number) {
    const [earned, reserved, paid, employees] = await Promise.all([
      this.prisma.commission.groupBy({ by: ['employeeId'], where: { customerId, deletedAt: null, status: { in: [...EARNED] } }, _sum: { commissionAmount: true, purchaseAmount: true }, _count: { id: true } }),
      this.prisma.commissionWithdrawal.groupBy({ by: ['employeeId'], where: { customerId, status: { in: ['PENDING', 'APPROVED'] } }, _sum: { amount: true } }),
      this.prisma.commissionWithdrawal.groupBy({ by: ['employeeId'], where: { customerId, status: 'PAID' }, _sum: { amount: true } }),
      this.prisma.employee.findMany({ where: { customerId }, select: { id: true, firstName: true, lastName: true, employeeCode: true, department: { select: { name: true } } } }),
    ]);
    const byId = new Map(employees.map((employee) => [employee.id, employee]));
    const ids = new Set([...earned.map((row) => row.employeeId), ...reserved.map((row) => row.employeeId), ...paid.map((row) => row.employeeId)]);
    return {
      data: [...ids].map((id) => {
        const employee = byId.get(id);
        const credit = earned.find((row) => row.employeeId === id);
        const hold = reserved.find((row) => row.employeeId === id);
        const settled = paid.find((row) => row.employeeId === id);
        const totalEarned = this.round(credit?._sum.commissionAmount || 0);
        const pendingWithdrawal = this.round(hold?._sum.amount || 0);
        const totalWithdrawn = this.round(settled?._sum.amount || 0);
        const sales = this.round(credit?._sum.purchaseAmount || 0);
        return {
          employeeId: id,
          name: `${employee?.firstName || ''} ${employee?.lastName || ''}`.trim(),
          employeeCode: employee?.employeeCode || '',
          department: employee?.department?.name || '',
          totalEarned,
          totalWithdrawn,
          pendingWithdrawal,
          availableBalance: this.round(Math.max(0, totalEarned - pendingWithdrawal - totalWithdrawn)),
          walletStatus: totalEarned - pendingWithdrawal - totalWithdrawn > 0 ? 'AVAILABLE' : 'SETTLED',
        };
      }),
    };
  }

  async adminEmployeeTransactions(
    customerId: number,
    employeeId: number,
    query: {
      search?: string;
      invoiceNo?: string;
      planId?: string;
      status?: string;
      fromDate?: string;
      toDate?: string;
      page?: string;
      limit?: string;
    } = {},
  ) {
    const employee = await this.prisma.employee.findFirst({
      where: { id: employeeId, customerId },
      include: {
        department: { select: { name: true } },
        designation: { select: { name: true } },
      },
    });
    if (!employee) {
      throw new NotFoundException(`Employee #${employeeId} not found.`);
    }

    const [walletSummary, pendingAgg, allPlanLinks] = await Promise.all([
      this.summary(customerId, employeeId),
      this.prisma.commission.aggregate({
        where: { customerId, employeeId, deletedAt: null, status: 'PENDING' },
        _sum: { commissionAmount: true },
      }),
      this.prisma.commission.findMany({
        where: { customerId, employeeId, deletedAt: null, planId: { not: null } },
        select: { plan: { select: { id: true, name: true } } },
        distinct: ['planId'],
      }),
    ]);

    const pendingCommission = this.round(pendingAgg._sum.commissionAmount || 0);
    const packages = allPlanLinks
      .map((r) => r.plan)
      .filter((p): p is { id: number; name: string } => Boolean(p?.id && p?.name));

    const where: Prisma.CommissionWhereInput = {
      customerId,
      employeeId,
      deletedAt: null,
    };

    const rawStatus = String(query.status || 'ALL').trim().toUpperCase();
    if (rawStatus !== 'ALL') {
      if (rawStatus === 'DISBURSED') where.status = 'PAID';
      else if (rawStatus === 'REVERSED') where.status = 'CANCELLED';
      else if (['PENDING', 'APPROVED', 'PAID', 'CANCELLED'].includes(rawStatus)) {
        where.status = rawStatus as any;
      }
    }

    if (query.planId && Number(query.planId) > 0) {
      where.planId = Number(query.planId);
    }

    if (query.fromDate || query.toDate) {
      const createdAt: Prisma.DateTimeFilter = {};
      if (query.fromDate) {
        const d = new Date(query.fromDate);
        if (Number.isFinite(+d)) createdAt.gte = d;
      }
      if (query.toDate) {
        const d = new Date(query.toDate);
        if (Number.isFinite(+d)) {
          d.setHours(23, 59, 59, 999);
          createdAt.lte = d;
        }
      }
      if (Object.keys(createdAt).length > 0) where.createdAt = createdAt;
    }

    const search = String(query.search || '').trim();
    const invSearch = String(query.invoiceNo || '').trim();

    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit) || 15)));
    const skip = (page - 1) * limit;

    const allMatched = await this.prisma.commission.findMany({
      where,
      include: {
        lead: { select: { id: true, firstName: true, lastName: true, companyName: true, deletedAt: true } },
        plan: { select: { id: true, name: true, code: true } },
        purchase: { select: { id: true, customerId: true, subscriptionId: true, invoiceUrl: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    const invoiceIds = Array.from(
      new Set(allMatched.map((c) => c.invoiceId).filter((id): id is number => Boolean(id && id > 0))),
    );
    const posProposalIds = Array.from(
      new Set(allMatched.map((c) => c.posProposalId).filter((id): id is number => Boolean(id && id > 0))),
    );

    const [invoices, posProposals] = await Promise.all([
      invoiceIds.length > 0
        ? this.prisma.invoice.findMany({
            where: { id: { in: invoiceIds } },
            select: { id: true, customerId: true, invoiceNo: true, taxInvoiceNo: true, subscriptionId: true },
          })
        : Promise.resolve([]),
      posProposalIds.length > 0
        ? this.prisma.posProposal.findMany({
            where: { id: { in: posProposalIds }, tenantId: customerId },
            select: { id: true, proposalNumber: true, customerName: true, leadId: true, linkedCustomerId: true, deletedAt: true },
          })
        : Promise.resolve([]),
    ]);
    const invMap = new Map(invoices.map((i) => [i.id, i]));
    const posMap = new Map(posProposals.map((p) => [p.id, p]));

    const buyerCustomerIds = Array.from(
      new Set(
        allMatched
          .flatMap((c) => {
            const snap =
              c.calculationSnapshot && typeof c.calculationSnapshot === 'object'
                ? (c.calculationSnapshot as Record<string, any>)
                : {};
            const inv = c.invoiceId ? invMap.get(c.invoiceId) : null;
            const pos = c.posProposalId ? posMap.get(c.posProposalId) : null;
            return [
              snap.buyerCustomerId ? Number(snap.buyerCustomerId) : null,
              c.purchase?.customerId ?? null,
              inv?.customerId ?? null,
              pos?.linkedCustomerId ?? null,
            ];
          })
          .filter((id): id is number => Boolean(id && id > 0 && id !== customerId)),
      ),
    );

    const buyerCustomers =
      buyerCustomerIds.length > 0
        ? await this.prisma.customer.findMany({
            where: { id: { in: buyerCustomerIds } },
            select: { id: true, name: true, companyName: true, deletedAt: true },
          })
        : [];
    const buyerCustomerMap = new Map(buyerCustomers.map((cust) => [cust.id, cust]));

    const mapped = allMatched
      .map((c) => {
        const snap =
          c.calculationSnapshot && typeof c.calculationSnapshot === 'object'
            ? (c.calculationSnapshot as Record<string, any>)
            : {};
        const inv = c.invoiceId ? invMap.get(c.invoiceId) : null;
        const pos = c.posProposalId ? posMap.get(c.posProposalId) : null;

        const buyerCustomerId =
          (snap.buyerCustomerId ? Number(snap.buyerCustomerId) : null) ||
          c.purchase?.customerId ||
          inv?.customerId ||
          pos?.linkedCustomerId ||
          null;
        const buyerCustomer =
          buyerCustomerId && buyerCustomerId !== customerId
            ? buyerCustomerMap.get(buyerCustomerId)
            : null;

        const leadDeleted = Boolean(
          c.lead &&
            (c.lead.deletedAt !== null ||
              isDeletedPlaceholderName(c.lead.companyName) ||
              isDeletedPlaceholderName(c.lead.firstName)),
        );
        const buyerCustomerDeleted = Boolean(
          buyerCustomer &&
            (buyerCustomer.deletedAt !== null ||
              isDeletedPlaceholderName(buyerCustomer.companyName) ||
              isDeletedPlaceholderName(buyerCustomer.name)),
        );
        const posDeleted = Boolean(
          pos && (pos.deletedAt !== null || isDeletedPlaceholderName(pos.customerName)),
        );
        if (leadDeleted || buyerCustomerDeleted || posDeleted) {
          return null;
        }

        const leadName = c.lead
          ? String(c.lead.companyName || '').trim() ||
            [c.lead.firstName, c.lead.lastName].filter(Boolean).join(' ').trim()
          : '';
        const buyerCustomerName = buyerCustomer
          ? String(buyerCustomer.companyName || '').trim() ||
            String(buyerCustomer.name || '').trim()
          : '';
        const posCustomerName = pos ? String(pos.customerName || '').trim() : '';
        const snapshotCustomerName = String(
          snap.customerName || snap.leadName || snap.businessName || '',
        ).trim();

        const customerName =
          buyerCustomerName ||
          posCustomerName ||
          leadName ||
          snapshotCustomerName ||
          '—';

        if (isDeletedPlaceholderName(customerName)) {
          return null;
        }
      const invoiceNumber =
        inv?.taxInvoiceNo ||
        inv?.invoiceNo ||
        (snap.invoiceNo ? String(snap.invoiceNo) : null) ||
        c.orderId ||
        null;
      const subscriptionId =
        c.purchase?.subscriptionId ||
        inv?.subscriptionId ||
        (snap.subscriptionId ? Number(snap.subscriptionId) : null) ||
        null;
      const subscriptionPackage =
        c.plan?.name || (snap.planName ? String(snap.planName) : null) || '—';
      const commissionRule =
        String(snap.ruleName || snap.ruleLabel || snap.slabName || '').trim() ||
        (c.commissionType === 'FIXED' ? 'Fixed Amount Rule' : 'Percentage Slab Rule');
      const statusUpper = String(c.status || 'PENDING').toUpperCase();
      const displayStatus =
        statusUpper === 'PAID'
          ? 'Disbursed'
          : statusUpper === 'CANCELLED'
            ? 'Reversed'
            : statusUpper === 'APPROVED'
              ? 'Approved'
              : 'Pending';

      return {
        id: c.id,
        customerName,
        customerId: buyerCustomerId || c.customerId || null,
        leadId: c.leadId || null,
        subscriptionPackage,
        planId: c.planId || null,
        subscriptionId,
        invoiceId: c.invoiceId || null,
        invoiceNumber,
        posOrderRef: inv?.invoiceNo || null,
        saleAmount: this.round(c.purchaseAmount || 0),
        commissionRule,
        commissionType: c.commissionType,
        commissionRate: Number(c.commissionRate || 0),
        commissionEarned: this.round(c.commissionAmount || 0),
        commissionDate: c.createdAt,
        paidAt: c.paidAt,
        status: statusUpper,
        displayStatus,
        isSplit: Boolean(snap.isSplit || snap.splitSharePercent != null || snap.sharedWith),
        splitSharePercent: snap.splitSharePercent ?? null,
        calculationSnapshot: snap,
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== null);

    const searchLower = search.toLowerCase();
    const filtered = mapped.filter((r) => {
      if (invSearch) {
        const invMatch = String(r.invoiceNumber || r.posOrderRef || '')
          .toLowerCase()
          .includes(invSearch.toLowerCase());
        if (!invMatch) return false;
      }
      if (searchLower) {
        const matches =
          String(r.customerName || '').toLowerCase().includes(searchLower) ||
          String(r.subscriptionPackage || '').toLowerCase().includes(searchLower) ||
          String(r.invoiceNumber || '').toLowerCase().includes(searchLower) ||
          String(r.posOrderRef || '').toLowerCase().includes(searchLower) ||
          String(r.customerId || '').includes(searchLower) ||
          String(r.leadId || '').includes(searchLower);
        if (!matches) return false;
      }
      return true;
    });

    const total = filtered.length;
    const paged = filtered.slice(skip, skip + limit);

    return {
      employee: {
        employeeId: employee.id,
        name: `${employee.firstName || ''} ${employee.lastName || ''}`.trim(),
        employeeCode: employee.employeeCode || `EMP-${employee.id}`,
        department: employee.department?.name || 'General',
        designation: employee.designation?.name || '',
      },
      wallet: {
        ...walletSummary,
        pendingCommission,
      },
      packages,
      transactions: paged,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async adminWithdrawals(customerId: number) {
    return {
      data: await this.prisma.commissionWithdrawal.findMany({
        where: { customerId },
        include: { employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } } },
        orderBy: { requestedAt: 'desc' },
        take: 100,
      }),
    };
  }

  async attributedProposals(customerId: number, userId: number) {
    const employee = await this.employee(customerId, userId);
    const proposals = await (this.prisma as any).posProposal.findMany({
      where: {
        assignedEmployeeId: employee.id,
        deletedAt: null,
      },
      include: {
        items: true,
        linkedCustomer: { select: { id: true, name: true, companyName: true, deletedAt: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 100,
    });

    const proposalIds = proposals.map((p: any) => p.id);
    const commissions = proposalIds.length > 0
      ? await this.prisma.commission.findMany({
          where: {
            employeeId: employee.id,
            posProposalId: { in: proposalIds },
            deletedAt: null,
          },
          orderBy: [{ createdAt: 'desc' }],
        })
      : [];

    const byPropId = new Map<number, any[]>();
    for (const c of commissions) {
      if (c.posProposalId == null) continue;
      const list = byPropId.get(c.posProposalId) || [];
      list.push(c);
      byPropId.set(c.posProposalId, list);
    }

    const visibleProposals = proposals.filter((p: any) => {
      if (p.linkedCustomer?.deletedAt) return false;
      const name = p.linkedCustomer?.companyName || p.linkedCustomer?.name || p.customerName;
      return !isDeletedPlaceholderName(name);
    });

    return {
      data: visibleProposals.map((p: any) => {
        const ledger = byPropId.get(p.id) || [];
        const earned = this.round(
          ledger
            .filter((c) => ['APPROVED', 'PAID'].includes(String(c.status)))
            .reduce((s, c) => s + Number(c.commissionAmount || 0), 0),
        );
        return {
          id: p.id,
          proposalNumber: p.proposalNumber,
          customerName: p.linkedCustomer?.companyName || p.linkedCustomer?.name || p.customerName,
          netTotal: p.netTotal,
          status: p.status,
          paymentStatus: ledger.length > 0 ? 'PAID' : 'PENDING',
          commissionStatus: ledger[0]?.status || 'PENDING_PAYMENT',
          commissionAmount: earned,
          ledgerEntries: ledger.length,
          createdAt: p.createdAt,
        };
      }),
    };
  }

  async adminRules(customerId: number) {
    return { data: await this.prisma.commissionSlab.findMany({ where: { customerId }, orderBy: { minAmount: 'asc' } }) };
  }

  async saveSlab(customerId: number, body: { name?: string; minAmount?: number; maxAmount?: number | null; ratePercent?: number; roles?: unknown; startsAt?: string; endsAt?: string }) {
    throw new BadRequestException('Use role-specific commission configuration management to add or edit slabs. Legacy unassigned slabs are read-only.');
  }

  async setWithdrawalStatus(customerId: number, id: number, action: string, userId?: number, confirmation?: { paymentReference?: string; processingConfirmed?: boolean }) {
    const next = action === 'approve' ? 'APPROVED' : action === 'reject' ? 'REJECTED' : action === 'paid' ? 'PAID' : '';
    if (!next) throw new BadRequestException('Unknown withdrawal action.');
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM commission_withdrawals WHERE id = ${id} AND "customerId" = ${customerId} FOR UPDATE`;
      const row = await tx.commissionWithdrawal.findFirst({ where: { id, customerId } });
      if (!row) throw new NotFoundException('Withdrawal not found.');
      const reference = typeof confirmation?.paymentReference === 'string' ? confirmation.paymentReference.trim() : row.paymentReference;
      if (next === 'PAID' && (row.status !== 'APPROVED' || !reference || confirmation?.processingConfirmed !== true)) {
        throw new BadRequestException('Payment requires an approved withdrawal and a recorded processing reference.');
      }
      if (row.status === 'PAID' || row.status === 'REJECTED') {
        throw new BadRequestException(`A ${row.status.toLowerCase()} withdrawal cannot be changed.`);
      }
      return tx.commissionWithdrawal.update({
        where: { id: row.id },
        data: {
          status: next as any,
          decidedAt: row.decidedAt ?? new Date(),
          paidAt: next === 'PAID' ? new Date() : null,
          ...(next === 'PAID' ? { paymentReference: reference } : {}),
          decidedById: userId || row.decidedById,
        },
      });
    });
  }
}
