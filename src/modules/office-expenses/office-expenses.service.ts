import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  OfficeExpenseAllocationMethod,
  OfficeExpenseAllocationScope,
  OfficeExpenseConfigStatus,
  OfficeExpenseFrequency,
  OfficeExpenseStatus,
  OfficeExpenseType,
} from '@prisma/client';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../s3/s3.service';
import { NotificationService } from '../notification/notification.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { isUserSuperAdmin } from '../../common/utils/role.util';
import {
  ApproveOfficeExpenseDto,
  CancelOfficeExpenseDto,
  CreateOfficeExpenseCategoryDto,
  CreateOfficeExpenseDto,
  CreateRecurringOfficeExpenseDto,
  PayOfficeExpenseDto,
  ProjectAllocationItemDto,
  QueryOfficeExpensesDto,
  RejectOfficeExpenseDto,
  UpdateExpenseAllocationsDto,
  UpdateOfficeExpenseDto,
  UpdateRecurringOfficeExpenseDto,
} from './dto/office-expense.dto';

const DEFAULT_FIXED_CATEGORIES = [
  'Rent',
  'Electricity',
  'Internet',
  'Telephone',
  'Software Subscription',
  'Maintenance',
  'Security',
  'Cleaning',
  'Other Fixed Expenses',
];

const DEFAULT_REGULAR_CATEGORIES = [
  'Stationery',
  'Travel',
  'Food',
  'Courier',
  'Repairs',
  'Equipment',
  'Meetings',
  'Miscellaneous',
];

@Injectable()
export class OfficeExpensesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OfficeExpensesService.name);
  private schedulerTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly s3Service?: S3Service,
    @Optional() private readonly notificationService?: NotificationService,
    @Optional() private readonly auditLogService?: AuditLogService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    // Run recurring occurrence check every 12 hours
    this.schedulerTimer = setInterval(() => {
      this.runRecurringScheduler().catch((err) =>
        this.logger.warn(`[OFFICE_EXPENSE_SCHEDULER] Error: ${err?.message}`),
      );
    }, 12 * 60 * 60 * 1000);
    this.schedulerTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  private isApprover(user: any): boolean {
    if (!user) return false;
    if (isUserSuperAdmin(user)) return true;
    const role = String(user?.role || '').toUpperCase();
    const roleType = String(user?.roleType || '').toUpperCase();
    const roles: string[] = Array.isArray(user?.roles)
      ? user.roles.map((r: any) => String(typeof r === 'string' ? r : r?.name || r?.type || '').toUpperCase())
      : [];
    const approverRoles = new Set(['SUPER_ADMIN', 'SUPER ADMINISTRATOR', 'ADMIN', 'COMPANY_ADMIN', 'HR_ADMIN', 'FINANCE_ADMIN']);
    return approverRoles.has(role) || approverRoles.has(roleType) || roles.some((r) => approverRoles.has(r));
  }

  private actorLabel(user: any): string {
    if (!user) return 'System';
    const full = `${user.firstName || ''} ${user.lastName || ''}`.trim();
    return full || user.email || `User #${user.id}`;
  }

  private toMoney(value: any): number {
    if (value == null) return 0;
    const num = Number(value);
    return Number.isFinite(num) ? Math.round(num * 100) / 100 : 0;
  }

  computeNextDueDate(from: Date, frequency: OfficeExpenseFrequency | string): Date {
    const d = new Date(from);
    switch (frequency) {
      case 'MONTHLY':
        d.setMonth(d.getMonth() + 1);
        break;
      case 'QUARTERLY':
        d.setMonth(d.getMonth() + 3);
        break;
      case 'HALF_YEARLY':
        d.setMonth(d.getMonth() + 6);
        break;
      case 'YEARLY':
        d.setFullYear(d.getFullYear() + 1);
        break;
      default:
        d.setMonth(d.getMonth() + 1);
    }
    return d;
  }

  computePeriodKey(date: Date, frequency: OfficeExpenseFrequency | string): string {
    const d = new Date(date);
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + 1;
    switch (frequency) {
      case 'MONTHLY':
        return `${y}-${String(m).padStart(2, '0')}`;
      case 'QUARTERLY':
        return `${y}-Q${Math.ceil(m / 3)}`;
      case 'HALF_YEARLY':
        return `${y}-H${m <= 6 ? 1 : 2}`;
      case 'YEARLY':
        return `${y}`;
      default:
        return `${y}-${String(m).padStart(2, '0')}`;
    }
  }

  async ensureDefaultCategories(tenantId: number) {
    const existing = await this.prisma.officeExpenseCategory.count({
      where: { customerId: tenantId },
    });
    if (existing > 0) return;

    const data = [
      ...DEFAULT_FIXED_CATEGORIES.map((name) => ({
        customerId: tenantId,
        name,
        expenseType: OfficeExpenseType.FIXED,
        isDefault: true,
        isActive: true,
      })),
      ...DEFAULT_REGULAR_CATEGORIES.map((name) => ({
        customerId: tenantId,
        name,
        expenseType: OfficeExpenseType.REGULAR,
        isDefault: true,
        isActive: true,
      })),
    ];

    await this.prisma.officeExpenseCategory.createMany({
      data,
      skipDuplicates: true,
    });
  }

  async listCategories(tenantId: number, expenseType?: OfficeExpenseType) {
    await this.ensureDefaultCategories(tenantId);
    return this.prisma.officeExpenseCategory.findMany({
      where: {
        customerId: tenantId,
        isActive: true,
        ...(expenseType ? { expenseType } : {}),
      },
      orderBy: [{ expenseType: 'asc' }, { isDefault: 'desc' }, { name: 'asc' }],
    });
  }

  async createCategory(tenantId: number, dto: CreateOfficeExpenseCategoryDto, user: any) {
    if (!this.isApprover(user)) {
      throw new ForbiddenException('Only authorized Admins can manage expense categories.');
    }
    const name = dto.name.trim();
    const dup = await this.prisma.officeExpenseCategory.findFirst({
      where: {
        customerId: tenantId,
        expenseType: dto.expenseType as OfficeExpenseType,
        name: { equals: name, mode: 'insensitive' },
      },
    });
    if (dup) {
      throw new ConflictException(`Category "${name}" already exists for ${dto.expenseType} expenses.`);
    }
    return this.prisma.officeExpenseCategory.create({
      data: {
        customerId: tenantId,
        name,
        expenseType: dto.expenseType as OfficeExpenseType,
        description: dto.description?.trim() || null,
        isDefault: false,
        isActive: true,
      },
    });
  }

  private async notifyAdmins(tenantId: number, title: string, message: string, link = '/admin/hrm/office-expenses') {
    if (!this.notificationService || typeof (this.notificationService as any).createNotification !== 'function') {
      return;
    }
    try {
      const admins = await this.prisma.user.findMany({
        where: {
          customerId: tenantId,
          deletedAt: null,
          isActive: true,
          userRoles: {
            some: {
              role: {
                type: { in: ['SUPER_ADMIN', 'ADMIN', 'COMPANY_ADMIN', 'HR_ADMIN'] as any },
              },
            },
          },
        },
        select: { id: true },
        take: 25,
      });
      await Promise.all(
        admins.map((admin) =>
          (this.notificationService as any).createNotification({
            userId: admin.id,
            customerId: tenantId,
            title,
            message,
            type: 'HRM_OFFICE_EXPENSE',
            link,
          }),
        ),
      );
    } catch (err: any) {
      this.logger.warn(`[OFFICE_EXPENSE_NOTIFY] Failed: ${err?.message}`);
    }
  }

  private async presignAttachment(url?: string | null): Promise<string | null> {
    if (!url) return null;
    if (!this.s3Service) return url;
    try {
      return (await this.s3Service.getPresignedUrl(url)) || url;
    } catch {
      return url;
    }
  }

  async uploadAttachment(tenantId: number, file?: Express.Multer.File) {
    if (!file) throw new BadRequestException('Please select a receipt or invoice file.');
    const allowed = [
      'image/jpeg',
      'image/jpg',
      'image/png',
      'image/webp',
      'application/pdf',
    ];
    if (!allowed.includes(file.mimetype)) {
      throw new BadRequestException('Only JPG, PNG, WebP, or PDF receipts are allowed.');
    }
    if (!this.s3Service) {
      throw new BadRequestException('File storage service is not configured.');
    }
    const folder = `office-expenses/${tenantId}`;
    // uploadFile() only accepts images; PDFs go to private storage as an s3key reference.
    const storedUrl =
      file.mimetype === 'application/pdf'
        ? (await this.s3Service.uploadPrivatePdfFile(file, folder)).fileUrl
        : (await this.s3Service.uploadFile(file, folder)).imageUrl;
    const signedUrl = await this.presignAttachment(storedUrl);
    return {
      url: storedUrl,
      previewUrl: signedUrl,
      name: file.originalname,
    };
  }

  // ==========================================
  // Recurring Fixed Expense Configs & Occurrences
  // ==========================================

  async listRecurringConfigs(tenantId: number, user: any) {
    const where: any = { customerId: tenantId, deletedAt: null };
    if (!this.isApprover(user) && user?.id) {
      where.createdById = user.id;
    }
    const items = await this.prisma.recurringOfficeExpense.findMany({
      where,
      include: { category: true },
      orderBy: [{ status: 'asc' }, { nextDueDate: 'asc' }],
    });
    return items.map((item) => ({
      ...item,
      amount: this.toMoney(item.amount),
    }));
  }

  async createRecurringConfig(tenantId: number, dto: CreateRecurringOfficeExpenseDto, user: any) {
    await this.ensureDefaultCategories(tenantId);
    const category = await this.prisma.officeExpenseCategory.findFirst({
      where: { id: dto.categoryId, customerId: tenantId },
    });
    if (!category) throw new NotFoundException('Expense category not found.');

    const startDate = new Date(dto.startDate);
    const config = await this.prisma.recurringOfficeExpense.create({
      data: {
        customerId: tenantId,
        branchId: dto.branchId || null,
        projectId: dto.projectId || null,
        categoryId: dto.categoryId,
        title: dto.title.trim(),
        description: dto.description?.trim() || null,
        vendorName: dto.vendorName?.trim() || null,
        amount: dto.amount,
        frequency: dto.frequency as OfficeExpenseFrequency,
        startDate,
        nextDueDate: startDate,
        paymentMethod: dto.paymentMethod?.trim() || null,
        status: OfficeExpenseConfigStatus.ACTIVE,
        notes: dto.notes?.trim() || null,
        attachmentUrl: dto.attachmentUrl?.trim() || null,
        attachmentName: dto.attachmentName?.trim() || null,
        createdById: user?.id || null,
      },
      include: { category: true },
    });

    // Generate initial occurrence if startDate is due (<= today + 7 days)
    const horizon = new Date();
    horizon.setDate(horizon.getDate() + 7);
    if (startDate <= horizon) {
      await this.generateOccurrenceForConfig(config.id, user);
    }

    const refreshed = await this.prisma.recurringOfficeExpense.findUnique({
      where: { id: config.id },
      include: { category: true },
    });
    return { ...refreshed, amount: this.toMoney(refreshed?.amount) };
  }

  async updateRecurringConfig(
    tenantId: number,
    configId: number,
    dto: UpdateRecurringOfficeExpenseDto,
    user: any,
  ) {
    const existing = await this.prisma.recurringOfficeExpense.findFirst({
      where: { id: configId, customerId: tenantId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Recurring expense configuration not found.');
    if (!this.isApprover(user) && existing.createdById !== user?.id) {
      throw new ForbiddenException('You do not have permission to edit this recurring expense.');
    }

    const updated = await this.prisma.recurringOfficeExpense.update({
      where: { id: existing.id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
        ...(dto.categoryId !== undefined ? { categoryId: dto.categoryId } : {}),
        ...(dto.branchId !== undefined ? { branchId: dto.branchId || null } : {}),
        ...(dto.projectId !== undefined ? { projectId: dto.projectId || null } : {}),
        ...(dto.description !== undefined ? { description: dto.description?.trim() || null } : {}),
        ...(dto.vendorName !== undefined ? { vendorName: dto.vendorName?.trim() || null } : {}),
        ...(dto.amount !== undefined ? { amount: dto.amount } : {}),
        ...(dto.frequency !== undefined ? { frequency: dto.frequency as OfficeExpenseFrequency } : {}),
        ...(dto.nextDueDate !== undefined ? { nextDueDate: new Date(dto.nextDueDate) } : {}),
        ...(dto.paymentMethod !== undefined ? { paymentMethod: dto.paymentMethod?.trim() || null } : {}),
        ...(dto.status !== undefined ? { status: dto.status as OfficeExpenseConfigStatus } : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes?.trim() || null } : {}),
        ...(dto.attachmentUrl !== undefined ? { attachmentUrl: dto.attachmentUrl?.trim() || null } : {}),
        ...(dto.attachmentName !== undefined ? { attachmentName: dto.attachmentName?.trim() || null } : {}),
      },
      include: { category: true },
    });

    return { ...updated, amount: this.toMoney(updated.amount) };
  }

  async generateOccurrenceForConfig(configId: number, user?: any) {
    const config = await this.prisma.recurringOfficeExpense.findFirst({
      where: { id: configId, deletedAt: null },
    });
    if (!config) throw new NotFoundException('Recurring expense configuration not found.');
    if (config.status !== OfficeExpenseConfigStatus.ACTIVE) {
      throw new BadRequestException(`Recurring expense is ${config.status}; cannot generate occurrence.`);
    }

    const dueDate = new Date(config.nextDueDate);
    const periodKey = this.computePeriodKey(dueDate, config.frequency);

    const existing = await this.prisma.officeExpense.findFirst({
      where: { recurringConfigId: config.id, periodKey, deletedAt: null },
    });
    if (existing) {
      return {
        created: false,
        duplicatePrevented: true,
        expense: { ...existing, amount: this.toMoney(existing.amount) },
      };
    }

    const nextDue = this.computeNextDueDate(dueDate, config.frequency);

    const created = await this.prisma.$transaction(async (tx) => {
      const expense = await tx.officeExpense.create({
        data: {
          customerId: config.customerId,
          branchId: config.branchId,
          projectId: config.projectId || null,
          categoryId: config.categoryId,
          recurringConfigId: config.id,
          periodKey,
          expenseType: OfficeExpenseType.FIXED,
          title: config.title,
          description: config.description,
          vendorName: config.vendorName,
          amount: config.amount,
          expenseDate: dueDate,
          dueDate,
          status: OfficeExpenseStatus.PENDING_APPROVAL,
          paymentMethod: config.paymentMethod,
          attachmentUrl: config.attachmentUrl,
          attachmentName: config.attachmentName,
          notes: config.notes,
          submittedAt: new Date(),
          createdById: user?.id || config.createdById,
        },
        include: { category: true },
      });

      await tx.officeExpenseAuditLog.create({
        data: {
          expenseId: expense.id,
          action: 'OCCURRENCE_GENERATED',
          previousStatus: null,
          newStatus: OfficeExpenseStatus.PENDING_APPROVAL,
          actorUserId: user?.id || null,
          actorLabel: this.actorLabel(user),
          referenceId: periodKey,
          notes: `Generated recurring ${config.frequency} occurrence for ${periodKey}.`,
        },
      });

      await tx.recurringOfficeExpense.update({
        where: { id: config.id },
        data: { nextDueDate: nextDue },
      });

      return expense;
    });

    await this.notifyAdmins(
      config.customerId,
      'Recurring Office Expense Due',
      `${config.title} (₹${this.toMoney(config.amount).toLocaleString('en-IN')}) is due on ${dueDate.toISOString().slice(0, 10)}.`,
    );

    return {
      created: true,
      duplicatePrevented: false,
      expense: { ...created, amount: this.toMoney(created.amount) },
    };
  }

  async runRecurringScheduler(tenantId?: number) {
    const horizon = new Date();
    horizon.setDate(horizon.getDate() + 3);
    const configs = await this.prisma.recurringOfficeExpense.findMany({
      where: {
        ...(tenantId ? { customerId: tenantId } : {}),
        status: OfficeExpenseConfigStatus.ACTIVE,
        deletedAt: null,
        nextDueDate: { lte: horizon },
      },
      take: 200,
    });

    let generated = 0;
    let skipped = 0;
    for (const cfg of configs) {
      try {
        const res = await this.generateOccurrenceForConfig(cfg.id);
        if (res.created) generated++;
        else skipped++;
      } catch {
        skipped++;
      }
    }

    // Check overdue unpaid fixed expenses and notify admins
    const now = new Date();
    const overdue = await this.prisma.officeExpense.findMany({
      where: {
        ...(tenantId ? { customerId: tenantId } : {}),
        expenseType: OfficeExpenseType.FIXED,
        deletedAt: null,
        dueDate: { lt: now },
        status: { in: [OfficeExpenseStatus.PENDING_APPROVAL, OfficeExpenseStatus.APPROVED] },
      },
      take: 50,
    });
    if (overdue.length > 0 && tenantId) {
      await this.notifyAdmins(
        tenantId,
        'Overdue Office Expenses',
        `${overdue.length} fixed office expense(s) are past their due date and awaiting approval/payment.`,
      );
    }

    return { processedConfigs: configs.length, generated, skipped, overdueCount: overdue.length };
  }

  // ==========================================
  // Expenses CRUD, Approval, Payment & Audit
  // ==========================================

  private buildExpenseWhere(tenantId: number, query: QueryOfficeExpensesDto, user: any) {
    const where: any = { customerId: tenantId, deletedAt: null };
    if (!this.isApprover(user) && user?.id) {
      where.createdById = user.id;
    }
    if (query.expenseType) where.expenseType = query.expenseType;
    if (query.categoryId) where.categoryId = query.categoryId;
    if (query.projectId) where.projectId = query.projectId;
    if (query.status) where.status = query.status;
    if (query.createdById && this.isApprover(user)) where.createdById = query.createdById;
    if (query.paymentMethod?.trim()) {
      where.paymentMethod = { contains: query.paymentMethod.trim(), mode: 'insensitive' };
    }
    if (query.vendor?.trim()) {
      where.vendorName = { contains: query.vendor.trim(), mode: 'insensitive' };
    }

    if (query.month && query.year) {
      const start = new Date(Date.UTC(query.year, query.month - 1, 1));
      const end = new Date(Date.UTC(query.year, query.month, 0, 23, 59, 59, 999));
      where.expenseDate = { gte: start, lte: end };
    } else if (query.year) {
      const start = new Date(Date.UTC(query.year, 0, 1));
      const end = new Date(Date.UTC(query.year, 11, 31, 23, 59, 59, 999));
      where.expenseDate = { gte: start, lte: end };
    } else if (query.dateFrom || query.dateTo) {
      where.expenseDate = {};
      if (query.dateFrom) where.expenseDate.gte = new Date(query.dateFrom);
      if (query.dateTo) {
        const end = new Date(query.dateTo);
        end.setHours(23, 59, 59, 999);
        where.expenseDate.lte = end;
      }
    }

    if (query.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { title: { contains: s, mode: 'insensitive' } },
        { vendorName: { contains: s, mode: 'insensitive' } },
        { description: { contains: s, mode: 'insensitive' } },
        { paymentReference: { contains: s, mode: 'insensitive' } },
      ];
    }
    return where;
  }

  async listExpenses(tenantId: number, query: QueryOfficeExpensesDto, user: any) {
    await this.ensureDefaultCategories(tenantId);
    const page = query.page || 1;
    const limit = query.limit || 20;
    const where = this.buildExpenseWhere(tenantId, query, user);

    const [total, items] = await Promise.all([
      this.prisma.officeExpense.count({ where }),
      this.prisma.officeExpense.findMany({
        where,
        include: {
          category: true,
          project: { select: { id: true, name: true, code: true } },
          projectAllocations: {
            include: { project: { select: { id: true, name: true, code: true } } },
          },
          recurringConfig: { select: { id: true, frequency: true, status: true, nextDueDate: true } },
        },
        orderBy: [{ expenseDate: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const data = await Promise.all(
      items.map(async (item) => ({
        ...item,
        amount: this.toMoney(item.amount),
        paidAmount: item.paidAmount != null ? this.toMoney(item.paidAmount) : null,
        attachmentPreviewUrl: await this.presignAttachment(item.attachmentUrl),
      })),
    );

    return {
      data,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  async getExpenseById(tenantId: number, expenseId: number, user: any) {
    const expense = await this.prisma.officeExpense.findFirst({
      where: { id: expenseId, customerId: tenantId, deletedAt: null },
      include: {
        category: true,
        project: { select: { id: true, name: true, code: true } },
        projectAllocations: {
          include: { project: { select: { id: true, name: true, code: true } } },
        },
        recurringConfig: true,
        auditLogs: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!expense) throw new NotFoundException('Office expense not found.');
    if (!this.isApprover(user) && expense.createdById !== user?.id) {
      throw new ForbiddenException('You do not have permission to view this office expense.');
    }
    return {
      ...expense,
      amount: this.toMoney(expense.amount),
      paidAmount: expense.paidAmount != null ? this.toMoney(expense.paidAmount) : null,
      attachmentPreviewUrl: await this.presignAttachment(expense.attachmentUrl),
    };
  }

  private async resolveAllocations(
    tx: any,
    tenantId: number,
    amount: number,
    scope: OfficeExpenseAllocationScope,
    method?: OfficeExpenseAllocationMethod | null,
    directProjectId?: number | null,
    allocationsInput?: ProjectAllocationItemDto[],
  ): Promise<{
    projectId: number | null;
    allocationScope: OfficeExpenseAllocationScope;
    allocationMethod: OfficeExpenseAllocationMethod | null;
    rows: Array<{ projectId: number; allocationPercent: number | null; allocatedAmount: number }>;
  }> {
    if (scope === OfficeExpenseAllocationScope.UNALLOCATED) {
      return {
        projectId: null,
        allocationScope: scope,
        allocationMethod: null,
        rows: [],
      };
    }

    if (scope === OfficeExpenseAllocationScope.PROJECT_SPECIFIC) {
      if (!directProjectId) {
        throw new BadRequestException('Project selection is required for PROJECT_SPECIFIC expenses.');
      }
      const proj = await tx.hrmProject.findFirst({
        where: { id: directProjectId, customerId: tenantId, deletedAt: null },
        select: { id: true },
      });
      if (!proj) throw new NotFoundException('Selected project not found.');
      return {
        projectId: proj.id,
        allocationScope: scope,
        allocationMethod: null,
        rows: [],
      };
    }

    // Common expense across ALL_PROJECTS or SELECTED_PROJECTS
    const effectiveMethod = method || OfficeExpenseAllocationMethod.EQUAL;
    let targetProjectIds: number[] = [];

    if (scope === OfficeExpenseAllocationScope.ALL_PROJECTS) {
      const allProjects = await tx.hrmProject.findMany({
        where: {
          customerId: tenantId,
          deletedAt: null,
          isArchived: false,
          status: { notIn: ['CANCELLED'] },
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      targetProjectIds = allProjects.map((p: any) => p.id);
      if (targetProjectIds.length === 0) {
        throw new BadRequestException('No active projects found for ALL_PROJECTS allocation.');
      }
    } else {
      const inputIds = Array.from(new Set((allocationsInput || []).map((a) => Number(a.projectId)).filter((id) => id > 0)));
      if (inputIds.length === 0) {
        throw new BadRequestException('Select at least one project for SELECTED_PROJECTS allocation.');
      }
      const validProjects = await tx.hrmProject.findMany({
        where: { id: { in: inputIds }, customerId: tenantId, deletedAt: null },
        select: { id: true },
      });
      if (validProjects.length !== inputIds.length) {
        throw new BadRequestException('One or more selected projects do not exist in this tenant.');
      }
      targetProjectIds = inputIds;
    }

    const totalPaise = Math.round(Number(amount) * 100);
    const inputMap = new Map<number, ProjectAllocationItemDto>();
    for (const item of allocationsInput || []) {
      inputMap.set(Number(item.projectId), item);
    }

    if (effectiveMethod === OfficeExpenseAllocationMethod.EQUAL) {
      const n = targetProjectIds.length;
      const basePaise = Math.floor(totalPaise / n);
      const remainder = totalPaise % n;
      const basePct = Math.round((10000 / n)) / 100;
      const rows = targetProjectIds.map((pid, idx) => {
        const paise = basePaise + (idx < remainder ? 1 : 0);
        return {
          projectId: pid,
          allocationPercent: idx === n - 1 ? Math.round((100 - basePct * (n - 1)) * 100) / 100 : basePct,
          allocatedAmount: Math.round(paise) / 100,
        };
      });
      return { projectId: null, allocationScope: scope, allocationMethod: effectiveMethod, rows };
    }

    if (effectiveMethod === OfficeExpenseAllocationMethod.PERCENTAGE) {
      const pctItems = targetProjectIds.map((pid) => ({
        projectId: pid,
        pct: Number(inputMap.get(pid)?.allocationPercent ?? 0),
      }));
      const pctSum = pctItems.reduce((acc, x) => acc + x.pct, 0);
      if (Math.abs(pctSum - 100) > 0.01) {
        throw new BadRequestException(`Allocation percentages must total exactly 100% (received ${pctSum.toFixed(2)}%).`);
      }
      let assignedPaise = 0;
      const rows = pctItems.map((item, idx) => {
        const paise =
          idx === pctItems.length - 1
            ? totalPaise - assignedPaise
            : Math.round((totalPaise * item.pct) / 100);
        assignedPaise += paise;
        return {
          projectId: item.projectId,
          allocationPercent: Math.round(item.pct * 100) / 100,
          allocatedAmount: paise / 100,
        };
      });
      return { projectId: null, allocationScope: scope, allocationMethod: effectiveMethod, rows };
    }

    // CUSTOM_AMOUNT
    const amtItems = targetProjectIds.map((pid) => ({
      projectId: pid,
      paise: Math.round(Number(inputMap.get(pid)?.allocatedAmount ?? 0) * 100),
    }));
    const paiseSum = amtItems.reduce((acc, x) => acc + x.paise, 0);
    if (Math.abs(paiseSum - totalPaise) > 1) {
      throw new BadRequestException(
        `Custom allocation amounts (${(paiseSum / 100).toFixed(2)}) must equal expense amount (${(totalPaise / 100).toFixed(2)}).`,
      );
    }
    // Reconcile 1-paise rounding if needed on last item
    const diff = totalPaise - paiseSum;
    const rows = amtItems.map((item, idx) => {
      const finalPaise = idx === amtItems.length - 1 ? item.paise + diff : item.paise;
      const amt = finalPaise / 100;
      const pct = totalPaise > 0 ? Math.round(((finalPaise / totalPaise) * 100) * 100) / 100 : 0;
      return {
        projectId: item.projectId,
        allocationPercent: pct,
        allocatedAmount: amt,
      };
    });
    return { projectId: null, allocationScope: scope, allocationMethod: effectiveMethod, rows };
  }

  async createExpense(tenantId: number, dto: CreateOfficeExpenseDto, user: any) {
    await this.ensureDefaultCategories(tenantId);
    const category = await this.prisma.officeExpenseCategory.findFirst({
      where: { id: dto.categoryId, customerId: tenantId },
    });
    if (!category) throw new NotFoundException('Expense category not found.');

    const initialStatus = dto.submitImmediately
      ? OfficeExpenseStatus.PENDING_APPROVAL
      : OfficeExpenseStatus.DRAFT;

    const expenseDate = new Date(dto.expenseDate);
    const dueDate = dto.dueDate ? new Date(dto.dueDate) : null;

    const requestedScope: OfficeExpenseAllocationScope =
      (dto.allocationScope as OfficeExpenseAllocationScope) ||
      (dto.projectId
        ? OfficeExpenseAllocationScope.PROJECT_SPECIFIC
        : OfficeExpenseAllocationScope.UNALLOCATED);

    const created = await this.prisma.$transaction(async (tx) => {
      const alloc = await this.resolveAllocations(
        tx,
        tenantId,
        dto.amount,
        requestedScope,
        dto.allocationMethod as OfficeExpenseAllocationMethod,
        dto.projectId,
        dto.allocations,
      );

      const expense = await tx.officeExpense.create({
        data: {
          customerId: tenantId,
          branchId: dto.branchId || null,
          projectId: alloc.projectId,
          allocationScope: alloc.allocationScope,
          allocationMethod: alloc.allocationMethod,
          categoryId: dto.categoryId,
          expenseType: dto.expenseType as OfficeExpenseType,
          title: dto.title.trim(),
          description: dto.description?.trim() || null,
          vendorName: dto.vendorName?.trim() || null,
          amount: dto.amount,
          expenseDate,
          dueDate,
          status: initialStatus,
          paymentMethod: dto.paymentMethod?.trim() || null,
          paidByName: dto.paidByName?.trim() || null,
          attachmentUrl: dto.attachmentUrl?.trim() || null,
          attachmentName: dto.attachmentName?.trim() || null,
          notes: dto.notes?.trim() || null,
          submittedAt: dto.submitImmediately ? new Date() : null,
          createdById: user?.id || null,
        },
        include: { category: true },
      });

      if (alloc.rows.length > 0) {
        await tx.officeExpenseProjectAllocation.createMany({
          data: alloc.rows.map((r) => ({
            expenseId: expense.id,
            projectId: r.projectId,
            allocationPercent: r.allocationPercent,
            allocatedAmount: r.allocatedAmount,
          })),
        });
      }

      await tx.officeExpenseAuditLog.create({
        data: {
          expenseId: expense.id,
          action: dto.submitImmediately ? 'SUBMITTED' : 'CREATED',
          previousStatus: null,
          newStatus: initialStatus,
          actorUserId: user?.id || null,
          actorLabel: this.actorLabel(user),
          notes: dto.submitImmediately
            ? `Created (${alloc.allocationScope}) and submitted for approval.`
            : `Created (${alloc.allocationScope}) as draft.`,
        },
      });
      return expense;
    });

    if (dto.submitImmediately) {
      await this.notifyAdmins(
        tenantId,
        'New Office Expense Submitted',
        `${this.actorLabel(user)} submitted "${created.title}" (₹${this.toMoney(created.amount).toLocaleString('en-IN')}) for approval.`,
      );
    }

    return this.getExpenseById(tenantId, created.id, user);
  }

  async updateExpense(tenantId: number, expenseId: number, dto: UpdateOfficeExpenseDto, user: any) {
    const existing = await this.prisma.officeExpense.findFirst({
      where: { id: expenseId, customerId: tenantId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Office expense not found.');
    if (!this.isApprover(user) && existing.createdById !== user?.id) {
      throw new ForbiddenException('You do not have permission to edit this expense.');
    }
    if (existing.status === OfficeExpenseStatus.PAID) {
      throw new BadRequestException('Paid expenses cannot be modified.');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.officeExpense.update({
        where: { id: existing.id },
        data: {
          ...(dto.categoryId !== undefined ? { categoryId: dto.categoryId } : {}),
          ...(dto.branchId !== undefined ? { branchId: dto.branchId || null } : {}),
          ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
          ...(dto.description !== undefined ? { description: dto.description?.trim() || null } : {}),
          ...(dto.vendorName !== undefined ? { vendorName: dto.vendorName?.trim() || null } : {}),
          ...(dto.amount !== undefined ? { amount: dto.amount } : {}),
          ...(dto.expenseDate !== undefined ? { expenseDate: new Date(dto.expenseDate) } : {}),
          ...(dto.dueDate !== undefined ? { dueDate: dto.dueDate ? new Date(dto.dueDate) : null } : {}),
          ...(dto.paymentMethod !== undefined ? { paymentMethod: dto.paymentMethod?.trim() || null } : {}),
          ...(dto.paidByName !== undefined ? { paidByName: dto.paidByName?.trim() || null } : {}),
          ...(dto.attachmentUrl !== undefined ? { attachmentUrl: dto.attachmentUrl?.trim() || null } : {}),
          ...(dto.attachmentName !== undefined ? { attachmentName: dto.attachmentName?.trim() || null } : {}),
          ...(dto.notes !== undefined ? { notes: dto.notes?.trim() || null } : {}),
        },
      });
      await tx.officeExpenseAuditLog.create({
        data: {
          expenseId: existing.id,
          action: 'UPDATED',
          previousStatus: existing.status,
          newStatus: existing.status,
          actorUserId: user?.id || null,
          actorLabel: this.actorLabel(user),
          notes: 'Updated expense details.',
        },
      });
    });

    return this.getExpenseById(tenantId, existing.id, user);
  }

  async submitExpense(tenantId: number, expenseId: number, user: any) {
    const existing = await this.prisma.officeExpense.findFirst({
      where: { id: expenseId, customerId: tenantId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Office expense not found.');
    if (!this.isApprover(user) && existing.createdById !== user?.id) {
      throw new ForbiddenException('You do not have permission to submit this expense.');
    }
    if (![OfficeExpenseStatus.DRAFT, OfficeExpenseStatus.REJECTED].includes(existing.status as any)) {
      throw new BadRequestException(`Cannot submit expense from status ${existing.status}.`);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.officeExpense.update({
        where: { id: existing.id },
        data: {
          status: OfficeExpenseStatus.PENDING_APPROVAL,
          submittedAt: new Date(),
          rejectionReason: null,
        },
      });
      await tx.officeExpenseAuditLog.create({
        data: {
          expenseId: existing.id,
          action: 'SUBMITTED',
          previousStatus: existing.status,
          newStatus: OfficeExpenseStatus.PENDING_APPROVAL,
          actorUserId: user?.id || null,
          actorLabel: this.actorLabel(user),
          notes: 'Submitted for admin approval.',
        },
      });
    });

    await this.notifyAdmins(
      tenantId,
      'Office Expense Pending Approval',
      `"${existing.title}" (₹${this.toMoney(existing.amount).toLocaleString('en-IN')}) was submitted for approval.`,
    );

    return this.getExpenseById(tenantId, existing.id, user);
  }

  async approveExpense(tenantId: number, expenseId: number, dto: ApproveOfficeExpenseDto, user: any) {
    if (!this.isApprover(user)) {
      throw new ForbiddenException('Only authorized Admins can approve office expenses.');
    }
    const existing = await this.prisma.officeExpense.findFirst({
      where: { id: expenseId, customerId: tenantId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Office expense not found.');
    if (existing.status !== OfficeExpenseStatus.PENDING_APPROVAL) {
      throw new BadRequestException(`Expense must be PENDING_APPROVAL to approve (current: ${existing.status}).`);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.officeExpense.update({
        where: { id: existing.id },
        data: {
          status: OfficeExpenseStatus.APPROVED,
          approvedById: user.id,
          approvedAt: new Date(),
        },
      });
      await tx.officeExpenseAuditLog.create({
        data: {
          expenseId: existing.id,
          action: 'APPROVED',
          previousStatus: existing.status,
          newStatus: OfficeExpenseStatus.APPROVED,
          actorUserId: user.id,
          actorLabel: this.actorLabel(user),
          notes: dto.notes?.trim() || 'Approved by Admin.',
        },
      });
    });

    await this.notifyAdmins(
      tenantId,
      'Office Expense Approved',
      `"${existing.title}" (₹${this.toMoney(existing.amount).toLocaleString('en-IN')}) has been approved.`,
    );

    return this.getExpenseById(tenantId, existing.id, user);
  }

  async rejectExpense(tenantId: number, expenseId: number, dto: RejectOfficeExpenseDto, user: any) {
    if (!this.isApprover(user)) {
      throw new ForbiddenException('Only authorized Admins can reject office expenses.');
    }
    if (!dto?.reason?.trim()) {
      throw new BadRequestException('Rejection reason is required.');
    }
    const existing = await this.prisma.officeExpense.findFirst({
      where: { id: expenseId, customerId: tenantId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Office expense not found.');
    if (existing.status !== OfficeExpenseStatus.PENDING_APPROVAL) {
      throw new BadRequestException(`Expense must be PENDING_APPROVAL to reject (current: ${existing.status}).`);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.officeExpense.update({
        where: { id: existing.id },
        data: {
          status: OfficeExpenseStatus.REJECTED,
          rejectedById: user.id,
          rejectedAt: new Date(),
          rejectionReason: dto.reason.trim(),
        },
      });
      await tx.officeExpenseAuditLog.create({
        data: {
          expenseId: existing.id,
          action: 'REJECTED',
          previousStatus: existing.status,
          newStatus: OfficeExpenseStatus.REJECTED,
          actorUserId: user.id,
          actorLabel: this.actorLabel(user),
          notes: dto.reason.trim(),
        },
      });
    });

    await this.notifyAdmins(
      tenantId,
      'Office Expense Rejected',
      `"${existing.title}" was rejected: ${dto.reason.trim()}`,
    );

    return this.getExpenseById(tenantId, existing.id, user);
  }

  async payExpense(tenantId: number, expenseId: number, dto: PayOfficeExpenseDto, user: any) {
    if (!this.isApprover(user)) {
      throw new ForbiddenException('Only authorized Admins can record office expense payments.');
    }
    const existing = await this.prisma.officeExpense.findFirst({
      where: { id: expenseId, customerId: tenantId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Office expense not found.');
    if (existing.status === OfficeExpenseStatus.PAID) {
      throw new ConflictException('Payment has already been recorded for this expense.');
    }
    if (existing.status !== OfficeExpenseStatus.APPROVED) {
      throw new BadRequestException(`Only APPROVED expenses can be marked as paid (current: ${existing.status}).`);
    }

    const paidAmount = dto.paidAmount ?? this.toMoney(existing.amount);
    const paidAt = dto.paidAt ? new Date(dto.paidAt) : new Date();

    await this.prisma.$transaction(async (tx) => {
      const result = await tx.officeExpense.updateMany({
        where: { id: existing.id, status: OfficeExpenseStatus.APPROVED },
        data: {
          status: OfficeExpenseStatus.PAID,
          paymentMethod: dto.paymentMethod.trim(),
          paymentReference: dto.paymentReference.trim(),
          paidAmount,
          paidAt,
          paidByUserId: user.id,
          ...(dto.paidByName?.trim() ? { paidByName: dto.paidByName.trim() } : {}),
        },
      });
      if (result.count !== 1) {
        throw new ConflictException('Expense payment was already recorded concurrently.');
      }
      await tx.officeExpenseAuditLog.create({
        data: {
          expenseId: existing.id,
          action: 'PAID',
          previousStatus: OfficeExpenseStatus.APPROVED,
          newStatus: OfficeExpenseStatus.PAID,
          actorUserId: user.id,
          actorLabel: this.actorLabel(user),
          referenceId: dto.paymentReference.trim(),
          notes: dto.notes?.trim() || `Paid ₹${paidAmount} via ${dto.paymentMethod.trim()} (Ref: ${dto.paymentReference.trim()})`,
        },
      });
    });

    return this.getExpenseById(tenantId, existing.id, user);
  }

  async cancelExpense(tenantId: number, expenseId: number, dto: CancelOfficeExpenseDto, user: any) {
    const existing = await this.prisma.officeExpense.findFirst({
      where: { id: expenseId, customerId: tenantId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Office expense not found.');
    if (!this.isApprover(user) && existing.createdById !== user?.id) {
      throw new ForbiddenException('You do not have permission to cancel this expense.');
    }
    if (existing.status === OfficeExpenseStatus.PAID) {
      throw new BadRequestException('Paid expenses cannot be cancelled or deleted.');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.officeExpense.update({
        where: { id: existing.id },
        data: { status: OfficeExpenseStatus.CANCELLED },
      });
      await tx.officeExpenseAuditLog.create({
        data: {
          expenseId: existing.id,
          action: 'CANCELLED',
          previousStatus: existing.status,
          newStatus: OfficeExpenseStatus.CANCELLED,
          actorUserId: user?.id || null,
          actorLabel: this.actorLabel(user),
          notes: dto.reason?.trim() || 'Expense cancelled.',
        },
      });
    });

    return this.getExpenseById(tenantId, existing.id, user);
  }

  // ==========================================
  // Dashboard, Reports & Exports
  // ==========================================

  async getDashboard(tenantId: number, query: QueryOfficeExpensesDto, user: any) {
    await this.ensureDefaultCategories(tenantId);
    const where = this.buildExpenseWhere(tenantId, query, user);
    const rows = await this.prisma.officeExpense.findMany({
      where,
      include: { category: true },
    });

    const now = new Date();
    const curYear = now.getUTCFullYear();
    const curMonth = now.getUTCMonth();

    let totalExpenses = 0;
    let currentMonthExpenses = 0;
    let fixedExpenses = 0;
    let regularExpenses = 0;
    let pendingExpenses = 0;
    let approvedExpenses = 0;
    let paidExpenses = 0;
    let rejectedExpenses = 0;

    const trendMap = new Map<string, { month: string; fixed: number; regular: number; total: number }>();
    const categoryMap = new Map<string, { category: string; type: string; amount: number; count: number }>();

    for (const r of rows) {
      if (r.status === OfficeExpenseStatus.CANCELLED) continue;
      const amt = this.toMoney(r.amount);
      totalExpenses += amt;

      const d = new Date(r.expenseDate);
      if (d.getUTCFullYear() === curYear && d.getUTCMonth() === curMonth) {
        currentMonthExpenses += amt;
      }

      if (r.expenseType === OfficeExpenseType.FIXED) fixedExpenses += amt;
      else regularExpenses += amt;

      if (r.status === OfficeExpenseStatus.PENDING_APPROVAL) pendingExpenses += amt;
      else if (r.status === OfficeExpenseStatus.APPROVED) approvedExpenses += amt;
      else if (r.status === OfficeExpenseStatus.PAID) paidExpenses += this.toMoney(r.paidAmount ?? r.amount);
      else if (r.status === OfficeExpenseStatus.REJECTED) rejectedExpenses += amt;

      const monthKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const trendEntry = trendMap.get(monthKey) || { month: monthKey, fixed: 0, regular: 0, total: 0 };
      if (r.expenseType === OfficeExpenseType.FIXED) trendEntry.fixed += amt;
      else trendEntry.regular += amt;
      trendEntry.total += amt;
      trendMap.set(monthKey, trendEntry);

      const catKey = `${r.expenseType}:${r.category?.name || 'Uncategorized'}`;
      const catEntry = categoryMap.get(catKey) || {
        category: r.category?.name || 'Uncategorized',
        type: r.expenseType,
        amount: 0,
        count: 0,
      };
      catEntry.amount += amt;
      catEntry.count += 1;
      categoryMap.set(catKey, catEntry);
    }

    const monthlyTrend = Array.from(trendMap.values())
      .sort((a, b) => a.month.localeCompare(b.month))
      .slice(-12);

    const overdueCount = rows.filter(
      (r) =>
        r.dueDate &&
        new Date(r.dueDate) < now &&
        [OfficeExpenseStatus.PENDING_APPROVAL, OfficeExpenseStatus.APPROVED].includes(r.status as any),
    ).length;

    return {
      summary: {
        totalExpenses: Math.round(totalExpenses * 100) / 100,
        currentMonthExpenses: Math.round(currentMonthExpenses * 100) / 100,
        fixedExpenses: Math.round(fixedExpenses * 100) / 100,
        regularExpenses: Math.round(regularExpenses * 100) / 100,
        pendingExpenses: Math.round(pendingExpenses * 100) / 100,
        approvedExpenses: Math.round(approvedExpenses * 100) / 100,
        paidExpenses: Math.round(paidExpenses * 100) / 100,
        rejectedExpenses: Math.round(rejectedExpenses * 100) / 100,
        overdueCount,
      },
      monthlyTrend,
      categoryBreakdown: Array.from(categoryMap.values()).sort((a, b) => b.amount - a.amount),
    };
  }

  async exportExpenses(
    tenantId: number,
    query: QueryOfficeExpensesDto,
    format: 'csv' | 'xlsx',
    user: any,
  ) {
    const where = this.buildExpenseWhere(tenantId, query, user);
    const rows = await this.prisma.officeExpense.findMany({
      where,
      include: { category: true },
      orderBy: [{ expenseDate: 'desc' }, { id: 'desc' }],
      take: 5000,
    });

    const headers = [
      'ID',
      'Type',
      'Title',
      'Category',
      'Vendor',
      'Amount (INR)',
      'Expense Date',
      'Due Date',
      'Status',
      'Payment Method',
      'Payment Reference',
      'Paid Amount',
      'Paid At',
      'Notes',
    ];

    const dataRows = rows.map((r) => [
      r.id,
      r.expenseType,
      r.title,
      r.category?.name || '',
      r.vendorName || '',
      this.toMoney(r.amount),
      r.expenseDate ? new Date(r.expenseDate).toISOString().slice(0, 10) : '',
      r.dueDate ? new Date(r.dueDate).toISOString().slice(0, 10) : '',
      r.status,
      r.paymentMethod || '',
      r.paymentReference || '',
      r.paidAmount != null ? this.toMoney(r.paidAmount) : '',
      r.paidAt ? new Date(r.paidAt).toISOString().slice(0, 10) : '',
      r.notes || '',
    ]);

    if (format === 'csv') {
      const escape = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const csv = [headers.map(escape).join(','), ...dataRows.map((row) => row.map(escape).join(','))].join('\n');
      return {
        filename: `office-expenses-${Date.now()}.csv`,
        contentType: 'text/csv; charset=utf-8',
        buffer: Buffer.from(csv, 'utf8'),
      };
    }

    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('Office Expenses');
    sheet.addRow(headers);
    dataRows.forEach((row) => sheet.addRow(row));
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    return {
      filename: `office-expenses-${Date.now()}.xlsx`,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer,
    };
  }

  async updateExpenseAllocations(
    tenantId: number,
    expenseId: number,
    dto: UpdateExpenseAllocationsDto,
    user: any,
  ) {
    if (!this.isApprover(user)) {
      throw new ForbiddenException('Only authorized Admins can update expense allocations.');
    }
    const existing = await this.prisma.officeExpense.findFirst({
      where: { id: expenseId, customerId: tenantId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Office expense not found.');
    if (existing.status === OfficeExpenseStatus.PAID) {
      throw new BadRequestException('Cannot modify allocations of an already PAID historical expense.');
    }
    if (existing.status === OfficeExpenseStatus.CANCELLED) {
      throw new BadRequestException('Cannot modify allocations of a CANCELLED expense.');
    }

    const amount = this.toMoney(existing.amount);
    await this.prisma.$transaction(async (tx) => {
      const alloc = await this.resolveAllocations(
        tx,
        tenantId,
        amount,
        dto.allocationScope as OfficeExpenseAllocationScope,
        dto.allocationMethod as OfficeExpenseAllocationMethod,
        dto.projectId,
        dto.allocations,
      );

      await tx.officeExpense.update({
        where: { id: existing.id },
        data: {
          projectId: alloc.projectId,
          allocationScope: alloc.allocationScope,
          allocationMethod: alloc.allocationMethod,
        },
      });

      await tx.officeExpenseProjectAllocation.deleteMany({
        where: { expenseId: existing.id },
      });

      if (alloc.rows.length > 0) {
        await tx.officeExpenseProjectAllocation.createMany({
          data: alloc.rows.map((r) => ({
            expenseId: existing.id,
            projectId: r.projectId,
            allocationPercent: r.allocationPercent,
            allocatedAmount: r.allocatedAmount,
          })),
        });
      }

      await tx.officeExpenseAuditLog.create({
        data: {
          expenseId: existing.id,
          action: 'ALLOCATION_UPDATED',
          previousStatus: existing.status,
          newStatus: existing.status,
          actorUserId: user?.id || null,
          actorLabel: this.actorLabel(user),
          notes: `Allocation updated to ${alloc.allocationScope}${alloc.allocationMethod ? ` (${alloc.allocationMethod})` : ''} across ${alloc.rows.length || (alloc.projectId ? 1 : 0)} project(s).`,
        },
      });
    });

    return this.getExpenseById(tenantId, expenseId, user);
  }

  async getCompanyReconciliationSummary(tenantId: number, user?: any) {
    if (user && !this.isApprover(user)) {
      throw new ForbiddenException('Only authorized Admins can view company-wide financial reconciliation.');
    }
    const expenses = await this.prisma.officeExpense.findMany({
      where: {
        customerId: tenantId,
        deletedAt: null,
        status: { notIn: [OfficeExpenseStatus.CANCELLED, OfficeExpenseStatus.REJECTED] },
      },
      include: {
        projectAllocations: true,
      },
    });

    let directPaise = 0;
    let allocatedCommonPaise = 0;
    let unallocatedPaise = 0;
    let totalEligiblePaise = 0;

    for (const exp of expenses) {
      const expPaise = Math.round(this.toMoney(exp.paidAmount ?? exp.amount) * 100);
      totalEligiblePaise += expPaise;

      if (
        exp.allocationScope === OfficeExpenseAllocationScope.ALL_PROJECTS ||
        exp.allocationScope === OfficeExpenseAllocationScope.SELECTED_PROJECTS
      ) {
        const allocSum = (exp.projectAllocations || []).reduce(
          (sum, a) => sum + Math.round(this.toMoney(a.allocatedAmount) * 100),
          0,
        );
        if (allocSum > 0) {
          allocatedCommonPaise += allocSum;
        } else {
          unallocatedPaise += expPaise;
        }
      } else if (
        exp.allocationScope === OfficeExpenseAllocationScope.PROJECT_SPECIFIC ||
        exp.projectId != null
      ) {
        directPaise += expPaise;
      } else {
        unallocatedPaise += expPaise;
      }
    }

    const accountedPaise = directPaise + allocatedCommonPaise + unallocatedPaise;
    const discrepancyPaise = totalEligiblePaise - accountedPaise;

    return {
      totalDirectProjectExpenses: directPaise / 100,
      totalAllocatedCommonExpenses: allocatedCommonPaise / 100,
      totalUnallocatedOfficeExpenses: unallocatedPaise / 100,
      totalEligibleOfficeExpenses: totalEligiblePaise / 100,
      reconciled: Math.abs(discrepancyPaise) <= 1,
      discrepancyAmount: discrepancyPaise / 100,
    };
  }
}
