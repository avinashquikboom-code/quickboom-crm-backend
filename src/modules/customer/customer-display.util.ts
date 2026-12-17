const PLACEHOLDER_LOCATION_SET = new Set([
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  '-',
  '—',
]);

export function cleanLocationValue(value?: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (PLACEHOLDER_LOCATION_SET.has(trimmed.toLowerCase())) return null;
  return trimmed;
}

export function isPlaceholderCustomerName(value?: unknown): boolean {
  if (typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/^lead\s*#\d+$/i.test(trimmed)) return true;
  if (/^customer\s*#\d+$/i.test(trimmed)) return true;
  return [
    'n/a',
    'na',
    'null',
    'undefined',
    'customer',
    'unnamed customer',
    'business lead',
    'direct lead',
    'new lead',
  ].includes(trimmed.toLowerCase());
}

export function firstValidName(...candidates: Array<unknown>): string | null {
  for (const cand of candidates) {
    if (!isPlaceholderCustomerName(cand)) {
      return String(cand).trim();
    }
  }
  return null;
}

export function resolveCustomerDisplayFields(
  customer: {
    id?: number;
    name?: string | null;
    companyName?: string | null;
    city?: string | null;
    state?: string | null;
    address?: string | null;
  } | null | undefined,
  lead: {
    id?: number;
    title?: string | null;
    companyName?: string | null;
    firstName?: string | null;
    lastName?: string | null;
    city?: string | null;
    state?: string | null;
    address?: string | null;
  } | null | undefined,
) {
  const leadFullName = lead
    ? [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim()
    : '';

  const companyName = firstValidName(
    customer?.companyName,
    lead?.companyName,
    lead?.title,
  );

  const name =
    firstValidName(
      customer?.name,
      companyName,
      lead?.title,
      leadFullName,
    ) ||
    (customer?.id ? `Customer #${customer.id}` : 'Customer');

  const city = cleanLocationValue(customer?.city) || cleanLocationValue(lead?.city);
  const state = cleanLocationValue(customer?.state) || cleanLocationValue(lead?.state);
  const address = cleanLocationValue(customer?.address) || cleanLocationValue(lead?.address);

  return {
    name,
    companyName: companyName || name,
    city,
    state,
    address,
    leadFullName: leadFullName || null,
  };
}
