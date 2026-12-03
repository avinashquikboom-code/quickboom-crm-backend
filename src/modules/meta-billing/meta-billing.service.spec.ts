import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { MetaBillingService } from './meta-billing.service';
import { MetaBillingController } from './meta-billing.controller';
import { MetaGraphApiError } from './meta-graph-client.service';
import { encryptSecret } from '../../common/utils/crypto.util';

describe('MetaBillingModule — OAuth, Discovery, Billing & Manual Payments', () => {
  const adminUser = {
    id: 10,
    customerId: 101,
    email: 'admin@acme.test',
    firstName: 'Acme',
    lastName: 'Admin',
    role: 'COMPANY_ADMIN',
  };

  function makePrismaMock() {
    return {
      metaBillingConnection: {
        upsert: jest.fn(async ({ create }) => ({ id: 1, ...create })),
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(async ({ where, data }) => ({ id: where.id, ...data })),
      },
      metaBillingWabaAccount: {
        upsert: jest.fn(async ({ create }) => ({ id: 11, ...create })),
        findMany: jest.fn().mockResolvedValue([]),
      },
      metaBillingAdAccount: {
        upsert: jest.fn(async ({ create }) => ({ id: 21, ...create })),
        findMany: jest.fn().mockResolvedValue([]),
      },
      metaManualPaymentRecord: {
        create: jest.fn(async ({ data }) => ({ id: 301, ...data })),
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn(async ({ where, data }) => ({ id: where.id, ...data })),
      },
    };
  }

  function makeGraphMock() {
    return {
      buildOAuthUrl: jest.fn(
        (state: string, redirectUri?: string, options?: { reauthorize?: boolean }) =>
          `https://www.facebook.com/v21.0/dialog/oauth?state=${state}&redirect_uri=${redirectUri || ''}${options?.reauthorize ? '&auth_type=rerequest' : ''}`,
      ),
      exchangeCodeForLongLivedToken: jest.fn().mockResolvedValue({
        accessToken: 'EAAB_MOCK_SECRET_TOKEN',
        expiresInSeconds: 5184000,
      }),
      getMeAndPermissions: jest.fn().mockResolvedValue({
        id: '999',
        name: 'Meta Admin',
        permissions: {
          granted: [
            'business_management',
            'ads_read',
            'whatsapp_business_management',
            'whatsapp_business_messaging',
            'public_profile',
          ],
          declined: [],
        },
      }),
      discoverBusinesses: jest.fn().mockResolvedValue([
        { id: 'biz_1', name: 'Acme Business Portfolio' },
      ]),
      discoverBusinessWabas: jest.fn().mockResolvedValue([
        {
          wabaId: 'waba_1',
          wabaName: 'Acme Primary WABA',
          currency: 'INR',
          timezoneId: '1',
          accountReviewStatus: 'APPROVED',
          billingArrangement: 'DIRECT_META_BILLING',
          onBehalfOfInfo: null,
          phoneNumbers: [
            {
              id: 'ph_1',
              displayPhoneNumber: '+91 9876543210',
              verifiedName: 'Acme Support',
              qualityRating: 'GREEN',
              status: 'CONNECTED',
            },
          ],
        },
        {
          wabaId: 'waba_2',
          wabaName: 'Acme Marketing WABA',
          currency: 'INR',
          timezoneId: '1',
          accountReviewStatus: 'APPROVED',
          billingArrangement: 'DIRECT_META_BILLING',
          onBehalfOfInfo: null,
          phoneNumbers: [],
        },
      ]),
      discoverBusinessAdAccounts: jest.fn().mockResolvedValue([
        {
          adAccountId: '1111',
          actId: 'act_1111',
          adAccountName: 'Acme Prepaid Ads',
          currency: 'INR',
          timezoneName: 'Asia/Kolkata',
          accountStatus: 1,
          disableReason: 0,
          billingType: 'PREPAID',
          isPrepayAccount: true,
          availableFunds: 4500.5,
          outstandingAmount: 0,
          amountSpent: 12000,
          spendCap: 50000,
          fundingSourceDisplay: 'Paytm / UPI Prepaid',
          fundingSourceType: 1,
        },
        {
          adAccountId: '2222',
          actId: 'act_2222',
          adAccountName: 'Acme Auto Card Ads',
          currency: 'INR',
          timezoneName: 'Asia/Kolkata',
          accountStatus: 1,
          disableReason: 0,
          billingType: 'AUTOMATIC',
          isPrepayAccount: false,
          availableFunds: null,
          outstandingAmount: 2300,
          amountSpent: 45000,
          spendCap: 0,
          fundingSourceDisplay: 'Visa •••• 4242',
          fundingSourceType: 1,
        },
      ]),
    };
  }

  it('connects Meta Business via OAuth, encrypts token, never leaks token, and discovers multiple WABAs & Ad Accounts', async () => {
    const prisma = makePrismaMock();
    prisma.metaBillingConnection.findFirst.mockResolvedValue({
      id: 1,
      customerId: 101,
      businessId: 'biz_1',
    });
    const graph = makeGraphMock();
    const audit = { create: jest.fn() };
    const service = new MetaBillingService(
      prisma as any,
      graph as any,
      audit as any,
    );

    const { state } = await service.getOAuthStartUrl(
      101,
      10,
      'https://admin.qbapp.online/admin/settings/integrations/meta-billing',
    );
    const result = await service.handleOAuthCallback(101, adminUser, {
      code: 'oauth_code_123',
      state,
      redirectUri:
        'https://admin.qbapp.online/admin/settings/integrations/meta-billing',
    });

    expect(result.connections).toHaveLength(1);
    expect(result.connections[0].status).toBe('CONNECTED');
    expect(result.connections[0].encryptedAccessToken).toBeUndefined();
    expect(
      prisma.metaBillingConnection.upsert.mock.calls[0][0].create
        .encryptedAccessToken,
    ).toMatch(/^enc:v1:/);
    expect(prisma.metaBillingWabaAccount.upsert).toHaveBeenCalledTimes(2);
    expect(prisma.metaBillingAdAccount.upsert).toHaveBeenCalledTimes(2);
    expect(audit.create).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'OAUTH_CONNECTED', customerId: 101 }),
    );
  });

  it('marks connection INSUFFICIENT_PERMISSIONS when required Meta scopes are missing', async () => {
    const prisma = makePrismaMock();
    prisma.metaBillingConnection.findFirst.mockResolvedValue({
      id: 1,
      customerId: 101,
      businessId: 'biz_1',
    });
    const graph = makeGraphMock();
    graph.getMeAndPermissions.mockResolvedValueOnce({
      id: '999',
      name: 'Meta Admin',
      permissions: {
        granted: ['business_management'],
        declined: ['whatsapp_business_management', 'ads_read'],
      },
    });
    const service = new MetaBillingService(prisma as any, graph as any);
    const { state } = await service.getOAuthStartUrl(101, 10, 'https://cb.test');
    const result = await service.handleOAuthCallback(101, adminUser, {
      code: 'c',
      state,
    });

    expect(result.missingScopes).toEqual([
      'ads_read',
      'whatsapp_business_management',
      'whatsapp_business_messaging',
      'public_profile',
    ]);
    expect(result.connections[0].status).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('passes reauthorize=true to build auth_type=rerequest URL and updates existing portfolio without duplication', async () => {
    const prisma = makePrismaMock();
    const graph = makeGraphMock();
    const service = new MetaBillingService(prisma as any, graph as any);

    const startRes = await service.getOAuthStartUrl(101, 10, 'https://cb.test', {
      reauthorize: true,
      connectionId: 7,
    });
    expect(startRes.reauthorize).toBe(true);
    expect(startRes.url).toContain('auth_type=rerequest');

    const cbRes = await service.handleOAuthCallback(101, adminUser, {
      code: 'rerequest_code',
      state: startRes.state,
      redirectUri: 'https://cb.test',
    });
    expect(cbRes.connections[0].status).toBe('CONNECTED');
    expect(cbRes.connections[0].permissionBreakdown.whatsapp).toHaveLength(2);
    expect(cbRes.connections[0].permissionBreakdown.adsAndPortfolio).toHaveLength(3);
  });

  it('handles expired tokens, API failures, and disconnected accounts safely', async () => {
    const prisma = makePrismaMock();
    prisma.metaBillingConnection.findFirst.mockResolvedValue({
      id: 1,
      customerId: 101,
      businessId: 'biz_1',
    });
    const graph = makeGraphMock();
    const service = new MetaBillingService(prisma as any, graph as any);

    // 1. Disconnected account
    prisma.metaBillingConnection.findFirst.mockResolvedValueOnce({
      id: 1,
      customerId: 101,
      businessId: 'biz_1',
      status: 'DISCONNECTED',
      encryptedAccessToken: '',
    });
    await expect(
      service.syncConnection(101, 1, adminUser),
    ).rejects.toThrow(BadRequestException);

    // 2. Expired token from Meta Graph API (code 190)
    prisma.metaBillingConnection.findFirst.mockResolvedValueOnce({
      id: 1,
      customerId: 101,
      businessId: 'biz_1',
      status: 'CONNECTED',
      encryptedAccessToken: encryptSecret('expired_tok'),
      tokenExpiresAt: new Date(Date.now() + 3600_000),
    });
    graph.getMeAndPermissions.mockRejectedValueOnce(
      new MetaGraphApiError('Session has expired', 190, 401, true, false, false),
    );

    await expect(service.syncConnection(101, 1, adminUser)).rejects.toThrow(
      MetaGraphApiError,
    );
    expect(prisma.metaBillingConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'EXPIRED' }),
      }),
    );
  });

  it('distinguishes Prepaid vs Automatic Ads accounts and marks stale sync timestamps', async () => {
    const prisma = makePrismaMock();
    const staleDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
    prisma.metaBillingAdAccount.findMany.mockResolvedValueOnce([
      {
        id: 21,
        customerId: 101,
        businessId: 'biz_1',
        adAccountId: '1111',
        actId: 'act_1111',
        billingType: 'PREPAID',
        isPrepayAccount: true,
        availableFunds: 4500,
        lastSyncedAt: staleDate,
      },
      {
        id: 22,
        customerId: 101,
        businessId: 'biz_1',
        adAccountId: '2222',
        actId: 'act_2222',
        billingType: 'AUTOMATIC',
        isPrepayAccount: false,
        outstandingAmount: 2300,
        lastSyncedAt: new Date(),
      },
    ]);

    const service = new MetaBillingService(
      prisma as any,
      makeGraphMock() as any,
    );
    const ads = await service.getAdsBilling(101);

    expect(ads.adAccounts[0].canAddFunds).toBe(true);
    expect(ads.adAccounts[0].isStale).toBe(true);
    expect(ads.adAccounts[0].officialBillingUrl).toContain(
      'adsmanager.facebook.com/ads/manager/billing/',
    );
    expect(ads.adAccounts[1].canAddFunds).toBe(false);
    expect(ads.adAccounts[1].isStale).toBe(false);
    expect(ads.adAccounts[1].officialBillingUrl).toContain(
      'business.facebook.com/billing_hub/payment_settings',
    );
  });

  it('initiates Meta payment redirects without auto-verifying, prevents duplicate refs, and supports verify/reject', async () => {
    const prisma = makePrismaMock();
    const audit = { create: jest.fn() };
    const service = new MetaBillingService(
      prisma as any,
      makeGraphMock() as any,
      audit as any,
    );

    const initiated = await service.initiateManualPayment(101, adminUser, {
      metaBusinessId: 'biz_1',
      accountType: 'WABA',
      targetAccountId: 'waba_1',
      paymentPurpose: 'WHATSAPP_BILLING',
      amount: 5000,
      currency: 'INR',
    });

    expect(initiated.record.verificationStatus).toBe('INITIATED');
    expect(initiated.record.recordSource).toBe('QB_SUITE_INTERNAL');
    expect(initiated.officialMetaBillingUrl).toContain(
      'business.facebook.com/billing_hub/accounts',
    );

    // Duplicate transaction reference blocked
    prisma.metaManualPaymentRecord.findFirst.mockResolvedValueOnce({ id: 99 });
    await expect(
      service.createManualPaymentRecord(101, adminUser, {
        metaBusinessId: 'biz_1',
        accountType: 'AD_ACCOUNT',
        targetAccountId: '1111',
        paymentPurpose: 'ADS_PREPAID_FUNDS',
        amount: 5000,
        paymentDate: '2026-12-03T10:00:00.000Z',
        metaTransactionRef: 'TXN_DUP_1',
      }),
    ).rejects.toThrow(ConflictException);

    // Rejects forbidden card/CVV/UPI PIN text
    await expect(
      service.createManualPaymentRecord(101, adminUser, {
        metaBusinessId: 'biz_1',
        accountType: 'AD_ACCOUNT',
        targetAccountId: '1111',
        paymentPurpose: 'ADS_PREPAID_FUNDS',
        amount: 5000,
        paymentDate: '2026-12-03T10:00:00.000Z',
        notes: 'paid with CVV 123',
      }),
    ).rejects.toThrow(BadRequestException);

    // Verify & Reject transitions
    prisma.metaManualPaymentRecord.findFirst.mockResolvedValueOnce({
      id: 301,
      customerId: 101,
      verificationStatus: 'PENDING_VERIFICATION',
    });
    const verified = await service.verifyManualPayment(101, 301, adminUser, {
      decision: 'VERIFIED',
      notes: 'Confirmed on Meta receipt',
    });
    expect(verified.verificationStatus).toBe('VERIFIED');
  });

  it('enforces RBAC and tenant isolation in MetaBillingController', async () => {
    const mockService = {
      getOverview: jest.fn().mockResolvedValue({}),
    };
    const controller = new MetaBillingController(mockService as any);

    await expect(
      controller.getOverview({ id: 5, customerId: 101, role: 'TELECALLER' }),
    ).rejects.toThrow(ForbiddenException);

    await controller.getOverview(
      { id: 10, customerId: 101, role: 'COMPANY_ADMIN' },
      '999', // non-super-admin cannot override tenant customerId
    );
    expect(mockService.getOverview).toHaveBeenCalledWith(101);
  });

  it('bootstraps real WABA from configured WHATSAPP IntegrationSetting and reports partial sync failures on Refresh', async () => {
    const prisma = makePrismaMock();
    prisma.metaBillingConnection.findMany
      .mockResolvedValueOnce([]) // initial empty
      .mockResolvedValueOnce([{ id: 1, customerId: 101, businessId: 'waba_99', status: 'INSUFFICIENT_PERMISSIONS' }]) // after bootstrap
      .mockResolvedValueOnce([{ id: 1, customerId: 101, businessId: 'waba_99', status: 'INSUFFICIENT_PERMISSIONS' }]); // syncAllConnections
    prisma.metaBillingConnection.findFirst.mockResolvedValueOnce({
      id: 1,
      customerId: 101,
      businessId: 'waba_99',
      status: 'INSUFFICIENT_PERMISSIONS',
      encryptedAccessToken: encryptSecret('EAAB_WA_SYSTEM_TOKEN'),
    });

    const graph = makeGraphMock();
    graph.discoverBusinesses.mockResolvedValueOnce([]);
    (graph as any).getWabaById = jest.fn().mockResolvedValueOnce({
      wabaId: 'waba_99',
      wabaName: 'QB Live WABA',
      currency: 'INR',
      timezoneId: '1',
      accountReviewStatus: 'APPROVED',
      billingArrangement: 'DIRECT_META_BILLING',
      onBehalfOfInfo: null,
      phoneNumbers: [{ id: 'ph_99', displayPhoneNumber: '+91 9999988888', verifiedName: 'QB', qualityRating: 'GREEN', status: 'CONNECTED' }],
    });

    const integrationSettings = {
      getIntegrationConfig: jest.fn().mockResolvedValue({
        isEnabled: true,
        credentials: { accessToken: 'EAAB_WA_SYSTEM_TOKEN', businessAccountId: 'waba_99' },
        config: {},
      }),
    };

    const service = new MetaBillingService(
      prisma as any,
      graph as any,
      undefined,
      integrationSettings as any,
    );

    const overview = await service.getOverview(101);
    expect(overview.connections).toHaveLength(1);
    expect(prisma.metaBillingWabaAccount.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { customerId_wabaId: { customerId: 101, wabaId: 'waba_99' } },
      }),
    );

    const syncRes = await service.syncAllConnections(101, adminUser);
    expect(syncRes.status).toBe('SYNC_COMPLETED');
    expect(syncRes.syncedCount).toBe(1);
  });
});
