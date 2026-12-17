import { BadRequestException } from '@nestjs/common';
import { parseCalendarDateInput, utcCalendarDateKey } from '../../common/utils/subscription-date.util';

/** Business purchase date of a subscription: the admin override, else the real creation time. */
export function effectivePurchaseDate(sub: { purchaseDate?: Date | string | null; createdAt?: Date | string | null }): Date | null {
  const raw = sub?.purchaseDate ?? sub?.createdAt ?? null;
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

export interface PurchaseDateEditResult {
  newDate: Date;
  previousDate: Date | null;
  changed: boolean;
  reason: string | null;
}

const MIN_YEAR = 2020;
const MAX_FUTURE_DAYS = 366;

/** Pure validation (no I/O). Dates are normalised to UTC midnight, like every other plan date. */
export function validatePurchaseDateEdit(
  sub: { status: any; purchaseDate?: Date | null; createdAt: Date },
  input: { purchaseDate?: string | null; reason?: string | null },
  now: Date = new Date(),
): PurchaseDateEditResult {
  const status = String(sub.status).toUpperCase();
  if (status === 'CANCELED' || status === 'CANCELLED') {
    throw new BadRequestException('The purchase date of a cancelled subscription cannot be changed.');
  }
  if (!input.purchaseDate || !/^\d{4}-\d{2}-\d{2}/.test(String(input.purchaseDate).trim())) {
    throw new BadRequestException('purchaseDate is required in YYYY-MM-DD format.');
  }
  const newDate = parseCalendarDateInput(input.purchaseDate);
  if (!newDate) throw new BadRequestException('Invalid purchase date.');
  // Reject rollovers such as 2026-02-31 silently becoming March.
  if (utcCalendarDateKey(newDate) !== String(input.purchaseDate).trim().slice(0, 10)) {
    throw new BadRequestException('Invalid purchase date.');
  }
  if (newDate.getUTCFullYear() < MIN_YEAR) {
    throw new BadRequestException(`Purchase date cannot be before ${MIN_YEAR}.`);
  }
  if (newDate.getTime() > now.getTime() + MAX_FUTURE_DAYS * 86400000) {
    throw new BadRequestException('Purchase date cannot be more than a year in the future.');
  }
  const previousDate = effectivePurchaseDate(sub);
  const changed = !previousDate || utcCalendarDateKey(previousDate) !== utcCalendarDateKey(newDate);
  const reason = String(input.reason ?? '').trim() || null;
  return { newDate, previousDate, changed, reason };
}
