/**
 * Partial-payment lifecycle policy.
 *
 * Two independent switches (global GeneralSetting, overridable per Plan):
 *   activation policy : may a partly paid plan become ACTIVE?            FULL_PAYMENT (default) | PARTIAL_PAYMENT
 *   calendar policy   : may calendar scheduling start while partly paid? FULL_PAYMENT (default) | PARTIAL_PAYMENT
 * The calendar needs an ACTIVE subscription, so "calendar on partial" only takes effect when
 * activation on partial is also allowed. A payment record alone never activates anything:
 * at least one CONFIRMED (verified) payment amount is required.
 */
export type PartialPolicy = 'FULL_PAYMENT' | 'PARTIAL_PAYMENT';
export const PARTIAL_POLICIES: PartialPolicy[] = ['FULL_PAYMENT', 'PARTIAL_PAYMENT'];

export interface PartialPaymentPolicy {
  activationPolicy: PartialPolicy;
  calendarPolicy: PartialPolicy;
  activateOnPartial: boolean;
  calendarOnPartial: boolean;
}

export function normalizePolicy(value: unknown): PartialPolicy | null {
  const v = String(value ?? '').trim().toUpperCase();
  return (PARTIAL_POLICIES as string[]).includes(v) ? (v as PartialPolicy) : null;
}

export function resolvePartialPaymentPolicy(
  global?: { partialPaymentActivationPolicy?: string | null; partialPaymentCalendarPolicy?: string | null } | null,
  plan?: { partialPaymentActivationPolicy?: string | null; partialPaymentCalendarPolicy?: string | null } | null,
): PartialPaymentPolicy {
  const activationPolicy = normalizePolicy(plan?.partialPaymentActivationPolicy) ?? normalizePolicy(global?.partialPaymentActivationPolicy) ?? 'FULL_PAYMENT';
  const calendarPolicy = normalizePolicy(plan?.partialPaymentCalendarPolicy) ?? normalizePolicy(global?.partialPaymentCalendarPolicy) ?? 'FULL_PAYMENT';
  const activateOnPartial = activationPolicy === 'PARTIAL_PAYMENT';
  return { activationPolicy, calendarPolicy, activateOnPartial, calendarOnPartial: activateOnPartial && calendarPolicy === 'PARTIAL_PAYMENT' };
}

export async function loadPartialPaymentPolicy(db: any, planId?: number | null): Promise<PartialPaymentPolicy> {
  const [global, plan] = await Promise.all([
    db.generalSetting?.findFirst?.({ where: { singletonKey: 'DEFAULT' } }) ?? null,
    planId && db.plan?.findFirst ? db.plan.findFirst({ where: { id: planId } }) : null,
  ]);
  return resolvePartialPaymentPolicy(global, plan);
}

export interface LifecycleDecision {
  /** PENDING -> ACTIVE now */
  activate: boolean;
  /** the calendar should be generated now (idempotent downstream) */
  calendarDue: boolean;
}

export function decideLifecycle(input: {
  fullyPaid: boolean;
  /** sum of CONFIRMED payment legs, net of refunds */
  confirmedPaid: number;
  policy: PartialPaymentPolicy;
  currentStatus: string;
  calendarGenerated?: boolean;
}): LifecycleDecision {
  const hasMoney = input.confirmedPaid > 0.01;
  const pending = String(input.currentStatus).toUpperCase() === 'PENDING';
  const activate = pending && hasMoney && (input.fullyPaid || input.policy.activateOnPartial);
  const activeAfter = activate || String(input.currentStatus).toUpperCase() === 'ACTIVE';
  const calendarDue =
    activeAfter && hasMoney && !input.calendarGenerated && (input.fullyPaid || input.policy.calendarOnPartial);
  return { activate, calendarDue };
}
