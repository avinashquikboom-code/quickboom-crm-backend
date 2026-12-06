import { decryptSecret } from '../../common/utils/crypto.util';

export interface WhatsAppSendResult {
  success: boolean;
  stageProviderOutcome?: 'RETRYABLE_REJECTION' | 'DEFINITE_REJECTION' | 'AMBIGUOUS';
  provider?: string;
  messageId?: string;
  mediaId?: string;
  /** Machine-readable error code (e.g. WHATSAPP_AUTH_ERROR, WHATSAPP_PERMISSION_ERROR, etc.) */
  errorCode?: string;
  /** HTTP status code from Meta or local check */
  providerStatus?: number;
  /** Safe high-level user message */
  message?: string;
  /** Raw safe upstream error message from Meta (no tokens/secrets) */
  providerMessage?: string;
  /** Human-readable safe error details */
  details?: string;
  skipped?: boolean;
  skippedDuplicate?: boolean;
  /** Machine-readable reason code (same as errorCode, kept for backward compat) */
  reason?: string;
  /** Raw upstream HTTP status (for logging only) */
  error?: string;
  /** Meta Graph API error code (e.g. 132001) */
  metaErrorCode?: number;
  /** Meta Graph API error subcode */
  metaErrorSubcode?: number | string;
  /** Meta Graph API error type (e.g. OAuthException) */
  metaErrorType?: string;
  /** Meta Graph API error message */
  metaErrorMessage?: string;
  /** Meta Graph API fbtrace_id */
  fbtraceId?: string;
  providerResponse?: unknown;
}

/**
 * Resolves a template parameter tag against the variables map.
 * Supports:
 * 1. Direct key match: body_1, body_name, 1, customerName, etc.
 * 2. Positional parameters: {{1}}, {{2}}, {{3}}, {{4}}, {{5}} with standard CRM fallbacks.
 * 3. Semantic aliases for named variables: customer_name, lead_name, company_name, etc.
 * 4. Safe fallback to prevent throwing unhandled exceptions that break delivery.
 */
export function resolveTemplateVariableValue(
  tag: string,
  section: string,
  variables: Record<string, string>,
): string {
  if (!variables) return '';

  // 1. Exact section_tag match (e.g. body_1, body_customerName)
  const prefixedKey = `${section}_${tag}`;
  if (variables[prefixedKey] !== undefined && String(variables[prefixedKey]).trim() !== '') {
    return String(variables[prefixedKey]).trim();
  }

  // 2. Exact tag match (e.g. '1', 'customerName', 'companyName')
  if (variables[tag] !== undefined && String(variables[tag]).trim() !== '') {
    return String(variables[tag]).trim();
  }

  // 3. Case-insensitive & punctuation-insensitive match (e.g. customer_name -> customerName)
  const cleanTag = tag.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const [k, v] of Object.entries(variables)) {
    const cleanK = k.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (cleanK === cleanTag && v !== undefined && String(v).trim() !== '') {
      return String(v).trim();
    }
  }

  // 4. Positional parameter fallback ({{1}}, {{2}}, {{3}}, {{4}}, {{5}})
  if (/^\d+$/.test(tag)) {
    const num = Number(tag);
    if (num === 1) {
      return (
        variables.customerName ||
        variables.name ||
        variables.firstName ||
        variables.leadName ||
        variables.leadTitle ||
        'Valued Customer'
      ).trim();
    }
    if (num === 2) {
      return (variables.companyName || variables.businessName || 'QUIKBOOM').trim();
    }
    if (num === 3) {
      return (variables.stage || variables.leadTitle || variables.userName || 'Update').trim();
    }
    if (num === 4) {
      return (
        variables.assignedEmployeeName ||
        variables.userName ||
        variables.assignedUser ||
        'QuickBoom Team'
      ).trim();
    }
    if (num === 5) {
      return (variables.phone || variables.mobile || '').trim();
    }
  }

  // 5. Semantic alias resolution for common CRM parameters
  if (
    cleanTag.includes('customer') ||
    cleanTag.includes('leadname') ||
    cleanTag === 'name' ||
    cleanTag === 'firstname' ||
    cleanTag === 'prospect'
  ) {
    return (
      variables.customerName ||
      variables.name ||
      variables.firstName ||
      variables.leadName ||
      'Valued Customer'
    ).trim();
  }
  if (cleanTag.includes('company') || cleanTag.includes('business') || cleanTag === 'agency') {
    return (variables.companyName || variables.businessName || 'QUIKBOOM').trim();
  }
  if (cleanTag.includes('stage') || cleanTag === 'status') {
    return (variables.stage || 'Update').trim();
  }
  if (
    cleanTag.includes('user') ||
    cleanTag.includes('employee') ||
    cleanTag.includes('agent') ||
    cleanTag.includes('rep')
  ) {
    return (
      variables.assignedEmployeeName ||
      variables.userName ||
      variables.assignedUser ||
      'QuickBoom Team'
    ).trim();
  }
  if (cleanTag.includes('phone') || cleanTag.includes('mobile')) {
    return (variables.phone || variables.mobile || '').trim();
  }
  if (cleanTag.includes('email')) {
    return (variables.email || variables.assignedEmployeeEmail || '').trim();
  }
  if (cleanTag.includes('date')) {
    return (variables.nextFollowUpDate || variables.startDate || '').trim();
  }
  if (cleanTag.includes('time')) {
    return (variables.nextFollowUpTime || variables.startTime || '').trim();
  }

  // Safe non-empty fallback
  return '';
}

/** Build only parameters declared by the approved Meta component definitions. */
export function buildStageTemplateComponents(
  definitions: any[],
  variables: Record<string, string>,
): Record<string, any>[] {
  const textParameters = (text: string, section: string) => {
    const rawMatches = Array.from((text || '').matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g), (m) => m[1]);
    if (!rawMatches.length) return [];
    const tags = Array.from(new Set(rawMatches));
    if (tags.every((tag) => /^\d+$/.test(tag))) {
      tags.sort((a, b) => Number(a) - Number(b));
    }
    return tags.map((tag) => {
      const resolved = resolveTemplateVariableValue(tag, section, variables);
      // Meta Graph API requires non-empty string for each declared parameter
      const safeText = resolved && resolved.trim().length > 0 ? resolved.trim() : '-';
      return {
        type: 'text',
        text: safeText,
        ...(/^\d+$/.test(tag) ? {} : { parameter_name: tag }),
      };
    });
  };

  const components: Record<string, any>[] = [];
  for (const definition of (definitions || [])) {
    const type = String(definition.type || '').toUpperCase();
    if (type === 'BODY' || (type === 'HEADER' && definition.format === 'TEXT')) {
      const parameters = textParameters(definition.text, type.toLowerCase());
      if (parameters.length > 0) {
        components.push({ type: type.toLowerCase(), parameters });
      }
    } else if (type === 'HEADER' && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(String(definition.format || '').toUpperCase())) {
      const link = String(variables.header_media_url || variables.headerMediaUrl || '').trim();
      const id = String(variables.header_media_id || variables.headerMediaId || '').trim();
      if (id && !/^\d+$/.test(id)) throw new Error('The WhatsApp header media ID is invalid.');
      if (!id) {
        let valid = false;
        try { const url = new URL(link); valid = url.protocol === 'https:' && !url.username && !url.password; } catch { /* Invalid URL */ }
        if (!valid) throw new Error('The approved template requires a valid HTTPS header media URL or WhatsApp media ID.');
      }
      const mediaType = String(definition.format).toLowerCase();
      const mediaPayload: Record<string, any> = id ? { id } : { link };
      const docFilename = String(variables.header_filename || variables.headerFilename || '').trim();
      if (mediaType === 'document' && docFilename) {
        mediaPayload.filename = docFilename;
      }
      components.push({ type: 'header', parameters: [{ type: mediaType, [mediaType]: mediaPayload }] });
    } else if (type === 'BUTTONS') {
      for (const [index, button] of (definition.buttons || []).entries()) {
        const bType = String(button.type || '').toUpperCase();
        if (bType === 'URL' && button.url) {
          const parameters = textParameters(button.url, `button_${index}`);
          if (parameters.length > 0) {
            components.push({ type: 'button', sub_type: 'url', index: String(index), parameters });
          }
        } else if (bType === 'QUICK_REPLY') {
          const payload =
            variables[`button_${index}_payload`] ||
            variables[`quick_reply_${index}`] ||
            button.payload ||
            button.text;
          if (payload) {
            components.push({
              type: 'button',
              sub_type: 'quick_reply',
              index: String(index),
              parameters: [{ type: 'payload', payload: String(payload) }],
            });
          }
        } else if (bType === 'COPY_CODE') {
          const code =
            variables[`button_${index}_coupon_code`] ||
            variables.coupon_code ||
            variables.couponCode ||
            button.example ||
            button.sampleCode;
          if (code) {
            components.push({
              type: 'button',
              sub_type: 'copy_code',
              index: String(index),
              parameters: [{ type: 'coupon_code', coupon_code: String(code) }],
            });
          }
        } else if (bType === 'FLOW') {
          const flowToken = variables[`button_${index}_flow_token`] || variables.flow_token || `flow_${Date.now()}`;
          components.push({
            type: 'button',
            sub_type: 'flow',
            index: String(index),
            parameters: [
              {
                type: 'action',
                action: {
                  flow_token: String(flowToken),
                  ...(button.navigateScreen ? { flow_action_data: { screen: button.navigateScreen } } : {}),
                },
              },
            ],
          });
        } else if (bType === 'OTP') {
          const otp = variables.otp || variables.code || variables['1'];
          if (otp) {
            components.push({
              type: 'button',
              sub_type: 'url',
              index: String(index),
              parameters: [{ type: 'text', text: String(otp) }],
            });
          }
        } else if (bType === 'CATALOG') {
          const thumbId = variables.thumbnail_product_retailer_id || button.thumbnailProductRetailerId;
          if (thumbId) {
            components.push({
              type: 'button',
              sub_type: 'catalog',
              index: String(index),
              parameters: [{ type: 'action', action: { thumbnail_product_retailer_id: String(thumbId) } }],
            });
          }
        } else if (bType === 'MPM') {
          const thumbId = variables.thumbnail_product_retailer_id || button.thumbnailProductRetailerId;
          const sections = button.sections || [];
          if (thumbId || sections.length > 0) {
            components.push({
              type: 'button',
              sub_type: 'mpm',
              index: String(index),
              parameters: [
                {
                  type: 'action',
                  action: {
                    ...(thumbId ? { thumbnail_product_retailer_id: String(thumbId) } : {}),
                    ...(sections.length > 0 ? { sections } : {}),
                  },
                },
              ],
            });
          }
        }
      }
    }
  }
  return components;
}

/**
 * Typed error codes for WhatsApp send failures.
 * Use these for programmatic differentiation — never put human messages here.
 */
/**
 * Local seeds use ids such as `seed_lead_stage_details_sent` and were never created in Meta.
 */
export function isLocalPlaceholderTemplate(template?: {
  metaTemplateId?: string | null;
} | null): boolean {
  const metaId = String(template?.metaTemplateId || '').trim();
  return !metaId || metaId.startsWith('seed_');
}

/**
 * A template may be sent only when it was synced from Meta and is approved.
 */
export function isSendableMetaTemplate(template?: {
  status?: string | null;
  metaTemplateId?: string | null;
} | null): boolean {
  if (!template) return false;
  const status = String(template.status || '').toUpperCase();
  if (status !== 'APPROVED') return false;
  return !isLocalPlaceholderTemplate(template);
}

export const WHATSAPP_ERROR_CODES = {
  AUTH_ERROR: 'WHATSAPP_AUTH_ERROR',             // 401 / code 190 (Token expired or invalid)
  PERMISSION_ERROR: 'WHATSAPP_PERMISSION_ERROR',  // 403 / code 200-299 / code 10
  REQUEST_ERROR: 'WHATSAPP_REQUEST_ERROR',        // 400 (bad payload, missing fields)
  RESOURCE_ERROR: 'WHATSAPP_RESOURCE_ERROR',      // 404 (wrong Phone Number ID or WABA ID)
  TEMPLATE_ERROR: 'WHATSAPP_TEMPLATE_ERROR',      // 400 / code 132001 (template not found/inactive)
  WINDOW_EXPIRED: 'WHATSAPP_WINDOW_EXPIRED',      // 400 / code 131047 (24h customer window closed)
  RECIPIENT_NOT_ALLOWED: 'WHATSAPP_RECIPIENT_NOT_ALLOWED', // 400 / code 131030 (test number not allowlisted)
  MESSAGE_UNDELIVERABLE: 'WHATSAPP_MESSAGE_UNDELIVERABLE', // code 131026 (recipient undeliverable)
  RATE_LIMIT: 'WHATSAPP_RATE_LIMIT',              // 429
  PROVIDER_ERROR: 'WHATSAPP_PROVIDER_ERROR',      // 5xx
  NETWORK_ERROR: 'WHATSAPP_NETWORK_ERROR',        // timeout / ECONNREFUSED
  CONFIGURATION_ERROR: 'WHATSAPP_CONFIGURATION_ERROR', // Decrypt failed or missing creds
  UNKNOWN_ERROR: 'WHATSAPP_UNKNOWN_ERROR',
  // Backward compatibility aliases
  INVALID_REQUEST: 'WHATSAPP_REQUEST_ERROR',
  PHONE_NUMBER_ERROR: 'WHATSAPP_RESOURCE_ERROR',
  CREDENTIALS_MISSING: 'WHATSAPP_CONFIGURATION_ERROR',
  CREDENTIALS_DECRYPT_FAILURE: 'WHATSAPP_CONFIGURATION_ERROR',
  INTEGRATION_DISABLED: 'INTEGRATION_DISABLED',
  NO_PHONE: 'NO_PHONE',
  INVALID_PHONE: 'INVALID_PHONE',
  NO_TEMPLATE_OR_MESSAGE: 'NO_TEMPLATE_OR_MESSAGE',
} as const;

/** Masks sensitive access tokens for safe logging: EAAG****ABCD */
export function maskAccessToken(token?: string | null): string {
  if (!token) return 'MISSING';
  const clean = token.trim();
  if (clean.length <= 8) return '****';
  return `${clean.substring(0, 4)}****${clean.substring(clean.length - 4)}`;
}

/** Resolves, decrypts, and thoroughly normalizes a Meta WhatsApp access token */
export function resolveCleanAccessToken(rawToken: any): { token: string | null; error?: string } {
  if (!rawToken) {
    return { token: null, error: 'TOKEN_EMPTY' };
  }

  let token = rawToken;

  // 1. If an object was passed, extract the token string property
  if (typeof token === 'object' && token !== null) {
    token = token.accessToken || token.apiKey || token.access_token || token.token || '';
  }

  if (typeof token !== 'string') {
    return { token: null, error: 'TOKEN_EMPTY' };
  }

  token = token.trim();
  if (!token || token.length === 0) {
    return { token: null, error: 'TOKEN_EMPTY' };
  }

  // 2. Handle stringified JSON (e.g. '{"accessToken":"..."}' or '{"apiKey":"..."}')
  if (token.startsWith('{') && token.endsWith('}')) {
    try {
      const parsed = JSON.parse(token);
      token = (
        parsed.accessToken ||
        parsed.apiKey ||
        parsed.access_token ||
        parsed.token ||
        token
      ).trim();
    } catch {
      // not valid JSON, proceed with raw string
    }
  }

  // 3. Decrypt if encrypted with enc:v1:, handling potential double-encryption
  let decryptAttempts = 0;
  while (typeof token === 'string' && token.startsWith('enc:v1:') && decryptAttempts < 3) {
    decryptAttempts++;
    const decrypted = decryptSecret(token);
    if (!decrypted || decrypted === token) {
      break;
    }
    token = decrypted.trim();
  }

  if (!token || token.length === 0) {
    return { token: null, error: 'TOKEN_EMPTY' };
  }

  if (token === 'undefined' || token === 'null' || token === '[object Object]' || token.startsWith('enc:v1:')) {
    return { token: null, error: 'TOKEN_DECRYPT_FAILED' };
  }

  // 4. Repeatedly strip quotes, escaped quotes, 'Bearer ' prefixes, and trailing punctuation
  let prev = '';
  let cleanPasses = 0;
  while (token !== prev && cleanPasses < 5) {
    prev = token;
    cleanPasses++;
    token = token.trim()
      // Remove leading & trailing single/double/backtick/smart quotes
      .replace(/^["'`\u201C\u201D\u2018\u2019]+|["'`\u201C\u201D\u2018\u2019]+$/g, '')
      // Remove escaped quotes e.g. \"...\"
      .replace(/^[\\"'`]+|[\\"'`]+$/g, '')
      // Remove leading Bearer or bearer prefix (e.g. "Bearer ", "Bearer:", "bearer ")
      .replace(/^bearer[:\s]+/i, '')
      // Remove trailing semicolons or commas
      .replace(/[;,]+$/, '')
      .trim();
  }

  // 5. Strip all internal whitespace, line-breaks (\r, \n), tabs, and zero-width chars
  // Meta OAuth tokens are continuous Base64URL/alphanumeric strings without any whitespace
  token = token.replace(/[\r\n\t\s\u200B-\u200D\uFEFF]/g, '');

  if (!token || token.length === 0) {
    return { token: null, error: 'TOKEN_EMPTY' };
  }

  return { token };
}

/** Maps Meta API HTTP status + error code to a typed WhatsApp error code. */
export function classifyWhatsAppError(httpStatus?: number, metaCode?: string | number, metaType?: string, metaMessage?: string): string {
  const codeStr = metaCode ? String(metaCode) : '';
  const numCode = Number(metaCode);
  const msgLower = (metaMessage || '').toLowerCase();

  // 1. Genuine Authentication Failure: Meta error code 190 or HTTP 401
  // (NOTE: Meta returns type: "OAuthException" for almost ALL errors, so do NOT treat OAuthException alone as auth error!)
  if (codeStr === '190' || httpStatus === 401 || msgLower.includes('error validating access token') || msgLower.includes('session has expired')) {
    return WHATSAPP_ERROR_CODES.AUTH_ERROR;
  }

  // 2. 24-hour customer service window closed: Free-form text cannot be sent outside 24h window
  if (codeStr === '131047' || msgLower.includes('re-engagement message') || msgLower.includes('24 hours')) {
    return WHATSAPP_ERROR_CODES.WINDOW_EXPIRED;
  }

  // 3. Test recipient not allowlisted: In dev mode, recipient must be added in Meta Developer Portal
  if (codeStr === '131030' || msgLower.includes('recipient phone number not in allowed list')) {
    return WHATSAPP_ERROR_CODES.RECIPIENT_NOT_ALLOWED;
  }

  // 3b. Meta 131026: Message undeliverable (do not conflate with template or 24h window errors)
  if (codeStr === '131026') {
    return WHATSAPP_ERROR_CODES.MESSAGE_UNDELIVERABLE;
  }

  // 4. Template errors (132000-132016 or template text in message)
  if (
    codeStr === '132001' ||
    (!isNaN(numCode) && numCode >= 132000 && numCode <= 132016) ||
    msgLower.includes('template')
  ) {
    return WHATSAPP_ERROR_CODES.TEMPLATE_ERROR;
  }

  // 5. Permission errors (HTTP 403 or Meta codes 200-299, code 10, code 3)
  if (httpStatus === 403 || (!isNaN(numCode) && numCode >= 200 && numCode <= 299) || codeStr === '10' || codeStr === '3') {
    return WHATSAPP_ERROR_CODES.PERMISSION_ERROR;
  }

  // 6. Resource errors (HTTP 404 or Phone Number ID not found / unsupported object)
  if (httpStatus === 404 || msgLower.includes('does not exist') || msgLower.includes('unsupported get request') || msgLower.includes('unsupported post request')) {
    return WHATSAPP_ERROR_CODES.RESOURCE_ERROR;
  }

  // 7. Rate limiting (HTTP 429 or Meta code 130429, 4, 17)
  if (httpStatus === 429 || codeStr === '130429' || codeStr === '4' || codeStr === '17') {
    return WHATSAPP_ERROR_CODES.RATE_LIMIT;
  }

  // 8. Meta upstream provider/server errors (5xx)
  if (httpStatus && httpStatus >= 500) {
    return WHATSAPP_ERROR_CODES.PROVIDER_ERROR;
  }

  // 9. Bad request / invalid parameter errors (HTTP 400 or code 100)
  if (httpStatus === 400 || codeStr === '100') {
    return WHATSAPP_ERROR_CODES.REQUEST_ERROR;
  }

  return WHATSAPP_ERROR_CODES.UNKNOWN_ERROR;
}

/** Returns a safe user-facing message for a given error code. */
export function friendlyWhatsAppErrorMessage(errorCode: string, metaMessage?: string): string {
  switch (errorCode) {
    case WHATSAPP_ERROR_CODES.AUTH_ERROR: {
      const isCannotParse = metaMessage && (metaMessage.toLowerCase().includes('cannot parse') || metaMessage.toLowerCase().includes('malformed'));
      if (isCannotParse) {
        return `WhatsApp authentication failed: Meta could not parse the access token format (${metaMessage}). Please verify the token has no extra quotes or prefixes in Settings → Integrations → WhatsApp.`;
      }
      return 'WhatsApp authentication failed: Meta Access Token is invalid or expired (Meta Error 190). Please generate a permanent System User token in Meta Business Suite and update it in Settings → Integrations → WhatsApp.';
    }
    case WHATSAPP_ERROR_CODES.WINDOW_EXPIRED:
      return 'WhatsApp 24-hour service window closed: Free-form text messages can only be sent within 24 hours of a customer replying. To contact customers outside this 24-hour window, use an approved WhatsApp Message Template.';
    case WHATSAPP_ERROR_CODES.RECIPIENT_NOT_ALLOWED:
      return metaMessage ? `WhatsApp recipient rejected: ${metaMessage}. If using a Meta development number, the recipient number must be added to the allowed phone numbers list in Meta Developer Portal.` : 'WhatsApp recipient phone number is not allowed. In development mode, add this number to the allowed list in Meta Developer Portal.';
    case WHATSAPP_ERROR_CODES.MESSAGE_UNDELIVERABLE:
      return 'WhatsApp could not deliver this message. Please verify that the number is registered on WhatsApp, the recipient can receive messages, and their app is updated.';
    case WHATSAPP_ERROR_CODES.PERMISSION_ERROR:
      return metaMessage ? `WhatsApp permission denied (HTTP 403): ${metaMessage}. Check your Meta App permissions (whatsapp_business_messaging, whatsapp_business_management).` : 'WhatsApp access is not permitted for this account. Check your Meta App permissions.';
    case WHATSAPP_ERROR_CODES.REQUEST_ERROR:
      return metaMessage ? `WhatsApp rejected the message request: ${metaMessage}` : 'WhatsApp rejected the message request. Please check message configuration.';
    case WHATSAPP_ERROR_CODES.TEMPLATE_ERROR:
      return metaMessage ? `WhatsApp template error: ${metaMessage}` : 'WhatsApp template not found or not approved on Meta. Check your template status in Meta Business Manager.';
    case WHATSAPP_ERROR_CODES.RESOURCE_ERROR:
    case 'WHATSAPP_PHONE_NUMBER_ERROR':
      return metaMessage ? `WhatsApp resource error: ${metaMessage}. Verify the Phone Number ID in Settings → Integrations → WhatsApp.` : 'WhatsApp phone number configuration is invalid. Verify the Phone Number ID in Settings → Integrations → WhatsApp.';
    case WHATSAPP_ERROR_CODES.RATE_LIMIT:
      return 'WhatsApp rate limit reached. Please try again later.';
    case WHATSAPP_ERROR_CODES.PROVIDER_ERROR:
      return 'WhatsApp service returned an error. Please try again.';
    case WHATSAPP_ERROR_CODES.NETWORK_ERROR:
      return 'Could not reach Meta WhatsApp API. Check server network connectivity.';
    case WHATSAPP_ERROR_CODES.CONFIGURATION_ERROR:
      return 'WhatsApp configuration error: Access token or Phone Number ID is invalid or failed decryption. Please re-save in Settings → Integrations → WhatsApp.';
    case WHATSAPP_ERROR_CODES.INTEGRATION_DISABLED:
      return 'WhatsApp integration is disabled in Admin Settings.';
    case WHATSAPP_ERROR_CODES.NO_PHONE:
      return 'No customer phone number found.';
    case WHATSAPP_ERROR_CODES.INVALID_PHONE:
      return 'Customer phone number is invalid.';
    case WHATSAPP_ERROR_CODES.NO_TEMPLATE_OR_MESSAGE:
      return 'No WhatsApp template or message content is configured for this stage.';
    default:
      return metaMessage ? `WhatsApp error: ${metaMessage}` : 'WhatsApp message could not be delivered. Please try again.';
  }
}

export function diagnoseMetaErrorCode(
  code?: string | number | null,
  message?: string | null,
  details?: string | null,
): string {
  const codeStr = code != null ? String(code).trim() : '';
  const combined = `${message || ''} ${details || ''}`.toLowerCase();

  if (codeStr === '131026') {
    return 'WhatsApp could not deliver this message. Please verify that the number is registered on WhatsApp, the recipient can receive messages, and their app is updated.';
  }
  if (codeStr === '131030' || combined.includes('allowed list')) {
    return 'Recipient phone number is not in Meta Developer Portal allowed test recipients list.';
  }
  if (codeStr === '131047' || combined.includes('24 hours') || combined.includes('re-engagement')) {
    return '24-hour customer service window closed; an approved WhatsApp template is required.';
  }
  if (codeStr === '131048' || codeStr === '131049' || codeStr === '131056') {
    return 'WhatsApp messaging policy or per-user frequency limit restricted delivery.';
  }
  if (codeStr === '131031' || codeStr === '131042' || codeStr === '368') {
    return 'WhatsApp Business account restriction or billing/payment method issue.';
  }
  if (codeStr === '132000' || codeStr === '132012') {
    return 'WhatsApp template parameter count or format mismatch.';
  }
  if (codeStr === '132001' || codeStr === '132015' || codeStr === '132016') {
    return 'WhatsApp template does not exist, is paused, or is not approved on Meta.';
  }
  if (codeStr === '100' || combined.includes('invalid parameter') || combined.includes('document')) {
    return 'Invalid request parameter or document media attachment.';
  }
  if (codeStr === '130429' || codeStr === '4' || codeStr === '17') {
    return 'Meta WhatsApp rate limit exceeded.';
  }
  if (codeStr === '190') {
    return 'Meta access token expired or invalid.';
  }
  return '';
}

export function formatMetaWebhookFailureReason(errObj: any): string {
  if (!errObj || typeof errObj !== 'object') {
    return 'Meta reported a delivery failure without error details.';
  }
  const code = errObj.code != null ? String(errObj.code).trim() : '';
  const subcode = errObj.error_subcode != null ? String(errObj.error_subcode).trim() : '';
  const title = String(errObj.title || '').trim();
  const message = String(errObj.message || '').trim();
  const details = String(errObj.error_data?.details || '').trim();

  const primary = [title, message && message !== title ? message : '', details && details.toLowerCase() !== title.toLowerCase() ? details : '']
    .filter(Boolean)
    .join(' — ');
  const diagnosis = diagnoseMetaErrorCode(code, message || title, details);
  const codeLabel = code ? `Meta #${code}${subcode ? `.${subcode}` : ''}` : '';
  const base = [codeLabel, primary].filter(Boolean).join(': ');
  if (base && diagnosis) return `${base}. ${diagnosis}`;
  return base || diagnosis || 'Meta reported a delivery failure without error details.';
}

export function formatMetaGraphErrorDetails(err: any): {
  httpStatus?: number;
  code?: string;
  subcode?: string;
  message: string;
  formatted: string;
} {
  const httpStatus = err?.response?.status ? Number(err.response.status) : undefined;
  const fbError = err?.response?.data?.error;
  const code = fbError?.code != null ? String(fbError.code) : undefined;
  const subcode = fbError?.error_subcode != null ? String(fbError.error_subcode) : undefined;
  const details = fbError?.error_data?.details ? String(fbError.error_data.details) : '';
  const rawMessage = String(fbError?.message || err?.message || 'WhatsApp request failed').trim();
  const diagnosis = diagnoseMetaErrorCode(code, rawMessage, details);
  const codePart = code ? `Meta #${code}${subcode ? `.${subcode}` : ''}` : '';
  const httpPart = httpStatus ? `HTTP ${httpStatus}` : '';
  const prefix = [httpPart, codePart].filter(Boolean).join(' / ');
  const body = details && !rawMessage.includes(details) ? `${rawMessage} (${details})` : rawMessage;
  const formatted = [prefix ? `${prefix}: ${body}` : body, diagnosis].filter(Boolean).join(' — ');
  return { httpStatus, code, subcode, message: rawMessage, formatted };
}
