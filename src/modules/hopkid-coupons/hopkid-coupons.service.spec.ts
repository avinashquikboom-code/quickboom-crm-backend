import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { HopKidCouponsService } from './hopkid-coupons.service';
import { HopKidCouponPdfService } from './hopkid-coupon-pdf.service';

describe('HopKidCouponsService', () => {
  let service: HopKidCouponsService;
  let pdfService: HopKidCouponPdfService;
  let prisma: any;

  const adminUser = {
    id: 1,
    firstName: 'Aarav',
    lastName: 'Admin',
    email: 'admin@quickboom.in',
    role: 'SUPER_ADMIN',
    roles: ['SUPER_ADMIN'],
  };

  const employeeUser = {
    id: 2,
    firstName: 'Riya',
    lastName: 'Staff',
    email: 'riya@quickboom.in',
    role: 'EMPLOYEE',
    roles: ['EMPLOYEE'],
  };

  const makeCouponRecord = (overrides: Record<string, any> = {}) => ({
    id: 10,
    publicId: 'pub-uuid-10',
    code: 'HOPKID-AB34-CD56',
    redemptionTokenHash: 'hash-123',
    name: 'HopKid Summer Audition Reward',
    couponValue: 1000,
    currency: 'INR',
    couponType: 'CASH_REWARD_ELIGIBLE',
    status: 'ASSIGNED',
    rewardChoice: null,
    recipientName: 'Ananya Sharma',
    childName: 'Ananya Sharma',
    guardianName: 'Priya Sharma',
    guardianMobile: '9876543210',
    guardianEmail: 'priya@example.com',
    guardianConsentRecorded: true,
    activityType: 'AUDITION',
    activityName: 'Kids Fashion Audition 2026',
    campaignReference: 'HK-AUD-26',
    issueDate: new Date('2026-12-01T00:00:00Z'),
    expiryDate: new Date('2027-06-01T00:00:00Z'),
    issuedById: 1,
    approvedById: 1,
    assignedEmployeeId: 2,
    assignedAt: new Date('2026-12-01T01:00:00Z'),
    deliveryMethod: 'WHATSAPP',
    sentAt: null,
    hopkidRedemptionRef: null,
    hopkidOrderId: null,
    shoppingDiscountApplied: null,
    shoppingRedeemedAt: null,
    cashRequestedAt: null,
    cashApprovedById: null,
    cashApprovedAt: null,
    cashPayoutAmount: null,
    cashPaymentRef: null,
    cashTransactionId: null,
    cashPaidAt: null,
    cashProcessedById: null,
    version: 1,
    deletedAt: null,
    auditLogs: [],
    syncEvents: [],
    hopkidMirror: null,
    ...overrides,
  });

  beforeEach(() => {
    prisma = {
      hopKidGiftCoupon: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      hopKidCouponAuditLog: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      hopKidCouponSyncEvent: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({ id: 1 }),
        update: jest.fn().mockResolvedValue({ id: 1, status: 'PROCESSED' }),
      },
      hopKidCouponRecordMirror: {
        upsert: jest.fn().mockResolvedValue({ id: 1 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(async (fn) => fn(prisma)),
    };
    pdfService = new HopKidCouponPdfService();
    service = new HopKidCouponsService(prisma, pdfService);
  });

  it('generates unpredictable HOPKID-XXXX-XXXX code and creates coupon + audit + mirror', async () => {
    const created = makeCouponRecord({ status: 'GENERATED', recipientName: null });
    prisma.hopKidGiftCoupon.create.mockResolvedValue(created);
    prisma.hopKidGiftCoupon.findFirst.mockResolvedValue(created);

    const res = await service.createCoupon(
      {
        name: 'Audition Reward',
        expiryDate: '2027-06-01T00:00:00.000Z',
        activityType: 'AUDITION' as any,
      },
      adminUser,
    );

    expect(prisma.hopKidGiftCoupon.create).toHaveBeenCalledTimes(1);
    const codeArg = prisma.hopKidGiftCoupon.create.mock.calls[0][0].data.code;
    expect(codeArg).toMatch(/^HOPKID-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(prisma.hopKidCouponAuditLog.create).toHaveBeenCalledTimes(1);
    expect(prisma.hopKidCouponRecordMirror.upsert).toHaveBeenCalledTimes(1);
    expect(res.publicId).toBe(created.publicId);
  });

  it('generates a printable PDF buffer using actual coupon data and no child PII in QR URL', async () => {
    const coupon = makeCouponRecord();
    prisma.hopKidGiftCoupon.findFirst.mockResolvedValue(coupon);
    prisma.hopKidGiftCoupon.update.mockResolvedValue(coupon);

    const spy = jest.spyOn(pdfService, 'generateCouponPdf');
    const result = await service.generatePdfBuffer(coupon.publicId, adminUser);

    expect(result.filename).toBe('HOPKID-AB34-CD56.pdf');
    expect(Buffer.isBuffer(result.buffer)).toBe(true);
    expect(result.buffer.subarray(0, 4).toString()).toBe('%PDF');
    const pdfData = spy.mock.calls[0][0];
    expect(pdfData.redemptionUrl).toContain('token=');
    expect(pdfData.redemptionUrl).not.toContain('Ananya');
    expect(pdfData.redemptionUrl).not.toContain('9876543210');
  });

  it('redeems ₹1,000 shopping coupon atomically and rejects double redemption', async () => {
    const coupon = makeCouponRecord({ status: 'SENT' });
    const redeemed = makeCouponRecord({
      status: 'SHOPPING_REDEEMED',
      rewardChoice: 'SHOPPING',
      hopkidOrderId: 'HK-ORD-101',
      shoppingDiscountApplied: 1000,
    });

    prisma.hopKidGiftCoupon.findFirst
      .mockResolvedValueOnce(null) // orderId idempotency check
      .mockResolvedValueOnce(coupon); // verify by code
    prisma.hopKidGiftCoupon.updateMany.mockResolvedValueOnce({ count: 1 });
    prisma.hopKidGiftCoupon.findUniqueOrThrow.mockResolvedValueOnce(redeemed);

    const first = await service.redeemForShopping({
      code: coupon.code,
      orderId: 'HK-ORD-101',
      orderSubtotal: 1499,
      orderConfirmed: true,
    });

    expect(first.redeemed).toBe(true);
    expect(first.discountApplied).toBe(1000);
    expect(first.status).toBe('SHOPPING_REDEEMED');

    // Attempt second redemption on another order -> rejected
    prisma.hopKidGiftCoupon.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(redeemed);

    await expect(
      service.redeemForShopping({
        code: coupon.code,
        orderId: 'HK-ORD-102',
        orderSubtotal: 1200,
        orderConfirmed: true,
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('enforces mutual exclusivity between shopping and cash reward', async () => {
    const paidCoupon = makeCouponRecord({
      status: 'CASH_REWARD_PAID',
      rewardChoice: 'CASH',
    });
    prisma.hopKidGiftCoupon.findFirst.mockResolvedValue(paidCoupon);

    await expect(
      service.verifyForEcommerce({ code: paidCoupon.code }),
    ).rejects.toThrow(ConflictException);

    const shoppedCoupon = makeCouponRecord({
      status: 'SHOPPING_REDEEMED',
      rewardChoice: 'SHOPPING',
    });
    prisma.hopKidGiftCoupon.findFirst.mockResolvedValue(shoppedCoupon);

    await expect(
      service.requestCashReward(shoppedCoupon.publicId, {}, adminUser),
    ).rejects.toThrow(ConflictException);
  });

  it('requires Admin approval before cash payout and records paymentRef + transactionId', async () => {
    const requested = makeCouponRecord({ status: 'CASH_REWARD_REQUESTED', rewardChoice: 'CASH' });
    const approved = makeCouponRecord({ status: 'CASH_REWARD_APPROVED', rewardChoice: 'CASH' });
    const paid = makeCouponRecord({
      status: 'CASH_REWARD_PAID',
      rewardChoice: 'CASH',
      cashPaymentRef: 'UPI-999',
      cashTransactionId: 'TXN-888',
    });

    prisma.hopKidGiftCoupon.findFirst.mockResolvedValueOnce(requested);
    await expect(
      service.payCashReward(
        requested.publicId,
        { cashPaymentRef: 'UPI-999', cashTransactionId: 'TXN-888' },
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);

    // Non-admin cannot approve
    await expect(
      service.approveCashReward(requested.publicId, {}, employeeUser),
    ).rejects.toThrow(ForbiddenException);

    prisma.hopKidGiftCoupon.findFirst
      .mockResolvedValueOnce(approved)
      .mockResolvedValueOnce(paid);
    prisma.hopKidGiftCoupon.update.mockResolvedValueOnce(paid);

    const res = await service.payCashReward(
      approved.publicId,
      { cashPaymentRef: 'UPI-999', cashTransactionId: 'TXN-888' },
      adminUser,
    );
    expect(res.status).toBe('CASH_REWARD_PAID');
  });

  it('handles order reversal only when cancellation/refund is confirmed', async () => {
    const redeemed = makeCouponRecord({
      status: 'SHOPPING_REDEEMED',
      rewardChoice: 'SHOPPING',
      hopkidOrderId: 'HK-ORD-555',
    });
    const restored = makeCouponRecord({
      status: 'AVAILABLE',
      rewardChoice: null,
      hopkidOrderId: null,
    });

    await expect(
      service.reverseOrderRedemption('HK-ORD-555', { orderCancelledOrRefunded: false }),
    ).rejects.toThrow(BadRequestException);

    prisma.hopKidGiftCoupon.findFirst
      .mockResolvedValueOnce(redeemed)
      .mockResolvedValueOnce(restored);
    prisma.hopKidGiftCoupon.update.mockResolvedValueOnce(restored);

    const res = await service.reverseOrderRedemption('HK-ORD-555', {
      orderCancelledOrRefunded: true,
      reason: 'Customer cancelled order',
    });
    expect(res.status).toBe('AVAILABLE');
  });

  it('deduplicates sync webhooks and never overwrites confirmed redemption with older status', async () => {
    const redeemed = makeCouponRecord({ status: 'SHOPPING_REDEEMED', rewardChoice: 'SHOPPING' });
    prisma.hopKidGiftCoupon.findFirst.mockResolvedValue(redeemed);

    const res = await service.processSyncWebhook({
      idempotencyKey: 'evt-old-1',
      couponPublicId: redeemed.publicId,
      eventType: 'COUPON_SENT',
      status: 'SENT' as any,
    });
    expect(res.ignoredOlderStatus).toBe(true);
    expect(prisma.hopKidGiftCoupon.update).not.toHaveBeenCalled();

    // Duplicate idempotencyKey
    prisma.hopKidCouponSyncEvent.findUnique.mockResolvedValueOnce({ id: 99, status: 'PROCESSED' });
    const dup = await service.processSyncWebhook({
      idempotencyKey: 'evt-old-1',
      couponPublicId: redeemed.publicId,
      eventType: 'COUPON_SENT',
    });
    expect(dup.deduplicated).toBe(true);
  });

  it('masks childName and guardian contact details for non-admin employees', async () => {
    const coupon = makeCouponRecord();
    prisma.hopKidGiftCoupon.findFirst.mockResolvedValue(coupon);

    const masked = await service.getCouponByPublicId(coupon.publicId, employeeUser);
    expect(masked.childName).toBe('*** (Restricted)');
    expect(masked.guardianEmail).toBe('***');
    expect(masked.guardianMobile).toBe('98******10');
  });
});
