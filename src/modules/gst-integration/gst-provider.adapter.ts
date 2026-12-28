import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import axios from 'axios';
import {
  GstEnvironment,
  GstProviderCode,
  GstinRegistrationStatus,
  GstinVerificationResult,
  TRUSTED_GSP_PROVIDERS,
} from './gst-integration.types';

export interface GspRuntimeConfig {
  providerCode: GstProviderCode;
  environment: GstEnvironment;
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  username?: string;
  password?: string;
  businessGstin: string;
}

@Injectable()
export class GstProviderAdapter {
  private readonly timeoutMs = 12000;

  validateTrustedBaseUrl(rawUrl: string, providerCode: GstProviderCode): string {
    const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) {
      const meta = TRUSTED_GSP_PROVIDERS[providerCode] || TRUSTED_GSP_PROVIDERS.CLEARTAX_GSP;
      return meta.sandboxBaseUrl;
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('Invalid API Base URL format.');
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('GSP API Base URL must use HTTPS.');
    }
    return trimmed;
  }

  private mapRegistrationStatus(rawStatus: unknown): GstinRegistrationStatus {
    const s = String(rawStatus || '').trim().toUpperCase();
    if (s === 'ACTIVE' || s === 'ACT' || s === 'A') return 'ACTIVE';
    if (s === 'CANCELLED' || s === 'CNL' || s === 'C') return 'CANCELLED';
    if (s === 'SUSPENDED' || s === 'SUS') return 'SUSPENDED';
    if (s === 'INACTIVE' || s === 'INACT') return 'INACTIVE';
    return 'UNVERIFIED';
  }

  private buildHeaders(cfg: GspRuntimeConfig): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-gstin': cfg.businessGstin,
    };
    if (cfg.clientId) headers['x-client-id'] = cfg.clientId;
    if (cfg.clientSecret) headers['x-client-secret'] = cfg.clientSecret;
    if (cfg.username) headers['x-api-username'] = cfg.username;
    if (cfg.password) headers['x-api-password'] = cfg.password;
    return headers;
  }

  async testConnection(cfg: GspRuntimeConfig): Promise<{
    reachable: boolean;
    statusCode: number;
    providerRef: string | null;
    message: string;
  }> {
    const baseUrl = this.validateTrustedBaseUrl(cfg.baseUrl, cfg.providerCode);
    if (!cfg.clientId || !cfg.clientSecret) {
      throw new Error('Client ID and Client Secret are required to test GSP connection.');
    }
    try {
      const endpoint =
        cfg.providerCode === 'MASTERS_INDIA_GSP'
          ? `${baseUrl}/oauth/access_token`
          : cfg.providerCode === 'CLEARTAX_GSP'
            ? `${baseUrl}/eInvoice/v2/eInvoice/get/gstin/${cfg.businessGstin}`
            : `${baseUrl}/v1/gstin/${cfg.businessGstin}`;

      const res = await axios.get(endpoint, {
        headers: this.buildHeaders(cfg),
        timeout: this.timeoutMs,
        validateStatus: (s) => s >= 200 && s < 500,
      });

      if (res.status === 401 || res.status === 403) {
        return {
          reachable: false,
          statusCode: res.status,
          providerRef: res.headers?.['x-request-id'] || null,
          message: `GSP rejected credentials (HTTP ${res.status}). Verify Client ID, Client Secret, and environment.`,
        };
      }

      return {
        reachable: true,
        statusCode: res.status,
        providerRef: res.headers?.['x-request-id'] || null,
        message: `Connected to ${TRUSTED_GSP_PROVIDERS[cfg.providerCode]?.name || cfg.providerCode} (${cfg.environment}).`,
      };
    } catch (err: any) {
      throw new ServiceUnavailableException(
        `Unable to reach GSP provider at ${baseUrl}: ${err?.code || err?.message || 'Connection failed'}`,
      );
    }
  }

  async verifyGstin(
    cfg: GspRuntimeConfig,
    parsed: { normalized: string; stateCode: string; stateName: string | null },
  ): Promise<GstinVerificationResult> {
    const baseUrl = this.validateTrustedBaseUrl(cfg.baseUrl, cfg.providerCode);
    if (!cfg.clientId || !cfg.clientSecret) {
      throw new ServiceUnavailableException(
        'GSTN integration credentials are incomplete. Configure Client ID and Client Secret in Settings → Integrations → GSTN.',
      );
    }

    const endpoint =
      cfg.providerCode === 'CLEARTAX_GSP'
        ? `${baseUrl}/eInvoice/v2/eInvoice/get/gstin/${parsed.normalized}`
        : cfg.providerCode === 'MASTERS_INDIA_GSP'
          ? `${baseUrl}/commonapis/searchgstin?gstin=${parsed.normalized}`
          : `${baseUrl}/v1/gstin/${parsed.normalized}`;

    let lastErr: any = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await axios.get(endpoint, {
          headers: this.buildHeaders(cfg),
          timeout: this.timeoutMs,
          validateStatus: (s) => s >= 200 && s < 500,
        });

        if (res.status === 401 || res.status === 403) {
          throw new ServiceUnavailableException(
            `GSP authentication failed (HTTP ${res.status}). Check GSTN API credentials.`,
          );
        }

        if (res.status === 404) {
          return {
            gstin: parsed.normalized,
            formatValid: true,
            checksumValid: true,
            officialVerified: false,
            status: 'INVALID',
            legalName: null,
            tradeName: null,
            taxpayerType: null,
            address: null,
            stateCode: parsed.stateCode,
            stateName: parsed.stateName,
            providerCode: cfg.providerCode,
            providerReference: res.headers?.['x-request-id'] || null,
            verifiedAt: null,
            message: 'GSTIN not found in GSTN registry.',
          };
        }

        const payload = res.data?.data || res.data || {};
        const regStatus = this.mapRegistrationStatus(
          payload.sts || payload.status || payload.registrationStatus,
        );
        const legalName = payload.lgnm || payload.legalName || payload.LegalName || null;
        const tradeName = payload.tradeNam || payload.tradeName || payload.TradeName || legalName;
        const taxpayerType = payload.dty || payload.taxpayerType || payload.TxpType || null;
        const addrObj = payload.pradr?.addr || payload.address || null;
        const formattedAddress =
          typeof addrObj === 'string'
            ? addrObj
            : addrObj && typeof addrObj === 'object'
              ? [addrObj.bno, addrObj.bnm, addrObj.st, addrObj.loc, addrObj.dst, addrObj.stcd, addrObj.pncd]
                  .filter(Boolean)
                  .join(', ')
              : null;

        const isActive = regStatus === 'ACTIVE';
        return {
          gstin: parsed.normalized,
          formatValid: true,
          checksumValid: true,
          officialVerified: isActive,
          status: regStatus,
          legalName,
          tradeName,
          taxpayerType,
          address: formattedAddress,
          stateCode: parsed.stateCode,
          stateName: parsed.stateName,
          providerCode: cfg.providerCode,
          providerReference:
            payload.referenceId || res.headers?.['x-request-id'] || null,
          verifiedAt: isActive ? new Date().toISOString() : null,
          message: isActive
            ? 'GSTIN verified as ACTIVE with authorized GSP.'
            : `GSTIN registration status is ${regStatus}.`,
        };
      } catch (err: any) {
        lastErr = err;
        if (err instanceof ServiceUnavailableException) throw err;
      }
    }

    throw new ServiceUnavailableException(
      `GSTN/GSP verification service is temporarily unavailable: ${lastErr?.code || lastErr?.message || 'Request failed'}`,
    );
  }
}
