import { ConflictException, NotFoundException } from '@nestjs/common';
import { WorkSessionService } from './work-session.service';

describe('WorkSessionService', () => {
  const createMockPrisma = () => {
    const sessions: any[] = [];
    const pauseHistories: any[] = [];
    const events: any[] = [];
    let seq = 1;

    const prisma: any = {
      $transaction: jest.fn(async (fn: any) => fn(prisma)),
      hrmProject: {
        findFirst: jest.fn().mockResolvedValue({ id: 10 }),
      },
      hrmProjectTask: {
        findFirst: jest.fn().mockResolvedValue({ id: 20, projectId: 10 }),
      },
      workSession: {
        findFirst: jest.fn(async ({ where }: any) => {
          return (
            sessions.find((s) => {
              if (where.customerId && s.customerId !== where.customerId) return false;
              if (where.employeeId && s.employeeId !== where.employeeId) return false;
              if (where.status?.in && !where.status.in.includes(s.status)) return false;
              return true;
            }) ?? null
          );
        }),
        create: jest.fn(async ({ data }: any) => {
          const row = {
            id: seq++,
            customerId: data.customerId,
            employeeId: data.employeeId,
            projectId: data.projectId ?? null,
            taskId: data.taskId ?? null,
            startTime: data.startTime,
            endTime: null,
            status: data.status,
            accumulatedWorkSeconds: data.accumulatedWorkSeconds,
            accumulatedPauseSeconds: data.accumulatedPauseSeconds,
            currentPauseStartedAt: null,
            lastResumedAt: data.lastResumedAt,
            notes: data.notes ?? null,
            events: [],
            pauseHistory: [],
          };
          if (data.events?.create) {
            const ev = { id: seq++, workSessionId: row.id, ...data.events.create };
            events.push(ev);
            row.events.push(ev);
          }
          sessions.push(row);
          return row;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const match = sessions.find((s) => {
            if (where.id && s.id !== where.id) return false;
            if (where.customerId && s.customerId !== where.customerId) return false;
            if (where.employeeId && s.employeeId !== where.employeeId) return false;
            if (typeof where.status === 'string' && s.status !== where.status) return false;
            if (where.status?.in && !where.status.in.includes(s.status)) return false;
            return true;
          });
          if (!match) return { count: 0 };
          Object.assign(match, data);
          return { count: 1 };
        }),
        findUnique: jest.fn(async ({ where }: any) => {
          const row = sessions.find((s) => s.id === where.id);
          if (!row) return null;
          return {
            ...row,
            events: events.filter((e) => e.workSessionId === row.id),
            pauseHistory: pauseHistories.filter((p) => p.workSessionId === row.id),
          };
        }),
        findMany: jest.fn(async () => sessions),
        count: jest.fn(async () => sessions.length),
      },
      workPauseHistory: {
        create: jest.fn(async ({ data }: any) => {
          const p = { id: seq++, resumedAt: null, durationSeconds: 0, ...data };
          pauseHistories.push(p);
          return p;
        }),
        findFirst: jest.fn(async ({ where }: any) => {
          return (
            [...pauseHistories]
              .reverse()
              .find(
                (p) =>
                  p.workSessionId === where.workSessionId &&
                  (where.resumedAt === null ? p.resumedAt === null : true),
              ) ?? null
          );
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const p = pauseHistories.find((x) => x.id === where.id);
          if (p) Object.assign(p, data);
          return p;
        }),
      },
      workSessionEvent: {
        create: jest.fn(async ({ data }: any) => {
          const ev = { id: seq++, ...data };
          events.push(ev);
          return ev;
        }),
      },
    };

    return { prisma, sessions, pauseHistories, events };
  };

  afterEach(() => {
    jest.useRealTimers();
  });

  it('prevents overlapping sessions and duplicate pause/resume', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-10T10:00:00.000Z'));

    const { prisma } = createMockPrisma();
    const service = new WorkSessionService(prisma);

    await expect(service.pause(1, 5, {})).rejects.toThrow(NotFoundException);

    const started = await service.start(1, 5, { projectId: 10 });
    expect(started.status).toBe('IN_PROGRESS');

    await expect(service.start(1, 5, { projectId: 10 })).rejects.toThrow(
      ConflictException,
    );

    jest.setSystemTime(new Date('2026-12-10T10:15:00.000Z'));
    const paused = await service.pause(1, 5, { reason: 'Lunch' });
    expect(paused.status).toBe('PAUSED');
    expect(paused.accumulatedWorkSeconds).toBe(900);

    await expect(service.pause(1, 5, {})).rejects.toThrow(ConflictException);

    jest.setSystemTime(new Date('2026-12-10T10:25:00.000Z'));
    const resumed = await service.resume(1, 5, {});
    expect(resumed.status).toBe('IN_PROGRESS');
    expect(resumed.accumulatedPauseSeconds).toBe(600);

    await expect(service.resume(1, 5, {})).rejects.toThrow(ConflictException);
  });

  it('computes exact multi-cycle work and pause durations (6h15m work, 45m pause)', async () => {
    jest.useFakeTimers();
    const { prisma } = createMockPrisma();
    const service = new WorkSessionService(prisma);

    // 10:00 AM start
    jest.setSystemTime(new Date('2026-12-10T10:00:00.000Z'));
    await service.start(1, 7, {});

    // 12:00 PM pause (2h work = 7200s)
    jest.setSystemTime(new Date('2026-12-10T12:00:00.000Z'));
    await service.pause(1, 7, { reason: 'Break 1' });

    // Check current() while paused at 12:15 PM (app restart simulation)
    jest.setSystemTime(new Date('2026-12-10T12:15:00.000Z'));
    const midPause = await service.current(1, 7);
    expect(midPause.session?.status).toBe('PAUSED');
    expect(midPause.session?.liveWorkSeconds).toBe(7200);
    expect(midPause.session?.currentPauseSeconds).toBe(900);

    // 12:30 PM resume (30m pause = 1800s)
    jest.setSystemTime(new Date('2026-12-10T12:30:00.000Z'));
    await service.resume(1, 7, {});

    // 2:00 PM pause (1h30m work = 5400s -> total 12600s)
    jest.setSystemTime(new Date('2026-12-10T14:00:00.000Z'));
    await service.pause(1, 7, { reason: 'Break 2' });

    // 2:15 PM resume (15m pause = 900s -> total 2700s)
    jest.setSystemTime(new Date('2026-12-10T14:15:00.000Z'));
    await service.resume(1, 7, {});

    // 5:00 PM complete (2h45m work = 9900s -> total 22500s = 6h15m)
    jest.setSystemTime(new Date('2026-12-10T17:00:00.000Z'));
    const completed = await service.complete(1, 7, {});

    expect(completed.status).toBe('COMPLETED');
    expect(completed.accumulatedWorkSeconds).toBe(22500); // 6h 15m
    expect(completed.accumulatedPauseSeconds).toBe(2700); // 45m
    expect(completed.totalSessionSeconds).toBe(25200); // 7h total
    expect(completed.pauseHistory).toHaveLength(2);
    expect(completed.events.map((e: any) => e.eventType)).toEqual([
      'STARTED',
      'PAUSED',
      'RESUMED',
      'PAUSED',
      'RESUMED',
      'COMPLETED',
    ]);
  });
});
