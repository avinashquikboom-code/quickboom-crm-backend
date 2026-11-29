import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AssignTelecallerTargetDto, UpdateTelecallerTargetDto } from './dto/telecaller-targets.dto';
import { TelecallerTargetsService } from './telecaller-targets.service';

const base = { employeeId: 7, metricKey: 'OUTGOING_CALLS', targetValue: 120, effectiveDate: '2026-11-30' };
const check = (cls: any, body: object) =>
  validate(plainToInstance(cls, body), { whitelist: true, forbidNonWhitelisted: true });

describe('daily-only target DTOs', () => {
  it('accepts a target without period or recurrence (new Admin Panel)', async () => {
    expect(await check(AssignTelecallerTargetDto, base)).toHaveLength(0);
  });

  it('still accepts periodType=DAILY and recurrence from older clients', async () => {
    expect(await check(AssignTelecallerTargetDto, { ...base, periodType: 'daily', recurrence: 'RECURRING' })).toHaveLength(0);
    expect(await check(UpdateTelecallerTargetDto, { recurrence: 'ONE_TIME' })).toHaveLength(0);
  });

  it.each(['WEEKLY', 'MONTHLY'])('rejects %s instead of silently creating a daily target', async (periodType) => {
    const errors = await check(AssignTelecallerTargetDto, { ...base, periodType });
    expect(errors.find((e) => e.property === 'periodType')?.constraints?.isIn).toMatch(/Only daily targets/);
  });
});

describe('assignTargets / updateTarget (daily-only)', () => {
  const make = (existing: any = null) => {
    const tx: any = {
      telecallerTargetAssignment: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }) => ({ id: 1, ...data })),
        update: jest.fn(async ({ data }) => ({ ...existing, ...data })),
      },
      telecallerTargetHistory: { create: jest.fn() },
    };
    const prisma: any = {
      $transaction: jest.fn((fn) => fn(tx)),
      telecallerTargetAssignment: { findFirst: jest.fn().mockResolvedValue(existing) },
    };
    const service: any = new TelecallerTargetsService(prisma);
    service.resolveCustomerId = jest.fn().mockResolvedValue(1);
    service.refreshSnapshotsForTargetScope = jest.fn().mockResolvedValue(undefined);
    return { tx, service };
  };

  it('stores a new target as a persistent DAILY target with no end date', async () => {
    const { tx, service } = make();
    await service.assignTargets({ id: 5 }, 1, { ...base });
    const data = tx.telecallerTargetAssignment.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ periodType: 'DAILY', recurrence: 'RECURRING', targetValue: 120, expiryDate: null, isActive: true });
  });

  it('keeps a legacy ONE_TIME request to that single IST day instead of making it permanent', async () => {
    const { tx, service } = make();
    await service.assignTargets({ id: 5 }, 1, { ...base, recurrence: 'ONE_TIME' });
    const data = tx.telecallerTargetAssignment.create.mock.calls[0][0].data;
    expect(data.expiryDate.toISOString()).toBe('2026-11-30T18:29:59.999Z'); // 23:59:59.999 IST
  });

  it('refuses to reactivate a retired weekly target', async () => {
    const { tx, service } = make({ id: 3, customerId: 1, periodType: 'WEEKLY', isActive: false, effectiveDate: new Date('2026-11-01') });
    await expect(service.updateTarget({ id: 5 }, 1, 3, { isActive: true })).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.telecallerTargetAssignment.update).not.toHaveBeenCalled();
  });

  it('updates the value of a daily target, audits it, and no longer rewrites recurrence', async () => {
    const { tx, service } = make({ id: 4, customerId: 1, periodType: 'DAILY', recurrence: 'ONE_TIME', isActive: true, targetValue: 120, effectiveDate: new Date('2026-11-01') });
    await service.updateTarget({ id: 5 }, 1, 4, { targetValue: 150 });
    const data = tx.telecallerTargetAssignment.update.mock.calls[0][0].data;
    expect(data.targetValue).toBe(150);
    expect('recurrence' in data).toBe(false);
    expect(tx.telecallerTargetHistory.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: 'UPDATED' }) }));
  });
});

describe('resolveActiveAssignmentsForDate (persistent daily target)', () => {
  it('returns the same assigned target on every day from the effective date, ignoring legacy recurrence', async () => {
    const row = { id: 1, employeeId: 7, metricKey: 'OUTGOING_CALLS', targetValue: 120, isOverride: false, recurrence: 'ONE_TIME', effectiveDate: new Date('2026-11-29T18:30:00Z'), expiryDate: null };
    const prisma: any = { telecallerTargetAssignment: { findMany: jest.fn().mockResolvedValue([row]) } };
    const service: any = new TelecallerTargetsService(prisma);
    for (const day of ['2026-11-30', '2026-12-01', '2026-12-02']) { // Mon, Tue, Wed
      const resolved = await service.resolveActiveAssignmentsForDate(1, { id: 7 }, day);
      expect(resolved.map((r: any) => r.targetValue)).toEqual([120]);
    }
    expect(await service.resolveActiveAssignmentsForDate(1, { id: 7 }, '2026-11-29')).toEqual([]);
    expect(prisma.telecallerTargetAssignment.findMany.mock.calls[0][0].where).toMatchObject({ periodType: 'DAILY', isActive: true });
  });
});

describe('single source of truth for the daily call target', () => {
  const resolve = async (rows: any[], day = '2026-11-30', employee: any = { id: 7, departmentId: 3 }) => {
    const prisma: any = { telecallerTargetAssignment: { findMany: jest.fn().mockResolvedValue(rows) } };
    const service: any = new TelecallerTargetsService(prisma);
    const [call] = await service.resolveActiveAssignmentsForDate(1, employee, day);
    return call?.targetValue ?? null;
  };
  const row = (id: number, targetValue: number, extra: any = {}) => ({
    id, employeeId: 7, departmentId: null, metricKey: 'OUTGOING_CALLS', targetValue, isOverride: false,
    effectiveDate: new Date('2026-11-01T00:00:00Z'), expiryDate: null, ...extra,
  });

  it.each([5, 60, 100, 120])('resolves the exact assigned target of %i calls', async (value) => {
    expect(await resolve([row(1, value)])).toBe(value);
  });

  it('a newer target wins over an older open-ended "override" (the stale 5-call case)', async () => {
    const staleOverride = row(1, 5, { isOverride: true, effectiveDate: new Date('2026-11-01T00:00:00Z') });
    const latest = row(2, 120, { effectiveDate: new Date('2026-11-29T18:30:00Z') });
    expect(await resolve([staleOverride, latest])).toBe(120);
  });

  it('an employee target beats a department default', async () => {
    const department = row(1, 5, { employeeId: null, departmentId: 3, isOverride: true, effectiveDate: new Date('2026-11-29T00:00:00Z') });
    expect(await resolve([department, row(2, 120)])).toBe(120);
  });

  it('a date-limited target applies only inside its window, then the standing target returns', async () => {
    const standing = row(1, 120, { effectiveDate: new Date('2026-11-29T00:00:00Z') });
    const festival = row(2, 50, { effectiveDate: new Date('2026-11-01T00:00:00Z'), expiryDate: new Date('2026-11-30T18:29:59Z') });
    expect(await resolve([standing, festival], '2026-11-30')).toBe(50);
    expect(await resolve([standing, festival], '2026-12-01')).toBe(120);
  });

  it('returns no target (never a default) when nothing is assigned', async () => {
    expect(await resolve([])).toBeNull();
  });
});

describe('assigning a new standing target supersedes the previous one', () => {
  const make = (previous: any[]) => {
    const tx: any = {
      telecallerTargetAssignment: {
        findMany: jest.fn().mockResolvedValue(previous),
        create: jest.fn(async ({ data }) => ({ id: 99, ...data })),
        update: jest.fn(async ({ where, data }) => ({ ...previous.find((p) => p.id === where.id), ...data })),
      },
      telecallerTargetHistory: { create: jest.fn() },
    };
    const prisma: any = { $transaction: jest.fn((fn) => fn(tx)) };
    const service: any = new TelecallerTargetsService(prisma);
    service.resolveCustomerId = jest.fn().mockResolvedValue(1);
    service.refreshSnapshotsForTargetScope = jest.fn().mockResolvedValue(undefined);
    return { tx, service };
  };

  it('ends the old target the day before and keeps it for past days, with an audit row', async () => {
    const old = { id: 5, employeeId: 7, metricKey: 'OUTGOING_CALLS', targetValue: 5, isActive: true, expiryDate: null, effectiveDate: new Date('2026-11-01T00:00:00Z') };
    const { tx, service } = make([old]);
    await service.assignTargets({ id: 1 }, 1, { metricKey: 'OUTGOING_CALLS', targetValue: 120, employeeId: 7, effectiveDate: '2026-11-30' });
    expect(tx.telecallerTargetAssignment.findMany.mock.calls[0][0].where).toMatchObject({ customerId: 1, metricKey: 'OUTGOING_CALLS', isActive: true, expiryDate: null, employeeId: 7 });
    const update = tx.telecallerTargetAssignment.update.mock.calls[0][0];
    expect(update.where).toEqual({ id: 5 });
    expect(update.data.expiryDate.toISOString()).toBe('2026-11-29T18:29:59.999Z');
    expect(tx.telecallerTargetHistory.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ assignmentId: 5, action: 'UPDATED' }) }));
    expect(tx.telecallerTargetAssignment.create.mock.calls[0][0].data).toMatchObject({ targetValue: 120, isActive: true, expiryDate: null });
  });

  it('deactivates an old target that would only start on or after the new one', async () => {
    const future = { id: 6, employeeId: 7, metricKey: 'OUTGOING_CALLS', targetValue: 5, isActive: true, expiryDate: null, effectiveDate: new Date('2026-12-05T00:00:00Z') };
    const { tx, service } = make([future]);
    await service.assignTargets({ id: 1 }, 1, { metricKey: 'OUTGOING_CALLS', targetValue: 120, employeeId: 7, effectiveDate: '2026-11-30' });
    expect(tx.telecallerTargetAssignment.update.mock.calls[0][0].data).toEqual({ isActive: false });
  });

  it('leaves the standing target alone when the new target is date-limited', async () => {
    const { tx, service } = make([]);
    await service.assignTargets({ id: 1 }, 1, { metricKey: 'OUTGOING_CALLS', targetValue: 50, employeeId: 7, effectiveDate: '2026-11-30', expiryDate: '2026-12-02' });
    expect(tx.telecallerTargetAssignment.findMany).not.toHaveBeenCalled();
  });
});
