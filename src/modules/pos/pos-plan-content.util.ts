export function extractPlanFeatures(rawFeatures: any): string[] {
  if (!rawFeatures) return [];
  if (Array.isArray(rawFeatures)) {
    return rawFeatures.map((item) => String(item || '').trim()).filter(Boolean);
  }
  if (typeof rawFeatures === 'object') {
    const listCandidates = [
      rawFeatures.features,
      rawFeatures.inclusions,
      rawFeatures.deliverables,
      rawFeatures.services,
      rawFeatures.benefits,
    ];
    for (const candidate of listCandidates) {
      if (Array.isArray(candidate) && candidate.length > 0) {
        return candidate.map((item) => String(item || '').trim()).filter(Boolean);
      }
    }
    const entries: string[] = [];
    for (const [key, val] of Object.entries(rawFeatures)) {
      if (['quarterlyPrice', 'monthlyPrice', 'yearlyPrice', 'duration', 'validity'].includes(key)) continue;
      if (val === true) entries.push(key);
      else if (typeof val === 'string' && val.trim()) entries.push(`${key}: ${val.trim()}`);
      else if (typeof val === 'number' && val > 0) entries.push(`${key}: ${val}`);
    }
    return entries;
  }
  return [];
}

export function extractPlanDuration(rawFeatures: any): string | null {
  if (!rawFeatures || typeof rawFeatures !== 'object' || Array.isArray(rawFeatures)) return null;
  const raw = rawFeatures.duration ?? rawFeatures.validity ?? null;
  const str = raw != null ? String(raw).trim() : '';
  return str || null;
}

export function formatStorageQuota(storageLimit: any): string | null {
  if (storageLimit === null || storageLimit === undefined || storageLimit === '') return null;
  const bytes = Number(storageLimit);
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes === 0) return '0 Bytes';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
  const kb = Math.max(1, Math.round(bytes / 1024));
  return `${kb} KB`;
}

/** Plan content frozen onto a proposal item, so later plan edits do not change the proposal. */
export function planContentSnapshot(plan: any) {
  return {
    code: plan.code ? String(plan.code).trim() : null,
    description: String(plan.description || '').trim() || null,
    duration: extractPlanDuration(plan.features),
    userLimit: plan.userLimit != null ? Number(plan.userLimit) : null,
    leadLimit: plan.leadLimit != null ? Number(plan.leadLimit) : null,
    storageLimit: plan.storageLimit != null ? Number(plan.storageLimit) : null,
    storageQuota: formatStorageQuota(plan.storageLimit),
    features: extractPlanFeatures(plan.features),
  };
}
