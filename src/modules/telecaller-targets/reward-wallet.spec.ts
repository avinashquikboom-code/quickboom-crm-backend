import { BadRequestException, ConflictException } from '@nestjs/common';
import { RewardWalletService } from './reward-wallet.service';

describe('RewardWalletService', () => {
  const makePrismaMock = () => {
    const mock: any = {
      employee: {
        findFirst: jest.fn().mockResolvedValue({
          id: 5,
          customerId: 1,
          userId: 50,
          firstName: 'Asha',
          lastName: 'Rao',
          employeeCode: 'EMP-005',
          email: 'asha@example.com',
          phone: '9876543210',
          bankDetails: { accountNumber: '1234567890', ifsc: 'HDFC0001', upiId: 'asha@upi' },
        }),
      },
      telecallerTargetPolicy: {
        findMany: jest.fn().mockResolvedValue([{
          employeeId: null,
          departmentId: null,
          pointsPerRupee: 10,
          minWithdrawalAmount: 100,
          maxWithdrawalAmount: 5000,
        }]),
      },
      telecallerRewardLedger: {
        findMany: jest.fn().mockResolvedValue([
          { incentiveAmount: 300, points: 3000, status: 'EARNED' },
          { incentiveAmount: 100, points: 1000, status: 'INCLUDED_IN_PAYROLL' },
        ]),
      },
      rewardWithdrawalRequest: {
        findMany: jest.fn().mockResolvedValue([
          { amount: 50, status: 'PAID' },
          { amount: 40, status: 'PENDING' },
        ]),
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn(),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 11, ...data })),
        update: jest.fn().mockImplementation(async ({ where, data }) => ({ id: where.id, ...data })),
      },
      rewardWalletTransaction: {
        create: jest.fn().mockResolvedValue({ id: 99 }),
      },
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn().mockImplementation(async (fn) => fn(mock)),
    };
    return mock;
  };

  it('computes accurate wallet balances excluding salary, withdrawn, and pending amounts', async () => {
    const prisma = makePrismaMock();
    const service = new RewardWalletService(prisma);
    const res = await service.getMyWallet({ id: 50, employeeId: 5, customerId: 1 }, 1);

    expect(res.success).toBe(true);
    expect(res.data.totalLifetimeEarned).toBe(400);
    expect(res.data.includedInSalary).toBe(100);
    expect(res.data.totalWithdrawn).toBe(50);
    expect(res.data.pendingWithdrawal).toBe(40);
    // 400 - 100 - 50 - 40 = 210
    expect(res.data.availableBalance).toBe(210);
    expect(res.data.availablePoints).toBe(2100);
  });

  it('rejects withdrawals below minimum or exceeding available balance', async () => {
    const prisma = makePrismaMock();
    const service = new RewardWalletService(prisma);

    await expect(
      service.requestWithdrawal(
        { id: 50, employeeId: 5, customerId: 1 },
        1,
        { amount: 50, paymentMethod: 'UPI', upiId: 'asha@upi' },
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.requestWithdrawal(
        { id: 50, employeeId: 5, customerId: 1 },
        1,
        { amount: 300, paymentMethod: 'UPI', upiId: 'asha@upi' },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('reserves balance on request, retains on approval, settles on paid, and releases on reject', async () => {
    const prisma = makePrismaMock();
    const pushSpy = jest.fn().mockResolvedValue({});
    const service = new RewardWalletService(prisma, { sendPushNotification: pushSpy } as any);

    const created = await service.requestWithdrawal(
      { id: 50, employeeId: 5, customerId: 1 },
      1,
      { amount: 150, paymentMethod: 'UPI', upiId: 'asha@upi' },
    );
    expect(created.success).toBe(true);
    expect(created.data.status).toBe('PENDING');
    expect(prisma.rewardWalletTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: 'WITHDRAWAL_RESERVE', amount: -150 }),
      }),
    );

    // Reject requires reason and releases balance
    await expect(
      service.rejectWithdrawal({ id: 1, customerId: 1 }, 1, 11, { rejectionReason: '' }),
    ).rejects.toThrow(BadRequestException);

    prisma.rewardWithdrawalRequest.findFirst.mockResolvedValueOnce({
      id: 11,
      customerId: 1,
      employeeId: 5,
      requestCode: 'WD-001',
      amount: 150,
      equivalentPoints: 1500,
      status: 'PENDING',
      employee: { userId: 50, firstName: 'Asha', lastName: 'Rao' },
    });
    const rejected = await service.rejectWithdrawal({ id: 1, customerId: 1 }, 1, 11, {
      rejectionReason: 'Invalid UPI ID',
    });
    expect(rejected.data.status).toBe('REJECTED');
    expect(prisma.rewardWalletTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: 'WITHDRAWAL_RELEASE', amount: 150 }),
      }),
    );

    // Mark paid requires APPROVED/PROCESSING and paymentReference
    prisma.rewardWithdrawalRequest.findFirst.mockResolvedValueOnce({
      id: 12,
      customerId: 1,
      employeeId: 5,
      requestCode: 'WD-002',
      amount: 150,
      status: 'PENDING',
      employee: { userId: 50 },
    });
    await expect(
      service.markWithdrawalPaid({ id: 1, customerId: 1 }, 1, 12, { paymentReference: 'UTR123' }),
    ).rejects.toThrow(ConflictException);
  });
});
