import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  HrmProjectIssueStatus,
  HrmProjectStatus,
  HrmProjectTaskStatus,
  WorkSessionStatus,
} from '@prisma/client';
import ExcelJS = require('exceljs');
import PDFDocument = require('pdfkit');
import { PrismaService } from '../../prisma/prisma.service';
import { getBusinessDate, getBusinessDayRange } from '../../common/utils/timezone.util';
import { WorkspaceContext } from './company-admin.guard';

export interface ReportQueryParams {
  startDate?: string;
  endDate?: string;
  employeeId?: string;
  departmentId?: string;
  designationId?: string;
  teamId?: string;
  projectId?: string;
  relatedTaskId?: string;
  status?: string;
  priority?: string;
  period?: string;
  reportType?: string;
  reportedByAdmin?: string;
  linkedToCompletedTask?: string;
  search?: string;
  page?: string;
  limit?: string;
}

@Injectable()
export class CompanyAdminReportsService {
  constructor(private readonly prisma: PrismaService) {}

  private parsePagination(query: ReportQueryParams) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    return { page, limit };
  }

  private parseDateBounds(query: ReportQueryParams, defaultDays?: number): {
    start?: Date;
    end?: Date;
  } {
    let start: Date | undefined;
    let end: Date | undefined;
    if (query.startDate) {
      start = getBusinessDayRange(query.startDate).start;
    }
    if (query.endDate) {
      end = getBusinessDayRange(query.endDate).end;
    }
    if (!start && !end && defaultDays && defaultDays > 0) {
      const today = getBusinessDayRange(new Date());
      end = today.end;
      start = new Date(today.start.getTime() - (defaultDays - 1) * 24 * 60 * 60 * 1000);
    }
    return { start, end };
  }

  private computeLiveSessionSeconds(s: {
    status: WorkSessionStatus;
    accumulatedWorkSeconds: number;
    accumulatedPauseSeconds: number;
    startTime: Date;
    lastResumedAt: Date | null;
    currentPauseStartedAt: Date | null;
  }) {
    const nowMs = Date.now();
    let activeSeconds = Number(s.accumulatedWorkSeconds || 0);
    let pauseSeconds = Number(s.accumulatedPauseSeconds || 0);
    if (s.status === WorkSessionStatus.IN_PROGRESS) {
      const ref = s.lastResumedAt || s.startTime;
      if (ref) {
        activeSeconds += Math.max(0, Math.floor((nowMs - new Date(ref).getTime()) / 1000));
      }
    } else if (s.status === WorkSessionStatus.PAUSED && s.currentPauseStartedAt) {
      pauseSeconds += Math.max(
        0,
        Math.floor((nowMs - new Date(s.currentPauseStartedAt).getTime()) / 1000),
      );
    }
    return { activeSeconds, pauseSeconds };
  }

  async getDashboard(ctx: WorkspaceContext, query: ReportQueryParams = {}) {
    const customerId = ctx.customerId;
    const now = new Date();
    const todayRange = getBusinessDayRange(now);
    const { start, end } = this.parseDateBounds(query);
    const dateFilter = start || end ? { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } : undefined;

    const [
      employees,
      projects,
      tasks,
      issues,
      attendanceTodayRows,
      approvedLeavesToday,
      workSessions,
      departments,
      designations,
      teams,
    ] = await Promise.all([
      this.prisma.employee.findMany({
        where: { customerId },
        select: { id: true, firstName: true, lastName: true, employeeCode: true, status: true },
        orderBy: { firstName: 'asc' },
      }),
      this.prisma.hrmProject.findMany({
        where: { customerId, deletedAt: null, isArchived: false },
        select: { id: true, name: true, code: true, status: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.hrmProjectTask.findMany({
        where: {
          customerId,
          deletedAt: null,
          ...(dateFilter ? { createdAt: dateFilter } : {}),
        },
        select: { id: true, status: true, dueDate: true },
      }),
      this.prisma.hrmProjectIssue.findMany({
        where: {
          customerId,
          ...(dateFilter ? { createdAt: dateFilter } : {}),
        },
        select: { id: true, status: true },
      }),
      this.prisma.attendance.findMany({
        where: {
          customerId,
          date: { gte: todayRange.start, lte: todayRange.end },
        },
        select: { employeeId: true, status: true, isLate: true },
      }),
      this.prisma.leaveRequest.findMany({
        where: {
          customerId,
          status: 'APPROVED',
          fromDate: { lte: todayRange.end },
          toDate: { gte: todayRange.start },
        },
        select: { employeeId: true },
      }),
      this.prisma.workSession.findMany({
        where: {
          customerId,
          ...(dateFilter ? { startTime: dateFilter } : {}),
        },
        select: {
          id: true,
          status: true,
          accumulatedWorkSeconds: true,
          accumulatedPauseSeconds: true,
          startTime: true,
          lastResumedAt: true,
          currentPauseStartedAt: true,
        },
      }),
      this.prisma.department.findMany({
        where: { customerId },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.designation.findMany({
        where: { customerId },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.team.findMany({
        where: { customerId, isActive: true },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
    ]);

    const activeEmployees = employees.filter(
      (e) => String(e.status || '').toUpperCase() === 'ACTIVE',
    ).length;

    const activeProjects = projects.filter(
      (p) => p.status === HrmProjectStatus.ACTIVE,
    ).length;
    const completedProjects = projects.filter(
      (p) => p.status === HrmProjectStatus.COMPLETED,
    ).length;

    const completedTasks = tasks.filter((t) => t.status === HrmProjectTaskStatus.COMPLETED).length;
    const inProgressTasks = tasks.filter((t) => t.status === HrmProjectTaskStatus.IN_PROGRESS).length;
    const overdueTasks = tasks.filter(
      (t) => t.status !== HrmProjectTaskStatus.COMPLETED && t.dueDate && new Date(t.dueDate) < now,
    ).length;
    const pendingTasks = tasks.length - completedTasks;

    const resolvedIssues = issues.filter(
      (i) =>
        i.status === HrmProjectIssueStatus.FIXED ||
        i.status === HrmProjectIssueStatus.CLOSED,
    ).length;
    const openIssues = issues.length - resolvedIssues;

    const presentSet = new Set<number>();
    const lateSet = new Set<number>();
    const leaveSet = new Set<number>();
    for (const row of attendanceTodayRows) {
      const st = String(row.status || '').toUpperCase();
      if (row.isLate || st === 'LATE') lateSet.add(row.employeeId);
      if (['PRESENT', 'HALF_DAY', 'LATE'].includes(st)) presentSet.add(row.employeeId);
      else if (st === 'ON_LEAVE' || st === 'LEAVE') leaveSet.add(row.employeeId);
    }
    for (const lv of approvedLeavesToday) {
      if (!presentSet.has(lv.employeeId)) leaveSet.add(lv.employeeId);
    }
    const onLeaveToday = Array.from(leaveSet).filter((id) => !presentSet.has(id)).length;
    const absentToday = Math.max(0, activeEmployees - presentSet.size - onLeaveToday);

    let wsActive = 0;
    let wsPaused = 0;
    let wsCompleted = 0;
    let totalActiveSeconds = 0;
    let totalPauseSeconds = 0;
    for (const ws of workSessions) {
      if (ws.status === WorkSessionStatus.IN_PROGRESS) wsActive++;
      else if (ws.status === WorkSessionStatus.PAUSED) wsPaused++;
      else if (ws.status === WorkSessionStatus.COMPLETED) wsCompleted++;
      const dur = this.computeLiveSessionSeconds(ws);
      totalActiveSeconds += dur.activeSeconds;
      totalPauseSeconds += dur.pauseSeconds;
    }

    return {
      summary: {
        totalEmployees: employees.length,
        activeEmployees,
        totalProjects: projects.length,
        activeProjects,
        completedProjects,
        totalTasks: tasks.length,
        completedTasks,
        pendingTasks,
        inProgressTasks,
        overdueTasks,
        totalIssues: issues.length,
        openIssues,
        resolvedIssues,
        attendanceSummary: {
          date: todayRange.dateStr,
          present: presentSet.size,
          late: lateSet.size,
          absent: absentToday,
          onLeave: onLeaveToday,
        },
        workSessions: {
          total: workSessions.length,
          active: wsActive,
          paused: wsPaused,
          completed: wsCompleted,
          totalActiveSeconds,
          totalPauseSeconds,
        },
      },
      filterOptions: {
        employees: employees.map((e) => ({
          id: e.id,
          name: `${e.firstName || ''} ${e.lastName || ''}`.trim() || e.employeeCode || `Emp #${e.id}`,
        })),
        departments,
        designations,
        teams,
        projects: projects.map((p) => ({ id: p.id, name: p.name, code: p.code })),
      },
    };
  }

  async getEmployeesReport(ctx: WorkspaceContext, query: ReportQueryParams) {
    const customerId = ctx.customerId;
    const { page, limit } = this.parsePagination(query);
    const { start, end } = this.parseDateBounds(query);
    const dateFilter = start || end ? { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } : undefined;

    const where: any = { customerId };
    if (query.employeeId) where.id = Number(query.employeeId);
    if (query.departmentId) where.departmentId = Number(query.departmentId);
    if (query.designationId) where.designationId = Number(query.designationId);
    if (query.status && query.status !== 'ALL') where.status = query.status.toUpperCase();
    if (query.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { firstName: { contains: s, mode: 'insensitive' } },
        { lastName: { contains: s, mode: 'insensitive' } },
        { email: { contains: s, mode: 'insensitive' } },
        { employeeCode: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [total, employees] = await Promise.all([
      this.prisma.employee.count({ where }),
      this.prisma.employee.findMany({
        where,
        include: {
          department: { select: { id: true, name: true } },
          designation: { select: { id: true, name: true } },
        },
        orderBy: [{ firstName: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const empIds = employees.map((e) => e.id);
    const [tasks, assignments, attendanceRows, workSessions] = empIds.length
      ? await Promise.all([
          this.prisma.hrmProjectTask.findMany({
            where: {
              customerId,
              deletedAt: null,
              assignedEmployeeId: { in: empIds },
              ...(dateFilter ? { createdAt: dateFilter } : {}),
            },
            select: { assignedEmployeeId: true, status: true },
          }),
          this.prisma.hrmProjectAssignment.findMany({
            where: { customerId, employeeId: { in: empIds } },
            select: { employeeId: true, projectId: true },
          }),
          this.prisma.attendance.findMany({
            where: {
              customerId,
              employeeId: { in: empIds },
              ...(dateFilter ? { date: dateFilter } : {}),
            },
            select: { employeeId: true, status: true, isLate: true },
          }),
          this.prisma.workSession.findMany({
            where: {
              customerId,
              employeeId: { in: empIds },
              ...(dateFilter ? { startTime: dateFilter } : {}),
            },
            select: {
              employeeId: true,
              status: true,
              accumulatedWorkSeconds: true,
              accumulatedPauseSeconds: true,
              startTime: true,
              lastResumedAt: true,
              currentPauseStartedAt: true,
            },
          }),
        ])
      : [[], [], [], []];

    const items = employees.map((emp) => {
      const empTasks = tasks.filter((t) => t.assignedEmployeeId === emp.id);
      const completedTasks = empTasks.filter((t) => t.status === HrmProjectTaskStatus.COMPLETED).length;
      const projectCount = new Set(
        assignments.filter((a) => a.employeeId === emp.id).map((a) => a.projectId),
      ).size;
      const empAtt = attendanceRows.filter((a) => a.employeeId === emp.id);
      const presentDays = empAtt.filter((a) =>
        ['PRESENT', 'HALF_DAY', 'LATE'].includes(String(a.status).toUpperCase()),
      ).length;
      const lateDays = empAtt.filter(
        (a) => a.isLate || String(a.status).toUpperCase() === 'LATE',
      ).length;
      const empSessions = workSessions.filter((w) => w.employeeId === emp.id);
      let activeWorkSeconds = 0;
      let pauseSeconds = 0;
      for (const s of empSessions) {
        const d = this.computeLiveSessionSeconds(s);
        activeWorkSeconds += d.activeSeconds;
        pauseSeconds += d.pauseSeconds;
      }

      return {
        id: emp.id,
        employeeCode: emp.employeeCode,
        name: `${emp.firstName || ''} ${emp.lastName || ''}`.trim() || emp.email,
        email: emp.email,
        status: emp.status,
        department: emp.department?.name || 'Unassigned',
        designation: emp.designation?.name || 'Employee',
        totalTasks: empTasks.length,
        completedTasks,
        pendingTasks: empTasks.length - completedTasks,
        completionRate: empTasks.length
          ? Math.round((completedTasks / empTasks.length) * 100)
          : 0,
        assignedProjects: projectCount,
        presentDays,
        lateDays,
        workSessionsCount: empSessions.length,
        activeWorkSeconds,
        pauseSeconds,
      };
    });

    return {
      items,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getTasksReport(ctx: WorkspaceContext, query: ReportQueryParams) {
    const customerId = ctx.customerId;
    const { page, limit } = this.parsePagination(query);
    const { start, end } = this.parseDateBounds(query);
    const now = new Date();

    const where: any = { customerId, deletedAt: null };
    if (query.projectId) where.projectId = Number(query.projectId);
    if (query.employeeId) where.assignedEmployeeId = Number(query.employeeId);
    if (query.teamId) where.project = { teamId: Number(query.teamId) };
    if (query.priority && query.priority !== 'ALL') where.priority = query.priority.toUpperCase();
    if (query.status && query.status !== 'ALL') {
      if (query.status.toUpperCase() === 'OVERDUE') {
        where.status = { not: HrmProjectTaskStatus.COMPLETED };
        where.dueDate = { lt: now };
      } else {
        where.status = query.status.toUpperCase();
      }
    }
    if (start || end) {
      where.createdAt = { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) };
    }
    if (query.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { title: { contains: s, mode: 'insensitive' } },
        { description: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [total, rows] = await Promise.all([
      this.prisma.hrmProjectTask.count({ where }),
      this.prisma.hrmProjectTask.findMany({
        where,
        include: {
          project: {
            select: {
              id: true,
              name: true,
              code: true,
              team: { select: { id: true, name: true } },
            },
          },
          assignedEmployee: {
            select: { id: true, firstName: true, lastName: true, employeeCode: true },
          },
          _count: { select: { assignmentHistory: true, reportedIssues: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const items = rows.map((t) => ({
      id: t.id,
      title: t.title,
      project: t.project?.name || '—',
      projectId: t.projectId,
      team: t.project?.team?.name || '—',
      assignedEmployee: t.assignedEmployee
        ? `${t.assignedEmployee.firstName || ''} ${t.assignedEmployee.lastName || ''}`.trim()
        : 'Unassigned',
      assignedEmployeeId: t.assignedEmployeeId,
      createdAt: t.createdAt,
      dueDate: t.dueDate,
      completedAt: t.completedAt,
      priority: t.priority,
      status: t.status,
      isOverdue: t.status !== HrmProjectTaskStatus.COMPLETED && !!t.dueDate && t.dueDate < now,
      reassignmentsCount: t._count.assignmentHistory,
      reportedIssuesCount: t._count.reportedIssues,
    }));

    return {
      items,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getIssuesReport(ctx: WorkspaceContext, query: ReportQueryParams) {
    const customerId = ctx.customerId;
    const { page, limit } = this.parsePagination(query);
    const { start, end } = this.parseDateBounds(query);

    const where: any = { customerId };
    if (query.projectId) where.projectId = Number(query.projectId);
    if (query.employeeId) where.assignedToId = Number(query.employeeId);
    if (query.relatedTaskId) where.relatedTaskId = Number(query.relatedTaskId);
    if (query.priority && query.priority !== 'ALL') where.priority = query.priority.toUpperCase();
    if (query.status && query.status !== 'ALL') where.status = query.status.toUpperCase();
    if (query.linkedToCompletedTask === 'true') {
      where.relatedTaskId = { not: null };
    }
    if (start || end) {
      where.createdAt = { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) };
    }
    if (query.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { title: { contains: s, mode: 'insensitive' } },
        { reportedByName: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [total, rows] = await Promise.all([
      this.prisma.hrmProjectIssue.count({ where }),
      this.prisma.hrmProjectIssue.findMany({
        where,
        include: {
          project: { select: { id: true, name: true, code: true } },
          relatedTask: { select: { id: true, title: true, status: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const assigneeIds = Array.from(
      new Set(rows.map((r) => r.assignedToId).filter((id): id is number => Boolean(id))),
    );
    const assignees = assigneeIds.length
      ? await this.prisma.employee.findMany({
          where: { id: { in: assigneeIds } },
          select: { id: true, firstName: true, lastName: true },
        })
      : [];
    const assigneeMap = new Map(
      assignees.map((e) => [e.id, `${e.firstName || ''} ${e.lastName || ''}`.trim()]),
    );

    const items = rows.map((i) => {
      const resolutionHours =
        i.resolvedAt && i.createdAt
          ? Number(
              ((new Date(i.resolvedAt).getTime() - new Date(i.createdAt).getTime()) / 3600000).toFixed(1),
            )
          : null;
      return {
        id: i.id,
        title: i.title,
        relatedTaskId: i.relatedTaskId,
        relatedTaskTitle: i.relatedTask?.title || null,
        project: i.project?.name || '—',
        projectId: i.projectId,
        reportedBy: i.reportedByName || '—',
        assignedDeveloper: i.assignedToId ? assigneeMap.get(i.assignedToId) || '—' : 'Unassigned',
        priority: i.priority,
        severity: i.severity,
        issueType: i.issueType,
        status: i.status,
        createdAt: i.createdAt,
        resolvedAt: i.resolvedAt,
        resolutionHours,
        attachmentsCount: Array.isArray(i.attachmentsJson) ? i.attachmentsJson.length : 0,
      };
    });

    return {
      items,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getProjectsReport(ctx: WorkspaceContext, query: ReportQueryParams) {
    const customerId = ctx.customerId;
    const { page, limit } = this.parsePagination(query);
    const now = new Date();

    const where: any = { customerId, deletedAt: null, isArchived: false };
    if (query.projectId) where.id = Number(query.projectId);
    if (query.status && query.status !== 'ALL') where.status = query.status.toUpperCase();
    if (query.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { name: { contains: s, mode: 'insensitive' } },
        { code: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [total, projects] = await Promise.all([
      this.prisma.hrmProject.count({ where }),
      this.prisma.hrmProject.findMany({
        where,
        include: {
          team: { select: { id: true, name: true } },
          tasks: {
            where: { deletedAt: null },
            select: { id: true, status: true },
          },
          issues: { select: { id: true, status: true } },
          assignments: { select: { employeeId: true } },
          _count: { select: { auditLogs: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const items = projects.map((p) => {
      const totalTasks = p.tasks.length;
      const completedTasks = p.tasks.filter((t) => t.status === HrmProjectTaskStatus.COMPLETED).length;
      const completionPercent = totalTasks
        ? Math.round((completedTasks / totalTasks) * 100)
        : 0;
      const openIssues = p.issues.filter(
        (i) =>
          i.status !== HrmProjectIssueStatus.FIXED &&
          i.status !== HrmProjectIssueStatus.CLOSED,
      ).length;
      const teamMembersCount = new Set(p.assignments.map((a) => a.employeeId)).size;
      const isOverdue =
        p.status !== HrmProjectStatus.COMPLETED &&
        p.status !== HrmProjectStatus.CANCELLED &&
        !!p.expectedEndDate &&
        p.expectedEndDate < now;

      return {
        id: p.id,
        name: p.name,
        code: p.code,
        status: p.status,
        team: p.team?.name || '—',
        startDate: p.startDate,
        expectedEndDate: p.expectedEndDate,
        completionPercent,
        teamMembersCount,
        totalTasks,
        completedTasks,
        totalIssues: p.issues.length,
        openIssues,
        activityCount: p._count.auditLogs,
        isOverdue,
      };
    });

    return {
      items,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getAttendanceReport(ctx: WorkspaceContext, query: ReportQueryParams) {
    const customerId = ctx.customerId;
    const { page, limit } = this.parsePagination(query);
    const defaultDays =
      query.period === 'monthly' ? 30 : query.period === 'weekly' ? 7 : 1;
    const { start, end } = this.parseDateBounds(query, defaultDays);

    const where: any = {
      customerId,
      ...(start || end ? { date: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {}),
    };
    if (query.employeeId) where.employeeId = Number(query.employeeId);
    if (query.departmentId) where.employee = { departmentId: Number(query.departmentId) };
    if (query.status && query.status !== 'ALL') {
      if (query.status.toUpperCase() === 'LATE') where.isLate = true;
      else where.status = query.status.toUpperCase();
    }
    if (query.search?.trim()) {
      const s = query.search.trim();
      where.employee = {
        ...(where.employee || {}),
        OR: [
          { firstName: { contains: s, mode: 'insensitive' } },
          { lastName: { contains: s, mode: 'insensitive' } },
          { employeeCode: { contains: s, mode: 'insensitive' } },
        ],
      };
    }

    const [total, rows] = await Promise.all([
      this.prisma.attendance.count({ where }),
      this.prisma.attendance.findMany({
        where,
        include: {
          employee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              department: { select: { name: true } },
            },
          },
        },
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const items = rows.map((r) => ({
      id: r.id,
      employeeId: r.employeeId,
      employeeName:
        `${r.employee?.firstName || ''} ${r.employee?.lastName || ''}`.trim() ||
        r.employee?.employeeCode ||
        `Emp #${r.employeeId}`,
      department: r.employee?.department?.name || '—',
      date: getBusinessDate(new Date(r.date)),
      status: r.status,
      isLate: Boolean(r.isLate),
      lateMinutes: r.lateMinutes || 0,
      punchIn: r.punchIn,
      punchOut: r.punchOut,
      workingMinutes: r.workingMinutes ?? Math.round((r.workingHours || 0) * 60),
    }));

    return {
      items,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getWorkSessionsReport(ctx: WorkspaceContext, query: ReportQueryParams) {
    const customerId = ctx.customerId;
    const { page, limit } = this.parsePagination(query);
    const defaultDays =
      query.period === 'monthly' ? 30 : query.period === 'weekly' ? 7 : 7;
    const { start, end } = this.parseDateBounds(query, defaultDays);

    const where: any = {
      customerId,
      ...(start || end
        ? { startTime: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } }
        : {}),
    };
    if (query.employeeId) where.employeeId = Number(query.employeeId);
    if (query.projectId) where.projectId = Number(query.projectId);
    if (query.status && query.status !== 'ALL') where.status = query.status.toUpperCase();
    if (query.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { employee: { firstName: { contains: s, mode: 'insensitive' } } },
        { employee: { lastName: { contains: s, mode: 'insensitive' } } },
        { project: { name: { contains: s, mode: 'insensitive' } } },
        { task: { title: { contains: s, mode: 'insensitive' } } },
      ];
    }

    const [total, rows] = await Promise.all([
      this.prisma.workSession.count({ where }),
      this.prisma.workSession.findMany({
        where,
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
          project: { select: { id: true, name: true } },
          task: { select: { id: true, title: true } },
        },
        orderBy: [{ startTime: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const items = rows.map((s) => {
      const dur = this.computeLiveSessionSeconds(s);
      return {
        id: s.id,
        employeeId: s.employeeId,
        employeeName:
          `${s.employee?.firstName || ''} ${s.employee?.lastName || ''}`.trim() ||
          s.employee?.employeeCode ||
          `Emp #${s.employeeId}`,
        project: s.project?.name || '—',
        task: s.task?.title || '—',
        status: s.status,
        startTime: s.startTime,
        endTime: s.endTime,
        activeWorkSeconds: dur.activeSeconds,
        pauseSeconds: dur.pauseSeconds,
      };
    });

    return {
      items,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getTeamsReport(ctx: WorkspaceContext, query: ReportQueryParams) {
    const customerId = ctx.customerId;
    const { page, limit } = this.parsePagination(query);

    const where: any = { customerId, isActive: true };
    if (query.teamId) where.id = Number(query.teamId);
    if (query.search?.trim()) {
      where.name = { contains: query.search.trim(), mode: 'insensitive' };
    }

    const [total, teams] = await Promise.all([
      this.prisma.team.count({ where }),
      this.prisma.team.findMany({
        where,
        include: {
          members: { select: { employeeId: true } },
          hrmProjects: {
            where: { deletedAt: null },
            include: {
              tasks: { where: { deletedAt: null }, select: { status: true } },
              issues: { select: { status: true } },
            },
          },
        },
        orderBy: { name: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const items = teams.map((team) => {
      const allTasks = team.hrmProjects.flatMap((p) => p.tasks);
      const completedTasks = allTasks.filter((t) => t.status === HrmProjectTaskStatus.COMPLETED).length;
      const allIssues = team.hrmProjects.flatMap((p) => p.issues);
      const resolvedIssues = allIssues.filter(
        (i) =>
          i.status === HrmProjectIssueStatus.FIXED ||
          i.status === HrmProjectIssueStatus.CLOSED,
      ).length;

      return {
        id: team.id,
        name: team.name,
        membersCount: team.members.length,
        projectsCount: team.hrmProjects.length,
        totalTasks: allTasks.length,
        completedTasks,
        taskCompletionRate: allTasks.length ? Math.round((completedTasks / allTasks.length) * 100) : 0,
        totalIssues: allIssues.length,
        resolvedIssues,
        issueResolutionRate: allIssues.length
          ? Math.round((resolvedIssues / allIssues.length) * 100)
          : 0,
      };
    });

    return {
      items,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async getDepartmentsReport(ctx: WorkspaceContext, query: ReportQueryParams) {
    const customerId = ctx.customerId;
    const { page, limit } = this.parsePagination(query);
    const { start, end } = this.parseDateBounds(query);
    const dateFilter = start || end ? { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } : undefined;

    const where: any = { customerId };
    if (query.departmentId) where.id = Number(query.departmentId);
    if (query.search?.trim()) {
      where.name = { contains: query.search.trim(), mode: 'insensitive' };
    }

    const [total, departments] = await Promise.all([
      this.prisma.department.count({ where }),
      this.prisma.department.findMany({
        where,
        orderBy: { name: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const deptIds = departments.map((d) => d.id);
    const deptEmployees = deptIds.length
      ? await this.prisma.employee.findMany({
          where: { customerId, departmentId: { in: deptIds } },
          select: { id: true, status: true, departmentId: true },
        })
      : [];
    const allEmpIds = deptEmployees.map((e) => e.id);
    const [tasks, sessions] = allEmpIds.length
      ? await Promise.all([
          this.prisma.hrmProjectTask.findMany({
            where: {
              customerId,
              deletedAt: null,
              assignedEmployeeId: { in: allEmpIds },
              ...(dateFilter ? { createdAt: dateFilter } : {}),
            },
            select: { assignedEmployeeId: true, status: true },
          }),
          this.prisma.workSession.findMany({
            where: {
              customerId,
              employeeId: { in: allEmpIds },
              ...(dateFilter ? { startTime: dateFilter } : {}),
            },
            select: {
              employeeId: true,
              status: true,
              accumulatedWorkSeconds: true,
              accumulatedPauseSeconds: true,
              startTime: true,
              lastResumedAt: true,
              currentPauseStartedAt: true,
            },
          }),
        ])
      : [[], []];

    const items = departments.map((dept) => {
      const emps = deptEmployees.filter((e) => e.departmentId === dept.id);
      const empIdSet = new Set(emps.map((e) => e.id));
      const activeEmployees = emps.filter(
        (e) => String(e.status || '').toUpperCase() === 'ACTIVE',
      ).length;
      const deptTasks = tasks.filter((t) => t.assignedEmployeeId && empIdSet.has(t.assignedEmployeeId));
      const completedTasks = deptTasks.filter((t) => t.status === HrmProjectTaskStatus.COMPLETED).length;
      const deptSessions = sessions.filter((s) => empIdSet.has(s.employeeId));
      let activeWorkSeconds = 0;
      for (const s of deptSessions) {
        activeWorkSeconds += this.computeLiveSessionSeconds(s).activeSeconds;
      }

      return {
        id: dept.id,
        name: dept.name,
        employeesCount: emps.length,
        activeEmployees,
        totalTasks: deptTasks.length,
        completedTasks,
        completionRate: deptTasks.length
          ? Math.round((completedTasks / deptTasks.length) * 100)
          : 0,
        activeWorkSeconds,
      };
    });

    return {
      items,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async exportReport(
    ctx: WorkspaceContext,
    type: string,
    format: 'xlsx' | 'pdf',
    query: ReportQueryParams,
  ): Promise<{ buffer: Buffer; contentType: string; filename: string }> {
    const exportQuery = { ...query, page: '1', limit: '100' };
    let title = 'Company Report';
    let rows: Record<string, any>[] = [];

    switch (type) {
      case 'employees':
        title = 'Employees Report';
        rows = (await this.getEmployeesReport(ctx, exportQuery)).items;
        break;
      case 'tasks':
        title = 'Tasks Report';
        rows = (await this.getTasksReport(ctx, exportQuery)).items;
        break;
      case 'issues':
        title = 'Issues & Bugs Report';
        rows = (await this.getIssuesReport(ctx, exportQuery)).items;
        break;
      case 'projects':
        title = 'Projects Report';
        rows = (await this.getProjectsReport(ctx, exportQuery)).items;
        break;
      case 'attendance':
        title = 'Attendance Report';
        rows = (await this.getAttendanceReport(ctx, exportQuery)).items;
        break;
      case 'work-sessions':
        title = 'Work Sessions Report';
        rows = (await this.getWorkSessionsReport(ctx, exportQuery)).items;
        break;
      case 'teams':
        title = 'Teams Performance Report';
        rows = (await this.getTeamsReport(ctx, exportQuery)).items;
        break;
      case 'departments':
        title = 'Departments Performance Report';
        rows = (await this.getDepartmentsReport(ctx, exportQuery)).items;
        break;
      default:
        throw new BadRequestException(`Unsupported report export type: ${type}`);
    }

    const dateStamp = getBusinessDate(new Date());
    const safeType = String(type || 'report').replace(/[^a-z0-9-]/gi, '-');
    const safeSheetName = title.replace(/[*?:\\/[\]]/g, '').slice(0, 31) || 'Report';

    if (format === 'xlsx') {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet(safeSheetName);
      if (rows.length > 0) {
        const keys = Object.keys(rows[0]);
        sheet.columns = keys.map((k) => ({ header: k, key: k, width: 20 }));
        for (const r of rows) {
          sheet.addRow(r);
        }
      } else {
        sheet.addRow(['No records found for selected filters']);
      }
      const arrayBuf = await workbook.xlsx.writeBuffer();
      return {
        buffer: Buffer.from(arrayBuf),
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        filename: `${safeType}-${dateStamp}.xlsx`,
      };
    }

    const doc = new PDFDocument({ margin: 36, size: 'A4' });
    const chunks: Buffer[] = [];
    const bufferPromise = new Promise<Buffer>((resolve, reject) => {
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    doc.fontSize(16).text(title, { align: 'left' });
    doc.fontSize(9).fillColor('#64748B').text(`Generated on ${dateStamp} • Records: ${rows.length}`);
    doc.moveDown();

    if (rows.length === 0) {
      doc.fontSize(11).fillColor('#0F172A').text('No records found for the selected filters.');
    } else {
      const keys = Object.keys(rows[0]).slice(0, 6);
      for (const [idx, row] of rows.entries()) {
        doc
          .fontSize(9.5)
          .fillColor('#0F172A')
          .text(`${idx + 1}. ${keys.map((k) => `${k}: ${row[k] ?? '—'}`).join(' | ')}`);
        doc.moveDown(0.35);
      }
    }
    doc.end();
    const pdfBuf = await bufferPromise;

    return {
      buffer: pdfBuf,
      contentType: 'application/pdf',
      filename: `${safeType}-${dateStamp}.pdf`,
    };
  }
}
