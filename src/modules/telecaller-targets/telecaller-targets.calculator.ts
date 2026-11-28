export const TELECALLER_METRIC_CATALOG = [
  { key: 'OUTGOING_CALLS', label: 'Daily Call Target (Connected + Not Connected + Lost)' },
  { key: 'CONNECTED_CALLS', label: 'Connected Calls' },
  { key: 'FOLLOW_UPS_COMPLETED', label: 'Follow-ups Completed' },
  { key: 'NEW_LEADS_CREATED', label: 'New Leads Created' },
  { key: 'VISITS_SCHEDULED', label: 'Visits Scheduled' },
  { key: 'VISITS_COMPLETED', label: 'Visits Completed' },
  { key: 'PROPOSALS_SENT', label: 'Proposals Sent' },
  { key: 'LEADS_WON', label: 'Leads Converted / Won' },
] as const;

export type TelecallerMetricKey =
  | (typeof TELECALLER_METRIC_CATALOG)[number]['key']
  | (string & {});

export interface TargetPolicyConfig {
  adjustForHalfDayLeave: boolean;
  excludeFullDayLeave: boolean;
  excludeHolidays: boolean;
  excludeWeeklyOff: boolean;
}

export interface TargetMetricInput {
  assignmentId?: number;
  metricKey: string;
  metricLabel: string;
  periodType: string;
  baseTarget: number;
  actual: number;
  weightage?: number | null;
}

export interface CalculatedMetricPerformance {
  assignmentId?: number;
  metricKey: string;
  metricLabel: string;
  periodType: string;
  baseTarget: number;
  effectiveTarget: number;
  actual: number;
  remaining: number;
  achievementPct: number;
  cappedContributionPct: number;
  weightage: number | null;
  status: 'EXCEEDED' | 'COMPLETED' | 'IN_PROGRESS' | 'NOT_STARTED' | 'EXCLUDED';
  excluded: boolean;
}

export interface TelecallerPerformanceResult {
  overallScore: number;
  excludedDay: boolean;
  exclusionReason: string | null;
  completedTargetsCount: number;
  missedTargetsCount: number;
  assignedTargetsCount: number;
  callConnectionRate: number;
  leadConversionRate: number;
  metrics: CalculatedMetricPerformance[];
}

export function round2(value: number): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

export function resolveEffectiveTarget(input: {
  baseTarget: number;
  isFullDayLeave?: boolean;
  isHalfDayLeave?: boolean;
  halfDayRatio?: number;
  isHoliday?: boolean;
  isWeeklyOff?: boolean;
  policy?: Partial<TargetPolicyConfig> | null;
}): { effectiveTarget: number; excluded: boolean; exclusionReason: string | null } {
  const policy: TargetPolicyConfig = {
    adjustForHalfDayLeave: input.policy?.adjustForHalfDayLeave ?? true,
    excludeFullDayLeave: input.policy?.excludeFullDayLeave ?? true,
    excludeHolidays: input.policy?.excludeHolidays ?? true,
    excludeWeeklyOff: input.policy?.excludeWeeklyOff ?? true,
  };

  if (input.isFullDayLeave && policy.excludeFullDayLeave) {
    return { effectiveTarget: 0, excluded: true, exclusionReason: 'APPROVED_FULL_DAY_LEAVE' };
  }
  if (input.isHoliday && policy.excludeHolidays) {
    return { effectiveTarget: 0, excluded: true, exclusionReason: 'PUBLIC_HOLIDAY' };
  }
  if (input.isWeeklyOff && policy.excludeWeeklyOff) {
    return { effectiveTarget: 0, excluded: true, exclusionReason: 'WEEKLY_OFF' };
  }

  const base = Math.max(0, Number(input.baseTarget) || 0);
  if (base <= 0) {
    return { effectiveTarget: 0, excluded: true, exclusionReason: 'ZERO_TARGET' };
  }

  if (input.isHalfDayLeave && policy.adjustForHalfDayLeave) {
    const ratio = Math.max(0.1, Math.min(1, Number(input.halfDayRatio ?? 0.5)));
    const adjusted = base >= 2 ? Math.max(1, Math.round(base * ratio)) : round2(base * ratio);
    return { effectiveTarget: adjusted, excluded: false, exclusionReason: null };
  }

  return { effectiveTarget: base, excluded: false, exclusionReason: null };
}

export function calculateTelecallerPerformance(input: {
  targets: TargetMetricInput[];
  isFullDayLeave?: boolean;
  isHalfDayLeave?: boolean;
  halfDayRatio?: number;
  isHoliday?: boolean;
  isWeeklyOff?: boolean;
  policy?: Partial<TargetPolicyConfig> | null;
  totalsByMetric?: Record<string, number>;
}): TelecallerPerformanceResult {
  const metrics: CalculatedMetricPerformance[] = [];
  let exclusionReason: string | null = null;

  for (const t of input.targets) {
    const actual = Math.max(0, Number(t.actual) || 0);
    const resolved = resolveEffectiveTarget({
      baseTarget: t.baseTarget,
      isFullDayLeave: input.isFullDayLeave,
      isHalfDayLeave: input.isHalfDayLeave,
      halfDayRatio: input.halfDayRatio,
      isHoliday: input.isHoliday,
      isWeeklyOff: input.isWeeklyOff,
      policy: input.policy,
    });

    if (resolved.excluded && !exclusionReason && resolved.exclusionReason !== 'ZERO_TARGET') {
      exclusionReason = resolved.exclusionReason;
    }

    if (resolved.excluded || resolved.effectiveTarget <= 0) {
      metrics.push({
        assignmentId: t.assignmentId,
        metricKey: t.metricKey,
        metricLabel: t.metricLabel,
        periodType: t.periodType,
        baseTarget: t.baseTarget,
        effectiveTarget: 0,
        actual,
        remaining: 0,
        achievementPct: 0,
        cappedContributionPct: 0,
        weightage: t.weightage ?? null,
        status: 'EXCLUDED',
        excluded: true,
      });
      continue;
    }

    const achievementPct = round2((actual / resolved.effectiveTarget) * 100);
    const cappedContributionPct = round2(Math.min(100, achievementPct));
    const remaining = round2(Math.max(0, resolved.effectiveTarget - actual));
    const status: CalculatedMetricPerformance['status'] =
      achievementPct > 100
        ? 'EXCEEDED'
        : achievementPct >= 100
          ? 'COMPLETED'
          : actual > 0
            ? 'IN_PROGRESS'
            : 'NOT_STARTED';

    metrics.push({
      assignmentId: t.assignmentId,
      metricKey: t.metricKey,
      metricLabel: t.metricLabel,
      periodType: t.periodType,
      baseTarget: t.baseTarget,
      effectiveTarget: resolved.effectiveTarget,
      actual,
      remaining,
      achievementPct,
      cappedContributionPct,
      weightage: t.weightage != null && Number(t.weightage) > 0 ? Number(t.weightage) : null,
      status,
      excluded: false,
    });
  }

  const active = metrics.filter((m) => !m.excluded && m.effectiveTarget > 0);
  const hasCustomWeightage = active.some((m) => m.weightage != null && m.weightage > 0);

  let overallScore = 0;
  if (active.length > 0) {
    if (hasCustomWeightage) {
      const weights = active.map((m) => (m.weightage != null && m.weightage > 0 ? m.weightage : 1));
      const weightSum = weights.reduce((a, b) => a + b, 0);
      const weightedTotal = active.reduce(
        (sum, m, idx) => sum + m.cappedContributionPct * weights[idx],
        0,
      );
      overallScore = weightSum > 0 ? round2(weightedTotal / weightSum) : 0;
    } else {
      const total = active.reduce((sum, m) => sum + m.cappedContributionPct, 0);
      overallScore = round2(total / active.length);
    }
  }

  const completedTargetsCount = active.filter((m) => m.achievementPct >= 100).length;
  const missedTargetsCount = active.filter((m) => m.achievementPct < 100).length;

  const getTotal = (key: string) => {
    if (input.totalsByMetric && key in input.totalsByMetric) {
      return Math.max(0, Number(input.totalsByMetric[key]) || 0);
    }
    return metrics.find((m) => m.metricKey === key)?.actual ?? 0;
  };

  const outgoingCalls = getTotal('OUTGOING_CALLS');
  const connectedCalls = getTotal('CONNECTED_CALLS');
  const newLeads = getTotal('NEW_LEADS_CREATED');
  const leadsWon = getTotal('LEADS_WON');

  const callConnectionRate =
    outgoingCalls > 0 ? round2(Math.min(100, (connectedCalls / outgoingCalls) * 100)) : 0;
  const leadConversionRate =
    newLeads > 0 ? round2(Math.min(100, (leadsWon / newLeads) * 100)) : 0;

  return {
    overallScore,
    excludedDay: active.length === 0 && Boolean(exclusionReason),
    exclusionReason,
    completedTargetsCount,
    missedTargetsCount,
    assignedTargetsCount: active.length,
    callConnectionRate,
    leadConversionRate,
    metrics,
  };
}

/* -------------------------------------------------------------------------- */
/* Call outcomes (DT / C / NC / L / N)                                         */
/* -------------------------------------------------------------------------- */

export type CallOutcome = 'CONNECTED' | 'NOT_CONNECTED' | 'LOST';
export type CallOutcomeStage = CallOutcome | 'NEW';

/**
 * Stage names/keys are free text per workspace, so stages are resolved by an
 * exact match of their letters-only token (name first, then key). No admin
 * mapping is needed. The App-CRM call tracker mirrors these lists to pick the
 * stage a call outcome moves a lead to — keep them in sync.
 * Order matters: the first token is the preferred stage when several exist.
 */
export const CALL_OUTCOME_STAGE_TOKENS: Record<CallOutcomeStage, string[]> = {
  CONNECTED: ['CONNECTED', 'CALLCONNECTED', 'CONTACTED'],
  NOT_CONNECTED: [
    'NOTCONNECTED', 'CALLNOTCONNECTED', 'NOTREACHABLE', 'UNREACHABLE', 'NOANSWER',
    'NOTANSWERED', 'NORESPONSE', 'RNR', 'RINGINGNORESPONSE', 'SWITCHEDOFF', 'NOTPICKED', 'NOTPICKEDUP',
  ],
  LOST: ['LOST', 'NOTINTERESTED', 'CLOSEDLOST', 'DEALLOST'],
  NEW: ['NEW', 'NEWLEAD', 'FRESH', 'FRESHLEAD'],
};

/** Legacy history rows written without a stage id only carry the enum status. */
const LEGACY_STATUS_OUTCOME: Record<string, CallOutcomeStage> = {
  CONTACTED: 'CONNECTED',
  LOST: 'LOST',
  CANCELLED: 'LOST',
  NEW: 'NEW',
};

export function stageToken(value: unknown): string {
  return String(value ?? '').toUpperCase().replace(/[^A-Z]/g, '');
}

export function classifyStage(stage: { key?: string | null; name?: string | null }): CallOutcomeStage | null {
  const tokens = [stageToken(stage.name), stageToken(stage.key)];
  for (const token of tokens) {
    if (!token) continue;
    for (const outcome of Object.keys(CALL_OUTCOME_STAGE_TOKENS) as CallOutcomeStage[]) {
      if (CALL_OUTCOME_STAGE_TOKENS[outcome].includes(token)) return outcome;
    }
  }
  return null;
}

export function classifyLegacyStatus(status: unknown): CallOutcomeStage | null {
  return LEGACY_STATUS_OUTCOME[String(status ?? '').toUpperCase()] ?? null;
}

export interface CallOutcomeCounts {
  connected: number;
  notConnected: number;
  lost: number;
  /** Unique leads whose latest qualifying stage today is C, NC or L. Always connected + notConnected + lost. */
  completed: number;
}

/**
 * Each lead counts once: its latest qualifying (C/NC/L) stage change of the day
 * wins, so Not Connected -> Connected -> Lost counts as one Lost.
 * Entries may be in any order; ties on time are broken by id.
 */
export function summarizeCallOutcomes(
  entries: Array<{ id: number; leadId: number; createdAt: Date | string; outcome: CallOutcomeStage | null }>,
): CallOutcomeCounts {
  const latest = new Map<number, { t: number; id: number; outcome: CallOutcome }>();
  for (const e of entries) {
    if (e.outcome !== 'CONNECTED' && e.outcome !== 'NOT_CONNECTED' && e.outcome !== 'LOST') continue;
    const t = new Date(e.createdAt).getTime();
    const prev = latest.get(e.leadId);
    if (!prev || t > prev.t || (t === prev.t && e.id > prev.id)) {
      latest.set(e.leadId, { t, id: e.id, outcome: e.outcome });
    }
  }
  const counts: CallOutcomeCounts = { connected: 0, notConnected: 0, lost: 0, completed: 0 };
  for (const { outcome } of latest.values()) {
    if (outcome === 'CONNECTED') counts.connected++;
    else if (outcome === 'NOT_CONNECTED') counts.notConnected++;
    else counts.lost++;
  }
  counts.completed = counts.connected + counts.notConnected + counts.lost;
  return counts;
}

/** DT vs C/NC/L progress shown on the card, in reports and used for rewards. */
export function summarizeDailyCallTarget(dailyTarget: number, completed: number) {
  const target = Math.max(0, Number(dailyTarget) || 0);
  const done = Math.max(0, Number(completed) || 0);
  return {
    dailyTarget: target,
    completed: done,
    remaining: Math.max(0, target - done),
    achievementPct: target > 0 ? round2((done / target) * 100) : 0,
    targetCompleted: target > 0 && done >= target,
  };
}
