import { calculateDefaultNextPaymentDate } from './subscription-date.util';

describe('calculateDefaultNextPaymentDate (dynamic midpoint by subscription cycle)', () => {
  it('Monthly (1 month): ~15 days from first successful payment date', () => {
    expect(calculateDefaultNextPaymentDate('2026-12-18T10:30:00Z', 1).toISOString()).toBe('2027-01-02T00:00:00.000Z');
  });

  it('Quarterly (3 months): ~45 days from first successful payment date', () => {
    // 2026-01-01 -> 2026-04-01 (90 days) -> floor(90/2) = 45 days -> 2026-02-15
    expect(calculateDefaultNextPaymentDate('2026-01-01T08:00:00Z', 3).toISOString()).toBe('2026-02-15T00:00:00.000Z');
  });

  it('Half-Yearly (6 months): ~90 days from first successful payment date', () => {
    // 2026-01-01 -> 2026-07-01 (181 days) -> floor(181/2) = 90 days -> 2026-04-01
    expect(calculateDefaultNextPaymentDate('2026-01-01T08:00:00Z', 6).toISOString()).toBe('2026-04-01T00:00:00.000Z');
  });

  it('Yearly (12 months): ~182 days (half of 365/366 days), handles leap years', () => {
    // 2026-01-01 -> 2027-01-01 (365 days) -> +182 days -> 2026-07-02
    expect(calculateDefaultNextPaymentDate('2026-01-01T00:00:00Z', 12).toISOString()).toBe('2026-07-02T00:00:00.000Z');
    // Leap year 2024-01-01 -> 2025-01-01 (366 days) -> +183 days -> 2024-07-02
    expect(calculateDefaultNextPaymentDate('2024-01-01T00:00:00Z', 12).toISOString()).toBe('2024-07-02T00:00:00.000Z');
  });

  it('handles month-end clamping (e.g. Jan 31 + 1m -> Feb 28/29)', () => {
    // 2026-01-31 -> 2026-02-28 (28 days) -> +14 days -> 2026-02-14
    expect(calculateDefaultNextPaymentDate('2026-01-31T12:00:00Z', 1).toISOString()).toBe('2026-02-14T00:00:00.000Z');
    // Leap year 2024-01-31 -> 2024-02-29 (29 days) -> +14 days -> 2024-02-14
    expect(calculateDefaultNextPaymentDate('2024-01-31T12:00:00Z', 1).toISOString()).toBe('2024-02-14T00:00:00.000Z');
  });
});
