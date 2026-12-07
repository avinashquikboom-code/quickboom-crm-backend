/**
 * Shared helpers for tenant-scoped lead stage automation (email / WhatsApp).
 */

export function normalizeStageToken(value?: string | null): string {
  return (value || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
}

export function tenantLeadStageScope(customerId?: number | string | null): Record<string, unknown> {
  const num = customerId !== undefined && customerId !== null ? Number(customerId) : NaN;
  if (!isNaN(num) && num > 0) {
    return { OR: [{ customerId: num }, { customerId: null }] };
  }
  return { customerId: null };
}

/** Candidate stage without tenant scope, for deterministic tenant-first lookup. */
export function visitScheduledStageCandidateWhere(): Record<string, unknown> {
  return {
    deletedAt: null,
    isActive: true,
    OR: [
      { key: { in: ['VISIT_SCHEDULED', 'VISIT_SCHEDULE', 'SCHEDULE_VISIT', 'VISIT'] } },
      { name: { in: ['Visit Scheduled', 'Visit Schedule', 'Schedule Visit'], mode: 'insensitive' } },
    ],
  };
}

export function visitDoneStageCandidateWhere(): Record<string, unknown> {
  return {
    deletedAt: null,
    isActive: true,
    OR: [
      { key: { in: ['VISIT_DONE', 'VISIT_COMPLETED'], mode: 'insensitive' } },
      { name: { contains: 'Visit Done', mode: 'insensitive' } },
      { name: { contains: 'Visit Completed', mode: 'insensitive' } },
    ],
  };
}

/** Prisma WHERE for resolving a pipeline stage by name/key within a tenant. */
/** Active tenant-scoped Visit Scheduled stage (Lead pipeline only — resolved from DB). */
export function visitScheduledStageWhere(customerId?: number | string | null): Record<string, unknown> {
  const candidate = visitScheduledStageCandidateWhere();
  return {
    deletedAt: null,
    isActive: true,
    AND: [
      { OR: candidate.OR },
      tenantLeadStageScope(customerId),
    ],
  };
}

export function isLeadAlreadyOnVisitScheduledStage(
  lead: { stageId?: number | null },
  visitScheduledStage: { id: number } | null | undefined,
): boolean {
  if (!visitScheduledStage?.id || lead.stageId == null) return false;
  return Number(lead.stageId) === Number(visitScheduledStage.id);
}

export function visitDoneStageWhere(customerId?: number | string | null): Record<string, unknown> {
  const candidate = visitDoneStageCandidateWhere();
  return {
    deletedAt: null,
    isActive: true,
    AND: [
      { OR: candidate.OR },
      tenantLeadStageScope(customerId),
    ],
  };
}

export function isVisitScheduledStageToken(value?: string | null): boolean {
  const token = normalizeStageToken(value);
  return [
    'VISIT_SCHEDULED',
    'VISIT_SCHEDULE',
    'SCHEDULE_VISIT',
    'VISIT',
    'VISITSCHEDULED',
    'VISITSCHEDULE',
    'SCHEDULEVISIT',
  ].includes(token);
}

export function canonicalLeadStageToken(value?: string | null): string {
  const token = normalizeStageToken(value);
  return isVisitScheduledStageToken(token) ? 'VISIT_SCHEDULED' : token;
}

function isVisitDoneToken(value?: string | null): boolean {
  const token = normalizeStageToken(value);
  return token === 'VISIT_DONE' || token === 'VISITDONE' || token === 'VISIT_COMPLETED';
}

/** Lead is already on Visit Done (no further visitor completion transition). */
export function isLeadOnVisitDoneStage(
  lead?: {
    stageId?: number | null;
    status?: string | null;
    stage?: { id?: number; key?: string; name?: string } | null;
  } | null,
  visitDoneStage?: { id: number } | null,
): boolean {
  if (!lead) return false;
  if (visitDoneStage?.id != null && lead.stageId != null && Number(lead.stageId) === Number(visitDoneStage.id)) {
    return true;
  }
  if (isVisitDoneToken(lead.stage?.key) || isVisitDoneToken(lead.status)) return true;
  const name = (lead.stage?.name || '').toLowerCase();
  return name.includes('visit done') || name.includes('visit completed');
}

/**
 * Whether a visitor may complete an assigned visit (VISIT_SCHEDULED → VISIT_DONE).
 * Prefers stageId / stage.key; falls back to legacy status when pipeline fields are out of sync.
 */
export function isLeadEligibleForVisitorVisitDoneTransition(
  lead?: {
    stageId?: number | null;
    status?: string | null;
    stage?: { id?: number; key?: string; name?: string; sortOrder?: number | null } | null;
  } | null,
  visitScheduledStage?: { id: number; sortOrder?: number | null } | null,
  options?: { hasActiveScheduledVisit?: boolean },
): boolean {
  if (!lead) return Boolean(options?.hasActiveScheduledVisit);
  if (isVisitDoneToken(lead.stage?.key) || isVisitDoneToken(lead.status)) return false;

  if (isLeadAlreadyOnVisitScheduledStage(lead, visitScheduledStage)) return true;
  if (
    isVisitScheduledStageToken(lead.stage?.key) ||
    isVisitScheduledStageToken(lead.stage?.name)
  ) return true;

  const stageName = (lead.stage?.name || '').toLowerCase();
  if (stageName.includes('visit scheduled') || stageName === 'visit') return true;

  // Legacy: status says visit scheduled but stageId still points at an earlier stage.
  if (isVisitScheduledStageToken(lead.status) && !isVisitDoneToken(lead.stage?.key) && !isVisitDoneToken(lead.status)) {
    return true;
  }

  if (options?.hasActiveScheduledVisit) {
    if (isVisitDoneToken(lead.stage?.key) || isVisitDoneToken(lead.status)) return false;
    const currentOrder = lead.stage?.sortOrder;
    const scheduledOrder = visitScheduledStage?.sortOrder;
    if (scheduledOrder != null && currentOrder != null && currentOrder > scheduledOrder) {
      return false;
    }
    return true;
  }

  return false;
}

function isLeadTerminalForVisitScheduling(
  lead?: {
    status?: string | null;
    stage?: { key?: string; name?: string } | null;
  } | null,
): boolean {
  if (!lead) return false;
  if (isVisitDoneToken(lead.stage?.key) || isVisitDoneToken(lead.status)) return true;
  const tokens = [
    normalizeStageToken(lead.stage?.key),
    normalizeStageToken(lead.status),
    normalizeStageToken(lead.stage?.name),
  ];
  return tokens.some((t) => t === 'WON' || t === 'LOST' || t === 'CANCELLED');
}

/**
 * When an employee explicitly schedules a field visit, move onto Visit Scheduled
 * unless the lead is already there or in a terminal stage (Won / Lost / Visit Done).
 * Unlike sort-order heuristics, this allows moving from later stages (e.g. Final Call).
 */
export function shouldMoveLeadToVisitScheduledOnExplicitSchedule(
  lead: {
    stageId?: number | null;
    status?: string | null;
    stage?: { id?: number; key?: string; name?: string } | null;
  },
  visitScheduledStage: { id: number } | null | undefined,
): boolean {
  if (!visitScheduledStage?.id) return false;
  if (isLeadAlreadyOnVisitScheduledStage(lead, visitScheduledStage)) return false;
  if (isLeadTerminalForVisitScheduling(lead)) return false;
  return true;
}

/** Do not downgrade leads that have already progressed past Visit Scheduled in pipeline order. */
export function shouldAdvanceLeadToVisitScheduled(
  currentStage: { id?: number | null; sortOrder?: number | null } | null | undefined,
  visitScheduledStage: { id: number; sortOrder?: number | null } | null | undefined,
): boolean {
  if (!visitScheduledStage?.id) return false;
  if (currentStage?.id != null && Number(currentStage.id) === Number(visitScheduledStage.id)) {
    return false;
  }
  const currentOrder = currentStage?.sortOrder;
  const targetOrder = visitScheduledStage.sortOrder;
  if (currentOrder != null && targetOrder != null && currentOrder > targetOrder) {
    return false;
  }
  return true;
}

export function leadStageMatchWhere(
  stageName: string,
  stageKey?: string | null,
  customerId?: number | string | null,
): Record<string, unknown> {
  const normKey = normalizeStageToken(stageKey || stageName);
  return {
    deletedAt: null,
    AND: [
      {
        OR: [
          { name: { equals: stageName, mode: 'insensitive' } },
          { key: normKey },
        ],
      },
      tenantLeadStageScope(customerId),
    ],
  };
}

/**
 * True only when the pipeline stage actually moved (prefer stageId; fall back to normalized labels).
 */
export function didLeadPipelineStageChange(params: {
  previousStageId?: number | null;
  nextStageId?: number | null;
  previousStageName?: string | null;
  nextStageName?: string | null;
  previousStatus?: string | null;
  nextStatus?: string | null;
}): boolean {
  const prevId = params.previousStageId != null ? Number(params.previousStageId) : null;
  const nextId = params.nextStageId != null ? Number(params.nextStageId) : null;

  if (prevId != null && nextId != null) {
    return prevId !== nextId;
  }
  if (nextId != null && prevId == null) {
    return true;
  }

  const prevLabel = normalizeStageToken(params.previousStageName || params.previousStatus);
  const nextLabel = normalizeStageToken(params.nextStageName || params.nextStatus);
  if (prevLabel && nextLabel) {
    return prevLabel !== nextLabel;
  }

  if (params.nextStatus && params.previousStatus) {
    return normalizeStageToken(params.previousStatus) !== normalizeStageToken(params.nextStatus);
  }

  return false;
}

export function stripUnresolvedTemplatePlaceholders(content: string): string {
  if (!content || typeof content !== 'string') return '';
  return content.replace(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g, '');
}

/** Resolve a single template tag against lead/stage variable bag (positional + named). */
export function resolveWhatsappVariableTag(
  tag: string,
  variables: Record<string, string>,
): string {
  let val = variables[tag];
  if (val !== undefined && String(val).trim() !== '') return String(val);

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

  const positionalFallback: Record<string, string> = {
    '1': variables.customerName || variables.name || variables.firstName || variables.leadName || variables.leadTitle || '',
    '2': variables.companyName || variables.businessName || '',
    '3': variables.leadTitle || variables.userName || variables.assignedUser || '',
    '4': variables.userName || variables.assignedUser || variables.assignedEmployeeName || '',
  };
  if (val === undefined && positionalFallback[tag] !== undefined) {
    val = positionalFallback[tag];
  }
  return val !== undefined ? String(val) : '';
}

export function formatFollowUpDateIST(value: Date | string | null | undefined): string {
  if (!value) return '';
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

export function formatFollowUpTime12h(value: string | null | undefined): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const ampmMatch = raw.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)$/i);
  if (ampmMatch) {
    const h = String(Number(ampmMatch[1])).padStart(2, '0');
    return `${h}:${ampmMatch[2]} ${ampmMatch[3].toUpperCase()}`;
  }
  const h24Match = raw.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (h24Match) {
    let hour = Number(h24Match[1]);
    const min = h24Match[2];
    if (hour >= 0 && hour <= 23) {
      const period = hour >= 12 ? 'PM' : 'AM';
      hour = hour % 12 || 12;
      return `${String(hour).padStart(2, '0')}:${min} ${period}`;
    }
  }
  return raw;
}

export function buildFollowUpTemplateVariables(params: {
  nextFollowUpDate?: Date | string | null;
  nextFollowUpTime?: string | null;
  notes?: string | null;
  assignedEmployeeName?: string | null;
  assignedEmployeePhone?: string | null;
}): Record<string, string> {
  const followUpDate = formatFollowUpDateIST(params.nextFollowUpDate);
  const followUpTime = formatFollowUpTime12h(params.nextFollowUpTime);
  const followUpDatetime = [followUpDate, followUpTime].filter(Boolean).join(', ');
  const followUpNotes = String(params.notes || '').trim();
  const execName = String(params.assignedEmployeeName || '').trim();
  const execPhone = String(params.assignedEmployeePhone || '').trim();

  return {
    follow_up_date: followUpDate,
    follow_up_time: followUpTime,
    follow_up_datetime: followUpDatetime,
    follow_up_notes: followUpNotes,
    assigned_employee_name: execName,
    assigned_employee_phone: execPhone,
  };
}

/** Apply admin-configured stage mapping (Meta tag → lead field key or literal). */
export function applyWhatsappVariableMapping(
  base: Record<string, string>,
  mapping?: Record<string, unknown> | null,
): Record<string, string> {
  const out = { ...base };
  if (!mapping || typeof mapping !== 'object') return out;
  for (const [targetKey, source] of Object.entries(mapping)) {
    const src = String(source ?? '').trim();
    if (!src) continue;
    const tag = src.match(/^\{\{\s*([\w.]+)\s*\}\}$/)?.[1];
    const resolved = tag ? (base[tag] ?? '') : (base[src] ?? src);
    out[targetKey] = String(resolved ?? '').trim();
  }
  return out;
}

export function validateTemplateVariableBag(
  templateBody: string,
  variables: Record<string, string>,
): { ok: boolean; message?: string; missing?: string[] } {
  if (!templateBody) return { ok: true };
  const matches = templateBody.match(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g) || [];
  const missing: string[] = [];
  for (const raw of matches) {
    const tag = raw.replace(/[\{\}\s]/g, '');
    if (!resolveWhatsappVariableTag(tag, variables).trim()) {
      missing.push(tag);
    }
  }
  if (missing.length) {
    return {
      ok: false,
      missing,
      message: `Missing WhatsApp template variables: ${missing.join(', ')}`,
    };
  }
  return { ok: true };
}

export function buildStageAutomationIdempotencyKey(params: {
  customerId: number | string;
  leadId: number | string;
  channel: 'EMAIL' | 'WHATSAPP';
  previousStageId?: number | null;
  nextStageId?: number | null;
  templateId?: number | string | null;
  transitionId?: number | string;
}): string {
  if (params.transitionId != null) {
    return `stage_${params.customerId}_${params.leadId}_event_${params.transitionId}_${params.channel}`;
  }
  const tpl = params.templateId != null ? String(params.templateId) : 'auto';
  const from = params.previousStageId != null ? String(params.previousStageId) : 'none';
  const to = params.nextStageId != null ? String(params.nextStageId) : 'none';
  return `stage_${params.customerId}_${params.leadId}_${from}_${to}_${params.channel}_${tpl}`;
}
