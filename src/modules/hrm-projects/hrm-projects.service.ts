import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { isDevelopmentDepartmentRecord } from '../../common/guards/development-department.guard';
import { DevChatService } from './dev-chat.service';
import {
  HrmMilestoneStatus,
  HrmProficiencyLevel,
  HrmProjectPriority,
  HrmProjectReminderType,
  HrmProjectStatus,
  HrmProjectTaskStatus,
  HrmTechCategory,
  OfficeExpenseStatus,
  OfficeExpenseType,
} from '@prisma/client';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../s3/s3.service';
import { NotificationService } from '../notification/notification.service';
import { appLogger } from '../../common/logger/app-logger.service';
import { generateCorrelationId, runWithRequestContext } from '../../common/logger/request-context';
import { isUserSuperAdmin } from '../../common/utils/role.util';
import {
  AddProjectTechnologyDto,
  AddTaskCommentDto,
  AssignEmployeeDto,
  AssignTeamsDto,
  BulkAssignEmployeesDto,
  CreateMilestoneDto,
  CreateProjectDocumentDto,
  CreateProjectDto,
  CreateProjectTaskDto,
  CreateResourceRequirementDto,
  CreateTechnologyDto,
  ExtendProjectDeadlineDto,
  LogTaskHoursDto,
  QueryAvailableEmployeesDto,
  QueryAvailableTeamsDto,
  QueryProjectsDto,
  QueryProjectTasksDto,
  UpdateAssignmentDto,
  UpdateMilestoneDto,
  UpdateProjectDto,
  UpdateProjectTaskDto,
  UpsertEmployeeSkillDto,
} from './dto/hrm-project.dto';

const DEFAULT_TECHNOLOGIES: Array<{ name: string; category: HrmTechCategory }> = [
  { name: 'Next.js', category: HrmTechCategory.FRONTEND },
  { name: 'React', category: HrmTechCategory.FRONTEND },
  { name: 'TypeScript', category: HrmTechCategory.FRONTEND },
  { name: 'Tailwind CSS', category: HrmTechCategory.FRONTEND },
  { name: 'shadcn/ui', category: HrmTechCategory.FRONTEND },
  { name: 'Flutter', category: HrmTechCategory.MOBILE },
  { name: 'Dart', category: HrmTechCategory.MOBILE },
  { name: 'Riverpod', category: HrmTechCategory.MOBILE },
  { name: 'Node.js', category: HrmTechCategory.BACKEND },
  { name: 'NestJS', category: HrmTechCategory.BACKEND },
  { name: 'Prisma ORM', category: HrmTechCategory.BACKEND },
  { name: 'PostgreSQL', category: HrmTechCategory.DATABASE },
  { name: 'Redis', category: HrmTechCategory.DATABASE },
  { name: 'AWS', category: HrmTechCategory.CLOUD },
  { name: 'S3', category: HrmTechCategory.CLOUD },
  { name: 'Docker', category: HrmTechCategory.DEVOPS },
  { name: 'GitHub Actions', category: HrmTechCategory.DEVOPS },
  { name: 'Postman', category: HrmTechCategory.TESTING },
  { name: 'Firebase', category: HrmTechCategory.INTEGRATIONS },
  { name: 'FCM', category: HrmTechCategory.INTEGRATIONS },
  { name: 'Razorpay', category: HrmTechCategory.INTEGRATIONS },
  { name: 'Meta WhatsApp Cloud API', category: HrmTechCategory.INTEGRATIONS },
];

@Injectable()
export class HrmProjectsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly s3Service?: S3Service,
    @Optional() private readonly notificationService?: NotificationService,
    @Optional() private readonly devChatService?: DevChatService,
  ) {}

  private toMoney(v: any): number {
    if (v === null || v === undefined) return 0;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  }

  private isManagerOrAdmin(user: any): boolean {
    if (!user) return false;
    if (isUserSuperAdmin(user)) return true;
    const role = String(user?.role || '').toUpperCase();
    const roleType = String(user?.roleType || '').toUpperCase();
    const allowed = new Set([
      'SUPER_ADMIN',
      'SUPER ADMINISTRATOR',
      'ADMIN',
      'TENANT_ADMIN',
      'HR_ADMIN',
      'PROJECT_MANAGER',
      'MANAGER',
    ]);
    return allowed.has(role) || allowed.has(roleType);
  }

  private assertAdminOrManager(user: any) {
    if (!this.isManagerOrAdmin(user)) {
      throw new ForbiddenException('Only authorized Admins or Project Managers can perform this action.');
    }
  }

  private actorLabel(user: any): string {
    return user?.name || user?.email || `User #${user?.id || 'System'}`;
  }

  private async resolveEmployeeId(tenantId: number, user: any): Promise<number | null> {
    if (user?.employeeId) return Number(user.employeeId);
    if (!user?.id) return null;
    const emp = await this.prisma.employee.findFirst({
      where: { customerId: tenantId, userId: user.id },
      select: { id: true },
    });
    return emp?.id ?? null;
  }

  private async notifyUser(
    userId: number | null | undefined,
    title: string,
    message: string,
    link = '/admin/hrm/projects',
    customerId?: number,
  ) {
    if (!userId || !this.notificationService) return;
    try {
      const svc: any = this.notificationService;
      if (typeof svc.createNotification === 'function') {
        await svc.createNotification({
          userId,
          customerId,
          title,
          message,
          type: 'HRM_PROJECT',
          link,
        });
      } else if (typeof svc.create === 'function') {
        await svc.create({ userId, title, message, type: 'HRM_PROJECT', link });
      }
    } catch {
      // non-blocking
    }
  }

  private async notifyAdmins(tenantId: number, title: string, message: string, link = '/admin/hrm/projects') {
    if (!this.notificationService) return;
    try {
      const admins = await this.prisma.user.findMany({
        where: {
          customerId: tenantId,
          deletedAt: null,
          isActive: true,
          userRoles: {
            some: {
              role: {
                type: { in: ['SUPER_ADMIN', 'ADMIN', 'TENANT_ADMIN', 'HR_ADMIN', 'PROJECT_MANAGER'] as any },
              },
            },
          },
        },
        select: { id: true },
        take: 25,
      });
      await Promise.all(
        admins.map((a) => this.notifyUser(a.id, title, message, link, tenantId)),
      );
    } catch {
      // non-blocking
    }
  }

  private async notifyEmployeeUser(
    tenantId: number,
    employeeId: number | null | undefined,
    title: string,
    message: string,
    link = '/developer/work',
    metadata?: Record<string, string>,
    skipUserId?: number | null,
  ) {
    if (!employeeId) return;
    try {
      const emp = await this.prisma.employee.findFirst({
        where: { id: Number(employeeId), customerId: tenantId },
        select: { userId: true },
      });
      if (!emp?.userId) return;
      if (skipUserId && Number(emp.userId) === Number(skipUserId)) return;

      await this.notifyUser(emp.userId, title, message, link, tenantId);

      const svc: any = this.notificationService;
      if (typeof svc?.sendPushNotification === 'function') {
        await svc.sendPushNotification({
          userId: emp.userId,
          customerId: tenantId,
          title,
          body: message,
          data: {
            type: 'HRM_PROJECT_ISSUE',
            link,
            ...(metadata || {}),
          },
        });
      }
    } catch {
      // non-blocking
    }
  }

  async uploadAttachment(tenantId: number, file?: Express.Multer.File) {
    if (!file) throw new BadRequestException('File is required.');
    if (!this.s3Service) {
      throw new BadRequestException('File upload service is not configured.');
    }
    const maxBytes = 10 * 1024 * 1024; // 10 MB
    if (file.size > maxBytes) {
      throw new BadRequestException('File exceeds maximum allowed size of 10 MB.');
    }
    const allowedMimes = new Set([
      'image/png',
      'image/jpeg',
      'image/jpg',
      'image/webp',
      'application/pdf',
    ]);
    const mime = String(file.mimetype || '').toLowerCase();
    if (!allowedMimes.has(mime)) {
      throw new BadRequestException(
        'Unsupported file type. Allowed: PNG, JPG/JPEG, WEBP, and PDF.',
      );
    }
    const buf = file.buffer;
    if (buf && buf.length >= 4) {
      const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      const isJpg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
      const isWebp = buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP';
      const isPdf = buf.slice(0, 4).toString('ascii') === '%PDF';
      if (
        (mime === 'image/png' && !isPng) ||
        ((mime === 'image/jpeg' || mime === 'image/jpg') && !isJpg) ||
        (mime === 'image/webp' && !isWebp) ||
        (mime === 'application/pdf' && !isPdf)
      ) {
        throw new BadRequestException('File signature does not match declared MIME type.');
      }
    }

    const key = `hrm-projects/${tenantId}/${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const uploaded =
      (await (this.s3Service as any).uploadPrivatePdf?.(file.buffer, key, mime)) ??
      (await (this.s3Service as any).uploadBuffer?.(file.buffer, key, mime));
    const storedKey =
      typeof uploaded === 'object' && (uploaded?.key || uploaded?.imageKey)
        ? uploaded.key || uploaded.imageKey
        : key;
    return {
      key: storedKey,
      url: storedKey,
      fileName: file.originalname,
      mimeType: mime,
      fileSize: file.size,
    };
  }

  // ==========================================
  // Technologies & Employee Skills
  // ==========================================

  async ensureDefaultTechnologies(tenantId: number) {
    const count = await this.prisma.hrmTechnology.count({ where: { customerId: tenantId } });
    if (count > 0) return;
    await this.prisma.hrmTechnology.createMany({
      data: DEFAULT_TECHNOLOGIES.map((t) => ({
        customerId: tenantId,
        name: t.name,
        category: t.category,
      })),
      skipDuplicates: true,
    });
  }

  async listTechnologies(tenantId: number, category?: HrmTechCategory) {
    await this.ensureDefaultTechnologies(tenantId);
    return this.prisma.hrmTechnology.findMany({
      where: {
        customerId: tenantId,
        isActive: true,
        ...(category ? { category } : {}),
      },
      orderBy: [{ category: 'asc' }, { name: 'asc' }],
    });
  }

  async createTechnology(tenantId: number, dto: CreateTechnologyDto, user: any) {
    this.assertAdminOrManager(user);
    const existing = await this.prisma.hrmTechnology.findFirst({
      where: { customerId: tenantId, name: { equals: dto.name.trim(), mode: 'insensitive' } },
    });
    if (existing) return existing;
    return this.prisma.hrmTechnology.create({
      data: {
        customerId: tenantId,
        name: dto.name.trim(),
        category: dto.category,
        description: dto.description?.trim() || null,
      },
    });
  }

  async listEmployeeSkills(tenantId: number, employeeId?: number) {
    return this.prisma.hrmEmployeeSkill.findMany({
      where: {
        customerId: tenantId,
        ...(employeeId ? { employeeId } : {}),
      },
      include: {
        employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
      },
      orderBy: [{ skillName: 'asc' }],
    });
  }

  async upsertEmployeeSkill(tenantId: number, dto: UpsertEmployeeSkillDto, user: any) {
    this.assertAdminOrManager(user);
    const emp = await this.prisma.employee.findFirst({
      where: { id: dto.employeeId, customerId: tenantId },
    });
    if (!emp) throw new NotFoundException('Employee not found.');
    return this.prisma.hrmEmployeeSkill.upsert({
      where: {
        employeeId_skillName: {
          employeeId: dto.employeeId,
          skillName: dto.skillName.trim(),
        },
      },
      create: {
        customerId: tenantId,
        employeeId: dto.employeeId,
        skillName: dto.skillName.trim(),
        category: dto.category || HrmTechCategory.BACKEND,
        proficiency: dto.proficiency || HrmProficiencyLevel.INTERMEDIATE,
        yearsOfExp: dto.yearsOfExp ?? null,
      },
      update: {
        category: dto.category || undefined,
        proficiency: dto.proficiency || undefined,
        yearsOfExp: dto.yearsOfExp ?? undefined,
      },
    });
  }

  async deleteEmployeeSkill(tenantId: number, skillId: number, user: any) {
    this.assertAdminOrManager(user);
    const existing = await this.prisma.hrmEmployeeSkill.findFirst({
      where: { id: skillId, customerId: tenantId },
    });
    if (!existing) throw new NotFoundException('Employee skill not found.');
    await this.prisma.hrmEmployeeSkill.delete({ where: { id: skillId } });
    return { deleted: true };
  }

  // ==========================================
  // Project Progress & Cost Helpers
  // ==========================================

  async recalculateProjectProgress(projectId: number) {
    const [milestones, tasks] = await Promise.all([
      this.prisma.hrmProjectMilestone.findMany({ where: { projectId } }),
      this.prisma.hrmProjectTask.findMany({
        where: { projectId, deletedAt: null, status: { not: HrmProjectTaskStatus.CANCELLED } },
      }),
    ]);

    let progressPercent = 0;
    if (tasks.length > 0) {
      const sum = tasks.reduce((acc, t) => {
        if (t.status === HrmProjectTaskStatus.COMPLETED) return acc + 100;
        return acc + (Number(t.completionPercent) || 0);
      }, 0);
      progressPercent = Math.round(sum / tasks.length);
    } else if (milestones.length > 0) {
      const totalWeight = milestones.reduce((acc, m) => acc + (m.weightPercent || 0), 0);
      if (totalWeight > 0) {
        const doneWeight = milestones
          .filter((m) => m.status === HrmMilestoneStatus.COMPLETED)
          .reduce((acc, m) => acc + (m.weightPercent || 0), 0);
        progressPercent = Math.round((doneWeight / totalWeight) * 100);
      } else {
        const completedCount = milestones.filter((m) => m.status === HrmMilestoneStatus.COMPLETED).length;
        progressPercent = Math.round((completedCount / milestones.length) * 100);
      }
    }

    await this.prisma.hrmProject.update({
      where: { id: projectId },
      data: { progressPercent: Math.min(100, Math.max(0, progressPercent)) },
    });
    return progressPercent;
  }

  private async computeProjectExpenseSummary(tenantId: number, projectId: number) {
    const [directExpenses, allocations] = await Promise.all([
      this.prisma.officeExpense.findMany({
        where: {
          customerId: tenantId,
          projectId,
          deletedAt: null,
          status: { notIn: [OfficeExpenseStatus.CANCELLED, OfficeExpenseStatus.REJECTED] },
        },
        include: { category: true },
      }),
      this.prisma.officeExpenseProjectAllocation.findMany({
        where: {
          projectId,
          expense: {
            customerId: tenantId,
            deletedAt: null,
            status: { notIn: [OfficeExpenseStatus.CANCELLED, OfficeExpenseStatus.REJECTED] },
          },
        },
        include: {
          expense: { include: { category: true } },
        },
      }),
    ]);

    let fixedPaise = 0;
    let regularPaise = 0;
    let paidPaise = 0;
    let approvedUnpaidPaise = 0;
    let pendingPaise = 0;
    let directPaise = 0;
    let allocatedCommonPaise = 0;

    for (const exp of directExpenses) {
      const paise = Math.round(this.toMoney(exp.paidAmount ?? exp.amount) * 100);
      directPaise += paise;
      if (exp.expenseType === OfficeExpenseType.FIXED) fixedPaise += paise;
      else regularPaise += paise;
      if (exp.status === OfficeExpenseStatus.PAID) paidPaise += paise;
      else if (exp.status === OfficeExpenseStatus.APPROVED) approvedUnpaidPaise += paise;
      else pendingPaise += paise;
    }

    for (const alloc of allocations) {
      const paise = Math.round(this.toMoney(alloc.allocatedAmount) * 100);
      allocatedCommonPaise += paise;
      if (alloc.expense.expenseType === OfficeExpenseType.FIXED) fixedPaise += paise;
      else regularPaise += paise;
      if (alloc.expense.status === OfficeExpenseStatus.PAID) paidPaise += paise;
      else if (alloc.expense.status === OfficeExpenseStatus.APPROVED) approvedUnpaidPaise += paise;
      else pendingPaise += paise;
    }

    const totalPaise = directPaise + allocatedCommonPaise;
    return {
      fixedExpenses: fixedPaise / 100,
      regularExpenses: regularPaise / 100,
      directProjectExpenses: directPaise / 100,
      allocatedCommonExpenses: allocatedCommonPaise / 100,
      paidExpenses: paidPaise / 100,
      approvedUnpaidExpenses: approvedUnpaidPaise / 100,
      pendingExpenses: pendingPaise / 100,
      totalExpenses: totalPaise / 100,
      count: directExpenses.length + allocations.length,
    };
  }

  async getProjectFinancialOverview(
    tenantId: number,
    projectId: number,
    query: {
      dateFrom?: string;
      dateTo?: string;
      categoryId?: number;
      expenseType?: string;
      status?: string;
      vendor?: string;
      search?: string;
    },
    user: any,
  ) {
    this.assertAdminOrManager(user);
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
      select: { id: true, name: true, code: true, estimatedBudget: true, actualCost: true, status: true },
    });
    if (!project) throw new NotFoundException('Project not found.');

    const expWhere: any = {
      customerId: tenantId,
      deletedAt: null,
    };
    if (query.dateFrom || query.dateTo) {
      expWhere.expenseDate = {};
      if (query.dateFrom) expWhere.expenseDate.gte = new Date(query.dateFrom);
      if (query.dateTo) {
        const end = new Date(query.dateTo);
        end.setHours(23, 59, 59, 999);
        expWhere.expenseDate.lte = end;
      }
    }
    if (query.categoryId) expWhere.categoryId = Number(query.categoryId);
    if (query.expenseType) expWhere.expenseType = query.expenseType;
    if (query.status) expWhere.status = query.status;
    if (query.vendor?.trim()) expWhere.vendorName = { contains: query.vendor.trim(), mode: 'insensitive' };
    if (query.search?.trim()) {
      const s = query.search.trim();
      expWhere.OR = [
        { title: { contains: s, mode: 'insensitive' } },
        { vendorName: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [directRows, allocRows] = await Promise.all([
      this.prisma.officeExpense.findMany({
        where: { ...expWhere, projectId },
        include: { category: true, auditLogs: { orderBy: { createdAt: 'desc' }, take: 5 } },
        orderBy: { expenseDate: 'desc' },
      }),
      this.prisma.officeExpenseProjectAllocation.findMany({
        where: { projectId, expense: expWhere },
        include: {
          expense: {
            include: { category: true, auditLogs: { orderBy: { createdAt: 'desc' }, take: 5 } },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    let directPaise = 0;
    let allocatedCommonPaise = 0;
    let actualPaidPaise = 0;
    let approvedUnpaidPaise = 0;
    let pendingApprovalPaise = 0;

    const trendMap = new Map<string, { month: string; direct: number; common: number; total: number }>();
    const categoryMap = new Map<string, { category: string; direct: number; common: number; total: number }>();

    const isEligible = (status: OfficeExpenseStatus) =>
      status !== OfficeExpenseStatus.CANCELLED && status !== OfficeExpenseStatus.REJECTED;

    for (const exp of directRows) {
      if (!isEligible(exp.status)) continue;
      const paise = Math.round(this.toMoney(exp.paidAmount ?? exp.amount) * 100);
      directPaise += paise;
      if (exp.status === OfficeExpenseStatus.PAID) actualPaidPaise += paise;
      else if (exp.status === OfficeExpenseStatus.APPROVED) approvedUnpaidPaise += paise;
      else pendingApprovalPaise += paise;

      const d = new Date(exp.expenseDate);
      const mKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const mEntry = trendMap.get(mKey) || { month: mKey, direct: 0, common: 0, total: 0 };
      mEntry.direct = Math.round((mEntry.direct + paise / 100) * 100) / 100;
      mEntry.total = Math.round((mEntry.total + paise / 100) * 100) / 100;
      trendMap.set(mKey, mEntry);

      const catName = exp.category?.name || 'Uncategorized';
      const cEntry = categoryMap.get(catName) || { category: catName, direct: 0, common: 0, total: 0 };
      cEntry.direct = Math.round((cEntry.direct + paise / 100) * 100) / 100;
      cEntry.total = Math.round((cEntry.total + paise / 100) * 100) / 100;
      categoryMap.set(catName, cEntry);
    }

    for (const alloc of allocRows) {
      const exp = alloc.expense;
      if (!isEligible(exp.status)) continue;
      const paise = Math.round(this.toMoney(alloc.allocatedAmount) * 100);
      allocatedCommonPaise += paise;
      if (exp.status === OfficeExpenseStatus.PAID) actualPaidPaise += paise;
      else if (exp.status === OfficeExpenseStatus.APPROVED) approvedUnpaidPaise += paise;
      else pendingApprovalPaise += paise;

      const d = new Date(exp.expenseDate);
      const mKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const mEntry = trendMap.get(mKey) || { month: mKey, direct: 0, common: 0, total: 0 };
      mEntry.common = Math.round((mEntry.common + paise / 100) * 100) / 100;
      mEntry.total = Math.round((mEntry.total + paise / 100) * 100) / 100;
      trendMap.set(mKey, mEntry);

      const catName = exp.category?.name || 'Uncategorized';
      const cEntry = categoryMap.get(catName) || { category: catName, direct: 0, common: 0, total: 0 };
      cEntry.common = Math.round((cEntry.common + paise / 100) * 100) / 100;
      cEntry.total = Math.round((cEntry.total + paise / 100) * 100) / 100;
      categoryMap.set(catName, cEntry);
    }

    const estimatedBudget = this.toMoney(project.estimatedBudget);
    const totalPaise = directPaise + allocatedCommonPaise;
    const totalProjectExpenses = totalPaise / 100;
    const remainingBudget = Math.round((estimatedBudget - totalProjectExpenses) * 100) / 100;
    const budgetUtilizationPercent =
      estimatedBudget > 0 ? Math.round((totalProjectExpenses / estimatedBudget) * 10000) / 100 : 0;

    return {
      project: {
        id: project.id,
        name: project.name,
        code: project.code,
        status: project.status,
      },
      summary: {
        estimatedBudget,
        directProjectExpenses: directPaise / 100,
        allocatedCommonExpenses: allocatedCommonPaise / 100,
        totalProjectExpenses,
        remainingBudget,
        budgetUtilizationPercent,
        actualPaidCost: actualPaidPaise / 100,
        approvedUnpaidCost: approvedUnpaidPaise / 100,
        pendingApprovalAmount: pendingApprovalPaise / 100,
        totalAllocatedCost: totalProjectExpenses,
      },
      monthlyExpenseTrend: Array.from(trendMap.values()).sort((a, b) => a.month.localeCompare(b.month)),
      categoryBreakdown: Array.from(categoryMap.values()).sort((a, b) => b.total - a.total),
      directExpenses: directRows.map((e) => ({
        ...e,
        amount: this.toMoney(e.amount),
        paidAmount: e.paidAmount != null ? this.toMoney(e.paidAmount) : null,
      })),
      commonAllocations: allocRows.map((a) => ({
        id: a.id,
        expenseId: a.expenseId,
        projectId: a.projectId,
        allocationPercent: a.allocationPercent != null ? Number(a.allocationPercent) : null,
        allocatedAmount: this.toMoney(a.allocatedAmount),
        expense: {
          ...a.expense,
          amount: this.toMoney(a.expense.amount),
          paidAmount: a.expense.paidAmount != null ? this.toMoney(a.expense.paidAmount) : null,
        },
      })),
    };
  }

  // ==========================================
  // Projects CRUD
  // ==========================================

  async listProjects(tenantId: number, query: QueryProjectsDto, user: any) {
    const page = query.page || 1;
    const limit = query.limit || 20;
    const where: any = { customerId: tenantId, deletedAt: null };
    if (!query.includeArchived) where.isArchived = false;
    if (query.status) where.status = query.status;
    if (query.approvalStatus) where.approvalStatus = query.approvalStatus;
    if (query.createdByEmployeeId) where.createdByEmployeeId = query.createdByEmployeeId;
    if (query.priority) where.priority = query.priority;
    if (query.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { name: { contains: s, mode: 'insensitive' } },
        { code: { contains: s, mode: 'insensitive' } },
        { clientName: { contains: s, mode: 'insensitive' } },
      ];
    }

    if (!this.isManagerOrAdmin(user)) {
      const empId = await this.resolveEmployeeId(tenantId, user);
      if (!empId) return { items: [], pagination: { page, limit, total: 0, totalPages: 1 } };
      where.OR = [
        { createdByEmployeeId: empId },
        { projectManagerId: empId },
        { assignments: { some: { employeeId: empId, isActive: true } } },
        {
          projectTeams: {
            some: {
              isActive: true,
              team: {
                isActive: true,
                OR: [
                  { leaderId: empId },
                  { members: { some: { employeeId: empId } } },
                ],
              },
            },
          },
        },
        { tasks: { some: { assignedEmployeeId: empId, deletedAt: null } } },
      ];
    }

    const [total, rows] = await Promise.all([
      this.prisma.hrmProject.count({ where }),
      this.prisma.hrmProject.findMany({
        where,
        include: {
          projectManager: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
          createdByEmployee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              designation: { select: { id: true, name: true } },
            },
          },
          team: { select: { id: true, name: true } },
          projectTeams: {
            where: { isActive: true },
            include: {
              team: {
                select: {
                  id: true,
                  name: true,
                  leaderId: true,
                  _count: { select: { members: true } },
                },
              },
            },
          },
          technologies: { include: { technology: true } },
          _count: {
            select: {
              assignments: { where: { isActive: true } },
              projectTeams: { where: { isActive: true } },
              tasks: { where: { deletedAt: null } },
              milestones: true,
              resourceRequirements: true,
            },
          },
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const items = await Promise.all(
      rows.map(async (p) => {
        const expSummary = await this.computeProjectExpenseSummary(tenantId, p.id);
        return {
          ...p,
          estimatedBudget: this.toMoney(p.estimatedBudget),
          actualCost: this.toMoney(p.actualCost) || expSummary.totalExpenses,
          expenseSummary: expSummary,
          deadlineMeta: this.computeDeadlineMeta(p),
        };
      }),
    );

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

  async getProjectById(tenantId: number, projectId: number, user: any) {
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
      include: {
        projectManager: {
          select: { id: true, firstName: true, lastName: true, email: true, employeeCode: true, userId: true },
        },
        createdByEmployee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            employeeCode: true,
            userId: true,
            designation: { select: { id: true, name: true } },
          },
        },
        team: { select: { id: true, name: true } },
        projectTeams: {
          where: { isActive: true },
          include: {
            team: {
              include: {
                leader: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    employeeCode: true,
                    user: { select: { avatar: true } },
                    designation: { select: { id: true, name: true } },
                  },
                },
                members: {
                  include: {
                    employee: {
                      select: {
                        id: true,
                        firstName: true,
                        lastName: true,
                        email: true,
                        employeeCode: true,
                        status: true,
                        department: { select: { id: true, name: true, code: true } },
                        designation: { select: { id: true, name: true } },
                        user: { select: { avatar: true } },
                      },
                    },
                  },
                },
              },
            },
          },
          orderBy: { assignedAt: 'desc' },
        },
        technologies: { include: { technology: true } },
        resourceRequirements: {
          include: {
            assignments: { where: { isActive: true }, select: { id: true, employeeId: true } },
          },
        },
        assignments: {
          where: { isActive: true },
          include: {
            sourceTeam: { select: { id: true, name: true } },
            employee: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                employeeCode: true,
                status: true,
                department: { select: { id: true, name: true, code: true } },
                designation: { select: { id: true, name: true } },
                user: { select: { avatar: true } },
                skills: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
        milestones: { orderBy: { dueDate: 'asc' } },
        tasks: {
          where: { deletedAt: null },
          include: {
            assignedEmployee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              designation: { select: { id: true, name: true } },
            },
          },
            reviewerEmployee: { select: { id: true, firstName: true, lastName: true } },
            technology: true,
          },
          orderBy: [{ dueDate: 'asc' }, { id: 'desc' }],
        },
        documents: { orderBy: { createdAt: 'desc' } },
        auditLogs: { orderBy: { createdAt: 'desc' }, take: 30 },
        deadlineExtensions: { orderBy: { createdAt: 'desc' } },
        reminderLogs: { orderBy: { createdAt: 'desc' }, take: 20 },
      },
    });
    if (!project) throw new NotFoundException('Project not found.');

    if (!this.isManagerOrAdmin(user)) {
      const empId = await this.resolveEmployeeId(tenantId, user);
      const isTeamMember = (project.projectTeams || []).some(
        (pt) =>
          pt.isActive &&
          pt.team?.isActive &&
          (pt.team.leaderId === empId ||
            (pt.team.members || []).some((m) => m.employeeId === empId)),
      );
      const isAssigned =
        project.createdByEmployeeId === empId ||
        project.projectManagerId === empId ||
        isTeamMember ||
        project.assignments.some((a) => a.employeeId === empId) ||
        project.tasks.some((t) => t.assignedEmployeeId === empId);
      if (!isAssigned) {
        throw new ForbiddenException('You do not have access to this project.');
      }
    }

    const expenseSummary = await this.computeProjectExpenseSummary(tenantId, project.id);
    const linkedExpenses = await this.prisma.officeExpense.findMany({
      where: { customerId: tenantId, projectId: project.id, deletedAt: null },
      include: { category: true },
      orderBy: { expenseDate: 'desc' },
    });

    const requirementsWithShortage = project.resourceRequirements.map((req) => {
      const assignedCount = req.assignments.length;
      const shortage = Math.max(0, req.requiredCount - assignedCount);
      return { ...req, assignedCount, shortage };
    });

    const estimatedBudget = this.toMoney(project.estimatedBudget);
    const totalProjectCost =
      this.toMoney(project.actualCost) > 0
        ? this.toMoney(project.actualCost)
        : expenseSummary.totalExpenses;

    return {
      ...project,
      estimatedBudget,
      actualCost: totalProjectCost,
      remainingBudget: Math.round((estimatedBudget - totalProjectCost) * 100) / 100,
      resourceRequirements: requirementsWithShortage,
      expenseSummary,
      deadlineMeta: this.computeDeadlineMeta(project),
      linkedExpenses: linkedExpenses.map((e) => ({
        ...e,
        amount: this.toMoney(e.amount),
        paidAmount: e.paidAmount != null ? this.toMoney(e.paidAmount) : null,
      })),
    };
  }

  async createDevProject(tenantId: number, body: any, user: any, devEmployee: any) {
    if (!devEmployee || !isDevelopmentDepartmentRecord(devEmployee.department)) {
      throw new ForbiddenException('Only active Development Department employees can create projects.');
    }
    const name = String(body?.name || '').trim();
    if (!name) throw new BadRequestException('Project Name is required.');

    const prefix = name
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase()
      .slice(0, 4) || 'DEV';
    let code = String(body?.code || '').trim().toUpperCase();
    if (!code) {
      code = `${prefix}-${Date.now().toString(36).toUpperCase().slice(-5)}`;
    }
    const dup = await this.prisma.hrmProject.findFirst({
      where: { customerId: tenantId, code, deletedAt: null },
      select: { id: true },
    });
    if (dup) {
      code = `${code}-${Math.floor(100 + Math.random() * 900)}`;
    }

    const techIds: number[] = Array.isArray(body?.technologyIds)
      ? body.technologyIds.map((id: any) => Number(id)).filter((id: number) => Number.isFinite(id) && id > 0)
      : [];

    const project = await this.prisma.$transaction(async (tx) => {
      const created = await tx.hrmProject.create({
        data: {
          customerId: tenantId,
          name,
          code,
          clientName: body?.clientName ? String(body.clientName).trim() : null,
          description: body?.description ? String(body.description).trim() : null,
          projectType: body?.projectType ? String(body.projectType).trim() : 'Software Development',
          priority: body?.priority || HrmProjectPriority.MEDIUM,
          startDate: body?.startDate ? new Date(body.startDate) : null,
          expectedEndDate: body?.expectedEndDate ? new Date(body.expectedEndDate) : null,
          originalExpectedEndDate: body?.expectedEndDate ? new Date(body.expectedEndDate) : null,
          status: HrmProjectStatus.PENDING_APPROVAL,
          approvalStatus: 'PENDING_APPROVAL',
          source: 'DEV_APP',
          repositoryUrl: body?.repositoryUrl ? String(body.repositoryUrl).trim() : null,
          documentationUrl: body?.documentationUrl ? String(body.documentationUrl).trim() : null,
          notes: body?.notes ? String(body.notes).trim() : null,
          createdById: user?.id || null,
          createdByEmployeeId: devEmployee.id,
        },
      });

      if (techIds.length > 0) {
        await tx.hrmProjectTechnology.createMany({
          data: techIds.map((technologyId) => ({ projectId: created.id, technologyId })),
          skipDuplicates: true,
        });
      }

      if (Array.isArray(body?.documents)) {
        for (const d of body.documents) {
          if (!d?.title && !d?.fileUrl) continue;
          await tx.hrmProjectDocument.create({
            data: {
              projectId: created.id,
              title: String(d.title || 'Project Attachment').slice(0, 180),
              documentType: d.documentType || 'OTHER',
              fileUrl: d.fileUrl || null,
              fileName: d.fileName || null,
              uploadedById: user?.id || null,
            },
          });
        }
      }

      await tx.hrmProjectAuditLog.create({
        data: {
          projectId: created.id,
          actorUserId: user?.id || null,
          actorLabel: `${devEmployee.firstName} ${devEmployee.lastName} (${devEmployee.employeeCode})`,
          action: 'PROJECT_CREATED_DEV_APP',
          details: {
            code: created.code,
            name: created.name,
            createdByEmployeeId: devEmployee.id,
            approvalStatus: 'PENDING_APPROVAL',
          },
        },
      });

      return created;
    });

    const admins = await this.prisma.user.findMany({
      where: {
        customerId: tenantId,
        isActive: true,
        deletedAt: null,
        userRoles: { some: { role: { name: { in: ['SUPER_ADMIN', 'ADMIN', 'HRM_MANAGER', 'PROJECT_MANAGER'] } } } },
      },
      select: { id: true },
      take: 15,
    });
    for (const adm of admins) {
      await this.notifyUser(
        adm.id,
        `New Project Submitted: ${project.name}`,
        `${devEmployee.firstName} ${devEmployee.lastName} (${devEmployee.employeeCode}) submitted project ${project.name} (${project.code}) for approval.`,
        `/admin/hrm/projects/all`,
        tenantId,
      );
    }

    return this.getProjectById(tenantId, project.id, user);
  }

  async resubmitDevProject(tenantId: number, projectId: number, body: any, user: any, devEmployee: any) {
    const existing = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Project not found.');
    if (existing.createdByEmployeeId !== devEmployee?.id) {
      throw new ForbiddenException('Only the project creator can resubmit this project.');
    }

    await this.prisma.hrmProject.update({
      where: { id: projectId },
      data: {
        name: body?.name ? String(body.name).trim() : undefined,
        description: body?.description !== undefined ? String(body.description || '').trim() || null : undefined,
        notes: body?.notes !== undefined ? String(body.notes || '').trim() || null : undefined,
        status: HrmProjectStatus.PENDING_APPROVAL,
        approvalStatus: 'PENDING_APPROVAL',
        rejectionReason: null,
      },
    });
    await this.prisma.hrmProjectAuditLog.create({
      data: {
        projectId,
        actorUserId: user?.id || null,
        actorLabel: `${devEmployee.firstName} ${devEmployee.lastName}`,
        action: 'PROJECT_RESUBMITTED',
        details: { createdByEmployeeId: devEmployee.id },
      },
    });
    return this.getProjectById(tenantId, projectId, user);
  }

  async reviewProjectApproval(
    tenantId: number,
    projectId: number,
    dto: { action: 'APPROVE' | 'REJECT' | 'REQUEST_CHANGES'; reason?: string },
    user: any,
  ) {
    this.assertAdminOrManager(user);
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
      include: { createdByEmployee: { select: { id: true, userId: true } } },
    });
    if (!project) throw new NotFoundException('Project not found.');

    const action = String(dto?.action || '').toUpperCase();
    if (!['APPROVE', 'REJECT', 'REQUEST_CHANGES'].includes(action)) {
      throw new BadRequestException('Invalid approval action. Use APPROVE, REJECT, or REQUEST_CHANGES.');
    }
    if ((action === 'REJECT' || action === 'REQUEST_CHANGES') && !dto?.reason?.trim()) {
      throw new BadRequestException('A reason is required when rejecting or requesting changes.');
    }

    const nextApprovalStatus =
      action === 'APPROVE'
        ? 'APPROVED'
        : action === 'REJECT'
          ? 'REJECTED'
          : 'CHANGES_REQUESTED';
    const nextProjectStatus =
      action === 'APPROVE'
        ? HrmProjectStatus.ACTIVE
        : action === 'REJECT'
          ? HrmProjectStatus.REJECTED
          : HrmProjectStatus.CHANGES_REQUESTED;

    await this.prisma.$transaction(async (tx) => {
      await tx.hrmProject.update({
        where: { id: projectId },
        data: {
          approvalStatus: nextApprovalStatus,
          status: nextProjectStatus,
          approvedById: user?.id || null,
          approvedAt: new Date(),
          rejectionReason: action === 'APPROVE' ? null : dto.reason?.trim() || null,
        },
      });
      await tx.hrmProjectAuditLog.create({
        data: {
          projectId,
          actorUserId: user?.id || null,
          actorLabel: this.actorLabel(user),
          action: `PROJECT_APPROVAL_${action}`,
          details: {
            approvalStatus: nextApprovalStatus,
            reason: dto.reason?.trim() || null,
          },
        },
      });
    });

    const creatorUserId = project.createdByEmployee?.userId || project.createdById;
    if (creatorUserId) {
      const title =
        action === 'APPROVE'
          ? `Project Approved: ${project.name}`
          : action === 'REJECT'
            ? `Project Rejected: ${project.name}`
            : `Changes Requested: ${project.name}`;
      const bodyMsg =
        action === 'APPROVE'
          ? `Your project "${project.name}" (${project.code}) has been approved and is now active.`
          : `${dto.reason?.trim()}`;
      await this.notifyUser(creatorUserId, title, bodyMsg, '/admin/hrm/projects/all', tenantId);
    }

    return this.getProjectById(tenantId, projectId, user);
  }

  private async assertCanManageDevProjectTeam(
    tenantId: number,
    projectId: number,
    user: any,
    devEmployee: any,
  ) {
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
    });
    if (!project) throw new NotFoundException('Project not found.');

    if (!this.isManagerOrAdmin(user)) {
      const isCreator = project.createdByEmployeeId === devEmployee?.id;
      const isPm = project.projectManagerId === devEmployee?.id;
      const leadAssign = await this.prisma.hrmProjectAssignment.findFirst({
        where: {
          customerId: tenantId,
          projectId,
          employeeId: devEmployee?.id || -1,
          isActive: true,
          roleName: { contains: 'Lead', mode: 'insensitive' },
        },
        select: { id: true },
      });
      if (!isCreator && !isPm && !leadAssign) {
        throw new ForbiddenException(
          'Only the project creator, Project Manager, Technical Lead, or Admin can manage team membership.',
        );
      }
      if (project.approvalStatus !== 'APPROVED') {
        throw new BadRequestException(
          'Project must be approved by an Admin before adding active team members.',
        );
      }
    }
    return project;
  }

  async listProjectAssignmentsForEmployee(tenantId: number, projectId: number, user: any) {
    await this.getProjectById(tenantId, projectId, user);
    return this.prisma.hrmProjectAssignment.findMany({
      where: { customerId: tenantId, projectId, isActive: true },
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            email: true,
            status: true,
            department: { select: { id: true, name: true, code: true } },
            designation: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async devAddProjectMember(tenantId: number, projectId: number, dto: any, user: any, devEmployee: any) {
    const project = await this.assertCanManageDevProjectTeam(tenantId, projectId, user, devEmployee);
    const targetEmployeeId = Number(dto?.employeeId);
    if (!targetEmployeeId) throw new BadRequestException('employeeId is required.');

    const target = await this.prisma.employee.findFirst({
      where: { id: targetEmployeeId, customerId: tenantId },
      include: { department: { select: { id: true, name: true, code: true } } },
    });
    if (!target || String(target.status || '').toUpperCase() !== 'ACTIVE') {
      throw new BadRequestException('Only active employees can be added to a project.');
    }
    if (!isDevelopmentDepartmentRecord(target.department)) {
      throw new BadRequestException('Only Development Department employees can be added.');
    }

    const dup = await this.prisma.hrmProjectAssignment.findFirst({
      where: { customerId: tenantId, projectId, employeeId: targetEmployeeId, isActive: true },
    });
    if (dup) throw new ConflictException('Employee is already an active member of this project.');

    const allocationPercent = Math.min(100, Math.max(5, Number(dto?.allocationPercent) || 50));
    const startDate = dto?.startDate ? new Date(dto.startDate) : new Date();
    const roleName = String(dto?.roleName || 'Developer').trim();

    const activeAssignments = await this.prisma.hrmProjectAssignment.findMany({
      where: { customerId: tenantId, employeeId: targetEmployeeId, isActive: true },
    });
    const currentAlloc = activeAssignments.reduce((sum, a) => sum + a.allocationPercent, 0);
    if (currentAlloc + allocationPercent > 100 && !dto?.allowOverAllocation) {
      throw new BadRequestException(
        `Employee allocation would reach ${currentAlloc + allocationPercent}% (current: ${currentAlloc}% + ${allocationPercent}%).`,
      );
    }

    const assignment = await this.prisma.$transaction(async (tx) => {
      const created = await tx.hrmProjectAssignment.create({
        data: {
          customerId: tenantId,
          projectId,
          employeeId: targetEmployeeId,
          roleName,
          allocationPercent,
          startDate,
          isActive: true,
          assignedById: user?.id || null,
          notes: dto?.notes ? String(dto.notes).trim() : null,
        },
        include: {
          employee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              designation: { select: { id: true, name: true } },
            },
          },
        },
      });
      await tx.hrmProjectAuditLog.create({
        data: {
          projectId,
          actorUserId: user?.id || null,
          actorLabel: `${devEmployee.firstName} ${devEmployee.lastName}`,
          action: 'EMPLOYEE_ASSIGNED',
          details: { employeeId: targetEmployeeId, roleName, allocationPercent, source: 'DEV_APP' },
        },
      });
      return created;
    });

    await this.devChatService
      ?.syncEmployeeProjectAssignment(tenantId, projectId, targetEmployeeId, true, devEmployee?.id)
      .catch(() => undefined);

    await this.notifyUser(
      target.userId,
      `Added to Project: ${project.name}`,
      `You were added to ${project.name} (${project.code}) as ${roleName} (${allocationPercent}%).`,
      '/admin/hrm/projects/all',
      tenantId,
    );

    return assignment;
  }

  async devUpdateProjectMember(
    tenantId: number,
    projectId: number,
    assignmentId: number,
    dto: any,
    user: any,
    devEmployee: any,
  ) {
    await this.assertCanManageDevProjectTeam(tenantId, projectId, user, devEmployee);
    const existing = await this.prisma.hrmProjectAssignment.findFirst({
      where: { id: assignmentId, projectId, customerId: tenantId, isActive: true },
    });
    if (!existing) throw new NotFoundException('Active project assignment not found.');

    const updated = await this.prisma.hrmProjectAssignment.update({
      where: { id: assignmentId },
      data: {
        roleName: dto?.roleName !== undefined ? String(dto.roleName).trim() : undefined,
        allocationPercent: dto?.allocationPercent !== undefined ? Number(dto.allocationPercent) : undefined,
        notes: dto?.notes !== undefined ? String(dto.notes || '').trim() || null : undefined,
      },
    });
    return updated;
  }

  async devRemoveProjectMember(
    tenantId: number,
    projectId: number,
    assignmentId: number,
    user: any,
    devEmployee: any,
  ) {
    await this.assertCanManageDevProjectTeam(tenantId, projectId, user, devEmployee);
    const existing = await this.prisma.hrmProjectAssignment.findFirst({
      where: { id: assignmentId, projectId, customerId: tenantId, isActive: true },
    });
    if (!existing) throw new NotFoundException('Active project assignment not found.');

    await this.prisma.$transaction(async (tx) => {
      await tx.hrmProjectAssignment.update({
        where: { id: assignmentId },
        data: { isActive: false, endDate: existing.endDate || new Date() },
      });
      await tx.hrmProjectAuditLog.create({
        data: {
          projectId,
          actorUserId: user?.id || null,
          actorLabel: `${devEmployee.firstName} ${devEmployee.lastName}`,
          action: 'EMPLOYEE_REMOVED',
          details: { assignmentId, employeeId: existing.employeeId, source: 'DEV_APP' },
        },
      });
    });

    await this.devChatService
      ?.syncEmployeeProjectAssignment(tenantId, projectId, existing.employeeId, false, devEmployee?.id)
      .catch(() => undefined);

    return { removed: true };
  }

  async createProject(tenantId: number, dto: CreateProjectDto, user: any) {
    this.assertAdminOrManager(user);
    const code = dto.code.trim().toUpperCase();
    const dup = await this.prisma.hrmProject.findFirst({
      where: { customerId: tenantId, code, deletedAt: null },
    });
    if (dup) throw new ConflictException(`Project code "${code}" already exists.`);

    const project = await this.prisma.$transaction(async (tx) => {
      const created = await tx.hrmProject.create({
        data: {
          customerId: tenantId,
          branchId: dto.branchId || null,
          name: dto.name.trim(),
          code,
          clientName: dto.clientName?.trim() || null,
          clientCustomerId: dto.clientCustomerId || null,
          description: dto.description?.trim() || null,
          projectType: dto.projectType?.trim() || null,
          priority: dto.priority || 'MEDIUM',
          startDate: dto.startDate ? new Date(dto.startDate) : null,
          expectedEndDate: dto.expectedEndDate ? new Date(dto.expectedEndDate) : null,
          actualEndDate: dto.actualEndDate ? new Date(dto.actualEndDate) : null,
          projectManagerId: dto.projectManagerId || null,
          teamId: dto.teamId || null,
          status: dto.status || HrmProjectStatus.PLANNING,
          estimatedBudget: dto.estimatedBudget ?? 0,
          actualCost: dto.actualCost ?? 0,
          repositoryUrl: dto.repositoryUrl?.trim() || null,
          documentationUrl: dto.documentationUrl?.trim() || null,
          notes: dto.notes?.trim() || null,
          createdById: user?.id || null,
        },
      });

      if (Array.isArray(dto.technologyIds) && dto.technologyIds.length > 0) {
        await tx.hrmProjectTechnology.createMany({
          data: dto.technologyIds.map((technologyId) => ({
            projectId: created.id,
            technologyId,
          })),
          skipDuplicates: true,
        });
      }

      await tx.hrmProjectAuditLog.create({
        data: {
          projectId: created.id,
          actorUserId: user?.id || null,
          actorLabel: this.actorLabel(user),
          action: 'PROJECT_CREATED',
          details: { name: created.name, code: created.code },
        },
      });
      return created;
    });

    return this.getProjectById(tenantId, project.id, user);
  }

  async updateProject(tenantId: number, projectId: number, dto: UpdateProjectDto, user: any) {
    this.assertAdminOrManager(user);
    const existing = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Project not found.');

    if (dto.code && dto.code.trim().toUpperCase() !== existing.code) {
      const code = dto.code.trim().toUpperCase();
      const dup = await this.prisma.hrmProject.findFirst({
        where: { customerId: tenantId, code, id: { not: projectId }, deletedAt: null },
      });
      if (dup) throw new ConflictException(`Project code "${code}" already exists.`);
    }

    const updated = await this.prisma.hrmProject.update({
      where: { id: projectId },
      data: {
        name: dto.name !== undefined ? dto.name.trim() : undefined,
        code: dto.code !== undefined ? dto.code.trim().toUpperCase() : undefined,
        clientName: dto.clientName !== undefined ? dto.clientName?.trim() || null : undefined,
        clientCustomerId: dto.clientCustomerId !== undefined ? dto.clientCustomerId : undefined,
        description: dto.description !== undefined ? dto.description?.trim() || null : undefined,
        projectType: dto.projectType !== undefined ? dto.projectType?.trim() || null : undefined,
        priority: dto.priority ?? undefined,
        startDate: dto.startDate !== undefined ? (dto.startDate ? new Date(dto.startDate) : null) : undefined,
        expectedEndDate:
          dto.expectedEndDate !== undefined ? (dto.expectedEndDate ? new Date(dto.expectedEndDate) : null) : undefined,
        actualEndDate:
          dto.actualEndDate !== undefined ? (dto.actualEndDate ? new Date(dto.actualEndDate) : null) : undefined,
        projectManagerId: dto.projectManagerId !== undefined ? dto.projectManagerId : undefined,
        teamId: dto.teamId !== undefined ? dto.teamId : undefined,
        status: dto.status ?? undefined,
        estimatedBudget: dto.estimatedBudget ?? undefined,
        actualCost: dto.actualCost ?? undefined,
        repositoryUrl: dto.repositoryUrl !== undefined ? dto.repositoryUrl?.trim() || null : undefined,
        documentationUrl: dto.documentationUrl !== undefined ? dto.documentationUrl?.trim() || null : undefined,
        notes: dto.notes !== undefined ? dto.notes?.trim() || null : undefined,
        isArchived: dto.isArchived ?? undefined,
      },
    });

    await this.prisma.hrmProjectAuditLog.create({
      data: {
        projectId,
        actorUserId: user?.id || null,
        actorLabel: this.actorLabel(user),
        action: 'PROJECT_UPDATED',
        details: { status: updated.status, isArchived: updated.isArchived },
      },
    });

    // Notify assigned team on key status/timeline changes
    const statusChanged = dto.status && dto.status !== existing.status;
    if (
      statusChanged &&
      [HrmProjectStatus.ON_HOLD, HrmProjectStatus.COMPLETED, HrmProjectStatus.DELAYED].includes(dto.status as any)
    ) {
      const assignments = await this.prisma.hrmProjectAssignment.findMany({
        where: { projectId, isActive: true },
        include: { employee: { select: { userId: true } } },
      });
      await Promise.all(
        assignments.map((a) =>
          this.notifyUser(
            a.employee?.userId,
            `Project ${dto.status?.replace('_', ' ')}: ${updated.name}`,
            `Project ${updated.name} (${updated.code}) status changed to ${dto.status}.`,
          ),
        ),
      );
      if (dto.status === HrmProjectStatus.DELAYED) {
        await this.notifyAdmins(
          tenantId,
          `Project Delayed: ${updated.name}`,
          `Project ${updated.name} (${updated.code}) is marked as DELAYED.`,
        );
      }
    }

    return this.getProjectById(tenantId, projectId, user);
  }

  // ==========================================
  // Project Technology Stack
  // ==========================================

  async addProjectTechnology(tenantId: number, projectId: number, dto: AddProjectTechnologyDto, user: any) {
    this.assertAdminOrManager(user);
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
    });
    if (!project) throw new NotFoundException('Project not found.');
    const tech = await this.prisma.hrmTechnology.findFirst({
      where: { id: dto.technologyId, customerId: tenantId },
    });
    if (!tech) throw new NotFoundException('Technology not found.');

    return this.prisma.hrmProjectTechnology.upsert({
      where: { projectId_technologyId: { projectId, technologyId: dto.technologyId } },
      create: {
        projectId,
        technologyId: dto.technologyId,
        requiredProficiency: dto.requiredProficiency || HrmProficiencyLevel.INTERMEDIATE,
        notes: dto.notes?.trim() || null,
      },
      update: {
        requiredProficiency: dto.requiredProficiency || undefined,
        notes: dto.notes !== undefined ? dto.notes?.trim() || null : undefined,
      },
      include: { technology: true },
    });
  }

  async removeProjectTechnology(tenantId: number, projectId: number, technologyId: number, user: any) {
    this.assertAdminOrManager(user);
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
    });
    if (!project) throw new NotFoundException('Project not found.');
    await this.prisma.hrmProjectTechnology.deleteMany({
      where: { projectId, technologyId },
    });

    return { removed: true };
  }

  // ==========================================
  // Resource Planning & Employee Assignment
  // ==========================================

  async addResourceRequirement(tenantId: number, projectId: number, dto: CreateResourceRequirementDto, user: any) {
    this.assertAdminOrManager(user);
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
    });
    if (!project) throw new NotFoundException('Project not found.');

    return this.prisma.hrmProjectResourceRequirement.create({
      data: {
        projectId,
        roleName: dto.roleName.trim(),
        requiredSkills: dto.requiredSkills || [],
        technologyNames: dto.technologyNames || [],
        requiredCount: dto.requiredCount,
        experienceLevel: dto.experienceLevel?.trim() || null,
        allocationPercent: dto.allocationPercent ?? 100,
        expectedDuration: dto.expectedDuration?.trim() || null,
        priority: dto.priority || 'MEDIUM',
        notes: dto.notes?.trim() || null,
      },
    });
  }

  async deleteResourceRequirement(tenantId: number, requirementId: number, user: any) {
    this.assertAdminOrManager(user);
    const req = await this.prisma.hrmProjectResourceRequirement.findFirst({
      where: { id: requirementId, project: { customerId: tenantId } },
    });
    if (!req) throw new NotFoundException('Resource requirement not found.');
    await this.prisma.hrmProjectResourceRequirement.delete({ where: { id: requirementId } });
    return { deleted: true };
  }

  async getAvailableEmployees(tenantId: number, query: QueryAvailableEmployeesDto, user: any) {
    this.assertAdminOrManager(user);

    const departments = await this.prisma.department.findMany({
      where: { customerId: tenantId },
      select: { id: true, name: true, code: true },
    });
    const devDepartmentIds = departments
      .filter((dept) => isDevelopmentDepartmentRecord(dept))
      .map((dept) => dept.id);

    if (devDepartmentIds.length === 0) {
      return [];
    }

    const where: any = {
      customerId: tenantId,
      status: 'ACTIVE',
      departmentId: { in: devDepartmentIds },
    };
    if (query.designationId) where.designationId = query.designationId;
    if (query.teamId) {
      where.teamMembers = { some: { teamId: query.teamId } };
    }
    if (query.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { firstName: { contains: s, mode: 'insensitive' } },
        { lastName: { contains: s, mode: 'insensitive' } },
        { email: { contains: s, mode: 'insensitive' } },
        { employeeCode: { contains: s, mode: 'insensitive' } },
        { designation: { name: { contains: s, mode: 'insensitive' } } },
        { skills: { some: { skillName: { contains: s, mode: 'insensitive' } } } },
      ];
    }

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const employees = await this.prisma.employee.findMany({
      where,
      include: {
        designation: { select: { id: true, name: true } },
        department: { select: { id: true, name: true, code: true } },
        user: { select: { avatar: true } },
        teamMembers: { include: { team: { select: { id: true, name: true } } } },
        skills: true,
        projectAssignments: {
          where: {
            isActive: true,
            OR: [{ endDate: null }, { endDate: { gte: startOfToday } }],
          },
          include: {
            project: { select: { id: true, name: true, code: true, status: true } },
          },
        },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });

    let mapped = employees.map((emp) => {
      const totalAllocationPercent = emp.projectAssignments.reduce(
        (sum, a) => sum + (a.allocationPercent || 0),
        0,
      );
      return {
        id: emp.id,
        employeeCode: emp.employeeCode,
        name: `${emp.firstName} ${emp.lastName}`.trim(),
        email: emp.email,
        profileImage: emp.user?.avatar || null,
        designation: emp.designation,
        department: emp.department,
        teams: emp.teamMembers.map((tm) => tm.team),
        skills: emp.skills,
        activeAssignments: emp.projectAssignments.map((a) => ({
          id: a.id,
          projectId: a.projectId,
          projectName: a.project?.name,
          projectCode: a.project?.code,
          roleName: a.roleName,
          allocationPercent: a.allocationPercent,
          startDate: a.startDate,
          endDate: a.endDate,
        })),
        totalAllocationPercent,
        availablePercent: Math.max(0, 100 - totalAllocationPercent),
        isOverAllocated: totalAllocationPercent > 100,
      };
    });

    if (query.skill?.trim()) {
      const sk = query.skill.trim().toLowerCase();
      mapped = mapped.filter((e) =>
        e.skills.some((s) => s.skillName.toLowerCase().includes(sk)),
      );
    }
    if (query.technology?.trim()) {
      const tech = query.technology.trim().toLowerCase();
      mapped = mapped.filter((e) =>
        e.skills.some((s) => s.skillName.toLowerCase().includes(tech)),
      );
    }

    return mapped;
  }

  async getAvailableTeams(tenantId: number, query: QueryAvailableTeamsDto, user: any) {
    this.assertAdminOrManager(user);
    const page = Math.max(Number(query?.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query?.limit) || 50, 1), 100);
    const where: any = {
      customerId: tenantId,
      isActive: true,
    };
    if (query?.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { name: { contains: s, mode: 'insensitive' } },
        { description: { contains: s, mode: 'insensitive' } },
        { leader: { firstName: { contains: s, mode: 'insensitive' } } },
        { leader: { lastName: { contains: s, mode: 'insensitive' } } },
      ];
    }

    const [total, teams] = await Promise.all([
      this.prisma.team.count({ where }),
      this.prisma.team.findMany({
        where,
        include: {
          leader: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              status: true,
              department: { select: { id: true, name: true, code: true } },
              designation: { select: { id: true, name: true } },
              user: { select: { avatar: true } },
            },
          },
          members: {
            include: {
              employee: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true,
                  employeeCode: true,
                  status: true,
                  department: { select: { id: true, name: true, code: true } },
                  designation: { select: { id: true, name: true } },
                  user: { select: { avatar: true } },
                },
              },
            },
          },
          hrmProjectTeams: {
            where: { isActive: true },
            select: {
              projectId: true,
              project: { select: { id: true, name: true, code: true } },
            },
          },
        },
        orderBy: [{ name: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const items = teams.map((team) => {
      const members = (team.members || []).map((m) => {
        const emp = m.employee;
        const isEligibleDev =
          Boolean(emp) &&
          String(emp.status || '').toUpperCase() === 'ACTIVE' &&
          isDevelopmentDepartmentRecord(emp.department);
        return {
          id: m.id,
          employeeId: m.employeeId,
          role: m.role,
          joinedAt: m.joinedAt,
          isEligibleDev,
          employee: emp
            ? {
                id: emp.id,
                employeeCode: emp.employeeCode,
                name: `${emp.firstName} ${emp.lastName}`.trim(),
                email: emp.email,
                status: emp.status,
                profileImage: emp.user?.avatar || null,
                department: emp.department,
                designation: emp.designation,
              }
            : null,
        };
      });

      const eligibleDevMemberCount = members.filter((m) => m.isEligibleDev).length;
      return {
        id: team.id,
        name: team.name,
        description: team.description,
        isActive: team.isActive,
        leaderId: team.leaderId,
        leader: team.leader
          ? {
              id: team.leader.id,
              employeeCode: team.leader.employeeCode,
              name: `${team.leader.firstName} ${team.leader.lastName}`.trim(),
              profileImage: team.leader.user?.avatar || null,
              designation: team.leader.designation,
              department: team.leader.department,
            }
          : null,
        memberCount: members.length,
        eligibleDevMemberCount,
        members,
        assignedProjects: (team.hrmProjectTeams || []).map((pt) => pt.project),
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

  async assignEmployee(tenantId: number, projectId: number, dto: AssignEmployeeDto, user: any) {
    this.assertAdminOrManager(user);
    const [project, employee] = await Promise.all([
      this.prisma.hrmProject.findFirst({ where: { id: projectId, customerId: tenantId, deletedAt: null } }),
      this.prisma.employee.findFirst({
        where: { id: dto.employeeId, customerId: tenantId },
        include: { department: { select: { id: true, name: true, code: true } } },
      }),
    ]);
    if (!project) throw new NotFoundException('Project not found.');
    if (!employee) throw new NotFoundException('Employee not found.');
    if (String(employee.status || '').toUpperCase() !== 'ACTIVE') {
      throw new BadRequestException('Inactive employees cannot be assigned to a project.');
    }
    if (!isDevelopmentDepartmentRecord(employee.department)) {
      throw new BadRequestException(
        'Only active Development Department employees can be assigned to projects.',
      );
    }

    const parsedStart = new Date(dto.startDate);
    const parsedEnd = dto.endDate ? new Date(dto.endDate) : null;
    if (parsedEnd && parsedEnd < parsedStart) {
      throw new BadRequestException('Assignment end date cannot be earlier than start date.');
    }

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const result = await this.prisma.$transaction(async (tx) => {
      const duplicate = await tx.hrmProjectAssignment.findFirst({
        where: {
          customerId: tenantId,
          projectId,
          employeeId: dto.employeeId,
          isActive: true,
        },
      });
      if (duplicate) {
        throw new ConflictException(
          'Employee already has an active assignment on this project. Update the existing assignment instead.',
        );
      }

      const activeAssignments = await tx.hrmProjectAssignment.findMany({
        where: {
          customerId: tenantId,
          employeeId: dto.employeeId,
          isActive: true,
          OR: [{ endDate: null }, { endDate: { gte: startOfToday } }],
        },
      });
      const currentAllocation = activeAssignments.reduce((acc, a) => acc + a.allocationPercent, 0);
      const projectedAllocation = currentAllocation + dto.allocationPercent;

      if (projectedAllocation > 100 && !dto.allowOverAllocation) {
        throw new BadRequestException(
          `Employee allocation would reach ${projectedAllocation}% (current: ${currentAllocation}% + ${dto.allocationPercent}%). Pass allowOverAllocation=true to override with warning.`,
        );
      }

      const assignment = await tx.hrmProjectAssignment.create({
        data: {
          customerId: tenantId,
          projectId,
          employeeId: dto.employeeId,
          requirementId: dto.requirementId || null,
          roleName: dto.roleName.trim(),
          allocationPercent: dto.allocationPercent,
          startDate: new Date(dto.startDate),
          endDate: dto.endDate ? new Date(dto.endDate) : null,
          isActive: true,
          assignedById: user?.id || null,
          notes: dto.notes?.trim() || null,
        },
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, userId: true } },
        },
      });

      await tx.hrmProjectAuditLog.create({
        data: {
          projectId,
          actorUserId: user?.id || null,
          actorLabel: this.actorLabel(user),
          action: 'EMPLOYEE_ASSIGNED',
          details: {
            employeeId: dto.employeeId,
            roleName: dto.roleName,
            allocationPercent: dto.allocationPercent,
            projectedAllocation,
          },
        },
      });

      return {
        assignment,
        totalAllocationPercent: projectedAllocation,
        overAllocationWarning:
          projectedAllocation > 100
            ? `Warning: Total allocation for ${employee.firstName} ${employee.lastName} is ${projectedAllocation}% (exceeds 100%).`
            : null,
      };
    });

    await this.devChatService
      ?.syncEmployeeProjectAssignment(tenantId, projectId, dto.employeeId, true, user?.employeeId)
      .catch(() => undefined);

    await this.notifyUser(
      employee.userId,
      `Assigned to Project: ${project.name}`,
      `You have been assigned to ${project.name} (${project.code}) as ${dto.roleName} (${dto.allocationPercent}%).`,
    );

    return result;
  }

  async bulkAssignEmployees(
    tenantId: number,
    projectId: number,
    dto: BulkAssignEmployeesDto,
    user: any,
  ) {
    this.assertAdminOrManager(user);
    const uniqueIds = Array.from(new Set(dto.employeeIds.map(Number).filter((id) => id > 0)));
    if (uniqueIds.length === 0) {
      throw new BadRequestException('At least one valid employeeId is required.');
    }

    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
    });
    if (!project) throw new NotFoundException('Project not found.');

    const employees = await this.prisma.employee.findMany({
      where: { id: { in: uniqueIds }, customerId: tenantId },
      include: {
        department: { select: { id: true, name: true, code: true } },
        designation: { select: { id: true, name: true } },
      },
    });
    if (employees.length !== uniqueIds.length) {
      throw new NotFoundException('One or more selected employees were not found.');
    }

    for (const emp of employees) {
      if (String(emp.status || '').toUpperCase() !== 'ACTIVE') {
        throw new BadRequestException(
          `Employee ${emp.firstName} ${emp.lastName} is inactive and cannot be assigned.`,
        );
      }
      if (!isDevelopmentDepartmentRecord(emp.department)) {
        throw new BadRequestException(
          `Employee ${emp.firstName} ${emp.lastName} is not in the Development Department.`,
        );
      }
    }

    const startDate = dto.startDate ? new Date(dto.startDate) : new Date();
    const endDate = dto.endDate ? new Date(dto.endDate) : null;
    if (endDate && endDate < startDate) {
      throw new BadRequestException('Assignment end date cannot be earlier than start date.');
    }

    const allocationPercent = dto.allocationPercent ?? 50;
    const assigned: any[] = [];
    const skipped: { employeeId: number; name: string; reason: string }[] = [];

    await this.prisma.$transaction(async (tx) => {
      const existingActive = await tx.hrmProjectAssignment.findMany({
        where: {
          customerId: tenantId,
          projectId,
          employeeId: { in: uniqueIds },
          isActive: true,
        },
        select: { employeeId: true },
      });
      const existingSet = new Set(existingActive.map((a) => a.employeeId));

      for (const emp of employees) {
        if (existingSet.has(emp.id)) {
          skipped.push({
            employeeId: emp.id,
            name: `${emp.firstName} ${emp.lastName}`.trim(),
            reason: 'Already assigned to this project',
          });
          continue;
        }

        const roleName =
          dto.roleName?.trim() || emp.designation?.name || 'Developer';

        const created = await tx.hrmProjectAssignment.create({
          data: {
            customerId: tenantId,
            projectId,
            employeeId: emp.id,
            roleName,
            allocationPercent,
            startDate,
            endDate,
            isActive: true,
            assignedById: user?.id || null,
            notes: dto.notes?.trim() || null,
          },
        });
        assigned.push(created);

        await tx.hrmProjectAuditLog.create({
          data: {
            projectId,
            actorUserId: user?.id || null,
            actorLabel: this.actorLabel(user),
            action: 'EMPLOYEE_ASSIGNED',
            details: {
              employeeId: emp.id,
              employeeName: `${emp.firstName} ${emp.lastName}`.trim(),
              roleName,
              allocationPercent,
              source: 'BULK_ASSIGN',
            },
          },
        });
      }
    });

    for (const emp of employees) {
      if (assigned.some((a) => a.employeeId === emp.id)) {
        await this.devChatService
          ?.syncEmployeeProjectAssignment(tenantId, projectId, emp.id, true, user?.employeeId)
          .catch(() => undefined);
        await this.notifyUser(
          emp.userId,
          `Assigned to Project: ${project.name}`,
          `You have been assigned to ${project.name} (${project.code}).`,
        );
      }
    }

    return {
      assignedCount: assigned.length,
      skippedCount: skipped.length,
      assigned,
      skipped,
    };
  }

  async listProjectTeams(
    tenantId: number,
    projectId: number,
    includeHistory: boolean,
    user: any,
  ) {
    this.assertAdminOrManager(user);
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!project) throw new NotFoundException('Project not found.');

    return this.prisma.hrmProjectTeam.findMany({
      where: {
        customerId: tenantId,
        projectId,
        ...(includeHistory ? {} : { isActive: true }),
      },
      include: {
        team: {
          include: {
            leader: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                employeeCode: true,
                designation: { select: { id: true, name: true } },
                user: { select: { avatar: true } },
              },
            },
            members: {
              include: {
                employee: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    email: true,
                    employeeCode: true,
                    status: true,
                    department: { select: { id: true, name: true, code: true } },
                    designation: { select: { id: true, name: true } },
                    user: { select: { avatar: true } },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: [{ isActive: 'desc' }, { assignedAt: 'desc' }],
    });
  }

  async assignTeamsToProject(
    tenantId: number,
    projectId: number,
    dto: AssignTeamsDto,
    user: any,
  ) {
    this.assertAdminOrManager(user);
    const uniqueTeamIds = Array.from(new Set(dto.teamIds.map(Number).filter((id) => id > 0)));
    if (uniqueTeamIds.length === 0) {
      throw new BadRequestException('At least one valid teamId is required.');
    }

    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
    });
    if (!project) throw new NotFoundException('Project not found.');

    const teams = await this.prisma.team.findMany({
      where: { id: { in: uniqueTeamIds }, customerId: tenantId },
      include: {
        leader: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            userId: true,
            status: true,
            department: { select: { id: true, name: true, code: true } },
            designation: { select: { id: true, name: true } },
          },
        },
        members: {
          include: {
            employee: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                userId: true,
                status: true,
                department: { select: { id: true, name: true, code: true } },
                designation: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
    });
    if (teams.length !== uniqueTeamIds.length) {
      throw new NotFoundException('One or more selected teams were not found.');
    }
    for (const t of teams) {
      if (!t.isActive) {
        throw new BadRequestException(`Team "${t.name}" is inactive and cannot be assigned.`);
      }
    }

    const syncedEmployeeIds: { employeeId: number; userId?: number | null }[] = [];
    const assignedTeams: any[] = [];
    const skippedTeams: { teamId: number; name: string; reason: string }[] = [];

    await this.prisma.$transaction(async (tx) => {
      const existingActiveTeams = await tx.hrmProjectTeam.findMany({
        where: {
          customerId: tenantId,
          projectId,
          teamId: { in: uniqueTeamIds },
          isActive: true,
        },
        select: { teamId: true },
      });
      const existingTeamSet = new Set(existingActiveTeams.map((pt) => pt.teamId));

      const existingAssignments = await tx.hrmProjectAssignment.findMany({
        where: { customerId: tenantId, projectId, isActive: true },
        select: { id: true, employeeId: true, sourceTeamId: true },
      });
      const activeEmpSet = new Set(existingAssignments.map((a) => a.employeeId));

      for (const team of teams) {
        if (existingTeamSet.has(team.id)) {
          skippedTeams.push({
            teamId: team.id,
            name: team.name,
            reason: 'Team is already assigned to this project',
          });
          continue;
        }

        const pt = await tx.hrmProjectTeam.upsert({
          where: {
            projectId_teamId: { projectId, teamId: team.id },
          },
          create: {
            customerId: tenantId,
            projectId,
            teamId: team.id,
            assignedById: user?.id || null,
            assignedAt: new Date(),
            removedAt: null,
            isActive: true,
            notes: dto.notes?.trim() || null,
          },
          update: {
            isActive: true,
            assignedById: user?.id || null,
            assignedAt: new Date(),
            removedAt: null,
            notes: dto.notes?.trim() || null,
          },
        });
        assignedTeams.push(pt);

        const candidateMembers: { emp: any; roleName: string }[] = [];
        for (const m of team.members || []) {
          if (
            m.employee &&
            String(m.employee.status || '').toUpperCase() === 'ACTIVE' &&
            isDevelopmentDepartmentRecord(m.employee.department)
          ) {
            candidateMembers.push({
              emp: m.employee,
              roleName:
                m.role === 'LEAD'
                  ? 'Team Lead'
                  : m.employee.designation?.name || 'Developer',
            });
          }
        }
        if (
          team.leader &&
          String(team.leader.status || '').toUpperCase() === 'ACTIVE' &&
          isDevelopmentDepartmentRecord(team.leader.department) &&
          !candidateMembers.some((c) => c.emp.id === team.leader!.id)
        ) {
          candidateMembers.push({
            emp: team.leader,
            roleName: 'Team Lead',
          });
        }

        let newlyAssignedCount = 0;
        for (const { emp, roleName } of candidateMembers) {
          if (activeEmpSet.has(emp.id)) continue;
          activeEmpSet.add(emp.id);
          await tx.hrmProjectAssignment.create({
            data: {
              customerId: tenantId,
              projectId,
              employeeId: emp.id,
              sourceTeamId: team.id,
              roleName,
              allocationPercent: 50,
              startDate: new Date(),
              isActive: true,
              assignedById: user?.id || null,
              notes: `Assigned via team: ${team.name}`,
            },
          });
          newlyAssignedCount += 1;
          syncedEmployeeIds.push({ employeeId: emp.id, userId: emp.userId });
        }

        await tx.hrmProjectAuditLog.create({
          data: {
            projectId,
            actorUserId: user?.id || null,
            actorLabel: this.actorLabel(user),
            action: 'TEAM_ASSIGNED',
            details: {
              teamId: team.id,
              teamName: team.name,
              eligibleMemberCount: candidateMembers.length,
              newlyAssignedCount,
            },
          },
        });
      }
    });

    for (const item of syncedEmployeeIds) {
      await this.devChatService
        ?.syncEmployeeProjectAssignment(tenantId, projectId, item.employeeId, true, user?.employeeId)
        .catch(() => undefined);
      await this.notifyUser(
        item.userId,
        `Assigned to Project: ${project.name}`,
        `Your team was assigned to ${project.name} (${project.code}).`,
      );
    }

    return {
      assignedCount: assignedTeams.length,
      skippedCount: skippedTeams.length,
      syncedEmployeeCount: syncedEmployeeIds.length,
      assignedTeams,
      skippedTeams,
    };
  }

  async removeTeamFromProject(
    tenantId: number,
    projectId: number,
    teamId: number,
    user: any,
  ) {
    this.assertAdminOrManager(user);
    const existing = await this.prisma.hrmProjectTeam.findFirst({
      where: { customerId: tenantId, projectId, teamId, isActive: true },
      include: { team: { select: { id: true, name: true } } },
    });
    if (!existing) throw new NotFoundException('Team assignment not found.');

    const deactivatedEmployeeIds: number[] = [];

    await this.prisma.$transaction(async (tx) => {
      await tx.hrmProjectTeam.update({
        where: { id: existing.id },
        data: { isActive: false, removedAt: new Date() },
      });

      const remainingProjectTeams = await tx.hrmProjectTeam.findMany({
        where: { customerId: tenantId, projectId, isActive: true, teamId: { not: teamId } },
        include: {
          team: {
            select: {
              id: true,
              leaderId: true,
              members: { select: { employeeId: true } },
            },
          },
        },
      });

      const teamSyncedAssignments = await tx.hrmProjectAssignment.findMany({
        where: { customerId: tenantId, projectId, sourceTeamId: teamId, isActive: true },
      });

      for (const assignment of teamSyncedAssignments) {
        const replacementTeam = remainingProjectTeams.find(
          (pt) =>
            pt.team.leaderId === assignment.employeeId ||
            pt.team.members.some((m) => m.employeeId === assignment.employeeId),
        );
        if (replacementTeam) {
          await tx.hrmProjectAssignment.update({
            where: { id: assignment.id },
            data: { sourceTeamId: replacementTeam.teamId },
          });
        } else {
          await tx.hrmProjectAssignment.update({
            where: { id: assignment.id },
            data: { isActive: false, endDate: assignment.endDate || new Date() },
          });
          deactivatedEmployeeIds.push(assignment.employeeId);
        }
      }

      await tx.hrmProjectAuditLog.create({
        data: {
          projectId,
          actorUserId: user?.id || null,
          actorLabel: this.actorLabel(user),
          action: 'TEAM_REMOVED',
          details: {
            teamId,
            teamName: existing.team?.name,
            deactivatedEmployeeCount: deactivatedEmployeeIds.length,
          },
        },
      });
    });

    for (const empId of deactivatedEmployeeIds) {
      await this.devChatService
        ?.syncEmployeeProjectAssignment(tenantId, projectId, empId, false, user?.employeeId)
        .catch(() => undefined);
    }

    return { removed: true, deactivatedEmployeeCount: deactivatedEmployeeIds.length };
  }

  private async isEmployeeProjectMember(
    tenantId: number,
    projectId: number,
    employeeId: number,
    projectManagerId?: number | null,
  ): Promise<boolean> {
    if (projectManagerId && projectManagerId === employeeId) return true;
    const direct = await this.prisma.hrmProjectAssignment.findFirst({
      where: { customerId: tenantId, projectId, employeeId, isActive: true },
      select: { id: true },
    });
    if (direct) return true;
    if (this.prisma.hrmProjectTeam?.findFirst) {
      const viaTeam = await this.prisma.hrmProjectTeam.findFirst({
        where: {
          customerId: tenantId,
          projectId,
          isActive: true,
          team: {
            isActive: true,
            OR: [
              { leaderId: employeeId },
              { members: { some: { employeeId } } },
            ],
          },
        },
        select: { id: true },
      });
      if (viaTeam) return true;
    }
    return false;
  }

  async updateAssignment(tenantId: number, assignmentId: number, dto: UpdateAssignmentDto, user: any) {
    this.assertAdminOrManager(user);
    const existing = await this.prisma.hrmProjectAssignment.findFirst({
      where: { id: assignmentId, customerId: tenantId },
      include: {
        employee: {
          select: {
            id: true,
            status: true,
            department: { select: { id: true, name: true, code: true } },
          },
        },
      },
    });
    if (!existing) throw new NotFoundException('Assignment not found.');

    const targetProjectId = dto.projectId ?? existing.projectId;
    if (dto.projectId !== undefined && dto.projectId !== existing.projectId) {
      const targetProject = await this.prisma.hrmProject.findFirst({
        where: { id: dto.projectId, customerId: tenantId, deletedAt: null },
      });
      if (!targetProject) throw new NotFoundException('Target project not found.');
      const dup = await this.prisma.hrmProjectAssignment.findFirst({
        where: {
          customerId: tenantId,
          projectId: dto.projectId,
          employeeId: existing.employeeId,
          isActive: true,
          id: { not: assignmentId },
        },
      });
      if (dup) {
        throw new ConflictException('Employee already has an active assignment on the target project.');
      }
    }

    if (dto.isActive === true || dto.projectId !== undefined) {
      if (String(existing.employee?.status || '').toUpperCase() !== 'ACTIVE') {
        throw new BadRequestException('Inactive employees cannot hold active project assignments.');
      }
      if (!isDevelopmentDepartmentRecord(existing.employee?.department)) {
        throw new BadRequestException('Only Development Department employees can be assigned to projects.');
      }
    }

    const nextStart = dto.startDate !== undefined ? new Date(dto.startDate) : existing.startDate;
    const nextEnd = dto.endDate !== undefined ? (dto.endDate ? new Date(dto.endDate) : null) : existing.endDate;
    if (nextEnd && nextEnd < nextStart) {
      throw new BadRequestException('Assignment end date cannot be earlier than start date.');
    }

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    if (dto.allocationPercent !== undefined && dto.isActive !== false) {
      const others = await this.prisma.hrmProjectAssignment.findMany({
        where: {
          customerId: tenantId,
          employeeId: existing.employeeId,
          isActive: true,
          id: { not: assignmentId },
          OR: [{ endDate: null }, { endDate: { gte: startOfToday } }],
        },
      });
      const otherTotal = others.reduce((acc, a) => acc + a.allocationPercent, 0);
      const projected = otherTotal + dto.allocationPercent;
      if (projected > 100 && !dto.allowOverAllocation) {
        throw new BadRequestException(
          `Allocation would reach ${projected}% (exceeds 100%). Pass allowOverAllocation=true to override.`,
        );
      }
    }

    const updated = await this.prisma.hrmProjectAssignment.update({
      where: { id: assignmentId },
      data: {
        projectId: targetProjectId,
        roleName: dto.roleName !== undefined ? dto.roleName.trim() : undefined,
        allocationPercent: dto.allocationPercent ?? undefined,
        startDate: dto.startDate !== undefined ? nextStart : undefined,
        endDate: dto.endDate !== undefined ? nextEnd : undefined,
        isActive: dto.isActive ?? undefined,
        notes: dto.notes !== undefined ? dto.notes?.trim() || null : undefined,
      },
    });

    await this.prisma.hrmProjectAuditLog.create({
      data: {
        projectId: targetProjectId,
        actorUserId: user?.id || null,
        actorLabel: this.actorLabel(user),
        action: 'EMPLOYEE_ASSIGNMENT_UPDATED',
        details: {
          assignmentId,
          employeeId: existing.employeeId,
          projectId: targetProjectId,
          roleName: updated.roleName,
          allocationPercent: updated.allocationPercent,
          isActive: updated.isActive,
        },
      },
    });

    return updated;
  }

  async removeAssignment(tenantId: number, assignmentId: number, user: any) {
    this.assertAdminOrManager(user);
    const existing = await this.prisma.hrmProjectAssignment.findFirst({
      where: { id: assignmentId, customerId: tenantId },
    });
    if (!existing) throw new NotFoundException('Assignment not found.');
    const openTaskCount = await this.prisma.hrmProjectTask.count({
      where: {
        customerId: tenantId,
        projectId: existing.projectId,
        assignedEmployeeId: existing.employeeId,
        deletedAt: null,
        status: { not: HrmProjectTaskStatus.COMPLETED },
      },
    });

    await this.prisma.$transaction(async (tx) => {
      await tx.hrmProjectAssignment.update({
        where: { id: assignmentId },
        data: {
          isActive: false,
          endDate: existing.endDate || new Date(),
        },
      });
      await tx.hrmProjectAuditLog.create({
        data: {
          projectId: existing.projectId,
          actorUserId: user?.id || null,
          actorLabel: this.actorLabel(user),
          action: 'EMPLOYEE_REMOVED',
          details: {
            assignmentId,
            employeeId: existing.employeeId,
            roleName: existing.roleName,
            preservedOpenTaskCount: openTaskCount,
          },
        },
      });
    });
    await this.devChatService
      ?.syncEmployeeProjectAssignment(tenantId, existing.projectId, existing.employeeId, false, user?.employeeId)
      .catch(() => undefined);

    return { removed: true, preservedOpenTaskCount: openTaskCount };
  }

  async listProjectAssignments(tenantId: number, projectId: number, includeHistory: boolean, user: any) {
    this.assertAdminOrManager(user);
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!project) throw new NotFoundException('Project not found.');
    return this.prisma.hrmProjectAssignment.findMany({
      where: {
        customerId: tenantId,
        projectId,
        ...(includeHistory ? {} : { isActive: true }),
      },
      include: {
        sourceTeam: { select: { id: true, name: true } },
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            email: true,
            status: true,
            department: { select: { id: true, name: true, code: true } },
            designation: { select: { id: true, name: true } },
            user: { select: { avatar: true } },
            skills: true,
          },
        },
      },
      orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }],
    });
  }

  async listEmployeeAssignments(tenantId: number, employeeId: number, user: any) {
    this.assertAdminOrManager(user);
    return this.prisma.hrmProjectAssignment.findMany({
      where: { customerId: tenantId, employeeId },
      include: {
        project: {
          select: { id: true, name: true, code: true, status: true, startDate: true, expectedEndDate: true },
        },
      },
      orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }],
    });
  }

  // ==========================================
  // Milestones
  // ==========================================

  async createMilestone(tenantId: number, projectId: number, dto: CreateMilestoneDto, user: any) {
    this.assertAdminOrManager(user);
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
    });
    if (!project) throw new NotFoundException('Project not found.');
    const created = await this.prisma.hrmProjectMilestone.create({
      data: {
        projectId,
        title: dto.title.trim(),
        description: dto.description?.trim() || null,
        dueDate: new Date(dto.dueDate),
        status: dto.status || HrmMilestoneStatus.PENDING,
        weightPercent: dto.weightPercent ?? 0,
        completedAt: dto.status === HrmMilestoneStatus.COMPLETED ? new Date() : null,
      },
    });
    await this.recalculateProjectProgress(projectId);
    return created;
  }

  async updateMilestone(tenantId: number, milestoneId: number, dto: UpdateMilestoneDto, user: any) {
    this.assertAdminOrManager(user);
    const existing = await this.prisma.hrmProjectMilestone.findFirst({
      where: { id: milestoneId, project: { customerId: tenantId } },
    });
    if (!existing) throw new NotFoundException('Milestone not found.');
    const updated = await this.prisma.hrmProjectMilestone.update({
      where: { id: milestoneId },
      data: {
        title: dto.title !== undefined ? dto.title.trim() : undefined,
        description: dto.description !== undefined ? dto.description?.trim() || null : undefined,
        dueDate: dto.dueDate !== undefined ? new Date(dto.dueDate) : undefined,
        status: dto.status ?? undefined,
        weightPercent: dto.weightPercent ?? undefined,
        completedAt:
          dto.status === HrmMilestoneStatus.COMPLETED
            ? existing.completedAt || new Date()
            : dto.status
              ? null
              : undefined,
      },
    });
    await this.recalculateProjectProgress(existing.projectId);
    return updated;
  }

  async deleteMilestone(tenantId: number, milestoneId: number, user: any) {
    this.assertAdminOrManager(user);
    const existing = await this.prisma.hrmProjectMilestone.findFirst({
      where: { id: milestoneId, project: { customerId: tenantId } },
    });
    if (!existing) throw new NotFoundException('Milestone not found.');
    await this.prisma.hrmProjectMilestone.delete({ where: { id: milestoneId } });
    await this.recalculateProjectProgress(existing.projectId);
    return { deleted: true };
  }

  // ==========================================
  // Developer Tasks, Comments & Time Logs
  // ==========================================

  async listTasks(tenantId: number, query: QueryProjectTasksDto, user: any) {
    const page = query.page || 1;
    const limit = query.limit || 25;
    const where: any = { customerId: tenantId, deletedAt: null };
    if (query.projectId) where.projectId = query.projectId;
    if (query.status) where.status = query.status;
    if (query.taskType) where.taskType = query.taskType;
    if (query.priority) where.priority = query.priority;
    if (query.source) where.source = query.source;

    const scope = String(query.scope || '').toUpperCase();
    if (scope === 'OVERDUE') {
      where.dueDate = { lt: new Date() };
      where.status = { not: HrmProjectTaskStatus.COMPLETED };
    }

    const searchClause = query.search?.trim()
      ? [
          { title: { contains: query.search.trim(), mode: 'insensitive' } },
          { description: { contains: query.search.trim(), mode: 'insensitive' } },
        ]
      : null;

    if (!this.isManagerOrAdmin(user)) {
      const empId = await this.resolveEmployeeId(tenantId, user);
      if (!empId) return { items: [], pagination: { page, limit, total: 0, totalPages: 1 } };
      const userId = Number(user?.id);
      if (scope === 'CREATED_BY_ME') {
        where.createdById = userId || empId;
      } else if (scope === 'ASSIGNED_TO_ME') {
        where.assignedEmployeeId = empId;
      } else if (scope === 'ASSIGNED_BY_ME') {
        where.assignedById = userId || empId;
      } else if (scope === 'TRANSFERRED_BY_ME') {
        where.assignmentHistory = {
          some: { action: 'TRANSFERRED', transferredById: empId },
        };
      } else if (scope === 'TRANSFERRED_TO_ME') {
        where.assignmentHistory = {
          some: { action: 'TRANSFERRED', newAssigneeId: empId },
        };
      } else {
        where.AND = [
          {
            OR: [
              { assignedEmployeeId: empId },
              { reviewerEmployeeId: empId },
              ...(userId ? [{ createdById: userId }, { assignedById: userId }] : []),
              {
                assignmentHistory: {
                  some: {
                    OR: [
                      { previousAssigneeId: empId },
                      { newAssigneeId: empId },
                      { transferredById: empId },
                    ],
                  },
                },
              },
            ],
          },
          ...(searchClause ? [{ OR: searchClause }] : []),
        ];
      }
    } else {
      if (query.assignedEmployeeId) {
        where.assignedEmployeeId = query.assignedEmployeeId;
      }
      if (searchClause) where.OR = searchClause;
    }

    if (searchClause && !where.AND && !where.OR) {
      where.OR = searchClause;
    }

    const orderBy: any =
      query.sortBy === 'priority'
        ? [{ priority: 'desc' }, { dueDate: 'asc' }]
        : query.sortBy === 'createdAt'
          ? [{ createdAt: 'desc' }]
          : [{ dueDate: 'asc' }, { id: 'desc' }];

    const [total, items] = await Promise.all([
      this.prisma.hrmProjectTask.count({ where }),
      this.prisma.hrmProjectTask.findMany({
        where,
        include: {
          project: { select: { id: true, name: true, code: true } },
          milestone: { select: { id: true, title: true } },
          assignedEmployee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              designation: { select: { id: true, name: true } },
            },
          },
          reviewerEmployee: { select: { id: true, firstName: true, lastName: true } },
          relatedIssue: { select: { id: true, title: true, status: true, issueType: true } },
          technology: true,
          _count: { select: { comments: true, timeLogs: true, reportedIssues: true } },
        },
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      items: items.map((t) => ({
        ...t,
        estimatedHours: t.estimatedHours != null ? Number(t.estimatedHours) : null,
        actualHours: Number(t.actualHours || 0),
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async getTaskById(tenantId: number, taskId: number, user: any) {
    const task = await this.prisma.hrmProjectTask.findFirst({
      where: { id: taskId, customerId: tenantId, deletedAt: null },
      include: {
        project: { select: { id: true, name: true, code: true } },
        milestone: { select: { id: true, title: true } },
        assignedEmployee: { select: { id: true, firstName: true, lastName: true, employeeCode: true, userId: true } },
        reviewerEmployee: { select: { id: true, firstName: true, lastName: true } },
        technology: true,
        relatedIssue: { select: { id: true, title: true, status: true, issueType: true } },
        reportedIssues: {
          select: { id: true, title: true, status: true, severity: true, issueType: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        },
        comments: { orderBy: { createdAt: 'asc' } },
        assignmentHistory: {
          include: {
            previousAssignee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
            newAssignee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
            transferredBy: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
          },
          orderBy: { createdAt: 'asc' },
        },
        timeLogs: {
          include: { employee: { select: { id: true, firstName: true, lastName: true } } },
          orderBy: { workDate: 'desc' },
        },
      },
    });
    if (!task) throw new NotFoundException('Task not found.');
    if (!this.isManagerOrAdmin(user)) {
      const empId = await this.resolveEmployeeId(tenantId, user);
      const userId = Number(user?.id);
      const inHistory = (task.assignmentHistory || []).some(
        (h: any) =>
          h.previousAssigneeId === empId ||
          h.newAssigneeId === empId ||
          h.transferredById === empId,
      );
      if (
        task.assignedEmployeeId !== empId &&
        task.reviewerEmployeeId !== empId &&
        (!userId || (task.createdById !== userId && task.assignedById !== userId)) &&
        !inHistory
      ) {
        throw new ForbiddenException('You do not have access to this task.');
      }
    }
    return {
      ...task,
      estimatedHours: task.estimatedHours != null ? Number(task.estimatedHours) : null,
      actualHours: Number(task.actualHours || 0),
      timeLogs: task.timeLogs.map((l) => ({ ...l, hours: Number(l.hours) })),
    };
  }

  async createTask(tenantId: number, dto: CreateProjectTaskDto, user: any) {
    this.assertAdminOrManager(user);
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: dto.projectId, customerId: tenantId, deletedAt: null },
    });
    if (!project) throw new NotFoundException('Project not found.');

    if (dto.assignedEmployeeId) {
      const target = await this.prisma.employee.findFirst({
        where: { id: dto.assignedEmployeeId, customerId: tenantId },
        include: { department: { select: { id: true, name: true, code: true } } },
      });
      if (!target || String(target.status || '').toUpperCase() !== 'ACTIVE') {
        throw new BadRequestException('Tasks can only be assigned to active employees.');
      }
      if (!isDevelopmentDepartmentRecord(target.department)) {
        throw new BadRequestException(
          'Tasks can only be assigned to active Development Department employees.',
        );
      }
      if (dto.requireProjectMembership !== false) {
        const isMember = await this.isEmployeeProjectMember(
          tenantId,
          dto.projectId,
          dto.assignedEmployeeId,
          project.projectManagerId,
        );
        if (!isMember) {
          throw new BadRequestException(
            'Employee must be assigned to this project before assigning project tasks.',
          );
        }
      }
    }

    const initialStatus =
      dto.status ||
      (dto.assignedEmployeeId ? HrmProjectTaskStatus.ASSIGNED : HrmProjectTaskStatus.TODO);

    const task = await this.prisma.hrmProjectTask.create({
      data: {
        customerId: tenantId,
        projectId: dto.projectId,
        milestoneId: dto.milestoneId || null,
        title: dto.title.trim(),
        description: dto.description?.trim() || null,
        assignedEmployeeId: dto.assignedEmployeeId || null,
        reviewerEmployeeId: dto.reviewerEmployeeId || null,
        technologyId: dto.technologyId || null,
        taskType: dto.taskType || 'BACKEND_DEVELOPMENT',
        priority: dto.priority || 'MEDIUM',
        startDate: dto.startDate ? new Date(dto.startDate) : null,
        dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
        estimatedHours: dto.estimatedHours ?? null,
        status: initialStatus,
        completionPercent: initialStatus === HrmProjectTaskStatus.COMPLETED ? 100 : dto.completionPercent ?? 0,
        attachments: dto.attachments || [],
        createdById: user?.id || null,
        assignedById: dto.assignedEmployeeId ? user?.id || null : null,
        completedAt: initialStatus === HrmProjectTaskStatus.COMPLETED ? new Date() : null,
      },
      include: {
        assignedEmployee: { select: { id: true, firstName: true, lastName: true, userId: true } },
      },
    });

    if (dto.assignedEmployeeId) {
      const actorEmpId = await this.resolveEmployeeId(tenantId, user);
      if (actorEmpId) {
        await this.prisma.hrmProjectTaskAssignmentHistory.create({
          data: {
            customerId: tenantId,
            taskId: task.id,
            previousAssigneeId: null,
            newAssigneeId: dto.assignedEmployeeId,
            transferredById: actorEmpId,
            action: 'ASSIGNED',
            reason: 'Initial assignment from Admin Panel',
            status: 'COMPLETED',
          },
        });
      }
    }

    await this.recalculateProjectProgress(dto.projectId);

    if (task.assignedEmployee?.userId) {
      await this.notifyUser(
        task.assignedEmployee.userId,
        `New Project Task: ${task.title}`,
        `Assigned on ${project.name} (${project.code})${task.dueDate ? `, due ${task.dueDate.toISOString().slice(0, 10)}` : ''}.`,
      );
    }

    return this.getTaskById(tenantId, task.id, user);
  }

  async updateTask(tenantId: number, taskId: number, dto: UpdateProjectTaskDto, user: any) {
    const existing = await this.prisma.hrmProjectTask.findFirst({
      where: { id: taskId, customerId: tenantId, deletedAt: null },
      include: { project: { select: { id: true, name: true, code: true } } },
    });
    if (!existing) throw new NotFoundException('Task not found.');

    const isManager = this.isManagerOrAdmin(user);
    if (!isManager) {
      const empId = await this.resolveEmployeeId(tenantId, user);
      const userId = Number(user?.id);
      if (existing.assignedEmployeeId !== empId && (!userId || existing.createdById !== userId)) {
        throw new ForbiddenException('You can only update tasks assigned to or created by you.');
      }
      // Employees can only update status, completionPercent, notes, and attachments
      const updated = await this.prisma.hrmProjectTask.update({
        where: { id: taskId },
        data: {
          status: dto.status ?? undefined,
          notes: dto.notes !== undefined ? dto.notes : undefined,
          completionPercent:
            dto.status === HrmProjectTaskStatus.COMPLETED
              ? 100
              : dto.completionPercent ?? undefined,
          attachments: dto.attachments ?? undefined,
          completedAt:
            dto.status === HrmProjectTaskStatus.COMPLETED
              ? existing.completedAt || new Date()
              : dto.status
                ? null
                : undefined,
        },
      });
      await this.recalculateProjectProgress(existing.projectId);
      if (dto.status === HrmProjectTaskStatus.BLOCKED) {
        await this.notifyAdmins(
          tenantId,
          `Task Blocked: ${existing.title}`,
          `Task "${existing.title}" on ${existing.project.name} was marked BLOCKED.`,
        );
      }
      if (dto.status && dto.status !== existing.status) {
        const ownerUserId = existing.createdById || existing.assignedById;
        if (ownerUserId && ownerUserId !== Number(user?.id)) {
          await this.notifyUser(
            ownerUserId,
            `Task Status Updated: ${existing.title}`,
            `"${existing.title}" moved to ${dto.status.replace('_', ' ')}.`,
          );
        }
      }
      return this.getTaskById(tenantId, updated.id, user);
    }

    const isAssignmentChanging =
      dto.assignedEmployeeId !== undefined &&
      dto.assignedEmployeeId !== existing.assignedEmployeeId;

    let targetEmpUserId: number | null | undefined = null;
    if (isAssignmentChanging && dto.assignedEmployeeId) {
      const target = await this.prisma.employee.findFirst({
        where: { id: dto.assignedEmployeeId, customerId: tenantId },
        include: { department: { select: { id: true, name: true, code: true } } },
      });
      if (!target || String(target.status || '').toUpperCase() !== 'ACTIVE') {
        throw new BadRequestException('Tasks can only be assigned to active employees.');
      }
      if (!isDevelopmentDepartmentRecord(target.department)) {
        throw new BadRequestException(
          'Tasks can only be assigned to active Development Department employees.',
        );
      }
      if (dto.requireProjectMembership !== false && existing.projectId) {
        const proj = await this.prisma.hrmProject.findFirst({
          where: { id: existing.projectId, customerId: tenantId },
          select: { projectManagerId: true },
        });
        const isProjMember = await this.isEmployeeProjectMember(
          tenantId,
          existing.projectId,
          dto.assignedEmployeeId,
          proj?.projectManagerId,
        );
        if (!isProjMember) {
          throw new BadRequestException(
            'Selected employee is not assigned to this project. Add them to Project Resources first.',
          );
        }
      }
      targetEmpUserId = target.userId;
    }

    const nextStatus =
      dto.status ??
      (isAssignmentChanging && dto.assignedEmployeeId && existing.status === HrmProjectTaskStatus.TODO
        ? HrmProjectTaskStatus.ASSIGNED
        : existing.status);

    const actorEmpId = isAssignmentChanging
      ? await this.resolveEmployeeId(tenantId, user)
      : null;

    const updated = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.hrmProjectTask.update({
        where: { id: taskId },
        data: {
          milestoneId: dto.milestoneId !== undefined ? dto.milestoneId : undefined,
          title: dto.title !== undefined ? dto.title.trim() : undefined,
          description: dto.description !== undefined ? dto.description?.trim() || null : undefined,
          assignedEmployeeId: dto.assignedEmployeeId !== undefined ? dto.assignedEmployeeId : undefined,
          assignedById:
            isAssignmentChanging && dto.assignedEmployeeId
              ? user?.id || existing.assignedById
              : undefined,
          reviewerEmployeeId: dto.reviewerEmployeeId !== undefined ? dto.reviewerEmployeeId : undefined,
          technologyId: dto.technologyId !== undefined ? dto.technologyId : undefined,
          taskType: dto.taskType ?? undefined,
          priority: dto.priority ?? undefined,
          startDate: dto.startDate !== undefined ? (dto.startDate ? new Date(dto.startDate) : null) : undefined,
          dueDate: dto.dueDate !== undefined ? (dto.dueDate ? new Date(dto.dueDate) : null) : undefined,
          estimatedHours: dto.estimatedHours ?? undefined,
          status: nextStatus,
          completionPercent:
            nextStatus === HrmProjectTaskStatus.COMPLETED
              ? 100
              : dto.completionPercent ?? undefined,
          attachments: dto.attachments ?? undefined,
          completedAt:
            nextStatus === HrmProjectTaskStatus.COMPLETED
              ? existing.completedAt || new Date()
              : dto.status
                ? null
                : undefined,
        },
      });

      if (isAssignmentChanging && actorEmpId) {
        await tx.hrmProjectTaskAssignmentHistory.create({
          data: {
            customerId: tenantId,
            taskId: saved.id,
            previousAssigneeId: existing.assignedEmployeeId ?? null,
            newAssigneeId: dto.assignedEmployeeId ?? null,
            transferredById: actorEmpId,
            action: existing.assignedEmployeeId ? 'TRANSFERRED' : 'ASSIGNED',
            reason: dto.notes?.trim() || 'Assigned via Admin Panel',
            status: 'COMPLETED',
          },
        });
      }

      if (isAssignmentChanging) {
        await tx.hrmProjectAuditLog.create({
          data: {
            projectId: existing.projectId,
            actorUserId: user?.id || null,
            actorLabel: this.actorLabel(user),
            action: existing.assignedEmployeeId ? 'TASK_REASSIGNED' : 'TASK_ASSIGNED',
            details: {
              taskId: saved.id,
              taskTitle: saved.title,
              previousEmployeeId: existing.assignedEmployeeId ?? null,
              newEmployeeId: dto.assignedEmployeeId ?? null,
            },
          },
        });
      }

      return saved;
    });

    await this.recalculateProjectProgress(existing.projectId);

    if (isAssignmentChanging && dto.assignedEmployeeId) {
      await this.notifyUser(
        targetEmpUserId,
        existing.assignedEmployeeId
          ? `Task Reassigned: ${updated.title}`
          : `New Project Task: ${updated.title}`,
        `You have been assigned task "${updated.title}" on ${existing.project.name}.`,
      );
    }

    return this.getTaskById(tenantId, updated.id, user);
  }

  async addTaskComment(tenantId: number, taskId: number, dto: AddTaskCommentDto, user: any) {
    const task = await this.getTaskById(tenantId, taskId, user);
    const empId = await this.resolveEmployeeId(tenantId, user);
    return this.prisma.hrmProjectTaskComment.create({
      data: {
        taskId: task.id,
        authorUserId: user?.id || null,
        authorEmployeeId: empId,
        authorName: this.actorLabel(user),
        comment: dto.comment.trim(),
        attachments: dto.attachments || [],
      },
    });
  }

  async logTaskHours(tenantId: number, taskId: number, dto: LogTaskHoursDto, user: any) {
    const task = await this.getTaskById(tenantId, taskId, user);
    const empId = (await this.resolveEmployeeId(tenantId, user)) || task.assignedEmployeeId;
    if (!empId) {
      throw new BadRequestException('An employee profile is required to log working hours.');
    }

    const log = await this.prisma.$transaction(async (tx) => {
      const created = await tx.hrmProjectTimeLog.create({
        data: {
          customerId: tenantId,
          projectId: task.projectId,
          taskId: task.id,
          employeeId: empId,
          hours: dto.hours,
          workDate: new Date(dto.workDate),
          description: dto.description?.trim() || null,
        },
      });
      await tx.hrmProjectTask.update({
        where: { id: task.id },
        data: { actualHours: { increment: dto.hours } },
      });
      return created;
    });

    return { ...log, hours: Number(log.hours) };
  }

  // ==========================================
  // Project Documents
  // ==========================================

  async createDocument(tenantId: number, projectId: number, dto: CreateProjectDocumentDto, user: any) {
    this.assertAdminOrManager(user);
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
    });
    if (!project) throw new NotFoundException('Project not found.');
    return this.prisma.hrmProjectDocument.create({
      data: {
        projectId,
        title: dto.title.trim(),
        documentType: dto.documentType,
        fileUrl: dto.fileUrl?.trim() || null,
        fileName: dto.fileName?.trim() || null,
        externalUrl: dto.externalUrl?.trim() || null,
        notes: dto.notes?.trim() || null,
        uploadedById: user?.id || null,
      },
    });
  }

  async deleteDocument(tenantId: number, docId: number, user: any) {
    this.assertAdminOrManager(user);
    const doc = await this.prisma.hrmProjectDocument.findFirst({
      where: { id: docId, project: { customerId: tenantId } },
    });
    if (!doc) throw new NotFoundException('Document not found.');
    await this.prisma.hrmProjectDocument.delete({ where: { id: docId } });
    return { deleted: true };
  }

  // ==========================================
  // Dashboard & Reports
  // ==========================================

  async getDashboard(tenantId: number, user: any) {
    this.assertAdminOrManager(user);
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59, 999));

    const [projects, activeEmployees, activeAssignments, allCompanyExpenses] = await Promise.all([
      this.prisma.hrmProject.findMany({
        where: { customerId: tenantId, deletedAt: null, isArchived: false },
        orderBy: { updatedAt: 'desc' },
      }),
      this.prisma.employee.count({ where: { customerId: tenantId, status: 'ACTIVE' } }),
      this.prisma.hrmProjectAssignment.findMany({
        where: { customerId: tenantId, isActive: true },
        include: { employee: { select: { id: true, firstName: true, lastName: true } } },
      }),
      this.prisma.officeExpense.findMany({
        where: {
          customerId: tenantId,
          deletedAt: null,
          status: { notIn: [OfficeExpenseStatus.CANCELLED, OfficeExpenseStatus.REJECTED] },
        },
        include: { projectAllocations: true },
      }),
    ]);

    const assignedEmpSet = new Set(activeAssignments.map((a) => a.employeeId));
    const totalEstimatedProjectCost = projects.reduce((acc, p) => acc + this.toMoney(p.estimatedBudget), 0);

    let totalDirectPaise = 0;
    let totalAllocatedCommonPaise = 0;
    let totalUnallocatedPaise = 0;
    let totalEligiblePaise = 0;
    let monthlyProjectPaise = 0;

    const perProjectDirect = new Map<number, number>();
    const perProjectCommon = new Map<number, number>();
    const trendMap = new Map<string, { month: string; direct: number; common: number; unallocated: number }>();

    for (const exp of allCompanyExpenses) {
      const expPaise = Math.round(this.toMoney(exp.paidAmount ?? exp.amount) * 100);
      totalEligiblePaise += expPaise;

      const d = new Date(exp.expenseDate);
      const isThisMonth = d >= monthStart && d <= monthEnd;
      const mKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const mEntry = trendMap.get(mKey) || { month: mKey, direct: 0, common: 0, unallocated: 0 };

      const allocs = exp.projectAllocations || [];
      if (
        (exp.allocationScope === 'ALL_PROJECTS' || exp.allocationScope === 'SELECTED_PROJECTS') &&
        allocs.length > 0
      ) {
        for (const a of allocs) {
          const aPaise = Math.round(this.toMoney(a.allocatedAmount) * 100);
          totalAllocatedCommonPaise += aPaise;
          perProjectCommon.set(a.projectId, (perProjectCommon.get(a.projectId) || 0) + aPaise);
          if (isThisMonth) monthlyProjectPaise += aPaise;
          mEntry.common = Math.round((mEntry.common + aPaise / 100) * 100) / 100;
        }
      } else if (exp.allocationScope === 'PROJECT_SPECIFIC' || exp.projectId != null) {
        totalDirectPaise += expPaise;
        if (exp.projectId) {
          perProjectDirect.set(exp.projectId, (perProjectDirect.get(exp.projectId) || 0) + expPaise);
        }
        if (isThisMonth) monthlyProjectPaise += expPaise;
        mEntry.direct = Math.round((mEntry.direct + expPaise / 100) * 100) / 100;
      } else {
        totalUnallocatedPaise += expPaise;
        mEntry.unallocated = Math.round((mEntry.unallocated + expPaise / 100) * 100) / 100;
      }
      trendMap.set(mKey, mEntry);
    }

    const accountedPaise = totalDirectPaise + totalAllocatedCommonPaise + totalUnallocatedPaise;
    const discrepancyPaise = totalEligiblePaise - accountedPaise;
    const actualProjectCost = (totalDirectPaise + totalAllocatedCommonPaise) / 100;

    const statusCounts: Record<string, number> = {};
    for (const st of Object.values(HrmProjectStatus)) statusCounts[st] = 0;
    for (const p of projects) statusCounts[p.status] = (statusCounts[p.status] || 0) + 1;

    const empAllocMap = new Map<number, { employee: string; allocation: number }>();
    for (const a of activeAssignments) {
      const name = `${a.employee?.firstName || ''} ${a.employee?.lastName || ''}`.trim() || `Emp #${a.employeeId}`;
      const cur = empAllocMap.get(a.employeeId) || { employee: name, allocation: 0 };
      cur.allocation += a.allocationPercent;
      empAllocMap.set(a.employeeId, cur);
    }

    const projectCostComparison = projects.map((p) => {
      const direct = (perProjectDirect.get(p.id) || 0) / 100;
      const common = (perProjectCommon.get(p.id) || 0) / 100;
      const total = Math.round((direct + common) * 100) / 100;
      const est = this.toMoney(p.estimatedBudget);
      return {
        projectId: p.id,
        code: p.code,
        name: p.name,
        estimatedBudget: est,
        directExpenses: direct,
        allocatedCommon: common,
        totalExpenses: total,
        remainingBudget: Math.round((est - total) * 100) / 100,
        utilizationPercent: est > 0 ? Math.round((total / est) * 10000) / 100 : 0,
      };
    });

    return {
      summary: {
        totalProjects: projects.length,
        activeProjects: statusCounts[HrmProjectStatus.ACTIVE] || 0,
        upcomingProjects: statusCounts[HrmProjectStatus.UPCOMING] || 0,
        completedProjects: statusCounts[HrmProjectStatus.COMPLETED] || 0,
        onHoldProjects: statusCounts[HrmProjectStatus.ON_HOLD] || 0,
        delayedProjects: statusCounts[HrmProjectStatus.DELAYED] || 0,
        totalAssignedEmployees: assignedEmpSet.size,
        availableEmployees: Math.max(0, activeEmployees - assignedEmpSet.size),
        totalEstimatedProjectCost: Math.round(totalEstimatedProjectCost * 100) / 100,
        actualProjectCost,
        monthlyProjectExpenses: monthlyProjectPaise / 100,
        totalDirectProjectExpenses: totalDirectPaise / 100,
        totalAllocatedCommonExpenses: totalAllocatedCommonPaise / 100,
        totalUnallocatedOfficeExpenses: totalUnallocatedPaise / 100,
        totalCompanyOfficeExpenses: totalEligiblePaise / 100,
        reconciled: Math.abs(discrepancyPaise) <= 1,
        discrepancyAmount: discrepancyPaise / 100,
      },
      statusChart: Object.entries(statusCounts).map(([status, count]) => ({ status, count })),
      projectProgressChart: projects.slice(0, 10).map((p) => ({
        name: p.code || p.name,
        progress: p.progressPercent,
        estimatedBudget: this.toMoney(p.estimatedBudget),
      })),
      resourceAllocationChart: Array.from(empAllocMap.values())
        .sort((a, b) => b.allocation - a.allocation)
        .slice(0, 10),
      projectCostComparison,
      highestExpenseProjects: [...projectCostComparison]
        .sort((a, b) => b.totalExpenses - a.totalExpenses)
        .slice(0, 5),
      monthlyExpenseTrend: Array.from(trendMap.values())
        .sort((a, b) => a.month.localeCompare(b.month))
        .slice(-12),
    };
  }

  async getReports(tenantId: number, user: any) {
    this.assertAdminOrManager(user);
    const now = new Date();
    const [projects, assignments, tasks, technologies, timeLogs, expenses] = await Promise.all([
      this.prisma.hrmProject.findMany({
        where: { customerId: tenantId, deletedAt: null },
        include: {
          technologies: { include: { technology: true } },
          _count: { select: { assignments: { where: { isActive: true } }, tasks: { where: { deletedAt: null } } } },
        },
        orderBy: { expectedEndDate: 'asc' },
      }),
      this.prisma.hrmProjectAssignment.findMany({
        where: { customerId: tenantId, isActive: true },
        include: {
          project: { select: { id: true, name: true, code: true } },
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
        },
      }),
      this.prisma.hrmProjectTask.findMany({
        where: { customerId: tenantId, deletedAt: null },
        include: {
          project: { select: { id: true, name: true, code: true } },
          assignedEmployee: { select: { id: true, firstName: true, lastName: true } },
        },
      }),
      this.prisma.hrmProjectTechnology.findMany({
        where: { project: { customerId: tenantId, deletedAt: null } },
        include: { technology: true, project: { select: { id: true, name: true, status: true } } },
      }),
      this.prisma.hrmProjectTimeLog.findMany({ where: { customerId: tenantId } }),
      this.prisma.officeExpense.findMany({
        where: {
          customerId: tenantId,
          projectId: { not: null },
          deletedAt: null,
          status: { notIn: [OfficeExpenseStatus.CANCELLED, OfficeExpenseStatus.REJECTED] },
        },
      }),
    ]);

    const expenseByProject = new Map<number, number>();
    for (const e of expenses) {
      if (!e.projectId) continue;
      expenseByProject.set(
        e.projectId,
        (expenseByProject.get(e.projectId) || 0) + this.toMoney(e.paidAmount ?? e.amount),
      );
    }

    const workloadMap = new Map<number, any>();
    for (const a of assignments) {
      if (!a.employee) continue;
      const name = `${a.employee.firstName || ''} ${a.employee.lastName || ''}`.trim();
      const entry = workloadMap.get(a.employeeId) || {
        employeeId: a.employeeId,
        employeeName: name || a.employee.employeeCode || `Emp #${a.employeeId}`,
        employeeCode: a.employee.employeeCode || '',
        totalAllocationPercent: 0,
        projectCount: 0,
        completedTasks: 0,
        totalTasks: 0,
        loggedHours: 0,
      };
      entry.totalAllocationPercent += a.allocationPercent;
      entry.projectCount += 1;
      workloadMap.set(a.employeeId, entry);
    }
    for (const t of tasks) {
      if (!t.assignedEmployeeId) continue;
      const name = `${t.assignedEmployee?.firstName || ''} ${t.assignedEmployee?.lastName || ''}`.trim();
      const entry = workloadMap.get(t.assignedEmployeeId) || {
        employeeId: t.assignedEmployeeId,
        employeeName: name,
        employeeCode: '',
        totalAllocationPercent: 0,
        projectCount: 0,
        completedTasks: 0,
        totalTasks: 0,
        loggedHours: 0,
      };
      entry.totalTasks += 1;
      if (t.status === HrmProjectTaskStatus.COMPLETED) entry.completedTasks += 1;
      workloadMap.set(t.assignedEmployeeId, entry);
    }
    for (const l of timeLogs) {
      const entry = workloadMap.get(l.employeeId);
      if (entry) entry.loggedHours = Math.round((entry.loggedHours + Number(l.hours)) * 100) / 100;
    }

    const techMap = new Map<string, { technology: string; category: string; projectCount: number }>();
    for (const pt of technologies) {
      if (!pt.technology) continue;
      const k = pt.technology.name;
      const cur = techMap.get(k) || { technology: k, category: pt.technology.category, projectCount: 0 };
      cur.projectCount += 1;
      techMap.set(k, cur);
    }

    const delayedTasks = tasks.filter(
      (t) =>
        t.dueDate &&
        new Date(t.dueDate) < now &&
        ![HrmProjectTaskStatus.COMPLETED, HrmProjectTaskStatus.CANCELLED].includes(t.status as any),
    );

    const costComparison = projects.map((p) => {
      const officeExp = Math.round((expenseByProject.get(p.id) || 0) * 100) / 100;
      const est = this.toMoney(p.estimatedBudget);
      const act = this.toMoney(p.actualCost) > 0 ? this.toMoney(p.actualCost) : officeExp;
      return {
        projectId: p.id,
        code: p.code,
        name: p.name,
        status: p.status,
        progressPercent: p.progressPercent,
        estimatedBudget: est,
        officeExpenses: officeExp,
        actualCost: act,
        variance: Math.round((est - act) * 100) / 100,
      };
    });

    return {
      employeeWorkload: Array.from(workloadMap.values()),
      technologyReport: Array.from(techMap.values()),
      delayedTasks: delayedTasks.map((t) => ({
        id: t.id,
        title: t.title,
        projectName: t.project?.name || '—',
        assignee: t.assignedEmployee
          ? `${t.assignedEmployee.firstName} ${t.assignedEmployee.lastName}`.trim()
          : 'Unassigned',
        dueDate: t.dueDate,
        status: t.status,
      })),
      costComparison,
      upcomingDeadlines: projects
        .filter((p) => p.expectedEndDate && p.status !== HrmProjectStatus.COMPLETED)
        .slice(0, 15)
        .map((p) => ({
          id: p.id,
          code: p.code,
          name: p.name,
          expectedEndDate: p.expectedEndDate,
          status: p.status,
          progressPercent: p.progressPercent,
        })),
    };
  }

  async exportProjectsReport(tenantId: number, format: 'csv' | 'xlsx', user: any) {
    const reports = await this.getReports(tenantId, user);
    const rows = reports.costComparison;

    if (format === 'csv') {
      const header = 'Code,Project Name,Status,Progress %,Estimated Budget,Office Expenses,Actual Cost,Variance\n';
      const body = rows
        .map((r) =>
          [
            r.code,
            `"${String(r.name).replace(/"/g, '""')}"`,
            r.status,
            r.progressPercent,
            r.estimatedBudget,
            r.officeExpenses,
            r.actualCost,
            r.variance,
          ].join(','),
        )
        .join('\n');
      return {
        buffer: Buffer.from(header + body, 'utf8'),
        contentType: 'text/csv; charset=utf-8',
        filename: `hrm-projects-report-${new Date().toISOString().slice(0, 10)}.csv`,
      };
    }

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Project Report');
    ws.addRow(['Code', 'Project Name', 'Status', 'Progress %', 'Estimated Budget', 'Office Expenses', 'Actual Cost', 'Variance']);
    for (const r of rows) {
      ws.addRow([r.code, r.name, r.status, r.progressPercent, r.estimatedBudget, r.officeExpenses, r.actualCost, r.variance]);
    }
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    return {
      buffer: buf,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: `hrm-projects-report-${new Date().toISOString().slice(0, 10)}.xlsx`,
    };
  }

  // ==========================================
  // Project Deadlines, Alerts & Reminders
  // ==========================================

  private toIstDayString(date: Date): string {
    const ist = new Date(date.getTime() + 5.5 * 60 * 60 * 1000);
    return ist.toISOString().slice(0, 10);
  }

  computeDeadlineMeta(project: any, now = new Date()) {
    const effectiveEndDate = project.revisedEndDate || project.expectedEndDate;
    const isTerminal =
      Boolean(project.isArchived) ||
      project.status === HrmProjectStatus.COMPLETED ||
      project.status === HrmProjectStatus.CANCELLED;

    if (!effectiveEndDate) {
      return {
        effectiveEndDate: null,
        remainingDays: null,
        alertLevel: isTerminal ? 'GREY' : 'GREEN',
        alertLabel: isTerminal ? project.status : 'No Deadline',
        isOverdue: false,
      };
    }

    const todayStr = this.toIstDayString(now);
    const endStr = this.toIstDayString(new Date(effectiveEndDate));
    const todayMs = Date.parse(`${todayStr}T00:00:00.000Z`);
    const endMs = Date.parse(`${endStr}T00:00:00.000Z`);
    const remainingDays = Math.round((endMs - todayMs) / (24 * 60 * 60 * 1000));

    if (isTerminal) {
      return {
        effectiveEndDate,
        remainingDays,
        alertLevel: 'GREY',
        alertLabel: project.status,
        isOverdue: false,
      };
    }

    if (remainingDays < 0) {
      return {
        effectiveEndDate,
        remainingDays,
        alertLevel: 'RED',
        alertLabel: `Overdue by ${Math.abs(remainingDays)}d`,
        isOverdue: true,
      };
    }
    if (remainingDays === 0) {
      return {
        effectiveEndDate,
        remainingDays: 0,
        alertLevel: 'RED',
        alertLabel: 'Due Today',
        isOverdue: false,
      };
    }
    if (remainingDays <= 3) {
      return {
        effectiveEndDate,
        remainingDays,
        alertLevel: 'ORANGE',
        alertLabel: remainingDays === 1 ? 'Due Tomorrow' : `${remainingDays} days left`,
        isOverdue: false,
      };
    }
    if (remainingDays <= 7) {
      return {
        effectiveEndDate,
        remainingDays,
        alertLevel: 'YELLOW',
        alertLabel: `${remainingDays} days left`,
        isOverdue: false,
      };
    }
    return {
      effectiveEndDate,
      remainingDays,
      alertLevel: 'GREEN',
      alertLabel: `${remainingDays} days left`,
      isOverdue: false,
    };
  }

  async extendProjectDeadline(
    tenantId: number,
    projectId: number,
    dto: ExtendProjectDeadlineDto,
    user: any,
  ) {
    this.assertAdminOrManager(user);
    if (!dto.reason?.trim()) {
      throw new BadRequestException('Reason is required to extend a project deadline.');
    }
    const existing = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Project not found.');

    const previousEndDate = existing.revisedEndDate || existing.expectedEndDate || null;
    const newEndDate = new Date(dto.newEndDate);
    if (Number.isNaN(newEndDate.getTime())) {
      throw new BadRequestException('Invalid newEndDate.');
    }

    const now = new Date();
    const shouldReactivate =
      existing.status === HrmProjectStatus.DELAYED && newEndDate > now;

    await this.prisma.$transaction(async (tx) => {
      await tx.hrmProject.update({
        where: { id: existing.id },
        data: {
          originalExpectedEndDate: existing.originalExpectedEndDate || existing.expectedEndDate || null,
          revisedEndDate: newEndDate,
          expectedEndDate: newEndDate,
          delayReason: dto.delayReason?.trim() || dto.reason.trim(),
          status: shouldReactivate ? HrmProjectStatus.ACTIVE : existing.status,
        },
      });

      await tx.hrmProjectDeadlineExtension.create({
        data: {
          projectId: existing.id,
          previousEndDate,
          newEndDate,
          reason: dto.reason.trim(),
          extendedById: user?.id || null,
          extendedByLabel: this.actorLabel(user),
        },
      });

      // Cancel outdated pending reminders for previous timeline
      await tx.hrmProjectReminderLog.updateMany({
        where: { projectId: existing.id, status: 'PENDING' },
        data: { status: 'CANCELLED' },
      });

      await tx.hrmProjectAuditLog.create({
        data: {
          projectId: existing.id,
          actorUserId: user?.id || null,
          actorLabel: this.actorLabel(user),
          action: 'DEADLINE_EXTENDED',
          details: {
            previousEndDate,
            newEndDate,
            reason: dto.reason.trim(),
          },
        },
      });
    });

    const assignments = await this.prisma.hrmProjectAssignment.findMany({
      where: { projectId: existing.id, isActive: true },
      include: { employee: { select: { userId: true } } },
    });
    await Promise.all(
      assignments.map((a) =>
        this.notifyUser(
          a.employee?.userId,
          `Project Timeline Extended: ${existing.name}`,
          `Deadline for ${existing.name} (${existing.code}) updated to ${newEndDate.toISOString().slice(0, 10)}. Reason: ${dto.reason.trim()}`,
          `/employee/projects`,
          tenantId,
        ),
      ),
    );

    return this.getProjectById(tenantId, projectId, user);
  }

  async getDeadlineAlertsSummary(tenantId: number, user: any) {
    this.assertAdminOrManager(user);
    const projects = await this.prisma.hrmProject.findMany({
      where: { customerId: tenantId, deletedAt: null },
      include: {
        projectManager: { select: { id: true, firstName: true, lastName: true } },
      },
      orderBy: { expectedEndDate: 'asc' },
    });

    const mapped = projects.map((p) => ({
      id: p.id,
      name: p.name,
      code: p.code,
      status: p.status,
      isArchived: p.isArchived,
      startDate: p.startDate,
      expectedEndDate: p.expectedEndDate,
      revisedEndDate: p.revisedEndDate,
      progressPercent: p.progressPercent,
      projectManager: p.projectManager
        ? `${p.projectManager.firstName} ${p.projectManager.lastName}`.trim()
        : 'Unassigned',
      ...this.computeDeadlineMeta(p),
    }));

    const activeItems = mapped.filter(
      (p) => !p.isArchived && p.status !== HrmProjectStatus.COMPLETED && p.status !== HrmProjectStatus.CANCELLED,
    );

    const expiring7Days = activeItems.filter((p) => p.remainingDays != null && p.remainingDays > 3 && p.remainingDays <= 7);
    const expiring3Days = activeItems.filter((p) => p.remainingDays != null && p.remainingDays > 1 && p.remainingDays <= 3);
    const dueTomorrow = activeItems.filter((p) => p.remainingDays === 1);
    const dueToday = activeItems.filter((p) => p.remainingDays === 0);
    const overdue = activeItems.filter((p) => p.remainingDays != null && p.remainingDays < 0);
    const onHold = mapped.filter((p) => p.status === HrmProjectStatus.ON_HOLD);
    const completed = mapped.filter((p) => p.status === HrmProjectStatus.COMPLETED);

    return {
      counts: {
        expiringSoonCount: expiring7Days.length + expiring3Days.length + dueTomorrow.length,
        expiring7DaysCount: expiring7Days.length,
        expiring3DaysCount: expiring3Days.length,
        dueTomorrowCount: dueTomorrow.length,
        dueTodayCount: dueToday.length,
        overdueCount: overdue.length,
        onHoldCount: onHold.length,
        completedCount: completed.length,
      },
      expiringSoon: [...dueToday, ...dueTomorrow, ...expiring3Days, ...expiring7Days],
      overdue,
      onHold,
      completed: completed.slice(0, 10),
      all: mapped,
    };
  }

  async triggerDeadlineReminders(user: any) {
    this.assertAdminOrManager(user);
    return this.runProjectDeadlineReminders();
  }

  async runProjectDeadlineReminders(nowOverride?: Date) {
    const executionId = generateCorrelationId('proj_cron');
    const startedAt = Date.now();
    const now = nowOverride || new Date();

    return runWithRequestContext({ requestId: executionId }, async () => {
      // Distributed/multi-instance advisory lock when PostgreSQL $queryRaw is available
      let lockAcquired = true;
      if (typeof (this.prisma as any).$queryRaw === 'function') {
        try {
          const lockRes: any[] = await this.prisma.$queryRaw`SELECT pg_try_advisory_lock(88412) AS locked`;
          lockAcquired = Boolean(lockRes?.[0]?.locked);
        } catch {
          lockAcquired = true;
        }
      }

      if (!lockAcquired) {
        appLogger.event('info', 'CRON', 'PROJECT_DEADLINE_SKIPPED_LOCK', 'Another instance holds project deadline lock', {
          executionId,
        });
        return { skipped: true, reason: 'LOCK_HELD', sent: 0, failed: 0 };
      }

      let sent = 0;
      let failed = 0;
      let skipped = 0;

      try {
        const projects = await this.prisma.hrmProject.findMany({
          where: {
            deletedAt: null,
            isArchived: false,
            expectedEndDate: { not: null },
            status: { notIn: [HrmProjectStatus.COMPLETED, HrmProjectStatus.CANCELLED] },
          },
          include: {
            projectManager: { select: { id: true, userId: true } },
            assignments: {
              where: { isActive: true },
              include: { employee: { select: { userId: true } } },
            },
          },
        });

        appLogger.event('info', 'CRON', 'PROJECT_DEADLINE_JOB_STARTED', `Checking ${projects.length} project(s) for deadline reminders`, {
          executionId,
          eligibleProjects: projects.length,
        });

        const todayKey = this.toIstDayString(now);

        for (const proj of projects) {
          if (proj.status === HrmProjectStatus.ON_HOLD && !proj.notifyOnHoldReminders) {
            skipped += 1;
            continue;
          }

          const meta = this.computeDeadlineMeta(proj, now);
          if (meta.remainingDays == null) {
            skipped += 1;
            continue;
          }

          // Mark overdue active project as DELAYED (never auto-complete!)
          if (meta.remainingDays < 0 && proj.status === HrmProjectStatus.ACTIVE) {
            await this.prisma.hrmProject.update({
              where: { id: proj.id },
              data: { status: HrmProjectStatus.DELAYED },
            });
          }

          let reminderType: HrmProjectReminderType | null = null;
          let title = '';
          let body = '';

          if (meta.remainingDays === 7) {
            reminderType = HrmProjectReminderType.DAYS_7;
            title = 'Project Deadline Approaching';
            body = `Your project ${proj.name} is scheduled to end in 7 days. Please review pending tasks and project progress.`;
          } else if (meta.remainingDays === 3) {
            reminderType = HrmProjectReminderType.DAYS_3;
            title = 'Project Deadline in 3 Days';
            body = `${proj.name} is approaching its deadline. Please complete remaining tasks or update the project timeline.`;
          } else if (meta.remainingDays === 1) {
            reminderType = HrmProjectReminderType.DAY_1;
            title = 'Project Expires Tomorrow';
            body = `${proj.name} is scheduled to end tomorrow. Please review outstanding work and update the project status.`;
          } else if (meta.remainingDays === 0) {
            reminderType = HrmProjectReminderType.DUE_TODAY;
            title = 'Project Deadline Today';
            body = `${proj.name} is scheduled to end today. Please review project completion status.`;
          } else if (meta.remainingDays < 0) {
            reminderType = HrmProjectReminderType.OVERDUE;
            title = 'Project Overdue';
            body = `${proj.name} has passed its scheduled end date and is not yet completed. Please review and update the timeline.`;
          }

          if (!reminderType) {
            skipped += 1;
            continue;
          }

          const endKey = this.toIstDayString(new Date(meta.effectiveEndDate));
          const idempotencyKey =
            reminderType === HrmProjectReminderType.OVERDUE
              ? `${proj.id}:${todayKey}:OVERDUE`
              : `${proj.id}:${endKey}:${reminderType}`;

          const existingLog = await this.prisma.hrmProjectReminderLog.findUnique({
            where: { idempotencyKey },
          });
          if (existingLog) {
            skipped += 1;
            continue;
          }

          // Collect unique recipient userIds: Project Manager + Assigned Employees + Tenant Admins
          const recipientIds = new Set<number>();
          if (proj.projectManager?.userId) recipientIds.add(proj.projectManager.userId);
          for (const a of proj.assignments || []) {
            if (a.employee?.userId) recipientIds.add(a.employee.userId);
          }
          const admins = await this.prisma.user.findMany({
            where: {
              customerId: proj.customerId,
              deletedAt: null,
              isActive: true,
              userRoles: {
                some: {
                  role: { type: { in: ['SUPER_ADMIN', 'ADMIN', 'TENANT_ADMIN', 'HR_ADMIN'] as any } },
                },
              },
            },
            select: { id: true },
            take: 15,
          });
          admins.forEach((ad) => recipientIds.add(ad.id));

          try {
            await Promise.all(
              Array.from(recipientIds).map((uid) =>
                this.notifyUser(uid, title, body, `/admin/hrm/projects/all?projectId=${proj.id}`, proj.customerId),
              ),
            );
            await this.prisma.hrmProjectReminderLog.create({
              data: {
                customerId: proj.customerId,
                projectId: proj.id,
                reminderType,
                targetEndDate: new Date(meta.effectiveEndDate),
                idempotencyKey,
                status: 'SENT',
                recipientsCount: recipientIds.size,
                channelSummary: { inApp: true, fcm: true, whatsapp: false },
                sentAt: new Date(),
              },
            });
            sent += 1;
          } catch (err: any) {
            failed += 1;
            await this.prisma.hrmProjectReminderLog
              .create({
                data: {
                  customerId: proj.customerId,
                  projectId: proj.id,
                  reminderType,
                  targetEndDate: new Date(meta.effectiveEndDate),
                  idempotencyKey,
                  status: 'FAILED',
                  recipientsCount: recipientIds.size,
                  errorMessage: err?.message || 'Delivery failed',
                },
              })
              .catch(() => {});
          }
        }

        const durationMs = Date.now() - startedAt;
        appLogger.event(
          'info',
          'CRON',
          'PROJECT_DEADLINE_JOB_COMPLETED',
          `Project deadline reminder job completed in ${durationMs}ms`,
          { executionId, sent, skipped, failed },
          { durationMs },
        );

        return { executionId, sent, skipped, failed, durationMs };
      } finally {
        if (typeof (this.prisma as any).$queryRaw === 'function') {
          await this.prisma.$queryRaw`SELECT pg_advisory_unlock(88412)`.catch(() => {});
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Issues & Bug Tracking + Development Activity Feed
  // ---------------------------------------------------------------------------

  async getDevIssueStats(tenantId: number) {
    const where: any = tenantId ? { customerId: tenantId } : {};
    const [
      totalIssues,
      openIssues,
      inProgressIssues,
      criticalIssues,
      fixedIssues,
      readyForTestingIssues,
      reopenedIssues,
      closedIssues,
    ] = await Promise.all([
      this.prisma.hrmProjectIssue.count({ where }),
      this.prisma.hrmProjectIssue.count({ where: { ...where, status: 'OPEN' } }),
      this.prisma.hrmProjectIssue.count({ where: { ...where, status: 'IN_PROGRESS' } }),
      this.prisma.hrmProjectIssue.count({ where: { ...where, severity: 'CRITICAL' } }),
      this.prisma.hrmProjectIssue.count({ where: { ...where, status: 'FIXED' } }),
      this.prisma.hrmProjectIssue.count({ where: { ...where, status: 'READY_FOR_TESTING' } }),
      this.prisma.hrmProjectIssue.count({ where: { ...where, status: 'REOPENED' } }),
      this.prisma.hrmProjectIssue.count({ where: { ...where, status: 'CLOSED' } }),
    ]);
    return {
      totalIssues,
      openIssues,
      inProgressIssues,
      criticalIssues,
      fixedIssues,
      readyForTestingIssues,
      reopenedIssues,
      closedIssues,
    };
  }

  private normalizePriority(raw?: string): HrmProjectPriority {
    const p = String(raw || 'MEDIUM').trim().toUpperCase();
    if (p === 'URGENT' || p === 'CRITICAL') return HrmProjectPriority.CRITICAL;
    if (p === 'HIGH') return HrmProjectPriority.HIGH;
    if (p === 'LOW') return HrmProjectPriority.LOW;
    return HrmProjectPriority.MEDIUM;
  }

  async listIssues(
    tenantId: number,
    query: {
      projectId?: string;
      relatedTaskId?: string;
      status?: string;
      severity?: string;
      priority?: string;
      issueType?: string;
      assignedToId?: string;
      scope?: string;
      search?: string;
      page?: string;
      limit?: string;
    },
    user?: any,
  ) {
    const where: any = {};
    if (!isUserSuperAdmin(user) && tenantId) {
      where.customerId = tenantId;
    }
    if (query?.projectId) where.projectId = Number(query.projectId);
    if (query?.relatedTaskId) where.relatedTaskId = Number(query.relatedTaskId);
    if (query?.status) where.status = query.status;
    if (query?.severity) where.severity = query.severity;
    if (query?.priority) where.priority = this.normalizePriority(query.priority);
    if (query?.issueType) where.issueType = String(query.issueType).toUpperCase();
    if (query?.assignedToId) where.assignedToId = Number(query.assignedToId);

    const scope = String(query?.scope || '').toUpperCase();
    if (scope === 'MY_REPORTED' || scope === 'REPORTED_BY_ME') {
      const empId = await this.resolveEmployeeId(tenantId, user);
      const userId = Number(user?.id);
      const ids = Array.from(new Set([empId, userId].filter((x): x is number => Boolean(x))));
      where.reportedById = ids.length ? { in: ids } : -1;
    } else if (scope === 'ASSIGNED_TO_ME') {
      const empId = await this.resolveEmployeeId(tenantId, user);
      where.assignedToId = empId ?? -1;
    }

    if (query?.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { title: { contains: s, mode: 'insensitive' } },
        { description: { contains: s, mode: 'insensitive' } },
      ];
    }

    const usePagination = query?.page !== undefined;
    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query?.limit) || 25));

    const [rows, total] = await Promise.all([
      this.prisma.hrmProjectIssue.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        ...(usePagination ? { skip: (page - 1) * limit, take: limit } : {}),
        include: {
          project: { select: { id: true, name: true, code: true } },
          relatedTask: { select: { id: true, title: true, status: true } },
          _count: { select: { comments: true } },
        },
      }),
      usePagination ? this.prisma.hrmProjectIssue.count({ where }) : Promise.resolve(0),
    ]);

    const assigneeIds = Array.from(
      new Set(rows.map((r) => r.assignedToId).filter((id): id is number => Boolean(id))),
    );
    const assignees = assigneeIds.length
      ? await this.prisma.employee.findMany({
          where: { id: { in: assigneeIds } },
          select: { id: true, firstName: true, lastName: true, employeeCode: true },
        })
      : [];
    const assigneeMap = new Map(assignees.map((e) => [e.id, e]));

    const enriched = rows.map((r) => ({
      ...r,
      assignedTo: r.assignedToId ? assigneeMap.get(r.assignedToId) ?? null : null,
    }));

    if (usePagination) {
      return {
        items: enriched,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      };
    }
    return enriched;
  }

  async getIssueById(tenantId: number, issueId: number, user?: any) {
    const issue = await this.prisma.hrmProjectIssue.findUnique({
      where: { id: issueId },
      include: {
        project: { select: { id: true, name: true, code: true, customerId: true } },
        relatedTask: { select: { id: true, title: true, status: true } },
        convertedTasks: { select: { id: true, title: true, status: true, priority: true } },
        comments: { orderBy: { createdAt: 'asc' } },
        assignmentHistory: {
          include: {
            previousAssignee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
            newAssignee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
            assignedBy: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
          },
          orderBy: { createdAt: 'asc' },
        },
        statusHistory: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!issue) throw new NotFoundException(`Issue #${issueId} not found`);
    if (!isUserSuperAdmin(user) && tenantId && issue.customerId !== tenantId) {
      throw new ForbiddenException('Access denied to this issue');
    }
    const assignedTo = issue.assignedToId
      ? await this.prisma.employee.findUnique({
          where: { id: issue.assignedToId },
          select: { id: true, firstName: true, lastName: true, employeeCode: true },
        })
      : null;
    return { ...issue, assignedTo };
  }

  async createIssue(tenantId: number, body: any, user?: any) {
    const projectId = Number(body?.projectId);
    if (!projectId || !body?.title?.trim()) {
      throw new BadRequestException('Project and issue title are required.');
    }
    const project = await this.prisma.hrmProject.findUnique({ where: { id: projectId } });
    if (!project) throw new NotFoundException('Project not found.');

    const relatedTaskId = body.relatedTaskId ? Number(body.relatedTaskId) : null;
    if (relatedTaskId) {
      const relatedTask = await this.prisma.hrmProjectTask.findFirst({
        where: {
          id: relatedTaskId,
          customerId: project.customerId || tenantId,
          deletedAt: null,
        },
        select: { id: true, projectId: true },
      });
      if (!relatedTask) {
        throw new NotFoundException('Linked task not found.');
      }
      if (relatedTask.projectId !== projectId) {
        throw new BadRequestException('Linked task does not belong to the selected project.');
      }
    }

    const assignedToId = body.assignedToId ? Number(body.assignedToId) : null;
    if (assignedToId) {
      const target = await this.prisma.employee.findFirst({
        where: { id: assignedToId, customerId: project.customerId || tenantId, status: 'ACTIVE' },
        include: { department: { select: { name: true, code: true } } },
      });
      if (!target || !isDevelopmentDepartmentRecord(target.department)) {
        throw new BadRequestException(
          'Issues can only be assigned to active Development Department employees.',
        );
      }
    }

    const recentDup = await this.prisma.hrmProjectIssue.findFirst({
      where: {
        customerId: project.customerId || tenantId,
        projectId,
        title: String(body.title).trim(),
        relatedTaskId: relatedTaskId ?? null,
        createdAt: { gte: new Date(Date.now() - 5000) },
      },
      include: {
        project: { select: { id: true, name: true, code: true } },
        relatedTask: { select: { id: true, title: true, status: true } },
      },
    });
    if (recentDup) {
      return recentDup;
    }

    const actorName =
      [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() ||
      user?.name ||
      user?.email ||
      'Admin';
    const empId = await this.resolveEmployeeId(project.customerId || tenantId, user);
    const issueType = String(body.issueType || 'BUG').toUpperCase();
    const initialStatus = assignedToId ? 'ASSIGNED' : 'OPEN';
    const isFeature =
      issueType === 'NEW_FEATURE_REQUEST' || issueType === 'ENHANCEMENT_REQUEST';

    const created = await this.prisma.hrmProjectIssue.create({
      data: {
        customerId: project.customerId || tenantId,
        projectId,
        title: String(body.title).trim(),
        description: body.description || null,
        reproductionSteps: body.reproductionSteps || null,
        severity: (body.severity || 'MEDIUM') as any,
        priority: this.normalizePriority(body.priority || body.severity),
        status: initialStatus as any,
        issueType,
        relatedTaskId,
        expectedResult: body.expectedResult || null,
        actualResult: body.actualResult || null,
        notes: body.notes || null,
        assignedToId,
        reportedById: empId || Number(user?.id) || null,
        reportedByName: actorName,
        attachmentsJson: body.attachmentsJson || null,
        featureApprovalStatus: isFeature ? 'PENDING' : null,
        statusHistory: {
          create: {
            customerId: project.customerId || tenantId,
            fromStatus: null,
            toStatus: initialStatus,
            changedById: empId || Number(user?.id) || null,
            changedByName: actorName,
            notes: 'Issue reported',
          },
        },
        ...(assignedToId && empId
          ? {
              assignmentHistory: {
                create: {
                  customerId: project.customerId || tenantId,
                  previousAssigneeId: null,
                  newAssigneeId: assignedToId,
                  assignedById: empId,
                  notes: 'Initial assignment',
                },
              },
            }
          : {}),
      },
      include: {
        project: { select: { id: true, name: true, code: true } },
        relatedTask: { select: { id: true, title: true, status: true } },
      },
    });

    await this.prisma.hrmProjectAuditLog.create({
      data: {
        projectId,
        actorUserId: Number(user?.id) || null,
        actorLabel: actorName,
        action: 'ISSUE_REPORTED',
        details: { issueId: created.id, title: created.title, severity: created.severity, issueType },
      },
    });

    await this.notifyAdmins(
      project.customerId || tenantId,
      `New ${issueType.replace(/_/g, ' ')}: ${created.title}`,
      `${actorName} reported an issue on ${project.name}.`,
    );

    if (created.assignedToId) {
      await this.notifyEmployeeUser(
        project.customerId || tenantId,
        created.assignedToId,
        'New Issue Assigned',
        `You have been assigned a new ${created.severity} Severity issue in ${project.name}: ${created.title}`,
        '/developer/issues',
        {
          issueId: String(created.id),
          projectId: String(projectId),
        },
        Number(user?.id) || null,
      );
    }

    return created;
  }

  async updateIssue(tenantId: number, issueId: number, body: any, user?: any) {
    const existing = await this.getIssueById(tenantId, issueId, user);
    const nextProjectId =
      body.projectId !== undefined && body.projectId !== ''
        ? Number(body.projectId)
        : existing.projectId;
    if (nextProjectId !== existing.projectId) {
      const proj = await this.prisma.hrmProject.findFirst({
        where: { id: nextProjectId, customerId: existing.customerId, deletedAt: null },
        select: { id: true },
      });
      if (!proj) throw new NotFoundException('Selected project not found.');
    }

    let nextRelatedTaskId =
      body.relatedTaskId !== undefined
        ? body.relatedTaskId
          ? Number(body.relatedTaskId)
          : null
        : existing.relatedTaskId;
    if (nextRelatedTaskId) {
      const task = await this.prisma.hrmProjectTask.findFirst({
        where: { id: nextRelatedTaskId, customerId: existing.customerId, deletedAt: null },
        select: { id: true, projectId: true },
      });
      if (!task) {
        if (body.relatedTaskId !== undefined) {
          throw new NotFoundException('Linked task not found.');
        }
        nextRelatedTaskId = null;
      } else if (task.projectId !== nextProjectId) {
        if (body.relatedTaskId !== undefined) {
          throw new BadRequestException('Linked task does not belong to the selected project.');
        }
        nextRelatedTaskId = null;
      }
    }

    const nextStatus = body.status || existing.status;
    const nextPriority = body.priority
      ? this.normalizePriority(body.priority)
      : body.severity
        ? this.normalizePriority(body.severity)
        : existing.priority;
    const nextAssignedToId =
      body.assignedToId !== undefined
        ? body.assignedToId
          ? Number(body.assignedToId)
          : null
        : existing.assignedToId;
    if (nextAssignedToId && nextAssignedToId !== existing.assignedToId) {
      const target = await this.prisma.employee.findFirst({
        where: { id: nextAssignedToId, customerId: existing.customerId, status: 'ACTIVE' },
        include: { department: { select: { name: true, code: true } } },
      });
      if (!target || !isDevelopmentDepartmentRecord(target.department)) {
        throw new BadRequestException(
          'Issues can only be assigned to active Development Department employees.',
        );
      }
    }
    const actorName =
      [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() ||
      user?.name ||
      user?.email ||
      'Developer';
    const empId = await this.resolveEmployeeId(existing.customerId || tenantId, user);

    const updated = await this.prisma.hrmProjectIssue.update({
      where: { id: issueId },
      data: {
        ...(body.title !== undefined && String(body.title).trim()
          ? { title: String(body.title).trim() }
          : {}),
        ...(body.description !== undefined ? { description: body.description || null } : {}),
        ...(body.issueType !== undefined ? { issueType: String(body.issueType).toUpperCase() } : {}),
        ...(body.notes !== undefined ? { notes: body.notes || null } : {}),
        projectId: nextProjectId,
        relatedTaskId: nextRelatedTaskId,
        status: nextStatus,
        severity: body.severity || existing.severity,
        priority: nextPriority,
        assignedToId: nextAssignedToId,
        resolutionNotes: body.resolutionNotes !== undefined ? body.resolutionNotes : existing.resolutionNotes,
        attachmentsJson: body.attachmentsJson !== undefined ? body.attachmentsJson : existing.attachmentsJson,
        resolvedAt: ['FIXED', 'CLOSED'].includes(nextStatus) && !existing.resolvedAt ? new Date() : existing.resolvedAt,
        ...(nextStatus !== existing.status
          ? {
              statusHistory: {
                create: {
                  customerId: existing.customerId,
                  fromStatus: existing.status,
                  toStatus: nextStatus,
                  changedById: empId || Number(user?.id) || null,
                  changedByName: actorName,
                  notes: body.statusNotes || body.resolutionNotes || null,
                },
              },
            }
          : {}),
        ...(nextAssignedToId !== existing.assignedToId && empId
          ? {
              assignmentHistory: {
                create: {
                  customerId: existing.customerId,
                  previousAssigneeId: existing.assignedToId,
                  newAssigneeId: nextAssignedToId,
                  assignedById: empId,
                  notes: body.assignmentNotes || null,
                },
              },
            }
          : {}),
      },
      include: {
        project: { select: { id: true, name: true, code: true } },
        relatedTask: { select: { id: true, title: true, status: true } },
        comments: { orderBy: { createdAt: 'asc' } },
      },
    });

    await this.prisma.hrmProjectAuditLog.create({
      data: {
        projectId: existing.projectId,
        actorUserId: Number(user?.id) || null,
        actorLabel: actorName,
        action: 'ISSUE_UPDATED',
        details: { issueId, status: nextStatus, previousStatus: existing.status },
      },
    });

    if (nextAssignedToId && nextAssignedToId !== existing.assignedToId) {
      await this.notifyEmployeeUser(
        existing.customerId,
        nextAssignedToId,
        'New Issue Assigned',
        `You have been assigned issue #${issueId} (${updated.severity} Severity) in ${updated.project?.name || 'project'}: ${updated.title}`,
        '/developer/issues',
        {
          issueId: String(issueId),
          projectId: String(existing.projectId),
        },
        Number(user?.id) || null,
      );
    } else if (nextPriority !== existing.priority && nextAssignedToId) {
      await this.notifyEmployeeUser(
        existing.customerId,
        nextAssignedToId,
        `Issue Priority Updated: ${updated.title}`,
        `Priority changed to ${nextPriority} by ${actorName}.`,
        '/developer/issues',
        {
          issueId: String(issueId),
          projectId: String(existing.projectId),
        },
        Number(user?.id) || null,
      );
    }

    if (nextStatus !== existing.status && ['FIXED', 'READY_FOR_TESTING', 'CLOSED'].includes(nextStatus)) {
      await this.notifyAdmins(
        existing.customerId,
        `Issue #${issueId} ${nextStatus.replace(/_/g, ' ')}`,
        `${actorName} updated "${updated.title}" to ${nextStatus.replace(/_/g, ' ')}.`,
      );
    }

    return updated;
  }

  async addIssueComment(tenantId: number, issueId: number, body: any, user?: any) {
    const existing = await this.getIssueById(tenantId, issueId, user);
    if (!body?.comment?.trim()) throw new BadRequestException('Comment text is required.');
    const actorName =
      [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() ||
      user?.name ||
      user?.email ||
      'Developer';

    const comment = await this.prisma.hrmProjectIssueComment.create({
      data: {
        issueId,
        authorId: Number(user?.employee?.id || user?.id) || null,
        authorName: actorName,
        comment: String(body.comment).trim(),
        attachments: body.attachments || null,
      },
    });

    await this.prisma.hrmProjectAuditLog.create({
      data: {
        projectId: existing.projectId,
        actorUserId: Number(user?.id) || null,
        actorLabel: actorName,
        action: 'ISSUE_COMMENTED',
        details: { issueId, commentId: comment.id },
      },
    });

    if (existing.assignedToId) {
      await this.notifyEmployeeUser(
        existing.customerId,
        existing.assignedToId,
        `New Comment on Issue #${issueId}`,
        `${actorName}: ${comment.comment.slice(0, 120)}`,
      );
    }

    return comment;
  }

  async getDevelopmentActivity(tenantId: number, user?: any, limit = 50) {
    const where: any = {};
    if (!isUserSuperAdmin(user) && tenantId) {
      where.project = { customerId: tenantId };
    }
    return this.prisma.hrmProjectAuditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: Math.min(100, Math.max(1, Number(limit) || 50)),
      include: {
        project: { select: { id: true, name: true, code: true } },
      },
    });
  }

  private extractIssueS3Keys(attachmentsJson: any): string[] {
    if (!Array.isArray(attachmentsJson)) return [];
    const keys: string[] = [];
    for (const att of attachmentsJson) {
      const k = String(att?.key || att?.storageKey || att?.url || '').trim();
      if (k && !k.startsWith('http://') && !k.startsWith('https://')) {
        keys.push(k);
      }
    }
    return Array.from(new Set(keys));
  }

  private async cleanupOrphanedIssueAttachments(keys: string[]) {
    if (!keys.length || !this.s3Service) return;
    for (const key of keys) {
      try {
        await (this.s3Service as any).deletePrivateObject?.(key);
      } catch {
        // non-blocking S3 cleanup
      }
    }
  }

  async deleteIssue(tenantId: number, issueId: number, user?: any) {
    this.assertAdminOrManager(user);
    const existing = await this.getIssueById(tenantId, issueId, user);
    const actorName =
      [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() ||
      user?.name ||
      user?.email ||
      'Admin';
    const attKeys = this.extractIssueS3Keys(existing.attachmentsJson);

    await this.prisma.$transaction(async (tx) => {
      await tx.hrmProjectTask.updateMany({
        where: { relatedIssueId: issueId, customerId: existing.customerId },
        data: { relatedIssueId: null },
      });
      await tx.hrmProjectIssue.delete({ where: { id: issueId } });
      await tx.hrmProjectAuditLog.create({
        data: {
          projectId: existing.projectId,
          actorUserId: Number(user?.id) || null,
          actorLabel: actorName,
          action: 'ISSUE_DELETED',
          details: { issueId, title: existing.title },
        },
      });
    });

    await this.cleanupOrphanedIssueAttachments(attKeys);
    return { success: true, id: issueId };
  }

  async bulkDeleteIssues(tenantId: number, rawIds: number[], user?: any) {
    this.assertAdminOrManager(user);
    const ids = Array.from(
      new Set(
        (Array.isArray(rawIds) ? rawIds : [])
          .map((n) => Number(n))
          .filter((n) => Number.isInteger(n) && n > 0),
      ),
    );
    if (ids.length === 0) {
      throw new BadRequestException('At least one valid issue ID is required.');
    }

    const deletedIds: number[] = [];
    const failed: Array<{ id: number; reason: string }> = [];

    for (const id of ids) {
      try {
        await this.deleteIssue(tenantId, id, user);
        deletedIds.push(id);
      } catch (err: any) {
        failed.push({
          id,
          reason: err?.message || 'Unable to delete issue',
        });
      }
    }

    return {
      success: failed.length === 0,
      totalRequested: ids.length,
      deletedCount: deletedIds.length,
      failedCount: failed.length,
      deletedIds,
      failed,
    };
  }

  async listDevDepartmentMembers(tenantId: number) {
    return this.prisma.employee.findMany({
      where: {
        ...(tenantId ? { customerId: tenantId } : {}),
        status: 'ACTIVE',
        department: {
          OR: [
            { code: { contains: 'DEV', mode: 'insensitive' } },
            { name: { contains: 'Development', mode: 'insensitive' } },
            { name: { contains: 'Engineering', mode: 'insensitive' } },
          ],
        },
      },
      select: {
        id: true,
        employeeCode: true,
        firstName: true,
        lastName: true,
        email: true,
        department: { select: { id: true, name: true, code: true } },
        designation: { select: { id: true, name: true, code: true } },
      },
      orderBy: { firstName: 'asc' },
    });
  }

  async getSignedAttachmentUrl(keyOrUrl: string, tenantId?: number) {
    if (!keyOrUrl || !keyOrUrl.trim()) {
      throw new BadRequestException('Attachment key or URL is required.');
    }
    if (!this.s3Service) throw new BadRequestException('S3 service is unavailable.');
    let raw = keyOrUrl.trim();
    if (raw.startsWith('http://') || raw.startsWith('https://')) {
      try {
        const parsed = new URL(raw);
        raw = parsed.pathname.replace(/^\/+/, '');
      } catch {
        // leave as-is
      }
    }
    if (tenantId && raw.startsWith('hrm-projects/') && !raw.startsWith(`hrm-projects/${tenantId}/`)) {
      throw new ForbiddenException('You are not authorized to access this attachment.');
    }
    const url = await this.s3Service.getPresignedUrl(raw, 120);
    return { url, expiresInSeconds: 120 };
  }

  async getDevDashboard(tenantId: number, employeeId: number) {
    if (!employeeId) {
      return {
        assignedProjects: 0,
        activeProjects: 0,
        totalProjects: 0,
        totalTasks: 0,
        pendingTasks: 0,
        inProgressTasks: 0,
        completedTasks: 0,
        overdueTasks: 0,
        highPriorityTasks: 0,
      };
    }

    const now = new Date();
    const [assignedProjects, tasks, openIssues, criticalIssues] = await Promise.all([
      this.prisma.hrmProject.findMany({
        where: {
          customerId: tenantId,
          deletedAt: null,
          isArchived: false,
          OR: [
            { projectManagerId: employeeId },
            { assignments: { some: { employeeId, isActive: true } } },
            { tasks: { some: { assignedEmployeeId: employeeId, deletedAt: null } } },
          ],
        },
        select: { id: true, status: true },
      }),
      this.prisma.hrmProjectTask.findMany({
        where: {
          customerId: tenantId,
          deletedAt: null,
          assignedEmployeeId: employeeId,
        },
        select: { id: true, status: true, priority: true, dueDate: true, createdById: true },
      }),
      this.prisma.hrmProjectIssue.count({
        where: {
          customerId: tenantId,
          status: { in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'REOPENED'] },
        },
      }),
      this.prisma.hrmProjectIssue.count({
        where: {
          customerId: tenantId,
          severity: 'CRITICAL',
          status: { in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'REOPENED'] },
        },
      }),
    ]);

    const activeProjects = assignedProjects.filter(
      (p) => p.status === 'ACTIVE',
    ).length;
    const pendingTasks = tasks.filter(
      (t) => String(t.status) === 'TODO' || String(t.status) === 'PENDING',
    ).length;
    const inProgressTasks = tasks.filter(
      (t) => String(t.status) === 'IN_PROGRESS',
    ).length;
    const inReviewTasks = tasks.filter(
      (t) => String(t.status) === 'IN_REVIEW' || String(t.status) === 'TESTING',
    ).length;
    const completedTasks = tasks.filter(
      (t) => String(t.status) === 'COMPLETED',
    ).length;
    const highPriorityTasks = tasks.filter(
      (t) => String(t.priority) === 'HIGH' || String(t.priority) === 'CRITICAL',
    ).length;
    const overdueTasks = tasks.filter(
      (t) =>
        t.dueDate != null &&
        new Date(t.dueDate).getTime() < now.getTime() &&
        String(t.status) !== 'COMPLETED',
    ).length;

    return {
      assignedProjects: assignedProjects.length,
      activeProjects: activeProjects || assignedProjects.length,
      totalProjects: assignedProjects.length,
      totalTasks: tasks.length,
      pendingTasks,
      inProgressTasks,
      inReviewTasks,
      completedTasks,
      overdueTasks,
      highPriorityTasks,
      openIssues,
      criticalIssues,
    };
  }

  async listDevTeamMembers(tenantId: number) {
    const employees = await this.prisma.employee.findMany({
      where: { customerId: tenantId, status: 'ACTIVE' },
      include: {
        department: { select: { id: true, name: true, code: true } },
        designation: { select: { id: true, name: true, code: true } },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });
    return employees
      .filter((e) => isDevelopmentDepartmentRecord(e.department))
      .map((e) => ({
        id: e.id,
        employeeCode: e.employeeCode,
        firstName: e.firstName,
        lastName: e.lastName,
        name: `${e.firstName} ${e.lastName}`.trim(),
        designation: e.designation?.name ?? null,
      }));
  }

  private isLeadOrManager(user: any, devEmployee?: any): boolean {
    if (this.isManagerOrAdmin(user)) return true;
    const desig = String(
      devEmployee?.designation?.name || devEmployee?.designation?.code || '',
    ).toUpperCase();
    return ['LEAD', 'HEAD', 'MANAGER', 'ARCHITECT'].some((k) => desig.includes(k));
  }

  async createDevTask(
    tenantId: number,
    dto: CreateProjectTaskDto,
    user: any,
    devEmployee: any,
  ) {
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: dto.projectId, customerId: tenantId, deletedAt: null },
    });
    if (!project) throw new NotFoundException('Project not found.');

    const canAssignOthers = this.isLeadOrManager(user, devEmployee);
    const targetEmployeeId = dto.assignedEmployeeId ?? devEmployee?.id ?? null;

    if (
      targetEmployeeId &&
      targetEmployeeId !== devEmployee?.id &&
      !canAssignOthers
    ) {
      throw new ForbiddenException(
        'Only Technical Leads or Managers can assign tasks to other developers.',
      );
    }

    if (targetEmployeeId) {
      const target = await this.prisma.employee.findFirst({
        where: { id: targetEmployeeId, customerId: tenantId, status: 'ACTIVE' },
        include: { department: { select: { name: true, code: true } } },
      });
      if (!target || !isDevelopmentDepartmentRecord(target.department)) {
        throw new ForbiddenException(
          'Tasks can only be assigned to active Development Department employees.',
        );
      }
    }

    const initialStatus =
      dto.status ||
      (targetEmployeeId ? HrmProjectTaskStatus.ASSIGNED : HrmProjectTaskStatus.TODO);

    const task = await this.prisma.hrmProjectTask.create({
      data: {
        customerId: tenantId,
        projectId: dto.projectId,
        milestoneId: dto.milestoneId || null,
        title: dto.title.trim(),
        description: dto.description?.trim() || null,
        assignedEmployeeId: targetEmployeeId,
        reviewerEmployeeId: dto.reviewerEmployeeId || null,
        technologyId: dto.technologyId || null,
        taskType: dto.taskType || 'BACKEND_DEVELOPMENT',
        priority: dto.priority || 'MEDIUM',
        startDate: dto.startDate ? new Date(dto.startDate) : null,
        dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
        estimatedHours: dto.estimatedHours ?? null,
        status: initialStatus,
        completionPercent:
          initialStatus === HrmProjectTaskStatus.COMPLETED
            ? 100
            : dto.completionPercent ?? 0,
        attachments: dto.attachments || [],
        source: dto.source || 'DEV_APP',
        category: dto.category || 'DEVELOPMENT',
        notes: dto.notes?.trim() || null,
        relatedIssueId: dto.relatedIssueId || null,
        createdById: Number(user?.id) || devEmployee?.id || null,
        assignedById: targetEmployeeId
          ? Number(user?.id) || devEmployee?.id || null
          : null,
        completedAt:
          initialStatus === HrmProjectTaskStatus.COMPLETED ? new Date() : null,
      },
      include: {
        assignedEmployee: {
          select: { id: true, firstName: true, lastName: true, userId: true },
        },
      },
    });

    if (targetEmployeeId && devEmployee?.id) {
      await this.prisma.hrmProjectTaskAssignmentHistory.create({
        data: {
          customerId: tenantId,
          taskId: task.id,
          previousAssigneeId: null,
          newAssigneeId: targetEmployeeId,
          transferredById: devEmployee.id,
          action: 'ASSIGNED',
          reason: 'Initial task assignment',
          status: 'COMPLETED',
        },
      });
    }

    await this.recalculateProjectProgress(dto.projectId);

    const actorLabel =
      [devEmployee?.firstName, devEmployee?.lastName].filter(Boolean).join(' ').trim() ||
      user?.email ||
      'Developer';
    await this.prisma.hrmProjectAuditLog.create({
      data: {
        projectId: dto.projectId,
        actorUserId: Number(user?.id) || null,
        actorLabel,
        action: 'TASK_CREATED',
        details: { taskId: task.id, title: task.title, source: 'DEV_APP' },
      },
    });

    if (task.assignedEmployee?.userId) {
      await this.notifyUser(
        task.assignedEmployee.userId,
        `New Development Task: ${task.title}`,
        `Assigned on ${project.name} (${project.code})${task.dueDate ? `, due ${task.dueDate.toISOString().slice(0, 10)}` : ''}.`,
      );
    }

    return this.getTaskById(tenantId, task.id, user);
  }

  async convertIssueToTask(
    tenantId: number,
    issueId: number,
    body: any,
    user: any,
    devEmployee: any,
  ) {
    if (!this.isLeadOrManager(user, devEmployee)) {
      throw new ForbiddenException(
        'Only Technical Leads or Managers can convert issues into tasks.',
      );
    }

    const issue = await this.getIssueById(tenantId, issueId, user);
    const assignedEmployeeId = body?.assignedEmployeeId
      ? Number(body.assignedEmployeeId)
      : issue.assignedToId || null;

    if (assignedEmployeeId) {
      const target = await this.prisma.employee.findFirst({
        where: { id: assignedEmployeeId, customerId: tenantId, status: 'ACTIVE' },
        include: { department: { select: { name: true, code: true } } },
      });
      if (!target || !isDevelopmentDepartmentRecord(target.department)) {
        throw new ForbiddenException(
          'Tasks can only be assigned to active Development Department employees.',
        );
      }
    }

    const actorLabel =
      [devEmployee?.firstName, devEmployee?.lastName].filter(Boolean).join(' ').trim() ||
      user?.email ||
      'Lead';

    const task = await this.prisma.$transaction(async (tx) => {
      const created = await tx.hrmProjectTask.create({
        data: {
          customerId: tenantId,
          projectId: issue.projectId,
          title: String(body?.title || issue.title).trim(),
          description: body?.description || issue.description || null,
          assignedEmployeeId,
          priority: (body?.priority || issue.priority || 'MEDIUM') as any,
          dueDate: body?.dueDate ? new Date(body.dueDate) : null,
          status: assignedEmployeeId
            ? HrmProjectTaskStatus.ASSIGNED
            : HrmProjectTaskStatus.TODO,
          source: 'DEV_APP',
          category:
            issue.issueType === 'NEW_FEATURE_REQUEST'
              ? 'NEW_FEATURE'
              : 'BUG_FIX',
          notes: body?.notes || issue.notes || null,
          relatedIssueId: issue.id,
          createdById: Number(user?.id) || devEmployee?.id || null,
        },
        include: {
          assignedEmployee: { select: { id: true, userId: true } },
        },
      });

      await tx.hrmProjectIssue.update({
        where: { id: issue.id },
        data: {
          status: assignedEmployeeId ? 'ASSIGNED' : 'IN_PROGRESS',
          assignedToId: assignedEmployeeId ?? issue.assignedToId,
        },
      });

      await tx.hrmProjectAuditLog.create({
        data: {
          projectId: issue.projectId,
          actorUserId: Number(user?.id) || null,
          actorLabel,
          action: 'ISSUE_CONVERTED_TO_TASK',
          details: { issueId: issue.id, taskId: created.id, title: created.title },
        },
      });

      return created;
    });

    await this.recalculateProjectProgress(issue.projectId);

    if (task.assignedEmployee?.userId) {
      await this.notifyUser(
        task.assignedEmployee.userId,
        `Issue Converted to Task: ${task.title}`,
        `Issue #${issue.id} was converted into a task on ${issue.project?.name ?? 'project'}.`,
      );
    }

    return this.getTaskById(tenantId, task.id, user);
  }

  async assignDevTask(
    tenantId: number,
    taskId: number,
    body: any,
    user: any,
    devEmployee: any,
  ) {
    const newAssigneeId = Number(body?.assignedEmployeeId || body?.newAssigneeId);
    if (!newAssigneeId) {
      throw new BadRequestException('Target developer is required.');
    }

    const existing = await this.prisma.hrmProjectTask.findFirst({
      where: { id: taskId, customerId: tenantId, deletedAt: null },
      include: { project: { select: { id: true, name: true, code: true } } },
    });
    if (!existing) throw new NotFoundException('Task not found.');

    const canAssign =
      this.isLeadOrManager(user, devEmployee) ||
      existing.createdById === Number(user?.id);
    if (!canAssign) {
      throw new ForbiddenException(
        'Only Technical Leads, Managers, or the task creator can assign this task.',
      );
    }

    const target = await this.prisma.employee.findFirst({
      where: { id: newAssigneeId, customerId: tenantId, status: 'ACTIVE' },
      include: { department: { select: { name: true, code: true } } },
    });
    if (!target || !isDevelopmentDepartmentRecord(target.department)) {
      throw new ForbiddenException(
        'Tasks can only be assigned to active Development Department employees.',
      );
    }

    const actorLabel =
      [devEmployee?.firstName, devEmployee?.lastName].filter(Boolean).join(' ').trim() ||
      user?.email ||
      'Developer';

    await this.prisma.$transaction(async (tx) => {
      await tx.hrmProjectTask.update({
        where: { id: taskId },
        data: {
          assignedEmployeeId: newAssigneeId,
          assignedById:
            existing.assignedById ?? (Number(user?.id) || devEmployee?.id || null),
          status:
            existing.status === HrmProjectTaskStatus.TODO
              ? HrmProjectTaskStatus.ASSIGNED
              : existing.status,
        },
      });

      await tx.hrmProjectTaskAssignmentHistory.create({
        data: {
          customerId: tenantId,
          taskId,
          previousAssigneeId: existing.assignedEmployeeId ?? null,
          newAssigneeId,
          transferredById: devEmployee.id,
          action: 'ASSIGNED',
          reason: body?.reason?.trim() || 'Assigned task',
          notes: body?.notes?.trim() || null,
          status: 'COMPLETED',
        },
      });

      await tx.hrmProjectAuditLog.create({
        data: {
          projectId: existing.projectId,
          actorUserId: Number(user?.id) || null,
          actorLabel,
          action: 'TASK_ASSIGNED',
          details: {
            taskId,
            previousAssigneeId: existing.assignedEmployeeId,
            newAssigneeId,
          },
        },
      });
    });

    if (target.userId) {
      await this.notifyUser(
        target.userId,
        `Task Assigned: ${existing.title}`,
        `${actorLabel} assigned "${existing.title}" on ${existing.project.name} to you.`,
      );
    }

    return this.getTaskById(tenantId, taskId, user);
  }

  async transferDevTask(
    tenantId: number,
    taskId: number,
    body: any,
    user: any,
    devEmployee: any,
  ) {
    const newAssigneeId = Number(body?.newAssigneeId || body?.assignedEmployeeId);
    const reason = String(body?.reason || '').trim();
    if (!newAssigneeId) {
      throw new BadRequestException('Please select a developer to transfer to.');
    }
    if (!reason) {
      throw new BadRequestException('Transfer reason is required.');
    }

    const existing = await this.prisma.hrmProjectTask.findFirst({
      where: { id: taskId, customerId: tenantId, deletedAt: null },
      include: {
        project: { select: { id: true, name: true, code: true } },
        assignedEmployee: {
          select: { id: true, firstName: true, lastName: true, userId: true },
        },
      },
    });
    if (!existing) throw new NotFoundException('Task not found.');

    const isAllowed =
      existing.assignedEmployeeId === devEmployee?.id ||
      this.isLeadOrManager(user, devEmployee);
    if (!isAllowed) {
      throw new ForbiddenException(
        'Only the current assignee or a Technical Lead/Manager can transfer this task.',
      );
    }

    if (existing.assignedEmployeeId === newAssigneeId) {
      throw new BadRequestException(
        'Task is already assigned to this developer.',
      );
    }

    const target = await this.prisma.employee.findFirst({
      where: { id: newAssigneeId, customerId: tenantId, status: 'ACTIVE' },
      include: { department: { select: { name: true, code: true } } },
    });
    if (!target || !isDevelopmentDepartmentRecord(target.department)) {
      throw new ForbiddenException(
        'Tasks can only be transferred to active Development Department employees.',
      );
    }

    const actorLabel =
      [devEmployee?.firstName, devEmployee?.lastName].filter(Boolean).join(' ').trim() ||
      user?.email ||
      'Developer';
    const targetName = `${target.firstName} ${target.lastName}`.trim();

    await this.prisma.$transaction(async (tx) => {
      await tx.hrmProjectTask.update({
        where: { id: taskId },
        data: {
          assignedEmployeeId: newAssigneeId,
          // Preserve original createdById and assignedById!
          assignedById: existing.assignedById ?? existing.createdById ?? null,
          status:
            existing.status === HrmProjectTaskStatus.TODO
              ? HrmProjectTaskStatus.ASSIGNED
              : existing.status,
        },
      });

      await tx.hrmProjectTaskAssignmentHistory.create({
        data: {
          customerId: tenantId,
          taskId,
          previousAssigneeId: existing.assignedEmployeeId ?? null,
          newAssigneeId,
          transferredById: devEmployee.id,
          action: 'TRANSFERRED',
          reason,
          notes: body?.notes?.trim() || null,
          status: 'COMPLETED',
        },
      });

      await tx.hrmProjectAuditLog.create({
        data: {
          projectId: existing.projectId,
          actorUserId: Number(user?.id) || null,
          actorLabel,
          action: 'TASK_TRANSFERRED',
          details: {
            taskId,
            previousAssigneeId: existing.assignedEmployeeId,
            newAssigneeId,
            reason,
          },
        },
      });
    });

    // Deduplicated notifications to new assignee, previous assignee, and creator/assigner
    const notifiedUserIds = new Set<number>();
    const actorUserId = Number(user?.id) || null;
    if (actorUserId) notifiedUserIds.add(actorUserId);

    if (target.userId && !notifiedUserIds.has(target.userId)) {
      notifiedUserIds.add(target.userId);
      await this.notifyUser(
        target.userId,
        `Task Transferred to You: ${existing.title}`,
        `${actorLabel} transferred "${existing.title}" (${existing.project.name}) to you. Reason: ${reason}`,
      );
    }

    if (
      existing.assignedEmployee?.userId &&
      !notifiedUserIds.has(existing.assignedEmployee.userId)
    ) {
      notifiedUserIds.add(existing.assignedEmployee.userId);
      await this.notifyUser(
        existing.assignedEmployee.userId,
        `Task Transferred: ${existing.title}`,
        `"${existing.title}" was transferred to ${targetName} by ${actorLabel}.`,
      );
    }

    const creatorOrAssignerUserId =
      existing.createdById || existing.assignedById || null;
    if (
      creatorOrAssignerUserId &&
      !notifiedUserIds.has(creatorOrAssignerUserId)
    ) {
      notifiedUserIds.add(creatorOrAssignerUserId);
      await this.notifyUser(
        creatorOrAssignerUserId,
        `Task Assignment Updated: ${existing.title}`,
        `${actorLabel} transferred "${existing.title}" to ${targetName}. Reason: ${reason}`,
      );
    }

    return this.getTaskById(tenantId, taskId, user);
  }

  async getTaskAssignmentHistory(tenantId: number, taskId: number, user: any) {
    const task = await this.getTaskById(tenantId, taskId, user);
    return task.assignmentHistory || [];
  }

  async assignDevIssue(
    tenantId: number,
    issueId: number,
    body: any,
    user: any,
    devEmployee: any,
  ) {
    if (!this.isLeadOrManager(user, devEmployee)) {
      throw new ForbiddenException(
        'Only Technical Leads or Managers can assign issues.',
      );
    }

    const newAssigneeId = Number(body?.assignedToId || body?.newAssigneeId);
    if (!newAssigneeId) {
      throw new BadRequestException('Please select a developer to assign.');
    }

    const existing = await this.getIssueById(tenantId, issueId, user);
    const target = await this.prisma.employee.findFirst({
      where: { id: newAssigneeId, customerId: tenantId, status: 'ACTIVE' },
      include: { department: { select: { name: true, code: true } } },
    });
    if (!target || !isDevelopmentDepartmentRecord(target.department)) {
      throw new ForbiddenException(
        'Issues can only be assigned to active Development Department employees.',
      );
    }

    const actorLabel =
      [devEmployee?.firstName, devEmployee?.lastName].filter(Boolean).join(' ').trim() ||
      user?.email ||
      'Lead';
    const nextStatus = existing.status === 'OPEN' ? 'ASSIGNED' : existing.status;

    await this.prisma.$transaction(async (tx) => {
      await tx.hrmProjectIssue.update({
        where: { id: issueId },
        data: {
          assignedToId: newAssigneeId,
          status: nextStatus as any,
          dueDate: body?.dueDate ? new Date(body.dueDate) : existing.dueDate,
        },
      });

      await tx.hrmProjectIssueAssignmentHistory.create({
        data: {
          customerId: tenantId,
          issueId,
          previousAssigneeId: existing.assignedToId ?? null,
          newAssigneeId,
          assignedById: devEmployee.id,
          reason: body?.reason?.trim() || null,
          notes: body?.notes?.trim() || null,
          dueDate: body?.dueDate ? new Date(body.dueDate) : null,
        },
      });

      if (nextStatus !== existing.status) {
        await tx.hrmProjectIssueStatusHistory.create({
          data: {
            customerId: tenantId,
            issueId,
            fromStatus: existing.status,
            toStatus: nextStatus,
            changedById: devEmployee.id,
            changedByName: actorLabel,
            notes: body?.notes?.trim() || 'Issue assigned',
          },
        });
      }

      await tx.hrmProjectAuditLog.create({
        data: {
          projectId: existing.projectId,
          actorUserId: Number(user?.id) || null,
          actorLabel,
          action: 'ISSUE_ASSIGNED',
          details: {
            issueId,
            previousAssigneeId: existing.assignedToId,
            newAssigneeId,
          },
        },
      });
    });

    const notified = new Set<number>();
    if (user?.id) notified.add(Number(user.id));

    if (target.userId && !notified.has(target.userId)) {
      notified.add(target.userId);
      await this.notifyUser(
        target.userId,
        `Issue Assigned: #${issueId} ${existing.title}`,
        `${actorLabel} assigned issue #${issueId} on ${existing.project?.name ?? 'project'} to you.`,
      );
    }

    if (existing.reportedById) {
      const reporter = await this.prisma.employee.findUnique({
        where: { id: existing.reportedById },
        select: { userId: true },
      });
      if (reporter?.userId && !notified.has(reporter.userId)) {
        notified.add(reporter.userId);
        await this.notifyUser(
          reporter.userId,
          `Issue #${issueId} Assigned`,
          `Your reported issue "${existing.title}" was assigned to ${target.firstName} ${target.lastName}.`,
        );
      }
    }

    return this.getIssueById(tenantId, issueId, user);
  }

  async updateDevIssueStatus(
    tenantId: number,
    issueId: number,
    body: any,
    user: any,
    devEmployee: any,
  ) {
    const nextStatus = String(body?.status || '').trim().toUpperCase();
    if (!nextStatus) throw new BadRequestException('Status is required.');

    const existing = await this.getIssueById(tenantId, issueId, user);
    const desig = String(
      devEmployee?.designation?.name || devEmployee?.designation?.code || '',
    ).toUpperCase();
    const isLeadOrQa =
      this.isLeadOrManager(user, devEmployee) ||
      desig.includes('QA') ||
      desig.includes('TEST');

    if ((nextStatus === 'CLOSED' || nextStatus === 'REOPENED') && !isLeadOrQa) {
      throw new ForbiddenException(
        'Only QA, Technical Leads, or Managers can close or reopen an issue.',
      );
    }

    const actorLabel =
      [devEmployee?.firstName, devEmployee?.lastName].filter(Boolean).join(' ').trim() ||
      user?.email ||
      'Developer';

    await this.prisma.$transaction(async (tx) => {
      await tx.hrmProjectIssue.update({
        where: { id: issueId },
        data: {
          status: nextStatus as any,
          resolutionNotes:
            body?.resolutionNotes !== undefined
              ? body.resolutionNotes
              : existing.resolutionNotes,
          resolvedAt:
            ['FIXED', 'CLOSED'].includes(nextStatus) && !existing.resolvedAt
              ? new Date()
              : nextStatus === 'REOPENED'
                ? null
                : existing.resolvedAt,
        },
      });

      await tx.hrmProjectIssueStatusHistory.create({
        data: {
          customerId: tenantId,
          issueId,
          fromStatus: existing.status,
          toStatus: nextStatus,
          changedById: devEmployee?.id || Number(user?.id) || null,
          changedByName: actorLabel,
          notes: body?.notes?.trim() || body?.resolutionNotes?.trim() || null,
        },
      });

      await tx.hrmProjectAuditLog.create({
        data: {
          projectId: existing.projectId,
          actorUserId: Number(user?.id) || null,
          actorLabel,
          action: 'ISSUE_STATUS_CHANGED',
          details: { issueId, fromStatus: existing.status, toStatus: nextStatus },
        },
      });
    });

    if (existing.reportedById) {
      const reporter = await this.prisma.employee.findUnique({
        where: { id: existing.reportedById },
        select: { userId: true },
      });
      if (reporter?.userId && reporter.userId !== Number(user?.id)) {
        await this.notifyUser(
          reporter.userId,
          `Issue #${issueId} ${nextStatus.replace(/_/g, ' ')}`,
          `"${existing.title}" status changed to ${nextStatus.replace(/_/g, ' ')}.`,
        );
      }
    }

    return this.getIssueById(tenantId, issueId, user);
  }

  async reviewFeatureRequest(
    tenantId: number,
    issueId: number,
    body: any,
    user: any,
    devEmployee: any,
  ) {
    if (!this.isLeadOrManager(user, devEmployee)) {
      throw new ForbiddenException(
        'Only Technical Leads or Managers can approve or reject feature requests.',
      );
    }
    const decision = String(body?.decision || '').trim().toUpperCase();
    if (!['APPROVED', 'REJECTED', 'PENDING'].includes(decision)) {
      throw new BadRequestException('Decision must be APPROVED, REJECTED, or PENDING.');
    }

    const existing = await this.getIssueById(tenantId, issueId, user);
    const updated = await this.prisma.hrmProjectIssue.update({
      where: { id: issueId },
      data: {
        featureApprovalStatus: decision,
        featureApprovedById: devEmployee?.id || Number(user?.id) || null,
        featureApprovedAt: decision === 'APPROVED' ? new Date() : null,
        featureRejectionReason:
          decision === 'REJECTED' ? body?.reason?.trim() || null : null,
      },
    });

    if (existing.reportedById) {
      const reporter = await this.prisma.employee.findUnique({
        where: { id: existing.reportedById },
        select: { userId: true },
      });
      if (reporter?.userId && reporter.userId !== Number(user?.id)) {
        await this.notifyUser(
          reporter.userId,
          `Feature Request ${decision}: #${issueId}`,
          `"${existing.title}" was ${decision.toLowerCase()}.`,
        );
      }
    }

    return updated;
  }

  async addTaskAttachments(
    tenantId: number,
    taskId: number,
    body: any,
    user: any,
  ) {
    const existing = await this.getTaskById(tenantId, taskId, user);
    const incoming = Array.isArray(body?.attachments)
      ? body.attachments
      : body?.attachment
        ? [body.attachment]
        : [];
    if (!incoming.length) {
      throw new BadRequestException('At least one attachment is required.');
    }
    const currentList = Array.isArray(existing.attachments) ? existing.attachments : [];
    const nextList = [...currentList, ...incoming];
    const updated = await this.prisma.hrmProjectTask.update({
      where: { id: taskId },
      data: { attachments: nextList },
    });
    return { success: true, attachments: updated.attachments };
  }

  async addIssueAttachments(
    tenantId: number,
    issueId: number,
    body: any,
    user: any,
  ) {
    const existing = await this.getIssueById(tenantId, issueId, user);
    const incoming = Array.isArray(body?.attachments)
      ? body.attachments
      : body?.attachment
        ? [body.attachment]
        : [];
    if (!incoming.length) {
      throw new BadRequestException('At least one attachment is required.');
    }

    const currentList = Array.isArray(existing.attachmentsJson)
      ? existing.attachmentsJson
      : [];
    const nextList = [...currentList, ...incoming];

    await this.prisma.hrmProjectIssue.update({
      where: { id: issueId },
      data: { attachmentsJson: nextList },
    });

    return this.getIssueById(tenantId, issueId, user);
  }

  async getIssueHistory(tenantId: number, issueId: number, user: any) {
    const issue = await this.getIssueById(tenantId, issueId, user);
    return {
      assignmentHistory: (issue as any).assignmentHistory || [],
      statusHistory: (issue as any).statusHistory || [],
    };
  }

  async getIssueRelatedTasks(tenantId: number, issueId: number, user: any) {
    const issue = await this.getIssueById(tenantId, issueId, user);
    return {
      relatedTask: issue.relatedTask ?? null,
      convertedTasks: issue.convertedTasks ?? [],
    };
  }

  private isDevRelevantNotification(notification: any): boolean {
    const rawType = String(notification?.type || '')
      .trim()
      .toUpperCase();
    const title = String(notification?.title || '')
      .trim()
      .toLowerCase();

    const excludedKeywords = [
      'PRODUCTION',
      'SHOOT',
      'CREATIVE',
      'CONTENT_CALENDAR',
      'REEL',
      'LEAD',
      'WHATSAPP',
      'COUPON',
      'HOPKID',
      'POS',
      'INVOICE',
      'PAYMENT',
      'SUBSCRIPTION',
      'IVR',
      'TELEPHONY',
      'CAMPAIGN',
      'DATA_CAPTURE',
      'DELETION_REQUEST',
    ];
    if (excludedKeywords.some((kw) => rawType.includes(kw))) {
      return false;
    }

    const nonDevTitlePrefixes = [
      'new lead',
      'lead ',
      'whatsapp',
      'shoot ',
      'creative ',
      'content calendar',
      'hopkid',
      'coupon ',
    ];
    if (nonDevTitlePrefixes.some((prefix) => title.startsWith(prefix))) {
      return false;
    }

    const allowedKeywords = [
      'PROJECT',
      'TASK',
      'DEV',
      'ISSUE',
      'BUG',
      'DEADLINE',
      'EXPIRY',
      'REVIEW',
      'ANNOUNCEMENT',
      'ATTENDANCE',
      'LEAVE',
      'OVERTIME',
      'EXPENSE',
      'SALARY',
      'PAYSLIP',
      'HRM',
      'GENERAL',
      'SYSTEM',
    ];
    return !rawType || allowedKeywords.some((kw) => rawType.includes(kw));
  }

  async getDevNotifications(
    tenantId: number,
    userId: number,
    page = 1,
    limit = 30,
  ) {
    if (!this.notificationService) {
      return {
        data: [],
        items: [],
        unreadCount: 0,
        pagination: { page: 1, pageSize: limit, total: 0, totalPages: 1 },
        meta: { page: 1, limit, total: 0, totalPages: 1 },
      };
    }

    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 30));

    const res: any = await this.notificationService.findAll(
      tenantId,
      userId,
      false,
      1,
      200,
    );
    const rawItems: any[] = Array.isArray(res)
      ? res
      : Array.isArray(res?.items)
        ? res.items
        : Array.isArray(res?.data)
          ? res.data
          : [];

    const filtered = rawItems.filter((item) =>
      this.isDevRelevantNotification(item),
    );
    const unreadCount = filtered.filter((item) => !item?.isRead).length;
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / safeLimit));
    const start = (safePage - 1) * safeLimit;
    const paged = filtered.slice(start, start + safeLimit);

    return {
      data: paged,
      items: paged,
      unreadCount,
      pagination: {
        page: safePage,
        pageSize: safeLimit,
        total,
        totalPages,
      },
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages,
      },
    };
  }

  async markDevNotificationRead(
    notificationId: number,
    tenantId: number,
    userId: number,
  ) {
    if (!this.notificationService) return { success: true };
    return this.notificationService.markAsRead(
      notificationId,
      tenantId,
      userId,
    );
  }

  async markAllDevNotificationsRead(tenantId: number, userId: number) {
    if (!this.notificationService) return { success: true };
    return this.notificationService.markAllAsRead(tenantId, userId);
  }
}
