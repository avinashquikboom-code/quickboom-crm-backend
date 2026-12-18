import { BadGatewayException, ServiceUnavailableException } from '@nestjs/common';
import { BusinessGrowthService } from './business-growth.service';

describe('BusinessGrowthService', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.GOOGLE_REDIRECT_URI;
    delete process.env.GOOGLE_BUSINESS_GROWTH_REFRESH_TOKEN;
    delete process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const makeService = (storedConfig: any = null) => {
    const integrationSettings = {
      getIntegrationConfig: jest.fn().mockResolvedValue(storedConfig),
      updateIntegrationConfig: jest.fn().mockResolvedValue({ success: true }),
    };
    const oauthClient = {
      refresh: jest.fn(),
      exchangeCode: jest.fn(),
      authorizationUrl: jest
        .fn()
        .mockReturnValue('https://accounts.google.com/o/oauth2/v2/auth?state=abc'),
    };
    const adsClient = {
      accessibleCustomers: jest.fn(),
      campaigns: jest.fn(),
    };
    const businessClient = {
      accounts: jest.fn(),
      locations: jest.fn(),
    };
    const reviewsClient = {
      list: jest.fn(),
      reply: jest.fn(),
    };
    const performanceClient = {
      daily: jest.fn(),
    };

    return {
      service: new BusinessGrowthService(
        integrationSettings as any,
        oauthClient as any,
        adsClient as any,
        businessClient as any,
        reviewsClient as any,
        performanceClient as any,
      ),
      integrationSettings,
      oauthClient,
      adsClient,
      businessClient,
      reviewsClient,
      performanceClient,
    };
  };

  it('returns NOT_CONFIGURED when Google OAuth client credentials are missing', async () => {
    const { service } = makeService(null);
    const res = await service.getOverview();
    expect(res.source).toBe('google-api-verified');
    expect(res.connectionStatus).toBe('NOT_CONFIGURED');
    expect(res.errorCode).toBe('MISSING_OAUTH_CONFIG');
    expect(res.kpis).toBeNull();
  });

  it('returns DISCONNECTED when OAuth client is configured but no refresh token is stored', async () => {
    const { service } = makeService({
      credentials: { clientId: 'cid', clientSecret: 'csec' },
      config: {},
    });
    const res = await service.getOverview();
    expect(res.connectionStatus).toBe('DISCONNECTED');
    expect(res.errorCode).toBe('DISCONNECTED');
  });

  it('returns EXPIRED when refresh token is revoked or invalid_grant', async () => {
    const { service, oauthClient } = makeService({
      credentials: {
        clientId: 'cid',
        clientSecret: 'csec',
        refreshToken: 'revoked-token',
      },
      config: {},
    });
    oauthClient.refresh.mockRejectedValue(
      new BadGatewayException({
        message: 'Google OAuth token request failed',
        providerStatus: 400,
        oauthError: 'invalid_grant',
      }),
    );

    const res = await service.getOverview();
    expect(res.connectionStatus).toBe('EXPIRED');
    expect(res.errorCode).toBe('TOKEN_EXPIRED');
  });

  it('returns real Google Ads and Business Profile data when connected with valid tokens', async () => {
    const { service, oauthClient, adsClient, businessClient, reviewsClient } =
      makeService({
        credentials: {
          clientId: 'cid',
          clientSecret: 'csec',
          refreshToken: 'valid-refresh',
          developerToken: 'dev-tok',
        },
        config: {},
      });

    oauthClient.refresh.mockResolvedValue({
      access_token: 'fresh-access-token',
      expires_in: 3600,
      token_type: 'Bearer',
    });
    adsClient.accessibleCustomers.mockResolvedValue({
      resourceNames: ['customers/1234567890'],
    });
    adsClient.campaigns.mockResolvedValue([
      {
        id: '1',
        name: 'Search Brand',
        status: 'ENABLED',
        cost: 1200,
        impressions: 5000,
        clicks: 250,
        conversions: 12,
      },
    ]);
    businessClient.accounts.mockResolvedValue([
      { name: 'accounts/100', accountName: 'QuikBoom HQ' },
    ]);
    businessClient.locations.mockResolvedValue([{ name: 'locations/200' }]);
    reviewsClient.list.mockResolvedValue({
      reviews: [],
      averageRating: 4.9,
      totalReviewCount: 42,
    });

    const res = await service.getOverview();
    expect(res.connectionStatus).toBe('CONNECTED');
    expect(res.accountName).toBe('QuikBoom HQ');
    expect(res.services.googleAds.available).toBe(true);
    expect(res.services.businessProfile.available).toBe(true);
    expect(res.kpis).toMatchObject({
      totalAdSpend: 1200,
      totalImpressions: 5000,
      totalClicks: 250,
      totalConversions: 12,
      activeCampaigns: 1,
      rating: 4.9,
      totalReviews: 42,
    });
  });

  it('handles partial service permission failure without crashing overview', async () => {
    const { service, oauthClient, adsClient, businessClient } = makeService({
      credentials: {
        clientId: 'cid',
        clientSecret: 'csec',
        refreshToken: 'valid-refresh',
        developerToken: 'dev-tok',
      },
      config: {},
    });

    oauthClient.refresh.mockResolvedValue({
      access_token: 'fresh-access-token',
      expires_in: 3600,
      token_type: 'Bearer',
    });
    adsClient.accessibleCustomers.mockRejectedValue(
      new ServiceUnavailableException('GOOGLE_ADS_DEVELOPER_TOKEN is not configured'),
    );
    businessClient.accounts.mockResolvedValue([
      { name: 'accounts/100', accountName: 'QuikBoom HQ' },
    ]);
    businessClient.locations.mockResolvedValue([]);

    const res = await service.getOverview();
    expect(res.connectionStatus).toBe('CONNECTED');
    expect(res.services.googleAds.available).toBe(false);
    expect(res.services.businessProfile.available).toBe(true);
    expect(res.kpis?.totalAdSpend).toBeNull();
  });

  it('reuses a stored non-expired access token without calling refresh', async () => {
    const futureExpiry = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const { service, oauthClient, businessClient } = makeService({
      credentials: {
        clientId: 'cid',
        clientSecret: 'csec',
        accessToken: 'cached-valid-token',
        refreshToken: 'valid-refresh',
      },
      config: {
        tokenStatus: 'CONNECTED',
        accessTokenExpiresAt: futureExpiry,
      },
    });
    businessClient.accounts.mockResolvedValue([{ name: 'accounts/100', accountName: 'Acme' }]);
    businessClient.locations.mockResolvedValue([]);

    const res = await service.getOverview();
    expect(res.connectionStatus).toBe('CONNECTED');
    expect(oauthClient.refresh).not.toHaveBeenCalled();
  });

  it('deduplicates simultaneous refresh calls and preserves existing refresh token', async () => {
    const expired = new Date(Date.now() - 60 * 1000).toISOString();
    const { service, oauthClient, integrationSettings, businessClient } = makeService({
      credentials: {
        clientId: 'cid',
        clientSecret: 'csec',
        accessToken: 'stale-token',
        refreshToken: 'existing-refresh',
      },
      config: {
        tokenStatus: 'CONNECTED',
        accessTokenExpiresAt: expired,
      },
    });
    oauthClient.refresh.mockResolvedValue({
      access_token: 'new-access',
      expires_in: 3600,
      token_type: 'Bearer',
    });
    businessClient.accounts.mockResolvedValue([]);

    await Promise.all([
      service.getSettings(),
      service.getSettings(),
      service.getBusinessProfile(),
    ]);

    expect(oauthClient.refresh).toHaveBeenCalledTimes(1);
    expect(integrationSettings.updateIntegrationConfig).toHaveBeenCalledWith(
      'GOOGLE_BUSINESS_GROWTH',
      expect.objectContaining({
        credentials: expect.objectContaining({
          accessToken: 'new-access',
          refreshToken: 'existing-refresh',
        }),
      }),
    );
  });

  it('retries once when Google API returns 401 and refreshes the token', async () => {
    const futureExpiry = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const { service, oauthClient, businessClient } = makeService({
      credentials: {
        clientId: 'cid',
        clientSecret: 'csec',
        accessToken: 'revoked-early-access',
        refreshToken: 'valid-refresh',
      },
      config: {
        tokenStatus: 'CONNECTED',
        accessTokenExpiresAt: futureExpiry,
      },
    });

    businessClient.accounts
      .mockRejectedValueOnce(new BadGatewayException({ message: 'Unauthorized', providerStatus: 401 }))
      .mockResolvedValueOnce([{ name: 'accounts/100', accountName: 'Acme' }]);
    businessClient.locations.mockResolvedValue([]);
    oauthClient.refresh.mockResolvedValue({
      access_token: 'fresh-after-401',
      expires_in: 3600,
      token_type: 'Bearer',
    });

    const res = await service.getBusinessProfile();
    expect(res.connected).toBe(true);
    expect(oauthClient.refresh).toHaveBeenCalledTimes(1);
    expect(businessClient.accounts).toHaveBeenCalledTimes(2);
  });

  it('starts OAuth connect flow, exchanges callback code, and disconnects cleanly', async () => {
    const { service, integrationSettings, oauthClient, businessClient } = makeService({
      credentials: { clientId: 'cid', clientSecret: 'csec' },
      config: { redirectUri: 'https://api.qbapp.online/api/v1/admin/business-growth/google/oauth/callback' },
    });

    const connectRes = await service.connectGoogleOAuth('GOOGLE_BUSINESS_GROWTH', 1);
    expect(connectRes.authorizationUrl).toContain('https://accounts.google.com');
    expect(connectRes.state).toBeTruthy();

    oauthClient.exchangeCode.mockResolvedValue({
      access_token: 'cb-access',
      refresh_token: 'cb-refresh',
      expires_in: 3600,
      scope: 'https://www.googleapis.com/auth/adwords https://www.googleapis.com/auth/business.manage',
    });
    businessClient.accounts.mockResolvedValue([]);

    const redirectUrl = await service.handleOAuthCallback({
      code: 'auth-code-123',
      state: connectRes.state,
    });
    expect(redirectUrl).toContain('/admin/business-growth?oauth=connected');
    expect(integrationSettings.updateIntegrationConfig).toHaveBeenCalledWith(
      'GOOGLE_BUSINESS_GROWTH',
      expect.objectContaining({
        isEnabled: true,
        credentials: expect.objectContaining({
          accessToken: 'cb-access',
          refreshToken: 'cb-refresh',
        }),
        config: expect.objectContaining({
          tokenStatus: 'CONNECTED',
        }),
      }),
      1,
    );

    const discRes = await service.disconnectGoogleOAuth('GOOGLE_BUSINESS_GROWTH', 1);
    expect(discRes).toEqual({ success: true, status: 'DISCONNECTED' });
    expect(integrationSettings.updateIntegrationConfig).toHaveBeenCalledWith(
      'GOOGLE_BUSINESS_GROWTH',
      expect.objectContaining({
        isEnabled: false,
        credentials: { accessToken: null, refreshToken: null },
      }),
      1,
    );
  });
});
