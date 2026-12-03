export const META_GRAPH_API_VERSION =
  process.env.META_GRAPH_API_VERSION || 'v21.0';

export const META_BILLING_REQUIRED_SCOPES = [
  'business_management',
  'ads_read',
  'whatsapp_business_management',
  'whatsapp_business_messaging',
  'public_profile',
] as const;

export const META_BILLING_WHATSAPP_SCOPES = [
  'whatsapp_business_management',
  'whatsapp_business_messaging',
] as const;

export const META_BILLING_ADS_SCOPES = [
  'business_management',
  'ads_read',
  'public_profile',
] as const;

export const META_BILLING_OPTIONAL_SCOPES = ['ads_management'] as const;

export const META_BILLING_ALL_OAUTH_SCOPES = [
  ...META_BILLING_REQUIRED_SCOPES,
  ...META_BILLING_OPTIONAL_SCOPES,
];

export const STALE_SYNC_THRESHOLD_MS = 30 * 60 * 1000; // 30 minutes

export const MANUAL_PAYMENT_STATUSES = [
  'INITIATED',
  'PENDING_VERIFICATION',
  'VERIFIED',
  'FAILED',
  'REJECTED',
] as const;

export type ManualPaymentStatus = (typeof MANUAL_PAYMENT_STATUSES)[number];

export function buildMetaBusinessSettingsUrl(businessId: string): string {
  const params = new URLSearchParams({ business_id: businessId });
  return `https://business.facebook.com/settings/info?${params.toString()}`;
}

export function buildMetaBusinessBillingUrl(
  businessId: string,
  assetId?: string,
): string {
  const params = new URLSearchParams({ business_id: businessId });
  if (assetId) {
    params.set('asset_id', assetId);
  }
  return `https://business.facebook.com/billing_hub/accounts?${params.toString()}`;
}

export function buildWhatsAppBillingUrl(
  businessId: string,
  wabaId?: string,
): string {
  return buildMetaBusinessBillingUrl(businessId, wabaId);
}

export function buildAdsPrepaidAddFundsUrl(
  businessId: string,
  adAccountId: string,
): string {
  const cleanId = adAccountId.replace(/^act_/, '');
  const params = new URLSearchParams({
    act: cleanId,
    business_id: businessId,
  });
  return `https://adsmanager.facebook.com/ads/manager/billing/?${params.toString()}`;
}

export function buildAdsPaymentSettingsUrl(
  businessId: string,
  adAccountId: string,
): string {
  const cleanId = adAccountId.replace(/^act_/, '');
  const params = new URLSearchParams({
    business_id: businessId,
    asset_id: cleanId,
  });
  return `https://business.facebook.com/billing_hub/payment_settings?${params.toString()}`;
}
