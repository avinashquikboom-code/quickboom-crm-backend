/**
 * Single source of truth for what a plan proposal says.
 * The document is frozen into `LeadPlanProposal.customConfig.document` when a proposal is
 * created, and every PDF / preview / delivery path renders from that saved copy.
 */

/** Matches the GST that proposal checkout adds in PaymentService. */
export const PROPOSAL_GST_RATE = 18;

export interface ProposalItem {
  name: string;
  quantity?: string;
  frequency?: string;
  price?: number;
  description?: string;
}

export interface ProposalDocument {
  schemaVersion: 1;
  proposalNo: string;
  proposalDate: string;
  proposalType: string;
  companyName: string;
  customerName: string;
  businessName: string;
  planName: string;
  description?: string;
  requirements?: string;
  items: ProposalItem[];
  billingCycle: 'MONTHLY' | 'YEARLY';
  currency: string;
  discount: number;
  /** Agreed package price after discount, before tax. */
  finalPrice: number;
  taxRate: number;
  validUntil?: string;
  terms?: string;
  relationshipManager?: { name: string; phone?: string; email?: string };
  limits?: { userLimit?: number; leadLimit?: number; storage?: string };
}

const MAX_NAME = 300;
const MAX_TEXT = 2000;

function clean(value: unknown, max = MAX_NAME): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).trim().slice(0, max);
}

function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[•●▪*]|-\s|\d+[.)]\s)\s*/, '').trim())
    .filter(Boolean);
}

/** Accepts arrays, multiline strings and key/value objects. Never invents quantity or price. */
export function normalizeProposalItems(raw: unknown): ProposalItem[] {
  if (typeof raw === 'string') {
    return splitLines(raw).map((name) => ({ name: name.slice(0, MAX_NAME) }));
  }
  if (Array.isArray(raw)) {
    return raw.flatMap((entry) => {
      if (typeof entry === 'string') return normalizeProposalItems(entry);
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
      const source = entry as Record<string, unknown>;
      const name = clean(source.name);
      if (!name) return [];
      const item: ProposalItem = { name };
      const quantity = clean(source.quantity);
      const frequency = clean(source.frequency);
      const description = clean(source.description, MAX_TEXT).replace(/\s*\r?\n\s*/g, ' ');
      const hasPrice = source.price !== undefined && source.price !== null && String(source.price).trim() !== '';
      if (quantity) item.quantity = quantity;
      if (frequency) item.frequency = frequency;
      if (hasPrice && Number.isFinite(Number(source.price)) && Number(source.price) >= 0) {
        item.price = Number(source.price);
      }
      if (description) item.description = description;
      return [item];
    });
  }
  if (raw && typeof raw === 'object') {
    return normalizeProposalItems(Object.values(raw as Record<string, unknown>));
  }
  return [];
}

export function formatProposalItem(item: ProposalItem): string {
  let line = item.quantity ? `${item.quantity} × ${item.name}` : item.name;
  if (item.frequency) line += ` (${item.frequency})`;
  return item.description ? `${line} — ${item.description}` : line;
}

/**
 * Records created before the feature-mapping fix stored each service object as `[]`.
 * Their service details are gone and the proposal must not be sent again.
 */
export function hasLostFeatureData(customConfig: unknown): boolean {
  const features = (customConfig as any)?.features;
  return Array.isArray(features) && features.some((f) => Array.isArray(f) && f.length === 0);
}

/** Seat / lead / storage limits only matter when software is part of what is being sold. */
function relevantLimits(cfg: Record<string, any>, items: ProposalItem[]): ProposalDocument['limits'] {
  const sold = [...items.map((i) => i.name), ...(Array.isArray(cfg.modules) ? cfg.modules : [])].join(' | ');
  if (!/\b(crm|software|user seats?|cloud storage)\b/i.test(sold)) return undefined;
  const storage =
    cfg.storageLimit != null
      ? `${cfg.storageLimit} ${cfg.storageUnit || 'GB'}`
      : cfg.storageLimitBytes
        ? `${Math.round((Number(cfg.storageLimitBytes) / 1024 ** 3) * 10) / 10} GB`
        : undefined;
  return {
    userLimit: cfg.userLimit ?? undefined,
    leadLimit: cfg.leadLimit ?? undefined,
    storage,
  };
}

export interface ProposalDocumentSource {
  version: number;
  leadId: number;
  proposalType: string;
  planName?: string | null;
  planPrice?: number | null;
  currency?: string | null;
  discount?: number | null;
  customerRequirements?: string | null;
  validUntil?: Date | string | null;
  terms?: string | null;
  customConfig?: unknown;
  createdAt?: Date | string | null;
}

export interface ProposalParties {
  companyName?: string | null;
  customerName?: string | null;
  businessName?: string | null;
  relationshipManager?: ProposalDocument['relationshipManager'];
}

/** Builds a document from a proposal's own saved columns. Never reads the live Plan catalog. */
export function composeProposalDocument(
  record: ProposalDocumentSource,
  parties: ProposalParties,
): ProposalDocument {
  const cfg = (record.customConfig || {}) as Record<string, any>;
  const items = normalizeProposalItems(cfg.features);
  const known = new Set(items.map((i) => i.name.toLowerCase()));
  const extras = [
    ...(Array.isArray(cfg.modules) ? cfg.modules : []),
    ...(Array.isArray(cfg.additionalServices) ? cfg.additionalServices : []),
  ];
  for (const extra of normalizeProposalItems(extras)) {
    if (!known.has(extra.name.toLowerCase())) {
      known.add(extra.name.toLowerCase());
      items.push(extra);
    }
  }

  const description = clean(cfg.description, 5000);
  const requirements = clean(record.customerRequirements, 5000);
  const customerName = clean(cfg.recipientName) || clean(parties.customerName) || 'Valued Customer';

  return {
    schemaVersion: 1,
    proposalNo: `PLAN-${record.leadId}-${record.version}`,
    proposalDate: new Date(record.createdAt || Date.now()).toISOString(),
    proposalType: record.proposalType,
    companyName: clean(cfg.issuerName) || clean(parties.companyName) || 'QuikBoom',
    customerName,
    businessName: clean(cfg.businessName) || clean(parties.businessName) || customerName,
    planName: record.planName || 'Custom Plan',
    description: description || undefined,
    requirements: requirements && requirements !== description ? requirements : undefined,
    items,
    billingCycle: String(cfg.billingCycle || '').toUpperCase() === 'YEARLY' ? 'YEARLY' : 'MONTHLY',
    currency: record.currency || 'INR',
    discount: Number(record.discount || 0),
    finalPrice: Number(record.planPrice || 0),
    taxRate: PROPOSAL_GST_RATE,
    validUntil: record.validUntil ? new Date(record.validUntil).toISOString().slice(0, 10) : undefined,
    terms: record.terms || undefined,
    relationshipManager: parties.relationshipManager,
    limits: relevantLimits(cfg, items),
  };
}

/** The frozen snapshot when present; otherwise (older records) composed from saved columns. */
export function proposalDocumentFromRecord(
  record: ProposalDocumentSource,
  parties: ProposalParties = {},
): ProposalDocument {
  const saved = (record.customConfig as any)?.document as ProposalDocument | undefined;
  return saved?.schemaVersion === 1 ? saved : composeProposalDocument(record, parties);
}

/** Loads names for older records so staff and customer downloads produce the same document. */
export async function loadProposalDocument(
  prisma: any,
  record: ProposalDocumentSource & { customerId: number },
): Promise<ProposalDocument> {
  const saved = (record.customConfig as any)?.document as ProposalDocument | undefined;
  if (saved?.schemaVersion === 1) return saved;
  const [lead, company] = await Promise.all([
    prisma.lead.findFirst({
      where: { id: record.leadId, customerId: record.customerId },
      select: { firstName: true, lastName: true, title: true, companyName: true },
    }),
    prisma.customer.findUnique({
      where: { id: record.customerId },
      select: { name: true, companyName: true },
    }),
  ]);
  const customerName = `${lead?.firstName || ''} ${lead?.lastName || ''}`.trim() || lead?.title;
  return composeProposalDocument(record, {
    companyName: company?.companyName || company?.name,
    customerName,
    businessName: lead?.companyName || lead?.title,
  });
}
