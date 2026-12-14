import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { decryptSecret, encryptSecret } from '../../common/utils/crypto.util';
import { UpdatePaymentVerificationSettingsDto } from './dto/payment-verification.dto';
import { AppStoreApiCredentials, AppStoreEnvironment } from './app-store-server-api';

const SINGLETON_KEY = 'DEFAULT';
const DEFAULT_APP_STORE_ENVIRONMENT: AppStoreEnvironment = 'PRODUCTION';
const DEFAULT_BUNDLE_ID = 'com.qbsuite.qbCustomer';

const BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]{1,154}$/;
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9]{6,20}$/;

export interface PaymentVerificationPolicy {
  restrictInvalidPayments: boolean;
  /** Null unless Issuer ID, Key ID and the .p8 key are all configured. */
  appStore: AppStoreApiCredentials | null;
  environment: AppStoreEnvironment;
}

export interface PaymentVerificationPublicView {
  restrictInvalidPayments: boolean;
  appStore: {
    bundleId: string | null;
    environment: AppStoreEnvironment;
    issuerId: string | null;
    keyId: string | null;
    privateKeyConfigured: boolean;
  };
  updatedAt: string | null;
  updatedBy: string | null;
}

@Injectable()
export class PaymentVerificationSettingsService {
  private readonly logger = new Logger(PaymentVerificationSettingsService.name);

  constructor(private readonly prisma: PrismaService) {}

  private findRow() {
    return this.prisma.paymentVerificationSetting.findUnique({ where: { singletonKey: SINGLETON_KEY } });
  }

  /**
   * Used by the purchase verification flow. Secrets are decrypted in memory only and never returned to clients.
   */
  async getVerificationPolicy(): Promise<PaymentVerificationPolicy> {
    const row = await this.findRow();
    const environment = this.parseEnvironment(row?.appStoreEnvironment) ?? DEFAULT_APP_STORE_ENVIRONMENT;
    return {
      restrictInvalidPayments: row?.restrictInvalidPayments ?? false,
      environment,
      appStore: this.toAppStoreCredentials(row, environment),
    };
  }

  async getPublicView(): Promise<PaymentVerificationPublicView> {
    const row = await this.findRow();
    return this.toPublicView(row, await this.lookupUpdaterEmail(row?.updatedByUserId ?? null));
  }

  async update(dto: UpdatePaymentVerificationSettingsDto, actorUserId: number | null): Promise<PaymentVerificationPublicView> {
    const current = await this.findRow();
    const data: Record<string, unknown> = {};
    const changedFields: string[] = [];

    if (dto.restrictInvalidPayments !== undefined) {
      data.restrictInvalidPayments = dto.restrictInvalidPayments;
      changedFields.push('restrictInvalidPayments');
    }

    if (dto.appStore) {
      const appStore = dto.appStore;
      if (appStore.bundleId !== undefined) {
        const value = appStore.bundleId.trim();
        if (value && !BUNDLE_ID_PATTERN.test(value)) {
          throw new BadRequestException('Bundle ID looks invalid. Use the reverse-DNS bundle identifier from App Store Connect.');
        }
        data.appStoreBundleId = value || null;
        changedFields.push('appStore.bundleId');
      }
      if (appStore.environment !== undefined) {
        data.appStoreEnvironment = this.assertEnvironment(appStore.environment);
        changedFields.push('appStore.environment');
      }
      if (appStore.issuerId !== undefined) {
        const value = appStore.issuerId.trim();
        if (value && !UUID_PATTERN.test(value)) {
          throw new BadRequestException('Issuer ID must be the UUID shown in App Store Connect > Users and Access > Integrations.');
        }
        data.appStoreIssuerId = value || null;
        changedFields.push('appStore.issuerId');
      }
      if (appStore.keyId !== undefined) {
        const value = appStore.keyId.trim();
        if (value && !KEY_ID_PATTERN.test(value)) {
          throw new BadRequestException('Key ID looks invalid. Copy it from App Store Connect > Keys.');
        }
        data.appStoreKeyId = value || null;
        changedFields.push('appStore.keyId');
      }
      if (appStore.privateKeyPem !== undefined) {
        const pem = appStore.privateKeyPem.trim();
        if (!pem) {
          data.appStorePrivateKeyEncrypted = null;
        } else {
          this.assertAppStorePrivateKey(pem);
          data.appStorePrivateKeyEncrypted = encryptSecret(pem);
        }
        changedFields.push('appStore.privateKey');
      }
    }

    // Never allow "restrict" to be switched on while the App Store credentials are incomplete.
    // Otherwise every iOS purchase would fail until someone fixes the settings.
    const merged = { ...(current ?? {}), ...data } as Record<string, unknown>;
    if (merged.restrictInvalidPayments === true && !this.hasCompleteAppStoreCredentials(merged)) {
      throw new BadRequestException(
        'Add the App Store Issuer ID, Key ID and .p8 private key before turning on "Restrict invalid payments".',
      );
    }

    const saved = await this.prisma.paymentVerificationSetting.upsert({
      where: { singletonKey: SINGLETON_KEY },
      create: { singletonKey: SINGLETON_KEY, ...data, updatedByUserId: actorUserId },
      update: { ...data, updatedByUserId: actorUserId },
    });

    if (changedFields.length) {
      await this.writeAuditLog(actorUserId, changedFields, saved.restrictInvalidPayments);
    }

    return this.toPublicView(saved, await this.lookupUpdaterEmail(actorUserId));
  }

  private parseEnvironment(value: string | null | undefined): AppStoreEnvironment | null {
    return value === 'SANDBOX' || value === 'PRODUCTION' ? value : null;
  }

  private assertEnvironment(value: string): AppStoreEnvironment {
    const env = this.parseEnvironment(value);
    if (!env) throw new BadRequestException('App Store environment must be SANDBOX or PRODUCTION.');
    return env;
  }

  private hasCompleteAppStoreCredentials(row: Record<string, unknown>): boolean {
    return Boolean(row.appStoreIssuerId && row.appStoreKeyId && row.appStorePrivateKeyEncrypted);
  }

  private toAppStoreCredentials(
    row: { appStoreBundleId: string | null; appStoreIssuerId: string | null; appStoreKeyId: string | null; appStorePrivateKeyEncrypted: string | null } | null,
    environment: AppStoreEnvironment,
  ): AppStoreApiCredentials | null {
    if (!row || !row.appStoreIssuerId || !row.appStoreKeyId || !row.appStorePrivateKeyEncrypted) return null;
    try {
      return {
        issuerId: row.appStoreIssuerId,
        keyId: row.appStoreKeyId,
        bundleId: row.appStoreBundleId || process.env.APPLE_IAP_BUNDLE_ID || DEFAULT_BUNDLE_ID,
        privateKeyPem: decryptSecret(row.appStorePrivateKeyEncrypted),
      };
    } catch (err: any) {
      // Usually means the encryption key changed. Treat as not configured so strict mode fails closed with a clear message.
      this.logger.error(`[PAYMENT_VERIFICATION] Stored App Store key could not be decrypted (${environment}): ${err?.message}`);
      return null;
    }
  }

  private toPublicView(
    row: {
      restrictInvalidPayments: boolean;
      appStoreBundleId: string | null;
      appStoreEnvironment: string;
      appStoreIssuerId: string | null;
      appStoreKeyId: string | null;
      appStorePrivateKeyEncrypted: string | null;
      updatedAt: Date;
    } | null,
    updatedBy: string | null,
  ): PaymentVerificationPublicView {
    return {
      restrictInvalidPayments: row?.restrictInvalidPayments ?? false,
      appStore: {
        bundleId: row?.appStoreBundleId ?? null,
        environment: this.parseEnvironment(row?.appStoreEnvironment) ?? DEFAULT_APP_STORE_ENVIRONMENT,
        issuerId: row?.appStoreIssuerId ?? null,
        keyId: row?.appStoreKeyId ?? null,
        privateKeyConfigured: Boolean(row?.appStorePrivateKeyEncrypted),
      },
      updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
      updatedBy,
    };
  }

  private async lookupUpdaterEmail(userId: number | null): Promise<string | null> {
    if (!userId) return null;
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    return user?.email ?? null;
  }

  /** Accepts only an EC P-256 PKCS#8 key, which is what App Store Connect issues as .p8. */
  private assertAppStorePrivateKey(pem: string): void {
    if (!pem.includes('-----BEGIN PRIVATE KEY-----')) {
      throw new BadRequestException('Private key must be the .p8 file from App Store Connect (PKCS#8 "BEGIN PRIVATE KEY").');
    }
    let key: crypto.KeyObject;
    try {
      key = crypto.createPrivateKey(pem);
    } catch {
      throw new BadRequestException('Private key could not be parsed. Upload the .p8 file exactly as downloaded.');
    }
    const curve = (key.asymmetricKeyDetails as { namedCurve?: string } | undefined)?.namedCurve;
    if (key.asymmetricKeyType !== 'ec' || curve !== 'prime256v1') {
      throw new BadRequestException('App Store private key must be an EC P-256 key (.p8).');
    }
  }

  private async writeAuditLog(actorUserId: number | null, changedFields: string[], restrictInvalidPayments: boolean) {
    try {
      await this.prisma.auditLog.create({
        data: {
          action: 'UPDATE',
          module: 'Settings',
          userId: actorUserId,
          description: 'Updated payment verification settings',
          entityType: 'PaymentVerificationSetting',
          entityId: SINGLETON_KEY,
          endpoint: '/admin/settings/payment-verification',
          method: 'PUT',
          // Field names only. Secret values are never written to the audit log.
          details: { changedFields, restrictInvalidPayments },
        },
      });
    } catch (err: any) {
      this.logger.warn(`[PAYMENT_VERIFICATION_AUDIT_WARN] ${err?.message}`);
    }
  }
}
