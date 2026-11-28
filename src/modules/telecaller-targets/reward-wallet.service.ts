import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { NotificationService } from '../notification/notification.service';
import {
  ApproveWithdrawalDto,
  CreateWithdrawalRequestDto,
  MarkWithdrawalPaidDto,
  RejectWithdrawalDto,
} from './dto/telecaller-targets.dto';

const toPaise = (amount: number) => Math.round((Number(amount) || 0) * 100);
const fromPaise = (paise: number) => Math.round(paise) / 100;

@Injectable()
export class RewardWalletService {
  private readonly logger = new Logger(RewardWalletService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly notificationService?: NotificationService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly whatsappService?: WhatsappService,
  ) {}

  private async resolveCustomerId(user: any, customerId?: number | string): Promise<number> {
    const parsed = Number(customerId ?? user?.customerId);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
    const customer = await this.prisma.customer.findFirst({
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return customer?.id || 1;
  }

  private async resolveEmployeeForUser(user: any, customerId: number) {
    if (user?.employeeId) {
      const byId = await this.prisma.employee.findFirst({
        where: { id: Number(user.employeeId), customerId },
      });
      if (byId) return byId;
    }
    if (user?.id) {
      const byUser = await this.prisma.employee.findFirst({
        where: { userId: Number(user.id), customerId },
      });
      if (byUser) return byUser;
    }
    throw new NotFoundException('Employee profile not found for this account.');
  }

  async getPolicyForWallet(db: any, customerId: number, employeeId?: number) {
    const employee = employeeId ? await db.employee.findFirst({ where: { id: employeeId, customerId }, select: { departmentId: true } }) : null;
    const rows = await db.telecallerTargetPolicy.findMany({ where: { customerId, OR: [{ employeeId: employeeId ?? -1 }, ...(employee?.departmentId ? [{ departmentId: employee.departmentId }] : []), { employeeId: null, departmentId: null }] } });
    const effective = (p: any) => p && (p.rewardsEnabled === false || !p.rewardEffectiveDate || new Date(p.rewardEffectiveDate) <= new Date());
    const policy = rows.find((p: any) => employeeId && p.employeeId === employeeId && effective(p)) || rows.find((p: any) => employee?.departmentId && p.departmentId === employee.departmentId && effective(p)) || rows.find((p: any) => p.employeeId == null && p.departmentId == null && effective(p)) || rows.find((p: any) => p.employeeId == null && p.departmentId == null);
    return {
      pointsPerRupee: Math.max(0.0001, Number(policy?.pointsPerRupee ?? 10)),
      conversionInrAmount: Number(policy?.conversionInrAmount ?? 1),
      minWithdrawalAmount: Math.max(1, Number(policy?.minWithdrawalAmount ?? 100)),
      maxWithdrawalAmount: Math.max(1, Number(policy?.maxWithdrawalAmount ?? 50000)),
      withdrawalTerms:
        policy?.withdrawalTerms ||
        'Withdrawals are verified by HR/Accounts and settled via registered Bank Account or UPI. Pending and approved requests are reserved and excluded from monthly payroll.',
    };
  }

  async computeWalletSummary(db: any, customerId: number, employeeId: number) {
    const policy = await this.getPolicyForWallet(db, customerId, employeeId);
    const [ledgers, withdrawals] = await Promise.all([
      db.telecallerRewardLedger.findMany({
        where: {
          customerId,
          employeeId,
          status: { in: ['PENDING', 'EARNED', 'INCLUDED_IN_PAYROLL', 'PAID', 'CREDITED'] },
        },
        select: { incentiveAmount: true, points: true, status: true },
      }),
      db.rewardWithdrawalRequest.findMany({
        where: {
          customerId,
          employeeId,
          status: { in: ['PENDING', 'APPROVED', 'PROCESSING', 'PAID'] },
        },
        select: { amount: true, status: true },
      }),
    ]);

    let lifetimePaise = 0;
    let salaryPaise = 0;
    for (const row of ledgers) {
      const effectiveInr =
        Number(row.incentiveAmount || 0) > 0
          ? Number(row.incentiveAmount)
          : Number(row.points || 0) > 0
            ? (Number(row.points) * policy.conversionInrAmount) / policy.pointsPerRupee
            : 0;
      const p = toPaise(effectiveInr);
      lifetimePaise += p;
      if (row.status === 'INCLUDED_IN_PAYROLL' || row.status === 'PAID') {
        salaryPaise += p;
      }
    }

    let withdrawnPaise = 0;
    let pendingWithdrawalPaise = 0;
    for (const w of withdrawals) {
      const p = toPaise(w.amount);
      if (w.status === 'PAID') {
        withdrawnPaise += p;
      } else {
        pendingWithdrawalPaise += p;
      }
    }

    const availablePaise = Math.max(0, lifetimePaise - salaryPaise - withdrawnPaise - pendingWithdrawalPaise);
    const availableBalance = fromPaise(availablePaise);
    const availablePoints = Math.floor((availableBalance * policy.pointsPerRupee) / policy.conversionInrAmount);

    return {
      availableBalance,
      availablePoints,
      totalLifetimeEarned: fromPaise(lifetimePaise),
      totalWithdrawn: fromPaise(withdrawnPaise),
      pendingWithdrawal: fromPaise(pendingWithdrawalPaise),
      includedInSalary: fromPaise(salaryPaise),
      pointsPerRupee: policy.pointsPerRupee,
      conversionInrAmount: policy.conversionInrAmount,
      conversionRate: { points: policy.pointsPerRupee, inr: policy.conversionInrAmount },
      minWithdrawalAmount: policy.minWithdrawalAmount,
      maxWithdrawalAmount: policy.maxWithdrawalAmount,
      withdrawalTerms: policy.withdrawalTerms,
    };
  }

  async getMyWallet(user: any, customerId?: number | string) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const emp = await this.resolveEmployeeForUser(user, numCustomerId);
    const summary = await this.computeWalletSummary(this.prisma, numCustomerId, emp.id);
    return {
      success: true,
      data: {
        ...summary,
        employeeId: emp.id,
        employeeCode: emp.employeeCode,
        employeeName: `${emp.firstName} ${emp.lastName}`.trim(),
        bankDetails: emp.bankDetails || null,
      },
    };
  }

  async getMyRewardHistory(
    user: any,
    customerId: number | string | undefined,
    query: { fromDate?: string; toDate?: string; status?: string; page?: number; limit?: number },
  ) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const emp = await this.resolveEmployeeForUser(user, numCustomerId);

    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit || 20)));
    const skip = (page - 1) * limit;

    const where: any = {
      customerId: numCustomerId,
      employeeId: emp.id,
      ...(query.fromDate || query.toDate
        ? {
            businessDate: {
              ...(query.fromDate ? { gte: query.fromDate } : {}),
              ...(query.toDate ? { lte: query.toDate } : {}),
            },
          }
        : {}),
      ...(query.status && query.status !== 'ALL' ? { status: query.status } : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.telecallerRewardLedger.findMany({
        where,
        orderBy: [{ businessDate: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.telecallerRewardLedger.count({ where }),
    ]);

    const items = rows.map((r) => ({
      id: r.id,
      businessDate: r.businessDate,
      title: r.title,
      assignedTarget: r.assignedTarget,
      actualAchievement: r.actualAchievement,
      achievementPct: r.achievementPct,
      targetCompleted: r.achievementPct >= 100,
      points: r.points,
      pointsPerRupee: r.pointsPerRupee,
      conversionInrAmount: Number(r.conversionInrAmount ?? 1),
      incentiveAmount: r.incentiveAmount,
      status: r.status,
      settlementStatus:
        r.status === 'INCLUDED_IN_PAYROLL' || r.status === 'PAID'
          ? 'SETTLED_IN_SALARY'
          : r.status === 'REVERSED'
            ? 'REVERSED'
            : r.status === 'PENDING'
              ? 'PROVISIONAL'
              : 'AVAILABLE_IN_WALLET',
      payrollId: r.payrollId,
      createdAt: r.createdAt,
    }));

    return {
      success: true,
      data: {
        items,
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      },
    };
  }

  async requestWithdrawal(user: any, customerId: number | string | undefined, dto: CreateWithdrawalRequestDto) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const emp = await this.resolveEmployeeForUser(user, numCustomerId);

    const reqPaise = toPaise(dto.amount);
    if (reqPaise <= 0) {
      throw new BadRequestException('Withdrawal amount must be greater than zero.');
    }
    const cleanAmount = fromPaise(reqPaise);

    if (dto.paymentMethod === 'UPI' && !dto.upiId?.trim()) {
      const registeredUpi = (emp.bankDetails as any)?.upiId;
      if (!registeredUpi) {
        throw new BadRequestException('Please provide a valid UPI ID.');
      }
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // Lock per-employee key for concurrent withdrawal/payroll safety
      await tx.$executeRawUnsafe?.(
        `SELECT pg_advisory_xact_lock(${Number(numCustomerId)}, ${Number(emp.id)})`,
      ).catch(() => {});

      if (dto.idempotencyKey) {
        const existing = await tx.rewardWithdrawalRequest.findUnique({
          where: { idempotencyKey: dto.idempotencyKey },
        });
        if (existing) return existing;
      }

      const wallet = await this.computeWalletSummary(tx, numCustomerId, emp.id);
      if (cleanAmount < wallet.minWithdrawalAmount) {
        throw new BadRequestException(`Minimum withdrawal amount is ₹${wallet.minWithdrawalAmount}.`);
      }
      if (cleanAmount > wallet.maxWithdrawalAmount) {
        throw new BadRequestException(`Maximum withdrawal amount is ₹${wallet.maxWithdrawalAmount}.`);
      }
      if (reqPaise > toPaise(wallet.availableBalance)) {
        throw new BadRequestException(
          `Insufficient wallet balance. Available: ₹${wallet.availableBalance.toFixed(2)}.`,
        );
      }

      const equivalentPoints = Math.round((cleanAmount * wallet.pointsPerRupee) / wallet.conversionInrAmount);
      const requestCode = `WD-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto
        .randomBytes(3)
        .toString('hex')
        .toUpperCase()}`;

      const bankSnapshot = dto.bankAccountDetails || (emp.bankDetails as any) || null;
      const upiValue = dto.upiId?.trim() || (emp.bankDetails as any)?.upiId || null;

      const created = await tx.rewardWithdrawalRequest.create({
        data: {
          requestCode,
          customerId: numCustomerId,
          employeeId: emp.id,
          amount: cleanAmount,
          equivalentPoints,
          pointsPerRupee: wallet.pointsPerRupee,
          paymentMethod: dto.paymentMethod,
          bankAccountDetails: bankSnapshot,
          upiId: upiValue,
          status: 'PENDING',
          idempotencyKey: dto.idempotencyKey || null,
        },
      });

      const balanceAfter = fromPaise(toPaise(wallet.availableBalance) - reqPaise);
      await tx.rewardWalletTransaction.create({
        data: {
          customerId: numCustomerId,
          employeeId: emp.id,
          type: 'WITHDRAWAL_RESERVE',
          amount: -cleanAmount,
          points: -equivalentPoints,
          balanceAfter,
          referenceType: 'WITHDRAWAL_REQUEST',
          referenceId: created.id,
          withdrawalRequestId: created.id,
          description: `Reserved ₹${cleanAmount.toFixed(2)} (${equivalentPoints} pts) for withdrawal ${requestCode}`,
          actorId: user?.id ? Number(user.id) : null,
        },
      });

      return created;
    });

    this.notifyWithdrawalEvent(result, emp, 'SUBMITTED').catch(() => {});
    return { success: true, data: result };
  }

  async getMyWithdrawals(
    user: any,
    customerId: number | string | undefined,
    query: { status?: string; fromDate?: string; toDate?: string },
  ) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const emp = await this.resolveEmployeeForUser(user, numCustomerId);

    const where: any = {
      customerId: numCustomerId,
      employeeId: emp.id,
      ...(query.status && query.status !== 'ALL' ? { status: query.status } : {}),
      ...(query.fromDate || query.toDate
        ? {
            createdAt: {
              ...(query.fromDate ? { gte: new Date(`${query.fromDate}T00:00:00.000Z`) } : {}),
              ...(query.toDate ? { lte: new Date(`${query.toDate}T23:59:59.999Z`) } : {}),
            },
          }
        : {}),
    };

    const rows = await this.prisma.rewardWithdrawalRequest.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });
    return { success: true, data: rows };
  }

  async getMyWithdrawalDetail(user: any, customerId: number | string | undefined, id: number) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const emp = await this.resolveEmployeeForUser(user, numCustomerId);
    const row = await this.prisma.rewardWithdrawalRequest.findFirst({
      where: { id, customerId: numCustomerId, employeeId: emp.id },
      include: { transactions: { orderBy: { createdAt: 'asc' } } },
    });
    if (!row) throw new NotFoundException(`Withdrawal request #${id} not found.`);
    return { success: true, data: row };
  }

  async cancelMyWithdrawal(user: any, customerId: number | string | undefined, id: number) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const emp = await this.resolveEmployeeForUser(user, numCustomerId);

    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.rewardWithdrawalRequest.findFirst({
        where: { id, customerId: numCustomerId, employeeId: emp.id },
      });
      if (!existing) throw new NotFoundException(`Withdrawal request #${id} not found.`);
      if (existing.status !== 'PENDING') {
        throw new ConflictException(`Only PENDING withdrawals can be cancelled (current: ${existing.status}).`);
      }

      const row = await tx.rewardWithdrawalRequest.update({
        where: { id },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });

      const wallet = await this.computeWalletSummary(tx, numCustomerId, emp.id);
      await tx.rewardWalletTransaction.create({
        data: {
          customerId: numCustomerId,
          employeeId: emp.id,
          type: 'WITHDRAWAL_RELEASE',
          amount: existing.amount,
          points: existing.equivalentPoints,
          balanceAfter: wallet.availableBalance,
          referenceType: 'WITHDRAWAL_REQUEST',
          referenceId: id,
          withdrawalRequestId: id,
          description: `Cancelled withdrawal ${existing.requestCode}; released ₹${existing.amount.toFixed(2)} back to wallet`,
          actorId: user?.id ? Number(user.id) : null,
        },
      });
      return row;
    });

    return { success: true, data: updated };
  }

  async listAdminWithdrawals(
    user: any,
    customerId: number | string | undefined,
    query: { status?: string; employeeId?: number; departmentId?: number; fromDate?: string; toDate?: string; search?: string },
  ) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const where: any = {
      customerId: numCustomerId,
      ...(query.status && query.status !== 'ALL' ? { status: query.status } : {}),
      ...(query.employeeId ? { employeeId: Number(query.employeeId) } : {}),
      ...(query.fromDate || query.toDate
        ? {
            createdAt: {
              ...(query.fromDate ? { gte: new Date(`${query.fromDate}T00:00:00.000Z`) } : {}),
              ...(query.toDate ? { lte: new Date(`${query.toDate}T23:59:59.999Z`) } : {}),
            },
          }
        : {}),
      ...(query.departmentId ? { employee: { departmentId: Number(query.departmentId) } } : {}),
      ...(query.search?.trim()
        ? {
            OR: [
              { requestCode: { contains: query.search.trim(), mode: 'insensitive' } },
              { employee: { firstName: { contains: query.search.trim(), mode: 'insensitive' } } },
              { employee: { lastName: { contains: query.search.trim(), mode: 'insensitive' } } },
              { employee: { employeeCode: { contains: query.search.trim(), mode: 'insensitive' } } },
            ],
          }
        : {}),
    };

    const rows = await this.prisma.rewardWithdrawalRequest.findMany({
      where,
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            email: true,
            phone: true,
            userId: true,
            department: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    return { success: true, data: rows };
  }

  async approveWithdrawal(user: any, customerId: number | string | undefined, id: number, dto: ApproveWithdrawalDto) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.rewardWithdrawalRequest.findFirst({
        where: { id, customerId: numCustomerId },
        include: { employee: true },
      });
      if (!existing) throw new NotFoundException(`Withdrawal #${id} not found.`);
      if (existing.status !== 'PENDING') {
        throw new ConflictException(`Cannot approve withdrawal in ${existing.status} status.`);
      }
      return tx.rewardWithdrawalRequest.update({
        where: { id },
        data: {
          status: 'APPROVED',
          approvedById: user?.id ? Number(user.id) : null,
          approvedAt: new Date(),
          adminRemarks: dto.adminRemarks?.trim() || existing.adminRemarks,
        },
        include: { employee: true },
      });
    });

    this.notifyWithdrawalEvent(updated, updated.employee, 'APPROVED').catch(() => {});
    return { success: true, data: updated };
  }

  async processWithdrawal(user: any, customerId: number | string | undefined, id: number, dto: ApproveWithdrawalDto) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const existing = await this.prisma.rewardWithdrawalRequest.findFirst({
      where: { id, customerId: numCustomerId },
    });
    if (!existing) throw new NotFoundException(`Withdrawal #${id} not found.`);
    if (existing.status !== 'APPROVED') {
      throw new ConflictException(`Only APPROVED withdrawals can be marked PROCESSING.`);
    }
    const updated = await this.prisma.rewardWithdrawalRequest.update({
      where: { id },
      data: {
        status: 'PROCESSING',
        adminRemarks: dto.adminRemarks?.trim() || existing.adminRemarks,
      },
    });
    return { success: true, data: updated };
  }

  async rejectWithdrawal(user: any, customerId: number | string | undefined, id: number, dto: RejectWithdrawalDto) {
    if (!dto.rejectionReason?.trim()) {
      throw new BadRequestException('Rejection reason is required.');
    }
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.rewardWithdrawalRequest.findFirst({
        where: { id, customerId: numCustomerId },
        include: { employee: true },
      });
      if (!existing) throw new NotFoundException(`Withdrawal #${id} not found.`);
      if (!['PENDING', 'APPROVED', 'PROCESSING'].includes(existing.status)) {
        throw new ConflictException(`Cannot reject withdrawal in ${existing.status} status.`);
      }

      const row = await tx.rewardWithdrawalRequest.update({
        where: { id },
        data: {
          status: 'REJECTED',
          rejectionReason: dto.rejectionReason.trim(),
          adminRemarks: dto.adminRemarks?.trim() || existing.adminRemarks,
          rejectedById: user?.id ? Number(user.id) : null,
          rejectedAt: new Date(),
        },
        include: { employee: true },
      });

      const wallet = await this.computeWalletSummary(tx, numCustomerId, existing.employeeId);
      await tx.rewardWalletTransaction.create({
        data: {
          customerId: numCustomerId,
          employeeId: existing.employeeId,
          type: 'WITHDRAWAL_RELEASE',
          amount: existing.amount,
          points: existing.equivalentPoints,
          balanceAfter: wallet.availableBalance,
          referenceType: 'WITHDRAWAL_REQUEST',
          referenceId: id,
          withdrawalRequestId: id,
          description: `Rejected withdrawal ${existing.requestCode} (${dto.rejectionReason.trim()}); released ₹${existing.amount.toFixed(2)}`,
          actorId: user?.id ? Number(user.id) : null,
        },
      });
      return row;
    });

    this.notifyWithdrawalEvent(updated, updated.employee, 'REJECTED').catch(() => {});
    return { success: true, data: updated };
  }

  async markWithdrawalPaid(user: any, customerId: number | string | undefined, id: number, dto: MarkWithdrawalPaidDto) {
    if (!dto.paymentReference?.trim()) {
      throw new BadRequestException('Payment reference is required.');
    }
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.rewardWithdrawalRequest.findFirst({
        where: { id, customerId: numCustomerId },
        include: { employee: true },
      });
      if (!existing) throw new NotFoundException(`Withdrawal #${id} not found.`);
      if (!['APPROVED', 'PROCESSING'].includes(existing.status)) {
        throw new ConflictException(`Only APPROVED or PROCESSING withdrawals can be marked PAID.`);
      }

      const row = await tx.rewardWithdrawalRequest.update({
        where: { id },
        data: {
          status: 'PAID',
          paymentReference: dto.paymentReference.trim(),
          adminRemarks: dto.adminRemarks?.trim() || existing.adminRemarks,
          paidById: user?.id ? Number(user.id) : null,
          paidAt: new Date(),
        },
        include: { employee: true },
      });

      const wallet = await this.computeWalletSummary(tx, numCustomerId, existing.employeeId);
      await tx.rewardWalletTransaction.create({
        data: {
          customerId: numCustomerId,
          employeeId: existing.employeeId,
          type: 'WITHDRAWAL_PAID',
          amount: 0,
          points: 0,
          balanceAfter: wallet.availableBalance,
          referenceType: 'WITHDRAWAL_REQUEST',
          referenceId: id,
          withdrawalRequestId: id,
          description: `Paid withdrawal ${existing.requestCode} via ${existing.paymentMethod} (Ref: ${dto.paymentReference.trim()})`,
          actorId: user?.id ? Number(user.id) : null,
        },
      });
      return row;
    });

    this.notifyWithdrawalEvent(updated, updated.employee, 'PAID').catch(() => {});
    return { success: true, data: updated };
  }

  private async notifyWithdrawalEvent(
    reqRow: any,
    emp: any,
    event: 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'PAID',
  ) {
    if (!emp) return;
    const empName = `${emp.firstName || ''} ${emp.lastName || ''}`.trim() || 'Employee';
    const amt = Number(reqRow.amount || 0).toFixed(2);

    const meta =
      event === 'SUBMITTED'
        ? {
            title: '💸 Withdrawal Requested',
            body: `Your withdrawal request of ₹${amt} has been submitted successfully and is awaiting admin approval.`,
          }
        : event === 'APPROVED'
          ? {
              title: '✅ Withdrawal Approved',
              body: `Your withdrawal request of ₹${amt} has been approved by Admin. Payment will be processed shortly.`,
            }
          : event === 'REJECTED'
            ? {
                title: '❌ Withdrawal Rejected',
                body: `Your withdrawal request of ₹${amt} has been rejected. The reserved amount has been restored to your wallet. Check withdrawal history for details.`,
              }
            : {
                title: '💰 Withdrawal Successful',
                body: `Your withdrawal payment of ₹${amt} has been completed successfully. Check your withdrawal history for details.`,
              };

    if (emp.userId && this.notificationService) {
      await this.notificationService
        .sendPushNotification({
          userId: emp.userId,
          customerId: reqRow.customerId,
          title: meta.title,
          body: meta.body,
          type: 'REWARD_WITHDRAWAL',
          data: {
            type: 'REWARD_WITHDRAWAL',
            route: '/reward-withdrawals',
            withdrawalId: String(reqRow.id),
            requestCode: String(reqRow.requestCode),
            status: String(reqRow.status),
          },
        })
        .catch((err) => this.logger.warn(`Withdrawal push failed: ${err?.message}`));
    }

    if (emp.email && this.emailService) {
      await this.emailService
        .sendEmail({
          to: emp.email,
          subject: `${meta.title} - ${reqRow.requestCode}`,
          html: `<p>Hello ${empName},</p><p>${meta.body}</p>`,
        } as any)
        .catch((err) => this.logger.warn(`Withdrawal email failed: ${err?.message}`));
    }

    if (emp.phone && this.whatsappService) {
      await (this.whatsappService as any)
        .sendTextMessage?.(emp.phone, `${meta.title}\n${meta.body}`, reqRow.customerId)
        ?.catch?.(() => {});
    }
  }

  async listEmployeeWalletsSummary(
    user: any,
    customerId?: number | string,
    businessDate?: string,
  ) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const targetDate =
      businessDate ||
      new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

    const [employees, todayLedgers, recentTxns] = await Promise.all([
      this.prisma.employee.findMany({
        where: { customerId: numCustomerId, status: 'ACTIVE' },
        select: {
          id: true,
          employeeCode: true,
          firstName: true,
          lastName: true,
          department: { select: { name: true } },
        },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
      }),
      this.prisma.telecallerRewardLedger.findMany({
        where: {
          customerId: numCustomerId,
          businessDate: targetDate,
          status: { not: 'REVERSED' },
        },
        select: {
          employeeId: true,
          points: true,
          incentiveAmount: true,
          status: true,
        },
      }),
      this.prisma.rewardWalletTransaction.findMany({
        where: { customerId: numCustomerId },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
    ]);

    const todayByEmp = new Map<number, { points: number; amount: number }>();
    for (const l of todayLedgers) {
      const prev = todayByEmp.get(l.employeeId) || { points: 0, amount: 0 };
      prev.points += Number(l.points || 0);
      prev.amount = fromPaise(toPaise(prev.amount) + toPaise(l.incentiveAmount || 0));
      todayByEmp.set(l.employeeId, prev);
    }

    const wallets = await Promise.all(
      employees.map(async (emp) => {
        const summary = await this.computeWalletSummary(this.prisma, numCustomerId, emp.id);
        const today = todayByEmp.get(emp.id) || { points: 0, amount: 0 };
        return {
          employeeId: emp.id,
          employeeCode: emp.employeeCode,
          employeeName: `${emp.firstName} ${emp.lastName}`.trim(),
          department: emp.department?.name || '-',
          todayPoints: today.points,
          todayCreditedAmount: today.amount,
          availableBalance: summary.availableBalance,
          availablePoints: summary.availablePoints,
          reservedAmount: summary.pendingWithdrawal,
          withdrawnAmount: summary.totalWithdrawn,
          payrollSettledAmount: summary.includedInSalary,
          totalLifetimeEarned: summary.totalLifetimeEarned,
        };
      }),
    );

    const empMap = new Map(
      employees.map((e) => [e.id, `${e.firstName} ${e.lastName}`.trim()]),
    );

    return {
      success: true,
      data: {
        businessDate: targetDate,
        wallets,
        recentTransactions: recentTxns.map((t) => ({
          ...t,
          employeeName: empMap.get(t.employeeId) || `Emp #${t.employeeId}`,
        })),
      },
    };
  }

  async getRewardNotificationHistory(user: any, customerId?: number | string) {
    const numCustomerId = await this.resolveCustomerId(user, customerId);
    const rows = await this.prisma.notification.findMany({
      where: {
        customerId: numCustomerId,
        type: { in: ['REWARD_WALLET_CREDIT', 'REWARD_WITHDRAWAL', 'DAILY_PERFORMANCE_REPORT'] },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true,
        userId: true,
        title: true,
        message: true,
        type: true,
        isRead: true,
        data: true,
        createdAt: true,
      },
    });
    return { success: true, data: rows };
  }
}
