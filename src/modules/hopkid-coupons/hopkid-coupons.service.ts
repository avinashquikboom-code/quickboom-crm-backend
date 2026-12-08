import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import * as crypto from 'crypto';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../../prisma/prisma.service';
import { isUserSuperAdmin } from '../../common/utils/role.util';
import {
  AssignHopKidCouponDto,
  BulkAssignHopKidCouponsDto,
  BulkGenerateHopKidCouponsDto,
  CancelHopKidCouponDto,
  CashRewardApproveDto,
  CashRewardPayDto,
  CashRewardRequestDto,
  CreateHopKidCouponDto,
  HopKidCouponStatusDto,
  HopKidSyncWebhookDto,
  MarkSentHopKidCouponDto,
  QueryHopKidCouponsDto,
  RedeemHopKidShoppingDto,
  ReverseHopKidOrderDto,
  VerifyHopKidCouponDto,
} from './dto/hopkid-coupon.dto';
import { HopKidCouponPdfService } from './hopkid-coupon-pdf.service';
import { HopKidChannel, HopKidCouponDeliveryService } from './hopkid-coupon-delivery.service';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const TERMINAL_STATUSES = new Set([
  'SHOPPING_REDEEMED',
  'CASH_REWARD_PAID',
  'EXPIRED',
  'CANCELLED',
]);

const SHOPPING_ELIGIBLE_STATUSES = new Set([
  'ASSIGNED',
  'SENT',
  'AVAILABLE',
  'REDEMPTION_REQUESTED',
]);

const STATUS_RANK: Record<string, number> = {
  DRAFT: 1,
  GENERATED: 2,
  ASSIGNED: 3,
  SENT: 4,
  AVAILABLE: 5,
  REDEMPTION_REQUESTED: 6,
  CASH_REWARD_REQUESTED: 6,
  CASH_REWARD_APPROVED: 7,
  SHOPPING_REDEEMED: 10,
  CASH_REWARD_PAID: 10,
  EXPIRED: 10,
  CANCELLED: 10,
};

@Injectable()
export class HopKidCouponsService {
  private readonly logger = new Logger(HopKidCouponsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pdfService: HopKidCouponPdfService,
    @Optional() private readonly delivery?: HopKidCouponDeliveryService,
  ) {}

  private getActorLabel(user?: any, fallback = 'System'): string {
    if (!user) return fallback;
    const full = `${user.firstName || ''} ${user.lastName || ''}`.trim();
    return full || user.email || `User #${user.id}`;
  }

  private canViewChildPii(user?: any): boolean {
    if (!user) return false;
    if (isUserSuperAdmin(user)) return true;
    const roles: string[] = Array.isArray(user?.roles)
      ? user.roles.map((r: any) =>
          String(typeof r === 'string' ? r : r?.name || r?.slug || '').toUpperCase(),
        )
      : [];
    const role = String(user?.role || '').toUpperCase();
    return (
      roles.some((r) => ['ADMIN', 'COMPANY_ADMIN', 'SUPER_ADMIN', 'HR_ADMIN', 'MARKETING_ADMIN'].includes(r)) ||
      ['ADMIN', 'COMPANY_ADMIN', 'SUPER_ADMIN'].includes(role)
    );
  }

  private sanitizeCouponForUser(coupon: any, user?: any) {
    const includePii = this.canViewChildPii(user);
    if (includePii) return coupon;
    return {
      ...coupon,
      childName: coupon.childName ? '*** (Restricted)' : null,
      guardianEmail: coupon.guardianEmail ? '***' : null,
      guardianMobile: coupon.guardianMobile
        ? `${coupon.guardianMobile.slice(0, 2)}******${coupon.guardianMobile.slice(-2)}`
        : null,
    };
  }

  private generateRandomSegment(length = 4): string {
    const bytes = crypto.randomBytes(length);
    let out = '';
    for (let i = 0; i < length; i++) {
      out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
    return out;
  }

  private async generateUniqueCode(): Promise<string> {
    for (let attempt = 0; attempt < 15; attempt++) {
      const code = `HOPKID-${this.generateRandomSegment(4)}-${this.generateRandomSegment(4)}`;
      const existing = await this.prisma.hopKidGiftCoupon.findUnique({
        where: { code },
        select: { id: true },
      });
      if (!existing) return code;
    }
    throw new ConflictException('Unable to allocate unique HopKid coupon code. Please retry.');
  }

  private createRedemptionToken(publicId?: string): { rawToken: string; tokenHash: string } {
    const secret = process.env.HOPKID_QR_SECRET || process.env.JWT_SECRET;
    const rawToken =
      publicId && secret
        ? crypto.createHmac('sha256', secret).update(`hopkid-qr:${publicId}`).digest('hex').slice(0, 48)
        : crypto.randomBytes(24).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    return { rawToken, tokenHash };
  }

  private hashToken(rawToken: string): string {
    return crypto.createHash('sha256').update(rawToken.trim()).digest('hex');
  }

  private buildRedemptionUrl(code: string, rawToken?: string): string {
    const base = (process.env.HOPKID_WEB_URL || 'https://hopkid.in').replace(/\/+$/, '');
    if (rawToken) {
      return `${base}/redeem?token=${encodeURIComponent(rawToken)}`;
    }
    return `${base}/redeem?code=${encodeURIComponent(code)}`;
  }

  private async expireIfNeeded(coupon: any) {
    if (
      coupon &&
      !TERMINAL_STATUSES.has(coupon.status) &&
      new Date(coupon.expiryDate).getTime() < Date.now()
    ) {
      return this.prisma.$transaction(async (tx) => {
        const updated = await tx.hopKidGiftCoupon.update({
          where: { id: coupon.id },
          data: { status: 'EXPIRED', version: { increment: 1 } },
        });
        await tx.hopKidCouponAuditLog.create({
          data: {
            couponId: coupon.id,
            previousStatus: coupon.status,
            newStatus: 'EXPIRED',
            changedByLabel: 'System Expiry Check',
            actionSource: 'SYSTEM_CRON',
            notes: 'Coupon passed expiryDate.',
          },
        });
        await tx.hopKidCouponRecordMirror.updateMany({
          where: { couponId: coupon.id },
          data: { verificationStatus: 'EXPIRED', lastSyncedAt: new Date() },
        });
        return updated;
      });
    }
    return coupon;
  }

  private async upsertMirror(tx: any, coupon: any) {
    await tx.hopKidCouponRecordMirror.upsert({
      where: { couponId: coupon.id },
      create: {
        couponId: coupon.id,
        couponPublicId: coupon.publicId,
        code: coupon.code,
        assignedRecipient: coupon.recipientName || null,
        couponValue: coupon.couponValue,
        validFrom: coupon.issueDate,
        validUntil: coupon.expiryDate,
        redemptionType: coupon.rewardChoice || null,
        redemptionTimestamp: coupon.shoppingRedeemedAt || coupon.cashPaidAt || null,
        redeemedOrderId: coupon.hopkidOrderId || null,
        actualDiscount: coupon.shoppingDiscountApplied || null,
        cashPayoutDetails: coupon.cashPaidAt
          ? {
              payoutAmount: coupon.cashPayoutAmount,
              paymentRef: coupon.cashPaymentRef,
              transactionId: coupon.cashTransactionId,
              paidAt: coupon.cashPaidAt,
            }
          : undefined,
        verificationStatus: coupon.status,
        lastSyncedAt: new Date(),
      },
      update: {
        assignedRecipient: coupon.recipientName || null,
        validFrom: coupon.issueDate,
        validUntil: coupon.expiryDate,
        redemptionType: coupon.rewardChoice || null,
        redemptionTimestamp: coupon.shoppingRedeemedAt || coupon.cashPaidAt || null,
        redeemedOrderId: coupon.hopkidOrderId || null,
        actualDiscount: coupon.shoppingDiscountApplied || null,
        cashPayoutDetails: coupon.cashPaidAt
          ? {
              payoutAmount: coupon.cashPayoutAmount,
              paymentRef: coupon.cashPaymentRef,
              transactionId: coupon.cashTransactionId,
              paidAt: coupon.cashPaidAt,
            }
          : undefined,
        verificationStatus: coupon.status,
        lastSyncedAt: new Date(),
      },
    });
  }

  async getStats(customerId?: number | null) {
    const baseWhere: any = { deletedAt: null };
    if (customerId) baseWhere.customerId = customerId;

    const now = new Date();
    // Auto-mark expired non-terminal coupons
    await this.prisma.hopKidGiftCoupon.updateMany({
      where: {
        ...baseWhere,
        expiryDate: { lt: now },
        status: {
          notIn: ['SHOPPING_REDEEMED', 'CASH_REWARD_PAID', 'EXPIRED', 'CANCELLED'],
        },
      },
      data: { status: 'EXPIRED' },
    });

    const rows = await this.prisma.hopKidGiftCoupon.findMany({
      where: baseWhere,
      select: {
        status: true,
        couponValue: true,
        shoppingDiscountApplied: true,
        cashPayoutAmount: true,
      },
    });

    const countBy = (statuses: string[]) =>
      rows.filter((r) => statuses.includes(r.status)).length;

    const totalCouponsGenerated = rows.length;
    const couponsAssigned = countBy([
      'ASSIGNED',
      'SENT',
      'AVAILABLE',
      'REDEMPTION_REQUESTED',
      'SHOPPING_REDEEMED',
      'CASH_REWARD_REQUESTED',
      'CASH_REWARD_APPROVED',
      'CASH_REWARD_PAID',
    ]);
    const couponsSent = countBy([
      'SENT',
      'AVAILABLE',
      'REDEMPTION_REQUESTED',
      'SHOPPING_REDEEMED',
      'CASH_REWARD_REQUESTED',
      'CASH_REWARD_APPROVED',
      'CASH_REWARD_PAID',
    ]);
    const couponsNotYetUsed = countBy([
      'GENERATED',
      'ASSIGNED',
      'SENT',
      'AVAILABLE',
      'REDEMPTION_REQUESTED',
    ]);
    const couponsRedeemed = countBy(['SHOPPING_REDEEMED', 'CASH_REWARD_PAID']);
    const cashRewardsPending = countBy(['CASH_REWARD_REQUESTED', 'CASH_REWARD_APPROVED']);
    const cashRewardsPaid = countBy(['CASH_REWARD_PAID']);
    const expiredCoupons = countBy(['EXPIRED']);
    const cancelledCoupons = countBy(['CANCELLED']);

    const totalRewardValue = rows
      .filter((r) => r.status !== 'CANCELLED')
      .reduce((acc, r) => acc + Number(r.couponValue || 0), 0);

    const totalShoppingRedemptionValue = rows
      .filter((r) => r.status === 'SHOPPING_REDEEMED')
      .reduce((acc, r) => acc + Number(r.shoppingDiscountApplied || r.couponValue || 0), 0);

    return {
      totalCouponsGenerated,
      couponsAssigned,
      couponsSent,
      couponsNotYetUsed,
      couponsRedeemed,
      cashRewardsPending,
      cashRewardsPaid,
      expiredCoupons,
      cancelledCoupons,
      totalRewardValue,
      totalShoppingRedemptionValue,
    };
  }

  private buildWhere(query: QueryHopKidCouponsDto, customerId?: number | null) {
    const where: any = { deletedAt: null };
    if (customerId) where.customerId = customerId;

    if (query.code?.trim()) {
      where.code = { contains: query.code.trim(), mode: 'insensitive' };
    }
    if (query.recipientName?.trim()) {
      where.recipientName = { contains: query.recipientName.trim(), mode: 'insensitive' };
    }
    if (query.guardianMobile?.trim()) {
      where.guardianMobile = { contains: query.guardianMobile.trim() };
    }
    if (query.activityType) where.activityType = query.activityType;
    if (query.assignedEmployeeId) where.assignedEmployeeId = query.assignedEmployeeId;
    if (query.issuedById) where.issuedById = query.issuedById;
    if (query.status) where.status = query.status;

    if (query.issueDateFrom || query.issueDateTo) {
      where.issueDate = {};
      if (query.issueDateFrom) where.issueDate.gte = new Date(query.issueDateFrom);
      if (query.issueDateTo) where.issueDate.lte = new Date(query.issueDateTo);
    }
    if (query.expiryDateFrom || query.expiryDateTo) {
      where.expiryDate = {};
      if (query.expiryDateFrom) where.expiryDate.gte = new Date(query.expiryDateFrom);
      if (query.expiryDateTo) where.expiryDate.lte = new Date(query.expiryDateTo);
    }

    if (query.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { code: { contains: s, mode: 'insensitive' } },
        { name: { contains: s, mode: 'insensitive' } },
        { recipientName: { contains: s, mode: 'insensitive' } },
        { guardianName: { contains: s, mode: 'insensitive' } },
        { guardianMobile: { contains: s } },
        { activityName: { contains: s, mode: 'insensitive' } },
        { campaignReference: { contains: s, mode: 'insensitive' } },
      ];
    }
    return where;
  }

  async listCoupons(query: QueryHopKidCouponsDto, user?: any, customerId?: number | null) {
    const page = query.page || 1;
    const limit = query.limit || 20;
    const where = this.buildWhere(query, customerId);

    const [total, items] = await Promise.all([
      this.prisma.hopKidGiftCoupon.count({ where }),
      this.prisma.hopKidGiftCoupon.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          issuedBy: { select: { id: true, firstName: true, lastName: true, email: true } },
          approvedBy: { select: { id: true, firstName: true, lastName: true, email: true } },
          assignedEmployee: { select: { id: true, firstName: true, lastName: true, email: true } },
          cashApprovedBy: { select: { id: true, firstName: true, lastName: true } },
          cashProcessedBy: { select: { id: true, firstName: true, lastName: true } },
        },
      }),
    ]);

    return {
      data: items.map((item) => this.sanitizeCouponForUser(item, user)),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  async getCouponByPublicId(publicId: string, user?: any) {
    const coupon = await this.prisma.hopKidGiftCoupon.findFirst({
      where: { publicId, deletedAt: null },
      include: {
        issuedBy: { select: { id: true, firstName: true, lastName: true, email: true } },
        approvedBy: { select: { id: true, firstName: true, lastName: true, email: true } },
        assignedEmployee: { select: { id: true, firstName: true, lastName: true, email: true } },
        cashApprovedBy: { select: { id: true, firstName: true, lastName: true, email: true } },
        cashProcessedBy: { select: { id: true, firstName: true, lastName: true, email: true } },
        auditLogs: { orderBy: { createdAt: 'asc' } },
        syncEvents: { orderBy: { createdAt: 'desc' } },
        hopkidMirror: true,
        deliveries: { orderBy: { channel: 'asc' } },
      },
    });
    if (!coupon) throw new NotFoundException('HopKid gift coupon not found.');
    await this.expireIfNeeded(coupon);
    return this.sanitizeCouponForUser(coupon, user);
  }

  async createCoupon(dto: CreateHopKidCouponDto, user: any, customerId?: number | null) {
    const issueDate = dto.issueDate ? new Date(dto.issueDate) : new Date();
    const expiryDate = new Date(dto.expiryDate);
    if (expiryDate <= issueDate) {
      throw new BadRequestException('Expiry date must be after issue date.');
    }

    const code = await this.generateUniqueCode();
    const { tokenHash } = this.createRedemptionToken();
    const hasRecipient = Boolean(dto.recipientName?.trim() && dto.guardianMobile?.trim());
    const initialStatus = dto.saveAsDraft
      ? 'DRAFT'
      : hasRecipient
        ? 'ASSIGNED'
        : 'GENERATED';

    const retentionDate = new Date(expiryDate);
    retentionDate.setFullYear(retentionDate.getFullYear() + 2);

    const created = await this.prisma.$transaction(async (tx) => {
      const coupon = await tx.hopKidGiftCoupon.create({
        data: {
          code,
          redemptionTokenHash: tokenHash,
          name: dto.name.trim(),
          couponValue: dto.couponValue ?? 1000,
          couponType: (dto.couponType as any) || 'CASH_REWARD_ELIGIBLE',
          status: initialStatus as any,
          recipientName: dto.recipientName?.trim() || null,
          childName: dto.childName?.trim() || null,
          guardianName: dto.guardianName?.trim() || null,
          guardianMobile: dto.guardianMobile?.trim() || null,
          guardianEmail: dto.guardianEmail?.trim() || null,
          guardianConsentRecorded: Boolean(dto.guardianConsentRecorded),
          guardianConsentAt: dto.guardianConsentRecorded ? new Date() : null,
          piiRetentionUntil: retentionDate,
          activityType: (dto.activityType as any) || 'AUDITION',
          activityName: dto.activityName?.trim() || null,
          campaignReference: dto.campaignReference?.trim() || null,
          issueDate,
          expiryDate,
          issuedById: user?.id || null,
          approvedById: user?.id || null,
          assignedEmployeeId: dto.assignedEmployeeId || null,
          assignedAt: hasRecipient ? new Date() : null,
          deliveryMethod: (dto.deliveryMethod as any) || null,
          notes: dto.notes?.trim() || null,
          customerId: customerId || null,
        },
      });

      await tx.hopKidCouponAuditLog.create({
        data: {
          couponId: coupon.id,
          previousStatus: null,
          newStatus: initialStatus as any,
          changedById: user?.id || null,
          changedByLabel: this.getActorLabel(user),
          actionSource: 'ADMIN_PANEL',
          notes: dto.notes?.trim() || 'Coupon generated in Quickboom Admin Panel.',
        },
      });

      await this.upsertMirror(tx, coupon);

      await tx.hopKidCouponSyncEvent.create({
        data: {
          idempotencyKey: `qb-create-${coupon.publicId}`,
          couponId: coupon.id,
          couponPublicId: coupon.publicId,
          direction: 'QUICKBOOM_TO_HOPKID',
          eventType: 'COUPON_ISSUED',
          payload: {
            publicId: coupon.publicId,
            code: coupon.code,
            couponValue: coupon.couponValue,
            status: coupon.status,
          },
          status: 'PROCESSED',
          attempts: 1,
          processedAt: new Date(),
        },
      });

      return coupon;
    });

    this.autoDeliver(created.publicId, user);
    return this.getCouponByPublicId(created.publicId, user);
  }

  async bulkGenerate(dto: BulkGenerateHopKidCouponsDto, user: any, customerId?: number | null) {
    const created: any[] = [];
    for (let i = 0; i < dto.count; i++) {
      const coupon = await this.createCoupon(
        {
          name: dto.name,
          couponValue: dto.couponValue ?? 1000,
          couponType: dto.couponType,
          activityType: dto.activityType,
          activityName: dto.activityName,
          campaignReference: dto.campaignReference,
          issueDate: dto.issueDate,
          expiryDate: dto.expiryDate,
          assignedEmployeeId: dto.assignedEmployeeId,
          notes: dto.notes,
        },
        user,
        customerId,
      );
      created.push(coupon);
    }
    return { count: created.length, coupons: created };
  }

  async assignCoupon(publicId: string, dto: AssignHopKidCouponDto, user: any) {
    const existing = await this.prisma.hopKidGiftCoupon.findFirst({
      where: { publicId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('HopKid gift coupon not found.');
    await this.expireIfNeeded(existing);

    if (TERMINAL_STATUSES.has(existing.status)) {
      throw new BadRequestException(`Cannot assign coupon in status ${existing.status}.`);
    }
    if (existing.rewardChoice) {
      throw new BadRequestException('Cannot reassign a coupon after reward selection.');
    }

    const nextStatus = dto.markAsSent ? 'SENT' : 'ASSIGNED';
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.hopKidGiftCoupon.update({
        where: { id: existing.id },
        data: {
          recipientName: dto.recipientName.trim(),
          childName: dto.childName?.trim() ?? existing.childName,
          guardianName: dto.guardianName?.trim() ?? existing.guardianName,
          guardianMobile: dto.guardianMobile.trim(),
          guardianEmail: dto.guardianEmail?.trim() ?? existing.guardianEmail,
          guardianConsentRecorded:
            dto.guardianConsentRecorded ?? existing.guardianConsentRecorded,
          guardianConsentAt:
            dto.guardianConsentRecorded && !existing.guardianConsentAt
              ? now
              : existing.guardianConsentAt,
          assignedEmployeeId: dto.assignedEmployeeId ?? existing.assignedEmployeeId,
          approvedById: existing.approvedById ?? user?.id ?? null,
          assignedAt: now,
          deliveryMethod: (dto.deliveryMethod as any) ?? existing.deliveryMethod,
          sentAt: dto.markAsSent ? now : existing.sentAt,
          status: nextStatus as any,
          version: { increment: 1 },
        },
      });

      await tx.hopKidCouponAuditLog.create({
        data: {
          couponId: existing.id,
          previousStatus: existing.status,
          newStatus: nextStatus as any,
          changedById: user?.id || null,
          changedByLabel: this.getActorLabel(user),
          actionSource: 'ADMIN_PANEL',
          notes:
            dto.notes?.trim() ||
            `Assigned to ${dto.recipientName.trim()} (${dto.guardianMobile.trim()})`,
        },
      });

      await this.upsertMirror(tx, updated);
    });

    this.autoDeliver(publicId, user);
    return this.getCouponByPublicId(publicId, user);
  }

  async bulkAssign(dto: BulkAssignHopKidCouponsDto, user: any) {
    const results: any[] = [];
    for (const item of dto.assignments) {
      results.push(await this.assignCoupon(item.publicId, item, user));
    }
    return { count: results.length, coupons: results };
  }

  async markSent(publicId: string, dto: MarkSentHopKidCouponDto, user: any) {
    const existing = await this.prisma.hopKidGiftCoupon.findFirst({
      where: { publicId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('HopKid gift coupon not found.');
    if (TERMINAL_STATUSES.has(existing.status)) {
      throw new BadRequestException(`Cannot mark sent in status ${existing.status}.`);
    }

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.hopKidGiftCoupon.update({
        where: { id: existing.id },
        data: {
          deliveryMethod: dto.deliveryMethod as any,
          sentAt: new Date(),
          status: 'SENT',
          version: { increment: 1 },
        },
      });
      await tx.hopKidCouponAuditLog.create({
        data: {
          couponId: existing.id,
          previousStatus: existing.status,
          newStatus: 'SENT',
          changedById: user?.id || null,
          changedByLabel: this.getActorLabel(user),
          actionSource: 'ADMIN_PANEL',
          notes: dto.notes?.trim() || `Sent via ${dto.deliveryMethod}`,
        },
      });
      await this.upsertMirror(tx, updated);
    });

    return this.getCouponByPublicId(publicId, user);
  }

  async cancelCoupon(publicId: string, dto: CancelHopKidCouponDto, user: any) {
    const existing = await this.prisma.hopKidGiftCoupon.findFirst({
      where: { publicId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('HopKid gift coupon not found.');
    if (['SHOPPING_REDEEMED', 'CASH_REWARD_PAID'].includes(existing.status)) {
      throw new BadRequestException('Redeemed or paid coupons cannot be cancelled.');
    }

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.hopKidGiftCoupon.update({
        where: { id: existing.id },
        data: { status: 'CANCELLED', version: { increment: 1 } },
      });
      await tx.hopKidCouponAuditLog.create({
        data: {
          couponId: existing.id,
          previousStatus: existing.status,
          newStatus: 'CANCELLED',
          changedById: user?.id || null,
          changedByLabel: this.getActorLabel(user),
          actionSource: 'ADMIN_PANEL',
          notes: dto.reason?.trim() || 'Coupon cancelled by Admin.',
        },
      });
      await this.upsertMirror(tx, updated);
    });

    return this.getCouponByPublicId(publicId, user);
  }

  /** Sends or retries the PDF for an existing coupon; never creates another coupon. */
  async deliverCoupon(publicId: string, channels: HopKidChannel[], user?: any) {
    const coupon = await this.prisma.hopKidGiftCoupon.findFirst({ where: { publicId, deletedAt: null } });
    if (!coupon) throw new NotFoundException('HopKid gift coupon not found.');
    if (coupon.status === 'DRAFT' || TERMINAL_STATUSES.has(coupon.status) || coupon.expiryDate < new Date()) {
      throw new BadRequestException('This coupon cannot be sent in its current status.');
    }
    const pdf = await this.generatePdfBuffer(publicId, user);
    await this.delivery?.deliver(coupon, pdf, channels, user);
    return this.getCouponByPublicId(publicId, user);
  }

  /** Runs in the background so creation never waits for, or fails with, a provider. */
  private autoDeliver(publicId: string, user?: any) {
    if (!this.delivery) return;
    void (async () => {
      const coupon = await this.prisma.hopKidGiftCoupon.findFirst({ where: { publicId, deletedAt: null } });
      if (!coupon || coupon.status !== 'ASSIGNED') return;
      await this.deliverCoupon(publicId, ['WHATSAPP', 'EMAIL'], user);
    })().catch((err) => this.logger.error(`[HOPKID_DELIVERY] ${publicId}: ${err?.message}`));
  }

  async generatePdfBuffer(publicId: string, user?: any): Promise<{ filename: string; buffer: Buffer }> {
    const coupon = await this.prisma.hopKidGiftCoupon.findFirst({
      where: { publicId, deletedAt: null },
    });
    if (!coupon) throw new NotFoundException('HopKid gift coupon not found.');

    // Opaque QR token (no PII or sequential ID). It is stable per coupon so that copies
    // already emailed, sent or printed stay valid when the PDF is generated again.
    const { rawToken, tokenHash } = this.createRedemptionToken(coupon.publicId);
    await this.prisma.hopKidGiftCoupon.update({
      where: { id: coupon.id },
      data: { redemptionTokenHash: tokenHash },
    });

    const buffer = await this.pdfService.generateCouponPdf({
      publicId: coupon.publicId,
      code: coupon.code,
      name: coupon.name,
      couponValue: coupon.couponValue,
      recipientName: coupon.recipientName || 'HopKid Participant',
      guardianMobile: coupon.guardianMobile || 'Registered Guardian',
      issueDate: coupon.issueDate,
      expiryDate: coupon.expiryDate,
      activityType: coupon.activityType,
      activityName: coupon.activityName,
      redemptionUrl: this.buildRedemptionUrl(coupon.code, rawToken),
      status: coupon.status,
    });

    await this.prisma.hopKidCouponAuditLog.create({
      data: {
        couponId: coupon.id,
        previousStatus: coupon.status,
        newStatus: coupon.status,
        changedById: user?.id || null,
        changedByLabel: this.getActorLabel(user),
        actionSource: 'ADMIN_PANEL',
        notes: 'Printable coupon PDF generated.',
      },
    });

    return {
      filename: `${coupon.code}.pdf`,
      buffer,
    };
  }

  // ==========================================
  // PHASE 5: Cash Reward Workflow (Mutually Exclusive with Shopping)
  // ==========================================

  async requestCashRewardByCodeOrToken(dto: {
    code?: string;
    token?: string;
    guardianMobile: string;
    notes?: string;
  }) {
    if (!dto.guardianMobile?.trim()) {
      throw new BadRequestException('Guardian mobile number is required for cash reward request.');
    }
    const found = await this.findCouponByCodeOrToken(dto.code, dto.token);
    return this.requestCashReward(found.publicId, {
      guardianMobile: dto.guardianMobile,
      notes: dto.notes,
    });
  }

  async requestCashReward(publicId: string, dto: CashRewardRequestDto, user?: any) {
    const coupon = await this.prisma.hopKidGiftCoupon.findFirst({
      where: { publicId, deletedAt: null },
    });
    if (!coupon) throw new NotFoundException('HopKid gift coupon not found.');
    const current = await this.expireIfNeeded(coupon);

    if (current.couponType === 'SHOPPING_GIFT') {
      throw new BadRequestException('This coupon is restricted to HopKid shopping only.');
    }
    if (current.rewardChoice === 'SHOPPING' || current.status === 'SHOPPING_REDEEMED') {
      throw new ConflictException(
        'Coupon was already redeemed for shopping. Cash reward cannot be requested.',
      );
    }
    if (TERMINAL_STATUSES.has(current.status)) {
      throw new BadRequestException(`Coupon in status ${current.status} cannot request cash.`);
    }
    if (!current.recipientName || !current.guardianMobile) {
      throw new BadRequestException('Coupon must be assigned to a recipient & guardian first.');
    }
    if (
      dto.guardianMobile?.trim() &&
      dto.guardianMobile.replace(/\D/g, '').slice(-10) !==
        current.guardianMobile.replace(/\D/g, '').slice(-10)
    ) {
      throw new ForbiddenException('Guardian mobile verification failed.');
    }

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.hopKidGiftCoupon.update({
        where: { id: current.id },
        data: {
          status: 'CASH_REWARD_REQUESTED',
          rewardChoice: 'CASH',
          cashRequestedAt: new Date(),
          cashPayoutAmount: current.couponValue,
          version: { increment: 1 },
        },
      });
      await tx.hopKidCouponAuditLog.create({
        data: {
          couponId: current.id,
          previousStatus: current.status,
          newStatus: 'CASH_REWARD_REQUESTED',
          changedById: user?.id || null,
          changedByLabel: this.getActorLabel(user, 'Recipient/Guardian'),
          actionSource: user ? 'ADMIN_PANEL' : 'HOPKID_WEB',
          notes: dto.notes?.trim() || 'Cash reward requested instead of shopping.',
        },
      });
      await this.upsertMirror(tx, updated);
    });

    return this.getCouponByPublicId(publicId, user);
  }

  async approveCashReward(publicId: string, dto: CashRewardApproveDto, user: any) {
    if (!this.canViewChildPii(user)) {
      throw new ForbiddenException('Only authorized Admins can approve cash rewards.');
    }
    const coupon = await this.prisma.hopKidGiftCoupon.findFirst({
      where: { publicId, deletedAt: null },
    });
    if (!coupon) throw new NotFoundException('HopKid gift coupon not found.');
    if (coupon.status !== 'CASH_REWARD_REQUESTED') {
      throw new BadRequestException(
        `Cash reward can only be approved from CASH_REWARD_REQUESTED (current: ${coupon.status}).`,
      );
    }
    if (coupon.rewardChoice === 'SHOPPING') {
      throw new ConflictException('Coupon already locked for shopping.');
    }

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.hopKidGiftCoupon.update({
        where: { id: coupon.id },
        data: {
          status: 'CASH_REWARD_APPROVED',
          cashApprovedById: user.id,
          cashApprovedAt: new Date(),
          version: { increment: 1 },
        },
      });
      await tx.hopKidCouponAuditLog.create({
        data: {
          couponId: coupon.id,
          previousStatus: coupon.status,
          newStatus: 'CASH_REWARD_APPROVED',
          changedById: user.id,
          changedByLabel: this.getActorLabel(user),
          actionSource: 'ADMIN_PANEL',
          notes: dto.notes?.trim() || 'Cash reward approved by Admin.',
        },
      });
      await this.upsertMirror(tx, updated);
    });

    return this.getCouponByPublicId(publicId, user);
  }

  async payCashReward(publicId: string, dto: CashRewardPayDto, user: any) {
    if (!this.canViewChildPii(user)) {
      throw new ForbiddenException('Only authorized Admins can confirm cash payouts.');
    }
    const coupon = await this.prisma.hopKidGiftCoupon.findFirst({
      where: { publicId, deletedAt: null },
    });
    if (!coupon) throw new NotFoundException('HopKid gift coupon not found.');
    if (coupon.status !== 'CASH_REWARD_APPROVED') {
      throw new BadRequestException(
        `Cash payout requires CASH_REWARD_APPROVED status (current: ${coupon.status}).`,
      );
    }
    if (coupon.rewardChoice === 'SHOPPING') {
      throw new ConflictException('Coupon was already redeemed for shopping.');
    }

    const payoutAmount = dto.payoutAmount ?? coupon.couponValue;
    const paidAt = dto.payoutDate ? new Date(dto.payoutDate) : new Date();

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.hopKidGiftCoupon.update({
        where: { id: coupon.id },
        data: {
          status: 'CASH_REWARD_PAID',
          rewardChoice: 'CASH',
          cashPayoutAmount: payoutAmount,
          cashPaymentRef: dto.cashPaymentRef.trim(),
          cashTransactionId: dto.cashTransactionId.trim(),
          cashPaidAt: paidAt,
          cashProcessedById: user.id,
          version: { increment: 1 },
        },
      });
      await tx.hopKidCouponAuditLog.create({
        data: {
          couponId: coupon.id,
          previousStatus: coupon.status,
          newStatus: 'CASH_REWARD_PAID',
          changedById: user.id,
          changedByLabel: this.getActorLabel(user),
          actionSource: 'ADMIN_PANEL',
          referenceId: dto.cashTransactionId.trim(),
          notes:
            dto.notes?.trim() ||
            `Paid ₹${payoutAmount} (Ref: ${dto.cashPaymentRef.trim()}, Txn: ${dto.cashTransactionId.trim()})`,
        },
      });
      await this.upsertMirror(tx, updated);
      await tx.hopKidCouponSyncEvent.create({
        data: {
          idempotencyKey: `qb-cash-paid-${coupon.publicId}-${dto.cashTransactionId.trim()}`,
          couponId: coupon.id,
          couponPublicId: coupon.publicId,
          direction: 'QUICKBOOM_TO_HOPKID',
          eventType: 'CASH_REWARD_PAID',
          payload: {
            publicId: coupon.publicId,
            payoutAmount,
            paymentRef: dto.cashPaymentRef.trim(),
            transactionId: dto.cashTransactionId.trim(),
            paidAt,
          },
          status: 'PROCESSED',
          attempts: 1,
          processedAt: new Date(),
        },
      });
    });

    return this.getCouponByPublicId(publicId, user);
  }

  // ==========================================
  // PHASE 4 & 6: HopKid Ecommerce Verification, Redemption, Reversal & Sync
  // ==========================================

  private async findCouponByCodeOrToken(code?: string, token?: string) {
    if (!code?.trim() && !token?.trim()) {
      throw new BadRequestException('Provide a coupon code or redemption token.');
    }
    if (token?.trim()) {
      const tokenHash = this.hashToken(token);
      const byToken = await this.prisma.hopKidGiftCoupon.findFirst({
        where: { redemptionTokenHash: tokenHash, deletedAt: null },
      });
      if (byToken) return byToken;
    }
    if (code?.trim()) {
      const normalized = code.trim().toUpperCase();
      const byCode = await this.prisma.hopKidGiftCoupon.findFirst({
        where: { code: normalized, deletedAt: null },
      });
      if (byCode) return byCode;
    }
    throw new NotFoundException('Invalid HopKid gift coupon.');
  }

  async verifyForEcommerce(dto: VerifyHopKidCouponDto) {
    const found = await this.findCouponByCodeOrToken(dto.code, dto.token);
    const coupon = await this.expireIfNeeded(found);

    if (coupon.status === 'EXPIRED') {
      throw new BadRequestException('This HopKid gift coupon has expired.');
    }
    if (coupon.status === 'CANCELLED') {
      throw new BadRequestException('This HopKid gift coupon has been cancelled.');
    }
    if (coupon.status === 'SHOPPING_REDEEMED' || coupon.rewardChoice === 'SHOPPING') {
      throw new ConflictException('This HopKid gift coupon has already been redeemed.');
    }
    if (
      ['CASH_REWARD_REQUESTED', 'CASH_REWARD_APPROVED', 'CASH_REWARD_PAID'].includes(
        coupon.status,
      ) ||
      coupon.rewardChoice === 'CASH'
    ) {
      throw new ConflictException(
        'This coupon is locked for a ₹1,000 cash reward and cannot be used for shopping.',
      );
    }
    if (!SHOPPING_ELIGIBLE_STATUSES.has(coupon.status)) {
      throw new BadRequestException(
        `Coupon must be assigned before redemption (current status: ${coupon.status}).`,
      );
    }
    if (
      dto.guardianMobile?.trim() &&
      coupon.guardianMobile &&
      dto.guardianMobile.replace(/\D/g, '').slice(-10) !==
        coupon.guardianMobile.replace(/\D/g, '').slice(-10)
    ) {
      throw new ForbiddenException('Recipient guardian mobile does not match this coupon.');
    }

    return {
      valid: true,
      publicId: coupon.publicId,
      code: coupon.code,
      name: coupon.name,
      benefitAmount: coupon.couponValue,
      currency: coupon.currency,
      recipientName: coupon.recipientName,
      expiryDate: coupon.expiryDate,
      status: coupon.status,
    };
  }

  async redeemForShopping(dto: RedeemHopKidShoppingDto) {
    if (dto.orderConfirmed === false) {
      throw new BadRequestException(
        'Coupon can only be marked redeemed after order confirmation/payment.',
      );
    }

    // Idempotency check if orderId was already processed
    const alreadyForOrder = await this.prisma.hopKidGiftCoupon.findFirst({
      where: { hopkidOrderId: dto.orderId.trim(), deletedAt: null },
    });
    if (alreadyForOrder) {
      return {
        redeemed: true,
        idempotent: true,
        publicId: alreadyForOrder.publicId,
        code: alreadyForOrder.code,
        orderId: alreadyForOrder.hopkidOrderId,
        discountApplied: alreadyForOrder.shoppingDiscountApplied,
        redemptionRef: alreadyForOrder.hopkidRedemptionRef,
        status: alreadyForOrder.status,
      };
    }

    const preview = await this.verifyForEcommerce({
      code: dto.code,
      token: dto.token,
      guardianMobile: dto.guardianMobile,
    });

    const serverDiscount = Math.min(Number(preview.benefitAmount), Number(dto.orderSubtotal));
    const redemptionRef = `HK-RED-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const now = new Date();
    const idempotencyKey =
      dto.idempotencyKey?.trim() || `hopkid-redeem-${preview.publicId}-${dto.orderId.trim()}`;

    const redeemed = await this.prisma.$transaction(async (tx) => {
      // Atomic conditional update prevents concurrent double-redemption
      const updateResult = await tx.hopKidGiftCoupon.updateMany({
        where: {
          publicId: preview.publicId,
          rewardChoice: null,
          status: { in: ['ASSIGNED', 'SENT', 'AVAILABLE', 'REDEMPTION_REQUESTED'] },
          expiryDate: { gte: now },
        },
        data: {
          status: 'SHOPPING_REDEEMED',
          rewardChoice: 'SHOPPING',
          hopkidRedemptionRef: redemptionRef,
          hopkidOrderId: dto.orderId.trim(),
          shoppingDiscountApplied: serverDiscount,
          shoppingRedeemedAt: now,
          version: { increment: 1 },
        },
      });

      if (updateResult.count !== 1) {
        throw new ConflictException('Coupon was already redeemed, locked, or expired.');
      }

      const updated = await tx.hopKidGiftCoupon.findUniqueOrThrow({
        where: { publicId: preview.publicId },
      });

      await tx.hopKidCouponAuditLog.create({
        data: {
          couponId: updated.id,
          previousStatus: preview.status as any,
          newStatus: 'SHOPPING_REDEEMED',
          changedByLabel: 'HopKid Ecommerce Checkout',
          actionSource: 'HOPKID_WEB',
          referenceId: dto.orderId.trim(),
          notes: `Redeemed ₹${serverDiscount} on HopKid order ${dto.orderId.trim()}`,
        },
      });

      await this.upsertMirror(tx, updated);

      await tx.hopKidCouponSyncEvent.upsert({
        where: { idempotencyKey },
        create: {
          idempotencyKey,
          couponId: updated.id,
          couponPublicId: updated.publicId,
          direction: 'HOPKID_TO_QUICKBOOM',
          eventType: 'SHOPPING_REDEEMED',
          payload: {
            orderId: dto.orderId.trim(),
            discountApplied: serverDiscount,
            redemptionRef,
          },
          status: 'PROCESSED',
          attempts: 1,
          processedAt: now,
        },
        update: {},
      });

      return updated;
    });

    return {
      redeemed: true,
      idempotent: false,
      publicId: redeemed.publicId,
      code: redeemed.code,
      orderId: redeemed.hopkidOrderId,
      discountApplied: redeemed.shoppingDiscountApplied,
      redemptionRef: redeemed.hopkidRedemptionRef,
      status: redeemed.status,
    };
  }

  async reverseOrderRedemption(orderId: string, dto: ReverseHopKidOrderDto, user?: any) {
    if (!dto.orderCancelledOrRefunded) {
      throw new BadRequestException(
        'Cannot reverse coupon unless order cancellation or refund is confirmed.',
      );
    }
    const coupon = await this.prisma.hopKidGiftCoupon.findFirst({
      where: { hopkidOrderId: orderId.trim(), deletedAt: null },
    });
    if (!coupon) throw new NotFoundException('No coupon found for this HopKid order.');
    if (coupon.status !== 'SHOPPING_REDEEMED') {
      throw new BadRequestException(`Coupon is not in SHOPPING_REDEEMED state (${coupon.status}).`);
    }

    const isExpired = new Date(coupon.expiryDate).getTime() < Date.now();
    const restoredStatus = isExpired ? 'EXPIRED' : 'AVAILABLE';

    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.hopKidGiftCoupon.update({
        where: { id: coupon.id },
        data: {
          status: restoredStatus as any,
          rewardChoice: null,
          hopkidOrderId: null,
          hopkidRedemptionRef: null,
          shoppingDiscountApplied: null,
          orderReversedAt: new Date(),
          version: { increment: 1 },
        },
      });
      await tx.hopKidCouponAuditLog.create({
        data: {
          couponId: coupon.id,
          previousStatus: 'SHOPPING_REDEEMED',
          newStatus: restoredStatus as any,
          changedById: user?.id || null,
          changedByLabel: this.getActorLabel(user, 'HopKid Order Reversal'),
          actionSource: 'SYNC_WEBHOOK',
          referenceId: orderId.trim(),
          notes:
            dto.reason?.trim() ||
            `Order ${orderId.trim()} cancelled/refunded; coupon restored to ${restoredStatus}.`,
        },
      });
      await this.upsertMirror(tx, updated);
    });

    return this.getCouponByPublicId(coupon.publicId, user);
  }

  async processSyncWebhook(dto: HopKidSyncWebhookDto) {
    const existingEvent = await this.prisma.hopKidCouponSyncEvent.findUnique({
      where: { idempotencyKey: dto.idempotencyKey },
    });
    if (existingEvent && existingEvent.status === 'PROCESSED') {
      return { ok: true, deduplicated: true, eventId: existingEvent.id };
    }

    const coupon = await this.prisma.hopKidGiftCoupon.findFirst({
      where: { publicId: dto.couponPublicId, deletedAt: null },
    });
    if (!coupon) throw new NotFoundException('HopKid gift coupon not found.');

    // Never overwrite a confirmed redemption or older/higher-rank terminal status
    const incomingStatus = dto.status || coupon.status;
    if (
      TERMINAL_STATUSES.has(coupon.status) &&
      (STATUS_RANK[incomingStatus] || 0) < (STATUS_RANK[coupon.status] || 0)
    ) {
      const event = await this.prisma.hopKidCouponSyncEvent.upsert({
        where: { idempotencyKey: dto.idempotencyKey },
        create: {
          idempotencyKey: dto.idempotencyKey,
          couponId: coupon.id,
          couponPublicId: coupon.publicId,
          direction: 'HOPKID_TO_QUICKBOOM',
          eventType: dto.eventType,
          payload: dto as any,
          status: 'PROCESSED',
          attempts: 1,
          lastError: 'Ignored out-of-order older status over terminal status.',
          processedAt: new Date(),
        },
        update: {
          status: 'PROCESSED',
          attempts: { increment: 1 },
          processedAt: new Date(),
        },
      });
      return { ok: true, ignoredOlderStatus: true, eventId: event.id };
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.hopKidGiftCoupon.update({
        where: { id: coupon.id },
        data: {
          status: incomingStatus as any,
          hopkidOrderId: dto.orderId ?? coupon.hopkidOrderId,
          shoppingDiscountApplied: dto.discountApplied ?? coupon.shoppingDiscountApplied,
          hopkidRedemptionRef: dto.redemptionRef ?? coupon.hopkidRedemptionRef,
          version: { increment: 1 },
        },
      });
      await tx.hopKidCouponAuditLog.create({
        data: {
          couponId: coupon.id,
          previousStatus: coupon.status,
          newStatus: incomingStatus as any,
          changedByLabel: 'HopKid Sync Webhook',
          actionSource: 'SYNC_WEBHOOK',
          referenceId: dto.orderId || dto.redemptionRef || dto.idempotencyKey,
          notes: dto.notes || `Webhook event: ${dto.eventType}`,
        },
      });
      await this.upsertMirror(tx, updated);
      return tx.hopKidCouponSyncEvent.upsert({
        where: { idempotencyKey: dto.idempotencyKey },
        create: {
          idempotencyKey: dto.idempotencyKey,
          couponId: coupon.id,
          couponPublicId: coupon.publicId,
          direction: 'HOPKID_TO_QUICKBOOM',
          eventType: dto.eventType,
          payload: dto as any,
          status: 'PROCESSED',
          attempts: 1,
          processedAt: new Date(),
        },
        update: {
          status: 'PROCESSED',
          attempts: { increment: 1 },
          processedAt: new Date(),
        },
      });
    });

    return { ok: true, deduplicated: false, eventId: result.id };
  }

  async retrySyncEvent(eventId: number, user: any) {
    const event = await this.prisma.hopKidCouponSyncEvent.findUnique({
      where: { id: eventId },
      include: { coupon: true },
    });
    if (!event) throw new NotFoundException('Sync event not found.');

    const updated = await this.prisma.$transaction(async (tx) => {
      await this.upsertMirror(tx, event.coupon);
      return tx.hopKidCouponSyncEvent.update({
        where: { id: eventId },
        data: {
          status: 'PROCESSED',
          attempts: { increment: 1 },
          lastError: null,
          processedAt: new Date(),
        },
      });
    });

    await this.prisma.hopKidCouponAuditLog.create({
      data: {
        couponId: event.couponId,
        previousStatus: event.coupon.status,
        newStatus: event.coupon.status,
        changedById: user?.id || null,
        changedByLabel: this.getActorLabel(user),
        actionSource: 'ADMIN_PANEL',
        referenceId: event.idempotencyKey,
        notes: `Retried sync event #${eventId}.`,
      },
    });

    return updated;
  }

  // ==========================================
  // PHASE 7: Export CSV / Excel (RBAC-gated)
  // ==========================================

  async exportCoupons(
    query: QueryHopKidCouponsDto,
    format: 'csv' | 'xlsx',
    user: any,
    customerId?: number | null,
  ): Promise<{ filename: string; contentType: string; buffer: Buffer }> {
    const where = this.buildWhere(query, customerId);
    const rows = await this.prisma.hopKidGiftCoupon.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 5000,
      include: {
        issuedBy: { select: { firstName: true, lastName: true } },
        assignedEmployee: { select: { firstName: true, lastName: true } },
      },
    });

    const sanitized = rows.map((r) => this.sanitizeCouponForUser(r, user));
    const headers = [
      'Public ID',
      'Coupon Code',
      'Coupon Name',
      'Value (INR)',
      'Type',
      'Status',
      'Reward Choice',
      'Recipient Name',
      'Child Name',
      'Guardian Name',
      'Guardian Mobile',
      'Activity Type',
      'Activity Name',
      'Campaign Ref',
      'Issue Date',
      'Expiry Date',
      'Issued By',
      'Assigned Employee',
      'HopKid Order ID',
      'Shopping Discount',
      'Cash Payment Ref',
      'Cash Transaction ID',
    ];

    const dataRows = sanitized.map((r) => [
      r.publicId,
      r.code,
      r.name,
      r.couponValue,
      r.couponType,
      r.status,
      r.rewardChoice || '',
      r.recipientName || '',
      r.childName || '',
      r.guardianName || '',
      r.guardianMobile || '',
      r.activityType,
      r.activityName || '',
      r.campaignReference || '',
      r.issueDate ? new Date(r.issueDate).toISOString().slice(0, 10) : '',
      r.expiryDate ? new Date(r.expiryDate).toISOString().slice(0, 10) : '',
      r.issuedBy ? `${r.issuedBy.firstName} ${r.issuedBy.lastName}`.trim() : '',
      r.assignedEmployee
        ? `${r.assignedEmployee.firstName} ${r.assignedEmployee.lastName}`.trim()
        : '',
      r.hopkidOrderId || '',
      r.shoppingDiscountApplied ?? '',
      r.cashPaymentRef || '',
      r.cashTransactionId || '',
    ]);

    if (format === 'csv') {
      const escape = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const csv = [headers.map(escape).join(','), ...dataRows.map((row) => row.map(escape).join(','))].join('\n');
      return {
        filename: `hopkid-coupons-${Date.now()}.csv`,
        contentType: 'text/csv; charset=utf-8',
        buffer: Buffer.from(csv, 'utf8'),
      };
    }

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('HopKid Gift Coupons');
    sheet.addRow(headers);
    dataRows.forEach((row) => sheet.addRow(row));
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    return {
      filename: `hopkid-coupons-${Date.now()}.xlsx`,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer,
    };
  }
}
