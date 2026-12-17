import { BadRequestException } from '@nestjs/common';
import { effectivePurchaseDate, validatePurchaseDateEdit } from './purchase-date-edit.util';

const created = new Date('2026-12-01T09:30:00.000Z');
const sub = (o: any = {}) => ({ status: 'ACTIVE', createdAt: created, purchaseDate: null, ...o });
const now = new Date('2026-12-18T00:00:00.000Z');

describe('purchase date edit', () => {
  it('falls back to createdAt, override wins', () => {
    expect(effectivePurchaseDate(sub())).toEqual(created);
    const o = new Date('2026-11-20T00:00:00.000Z');
    expect(effectivePurchaseDate(sub({ purchaseDate: o }))).toEqual(o);
  });
  it('normalises to UTC midnight and reports previous date', () => {
    const r = validatePurchaseDateEdit(sub(), { purchaseDate: '2026-11-20', reason: ' fix ' }, now);
    expect(r.newDate.toISOString()).toBe('2026-11-20T00:00:00.000Z');
    expect(r.previousDate).toEqual(created);
    expect(r.changed).toBe(true);
    expect(r.reason).toBe('fix');
  });
  it('same calendar day is not a change', () => {
    expect(validatePurchaseDateEdit(sub(), { purchaseDate: '2026-12-01' }, now).changed).toBe(false);
  });
  it.each(['', 'abc', '2026-02-31', '2019-12-01', '2028-01-01'])('rejects %p', (v) => {
    expect(() => validatePurchaseDateEdit(sub(), { purchaseDate: v }, now)).toThrow(BadRequestException);
  });
  it('rejects cancelled subscriptions', () => {
    expect(() => validatePurchaseDateEdit(sub({ status: 'CANCELED' }), { purchaseDate: '2026-11-20' }, now)).toThrow(BadRequestException);
  });
});
