import { calculateSecondInstallmentDate } from './subscription-date.util';

const d = (v: string) => new Date(v + 'T00:00:00.000Z');
const key = (x: Date) => x.toISOString().slice(0, 10);
const plan = (purchase: string, start: string, end: string, m: number) =>
  key(calculateSecondInstallmentDate({ purchaseDate: d(purchase), startDate: d(start), endDate: d(end), durationMonths: m }));

describe('calculateSecondInstallmentDate (midpoint of the real period)', () => {
  it('monthly ~ +15 days', () => expect(plan('2026-12-01', '2026-12-03', '2027-01-03', 1)).toBe('2026-12-16'));
  it('quarterly ~ +45 days', () => expect(plan('2026-12-01', '2026-12-03', '2027-03-03', 3)).toBe('2027-01-15'));
  it('half-yearly ~ +90 days', () => expect(plan('2026-12-01', '2026-12-03', '2027-06-03', 6)).toBe('2027-03-02'));
  it('yearly ~ +182 days', () => expect(plan('2026-12-01', '2026-12-03', '2027-12-03', 12)).toBe('2027-06-01'));
  it('uses the admin-customised purchase date as the base', () =>
    expect(plan('2026-11-20', '2026-12-03', '2027-01-03', 1)).toBe('2026-12-05'));
  it('month-end purchase has no rollover surprises', () =>
    expect(plan('2026-01-31', '2026-02-02', '2026-03-02', 1)).toBe('2026-02-14'));
  it('falls back to the billing cycle when period dates are missing', () =>
    expect(key(calculateSecondInstallmentDate({ purchaseDate: d('2026-12-01'), durationMonths: 1 }))).toBe('2026-12-16'));
  it('a future second installment is not in the past for a fresh purchase', () => {
    const today = new Date();
    const second = calculateSecondInstallmentDate({ purchaseDate: today, startDate: today, endDate: new Date(today.getTime() + 30 * 86400000), durationMonths: 1 });
    expect(second.getTime()).toBeGreaterThan(today.getTime());
  });
});
