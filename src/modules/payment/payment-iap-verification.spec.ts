import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { PaymentService } from './payment.service';
import * as appStoreApi from '../payment-verification/app-store-server-api';

/**
 * Covers the "Restrict invalid payments" switch in verifyAppleIapPayment.
 * Only the first gate of the flow is exercised. Activation logic is covered elsewhere.
 */
function buildService(policy: { restrictInvalidPayments: boolean; appStore: any; environment?: 'SANDBOX' | 'PRODUCTION' }) {
  const prisma = {
    customer: { findFirst: jest.fn(async () => ({ id: 5 })) },
    // An existing SUCCESS payment makes the flow return early (idempotent), which lets us observe acceptance without a full activation mock.
    paymentHistory: {
      findFirst: jest.fn(async () => ({ id: 99, status: 'SUCCESS', subscriptionId: null, transactionId: 'APPLE-x-y' })),
      create: jest.fn(),
    },
  };
  const settings = {
    getVerificationPolicy: jest.fn(async () => ({ environment: 'PRODUCTION', ...policy })),
  };
  const service = new PaymentService(
    prisma as any,
    {} as any,
    {} as any,
    {} as any,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    settings as any,
  );
  return { service, prisma, settings };
}

const USER = { id: 11, customerId: 5 };
const BASE_DTO = {
  productId: 'com.qbsuite.qbCustomer.plan.growth.monthly',
  transactionId: '2000000123456789',
  purchaseType: 'SUBSCRIPTION',
};

describe('verifyAppleIapPayment with "Restrict invalid payments"', () => {
  it('switch OFF: accepts a store-reported purchase with no signed transaction', async () => {
    const { service, prisma } = buildService({ restrictInvalidPayments: false, appStore: null });

    const result = await service.verifyAppleIapPayment(USER, { ...BASE_DTO });

    expect(result.success).toBe(true);
    expect(result.idempotent).toBe(true);
    expect(prisma.paymentHistory.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ paymentId: BASE_DTO.transactionId }) }),
    );
  });

  it('switch ON with no App Store credentials: fails closed with a clear message', async () => {
    const { service } = buildService({ restrictInvalidPayments: true, appStore: null });

    await expect(service.verifyAppleIapPayment(USER, { ...BASE_DTO })).rejects.toThrow(ServiceUnavailableException);
  });

  it('switch ON: a transaction Apple cannot confirm is rejected and nothing is activated', async () => {
    const lookup = jest
      .spyOn(appStoreApi, 'fetchAppStoreTransactionInfo')
      .mockRejectedValue(new BadRequestException('Apple could not find this transaction. The purchase was not verified.'));

    const { service, prisma } = buildService({
      restrictInvalidPayments: true,
      appStore: { bundleId: 'com.qbsuite.qbCustomer', issuerId: 'i', keyId: 'k', privateKeyPem: 'pem' },
    });

    await expect(service.verifyAppleIapPayment(USER, { ...BASE_DTO })).rejects.toThrow(BadRequestException);
    expect(lookup).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: BASE_DTO.transactionId, environment: 'PRODUCTION' }),
    );
    expect(prisma.paymentHistory.create).not.toHaveBeenCalled();

    lookup.mockRestore();
  });

  it('switch ON: uses the transaction Apple returns, not the client-sent product', async () => {
    const lookup = jest
      .spyOn(appStoreApi, 'fetchAppStoreTransactionInfo')
      .mockResolvedValue('signed.from.apple');

    const { service } = buildService({
      restrictInvalidPayments: true,
      appStore: { bundleId: 'com.qbsuite.qbCustomer', issuerId: 'i', keyId: 'k', privateKeyPem: 'pem' },
    });
    // Stand in for the JWS check: Apple's payload says a different product than the client claims.
    jest.spyOn(service as any, 'verifyAppleJws').mockReturnValue({
      bundleId: 'com.qbsuite.qbCustomer',
      transactionId: BASE_DTO.transactionId,
      productId: 'com.qbsuite.qbCustomer.aicredits.10',
    });

    await expect(service.verifyAppleIapPayment(USER, { ...BASE_DTO })).rejects.toThrow(
      'Product does not match the Apple transaction.',
    );

    lookup.mockRestore();
  });

  it('switch ON: an Apple-confirmed, matching transaction goes on to the normal flow', async () => {
    const lookup = jest.spyOn(appStoreApi, 'fetchAppStoreTransactionInfo').mockResolvedValue('signed.from.apple');

    const { service, prisma } = buildService({
      restrictInvalidPayments: true,
      appStore: { bundleId: 'com.qbsuite.qbCustomer', issuerId: 'i', keyId: 'k', privateKeyPem: 'pem' },
    });
    jest.spyOn(service as any, 'verifyAppleJws').mockReturnValue({
      bundleId: 'com.qbsuite.qbCustomer',
      transactionId: BASE_DTO.transactionId,
      originalTransactionId: BASE_DTO.transactionId,
      productId: BASE_DTO.productId,
      environment: 'Sandbox',
    });

    const result = await service.verifyAppleIapPayment(USER, { ...BASE_DTO });

    // The existing SUCCESS payment in the mock makes the flow return idempotently after verification.
    expect(result.idempotent).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(prisma.paymentHistory.create).not.toHaveBeenCalled();

    lookup.mockRestore();
  });
});

/**
 * Drives the full subscription path so the App Store record write is exercised in the same DB transaction as the payment.
 */
const GROWTH_PLAN = { id: 3, name: 'Growth', code: 'GROWTH', monthlyPrice: 999, yearlyPrice: 9990, features: {} };

function buildActivatingService(policy: { restrictInvalidPayments: boolean; appStore: any }) {
  const txClient = {
    paymentHistory: {
      create: jest.fn(async () => ({ id: 42, createdAt: new Date('2026-12-14T10:00:00Z') })),
      update: jest.fn(async () => ({})),
    },
    customerSubscription: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async () => ({ id: 7, planId: 3, plan: { id: 3, name: 'Growth' } })),
      update: jest.fn(async () => ({ id: 7, planId: 3, plan: { id: 3, name: 'Growth' } })),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    appStoreTransaction: { upsert: jest.fn(async (_args: any) => ({})) },
  };
  const prisma = {
    customer: { findFirst: jest.fn(async () => ({ id: 5 })) },
    paymentHistory: { findFirst: jest.fn(async () => null), create: jest.fn() },
    plan: {
      findFirst: jest.fn(async () => GROWTH_PLAN),
      // The verifier matches the plan by slug in the product id when no planId is sent.
      findMany: jest.fn(async () => [GROWTH_PLAN]),
    },
    $transaction: jest.fn(async (cb: any) => cb(txClient)),
  };
  const settings = {
    getVerificationPolicy: jest.fn(async () => ({ environment: 'PRODUCTION', ...policy })),
  };
  const service = new PaymentService(
    prisma as any,
    {} as any,
    {} as any,
    {} as any,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    settings as any,
  );
  return { service, txClient };
}

describe('App Store transaction records', () => {
  const APPLE_DECODED = {
    bundleId: 'com.qbsuite.qbCustomer',
    transactionId: BASE_DTO.transactionId,
    originalTransactionId: BASE_DTO.transactionId,
    productId: BASE_DTO.productId,
    environment: 'Sandbox',
    purchaseDate: 1_765_700_000_000,
    expiresDate: 1_768_300_000_000,
  };

  it('writes a VERIFIED record in the same transaction when Apple confirms the purchase', async () => {
    const lookup = jest.spyOn(appStoreApi, 'fetchAppStoreTransactionInfo').mockResolvedValue('signed.from.apple');
    const { service, txClient } = buildActivatingService({
      restrictInvalidPayments: false,
      appStore: { bundleId: 'com.qbsuite.qbCustomer', issuerId: 'i', keyId: 'k', privateKeyPem: 'pem' },
    });
    jest.spyOn(service as any, 'verifyAppleJws').mockReturnValue(APPLE_DECODED);

    await service.verifyAppleIapPayment(USER, { ...BASE_DTO });

    expect(txClient.appStoreTransaction.upsert).toHaveBeenCalledTimes(1);
    const args = txClient.appStoreTransaction.upsert.mock.calls[0][0] as any;
    expect(args.where).toEqual({ transactionId: BASE_DTO.transactionId });
    expect(args.create).toEqual(
      expect.objectContaining({
        verificationStatus: 'VERIFIED',
        verificationMode: 'LENIENT',
        customerId: 5,
        paymentHistoryId: 42,
        purchaseType: 'SUBSCRIPTION',
        signedTransactionInfo: 'signed.from.apple',
        environment: 'Sandbox',
      }),
    );
    expect(args.create.purchaseDate).toEqual(new Date(APPLE_DECODED.purchaseDate));
    lookup.mockRestore();
  });

  it('writes an UNVERIFIED record with switch OFF when Apple cannot confirm the purchase', async () => {
    const lookup = jest
      .spyOn(appStoreApi, 'fetchAppStoreTransactionInfo')
      .mockRejectedValue(new BadRequestException('Apple could not find this transaction. The purchase was not verified.'));
    const { service, txClient } = buildActivatingService({ restrictInvalidPayments: false, appStore: null });

    await service.verifyAppleIapPayment(USER, { ...BASE_DTO });

    const args = txClient.appStoreTransaction.upsert.mock.calls[0][0] as any;
    expect(args.create).toEqual(
      expect.objectContaining({ verificationStatus: 'UNVERIFIED', verificationMode: 'LENIENT', signedTransactionInfo: null, paymentHistoryId: 42 }),
    );
    lookup.mockRestore();
  });

  it('writes nothing when the switch is ON and Apple cannot confirm the purchase', async () => {
    const lookup = jest
      .spyOn(appStoreApi, 'fetchAppStoreTransactionInfo')
      .mockRejectedValue(new BadRequestException('Apple could not find this transaction. The purchase was not verified.'));
    const { service, txClient } = buildActivatingService({
      restrictInvalidPayments: true,
      appStore: { bundleId: 'com.qbsuite.qbCustomer', issuerId: 'i', keyId: 'k', privateKeyPem: 'pem' },
    });

    await expect(service.verifyAppleIapPayment(USER, { ...BASE_DTO })).rejects.toThrow(BadRequestException);
    expect(txClient.appStoreTransaction.upsert).not.toHaveBeenCalled();
    expect(txClient.paymentHistory.create).not.toHaveBeenCalled();
    lookup.mockRestore();
  });
});
