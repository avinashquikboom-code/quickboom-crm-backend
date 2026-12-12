import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { IntegrationSettingsService } from '../integration-settings/integration-settings.service';
import { decryptSecret, encryptSecret } from '../../common/utils/crypto.util';
import {
  buildAdsPaymentSettingsUrl,
  buildAdsPrepaidAddFundsUrl,
  buildMetaBusinessBillingUrl,
  buildMetaBusinessSettingsUrl,
  buildWhatsAppBillingUrl,
  META_BILLING_ADS_SCOPES,
  META_BILLING_REQUIRED_SCOPES,
  META_BILLING_WHATSAPP_SCOPES,
  STALE_SYNC_THRESHOLD_MS,
} from './meta-billing.constants';
import {
  CreateManualPaymentRecordDto,
  InitiateManualPaymentDto,
  MetaOAuthCallbackDto,
  VerifyManualPaymentDto,
} from './dto/meta-billing.dto';
import {
  MetaGraphApiError,
  MetaGraphClientService,
} from './meta-graph-client.service';

const FORBIDDEN_CREDENTIAL_PATTERN =
  /\b(cvv|cvc|upi\s*pin|atm\s*pin|card\s*number|banking\s*password)\b/i;

@Injectable()
export class MetaBillingService {
  private readonly logger = new Logger(MetaBillingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly graphClient: MetaGraphClientService,
    @Optional() private readonly auditLogService?: AuditLogService,
    @Optional() private readonly integrationSettings?: IntegrationSettingsService,
  ) {}

  private getStateSigningKey(): string {
    return (
      process.env.ENCRYPTION_KEY ||
      process.env.JWT_SECRET ||
      'quikboom_meta_billing_oauth_state_secret_2026'
    );
  }

  private signState(payload: {
    customerId: number;
    userId: number;
    ts: number;
  }): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString(
      'base64url',
    );
    const sig = crypto
      .createHmac('sha256', this.getStateSigningKey())
      .update(encoded)
      .digest('base64url');
    return `${encoded}.${sig}`;
  }

  private verifyState(
    state: string,
    expectedCustomerId: number,
  ): { customerId: number; userId: number; ts: number } {
    const parts = (state || '').split('.');
    if (parts.length !== 2) {
      throw new BadRequestException('Invalid Meta OAuth state.');
    }
    const [encoded, sig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', this.getStateSigningKey())
      .update(encoded)
      .digest('base64url');

    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (
      sigBuf.length !== expBuf.length ||
      !crypto.timingSafeEqual(sigBuf, expBuf)
    ) {
      throw new BadRequestException('Invalid Meta OAuth state signature.');
    }

    let parsed: { customerId: number; userId: number; ts: number };
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      throw new BadRequestException('Malformed Meta OAuth state.');
    }

    if (parsed.customerId !== expectedCustomerId) {
      throw new BadRequestException(
        'Meta OAuth state does not match the active tenant.',
      );
    }
    if (Date.now() - parsed.ts > 15 * 60 * 1000) {
      throw new BadRequestException(
        'Meta OAuth session expired. Please restart connection.',
      );
    }
    return parsed;
  }

  private isStale(lastSyncedAt: Date | null | undefined): boolean {
    if (!lastSyncedAt) return true;
    return Date.now() - new Date(lastSyncedAt).getTime() > STALE_SYNC_THRESHOLD_MS;
  }

  private sanitizeConnection(conn: any) {
    if (!conn) return null;
    const { encryptedAccessToken: _omit, ...safe } = conn;
    const expired =
      Boolean(conn.tokenExpiresAt && new Date(conn.tokenExpiresAt) <= new Date()) ||
      conn.status === 'EXPIRED';
    const grantedSet = new Set<string>(Array.isArray(conn.grantedScopes) ? conn.grantedScopes : []);
    const mapScopeState = (scope: string) => ({
      scope,
      granted: grantedSet.has(scope),
      status: grantedSet.has(scope)
        ? 'GRANTED'
        : expired
        ? 'REAUTHORIZATION_REQUIRED'
        : 'MISSING',
    });

    return {
      ...safe,
      status: expired && conn.status === 'CONNECTED' ? 'EXPIRED' : conn.status,
      isTokenExpired: expired,
      isStale: this.isStale(conn.lastSyncedAt),
      officialBillingUrl: buildMetaBusinessBillingUrl(conn.businessId),
      officialSettingsUrl: buildMetaBusinessSettingsUrl(conn.businessId),
      permissionBreakdown: {
        whatsapp: META_BILLING_WHATSAPP_SCOPES.map(mapScopeState),
        adsAndPortfolio: META_BILLING_ADS_SCOPES.map(mapScopeState),
      },
    };
  }

  private async logAudit(params: {
    customerId: number;
    user: any;
    action: string;
    description: string;
    entityType?: string;
    entityId?: string;
    status?: 'SUCCESS' | 'FAILED';
    errorMessage?: string;
    details?: any;
  }) {
    if (!this.auditLogService) return;
    try {
      await this.auditLogService.create({
        customerId: params.customerId,
        userId: params.user?.id ?? null,
        userName:
          [params.user?.firstName, params.user?.lastName]
            .filter(Boolean)
            .join(' ') ||
          params.user?.email ||
          'Admin',
        userRole: params.user?.role || 'ADMIN',
        source: 'ADMIN_PANEL',
        module: 'Meta Billing & Payments',
        action: params.action,
        description: params.description,
        entityType: params.entityType || null,
        entityId: params.entityId || null,
        status: params.status || 'SUCCESS',
        errorMessage: params.errorMessage || null,
        details: params.details || null,
      });
    } catch (err: any) {
      this.logger.warn(`[AUDIT_SKIP] ${err?.message}`);
    }
  }

  async getOAuthStartUrl(
    customerId: number,
    userId: number,
    redirectUri?: string,
    options?: { reauthorize?: boolean; connectionId?: number },
  ): Promise<{ url: string; state: string; requiredScopes: readonly string[]; reauthorize: boolean }> {
    const state = this.signState({
      customerId,
      userId,
      ts: Date.now(),
      ...(options?.connectionId ? { connectionId: options.connectionId } : {}),
      ...(options?.reauthorize ? { reauthorize: true } : {}),
    });
    const url = await this.graphClient.buildOAuthUrl(state, redirectUri, {
      reauthorize: Boolean(options?.reauthorize),
    });
    return {
      url,
      state,
      requiredScopes: META_BILLING_REQUIRED_SCOPES,
      reauthorize: Boolean(options?.reauthorize),
    };
  }

  async handleOAuthCallback(
    customerId: number,
    user: any,
    dto: MetaOAuthCallbackDto,
  ) {
    const verifiedState: any = this.verifyState(dto.state, customerId);

    const { accessToken, expiresInSeconds } =
      await this.graphClient.exchangeCodeForLongLivedToken(
        dto.code,
        dto.redirectUri,
      );
    const tokenExpiresAt = expiresInSeconds
      ? new Date(Date.now() + expiresInSeconds * 1000)
      : null;

    const me = await this.graphClient.getMeAndPermissions(accessToken);
    const grantedSet = new Set(me.permissions.granted);
    const missingScopes = META_BILLING_REQUIRED_SCOPES.filter(
      (s) => !grantedSet.has(s),
    );

    const businesses = await this.graphClient.discoverBusinesses(accessToken);
    const encryptedToken = encryptSecret(accessToken);
    const now = new Date();
    const connections: any[] = [];

    if (businesses.length === 0) {
      const existingConnections = await this.prisma.metaBillingConnection.findMany({
        where: {
          customerId,
          deletedAt: null,
          ...(verifiedState?.connectionId ? { id: Number(verifiedState.connectionId) } : {}),
        },
      });
      if (existingConnections.length === 0) {
        throw new BadRequestException(
          'No Meta Business Portfolios were returned for this account. Ensure business_management permission is approved and granted in Meta App Dashboard.',
        );
      }

      for (const existing of existingConnections) {
        const updated = await this.prisma.metaBillingConnection.update({
          where: { id: existing.id },
          data: {
            metaUserId: me.id,
            metaUserName: me.name,
            encryptedAccessToken: encryptedToken,
            tokenExpiresAt,
            grantedScopes: me.permissions.granted,
            missingScopes,
            status: missingScopes.length > 0 ? 'INSUFFICIENT_PERMISSIONS' : 'CONNECTED',
            lastSyncedAt: now,
            lastError:
              missingScopes.length > 0
                ? `Missing required permissions: ${missingScopes.join(', ')}`
                : null,
            connectedByUserId: user?.id ?? existing.connectedByUserId,
          },
        });
        await this.syncConnectionAssets(customerId, updated.id, accessToken, me.permissions.granted);
        connections.push(this.sanitizeConnection(updated));
      }

      return {
        connections,
        missingScopes,
        grantedScopes: me.permissions.granted,
      };
    }

    for (const biz of businesses) {
      const connectionStatus =
        missingScopes.length > 0 ? 'INSUFFICIENT_PERMISSIONS' : 'CONNECTED';

      const conn = await this.prisma.metaBillingConnection.upsert({
        where: {
          customerId_businessId: {
            customerId,
            businessId: biz.id,
          },
        },
        update: {
          metaUserId: me.id,
          metaUserName: me.name,
          businessName: biz.name,
          encryptedAccessToken: encryptedToken,
          tokenExpiresAt,
          grantedScopes: me.permissions.granted,
          missingScopes,
          status: connectionStatus,
          lastSyncedAt: now,
          lastError:
            missingScopes.length > 0
              ? `Missing required permissions: ${missingScopes.join(', ')}`
              : null,
          connectedByUserId: user?.id ?? null,
          deletedAt: null,
        },
        create: {
          customerId,
          metaUserId: me.id,
          metaUserName: me.name,
          businessId: biz.id,
          businessName: biz.name,
          encryptedAccessToken: encryptedToken,
          tokenExpiresAt,
          grantedScopes: me.permissions.granted,
          missingScopes,
          status: connectionStatus,
          lastSyncedAt: now,
          lastError:
            missingScopes.length > 0
              ? `Missing required permissions: ${missingScopes.join(', ')}`
              : null,
          connectedByUserId: user?.id ?? null,
        },
      });

      await this.syncConnectionAssets(customerId, conn.id, accessToken, me.permissions.granted);
      connections.push(this.sanitizeConnection(conn));
    }

    await this.logAudit({
      customerId,
      user,
      action: 'OAUTH_CONNECTED',
      description: `Connected ${businesses.length} Meta Business Portfolio(s)`,
      entityType: 'MetaBillingConnection',
      entityId: businesses.map((b) => b.id).join(','),
      details: {
        businessIds: businesses.map((b) => b.id),
        missingScopes,
      },
    });

    return {
      connections,
      missingScopes,
      grantedScopes: me.permissions.granted,
    };
  }

  private async syncConnectionAssets(
    customerId: number,
    connectionId: number,
    accessToken: string,
    grantedScopes: string[],
  ) {
    const conn = await this.prisma.metaBillingConnection.findFirst({
      where: { id: connectionId, customerId, deletedAt: null },
    });
    if (!conn) return;

    const now = new Date();
    const hasWabaScope = grantedScopes.includes('whatsapp_business_management');
    const hasAdsScope =
      grantedScopes.includes('ads_read') ||
      grantedScopes.includes('ads_management');

    const activeConnections =
      typeof this.prisma.metaBillingConnection.findMany === 'function'
        ? await this.prisma.metaBillingConnection.findMany({
            where: { customerId, deletedAt: null },
            select: { id: true },
          })
        : [conn];
    const activeCount = Array.isArray(activeConnections)
      ? activeConnections.length
      : 1;

    const wabas = hasWabaScope
      ? await this.graphClient.discoverBusinessWabas(conn.businessId, accessToken)
      : [];
    const adAccounts = hasAdsScope
      ? await this.graphClient.discoverBusinessAdAccounts(
          conn.businessId,
          accessToken,
          { allowUnmatchedMeFallback: activeCount <= 1 },
        )
      : [];

    this.logger.log(
      `[META_BILLING_DIAGNOSTICS] portfolioId=${conn.businessId} hasWabaScope=${hasWabaScope} hasAdsScope=${hasAdsScope} wabaCount=${wabas.length} adAccountCount=${adAccounts.length}`,
    );

    const persistAssets = async (tx: any) => {
      for (const w of wabas) {
        await tx.metaBillingWabaAccount.upsert({
          where: {
            customerId_wabaId: { customerId, wabaId: w.wabaId },
          },
          update: {
            connectionId: conn.id,
            businessId: conn.businessId,
            wabaName: w.wabaName,
            currency: w.currency,
            timezoneId: w.timezoneId,
            accountReviewStatus: w.accountReviewStatus,
            billingArrangement: w.billingArrangement,
            onBehalfOfInfo: w.onBehalfOfInfo ?? undefined,
            phoneNumbers: w.phoneNumbers,
            authorizationStatus: 'AUTHORIZED',
            lastSyncedAt: now,
            lastError: null,
          },
          create: {
            customerId,
            connectionId: conn.id,
            businessId: conn.businessId,
            wabaId: w.wabaId,
            wabaName: w.wabaName,
            currency: w.currency,
            timezoneId: w.timezoneId,
            accountReviewStatus: w.accountReviewStatus,
            billingArrangement: w.billingArrangement,
            onBehalfOfInfo: w.onBehalfOfInfo ?? undefined,
            phoneNumbers: w.phoneNumbers,
            authorizationStatus: 'AUTHORIZED',
            lastSyncedAt: now,
          },
        });
      }

      for (const ad of adAccounts) {
        await tx.metaBillingAdAccount.upsert({
          where: {
            customerId_adAccountId: { customerId, adAccountId: ad.adAccountId },
          },
          update: {
            connectionId: conn.id,
            businessId: conn.businessId,
            actId: ad.actId,
            adAccountName: ad.adAccountName,
            currency: ad.currency,
            timezoneName: ad.timezoneName,
            accountStatus: ad.accountStatus,
            disableReason: ad.disableReason,
            billingType: ad.billingType,
            isPrepayAccount: ad.isPrepayAccount,
            availableFunds: ad.availableFunds,
            outstandingAmount: ad.outstandingAmount,
            amountSpent: ad.amountSpent,
            spendCap: ad.spendCap,
            fundingSourceDisplay: ad.fundingSourceDisplay,
            fundingSourceType: ad.fundingSourceType,
            authorizationStatus: 'AUTHORIZED',
            lastSyncedAt: now,
            lastError: null,
          },
          create: {
            customerId,
            connectionId: conn.id,
            businessId: conn.businessId,
            adAccountId: ad.adAccountId,
            actId: ad.actId,
            adAccountName: ad.adAccountName,
            currency: ad.currency,
            timezoneName: ad.timezoneName,
            accountStatus: ad.accountStatus,
            disableReason: ad.disableReason,
            billingType: ad.billingType,
            isPrepayAccount: ad.isPrepayAccount,
            availableFunds: ad.availableFunds,
            outstandingAmount: ad.outstandingAmount,
            amountSpent: ad.amountSpent,
            spendCap: ad.spendCap,
            fundingSourceDisplay: ad.fundingSourceDisplay,
            fundingSourceType: ad.fundingSourceType,
            authorizationStatus: 'AUTHORIZED',
            lastSyncedAt: now,
          },
        });
      }
    };

    if (typeof (this.prisma as any).$transaction === 'function') {
      await (this.prisma as any).$transaction(persistAssets);
    } else {
      await persistAssets(this.prisma);
    }
  }

  async syncConnection(customerId: number, connectionId: number, user: any) {
    const conn = await this.prisma.metaBillingConnection.findFirst({
      where: { id: connectionId, customerId, deletedAt: null },
    });
    if (!conn) {
      throw new NotFoundException('Meta Business connection not found.');
    }
    if (conn.status === 'DISCONNECTED' || !conn.encryptedAccessToken) {
      throw new BadRequestException(
        'This Meta Business connection is disconnected. Please reconnect via OAuth.',
      );
    }

    if (conn.tokenExpiresAt && new Date(conn.tokenExpiresAt) <= new Date()) {
      await this.prisma.metaBillingConnection.update({
        where: { id: conn.id },
        data: {
          status: 'EXPIRED',
          lastError: 'Meta access token has expired. Please reconnect.',
        },
      });
      throw new BadRequestException(
        'Meta access token has expired. Please reconnect via OAuth.',
      );
    }

    const token = decryptSecret(conn.encryptedAccessToken);
    if (!token) {
      await this.prisma.metaBillingConnection.update({
        where: { id: conn.id },
        data: {
          status: 'ERROR',
          lastError: 'Stored Meta access token could not be decrypted.',
        },
      });
      throw new BadRequestException(
        'Stored Meta access token is unavailable. Please reconnect.',
      );
    }

    try {
      const me = await this.graphClient.getMeAndPermissions(token);
      const grantedSet = new Set(me.permissions.granted);
      const missingScopes = META_BILLING_REQUIRED_SCOPES.filter(
        (s) => !grantedSet.has(s),
      );
      const nextStatus =
        missingScopes.length > 0 ? 'INSUFFICIENT_PERMISSIONS' : 'CONNECTED';

      await this.syncConnectionAssets(
        customerId,
        conn.id,
        token,
        me.permissions.granted,
      );

      const updated = await this.prisma.metaBillingConnection.update({
        where: { id: conn.id },
        data: {
          grantedScopes: me.permissions.granted,
          missingScopes,
          status: nextStatus,
          lastSyncedAt: new Date(),
          lastError:
            missingScopes.length > 0
              ? `Missing required permissions: ${missingScopes.join(', ')}`
              : null,
        },
      });

      await this.logAudit({
        customerId,
        user,
        action: 'SYNC',
        description: `Synchronized Meta Business ${conn.businessName || conn.businessId}`,
        entityType: 'MetaBillingConnection',
        entityId: String(conn.id),
      });

      return this.sanitizeConnection(updated);
    } catch (err: any) {
      const isExpired = err instanceof MetaGraphApiError && err.isTokenExpired;
      const isPerm = err instanceof MetaGraphApiError && err.isPermissionError;
      const nextStatus = isExpired
        ? 'EXPIRED'
        : isPerm
          ? 'INSUFFICIENT_PERMISSIONS'
          : 'ERROR';

      await this.prisma.metaBillingConnection.update({
        where: { id: conn.id },
        data: {
          status: nextStatus,
          lastError: err?.message || 'Synchronization failed',
        },
      });

      await this.logAudit({
        customerId,
        user,
        action: 'SYNC',
        description: `Failed to sync Meta Business ${conn.businessId}`,
        entityType: 'MetaBillingConnection',
        entityId: String(conn.id),
        status: 'FAILED',
        errorMessage: err?.message,
      });

      throw err;
    }
  }

  async disconnectConnection(customerId: number, connectionId: number, user: any) {
    const conn = await this.prisma.metaBillingConnection.findFirst({
      where: { id: connectionId, customerId, deletedAt: null },
    });
    if (!conn) {
      throw new NotFoundException('Meta Business connection not found.');
    }

    const updated = await this.prisma.metaBillingConnection.update({
      where: { id: conn.id },
      data: {
        status: 'DISCONNECTED',
        encryptedAccessToken: '',
        lastError: 'Disconnected by administrator',
      },
    });

    await this.logAudit({
      customerId,
      user,
      action: 'DISCONNECT',
      description: `Disconnected Meta Business ${conn.businessName || conn.businessId}`,
      entityType: 'MetaBillingConnection',
      entityId: String(conn.id),
    });

    return this.sanitizeConnection(updated);
  }

  /**
   * Discover real Meta Business Portfolios / WABAs / Ad Accounts from an already-configured
   * WHATSAPP IntegrationSetting token when no MetaBillingConnection exists yet.
   * Never fabricates IDs or balances.
   */
  async bootstrapFromConfiguredWhatsApp(
    customerId: number,
    user?: any,
  ): Promise<{ bootstrapped: number; error: string | null }> {
    if (!this.integrationSettings) {
      return { bootstrapped: 0, error: null };
    }

    let integration: any = null;
    try {
      integration = await this.integrationSettings.getIntegrationConfig('WHATSAPP');
    } catch {
      return { bootstrapped: 0, error: null };
    }

    const creds = integration?.credentials || {};
    const cfg = integration?.config || {};
    const token = String(
      creds.accessToken || creds.apiKey || creds.token || '',
    ).trim();
    const configuredWabaId = String(
      creds.businessAccountId ||
        creds.wabaId ||
        cfg.businessAccountId ||
        cfg.wabaId ||
        '',
    ).trim();

    if (!token) {
      return { bootstrapped: 0, error: null };
    }

    const encryptedToken = encryptSecret(token);
    const now = new Date();
    let bootstrapped = 0;

    try {
      const me = await this.graphClient.getMeAndPermissions(token);
      const granted = me.permissions?.granted || [];
      const businesses = await this.graphClient
        .discoverBusinesses(token)
        .catch(() => []);

      if (businesses.length > 0) {
        const missingScopes = META_BILLING_REQUIRED_SCOPES.filter(
          (s) => granted.length > 0 && !granted.includes(s),
        );
        for (const biz of businesses) {
          const conn = await this.prisma.metaBillingConnection.upsert({
            where: {
              customerId_businessId: { customerId, businessId: biz.id },
            },
            update: {
              metaUserId: me.id,
              metaUserName: me.name,
              businessName: biz.name,
              encryptedAccessToken: encryptedToken,
              grantedScopes: granted,
              missingScopes,
              status:
                missingScopes.length > 0
                  ? 'INSUFFICIENT_PERMISSIONS'
                  : 'CONNECTED',
              lastSyncedAt: now,
              lastError:
                missingScopes.length > 0
                  ? `Missing required permissions: ${missingScopes.join(', ')}`
                  : null,
              deletedAt: null,
            },
            create: {
              customerId,
              metaUserId: me.id,
              metaUserName: me.name,
              businessId: biz.id,
              businessName: biz.name,
              encryptedAccessToken: encryptedToken,
              grantedScopes: granted,
              missingScopes,
              status:
                missingScopes.length > 0
                  ? 'INSUFFICIENT_PERMISSIONS'
                  : 'CONNECTED',
              lastSyncedAt: now,
              lastError:
                missingScopes.length > 0
                  ? `Missing required permissions: ${missingScopes.join(', ')}`
                  : null,
              connectedByUserId: user?.id ?? null,
            },
          });
          await this.syncConnectionAssets(
            customerId,
            conn.id,
            token,
            granted.length > 0
              ? granted
              : ['business_management', 'whatsapp_business_management', 'ads_read'],
          );
          bootstrapped += 1;
        }
        return { bootstrapped, error: null };
      }

      if (configuredWabaId && typeof this.graphClient.getWabaById === 'function') {
        const waba = await this.graphClient.getWabaById(configuredWabaId, token);
        if (waba) {
          const bizId = String(
            waba.onBehalfOfInfo?.id || configuredWabaId,
          );
          const bizName =
            waba.onBehalfOfInfo?.name || waba.wabaName || `Meta Business ${bizId}`;
          const missingScopes = ['business_management', 'ads_read'];
          const conn = await this.prisma.metaBillingConnection.upsert({
            where: {
              customerId_businessId: { customerId, businessId: bizId },
            },
            update: {
              metaUserId: me.id,
              metaUserName: me.name,
              businessName: bizName,
              encryptedAccessToken: encryptedToken,
              grantedScopes: granted.length > 0 ? granted : ['whatsapp_business_management'],
              missingScopes,
              status: 'INSUFFICIENT_PERMISSIONS',
              lastSyncedAt: now,
              lastError:
                'Synced WABA from WhatsApp Integration. Connect via Meta OAuth to grant business_management & ads_read for full Business Portfolio and Ads billing.',
              deletedAt: null,
            },
            create: {
              customerId,
              metaUserId: me.id,
              metaUserName: me.name,
              businessId: bizId,
              businessName: bizName,
              encryptedAccessToken: encryptedToken,
              grantedScopes: granted.length > 0 ? granted : ['whatsapp_business_management'],
              missingScopes,
              status: 'INSUFFICIENT_PERMISSIONS',
              lastSyncedAt: now,
              lastError:
                'Synced WABA from WhatsApp Integration. Connect via Meta OAuth to grant business_management & ads_read for full Business Portfolio and Ads billing.',
              connectedByUserId: user?.id ?? null,
            },
          });

          await this.prisma.metaBillingWabaAccount.upsert({
            where: {
              customerId_wabaId: { customerId, wabaId: waba.wabaId },
            },
            update: {
              connectionId: conn.id,
              businessId: bizId,
              wabaName: waba.wabaName,
              currency: waba.currency,
              timezoneId: waba.timezoneId,
              accountReviewStatus: waba.accountReviewStatus,
              billingArrangement: waba.billingArrangement,
              onBehalfOfInfo: waba.onBehalfOfInfo ?? undefined,
              phoneNumbers: waba.phoneNumbers,
              authorizationStatus: 'AUTHORIZED',
              lastSyncedAt: now,
              lastError: null,
            },
            create: {
              customerId,
              connectionId: conn.id,
              businessId: bizId,
              wabaId: waba.wabaId,
              wabaName: waba.wabaName,
              currency: waba.currency,
              timezoneId: waba.timezoneId,
              accountReviewStatus: waba.accountReviewStatus,
              billingArrangement: waba.billingArrangement,
              onBehalfOfInfo: waba.onBehalfOfInfo ?? undefined,
              phoneNumbers: waba.phoneNumbers,
              authorizationStatus: 'AUTHORIZED',
              lastSyncedAt: now,
            },
          });
          bootstrapped += 1;
        }
      }

      return { bootstrapped, error: null };
    } catch (err: any) {
      this.logger.warn(
        `[META_BOOTSTRAP_WARN] Could not bootstrap from WHATSAPP integration: ${err?.message}`,
      );
      return { bootstrapped, error: err?.message || 'Meta sync failed' };
    }
  }

  async syncAllConnections(customerId: number, user: any) {
    let connections = await this.prisma.metaBillingConnection.findMany({
      where: { customerId, deletedAt: null, status: { not: 'DISCONNECTED' } },
      orderBy: { updatedAt: 'desc' },
    });

    if (connections.length === 0) {
      const boot = await this.bootstrapFromConfiguredWhatsApp(customerId, user);
      if (boot.error && boot.bootstrapped === 0) {
        return {
          status: 'FAILED',
          syncedCount: 0,
          failedCount: 1,
          errors: [{ businessId: 'WHATSAPP_INTEGRATION', message: boot.error }],
        };
      }
      connections = await this.prisma.metaBillingConnection.findMany({
        where: { customerId, deletedAt: null, status: { not: 'DISCONNECTED' } },
        orderBy: { updatedAt: 'desc' },
      });
    }

    if (connections.length === 0) {
      return {
        status: 'NO_CONNECTED_ACCOUNTS',
        syncedCount: 0,
        failedCount: 0,
        errors: [],
      };
    }

    let syncedCount = 0;
    const errors: Array<{
      connectionId: number;
      businessId: string;
      businessName: string | null;
      message: string;
      isTokenExpired: boolean;
      isPermissionError: boolean;
    }> = [];

    for (const conn of connections) {
      try {
        await this.syncConnection(customerId, conn.id, user);
        syncedCount += 1;
      } catch (err: any) {
        errors.push({
          connectionId: conn.id,
          businessId: conn.businessId,
          businessName: conn.businessName || null,
          message: err?.message || 'Synchronization failed',
          isTokenExpired:
            err instanceof MetaGraphApiError ? err.isTokenExpired : false,
          isPermissionError:
            err instanceof MetaGraphApiError ? err.isPermissionError : false,
        });
      }
    }

    const status =
      errors.length === 0
        ? 'SYNC_COMPLETED'
        : syncedCount > 0
          ? 'PARTIAL_FAILURE'
          : 'FAILED';

    return {
      status,
      syncedCount,
      failedCount: errors.length,
      errors,
    };
  }

  async getOverview(customerId: number) {
    let connections = await this.prisma.metaBillingConnection.findMany({
      where: { customerId, deletedAt: null },
      orderBy: { updatedAt: 'desc' },
    });

    let bootstrapError: string | null = null;
    if (connections.length === 0) {
      const boot = await this.bootstrapFromConfiguredWhatsApp(customerId);
      bootstrapError = boot.error;
      if (boot.bootstrapped > 0) {
        connections = await this.prisma.metaBillingConnection.findMany({
          where: { customerId, deletedAt: null },
          orderBy: { updatedAt: 'desc' },
        });
      }
    }

    const [wabas, adAccounts, payments] = await Promise.all([
      this.prisma.metaBillingWabaAccount.findMany({
        where: { customerId },
        orderBy: { updatedAt: 'desc' },
      }),
      this.prisma.metaBillingAdAccount.findMany({
        where: { customerId },
        orderBy: { updatedAt: 'desc' },
      }),
      this.prisma.metaManualPaymentRecord.findMany({
        where: { customerId },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
    ]);

    const pendingVerificationCount = await this.prisma.metaManualPaymentRecord.count({
      where: { customerId, verificationStatus: 'PENDING_VERIFICATION' },
    });

    return {
      connections: connections.map((c) => this.sanitizeConnection(c)),
      summary: {
        connectedBusinesses: connections.filter((c) => c.status === 'CONNECTED').length,
        totalBusinesses: connections.length,
        wabaCount: wabas.length,
        adAccountCount: adAccounts.length,
        pendingVerificationCount,
      },
      recentPayments: payments,
      bootstrapError,
    };
  }

  async getWhatsAppBilling(customerId: number, businessId?: string) {
    const whereWaba: any = { customerId };
    if (businessId) whereWaba.businessId = businessId;

    const [connections, wabas, payments] = await Promise.all([
      this.prisma.metaBillingConnection.findMany({
        where: { customerId, deletedAt: null },
        orderBy: { updatedAt: 'desc' },
      }),
      this.prisma.metaBillingWabaAccount.findMany({
        where: whereWaba,
        orderBy: { updatedAt: 'desc' },
      }),
      this.prisma.metaManualPaymentRecord.findMany({
        where: { customerId, accountType: 'WABA' },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const latestPaymentByWaba = new Map<string, any>();
    for (const p of payments) {
      if (!latestPaymentByWaba.has(p.targetAccountId)) {
        latestPaymentByWaba.set(p.targetAccountId, p);
      }
    }

    return {
      connections: connections.map((c) => this.sanitizeConnection(c)),
      wabaAccounts: wabas.map((w) => {
        const lastPayment = latestPaymentByWaba.get(w.wabaId) || null;
        return {
          ...w,
          isStale: this.isStale(w.lastSyncedAt),
          lastManualPaymentStatus: lastPayment?.verificationStatus || null,
          lastManualPaymentAt: lastPayment?.paymentDate || null,
          officialBillingUrl: buildWhatsAppBillingUrl(w.businessId, w.wabaId),
          officialBusinessBillingUrl: buildMetaBusinessBillingUrl(w.businessId),
          unsupportedFieldsNote:
            'Meta does not expose WABA prepaid balances, recharge endpoints, or downloadable invoices via public Cloud API. Complete payments directly in Meta Business Suite.',
        };
      }),
    };
  }

  private mapAccountStatusLabel(accountStatus?: number | null): string {
    switch (accountStatus) {
      case 1:
        return 'Active';
      case 2:
        return 'Disabled';
      case 3:
        return 'Unsettled';
      case 7:
        return 'Pending Risk Review';
      case 8:
        return 'Pending Settlement';
      case 9:
        return 'In Grace Period';
      case 100:
        return 'Pending Closure';
      case 101:
        return 'Closed';
      default:
        return 'Unknown';
    }
  }

  async getAdsBilling(customerId: number, businessId?: string) {
    const whereAd: any = { customerId };
    if (businessId) whereAd.businessId = businessId;

    const [connections, adAccounts] = await Promise.all([
      this.prisma.metaBillingConnection.findMany({
        where: { customerId, deletedAt: null },
        orderBy: { updatedAt: 'desc' },
      }),
      this.prisma.metaBillingAdAccount.findMany({
        where: whereAd,
        orderBy: { updatedAt: 'desc' },
      }),
    ]);

    const sanitizedConnections = connections.map((c) => this.sanitizeConnection(c));
    const missingAdsPermissions = Array.from(
      new Set(
        sanitizedConnections.flatMap((c: any) =>
          (c.missingScopes || []).filter((s: string) =>
            ['business_management', 'ads_read', 'public_profile'].includes(s),
          ),
        ),
      ),
    );
    const expiredConn = sanitizedConnections.find((c: any) => c.isTokenExpired || c.status === 'EXPIRED');
    const errorConn = sanitizedConnections.find((c: any) => c.status === 'ERROR' || c.lastError);
    const latestSync = sanitizedConnections
      .map((c: any) => c.lastSyncedAt)
      .filter(Boolean)
      .sort((a: any, b: any) => new Date(b).getTime() - new Date(a).getTime())[0] || null;

    let errorCode:
      | 'TOKEN_EXPIRED'
      | 'MISSING_PERMISSION'
      | 'AD_ACCOUNT_NOT_FOUND'
      | 'BILLING_ACCESS_DENIED'
      | 'META_API_ERROR'
      | null = null;
    let diagnosticMessage: string | null = null;

    if (expiredConn) {
      errorCode = 'TOKEN_EXPIRED';
      diagnosticMessage = 'Meta OAuth access token has expired. Reauthorize the Business Portfolio to restore Ads billing sync.';
    } else if (missingAdsPermissions.length > 0 && adAccounts.length === 0) {
      errorCode = 'MISSING_PERMISSION';
      diagnosticMessage = `Missing required Meta permissions (${missingAdsPermissions.join(', ')}). Reauthorize the Business Portfolio to discover Ad Accounts and billing data.`;
    } else if (errorConn?.lastError && /permission|denied|10|200|294/i.test(String(errorConn.lastError)) && adAccounts.length === 0) {
      errorCode = 'BILLING_ACCESS_DENIED';
      diagnosticMessage = String(errorConn.lastError);
    } else if (errorConn?.status === 'ERROR' && adAccounts.length === 0) {
      errorCode = 'META_API_ERROR';
      diagnosticMessage = String(errorConn.lastError || 'Meta Graph API returned an error during sync.');
    } else if (sanitizedConnections.length > 0 && adAccounts.length === 0) {
      errorCode = 'AD_ACCOUNT_NOT_FOUND';
      diagnosticMessage = 'No Ad Accounts were returned by Meta for the connected Business Portfolio.';
    }

    return {
      connections: sanitizedConnections,
      diagnostics: {
        errorCode,
        missingPermissions: missingAdsPermissions,
        message: diagnosticMessage,
        lastSyncedAt: latestSync,
      },
      adAccounts: adAccounts.map((ad) => ({
        ...ad,
        accountStatusLabel: this.mapAccountStatusLabel(ad.accountStatus),
        nextBillingDate: null,
        fieldAvailability: {
          availableFunds: ad.isPrepayAccount
            ? ad.availableFunds !== null && ad.availableFunds !== undefined
              ? 'AVAILABLE'
              : 'BILLING_FIELD_UNAVAILABLE'
            : 'NOT_APPLICABLE_POSTPAID',
          outstandingAmount: !ad.isPrepayAccount
            ? ad.outstandingAmount !== null && ad.outstandingAmount !== undefined
              ? 'AVAILABLE'
              : 'BILLING_FIELD_UNAVAILABLE'
            : 'NOT_APPLICABLE_PREPAID',
          nextBillingDate: 'BILLING_FIELD_UNAVAILABLE',
        },
        isStale: this.isStale(ad.lastSyncedAt),
        canAddFunds: ad.isPrepayAccount === true,
        officialActionLabel: ad.isPrepayAccount
          ? 'Add Funds in Meta'
          : 'Manage Payment Settings in Meta',
        officialBillingUrl: ad.isPrepayAccount
          ? buildAdsPrepaidAddFundsUrl(ad.businessId, ad.adAccountId)
          : buildAdsPaymentSettingsUrl(ad.businessId, ad.adAccountId),
      })),
    };
  }

  async getAdAccountTransactions(
    customerId: number,
    adAccountId: string,
    query?: { since?: string; until?: string; status?: string; limit?: number },
  ) {
    const cleanId = String(adAccountId || '').replace(/^act_/, '').trim();
    const adAccount = await this.prisma.metaBillingAdAccount.findFirst({
      where: { customerId, adAccountId: cleanId },
    });
    if (!adAccount) {
      throw new NotFoundException(`Meta Ad Account ${cleanId} not found.`);
    }

    const conn = await this.prisma.metaBillingConnection.findFirst({
      where: { customerId, businessId: adAccount.businessId, deletedAt: null },
    });
    if (!conn || !conn.encryptedAccessToken) {
      return {
        adAccountId: adAccount.adAccountId,
        actId: adAccount.actId,
        adAccountName: adAccount.adAccountName,
        currency: adAccount.currency,
        transactions: [],
        lastPaymentDate: null,
        unavailableReason:
          'Meta Business Portfolio is not connected or lacks an active OAuth token.',
        syncedAt: new Date().toISOString(),
      };
    }

    const accessToken = decryptSecret(conn.encryptedAccessToken);
    const { transactions, unavailableReason } =
      await this.graphClient.fetchAdAccountTransactions(
        adAccount.actId,
        accessToken,
        query,
      );

    const completedTx = transactions.find(
      (tx) =>
        tx.status === 'COMPLETED' ||
        tx.status === 'PAID' ||
        tx.status === 'SUCCEEDED',
    );
    const statusFilter = query?.status
      ? String(query.status).trim().toUpperCase()
      : null;
    const filtered =
      statusFilter && statusFilter !== 'ALL'
        ? transactions.filter((tx) => tx.status === statusFilter)
        : transactions;

    return {
      adAccountId: adAccount.adAccountId,
      actId: adAccount.actId,
      adAccountName: adAccount.adAccountName,
      currency: adAccount.currency,
      transactions: filtered,
      lastPaymentDate: completedTx?.time || transactions[0]?.time || null,
      unavailableReason,
      syncedAt: new Date().toISOString(),
    };
  }

  private assertNoForbiddenPaymentSecrets(text?: string | null) {
    if (text && FORBIDDEN_CREDENTIAL_PATTERN.test(text)) {
      throw new BadRequestException(
        'Do not enter card numbers, CVV, UPI PIN, or banking passwords in QB Suite.',
      );
    }
  }

  async initiateManualPayment(
    customerId: number,
    user: any,
    dto: InitiateManualPaymentDto,
  ) {
    this.assertNoForbiddenPaymentSecrets(dto.notes);

    const conn = await this.prisma.metaBillingConnection.findFirst({
      where: { customerId, businessId: dto.metaBusinessId, deletedAt: null },
    });

    const record = await this.prisma.metaManualPaymentRecord.create({
      data: {
        customerId,
        connectionId: conn?.id ?? null,
        metaBusinessId: dto.metaBusinessId,
        accountType: dto.accountType,
        targetAccountId: dto.targetAccountId,
        targetAccountName: dto.targetAccountName || null,
        paymentPurpose: dto.paymentPurpose,
        amount: dto.amount,
        currency: (dto.currency || 'INR').toUpperCase(),
        paymentDate: new Date(),
        submittedByUserId: Number(user?.id || 0),
        submittedByName:
          [user?.firstName, user?.lastName].filter(Boolean).join(' ') ||
          user?.email ||
          'Admin',
        verificationStatus: 'INITIATED',
        recordSource: 'QB_SUITE_INTERNAL',
        notes: dto.notes || null,
      },
    });

    let redirectUrl = buildMetaBusinessBillingUrl(dto.metaBusinessId);
    if (dto.accountType === 'WABA') {
      redirectUrl = buildWhatsAppBillingUrl(dto.metaBusinessId, dto.targetAccountId);
    } else if (dto.paymentPurpose === 'ADS_PREPAID_FUNDS') {
      redirectUrl = buildAdsPrepaidAddFundsUrl(dto.metaBusinessId, dto.targetAccountId);
    } else {
      redirectUrl = buildAdsPaymentSettingsUrl(dto.metaBusinessId, dto.targetAccountId);
    }

    await this.logAudit({
      customerId,
      user,
      action: 'PAYMENT_INITIATED',
      description: `Initiated ${dto.paymentPurpose} for ${dto.accountType} ${dto.targetAccountId}`,
      entityType: 'MetaManualPaymentRecord',
      entityId: String(record.id),
      details: {
        amount: record.amount,
        currency: record.currency,
        verificationStatus: record.verificationStatus,
      },
    });

    return {
      record,
      officialMetaBillingUrl: redirectUrl,
    };
  }

  async createManualPaymentRecord(
    customerId: number,
    user: any,
    dto: CreateManualPaymentRecordDto,
  ) {
    this.assertNoForbiddenPaymentSecrets(dto.notes);
    this.assertNoForbiddenPaymentSecrets(dto.metaTransactionRef);

    const normalizedRef = dto.metaTransactionRef?.trim() || null;
    if (normalizedRef) {
      const existing = await this.prisma.metaManualPaymentRecord.findFirst({
        where: {
          customerId,
          accountType: dto.accountType,
          targetAccountId: dto.targetAccountId,
          metaTransactionRef: normalizedRef,
        },
      });
      if (existing) {
        throw new ConflictException(
          `Duplicate Meta transaction reference "${normalizedRef}" already exists for this account.`,
        );
      }
    }

    const conn = await this.prisma.metaBillingConnection.findFirst({
      where: { customerId, businessId: dto.metaBusinessId, deletedAt: null },
    });

    const record = await this.prisma.metaManualPaymentRecord.create({
      data: {
        customerId,
        connectionId: conn?.id ?? null,
        metaBusinessId: dto.metaBusinessId,
        accountType: dto.accountType,
        targetAccountId: dto.targetAccountId,
        targetAccountName: dto.targetAccountName || null,
        paymentPurpose: dto.paymentPurpose,
        amount: dto.amount,
        currency: (dto.currency || 'INR').toUpperCase(),
        paymentDate: new Date(dto.paymentDate),
        metaTransactionRef: normalizedRef,
        evidenceUrl: dto.evidenceUrl?.trim() || null,
        submittedByUserId: Number(user?.id || 0),
        submittedByName:
          [user?.firstName, user?.lastName].filter(Boolean).join(' ') ||
          user?.email ||
          'Admin',
        verificationStatus: dto.verificationStatus || 'PENDING_VERIFICATION',
        recordSource: 'QB_SUITE_INTERNAL',
        notes: dto.notes || null,
      },
    });

    await this.logAudit({
      customerId,
      user,
      action: 'PAYMENT_SUBMITTED',
      description: `Submitted manual Meta payment record #${record.id} (${record.currency} ${record.amount})`,
      entityType: 'MetaManualPaymentRecord',
      entityId: String(record.id),
      details: {
        metaTransactionRef: normalizedRef,
        verificationStatus: record.verificationStatus,
      },
    });

    return record;
  }

  async listManualPayments(
    customerId: number,
    filters: {
      accountType?: string;
      targetAccountId?: string;
      verificationStatus?: string;
    } = {},
  ) {
    const where: any = { customerId };
    if (filters.accountType) where.accountType = filters.accountType;
    if (filters.targetAccountId) where.targetAccountId = filters.targetAccountId;
    if (filters.verificationStatus) {
      where.verificationStatus = filters.verificationStatus;
    }

    return this.prisma.metaManualPaymentRecord.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });
  }

  async verifyManualPayment(
    customerId: number,
    paymentId: number,
    user: any,
    dto: VerifyManualPaymentDto,
  ) {
    this.assertNoForbiddenPaymentSecrets(dto.notes);
    this.assertNoForbiddenPaymentSecrets(dto.rejectionReason);

    const record = await this.prisma.metaManualPaymentRecord.findFirst({
      where: { id: paymentId, customerId },
    });
    if (!record) {
      throw new NotFoundException('Manual payment record not found.');
    }
    if (record.verificationStatus === 'VERIFIED') {
      throw new BadRequestException(
        'This payment record has already been verified.',
      );
    }
    if (dto.decision === 'REJECTED' && !dto.rejectionReason?.trim()) {
      throw new BadRequestException(
        'A rejection reason is required when rejecting a payment record.',
      );
    }

    const updated = await this.prisma.metaManualPaymentRecord.update({
      where: { id: record.id },
      data: {
        verificationStatus: dto.decision,
        verifiedByUserId: Number(user?.id || 0),
        verifiedByName:
          [user?.firstName, user?.lastName].filter(Boolean).join(' ') ||
          user?.email ||
          'Admin',
        verifiedAt: new Date(),
        notes: dto.notes ?? record.notes,
        rejectionReason:
          dto.decision === 'REJECTED' ? dto.rejectionReason?.trim() || null : null,
      },
    });

    await this.logAudit({
      customerId,
      user,
      action:
        dto.decision === 'VERIFIED'
          ? 'PAYMENT_VERIFIED'
          : dto.decision === 'REJECTED'
            ? 'PAYMENT_REJECTED'
            : 'PAYMENT_FAILED',
      description: `Marked manual Meta payment #${record.id} as ${dto.decision}`,
      entityType: 'MetaManualPaymentRecord',
      entityId: String(record.id),
      details: {
        previousStatus: record.verificationStatus,
        newStatus: dto.decision,
      },
    });

    return updated;
  }
}
