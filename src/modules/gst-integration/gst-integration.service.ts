import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  decryptSecret,
  encryptSecret,
  maskSecret,
} from '../../common/utils/crypto.util';
import { isUserSuperAdmin, isUserAdmin } from '../../common/utils/role.util';
import { validateAndParseGstin } from '../invoice/gstin.util';
import {
  GstEnvironment,
  GstProviderCode,
  GstinVerificationResult,
  TRUSTED_GSP_PROVIDERS,
} from './gst-integration.types';
import { GspRuntimeConfig, GstProviderAdapter } from './gst-provider.adapter';

const GSTN_PROVIDER_KEY = 'GSTN';

@Injectable()
export class GstIntegrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly adapter: GstProviderAdapter,
  ) {}

  private assertSuperAdmin(user: any) {
    if (!isUserSuperAdmin(user)) {
      throw new ForbiddenException(
        'Only Super Admin users can configure or manage GSTN API credentials.',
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
      where: { provider: GSTN_PROVIDER_KEY, deletedAt: null },
    });
  }

  private buildRuntimeConfig(
    record: any,
    envOverride?: GstEnvironment,
  ): GspRuntimeConfig {
    const cfg = (record?.config && typeof record.config === 'object' ? record.config : {}) as Record<string, any>;
    const creds = (record?.credentials && typeof record.credentials === 'object' ? record.credentials : {}) as Record<string, any>;
    const environment: GstEnvironment =
      envOverride ||
      (String(record?.environment || 'SANDBOX').toUpperCase() === 'PRODUCTION'
        ? 'PRODUCTION'
        : 'SANDBOX');
    const envKey = environment === 'PRODUCTION' ? 'production' : 'sandbox';
    const envCreds = (creds[envKey] && typeof creds[envKey] === 'object' ? creds[envKey] : creds) as Record<string, any>;
    const providerCode: GstProviderCode =
      (cfg.providerCode as GstProviderCode) && TRUSTED_GSP_PROVIDERS[cfg.providerCode as GstProviderCode]
        ? (cfg.providerCode as GstProviderCode)
        : 'CLEARTAX_GSP';
    const meta = TRUSTED_GSP_PROVIDERS[providerCode];
    const baseUrl =
      (environment === 'PRODUCTION' ? cfg.productionBaseUrl : cfg.sandboxBaseUrl) ||
      cfg.baseUrl ||
      (environment === 'PRODUCTION' ? meta.productionBaseUrl : meta.sandboxBaseUrl);

    return {
      providerCode,
      environment,
      baseUrl: this.adapter.validateTrustedBaseUrl(baseUrl, providerCode),
      clientId: String(envCreds.clientId || ''),
      clientSecret: this.safeDecrypt(envCreds.clientSecret),
      username: String(envCreds.username || ''),
      password: this.safeDecrypt(envCreds.password),
      businessGstin: String(cfg.businessGstin || ''),
    };
  }

  async getConfig(user: any) {
    this.assertSuperAdmin(user);
    const record = await this.getStoredRecord();
    const cfg = (record?.config && typeof record.config === 'object' ? record.config : {}) as Record<string, any>;
    const creds = (record?.credentials && typeof record.credentials === 'object' ? record.credentials : {}) as Record<string, any>;
    const environment: GstEnvironment =
      String(record?.environment || 'SANDBOX').toUpperCase() === 'PRODUCTION'
        ? 'PRODUCTION'
        : 'SANDBOX';
    const providerCode: GstProviderCode =
      (cfg.providerCode as GstProviderCode) && TRUSTED_GSP_PROVIDERS[cfg.providerCode as GstProviderCode]
        ? (cfg.providerCode as GstProviderCode)
        : 'CLEARTAX_GSP';
    const meta = TRUSTED_GSP_PROVIDERS[providerCode];

    const maskEnv = (bucket: any) => {
      const b = (bucket && typeof bucket === 'object' ? bucket : {}) as Record<string, any>;
      const sec = this.safeDecrypt(b.clientSecret);
      const pwd = this.safeDecrypt(b.password);
      return {
        clientId: String(b.clientId || ''),
        clientSecret: sec ? maskSecret(sec) : '',
        hasClientSecret: Boolean(sec),
        username: String(b.username || ''),
        password: pwd ? maskSecret(pwd) : '',
        hasPassword: Boolean(pwd),
      };
    };

    const sandboxCreds = maskEnv(creds.sandbox || (environment === 'SANDBOX' ? creds : {}));
    const productionCreds = maskEnv(creds.production || (environment === 'PRODUCTION' ? creds : {}));

    return {
      success: true,
      data: {
        provider: GSTN_PROVIDER_KEY,
        providerCode,
        environment,
        isEnabled: Boolean(record?.isEnabled),
        status: record?.isEnabled
          ? (sandboxCreds.hasClientSecret || productionCreds.hasClientSecret ? 'CONNECTED' : 'CONFIGURED')
          : 'DISCONNECTED',
        businessGstin: String(cfg.businessGstin || ''),
        sandboxBaseUrl: String(cfg.sandboxBaseUrl || meta.sandboxBaseUrl),
        productionBaseUrl: String(cfg.productionBaseUrl || meta.productionBaseUrl),
        sandbox: sandboxCreds,
        production: productionCreds,
        providers: Object.values(TRUSTED_GSP_PROVIDERS),
        updatedAt: record?.updatedAt || null,
      },
    };
  }

  async saveConfig(dto: any, user: any) {
    this.assertSuperAdmin(user);
    const existing = await this.getStoredRecord();
    const existingCfg = (existing?.config && typeof existing.config === 'object' ? existing.config : {}) as Record<string, any>;
    const existingCreds = (existing?.credentials && typeof existing.credentials === 'object' ? existing.credentials : {}) as Record<string, any>;

    const providerCode: GstProviderCode =
      dto?.providerCode && TRUSTED_GSP_PROVIDERS[dto.providerCode as GstProviderCode]
        ? (dto.providerCode as GstProviderCode)
        : (existingCfg.providerCode as GstProviderCode) || 'CLEARTAX_GSP';
    const meta = TRUSTED_GSP_PROVIDERS[providerCode];

    const environment: GstEnvironment =
      String(dto?.environment || existing?.environment || 'SANDBOX').toUpperCase() === 'PRODUCTION'
        ? 'PRODUCTION'
        : 'SANDBOX';

    const rawGstin = String(dto?.businessGstin ?? existingCfg.businessGstin ?? '').trim().toUpperCase();
    if (rawGstin) {
      validateAndParseGstin(rawGstin);
    }

    const sandboxBaseUrl = this.adapter.validateTrustedBaseUrl(
      dto?.sandboxBaseUrl ?? (environment === 'SANDBOX' ? dto?.baseUrl : undefined) ?? existingCfg.sandboxBaseUrl ?? meta.sandboxBaseUrl,
      providerCode,
    );
    const productionBaseUrl = this.adapter.validateTrustedBaseUrl(
      dto?.productionBaseUrl ?? (environment === 'PRODUCTION' ? dto?.baseUrl : undefined) ?? existingCfg.productionBaseUrl ?? meta.productionBaseUrl,
      providerCode,
    );

    const mergeEnvCreds = (prevBucket: any, incoming: any) => {
      const prev = (prevBucket && typeof prevBucket === 'object' ? prevBucket : {}) as Record<string, any>;
      const inc = (incoming && typeof incoming === 'object' ? incoming : {}) as Record<string, any>;
      const nextSecret =
        inc.clientSecret && !this.isMaskedPlaceholder(inc.clientSecret)
          ? encryptSecret(String(inc.clientSecret).trim())
          : prev.clientSecret || '';
      const nextPassword =
        inc.password && !this.isMaskedPlaceholder(inc.password)
          ? encryptSecret(String(inc.password).trim())
          : prev.password || '';
      return {
        clientId: inc.clientId !== undefined ? String(inc.clientId).trim() : String(prev.clientId || ''),
        clientSecret: nextSecret,
        username: inc.username !== undefined ? String(inc.username).trim() : String(prev.username || ''),
        password: nextPassword,
      };
    };

    const envKey = environment === 'PRODUCTION' ? 'production' : 'sandbox';
    const nextCreds = {
      sandbox: mergeEnvCreds(existingCreds.sandbox, dto?.sandbox || (envKey === 'sandbox' ? dto : {})),
      production: mergeEnvCreds(existingCreds.production, dto?.production || (envKey === 'production' ? dto : {})),
    };

    const nextConfig = {
      providerCode,
      businessGstin: rawGstin,
      sandboxBaseUrl,
      productionBaseUrl,
    };

    const userId = user?.id ? Number(user.id) : null;
    await this.prisma.integrationSetting.upsert({
      where: { provider: GSTN_PROVIDER_KEY },
      create: {
        provider: GSTN_PROVIDER_KEY,
        isEnabled: dto?.isEnabled !== undefined ? Boolean(dto.isEnabled) : Boolean(existing?.isEnabled),
        environment,
        credentials: nextCreds,
        config: nextConfig,
        updatedByUserId: userId,
      },
      update: {
        isEnabled: dto?.isEnabled !== undefined ? Boolean(dto.isEnabled) : Boolean(existing?.isEnabled),
        environment,
        credentials: nextCreds,
        config: nextConfig,
        updatedByUserId: userId,
        deletedAt: null,
      },
    });

    await this.prisma.auditLog.create({
      data: {
        userId,
        action: 'GSTN_CONFIG_UPDATED',
        module: 'GST_INTEGRATION',
        entityType: 'IntegrationSetting',
        entityId: GSTN_PROVIDER_KEY,
        details: { providerCode, environment, businessGstin: rawGstin || null },
      },
    }).catch(() => null);

    return this.getConfig(user);
  }

  async setConnectionState(enabled: boolean, user: any) {
    this.assertSuperAdmin(user);
    const existing = await this.getStoredRecord();
    if (!existing) {
      throw new BadRequestException('Save GSTN API configuration before connecting.');
    }
    await this.prisma.integrationSetting.update({
      where: { id: existing.id },
      data: { isEnabled: enabled, updatedByUserId: user?.id ? Number(user.id) : null },
    });
    await this.prisma.auditLog.create({
      data: {
        userId: user?.id ? Number(user.id) : null,
        action: enabled ? 'GSTN_CONNECTED' : 'GSTN_DISCONNECTED',
        module: 'GST_INTEGRATION',
        entityType: 'IntegrationSetting',
        entityId: GSTN_PROVIDER_KEY,
        details: { isEnabled: enabled },
      },
    }).catch(() => null);
    return this.getConfig(user);
  }

  async testConnection(dto: any, user: any) {
    this.assertSuperAdmin(user);
    const existing = await this.getStoredRecord();
    const env: GstEnvironment =
      String(dto?.environment || existing?.environment || 'SANDBOX').toUpperCase() === 'PRODUCTION'
        ? 'PRODUCTION'
        : 'SANDBOX';
    const baseCfg = this.buildRuntimeConfig(existing, env);
    const runtime: GspRuntimeConfig = {
      ...baseCfg,
      providerCode: (dto?.providerCode as GstProviderCode) || baseCfg.providerCode,
      baseUrl: dto?.baseUrl || baseCfg.baseUrl,
      clientId: dto?.clientId ? String(dto.clientId).trim() : baseCfg.clientId,
      clientSecret:
        dto?.clientSecret && !this.isMaskedPlaceholder(dto.clientSecret)
          ? String(dto.clientSecret).trim()
          : baseCfg.clientSecret,
      username: dto?.username !== undefined ? String(dto.username).trim() : baseCfg.username,
      password:
        dto?.password && !this.isMaskedPlaceholder(dto.password)
          ? String(dto.password).trim()
          : baseCfg.password,
      businessGstin: dto?.businessGstin ? String(dto.businessGstin).trim().toUpperCase() : baseCfg.businessGstin,
    };

    if (runtime.businessGstin) {
      validateAndParseGstin(runtime.businessGstin);
    }

    const result = await this.adapter.testConnection(runtime);
    await this.prisma.auditLog.create({
      data: {
        userId: user?.id ? Number(user.id) : null,
        action: 'GSTN_CONNECTION_TESTED',
        module: 'GST_INTEGRATION',
        entityType: 'IntegrationSetting',
        entityId: GSTN_PROVIDER_KEY,
        details: {
          providerCode: runtime.providerCode,
          environment: runtime.environment,
          reachable: result.reachable,
          statusCode: result.statusCode,
          providerRef: result.providerRef,
        },
      },
    }).catch(() => null);

    return { success: result.reachable, data: result };
  }

  async verifyGstin(
    dto: { gstin: string; customerId?: number; saveProfile?: boolean },
    user: any,
  ): Promise<{ success: boolean; data: GstinVerificationResult }> {
    this.assertAdminOrPosStaff(user);
    const parsed = validateAndParseGstin(dto?.gstin);
    const record = await this.getStoredRecord();
    if (!record || !record.isEnabled) {
      throw new ServiceUnavailableException(
        'GSTN API integration is not connected. Configure and connect an authorized GSP in Settings → Integrations → GSTN.',
      );
    }

    const runtime = this.buildRuntimeConfig(record);
    let result: GstinVerificationResult;
    try {
      result = await this.adapter.verifyGstin(runtime, parsed);
    } catch (err: any) {
      await this.prisma.auditLog.create({
        data: {
          userId: user?.id ? Number(user.id) : null,
          customerId: dto?.customerId ? Number(dto.customerId) : null,
          action: 'GSTN_GSTIN_VERIFICATION_FAILED',
          module: 'GST_INTEGRATION',
          entityType: 'CustomerGstProfile',
          entityId: parsed.normalized,
          details: { gstin: parsed.normalized, error: err?.message || 'Unavailable' },
        },
      }).catch(() => null);
      throw err;
    }

    if (dto?.saveProfile && dto?.customerId && result.officialVerified && result.status === 'ACTIVE') {
      const custId = Number(dto.customerId);
      const existingProfile = await this.prisma.customerGstProfile.findFirst({
        where: { customerId: custId, gstin: result.gstin, deletedAt: null },
      });
      if (existingProfile) {
        await this.prisma.customerGstProfile.update({
          where: { id: existingProfile.id },
          data: {
            legalName: result.legalName || result.tradeName || existingProfile.legalName,
            billingAddress: result.address || existingProfile.billingAddress,
            state: result.stateName || existingProfile.state,
            stateCode: result.stateCode,
            isVerified: true,
            verifiedAt: new Date(),
            verifiedById: user?.id ? Number(user.id) : null,
          },
        });
      } else {
        await this.prisma.customerGstProfile.create({
          data: {
            customerId: custId,
            legalName: result.legalName || result.tradeName || `GSTIN ${result.gstin}`,
            gstin: result.gstin,
            billingAddress: result.address || result.stateName || 'Registered Address',
            state: result.stateName || 'India',
            stateCode: result.stateCode,
            isVerified: true,
            verifiedAt: new Date(),
            verifiedById: user?.id ? Number(user.id) : null,
          },
        });
      }
    }

    await this.prisma.auditLog.create({
      data: {
        userId: user?.id ? Number(user.id) : null,
        customerId: dto?.customerId ? Number(dto.customerId) : null,
        action: 'GSTN_GSTIN_VERIFIED',
        module: 'GST_INTEGRATION',
        entityType: 'CustomerGstProfile',
        entityId: result.gstin,
        details: {
          gstin: result.gstin,
          status: result.status,
          officialVerified: result.officialVerified,
          providerCode: result.providerCode,
          providerReference: result.providerReference,
        },
      },
    }).catch(() => null);

    return { success: result.officialVerified, data: result };
  }

  async getCapabilities(user: any) {
    this.assertAdminOrPosStaff(user);
    const record = await this.getStoredRecord();
    const cfg = (record?.config && typeof record.config === 'object' ? record.config : {}) as Record<string, any>;
    const providerCode: GstProviderCode =
      (cfg.providerCode as GstProviderCode) && TRUSTED_GSP_PROVIDERS[cfg.providerCode as GstProviderCode]
        ? (cfg.providerCode as GstProviderCode)
        : 'CLEARTAX_GSP';
    const meta = TRUSTED_GSP_PROVIDERS[providerCode];

    return {
      success: true,
      data: {
        isEnabled: Boolean(record?.isEnabled),
        providerCode,
        providerName: meta.name,
        environment: record?.environment || 'SANDBOX',
        services: {
          gstinVerification: { enabled: Boolean(record?.isEnabled) && meta.supportedServices.gstinVerification },
          taxpayerLookup: { enabled: Boolean(record?.isEnabled) && meta.supportedServices.taxpayerLookup },
          eInvoice: { enabled: false, supportedByProvider: meta.supportedServices.eInvoice, note: 'Requires e-invoice eligibility & IRP activation' },
          irnRetrieval: { enabled: false, supportedByProvider: meta.supportedServices.irnRetrieval },
          signedQr: { enabled: false, supportedByProvider: meta.supportedServices.signedQr },
          eWayBill: { enabled: false, supportedByProvider: meta.supportedServices.eWayBill, note: 'Requires E-Way Bill activation' },
          gstReturns: { enabled: false, supportedByProvider: meta.supportedServices.gstReturns },
        },
      },
    };
  }

  async getLogs(user: any) {
    this.assertSuperAdmin(user);
    const rows = await this.prisma.auditLog.findMany({
      where: { module: 'GST_INTEGRATION' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 100,
    });
    return { success: true, data: rows };
  }
}
