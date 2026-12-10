import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  HrmProjectIssueStatus,
  HrmProjectStatus,
  HrmProjectTaskStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { WorkspaceContext } from './company-admin.guard';

@Injectable()
export class CompanyAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationService: NotificationService,
  ) {}

  private employeeScope(ctx: WorkspaceContext) {
    const where: any = { customerId: ctx.customerId };
    if (ctx.departmentId) where.departmentId = ctx.departmentId;
    return where;
  }

  async getMe(ctx: WorkspaceContext) {
    const [user, customer, department] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: ctx.userId },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          avatar: true,
          designation: true,
        },
      }),
      this.prisma.customer.findUnique({
        where: { id: ctx.customerId },
        select: { id: true, name: true, email: true, logo: true },
      }),
      ctx.departmentId
        ? this.prisma.department.findUnique({
            where: { id: ctx.departmentId },
            select: { id: true, name: true, code: true },
          })
        : Promise.resolve(null),
    ]);

    return {
      user,
      company: customer,
      department,
      workspaceRole: ctx.workspaceRole,
      employeeId: ctx.employeeId,
      customerId: ctx.customerId,
      permissions: ctx.permissions,
    };
  }

  async getDashboard(ctx: WorkspaceContext) {
    const empWhere = this.employeeScope(ctx);
    const now = new Date();
    const inSevenDays = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const [
      totalEmployees,
      activeEmployees,
      totalTeams,
      activeProjects,
      pendingTasks,
      inProgressTasks,
      completedTasks,
      openIssues,
      overdueTasks,
      recentActivities,
      projectProgress,
      teams,
      employeesForWorkload,
      pendingOvertime,
      pendingProjects,
      upcomingDeadlines,
      recentNotifications,
    ] = await Promise.all([
      this.prisma.employee.count({ where: empWhere }),
      this.prisma.employee.count({ where: { ...empWhere, status: 'ACTIVE' } }),
      this.prisma.team.count({ where: { customerId: ctx.customerId, isActive: true } }),
      this.prisma.hrmProject.count({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          isArchived: false,
          status: { in: [HrmProjectStatus.ACTIVE, HrmProjectStatus.PLANNING, HrmProjectStatus.UPCOMING] },
        },
      }),
      this.prisma.hrmProjectTask.count({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          status: { in: [HrmProjectTaskStatus.TODO, HrmProjectTaskStatus.ASSIGNED] },
        },
      }),
      this.prisma.hrmProjectTask.count({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          status: {
            in: [
              HrmProjectTaskStatus.IN_PROGRESS,
              HrmProjectTaskStatus.CODE_REVIEW,
              HrmProjectTaskStatus.TESTING,
            ],
          },
        },
      }),
      this.prisma.hrmProjectTask.count({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          status: HrmProjectTaskStatus.COMPLETED,
        },
      }),
      this.prisma.hrmProjectIssue.count({
        where: {
          customerId: ctx.customerId,
          status: {
            in: [
              HrmProjectIssueStatus.OPEN,
              HrmProjectIssueStatus.ASSIGNED,
              HrmProjectIssueStatus.IN_PROGRESS,
              HrmProjectIssueStatus.REOPENED,
            ],
          },
        },
      }),
      this.prisma.hrmProjectTask.count({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          status: { not: HrmProjectTaskStatus.COMPLETED },
          dueDate: { lt: now },
        },
      }),
      this.prisma.hrmProjectAuditLog.findMany({
        where: { project: { customerId: ctx.customerId } },
        include: { project: { select: { id: true, name: true, code: true } } },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      this.prisma.hrmProject.findMany({
        where: { customerId: ctx.customerId, deletedAt: null, isArchived: false },
        select: {
          id: true,
          name: true,
          code: true,
          status: true,
          progressPercent: true,
          expectedEndDate: true,
          _count: {
            select: {
              tasks: { where: { deletedAt: null } },
              assignments: { where: { isActive: true } },
            },
          },
        },
        orderBy: { updatedAt: 'desc' },
        take: 6,
      }),
      this.prisma.team.findMany({
        where: { customerId: ctx.customerId, isActive: true },
        include: {
          leader: { select: { id: true, firstName: true, lastName: true } },
          _count: { select: { members: true, hrmProjectTeams: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 6,
      }),
      this.prisma.employee.findMany({
        where: { ...empWhere, status: 'ACTIVE' },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          employeeCode: true,
          designation: { select: { name: true } },
          projectAssignments: {
            where: { isActive: true },
            select: { allocationPercent: true },
          },
          _count: {
            select: {
              projectTasks: {
                where: {
                  deletedAt: null,
                  status: { not: HrmProjectTaskStatus.COMPLETED },
                },
              },
            },
          },
        },
        take: 10,
        orderBy: { firstName: 'asc' },
      }),
      this.prisma.overtimeRequest.findMany({
        where: { customerId: ctx.customerId, status: 'PENDING' },
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 5,
      }),
      this.prisma.hrmProject.findMany({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          approvalStatus: 'PENDING_APPROVAL',
        },
        select: {
          id: true,
          name: true,
          code: true,
          createdAt: true,
          createdByEmployee: { select: { firstName: true, lastName: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 5,
      }),
      this.prisma.hrmProject.findMany({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          isArchived: false,
          status: { notIn: [HrmProjectStatus.COMPLETED, HrmProjectStatus.CANCELLED] },
          expectedEndDate: { gte: now, lte: inSevenDays },
        },
        select: {
          id: true,
          name: true,
          code: true,
          expectedEndDate: true,
          progressPercent: true,
          status: true,
        },
        orderBy: { expectedEndDate: 'asc' },
        take: 6,
      }),
      this.prisma.notification.findMany({
        where: { userId: ctx.userId },
        orderBy: { createdAt: 'desc' },
        take: 8,
      }),
    ]);

    return {
      kpis: {
        totalEmployees,
        activeEmployees,
        totalTeams,
        activeProjects,
        pendingTasks,
        inProgressTasks,
        completedTasks,
        openIssues,
        overdueTasks,
      },
      recentActivities,
      projectProgress,
      teamPerformance: teams.map((t) => ({
        id: t.id,
        name: t.name,
        leaderName: t.leader ? `${t.leader.firstName} ${t.leader.lastName}`.trim() : 'Unassigned',
        memberCount: t._count.members,
        projectCount: t._count.hrmProjectTeams,
      })),
      employeeWorkload: employeesForWorkload.map((e) => {
        const allocationPercent = e.projectAssignments.reduce(
          (sum, a) => sum + (a.allocationPercent || 0),
          0,
        );
        return {
          id: e.id,
          name: `${e.firstName} ${e.lastName}`.trim(),
          employeeCode: e.employeeCode,
          designation: e.designation?.name || '—',
          allocationPercent,
          openTaskCount: e._count.projectTasks,
        };
      }),
      pendingApprovals: {
        overtime: pendingOvertime,
        projects: pendingProjects,
      },
      upcomingDeadlines,
      recentNotifications,
    };
  }

  async listDepartments(ctx: WorkspaceContext) {
    const where: any = { customerId: ctx.customerId };
    if (ctx.departmentId) where.id = ctx.departmentId;
    return this.prisma.department.findMany({
      where,
      select: {
        id: true,
        name: true,
        code: true,
        _count: { select: { employees: true } },
      },
      orderBy: { name: 'asc' },
    });
  }

  async listEmployees(ctx: WorkspaceContext, query: any) {
    const page = Math.max(Number(query?.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query?.limit) || 20, 1), 100);
    const where: any = this.employeeScope(ctx);

    if (query?.status && query.status !== 'ALL') {
      where.status = String(query.status).toUpperCase();
    }
    if (query?.departmentId && !ctx.departmentId) {
      where.departmentId = Number(query.departmentId);
    }
    if (query?.teamId) {
      where.teamMembers = { some: { teamId: Number(query.teamId) } };
    }
    if (query?.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { firstName: { contains: s, mode: 'insensitive' } },
        { lastName: { contains: s, mode: 'insensitive' } },
        { employeeCode: { contains: s, mode: 'insensitive' } },
        { email: { contains: s, mode: 'insensitive' } },
        { designation: { name: { contains: s, mode: 'insensitive' } } },
      ];
    }

    const [total, rows] = await Promise.all([
      this.prisma.employee.count({ where }),
      this.prisma.employee.findMany({
        where,
        include: {
          department: { select: { id: true, name: true, code: true } },
          designation: { select: { id: true, name: true } },
          user: { select: { avatar: true } },
          teamMembers: {
            include: { team: { select: { id: true, name: true } } },
          },
          projectAssignments: {
            where: { isActive: true },
            select: {
              id: true,
              projectId: true,
              allocationPercent: true,
              project: { select: { id: true, name: true, code: true } },
            },
          },
          skills: true,
        },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const items = rows.map((e) => {
      const totalAllocationPercent = e.projectAssignments.reduce(
        (sum, a) => sum + (a.allocationPercent || 0),
        0,
      );
      return {
        id: e.id,
        employeeCode: e.employeeCode,
        name: `${e.firstName} ${e.lastName}`.trim(),
        email: e.email,
        phone: e.phone,
        status: e.status,
        profileImage: e.user?.avatar || null,
        department: e.department,
        designation: e.designation,
        teams: e.teamMembers.map((tm) => tm.team),
        activeProjects: e.projectAssignments.map((a) => ({
          assignmentId: a.id,
          projectId: a.projectId,
          projectName: a.project?.name,
          projectCode: a.project?.code,
          allocationPercent: a.allocationPercent,
        })),
        totalAllocationPercent,
        availablePercent: Math.max(0, 100 - totalAllocationPercent),
        skills: e.skills,
      };
    });

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async getEmployeeDetails(ctx: WorkspaceContext, employeeId: number) {
    const emp = await this.prisma.employee.findFirst({
      where: {
        id: employeeId,
        customerId: ctx.customerId,
        ...(ctx.departmentId ? { departmentId: ctx.departmentId } : {}),
      },
      include: {
        department: { select: { id: true, name: true, code: true } },
        designation: { select: { id: true, name: true } },
        user: { select: { avatar: true } },
        skills: true,
        teamMembers: {
          include: {
            team: { select: { id: true, name: true, isActive: true } },
          },
        },
        projectAssignments: {
          where: { isActive: true },
          include: {
            project: {
              select: { id: true, name: true, code: true, status: true, progressPercent: true },
            },
          },
        },
        projectTasks: {
          where: { deletedAt: null },
          include: {
            project: { select: { id: true, name: true, code: true } },
          },
          orderBy: { updatedAt: 'desc' },
          take: 20,
        },
        workSessions: {
          include: {
            project: { select: { id: true, name: true, code: true } },
          },
          orderBy: { startTime: 'desc' },
          take: 15,
        },
      },
    });
    if (!emp) throw new NotFoundException('Employee not found in your authorized company scope.');

    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const attendanceRows = await this.prisma.attendance.findMany({
      where: { employeeId: emp.id, date: { gte: thirtyDaysAgo } },
      orderBy: { date: 'desc' },
      take: 30,
    });

    const attendanceSummary = {
      present: attendanceRows.filter((a) => String(a.status).toUpperCase() === 'PRESENT').length,
      late: attendanceRows.filter((a) => Boolean(a.isLate) || String(a.status).toUpperCase() === 'LATE').length,
      absent: attendanceRows.filter((a) => String(a.status).toUpperCase() === 'ABSENT').length,
      totalDays: attendanceRows.length,
      recentLogs: attendanceRows.slice(0, 10),
    };

    const totalAllocationPercent = emp.projectAssignments.reduce(
      (sum, a) => sum + (a.allocationPercent || 0),
      0,
    );

    return {
      id: emp.id,
      employeeCode: emp.employeeCode,
      name: `${emp.firstName} ${emp.lastName}`.trim(),
      email: emp.email,
      phone: emp.phone,
      status: emp.status,
      profileImage: emp.user?.avatar || null,
      department: emp.department,
      designation: emp.designation,
      skills: emp.skills,
      teams: emp.teamMembers.map((tm) => ({
        ...tm.team,
        role: tm.role,
        joinedAt: tm.joinedAt,
      })),
      assignedProjects: emp.projectAssignments,
      totalAllocationPercent,
      availablePercent: Math.max(0, 100 - totalAllocationPercent),
      assignedTasks: emp.projectTasks,
      workSessions: emp.workSessions,
      attendanceSummary,
    };
  }

  async listAttendance(ctx: WorkspaceContext, query: any) {
    const page = Math.max(Number(query?.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query?.limit) || 20, 1), 100);
    const where: any = {
      employee: this.employeeScope(ctx),
    };
    if (query?.status && query.status !== 'ALL') {
      where.status = String(query.status).toUpperCase();
    }
    if (query?.employeeId) {
      where.employeeId = Number(query.employeeId);
    }
    if (query?.dateFrom || query?.dateTo) {
      where.date = {};
      if (query.dateFrom) where.date.gte = new Date(query.dateFrom);
      if (query.dateTo) where.date.lte = new Date(query.dateTo);
    }

    const [total, items, grouped] = await Promise.all([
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
              designation: { select: { name: true } },
            },
          },
        },
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.attendance.groupBy({
        by: ['status'],
        where,
        _count: { _all: true },
      }),
    ]);

    return {
      items,
      summary: grouped.reduce(
        (acc, row) => {
          acc[String(row.status)] = row._count._all;
          return acc;
        },
        {} as Record<string, number>,
      ),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async listWorkSessions(ctx: WorkspaceContext, query: any) {
    const page = Math.max(Number(query?.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query?.limit) || 20, 1), 100);
    const where: any = {
      customerId: ctx.customerId,
      ...(ctx.departmentId ? { employee: { departmentId: ctx.departmentId } } : {}),
    };
    if (query?.status && query.status !== 'ALL') {
      where.status = String(query.status).toUpperCase();
    }
    if (query?.employeeId) {
      where.employeeId = Number(query.employeeId);
    }
    if (query?.projectId) {
      where.projectId = Number(query.projectId);
    }

    const [total, items] = await Promise.all([
      this.prisma.workSession.count({ where }),
      this.prisma.workSession.findMany({
        where,
        include: {
          employee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              designation: { select: { name: true } },
            },
          },
          project: { select: { id: true, name: true, code: true } },
        },
        orderBy: { startTime: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async listOvertime(ctx: WorkspaceContext, query: any) {
    const page = Math.max(Number(query?.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query?.limit) || 20, 1), 100);
    const where: any = {
      customerId: ctx.customerId,
      ...(ctx.departmentId ? { employee: { departmentId: ctx.departmentId } } : {}),
    };
    if (query?.status && query.status !== 'ALL') {
      where.status = String(query.status).toUpperCase();
    }

    const [total, items] = await Promise.all([
      this.prisma.overtimeRequest.count({ where }),
      this.prisma.overtimeRequest.findMany({
        where,
        include: {
          employee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              designation: { select: { name: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async decideOvertime(
    ctx: WorkspaceContext,
    overtimeId: number,
    decision: 'APPROVED' | 'REJECTED',
    reason?: string,
  ) {
    const existing = await this.prisma.overtimeRequest.findFirst({
      where: { id: overtimeId, customerId: ctx.customerId },
      include: { employee: { select: { id: true, userId: true } } },
    });
    if (!existing) throw new NotFoundException('Overtime request not found.');
    if (existing.status !== 'PENDING') {
      throw new BadRequestException(`Overtime request is already ${existing.status}.`);
    }

    const updated = await this.prisma.overtimeRequest.update({
      where: { id: overtimeId },
      data: {
        status: decision,
        approvedById: ctx.userId,
        approvedAt: new Date(),
        rejectionReason: decision === 'REJECTED' ? reason?.trim() || 'Rejected by Company Admin' : null,
      },
    });

    if (existing.employee?.userId) {
      await this.notificationService
        .sendPushNotification({
          userId: existing.employee.userId,
          title: `Overtime ${decision === 'APPROVED' ? 'Approved' : 'Rejected'}`,
          body:
            decision === 'APPROVED'
              ? 'Your overtime request has been approved.'
              : `Your overtime request was rejected${reason ? `: ${reason}` : '.'}`,
          type: 'OVERTIME_DECISION',
          data: { overtimeId: String(overtimeId), status: decision },
        })
        .catch(() => undefined);
    }

    return updated;
  }

  async convertIssueToTask(ctx: WorkspaceContext, issueId: number, body: any) {
    const issue = await this.prisma.hrmProjectIssue.findFirst({
      where: { id: issueId, customerId: ctx.customerId },
      include: { project: { select: { id: true, name: true, code: true } } },
    });
    if (!issue) throw new NotFoundException('Issue not found.');

    const assignedEmployeeId = body?.assignedEmployeeId
      ? Number(body.assignedEmployeeId)
      : issue.assignedToId || null;

    if (assignedEmployeeId) {
      const emp = await this.prisma.employee.findFirst({
        where: { id: assignedEmployeeId, customerId: ctx.customerId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (!emp) {
        throw new BadRequestException('Target assignee is not an active employee in your company.');
      }
    }

    return this.prisma.$transaction(async (tx) => {
      const task = await tx.hrmProjectTask.create({
        data: {
          customerId: ctx.customerId,
          projectId: issue.projectId,
          relatedIssueId: issue.id,
          title: String(body?.title || issue.title).trim(),
          description: String(body?.description || issue.description || '').trim() || null,
          assignedEmployeeId,
          taskType: body?.taskType || 'NEW_FEATURE',
          priority: body?.priority || issue.priority,
          dueDate: body?.dueDate ? new Date(body.dueDate) : issue.dueDate,
          status: assignedEmployeeId
            ? HrmProjectTaskStatus.ASSIGNED
            : HrmProjectTaskStatus.TODO,
          createdById: ctx.userId,
          assignedById: assignedEmployeeId ? ctx.userId : null,
        },
      });

      await tx.hrmProjectIssue.update({
        where: { id: issue.id },
        data: {
          relatedTaskId: task.id,
          featureApprovalStatus: 'APPROVED',
          featureApprovedById: ctx.userId,
          featureApprovedAt: new Date(),
        },
      });

      await tx.hrmProjectAuditLog.create({
        data: {
          projectId: issue.projectId,
          actorUserId: ctx.userId,
          actorLabel: ctx.workspaceRole,
          action: 'ISSUE_CONVERTED_TO_TASK',
          details: { issueId: issue.id, taskId: task.id, title: task.title },
        },
      });

      return task;
    });
  }

  async getReports(ctx: WorkspaceContext, query: any) {
    const projectId = query?.projectId ? Number(query.projectId) : undefined;
    const teamId = query?.teamId ? Number(query.teamId) : undefined;
    const dateFrom = query?.dateFrom ? new Date(query.dateFrom) : undefined;
    const dateTo = query?.dateTo ? new Date(query.dateTo) : undefined;

    const taskWhere: any = {
      customerId: ctx.customerId,
      deletedAt: null,
      ...(projectId ? { projectId } : {}),
    };
    if (dateFrom || dateTo) {
      taskWhere.createdAt = {};
      if (dateFrom) taskWhere.createdAt.gte = dateFrom;
      if (dateTo) taskWhere.createdAt.lte = dateTo;
    }

    const [
      tasksByStatus,
      overdueTaskList,
      issuesByStatus,
      projects,
      teams,
      employees,
      attendanceGrouped,
    ] = await Promise.all([
      this.prisma.hrmProjectTask.groupBy({
        by: ['status'],
        where: taskWhere,
        _count: { _all: true },
      }),
      this.prisma.hrmProjectTask.findMany({
        where: {
          ...taskWhere,
          status: { not: HrmProjectTaskStatus.COMPLETED },
          dueDate: { lt: new Date() },
        },
        include: {
          project: { select: { id: true, name: true, code: true } },
          assignedEmployee: { select: { id: true, firstName: true, lastName: true } },
        },
        orderBy: { dueDate: 'asc' },
        take: 20,
      }),
      this.prisma.hrmProjectIssue.groupBy({
        by: ['status'],
        where: {
          customerId: ctx.customerId,
          ...(projectId ? { projectId } : {}),
        },
        _count: { _all: true },
      }),
      this.prisma.hrmProject.findMany({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          ...(projectId ? { id: projectId } : {}),
        },
        select: {
          id: true,
          name: true,
          code: true,
          status: true,
          progressPercent: true,
          expectedEndDate: true,
          _count: { select: { tasks: { where: { deletedAt: null } } } },
        },
        orderBy: { progressPercent: 'desc' },
        take: 20,
      }),
      this.prisma.team.findMany({
        where: {
          customerId: ctx.customerId,
          isActive: true,
          ...(teamId ? { id: teamId } : {}),
        },
        include: {
          leader: { select: { firstName: true, lastName: true } },
          _count: { select: { members: true, hrmProjectTeams: true } },
        },
        take: 20,
      }),
      this.prisma.employee.findMany({
        where: {
          ...this.employeeScope(ctx),
          status: 'ACTIVE',
          ...(teamId ? { teamMembers: { some: { teamId } } } : {}),
        },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          employeeCode: true,
          projectAssignments: {
            where: { isActive: true },
            select: { allocationPercent: true },
          },
          _count: {
            select: {
              projectTasks: { where: { deletedAt: null } },
            },
          },
        },
        take: 30,
      }),
      this.prisma.attendance.groupBy({
        by: ['status'],
        where: {
          employee: this.employeeScope(ctx),
          ...(dateFrom || dateTo
            ? {
                date: {
                  ...(dateFrom ? { gte: dateFrom } : {}),
                  ...(dateTo ? { lte: dateTo } : {}),
                },
              }
            : {}),
        },
        _count: { _all: true },
      }),
    ]);

    return {
      taskCompletion: tasksByStatus.map((r) => ({ status: r.status, count: r._count._all })),
      overdueTasks: overdueTaskList,
      issuesSummary: issuesByStatus.map((r) => ({ status: r.status, count: r._count._all })),
      projectProgress: projects,
      teamPerformance: teams.map((t) => ({
        id: t.id,
        name: t.name,
        leaderName: t.leader ? `${t.leader.firstName} ${t.leader.lastName}`.trim() : '—',
        memberCount: t._count.members,
        projectCount: t._count.hrmProjectTeams,
      })),
      employeeWorkload: employees.map((e) => ({
        id: e.id,
        name: `${e.firstName} ${e.lastName}`.trim(),
        employeeCode: e.employeeCode,
        allocationPercent: e.projectAssignments.reduce(
          (s, a) => s + (a.allocationPercent || 0),
          0,
        ),
        taskCount: e._count.projectTasks,
      })),
      attendanceSummary: attendanceGrouped.map((r) => ({
        status: r.status,
        count: r._count._all,
      })),
    };
  }
}
