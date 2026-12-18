import { Injectable, Logger, Optional } from '@nestjs/common';
import axios, { AxiosError } from 'axios';
import {
  META_BILLING_ALL_OAUTH_SCOPES,
  META_GRAPH_API_VERSION,
} from './meta-billing.constants';
import { IntegrationSettingsService } from '../integration-settings/integration-settings.service';

export class MetaGraphApiError extends Error {
  constructor(
    message: string,
    public readonly code: number | undefined,
    public readonly httpStatus: number | undefined,
    public readonly isTokenExpired: boolean = false,
    public readonly isPermissionError: boolean = false,
    public readonly isRateLimited: boolean = false,
    public readonly subcode?: number,
    public readonly endpoint?: string,
  ) {
    super(message);
    this.name = 'MetaGraphApiError';
  }
}

export interface MetaPermissionStatus {
  granted: string[];
  declined: string[];
}

export interface MetaDiscoveredWaba {
  wabaId: string;
  wabaName: string;
  currency: string | null;
  timezoneId: string | null;
  accountReviewStatus: string | null;
  billingArrangement: string;
  onBehalfOfInfo: Record<string, any> | null;
  phoneNumbers: Array<{
    id: string;
    displayPhoneNumber: string;
    verifiedName: string | null;
    qualityRating: string | null;
    status: string | null;
  }>;
}

export interface MetaDiscoveredAdAccount {
  adAccountId: string;
  actId: string;
  adAccountName: string;
  currency: string | null;
  timezoneName: string | null;
  accountStatus: number | null;
  disableReason: number | null;
  billingType: 'PREPAID' | 'AUTOMATIC' | 'INVOICE' | 'UNKNOWN';
  isPrepayAccount: boolean;
  availableFunds: number | null;
  outstandingAmount: number | null;
  amountSpent: number | null;
  spendCap: number | null;
  fundingSourceDisplay: string | null;
  fundingSourceType: number | null;
}

export interface MetaAdAccountTransaction {
  id: string;
  time: string | null;
  amount: number | null;
  currency: string | null;
  paymentOption: string | null;
  status: string;
  chargeType: string | null;
  billingEvent: string | null;
  metaReferenceId: string | null;
}

@Injectable()
export class MetaGraphClientService {
  private readonly logger = new Logger(MetaGraphClientService.name);
  private readonly apiVersion = META_GRAPH_API_VERSION;

  constructor(
    @Optional() private readonly integrationSettings?: IntegrationSettingsService,
  ) {}

  private async getAppConfig() {
    let integration: any = null;
    try {
      integration = await this.integrationSettings?.getIntegrationConfig('WHATSAPP');
    } catch (error: any) {
      this.logger.warn(`[META_APP_CONFIG] WhatsApp integration settings unavailable: ${error?.message || error}`);
    }
    const credentials = integration?.credentials || {};
    const config = integration?.config || {};
    const appId = String(
      credentials.metaAppId || credentials.appId || config.metaAppId || config.appId || process.env.META_APP_ID || '',
    ).trim();
    const appSecret = String(
      credentials.metaAppSecret || credentials.appSecret || config.metaAppSecret || process.env.META_APP_SECRET || '',
    ).trim();
    const defaultRedirectUri = String(
      config.metaOAuthRedirectUri || config.oauthRedirectUri || config.redirectUri || process.env.META_OAUTH_REDIRECT_URI || '',
    ).trim();
    return { appId, appSecret, defaultRedirectUri };
  }

  async buildOAuthUrl(
    state: string,
    redirectUri?: string,
    options?: { reauthorize?: boolean; scopes?: readonly string[] },
  ): Promise<string> {
    const { appId, defaultRedirectUri } = await this.getAppConfig();
    const resolvedRedirect = redirectUri || defaultRedirectUri;
    if (!appId) {
      throw new Error('META_APP_ID is not configured on the server.');
    }
    if (!resolvedRedirect) {
      throw new Error('META_OAUTH_REDIRECT_URI is not configured.');
    }

    const scopes = options?.scopes?.length
      ? options.scopes
      : META_BILLING_ALL_OAUTH_SCOPES;

    const params = new URLSearchParams({
      client_id: appId,
      redirect_uri: resolvedRedirect,
      state,
      response_type: 'code',
      scope: scopes.join(','),
    });

    if (options?.reauthorize) {
      params.set('auth_type', 'rerequest');
    }

    return `https://www.facebook.com/${this.apiVersion}/dialog/oauth?${params.toString()}`;
  }

  private async requestWithRetry<T = any>(
    url: string,
    params: Record<string, any>,
    maxRetries = 2,
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      try {
        const res = await axios.get<T>(url, {
          params,
          timeout: 15000,
        });
        return res.data;
      } catch (err) {
        const axiosErr = err as AxiosError<any>;
        const status = axiosErr?.response?.status;
        const metaErr = axiosErr?.response?.data?.error;
        const metaCode = typeof metaErr?.code === 'number' ? metaErr.code : undefined;
        const metaSubcode =
          typeof metaErr?.error_subcode === 'number' ? metaErr.error_subcode : undefined;
        const message = metaErr?.message || axiosErr?.message || 'Meta Graph API request failed';
        const safeEndpoint = url.replace(/access_token=[^&]+/gi, 'access_token=***');

        const isTokenExpired = metaCode === 190 || status === 401;
        const isPermissionError =
          metaCode === 10 || metaCode === 200 || metaCode === 294 || status === 403;
        const isRateLimited =
          status === 429 || metaCode === 4 || metaCode === 17 || metaCode === 32 || metaCode === 613;
        const isTransient =
          isRateLimited || status === 500 || status === 502 || status === 503 || status === 504;

        if (isTransient && attempt < maxRetries) {
          attempt += 1;
          const backoffMs = 400 * Math.pow(2, attempt);
          this.logger.warn(
            `[META_GRAPH_RETRY] endpoint=${safeEndpoint} attempt=${attempt}/${maxRetries} backoffMs=${backoffMs} status=${status} code=${metaCode} subcode=${metaSubcode ?? 'none'}`,
          );
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }

        this.logger.warn(
          `[META_BILLING_GRAPH] endpoint=${safeEndpoint} httpStatus=${status ?? 'network'} metaCode=${metaCode ?? 'none'} subcode=${metaSubcode ?? 'none'} tokenExpired=${isTokenExpired} permissionError=${isPermissionError} message=${message}`,
        );

        throw new MetaGraphApiError(
          message,
          metaCode,
          status,
          isTokenExpired,
          isPermissionError,
          isRateLimited,
          metaSubcode,
          safeEndpoint,
        );
      }
    }
  }

  async exchangeCodeForLongLivedToken(
    code: string,
    redirectUri?: string,
  ): Promise<{ accessToken: string; expiresInSeconds: number | null }> {
    const { appId, appSecret, defaultRedirectUri } = await this.getAppConfig();
    const resolvedRedirect = redirectUri || defaultRedirectUri;
    if (!appId || !appSecret) {
      throw new Error('META_APP_ID and META_APP_SECRET must be configured on the server.');
    }

    const shortRes = await this.requestWithRetry<{
      access_token: string;
      expires_in?: number;
    }>(`https://graph.facebook.com/${this.apiVersion}/oauth/access_token`, {
      client_id: appId,
      client_secret: appSecret,
      redirect_uri: resolvedRedirect,
      code,
    });

    try {
      const longRes = await this.requestWithRetry<{
        access_token: string;
        expires_in?: number;
      }>(`https://graph.facebook.com/${this.apiVersion}/oauth/access_token`, {
        grant_type: 'fb_exchange_token',
        client_id: appId,
        client_secret: appSecret,
        fb_exchange_token: shortRes.access_token,
      });

      return {
        accessToken: longRes.access_token,
        expiresInSeconds: longRes.expires_in ?? 60 * 24 * 3600,
      };
    } catch {
      // Fall back to short-lived token if exchange is not supported for this token type
      return {
        accessToken: shortRes.access_token,
        expiresInSeconds: shortRes.expires_in ?? null,
      };
    }
  }

  async getMeAndPermissions(accessToken: string): Promise<{
    id: string;
    name: string;
    permissions: MetaPermissionStatus;
  }> {
    const [me, perms] = await Promise.all([
      this.requestWithRetry<{ id: string; name?: string }>(
        `https://graph.facebook.com/${this.apiVersion}/me`,
        { fields: 'id,name', access_token: accessToken },
      ),
      this.requestWithRetry<{
        data?: Array<{ permission: string; status: string }>;
      }>(`https://graph.facebook.com/${this.apiVersion}/me/permissions`, {
        access_token: accessToken,
      }).catch((err) => {
        if (err instanceof MetaGraphApiError && err.isTokenExpired) throw err;
        return { data: [] };
      }),
    ]);

    const granted: string[] = [];
    const declined: string[] = [];
    for (const item of perms?.data || []) {
      if (item.status === 'granted') granted.push(item.permission);
      else declined.push(item.permission);
    }

    return {
      id: me.id,
      name: me.name || `Meta User ${me.id}`,
      permissions: { granted, declined },
    };
  }

  async discoverBusinesses(
    accessToken: string,
  ): Promise<Array<{ id: string; name: string }>> {
    const res = await this.requestWithRetry<{
      data?: Array<{ id: string; name?: string }>;
    }>(`https://graph.facebook.com/${this.apiVersion}/me/businesses`, {
      fields: 'id,name,verification_status',
      limit: 50,
      access_token: accessToken,
    });

    return (res?.data || []).map((b) => ({
      id: String(b.id),
      name: b.name || `Business ${b.id}`,
    }));
  }

  async discoverBusinessWabas(
    businessId: string,
    accessToken: string,
  ): Promise<MetaDiscoveredWaba[]> {
    const fields =
      'id,name,currency,timezone_id,account_review_status,on_behalf_of_business_info';
    const [owned, client] = await Promise.all([
      this.requestWithRetry<{ data?: any[] }>(
        `https://graph.facebook.com/${this.apiVersion}/${encodeURIComponent(businessId)}/owned_whatsapp_business_accounts`,
        { fields, limit: 50, access_token: accessToken },
      ).catch((err) => {
        if (err instanceof MetaGraphApiError && err.isTokenExpired) throw err;
        return { data: [] };
      }),
      this.requestWithRetry<{ data?: any[] }>(
        `https://graph.facebook.com/${this.apiVersion}/${encodeURIComponent(businessId)}/client_whatsapp_business_accounts`,
        { fields, limit: 50, access_token: accessToken },
      ).catch((err) => {
        if (err instanceof MetaGraphApiError && err.isTokenExpired) throw err;
        return { data: [] };
      }),
    ]);

    const byId = new Map<string, any>();
    for (const w of [...(owned?.data || []), ...(client?.data || [])]) {
      if (w?.id && !byId.has(String(w.id))) {
        byId.set(String(w.id), w);
      }
    }

    const results: MetaDiscoveredWaba[] = [];
    for (const w of byId.values()) {
      const phoneRes = await this.requestWithRetry<{ data?: any[] }>(
        `https://graph.facebook.com/${this.apiVersion}/${encodeURIComponent(w.id)}/phone_numbers`,
        {
          fields: 'id,display_phone_number,verified_name,quality_rating,status',
          limit: 50,
          access_token: accessToken,
        },
      ).catch(() => ({ data: [] }));

      const onBehalf = w.on_behalf_of_business_info || null;
      const billingArrangement = onBehalf
        ? 'ON_BEHALF_OF'
        : 'DIRECT_META_BILLING';

      results.push({
        wabaId: String(w.id),
        wabaName: w.name || `WABA ${w.id}`,
        currency: w.currency || null,
        timezoneId: w.timezone_id ? String(w.timezone_id) : null,
        accountReviewStatus: w.account_review_status || null,
        billingArrangement,
        onBehalfOfInfo: onBehalf,
        phoneNumbers: (phoneRes?.data || []).map((p: any) => ({
          id: String(p.id),
          displayPhoneNumber: p.display_phone_number || '',
          verifiedName: p.verified_name || null,
          qualityRating: p.quality_rating || null,
          status: p.status || null,
        })),
      });
    }

    return results;
  }

  async getWabaById(
    wabaId: string,
    accessToken: string,
  ): Promise<MetaDiscoveredWaba | null> {
    const cleanWabaId = String(wabaId || '').trim();
    if (!cleanWabaId) return null;

    const w = await this.requestWithRetry<any>(
      `https://graph.facebook.com/${this.apiVersion}/${encodeURIComponent(cleanWabaId)}`,
      {
        fields: 'id,name,currency,timezone_id,account_review_status,on_behalf_of_business_info',
        access_token: accessToken,
      },
    );

    const phoneRes = await this.requestWithRetry<{ data?: any[] }>(
      `https://graph.facebook.com/${this.apiVersion}/${encodeURIComponent(cleanWabaId)}/phone_numbers`,
      {
        fields: 'id,display_phone_number,verified_name,quality_rating,status',
        limit: 50,
        access_token: accessToken,
      },
    ).catch(() => ({ data: [] }));

    const onBehalf = w?.on_behalf_of_business_info || null;
    return {
      wabaId: String(w?.id || cleanWabaId),
      wabaName: w?.name || `WABA ${cleanWabaId}`,
      currency: w?.currency || null,
      timezoneId: w?.timezone_id ? String(w.timezone_id) : null,
      accountReviewStatus: w?.account_review_status || null,
      billingArrangement: onBehalf ? 'ON_BEHALF_OF' : 'DIRECT_META_BILLING',
      onBehalfOfInfo: onBehalf,
      phoneNumbers: (phoneRes?.data || []).map((p: any) => ({
        id: String(p.id),
        displayPhoneNumber: p.display_phone_number || '',
        verifiedName: p.verified_name || null,
        qualityRating: p.quality_rating || null,
        status: p.status || null,
      })),
    };
  }

  private parseMinorCurrency(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === '') return null;
    const num = Number(raw);
    if (!Number.isFinite(num)) return null;
    return Number((num / 100).toFixed(2));
  }

  private mapAdAccount(raw: any): MetaDiscoveredAdAccount {
    const cleanId = String(raw.account_id || raw.id || '').replace(/^act_/, '');
    const actId = raw.id?.startsWith('act_') ? String(raw.id) : `act_${cleanId}`;
    const isPrepay = raw.is_prepay_account === true;
    const fundingType =
      typeof raw.funding_source_details?.type === 'number'
        ? raw.funding_source_details.type
        : null;
    const fundingDisplay = raw.funding_source_details?.display_string || null;

    let billingType: 'PREPAID' | 'AUTOMATIC' | 'INVOICE' | 'UNKNOWN' = 'UNKNOWN';
    if (isPrepay) {
      billingType = 'PREPAID';
    } else if (
      fundingType === 20 ||
      (typeof fundingDisplay === 'string' &&
        fundingDisplay.toLowerCase().includes('invoice'))
    ) {
      billingType = 'INVOICE';
    } else if (raw.funding_source_details) {
      billingType = 'AUTOMATIC';
    }

    const balanceMajor = this.parseMinorCurrency(raw.balance);
    const availableFunds = isPrepay ? balanceMajor : null;
    const outstandingAmount = !isPrepay && balanceMajor !== null ? balanceMajor : null;

    return {
      adAccountId: cleanId,
      actId,
      adAccountName: raw.name || `Ad Account ${cleanId}`,
      currency: raw.currency || null,
      timezoneName: raw.timezone_name || null,
      accountStatus: typeof raw.account_status === 'number' ? raw.account_status : null,
      disableReason: typeof raw.disable_reason === 'number' ? raw.disable_reason : null,
      billingType,
      isPrepayAccount: isPrepay,
      availableFunds,
      outstandingAmount,
      amountSpent: this.parseMinorCurrency(raw.amount_spent),
      spendCap: this.parseMinorCurrency(raw.spend_cap),
      fundingSourceDisplay: fundingDisplay,
      fundingSourceType: fundingType,
    };
  }

  async discoverBusinessAdAccounts(
    businessId: string,
    accessToken: string,
    options?: { allowUnmatchedMeFallback?: boolean },
  ): Promise<MetaDiscoveredAdAccount[]> {
    const fields =
      'id,account_id,name,currency,timezone_name,account_status,balance,amount_spent,spend_cap,funding_source_details,is_prepay_account,disable_reason';
    let lastError: MetaGraphApiError | null = null;
    let anySucceeded = false;

    const logMetaErr = (endpoint: string, err: unknown) => {
      if (err instanceof MetaGraphApiError) {
        this.logger.warn(
          `[META_BILLING_DIAGNOSTICS] portfolioId=${businessId} endpoint=${endpoint} status=${err.httpStatus ?? 'unknown'} metaCode=${err.code ?? 'none'} subcode=${err.subcode ?? 'none'} message="${err.message}"`,
        );
      }
    };

    const [owned, client] = await Promise.all([
      this.requestWithRetry<{ data?: any[] }>(
        `https://graph.facebook.com/${this.apiVersion}/${encodeURIComponent(businessId)}/owned_ad_accounts`,
        { fields, limit: 50, access_token: accessToken },
      )
        .then((res) => {
          anySucceeded = true;
          this.logger.log(
            `[META_BILLING_DIAGNOSTICS] portfolioId=${businessId} endpoint=owned_ad_accounts status=200 count=${res?.data?.length ?? 0}`,
          );
          return res;
        })
        .catch((err) => {
          logMetaErr('owned_ad_accounts', err);
          if (err instanceof MetaGraphApiError) {
            if (err.isTokenExpired) throw err;
            lastError = err;
          }
          return { data: [] };
        }),
      this.requestWithRetry<{ data?: any[] }>(
        `https://graph.facebook.com/${this.apiVersion}/${encodeURIComponent(businessId)}/client_ad_accounts`,
        { fields, limit: 50, access_token: accessToken },
      )
        .then((res) => {
          anySucceeded = true;
          this.logger.log(
            `[META_BILLING_DIAGNOSTICS] portfolioId=${businessId} endpoint=client_ad_accounts status=200 count=${res?.data?.length ?? 0}`,
          );
          return res;
        })
        .catch((err) => {
          logMetaErr('client_ad_accounts', err);
          if (err instanceof MetaGraphApiError) {
            if (err.isTokenExpired) throw err;
            lastError = err;
          }
          return { data: [] };
        }),
    ]);

    const byId = new Map<string, MetaDiscoveredAdAccount>();
    for (const raw of [...(owned?.data || []), ...(client?.data || [])]) {
      const mapped = this.mapAdAccount(raw);
      if (mapped.adAccountId && !byId.has(mapped.adAccountId)) {
        if (mapped.availableFunds === null && mapped.outstandingAmount === null) {
          this.logger.warn(
            `[META_BILLING_DIAGNOSTICS] portfolioId=${businessId} adAccountId=${mapped.actId} billingType=${mapped.billingType} unavailableFields=availableFunds,outstandingAmount`,
          );
        }
        byId.set(mapped.adAccountId, mapped);
      }
    }

    if (byId.size === 0) {
      const meAds = await this.requestWithRetry<{ data?: any[] }>(
        `https://graph.facebook.com/${this.apiVersion}/me/adaccounts`,
        { fields: `${fields},business{id}`, limit: 50, access_token: accessToken },
      )
        .then((res) => {
          anySucceeded = true;
          this.logger.log(
            `[META_BILLING_DIAGNOSTICS] portfolioId=${businessId} endpoint=me/adaccounts status=200 count=${res?.data?.length ?? 0}`,
          );
          return res;
        })
        .catch((err) => {
          logMetaErr('me/adaccounts', err);
          if (err instanceof MetaGraphApiError) {
            if (err.isTokenExpired) throw err;
            lastError = err;
          }
          return { data: [] };
        });
      for (const raw of meAds?.data || []) {
        const rawBizId = raw?.business?.id ? String(raw.business.id) : null;
        if (
          !options?.allowUnmatchedMeFallback &&
          rawBizId &&
          rawBizId !== String(businessId)
        ) {
          continue;
        }
        const mapped = this.mapAdAccount(raw);
        if (mapped.adAccountId && !byId.has(mapped.adAccountId)) {
          byId.set(mapped.adAccountId, mapped);
        }
      }
    }

    if (!anySucceeded && lastError) {
      throw lastError;
    }

    this.logger.log(
      `[META_BILLING_DIAGNOSTICS] portfolioId=${businessId} discoveredAdAccounts=${byId.size}`,
    );
    return Array.from(byId.values());
  }

  async fetchAdAccountTransactions(
    actId: string,
    accessToken: string,
    options?: { since?: string; until?: string; limit?: number },
  ): Promise<{
    transactions: MetaAdAccountTransaction[];
    unavailableReason: string | null;
  }> {
    const cleanActId = actId.startsWith('act_') ? actId : `act_${actId}`;
    const params: Record<string, any> = {
      fields:
        'id,time,amount,currency,payment_option,provider_amount,status,charge_type,billing_event,fatura_id',
      limit: Math.min(Math.max(Number(options?.limit || 25), 1), 100),
      access_token: accessToken,
    };
    if (options?.since) {
      const sinceTs = Math.floor(new Date(options.since).getTime() / 1000);
      if (Number.isFinite(sinceTs) && sinceTs > 0) params.since = sinceTs;
    }
    if (options?.until) {
      const untilDate = new Date(options.until);
      untilDate.setUTCHours(23, 59, 59, 999);
      const untilTs = Math.floor(untilDate.getTime() / 1000);
      if (Number.isFinite(untilTs) && untilTs > 0) params.until = untilTs;
    }

    try {
      const res = await this.requestWithRetry<{ data?: any[] }>(
        `https://graph.facebook.com/${this.apiVersion}/${encodeURIComponent(cleanActId)}/transactions`,
        params,
      );
      const transactions: MetaAdAccountTransaction[] = (res?.data || []).map(
        (tx: any) => {
          const rawTime = tx?.time;
          const isoTime =
            typeof rawTime === 'number'
              ? new Date(rawTime * 1000).toISOString()
              : typeof rawTime === 'string' && rawTime
                ? new Date(rawTime).toISOString()
                : null;
          const rawAmount =
            tx?.provider_amount?.amount ?? tx?.amount ?? null;
          const numAmount =
            rawAmount !== null && rawAmount !== undefined && rawAmount !== ''
              ? Number(rawAmount)
              : null;
          const normalizedStatus = String(tx?.status || 'UNKNOWN')
            .trim()
            .toUpperCase();
          return {
            id: String(tx?.id || ''),
            time: isoTime,
            amount:
              numAmount !== null && Number.isFinite(numAmount)
                ? Number((numAmount / 100).toFixed(2))
                : null,
            currency:
              tx?.provider_amount?.currency || tx?.currency || null,
            paymentOption: tx?.payment_option
              ? String(tx.payment_option)
              : null,
            status: normalizedStatus || 'UNKNOWN',
            chargeType: tx?.charge_type ? String(tx.charge_type) : null,
            billingEvent: tx?.billing_event ? String(tx.billing_event) : null,
            metaReferenceId: tx?.fatura_id
              ? String(tx.fatura_id)
              : tx?.id
                ? String(tx.id)
                : null,
          };
        },
      );
      return { transactions, unavailableReason: null };
    } catch (err: any) {
      if (err instanceof MetaGraphApiError && err.isTokenExpired) {
        throw err;
      }
      return {
        transactions: [],
        unavailableReason:
          err?.message ||
          'Meta did not expose Ad Account transaction history for this token.',
      };
    }
  }
}
