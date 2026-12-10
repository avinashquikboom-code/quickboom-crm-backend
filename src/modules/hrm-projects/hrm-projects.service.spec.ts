import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import {
  HrmProjectStatus,
  HrmProjectTaskStatus,
  HrmTechCategory,
  OfficeExpenseStatus,
  OfficeExpenseType,
} from '@prisma/client';
import { HrmProjectsService } from './hrm-projects.service';

describe('HrmProjectsService', () => {
  const adminUser = { id: 1, role: 'ADMIN', customerId: 100, name: 'Admin' };
  const empUser = { id: 25, role: 'EMPLOYEE', customerId: 100, employeeId: 50, name: 'Dev' };

  function createPrismaMock() {
    const prisma: any = {
      hrmTechnology: {
        count: jest.fn().mockResolvedValue(22),
        createMany: jest.fn().mockResolvedValue({ count: 22 }),
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        create: jest.fn(),
      },
      hrmEmployeeSkill: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        upsert: jest.fn(),
        delete: jest.fn(),
      },
      hrmProject: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
      },
      hrmProjectTechnology: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        upsert: jest.fn(),
        deleteMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      hrmProjectResourceRequirement: {
        create: jest.fn(),
        findFirst: jest.fn(),
        delete: jest.fn(),
      },
      hrmProjectAssignment: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      hrmProjectTeam: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        upsert: jest.fn(),
        update: jest.fn(),
      },
      team: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      hrmProjectMilestone: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      hrmProjectTask: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
      },
      hrmProjectTaskComment: {
        create: jest.fn(),
      },
      hrmProjectTaskAssignmentHistory: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      hrmProjectTimeLog: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
      },
      hrmProjectDocument: {
        create: jest.fn(),
        findFirst: jest.fn(),
        delete: jest.fn(),
      },
      hrmProjectAuditLog: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      employee: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      department: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      officeExpense: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      officeExpenseProjectAllocation: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    return prisma;
  }

  let prisma: any;
  let notificationService: any;
  let service: HrmProjectsService;

  beforeEach(() => {
    prisma = createPrismaMock();
    notificationService = { create: jest.fn().mockResolvedValue(undefined) };
    service = new HrmProjectsService(prisma, undefined, notificationService);
  });

  it('creates a project with unique code and links technologies', async () => {
    prisma.hrmProject.findFirst
      .mockResolvedValueOnce(null) // duplicate check
      .mockResolvedValueOnce({
        id: 10,
        customerId: 100,
        name: 'QB Suite Mobile',
        code: 'QB-MOB',
        status: HrmProjectStatus.ACTIVE,
        estimatedBudget: 500000,
        actualCost: 0,
        progressPercent: 0,
        technologies: [{ technology: { id: 1, name: 'Flutter', category: HrmTechCategory.MOBILE } }],
        resourceRequirements: [],
        assignments: [],
        milestones: [],
        tasks: [],
        documents: [],
        auditLogs: [],
      });
    prisma.hrmProject.create.mockResolvedValue({ id: 10, name: 'QB Suite Mobile', code: 'QB-MOB' });

    const res = await service.createProject(
      100,
      {
        name: 'QB Suite Mobile',
        code: 'qb-mob',
        status: HrmProjectStatus.ACTIVE,
        estimatedBudget: 500000,
        technologyIds: [1],
      },
      adminUser,
    );

    expect(res.code).toBe('QB-MOB');
    expect(prisma.hrmProjectTechnology.createMany).toHaveBeenCalled();
    expect(prisma.hrmProjectAuditLog.create).toHaveBeenCalled();
  });

  it('rejects duplicate project code', async () => {
    prisma.hrmProject.findFirst.mockResolvedValueOnce({ id: 9, code: 'QB-MOB' });
    await expect(
      service.createProject(100, { name: 'Dup', code: 'QB-MOB' }, adminUser),
    ).rejects.toThrow(ConflictException);
  });

  it('prevents accidental over-allocation unless allowOverAllocation=true', async () => {
    prisma.hrmProject.findFirst.mockResolvedValue({ id: 10, customerId: 100, name: 'P1', code: 'P1' });
    prisma.employee.findFirst.mockResolvedValue({
      id: 50,
      firstName: 'Avinash',
      lastName: 'M',
      userId: 25,
      status: 'ACTIVE',
      department: { id: 1, name: 'Development', code: 'DEV' },
    });
    prisma.hrmProjectAssignment.findMany.mockResolvedValue([{ allocationPercent: 80 }]);

    await expect(
      service.assignEmployee(
        100,
        10,
        {
          employeeId: 50,
          roleName: 'Flutter Developer',
          allocationPercent: 40,
          startDate: '2026-04-01',
        },
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);

    prisma.hrmProjectAssignment.create.mockResolvedValue({
      id: 77,
      employeeId: 50,
      allocationPercent: 40,
      roleName: 'Flutter Developer',
    });

    const overrideRes = await service.assignEmployee(
      100,
      10,
      {
        employeeId: 50,
        roleName: 'Flutter Developer',
        allocationPercent: 40,
        startDate: '2026-04-01',
        allowOverAllocation: true,
      },
      adminUser,
    );
    expect(overrideRes.totalAllocationPercent).toBe(120);
    expect(overrideRes.overAllocationWarning).toContain('120%');
  });

  it('recalculates project progress automatically from task completion', async () => {
    prisma.hrmProjectMilestone.findMany.mockResolvedValue([]);
    prisma.hrmProjectTask.findMany.mockResolvedValue([
      { status: HrmProjectTaskStatus.COMPLETED, completionPercent: 100 },
      { status: HrmProjectTaskStatus.IN_PROGRESS, completionPercent: 50 },
    ]);
    prisma.hrmProject.update.mockResolvedValue({ id: 10, progressPercent: 75 });

    const pct = await service.recalculateProjectProgress(10);
    expect(pct).toBe(75);
    expect(prisma.hrmProject.update).toHaveBeenCalledWith({
      where: { id: 10 },
      data: { progressPercent: 75 },
    });
  });

  it('allows assigned employee to update task status and log working hours', async () => {
    prisma.hrmProjectTask.findFirst
      .mockResolvedValueOnce({
        id: 200,
        customerId: 100,
        projectId: 10,
        assignedEmployeeId: 50,
        status: HrmProjectTaskStatus.IN_PROGRESS,
        project: { id: 10, name: 'P1', code: 'P1' },
      })
      .mockResolvedValueOnce({
        id: 200,
        customerId: 100,
        projectId: 10,
        assignedEmployeeId: 50,
        status: HrmProjectTaskStatus.COMPLETED,
        completionPercent: 100,
        timeLogs: [],
        comments: [],
      });
    prisma.hrmProjectTask.update.mockResolvedValue({ id: 200, status: HrmProjectTaskStatus.COMPLETED });

    const updated = await service.updateTask(
      100,
      200,
      { status: HrmProjectTaskStatus.COMPLETED, completionPercent: 100 },
      empUser,
    );
    expect(updated.status).toBe(HrmProjectTaskStatus.COMPLETED);

    prisma.hrmProjectTask.findFirst.mockResolvedValueOnce({
      id: 200,
      customerId: 100,
      projectId: 10,
      assignedEmployeeId: 50,
      timeLogs: [],
      comments: [],
    });
    prisma.hrmProjectTimeLog.create.mockResolvedValue({
      id: 901,
      hours: 3.5,
      taskId: 200,
    });
    const log = await service.logTaskHours(
      100,
      200,
      { hours: 3.5, workDate: '2026-04-02', description: 'Built login UI' },
      empUser,
    );
    expect(log.hours).toBe(3.5);
    expect(prisma.hrmProjectTask.update).toHaveBeenCalledWith({
      where: { id: 200 },
      data: { actualHours: { increment: 3.5 } },
    });
  });

  it('computes project-wise office expenses without double-counting', async () => {
    prisma.hrmProject.findFirst.mockResolvedValue({
      id: 10,
      customerId: 100,
      name: 'P1',
      code: 'P1',
      estimatedBudget: 100000,
      actualCost: 0,
      technologies: [],
      resourceRequirements: [{ id: 1, roleName: 'Flutter Dev', requiredCount: 2, assignments: [{ id: 5, employeeId: 50 }] }],
      assignments: [],
      milestones: [],
      tasks: [],
      documents: [],
      auditLogs: [],
    });
    prisma.officeExpense.findMany.mockResolvedValue([
      { id: 1, expenseType: OfficeExpenseType.FIXED, amount: 5000, paidAmount: 5000, status: OfficeExpenseStatus.PAID },
      { id: 2, expenseType: OfficeExpenseType.REGULAR, amount: 2000, paidAmount: null, status: OfficeExpenseStatus.APPROVED },
    ]);

    const detail = await service.getProjectById(100, 10, adminUser);
    expect(detail.expenseSummary.fixedExpenses).toBe(5000);
    expect(detail.expenseSummary.regularExpenses).toBe(2000);
    expect(detail.expenseSummary.totalExpenses).toBe(7000);
    expect(detail.remainingBudget).toBe(93000);
    expect(detail.resourceRequirements[0].shortage).toBe(1);
  });

  it('forbids non-admin employee from creating projects', async () => {
    await expect(
      service.createProject(100, { name: 'Blocked', code: 'BLK' }, empUser),
    ).rejects.toThrow(ForbiddenException);
  });

  it('filters Project Resources strictly to Development Department employees regardless of designation', async () => {
    prisma.department.findMany.mockResolvedValue([
      { id: 1, name: 'Development', code: 'DEV' },
      { id: 2, name: 'Production Operations', code: 'PROD_OPS' },
      { id: 3, name: 'Sales & Business Development', code: 'SALES' },
      { id: 4, name: 'Human Resources', code: 'HR' },
    ]);
    prisma.employee.findMany.mockResolvedValue([
      {
        id: 50,
        employeeCode: 'EMP050',
        firstName: 'Aarav',
        lastName: 'Patel',
        email: 'aarav@qb.test',
        designation: { id: 10, name: 'Flutter Developer' },
        department: { id: 1, name: 'Development', code: 'DEV' },
        teamMembers: [],
        skills: [{ id: 1, skillName: 'Flutter', proficiency: 'EXPERT' }],
        projectAssignments: [],
      },
      {
        id: 51,
        employeeCode: 'EMP051',
        firstName: 'Meera',
        lastName: 'Shah',
        email: 'meera@qb.test',
        designation: { id: 11, name: 'Project Coordinator' },
        department: { id: 1, name: 'Development', code: 'DEV' },
        teamMembers: [],
        skills: [],
        projectAssignments: [],
      },
    ]);

    const res = await service.getAvailableEmployees(100, { search: 'a' } as any, adminUser);

    expect(prisma.employee.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          customerId: 100,
          status: 'ACTIVE',
          departmentId: { in: [1] },
        }),
      }),
    );
    expect(res).toHaveLength(2);
    expect(res.map((e: any) => e.id)).toEqual([50, 51]);
  });

  it('returns empty list when no Development Department exists for tenant', async () => {
    prisma.department.findMany.mockResolvedValue([
      { id: 2, name: 'Production Operations', code: 'PROD_OPS' },
      { id: 3, name: 'Sales & Business Development', code: 'SALES' },
    ]);

    const res = await service.getAvailableEmployees(100, {} as any, adminUser);
    expect(res).toEqual([]);
    expect(prisma.employee.findMany).not.toHaveBeenCalled();
  });

  it('rejects assigning non-Development or inactive employees to a project', async () => {
    prisma.hrmProject.findFirst.mockResolvedValue({ id: 10, customerId: 100, name: 'P1', code: 'P1' });
    prisma.employee.findFirst.mockResolvedValueOnce({
      id: 60,
      status: 'ACTIVE',
      department: { id: 3, name: 'Sales & Business Development', code: 'SALES' },
    });

    await expect(
      service.assignEmployee(
        100,
        10,
        { employeeId: 60, roleName: 'Dev', allocationPercent: 50, startDate: '2026-12-10' } as any,
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);

    prisma.employee.findFirst.mockResolvedValueOnce({
      id: 61,
      status: 'INACTIVE',
      department: { id: 1, name: 'Development', code: 'DEV' },
    });

    await expect(
      service.assignEmployee(
        100,
        10,
        { employeeId: 61, roleName: 'Dev', allocationPercent: 50, startDate: '2026-12-10' } as any,
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('prevents duplicate active assignments and invalid end dates, and preserves history on removal', async () => {
    prisma.hrmProject.findFirst.mockResolvedValue({ id: 10, customerId: 100, name: 'P1', code: 'P1' });
    prisma.employee.findFirst.mockResolvedValue({
      id: 50,
      status: 'ACTIVE',
      department: { id: 1, name: 'Development', code: 'DEV' },
    });

    await expect(
      service.assignEmployee(
        100,
        10,
        { employeeId: 50, roleName: 'Dev', allocationPercent: 50, startDate: '2026-12-15', endDate: '2026-12-10' } as any,
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);

    prisma.hrmProjectAssignment.findFirst.mockResolvedValueOnce({ id: 99, projectId: 10, employeeId: 50, isActive: true });
    await expect(
      service.assignEmployee(
        100,
        10,
        { employeeId: 50, roleName: 'Dev', allocationPercent: 50, startDate: '2026-12-10' } as any,
        adminUser,
      ),
    ).rejects.toThrow(ConflictException);

    prisma.hrmProjectAssignment.findFirst.mockResolvedValueOnce({
      id: 99,
      projectId: 10,
      employeeId: 50,
      roleName: 'Flutter Developer',
      endDate: null,
    });
    prisma.hrmProjectAssignment.update.mockResolvedValueOnce({ id: 99, isActive: false });
    const remRes = await service.removeAssignment(100, 99, adminUser);
    expect(remRes).toEqual({ removed: true, preservedOpenTaskCount: 0 });
    expect(prisma.hrmProjectAssignment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 99 },
        data: expect.objectContaining({ isActive: false }),
      }),
    );
  });

  it('enforces project membership on project-wise task creation when requireProjectMembership is true', async () => {
    prisma.hrmProject.findFirst.mockResolvedValue({ id: 10, customerId: 100, name: 'P1', code: 'P1', projectManagerId: null });
    prisma.employee.findFirst.mockResolvedValue({
      id: 50,
      status: 'ACTIVE',
      department: { id: 1, name: 'Development', code: 'DEV' },
    });
    prisma.hrmProjectAssignment.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.createTask(
        100,
        {
          projectId: 10,
          title: 'Build API',
          assignedEmployeeId: 50,
          requireProjectMembership: true,
        } as any,
        adminUser,
      ),
    ).rejects.toThrow(BadRequestException);

    prisma.hrmProjectAssignment.findFirst.mockResolvedValueOnce({ id: 99, projectId: 10, employeeId: 50, isActive: true });
    prisma.hrmProjectTask.create.mockResolvedValueOnce({
      id: 300,
      projectId: 10,
      title: 'Build API',
      assignedEmployeeId: 50,
      dueDate: null,
      assignedEmployee: { id: 50, firstName: 'Aarav', lastName: 'Patel', userId: 25 },
    });
    prisma.hrmProjectTask.findFirst.mockResolvedValueOnce({
      id: 300,
      customerId: 100,
      projectId: 10,
      title: 'Build API',
      assignedEmployeeId: 50,
      timeLogs: [],
      comments: [],
      assignmentHistory: [{ id: 1, action: 'ASSIGNED', newAssigneeId: 50 }],
    });

    const created = await service.createTask(
      100,
      {
        projectId: 10,
        title: 'Build API',
        assignedEmployeeId: 50,
        requireProjectMembership: true,
      } as any,
      { ...adminUser, employeeId: 1 },
    );
    expect(created.id).toBe(300);
    expect(prisma.hrmProjectTaskAssignmentHistory.create).toHaveBeenCalled();
  });

  it('bulk assigns Development employees and skips duplicates', async () => {
    const prisma = createPrismaMock();
    const service = new HrmProjectsService(prisma, undefined, undefined);

    prisma.hrmProject.findFirst.mockResolvedValue({
      id: 10,
      customerId: 100,
      name: 'Alpha',
      code: 'ALP-1',
    });
    prisma.employee.findMany.mockResolvedValue([
      {
        id: 50,
        firstName: 'Aarav',
        lastName: 'Patel',
        status: 'ACTIVE',
        userId: 25,
        department: { id: 1, name: 'Development', code: 'DEV' },
        designation: { id: 2, name: 'Backend Developer' },
      },
      {
        id: 51,
        firstName: 'Meera',
        lastName: 'Nair',
        status: 'ACTIVE',
        userId: 26,
        department: { id: 1, name: 'Development', code: 'DEV' },
        designation: { id: 3, name: 'Flutter Developer' },
      },
    ]);
    prisma.hrmProjectAssignment.findMany.mockResolvedValueOnce([{ employeeId: 50 }]);
    prisma.hrmProjectAssignment.create.mockResolvedValueOnce({ id: 201, employeeId: 51 });

    const res = await service.bulkAssignEmployees(
      100,
      10,
      { employeeIds: [50, 51], allocationPercent: 50 },
      adminUser,
    );

    expect(res.assignedCount).toBe(1);
    expect(res.skippedCount).toBe(1);
    expect(prisma.hrmProjectAssignment.create).toHaveBeenCalledTimes(1);
    expect(prisma.hrmProjectAuditLog.create).toHaveBeenCalledTimes(1);
  });

  it('assigns teams, syncs eligible Development members, and removes team safely', async () => {
    const prisma = createPrismaMock();
    const service = new HrmProjectsService(prisma, undefined, undefined);

    prisma.hrmProject.findFirst.mockResolvedValue({
      id: 10,
      customerId: 100,
      name: 'Alpha',
      code: 'ALP-1',
    });
    prisma.team.findMany.mockResolvedValue([
      {
        id: 7,
        name: 'Core Platform',
        isActive: true,
        leader: {
          id: 50,
          firstName: 'Aarav',
          lastName: 'Patel',
          status: 'ACTIVE',
          userId: 25,
          department: { id: 1, name: 'Development', code: 'DEV' },
          designation: { id: 2, name: 'Tech Lead' },
        },
        members: [
          {
            id: 1,
            employeeId: 51,
            role: 'MEMBER',
            employee: {
              id: 51,
              firstName: 'Meera',
              lastName: 'Nair',
              status: 'ACTIVE',
              userId: 26,
              department: { id: 1, name: 'Development', code: 'DEV' },
              designation: { id: 3, name: 'Flutter Developer' },
            },
          },
          {
            id: 2,
            employeeId: 99,
            role: 'MEMBER',
            employee: {
              id: 99,
              firstName: 'NonDev',
              lastName: 'Sales',
              status: 'ACTIVE',
              userId: 99,
              department: { id: 9, name: 'Sales', code: 'SALES' },
              designation: { id: 8, name: 'Executive' },
            },
          },
        ],
      },
    ]);
    prisma.hrmProjectTeam.findMany.mockResolvedValueOnce([]);
    prisma.hrmProjectAssignment.findMany.mockResolvedValueOnce([]);
    prisma.hrmProjectTeam.upsert.mockResolvedValueOnce({ id: 30, teamId: 7, isActive: true });
    prisma.hrmProjectAssignment.create.mockResolvedValue({ id: 400 });

    const assignRes = await service.assignTeamsToProject(100, 10, { teamIds: [7] }, adminUser);
    expect(assignRes.assignedCount).toBe(1);
    expect(assignRes.syncedEmployeeCount).toBe(2);
    expect(prisma.hrmProjectAssignment.create).toHaveBeenCalledTimes(2);

    prisma.hrmProjectTeam.findFirst.mockResolvedValueOnce({
      id: 30,
      projectId: 10,
      teamId: 7,
      isActive: true,
      team: { id: 7, name: 'Core Platform' },
    });
    prisma.hrmProjectTeam.findMany.mockResolvedValueOnce([]);
    prisma.hrmProjectAssignment.findMany.mockResolvedValueOnce([
      { id: 400, employeeId: 51, sourceTeamId: 7, endDate: null },
    ]);

    const removeRes = await service.removeTeamFromProject(100, 10, 7, adminUser);
    expect(removeRes.removed).toBe(true);
    expect(removeRes.deactivatedEmployeeCount).toBe(1);
  });
});
