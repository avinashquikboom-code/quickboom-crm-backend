import { BadRequestException } from '@nestjs/common';
import { SubscriptionBillingCycle } from '@prisma/client';

export function normalizeBillingCycle(raw?: string | SubscriptionBillingCycle | null): SubscriptionBillingCycle {
  const upper = String(raw || 'MONTHLY').trim().toUpperCase();
  if (upper === 'YEARLY') return SubscriptionBillingCycle.YEARLY;
  if (upper === 'HALF_YEARLY' || upper === 'HALFYEARLY' || upper === 'HALF-YEARLY') {
    return SubscriptionBillingCycle.HALF_YEARLY;
  }
  if (upper === 'QUARTERLY') return SubscriptionBillingCycle.QUARTERLY;
  return SubscriptionBillingCycle.MONTHLY;
}

export function billingCycleDurationMonths(cycle?: string | SubscriptionBillingCycle | null): number {
  const normalized = normalizeBillingCycle(cycle);
  switch (normalized) {
    case SubscriptionBillingCycle.YEARLY:
      return 12;
    case SubscriptionBillingCycle.HALF_YEARLY:
      return 6;
    case SubscriptionBillingCycle.QUARTERLY:
      return 3;
    case SubscriptionBillingCycle.MONTHLY:
    default:
      return 1;
  }
}

export function billingCycleLabel(cycle?: string | SubscriptionBillingCycle | null): string {
  const normalized = normalizeBillingCycle(cycle);
  switch (normalized) {
    case SubscriptionBillingCycle.YEARLY:
      return 'Yearly';
    case SubscriptionBillingCycle.HALF_YEARLY:
      return 'Half-Yearly';
    case SubscriptionBillingCycle.QUARTERLY:
      return 'Quarterly';
    case SubscriptionBillingCycle.MONTHLY:
    default:
      return 'Monthly';
  }
}

/**
 * Add calendar months accurately, clamping to the last day of the target month
 * (handles 28/29 Feb leap years and 30/31-day months).
 */
export function addCalendarMonths(startDate: Date | string, months: number): Date {
  const base = startDate instanceof Date ? new Date(startDate.getTime()) : new Date(startDate);
  if (Number.isNaN(base.getTime())) {
    throw new BadRequestException('Invalid subscription start date.');
  }
  const origDay = base.getUTCDate();
  const targetMonthIndex = base.getUTCMonth() + months;
  const result = new Date(
    Date.UTC(
      base.getUTCFullYear(),
      targetMonthIndex,
      1,
      base.getUTCHours(),
      base.getUTCMinutes(),
      base.getUTCSeconds(),
      base.getUTCMilliseconds(),
    ),
  );
  const daysInTargetMonth = new Date(
    Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0),
  ).getUTCDate();
  result.setUTCDate(Math.min(origDay, daysInTargetMonth));
  return result;
}

export function resolvePlanPriceForCycle(
  plan: any,
  cycle?: string | SubscriptionBillingCycle | null,
  options?: { allowFallback?: boolean },
): number {
  const normalized = normalizeBillingCycle(cycle);
  const features =
    plan?.features && typeof plan.features === 'object' && !Array.isArray(plan.features)
      ? plan.features
      : {};

  if (normalized === SubscriptionBillingCycle.MONTHLY) {
    return Number(plan?.monthlyPrice ?? 0);
  }
  if (normalized === SubscriptionBillingCycle.YEARLY) {
    return Number(plan?.yearlyPrice ?? 0);
  }
  if (normalized === SubscriptionBillingCycle.QUARTERLY) {
    const raw = plan?.quarterlyPrice ?? features.quarterlyPrice ?? null;
    if (raw === null || raw === undefined || raw === '') {
      if (options?.allowFallback) {
        return Number(plan?.monthlyPrice ?? 0) * 3;
      }
      throw new BadRequestException('Quarterly pricing is not configured for this subscription plan.');
    }
    return Number(raw);
  }
  if (normalized === SubscriptionBillingCycle.HALF_YEARLY) {
    const raw = plan?.halfYearlyPrice ?? features.halfYearlyPrice ?? null;
    if (raw === null || raw === undefined || raw === '') {
      if (options?.allowFallback) {
        return Number(plan?.monthlyPrice ?? 0) * 6;
      }
      throw new BadRequestException('Half-Yearly pricing is not configured for this subscription plan.');
    }
    return Number(raw);
  }
  return Number(plan?.monthlyPrice ?? 0);
}
