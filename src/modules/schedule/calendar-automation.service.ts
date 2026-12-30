import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { WorkService } from '../work/work.service';
import { WorkStatus } from '@prisma/client';
import { validatePlanDateEdit, PlanDateEditInput } from './plan-date-edit.util';
import { isCustomBuilderSubscription } from '../customer/customer-plans.util';
import { effectivePurchaseDate, validatePurchaseDateEdit } from './purchase-date-edit.util';
import { normalizePolicy, resolvePartialPaymentPolicy } from '../subscription/partial-payment-policy.util';
import { billingCycleDurationMonths } from '../subscription/billing-cycle.util';
import { calculateSecondInstallmentDate, calculatePlanExpiry } from '../../common/utils/subscription-date.util';

@Injectable()
export class CalendarAutomationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workService: WorkService,
  ) {}

  /**
   * Finds ACTIVE subscriptions with zero calendar entries and (unless dryRun) generates
   * them through the existing generator. Idempotent: subscriptions that already have any
   * non-cancelled schedule are never touched, so completed / manually edited work is safe.
   * Optional customerId / subscriptionId narrow the scope (used for "retry" from the admin).
   */
  async backfillMissingCalendars(
    opts: { dryRun?: boolean; customerId?: number; subscriptionId?: number; limit?: number },
    actorUserId?: number,
  ) {
    const dryRun = opts.dryRun !== false;
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
    const subs = await this.prisma.customerSubscription.findMany({
      where: {
        deletedAt: null,
        status: 'ACTIVE',
        customer: { deletedAt: null, isDeleted: false, isActive: true },
        ...(opts.customerId ? { customerId: opts.customerId } : {}),
        ...(opts.subscriptionId ? { id: opts.subscriptionId } : {}),
        works: { none: { status: { not: 'CANCELLED' } } },
      },
      include: {
        plan: true,
        invoices: { include: { payments: true } },
        installments: { include: { paymentHistory: true } },
        payments: true,
      },
      orderBy: { id: 'asc' },
      take: limit,
    } as any);

    const results: any[] = [];
    for (const sub of subs as any[]) {
      if (dryRun) {
        results.push({ subscriptionId: sub.id, customerId: sub.customerId, status: sub.calendarGenerationStatus, action: 'WOULD_GENERATE' });
        continue;
      }
      // A FAILED subscription is retried; make sure a stale status never blocks the generator.
      const r = await this.workService.ensureCalendarForSubscription(sub.customerId, sub);
      results.push({ customerId: sub.customerId, ...r });
    }
    if (!dryRun) {
      await this.prisma.auditLog
        .create({
          data: {
            action: 'CALENDAR_BACKFILL',
            module: 'Calendar',
            entityType: 'CustomerSubscription',
            entityId: String(opts.subscriptionId ?? opts.customerId ?? 'ALL'),
            userId: actorUserId ?? null,
            customerId: opts.customerId ?? null,
            description: `Calendar backfill: ${results.filter((r) => r.action === 'GENERATED').length} generated of ${results.length} scanned`,
          } as any,
        })
        .catch(() => undefined);
    }
    return {
      dryRun,
      scanned: results.length,
      generated: results.filter((r) => r.action === 'GENERATED').length,
      failed: results.filter((r) => r.action === 'FAILED').length,
      skipped: results.filter((r) => r.action === 'SKIPPED').length,
      results,
    };
  }

  async getSettings() {
    const [globalSetting, plans, customerOverrides] = await Promise.all([
      this.prisma.generalSetting.findFirst({
        where: { singletonKey: 'DEFAULT' },
      }),
      this.prisma.plan.findMany({
        where: { deletedAt: null },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          name: true,
          code: true,
          isActive: true,
          calendarAutoScheduleEnabled: true,
          calendarDelayDays: true,
          partialPaymentActivationPolicy: true,
          partialPaymentCalendarPolicy: true,
        },
      }),
      this.prisma.customer.findMany({
        where: {
          deletedAt: null,
          OR: [
            { calendarDelayDays: { not: null } },
            { calendarAutoScheduleEnabled: { not: null } },
            { calendarCustomStartDate: { not: null } },
          ],
        },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          calendarAutoScheduleEnabled: true,
          calendarDelayDays: true,
          calendarCustomStartDate: true,
        },
      }),
    ]);

    const enabled = globalSetting?.calendarAutoScheduleEnabled ?? true;
    const defaultDelayDays = globalSetting?.calendarDefaultDelayDays ?? 2;
    const applyToNewCustomers =
      globalSetting?.calendarApplyToNewCustomers ?? true;

    return {
      global: {
        enabled,
        defaultDelayDays,
        applyToNewCustomers,
        partialPaymentActivationPolicy: resolvePartialPaymentPolicy(globalSetting).activationPolicy,
        partialPaymentCalendarPolicy: resolvePartialPaymentPolicy(globalSetting).calendarPolicy,
      },
      plans: plans.map((p) => {
        const eff = resolvePartialPaymentPolicy(globalSetting, p);
        return {
          ...p,
          effectiveEnabled: p.calendarAutoScheduleEnabled ?? enabled,
          effectiveDelayDays: p.calendarDelayDays ?? defaultDelayDays,
          effectivePartialActivation: eff.activationPolicy,
          effectivePartialCalendar: eff.calendarOnPartial ? 'PARTIAL_PAYMENT' : 'FULL_PAYMENT',
        };
      }),
      customerOverrides,
    };
  }

  async updateGlobalSettings(
    dto: {
      enabled?: boolean;
      defaultDelayDays?: number;
      applyToNewCustomers?: boolean;
      partialPaymentActivationPolicy?: string;
      partialPaymentCalendarPolicy?: string;
    },
    actorUserId?: number,
  ) {
    const act = this.parsePolicyField(dto.partialPaymentActivationPolicy, false);
    const cal = this.parsePolicyField(dto.partialPaymentCalendarPolicy, false);
    if (act === 'FULL_PAYMENT' && cal === 'PARTIAL_PAYMENT') {
      throw new BadRequestException('Calendar cannot start on partial payment while activation requires full payment.');
    }
    if (
      dto.defaultDelayDays !== undefined &&
      (dto.defaultDelayDays < 0 || dto.defaultDelayDays > 365)
    ) {
      throw new BadRequestException(
        'defaultDelayDays must be between 0 and 365.',
      );
    }

    const updated = await this.prisma.generalSetting.upsert({
      where: { singletonKey: 'DEFAULT' },
      update: {
        ...(dto.enabled !== undefined
          ? { calendarAutoScheduleEnabled: dto.enabled }
          : {}),
        ...(dto.defaultDelayDays !== undefined
          ? { calendarDefaultDelayDays: Math.floor(dto.defaultDelayDays) }
          : {}),
        ...(dto.applyToNewCustomers !== undefined
          ? { calendarApplyToNewCustomers: dto.applyToNewCustomers }
          : {}),
        ...(act ? { partialPaymentActivationPolicy: act } : {}),
        ...(cal ? { partialPaymentCalendarPolicy: cal } : {}),
        updatedByUserId: actorUserId ?? null,
      },
      create: {
        ...(act ? { partialPaymentActivationPolicy: act } : {}),
        ...(cal ? { partialPaymentCalendarPolicy: cal } : {}),
        singletonKey: 'DEFAULT',
        calendarAutoScheduleEnabled: dto.enabled ?? true,
        calendarDefaultDelayDays:
          dto.defaultDelayDays !== undefined
            ? Math.floor(dto.defaultDelayDays)
            : 2,
        calendarApplyToNewCustomers: dto.applyToNewCustomers ?? true,
        updatedByUserId: actorUserId ?? null,
      },
    });

    return {
      enabled: updated.calendarAutoScheduleEnabled,
      defaultDelayDays: updated.calendarDefaultDelayDays,
      applyToNewCustomers: updated.calendarApplyToNewCustomers,
      partialPaymentActivationPolicy: updated.partialPaymentActivationPolicy,
      partialPaymentCalendarPolicy: updated.partialPaymentCalendarPolicy,
    };
  }

  /** undefined = not provided; null = clear (plan override only); invalid value = 400. */
  private parsePolicyField(value: unknown, allowNull: boolean) {
    if (value === undefined) return undefined;
    if (value === null || value === '') {
      if (allowNull) return null;
      throw new BadRequestException('A policy value is required.');
    }
    const p = normalizePolicy(value);
    if (!p) throw new BadRequestException('Policy must be FULL_PAYMENT or PARTIAL_PAYMENT.');
    return p;
  }

  async updatePlanConfig(
    planId: number,
    dto: {
      enabled?: boolean | null;
      delayDays?: number | null;
      partialPaymentActivationPolicy?: string | null;
      partialPaymentCalendarPolicy?: string | null;
    },
  ) {
    const act = this.parsePolicyField(dto.partialPaymentActivationPolicy, true);
    const cal = this.parsePolicyField(dto.partialPaymentCalendarPolicy, true);
    const plan = await this.prisma.plan.findFirst({
      where: { id: planId, deletedAt: null },
    });
    if (!plan) throw new NotFoundException(`Plan #${planId} not found.`);

    if (
      dto.delayDays !== undefined &&
      dto.delayDays !== null &&
      (dto.delayDays < 0 || dto.delayDays > 365)
    ) {
      throw new BadRequestException('delayDays must be between 0 and 365.');
    }

    const general = await this.prisma.generalSetting.findFirst({ where: { singletonKey: 'DEFAULT' } });
    const effective = resolvePartialPaymentPolicy(general, {
      partialPaymentActivationPolicy: act !== undefined ? act : (plan as any).partialPaymentActivationPolicy,
      partialPaymentCalendarPolicy: cal !== undefined ? cal : (plan as any).partialPaymentCalendarPolicy,
    });
    if (effective.calendarPolicy === 'PARTIAL_PAYMENT' && !effective.activateOnPartial) {
      throw new BadRequestException('Calendar cannot start on partial payment while activation requires full payment.');
    }

    return this.prisma.plan.update({
      where: { id: planId },
      data: {
        ...(act !== undefined ? { partialPaymentActivationPolicy: act } : {}),
        ...(cal !== undefined ? { partialPaymentCalendarPolicy: cal } : {}),
        ...(dto.enabled !== undefined
          ? { calendarAutoScheduleEnabled: dto.enabled }
          : {}),
        ...(dto.delayDays !== undefined
          ? {
              calendarDelayDays:
                dto.delayDays === null ? null : Math.floor(dto.delayDays),
            }
          : {}),
      },
      select: {
        id: true,
        name: true,
        code: true,
        calendarAutoScheduleEnabled: true,
        calendarDelayDays: true,
      },
    });
  }

  async updateCustomerConfig(
    customerId: number,
    dto: {
      enabled?: boolean | null;
      delayDays?: number | null;
      customStartDate?: string | null;
    },
    actorUserId?: number,
  ) {
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
    });
    if (!customer) {
      throw new NotFoundException(`Customer #${customerId} not found.`);
    }

    if (
      dto.delayDays !== undefined &&
      dto.delayDays !== null &&
      (dto.delayDays < 0 || dto.delayDays > 365)
    ) {
      throw new BadRequestException('delayDays must be between 0 and 365.');
    }

    let parsedCustomDate: Date | null | undefined = undefined;
    if (dto.customStartDate !== undefined) {
      if (dto.customStartDate === null || dto.customStartDate === '') {
        parsedCustomDate = null;
      } else {
        const d = new Date(dto.customStartDate);
        if (Number.isNaN(d.getTime())) {
          throw new BadRequestException('Invalid customStartDate.');
        }
        parsedCustomDate = new Date(
          Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 10, 0, 0, 0),
        );
      }
    }

    const previousStartDate = customer.calendarCustomStartDate ?? null;

    const updated = await this.prisma.customer.update({
      where: { id: customerId },
      data: {
        ...(dto.enabled !== undefined
          ? { calendarAutoScheduleEnabled: dto.enabled }
          : {}),
        ...(dto.delayDays !== undefined
          ? {
              calendarDelayDays:
                dto.delayDays === null ? null : Math.floor(dto.delayDays),
            }
          : {}),
        ...(parsedCustomDate !== undefined
          ? { calendarCustomStartDate: parsedCustomDate }
          : {}),
      },
      select: {
        id: true,
        name: true,
        calendarAutoScheduleEnabled: true,
        calendarDelayDays: true,
        calendarCustomStartDate: true,
      },
    });

    await this.prisma.customerCalendarScheduleLog.create({
      data: {
        customerId,
        action: 'CONFIG_UPDATED',
        previousStartDate,
        newStartDate: updated.calendarCustomStartDate,
        delayDays: updated.calendarDelayDays,
        configSource: 'CUSTOMER',
        status: 'SUCCESS',
        notes: 'Admin updated customer-level calendar scheduling settings',
        actorUserId: actorUserId ?? null,
      },
    });

    // When the scheduling date or delay changed and the customer has an active
    // subscription, reschedule the calendar so the saved settings take effect
    // immediately instead of requiring a separate "Manual Reschedule" click.
    const dateChanged =
      parsedCustomDate !== undefined &&
      (previousStartDate?.getTime?.() ?? null) !== (parsedCustomDate?.getTime?.() ?? null);
    const delayChanged =
      dto.delayDays !== undefined &&
      (customer.calendarDelayDays ?? null) !==
        (dto.delayDays === null ? null : Math.floor(dto.delayDays));

    let rescheduleResult: { success: boolean; createdCount: number } | null = null;

    if (dateChanged || delayChanged) {
      const activeSub = await this.prisma.customerSubscription.findFirst({
        where: { customerId, deletedAt: null, status: 'ACTIVE' },
        orderBy: { createdAt: 'desc' },
      });

      if (activeSub) {
        try {
          if (parsedCustomDate) {
            rescheduleResult = await this.rescheduleCustomerCalendar(
              customerId,
              { newStartDate: parsedCustomDate.toISOString(), notes: 'Auto-rescheduled after config update' },
              actorUserId,
            );
          } else if (delayChanged) {
            rescheduleResult = await this.rescheduleCustomerCalendar(
              customerId,
              { delayDays: updated.calendarDelayDays ?? 2, notes: 'Auto-rescheduled after delay change' },
              actorUserId,
            );
          }
        } catch (err) {
          // Log but don't fail the config save; the admin can manually reschedule.
          console.error(`[CALENDAR_AUTO_RESCHEDULE] customerId=${customerId} error=${err?.message ?? err}`);
        }
      }
    }

    return {
      ...updated,
      ...(rescheduleResult ? { rescheduleResult } : {}),
    };
  }

  async getCustomerScheduleOverview(customerId: number) {
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: {
        id: true,
        name: true,
        calendarAutoScheduleEnabled: true,
        calendarDelayDays: true,
        calendarCustomStartDate: true,
      },
    });
    if (!customer) {
      throw new NotFoundException(`Customer #${customerId} not found.`);
    }

    const [allSubs, history, globalSetting, subWorks] = await Promise.all([
      this.prisma.customerSubscription.findMany({
        where: {
          customerId,
          deletedAt: null,
          status: { notIn: ['CANCELED', 'EXPIRED'] },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: {
          plan: true,
          invoices: {
            where: { deletedAt: null },
            select: {
              id: true,
              status: true,
              paidAmount: true,
              totalAmount: true,
              source: true,
              issueDate: true,
            },
          },
        },
      }),
      this.prisma.customerCalendarScheduleLog.findMany({
        where: { customerId },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
      this.prisma.generalSetting.findFirst({
        where: { singletonKey: 'DEFAULT' },
      }),
      this.prisma.work?.findMany
        ? this.prisma.work
            .findMany({
              where: { customerId },
              orderBy: [{ scheduledDate: 'asc' }, { id: 'asc' }],
              select: { id: true, status: true, subscriptionId: true, scheduledDate: true },
            })
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    const sub =
      allSubs.find((s: any) => s.status === 'ACTIVE') ||
      allSubs.find((s: any) => s.status === 'TRIAL' || s.status === 'PAST_DUE') ||
      allSubs.find((s: any) =>
        (s.invoices || []).some(
          (inv: any) =>
            Number(inv.paidAmount || 0) > 0 ||
            ['PAID', 'PARTIALLY_PAID'].includes(String(inv.status || '').toUpperCase()),
        ),
      ) ||
      allSubs[0] ||
      null;

    const effectiveDelay =
      sub?.calendarDelayDaysSnapshot ??
      customer.calendarDelayDays ??
      sub?.plan?.calendarDelayDays ??
      globalSetting?.calendarDefaultDelayDays ??
      2;

    const purchaseDate = sub ? effectivePurchaseDate(sub) : null;
    const activationBase = sub
      ? sub.startDate ??
        (sub.status === 'ACTIVE' || sub.status === 'TRIAL'
          ? purchaseDate ?? sub.createdAt ?? null
          : null)
      : null;

    const calculatedScheduledStartDate = (() => {
      if (sub?.calendarScheduledStartDate) {
        return sub.calendarScheduledStartDate;
      }
      if (customer.calendarCustomStartDate) {
        return customer.calendarCustomStartDate;
      }
      const dateBasis = activationBase ?? purchaseDate;
      if (!dateBasis) return null;
      const base = new Date(dateBasis);
      if (Number.isNaN(base.getTime())) return null;
      return new Date(
        Date.UTC(
          base.getUTCFullYear(),
          base.getUTCMonth(),
          base.getUTCDate() + effectiveDelay,
          10,
          0,
          0,
          0,
        ),
      );
    })();

    const actorIds = Array.from(
      new Set(
        history
          .map((h) => h.actorUserId)
          .filter((id): id is number => typeof id === 'number' && id > 0),
      ),
    );
    const actors =
      actorIds.length > 0 && this.prisma.user?.findMany
        ? await this.prisma.user
            .findMany({
              where: { id: { in: actorIds } },
              select: { id: true, firstName: true, lastName: true, email: true },
            })
            .catch(() => [])
        : [];
    const actorMap = new Map(actors.map((u) => [u.id, u]));

    const dedupedWorks = Array.from(
      new Map((subWorks || []).map((w: any) => [w.id ?? JSON.stringify(w), w])).values(),
    );
    const matchedSubWorks = sub
      ? dedupedWorks.filter((w: any) => w.subscriptionId === sub.id)
      : dedupedWorks;
    const scopedWorks =
      sub && matchedSubWorks.length === 0
        ? dedupedWorks.filter((w: any) => w.subscriptionId == null)
        : matchedSubWorks;

    const firstWork =
      scopedWorks.find((w: any) => w.status !== WorkStatus.CANCELLED && w.scheduledDate) ||
      null;

    const activityCounts = {
      active: scopedWorks.filter(
        (w: any) =>
          w.status !== WorkStatus.CANCELLED && w.status !== WorkStatus.COMPLETED,
      ).length,
      completed: scopedWorks.filter(
        (w: any) => w.status === WorkStatus.COMPLETED,
      ).length,
      cancelled: scopedWorks.filter(
        (w: any) => w.status === WorkStatus.CANCELLED,
      ).length,
    };

    return {
      customer,
      subscriptionId: sub?.id ?? null,
      subscriptionStatus: sub?.status ?? null,
      source: sub ? this.subscriptionSource(sub) : null,
      planName: sub?.plan?.name ?? null,
      planPurchaseDate: purchaseDate,
      planActivationDate: activationBase,
      calculatedScheduledStartDate,
      calendarScheduledDate: sub?.calendarScheduledStartDate ?? null,
      actualCalendarStartDate: firstWork?.scheduledDate ?? null,
      delayDays: effectiveDelay,
      activityCounts,
      configSource:
        sub?.calendarConfigSource ??
        (customer.calendarDelayDays !== null ||
        customer.calendarCustomStartDate !== null
          ? 'CUSTOMER'
          : sub?.plan?.calendarDelayDays !== null &&
              sub?.plan?.calendarDelayDays !== undefined
            ? 'PLAN'
            : 'GLOBAL'),
      generationStatus:
        sub?.calendarGenerationStatus ??
        (firstWork ? 'GENERATED' : sub ? 'PENDING' : 'NO_ACTIVE_PLAN'),
      lastGeneratedAt: sub?.calendarLastGeneratedAt ?? null,
      history: history.map((h) => {
        const actor = h.actorUserId ? actorMap.get(h.actorUserId) : null;
        const fullName = actor
          ? [actor.firstName, actor.lastName].filter(Boolean).join(' ').trim()
          : '';
        return {
          ...h,
          updatedBy:
            fullName ||
            actor?.email ||
            (h.actorUserId ? `Admin #${h.actorUserId}` : 'System'),
        };
      }),
    };
  }

  async rescheduleCustomerCalendar(
    customerId: number,
    dto: {
      newStartDate?: string;
      delayDays?: number;
      immediate?: boolean;
      notes?: string;
    },
    actorUserId?: number,
    opts: { subscriptionId?: number; reason?: string } = {},
  ) {
    // Per-subscription mode targets exactly that plan and never writes the customer-wide date.
    let sub = await this.prisma.customerSubscription.findFirst({
      where: opts.subscriptionId
        ? { id: opts.subscriptionId, customerId, deletedAt: null }
        : { customerId, deletedAt: null, status: 'ACTIVE' },
      orderBy: { createdAt: 'desc' },
    });
    if (!sub && !opts.subscriptionId) {
      const candidateSubs = await this.prisma.customerSubscription.findMany({
        where: { customerId, deletedAt: null, status: { in: ['TRIAL', 'PAST_DUE', 'PENDING'] } },
        orderBy: { createdAt: 'desc' },
        include: {
          plan: true,
          invoices: { where: { deletedAt: null }, select: { id: true, status: true, paidAmount: true, totalAmount: true } },
        },
      });
      const globalSetting = await this.prisma.generalSetting.findFirst({ where: { singletonKey: 'DEFAULT' } });
      for (const cand of candidateSubs) {
        if (cand.status === 'TRIAL' || cand.status === 'PAST_DUE') {
          sub = cand;
          break;
        }
        const paid = Math.max(
          Number(cand.paidAmount || 0),
          ...(cand.invoices || []).map((i: any) => Number(i.paidAmount || 0)),
        );
        const fullyPaid = (cand.invoices || []).some((i: any) => i.status === 'PAID');
        const pol = resolvePartialPaymentPolicy(globalSetting, cand.plan);
        if (paid > 0.01 && (fullyPaid || pol.activateOnPartial)) {
          sub = await this.prisma.customerSubscription.update({
            where: { id: cand.id },
            data: { status: 'ACTIVE', startDate: cand.startDate ?? new Date() },
          });
          break;
        }
      }
    }
    if (!sub) {
      throw new NotFoundException(
        opts.subscriptionId ? 'Subscription not found for this customer.' : 'No active subscription found for this customer.',
      );
    }
    if (opts.subscriptionId && sub.status !== 'ACTIVE') {
      throw new BadRequestException('Calendar scheduling can only be changed for an ACTIVE subscription (a pending/unpaid plan has no calendar yet).');
    }

    const now = new Date();
    let targetDate: Date;
    let resolvedDelay = sub.calendarDelayDaysSnapshot ?? 2;

    if (dto.immediate) {
      targetDate = new Date(
        Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate(),
          10,
          0,
          0,
          0,
        ),
      );
      resolvedDelay = 0;
    } else if (dto.newStartDate) {
      const parsed = new Date(dto.newStartDate);
      if (Number.isNaN(parsed.getTime())) {
        throw new BadRequestException('Invalid newStartDate.');
      }
      targetDate = new Date(
        Date.UTC(
          parsed.getUTCFullYear(),
          parsed.getUTCMonth(),
          parsed.getUTCDate(),
          10,
          0,
          0,
          0,
        ),
      );
    } else if (typeof dto.delayDays === 'number') {
      if (dto.delayDays < 0 || dto.delayDays > 365) {
        throw new BadRequestException('delayDays must be between 0 and 365.');
      }
      const base = sub.startDate ? new Date(sub.startDate) : new Date(effectivePurchaseDate(sub) ?? sub.createdAt);
      targetDate = new Date(
        Date.UTC(
          base.getUTCFullYear(),
          base.getUTCMonth(),
          base.getUTCDate() + Math.floor(dto.delayDays),
          10,
          0,
          0,
          0,
        ),
      );
      resolvedDelay = Math.floor(dto.delayDays);
    } else {
      throw new BadRequestException(
        'Provide newStartDate, delayDays, or immediate=true.',
      );
    }

    const previousStartDate = sub.calendarScheduledStartDate;

    await this.prisma.customerSubscription.update({
      where: { id: sub.id },
      data: {
        calendarScheduledStartDate: targetDate,
        calendarDelayDaysSnapshot: resolvedDelay,
        calendarConfigSource: 'MANUAL',
        calendarGenerationStatus: 'PENDING',
      },
    });

    if (!opts.subscriptionId) {
      await this.prisma.customer
        .update({
          where: { id: customerId },
          data: { calendarCustomStartDate: targetDate },
        })
        .catch(() => null);
    }

    const reconcileResult: any =
      typeof (this.workService as any).reconcilePlanSchedules === 'function'
        ? await (this.workService as any).reconcilePlanSchedules(
            customerId,
            sub.id,
            targetDate,
          )
        : await this.workService.generatePlanSchedules(customerId, sub.id);

    if (reconcileResult?.success) {
      await this.prisma.customerSubscription.update({
        where: { id: sub.id },
        data: {
          calendarScheduledStartDate: targetDate,
          calendarDelayDaysSnapshot: resolvedDelay,
          calendarConfigSource: 'MANUAL',
          calendarGenerationStatus: 'GENERATED',
          calendarLastGeneratedAt: new Date(),
        },
      });
    }

    await this.prisma.customerCalendarScheduleLog.create({
      data: {
        customerId,
        subscriptionId: sub.id,
        action: dto.immediate ? 'IMMEDIATE_TRIGGER' : 'RESCHEDULED',
        previousStartDate,
        newStartDate: targetDate,
        delayDays: resolvedDelay,
        configSource: 'MANUAL',
        status: reconcileResult?.success ? 'SUCCESS' : 'FAILED',
        notes:
          (opts.reason ? `Reason: ${opts.reason} | ` : '') +
          (dto.notes ||
          (dto.immediate
            ? `Immediate schedule reconciled (updated=${reconcileResult?.updatedCount ?? 0}, created=${reconcileResult?.createdCount ?? 0}, deduplicated=${reconcileResult?.deduplicatedCount ?? 0})`
            : `Calendar reconciled (updated=${reconcileResult?.updatedCount ?? 0}, created=${reconcileResult?.createdCount ?? 0}, preserved=${reconcileResult?.preservedCount ?? 0}, deduplicated=${reconcileResult?.deduplicatedCount ?? 0})`)),
        actorUserId: actorUserId ?? null,
      },
    });

    return {
      success: Boolean(reconcileResult?.success),
      scheduledStartDate: targetDate,
      updatedCount: reconcileResult?.updatedCount ?? 0,
      createdCount: reconcileResult?.createdCount ?? 0,
      preservedCount: reconcileResult?.preservedCount ?? 0,
      deduplicatedCount: reconcileResult?.deduplicatedCount ?? 0,
    };
  }

  private subscriptionSource(sub: any): string {
    if ((sub.invoices || []).some((i: any) => String(i.source).toUpperCase() === 'POS')) return 'POS';
    if (sub.proposalId) return 'PROPOSAL';
    if (isCustomBuilderSubscription(sub)) return 'CUSTOM';
    return 'CUSTOMER_APP';
  }

  /** All subscriptions of a customer with their independently editable dates. */
  async listPlanDates(customerId: number) {
    const customer = await this.prisma.customer.findFirst({ where: { id: customerId, deletedAt: null }, select: { id: true } });
    if (!customer) throw new NotFoundException(`Customer #${customerId} not found.`);
    const subs = await this.prisma.customerSubscription.findMany({
      where: { customerId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      include: {
        plan: { select: { name: true, code: true } },
        invoices: { where: { deletedAt: null }, select: { source: true } },
        customPlanOrders: { select: { id: true }, take: 1 },
      },
    });
    return subs.map((s: any) => ({
      id: s.id,
      planName: s.plan?.name ?? 'Plan',
      planCode: s.plan?.code ?? null,
      status: s.status,
      billingCycle: s.billingCycle,
      source: this.subscriptionSource(s),
      startDate: s.startDate,
      endDate: s.endDate,
      purchaseDate: effectivePurchaseDate(s),
      purchaseDateOverridden: s.purchaseDate != null,
      suggestedEndDate: calculatePlanExpiry(s.startDate, billingCycleDurationMonths(s.billingCycle)),
      calendarScheduledStartDate: s.calendarScheduledStartDate,
      calendarDelayDays: s.calendarDelayDaysSnapshot,
      calendarGenerationStatus: s.calendarGenerationStatus,
      calendarLastGeneratedAt: s.calendarLastGeneratedAt,
      canEditPlanDates: s.status !== 'CANCELED',
      canEditCalendar: s.status === 'ACTIVE',
    }));
  }

  /** Generated schedules of one subscription (employee + status) and which can still be moved. */
  async getSubscriptionCalendar(customerId: number, subscriptionId: number) {
    const sub = await this.prisma.customerSubscription.findFirst({
      where: { id: subscriptionId, customerId, deletedAt: null },
      select: { id: true },
    });
    if (!sub) throw new NotFoundException('Subscription not found for this customer.');
    const [works, history] = await Promise.all([
      this.prisma.work.findMany({
        where: { customerId, subscriptionId },
        orderBy: [{ scheduledDate: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          title: true,
          scheduledDate: true,
          status: true,
          assignedTo: { select: { id: true, firstName: true, lastName: true } },
        },
      }),
      this.prisma.customerCalendarScheduleLog.findMany({
        where: { customerId, subscriptionId },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
    ]);
    const movable = (st: WorkStatus) => st === WorkStatus.SCHEDULED || st === WorkStatus.ASSIGNED;
    const rows = works.map((w: any) => ({
      id: w.id,
      title: w.title,
      scheduledDate: w.scheduledDate,
      status: w.status,
      assignedTo: w.assignedTo ? { id: w.assignedTo.id, name: [w.assignedTo.firstName, w.assignedTo.lastName].filter(Boolean).join(' ') } : null,
      reschedulable: movable(w.status),
    }));
    return {
      subscriptionId,
      schedules: rows,
      counts: {
        total: rows.length,
        reschedulable: rows.filter((r) => r.reschedulable).length,
        preserved: rows.filter((r) => !r.reschedulable && r.status !== WorkStatus.CANCELLED).length,
        cancelled: rows.filter((r) => r.status === WorkStatus.CANCELLED).length,
      },
      history,
    };
  }

  /**
   * Edits ONE subscription's start/end dates. Does not create a subscription, does not touch
   * schedules, payments or the customer-level calendar settings.
   */
  async updateSubscriptionDates(customerId: number, subscriptionId: number, dto: PlanDateEditInput, actorUserId?: number, actorName?: string) {
    const sub = await this.prisma.customerSubscription.findFirst({
      where: { id: subscriptionId, customerId, deletedAt: null },
    });
    if (!sub) throw new NotFoundException('Subscription not found for this customer.');

    const edit = validatePlanDateEdit(sub, dto);
    const updated = await this.prisma.customerSubscription.update({
      where: { id: sub.id },
      data: { startDate: edit.startDate, endDate: edit.endDate },
    });

    if (edit.startChanged) {
      const cycleMonths = billingCycleDurationMonths(sub.billingCycle);
      const recalculatedNextDate = calculateSecondInstallmentDate({
        purchaseDate: effectivePurchaseDate(sub) ?? edit.startDate,
        startDate: edit.startDate,
        endDate: edit.endDate,
        durationMonths: cycleMonths,
      });
      await this.prisma.invoice
        ?.updateMany?.({
          where: {
            subscriptionId: sub.id,
            deletedAt: null,
            balanceAmount: { gt: 0.01 },
            status: { not: 'CANCELLED' },
          },
          data: {
            nextInstallmentDate: recalculatedNextDate,
            nextBillingDate: edit.endDate,
          },
        })
        ?.catch(() => null);
      await this.prisma.subscriptionInstallment
        ?.updateMany?.({
          where: {
            subscriptionId: sub.id,
            installmentNumber: { gt: 1 },
            status: { in: ['PENDING', 'OVERDUE'] },
          },
          data: { dueDate: recalculatedNextDate },
        })
        ?.catch(() => null);
    } else if (edit.endDate.getTime() !== new Date(sub.endDate).getTime()) {
      await this.prisma.invoice
        ?.updateMany?.({
          where: {
            subscriptionId: sub.id,
            deletedAt: null,
            status: { not: 'CANCELLED' },
          },
          data: { nextBillingDate: edit.endDate },
        })
        ?.catch(() => null);
    }

    const details = {
      subscriptionId: sub.id,
      oldStartDate: sub.startDate,
      newStartDate: edit.startDate,
      oldEndDate: sub.endDate,
      newEndDate: edit.endDate,
      endDateOverride: edit.endIsOverride,
      reason: edit.reason,
    };
    await this.prisma.customerCalendarScheduleLog.create({
      data: {
        customerId,
        subscriptionId: sub.id,
        action: 'PLAN_DATES_UPDATED',
        previousStartDate: sub.startDate,
        newStartDate: edit.startDate,
        configSource: 'MANUAL',
        status: 'SUCCESS',
        notes: `Reason: ${edit.reason} | plan period ${sub.startDate.toISOString().slice(0, 10)}..${sub.endDate.toISOString().slice(0, 10)} -> ${edit.startDate.toISOString().slice(0, 10)}..${edit.endDate.toISOString().slice(0, 10)}${edit.endIsOverride ? ' (end date override)' : ''}`,
        actorUserId: actorUserId ?? null,
      },
    });
    await this.prisma.auditLog
      .create({
        data: {
          customerId,
          userId: actorUserId ?? null,
          userName: actorName ?? null,
          action: 'UPDATE',
          module: 'Subscriptions',
          description: `Plan dates changed for subscription #${sub.id}`,
          entityType: 'CustomerSubscription',
          entityId: String(sub.id),
          details: details as any,
        },
      })
      .catch(() => null); // audit trail is mirrored; the schedule log above is the durable record

    return {
      success: true,
      subscription: { id: updated.id, startDate: updated.startDate, endDate: updated.endDate, status: updated.status },
      suggestedEndDate: edit.suggestedEndDate,
      // Plan dates and calendar are separate: tell the admin if the calendar was left as is.
      calendarUnchanged: true,
      message: 'Plan dates updated. Calendar schedules were not changed; reschedule the calendar separately if needed.',
    };
  }

  /**
   * Sets the business purchase date of ONE subscription. Touches only
   * customer_subscriptions.purchaseDate (+ history/audit): never createdAt, payments, invoices,
   * amounts, plan period or existing calendar entries. An already-generated calendar is left as is
   * (the admin reschedules it explicitly); an ungenerated one uses the new date when it is generated.
   */
  async updatePurchaseDate(
    customerId: number,
    subscriptionId: number,
    dto: { purchaseDate?: string | null; reason?: string | null },
    actorUserId?: number,
    actorName?: string,
  ) {
    const sub = await this.prisma.customerSubscription.findFirst({
      where: { id: subscriptionId, customerId, deletedAt: null },
    });
    if (!sub) throw new NotFoundException('Subscription not found for this customer.');

    const edit = validatePurchaseDateEdit(sub as any, dto);
    const calendarGenerated =
      String(sub.calendarGenerationStatus || '').toUpperCase() === 'GENERATED' || sub.calendarScheduledStartDate != null;
    const calendarNote = calendarGenerated
      ? 'Calendar already generated: existing entries were not changed. Reschedule the calendar separately if needed.'
      : 'Calendar is not generated yet: it will use the new purchase date when generated.';

    if (!edit.changed) {
      return { success: true, changed: false, purchaseDate: edit.previousDate, calendarGenerated, message: 'Purchase date is already set to this date.' };
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.customerSubscription.update({
        where: { id: sub.id },
        data: { purchaseDate: edit.newDate },
        select: { id: true, purchaseDate: true, createdAt: true },
      });
      await tx.subscriptionPurchaseDateHistory.create({
        data: {
          subscriptionId: sub.id,
          customerId,
          previousDate: edit.previousDate,
          newDate: edit.newDate,
          reason: edit.reason,
          updatedById: actorUserId ?? null,
          updatedByName: actorName ?? null,
        },
      });
      return u;
    });

    await this.prisma.auditLog
      .create({
        data: {
          customerId,
          userId: actorUserId ?? null,
          userName: actorName ?? null,
          action: 'UPDATE',
          module: 'Subscriptions',
          description: `Purchase date changed for subscription #${sub.id}`,
          entityType: 'CustomerSubscription',
          entityId: String(sub.id),
          details: { subscriptionId: sub.id, oldPurchaseDate: edit.previousDate, newPurchaseDate: edit.newDate, reason: edit.reason } as any,
        },
      })
      .catch(() => null); // the history table above is the durable record

    return {
      success: true,
      changed: true,
      purchaseDate: updated.purchaseDate,
      calendarGenerated,
      calendarUnchanged: calendarGenerated,
      message: `Purchase date updated. ${calendarNote}`,
    };
  }

  async getPurchaseDateHistory(customerId: number, subscriptionId: number) {
    return this.prisma.subscriptionPurchaseDateHistory.findMany({
      where: { customerId, subscriptionId },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    });
  }

  async cancelPendingSchedule(customerId: number, actorUserId?: number) {
    const sub = await this.prisma.customerSubscription.findFirst({
      where: { customerId, deletedAt: null, status: 'ACTIVE' },
      orderBy: { createdAt: 'desc' },
    });
    if (!sub) {
      throw new NotFoundException(
        'No active subscription found for this customer.',
      );
    }

    await this.prisma.work.updateMany({
      where: {
        customerId,
        subscriptionId: sub.id,
        status: { in: [WorkStatus.SCHEDULED, WorkStatus.ASSIGNED] },
      },
      data: { status: WorkStatus.CANCELLED },
    });

    await this.prisma.customerSubscription.update({
      where: { id: sub.id },
      data: { calendarGenerationStatus: 'CANCELLED' },
    });

    await this.prisma.customerCalendarScheduleLog.create({
      data: {
        customerId,
        subscriptionId: sub.id,
        action: 'CANCELLED',
        previousStartDate: sub.calendarScheduledStartDate,
        configSource: 'MANUAL',
        status: 'SUCCESS',
        notes: 'Pending calendar scheduling cancelled by Admin',
        actorUserId: actorUserId ?? null,
      },
    });

    return { success: true };
  }
}
