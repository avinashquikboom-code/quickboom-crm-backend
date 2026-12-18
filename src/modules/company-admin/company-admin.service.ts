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
import { getBusinessDate, getBusinessDayRange } from '../../common/utils/timezone.util';

@Injectable()
export class CompanyAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationService: NotificationService,
  ) {}

  private companyScope(ctx: WorkspaceContext): Record<string, any> {
    return ctx.customerId ? { customerId: ctx.customerId } : {};
  }

  private employeeScope(ctx: WorkspaceContext) {
    const where: any = this.companyScope(ctx);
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
      ctx.customerId
        ? this.prisma.customer.findUnique({
            where: { id: ctx.customerId },
            select: { id: true, name: true, email: true, logo: true },
          })
        : Promise.resolve(null),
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
        rejectionReason: decision === 'REJECTED' ? reason?.trim() || 'Rejected by Admin' : null,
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

  async getAnalytics(ctx: WorkspaceContext, query: any = {}) {
    const cScope = this.companyScope(ctx);
    const empWhere = this.employeeScope(ctx);
    const monthsCount = query?.range === '12m' ? 12 : 6;
    const attendanceRange = query?.attendanceRange === 'weekly' ? 'weekly' : 'daily';

    const now = new Date();
    const todayRange = getBusinessDayRange(now);
    const todayStart = todayRange.start;
    const tomorrowStart = new Date(todayRange.end.getTime() + 1);
    const weekStart = new Date(todayStart.getTime() - 6 * 24 * 60 * 60 * 1000);
    const attFrom = attendanceRange === 'weekly' ? weekStart : todayStart;

    const monthBuckets: Array<{ year: number; month: number; label: string; start: Date; end: Date }> = [];
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    for (let i = monthsCount - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const next = new Date(d.getFullYear(), d.getMonth() + 1, 1);
      monthBuckets.push({
        year: d.getFullYear(),
        month: d.getMonth(),
        label: monthNames[d.getMonth()],
        start: d,
        end: next,
      });
    }
    const rangeStart = monthBuckets[0].start;

    const [
      totalUsers,
      totalEmployees,
      activeEmployees,
      activeTeams,
      totalProjects,
      activeProjects,
      completedProjects,
      pendingProjects,
      overdueProjects,
      totalCrmLeads,
      pendingLeaveRequests,
      unreadNotifications,
      employeeJoinDates,
      attendanceRows,
      approvedLeaves,
      leadRows,
      invoiceRows,
    ] = await Promise.all([
      this.prisma.user.count({ where: { customerId: ctx.customerId, deletedAt: null } }),
      this.prisma.employee.count({ where: empWhere }),
      this.prisma.employee.count({ where: { ...empWhere, status: 'ACTIVE' } }),
      this.prisma.team.count({ where: { customerId: ctx.customerId, isActive: true } }),
      this.prisma.hrmProject.count({
        where: { customerId: ctx.customerId, deletedAt: null, isArchived: false },
      }),
      this.prisma.hrmProject.count({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          isArchived: false,
          status: HrmProjectStatus.ACTIVE,
        },
      }),
      this.prisma.hrmProject.count({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          isArchived: false,
          status: HrmProjectStatus.COMPLETED,
        },
      }),
      this.prisma.hrmProject.count({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          isArchived: false,
          status: { in: [HrmProjectStatus.PLANNING, HrmProjectStatus.UPCOMING, HrmProjectStatus.ON_HOLD] },
        },
      }),
      this.prisma.hrmProject.count({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          isArchived: false,
          status: { notIn: [HrmProjectStatus.COMPLETED, HrmProjectStatus.CANCELLED] },
          expectedEndDate: { lt: now },
        },
      }),
      this.prisma.lead.count({ where: { customerId: ctx.customerId, deletedAt: null } }),
      this.prisma.leaveRequest.count({
        where: { customerId: ctx.customerId, status: 'PENDING' },
      }),
      this.prisma.notification.count({
        where: { userId: ctx.userId, isRead: false },
      }).catch(() => 0),
      this.prisma.employee.findMany({
        where: empWhere,
        select: { joiningDate: true, createdAt: true },
      }),
      this.prisma.attendance.findMany({
        where: {
          customerId: ctx.customerId,
          date: { gte: attFrom, lt: tomorrowStart },
        },
        select: { employeeId: true, status: true, isLate: true, date: true },
      }),
      this.prisma.leaveRequest.findMany({
        where: {
          customerId: ctx.customerId,
          status: 'APPROVED',
          fromDate: { lt: tomorrowStart },
          toDate: { gte: attFrom },
        },
        select: { employeeId: true, fromDate: true, toDate: true },
      }),
      this.prisma.lead.findMany({
        where: { customerId: ctx.customerId, deletedAt: null },
        select: { status: true, convertedAt: true, createdAt: true },
      }),
      this.prisma.invoice.findMany({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          issueDate: { gte: rangeStart },
        },
        select: { issueDate: true, paidAmount: true, totalAmount: true },
      }),
    ]);

    // A. Employee Growth (cumulative & monthly)
    const employeeGrowth = monthBuckets.map((b) => {
      const count = employeeJoinDates.filter((e) => {
        const dt = new Date(e.joiningDate || e.createdAt);
        return dt < b.end;
      }).length;
      return { label: b.label, count };
    });

    const curEmp = employeeGrowth[employeeGrowth.length - 1]?.count ?? 0;
    const prevEmp = employeeGrowth[employeeGrowth.length - 2]?.count ?? 0;
    const employeeGrowthPercent =
      prevEmp > 0 ? Number((((curEmp - prevEmp) / prevEmp) * 100).toFixed(1)) : null;

    // B. Attendance Analytics (real-time IST day boundaries, deduplicated per employee/day)
    const presentSet = new Set<string>();
    const lateSet = new Set<string>();
    const explicitAbsentSet = new Set<string>();
    const leaveSet = new Set<string>();
    const todayPresentSet = new Set<number>();
    const todayLeaveSet = new Set<number>();

    for (const row of attendanceRows) {
      const st = String(row.status || '').toUpperCase();
      const dayKey = getBusinessDate(new Date(row.date));
      const empKey = `${row.employeeId}:${dayKey}`;
      const isToday = dayKey === todayRange.dateStr;

      if (row.isLate || st === 'LATE') {
        lateSet.add(empKey);
      }
      if (st === 'PRESENT' || st === 'HALF_DAY' || st === 'LATE') {
        presentSet.add(empKey);
        if (isToday) todayPresentSet.add(row.employeeId);
      } else if (st === 'ON_LEAVE' || st === 'LEAVE') {
        leaveSet.add(empKey);
        if (isToday) todayLeaveSet.add(row.employeeId);
      } else if (st === 'ABSENT') {
        explicitAbsentSet.add(empKey);
      }
    }

    const numDays = attendanceRange === 'weekly' ? 7 : 1;
    const periodDays: Array<{ key: string; start: Date; end: Date }> = [];
    for (let i = 0; i < numDays; i++) {
      const r = getBusinessDayRange(new Date(attFrom.getTime() + i * 24 * 60 * 60 * 1000));
      periodDays.push({ key: r.dateStr, start: r.start, end: r.end });
    }

    for (const leave of approvedLeaves) {
      const lStart = new Date(leave.fromDate);
      const lEnd = new Date(leave.toDate);
      for (const day of periodDays) {
        if (lStart <= day.end && lEnd >= day.start) {
          const empKey = `${leave.employeeId}:${day.key}`;
          if (!presentSet.has(empKey)) {
            leaveSet.add(empKey);
            if (day.key === todayRange.dateStr) {
              todayLeaveSet.add(leave.employeeId);
            }
          }
        }
      }
    }

    const present = presentSet.size;
    const late = lateSet.size;
    const onLeave = Array.from(leaveSet).filter((k) => !presentSet.has(k)).length;
    const attendanceToday = todayPresentSet.size;

    const todayOnLeave = Array.from(todayLeaveSet).filter((id) => !todayPresentSet.has(id)).length;
    const todayAbsent = Math.max(0, activeEmployees - todayPresentSet.size - todayOnLeave);
    const pastExplicitAbsent = Array.from(explicitAbsentSet).filter(
      (k) => !k.endsWith(`:${todayRange.dateStr}`) && !presentSet.has(k) && !leaveSet.has(k),
    ).length;
    const absent = attendanceRange === 'weekly' ? pastExplicitAbsent + todayAbsent : todayAbsent;

    // C. CRM Leads Analytics
    let won = 0;
    let lost = 0;
    let pending = 0;
    let converted = 0;
    for (const l of leadRows) {
      const st = String(l.status || '').toUpperCase();
      if (l.convertedAt || st === 'CONVERTED') converted++;
      if (st === 'WON' || st === 'CLOSED_WON') won++;
      else if (st === 'LOST' || st === 'CLOSED_LOST' || st === 'REJECTED') lost++;
      else pending++;
    }
    const leadTrend = monthBuckets.map((b) => ({
      label: b.label,
      count: leadRows.filter((l) => {
        const dt = new Date(l.createdAt);
        return dt >= b.start && dt < b.end;
      }).length,
    }));
    const curLeads = leadTrend[leadTrend.length - 1]?.count ?? 0;
    const prevLeads = leadTrend[leadTrend.length - 2]?.count ?? 0;
    const leadsGrowthPercent =
      prevLeads > 0 ? Number((((curLeads - prevLeads) / prevLeads) * 100).toFixed(1)) : null;

    // E. Revenue Analytics (only when real invoice records exist)
    const revenueSeries = monthBuckets.map((b) => {
      const amount = invoiceRows
        .filter((inv) => {
          const dt = new Date(inv.issueDate);
          return dt >= b.start && dt < b.end;
        })
        .reduce((sum, inv) => sum + Number(inv.paidAmount || inv.totalAmount || 0), 0);
      return { label: b.label, amount: Number(amount.toFixed(2)) };
    });
    const hasRevenueData = invoiceRows.length > 0 && revenueSeries.some((r) => r.amount > 0);
    const currentMonthRevenue = revenueSeries[revenueSeries.length - 1]?.amount ?? 0;
    const previousMonthRevenue = revenueSeries[revenueSeries.length - 2]?.amount ?? 0;

    return {
      kpis: {
        totalUsers,
        totalEmployees,
        activeEmployees,
        activeTeams,
        totalProjects,
        activeProjects,
        totalCrmLeads,
        attendanceToday,
        pendingLeaveRequests,
        unreadNotifications,
        employeeGrowthPercent,
        leadsGrowthPercent,
      },
      employeeGrowth,
      attendanceAnalytics: {
        range: attendanceRange,
        present,
        absent,
        late,
        onLeave,
      },
      leadsAnalytics: {
        total: totalCrmLeads,
        won,
        lost,
        pending,
        converted,
        trend: leadTrend,
      },
      projectAnalytics: {
        total: totalProjects,
        active: activeProjects,
        completed: completedProjects,
        pending: pendingProjects,
        overdue: overdueProjects,
      },
      revenueAnalytics: hasRevenueData
        ? {
            available: true,
            currency: 'INR',
            currentMonthRevenue,
            previousMonthRevenue,
            series: revenueSeries,
          }
        : {
            available: false,
            currency: 'INR',
            currentMonthRevenue: 0,
            previousMonthRevenue: 0,
            series: [],
          },
    };
  }

  async listRequests(ctx: WorkspaceContext, query: any = {}) {
    const statusFilter = String(query?.status || '').toUpperCase();
    const empWhere = this.employeeScope(ctx);

    const [leaveRequests, overtimeRequests, projectRequests] = await Promise.all([
      this.prisma.leaveRequest.findMany({
        where: {
          customerId: ctx.customerId,
          employee: empWhere,
          ...(statusFilter ? { status: statusFilter as any } : {}),
        },
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
          leaveType: { select: { name: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 30,
      }),
      this.prisma.overtimeRequest.findMany({
        where: {
          customerId: ctx.customerId,
          employee: empWhere,
          ...(statusFilter ? { status: statusFilter as any } : {}),
        },
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 30,
      }),
      this.prisma.hrmProject.findMany({
        where: {
          customerId: ctx.customerId,
          deletedAt: null,
          approvalStatus: statusFilter === 'PENDING'
            ? 'PENDING_APPROVAL'
            : statusFilter === 'APPROVED'
              ? 'APPROVED'
              : statusFilter === 'REJECTED'
                ? 'REJECTED'
                : { in: ['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CHANGES_REQUESTED'] },
        },
        include: {
          createdByEmployee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
    ]);

    const items = [
      ...leaveRequests.map((l) => ({
        id: l.id,
        requestType: 'LEAVE',
        sourceModule: 'Attendance & Leaves',
        title: `${l.leaveType?.name || 'Leave'} Request (${l.days}d)`,
        description: l.reason || `${new Date(l.fromDate).toLocaleDateString()} – ${new Date(l.toDate).toLocaleDateString()}`,
        requesterName: l.employee ? `${l.employee.firstName} ${l.employee.lastName}`.trim() : 'Employee',
        requesterCode: l.employee?.employeeCode || '',
        status: l.status,
        decisionReason: l.rejectionReason || null,
        createdAt: l.createdAt,
      })),
      ...overtimeRequests.map((o) => ({
        id: o.id,
        requestType: 'OVERTIME',
        sourceModule: 'Attendance & Leaves',
        title: `Overtime Request (${o.startTime}–${o.endTime})`,
        description: o.reason || `Overtime on ${new Date(o.overtimeDate).toLocaleDateString()}`,
        requesterName: o.employee ? `${o.employee.firstName} ${o.employee.lastName}`.trim() : 'Employee',
        requesterCode: o.employee?.employeeCode || '',
        status: o.status,
        decisionReason: o.rejectionReason || null,
        createdAt: o.createdAt,
      })),
      ...projectRequests.map((p) => ({
        id: p.id,
        requestType: 'PROJECT_APPROVAL',
        sourceModule: 'Projects',
        title: `Project Approval: ${p.name}`,
        description: p.description || `Project Code ${p.code}`,
        requesterName: p.createdByEmployee
          ? `${p.createdByEmployee.firstName} ${p.createdByEmployee.lastName}`.trim()
          : 'Developer',
        requesterCode: p.createdByEmployee?.employeeCode || '',
        status: p.approvalStatus === 'PENDING_APPROVAL' ? 'PENDING' : p.approvalStatus,
        decisionReason: p.rejectionReason || null,
        createdAt: p.createdAt,
      })),
    ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return {
      items,
      pendingCount: items.filter((i) => i.status === 'PENDING').length,
    };
  }

  async decideRequest(
    ctx: WorkspaceContext,
    rawType: string,
    id: number,
    body: { action?: string; reason?: string },
  ) {
    const type = String(rawType || '').toUpperCase();
    const action = String(body?.action || '').toUpperCase();
    const reason = (body?.reason || '').trim();

    if (!['APPROVE', 'REJECT', 'REQUEST_INFO'].includes(action)) {
      throw new BadRequestException('Invalid decision action. Expected APPROVE, REJECT, or REQUEST_INFO.');
    }
    if ((action === 'REJECT' || action === 'REQUEST_INFO') && !reason) {
      throw new BadRequestException('A reason or note is required for this decision.');
    }

    if (type === 'OVERTIME') {
      if (action === 'REQUEST_INFO') {
        throw new BadRequestException('Overtime requests only support APPROVE or REJECT.');
      }
      return this.decideOvertime(
        ctx,
        id,
        action === 'APPROVE' ? 'APPROVED' : 'REJECTED',
        reason,
      );
    }

    if (type === 'LEAVE') {
      const leave = await this.prisma.leaveRequest.findFirst({
        where: { id, customerId: ctx.customerId },
        include: { employee: { select: { userId: true, firstName: true, lastName: true } } },
      });
      if (!leave) throw new NotFoundException(`Leave request #${id} not found`);

      const nextStatus =
        action === 'APPROVE' ? 'APPROVED' : action === 'REJECT' ? 'REJECTED' : 'PENDING';
      const updated = await this.prisma.leaveRequest.update({
        where: { id },
        data: {
          status: nextStatus as any,
          approvedById: ctx.userId,
          approvedAt: action === 'APPROVE' ? new Date() : leave.approvedAt,
          rejectionReason: reason || null,
        },
      });

      if (leave.employee?.userId) {
        await this.notificationService
          .sendPushNotification({
            userId: leave.employee.userId,
            customerId: ctx.customerId,
            title:
              action === 'APPROVE'
                ? 'Leave Request Approved'
                : action === 'REJECT'
                  ? 'Leave Request Rejected'
                  : 'Additional Info Requested for Leave',
            body:
              action === 'APPROVE'
                ? 'Your leave request has been approved.'
                : reason,
            type: 'LEAVE_DECISION',
            data: { requestType: 'LEAVE', requestId: String(id), action },
          })
          .catch(() => null);
      }

      return updated;
    }

    if (type === 'PROJECT_APPROVAL') {
      const project = await this.prisma.hrmProject.findFirst({
        where: { id, customerId: ctx.customerId, deletedAt: null },
        include: { createdByEmployee: { select: { userId: true } } },
      });
      if (!project) throw new NotFoundException(`Project #${id} not found`);

      const nextApproval =
        action === 'APPROVE'
          ? 'APPROVED'
          : action === 'REJECT'
            ? 'REJECTED'
            : 'CHANGES_REQUESTED';

      const updated = await this.prisma.hrmProject.update({
        where: { id },
        data: {
          approvalStatus: nextApproval as any,
          status: action === 'APPROVE' ? HrmProjectStatus.ACTIVE : project.status,
          rejectionReason: reason || null,
        },
      });

      if (project.createdByEmployee?.userId) {
        await this.notificationService
          .sendPushNotification({
            userId: project.createdByEmployee.userId,
            customerId: ctx.customerId,
            title:
              action === 'APPROVE'
                ? `Project Approved: ${project.name}`
                : action === 'REJECT'
                  ? `Project Rejected: ${project.name}`
                  : `Changes Requested: ${project.name}`,
            body: reason || `Project "${project.name}" status updated to ${nextApproval}.`,
            type: 'PROJECT_APPROVAL',
            data: { requestType: 'PROJECT_APPROVAL', projectId: String(id), action },
          })
          .catch(() => null);
      }

      return updated;
    }

    throw new BadRequestException(`Unsupported request type: ${rawType}`);
  }
}
