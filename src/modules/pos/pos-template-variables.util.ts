export const POS_PROPOSAL_VARIABLE_KEYS = [
  'proposal_number',
  'customer_name',
  'proposal_date',
  'package_name',
  'package_start_date',
  'package_end_date',
  'subtotal',
  'discount',
  'net_total',
  'valid_until',
] as const;

export const POS_PROPOSAL_MEDIA_KEYS = ['proposal_pdf', 'header_document'] as const;

function formatPosDate(value: Date | string | null | undefined): string {
  if (!value) return '-';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function formatPosCurrency(value: number | string | null | undefined): string {
  const num = Number(value ?? 0);
  const safe = Number.isFinite(num) ? num : 0;
  return `₹${safe.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Resolve POS proposal WhatsApp/Email template variables strictly from saved
 * PosProposal and PosProposalItem database records.
 * `proposal_pdf` is intentionally excluded from text variables because it is
 * sent as a Meta WhatsApp `DOCUMENT` header attachment via media upload.
 */
export function buildPosProposalVariables(proposal: any): Record<string, string> {
  if (!proposal) return {};
  const items: any[] = Array.isArray(proposal.items) ? proposal.items : [];
  const packageNames = Array.from(
    new Set(items.map((item) => String(item?.planName || '').trim()).filter(Boolean)),
  );
  const packageName = packageNames.length > 0 ? packageNames.join(', ') : '-';

  return {
    proposal_number: String(proposal.proposalNumber || '').trim() || '-',
    customer_name: String(proposal.customerName || proposal.lead?.name || '').trim() || '-',
    proposal_date: formatPosDate(proposal.proposalDate || proposal.createdAt),
    package_name: packageName,
    package_start_date: formatPosDate(proposal.packageStartDate),
    package_end_date: formatPosDate(proposal.packageEndDate),
    subtotal: formatPosCurrency(proposal.subtotal),
    discount: formatPosCurrency(proposal.discountAmount),
    net_total: formatPosCurrency(proposal.netTotal),
    valid_until: formatPosDate(proposal.validUntil || proposal.packageEndDate),
  };
}

export function mappingUsesPosProposalVariables(mapping?: Record<string, unknown> | null): boolean {
  if (!mapping || typeof mapping !== 'object') return false;
  const posKeySet = new Set<string>([...POS_PROPOSAL_VARIABLE_KEYS, ...POS_PROPOSAL_MEDIA_KEYS]);
  return Object.values(mapping).some((val) => {
    const raw = String(val ?? '').trim();
    const cleaned = raw.replace(/^\{\{\s*|\s*\}\}$/g, '');
    return posKeySet.has(cleaned);
  });
}
