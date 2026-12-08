import { WHATSAPP_EVENT_KEYS } from '../../common/constants/whatsapp-events';
import { classifyMetaFailure } from '../lead/lead-stage-provider-outcome';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import * as crypto from 'crypto';
import axios from 'axios';
import { PrismaService } from '../../prisma/prisma.service';
import { IntegrationSettingsService } from '../integration-settings/integration-settings.service';
import { MetaTemplateMediaService } from '../meta-template/meta-template-media.service';
import { decryptSecret } from '../../common/utils/crypto.util';
import { WhatsappInboxService } from './whatsapp-inbox.service';

export * from './whatsapp.util';
import {
  WhatsAppSendResult,
  WHATSAPP_ERROR_CODES,
  maskAccessToken,
  resolveCleanAccessToken,
  classifyWhatsAppError,
  friendlyWhatsAppErrorMessage,
  isLocalPlaceholderTemplate,
  isSendableMetaTemplate,
  buildStageTemplateComponents,
  formatMetaWebhookFailureReason,
  formatMetaGraphErrorDetails,
} from './whatsapp.util';

@Injectable()
export class WhatsappService {
  private readonly logger = new Logger(WhatsappService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly integrationSettingsService: IntegrationSettingsService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() private readonly mediaService?: MetaTemplateMediaService,
  ) {}

  private getNotificationService(): any {
    try {
      if (!this.moduleRef) return null;
      return this.moduleRef.get('NotificationService', { strict: false });
    } catch {
      return null;
    }
  }

  private getInboxService(): WhatsappInboxService | null {
    try {
      if (!this.moduleRef) return null;
      return this.moduleRef.get(WhatsappInboxService, { strict: false });
    } catch {
      return null;
    }
  }

  /**
   * Normalizes a phone number for WhatsApp Business API (E.164 digits without leading '+').
   * Examples:
   * - "+919876543210" -> "919876543210"
   * - "9876543210" (Indian 10-digit) -> "919876543210"
   * - "09876543210" -> "919876543210"
   * - "919876543210" -> "919876543210"
   * - "+1 (415) 555-2671" -> "14155552671"
   * Returns null if input is empty or invalid.
   */
  normalizePhoneNumber(phone?: string | null): string | null {
    if (!phone || typeof phone !== 'string') return null;

    // Strip whitespace, plus, dashes, parentheses, dots
    const cleaned = phone.replace(/\D/g, '');
    if (!cleaned) return null;

    // Handle leading 0 (e.g. 09876543210 -> 9876543210)
    let digits = cleaned;
    if (digits.startsWith('0') && digits.length === 11) {
      digits = digits.substring(1);
    }

    // Standard 10-digit Indian mobile number (starts with 6, 7, 8, or 9)
    if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) {
      return `91${digits}`;
    }

    // 12-digit Indian mobile number starting with 91
    if (digits.length === 12 && digits.startsWith('91') && /^91[6-9]\d{9}$/.test(digits)) {
      return digits;
    }

    // General international numbers: between 10 and 15 digits (ITU-T E.164)
    if (digits.length >= 10 && digits.length <= 15) {
      return digits;
    }

    return null;
  }

  /**
   * Masks a phone number for safe diagnostics/logging without exposing sensitive PII.
   */
  maskPhone(phone?: string | null): string {
    if (!phone) return 'none';
    const clean = phone.replace(/\D/g, '');
    if (clean.length <= 4) return '****';
    return `****${clean.slice(-4)}`;
  }

  /**
   * Dispatches a WhatsApp template message using existing Meta Business Cloud API configuration.
   * If template fails with code 132001 (Template not found) and fallbackText is provided,
   * gracefully falls back to sending a text message.
   */
  /**
   * Dispatches a WhatsApp template message using existing Meta Business Cloud API configuration.
   * If template fails with code 132001 (Template not found) and fallbackText is provided,
   * gracefully falls back to sending a text message.
   */
  async sendTemplate(
    to: string,
    templateName: string,
    parameters: Array<{ type: 'text'; text: string }> = [],
    languageCode?: string,
    fallbackText?: string,
    stageName?: string,
    customerId?: number,
    userId?: number,
    templateMetadata?: {
      templateId?: number | string;
      providerTemplateId?: string;
      templateStatus?: string;
      wabaId?: string;
      isApproved?: boolean;
      components?: Record<string, any>[];
    },
  ): Promise<WhatsAppSendResult> {
    const normalizedTo = this.normalizePhoneNumber(to);
    if (!normalizedTo) {
      this.logger.warn(`[WHATSAPP] No customer phone number found: invalid or empty (${this.maskPhone(to)})`);
      return {
        success: false,
        provider: 'WHATSAPP',
        error: 'INVALID_PHONE',
        errorCode: WHATSAPP_ERROR_CODES.NO_PHONE,
        reason: WHATSAPP_ERROR_CODES.NO_PHONE,
        message: friendlyWhatsAppErrorMessage(WHATSAPP_ERROR_CODES.NO_PHONE),
        details: friendlyWhatsAppErrorMessage(WHATSAPP_ERROR_CODES.NO_PHONE),
      };
    }

    // 1. Retrieve existing WhatsApp credentials from Integration Settings (fresh, bypass cache)
    const config = await this.integrationSettingsService.getIntegrationConfig('WHATSAPP', { forceFresh: true });
    if (!config?.isEnabled) {
      this.logger.log(`[WHATSAPP] WhatsApp integration is disabled in Admin Panel. Skipping message for ${this.maskPhone(normalizedTo)}.`);
      return {
        success: false,
        skipped: true,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.INTEGRATION_DISABLED,
        reason: WHATSAPP_ERROR_CODES.INTEGRATION_DISABLED,
        message: friendlyWhatsAppErrorMessage(WHATSAPP_ERROR_CODES.INTEGRATION_DISABLED),
        details: friendlyWhatsAppErrorMessage(WHATSAPP_ERROR_CODES.INTEGRATION_DISABLED),
      };
    }

    const creds = config.credentials || {};
    const rawApiKey = creds.apiKey || creds.accessToken || creds.access_token || '';
    const { token: apiKey, error: tokenErr } = resolveCleanAccessToken(rawApiKey);
    const phoneNumberId = (creds.phoneNumberId || creds.phone_number_id || '').trim();
    const configuredWabaId = (creds.businessAccountId || creds.wabaId || creds.business_account_id || '').trim();
    const apiVersion = (creds.apiVersion || 'v25.0').trim();

    this.logger.log(
      `[WHATSAPP_CONFIG] configured=${Boolean(apiKey && phoneNumberId)} tenantId=${customerId || 'SYSTEM_ADMIN'} phoneNumberId=${phoneNumberId ? phoneNumberId.substring(0, 4) + '****' : 'MISSING'} tokenConfigured=${Boolean(apiKey)} tokenLength=${apiKey ? apiKey.length : 0}`
    );

    // Detect silent decryption failure
    if (tokenErr === 'TOKEN_DECRYPT_FAILED') {
      this.logger.error(
        `[WHATSAPP DEBUG]\n` +
        `tenant/company ID: ${customerId || 'N/A'}\n` +
        `employee/user ID: ${userId || 'N/A'}\n` +
        `integration ID: WHATSAPP\n` +
        `Phone Number ID: ${phoneNumberId}\n` +
        `token decryption failed: encrypted token could not be decrypted (ENCRYPTION_KEY / JWT_SECRET mismatch)\n` +
        `token: MISSING`,
      );
      return {
        success: false,
        skipped: false,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.CONFIGURATION_ERROR,
        providerStatus: 500,
        reason: WHATSAPP_ERROR_CODES.CONFIGURATION_ERROR,
        message: 'WhatsApp configuration error: token decryption failed. Please re-save the WhatsApp token in Admin → Settings → Integrations → WhatsApp.',
        providerMessage: 'Token decryption failed',
        details: 'Token decryption failed',
      };
    }

    if (!apiKey || !phoneNumberId) {
      const missingField = !apiKey && !phoneNumberId
        ? 'Access Token and Phone Number ID are missing'
        : !apiKey
        ? 'Access Token is missing'
        : 'Phone Number ID is missing';
      const configMsg = `WhatsApp configuration error: ${missingField} in Admin Settings. Please configure WhatsApp in Settings → Integrations → WhatsApp.`;
      this.logger.warn(`[WHATSAPP] ${configMsg}`);
      return {
        success: false,
        skipped: true,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.CONFIGURATION_ERROR,
        providerStatus: 400,
        reason: WHATSAPP_ERROR_CODES.CONFIGURATION_ERROR,
        message: configMsg,
        providerMessage: configMsg,
        details: configMsg,
      };
    }

    // Resolve template from Database if templateName or templateId is provided
    let resolvedTemplateId: number | string | undefined = templateMetadata?.templateId;
    let resolvedTemplateName = templateName;
    let resolvedLanguageCode = languageCode;
    let resolvedTemplateStatus = templateMetadata?.templateStatus;
    let resolvedProviderTemplateId = templateMetadata?.providerTemplateId;
    let templateWabaId = templateMetadata?.wabaId;

    let dbTemplate: any = null;
    if (this.prisma && (this.prisma as any).metaTemplate) {
      try {
        const isNumericId = /^\d+$/.test(String(templateName).trim());
        if (isNumericId) {
          dbTemplate = await (this.prisma as any).metaTemplate.findFirst({
            where: { id: Number(templateName), deletedAt: null },
          });
        }
        if (!dbTemplate && resolvedTemplateId) {
          dbTemplate = await (this.prisma as any).metaTemplate.findFirst({
            where: { id: Number(resolvedTemplateId), deletedAt: null },
          });
        }
        if (!dbTemplate && templateName) {
          const normName = templateName.trim().toLowerCase().replace(/[\s-]+/g, '_');
          // Build the name-match OR clause
          const nameOrClause = [
            { templateName: templateName },
            { templateName: normName },
            { name: templateName },
          ];
          // Build tenant scope clause — use AND to combine with nameOrClause
          // (spreading a second OR key would silently overwrite the first OR in Prisma)
          const whereClause: any = {
            deletedAt: null,
            OR: nameOrClause,
          };
          if (customerId) {
            whereClause.AND = [
              { OR: [{ customerId: null }, { customerId: Number(customerId) }] },
            ];
          }
          dbTemplate = await (this.prisma as any).metaTemplate.findFirst({
            where: whereClause,
            orderBy: [{ customerId: 'desc' }, { updatedAt: 'desc' }],
          });
        }

        if (dbTemplate && isLocalPlaceholderTemplate(dbTemplate)) {
          const errorMsg = `WhatsApp template "${dbTemplate.templateName}" is not an approved Meta template for this WhatsApp Business Account. Sync templates from Meta and map an approved template to this stage.`;
          this.logger.warn(`[WHATSAPP_PRE_SEND_VALIDATION] ${errorMsg}`);
          return {
            success: false,
            skipped: true,
            provider: 'WHATSAPP',
            errorCode: WHATSAPP_ERROR_CODES.TEMPLATE_ERROR,
            reason: 'TEMPLATE_NOT_ON_META',
            message: errorMsg,
            providerMessage: errorMsg,
            details: errorMsg,
          };
        }

        if (dbTemplate) {
          resolvedTemplateId = dbTemplate.id;
          resolvedTemplateName = dbTemplate.templateName;
          resolvedTemplateStatus = dbTemplate.status;
          resolvedProviderTemplateId = dbTemplate.metaTemplateId || resolvedProviderTemplateId;
          // Use DB template's approved language if not explicitly provided or if defaulted
          if (!resolvedLanguageCode) {
            resolvedLanguageCode = dbTemplate.language;
          }
        }
      } catch (err: any) {
        this.logger.debug(`Could not query metaTemplate for pre-send resolution: ${err?.message}`);
      }
    }

    if (!resolvedLanguageCode) {
      resolvedLanguageCode = 'en_US';
    }

    // =========================================================================
    // SECTION 16: PRE-SEND VALIDATION
    // Validate template exists, is approved, has valid name, language, WABA & phone ID
    // =========================================================================

    // 1. Template name exists & is valid Meta format (Section 3)
    if (!resolvedTemplateName || typeof resolvedTemplateName !== 'string' || resolvedTemplateName.trim() === '') {
      const errorMsg = 'WhatsApp template name is missing or empty.';
      this.logger.warn(`[WHATSAPP_PRE_SEND_VALIDATION] ${errorMsg}`);
      return {
        success: false,
        skipped: true,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.TEMPLATE_ERROR,
        reason: 'INVALID_TEMPLATE_NAME',
        message: errorMsg,
        providerMessage: errorMsg,
        details: errorMsg,
      };
    }

    if (/\s/.test(resolvedTemplateName) || !/^[a-zA-Z0-9_]+$/.test(resolvedTemplateName)) {
      const errorMsg = `WhatsApp template name "${resolvedTemplateName}" is invalid. Meta template names must contain only alphanumeric characters and underscores (no spaces).`;
      this.logger.warn(`[WHATSAPP_PRE_SEND_VALIDATION] ${errorMsg}`);
      return {
        success: false,
        skipped: true,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.TEMPLATE_ERROR,
        reason: 'INVALID_TEMPLATE_NAME_FORMAT',
        message: errorMsg,
        providerMessage: errorMsg,
        details: errorMsg,
      };
    }

    // Check if custom template does not exist locally (TEST 3)
    const knownSystemTemplates = [
      'customer_welcome',
      'payment_success',
      'calendar_scheduled',
      'hello_world',
    ];
    const isSystemTemplate = knownSystemTemplates.includes(resolvedTemplateName);
    const inMemoryStageTpl = this.getStageTemplate(resolvedTemplateName);

    if (this.prisma && (this.prisma as any).metaTemplate && !dbTemplate && !isSystemTemplate && !inMemoryStageTpl) {
      const errorMsg = `WhatsApp template "${resolvedTemplateName}" does not exist in local template configuration.`;
      this.logger.warn(`[WHATSAPP_PRE_SEND_VALIDATION] ${errorMsg}`);
      return {
        success: false,
        skipped: true,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.TEMPLATE_ERROR,
        reason: 'TEMPLATE_NOT_FOUND',
        message: errorMsg,
        providerMessage: errorMsg,
        details: errorMsg,
      };
    }

    // 2. Language code validation & mismatch detection (TEST 2, Section 4 & 5)
    if (!resolvedLanguageCode || typeof resolvedLanguageCode !== 'string' || resolvedLanguageCode.trim() === '') {
      const errorMsg = `Language code is missing for WhatsApp template "${resolvedTemplateName}".`;
      this.logger.warn(`[WHATSAPP_PRE_SEND_VALIDATION] ${errorMsg}`);
      return {
        success: false,
        skipped: true,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.TEMPLATE_ERROR,
        reason: 'MISSING_LANGUAGE_CODE',
        message: errorMsg,
        providerMessage: errorMsg,
        details: errorMsg,
      };
    }

    if (dbTemplate && languageCode && dbTemplate.language && dbTemplate.language !== languageCode) {
      const errorMsg = `WhatsApp template '${resolvedTemplateName}' is not approved for language '${languageCode}' on the configured WhatsApp Business Account.`;
      this.logger.warn(`[WHATSAPP_PRE_SEND_VALIDATION] Language mismatch: DB has "${dbTemplate.language}", requested "${languageCode}"`);
      return {
        success: false,
        skipped: true,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.TEMPLATE_ERROR,
        reason: 'TEMPLATE_LANGUAGE_MISMATCH',
        message: errorMsg,
        providerMessage: errorMsg,
        details: errorMsg,
      };
    }

    // 3. Template status is approved (TEST 4, Section 6)
    if (resolvedTemplateStatus && resolvedTemplateStatus !== 'APPROVED') {
      const errorMsg = `WhatsApp template "${resolvedTemplateName}" has status "${resolvedTemplateStatus}". Only APPROVED templates can be sent.`;
      this.logger.warn(`[WHATSAPP_PRE_SEND_VALIDATION] ${errorMsg}`);
      return {
        success: false,
        skipped: true,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.TEMPLATE_ERROR,
        reason: `TEMPLATE_${resolvedTemplateStatus}`,
        message: errorMsg,
        providerMessage: errorMsg,
        details: errorMsg,
      };
    }

    // 4. Template belongs to correct WABA (TEST 5, Section 7)
    if (templateWabaId && configuredWabaId && templateWabaId !== configuredWabaId) {
      const errorMsg = `WhatsApp template "${resolvedTemplateName}" belongs to WABA "${templateWabaId}" which does not match configured WABA "${configuredWabaId}".`;
      this.logger.warn(`[WHATSAPP_PRE_SEND_VALIDATION] ${errorMsg}`);
      return {
        success: false,
        skipped: true,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.TEMPLATE_ERROR,
        reason: 'WABA_MISMATCH',
        message: errorMsg,
        providerMessage: errorMsg,
        details: errorMsg,
      };
    }

    // 5. Phone Number ID valid numeric (Section 8)
    if (!phoneNumberId || !/^\d+$/.test(phoneNumberId)) {
      const errorMsg = `WhatsApp Phone Number ID "${phoneNumberId}" is invalid. Must be numeric digits.`;
      this.logger.warn(`[WHATSAPP_PRE_SEND_VALIDATION] ${errorMsg}`);
      return {
        success: false,
        skipped: true,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.CONFIGURATION_ERROR,
        reason: 'INVALID_PHONE_NUMBER_ID',
        message: errorMsg,
        providerMessage: errorMsg,
        details: errorMsg,
      };
    }

    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    };

    // Step 1: Pre-flight check on Phone Number Resource (TEST A: Connection & Auth Test)
    const resourceUrl = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}`;
    try {
      const resourceRes = await axios.get(resourceUrl, {
        headers,
        params: { fields: 'id,verified_name,display_phone_number,quality_rating,code_verification_status' },
        timeout: 8000,
      });
      const verifiedName = resourceRes?.data?.verified_name || 'Verified Account';
      if (!configuredWabaId) {
        this.logger.warn('[WHATSAPP DEBUG] WhatsApp Business Account ID is not configured. The phone number check does not return a WABA ID.');
      }
      this.logger.log(
        `[WHATSAPP DEBUG] Pre-flight phone number check SUCCEEDED for Phone Number ID: ${phoneNumberId} (verified name: ${verifiedName}). Token: ${maskAccessToken(apiKey)}`
      );
    } catch (resourceErr: any) {
      const httpStatus = resourceErr?.response?.status as number | undefined;
      const fbError = resourceErr?.response?.data?.error;
      const metaCode = fbError?.code || resourceErr?.code;
      const metaMessage = fbError?.message || resourceErr?.message || 'Meta API error';
      const metaType = fbError?.type;
      const metaSubcode = fbError?.error_subcode;
      const fbtraceId = fbError?.fbtrace_id;

      this.logger.error(
        `[WHATSAPP DEBUG]\n` +
        `Stage: PRE_FLIGHT_CONNECTION_TEST\n` +
        `tenant/company ID: ${customerId || 'N/A'}\n` +
        `employee/user ID: ${userId || 'N/A'}\n` +
        `integration ID: WHATSAPP\n` +
        `Phone Number ID: ${phoneNumberId}\n` +
        `Graph API URL: ${resourceUrl}\n` +
        `HTTP method: GET\n` +
        `HTTP status: ${httpStatus || 'N/A'}\n` +
        `Meta error code: ${metaCode || 'N/A'}\n` +
        `Meta error type: ${metaType || 'N/A'}\n` +
        `Meta error message: ${metaMessage}\n` +
        `Meta error subcode: ${metaSubcode || 'N/A'}\n` +
        `Meta error fbtrace_id if available: ${fbtraceId || 'N/A'}\n` +
        `token: ${maskAccessToken(apiKey)}`
      );

      this.logger.error(
        `[WHATSAPP_META] httpStatus=${httpStatus || 'N/A'} metaErrorCode=${metaCode || 'N/A'} metaErrorMessage="${metaMessage}"`
      );

      const typedErrorCode = classifyWhatsAppError(httpStatus, metaCode, metaType, metaMessage);
      const friendlyMsg = friendlyWhatsAppErrorMessage(typedErrorCode, metaMessage);
      return {
        success: false,
        provider: 'WHATSAPP',
        errorCode: typedErrorCode,
        providerStatus: httpStatus || 500,
        message: friendlyMsg,
        providerMessage: metaMessage,
        details: metaMessage ? `${friendlyMsg}: ${metaMessage}` : friendlyMsg,
        reason: typedErrorCode,
        error: metaCode ? String(metaCode) : typedErrorCode,
        metaErrorCode: typeof metaCode === 'number' ? metaCode : Number(metaCode) || undefined,
        metaErrorType: metaType,
        metaErrorMessage: metaMessage,
        fbtraceId: fbtraceId,
      };
    }

    // Step 2: Build & Dispatch Meta Cloud API template payload (TEST B: Send Message)
    const url = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`;
    const templatePayload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: normalizedTo,
      type: 'template',
      template: {
        name: resolvedTemplateName,
        language: { code: resolvedLanguageCode },
        components: Array.isArray(templateMetadata?.components)
          ? templateMetadata.components
          : (parameters.length > 0
              ? [
                  {
                    type: 'body',
                    parameters,
                  },
                ]
              : undefined),
      },
    };

    // SECTION 2: SAFE TEMPLATE DEBUG LOGGING (NO SECRETS)
    this.logger.log(
      `[WHATSAPP_TEMPLATE_DEBUG]\n` +
      `templateName=${resolvedTemplateName}\n` +
      `languageCode=${resolvedLanguageCode}\n` +
      `phoneNumberId=${phoneNumberId}\n` +
      `wabaId=${configuredWabaId || templateWabaId || 'N/A'}\n` +
      `templateStatus=${resolvedTemplateStatus || 'APPROVED'}\n` +
      `templateId=${resolvedTemplateId || 'N/A'}\n` +
      `providerTemplateId=${resolvedProviderTemplateId || 'N/A'}\n` +
      `recipient=${this.maskPhone(normalizedTo)}\n` +
      `GraphAPI URL=${url}`
    );

    try {
      const response = await axios.post(url, templatePayload, { headers, timeout: 10000 });
      const messageId = response.data?.messages?.[0]?.id;
      this.logger.log(
        `[WHATSAPP DEBUG] Message sent successfully. HTTP status: ${response.status}. Message ID: ${messageId || 'N/A'}`
      );
      return { success: Boolean(messageId), provider: 'WHATSAPP', messageId, providerStatus: response.status,
        providerResponse: response.data,
        ...(!messageId ? { stageProviderOutcome: 'AMBIGUOUS' as const, reason: 'MISSING_MESSAGE_ID', message: 'Meta did not return a message ID; acceptance is unconfirmed.' } : {}),
      };
    } catch (err: any) {
      const httpStatus = err?.response?.status as number | undefined;
      const fbError = err?.response?.data?.error;
      const metaCode = fbError?.code || err?.code;
      const metaMessage = fbError?.message || err?.message || 'Meta API error';
      const metaType = fbError?.type;
      const metaSubcode = fbError?.error_subcode;
      const fbtraceId = fbError?.fbtrace_id;
      const metaDetails = fbError?.error_data?.details || fbError?.details || metaMessage;

      const is132001 =
        metaCode === 132001 ||
        String(metaCode) === '132001' ||
        metaSubcode === 132001 ||
        String(metaSubcode) === '132001' ||
        String(metaMessage).includes('132001') ||
        String(metaMessage).includes('Template name does not exist in the translation');

      // SECTION 17: CAPTURE AND SAFELY LOG META ERROR #132001
      if (is132001) {
        this.logger.error(
          `[WHATSAPP DEBUG]\n` +
          `Meta error code: 132001\n` +
          `Meta error type: ${metaType || 'N/A'}\n` +
          `Meta error message: ${metaMessage}\n` +
          `Meta error details: ${metaDetails}\n` +
          `fbtrace_id: ${fbtraceId || 'N/A'}`
        );

        const specificMsg = `Meta WhatsApp Error #132001: Template "${resolvedTemplateName}" does not exist in the translation for language "${resolvedLanguageCode}" on the configured WhatsApp Business Account. Please verify that the template name and language code match the approved Meta template.`;

        return {
          success: false,
          stageProviderOutcome: 'DEFINITE_REJECTION',
          skipped: false,
          provider: 'WHATSAPP',
          errorCode: WHATSAPP_ERROR_CODES.TEMPLATE_ERROR,
          providerStatus: httpStatus || 400,
          message: specificMsg,
          providerMessage: metaMessage,
          details: `(#132001) Template name does not exist in the translation: ${metaDetails}`,
          reason: 'TEMPLATE_TRANSLATION_NOT_FOUND',
          error: '132001',
          metaErrorCode: typeof metaCode === 'number' ? metaCode : Number(metaCode) || 132001,
          metaErrorType: metaType,
          metaErrorMessage: metaMessage,
          fbtraceId: fbtraceId,
        };
      }

      this.logger.error(
        `[WHATSAPP DEBUG]\n` +
        `Stage: SEND_MESSAGE_FAILED\n` +
        `tenant/company ID: ${customerId || 'N/A'}\n` +
        `employee/user ID: ${userId || 'N/A'}\n` +
        `Phone Number ID: ${phoneNumberId}\n` +
        `Graph API URL: ${url}\n` +
        `HTTP method: POST\n` +
        `HTTP status: ${httpStatus || 'N/A'}\n` +
        `Meta error code: ${metaCode || 'N/A'}\n` +
        `Meta error type: ${metaType || 'N/A'}\n` +
        `Meta error message: ${metaMessage}\n` +
        `Meta error subcode: ${metaSubcode || 'N/A'}\n` +
        `Meta error fbtrace_id if available: ${fbtraceId || 'N/A'}\n` +
        `token: ${maskAccessToken(apiKey)}`
      );

      this.logger.error(
        `[WHATSAPP_META] httpStatus=${httpStatus || 'N/A'} metaErrorCode=${metaCode || 'N/A'} metaErrorMessage="${metaMessage}"`
      );

      // If other non-132001 template error and fallback text provided, attempt plain text message
      if (
        (metaCode === 100 || String(metaMessage).toLowerCase().includes('template')) &&
        fallbackText
      ) {
        this.logger.log(`[WHATSAPP] Template "${resolvedTemplateName}" not active on Meta. Falling back to direct text message.`);
        return this.sendMessage(normalizedTo, fallbackText, stageName, customerId, userId);
      }

      // Because Pre-Flight TEST A already succeeded, this failure is NOT an authentication failure
      const isTemplateError = metaCode === 132001 || String(metaCode) === '132001' || String(metaMessage).toLowerCase().includes('template');
      const typedErrorCode = isTemplateError
        ? WHATSAPP_ERROR_CODES.TEMPLATE_ERROR
        : classifyWhatsAppError(httpStatus, metaCode, metaType, metaMessage);
      const friendlyMsg = friendlyWhatsAppErrorMessage(typedErrorCode, metaMessage);

      return {
        success: false,
        stageProviderOutcome: classifyMetaFailure(httpStatus),
        provider: 'WHATSAPP',
        errorCode: typedErrorCode,
        providerStatus: httpStatus || 400,
        message: friendlyMsg,
        providerMessage: metaMessage,
        details: metaMessage ? `${friendlyMsg}: ${metaMessage}` : friendlyMsg,
        reason: typedErrorCode,
        error: metaCode ? String(metaCode) : typedErrorCode,
        metaErrorCode: typeof metaCode === 'number' ? metaCode : Number(metaCode) || undefined,
        metaErrorType: metaType,
        metaErrorMessage: metaMessage,
        fbtraceId: fbtraceId,
      };
    }
  }

  /**
   * Dispatches a direct text message via Meta Business Cloud API.
   */
  async sendMessage(
    to: string,
    text: string,
    stageName?: string,
    customerId?: number,
    userId?: number,
  ): Promise<WhatsAppSendResult> {
    const normalizedTo = this.normalizePhoneNumber(to);
    if (!normalizedTo) {
      this.logger.warn(`[WHATSAPP] No customer phone number found: invalid or empty (${this.maskPhone(to)})`);
      return {
        success: false,
        provider: 'WHATSAPP',
        error: 'INVALID_PHONE',
        errorCode: WHATSAPP_ERROR_CODES.NO_PHONE,
        reason: WHATSAPP_ERROR_CODES.NO_PHONE,
        message: friendlyWhatsAppErrorMessage(WHATSAPP_ERROR_CODES.NO_PHONE),
        details: friendlyWhatsAppErrorMessage(WHATSAPP_ERROR_CODES.NO_PHONE),
      };
    }

    // 1. Retrieve existing WhatsApp credentials from Integration Settings (fresh, bypass cache)
    const config = await this.integrationSettingsService.getIntegrationConfig('WHATSAPP', { forceFresh: true });
    if (!config?.isEnabled) {
      this.logger.log('[WHATSAPP] WhatsApp integration is disabled in Admin Panel. Skipping message.');
      return {
        success: false,
        skipped: true,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.INTEGRATION_DISABLED,
        reason: WHATSAPP_ERROR_CODES.INTEGRATION_DISABLED,
        message: friendlyWhatsAppErrorMessage(WHATSAPP_ERROR_CODES.INTEGRATION_DISABLED),
        details: friendlyWhatsAppErrorMessage(WHATSAPP_ERROR_CODES.INTEGRATION_DISABLED),
      };
    }

    const creds = config.credentials || {};
    const rawApiKey = creds.apiKey || creds.accessToken || creds.access_token || '';
    const { token: apiKey, error: tokenErr } = resolveCleanAccessToken(rawApiKey);
    const phoneNumberId = (creds.phoneNumberId || creds.phone_number_id || '').trim();
    const apiVersion = (creds.apiVersion || 'v25.0').trim();

    this.logger.log(
      `[WHATSAPP_CONFIG] configured=${Boolean(apiKey && phoneNumberId)} tenantId=${customerId || 'SYSTEM_ADMIN'} phoneNumberId=${phoneNumberId ? phoneNumberId.substring(0, 4) + '****' : 'MISSING'} tokenConfigured=${Boolean(apiKey)} tokenLength=${apiKey ? apiKey.length : 0}`
    );

    // Detect silent decryption failure
    if (tokenErr === 'TOKEN_DECRYPT_FAILED') {
      this.logger.error(
        `[WHATSAPP DEBUG]\n` +
        `tenant/company ID: ${customerId || 'N/A'}\n` +
        `employee/user ID: ${userId || 'N/A'}\n` +
        `integration ID: WHATSAPP\n` +
        `Phone Number ID: ${phoneNumberId}\n` +
        `token decryption failed: encrypted token could not be decrypted (ENCRYPTION_KEY / JWT_SECRET mismatch)\n` +
        `token: MISSING`,
      );
      return {
        success: false,
        skipped: false,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.CONFIGURATION_ERROR,
        providerStatus: 500,
        reason: WHATSAPP_ERROR_CODES.CONFIGURATION_ERROR,
        message: 'WhatsApp configuration error: token decryption failed. Please re-save the WhatsApp token in Admin → Settings → Integrations → WhatsApp.',
        providerMessage: 'Token decryption failed',
        details: 'Token decryption failed',
      };
    }

    if (!apiKey || !phoneNumberId) {
      const missingField = !apiKey && !phoneNumberId
        ? 'Access Token and Phone Number ID are missing'
        : !apiKey
        ? 'Access Token is missing'
        : 'Phone Number ID is missing';
      const configMsg = `WhatsApp configuration error: ${missingField} in Admin Settings. Please configure WhatsApp in Settings → Integrations → WhatsApp.`;
      this.logger.warn(`[WHATSAPP] ${configMsg}`);
      return {
        success: false,
        skipped: true,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.CONFIGURATION_ERROR,
        providerStatus: 400,
        reason: WHATSAPP_ERROR_CODES.CONFIGURATION_ERROR,
        message: configMsg,
        providerMessage: configMsg,
        details: configMsg,
      };
    }

    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    };

    // Step 1: Pre-flight check on Phone Number Resource (TEST A: Connection & Auth Test)
    const resourceUrl = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}`;
    try {
      const resourceRes = await axios.get(resourceUrl, {
        headers,
        params: { fields: 'id,verified_name,display_phone_number,quality_rating,code_verification_status' },
        timeout: 8000,
      });
      const verifiedName = resourceRes?.data?.verified_name || 'Verified Account';
      this.logger.log(
        `[WHATSAPP DEBUG] Pre-flight phone number check SUCCEEDED for Phone Number ID: ${phoneNumberId} (verified name: ${verifiedName}). Token: ${maskAccessToken(apiKey)}`
      );
    } catch (resourceErr: any) {
      const httpStatus = resourceErr?.response?.status as number | undefined;
      const fbError = resourceErr?.response?.data?.error;
      const metaCode = fbError?.code || resourceErr?.code;
      const metaMessage = fbError?.message || resourceErr?.message || 'Meta API error';
      const metaType = fbError?.type;
      const metaSubcode = fbError?.error_subcode;
      const fbtraceId = fbError?.fbtrace_id;

      this.logger.error(
        `[WHATSAPP DEBUG]\n` +
        `Stage: PRE_FLIGHT_CONNECTION_TEST\n` +
        `tenant/company ID: ${customerId || 'N/A'}\n` +
        `employee/user ID: ${userId || 'N/A'}\n` +
        `integration ID: WHATSAPP\n` +
        `Phone Number ID: ${phoneNumberId}\n` +
        `Graph API URL: ${resourceUrl}\n` +
        `HTTP method: GET\n` +
        `HTTP status: ${httpStatus || 'N/A'}\n` +
        `Meta error code: ${metaCode || 'N/A'}\n` +
        `Meta error type: ${metaType || 'N/A'}\n` +
        `Meta error message: ${metaMessage}\n` +
        `Meta error subcode: ${metaSubcode || 'N/A'}\n` +
        `Meta error fbtrace_id if available: ${fbtraceId || 'N/A'}\n` +
        `token: ${maskAccessToken(apiKey)}`
      );

      this.logger.error(
        `[WHATSAPP_META] httpStatus=${httpStatus || 'N/A'} metaErrorCode=${metaCode || 'N/A'} metaErrorMessage="${metaMessage}"`
      );

      const typedErrorCode = classifyWhatsAppError(httpStatus, metaCode, metaType, metaMessage);
      const friendlyMsg = friendlyWhatsAppErrorMessage(typedErrorCode, metaMessage);
      return {
        success: false,
        provider: 'WHATSAPP',
        errorCode: typedErrorCode,
        providerStatus: httpStatus || 500,
        message: friendlyMsg,
        providerMessage: metaMessage,
        details: metaMessage ? `${friendlyMsg}: ${metaMessage}` : friendlyMsg,
        reason: typedErrorCode,
        error: metaCode ? String(metaCode) : typedErrorCode,
        metaErrorCode: typeof metaCode === 'number' ? metaCode : Number(metaCode) || undefined,
        metaErrorType: metaType,
        metaErrorMessage: metaMessage,
        fbtraceId: fbtraceId,
      };
    }

    // Step 2: Build & Dispatch Meta Cloud API text payload (TEST B: Send Message)
    const url = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`;
    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: normalizedTo,
      type: 'text',
      text: {
        preview_url: false,
        body: text,
      },
    };

    const safePayload = {
      messaging_product: 'whatsapp',
      to: this.maskPhone(normalizedTo),
      type: 'text',
      text: {
        body: text.length > 50 ? `${text.substring(0, 50)}...` : text,
      },
    };

    this.logger.log(
      `[WHATSAPP DEBUG]\n` +
      `Stage: SEND_MESSAGE\n` +
      `tenant/company ID: ${customerId || 'N/A'}\n` +
      `employee/user ID: ${userId || 'N/A'}\n` +
      `Phone Number ID: ${phoneNumberId}\n` +
      `Graph API URL: ${url}\n` +
      `HTTP method: POST\n` +
      `Request Body: ${JSON.stringify(safePayload)}\n` +
      `token: ${maskAccessToken(apiKey)}`
    );

    try {
      const response = await axios.post(url, payload, { headers, timeout: 10000 });
      const messageId = response.data?.messages?.[0]?.id;
      this.logger.log(
        `[WHATSAPP DEBUG] Message sent successfully. HTTP status: ${response.status}. Message ID: ${messageId || 'N/A'}`
      );
      return { success: true, provider: 'WHATSAPP', messageId, providerStatus: response.status };
    } catch (err: any) {
      const httpStatus = err?.response?.status as number | undefined;
      const fbError = err?.response?.data?.error;
      const metaCode = fbError?.code || err?.code;
      const metaMessage = fbError?.message || err?.message || 'Meta API error';
      const metaType = fbError?.type;
      const metaSubcode = fbError?.error_subcode;
      const fbtraceId = fbError?.fbtrace_id;

      this.logger.error(
        `[WHATSAPP DEBUG]\n` +
        `Stage: SEND_MESSAGE_FAILED\n` +
        `tenant/company ID: ${customerId || 'N/A'}\n` +
        `employee/user ID: ${userId || 'N/A'}\n` +
        `Phone Number ID: ${phoneNumberId}\n` +
        `Graph API URL: ${url}\n` +
        `HTTP method: POST\n` +
        `HTTP status: ${httpStatus || 'N/A'}\n` +
        `Meta error code: ${metaCode || 'N/A'}\n` +
        `Meta error type: ${metaType || 'N/A'}\n` +
        `Meta error message: ${metaMessage}\n` +
        `Meta error subcode: ${metaSubcode || 'N/A'}\n` +
        `Meta error fbtrace_id if available: ${fbtraceId || 'N/A'}\n` +
        `token: ${maskAccessToken(apiKey)}`
      );

      this.logger.error(
        `[WHATSAPP_META] httpStatus=${httpStatus || 'N/A'} metaErrorCode=${metaCode || 'N/A'} metaErrorMessage="${metaMessage}"`
      );

      // Classify error according to status and Meta error code
      const typedErrorCode = classifyWhatsAppError(httpStatus, metaCode, metaType, metaMessage);
      const friendlyMsg = friendlyWhatsAppErrorMessage(typedErrorCode, metaMessage);

      return {
        success: false,
        provider: 'WHATSAPP',
        errorCode: typedErrorCode,
        providerStatus: httpStatus || 400,
        message: friendlyMsg,
        providerMessage: metaMessage,
        details: metaMessage ? `${friendlyMsg}: ${metaMessage}` : friendlyMsg,
        reason: typedErrorCode,
        error: metaCode ? String(metaCode) : typedErrorCode,
        metaErrorCode: typeof metaCode === 'number' ? metaCode : Number(metaCode) || undefined,
        metaErrorType: metaType,
        metaErrorMessage: metaMessage,
        fbtraceId: fbtraceId,
      };
    }
  }

  /**
   * Resolves the primary customer phone number from the database.
   * Checks customer.phone -> customer.alternatePhone -> linked user.phone.
   */
  async sendInboxMediaMessage(params: {
    to: string;
    type: 'image' | 'document' | 'audio' | 'video';
    mediaUrl?: string;
    buffer?: Buffer;
    mimeType?: string;
    caption?: string;
    fileName?: string;
    phoneNumberId?: string;
    customerId?: number;
    userId?: number;
  }): Promise<WhatsAppSendResult & { mediaId?: string }> {
    const normalizedTo = this.normalizePhoneNumber(params.to);
    if (!normalizedTo) {
      return {
        success: false,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.NO_PHONE,
        message: 'Invalid recipient phone number.',
      };
    }

    const creds = await this.getWhatsAppCredentials({ forceFresh: true });
    const phoneId = (params.phoneNumberId || creds.phoneNumberId || '').trim();
    if (!creds.isEnabled || !creds.apiKey || !phoneId) {
      return {
        success: false,
        provider: 'WHATSAPP',
        errorCode: WHATSAPP_ERROR_CODES.CONFIGURATION_ERROR,
        message: 'WhatsApp credentials are not configured or integration is disabled.',
      };
    }

    const apiVersion = String(creds.config?.apiVersion || 'v25.0').trim();
    let uploadedMediaId: string | undefined;

    // Step 1: Prefer uploading binary directly to Meta's /{phoneNumberId}/media endpoint
    if (params.buffer?.length) {
      try {
        const form = new FormData();
        const mime = params.mimeType || 'application/octet-stream';
        const blob = new Blob([new Uint8Array(params.buffer)], { type: mime });
        form.append('messaging_product', 'whatsapp');
        form.append('type', mime);
        form.append('file', blob, params.fileName || `upload.${mime.split('/')[1] || 'bin'}`);

        const uploadRes = await fetch(
          `https://graph.facebook.com/${apiVersion}/${phoneId}/media`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${creds.apiKey}` },
            body: form,
          },
        );
        const uploadJson: any = await uploadRes.json().catch(() => ({}));
        if (!uploadRes.ok || !uploadJson?.id) {
          const errMsg = uploadJson?.error?.message || `Meta media upload failed (${uploadRes.status})`;
          this.logger.warn(`[WHATSAPP_MEDIA_UPLOAD] phoneId=${phoneId} status=${uploadRes.status} msg="${errMsg}"`);
          return {
            success: false,
            provider: 'WHATSAPP',
            errorCode: uploadJson?.error?.code ? String(uploadJson.error.code) : 'MEDIA_UPLOAD_FAILED',
            message: errMsg,
          };
        }
        uploadedMediaId = String(uploadJson.id);
      } catch (uploadErr: any) {
        this.logger.warn(`[WHATSAPP_MEDIA_UPLOAD_ERR] ${uploadErr?.message}`);
        return {
          success: false,
          provider: 'WHATSAPP',
          errorCode: 'MEDIA_UPLOAD_FAILED',
          message: uploadErr?.message || 'Failed to upload media to WhatsApp',
        };
      }
    }

    const endpoint = `https://graph.facebook.com/${apiVersion}/${phoneId}/messages`;
    const mediaPayload: Record<string, any> = uploadedMediaId
      ? { id: uploadedMediaId }
      : { link: params.mediaUrl };
    if (params.caption && (params.type === 'image' || params.type === 'document' || params.type === 'video')) {
      mediaPayload.caption = params.caption;
    }
    if (params.fileName && params.type === 'document') {
      mediaPayload.filename = params.fileName;
    }

    try {
      const response = await axios.post(
        endpoint,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: normalizedTo,
          type: params.type,
          [params.type]: mediaPayload,
        },
        {
          headers: {
            Authorization: `Bearer ${creds.apiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 15000,
        },
      );
      return {
        success: true,
        provider: 'WHATSAPP',
        messageId: response?.data?.messages?.[0]?.id,
        mediaId: uploadedMediaId,
      };
    } catch (err: any) {
      const fbError = err?.response?.data?.error;
      const metaMessage = fbError?.message || err?.message || 'Failed to send WhatsApp media';
      return {
        success: false,
        provider: 'WHATSAPP',
        errorCode: fbError?.code ? String(fbError.code) : 'MEDIA_SEND_FAILED',
        message: metaMessage,
      };
    }
  }

  /**
   * Securely retrieves WhatsApp media metadata and downloads the binary using
   * server-side Meta credentials without exposing tokens to clients.
   */
  async downloadMetaMedia(
    mediaId: string,
    expectedSha256?: string | null,
  ): Promise<{
    buffer?: Buffer;
    mimeType?: string;
    fileSize?: number;
    sha256?: string;
    expired?: boolean;
    errorReason?:
      | 'META_MEDIA_EXPIRED'
      | 'TEMP_URL_EXPIRED'
      | 'INVALID_ACCESS_TOKEN'
      | 'MISSING_PERMISSION'
      | 'INVALID_MEDIA_RESPONSE'
      | 'DOWNLOAD_FAILED';
    error?: string;
  }> {
    if (!mediaId) return { errorReason: 'DOWNLOAD_FAILED', error: 'Missing media ID' };
    const creds = await this.getWhatsAppCredentials({ forceFresh: true });
    if (!creds.isEnabled || !creds.apiKey) {
      return {
        errorReason: 'INVALID_ACCESS_TOKEN',
        error: 'WhatsApp credentials are not configured or disabled.',
      };
    }

    const apiVersion = String(creds.config?.apiVersion || 'v25.0').trim();
    const metaUrl = `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(mediaId)}`;

    const attemptOnce = async () => {
      const metaRes = await axios.get(metaUrl, {
        headers: { Authorization: `Bearer ${creds.apiKey}` },
        timeout: 15000,
      });
      const downloadUrl = metaRes?.data?.url;
      const mimeType = metaRes?.data?.mime_type;
      const fileSize = metaRes?.data?.file_size ? Number(metaRes.data.file_size) : undefined;
      if (!downloadUrl) {
        return {
          expired: true,
          errorReason: 'META_MEDIA_EXPIRED' as const,
          error: 'Meta did not return a media download URL.',
        };
      }

      const binRes = await axios.get(downloadUrl, {
        headers: { Authorization: `Bearer ${creds.apiKey}` },
        responseType: 'arraybuffer',
        maxContentLength: 25 * 1024 * 1024,
        timeout: 30000,
      });
      const buffer = Buffer.from(binRes.data);
      const resolvedMime = String(mimeType || binRes.headers?.['content-type'] || 'application/octet-stream')
        .split(';')[0]
        .trim()
        .toLowerCase();

      if (!buffer.length) {
        return { errorReason: 'INVALID_MEDIA_RESPONSE' as const, error: 'Downloaded media file was empty.' };
      }
      const headAscii = buffer.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
      if (
        resolvedMime === 'text/html' ||
        resolvedMime === 'application/json' ||
        headAscii.startsWith('<!doctype') ||
        headAscii.startsWith('<html') ||
        headAscii.startsWith('{"error"')
      ) {
        this.logger.warn(`[WHATSAPP_MEDIA_INVALID] mediaId=${mediaId} mime=${resolvedMime}`);
        return {
          errorReason: 'INVALID_MEDIA_RESPONSE' as const,
          error: `Meta returned invalid media payload (${resolvedMime})`,
        };
      }

      const actualSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      if (expectedSha256 && actualSha256 !== expectedSha256.toLowerCase()) {
        this.logger.warn(`[WHATSAPP_MEDIA_SHA256_MISMATCH] mediaId=${mediaId}`);
        return {
          errorReason: 'INVALID_MEDIA_RESPONSE' as const,
          error: 'Downloaded media SHA-256 checksum mismatch',
        };
      }

      return {
        buffer,
        mimeType: resolvedMime,
        fileSize: fileSize || buffer.length,
        sha256: actualSha256,
      };
    };

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await attemptOnce();
      } catch (err: any) {
        const status = err?.response?.status;
        const fbCode = err?.response?.data?.error?.code;
        const fbMsg = err?.response?.data?.error?.message || err?.message || 'Failed to download Meta media';
        const isAuth = status === 401 || fbCode === 190;
        const isPerm = status === 403 || fbCode === 10 || fbCode === 200;
        const isExpired = status === 404 || status === 410 || /expired|not found|does not exist/i.test(String(fbMsg));

        // If temporary download URL expired on first attempt, retry once with a fresh GET /{MEDIA_ID}
        if (attempt === 1 && !isAuth && (status === 403 || status === 404 || status === 410)) {
          this.logger.warn(`[WHATSAPP_MEDIA_RETRY] mediaId=${mediaId} retrying once with fresh Graph URL`);
          continue;
        }

        const errorReason = isAuth
          ? ('INVALID_ACCESS_TOKEN' as const)
          : isPerm
          ? ('MISSING_PERMISSION' as const)
          : isExpired
          ? ('META_MEDIA_EXPIRED' as const)
          : ('DOWNLOAD_FAILED' as const);

        this.logger.warn(`[WHATSAPP_MEDIA_DOWNLOAD] mediaId=${mediaId} reason=${errorReason} status=${status || 'ERR'} msg="${fbMsg}"`);
        return { expired: isExpired, errorReason, error: fbMsg };
      }
    }

    return { errorReason: 'DOWNLOAD_FAILED', error: 'Failed to download Meta media' };
  }

  private businessDate(value?: string | Date | null): string {
    if (!value) return 'To be confirmed';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(date);
  }

  /** Our business name as customers should read it: the company that owns the event's template. */
  async sellerName(eventKey: string): Promise<string> {
    const template: any = await this.prisma.metaTemplate?.findFirst({
      where: { key: eventKey, deletedAt: null },
      include: { customer: { select: { companyName: true } } },
    });
    return template?.customer?.companyName || 'QB Suite';
  }

  /** The 16 body values of the plan purchase template, in order. */
  private async planPurchaseParams(input: {
    customerId: number;
    planName: string;
    subscriptionId?: number;
  }): Promise<string[]> {
    const { customerId, subscriptionId } = input;
    const [customer, sub, payment, firstWork] = await Promise.all([
      this.prisma.customer.findUnique({ where: { id: customerId }, include: { assignedEmployeeRel: true } }),
      subscriptionId ? this.prisma.customerSubscription?.findUnique({ where: { id: subscriptionId } }) : null,
      subscriptionId
        ? this.prisma.paymentHistory?.findFirst({
            where: { subscriptionId, customerId, deletedAt: null },
            orderBy: { createdAt: 'desc' },
          })
        : null,
      subscriptionId
        ? this.prisma.work?.findFirst({ where: { customerId, subscriptionId }, orderBy: { scheduledDate: 'asc' } })
        : null,
    ]);
    const money = (n?: number | null) => (n == null ? 'As per invoice' : `₹${Number(n).toLocaleString('en-IN')}`);
    const paid = payment?.amount ?? sub?.paidAmount ?? null;
    const total = payment?.totalAmount ?? sub?.customPrice ?? paid;
    const company = (customer as any)?.companyName || (customer as any)?.name || 'your business';
    const representative = (customer as any)?.assignedEmployeeRel;
    const balance = total != null && paid != null ? Math.max(0, total - paid) : null;
    return [
      (customer as any)?.name || company,
      input.planName,
      await this.sellerName(WHATSAPP_EVENT_KEYS.PLAN_PURCHASE),
      this.businessDate(payment?.createdAt || sub?.createdAt || new Date()),
      this.businessDate(sub?.startDate),
      this.businessDate(sub?.endDate),
      this.businessDate((firstWork as any)?.scheduledDate || sub?.startDate),
      this.businessDate((firstWork as any)?.scheduledDate),
      money(total),
      money(paid),
      money(balance),
      String(payment?.paymentMethod || 'Online').replace(/_/g, ' '),
      balance && balance > 0 ? 'Partially Paid' : 'Paid',
      [representative?.firstName, representative?.lastName].filter(Boolean).join(' ') || 'To be assigned',
      String(subscriptionId ?? '-'),
      'We look forward to working with you.',
    ];
  }

  /**
   * Sends one customer event with the template an admin assigned to it. One record per
   * idempotency key, so a repeated webhook or job run cannot send the same message twice.
   * Success means Meta returned a message id; there is no plain-text substitute.
   */
  async sendCustomerEvent(input: {
    eventKey: string;
    customerId: number;
    idempotencyKey: string;
    params: string[];
    subscriptionId?: number;
    workId?: number;
    document?: { buffer: Buffer; filename: string };
  }): Promise<WhatsAppSendResult> {
    const table = this.prisma.customerWhatsAppDelivery;
    let row: any;
    try {
      row = await table.create({
        data: {
          idempotencyKey: input.idempotencyKey,
          eventKey: input.eventKey,
          customerId: input.customerId,
          subscriptionId: input.subscriptionId ?? null,
          workId: input.workId ?? null,
          params: input.params,
        },
      });
    } catch (err: any) {
      if (err?.code !== 'P2002') throw err;
      row = await table.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      // Only a failed delivery may be attempted again.
      const claimed = await table.updateMany({ where: { id: row.id, status: 'FAILED' }, data: { status: 'PENDING' } });
      if (!claimed.count) return { success: true, skippedDuplicate: true } as any;
    }

    const finish = async (data: Record<string, any>) => {
      await table.update({ where: { id: row.id }, data: { ...data, attempts: { increment: 1 } } });
    };
    const fail = async (errorCode: string, error: string, retryable = false) => {
      await finish({ status: 'FAILED', errorCode, error: error.slice(0, 1000), retryable });
      this.logger.warn(`[WHATSAPP_EVENT] ${input.eventKey} customerId=${input.customerId} failed: ${errorCode}`);
      return { success: false, reason: errorCode, error } as WhatsAppSendResult;
    };

    try {
      const template = await this.prisma.metaTemplate.findFirst({
        where: { key: input.eventKey, status: 'APPROVED', isLocalActive: true, deletedAt: null },
        orderBy: { updatedAt: 'desc' },
      });
      if (!template) {
        return await fail('TEMPLATE_NOT_ASSIGNED', `No approved WhatsApp template is assigned to ${input.eventKey}.`);
      }
      const expected = new Set(template.body.match(/\{\{\s*\w+\s*\}\}/g) || []).size;
      if (expected !== input.params.length) {
        return await fail(
          'TEMPLATE_PARAMETER_MISMATCH',
          `Template ${template.templateName} needs ${expected} values; this event supplies ${input.params.length}.`,
        );
      }
      const wantsDocument = String(template.headerType || '').toUpperCase() === 'DOCUMENT';
      if (wantsDocument !== Boolean(input.document)) {
        return await fail('TEMPLATE_HEADER_MISMATCH', `Template ${template.templateName} header does not match this event.`);
      }

      const { phone } = await this.resolveCustomerPhone(input.customerId);
      if (!phone) return await fail('INVALID_PHONE', 'Customer has no valid mobile number.');
      const optedOut = await this.prisma.whatsAppConversation?.findFirst({
        where: { phone: { endsWith: phone.slice(-10) }, optInStatus: false },
        select: { id: true },
      });
      if (optedOut) return await fail('OPTED_OUT', 'Customer has opted out of WhatsApp messages.');

      const components: Record<string, any>[] = [];
      if (input.document) {
        const media = await this.uploadMediaBuffer(input.document.buffer, input.document.filename);
        if (!media.mediaId) return await fail('MEDIA_UPLOAD_FAILED', media.error || 'PDF upload failed', !media.skipped);
        components.push({
          type: 'header',
          parameters: [{ type: 'document', document: { id: media.mediaId, filename: input.document.filename } }],
        });
      }
      // Meta rejects empty values, new lines and tabs inside a body variable.
      components.push({
        type: 'body',
        parameters: input.params.map((p) => ({ type: 'text', text: String(p).replace(/\s+/g, ' ').trim() || '-' })),
      });

      const result: any = await this.sendTemplate(
        phone, template.templateName, [], template.language, undefined, undefined,
        template.customerId ?? undefined, undefined, { components },
      );
      const messageId = result?.messageId || result?.providerMessageId;
      await table.update({
        where: { id: row.id },
        data: { templateName: template.templateName, recipient: this.maskPhone(phone) },
      });
      if (!result?.success || !messageId) {
        // Rate limits, Meta outages and network failures are worth retrying; rejections are not.
        const transient =
          result?.providerStatus === 429 || result?.providerStatus >= 500 ||
          [4, 80007, 130429, 131000, 131016, 133004].includes(Number(result?.metaErrorCode));
        return await fail(
          String(result?.metaErrorCode || result?.reason || result?.errorCode || 'SEND_FAILED'),
          result?.metaErrorMessage || result?.providerMessage || result?.message || result?.error || 'Meta did not accept the message',
          transient && !result?.skipped,
        );
      }
      await finish({ status: 'SENT', providerMessageId: String(messageId), sentAt: new Date(), errorCode: null, error: null, retryable: false });
      return { ...result, messageId: String(messageId) };
    } catch (err: any) {
      // The request may or may not have reached Meta, so it is left for a manual retry.
      return await fail('UNEXPECTED_ERROR', err?.message || 'Unknown error');
    }
  }

  async listCustomerDeliveries(filter: { customerId?: number; status?: string }) {
    const rows = await this.prisma.customerWhatsAppDelivery.findMany({
      where: { customerId: filter.customerId || undefined, status: filter.status || undefined },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const customers = await this.prisma.customer.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.customerId))] } },
      select: { id: true, name: true, companyName: true },
    });
    const names = new Map(customers.map((c) => [c.id, c.companyName || c.name]));
    // params holds message values; the screen does not need them.
    return rows.map(({ params, ...row }) => ({ ...row, customerName: names.get(row.customerId) || null }));
  }

  /** Resends a FAILED delivery. Anything already accepted by Meta is never sent again. */
  async retryCustomerDelivery(id: number): Promise<WhatsAppSendResult> {
    const row = await this.prisma.customerWhatsAppDelivery.findUnique({ where: { id } });
    if (!row || row.status !== 'FAILED') {
      return { success: false, reason: 'NOT_RETRYABLE', error: 'Only a failed delivery can be retried.' } as WhatsAppSendResult;
    }
    let document: { buffer: Buffer; filename: string } | undefined;
    if (row.eventKey === WHATSAPP_EVENT_KEYS.CALENDAR_PDF) {
      const { CustomerService } = require('../customer/customer.service');
      const customers: any = this.moduleRef!.get(CustomerService, { strict: false });
      document = await customers.generateCustomerCalendarSchedulePdf(row.customerId);
    }
    return this.sendCustomerEvent({
      eventKey: row.eventKey,
      customerId: row.customerId,
      idempotencyKey: row.idempotencyKey,
      params: row.params as string[],
      subscriptionId: row.subscriptionId ?? undefined,
      workId: row.workId ?? undefined,
      document,
    });
  }

  /** Automatic retry of temporary failures only, at most three attempts each. */
  async retryTransientCustomerDeliveries(): Promise<void> {
    const rows = await this.prisma.customerWhatsAppDelivery.findMany({
      where: {
        status: 'FAILED',
        retryable: true,
        attempts: { lt: 3 },
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
      take: 25,
    });
    for (const row of rows) await this.retryCustomerDelivery(row.id);
  }

  async resolveCustomerPhone(customerId: number): Promise<{ phone: string | null; customerName: string }> {
    try {
      const customer = await this.prisma.customer.findUnique({
        where: { id: customerId },
        select: {
          id: true,
          name: true,
          companyName: true,
          phone: true,
          alternatePhone: true,
          users: {
            where: { deletedAt: null },
            select: { phone: true },
            take: 1,
          },
        },
      });

      if (!customer) {
        return { phone: null, customerName: 'Customer' };
      }

      const customerName = customer.name || customer.companyName || 'Customer';
      const rawPhone = customer.phone || customer.alternatePhone || customer.users[0]?.phone || null;
      const normalized = this.normalizePhoneNumber(rawPhone);

      return { phone: normalized, customerName };
    } catch (err: any) {
      this.logger.error(`[WHATSAPP] Error resolving customer phone from database: ${err?.message}`);
      return { phone: null, customerName: 'Customer' };
    }
  }

  /**
   * 1. CUSTOMER REGISTRATION -> WELCOME WHATSAPP
   * Dispatches welcome template to customer's registered phone.
   * Includes idempotency check: max 1 welcome WhatsApp per customer.
   */
  async sendCustomerWelcomeMessage(params: {
    customerId: number;
    customerName?: string;
    phone?: string;
    notificationId?: number;
  }): Promise<WhatsAppSendResult> {
    const { customerId } = params;
    this.logger.log(`[WHATSAPP] Customer welcome notification started`);

    try {
      // 1. Idempotency check: verify whether welcome WhatsApp was already dispatched
      const existingNotif = await this.prisma.notification.findFirst({
        where: {
          customerId,
          type: { in: ['WELCOME', 'CUSTOMER_WELCOME'] },
        },
      });

      const existingData = (existingNotif?.data as any) || {};
      if (existingData.whatsappSent === true) {
        this.logger.log(`[WHATSAPP] Welcome message already sent for customerId=${customerId}. Skipping duplicate.`);
        return { success: true, skippedDuplicate: true };
      }

      // 2. Resolve customer phone number strictly from DB
      let targetPhone = this.normalizePhoneNumber(params.phone);
      let customerName = params.customerName;

      if (!targetPhone) {
        const resolved = await this.resolveCustomerPhone(customerId);
        targetPhone = resolved.phone;
        if (!customerName) customerName = resolved.customerName;
      }

      if (!targetPhone) {
        this.logger.warn(`[WHATSAPP] No customer phone number found for customerId=${customerId}`);
        return { success: false, skipped: true, reason: 'NO_PHONE' };
      }

      const maskedPhone = this.maskPhone(targetPhone);
      this.logger.log(`[WHATSAPP] Customer phone resolved: ${maskedPhone}`);

      const resolvedName = customerName || 'Customer';

      // 3. Prepare template message & fallback text
      const templateName = 'customer_welcome';
      const templateParameters: Array<{ type: 'text'; text: string }> = [
        { type: 'text', text: resolvedName },
      ];

      const fallbackText = `Welcome to QuikBoom, ${resolvedName}! 🎉\n\nYour account has been created successfully.\n\nWe're happy to have you with us.`;

      // 4. Send template via Meta Cloud API
      const result = await this.sendTemplate(
        targetPhone,
        templateName,
        templateParameters,
        'en_US',
        fallbackText,
      );

      if (result.success) {
        this.logger.log(`[WHATSAPP] Welcome template sent successfully: messageId=${result.messageId || 'N/A'}`);

        // Update notification DB record with WhatsApp delivery metadata for idempotency
        const notifToUpdate = params.notificationId || existingNotif?.id;
        if (notifToUpdate) {
          try {
            await this.prisma.notification.update({
              where: { id: notifToUpdate },
              data: {
                data: {
                  ...existingData,
                  whatsappSent: true,
                  whatsappMessageId: result.messageId || 'SUCCESS',
                  whatsappRecipient: maskedPhone,
                  whatsappSentAt: new Date().toISOString(),
                } as any,
              },
            });
          } catch (updateErr: any) {
            this.logger.warn(`Non-fatal: Failed updating notification data with WhatsApp status: ${updateErr?.message}`);
          }
        }
      }

      return result;
    } catch (err: any) {
      this.logger.error(`[WHATSAPP] Customer welcome message failed: ${err?.message}`);
      return { success: false, error: err?.message };
    }
  }

  /**
   * 2. PLAN PURCHASE -> WHATSAPP PLAN ACTIVATION
   * Dispatches plan activation template to customer's registered phone.
   * Only called after payment verification succeeds AND subscription is ACTIVE.
   * Includes idempotency check: max 1 plan activation WhatsApp per subscription/payment.
   */
  async sendPlanActivationMessage(params: {
    customerId: number;
    customerName?: string;
    planName: string;
    billingCycle?: string;
    startDate?: string | Date;
    expiryDate?: string | Date;
    subscriptionId?: number;
    paymentId?: string | number;
    phone?: string;
    notificationId?: number;
  }): Promise<WhatsAppSendResult> {
    const { customerId, planName, subscriptionId, paymentId } = params;
    this.logger.log(`[WHATSAPP] Plan activation notification started`);

    try {
      // 1. Idempotency check: verify whether plan activation WhatsApp was already sent for this subscription
      if (subscriptionId || paymentId) {
        const recentNotifs = await this.prisma.notification.findMany({
          where: {
            customerId,
            type: 'PLAN_PURCHASE_SUCCESS',
          },
          orderBy: { createdAt: 'desc' },
          take: 5,
        });

        const duplicate = recentNotifs.find((n) => {
          const data = (n.data as any) || {};
          if (data.whatsappSent !== true) return false;
          if (paymentId && String(data.paymentId) === String(paymentId)) return true;
          if (subscriptionId && String(data.subscriptionId) === String(subscriptionId)) return true;
          return false;
        });

        if (duplicate) {
          this.logger.log(`[WHATSAPP] Plan activation message already sent for subscriptionId=${subscriptionId}. Skipping duplicate.`);
          return { success: true, skippedDuplicate: true };
        }
      }

      // 2. Resolve customer phone number strictly from DB
      let targetPhone = this.normalizePhoneNumber(params.phone);
      let customerName = params.customerName;

      if (!targetPhone) {
        const resolved = await this.resolveCustomerPhone(customerId);
        targetPhone = resolved.phone;
        if (!customerName) customerName = resolved.customerName;
      }

      if (!targetPhone) {
        this.logger.warn(`[WHATSAPP] No customer phone number found for customerId=${customerId}`);
        return { success: false, skipped: true, reason: 'NO_PHONE' };
      }

      const maskedPhone = this.maskPhone(targetPhone);
      this.logger.log(`[WHATSAPP] Customer phone resolved: ${maskedPhone}`);

      // 3. Send the template assigned to this event, with real subscription and payment values
      const result = await this.sendCustomerEvent({
        eventKey: WHATSAPP_EVENT_KEYS.PLAN_PURCHASE,
        customerId,
        subscriptionId,
        idempotencyKey: `PLAN_PURCHASE:${paymentId || subscriptionId}`,
        params: await this.planPurchaseParams(params),
      });

      if (result.success && params.notificationId) {
        try {
          const notif = await this.prisma.notification.findUnique({ where: { id: params.notificationId } });
          await this.prisma.notification.update({
            where: { id: params.notificationId },
            data: {
              data: {
                ...((notif?.data as any) || {}),
                whatsappSent: true,
                whatsappMessageId: result.messageId,
                whatsappRecipient: maskedPhone,
                whatsappSentAt: new Date().toISOString(),
              } as any,
            },
          });
        } catch (updateErr: any) {
          this.logger.warn(`Non-fatal: Failed updating notification data with WhatsApp status: ${updateErr?.message}`);
        }
      }

      return result;
    } catch (err: any) {
      this.logger.error(`[WHATSAPP] Plan activation message failed: ${err?.message}`);
      return { success: false, error: err?.message };
    }
  }

  /**
   * Dispatches a document (e.g. Invoice PDF or Calendar Appointment PDF) via Meta WhatsApp Cloud API.
   * If direct URL or media buffer is provided, sends document payload.
   * Falls back gracefully to text message with details if document media is unconfigured.
   */
  async uploadMediaBuffer(
    buffer: Buffer,
    filename: string,
    mimeType = 'application/pdf',
  ): Promise<{ success: boolean; mediaId?: string; error?: string; skipped?: boolean }> {
    if (!buffer?.length) {
      return { success: false, error: 'Media buffer is empty.' };
    }
    const config = await this.integrationSettingsService.getIntegrationConfig('WHATSAPP', { forceFresh: true });
    if (!config?.isEnabled) {
      return { success: false, skipped: true, error: 'WhatsApp integration is disabled.' };
    }
    const creds = config.credentials || {};
    const rawApiKey = creds.apiKey || creds.accessToken || creds.access_token || '';
    const { token: apiKey } = resolveCleanAccessToken(rawApiKey);
    const phoneNumberId = (creds.phoneNumberId || creds.phone_number_id || '').trim();
    const apiVersion = (creds.apiVersion || 'v25.0').trim();
    if (!apiKey || !phoneNumberId) {
      return { success: false, skipped: true, error: 'WhatsApp credentials are missing.' };
    }
    try {
      const mediaUrl = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/media`;
      const formData = new FormData();
      const blob = new Blob([new Uint8Array(buffer)], { type: mimeType });
      formData.append('file', blob, filename);
      formData.append('messaging_product', 'whatsapp');
      formData.append('type', mimeType);

      const uploadRes = await axios.post(mediaUrl, formData, {
        headers: { Authorization: `Bearer ${apiKey}` },
        timeout: 20000,
      });
      const mediaId = uploadRes.data?.id;
      if (!mediaId) {
        return { success: false, error: 'Meta Graph API did not return a media ID.' };
      }
      return { success: true, mediaId };
    } catch (err: any) {
      return { success: false, error: this.graphErrorMessage(err) };
    }
  }

  async sendDocumentMessage(params: {
    to: string;
    pdfBuffer?: Buffer;
    pdfUrl?: string;
    filename: string;
    caption?: string;
    stageName?: string;
    /** Package delivery must not report success from a text fallback or a response without a message id. */
    requireDocument?: boolean;
  }): Promise<WhatsAppSendResult> {
    const { to, pdfBuffer, pdfUrl, filename, caption, stageName, requireDocument } = params;
    const normalizedTo = this.normalizePhoneNumber(to);
    if (!normalizedTo) {
      return { success: false, error: 'INVALID_PHONE', reason: 'NO_PHONE' };
    }

    const config = await this.integrationSettingsService.getIntegrationConfig('WHATSAPP');
    if (!config?.isEnabled) {
      return { success: false, skipped: true, reason: 'INTEGRATION_DISABLED' };
    }

    const creds = config.credentials || {};
    const rawApiKey = creds.apiKey || creds.accessToken || creds.access_token || '';
    const { token: apiKey } = resolveCleanAccessToken(rawApiKey);
    const phoneNumberId = (creds.phoneNumberId || creds.phone_number_id || '').trim();
    const apiVersion = (creds.apiVersion || 'v25.0').trim();

    if (!apiKey || !phoneNumberId) {
      return { success: false, skipped: true, reason: 'CREDENTIALS_MISSING' };
    }

    const url = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`;
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    };

    // 1. If public/signed URL provided, send directly via link
    if (pdfUrl) {
      try {
        const payload = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: normalizedTo,
          type: 'document',
          document: {
            link: pdfUrl,
            caption: caption || filename,
            filename,
          },
        };
        const response = await axios.post(url, payload, { headers, timeout: 15000 });
        const messageId = response.data?.messages?.[0]?.id;
        if (!messageId) {
          return { success: false, error: 'WhatsApp accepted the document request but did not return a message id.', reason: 'NO_MESSAGE_ID' };
        }
        this.logger.log(`[WHATSAPP_DOCUMENT_SUCCESS] Sent ${filename} to ${this.maskPhone(normalizedTo)}: id=${messageId}`);
        return { success: true, messageId };
      } catch (err: any) {
        const reason = this.graphErrorMessage(err);
        this.logger.warn(`[WHATSAPP_DOCUMENT_LINK_FAIL] ${reason}`);
        if (requireDocument && !pdfBuffer?.length) {
          return { success: false, error: reason, reason: 'DOCUMENT_LINK_FAILED', message: reason };
        }
      }
    }

    // 2. If Buffer provided, upload media to Meta Graph API
    if (pdfBuffer && pdfBuffer.length > 0) {
      try {
        const mediaUrl = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/media`;
        const formData = new FormData();
        const blob = new Blob([new Uint8Array(pdfBuffer)], { type: 'application/pdf' });
        formData.append('file', blob, filename);
        formData.append('messaging_product', 'whatsapp');
        formData.append('type', 'application/pdf');

        const uploadRes = await axios.post(mediaUrl, formData, {
          headers: {
            Authorization: `Bearer ${apiKey}`,
          },
          timeout: 20000,
        });

        const mediaId = uploadRes.data?.id;
        if (mediaId) {
          const payload = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: normalizedTo,
            type: 'document',
            document: {
              id: mediaId,
              caption: caption || filename,
              filename,
            },
          };
          const sendRes = await axios.post(url, payload, { headers, timeout: 15000 });
          const messageId = sendRes.data?.messages?.[0]?.id;
          if (!messageId) {
            return {
              success: false,
              error: `WhatsApp media was uploaded, but the document message did not return a message id.`,
              reason: 'MESSAGE_AFTER_UPLOAD_FAILED',
              mediaId: String(mediaId),
            };
          }
          this.logger.log(`[WHATSAPP_DOCUMENT_MEDIA_SUCCESS] Uploaded & sent ${filename} to ${this.maskPhone(normalizedTo)}: id=${messageId}`);
          return { success: true, messageId, mediaId: String(mediaId) };
        }
        return { success: false, error: 'WhatsApp media upload did not return a media id.', reason: 'MEDIA_UPLOAD_FAILED' };
      } catch (uploadErr: any) {
        const errInfo = formatMetaGraphErrorDetails(uploadErr);
        this.logger.warn(`[WHATSAPP_MEDIA_UPLOAD_FAIL] ${errInfo.formatted}`);
        if (requireDocument) {
          return {
            success: false,
            error: errInfo.formatted,
            errorCode: errInfo.code,
            providerStatus: errInfo.httpStatus,
            providerMessage: errInfo.message,
            reason: 'MEDIA_UPLOAD_FAILED',
            message: errInfo.formatted,
          };
        }
      }
    }

    // 3. Fallback: deliver caption as text message so customer receives timely notification
    if (caption && !requireDocument) {
      return this.sendMessage(normalizedTo, caption, stageName);
    }

    return { success: false, error: 'WhatsApp document was not sent.', reason: 'MEDIA_UNAVAILABLE' };
  }

  private graphErrorMessage(err: any): string {
    return formatMetaGraphErrorDetails(err).formatted;
  }

  /**
   * 3. PAYMENT SUCCESS -> WHATSAPP PAYMENT RECEIPT
   */
  async sendPaymentSuccessMessage(params: {
    to?: string;
    customerId: number;
    customerName?: string;
    amount: number | string;
    planName?: string;
    transactionId?: string;
    paymentMethod?: string;
  }): Promise<WhatsAppSendResult> {
    const { customerId, amount, planName, transactionId, paymentMethod } = params;
    let targetPhone = this.normalizePhoneNumber(params.to);
    let customerName = params.customerName;

    if (!targetPhone) {
      const resolved = await this.resolveCustomerPhone(customerId);
      targetPhone = resolved.phone;
      if (!customerName) customerName = resolved.customerName;
    }

    if (!targetPhone) {
      return { success: false, skipped: true, reason: 'NO_PHONE' };
    }

    const resolvedName = customerName || 'Valued Customer';
    const plan = planName || 'Subscription Plan';
    const txId = transactionId || 'Verified';
    const method = paymentMethod || 'Online / UPI';

    const templateName = 'payment_success';
    const templateParameters: Array<{ type: 'text'; text: string }> = [
      { type: 'text', text: resolvedName },
      { type: 'text', text: String(amount) },
      { type: 'text', text: plan },
      { type: 'text', text: txId },
    ];

    const fallbackText = `Hi ${resolvedName} 👋\n\nYour payment of ₹${amount} for ${plan} was received successfully! ✅\n\nPayment Method: ${method}\nTransaction ID: ${txId}\nDate: ${new Date().toLocaleDateString('en-IN')}\n\nThank you for choosing QuikBoom! 🎉`;

    return this.sendTemplate(targetPhone, templateName, templateParameters, 'en_US', fallbackText);
  }

  /**
   * 4. CALENDAR / APPOINTMENT SCHEDULED -> WHATSAPP CONFIRMATION + PDF
   */
  async sendCalendarScheduledMessage(params: {
    to?: string;
    customerId?: number;
    customerName?: string;
    eventTitle: string;
    date: string | Date;
    time?: string;
    location?: string;
    assignedEmployee?: string;
    pdfBuffer?: Buffer;
    pdfUrl?: string;
  }): Promise<WhatsAppSendResult> {
    const { customerId, eventTitle, date, time, location, assignedEmployee, pdfBuffer, pdfUrl } = params;
    let targetPhone = this.normalizePhoneNumber(params.to);
    let customerName = params.customerName;

    if (!targetPhone && customerId) {
      const resolved = await this.resolveCustomerPhone(customerId);
      targetPhone = resolved.phone;
      if (!customerName) customerName = resolved.customerName;
    }

    if (!targetPhone) {
      return { success: false, skipped: true, reason: 'NO_PHONE' };
    }

    const resolvedName = customerName || 'Valued Client';
    const dateStr = date instanceof Date ? date.toLocaleDateString('en-IN') : String(date);
    const timeStr = time || '10:00 AM';
    const locStr = location || 'Online Video Conference';
    const repStr = assignedEmployee || 'QuickBoom Representative';

    const templateName = 'calendar_scheduled';
    const templateParameters: Array<{ type: 'text'; text: string }> = [
      { type: 'text', text: resolvedName },
      { type: 'text', text: eventTitle },
      { type: 'text', text: dateStr },
      { type: 'text', text: timeStr },
      { type: 'text', text: locStr },
    ];

    const fallbackText = `Hi ${resolvedName} 📅\n\nYour meeting "${eventTitle}" has been scheduled successfully!\n\nDate: ${dateStr}\nTime: ${timeStr} (IST)\nLocation: ${locStr}\nRepresentative: ${repStr}\n\nLooking forward to speaking with you!`;

    const textResult = await this.sendTemplate(targetPhone, templateName, templateParameters, 'en_US', fallbackText);

    // If PDF document provided, also dispatch document
    if (pdfBuffer || pdfUrl) {
      await this.sendDocumentMessage({
        to: targetPhone,
        pdfBuffer,
        pdfUrl,
        filename: `Meeting-${dateStr.replace(/[\/\s]/g, '-')}.pdf`,
        caption: `Appointment Confirmation: ${eventTitle}`,
      }).catch((err) => this.logger.warn(`Non-fatal: Failed to send appointment PDF on WhatsApp: ${err?.message}`));
    }

    return textResult;
  }

  /**
   * 5. PLAN EXPIRY REMINDER (3 DAYS) -> WHATSAPP ALERT
   */
  async sendPlanExpiryReminderMessage(params: {
    to?: string;
    customerId: number;
    customerName?: string;
    planName: string;
    expiryDate: string | Date;
    daysRemaining?: number;
  }): Promise<WhatsAppSendResult> {
    const { customerId, planName, expiryDate } = params;
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: { name: true, companyName: true },
    });
    const date = this.businessDate(expiryDate);
    return this.sendCustomerEvent({
      eventKey: WHATSAPP_EVENT_KEYS.PLAN_EXPIRY,
      customerId,
      idempotencyKey: `PLAN_EXPIRY:${customerId}:${date}`,
      params: [
        params.customerName || customer?.name || 'Customer',
        planName,
        date,
        customer?.companyName || customer?.name || 'your business',
      ],
    });
  }

  /**
   * Extracts placeholders from template body (e.g. {{1}}, {{2}} or {{leadName}}, {{companyName}})
   * and maps them to actual lead data in the exact order and count required by Meta WhatsApp Cloud API.
   */
  resolveTemplateParameters(
    templateBody: string,
    variables: Record<string, string>,
  ): Array<{ type: 'text'; text: string }> {
    const matches = templateBody.match(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g);
    if (!matches || matches.length === 0) {
      return [];
    }

    const positionalFallback: Record<string, string> = {
      '1': variables.customerName || variables.name || variables.firstName || variables.leadName || variables.leadTitle || 'Valued Prospect',
      '2': variables.companyName || variables.businessName || 'QUIKBOOM',
      '3': variables.leadTitle || variables.userName || variables.assignedUser || 'Marketing Solution',
      '4': variables.userName || variables.assignedUser || variables.assignedEmployeeName || 'QuickBoom Team',
    };

    return matches.map((rawTag) => {
      const tag = rawTag.replace(/[\{\}\s]/g, '');
      let val = variables[tag];
      if (val === undefined) {
        const lower = tag.toLowerCase().replace(/_/g, '');
        if (lower === 'customername' || lower === 'name' || lower === 'firstname' || lower === 'leadname') {
          val = variables.customerName || variables.name || variables.firstName || variables.leadName;
        } else if (lower === 'companyname' || lower === 'businessname') {
          val = variables.companyName || variables.businessName;
        } else if (lower === 'username' || lower === 'assigneduser' || lower === 'assignedemployeename') {
          val = variables.userName || variables.assignedUser || variables.assignedEmployeeName;
        } else if (lower === 'phone' || lower === 'mobile') {
          val = variables.phone || variables.mobile;
        }
      }
      if (val === undefined && positionalFallback[tag] !== undefined) {
        val = positionalFallback[tag];
      }
      return {
        type: 'text' as const,
        text: String(val !== undefined ? val : ''),
      };
    });
  }

  /**
   * Resolves a standard WhatsApp template for a given lead stage key or alias.
   */
  getStageTemplate(stageKey?: string | null): LeadStageWhatsAppTemplate | null {
    if (!stageKey) return null;
    const normalized = stageKey.trim().toUpperCase().replace(/[\s-]+/g, '_');
    const resolvedKey = STAGE_KEY_TO_WHATSAPP_KEY[normalized] || normalized;
    return LEAD_STAGE_WHATSAPP_TEMPLATES[resolvedKey] || LEAD_STAGE_WHATSAPP_TEMPLATES[normalized] || null;
  }

  /**
   * Resolves a WhatsApp template for a stage, prioritizing explicit DB MetaTemplate ID, then custom DB MetaTemplates.
   */
  async getStageTemplateAsync(
    stageKey?: string | null,
    customerId?: number | null,
    templateId?: number | null,
  ): Promise<LeadStageWhatsAppTemplate | null> {
    try {
      if (templateId && this.prisma && (this.prisma as any).metaTemplate) {
        const dbTpl = await (this.prisma as any).metaTemplate.findFirst({
          where: {
            id: Number(templateId),
            deletedAt: null,
            isLocalActive: true,
          },
        });
        if (dbTpl && isSendableMetaTemplate(dbTpl)) {
          return {
            key: dbTpl.key || stageKey || dbTpl.templateName,
            templateName: dbTpl.templateName,
            name: dbTpl.name,
            body: dbTpl.body,
            id: dbTpl.id,
            language: dbTpl.language,
            status: dbTpl.status,
            metaTemplateId: dbTpl.metaTemplateId,
          };
        }
      }

      if (!stageKey) return null;
      const normalized = stageKey.trim().toUpperCase().replace(/[\s-]+/g, '_');
      const resolvedKey = STAGE_KEY_TO_WHATSAPP_KEY[normalized] || normalized;

      if (this.prisma && (this.prisma as any).metaTemplate) {
        const candidateKeys = [resolvedKey, normalized, stageKey];
        const stageWhereClause: any = {
          deletedAt: null,
          isLocalActive: true,
          OR: [
            { key: { in: candidateKeys } },
            { templateName: { in: [resolvedKey.toLowerCase(), normalized.toLowerCase(), `lead_stage_${resolvedKey.toLowerCase()}`] } },
          ],
        };
        if (customerId) {
          stageWhereClause.AND = [
            { OR: [{ customerId: null }, { customerId: Number(customerId) }] },
          ];
        }
        const dbTpl = await (this.prisma as any).metaTemplate.findFirst({
          where: stageWhereClause,
          orderBy: [{ customerId: 'desc' }, { updatedAt: 'desc' }],
        });

        if (dbTpl && isSendableMetaTemplate(dbTpl)) {
          return {
            key: dbTpl.key || resolvedKey,
            templateName: dbTpl.templateName,
            name: dbTpl.name,
            body: dbTpl.body,
            id: dbTpl.id,
            language: dbTpl.language,
            status: dbTpl.status,
            metaTemplateId: dbTpl.metaTemplateId,
          };
        }
      }
    } catch {
      // A lookup failure is not a reason to send a guessed template name.
    }

    return null;
  }

  /**
   * Returns all available lead stage WhatsApp templates.
   */
  getAllStageTemplates(): LeadStageWhatsAppTemplate[] {
    return Object.values(LEAD_STAGE_WHATSAPP_TEMPLATES);
  }

  /**
   * Dispatches a lead stage change notification via WhatsApp.
   */
  async sendLeadStageMessage(params: {
    to: string;
    stageKey: string;
    variables: Record<string, string>;
    customMessage?: string;
    fallbackText?: string;
    stageName?: string;
    customerId?: number;
    userId?: number;
    metaTemplateId?: number;
    metaTemplate?: any;
    validateOnMeta?: boolean;
  }): Promise<WhatsAppSendResult> {
    const { to, stageKey, variables, customMessage, stageName, customerId, userId, metaTemplateId, metaTemplate } = params;

    let template: LeadStageWhatsAppTemplate | null = metaTemplate || null;
    if (!template) {
      template = await this.getStageTemplateAsync(stageKey, customerId, metaTemplateId);
    }
    if (template && !isSendableMetaTemplate(template)) {
      const status = String(template.status || '').toUpperCase();
      const reason = status !== 'APPROVED' ? 'TEMPLATE_NOT_APPROVED' : 'TEMPLATE_NOT_SYNCED_WITH_META';
      const message = status !== 'APPROVED'
        ? 'The mapped WhatsApp template is not approved by Meta. Check its approval status in template settings.'
        : 'The mapped WhatsApp template has no valid Meta template ID. Sync the existing template from Meta and verify the stage mapping.';
      return { success: false, skipped: true, errorCode: WHATSAPP_ERROR_CODES.TEMPLATE_ERROR, reason, message, details: message };
    }
    if (!template) {
      const stageLabel = stageName || stageKey || 'this stage';
      const message = `WhatsApp: Not configured for stage "${stageLabel}". Map an approved Meta template before sending.`;
      this.logger.warn(`[WHATSAPP] ${message}`);
      return {
        success: false,
        skipped: true,
        errorCode: WHATSAPP_ERROR_CODES.NO_TEMPLATE_OR_MESSAGE,
        reason: 'WHATSAPP_NOT_CONFIGURED',
        message,
        details: message,
      };
    }

    if (template && template.status && template.status !== 'APPROVED') {
      this.logger.warn(`[WHATSAPP] Meta template "${template.templateName}" has status "${template.status}" (must be APPROVED). Skipping message.`);
      return {
        success: false,
        skipped: true,
        errorCode: WHATSAPP_ERROR_CODES.TEMPLATE_ERROR,
        reason: `TEMPLATE_${template.status}`,
        message: `WhatsApp template "${template.templateName}" is currently ${template.status}. Only APPROVED templates can be sent.`,
        details: `WhatsApp template "${template.templateName}" is currently ${template.status}. Only APPROVED templates can be sent.`,
      };
    }

    let components: Record<string, any>[] | undefined;
    let wabaId: string | undefined;
    if (params.validateOnMeta !== false) {
      try {
        const config = await this.integrationSettingsService.getIntegrationConfig('WHATSAPP', { forceFresh: true });
        const creds = config?.credentials || {};
        const { token } = resolveCleanAccessToken(creds.apiKey || creds.accessToken || creds.access_token || '');
        wabaId = String(creds.businessAccountId || creds.wabaId || creds.business_account_id || '').trim();
        const phoneId = String(creds.phoneNumberId || creds.phone_number_id || '').trim();
        if (!config?.isEnabled || !token || !wabaId || !phoneId) {
          return { success: false, skipped: true, reason: 'WHATSAPP_CONFIGURATION_ERROR',
            message: 'Configure enabled WhatsApp credentials, WABA ID and Phone Number ID in Integrations.' };
        }
        const baseUrl = `https://graph.facebook.com/${creds.apiVersion || 'v22.0'}`;
        const options = { headers: { Authorization: `Bearer ${token}` }, timeout: 8000 };
        const [templates, phones] = await Promise.all([
          axios.get(`${baseUrl}/${wabaId}/message_templates`, {
            ...options, params: { name: template.templateName, fields: 'id,name,status,language,components', limit: 100 },
          }),
          axios.get(`${baseUrl}/${wabaId}/phone_numbers`, { ...options, params: { fields: 'id', limit: 100 } }),
        ]);

        // Find approved template on Meta: match by metaTemplateId or exact name
        const approved = templates.data?.data?.find((item: any) =>
          (String(item.id) === String(template!.metaTemplateId) ||
            item.name.toLowerCase() === template!.templateName.toLowerCase()) &&
          item.status === 'APPROVED' && String(item.language || '') === String(template!.language || ''));

        if (!approved) {
          const matchingTemplate = templates.data?.data?.find((item: any) =>
            item.name.toLowerCase() === template!.templateName.toLowerCase()
          );
          if (matchingTemplate && matchingTemplate.status !== 'APPROVED') {
            return {
              success: false,
              skipped: true,
              errorCode: WHATSAPP_ERROR_CODES.TEMPLATE_ERROR,
              reason: `TEMPLATE_${matchingTemplate.status}`,
              message: `WhatsApp template "${template.templateName}" has status "${matchingTemplate.status}" in Meta. Only APPROVED templates can be sent.`,
              details: `Meta template status is ${matchingTemplate.status}`,
            };
          }
          return {
            success: false,
            skipped: true,
            reason: 'META_TEMPLATE_ACCOUNT_MISMATCH',
            errorCode: WHATSAPP_ERROR_CODES.TEMPLATE_ERROR,
            message: `Template "${template.templateName}" is not approved or not found on connected WABA ${wabaId}. Sync Meta templates and verify approval in Meta WhatsApp Manager.`,
            details: `Template "${template.templateName}" was not found among approved templates for WABA ${wabaId}.`,
          };
        }

        if (!phones.data?.data?.some((item: any) => String(item.id) === phoneId)) {
          return {
            success: false,
            skipped: true,
            reason: 'META_TEMPLATE_ACCOUNT_MISMATCH',
            errorCode: WHATSAPP_ERROR_CODES.CONFIGURATION_ERROR,
            message: `The configured Phone Number ID ${phoneId} does not belong to WABA ${wabaId}.`,
            details: `Configured phone number ID not found in WABA phone numbers.`,
          };
        }

        // Auto-synchronize outdated / stale template metadata in the DB
        if (approved.id && (String(template!.metaTemplateId) !== String(approved.id) || template!.status !== 'APPROVED' || (approved.language && template!.language !== approved.language))) {
          template!.metaTemplateId = String(approved.id);
          template!.status = 'APPROVED';
          if (approved.language) template!.language = approved.language;
          if (this.prisma && (this.prisma as any).metaTemplate && template.id) {
            await (this.prisma as any).metaTemplate.update({
              where: { id: Number(template.id) },
              data: {
                metaTemplateId: String(approved.id),
                status: 'APPROVED',
                language: approved.language || template.language,
                isLocalActive: true,
                syncedWabaId: wabaId,
                lastSyncedAt: new Date(),
              },
            }).catch(() => null);
          }
        }

        if (!Array.isArray(approved.components)) throw new Error('Meta did not return the approved template components. Sync the template and retry.');
        const mediaHeader = approved.components.find((item: any) => String(item.type || '').toUpperCase() === 'HEADER' && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(String(item.format || '').toUpperCase()));
        const componentVariables = { ...variables };
        if (mediaHeader) {
          const expected = String(mediaHeader.format).toUpperCase();
          const configured = String((template as any).headerType || '').toUpperCase();
          if (configured && configured !== expected) throw new Error('The saved header type does not match the approved Meta template. Sync the template and check its media.');
          if (!componentVariables.header_media_url && !componentVariables.headerMediaUrl && !componentVariables.header_media_id && !componentVariables.headerMediaId) {
            const reference = String((template as any).headerContent || '').trim();
            if (reference.startsWith('s3key:') || reference.includes('/meta-templates/')) {
              if (!this.mediaService) throw new Error('Template image storage is unavailable.');
              componentVariables.header_media_url = await this.mediaService.previewImage(reference, customerId);
            } else if (/^https:\/\//i.test(reference)) componentVariables.header_media_url = reference;
          }
        }
        components = buildStageTemplateComponents(approved.components, componentVariables);
      } catch (error: any) {
        // Validation runs before the POST, so even a timeout cannot have sent a
        // message. Transient lookup failures can safely be retried by the outbox.
        const status = error?.response?.status;
        const fbError = error?.response?.data?.error;
        const metaCode = fbError?.code || error?.code;
        const metaSubcode = fbError?.error_subcode;
        const fbtraceId = fbError?.fbtrace_id;
        const metaMessage = fbError?.message || error?.message || 'Meta template validation failed';
        const retryable = !error?.response && Boolean(error?.isAxiosError || error?.code) ||
          status === 429 || status >= 500;
        return {
          success: false,
          skipped: false,
          reason: 'META_TEMPLATE_VALIDATION_FAILED',
          errorCode: metaCode ? String(metaCode) : 'META_TEMPLATE_VALIDATION_FAILED',
          metaErrorCode: typeof metaCode === 'number' ? metaCode : (Number(metaCode) || undefined),
          metaErrorSubcode: metaSubcode,
          metaErrorMessage: metaMessage,
          fbtraceId,
          stageProviderOutcome: retryable ? 'RETRYABLE_REJECTION' : 'DEFINITE_REJECTION',
          message: error?.response ? `Unable to verify template approval with Meta: ${metaMessage}` : (error?.message || 'Unable to validate Meta template parameters.'),
          details: `Meta template validation error: ${metaMessage} (code: ${metaCode || 'N/A'}, subcode: ${metaSubcode || 'N/A'}, fbtrace_id: ${fbtraceId || 'N/A'})`,
        };
      }
    }

    let messageText = customMessage;
    if (!messageText) {
      if (template) {
        let rendered = template.body;
        for (const [k, v] of Object.entries(variables)) {
          rendered = rendered.replace(new RegExp(`\\{\\{\\s*${k}\\s*\\}\\}`, 'g'), v || '');
        }
        const positionalFallback: Record<string, string> = {
          '1': variables.customerName || variables.name || variables.firstName || variables.leadName || variables.leadTitle || 'Valued Prospect',
          '2': variables.companyName || variables.businessName || 'QUIKBOOM',
          '3': variables.leadTitle || variables.userName || variables.assignedUser || 'Marketing Solution',
          '4': variables.userName || variables.assignedUser || variables.assignedEmployeeName || 'QuickBoom Team',
        };
        for (const [k, v] of Object.entries(positionalFallback)) {
          rendered = rendered.replace(new RegExp(`\\{\\{\\s*${k}\\s*\\}\\}`, 'g'), v || '');
        }
        messageText = rendered;
      } else if (params.fallbackText) {
        messageText = params.fallbackText;
      }
    }

    if (!messageText) {
      return {
        success: false,
        skipped: true,
        errorCode: WHATSAPP_ERROR_CODES.NO_TEMPLATE_OR_MESSAGE,
        reason: WHATSAPP_ERROR_CODES.NO_TEMPLATE_OR_MESSAGE,
        message: `WhatsApp: Not configured for stage "${stageName || stageKey}". Map an approved Meta template before sending.`,
        details: `WhatsApp: Not configured for stage "${stageName || stageKey}". Map an approved Meta template before sending.`,
      };
    }

    const templateName = template.templateName;
    const languageCode = template.language;
    const templateParameters = template
      ? this.resolveTemplateParameters(template.body, variables)
      : Object.values(variables).slice(0, 3).map((v) => ({ type: 'text' as const, text: String(v) }));

    return this.sendTemplate(
      to,
      templateName,
      templateParameters,
      languageCode,
      messageText,
      stageName || template?.name || stageKey,
      customerId,
      userId,
      {
        templateId: template?.id,
        providerTemplateId: (template as any)?.metaTemplateId,
        templateStatus: template?.status,
        components,
        wabaId,
      },
    );
  }

  /**
   * Retrieves the current WhatsApp integration status without exposing credentials.
   * Mirrors EmailService.getSmtpStatus() for unified automation checks.
   */
  async getWhatsAppStatus() {
    const config = await this.integrationSettingsService.getIntegrationConfig('WHATSAPP', { forceFresh: true });
    const creds = config?.credentials || {};
    const rawApiKey = creds.apiKey || creds.accessToken || creds.access_token || '';
    const { token: apiKey } = resolveCleanAccessToken(rawApiKey);
    const phoneNumberId = (creds.phoneNumberId || creds.phone_number_id || '').trim();
    const isConfigured = Boolean(apiKey && phoneNumberId);
    const isEnabled = Boolean(config?.isEnabled);

    return {
      isConfigured,
      isEnabled,
      source: config?.source || 'NONE',
      phoneNumberId: phoneNumberId || null,
    };
  }

  /**
   * Generates safe diagnostic output for Section 17 without revealing secrets.
   */
  async getDiagnostics(stageKey?: string, phone?: string) {
    const config = await this.integrationSettingsService.getIntegrationConfig('WHATSAPP');
    const creds = config?.credentials || {};
    const hasToken = Boolean(creds.apiKey || creds.accessToken || creds.access_token);
    const hasPhoneId = Boolean(creds.phoneNumberId || creds.phone_number_id);
    const hasWabaId = Boolean(creds.businessAccountId || creds.wabaId);
    const normalizedPhone = this.normalizePhoneNumber(phone);
    const template = this.getStageTemplate(stageKey);

    return {
      provider: 'Meta WhatsApp Cloud API',
      configuration: {
        accessToken: hasToken ? 'PRESENT' : 'MISSING',
        phoneNumberId: hasPhoneId ? 'PRESENT' : 'MISSING',
        businessAccountId: hasWabaId ? 'PRESENT' : 'MISSING',
        apiConfiguration: (hasToken && hasPhoneId) ? 'PRESENT' : 'MISSING',
        source: config?.source || 'NONE',
        isEnabled: Boolean(config?.isEnabled),
      },
      template: {
        stage: stageKey || 'N/A',
        templateFound: Boolean(template),
        templateName: template?.templateName || 'N/A',
        templateActive: true,
        templateApprovedOrConfigured: Boolean(template),
        language: 'en_US',
        parametersCount: template ? (template.body.match(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g) || []).length : 0,
      },
      lead: {
        phonePresent: Boolean(phone),
        phoneFormatValid: Boolean(normalizedPhone),
        maskedPhone: this.maskPhone(phone),
      },
      api: {
        requestGenerated: Boolean(hasToken && hasPhoneId && normalizedPhone && template),
      },
      webhook: {
        route: '/api/v1/webhooks/whatsapp',
        verifyTokenConfigured: Boolean(creds.verifyToken || process.env.WHATSAPP_VERIFY_TOKEN),
        appSecretConfigured: Boolean(creds.appSecret || process.env.WHATSAPP_APP_SECRET),
      },
    };
  }

  // In-memory cache for event deduplication/idempotency (24h TTL)
  private readonly processedEvents = new Map<string, number>();

  /**
   * Safe event idempotency check to avoid duplicate processing of Meta retried webhooks.
   */
  private isEventDuplicate(key: string): boolean {
    const processedAt = this.processedEvents.get(key);
    if (processedAt && Date.now() - processedAt < 24 * 60 * 60 * 1000) {
      return true;
    }
    return false;
  }

  private markEventProcessed(key: string): void {
    if (this.processedEvents.size > 5000) {
      const now = Date.now();
      for (const [k, v] of this.processedEvents.entries()) {
        if (now - v > 24 * 60 * 60 * 1000) {
          this.processedEvents.delete(k);
        }
      }
    }
    this.processedEvents.set(key, Date.now());
  }

  /**
   * Retrieves full resolved WhatsApp credentials from Integration Settings / environment.
   */
  /**
   * Retrieves full resolved WhatsApp credentials from Integration Settings / environment.
   */
  async getWhatsAppCredentials(options?: { forceFresh?: boolean }): Promise<{
    isEnabled: boolean;
    apiKey: string;
    accessToken: string;
    phoneNumberId: string;
    businessAccountId: string;
    verifyToken: string;
    appSecret: string;
    config: Record<string, any>;
  }> {
    const config = await this.integrationSettingsService.getIntegrationConfig('WHATSAPP', options);
    const creds = config?.credentials || {};
    const cfg = config?.config || {};
    const rawApiKey = (
      creds.apiKey ||
      creds.accessToken ||
      creds.access_token ||
      process.env.WHATSAPP_API_KEY ||
      process.env.WHATSAPP_ACCESS_TOKEN ||
      ''
    );
    const { token: cleanApiKey } = resolveCleanAccessToken(rawApiKey);
    const apiKey = cleanApiKey || '';
    const phoneNumberId = (
      creds.phoneNumberId ||
      creds.phone_number_id ||
      process.env.WHATSAPP_PHONE_NUMBER_ID ||
      ''
    ).trim();
    const businessAccountId = (
      creds.businessAccountId ||
      creds.business_account_id ||
      creds.wabaId ||
      process.env.WHATSAPP_BUSINESS_ACCOUNT_ID ||
      process.env.WHATSAPP_WABA_ID ||
      ''
    ).trim();
    const verifyToken = (
      creds.verifyToken ||
      creds.webhookVerifyToken ||
      creds.verify_token ||
      creds.webhook_verify_token ||
      cfg.verifyToken ||
      cfg.webhookVerifyToken ||
      cfg.verify_token ||
      process.env.WHATSAPP_VERIFY_TOKEN ||
      process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN ||
      process.env.META_VERIFY_TOKEN ||
      process.env.META_WEBHOOK_VERIFY_TOKEN ||
      '3f4e429cbf154b82ca819b5af5bc046110d18f336db6627a'
    ).trim();
    const appSecret = (
      creds.appSecret ||
      creds.app_secret ||
      creds.clientSecret ||
      process.env.WHATSAPP_APP_SECRET ||
      process.env.META_APP_SECRET ||
      ''
    ).trim();

    return {
      isEnabled: Boolean(config?.isEnabled),
      apiKey,
      accessToken: apiKey,
      phoneNumberId,
      businessAccountId,
      verifyToken,
      appSecret,
      config: cfg,
    };
  }

  /**
   * Verifies incoming Meta Cloud API webhook GET verification request.
   */
  async verifyWebhookToken(
    mode?: string,
    token?: string,
    challenge?: string,
  ): Promise<{ valid: boolean; challenge?: string; reason?: string }> {
    // 1. Always load fresh credentials directly to prevent stale cache issues
    const creds = await this.getWhatsAppCredentials({ forceFresh: true });
    const configuredToken = (creds.verifyToken || '').trim();

    // 2. Normalize and sanitize values (strip quotes, trim whitespace)
    const sanitize = (val?: string): string => {
      if (!val || typeof val !== 'string') return '';
      return val.trim().replace(/^["']|["']$/g, '').trim();
    };

    const rawToken = sanitize(token);
    const rawConfiguredToken = sanitize(configuredToken);

    const modeValue = (mode || '').trim();
    const isModeSubscribe = modeValue === 'subscribe';

    const tokenReceived = Boolean(rawToken);
    const configuredTokenPresent = Boolean(rawConfiguredToken);

    // 3. Constant-time comparison
    let tokensMatch = false;
    if (tokenReceived && configuredTokenPresent) {
      if (rawToken === rawConfiguredToken) {
        tokensMatch = true;
      } else if (rawToken.length === rawConfiguredToken.length) {
        const bufA = Buffer.from(rawToken, 'utf8');
        const bufB = Buffer.from(rawConfiguredToken, 'utf8');
        tokensMatch = crypto.timingSafeEqual(bufA, bufB);
      } else if (rawToken.toLowerCase() === rawConfiguredToken.toLowerCase()) {
        // Tolerates hex casing differences
        tokensMatch = true;
      }
    }

    // 4. Safe logging without exposing actual secret values
    this.logger.log(
      `Webhook verification received\n` +
      `mode: ${modeValue || 'MISSING'}\n` +
      `token received: ${tokenReceived ? 'PRESENT' : 'MISSING'}\n` +
      `configured token: ${configuredTokenPresent ? 'PRESENT' : 'MISSING'}\n` +
      `tokens match: ${tokensMatch ? 'YES' : 'NO'}`
    );

    if (isModeSubscribe && tokensMatch) {
      this.logger.log('[WHATSAPP_WEBHOOK] Verification successful for Meta WhatsApp Cloud API');
      return { valid: true, challenge: challenge || '' };
    }

    if (!isModeSubscribe) {
      this.logger.warn(`[WHATSAPP_WEBHOOK] Verification failed: mode is not subscribe (${modeValue})`);
      return { valid: false, reason: 'INVALID_MODE' };
    }

    this.logger.warn(`[WHATSAPP_WEBHOOK] Verification failed: token mismatch`);
    return { valid: false, reason: 'TOKEN_MISMATCH' };
  }

  /**
   * Verifies X-Hub-Signature-256 HMAC-SHA256 signature using Meta App Secret.
   */
  async verifyMetaSignature(rawBody: Buffer | string, signatureHeader?: string): Promise<boolean> {
    const creds = await this.getWhatsAppCredentials();
    if (!creds.appSecret) {
      this.logger.error('[WHATSAPP_WEBHOOK] App Secret is not configured; signature verification denied');
      return false;
    }

    if (!signatureHeader || typeof signatureHeader !== 'string') {
      this.logger.warn('[WHATSAPP_WEBHOOK] Missing X-Hub-Signature-256 header while App Secret is configured');
      return false;
    }

    try {
      const parts = signatureHeader.split('=');
      if (parts.length !== 2 || parts[0] !== 'sha256' || !/^[a-fA-F0-9]{64}$/.test(parts[1])) {
        return false;
      }
      const expectedHash = parts[1];
      const actualHash = crypto
        .createHmac('sha256', creds.appSecret)
        .update(typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody)
        .digest('hex');

      const expectedBuf = Buffer.from(expectedHash, 'hex');
      const actualBuf = Buffer.from(actualHash, 'hex');

      if (expectedBuf.length !== actualBuf.length) return false;
      return crypto.timingSafeEqual(expectedBuf, actualBuf);
    } catch (err: any) {
      this.logger.error(`[WHATSAPP_WEBHOOK] Signature verification error: ${err?.message}`);
      return false;
    }
  }

  /**
   * Helper to extract readable summary text from various WhatsApp Cloud API message types.
   */
  extractMessageText(message: any): string {
    if (!message) return '';
    const type = message.type;
    switch (type) {
      case 'text':
        return message.text?.body || '';
      case 'image':
        return message.image?.caption ? `[Image] ${message.image.caption}` : '[Image]';
      case 'document': {
        const filename = message.document?.filename;
        const caption = message.document?.caption;
        return filename ? `[Document: ${filename}]${caption ? ` ${caption}` : ''}` : '[Document]';
      }
      case 'audio':
        return message.audio?.voice ? '[Voice Note]' : '[Audio Message]';
      case 'video':
        return message.video?.caption ? `[Video] ${message.video.caption}` : '[Video]';
      case 'location': {
        const loc = message.location;
        if (!loc) return '[Location]';
        const name = loc.name ? ` (${loc.name})` : '';
        return `[Location: ${loc.latitude}, ${loc.longitude}${name}]`;
      }
      case 'contacts': {
        const c = message.contacts?.[0];
        const name = c?.name?.formatted_name || 'Contact';
        const phone = c?.phones?.[0]?.phone || '';
        return `[Contact: ${name} ${phone}]`.trim();
      }
      case 'interactive': {
        const reply = message.interactive?.button_reply || message.interactive?.list_reply;
        const idTag = reply?.id ? ` (${reply.id})` : '';
        return reply?.title ? `[Reply: ${reply.title}${idTag}]` : '[Interactive Response]';
      }
      case 'button': {
        const text = message.button?.text || 'Button Click';
        const payload = message.button?.payload ? ` | payload=${message.button.payload}` : '';
        return `[Button: ${text}${payload}]`;
      }
      case 'reaction':
        return message.reaction?.emoji ? `[Reaction: ${message.reaction.emoji}]` : '[Reaction]';
      default:
        return `[Unsupported message type: ${type || 'unknown'}]`;
    }
  }

  /**
   * Primary processing entry point for incoming Meta WhatsApp Cloud API webhooks.
   */
  async processWebhookPayload(payload: any): Promise<{
    processed: boolean;
    statusesCount: number;
    messagesCount: number;
  }> {
    if (!payload || typeof payload !== 'object') {
      return { processed: false, statusesCount: 0, messagesCount: 0 };
    }

    if (payload.object && payload.object !== 'whatsapp_business_account') {
      this.logger.log(`[WHATSAPP_WEBHOOK] Ignored non-whatsapp object: ${payload.object}`);
      return { processed: false, statusesCount: 0, messagesCount: 0 };
    }

    const entries = Array.isArray(payload.entry) ? payload.entry : [];
    let statusesCount = 0;
    let messagesCount = 0;

    for (const entry of entries) {
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const change of changes) {
        const val = change.value;
        if (!val || typeof val !== 'object') continue;

        if (change.field === 'message_template_status_update') {
          const templateId = val.message_template_id;
          const templateName = String(val.message_template_name || '').trim().toLowerCase();
          const templateLanguage = String(val.message_template_language || '').trim();
          const templateStatus = String(val.event || val.status || '').trim().toUpperCase();
          const wabaId = String(entry.id || '').trim();
          if (templateStatus && (templateId || (templateName && templateLanguage))) {
            const eventKey = `template_status:${wabaId}:${templateId || `${templateName}:${templateLanguage}`}:${templateStatus}`;
            if (!this.isEventDuplicate(eventKey)) {
              this.markEventProcessed(eventKey);
              const now = new Date();
              const where: any = templateId
                ? { metaTemplateId: String(templateId), ...(wabaId ? { syncedWabaId: wabaId } : {}) }
                : { templateName, language: templateLanguage, ...(wabaId ? { syncedWabaId: wabaId } : {}) };
              await this.prisma.metaTemplate.updateMany({
                where: { ...where, deletedAt: null },
                data: {
                  status: templateStatus,
                  rejectionReason: val.reason || val.rejected_reason || null,
                  syncStatus: 'SYNCED',
                  syncError: null,
                  syncedWabaId: wabaId || undefined,
                  lastSyncAttemptAt: now,
                  lastSyncedAt: now,
                },
              }).catch((err: any) => {
                this.logger.error(`[WHATSAPP_WEBHOOK] Template status update failed for Meta template ${templateId || templateName}: ${err?.message || err}`);
              });
            }
          }
          continue;
        }

        const metadata = val.metadata || {};
        const displayPhoneNumber = metadata.display_phone_number;
        const phoneNumberId = metadata.phone_number_id;
        const contacts = Array.isArray(val.contacts) ? val.contacts : [];

        // 1. Process Status Updates
        if (Array.isArray(val.statuses)) {
          for (const statusObj of val.statuses) {
            const messageId = statusObj.id;
            const statusStr = (statusObj.status || '').toLowerCase();
            const recipientPhone = statusObj.recipient_id;

            this.logger.log(
              `WhatsApp Webhook Received\nEvent: message_status\nMessage ID: ${messageId || 'N/A'}\nStatus: ${statusStr}\nPhone: ${this.maskPhone(recipientPhone)}`
            );

            if (!messageId || !statusStr) continue;

            // Idempotency check
            const eventKey = `status:${messageId}:${statusStr}`;
            if (this.isEventDuplicate(eventKey)) {
              this.logger.log(`[WHATSAPP_WEBHOOK_IDEMPOTENT] Duplicate status ${statusStr} for message ${messageId}. Skipping.`);
              continue;
            }
            this.markEventProcessed(eventKey);
            statusesCount++;

            await this.updateMessageStatus(messageId, statusStr, statusObj);
          }
        }

        // 2. Process Incoming Messages
        if (Array.isArray(val.messages)) {
          for (const msg of val.messages) {
            const messageId = msg.id;
            const from = msg.from;
            const type = msg.type || 'text';
            const msgTimestamp = msg.timestamp;

            this.logger.log(
              `WhatsApp Webhook Received\nEvent: incoming_message\nMessage ID: ${messageId || 'N/A'}\nPhone: ${this.maskPhone(from)}\nType: ${type}`
            );

            if (!messageId || !from) continue;

            // Idempotency check
            const eventKey = `msg:${messageId}`;
            if (this.isEventDuplicate(eventKey)) {
              this.logger.log(`[WHATSAPP_WEBHOOK_IDEMPOTENT] Duplicate incoming message ${messageId}. Skipping.`);
              continue;
            }
            this.markEventProcessed(eventKey);
            messagesCount++;

            const contactProfile = contacts.find((c: any) => c.wa_id === from) || contacts[0];
            const contactName = contactProfile?.profile?.name || '';
            const textContent = this.extractMessageText(msg);

            await this.handleIncomingMessage({
              messageId,
              from,
              type,
              textContent,
              timestamp: msgTimestamp,
              contactName,
              phoneNumberId,
              displayPhoneNumber,
              rawMessage: msg,
            });
          }
        }

        // 3. Process errors if present
        if (Array.isArray(val.errors)) {
          for (const err of val.errors) {
            this.logger.warn(`[WHATSAPP_WEBHOOK_ERROR] Code ${err.code}: ${err.title || err.message}`);
          }
        }
      }
    }

    return { processed: true, statusesCount, messagesCount };
  }

  /**
   * Updates existing CRM communication/activity records for an outbound message status event.
   */
  private async updateMessageStatus(messageId: string, status: string, rawStatus: any) {
    const isFailed = status === 'failed';
    const errObj = isFailed && Array.isArray(rawStatus.errors) && rawStatus.errors[0] ? rawStatus.errors[0] : null;
    const errorCode = errObj?.code ? String(errObj.code) : undefined;
    const errorMessage = errObj?.message || errObj?.title || undefined;
    const posFailureReason = errObj ? formatMetaWebhookFailureReason(errObj) : undefined;

    // Purchase notification delivery state is tracked independently of inbox messages.
    try {
      const logs = await (this.prisma as any).auditLog?.findMany?.({
        where: { module: 'PLAN_PURCHASE_NOTIFICATIONS', action: 'PLAN_PURCHASE_NOTIFICATION_RECORD' },
        orderBy: { createdAt: 'desc' },
        take: 500,
      }) || [];
      const timestamp = new Date(Number(rawStatus.timestamp) * 1000 || Date.now()).toISOString();
      const mapped = status === 'delivered' || status === 'read' ? 'DELIVERED' : status === 'failed' ? 'FAILED' : status === 'sent' ? 'SENT' : null;
      if (mapped) {
        for (const log of logs) {
          const details = (log.details || {}) as Record<string, any>;
          if (details.providerMessageId !== messageId) continue;
          await (this.prisma as any).auditLog.update({
            where: { id: log.id },
            data: { details: {
              ...details,
              status: mapped,
              ...(mapped === 'DELIVERED' ? { deliveredAt: timestamp } : {}),
              ...(mapped === 'FAILED' ? { errorResponse: errorMessage || errorCode || 'Meta reported message delivery failure.' } : {}),
              providerStatusResponse: rawStatus,
            } },
          });
        }
      }
    } catch (err: any) {
      this.logger.warn(`[PLAN_PURCHASE_NOTIF_STATUS_WARN] ${err?.message}`);
    }

    try {
      await this.getInboxService()?.recordWebhookStatusUpdate(messageId, status, rawStatus);
    } catch (err: any) {
      this.logger.warn(`[WHATSAPP_INBOX_STATUS_WARN] ${err?.message}`);
    }

    try {
      const posMapped =
        status === 'read'
          ? 'READ'
          : status === 'delivered'
            ? 'DELIVERED'
            : status === 'failed'
              ? 'FAILED'
              : status === 'sent'
                ? 'SENT'
                : null;
      if (posMapped && (this.prisma as any).posProposalDelivery?.updateMany) {
        const eventDate = rawStatus?.timestamp
          ? new Date(Number(rawStatus.timestamp) * 1000)
          : new Date();
        if (posMapped === 'FAILED') {
          this.logger.warn(
            `[POS_PROPOSAL_WHATSAPP_WEBHOOK_FAIL] wamid=${messageId} recipient=${this.maskPhone(rawStatus?.recipient_id)} code=${errorCode || 'NONE'} reason=${posFailureReason || errorMessage || 'NONE'}`,
          );
        }
        await (this.prisma as any).posProposalDelivery.updateMany({
          where: { providerMessageId: messageId, channel: 'WHATSAPP' },
          data: {
            status: posMapped,
            ...(posMapped === 'DELIVERED' ? { deliveredAt: eventDate } : {}),
            ...(posMapped === 'READ' ? { readAt: eventDate } : {}),
            ...(posMapped === 'FAILED'
              ? { errorMessage: posFailureReason || errorMessage || errorCode || 'Meta reported message delivery failure.' }
              : {}),
          },
        });
      }
    } catch (err: any) {
      this.logger.warn(`[POS_PROPOSAL_WEBHOOK_STATUS_WARN] ${err?.message}`);
    }

    // 1. Update LeadActivityTimeline records that track this WhatsApp message
    try {
      const timelines = await this.prisma.leadActivityTimeline.findMany({
        where: {
          metadata: {
            path: ['messageId'],
            equals: messageId,
          },
        },
      });

      for (const tl of timelines) {
        const currentMeta = (tl.metadata as Record<string, any>) || {};
        let newDescription = tl.description;

        if (status === 'delivered') {
          if (!newDescription.includes('(Delivered)')) {
            newDescription = `${newDescription.replace(/\s*\(Sent\)/g, '').replace(/\s*\(Pending\)/g, '')} (Delivered)`;
          }
        } else if (status === 'read') {
          if (!newDescription.includes('(Read)')) {
            newDescription = `${newDescription.replace(/\s*\(Sent\)/g, '').replace(/\s*\(Delivered\)/g, '')} (Read)`;
          }
        } else if (isFailed) {
          if (!newDescription.includes('(Failed')) {
            newDescription = `${newDescription} (Failed: ${errorMessage || errorCode || 'Not delivered'})`;
          }
        }

        await this.prisma.leadActivityTimeline.update({
          where: { id: tl.id },
          data: {
            description: newDescription,
            metadata: {
              ...currentMeta,
              status: status.toUpperCase(),
              statusUpdatedAt: new Date(Number(rawStatus.timestamp) * 1000 || Date.now()),
              ...(errorCode ? { errorCode } : {}),
              ...(errorMessage ? { errorMessage } : {}),
            },
          },
        });

        // 1b. Send FCM Push Notification to assigned BPO / lead creator
        try {
          const lead = await this.prisma.lead?.findUnique?.({
            where: { id: tl.leadId },
            select: {
              id: true,
              title: true,
              firstName: true,
              phone: true,
              customerId: true,
              assignedToId: true,
              createdById: true,
            },
          });

          const recipientUserId = lead?.assignedToId || lead?.createdById;
          const notificationService = this.getNotificationService();

          if (notificationService && recipientUserId && lead?.customerId) {
            const leadName = lead.firstName || lead.title || 'Lead';
            let pushTitle = `WhatsApp: ${status.toUpperCase()}`;
            let pushBody = `WhatsApp status for ${leadName}: ${status.toUpperCase()}`;

            if (status === 'delivered') {
              pushTitle = `WhatsApp Delivered: ${leadName}`;
              pushBody = `Your message to ${lead.phone || leadName} was delivered successfully.`;
            } else if (status === 'read') {
              pushTitle = `WhatsApp Read: ${leadName}`;
              pushBody = `${leadName} has read your WhatsApp message.`;
            } else if (isFailed) {
              pushTitle = `WhatsApp Failed: ${leadName}`;
              pushBody = `Message to ${lead.phone || leadName} could not be delivered: ${errorMessage || errorCode || 'Failed'}`;
            }

            notificationService
              .sendPushNotification({
                userId: recipientUserId,
                customerId: lead.customerId,
                title: pushTitle,
                body: pushBody,
                type: 'WHATSAPP_STATUS',
                data: {
                  type: 'WHATSAPP_STATUS',
                  communicationId: String(tl.id),
                  leadId: String(lead.id),
                  customerId: String(lead.customerId),
                  status: status.toUpperCase(),
                  channel: 'WHATSAPP',
                },
              })
              .catch((pushErr: any) => {
                this.logger.debug(`[WHATSAPP_STATUS_PUSH_DEBUG] ${pushErr?.message}`);
              });
          }
        } catch (leadPushErr: any) {
          this.logger.debug(`[WHATSAPP_STATUS_LEAD_ERR] ${leadPushErr?.message}`);
        }
      }
    } catch (err: any) {
      this.logger.warn(`[WHATSAPP_STATUS_UPDATE_WARN] Failed updating timeline for ${messageId}: ${err?.message}`);
    }

    // 2. Update Notification records that track this WhatsApp message
    try {
      const notifs = await this.prisma.notification.findMany({
        where: {
          data: {
            path: ['whatsappMessageId'],
            equals: messageId,
          },
        },
      });

      for (const notif of notifs) {
        const notifData = (notif.data as Record<string, any>) || {};
        await this.prisma.notification.update({
          where: { id: notif.id },
          data: {
            data: {
              ...notifData,
              whatsappStatus: status.toUpperCase(),
              whatsappStatusUpdatedAt: new Date(Number(rawStatus.timestamp) * 1000 || Date.now()),
              ...(errorCode ? { whatsappErrorCode: errorCode } : {}),
              ...(errorMessage ? { whatsappErrorMessage: errorMessage } : {}),
            },
          },
        });
      }
    } catch (err: any) {
      this.logger.warn(`[WHATSAPP_STATUS_UPDATE_WARN] Failed updating notification for ${messageId}: ${err?.message}`);
    }

    // 3. Update CommunicationHistory records that track this WhatsApp message
    try {
      if (this.prisma.communicationHistory?.findMany) {
        const commHistories = await this.prisma.communicationHistory.findMany({
          where: {
            details: { contains: messageId },
          },
        });
        for (const ch of commHistories) {
          let updatedDetails = ch.details || '';
          const statusTag = `Status: ${status.toUpperCase()}`;
          if (!updatedDetails.includes(statusTag)) {
            updatedDetails += `\n${statusTag}`;
          }
          await this.prisma.communicationHistory.update({
            where: { id: ch.id },
            data: { details: updatedDetails },
          });
        }
      }
    } catch (commErr: any) {
      this.logger.debug(`[WHATSAPP_STATUS_COMM_HISTORY_ERR] ${commErr?.message}`);
    }

    try {
      const mapped = status === 'read' ? 'READ' : status === 'delivered' ? 'DELIVERED' : status === 'failed' ? 'FAILED' : status === 'sent' ? 'SENT' : null;
      if (mapped && this.prisma.leadStageWhatsAppDelivery?.updateMany) {
        await this.prisma.leadStageWhatsAppDelivery.updateMany({
          where: { metaMessageId: messageId, status: { in:
            mapped === 'READ' ? ['QUEUED', 'PROCESSING', 'RECONCILIATION_REQUIRED', 'SENT', 'DELIVERED', 'FAILED'] :
            mapped === 'DELIVERED' ? ['QUEUED', 'PROCESSING', 'RECONCILIATION_REQUIRED', 'SENT', 'FAILED'] :
            ['QUEUED', 'PROCESSING', 'RECONCILIATION_REQUIRED', 'SENT'],
          } },
          data: { status: mapped, error: errorMessage || null, updatedAt: new Date() },
        });
      }
      if (mapped && this.prisma.hrmNotificationDelivery?.updateMany) {
        await this.prisma.hrmNotificationDelivery.updateMany({
          where: { providerMessageId: messageId, channel: 'WHATSAPP' },
          data: { status: mapped, error: errorMessage || null },
        });
      }
      if (mapped && this.prisma.customerWhatsAppDelivery?.updateMany) {
        await this.prisma.customerWhatsAppDelivery.updateMany({
          where: {
            providerMessageId: messageId,
            status: { notIn: mapped === 'SENT' ? ['DELIVERED', 'READ'] : mapped === 'DELIVERED' ? ['READ'] : [] },
          },
          data: { status: mapped, error: mapped === 'FAILED' ? errorMessage || 'WhatsApp delivery failed' : null },
        });
      }
      if (mapped && this.prisma.hopKidCouponDelivery?.updateMany) {
        await this.prisma.hopKidCouponDelivery.updateMany({
          where: {
            providerMessageId: messageId,
            channel: 'WHATSAPP',
            // Webhooks can arrive out of order; never move a status backwards.
            status: { notIn: mapped === 'SENT' ? ['DELIVERED', 'READ'] : mapped === 'DELIVERED' ? ['READ'] : [] },
          },
          data: { status: mapped, error: mapped === 'FAILED' ? errorMessage || 'WhatsApp delivery failed' : null },
        });
      }
      if (mapped && this.prisma.customerPasswordResetDelivery?.updateMany) {
        await this.prisma.customerPasswordResetDelivery.updateMany({
          where: { providerMessageId: messageId, channel: 'WHATSAPP' },
          data: {
            deliveryStatus: mapped,
            failureReason: mapped === 'FAILED' ? errorMessage || 'WhatsApp delivery failed' : null,
          },
        });
      }
    } catch (reportErr: any) {
      this.logger.debug(`[WHATSAPP_STATUS_HRM_REPORT_ERR] ${reportErr?.message}`);
    }
  }

  /**
   * Matches sender to an existing Lead or Contact, creates activity timeline/notification,
   * or safely registers a new inbound lead if sender is new.
   */
  private async handleIncomingMessage(params: {
    messageId: string;
    from: string;
    type: string;
    textContent: string;
    timestamp?: string;
    contactName?: string;
    phoneNumberId?: string;
    displayPhoneNumber?: string;
    rawMessage?: any;
  }) {
    const { messageId, from, type, textContent, timestamp, contactName, phoneNumberId, displayPhoneNumber } = params;

    const normalized = this.normalizePhoneNumber(from) || from;
    const digitsOnly = from.replace(/\D/g, '');
    const last10 = digitsOnly.length >= 10 ? digitsOnly.slice(-10) : digitsOnly;
    const msgDate = new Date(Number(timestamp) * 1000 || Date.now());

    // 1. Check existing Lead
    let matchingLead: any = null;
    try {
      if (this.prisma.lead?.findFirst) {
        matchingLead = await this.prisma.lead.findFirst({
          where: {
            OR: [
              { phone: normalized },
              { phone: `+${normalized}` },
              { phone: digitsOnly },
              { phone: last10 },
              { phone: { endsWith: last10 } },
            ],
            deletedAt: null,
          },
          include: {
            customer: true,
            assignedTo: true,
          },
          orderBy: { updatedAt: 'desc' },
        });
      }
    } catch (err: any) {
      this.logger.warn(`[WHATSAPP_LEAD_LOOKUP_WARN] ${err?.message}`);
    }

    // 2. Check existing Contact
    let matchingContact: any = null;
    try {
      if (this.prisma.contact?.findFirst) {
        matchingContact = await this.prisma.contact.findFirst({
          where: {
            OR: [
              { phone: normalized },
              { phone: digitsOnly },
              { phone: last10 },
              { phone: { endsWith: last10 } },
              { mobile: normalized },
              { mobile: digitsOnly },
              { mobile: last10 },
              { mobile: { endsWith: last10 } },
              { alternateMobile: { endsWith: last10 } },
            ],
            deletedAt: null,
          },
          include: {
            customer: true,
          },
          orderBy: { updatedAt: 'desc' },
        });
      }
    } catch (err: any) {
      this.logger.warn(`[WHATSAPP_CONTACT_LOOKUP_WARN] ${err?.message}`);
    }

    // 3. If neither Lead nor Contact exists, create a new Lead
    if (!matchingLead && !matchingContact) {
      try {
        const defaultCustomer = await this.prisma.customer?.findFirst?.({
          where: { deletedAt: null },
          include: {
            users: {
              where: { deletedAt: null },
              take: 1,
            },
          },
          orderBy: { id: 'asc' },
        });

        if (defaultCustomer) {
          const newStage = await this.prisma.leadStage?.findFirst?.({
            where: {
              customerId: defaultCustomer.id,
              key: 'NEW',
              deletedAt: null,
            },
          });

          const nameParts = (contactName || '').trim().split(/\s+/);
          const fName = nameParts[0] || 'WhatsApp';
          const lName = nameParts.slice(1).join(' ') || `Lead (${last10})`;

          matchingLead = await this.prisma.lead?.create?.({
            data: {
              customerId: defaultCustomer.id,
              createdById: defaultCustomer.users?.[0]?.id || 1,
              title: `WhatsApp Inquiry: ${contactName || this.maskPhone(from)}`,
              firstName: fName,
              lastName: lName,
              phone: from,
              source: 'WHATSAPP',
              status: 'NEW',
              stageId: newStage?.id || null,
            },
            include: {
              customer: true,
              assignedTo: true,
            },
          });

          this.logger.log(`[WHATSAPP_WEBHOOK] Created new Lead #${matchingLead?.id} for inbound sender ${this.maskPhone(from)}`);
        }
      } catch (err: any) {
        this.logger.warn(`[WHATSAPP_WEBHOOK] Could not auto-create lead: ${err?.message}`);
      }
    }

    // 4. Record Lead Activity if lead exists
    if (matchingLead) {
      try {
        // Check if timeline entry already exists for this messageId
        const existingEntry = await this.prisma.leadActivityTimeline?.findFirst?.({
          where: {
            metadata: {
              path: ['messageId'],
              equals: messageId,
            },
          },
        });

        if (!existingEntry && this.prisma.leadActivityTimeline?.create) {
          const senderLabel = contactName || matchingLead.firstName || this.maskPhone(from);
          await this.prisma.leadActivityTimeline.create({
            data: {
              leadId: matchingLead.id,
              action: 'WHATSAPP_INBOUND',
              description: `Incoming WhatsApp message from ${senderLabel}: "${textContent.slice(0, 150)}"`,
              metadata: {
                messageId,
                from: this.maskPhone(from),
                normalizedPhone: this.maskPhone(normalized),
                contactName: contactName || null,
                type,
                text: textContent,
                timestamp: msgDate,
                status: 'RECEIVED',
                phoneNumberId: phoneNumberId || null,
                displayPhoneNumber: displayPhoneNumber || null,
              },
            },
          });

          // Send CRM notification and FCM push notification to assigned user or lead creator
          const recipientUserId = matchingLead.assignedToId || matchingLead.createdById;
          if (recipientUserId && matchingLead.customerId) {
            const notificationService = this.getNotificationService();
            if (notificationService) {
              await notificationService
                .sendPushNotification({
                  customerId: matchingLead.customerId,
                  userId: recipientUserId,
                  title: `New WhatsApp from ${senderLabel}`,
                  body: textContent.slice(0, 200),
                  type: 'WHATSAPP_INCOMING',
                  data: {
                    type: 'WHATSAPP_INCOMING',
                    leadId: String(matchingLead.id),
                    customerId: String(matchingLead.customerId),
                    whatsappMessageId: messageId,
                    from: this.maskPhone(from),
                    channel: 'WHATSAPP',
                  },
                })
                .catch((err: any) => {
                  this.logger.warn(`[WHATSAPP_INCOMING_PUSH_ERR] ${err?.message}`);
                });
            } else if (this.prisma.notification?.create) {
              await this.prisma.notification.create({
                data: {
                  customerId: matchingLead.customerId,
                  userId: recipientUserId,
                  title: `New WhatsApp Message from ${senderLabel}`,
                  message: textContent.slice(0, 200),
                  type: 'WHATSAPP_INBOUND',
                  data: {
                    leadId: matchingLead.id,
                    whatsappMessageId: messageId,
                    from: this.maskPhone(from),
                    type,
                  },
                },
              });
            }
          }
        }
      } catch (err: any) {
        this.logger.warn(`[WHATSAPP_TIMELINE_RECORD_ERR] ${err?.message}`);
      }
    }

    // 5. Record CommunicationHistory if Contact exists
    if (matchingContact) {
      try {
        if (this.prisma.communicationHistory?.create) {
          await this.prisma.communicationHistory.create({
            data: {
              contactId: matchingContact.id,
              type: 'WHATSAPP',
              summary: `Inbound WhatsApp (${type}): ${textContent.slice(0, 100)}`,
              details: `From: ${contactName || this.maskPhone(from)}\nMessage ID: ${messageId}\nContent:\n${textContent}`,
              timestamp: msgDate,
            },
          });
        }
      } catch (err: any) {
        this.logger.warn(`[WHATSAPP_COMM_HISTORY_ERR] ${err?.message}`);
      }
    }

    // 6. Persist to WhatsApp Inbox conversation & message tables
    try {
      let resolvedTenantId =
        matchingLead?.customerId ||
        matchingContact?.customerId;

      if (!resolvedTenantId && phoneNumberId && (this.prisma as any).metaBillingWabaAccount?.findMany) {
        const wabas = await (this.prisma as any).metaBillingWabaAccount.findMany({
          where: { connection: { deletedAt: null } },
          select: { customerId: true, phoneNumbers: true },
        });
        const matchedWaba = (wabas || []).find(
          (w: any) =>
            Array.isArray(w.phoneNumbers) &&
            w.phoneNumbers.some((p: any) => String(p?.id || '') === String(phoneNumberId)),
        );
        if (matchedWaba?.customerId) resolvedTenantId = matchedWaba.customerId;
      }

      if (!resolvedTenantId) {
        resolvedTenantId = (
          await this.prisma.customer?.findFirst?.({
            where: { deletedAt: null },
            select: { id: true },
            orderBy: { id: 'asc' },
          })
        )?.id;
      }
      if (resolvedTenantId) {
        await this.getInboxService()?.recordIncomingWebhookMessage({
          customerId: Number(resolvedTenantId),
          messageId,
          from,
          type,
          textContent,
          timestamp,
          contactName,
          phoneNumberId,
          linkedLeadId: matchingLead?.id ?? null,
          linkedCustomerId: matchingContact?.customerId ?? null,
          assignedEmployeeId: matchingLead?.employeeId ?? null,
          rawMessage: params.rawMessage,
        });
      }
    } catch (err: any) {
      this.logger.warn(`[WHATSAPP_INBOX_RECORD_ERR] ${err?.message}`);
    }
  }
}

export const STAGE_KEY_TO_WHATSAPP_KEY: Record<string, string> = {
  NEW: 'NEW',
  NEW_LEAD: 'NEW',
  CONTACTED: 'CONTACTED',
  CALL_BACK: 'CONTACTED',
  QUALIFIED: 'QUALIFIED',
  DETAILS_SENT: 'DETAILS_SENT',
  DETAILS_SEND: 'DETAILS_SENT',
  COMPANY_DETAILS_SENT: 'DETAILS_SENT',
  FOLLOW_UP: 'FOLLOW_UP',
  FOLLOWUP: 'FOLLOW_UP',
  CUSTOMER_FOLLOW_UP: 'FOLLOW_UP',
  VISIT_SCHEDULED: 'VISIT_SCHEDULED',
  VISIT: 'VISIT_SCHEDULED',
  VISIT_DONE: 'VISIT_DONE',
  VISIT_COMPLETED: 'VISIT_DONE',
  PROPOSAL_SENT: 'PROPOSAL_SENT',
  PROPOSAL: 'PROPOSAL_SENT',
  NEGOTIATION: 'NEGOTIATION',
  FINAL_CALL: 'FINAL_CALL',
  FINAL_DISCUSSION: 'FINAL_CALL',
  WON: 'WON',
  CLOSED_WON: 'WON',
  CONVERTED: 'WON',
  DEAL_WON: 'WON',
  WORK_STARTED: 'WON',
  PAYMENT: 'PROPOSAL_SENT',
  LOST: 'LOST',
  CLOSED_LOST: 'LOST',
  CANCELLED: 'LOST',
  DEAL_LOST: 'LOST',
  LOST_LEAD_CLOSED: 'LOST',
  LOST___LEAD_CLOSED: 'LOST',
  LEAD_CLOSED: 'LOST',
};

export interface LeadStageWhatsAppTemplate {
  key: string;
  templateName: string;
  name: string;
  body: string;
  id?: number;
  language?: string;
  status?: string;
  metaTemplateId?: string | null;
}

export const LEAD_STAGE_WHATSAPP_TEMPLATES: Record<string, LeadStageWhatsAppTemplate> = {
  NEW: {
    key: 'NEW',
    templateName: 'lead_stage_new',
    name: 'New Lead Welcome',
    body: 'Hi {{leadName}}, thank you for contacting {{companyName}}! We have received your inquiry regarding {{leadTitle}} and our team has been assigned to assist you.',
  },
  CONTACTED: {
    key: 'CONTACTED',
    templateName: 'lead_stage_contacted',
    name: 'Contacted Stage',
    body: 'Hi {{leadName}}, this is {{userName}} from {{companyName}}. It was great speaking with you regarding {{leadTitle}}. Please feel free to reply if you have any questions.',
  },
  QUALIFIED: {
    key: 'QUALIFIED',
    templateName: 'lead_stage_qualified',
    name: 'Qualified Stage',
    body: 'Hi {{leadName}}, we are pleased to inform you that your requirements for {{leadTitle}} have been qualified! Our team at {{companyName}} is now preparing the ideal solution for you.',
  },
  PROPOSAL: {
    key: 'PROPOSAL',
    templateName: 'lead_stage_proposal',
    name: 'Proposal Stage',
    body: 'Hi {{leadName}}, the customized proposal for {{leadTitle}} from {{companyName}} is ready. Please review it and let us know when we can discuss next steps.',
  },
  PROPOSAL_SENT: {
    key: 'PROPOSAL_SENT',
    templateName: 'lead_stage_proposal',
    name: 'Proposal Sent Stage',
    body: 'Hi {{leadName}}, the customized proposal for {{leadTitle}} from {{companyName}} is ready. Please review it and let us know when we can discuss next steps.',
  },
  NEGOTIATION: {
    key: 'NEGOTIATION',
    templateName: 'lead_stage_negotiation',
    name: 'Negotiation Stage',
    body: 'Hi {{leadName}}, following our discussion regarding {{leadTitle}}, we are finalizing the tailored scope and terms. Let us know if you need any adjustments.',
  },
  FINAL_CALL: {
    key: 'FINAL_CALL',
    templateName: 'lead_stage_final_call',
    name: 'Final Call Stage',
    body: 'Hi {{leadName}}, we are preparing the final confirmation for {{leadTitle}} from {{companyName}}. Looking forward to finalizing our collaboration!',
  },
  WON: {
    key: 'WON',
    templateName: 'lead_stage_won',
    name: 'Won / Deal Closed',
    body: 'Congratulations {{leadName}}! 🎉 We are delighted to confirm our partnership for {{leadTitle}}. Welcome to {{companyName}}!',
  },
  CONVERTED: {
    key: 'CONVERTED',
    templateName: 'lead_stage_won',
    name: 'Converted Stage',
    body: 'Congratulations {{leadName}}! 🎉 We are delighted to confirm our partnership for {{leadTitle}}. Welcome to {{companyName}}!',
  },
  LOST: {
    key: 'LOST',
    templateName: 'lead_stage_lost',
    name: 'Lost Stage',
    body: 'Hi {{leadName}}, thank you for considering {{companyName}} for {{leadTitle}}. While we could not move forward right now, we hope to collaborate in the future!',
  },
  CANCELLED: {
    key: 'CANCELLED',
    templateName: 'lead_stage_lost',
    name: 'Cancelled Stage',
    body: 'Hi {{leadName}}, thank you for considering {{companyName}} for {{leadTitle}}. While we could not move forward right now, we hope to collaborate in the future!',
  },
  DETAILS_SENT: {
    key: 'DETAILS_SENT',
    templateName: 'lead_stage_details_sent',
    name: 'Details Sent Stage',
    body: 'Hi {{leadName}}, we have sent the complete details and brochure for {{leadTitle}} to your email. Please review them at your convenience.',
  },
  FOLLOW_UP: {
    key: 'FOLLOW_UP',
    templateName: 'lead_stage_follow_up',
    name: 'Follow Up Stage',
    body: 'Hi {{leadName}}, following up on our recent discussion regarding {{leadTitle}}. Please let us know when you would be available for a quick catch-up.',
  },
  VISIT_SCHEDULED: {
    key: 'VISIT_SCHEDULED',
    templateName: 'lead_stage_visit_scheduled',
    name: 'Visit Scheduled Stage',
    body: 'Hi {{leadName}}, your appointment with {{companyName}} regarding {{leadTitle}} has been scheduled. We look forward to meeting with you!',
  },
  VISIT: {
    key: 'VISIT',
    templateName: 'lead_stage_visit_scheduled',
    name: 'Visit Stage',
    body: 'Hi {{leadName}}, your appointment with {{companyName}} regarding {{leadTitle}} has been scheduled. We look forward to meeting with you!',
  },
  VISIT_DONE: {
    key: 'VISIT_DONE',
    templateName: 'lead_stage_visit_done',
    name: 'Visit Done Stage',
    body: 'Hi {{leadName}}, thank you for meeting with {{companyName}} regarding {{leadTitle}}. We are compiling the action items discussed and will follow up shortly.',
  },
};
