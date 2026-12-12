import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../s3/s3.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import {
  KIDS_AUDITION_TEMPLATE_SEED,
  KIDS_AUDITION_TEMPLATE_SLUG,
} from './dynamic-forms.constants';
import { validateDynamicSubmission } from './dynamic-forms.evaluator';
import {
  AddSubmissionNoteDto,
  AssignSubmissionDto,
  CreateDynamicFormDto,
  CreateFormTemplateDto,
  CreateFromTemplateDto,
  FormFieldInputDto,
  FormSectionInputDto,
  ListFormsQueryDto,
  ListSubmissionsQueryDto,
  PublicSubmitFormDto,
  UpdateDynamicFormDto,
  UpdateSubmissionStatusDto,
} from './dto/dynamic-forms.dto';

function slugify(input: string): string {
  const base = String(input || 'form')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return base || 'form';
}

function escapeCsvCell(value: any): string {
  if (value === null || value === undefined) return '""';
  const str = Array.isArray(value)
    ? value.join('; ')
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value);
  return `"${str.replace(/"/g, '""')}"`;
}

@Injectable()
export class DynamicFormsService {
  private readonly logger = new Logger(DynamicFormsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3Service: S3Service,
    @Optional() private readonly auditLogService?: AuditLogService,
  ) {}

  private async logAudit(params: {
    userId?: number | null;
    userName?: string | null;
    customerId?: number | null;
    action: string;
    description: string;
    entityType?: string;
    entityId?: string;
    details?: any;
  }) {
    if (!this.auditLogService) return;
    try {
      await this.auditLogService.create({
        userId: params.userId ?? null,
        userName: params.userName ?? null,
        customerId: params.customerId ?? null,
        source: 'ADMIN_PANEL',
        module: 'Forms Management',
        action: params.action,
        description: params.description,
        entityType: params.entityType || 'DynamicForm',
        entityId: params.entityId,
        status: 'SUCCESS',
        details: params.details,
      });
    } catch (err: any) {
      this.logger.warn(`Audit log skipped: ${err?.message}`);
    }
  }

  private async ensureUniqueSlug(desired: string): Promise<string> {
    const base = slugify(desired);
    const existing = await this.prisma.dynamicForm.findUnique({
      where: { slug: base },
      select: { id: true },
    });
    if (!existing) return base;
    const suffix = crypto.randomBytes(3).toString('hex');
    return `${base}-${suffix}`;
  }

  private async createVersionStructure(
    tx: any,
    formId: number,
    versionNumber: number,
    payload: {
      title: string;
      description?: string | null;
      layoutMode?: string;
      settingsJson?: any;
      designJson?: any;
      createdById?: number | null;
      sections?: FormSectionInputDto[];
      fields?: FormFieldInputDto[];
    },
  ) {
    const version = await tx.dynamicFormVersion.create({
      data: {
        formId,
        versionNumber,
        title: payload.title,
        description: payload.description ?? null,
        layoutMode: payload.layoutMode || 'SINGLE_PAGE',
        settingsJson: payload.settingsJson || {},
        designJson: payload.designJson || {},
        isPublished: false,
        createdById: payload.createdById ?? null,
      },
    });

    const sectionIdByKey = new Map<string, number>();
    const sectionsInput = Array.isArray(payload.sections) ? payload.sections : [];

    for (let sIdx = 0; sIdx < sectionsInput.length; sIdx++) {
      const sec = sectionsInput[sIdx];
      const createdSec = await tx.dynamicFormSection.create({
        data: {
          versionId: version.id,
          sectionKey: sec.sectionKey || `section_${sIdx + 1}`,
          title: sec.title || `Section ${sIdx + 1}`,
          description: sec.description ?? null,
          orderIndex: sec.orderIndex ?? sIdx,
          isCollapsible: sec.isCollapsible ?? false,
          isVisible: sec.isVisible ?? true,
          conditionalLogic: sec.conditionalLogic ?? null,
          settingsJson: sec.settingsJson || {},
        },
      });
      sectionIdByKey.set(createdSec.sectionKey, createdSec.id);

      if (Array.isArray(sec.fields) && sec.fields.length > 0) {
        for (let fIdx = 0; fIdx < sec.fields.length; fIdx++) {
          const fld = sec.fields[fIdx];
          await tx.dynamicFormField.create({
            data: {
              versionId: version.id,
              sectionId: createdSec.id,
              fieldKey: fld.fieldKey,
              fieldType: fld.fieldType,
              label: fld.label,
              placeholder: fld.placeholder ?? null,
              helpText: fld.helpText ?? null,
              description: fld.description ?? null,
              isRequired: fld.isRequired ?? false,
              defaultValue: fld.defaultValue ?? null,
              optionsJson: fld.optionsJson ?? null,
              validationJson: fld.validationJson || {},
              conditionalLogic: fld.conditionalLogic ?? null,
              width: fld.width || 'full',
              orderIndex: fld.orderIndex ?? fIdx,
              isHidden: fld.isHidden ?? false,
              isReadOnly: fld.isReadOnly ?? false,
              settingsJson: fld.settingsJson || {},
            },
          });
        }
      }
    }

    if (Array.isArray(payload.fields) && payload.fields.length > 0) {
      for (let fIdx = 0; fIdx < payload.fields.length; fIdx++) {
        const fld = payload.fields[fIdx];
        const resolvedSectionId = fld.sectionKey
          ? sectionIdByKey.get(fld.sectionKey) ?? null
          : null;
        await tx.dynamicFormField.create({
          data: {
            versionId: version.id,
            sectionId: resolvedSectionId,
            fieldKey: fld.fieldKey,
            fieldType: fld.fieldType,
            label: fld.label,
            placeholder: fld.placeholder ?? null,
            helpText: fld.helpText ?? null,
            description: fld.description ?? null,
            isRequired: fld.isRequired ?? false,
            defaultValue: fld.defaultValue ?? null,
            optionsJson: fld.optionsJson ?? null,
            validationJson: fld.validationJson || {},
            conditionalLogic: fld.conditionalLogic ?? null,
            width: fld.width || 'full',
            orderIndex: fld.orderIndex ?? fIdx,
            isHidden: fld.isHidden ?? false,
            isReadOnly: fld.isReadOnly ?? false,
            settingsJson: fld.settingsJson || {},
          },
        });
      }
    }

    return version;
  }

  private async getVersionWithSchema(versionId: number) {
    return this.prisma.dynamicFormVersion.findUnique({
      where: { id: versionId },
      include: {
        sections: {
          orderBy: { orderIndex: 'asc' },
          include: {
            fields: { orderBy: { orderIndex: 'asc' } },
          },
        },
        fields: { orderBy: { orderIndex: 'asc' } },
      },
    });
  }

  async listForms(customerId: number, query: ListFormsQueryDto) {
    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit || 20)));
    const skip = (page - 1) * limit;

    const where: any = { customerId };
    if (query.status) {
      where.status = query.status.toUpperCase();
    } else if (!query.includeArchived) {
      where.status = { not: 'ARCHIVED' };
    }
    if (query.category) {
      where.category = query.category;
    }
    if (query.formType) {
      where.formType = query.formType;
    }
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { slug: { contains: q, mode: 'insensitive' } },
        { category: { contains: q, mode: 'insensitive' } },
        { formType: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.dynamicForm.findMany({
        where,
        skip,
        take: limit,
        orderBy: { updatedAt: 'desc' },
        include: {
          createdBy: {
            select: { id: true, firstName: true, lastName: true, email: true },
          },
        },
      }),
      this.prisma.dynamicForm.count({ where }),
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

  async createForm(customerId: number, userId: number | null, dto: CreateDynamicFormDto) {
    const slug = await this.ensureUniqueSlug(dto.slug || dto.name);

    const created = await this.prisma.$transaction(async (tx) => {
      const form = await tx.dynamicForm.create({
        data: {
          customerId,
          name: dto.name.trim(),
          slug,
          description: dto.description ?? null,
          category: dto.category || 'General',
          formType: dto.formType || 'General',
          status: 'DRAFT',
          layoutMode: dto.layoutMode || 'SINGLE_PAGE',
          settingsJson: dto.settingsJson || {},
          designJson: dto.designJson || {},
          createdById: userId,
          updatedById: userId,
        },
      });

      const version = await this.createVersionStructure(tx, form.id, 1, {
        title: form.name,
        description: form.description,
        layoutMode: form.layoutMode,
        settingsJson: form.settingsJson,
        designJson: form.designJson,
        createdById: userId,
        sections: dto.sections,
        fields: dto.fields,
      });

      return tx.dynamicForm.update({
        where: { id: form.id },
        data: { draftVersionId: version.id },
      });
    });

    await this.logAudit({
      userId,
      customerId,
      action: 'CREATE',
      description: `Created dynamic form "${created.name}" (${created.slug})`,
      entityId: String(created.id),
    });

    return this.getForm(customerId, created.id);
  }

  async getForm(customerId: number, formId: number) {
    const form = await this.prisma.dynamicForm.findFirst({
      where: { id: formId, customerId },
      include: {
        createdBy: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
        versions: {
          orderBy: { versionNumber: 'desc' },
          take: 10,
          select: {
            id: true,
            versionNumber: true,
            isPublished: true,
            publishedAt: true,
            createdAt: true,
          },
        },
      },
    });
    if (!form) {
      throw new NotFoundException(`Form #${formId} not found`);
    }

    const targetVersionId = form.draftVersionId || form.activeVersionId;
    const version = targetVersionId
      ? await this.getVersionWithSchema(targetVersionId)
      : null;

    return {
      ...form,
      currentVersion: version,
    };
  }

  async updateForm(
    customerId: number,
    userId: number | null,
    formId: number,
    dto: UpdateDynamicFormDto,
  ) {
    const existing = await this.prisma.dynamicForm.findFirst({
      where: { id: formId, customerId },
    });
    if (!existing) {
      throw new NotFoundException(`Form #${formId} not found`);
    }

    let nextSlug = existing.slug;
    if (dto.slug && slugify(dto.slug) !== existing.slug) {
      const candidate = slugify(dto.slug);
      const conflict = await this.prisma.dynamicForm.findFirst({
        where: { slug: candidate, id: { not: formId } },
        select: { id: true },
      });
      if (conflict) {
        throw new ConflictException(`Form slug "${candidate}" is already in use`);
      }
      nextSlug = candidate;
    }

    await this.prisma.$transaction(async (tx) => {
      const latestVersion = await tx.dynamicFormVersion.findFirst({
        where: { formId },
        orderBy: { versionNumber: 'desc' },
      });

      const nextTitle = dto.name?.trim() || existing.name;
      const nextDesc = dto.description !== undefined ? dto.description : existing.description;
      const nextLayout = dto.layoutMode || existing.layoutMode;
      const nextSettings = dto.settingsJson ?? existing.settingsJson;
      const nextDesign = dto.designJson ?? existing.designJson;

      let draftVersionId = existing.draftVersionId;

      const hasSchemaUpdate = dto.sections !== undefined || dto.fields !== undefined;

      if (hasSchemaUpdate) {
        // If there is no draft or the draft is already published, create a new version to preserve history
        const shouldCreateNewVersion =
          !latestVersion || latestVersion.isPublished || existing.activeVersionId === latestVersion.id;

        if (shouldCreateNewVersion) {
          const nextNum = (latestVersion?.versionNumber || 0) + 1;
          const newVer = await this.createVersionStructure(tx, formId, nextNum, {
            title: nextTitle,
            description: nextDesc,
            layoutMode: nextLayout,
            settingsJson: nextSettings,
            designJson: nextDesign,
            createdById: userId,
            sections: dto.sections,
            fields: dto.fields,
          });
          draftVersionId = newVer.id;
        } else {
          // Replace sections and fields in the unpublished draft version
          await tx.dynamicFormField.deleteMany({ where: { versionId: latestVersion.id } });
          await tx.dynamicFormSection.deleteMany({ where: { versionId: latestVersion.id } });
          await tx.dynamicFormVersion.delete({ where: { id: latestVersion.id } });
          const rebuilt = await this.createVersionStructure(tx, formId, latestVersion.versionNumber, {
            title: nextTitle,
            description: nextDesc,
            layoutMode: nextLayout,
            settingsJson: nextSettings,
            designJson: nextDesign,
            createdById: userId,
            sections: dto.sections,
            fields: dto.fields,
          });
          draftVersionId = rebuilt.id;
        }
      } else if (latestVersion && !latestVersion.isPublished) {
        await tx.dynamicFormVersion.update({
          where: { id: latestVersion.id },
          data: {
            title: nextTitle,
            description: nextDesc,
            layoutMode: nextLayout,
            settingsJson: nextSettings as any,
            designJson: nextDesign as any,
          },
        });
      }

      await tx.dynamicForm.update({
        where: { id: formId },
        data: {
          name: nextTitle,
          slug: nextSlug,
          description: nextDesc,
          category: dto.category ?? existing.category,
          formType: dto.formType ?? existing.formType,
          layoutMode: nextLayout,
          settingsJson: nextSettings as any,
          designJson: nextDesign as any,
          draftVersionId,
          updatedById: userId,
        },
      });
    });

    await this.logAudit({
      userId,
      customerId,
      action: 'UPDATE',
      description: `Updated dynamic form #${formId}`,
      entityId: String(formId),
    });

    return this.getForm(customerId, formId);
  }

  async publishForm(customerId: number, userId: number | null, formId: number) {
    const form = await this.prisma.dynamicForm.findFirst({
      where: { id: formId, customerId },
    });
    if (!form) throw new NotFoundException(`Form #${formId} not found`);

    const targetVersionId = form.draftVersionId || form.activeVersionId;
    if (!targetVersionId) {
      throw new BadRequestException('Form has no version to publish');
    }

    const version = await this.getVersionWithSchema(targetVersionId);
    const totalFields = (version?.sections || []).reduce(
      (sum: number, s: any) => sum + (s.fields?.length || 0),
      0,
    ) + (version?.fields?.length || 0);
    if (!version || totalFields === 0) {
      throw new BadRequestException(
        'Cannot publish an empty form. Add at least one field before publishing.',
      );
    }

    const activeSlug = form.slug?.trim()
      ? form.slug
      : await this.ensureUniqueSlug(form.name);

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.dynamicFormVersion.update({
        where: { id: targetVersionId },
        data: { isPublished: true, publishedAt: now },
      });
      await tx.dynamicForm.update({
        where: { id: formId },
        data: {
          slug: activeSlug,
          status: 'PUBLISHED',
          activeVersionId: targetVersionId,
          publishedAt: now,
          closedAt: null,
          archivedAt: null,
          updatedById: userId,
        },
      });
    });

    await this.logAudit({
      userId,
      customerId,
      action: 'PUBLISH',
      description: `Published form "${form.name}" (version #${targetVersionId})`,
      entityId: String(formId),
    });

    return this.getForm(customerId, formId);
  }

  async closeForm(customerId: number, userId: number | null, formId: number) {
    const form = await this.prisma.dynamicForm.findFirst({
      where: { id: formId, customerId },
    });
    if (!form) throw new NotFoundException(`Form #${formId} not found`);

    await this.prisma.dynamicForm.update({
      where: { id: formId },
      data: { status: 'CLOSED', closedAt: new Date(), updatedById: userId },
    });

    await this.logAudit({
      userId,
      customerId,
      action: 'CLOSE',
      description: `Closed form "${form.name}"`,
      entityId: String(formId),
    });

    return this.getForm(customerId, formId);
  }

  async archiveForm(customerId: number, userId: number | null, formId: number) {
    const form = await this.prisma.dynamicForm.findFirst({
      where: { id: formId, customerId },
    });
    if (!form) throw new NotFoundException(`Form #${formId} not found`);

    await this.prisma.dynamicForm.update({
      where: { id: formId },
      data: { status: 'ARCHIVED', archivedAt: new Date(), updatedById: userId },
    });

    return this.getForm(customerId, formId);
  }

  async restoreForm(customerId: number, userId: number | null, formId: number) {
    const form = await this.prisma.dynamicForm.findFirst({
      where: { id: formId, customerId },
    });
    if (!form) throw new NotFoundException(`Form #${formId} not found`);

    await this.prisma.dynamicForm.update({
      where: { id: formId },
      data: { status: 'DRAFT', archivedAt: null, updatedById: userId },
    });

    return this.getForm(customerId, formId);
  }

  async duplicateForm(customerId: number, userId: number | null, formId: number) {
    const source = await this.getForm(customerId, formId);
    const sections = (source.currentVersion?.sections || []).map((sec: any) => ({
      sectionKey: sec.sectionKey,
      title: sec.title,
      description: sec.description,
      orderIndex: sec.orderIndex,
      isCollapsible: sec.isCollapsible,
      isVisible: sec.isVisible,
      conditionalLogic: sec.conditionalLogic,
      settingsJson: sec.settingsJson,
      fields: (sec.fields || []).map((f: any) => ({
        fieldKey: f.fieldKey,
        fieldType: f.fieldType,
        label: f.label,
        placeholder: f.placeholder,
        helpText: f.helpText,
        description: f.description,
        isRequired: f.isRequired,
        defaultValue: f.defaultValue,
        optionsJson: f.optionsJson,
        validationJson: f.validationJson,
        conditionalLogic: f.conditionalLogic,
        width: f.width,
        orderIndex: f.orderIndex,
        isHidden: f.isHidden,
        isReadOnly: f.isReadOnly,
        settingsJson: f.settingsJson,
      })),
    }));

    return this.createForm(customerId, userId, {
      name: `${source.name} (Copy)`,
      description: source.description || undefined,
      category: source.category,
      formType: source.formType,
      layoutMode: source.layoutMode,
      settingsJson: (source.settingsJson as any) || {},
      designJson: (source.designJson as any) || {},
      sections,
    });
  }

  async deleteForm(customerId: number, userId: number | null, formId: number) {
    const form = await this.prisma.dynamicForm.findFirst({
      where: { id: formId, customerId },
    });
    if (!form) throw new NotFoundException(`Form #${formId} not found`);

    await this.prisma.dynamicForm.delete({ where: { id: formId } });
    await this.logAudit({
      userId,
      customerId,
      action: 'DELETE',
      description: `Deleted dynamic form "${form.name}"`,
      entityId: String(formId),
    });
    return { deleted: true, id: formId };
  }

  // -------------------------------------------------------------------------
  // Templates
  // -------------------------------------------------------------------------

  async ensureSystemTemplates() {
    const existing = await this.prisma.dynamicFormTemplate.findUnique({
      where: { slug: KIDS_AUDITION_TEMPLATE_SLUG },
    });
    if (!existing) {
      await this.prisma.dynamicFormTemplate.create({
        data: {
          slug: KIDS_AUDITION_TEMPLATE_SEED.slug,
          name: KIDS_AUDITION_TEMPLATE_SEED.name,
          category: KIDS_AUDITION_TEMPLATE_SEED.category,
          formType: KIDS_AUDITION_TEMPLATE_SEED.formType,
          description: KIDS_AUDITION_TEMPLATE_SEED.description,
          isSystem: true,
          schemaJson: KIDS_AUDITION_TEMPLATE_SEED.schemaJson as any,
          designJson: KIDS_AUDITION_TEMPLATE_SEED.designJson as any,
          settingsJson: KIDS_AUDITION_TEMPLATE_SEED.settingsJson as any,
        },
      });
    }
  }

  async listTemplates(customerId: number) {
    await this.ensureSystemTemplates();
    return this.prisma.dynamicFormTemplate.findMany({
      where: {
        OR: [{ isSystem: true }, { customerId }],
      },
      orderBy: [{ isSystem: 'desc' }, { updatedAt: 'desc' }],
    });
  }

  async createTemplate(
    customerId: number,
    userId: number | null,
    dto: CreateFormTemplateDto,
  ) {
    const baseSlug = slugify(dto.slug || dto.name);
    const conflict = await this.prisma.dynamicFormTemplate.findUnique({
      where: { slug: baseSlug },
    });
    const finalSlug = conflict
      ? `${baseSlug}-${crypto.randomBytes(3).toString('hex')}`
      : baseSlug;

    return this.prisma.dynamicFormTemplate.create({
      data: {
        customerId,
        slug: finalSlug,
        name: dto.name.trim(),
        category: dto.category,
        formType: dto.formType,
        description: dto.description ?? null,
        isSystem: false,
        schemaJson: dto.schemaJson as any,
        designJson: (dto.designJson || {}) as any,
        settingsJson: (dto.settingsJson || {}) as any,
        createdById: userId,
      },
    });
  }

  async createFormFromTemplate(
    customerId: number,
    userId: number | null,
    dto: CreateFromTemplateDto,
  ) {
    await this.ensureSystemTemplates();
    const template = await this.prisma.dynamicFormTemplate.findFirst({
      where: dto.templateId
        ? { id: dto.templateId }
        : { slug: dto.templateSlug || KIDS_AUDITION_TEMPLATE_SLUG },
    });
    if (!template) {
      throw new NotFoundException('Form template not found');
    }

    const schema = (template.schemaJson || {}) as any;
    const settings = (template.settingsJson || {}) as any;
    const design = (template.designJson || {}) as any;

    return this.createForm(customerId, userId, {
      name: dto.name?.trim() || template.name,
      slug: dto.slug,
      description: template.description || undefined,
      category: template.category,
      formType: template.formType,
      layoutMode: settings.layoutMode || 'MULTI_STEP',
      settingsJson: settings,
      designJson: design,
      sections: Array.isArray(schema.sections) ? schema.sections : [],
      fields: Array.isArray(schema.fields) ? schema.fields : [],
    });
  }

  // -------------------------------------------------------------------------
  // Public Rendering & Submission
  // -------------------------------------------------------------------------

  async getPublicFormBySlug(slug: string) {
    const form = await this.prisma.dynamicForm.findUnique({
      where: { slug },
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        category: true,
        formType: true,
        status: true,
        layoutMode: true,
        activeVersionId: true,
        settingsJson: true,
        designJson: true,
      },
    });
    if (!form || form.status === 'DRAFT' || form.status === 'ARCHIVED') {
      throw new NotFoundException('Form not found or not published');
    }
    if (form.status === 'CLOSED') {
      const closedMsg = (form.settingsJson as any)?.closedMessage;
      throw new BadRequestException({
        code: 'FORM_CLOSED',
        message:
          closedMsg ||
          'This form is currently closed and no longer accepting submissions.',
        formName: form.name,
      });
    }
    const expiresAt = (form.settingsJson as any)?.expiresAt;
    if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) {
      const closedMsg = (form.settingsJson as any)?.closedMessage;
      throw new BadRequestException({
        code: 'FORM_EXPIRED',
        message:
          closedMsg ||
          'This form has expired and is no longer accepting submissions.',
        formName: form.name,
      });
    }
    if (!form.activeVersionId) {
      throw new NotFoundException('Published version not found');
    }

    const version = await this.getVersionWithSchema(form.activeVersionId);
    if (!version) {
      throw new NotFoundException('Published version schema missing');
    }

    await this.prisma.dynamicForm
      .update({
        where: { id: form.id },
        data: { viewCount: { increment: 1 } },
      })
      .catch(() => null);

    return {
      id: form.id,
      name: form.name,
      slug: form.slug,
      description: version.description ?? form.description,
      category: form.category,
      formType: form.formType,
      layoutMode: version.layoutMode || form.layoutMode,
      versionId: version.id,
      versionNumber: version.versionNumber,
      settingsJson: version.settingsJson ?? form.settingsJson,
      designJson: version.designJson ?? form.designJson,
      sections: version.sections,
      fields: version.fields,
    };
  }

  async uploadPublicFile(
    slug: string,
    file: Express.Multer.File,
    fieldKey = 'attachment',
  ) {
    if (!file || !file.buffer) {
      throw new BadRequestException('File is required');
    }
    const form = await this.prisma.dynamicForm.findUnique({
      where: { slug },
      select: { id: true, status: true },
    });
    if (!form || form.status !== 'PUBLISHED') {
      throw new NotFoundException('Published form not found');
    }

    const maxBytes = 50 * 1024 * 1024;
    if (file.size > maxBytes) {
      throw new BadRequestException('File exceeds maximum allowed size of 50MB');
    }

    const ext = path.extname(file.originalname || '').toLowerCase();
    const blockedExts = new Set(['.exe', '.apk', '.dll', '.dmg', '.sh', '.bat', '.msi']);
    if (blockedExts.has(ext)) {
      throw new BadRequestException(`File extension "${ext}" is not permitted`);
    }

    const sanitizedName = (file.originalname || 'upload').replace(/[^a-zA-Z0-9._-]/g, '_');
    const storageKey = `dynamic-forms/private/${slug}/${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${sanitizedName}`;

    if (file.mimetype?.startsWith('image/')) {
      try {
        const res = await this.s3Service.uploadBuffer(
          file.buffer,
          file.mimetype,
          sanitizedName,
          `dynamic-forms/private/${slug}`,
          storageKey,
        );
        return {
          fieldKey,
          fileName: file.originalname,
          mimeType: file.mimetype,
          fileSize: file.size,
          storageKey: res.imageKey,
          storageUrl: res.imageUrl,
        };
      } catch (err: any) {
        this.logger.warn(`S3 upload unavailable, using private local fallback: ${err?.message}`);
      }
    }

    const localDir = path.join(process.cwd(), 'uploads', 'private', 'dynamic-forms', slug);
    fs.mkdirSync(localDir, { recursive: true });
    const localFileName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${sanitizedName}`;
    const fullPath = path.join(localDir, localFileName);
    fs.writeFileSync(fullPath, file.buffer);

    return {
      fieldKey,
      fileName: file.originalname,
      mimeType: file.mimetype || 'application/octet-stream',
      fileSize: file.size,
      storageKey: `uploads/private/dynamic-forms/${slug}/${localFileName}`,
      storageUrl: `/uploads/private/dynamic-forms/${slug}/${localFileName}`,
    };
  }

  async submitPublicForm(
    slug: string,
    dto: PublicSubmitFormDto,
    ipAddress?: string | null,
    userAgent?: string | null,
  ) {
    const form = await this.prisma.dynamicForm.findUnique({
      where: { slug },
    });
    if (!form || form.status === 'DRAFT' || form.status === 'ARCHIVED') {
      throw new NotFoundException('Form not found or not published');
    }
    if (form.status === 'CLOSED') {
      throw new BadRequestException(
        (form.settingsJson as any)?.closedMessage ||
          'This form is closed and no longer accepting submissions.',
      );
    }
    const expiresAt = (form.settingsJson as any)?.expiresAt;
    if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) {
      throw new BadRequestException(
        (form.settingsJson as any)?.closedMessage ||
          'This form has expired and is no longer accepting submissions.',
      );
    }
    if (!form.activeVersionId) {
      throw new BadRequestException('Form has no active published version');
    }

    const version = await this.getVersionWithSchema(form.activeVersionId);
    if (!version) {
      throw new NotFoundException('Published version schema not found');
    }

    const nowIso = new Date().toISOString();
    const validation = validateDynamicSubmission(
      version.sections as any,
      version.fields as any,
      dto.answers || {},
      dto.files || [],
      nowIso,
    );

    if (!validation.valid) {
      throw new BadRequestException({
        message: validation.errors[0]?.message || 'Validation failed',
        errors: validation.errors,
      });
    }

    const submissionCode = `SUB-${Date.now().toString(36).toUpperCase()}-${crypto
      .randomBytes(2)
      .toString('hex')
      .toUpperCase()}`;

    const submission = await this.prisma.$transaction(async (tx) => {
      const created = await tx.dynamicFormSubmission.create({
        data: {
          submissionCode,
          formId: form.id,
          versionId: version.id,
          customerId: form.customerId,
          status: 'PENDING',
          answersJson: dto.answers as any,
          consentJson: {
            versionId: version.id,
            versionNumber: version.versionNumber,
            consents: validation.consentRecords,
            recordedAt: nowIso,
            ipAddress: ipAddress || null,
          } as any,
          metadataJson: (dto.metadata || {}) as any,
          submittedByName: validation.submittedByName,
          submittedByEmail: validation.submittedByEmail,
          submittedByPhone: validation.submittedByPhone,
          ipAddress: ipAddress || null,
          userAgent: userAgent || null,
        },
      });

      if (Array.isArray(dto.files) && dto.files.length > 0) {
        await tx.dynamicFormSubmissionFile.createMany({
          data: dto.files.map((f) => ({
            submissionId: created.id,
            fieldKey: f.fieldKey,
            fileName: f.fileName,
            mimeType: f.mimeType,
            fileSize: f.fileSize,
            storageKey: f.storageKey,
            storageUrl: f.storageUrl,
            isPrivate: true,
          })),
        });
      }

      await tx.dynamicForm.update({
        where: { id: form.id },
        data: { submissionCount: { increment: 1 } },
      });

      return created;
    });

    return {
      submissionId: submission.id,
      submissionCode: submission.submissionCode,
      submittedAt: submission.submittedAt,
      status: submission.status,
      thankYouTitle:
        (version.settingsJson as any)?.thankYouTitle || 'Submission Received',
      thankYouMessage:
        (version.settingsJson as any)?.thankYouMessage ||
        'Thank you! Your response has been recorded.',
    };
  }

  // -------------------------------------------------------------------------
  // Submissions Management, Notes, Assignment, Analytics & Export
  // -------------------------------------------------------------------------

  async listSubmissions(
    customerId: number,
    formId: number,
    query: ListSubmissionsQueryDto,
  ) {
    const form = await this.prisma.dynamicForm.findFirst({
      where: { id: formId, customerId },
      select: { id: true, name: true },
    });
    if (!form) throw new NotFoundException(`Form #${formId} not found`);

    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit || 25)));
    const skip = (page - 1) * limit;

    const where: any = { formId, customerId };
    if (query.status) where.status = query.status.toUpperCase();
    if (query.dateFrom || query.dateTo) {
      where.submittedAt = {};
      if (query.dateFrom) where.submittedAt.gte = new Date(query.dateFrom);
      if (query.dateTo) where.submittedAt.lte = new Date(query.dateTo);
    }
    if (query.assignedEmployeeId) {
      where.assignments = {
        some: { employeeId: Number(query.assignedEmployeeId) },
      };
    }
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { submissionCode: { contains: q, mode: 'insensitive' } },
        { submittedByName: { contains: q, mode: 'insensitive' } },
        { submittedByEmail: { contains: q, mode: 'insensitive' } },
        { submittedByPhone: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.dynamicFormSubmission.findMany({
        where,
        skip,
        take: limit,
        orderBy: { submittedAt: 'desc' },
        include: {
          _count: { select: { files: true, notes: true } },
          assignments: {
            orderBy: { assignedAt: 'desc' },
            take: 1,
            include: {
              employee: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  employeeCode: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.dynamicFormSubmission.count({ where }),
    ]);

    return {
      form,
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async getSubmissionDetail(customerId: number, submissionId: number) {
    const submission = await this.prisma.dynamicFormSubmission.findFirst({
      where: { id: submissionId, customerId },
      include: {
        form: { select: { id: true, name: true, slug: true, category: true } },
        version: {
          include: {
            sections: {
              orderBy: { orderIndex: 'asc' },
              include: { fields: { orderBy: { orderIndex: 'asc' } } },
            },
            fields: { orderBy: { orderIndex: 'asc' } },
          },
        },
        files: { orderBy: { createdAt: 'asc' } },
        notes: { orderBy: { createdAt: 'desc' } },
        assignments: {
          orderBy: { assignedAt: 'desc' },
          include: {
            employee: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                employeeCode: true,
                email: true,
              },
            },
          },
        },
      },
    });
    if (!submission) {
      throw new NotFoundException(`Submission #${submissionId} not found`);
    }

    const filesWithAccess = await Promise.all(
      submission.files.map(async (f) => {
        let accessUrl = f.storageUrl;
        if (f.storageKey && !f.storageKey.startsWith('uploads/')) {
          const signed = await this.s3Service
            .getPresignedUrl(f.storageKey, 3600)
            .catch(() => null);
          if (signed) accessUrl = signed;
        }
        return { ...f, accessUrl };
      }),
    );

    return {
      ...submission,
      files: filesWithAccess,
    };
  }

  async updateSubmissionStatus(
    customerId: number,
    userId: number | null,
    submissionId: number,
    dto: UpdateSubmissionStatusDto,
  ) {
    const submission = await this.prisma.dynamicFormSubmission.findFirst({
      where: { id: submissionId, customerId },
    });
    if (!submission) {
      throw new NotFoundException(`Submission #${submissionId} not found`);
    }

    const updated = await this.prisma.dynamicFormSubmission.update({
      where: { id: submissionId },
      data: { status: dto.status as any },
    });

    await this.logAudit({
      userId,
      customerId,
      action: 'UPDATE_STATUS',
      description: `Changed submission ${submission.submissionCode} status to ${dto.status}`,
      entityType: 'DynamicFormSubmission',
      entityId: String(submissionId),
    });

    return updated;
  }

  async addSubmissionNote(
    customerId: number,
    user: any,
    submissionId: number,
    dto: AddSubmissionNoteDto,
  ) {
    const submission = await this.prisma.dynamicFormSubmission.findFirst({
      where: { id: submissionId, customerId },
    });
    if (!submission) {
      throw new NotFoundException(`Submission #${submissionId} not found`);
    }

    const authorName =
      [user?.firstName, user?.lastName].filter(Boolean).join(' ') ||
      user?.email ||
      'Admin Reviewer';

    return this.prisma.dynamicFormSubmissionNote.create({
      data: {
        submissionId,
        authorUserId: user?.id ?? null,
        authorName,
        note: dto.note.trim(),
      },
    });
  }

  async assignSubmission(
    customerId: number,
    userId: number | null,
    submissionId: number,
    dto: AssignSubmissionDto,
  ) {
    const submission = await this.prisma.dynamicFormSubmission.findFirst({
      where: { id: submissionId, customerId },
    });
    if (!submission) {
      throw new NotFoundException(`Submission #${submissionId} not found`);
    }

    const employee = await this.prisma.employee.findFirst({
      where: { id: dto.employeeId, customerId },
      select: { id: true, firstName: true, lastName: true },
    });
    if (!employee) {
      throw new NotFoundException(`Employee #${dto.employeeId} not found`);
    }

    return this.prisma.dynamicFormAssignment.create({
      data: {
        submissionId,
        employeeId: employee.id,
        assignedById: userId,
        note: dto.note ?? null,
      },
      include: {
        employee: {
          select: { id: true, firstName: true, lastName: true, employeeCode: true },
        },
      },
    });
  }

  async getFormAnalytics(customerId: number, formId: number) {
    const form = await this.prisma.dynamicForm.findFirst({
      where: { id: formId, customerId },
      select: {
        id: true,
        name: true,
        status: true,
        viewCount: true,
        submissionCount: true,
        publishedAt: true,
      },
    });
    if (!form) throw new NotFoundException(`Form #${formId} not found`);

    const submissions = await this.prisma.dynamicFormSubmission.findMany({
      where: { formId, customerId },
      select: { id: true, status: true, submittedAt: true },
      orderBy: { submittedAt: 'asc' },
    });

    const statusBreakdown: Record<string, number> = {};
    const dailyMap = new Map<string, number>();

    for (const sub of submissions) {
      statusBreakdown[sub.status] = (statusBreakdown[sub.status] || 0) + 1;
      const dayKey = new Date(sub.submittedAt).toISOString().slice(0, 10);
      dailyMap.set(dayKey, (dailyMap.get(dayKey) || 0) + 1);
    }

    const totalSubmissions = submissions.length;
    const views = Math.max(form.viewCount, totalSubmissions);
    const conversionRate =
      views > 0 ? Number(((totalSubmissions / views) * 100).toFixed(2)) : 0;

    return {
      formId: form.id,
      formName: form.name,
      status: form.status,
      totalViews: form.viewCount,
      totalSubmissions,
      conversionRate,
      statusBreakdown,
      dailyTrend: Array.from(dailyMap.entries()).map(([date, count]) => ({
        date,
        count,
      })),
    };
  }

  async exportSubmissionsCsv(
    customerId: number,
    formId: number,
    query: ListSubmissionsQueryDto,
  ): Promise<{ filename: string; csv: string }> {
    const form = await this.getForm(customerId, formId);
    const where: any = { formId, customerId };
    if (query.status) where.status = query.status.toUpperCase();

    const submissions = await this.prisma.dynamicFormSubmission.findMany({
      where,
      orderBy: { submittedAt: 'desc' },
    });

    const fields = (form.currentVersion?.fields || []).filter(
      (f: any) => !['section_heading', 'description', 'divider'].includes(f.fieldType),
    );

    const headers = [
      'Submission Code',
      'Status',
      'Submitted At',
      'Submitted By',
      'Email',
      'Phone',
      ...fields.map((f: any) => f.label),
    ];

    const rows = submissions.map((sub) => {
      const answers = (sub.answersJson || {}) as Record<string, any>;
      return [
        sub.submissionCode,
        sub.status,
        sub.submittedAt.toISOString(),
        sub.submittedByName || '',
        sub.submittedByEmail || '',
        sub.submittedByPhone || '',
        ...fields.map((f: any) => answers[f.fieldKey] ?? ''),
      ]
        .map(escapeCsvCell)
        .join(',');
    });

    const csv = [headers.map(escapeCsvCell).join(','), ...rows].join('\n');
    return {
      filename: `${form.slug}-submissions.csv`,
      csv,
    };
  }
}
