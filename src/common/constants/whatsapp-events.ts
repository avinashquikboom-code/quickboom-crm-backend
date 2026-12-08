/**
 * System events whose WhatsApp template is chosen in the Admin Panel. The chosen template
 * carries the event as its `key`; no template name lives in code.
 */
export const WHATSAPP_EVENT_KEYS = {
  PASSWORD_RESET_OTP: 'CUSTOMER_PASSWORD_RESET_OTP',
  PASSWORD_RESET_SUCCESS: 'CUSTOMER_PASSWORD_RESET_SUCCESS',
  HOPKID_COUPON: 'HOPKID_GIFT_COUPON',
} as const;

export const RESERVED_WHATSAPP_EVENT_KEYS: string[] = Object.values(WHATSAPP_EVENT_KEYS);
