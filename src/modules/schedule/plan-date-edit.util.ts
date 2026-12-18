import { BadRequestException } from '@nestjs/common';
import { billingCycleDurationMonths } from '../subscription/billing-cycle.util';
import { calculatePlanExpiry, parseCalendarDateInput } from '../../common/utils/subscription-date.util';

/**
 * Validation for an admin editing ONE subscription's start/end dates.
 * Pure: no I/O, so every rule is unit-tested. Calendar dates are handled elsewhere:
 * editing plan dates never touches schedules.
 */
export interface PlanDateEditInput {
  startDate?: string | null;
  endDate?: string | null;
  /** Explicit admin action: derive the end date from the billing cycle for the (new) start date. */
  recalculateEndDate?: boolean;
  reason?: string | null;
}

export interface PlanDateEditResult {
  startDate: Date;
  endDate: Date;
  suggestedEndDate: Date;
  startChanged: boolean;
  endChanged: boolean;
  endIsOverride: boolean;
  reason: string;
}

const MAX_SPAN_MONTHS = 60;
const sameInstant = (a?: Date | null, b?: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);
const endOfDayUtc = (d: Date) =>
  new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59, 59, 999));

export function validatePlanDateEdit(
  sub: { status: any; billingCycle: any; startDate: Date; endDate: Date },
  input: PlanDateEditInput,
  now: Date = new Date(),
): PlanDateEditResult {
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 5) throw new BadRequestException('A reason (at least 5 characters) is required to change plan dates.');

  const status = String(sub.status).toUpperCase();
  if (status === 'CANCELED' || status === 'CANCELLED') {
    throw new BadRequestException('Dates of a cancelled subscription cannot be changed.');
  }

  let startDate = new Date(sub.startDate);
  if (input.startDate) {
    const parsed = parseCalendarDateInput(input.startDate);
    if (!parsed) throw new BadRequestException('Invalid plan start date.');
    startDate = parsed;
  }

  const months = billingCycleDurationMonths(sub.billingCycle);
  const suggestedEndDate = calculatePlanExpiry(startDate, months);

  let endDate = new Date(sub.endDate);
  let endIsOverride = false;
  if (input.endDate) {
    const parsed = parseCalendarDateInput(input.endDate);
    if (!parsed) throw new BadRequestException('Invalid plan end date.');
    endDate = endOfDayUtc(parsed);
    endIsOverride = !sameInstant(endDate, suggestedEndDate);
  } else if (input.recalculateEndDate) {
    endDate = suggestedEndDate;
  }

  if (endDate.getTime() <= startDate.getTime()) {
    throw new BadRequestException('Plan end date must be after the start date.');
  }
  const maxEnd = calculatePlanExpiry(startDate, MAX_SPAN_MONTHS);
  if (endDate.getTime() > maxEnd.getTime()) {
    throw new BadRequestException(`Plan period cannot exceed ${MAX_SPAN_MONTHS} months.`);
  }
  if (['ACTIVE', 'PENDING', 'TRIAL', 'PAST_DUE'].includes(status) && endDate.getTime() < now.getTime()) {
    throw new BadRequestException('End date is in the past: this would expire the plan. Use the subscription deactivate action instead.');
  }

  const startChanged = !sameInstant(startDate, new Date(sub.startDate));
  const endChanged = !sameInstant(endDate, new Date(sub.endDate));
  if (!startChanged && !endChanged) throw new BadRequestException('No date change was requested.');

  return { startDate, endDate, suggestedEndDate, startChanged, endChanged, endIsOverride, reason };
}
