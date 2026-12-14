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
  lastRefreshedAt: string | null;
  accessTokenExpiresAt: string | null;
  refreshCount: number;
  scopes: string[];
  config: Record<string, any>;
  credentials: Record<string, any>;
}

interface PendingOAuthState {
  verifier: string;
  provider: string;
  adminUserId?: number;
  expiresAt: number;
}

const TOKEN_EXPIRY_BUFFER_MS = 60_000;

@Injectable()
export class BusinessGrowthService {
  private readonly logger = new Logger(BusinessGrowthService.name);
  private readonly pendingStates = new Map<string, PendingOAuthState>();
  private refreshInFlight: Promise<GoogleConnectionContext> | null = null;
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

  private tokenFingerprint(token: string): string {
    return createHash('sha256').update(token).digest('hex').slice(0, 16);
  }

  private async resolveConnection(forceRefresh = false): Promise<GoogleConnectionContext> {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const pending = this._resolveConnectionInternal(forceRefresh).finally(() => {
      if (this.refreshInFlight === pending) {
        this.refreshInFlight = null;
      }
    });
    this.refreshInFlight = pending;
    return pending;
  }

  private async _resolveConnectionInternal(forceRefresh = false): Promise<GoogleConnectionContext> {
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
    const storedAccessToken = String(credentials.accessToken || '').trim();
    const storedExpiresAt = config.accessTokenExpiresAt
      ? String(config.accessTokenExpiresAt)
      : null;

    const baseCtx: Omit<
      GoogleConnectionContext,
      'status' | 'errorCode' | 'message' | 'accessToken'
    > = {
      accountName: config.accountName || null,
      selectedCustomerId: config.selectedCustomerId || null,
      selectedAccount: config.selectedAccount || null,
      selectedLocation: config.selectedLocation || null,
      lastSyncedAt: config.lastSyncedAt || this.lastSyncedAt,
      lastAttemptedAt: nowIso,
      lastRefreshedAt: config.lastRefreshedAt || null,
      accessTokenExpiresAt: storedExpiresAt,
      refreshCount: Number(config.refreshCount || 0),
      scopes: Array.isArray(config.scopes) ? config.scopes : GOOGLE_GROWTH_SCOPES,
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

    if (config.tokenStatus === 'DISCONNECTED' || (!refreshToken && !storedAccessToken)) {
      return {
        ...baseCtx,
        status: 'DISCONNECTED',
        errorCode: 'DISCONNECTED',
        message:
          'No Google account is currently connected. Connect your Google account to sync Google Ads and Business Profile data.',
        accessToken: null,
      };
    }

    // Reuse stored valid access token when not expired (with 60s safety buffer)
    if (!forceRefresh && storedAccessToken && storedExpiresAt) {
      const expiresMs = Date.parse(storedExpiresAt);
      if (!Number.isNaN(expiresMs) && Date.now() < expiresMs - TOKEN_EXPIRY_BUFFER_MS) {
        return {
          ...baseCtx,
          status: 'CONNECTED',
          errorCode: null,
          message: null,
          accessToken: storedAccessToken,
        };
      }
    }

    if (!refreshToken) {
      return {
        ...baseCtx,
        status: 'EXPIRED',
        errorCode: 'TOKEN_EXPIRED',
        message:
          'Google access token expired and no refresh token is available. Please reconnect your Google account.',
        accessToken: null,
      };
    }

    // Do not repeatedly retry a known-revoked refresh token until a new token is saved/reconnected
    const currentFingerprint = this.tokenFingerprint(refreshToken);
    if (
      !forceRefresh &&
      config.tokenStatus === 'EXPIRED' &&
      config.revokedTokenFingerprint === currentFingerprint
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

    // Single-flight token refresh so parallel API requests share one refresh call
    const refreshPromise = (async (): Promise<GoogleConnectionContext> => {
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

        const refreshedAtIso = new Date().toISOString();
        const expiresInSec = Number(tokenResp.expires_in || 3600);
        const newExpiresAtIso = new Date(
          Date.now() + expiresInSec * 1000,
        ).toISOString();
        const nextRefreshToken = tokenResp.refresh_token || refreshToken;
        const nextRefreshCount = baseCtx.refreshCount + 1;
        const nextScopes = tokenResp.scope
          ? tokenResp.scope.split(/\s+/).filter(Boolean)
          : baseCtx.scopes;

        await this.integrationSettings
          .updateIntegrationConfig('GOOGLE_BUSINESS_GROWTH', {
            isEnabled: true,
            credentials: {
              accessToken: tokenResp.access_token,
              refreshToken: nextRefreshToken,
            },
            config: {
              tokenStatus: 'CONNECTED',
              accessTokenExpiresAt: newExpiresAtIso,
              lastRefreshedAt: refreshedAtIso,
              refreshCount: nextRefreshCount,
              scopes: nextScopes,
              revokedAt: null,
              revokedTokenFingerprint: null,
              lastSyncError: null,
            },
          })
          .catch((err) => {
            this.logger.warn(
              `[GOOGLE_GROWTH] Unable to persist refreshed token metadata: ${err?.message || 'unknown'}`,
            );
          });

        return {
          ...baseCtx,
          status: 'CONNECTED',
          errorCode: null,
          message: null,
          accessToken: tokenResp.access_token,
          accessTokenExpiresAt: newExpiresAtIso,
          lastRefreshedAt: refreshedAtIso,
          refreshCount: nextRefreshCount,
          scopes: nextScopes,
        };
      } catch (error: any) {
        const resp =
          typeof error?.getResponse === 'function' ? error.getResponse() : null;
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
          const revokedAtIso = new Date().toISOString();
          await this.integrationSettings
            .updateIntegrationConfig('GOOGLE_BUSINESS_GROWTH', {
              credentials: { accessToken: null },
              config: {
                tokenStatus: 'EXPIRED',
                revokedAt: revokedAtIso,
                revokedTokenFingerprint: currentFingerprint,
                lastSyncError:
                  'Google authorization expired or was revoked (invalid_grant).',
              },
            })
            .catch(() => null);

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
      } finally {
        this.refreshInFlight = null;
      }
    })();

    this.refreshInFlight = refreshPromise;
    return refreshPromise;
  }

  /**
   * Executes a Google API operation with the current valid access token, and if
   * Google rejects it with HTTP 401, forces a single token refresh and retries once.
   */
  private async withGoogleTokenRetry<T>(
    initialToken: string,
    fn: (token: string) => Promise<T>,
  ): Promise<{ result: T; token: string }> {
    try {
      const result = await fn(initialToken);
      return { result, token: initialToken };
    } catch (err: any) {
      const resp = typeof err?.getResponse === 'function' ? err.getResponse() : null;
      if (resp?.providerStatus === 401) {
        const refreshed = await this.resolveConnection(true);
        if (refreshed.status === 'CONNECTED' && refreshed.accessToken) {
          const retryResult = await fn(refreshed.accessToken);
          return { result: retryResult, token: refreshed.accessToken };
        }
      }
      throw err;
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
        lastRefreshedAt: conn.lastRefreshedAt,
        scopes: conn.scopes,
        services: {
          googleAds: { available: false, status: conn.status, accountsCount: 0 },
          businessProfile: { available: false, status: conn.status, locationsCount: 0 },
        },
        kpis: null,
      };
    }

    let token = conn.accessToken;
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
        const adsCall = await this.withGoogleTokenRetry(token, async (tok) => {
          const accessible = await this.adsClient.accessibleCustomers(tok);
          const resourceNames = accessible?.resourceNames || [];
          const customerIds = resourceNames
            .map((r) => r.replace('customers/', '').trim())
            .filter(Boolean);
          const targetId = resolvedCustomerId?.replace(/-/g, '') || customerIds[0];
          const campaigns = targetId
            ? await this.adsClient.campaigns(tok, targetId, start, end)
            : [];
          return { customerIds, targetId, campaigns };
        });
        token = adsCall.token;
        resolvedCustomerId = adsCall.result.targetId || resolvedCustomerId;
        adsCampaigns = adsCall.result.campaigns;
        adsServiceState = {
          available: true,
          status: 'CONNECTED',
          accountsCount: adsCall.result.customerIds.length,
          customerIds: adsCall.result.customerIds,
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
    let resolvedAccountRef = conn.selectedAccount;
    let resolvedLocationRef = conn.selectedLocation;

    try {
      const gbpCall = await this.withGoogleTokenRetry(token, async (tok) => {
        const accounts = await this.businessClient.accounts(tok);
        const selectedAcc = conn.selectedAccount || accounts[0]?.name;
        const accountTitle = accounts[0]?.accountName || null;
        let locations: any[] = [];
        let reviewsSummary: { averageRating?: number; totalReviewCount?: number } = {};
        let selectedLoc: string | null = null;
        if (selectedAcc) {
          locations = await this.businessClient.locations(tok, selectedAcc);
          selectedLoc = conn.selectedLocation || locations[0]?.name || null;
          if (selectedLoc) {
            const rev = await this.reviewsClient
              .list(tok, selectedAcc, selectedLoc)
              .catch(() => null);
            if (rev) {
              reviewsSummary = {
                averageRating: rev.averageRating,
                totalReviewCount: rev.totalReviewCount,
              };
            }
          }
        }
        return { accounts, selectedAcc, accountTitle, locations, selectedLoc, reviewsSummary };
      });

      token = gbpCall.token;
      gbpLocations = gbpCall.result.locations;
      gbpReviewsSummary = gbpCall.result.reviewsSummary;
      resolvedAccountRef = gbpCall.result.selectedAcc || resolvedAccountRef;
      resolvedLocationRef = gbpCall.result.selectedLoc || resolvedLocationRef;
      if (gbpCall.result.accountTitle && !resolvedAccountName) {
        resolvedAccountName = gbpCall.result.accountTitle;
      }

      gbpServiceState = {
        available: true,
        status: 'CONNECTED',
        accountsCount: gbpCall.result.accounts.length,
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
    const syncedNow = anyAvailable ? new Date().toISOString() : null;
    if (syncedNow) {
      this.lastSyncedAt = syncedNow;
      await this.integrationSettings
        .updateIntegrationConfig('GOOGLE_BUSINESS_GROWTH', {
          config: {
            lastSyncedAt: syncedNow,
            lastAttemptedAt: conn.lastAttemptedAt,
            lastSyncError: null,
            ...(resolvedAccountName ? { accountName: resolvedAccountName } : {}),
            ...(resolvedCustomerId ? { selectedCustomerId: resolvedCustomerId } : {}),
            ...(resolvedAccountRef ? { selectedAccount: resolvedAccountRef } : {}),
            ...(resolvedLocationRef ? { selectedLocation: resolvedLocationRef } : {}),
          },
        })
        .catch(() => null);
    } else {
      const safeErr =
        adsServiceState.error ||
        gbpServiceState.error ||
        'Connected Google account could not access Google Ads or Business Profile.';
      await this.integrationSettings
        .updateIntegrationConfig('GOOGLE_BUSINESS_GROWTH', {
          config: {
            lastAttemptedAt: conn.lastAttemptedAt,
            lastSyncError: safeErr,
          },
        })
        .catch(() => null);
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
      lastSyncedAt: syncedNow ?? conn.lastSyncedAt,
      lastAttemptedAt: conn.lastAttemptedAt,
      lastRefreshedAt: conn.lastRefreshedAt,
      scopes: conn.scopes,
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
      const { result: accessible } = await this.withGoogleTokenRetry(
        conn.accessToken,
        (tok) => this.adsClient.accessibleCustomers(tok),
      );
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
      const { start, end } = this.dateRangeBounds('30d');
      const { result: fetched } = await this.withGoogleTokenRetry(
        conn.accessToken,
        async (tok) => {
          const accessible = await this.adsClient.accessibleCustomers(tok);
          const firstCustomer = (accessible?.resourceNames || [])[0]?.replace(
            'customers/',
            '',
          );
          const targetId = conn.selectedCustomerId?.replace(/-/g, '') || firstCustomer;
          if (!targetId) return [];
          return this.adsClient.campaigns(tok, targetId, start, end);
        },
      );

      let campaigns = fetched;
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
      const { result } = await this.withGoogleTokenRetry(
        conn.accessToken,
        async (tok) => {
          const accounts = await this.businessClient.accounts(tok);
          const selectedAccount = conn.selectedAccount || accounts[0]?.name;
          if (!selectedAccount) {
            return { selectedAccount: null, locations: [] };
          }
          const locations = await this.businessClient.locations(tok, selectedAccount);
          return { selectedAccount, locations };
        },
      );

      if (!result.selectedAccount) {
        return { connected: true, profile: null, locations: [] };
      }

      const targetLoc =
        result.locations.find(
          (l) => l.name === (locationId || conn.selectedLocation),
        ) ||
        result.locations[0] ||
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

      return {
        connected: true,
        account: result.selectedAccount,
        profile,
        locations: result.locations,
      };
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
      const { result } = await this.withGoogleTokenRetry(
        conn.accessToken,
        async (tok) => {
          const accounts = await this.businessClient.accounts(tok);
          const selectedAccount = conn.selectedAccount || accounts[0]?.name;
          if (!selectedAccount) return null;
          const locations = await this.businessClient.locations(tok, selectedAccount);
          const selectedLoc = conn.selectedLocation || locations[0]?.name;
          if (!selectedLoc) return null;
          return this.reviewsClient.list(tok, selectedAccount, selectedLoc);
        },
      );

      if (!result) {
        return {
          connected: true,
          reviews: [],
          summary: { averageRating: null, totalReviewCount: 0, unansweredCount: 0 },
        };
      }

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
    const { result } = await this.withGoogleTokenRetry(
      conn.accessToken,
      async (tok) => {
        const accounts = await this.businessClient.accounts(tok);
        const selectedAccount = conn.selectedAccount || accounts[0]?.name;
        const locations = selectedAccount
          ? await this.businessClient.locations(tok, selectedAccount)
          : [];
        const selectedLoc = conn.selectedLocation || locations[0]?.name;
        if (!selectedAccount || !selectedLoc) {
          throw new BadRequestException('No Google Business Profile location selected.');
        }
        return this.reviewsClient.reply(
          tok,
          selectedAccount,
          selectedLoc,
          reviewId,
          dto.replyText,
        );
      },
    );
    return result;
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
      const { start, end } = this.dateRangeBounds(dateRange);
      const { result: data } = await this.withGoogleTokenRetry(
        conn.accessToken,
        async (tok) => {
          const accounts = await this.businessClient.accounts(tok);
          const selectedAccount = conn.selectedAccount || accounts[0]?.name;
          const locations = selectedAccount
            ? await this.businessClient.locations(tok, selectedAccount)
            : [];
          const selectedLoc = conn.selectedLocation || locations[0]?.name;
          if (!selectedLoc) return null;
          return this.performanceClient.daily(tok, selectedLoc, start, end);
        },
      );

      if (!data) {
        return { connected: true, dailyMetrics: [] };
      }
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
      scopes: conn.scopes,
      lastSyncedAt: conn.lastSyncedAt,
      lastAttemptedAt: conn.lastAttemptedAt,
      lastRefreshedAt: conn.lastRefreshedAt,
      accessTokenExpiresAt: conn.accessTokenExpiresAt,
      refreshCount: conn.refreshCount,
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

      const nowIso = new Date().toISOString();
      const expiresInSec = Number(tokens.expires_in || 3600);
      const expiresAtIso = new Date(Date.now() + expiresInSec * 1000).toISOString();
      const preservedRefreshToken =
        tokens.refresh_token || credentials.refreshToken || undefined;

      await this.integrationSettings.updateIntegrationConfig(
        'GOOGLE_BUSINESS_GROWTH',
        {
          isEnabled: true,
          credentials: {
            accessToken: tokens.access_token,
            ...(preservedRefreshToken ? { refreshToken: preservedRefreshToken } : {}),
          },
          config: {
            tokenStatus: 'CONNECTED',
            accessTokenExpiresAt: expiresAtIso,
            lastRefreshedAt: nowIso,
            revokedAt: null,
            revokedTokenFingerprint: null,
            lastSyncError: null,
            scopes: tokens.scope
              ? tokens.scope.split(/\s+/).filter(Boolean)
              : GOOGLE_GROWTH_SCOPES,
          },
        },
        entry.adminUserId,
      );

      // Trigger an initial synchronization using the new tokens (updates lastSyncedAt only if real sync succeeds)
      await this.getOverview().catch(() => null);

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
        credentials: { accessToken: null, refreshToken: null },
        config: {
          tokenStatus: 'DISCONNECTED',
          accessTokenExpiresAt: null,
          revokedAt: null,
          revokedTokenFingerprint: null,
        },
      },
      adminUserId,
    );
    return { success: true, status: 'DISCONNECTED' };
  }
}
