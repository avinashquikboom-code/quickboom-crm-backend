import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CompleteWorkSessionDto,
  PauseWorkSessionDto,
  QueryWorkSessionHistoryDto,
  ResumeWorkSessionDto,
  StartWorkSessionDto,
} from './dto/work-session.dto';

const sessionInclude = {
  project: { select: { id: true, name: true, code: true } },
  task: { select: { id: true, title: true, status: true } },
  events: { orderBy: { occurredAt: 'asc' as const } },
  pauseHistory: { orderBy: { pausedAt: 'asc' as const } },
};

@Injectable()
export class WorkSessionService {
  constructor(private readonly prisma: PrismaService) {}

  private formatSession(session: any, now = new Date()) {
    if (!session) return null;
    let liveWorkSeconds = Number(session.accumulatedWorkSeconds || 0);
    let livePauseSeconds = Number(session.accumulatedPauseSeconds || 0);
    let currentPauseSeconds = 0;

    if (session.status === 'IN_PROGRESS') {
      const anchor = session.lastResumedAt
        ? new Date(session.lastResumedAt)
        : new Date(session.startTime);
      liveWorkSeconds += Math.max(
        0,
        Math.floor((now.getTime() - anchor.getTime()) / 1000),
      );
    } else if (session.status === 'PAUSED' && session.currentPauseStartedAt) {
      currentPauseSeconds = Math.max(
        0,
        Math.floor(
          (now.getTime() - new Date(session.currentPauseStartedAt).getTime()) /
            1000,
        ),
      );
      livePauseSeconds += currentPauseSeconds;
    }

    const totalSessionSeconds =
      session.status === 'COMPLETED' && session.endTime
        ? Math.max(
            0,
            Math.floor(
              (new Date(session.endTime).getTime() -
                new Date(session.startTime).getTime()) /
                1000,
            ),
          )
        : liveWorkSeconds + livePauseSeconds;

    return {
      ...session,
      serverTime: now.toISOString(),
      liveWorkSeconds,
      livePauseSeconds,
      currentPauseSeconds,
      totalSessionSeconds,
    };
  }

  async start(tenantId: number, employeeId: number, dto: StartWorkSessionDto) {
    if (!employeeId) {
      throw new BadRequestException('Employee profile not found.');
    }

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.workSession.findFirst({
        where: {
          customerId: tenantId,
          employeeId,
          status: { in: ['IN_PROGRESS', 'PAUSED'] },
        },
        select: { id: true, status: true },
      });
      if (existing) {
        throw new ConflictException(
          existing.status === 'PAUSED'
            ? 'You have a paused work session. Resume or complete it before starting a new one.'
            : 'You already have an active work session in progress.',
        );
      }

      let resolvedProjectId: number | null = dto.projectId ?? null;
      if (dto.taskId) {
        const task = await tx.hrmProjectTask.findFirst({
          where: { id: dto.taskId, customerId: tenantId, deletedAt: null },
          select: { id: true, projectId: true },
        });
        if (!task) throw new NotFoundException('Task not found.');
        resolvedProjectId = resolvedProjectId ?? task.projectId;
      } else if (resolvedProjectId) {
        const project = await tx.hrmProject.findFirst({
          where: { id: resolvedProjectId, customerId: tenantId, deletedAt: null },
          select: { id: true },
        });
        if (!project) throw new NotFoundException('Project not found.');
      }

      const now = new Date();
      const created = await tx.workSession.create({
        data: {
          customerId: tenantId,
          employeeId,
          projectId: resolvedProjectId,
          taskId: dto.taskId ?? null,
          startTime: now,
          lastResumedAt: now,
          status: 'IN_PROGRESS',
          accumulatedWorkSeconds: 0,
          accumulatedPauseSeconds: 0,
          notes: dto.notes?.trim() || null,
          events: {
            create: {
              customerId: tenantId,
              employeeId,
              eventType: 'STARTED',
              occurredAt: now,
              note: dto.notes?.trim() || null,
            },
          },
        },
        include: sessionInclude,
      });

      return this.formatSession(created, now);
    });
  }

  async current(tenantId: number, employeeId: number) {
    const now = new Date();
    const active = await this.prisma.workSession.findFirst({
      where: {
        customerId: tenantId,
        employeeId,
        status: { in: ['IN_PROGRESS', 'PAUSED'] },
      },
      orderBy: { startTime: 'desc' },
      include: sessionInclude,
    });

    return {
      session: this.formatSession(active, now),
      serverTime: now.toISOString(),
    };
  }

  async pause(tenantId: number, employeeId: number, dto: PauseWorkSessionDto) {
    return this.prisma.$transaction(async (tx) => {
      const active = await tx.workSession.findFirst({
        where: {
          customerId: tenantId,
          employeeId,
          status: { in: ['IN_PROGRESS', 'PAUSED'] },
        },
        orderBy: { startTime: 'desc' },
      });

      if (!active) {
        throw new NotFoundException('No active work session found to pause.');
      }
      if (active.status === 'PAUSED') {
        throw new ConflictException('Work session is already paused.');
      }

      const now = new Date();
      const anchor = active.lastResumedAt
        ? new Date(active.lastResumedAt)
        : new Date(active.startTime);
      const workedDelta = Math.max(
        0,
        Math.floor((now.getTime() - anchor.getTime()) / 1000),
      );
      const nextWorkSeconds = active.accumulatedWorkSeconds + workedDelta;

      const updated = await tx.workSession.updateMany({
        where: {
          id: active.id,
          customerId: tenantId,
          employeeId,
          status: 'IN_PROGRESS',
        },
        data: {
          status: 'PAUSED',
          accumulatedWorkSeconds: nextWorkSeconds,
          currentPauseStartedAt: now,
          lastResumedAt: null,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException('Work session state changed. Please retry.');
      }

      const reason = dto.reason?.trim() || null;
      await tx.workPauseHistory.create({
        data: {
          customerId: tenantId,
          workSessionId: active.id,
          employeeId,
          pausedAt: now,
          reason,
        },
      });
      await tx.workSessionEvent.create({
        data: {
          customerId: tenantId,
          workSessionId: active.id,
          employeeId,
          eventType: 'PAUSED',
          occurredAt: now,
          note: reason,
        },
      });

      const refreshed = await tx.workSession.findUnique({
        where: { id: active.id },
        include: sessionInclude,
      });
      return this.formatSession(refreshed, now);
    });
  }

  async resume(tenantId: number, employeeId: number, dto: ResumeWorkSessionDto) {
    return this.prisma.$transaction(async (tx) => {
      const active = await tx.workSession.findFirst({
        where: {
          customerId: tenantId,
          employeeId,
          status: { in: ['IN_PROGRESS', 'PAUSED'] },
        },
        orderBy: { startTime: 'desc' },
      });

      if (!active) {
        throw new NotFoundException('No paused work session found to resume.');
      }
      if (active.status === 'IN_PROGRESS') {
        throw new ConflictException('Work session is already in progress.');
      }

      const now = new Date();
      const pauseDelta = active.currentPauseStartedAt
        ? Math.max(
            0,
            Math.floor(
              (now.getTime() - new Date(active.currentPauseStartedAt).getTime()) /
                1000,
            ),
          )
        : 0;
      const nextPauseSeconds = active.accumulatedPauseSeconds + pauseDelta;

      const updated = await tx.workSession.updateMany({
        where: {
          id: active.id,
          customerId: tenantId,
          employeeId,
          status: 'PAUSED',
        },
        data: {
          status: 'IN_PROGRESS',
          accumulatedPauseSeconds: nextPauseSeconds,
          currentPauseStartedAt: null,
          lastResumedAt: now,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException('Work session state changed. Please retry.');
      }

      const openPause = await tx.workPauseHistory.findFirst({
        where: { workSessionId: active.id, resumedAt: null },
        orderBy: { pausedAt: 'desc' },
      });
      if (openPause) {
        await tx.workPauseHistory.update({
          where: { id: openPause.id },
          data: {
            resumedAt: now,
            durationSeconds: Math.max(
              0,
              Math.floor(
                (now.getTime() - new Date(openPause.pausedAt).getTime()) / 1000,
              ),
            ),
          },
        });
      }

      await tx.workSessionEvent.create({
        data: {
          customerId: tenantId,
          workSessionId: active.id,
          employeeId,
          eventType: 'RESUMED',
          occurredAt: now,
          note: dto.note?.trim() || null,
        },
      });

      const refreshed = await tx.workSession.findUnique({
        where: { id: active.id },
        include: sessionInclude,
      });
      return this.formatSession(refreshed, now);
    });
  }

  async complete(
    tenantId: number,
    employeeId: number,
    dto: CompleteWorkSessionDto,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const active = await tx.workSession.findFirst({
        where: {
          customerId: tenantId,
          employeeId,
          status: { in: ['IN_PROGRESS', 'PAUSED'] },
        },
        orderBy: { startTime: 'desc' },
      });

      if (!active) {
        throw new NotFoundException(
          'No active or paused work session found to complete.',
        );
      }

      const now = new Date();
      let finalWorkSeconds = active.accumulatedWorkSeconds;
      let finalPauseSeconds = active.accumulatedPauseSeconds;

      if (active.status === 'IN_PROGRESS') {
        const anchor = active.lastResumedAt
          ? new Date(active.lastResumedAt)
          : new Date(active.startTime);
        finalWorkSeconds += Math.max(
          0,
          Math.floor((now.getTime() - anchor.getTime()) / 1000),
        );
      } else if (active.status === 'PAUSED' && active.currentPauseStartedAt) {
        const pauseDelta = Math.max(
          0,
          Math.floor(
            (now.getTime() - new Date(active.currentPauseStartedAt).getTime()) /
              1000,
          ),
        );
        finalPauseSeconds += pauseDelta;

        const openPause = await tx.workPauseHistory.findFirst({
          where: { workSessionId: active.id, resumedAt: null },
          orderBy: { pausedAt: 'desc' },
        });
        if (openPause) {
          await tx.workPauseHistory.update({
            where: { id: openPause.id },
            data: {
              resumedAt: now,
              durationSeconds: Math.max(
                0,
                Math.floor(
                  (now.getTime() - new Date(openPause.pausedAt).getTime()) /
                    1000,
                ),
              ),
            },
          });
        }
      }

      const updated = await tx.workSession.updateMany({
        where: {
          id: active.id,
          customerId: tenantId,
          employeeId,
          status: { in: ['IN_PROGRESS', 'PAUSED'] },
        },
        data: {
          status: 'COMPLETED',
          endTime: now,
          accumulatedWorkSeconds: finalWorkSeconds,
          accumulatedPauseSeconds: finalPauseSeconds,
          currentPauseStartedAt: null,
          lastResumedAt: null,
          notes: dto.notes?.trim() || active.notes,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException('Work session state changed. Please retry.');
      }

      await tx.workSessionEvent.create({
        data: {
          customerId: tenantId,
          workSessionId: active.id,
          employeeId,
          eventType: 'COMPLETED',
          occurredAt: now,
          note: dto.notes?.trim() || null,
        },
      });

      const refreshed = await tx.workSession.findUnique({
        where: { id: active.id },
        include: sessionInclude,
      });
      return this.formatSession(refreshed, now);
    });
  }

  async history(
    tenantId: number,
    employeeId: number,
    query: QueryWorkSessionHistoryDto,
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(query.limit) || 20));
    const skip = (page - 1) * limit;
    const where = { customerId: tenantId, employeeId };
    const now = new Date();

    const [items, total] = await Promise.all([
      this.prisma.workSession.findMany({
        where,
        orderBy: { startTime: 'desc' },
        skip,
        take: limit,
        include: sessionInclude,
      }),
      this.prisma.workSession.count({ where }),
    ]);

    return {
      data: items.map((s) => this.formatSession(s, now)),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }
}
