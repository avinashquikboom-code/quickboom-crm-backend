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

export function resolveProposalCustomerName(proposal: any): string {
  const leadFullName = [proposal?.lead?.firstName, proposal?.lead?.lastName]
    .filter(Boolean)
    .join(' ')
    .trim();
  return (
    String(proposal?.customerName || '').trim() ||
    leadFullName ||
    String(proposal?.linkedCustomer?.name || '').trim() ||
    ''
  );
}

/**
 * Resolve the customer/lead business name for a POS proposal.
 * Never returns the agency/tenant name (proposal.tenant) or literal field keys.
 * Falls back to the customer's name when no business/company name is set.
 */
export function resolveProposalBusinessName(proposal: any): string {
  const business =
    String(proposal?.lead?.companyName || '').trim() ||
    String(proposal?.customerBusinessName || '').trim() ||
    String(proposal?.businessName || '').trim() ||
    String(proposal?.linkedCustomer?.companyName || '').trim();
  if (business) return business;

  const customerName = resolveProposalCustomerName(proposal);
  if (customerName) return customerName;

  const leadTitle = String(proposal?.lead?.title || '').trim();
  if (leadTitle) return leadTitle;

  return 'Customer';
}

/**
 * Resolve POS proposal WhatsApp/Email template variables strictly from saved
 * PosProposal, PosProposalItem, and linked Lead/Customer database records.
 * Includes CRM field aliases (businessName, leadName, phone, etc.) so templates
 * mapped in Stage Management resolve real values instead of literal keys.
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

  const customerName = resolveProposalCustomerName(proposal);
  const businessName = resolveProposalBusinessName(proposal);
  const assignedEmployeeName =
    [proposal?.lead?.assignedTo?.firstName, proposal?.lead?.assignedTo?.lastName]
      .filter(Boolean)
      .join(' ')
      .trim() ||
    [proposal?.createdBy?.firstName, proposal?.createdBy?.lastName]
      .filter(Boolean)
      .join(' ')
      .trim() ||
    'Sales Team';

  return {
    // POS Proposal variables
    proposal_number: String(proposal.proposalNumber || '').trim() || '-',
    customer_name: customerName || businessName || '-',
    proposal_date: formatPosDate(proposal.proposalDate || proposal.createdAt),
    package_name: packageName,
    package_start_date: formatPosDate(proposal.packageStartDate),
    package_end_date: formatPosDate(proposal.packageEndDate),
    subtotal: formatPosCurrency(proposal.subtotal),
    discount: formatPosCurrency(proposal.discountAmount),
    net_total: formatPosCurrency(proposal.netTotal),
    valid_until: formatPosDate(proposal.validUntil || proposal.packageEndDate),
    // CRM / Lead field aliases supported in Stage Management WhatsApp mapping
    businessName,
    business_name: businessName,
    leadName: customerName || businessName || '-',
    customerName: customerName || businessName || '-',
    phone:
      String(
        proposal.customerPhone ||
          proposal.lead?.phone ||
          proposal.linkedCustomer?.phone ||
          '',
      ).trim() || '-',
    companyName:
      String(proposal.tenant?.companyName || proposal.tenant?.name || '').trim() || '-',
    stage:
      String(proposal.lead?.stage?.name || proposal.lead?.status || 'PROPOSAL_SENT').trim(),
    assignedEmployeeName,
    assignedEmployeePhone:
      String(proposal.lead?.assignedTo?.phone || proposal.tenant?.phone || '').trim() || '-',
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
