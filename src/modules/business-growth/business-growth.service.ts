import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { IntegrationSettingsService } from '../integration-settings/integration-settings.service';
import { GoogleOAuthClient, GOOGLE_GROWTH_SCOPES } from './google/google-oauth.client';
import { GoogleAdsClient } from './google/google-ads.client';
import {
  GoogleBusinessClient,
  GooglePerformanceClient,
  GoogleReviewsClient,
} from './google/google-business.client';

export type GoogleConnectionStatus =
  | 'CONNECTED'
  | 'DISCONNECTED'
  | 'EXPIRED'
  | 'NOT_CONFIGURED'
  | 'ERROR';

export interface GoogleConnectionContext {
  status: GoogleConnectionStatus;
  errorCode: string | null;
  message: string | null;
  accessToken: string | null;
  accountName: string | null;
  selectedCustomerId: string | null;
  selectedAccount: string | null;
  selectedLocation: string | null;
  lastSyncedAt: string | null;
  lastAttemptedAt: string;
  config: Record<string, any>;
  credentials: Record<string, any>;
}

interface PendingOAuthState {
  verifier: string;
  provider: string;
  adminUserId?: number;
  expiresAt: number;
}

@Injectable()
export class BusinessGrowthService {
  private readonly logger = new Logger(BusinessGrowthService.name);
  private readonly pendingStates = new Map<string, PendingOAuthState>();
  private lastSyncedAt: string | null = null;
  private lastAttemptedAt: string | null = null;

  constructor(
    private readonly integrationSettings: IntegrationSettingsService,
    private readonly oauthClient: GoogleOAuthClient,
    private readonly adsClient: GoogleAdsClient,
    private readonly businessClient: GoogleBusinessClient,
    private readonly reviewsClient: GoogleReviewsClient,
    private readonly performanceClient: GooglePerformanceClient,
  ) {}

  private dateRangeBounds(dateRange = '30d'): { start: string; end: string } {
    const end = new Date();
    const days = dateRange === '7d' ? 7 : dateRange === '90d' ? 90 : 30;
    const start = new Date(end);
    start.setUTCDate(start.getUTCDate() - days);
    return {
      start: start.toISOString().slice(0, 10),
      end: end.toISOString().slice(0, 10),
    };
  }

  private cleanMessage(error: any, fallback: string): string {
    if (!error) return fallback;
    if (typeof error?.getResponse === 'function') {
      const resp = error.getResponse();
      if (typeof resp === 'string') return resp;
      if (resp && typeof resp === 'object' && typeof (resp as any).message === 'string') {
        return (resp as any).message;
      }
    }
    if (typeof error?.message === 'string' && error.message.trim()) {
      return error.message.trim();
    }
    return fallback;
  }

  private async resolveConnection(): Promise<GoogleConnectionContext> {
    const nowIso = new Date().toISOString();
    this.lastAttemptedAt = nowIso;

    let stored: any = null;
    try {
      stored = await this.integrationSettings.getIntegrationConfig(
        'GOOGLE_BUSINESS_GROWTH',
        { forceFresh: true },
      );
    } catch (err: any) {
      this.logger.warn(
        `[GOOGLE_GROWTH] Failed to read IntegrationSetting: ${err?.message || 'unknown'}`,
      );
    }

    const credentials = (stored?.credentials || {}) as Record<string, any>;
    const config = (stored?.config || {}) as Record<string, any>;

    const clientId = String(
      credentials.clientId || process.env.GOOGLE_CLIENT_ID || '',
    ).trim();
    const clientSecret = String(
      credentials.clientSecret || process.env.GOOGLE_CLIENT_SECRET || '',
    ).trim();
    const redirectUri = String(
      config.redirectUri || process.env.GOOGLE_REDIRECT_URI || '',
    ).trim();
    const refreshToken = String(
      credentials.refreshToken ||
        process.env.GOOGLE_BUSINESS_GROWTH_REFRESH_TOKEN ||
        '',
    ).trim();

    const baseCtx: Omit<GoogleConnectionContext, 'status' | 'errorCode' | 'message' | 'accessToken'> = {
      accountName: config.accountName || null,
      selectedCustomerId: config.selectedCustomerId || null,
      selectedAccount: config.selectedAccount || null,
      selectedLocation: config.selectedLocation || null,
      lastSyncedAt: config.lastSyncedAt || this.lastSyncedAt,
      lastAttemptedAt: nowIso,
      config,
      credentials,
    };

    if (!clientId || !clientSecret) {
      return {
        ...baseCtx,
        status: 'NOT_CONFIGURED',
        errorCode: 'MISSING_OAUTH_CONFIG',
        message:
          'Google OAuth client credentials (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET) are not configured yet.',
        accessToken: null,
      };
    }

    if (!refreshToken) {
      return {
        ...baseCtx,
        status: 'DISCONNECTED',
        errorCode: 'DISCONNECTED',
        message:
          'No Google account is currently connected. Connect your Google account to sync Google Ads and Business Profile data.',
        accessToken: null,
      };
    }

    try {
      const tokenResp = await this.oauthClient.refresh(refreshToken, {
        clientId,
        clientSecret,
        redirectUri,
      });
      if (!tokenResp?.access_token) {
        return {
          ...baseCtx,
          status: 'EXPIRED',
          errorCode: 'TOKEN_EXPIRED',
          message:
            'Google OAuth did not return an access token. Please reconnect your Google account.',
          accessToken: null,
        };
      }

      return {
        ...baseCtx,
        status: 'CONNECTED',
        errorCode: null,
        message: null,
        accessToken: tokenResp.access_token,
      };
    } catch (error: any) {
      const resp = typeof error?.getResponse === 'function' ? error.getResponse() : null;
      const providerStatus = resp?.providerStatus;
      const oauthError = String(resp?.oauthError || '').toLowerCase();

      this.logger.warn(
        `[GOOGLE_GROWTH] OAuth token refresh failed status=${providerStatus ?? 'network'} oauthError=${oauthError || 'none'}`,
      );

      if (
        providerStatus === 400 ||
        providerStatus === 401 ||
        oauthError === 'invalid_grant' ||
        oauthError === 'unauthorized_client'
      ) {
        return {
          ...baseCtx,
          status: 'EXPIRED',
          errorCode: 'TOKEN_EXPIRED',
          message:
            'Google authorization has expired or been revoked. Please reconnect your Google account.',
          accessToken: null,
        };
      }

      return {
        ...baseCtx,
        status: 'ERROR',
        errorCode: 'GOOGLE_OAUTH_ERROR',
        message: this.cleanMessage(
          error,
          'Unable to verify Google OAuth session. Check network connectivity and retry.',
        ),
        accessToken: null,
      };
    }
  }

  private formatServiceFailure(serviceName: string, err: any) {
    const resp = typeof err?.getResponse === 'function' ? err.getResponse() : null;
    const status = resp?.providerStatus;
    if (err instanceof ServiceUnavailableException) {
      return {
        available: false,
        status: 'NOT_CONFIGURED',
        error: this.cleanMessage(err, `${serviceName} is not configured.`),
      };
    }
    if (status === 401 || status === 403) {
      return {
        available: false,
        status: 'INSUFFICIENT_PERMISSIONS',
        error: `${serviceName} permission denied (HTTP ${status}). Verify OAuth scopes and account access.`,
      };
    }
    if (err instanceof BadGatewayException) {
      return {
        available: false,
        status: 'API_ERROR',
        error: `${serviceName} API request failed${status ? ` (HTTP ${status})` : ''}.`,
      };
    }
    return {
      available: false,
      status: 'ERROR',
      error: this.cleanMessage(err, `${serviceName} request failed.`),
    };
  }

  async getOverview() {
    const conn = await this.resolveConnection();
    if (conn.status !== 'CONNECTED' || !conn.accessToken) {
      return {
        source: 'google-api-verified',
        connectionStatus: conn.status,
        errorCode: conn.errorCode,
        errorMessage: conn.message,
        accountName: conn.accountName,
        lastSyncedAt: conn.lastSyncedAt,
        lastAttemptedAt: conn.lastAttemptedAt,
        services: {
          googleAds: { available: false, status: conn.status, accountsCount: 0 },
          businessProfile: { available: false, status: conn.status, locationsCount: 0 },
        },
        kpis: null,
      };
    }

    const token = conn.accessToken;
    const { start, end } = this.dateRangeBounds('30d');

    let adsServiceState: Record<string, any> = {
      available: false,
      status: 'UNAVAILABLE',
      accountsCount: 0,
    };
    let adsCampaigns: any[] = [];
    let resolvedAccountName = conn.accountName;
    let resolvedCustomerId = conn.selectedCustomerId;

    const devToken = String(
      conn.credentials.developerToken || process.env.GOOGLE_ADS_DEVELOPER_TOKEN || '',
    ).trim();

    if (!devToken) {
      adsServiceState = {
        available: false,
        status: 'NOT_CONFIGURED',
        accountsCount: 0,
        error: 'GOOGLE_ADS_DEVELOPER_TOKEN is not configured.',
      };
    } else {
      try {
        const accessible = await this.adsClient.accessibleCustomers(token);
        const resourceNames = accessible?.resourceNames || [];
        const customerIds = resourceNames
          .map((r) => r.replace('customers/', '').trim())
          .filter(Boolean);
        const targetId = resolvedCustomerId?.replace(/-/g, '') || customerIds[0];
        if (targetId) {
          resolvedCustomerId = targetId;
          adsCampaigns = await this.adsClient.campaigns(token, targetId, start, end);
        }
        adsServiceState = {
          available: true,
          status: 'CONNECTED',
          accountsCount: customerIds.length,
          customerIds,
        };
      } catch (err: any) {
        adsServiceState = {
          ...this.formatServiceFailure('Google Ads', err),
          accountsCount: 0,
        };
      }
    }

    let gbpServiceState: Record<string, any> = {
      available: false,
      status: 'UNAVAILABLE',
      locationsCount: 0,
    };
    let gbpLocations: any[] = [];
    let gbpReviewsSummary: { averageRating?: number; totalReviewCount?: number } = {};

    try {
      const accounts = await this.businessClient.accounts(token);
      const selectedAcc = conn.selectedAccount || accounts[0]?.name;
      if (accounts[0]?.accountName && !resolvedAccountName) {
        resolvedAccountName = accounts[0].accountName;
      }
      if (selectedAcc) {
        gbpLocations = await this.businessClient.locations(token, selectedAcc);
        const selectedLoc = conn.selectedLocation || gbpLocations[0]?.name;
        if (selectedLoc) {
          const rev = await this.reviewsClient
            .list(token, selectedAcc, selectedLoc)
            .catch(() => null);
          if (rev) {
            gbpReviewsSummary = {
              averageRating: rev.averageRating,
              totalReviewCount: rev.totalReviewCount,
            };
          }
        }
      }
      gbpServiceState = {
        available: true,
        status: 'CONNECTED',
        accountsCount: accounts.length,
        locationsCount: gbpLocations.length,
      };
    } catch (err: any) {
      gbpServiceState = {
        ...this.formatServiceFailure('Google Business Profile', err),
        locationsCount: 0,
      };
    }

    const totalAdSpend = adsCampaigns.reduce((s, c) => s + (Number(c.cost) || 0), 0);
    const totalImpressions = adsCampaigns.reduce(
      (s, c) => s + (Number(c.impressions) || 0),
      0,
    );
    const totalClicks = adsCampaigns.reduce((s, c) => s + (Number(c.clicks) || 0), 0);
    const totalConversions = adsCampaigns.reduce(
      (s, c) => s + (Number(c.conversions) || 0),
      0,
    );
    const activeCampaigns = adsCampaigns.filter(
      (c) => String(c.status || '').toUpperCase() === 'ENABLED',
    ).length;

    const anyAvailable = adsServiceState.available || gbpServiceState.available;
    if (anyAvailable) {
      this.lastSyncedAt = new Date().toISOString();
    }

    return {
      source: 'google-api-verified',
      connectionStatus: anyAvailable ? 'CONNECTED' : 'ERROR',
      errorCode: anyAvailable ? null : 'GOOGLE_API_ERROR',
      errorMessage: anyAvailable
        ? null
        : adsServiceState.error ||
          gbpServiceState.error ||
          'Connected Google account could not access Google Ads or Business Profile.',
      accountName: resolvedAccountName || resolvedCustomerId || 'Google Account',
      lastSyncedAt: anyAvailable ? this.lastSyncedAt : conn.lastSyncedAt,
      lastAttemptedAt: conn.lastAttemptedAt,
      services: {
        googleAds: adsServiceState,
        businessProfile: gbpServiceState,
      },
      kpis: {
        totalAdSpend: adsServiceState.available ? totalAdSpend : null,
        totalImpressions: adsServiceState.available ? totalImpressions : null,
        totalClicks: adsServiceState.available ? totalClicks : null,
        totalConversions: adsServiceState.available ? totalConversions : null,
        avgCpc:
          adsServiceState.available && totalClicks > 0
            ? Number((totalAdSpend / totalClicks).toFixed(2))
            : adsServiceState.available
              ? 0
              : null,
        activeCampaigns: adsServiceState.available ? activeCampaigns : null,
        rating: gbpReviewsSummary.averageRating ?? null,
        totalReviews: gbpReviewsSummary.totalReviewCount ?? null,
      },
    };
  }

  async getGoogleAdsAccounts() {
    const conn = await this.resolveConnection();
    if (conn.status !== 'CONNECTED' || !conn.accessToken) {
      return {
        connected: false,
        status: conn.status,
        errorCode: conn.errorCode,
        message: conn.message,
        accounts: [],
      };
    }

    try {
      const accessible = await this.adsClient.accessibleCustomers(conn.accessToken);
      const accounts = (accessible?.resourceNames || []).map((name) => ({
        resourceName: name,
        customerId: name.replace('customers/', ''),
      }));
      return {
        connected: true,
        status: 'CONNECTED',
        accounts,
      };
    } catch (err: any) {
      const failure = this.formatServiceFailure('Google Ads', err);
      return {
        connected: false,
        status: failure.status,
        message: failure.error,
        accounts: [],
      };
    }
  }

  async getCampaigns(query: { status?: string; search?: string } = {}) {
    const conn = await this.resolveConnection();
    if (conn.status !== 'CONNECTED' || !conn.accessToken) {
      return {
        connected: false,
        status: conn.status,
        message: conn.message,
        campaigns: [],
      };
    }

    try {
      const accessible = await this.adsClient.accessibleCustomers(conn.accessToken);
      const firstCustomer = (accessible?.resourceNames || [])[0]?.replace(
        'customers/',
        '',
      );
      const targetId = conn.selectedCustomerId?.replace(/-/g, '') || firstCustomer;
      if (!targetId) {
        return { connected: true, status: 'CONNECTED', campaigns: [] };
      }

      const { start, end } = this.dateRangeBounds('30d');
      let campaigns = await this.adsClient.campaigns(
        conn.accessToken,
        targetId,
        start,
        end,
      );
      if (query.status && query.status !== 'ALL') {
        campaigns = campaigns.filter(
          (c) => String(c.status || '').toUpperCase() === query.status!.toUpperCase(),
        );
      }
      if (query.search?.trim()) {
        const q = query.search.trim().toLowerCase();
        campaigns = campaigns.filter(
          (c) =>
            String(c.name || '').toLowerCase().includes(q) ||
            String(c.id || '').toLowerCase().includes(q),
        );
      }
      return { connected: true, status: 'CONNECTED', campaigns };
    } catch (err: any) {
      const failure = this.formatServiceFailure('Google Ads', err);
      return {
        connected: false,
        status: failure.status,
        message: failure.error,
        campaigns: [],
      };
    }
  }

  async createCampaign(..._args: unknown[]) {
    throw new ServiceUnavailableException(
      'Creating Google Ads campaigns directly from CRM is not enabled; manage campaigns in Google Ads.',
    );
  }

  async updateCampaignStatus(..._args: unknown[]) {
    throw new ServiceUnavailableException(
      'Mutating Google Ads campaign status is not enabled; manage campaigns in Google Ads.',
    );
  }

  async updateCampaignBudget(..._args: unknown[]) {
    throw new ServiceUnavailableException(
      'Mutating Google Ads campaign budgets is not enabled; manage budgets in Google Ads.',
    );
  }

  async syncGoogleAds() {
    const overview = await this.getOverview();
    if (overview.connectionStatus !== 'CONNECTED') {
      throw new ServiceUnavailableException(
        overview.errorMessage || 'Google account is not connected.',
      );
    }
    return {
      success: true,
      lastSyncedAt: overview.lastSyncedAt,
      message: 'Google Ads and Business Profile synchronized.',
    };
  }

  async getBusinessProfile(locationId?: string) {
    const conn = await this.resolveConnection();
    if (conn.status !== 'CONNECTED' || !conn.accessToken) {
      return {
        connected: false,
        status: conn.status,
        message: conn.message,
        profile: null,
        locations: [],
      };
    }

    try {
      const accounts = await this.businessClient.accounts(conn.accessToken);
      const selectedAccount = conn.selectedAccount || accounts[0]?.name;
      if (!selectedAccount) {
        return { connected: true, profile: null, locations: [] };
      }
      const locations = await this.businessClient.locations(
        conn.accessToken,
        selectedAccount,
      );
      const targetLoc =
        locations.find((l) => l.name === (locationId || conn.selectedLocation)) ||
        locations[0] ||
        null;

      const profile = targetLoc
        ? {
            id: targetLoc.name,
            name: targetLoc.title || '',
            category: targetLoc.categories?.primaryCategory?.displayName || '',
            description: targetLoc.profile?.description || '',
            phone: targetLoc.phoneNumbers?.primaryPhone || '',
            website: targetLoc.websiteUri || '',
            address: Array.isArray(targetLoc.storefrontAddress?.addressLines)
              ? targetLoc.storefrontAddress.addressLines.join(', ')
              : '',
            photos: [],
          }
        : null;

      return { connected: true, account: selectedAccount, profile, locations };
    } catch (err: any) {
      const failure = this.formatServiceFailure('Google Business Profile', err);
      return {
        connected: false,
        status: failure.status,
        message: failure.error,
        profile: null,
        locations: [],
      };
    }
  }

  async updateBusinessProfile(..._args: unknown[]) {
    throw new ServiceUnavailableException(
      'Direct Google Business Profile edits are disabled in read-only verification mode.',
    );
  }

  async addProfilePhoto(..._args: unknown[]) {
    throw new ServiceUnavailableException(
      'Direct Google Business Profile photo uploads are disabled in read-only verification mode.',
    );
  }

  async syncBusinessProfile(locationId?: string) {
    return this.getBusinessProfile(locationId);
  }

  async selectLocation(locationId: string) {
    if (!locationId) {
      throw new BadRequestException('locationId is required.');
    }
    await this.integrationSettings.updateIntegrationConfig('GOOGLE_BUSINESS_GROWTH', {
      config: { selectedLocation: locationId },
    });
    return { success: true, selectedLocation: locationId };
  }

  async getReviews(_query: Record<string, any> = {}) {
    const conn = await this.resolveConnection();
    if (conn.status !== 'CONNECTED' || !conn.accessToken) {
      return {
        connected: false,
        status: conn.status,
        message: conn.message,
        reviews: [],
        summary: { averageRating: null, totalReviewCount: 0, unansweredCount: 0 },
      };
    }

    try {
      const accounts = await this.businessClient.accounts(conn.accessToken);
      const selectedAccount = conn.selectedAccount || accounts[0]?.name;
      if (!selectedAccount) {
        return {
          connected: true,
          reviews: [],
          summary: { averageRating: null, totalReviewCount: 0, unansweredCount: 0 },
        };
      }
      const locations = await this.businessClient.locations(
        conn.accessToken,
        selectedAccount,
      );
      const selectedLoc = conn.selectedLocation || locations[0]?.name;
      if (!selectedLoc) {
        return {
          connected: true,
          reviews: [],
          summary: { averageRating: null, totalReviewCount: 0, unansweredCount: 0 },
        };
      }

      const result = await this.reviewsClient.list(
        conn.accessToken,
        selectedAccount,
        selectedLoc,
      );
      const unansweredCount = (result.reviews || []).filter(
        (r: any) => !r.reviewReply?.comment,
      ).length;

      return {
        connected: true,
        reviews: result.reviews || [],
        summary: {
          averageRating: result.averageRating ?? null,
          totalReviewCount: result.totalReviewCount ?? (result.reviews || []).length,
          unansweredCount,
        },
      };
    } catch (err: any) {
      const failure = this.formatServiceFailure('Google Reviews', err);
      return {
        connected: false,
        status: failure.status,
        message: failure.error,
        reviews: [],
        summary: { averageRating: null, totalReviewCount: 0, unansweredCount: 0 },
      };
    }
  }

  async replyToReview(reviewId: string, dto: { replyText: string }) {
    const conn = await this.resolveConnection();
    if (conn.status !== 'CONNECTED' || !conn.accessToken) {
      throw new ServiceUnavailableException(
        conn.message || 'Google account is not connected.',
      );
    }
    const accounts = await this.businessClient.accounts(conn.accessToken);
    const selectedAccount = conn.selectedAccount || accounts[0]?.name;
    const locations = selectedAccount
      ? await this.businessClient.locations(conn.accessToken, selectedAccount)
      : [];
    const selectedLoc = conn.selectedLocation || locations[0]?.name;
    if (!selectedAccount || !selectedLoc) {
      throw new BadRequestException('No Google Business Profile location selected.');
    }
    return this.reviewsClient.reply(
      conn.accessToken,
      selectedAccount,
      selectedLoc,
      reviewId,
      dto.replyText,
    );
  }

  async generateAiReply(..._args: unknown[]) {
    throw new ServiceUnavailableException(
      'AI review draft generation requires configuring an AI provider.',
    );
  }

  async getAnalytics(dateRange = '30d') {
    const conn = await this.resolveConnection();
    if (conn.status !== 'CONNECTED' || !conn.accessToken) {
      return {
        connected: false,
        status: conn.status,
        message: conn.message,
        dailyMetrics: [],
      };
    }

    try {
      const accounts = await this.businessClient.accounts(conn.accessToken);
      const selectedAccount = conn.selectedAccount || accounts[0]?.name;
      const locations = selectedAccount
        ? await this.businessClient.locations(conn.accessToken, selectedAccount)
        : [];
      const selectedLoc = conn.selectedLocation || locations[0]?.name;
      if (!selectedLoc) {
        return { connected: true, dailyMetrics: [] };
      }

      const { start, end } = this.dateRangeBounds(dateRange);
      const data = await this.performanceClient.daily(
        conn.accessToken,
        selectedLoc,
        start,
        end,
      );
      return { connected: true, dateRange, start, end, performance: data };
    } catch (err: any) {
      const failure = this.formatServiceFailure('Google Performance', err);
      return {
        connected: false,
        status: failure.status,
        message: failure.error,
        dailyMetrics: [],
      };
    }
  }

  async getSettings() {
    const conn = await this.resolveConnection();
    return {
      connectionStatus: conn.status,
      errorCode: conn.errorCode,
      errorMessage: conn.message,
      scopes: GOOGLE_GROWTH_SCOPES,
      lastSyncedAt: conn.lastSyncedAt,
      lastAttemptedAt: conn.lastAttemptedAt,
      googleAds: {
        connected: conn.status === 'CONNECTED',
        customerId: conn.selectedCustomerId || null,
        accountName: conn.accountName || null,
      },
      businessProfile: {
        connected: conn.status === 'CONNECTED',
        account: conn.selectedAccount || null,
        location: conn.selectedLocation || null,
      },
    };
  }

  async updateSettings(dto: Record<string, any>, adminUserId?: number) {
    await this.integrationSettings.updateIntegrationConfig(
      'GOOGLE_BUSINESS_GROWTH',
      { config: dto },
      adminUserId,
    );
    return this.getSettings();
  }

  async connectGoogleOAuth(provider = 'GOOGLE_BUSINESS_GROWTH', adminUserId?: number) {
    const stored = await this.integrationSettings
      .getIntegrationConfig('GOOGLE_BUSINESS_GROWTH', { forceFresh: true })
      .catch(() => null);
    const credentials = (stored?.credentials || {}) as Record<string, any>;
    const config = (stored?.config || {}) as Record<string, any>;

    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const state = randomBytes(24).toString('base64url');

    const authorizationUrl = this.oauthClient.authorizationUrl(state, challenge, {
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret,
      redirectUri: config.redirectUri,
    });

    this.pendingStates.set(state, {
      verifier,
      provider,
      adminUserId,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });

    return { authorizationUrl, state };
  }

  async handleOAuthCallback(params: {
    code?: string;
    state?: string;
    oauthError?: string;
  }): Promise<string> {
    const frontendBase = String(
      process.env.ADMIN_PANEL_URL ||
        process.env.FRONTEND_URL ||
        'https://admin.qbapp.online',
    ).replace(/\/+$/, '');

    if (params.oauthError) {
      return `${frontendBase}/admin/business-growth?oauth=error&reason=${encodeURIComponent(params.oauthError)}`;
    }

    const entry = params.state ? this.pendingStates.get(params.state) : null;
    if (params.state) this.pendingStates.delete(params.state);

    if (!entry || entry.expiresAt < Date.now() || !params.code) {
      return `${frontendBase}/admin/business-growth?oauth=error&reason=invalid_or_expired_state`;
    }

    try {
      const stored = await this.integrationSettings
        .getIntegrationConfig('GOOGLE_BUSINESS_GROWTH', { forceFresh: true })
        .catch(() => null);
      const credentials = (stored?.credentials || {}) as Record<string, any>;
      const config = (stored?.config || {}) as Record<string, any>;

      const tokens = await this.oauthClient.exchangeCode(
        params.code,
        entry.verifier,
        {
          clientId: credentials.clientId,
          clientSecret: credentials.clientSecret,
          redirectUri: config.redirectUri,
        },
      );

      if (tokens.refresh_token) {
        await this.integrationSettings.updateIntegrationConfig(
          'GOOGLE_BUSINESS_GROWTH',
          {
            isEnabled: true,
            credentials: { refreshToken: tokens.refresh_token },
            config: { lastSyncedAt: new Date().toISOString() },
          },
          entry.adminUserId,
        );
      }

      return `${frontendBase}/admin/business-growth?oauth=connected`;
    } catch {
      return `${frontendBase}/admin/business-growth?oauth=error&reason=token_exchange_failed`;
    }
  }

  async disconnectGoogleOAuth(_provider = 'GOOGLE_BUSINESS_GROWTH', adminUserId?: number) {
    await this.integrationSettings.updateIntegrationConfig(
      'GOOGLE_BUSINESS_GROWTH',
      {
        isEnabled: false,
        credentials: { refreshToken: '' },
      },
      adminUserId,
    );
    return { success: true, status: 'DISCONNECTED' };
  }
}
