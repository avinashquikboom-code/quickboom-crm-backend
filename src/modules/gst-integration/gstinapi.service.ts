import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import axios from 'axios';
import { PrismaService } from '../../prisma/prisma.service';
import {
  decryptSecret,
  encryptSecret,
  maskSecret,
} from '../../common/utils/crypto.util';
import { isUserAdmin, isUserSuperAdmin } from '../../common/utils/role.util';
import {
  INDIAN_STATE_CODES,
  SANDBOX_TEST_GSTIN,
  validateAndParseGstin,
} from '../invoice/gstin.util';

const GSTINAPI_PROVIDER_KEY = 'GSTINAPI';
const GSTINAPI_BASE_URL = 'https://www.gstinapi.in';
const GSTINAPI_CATEGORY = 'GST Verification';
const DEFAULT_TIMEOUT_MS = 15000;
const MIN_TIMEOUT_MS = 2000;
const MAX_TIMEOUT_MS = 60000;
const DEFAULT_CACHE_TTL_HOURS = 24;
const MAX_RETRY_ATTEMPTS = 3;
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503]);

export type GstinApiEnvironment = 'SANDBOX' | 'LIVE';

export type GstinUiState =
  | 'NOT_VERIFIED'
  | 'VERIFIED'
  | 'INVALID_GSTIN'
  | 'CANCELLED'
  | 'SUSPENDED'
  | 'INACTIVE'
  | 'API_KEY_INVALID'
  | 'INSUFFICIENT_CREDITS'
  | 'NOT_REGISTERED'
  | 'RATE_LIMIT_REACHED'
  | 'PROVIDER_UNAVAILABLE';

export interface GstinApiLookupResult {
  gstin: string;
  formatValid: boolean;
  checksumValid: boolean;
  officialVerified: boolean;
  uiState: GstinUiState;
  status: string;
  legalName: string | null;
  tradeName: string | null;
  taxpayerType: string | null;
  businessConstitution: string | null;
  registrationDate: string | null;
  cancellationDate: string | null;
  stateCode: string;
  stateName: string | null;
  address: string | null;
  city: string | null;
  addressDetails: Record<string, any> | null;
  pincode: string | null;
  blockStatus: string | null;
  einvoiceStatus: string | null;
  jurisdiction: Record<string, any> | string | null;
  lastUpdated: string | null;
  additionalAddresses: any[];
  profileComplete: boolean | null;
  creditsRemaining: number | null;
  responseMs: number | null;
  fromCache: boolean;
  cachedAt: string | null;
  verifiedAt: string | null;
  environment: GstinApiEnvironment;
  provider: 'GSTINAPI';
  message: string;
}

interface CacheEntry {
  result: GstinApiLookupResult;
  cachedAtMs: number;
}

export class GstinApiHttpError extends HttpException {
  readonly uiState: GstinUiState;
  readonly providerStatus: number;

  constructor(
    httpStatus: number,
    uiState: GstinUiState,
    message: string,
    providerStatus: number,
  ) {
    super(
      {
        statusCode: httpStatus,
        errorCode: uiState,
        uiState,
        providerStatus,
        message,
      },
      httpStatus,
    );
    this.uiState = uiState;
    this.providerStatus = providerStatus;
  }
}

@Injectable()
export class GstinApiService {
  private readonly logger = new Logger(GstinApiService.name);
  private readonly timeoutMs = 15000;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<GstinApiLookupResult>>();

  constructor(private readonly prisma: PrismaService) {}

  private assertSuperAdmin(user: any) {
    if (!isUserSuperAdmin(user)) {
      throw new ForbiddenException(
        'Only Super Admin users can configure or manage GSTINAPI credentials.',
      );
    }
  }

  private assertAdminOrPosStaff(user: any) {
    if (isUserSuperAdmin(user) || isUserAdmin(user)) return;
    const role = String(user?.role || '').toUpperCase();
    if (['STAFF', 'MANAGER', 'CASHIER', 'POS', 'EMPLOYEE', 'SALES'].includes(role)) {
      return;
    }
    throw new ForbiddenException('POS or Admin authorization required.');
  }

  private safeDecrypt(val: unknown): string {
    if (typeof val !== 'string' || !val.trim()) return '';
    try {
      return decryptSecret(val);
    } catch {
      return '';
    }
  }

  private isMaskedPlaceholder(val: unknown): boolean {
    if (typeof val !== 'string') return false;
    return val.includes('****') || val.includes('••••');
  }

  private async getStoredRecord() {
    return this.prisma.integrationSetting.findFirst({
      where: { provider: GSTINAPI_PROVIDER_KEY, deletedAt: null },
    });
  }

  private resolveEnvironment(record: any, override?: string): GstinApiEnvironment {
    const raw = String(override || record?.environment || 'SANDBOX').toUpperCase();
    return raw === 'LIVE' || raw === 'PRODUCTION' ? 'LIVE' : 'SANDBOX';
  }

  private resolveCacheTtlMs(record: any): number {
    const cfg = (record?.config && typeof record.config === 'object' ? record.config : {}) as Record<string, any>;
    const rawHours = Number(
      cfg.cacheTtlHours ?? process.env.GSTINAPI_CACHE_TTL_HOURS ?? DEFAULT_CACHE_TTL_HOURS,
    );
    const hours = Number.isFinite(rawHours) && rawHours >= 0 ? rawHours : DEFAULT_CACHE_TTL_HOURS;
    return hours * 60 * 60 * 1000;
  }

  private validateBaseUrl(rawUrl: unknown): string {
    const trimmed = String(rawUrl || GSTINAPI_BASE_URL).trim().replace(/\/+$/, '');
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new BadRequestException('Invalid API Base URL format.');
    }
    if (parsed.protocol !== 'https:') {
      throw new BadRequestException('API Base URL must use HTTPS.');
    }
    return trimmed;
  }

  private validateTimeoutMs(rawTimeout: unknown): number {
    if (rawTimeout === undefined || rawTimeout === null || rawTimeout === '') {
      return DEFAULT_TIMEOUT_MS;
    }
    const n = Number(rawTimeout);
    if (!Number.isFinite(n) || n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS) {
      throw new BadRequestException(
        `Request Timeout must be between ${MIN_TIMEOUT_MS}ms and ${MAX_TIMEOUT_MS}ms.`,
      );
    }
    return Math.round(n);
  }

  private computeConnectionStatus(
    hasApiKey: boolean,
    isEnabled: boolean,
    cfg: Record<string, any>,
  ): string {
    if (!hasApiKey) return 'CONFIGURATION_MISSING';
    if (!isEnabled) return 'DISABLED';
    const raw = String(cfg.lastStatus || '').toUpperCase();
    if (raw === 'CONNECTED') return 'CONNECTED';
    if (raw === 'ERROR' || cfg.lastError) return 'ERROR';
    return 'CONFIGURED';
  }

  private resolveApiKey(record: any): { apiKey: string; source: 'DATABASE' | 'ENV' | 'NONE' } {
    const creds = (record?.credentials && typeof record.credentials === 'object'
      ? record.credentials
      : {}) as Record<string, any>;
    const env = this.resolveEnvironment(record);
    const bucket = (env === 'LIVE' ? creds.live : creds.sandbox) || creds;
    const encrypted = bucket?.apiKey || creds.apiKey;
    const decrypted = this.safeDecrypt(encrypted);
    if (decrypted) {
      return { apiKey: decrypted, source: 'DATABASE' };
    }
    const envKey = String(process.env.GSTIN_API_KEY || '').trim();
    if (envKey) {
      return { apiKey: envKey, source: 'ENV' };
    }
    return { apiKey: '', source: 'NONE' };
  }

  async getConfig(user: any) {
    this.assertSuperAdmin(user);
    const record = await this.getStoredRecord();
    const cfg = (record?.config && typeof record.config === 'object' ? record.config : {}) as Record<string, any>;
    const creds = (record?.credentials && typeof record.credentials === 'object'
      ? record.credentials
      : {}) as Record<string, any>;
    const environment = this.resolveEnvironment(record);
    const { apiKey, source } = this.resolveApiKey(record);

    const sandboxKey = this.safeDecrypt(creds?.sandbox?.apiKey || (environment === 'SANDBOX' ? creds.apiKey : ''));
    const liveKey = this.safeDecrypt(creds?.live?.apiKey || (environment === 'LIVE' ? creds.apiKey : ''));
    const isEnabled = Boolean(record?.isEnabled ?? (source === 'ENV'));
    const connectionStatus = this.computeConnectionStatus(Boolean(apiKey), isEnabled, cfg);

    return {
      success: true,
      data: {
        provider: GSTINAPI_PROVIDER_KEY,
        providerName: 'GSTINAPI.in',
        category: GSTINAPI_CATEGORY,
        baseUrl: String(cfg.baseUrl || GSTINAPI_BASE_URL),
        timeoutMs: Number(cfg.timeoutMs || DEFAULT_TIMEOUT_MS),
        environment,
        isEnabled,
        hasApiKey: Boolean(apiKey),
        apiKeyMasked: apiKey ? maskSecret(apiKey) : '',
        sandboxHasKey: Boolean(sandboxKey),
        sandboxApiKeyMasked: sandboxKey ? maskSecret(sandboxKey) : '',
        liveHasKey: Boolean(liveKey),
        liveApiKeyMasked: liveKey ? maskSecret(liveKey) : '',
        source,
        cacheTtlHours: Number(cfg.cacheTtlHours ?? process.env.GSTINAPI_CACHE_TTL_HOURS ?? DEFAULT_CACHE_TTL_HOURS),
        connectionStatus,
        creditsRemaining: cfg.creditsRemaining ?? null,
        lastTestAt: cfg.lastTestAt ?? null,
        lastVerifiedAt: cfg.lastVerifiedAt ?? null,
        lastResponseMs: cfg.lastResponseMs ?? null,
        lastStatus: connectionStatus,
        lastError: cfg.lastError ?? null,
        successCount: Number(cfg.successCount || 0),
        failureCount: Number(cfg.failureCount || 0),
        createdAt: record?.createdAt || null,
        updatedAt: record?.updatedAt || null,
      },
    };
  }

  async saveConfig(dto: any, user: any) {
    this.assertSuperAdmin(user);
    const existing = await this.getStoredRecord();
    const existingCfg = (existing?.config && typeof existing.config === 'object'
      ? existing.config
      : {}) as Record<string, any>;
    const existingCreds = (existing?.credentials && typeof existing.credentials === 'object'
      ? existing.credentials
      : {}) as Record<string, any>;

    const baseUrl = this.validateBaseUrl(dto?.baseUrl ?? existingCfg.baseUrl ?? GSTINAPI_BASE_URL);
    const timeoutMs = this.validateTimeoutMs(dto?.timeoutMs ?? existingCfg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const environment = this.resolveEnvironment(existing, dto?.environment);
    const envBucketKey = environment === 'LIVE' ? 'live' : 'sandbox';
    const currentEnvCreds = (existingCreds[envBucketKey] && typeof existingCreds[envBucketKey] === 'object'
      ? existingCreds[envBucketKey]
      : {}) as Record<string, any>;

    let nextEncryptedKey = currentEnvCreds.apiKey || existingCreds.apiKey || '';
    if (dto?.apiKey && !this.isMaskedPlaceholder(dto.apiKey)) {
      const cleanKey = String(dto.apiKey).trim();
      if (!cleanKey) {
        throw new BadRequestException('API Key cannot be empty.');
      }
      nextEncryptedKey = encryptSecret(cleanKey);
    }

    const nextCreds = {
      ...existingCreds,
      [envBucketKey]: {
        ...currentEnvCreds,
        apiKey: nextEncryptedKey,
      },
    };

    const rawTtl = dto?.cacheTtlHours ?? existingCfg.cacheTtlHours ?? DEFAULT_CACHE_TTL_HOURS;
    const cacheTtlHours = Math.max(0, Number.isFinite(Number(rawTtl)) ? Number(rawTtl) : DEFAULT_CACHE_TTL_HOURS);

    const hasKey = Boolean(nextEncryptedKey || process.env.GSTIN_API_KEY);
    // Saving configuration never automatically marks the integration CONNECTED
    const nextConfig = {
      ...existingCfg,
      baseUrl,
      timeoutMs,
      category: GSTINAPI_CATEGORY,
      cacheTtlHours,
      lastStatus: hasKey ? 'CONFIGURED' : 'CONFIGURATION_MISSING',
    };

    const isEnabled =
      typeof dto?.isEnabled === 'boolean'
        ? dto.isEnabled
        : typeof dto?.enabled === 'boolean'
          ? dto.enabled
          : existing
            ? existing.isEnabled
            : Boolean(nextEncryptedKey);

    if (existing) {
      await this.prisma.integrationSetting.update({
        where: { id: existing.id },
        data: {
          environment,
          isEnabled,
          credentials: nextCreds,
          config: nextConfig,
          updatedByUserId: user?.id ? Number(user.id) : null,
        },
      });
    } else {
      await this.prisma.integrationSetting.create({
        data: {
          provider: GSTINAPI_PROVIDER_KEY,
          environment,
          isEnabled,
          credentials: nextCreds,
          config: nextConfig,
          updatedByUserId: user?.id ? Number(user.id) : null,
        },
      });
    }

    // Clear in-memory cache when credentials or environment change
    this.cache.clear();

    await this.prisma.auditLog.create({
      data: {
        userId: user?.id ? Number(user.id) : null,
        action: 'GSTINAPI_CONFIG_SAVED',
        module: 'GSTINAPI',
        entityType: 'IntegrationSetting',
        entityId: GSTINAPI_PROVIDER_KEY,
        details: {
          environment,
          isEnabled,
          cacheTtlHours,
          hasApiKey: Boolean(nextEncryptedKey),
        },
      },
    }).catch(() => null);

    return this.getConfig(user);
  }

  async setEnabledState(enabled: boolean, user: any) {
    this.assertSuperAdmin(user);
    const existing = await this.getStoredRecord();
    if (existing) {
      const existingCfg = (existing.config && typeof existing.config === 'object'
        ? existing.config
        : {}) as Record<string, any>;
      await this.prisma.integrationSetting.update({
        where: { id: existing.id },
        data: {
          isEnabled: enabled,
          config: {
            ...existingCfg,
            lastStatus: enabled
              ? existingCfg.lastStatus === 'DISABLED'
                ? 'CONFIGURED'
                : existingCfg.lastStatus || 'CONFIGURED'
              : 'DISABLED',
          },
          updatedByUserId: user?.id ? Number(user.id) : null,
        },
      });
    } else {
      await this.prisma.integrationSetting.create({
        data: {
          provider: GSTINAPI_PROVIDER_KEY,
          environment: 'SANDBOX',
          isEnabled: enabled,
          credentials: {},
          config: {
            baseUrl: GSTINAPI_BASE_URL,
            timeoutMs: DEFAULT_TIMEOUT_MS,
            category: GSTINAPI_CATEGORY,
            lastStatus: enabled ? 'CONFIGURATION_MISSING' : 'DISABLED',
          },
          updatedByUserId: user?.id ? Number(user.id) : null,
        },
      });
    }
    this.cache.clear();
    await this.prisma.auditLog.create({
      data: {
        userId: user?.id ? Number(user.id) : null,
        action: enabled ? 'GSTINAPI_ENABLED' : 'GSTINAPI_DISABLED',
        module: 'GSTINAPI',
        entityType: 'IntegrationSetting',
        entityId: GSTINAPI_PROVIDER_KEY,
        details: { isEnabled: enabled },
      },
    }).catch(() => null);
    return this.getConfig(user);
  }

  async disconnect(user: any) {
    return this.setEnabledState(false, user);
  }

  async getStatus(user: any) {
    this.assertAdminOrPosStaff(user);
    const record = await this.getStoredRecord();
    const cfg = (record?.config && typeof record.config === 'object' ? record.config : {}) as Record<string, any>;
    const environment = this.resolveEnvironment(record);
    const { apiKey, source } = this.resolveApiKey(record);
    const isEnabled = record ? Boolean(record.isEnabled) : source === 'ENV';
    const connectionStatus = this.computeConnectionStatus(Boolean(apiKey), isEnabled, cfg);

    return {
      success: true,
      data: {
        provider: GSTINAPI_PROVIDER_KEY,
        providerName: 'GSTINAPI.in',
        category: GSTINAPI_CATEGORY,
        baseUrl: String(cfg.baseUrl || GSTINAPI_BASE_URL),
        timeoutMs: Number(cfg.timeoutMs || DEFAULT_TIMEOUT_MS),
        environment,
        isEnabled,
        hasApiKey: Boolean(apiKey),
        apiKeyMasked: apiKey ? maskSecret(apiKey) : '',
        source,
        connectionStatus,
        creditsRemaining: cfg.creditsRemaining ?? null,
        lastTestAt: cfg.lastTestAt ?? null,
        lastVerifiedAt: cfg.lastVerifiedAt ?? null,
        lastResponseMs: cfg.lastResponseMs ?? null,
        lastError: cfg.lastError ?? null,
        successCount: Number(cfg.successCount || 0),
        failureCount: Number(cfg.failureCount || 0),
        cacheTtlHours: Number(cfg.cacheTtlHours ?? process.env.GSTINAPI_CACHE_TTL_HOURS ?? DEFAULT_CACHE_TTL_HOURS),
      },
    };
  }

  async getUsage(user: any) {
    this.assertAdminOrPosStaff(user);
    const record = await this.getStoredRecord();
    const cfg = (record?.config && typeof record.config === 'object' ? record.config : {}) as Record<string, any>;
    const logs = await this.prisma.auditLog.findMany({
      where: { module: 'GSTINAPI' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 50,
    });

    return {
      success: true,
      data: {
        provider: GSTINAPI_PROVIDER_KEY,
        environment: this.resolveEnvironment(record),
        creditsRemaining: cfg.creditsRemaining ?? null,
        lastVerifiedAt: cfg.lastVerifiedAt ?? null,
        lastResponseMs: cfg.lastResponseMs ?? null,
        totalLookups: Number(cfg.totalLookups || 0),
        cacheEntries: this.cache.size,
        logs,
      },
    };
  }

  async testConnection(dto: any, user: any) {
    this.assertSuperAdmin(user);
    const record = await this.getStoredRecord();
    const cfg = (record?.config && typeof record.config === 'object' ? record.config : {}) as Record<string, any>;
    const environment = this.resolveEnvironment(record, dto?.environment);
    const baseUrl = this.validateBaseUrl(dto?.baseUrl ?? cfg.baseUrl ?? GSTINAPI_BASE_URL);
    const timeoutMs = this.validateTimeoutMs(dto?.timeoutMs ?? cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let apiKey = '';
    if (dto?.apiKey && !this.isMaskedPlaceholder(dto.apiKey)) {
      apiKey = String(dto.apiKey).trim();
    } else {
      apiKey = this.resolveApiKey(record).apiKey;
    }

    if (!apiKey) {
      throw new BadRequestException(
        'GSTINAPI key is required. Enter an API key or set GSTIN_API_KEY in backend environment.',
      );
    }

    const testGstin = String(dto?.gstin || SANDBOX_TEST_GSTIN).trim().toUpperCase();
    const testedAt = new Date().toISOString();
    try {
      const result = await this.callProviderWithRetry(
        apiKey,
        testGstin,
        false,
        environment,
        baseUrl,
        timeoutMs,
      );

      await this.persistRuntimeTelemetry(record, {
        creditsRemaining: result.creditsRemaining,
        lastTestAt: testedAt,
        lastVerifiedAt: result.verifiedAt || testedAt,
        lastResponseMs: result.responseMs,
        lastStatus: 'CONNECTED',
        lastError: null,
        incrementSuccess: true,
      });

      await this.prisma.auditLog.create({
        data: {
          userId: user?.id ? Number(user.id) : null,
          action: 'GSTINAPI_TEST_CONNECTION',
          module: 'GSTINAPI',
          entityType: 'IntegrationSetting',
          entityId: testGstin,
          details: {
            environment,
            baseUrl,
            testGstin,
            status: result.status,
            creditsRemaining: result.creditsRemaining,
            responseMs: result.responseMs,
          },
        },
      }).catch(() => null);

      return {
        success: true,
        message: `Connected to GSTINAPI.in (${environment}). Test lookup for ${testGstin} succeeded in ${result.responseMs}ms.`,
        data: result,
      };
    } catch (err: any) {
      const errMsg = err?.message || 'GSTINAPI connection test failed.';
      await this.persistRuntimeTelemetry(record, {
        lastTestAt: testedAt,
        lastStatus: 'ERROR',
        lastError: errMsg,
        incrementFailure: true,
      });
      await this.prisma.auditLog.create({
        data: {
          userId: user?.id ? Number(user.id) : null,
          action: 'GSTINAPI_TEST_CONNECTION_FAILED',
          module: 'GSTINAPI',
          entityType: 'IntegrationSetting',
          entityId: testGstin,
          details: {
            environment,
            baseUrl,
            error: errMsg,
          },
        },
      }).catch(() => null);
      throw err;
    }
  }

  async verifyGstinForPos(
    dto: {
      gstin: string;
      customerId?: number;
      saveProfile?: boolean;
      includeProfile?: boolean;
      forceRefresh?: boolean;
    },
    user: any,
  ): Promise<{ success: boolean; data: GstinApiLookupResult }> {
    this.assertAdminOrPosStaff(user);
    const record = await this.getStoredRecord();
    const cfg = (record?.config && typeof record.config === 'object' ? record.config : {}) as Record<string, any>;
    const environment = this.resolveEnvironment(record);
    const baseUrl = String(cfg.baseUrl || GSTINAPI_BASE_URL).replace(/\/+$/, '');
    const timeoutMs = Number(cfg.timeoutMs || DEFAULT_TIMEOUT_MS);
    const { apiKey, source } = this.resolveApiKey(record);
    const isEnabled = record ? Boolean(record.isEnabled) : source === 'ENV';

    const rawGstin = String(dto?.gstin || '').trim().toUpperCase();
    let parsed: ReturnType<typeof validateAndParseGstin>;
    try {
      parsed = validateAndParseGstin(rawGstin, {
        allowSandboxTestGstin: environment === 'SANDBOX',
      });
    } catch (err: any) {
      throw new GstinApiHttpError(
        HttpStatus.BAD_REQUEST,
        'INVALID_GSTIN',
        err?.message || `Invalid GSTIN "${rawGstin}".`,
        400,
      );
    }

    if (!apiKey || !isEnabled) {
      throw new GstinApiHttpError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'API_KEY_INVALID',
        'GSTINAPI integration is not configured or is disconnected. Configure API Key in Settings → Integrations → GSTINAPI.',
        401,
      );
    }

    const includeProfile = dto?.includeProfile !== false;
    const cacheKey = `${environment}:${parsed.normalized}:${includeProfile ? 'profile' : 'basic'}`;
    const ttlMs = this.resolveCacheTtlMs(record);

    let result: GstinApiLookupResult;
    const cached = !dto?.forceRefresh ? this.cache.get(cacheKey) : undefined;
    if (cached && ttlMs > 0 && Date.now() - cached.cachedAtMs < ttlMs) {
      result = {
        ...cached.result,
        fromCache: true,
        cachedAt: new Date(cached.cachedAtMs).toISOString(),
      };
    } else {
      let pending = this.inFlight.get(cacheKey);
      if (!pending) {
        pending = this.callProviderWithRetry(
          apiKey,
          parsed.normalized,
          includeProfile,
          environment,
          baseUrl,
          timeoutMs,
        );
        this.inFlight.set(cacheKey, pending);
      }

      try {
        result = await pending;
        this.cache.set(cacheKey, { result, cachedAtMs: Date.now() });
        await this.persistRuntimeTelemetry(record, {
          creditsRemaining: result.creditsRemaining,
          lastVerifiedAt: new Date().toISOString(),
          lastResponseMs: result.responseMs,
          lastStatus: 'CONNECTED',
          lastError: null,
          incrementLookups: true,
        });
      } catch (err: any) {
        const errUiState = err instanceof GstinApiHttpError ? err.uiState : 'PROVIDER_UNAVAILABLE';
        await this.persistRuntimeTelemetry(record, {
          lastStatus: errUiState,
          lastError: err?.message || 'Verification failed',
        });
        await this.prisma.auditLog.create({
          data: {
            userId: user?.id ? Number(user.id) : null,
            customerId: dto?.customerId ? Number(dto.customerId) : null,
            action: 'GSTINAPI_LOOKUP_FAILED',
            module: 'GSTINAPI',
            entityType: 'CustomerGstProfile',
            entityId: parsed.normalized,
            details: {
              gstin: parsed.normalized,
              environment,
              uiState: errUiState,
              error: err?.message || 'Lookup failed',
            },
          },
        }).catch(() => null);
        throw err;
      } finally {
        this.inFlight.delete(cacheKey);
      }
    }

    if (dto?.saveProfile && dto?.customerId && result.officialVerified) {
      await this.upsertCustomerGstProfile(Number(dto.customerId), result, user);
    }

    await this.prisma.auditLog.create({
      data: {
        userId: user?.id ? Number(user.id) : null,
        customerId: dto?.customerId ? Number(dto.customerId) : null,
        action: 'GSTINAPI_LOOKUP_SUCCESS',
        module: 'GSTINAPI',
        entityType: 'CustomerGstProfile',
        entityId: result.gstin,
        details: {
          gstin: result.gstin,
          environment,
          uiState: result.uiState,
          status: result.status,
          officialVerified: result.officialVerified,
          fromCache: result.fromCache,
          creditsRemaining: result.creditsRemaining,
          responseMs: result.responseMs,
        },
      },
    }).catch(() => null);

    return { success: result.officialVerified, data: result };
  }

  private async upsertCustomerGstProfile(
    customerId: number,
    result: GstinApiLookupResult,
    user: any,
  ) {
    const existingProfile = await this.prisma.customerGstProfile.findFirst({
      where: { customerId, gstin: result.gstin, deletedAt: null },
    });
    const addr = result.addressDetails || {};
    const addressLine1 = [addr.bno, addr.bnm, addr.flno, addr.st].filter(Boolean).join(', ') || null;
    const addressLine2 = [addr.loc, addr.dst].filter(Boolean).join(', ') || null;
    const payload = {
      legalName: result.legalName || result.tradeName || `GSTIN ${result.gstin}`,
      billingAddress: result.address || result.stateName || 'Registered Address',
      addressLine1,
      addressLine2,
      city: result.city || addr.dst || addr.loc || null,
      state: result.stateName || 'India',
      stateCode: result.stateCode,
      pincode: result.pincode || addr.pncd || null,
      verificationStatus: 'VERIFIED',
      isVerified: true,
      verifiedAt: new Date(),
      verifiedById: user?.id ? Number(user.id) : null,
      verifiedByName: user?.name || user?.email || null,
    };

    if (existingProfile) {
      await this.prisma.customerGstProfile.update({
        where: { id: existingProfile.id },
        data: payload,
      });
    } else {
      await this.prisma.customerGstProfile.create({
        data: {
          customerId,
          gstin: result.gstin,
          ...payload,
        },
      });
    }
  }

  private async persistRuntimeTelemetry(
    record: any,
    updates: {
      creditsRemaining?: number | null;
      lastTestAt?: string;
      lastVerifiedAt?: string;
      lastResponseMs?: number | null;
      lastStatus?: string;
      lastError?: string | null;
      incrementLookups?: boolean;
      incrementSuccess?: boolean;
      incrementFailure?: boolean;
    },
  ) {
    if (!record) return;
    const existingCfg = (record.config && typeof record.config === 'object'
      ? record.config
      : {}) as Record<string, any>;
    const nextCfg: Record<string, any> = {
      ...existingCfg,
    };
    if (updates.creditsRemaining !== undefined && updates.creditsRemaining !== null) {
      nextCfg.creditsRemaining = updates.creditsRemaining;
    }
    if (updates.lastTestAt !== undefined) {
      nextCfg.lastTestAt = updates.lastTestAt;
    }
    if (updates.lastVerifiedAt !== undefined) {
      nextCfg.lastVerifiedAt = updates.lastVerifiedAt;
    }
    if (updates.lastResponseMs !== undefined && updates.lastResponseMs !== null) {
      nextCfg.lastResponseMs = updates.lastResponseMs;
    }
    if (updates.lastStatus !== undefined) {
      nextCfg.lastStatus = updates.lastStatus;
    }
    if (updates.lastError !== undefined) {
      nextCfg.lastError = updates.lastError;
    }
    if (updates.incrementLookups) {
      nextCfg.totalLookups = Number(existingCfg.totalLookups || 0) + 1;
    }
    if (updates.incrementSuccess) {
      nextCfg.successCount = Number(existingCfg.successCount || 0) + 1;
    }
    if (updates.incrementFailure) {
      nextCfg.failureCount = Number(existingCfg.failureCount || 0) + 1;
    }
    await this.prisma.integrationSetting.update({
      where: { id: record.id },
      data: { config: nextCfg },
    }).catch(() => null);
  }

  private async sleep(ms: number) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  async callProviderWithRetry(
    apiKey: string,
    gstin: string,
    includeProfile: boolean,
    environment: GstinApiEnvironment,
    baseUrl: string = GSTINAPI_BASE_URL,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
  ): Promise<GstinApiLookupResult> {
    const query = includeProfile ? '?include=profile' : '';
    const cleanBase = String(baseUrl || GSTINAPI_BASE_URL).replace(/\/+$/, '');
    const url = `${cleanBase}/v1/gstin/${encodeURIComponent(gstin)}${query}`;

    let lastError: GstinApiHttpError | null = null;

    for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
      const startedAt = Date.now();
      try {
        const res = await axios.get(url, {
          headers: {
            'x-api-key': apiKey,
            Accept: 'application/json',
          },
          timeout: timeoutMs,
          validateStatus: () => true,
        });
        const responseMs = Date.now() - startedAt;

        if (res.status === 200) {
          const mapped = this.mapSuccessResponse(res.data, res.headers, gstin, responseMs, environment);
          this.logger.log(
            `GSTINAPI lookup gstin=${gstin} status=${mapped.status} credits_remaining=${mapped.creditsRemaining ?? 'unknown'} response_ms=${responseMs}`,
          );
          return mapped;
        }

        const mappedError = this.mapProviderHttpError(res.status, res.data);
        if (!RETRYABLE_HTTP_STATUSES.has(res.status) || attempt === MAX_RETRY_ATTEMPTS) {
          throw mappedError;
        }
        lastError = mappedError;
      } catch (err: any) {
        if (err instanceof GstinApiHttpError) {
          if (!RETRYABLE_HTTP_STATUSES.has(err.providerStatus) || attempt === MAX_RETRY_ATTEMPTS) {
            throw err;
          }
          lastError = err;
        } else {
          lastError = new GstinApiHttpError(
            HttpStatus.SERVICE_UNAVAILABLE,
            'PROVIDER_UNAVAILABLE',
            `GSTINAPI service is temporarily unavailable (${err?.code || err?.message || 'Network error'}).`,
            503,
          );
          if (attempt === MAX_RETRY_ATTEMPTS) {
            throw lastError;
          }
        }
      }

      const backoffMs = 500 * Math.pow(2, attempt - 1);
      await this.sleep(backoffMs);
    }

    throw (
      lastError ||
      new ServiceUnavailableException('GSTINAPI service is temporarily unavailable.')
    );
  }

  private mapProviderHttpError(status: number, body: any): GstinApiHttpError {
    const providerMsg = String(body?.message || body?.error || '').trim();
    switch (status) {
      case 400:
        return new GstinApiHttpError(
          HttpStatus.BAD_REQUEST,
          'INVALID_GSTIN',
          providerMsg || 'Invalid GSTIN format.',
          400,
        );
      case 401:
        return new GstinApiHttpError(
          HttpStatus.BAD_GATEWAY,
          'API_KEY_INVALID',
          providerMsg || 'Missing or invalid GSTINAPI key. Verify your API key in Settings → Integrations → GSTINAPI.',
          401,
        );
      case 402:
        return new GstinApiHttpError(
          HttpStatus.PAYMENT_REQUIRED,
          'INSUFFICIENT_CREDITS',
          providerMsg || 'Insufficient GSTINAPI credits. Please recharge your gstinapi.in account.',
          402,
        );
      case 403:
        return new GstinApiHttpError(
          HttpStatus.BAD_GATEWAY,
          'API_KEY_INVALID',
          providerMsg || 'GSTINAPI account is deactivated or access is forbidden.',
          403,
        );
      case 404:
        return new GstinApiHttpError(
          HttpStatus.NOT_FOUND,
          'NOT_REGISTERED',
          providerMsg || 'GSTIN is not registered.',
          404,
        );
      case 429:
        return new GstinApiHttpError(
          HttpStatus.TOO_MANY_REQUESTS,
          'RATE_LIMIT_REACHED',
          providerMsg || 'GSTINAPI rate limit exceeded. Please wait and retry.',
          429,
        );
      case 502:
      case 503:
      default:
        return new GstinApiHttpError(
          HttpStatus.SERVICE_UNAVAILABLE,
          'PROVIDER_UNAVAILABLE',
          providerMsg || 'GSTINAPI service is temporarily unavailable.',
          status || 503,
        );
    }
  }

  private mapSuccessResponse(
    rawBody: any,
    headers: Record<string, any>,
    fallbackGstin: string,
    measuredResponseMs: number,
    environment: GstinApiEnvironment,
  ): GstinApiLookupResult {
    const payload = rawBody?.data && typeof rawBody.data === 'object' ? rawBody.data : rawBody || {};
    const gstin = String(payload.gstin || fallbackGstin).trim().toUpperCase();
    const stateCode = String(payload.state_code || gstin.slice(0, 2) || '').padStart(2, '0');
    const stateName =
      INDIAN_STATE_CODES[stateCode] ||
      (gstin === SANDBOX_TEST_GSTIN ? 'Sandbox Test State' : null);

    const rawStatus = String(payload.status || 'Active').trim();
    const upperStatus = rawStatus.toUpperCase();

    let uiState: GstinUiState = 'VERIFIED';
    let officialVerified = false;
    if (upperStatus.includes('CANCEL')) {
      uiState = 'CANCELLED';
    } else if (upperStatus.includes('SUSPEND')) {
      uiState = 'SUSPENDED';
    } else if (upperStatus.includes('INACT')) {
      uiState = 'INACTIVE';
    } else if (upperStatus === 'ACTIVE' || upperStatus === 'ACT') {
      uiState = 'VERIFIED';
      officialVerified = true;
    } else {
      uiState = 'INACTIVE';
    }

    const addressDetails =
      payload.address_details && typeof payload.address_details === 'object'
        ? payload.address_details
        : null;
    const pincode = payload.pincode
      ? String(payload.pincode)
      : addressDetails?.pncd
        ? String(addressDetails.pncd)
        : null;

    const rawCredits =
      payload.credits_remaining ??
      rawBody?.credits_remaining ??
      headers?.['x-credits-remaining'];
    const creditsRemaining =
      rawCredits !== undefined && rawCredits !== null && !Number.isNaN(Number(rawCredits))
        ? Number(rawCredits)
        : null;

    const rawResponseMs = payload.response_ms ?? rawBody?.response_ms;
    const responseMs =
      rawResponseMs !== undefined && rawResponseMs !== null && !Number.isNaN(Number(rawResponseMs))
        ? Number(rawResponseMs)
        : measuredResponseMs;

    return {
      gstin,
      formatValid: true,
      checksumValid: true,
      officialVerified,
      uiState,
      status: rawStatus,
      legalName: payload.legal_name ?? null,
      tradeName: payload.trade_name ?? payload.legal_name ?? null,
      taxpayerType: payload.taxpayer_type ?? null,
      businessConstitution: payload.business_constitution ?? null,
      registrationDate: payload.registration_date ?? null,
      cancellationDate: payload.cancellation_date ?? null,
      stateCode,
      stateName,
      address: payload.address ?? null,
      city: payload.city ?? null,
      addressDetails,
      pincode,
      blockStatus: payload.block_status ?? null,
      einvoiceStatus: payload.einvoice_status ?? null,
      jurisdiction: payload.jurisdiction ?? null,
      lastUpdated: payload.last_updated ?? null,
      additionalAddresses: Array.isArray(payload.additional_addresses)
        ? payload.additional_addresses
        : [],
      profileComplete:
        typeof payload.profile_complete === 'boolean' ? payload.profile_complete : null,
      creditsRemaining,
      responseMs,
      fromCache: false,
      cachedAt: null,
      verifiedAt: new Date().toISOString(),
      environment,
      provider: 'GSTINAPI',
      message: officialVerified
        ? 'GSTIN verified as Active via GSTINAPI.'
        : `GSTIN registration status is ${rawStatus}.`,
    };
  }
}
