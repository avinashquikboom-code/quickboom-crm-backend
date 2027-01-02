import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InvoiceStatus, Prisma } from '@prisma/client';
import { Response } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../s3/s3.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { NotificationService } from '../notification/notification.service';
import { EmailService } from '../email/email.service';
import { isUserAdmin, isUserSuperAdmin } from '../../common/utils/role.util';
import {
  CancelIssuedGstInvoiceDto,
  CreateGstInvoiceRequestDto,
  GenerateGstInvoiceDto,
  UpdateCompanyGstSettingsDto,
  UpdateGstInvoiceRequestStatusDto,
  UpsertCustomerGstProfileDto,
  VerifyCustomerGstProfileDto,
} from './dto/gst-invoice.dto';
import {
  GSTIN_REGEX,
  INDIAN_STATE_CODES,
  STATE_CODE_REGEX,
  validateAndParseGstin,
} from './gstin.util';
import {
  generateGstInvoicePdfBuffer,
  GstCompanyConfig,
  GstInvoicePdfItem,
} from './gst-invoice-pdf.util';

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

@Injectable()
export class GstInvoiceService {
  private readonly logger = new Logger(GstInvoiceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3Service: S3Service,
    private readonly auditLogService: AuditLogService,
    @Optional() private readonly notificationService?: NotificationService,
    @Optional() private readonly emailService?: EmailService,
  ) {}

  private assertAdmin(user: any) {
    if (!user || (!isUserSuperAdmin(user) && !isUserAdmin(user))) {
      throw new ForbiddenException('Admin or Super Admin permissions required.');
    }
  }

  private normalizeGstin(raw?: string | null): string | null {
    const val = String(raw || '').trim().toUpperCase();
    if (!val) return null;
    return validateAndParseGstin(val).normalized;
  }

  validateGstin(raw: string) {
    const parsed = validateAndParseGstin(raw);
    return { success: true, data: parsed };
  }

  private normalizeStateCode(raw?: string | null, gstin?: string | null): string | null {
    const fromCode = String(raw || '').trim();
    if (fromCode) {
      if (!STATE_CODE_REGEX.test(fromCode)) {
        throw new BadRequestException(`Invalid state code "${fromCode}". Must be a 2-digit code.`);
      }
      return fromCode;
    }
    if (gstin && GSTIN_REGEX.test(gstin)) {
      return gstin.slice(0, 2);
    }
    return null;
  }

  private async logAudit(params: {
    user?: any;
    customerId?: number | null;
    action: string;
    description: string;
    entityType: string;
    entityId: string;
    details?: any;
    source?: string;
  }) {
    try {
      await this.auditLogService.create({
        userId: params.user?.id || params.user?.userId || null,
        userName: params.user?.name || params.user?.email || null,
        userRole: params.user?.role || null,
        source: params.source || 'ADMIN_PANEL',
        action: params.action,
        module: 'GST Invoices',
        description: params.description,
        entityType: params.entityType,
        entityId: params.entityId,
        customerId: params.customerId ?? null,
        status: 'SUCCESS',
        details: params.details,
      });
    } catch (err: any) {
      this.logger.warn(`[GST_AUDIT_WARN] ${err?.message}`);
    }
  }

  // ==========================================
  // Company GST Configuration
  // ==========================================

  async getCompanyGstSettings() {
    const setting = await this.prisma.generalSetting.findUnique({
      where: { singletonKey: 'DEFAULT' },
    });
    const regStatus = String((setting as any)?.gstRegistrationStatus || 'REGISTERED').toUpperCase();
    const isRegistered = regStatus !== 'UNREGISTERED';
    const isConfigured = isRegistered
      ? Boolean(
          setting?.companyLegalName?.trim() &&
            setting?.companyGstin?.trim() &&
            setting?.companyState?.trim() &&
            setting?.companyStateCode?.trim() &&
            setting?.companyAddress?.trim(),
        )
      : Boolean(
          setting?.companyLegalName?.trim() &&
            setting?.companyState?.trim() &&
            setting?.companyAddress?.trim(),
        );
    return {
      success: true,
      data: {
        isConfigured,
        companyLegalName: setting?.companyLegalName || '',
        companyTradeName: (setting as any)?.companyTradeName || '',
        gstRegistrationStatus: regStatus,
        companyGstin: setting?.companyGstin || '',
        companyPan: (setting as any)?.companyPan || '',
        companyState: setting?.companyState || '',
        companyStateCode: setting?.companyStateCode || '',
        companyAddress: setting?.companyAddress || '',
        companyPincode: (setting as any)?.companyPincode || '',
        gstRegistrationType: (setting as any)?.gstRegistrationType || (isRegistered ? 'REGULAR' : 'UNREGISTERED'),
        companyEmail: setting?.companyEmail || '',
        companyPhone: setting?.companyPhone || '',
        invoicePrefix: setting?.invoicePrefix || 'INV',
        invoiceBrandPrefix: (setting as any)?.invoiceBrandPrefix || 'QB',
        receiptPrefix: (setting as any)?.receiptPrefix || 'REC',
        nextInvoiceSequence: setting?.nextInvoiceSequence || 1,
        nextReceiptSequence: (setting as any)?.nextReceiptSequence || 1,
        defaultSacCode: setting?.defaultSacCode || '',
        defaultGstRate: (setting as any)?.defaultGstRate ?? 18,
      },
    };
  }

  async updateCompanyGstSettings(dto: UpdateCompanyGstSettingsDto, user: any) {
    this.assertAdmin(user);
    const existing = await this.prisma.generalSetting.findUnique({
      where: { singletonKey: 'DEFAULT' },
    });
    const regStatus = String(dto.gstRegistrationStatus || 'REGISTERED').trim().toUpperCase();
    if (!['REGISTERED', 'UNREGISTERED'].includes(regStatus)) {
      throw new BadRequestException('GST Registration Status must be REGISTERED or UNREGISTERED.');
    }
    const isRegistered = regStatus === 'REGISTERED';

    const legalName = String(dto.companyLegalName || '').trim();
    if (!legalName) {
      throw new BadRequestException('Company Legal Name is required.');
    }
    const address = String(dto.companyAddress || '').trim();
    if (!address) {
      throw new BadRequestException('Registered Business Address is required.');
    }
    const stateName = String(dto.companyState || '').trim();
    if (!stateName) {
      throw new BadRequestException('Company State is required.');
    }

    let gstin: string | null = null;
    let stateCode = String(dto.companyStateCode || '').trim();
    if (isRegistered) {
      if (!String(dto.companyGstin || '').trim()) {
        throw new BadRequestException('Company GSTIN is required for a GST Registered company.');
      }
      gstin = this.normalizeGstin(dto.companyGstin);
      if (!gstin) {
        throw new BadRequestException('Invalid Company GSTIN format.');
      }
      stateCode = this.normalizeStateCode(dto.companyStateCode, gstin);
      if (!stateCode) {
        throw new BadRequestException('Company 2-digit State Code is required.');
      }
      if (gstin.slice(0, 2) !== stateCode) {
        throw new BadRequestException(
          `Company GSTIN prefix (${gstin.slice(0, 2)}) does not match State Code (${stateCode}).`,
        );
      }
      const mappedState = INDIAN_STATE_CODES[stateCode];
      if (mappedState && stateName.toLowerCase() !== mappedState.toLowerCase() && !stateName.toLowerCase().includes(mappedState.toLowerCase().split(' ')[0])) {
        throw new BadRequestException(
          `Company GSTIN state code (${stateCode} - ${mappedState}) does not match configured state (${stateName}).`,
        );
      }
    } else if (String(dto.companyGstin || '').trim()) {
      gstin = this.normalizeGstin(dto.companyGstin);
    }

    let pan = String(dto.companyPan || '').trim().toUpperCase() || null;
    if (pan && !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(pan)) {
      throw new BadRequestException('Invalid PAN format. Expected 10-character PAN (e.g. AABCU9603R).');
    }
    if (gstin && pan && gstin.slice(2, 12) !== pan) {
      throw new BadRequestException(
        `PAN (${pan}) does not match the PAN embedded in GSTIN (${gstin.slice(2, 12)}).`,
      );
    }
    if (!pan && gstin) {
      pan = gstin.slice(2, 12);
    }

    const pincode = String(dto.companyPincode || '').trim() || null;
    if (pincode && !/^[1-9][0-9]{5}$/.test(pincode)) {
      throw new BadRequestException('Invalid Pincode. Expected 6-digit Indian pincode.');
    }

    const regType = isRegistered
      ? String(dto.gstRegistrationType || 'REGULAR').trim().toUpperCase()
      : 'UNREGISTERED';
    const defaultGstRate =
      dto.defaultGstRate != null && Number.isFinite(Number(dto.defaultGstRate))
        ? Math.min(28, Math.max(0, Number(dto.defaultGstRate)))
        : (existing as any)?.defaultGstRate ?? 18;

    const prefix = String(dto.invoicePrefix || 'INV')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, '');
    const brandPrefix = String(dto.invoiceBrandPrefix || (existing as any)?.invoiceBrandPrefix || 'QB')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, '');
    const receiptPrefix = String(dto.receiptPrefix || (existing as any)?.receiptPrefix || 'REC')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, '');

    const payloadData: any = {
      companyLegalName: legalName,
      companyTradeName: String(dto.companyTradeName || '').trim() || null,
      gstRegistrationStatus: regStatus,
      companyGstin: gstin,
      companyPan: pan,
      companyState: stateName,
      companyStateCode: stateCode || null,
      companyAddress: address,
      companyPincode: pincode,
      gstRegistrationType: regType,
      companyEmail: dto.companyEmail?.trim() || null,
      companyPhone: dto.companyPhone?.trim() || null,
      invoicePrefix: prefix || 'INV',
      invoiceBrandPrefix: brandPrefix || 'QB',
      receiptPrefix: receiptPrefix || 'REC',
      defaultSacCode: dto.defaultSacCode?.trim() || null,
      defaultGstRate,
      updatedByUserId: user?.id || user?.userId || null,
    };

    const updated = await this.prisma.generalSetting.upsert({
      where: { singletonKey: 'DEFAULT' },
      create: {
        singletonKey: 'DEFAULT',
        ...payloadData,
      },
      update: payloadData,
    });

    await this.logAudit({
      user,
      action: 'UPDATE',
      description: 'Updated company GST invoice configuration',
      entityType: 'GeneralSetting',
      entityId: String(updated.id),
      details: {
        previous: existing
          ? {
              companyLegalName: existing.companyLegalName,
              gstRegistrationStatus: (existing as any).gstRegistrationStatus,
              companyGstin: existing.companyGstin,
              companyPan: (existing as any).companyPan,
              companyState: existing.companyState,
              companyStateCode: existing.companyStateCode,
            }
          : null,
        updated: {
          companyLegalName: legalName,
          gstRegistrationStatus: regStatus,
          companyGstin: gstin,
          companyPan: pan,
          companyState: stateName,
          companyStateCode: stateCode,
          gstRegistrationType: regType,
          defaultGstRate,
        },
      },
    });

    return this.getCompanyGstSettings();
  }

  private async requireCompanyGstConfig(tx: Prisma.TransactionClient | PrismaService = this.prisma): Promise<GstCompanyConfig & { invoicePrefix: string; defaultSacCode: string | null }> {
    const setting = await tx.generalSetting.findUnique({
      where: { singletonKey: 'DEFAULT' },
    });
    const missing: string[] = [];
    if (!setting?.companyLegalName?.trim()) missing.push('Company Legal Name');
    if (!setting?.companyGstin?.trim()) missing.push('Company GSTIN');
    if (!setting?.companyState?.trim()) missing.push('Company State');
    if (!setting?.companyStateCode?.trim()) missing.push('Company State Code');
    if (!setting?.companyAddress?.trim()) missing.push('Registered Business Address');

    if (missing.length > 0) {
      throw new BadRequestException(
        `Company GST configuration is incomplete. Missing: ${missing.join(', ')}. Configure it in Invoices & Billing → GST Settings before generating or issuing GST invoices.`,
      );
    }

    return {
      companyLegalName: setting!.companyLegalName!.trim(),
      companyGstin: setting!.companyGstin!.trim().toUpperCase(),
      companyState: setting!.companyState!.trim(),
      companyStateCode: setting!.companyStateCode!.trim(),
      companyAddress: setting!.companyAddress!.trim(),
      companyEmail: setting!.companyEmail,
      companyPhone: setting!.companyPhone,
      invoicePrefix: setting!.invoicePrefix || 'INV',
      defaultSacCode: setting!.defaultSacCode || null,
    };
  }

  // ==========================================
  // Customer GST Invoice Requests
  // ==========================================

  async createCustomerRequest(customerIdStr: string | number, dto: CreateGstInvoiceRequestDto, user: any) {
    const customerId = Number(customerIdStr);
    if (!customerId || Number.isNaN(customerId)) {
      throw new BadRequestException('Authenticated customer context is required.');
    }

    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null, isDeleted: false },
    });
    if (!customer) {
      throw new NotFoundException('Customer account not found.');
    }

    if (dto.idempotencyKey) {
      const existingByKey = await this.prisma.gstInvoiceRequest.findUnique({
        where: { idempotencyKey: dto.idempotencyKey },
      });
      if (existingByKey) {
        if (existingByKey.customerId !== customerId) {
          throw new ForbiddenException('Access denied.');
        }
        return { success: true, data: existingByKey, deduplicated: true };
      }
    }

    const customerGstin = this.normalizeGstin(dto.customerGstin || customer.gstin);
    const billingStateCode = this.normalizeStateCode(
      dto.billingStateCode || customer.stateCode,
      customerGstin,
    );

    let proposalRef: string | null = null;
    if (dto.proposalId) {
      const posProp = await this.prisma.posProposal.findFirst({
        where: {
          id: dto.proposalId,
          deletedAt: null,
          OR: [{ linkedCustomerId: customerId }, { tenantId: customerId }],
        },
      });
      if (posProp) {
        proposalRef = posProp.proposalNumber;
      } else {
        const leadProp = await this.prisma.leadPlanProposal.findFirst({
          where: { id: dto.proposalId, customerId },
        });
        if (!leadProp) {
          throw new ForbiddenException('Proposal does not belong to this customer.');
        }
        proposalRef = `PROP-${leadProp.id}`;
      }
    }

    let workRef: string | null = null;
    if (dto.workId) {
      const work = await this.prisma.work.findFirst({
        where: { id: dto.workId, customerId },
      });
      if (!work) {
        throw new ForbiddenException('Work item does not belong to this customer.');
      }
      if (!['COMPLETED', 'APPROVED'].includes(String(work.status).toUpperCase())) {
        throw new BadRequestException(
          `GST invoice can only be requested after work is completed (current status: ${work.status}).`,
        );
      }
      workRef = `WRK-${work.id} (${work.title})`;
    }

    if (dto.invoiceId) {
      const inv = await this.prisma.invoice.findFirst({
        where: { id: dto.invoiceId, customerId, deletedAt: null },
      });
      if (!inv) {
        throw new ForbiddenException('Invoice/order does not belong to this customer.');
      }
    }

    // Prevent duplicate active requests for the same reference
    const duplicate = await this.prisma.gstInvoiceRequest.findFirst({
      where: {
        customerId,
        status: { in: ['REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'INVOICE_ISSUED'] },
        ...(dto.workId ? { workId: dto.workId } : {}),
        ...(dto.proposalId ? { proposalId: dto.proposalId } : {}),
        ...(dto.invoiceId ? { invoiceId: dto.invoiceId } : {}),
      },
    });
    if (duplicate) {
      throw new ConflictException(
        `A GST invoice request (${duplicate.requestNo}) already exists with status ${duplicate.status}.`,
      );
    }

    const requestNo = `GSTR-${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;

    const created = await this.prisma.gstInvoiceRequest.create({
      data: {
        requestNo,
        customerId,
        proposalId: dto.proposalId ?? null,
        proposalRef,
        workId: dto.workId ?? null,
        workRef,
        invoiceId: dto.invoiceId ?? null,
        status: 'REQUESTED',
        requestedByUserId: user?.id || user?.userId || null,
        customerGstin,
        billingName: dto.billingName?.trim() || customer.companyName || customer.name,
        billingAddress:
          dto.billingAddress?.trim() ||
          customer.billingAddress ||
          customer.address ||
          null,
        billingState: dto.billingState?.trim() || customer.state || null,
        billingStateCode,
        notes: dto.notes?.trim() || null,
        idempotencyKey: dto.idempotencyKey || null,
      },
    });

    await this.logAudit({
      user,
      customerId,
      source: 'MOBILE_APP',
      action: 'CREATE',
      description: `Customer requested GST invoice (${created.requestNo})`,
      entityType: 'GstInvoiceRequest',
      entityId: String(created.id),
      details: {
        requestNo: created.requestNo,
        proposalId: created.proposalId,
        workId: created.workId,
        invoiceId: created.invoiceId,
      },
    });

    return { success: true, data: created };
  }

  async listCustomerRequests(customerIdStr: string | number) {
    const customerId = Number(customerIdStr);
    const items = await this.prisma.gstInvoiceRequest.findMany({
      where: { customerId },
      include: {
        invoice: {
          select: {
            id: true,
            invoiceNo: true,
            status: true,
            totalAmount: true,
            isImmutable: true,
            issuedAt: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return { success: true, data: items };
  }

  async getCustomerRequest(customerIdStr: string | number, idStr: string) {
    const customerId = Number(customerIdStr);
    const id = Number(idStr);
    const req = await this.prisma.gstInvoiceRequest.findFirst({
      where: { id, customerId },
      include: { invoice: true },
    });
    if (!req) throw new NotFoundException('GST invoice request not found.');
    return { success: true, data: req };
  }

  // ==========================================
  // Admin GST Invoice Request Management
  // ==========================================

  async listAdminRequests(query: { status?: string; search?: string; page?: number; limit?: number }, user: any) {
    this.assertAdmin(user);
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const where: Prisma.GstInvoiceRequestWhereInput = {};

    if (query.status && query.status !== 'ALL') {
      where.status = String(query.status).toUpperCase();
    }
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { requestNo: { contains: q, mode: 'insensitive' } },
        { proposalRef: { contains: q, mode: 'insensitive' } },
        { workRef: { contains: q, mode: 'insensitive' } },
        { customerGstin: { contains: q, mode: 'insensitive' } },
        { customer: { name: { contains: q, mode: 'insensitive' } } },
        { customer: { companyName: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const [total, items] = await Promise.all([
      this.prisma.gstInvoiceRequest.count({ where }),
      this.prisma.gstInvoiceRequest.findMany({
        where,
        include: {
          customer: {
            select: {
              id: true,
              name: true,
              companyName: true,
              email: true,
              phone: true,
              address: true,
              billingAddress: true,
              state: true,
              stateCode: true,
              gstin: true,
            },
          },
          invoice: {
            select: {
              id: true,
              invoiceNo: true,
              status: true,
              totalAmount: true,
              paidAmount: true,
              balanceAmount: true,
              isImmutable: true,
              issuedAt: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      success: true,
      data: items,
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async getAdminRequest(idStr: string, user: any) {
    this.assertAdmin(user);
    const id = Number(idStr);
    const req = await this.prisma.gstInvoiceRequest.findUnique({
      where: { id },
      include: {
        customer: true,
        invoice: { include: { items: true, payments: true } },
      },
    });
    if (!req) throw new NotFoundException('GST invoice request not found.');

    const [proposal, work, recentInvoices] = await Promise.all([
      req.proposalId
        ? this.prisma.posProposal.findUnique({
            where: { id: req.proposalId },
            include: { items: true },
          })
        : Promise.resolve(null),
      req.workId ? this.prisma.work.findUnique({ where: { id: req.workId } }) : Promise.resolve(null),
      this.prisma.invoice.findMany({
        where: { customerId: req.customerId, deletedAt: null },
        include: { payments: true },
        orderBy: { createdAt: 'desc' },
        take: 5,
      }),
    ]);

    return {
      success: true,
      data: {
        ...req,
        proposal,
        work,
        recentInvoices,
      },
    };
  }

  async updateAdminRequestStatus(idStr: string, dto: UpdateGstInvoiceRequestStatusDto, user: any) {
    this.assertAdmin(user);
    const id = Number(idStr);
    const existing = await this.prisma.gstInvoiceRequest.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('GST invoice request not found.');
    if (existing.status === 'INVOICE_ISSUED') {
      throw new BadRequestException('Cannot change status after GST invoice has been issued.');
    }
    if (dto.status === 'REJECTED' && !dto.rejectionReason?.trim()) {
      throw new BadRequestException('Rejection reason is required.');
    }

    const updated = await this.prisma.gstInvoiceRequest.update({
      where: { id },
      data: {
        status: dto.status,
        rejectionReason: dto.status === 'REJECTED' ? dto.rejectionReason!.trim() : null,
        reviewedById: user?.id || user?.userId || null,
        reviewedByName: user?.name || user?.email || 'Admin',
        reviewedAt: new Date(),
        ...(dto.assignedAdminId ? { assignedAdminId: dto.assignedAdminId } : {}),
        ...(dto.assignedAdminName ? { assignedAdminName: dto.assignedAdminName } : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
      },
    });

    await this.logAudit({
      user,
      customerId: existing.customerId,
      action: dto.status === 'APPROVED' ? 'APPROVE' : dto.status === 'REJECTED' ? 'REJECT' : 'UPDATE',
      description: `GST invoice request ${existing.requestNo} marked ${dto.status}`,
      entityType: 'GstInvoiceRequest',
      entityId: String(id),
      details: { previousStatus: existing.status, newStatus: dto.status, rejectionReason: dto.rejectionReason },
    });

    return { success: true, data: updated };
  }

  // ==========================================
  // Admin GST Invoice Generation & Issuance
  // ==========================================

  private async allocateInvoiceNumber(tx: Prisma.TransactionClient, prefix: string): Promise<string> {
    const updatedSetting = await tx.generalSetting.update({
      where: { singletonKey: 'DEFAULT' },
      data: { nextInvoiceSequence: { increment: 1 } },
      select: { nextInvoiceSequence: true },
    });
    const seq = Math.max(1, (updatedSetting.nextInvoiceSequence || 1) - 1);
    const year = new Date().getFullYear();
    return `${prefix}-${year}-${String(seq).padStart(4, '0')}`;
  }

  async generateGstInvoice(dto: GenerateGstInvoiceDto, user: any) {
    this.assertAdmin(user);

    if (dto.idempotencyKey) {
      const existingByKey = await this.prisma.invoice.findUnique({
        where: { idempotencyKey: dto.idempotencyKey },
        include: { items: true, customer: true, payments: true },
      });
      if (existingByKey) {
        return { success: true, data: existingByKey, deduplicated: true };
      }
    }

    const company = await this.requireCompanyGstConfig();

    const request = dto.requestId
      ? await this.prisma.gstInvoiceRequest.findUnique({ where: { id: dto.requestId } })
      : null;
    if (dto.requestId && !request) {
      throw new NotFoundException('GST invoice request not found.');
    }
    if (request?.invoiceId) {
      const linked = await this.prisma.invoice.findUnique({
        where: { id: request.invoiceId },
        include: { items: true, customer: true, payments: true },
      });
      if (linked) {
        return { success: true, data: linked, deduplicated: true };
      }
    }

    const sourceInvoice = dto.sourceInvoiceId
      ? await this.prisma.invoice.findFirst({
          where: { id: dto.sourceInvoiceId, deletedAt: null },
          include: { items: true, payments: true },
        })
      : null;
    if (dto.sourceInvoiceId && !sourceInvoice) {
      throw new NotFoundException('Source invoice not found.');
    }
    if (sourceInvoice?.isImmutable) {
      throw new BadRequestException(
        `Invoice ${sourceInvoice.invoiceNo} is already issued and immutable. Create a credit note or a new invoice instead.`,
      );
    }

    const resolvedCustomerId =
      dto.customerId ||
      request?.customerId ||
      sourceInvoice?.customerId;
    if (!resolvedCustomerId) {
      throw new BadRequestException('Customer ID is required to generate a GST invoice.');
    }

    const customer = await this.prisma.customer.findFirst({
      where: { id: resolvedCustomerId, deletedAt: null, isDeleted: false },
    });
    if (!customer) {
      throw new NotFoundException('Verified active customer not found.');
    }

    let selectedProfile: any = null;
    if (dto.gstProfileId) {
      selectedProfile = await this.prisma.customerGstProfile.findFirst({
        where: { id: dto.gstProfileId, customerId: customer.id, deletedAt: null },
      });
      if (!selectedProfile) {
        throw new NotFoundException('Selected GST profile does not belong to this customer.');
      }
    } else if (!dto.customerGstin && !dto.billingAddress && !dto.billingName) {
      selectedProfile = await this.prisma.customerGstProfile.findFirst({
        where: { customerId: customer.id, deletedAt: null, isDefault: true },
      });
    }

    const customerGstin = this.normalizeGstin(
      dto.customerGstin !== undefined
        ? dto.customerGstin
        : selectedProfile?.gstin ?? request?.customerGstin ?? customer.gstin,
    );
    const resolvedBillingName =
      dto.billingName?.trim() ||
      selectedProfile?.legalName ||
      request?.billingName ||
      customer.companyName ||
      customer.name;

    const composedFromLines = [
      dto.addressLine1 ?? selectedProfile?.addressLine1,
      dto.addressLine2 ?? selectedProfile?.addressLine2,
      dto.city ?? selectedProfile?.city ?? customer.city,
      dto.billingState ?? selectedProfile?.state ?? customer.state,
      dto.pincode ?? selectedProfile?.pincode ?? customer.pincode,
    ]
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .join(', ');

    const resolvedBillingAddress =
      dto.billingAddress?.trim() ||
      selectedProfile?.billingAddress ||
      composedFromLines ||
      request?.billingAddress ||
      customer.billingAddress ||
      customer.address ||
      'Address on file';

    const placeOfSupply =
      dto.placeOfSupply?.trim() ||
      dto.billingState?.trim() ||
      selectedProfile?.state ||
      request?.billingState ||
      (customerGstin ? INDIAN_STATE_CODES[customerGstin.slice(0, 2)] : null) ||
      customer.state ||
      company.companyState;

    const placeOfSupplyCode = this.normalizeStateCode(
      dto.placeOfSupplyCode ||
        dto.billingStateCode ||
        selectedProfile?.stateCode ||
        request?.billingStateCode ||
        customer.stateCode,
      customerGstin,
    );

    const resolvedContactNumber =
      dto.contactNumber?.trim() || selectedProfile?.contactNumber || customer.phone || null;
    const resolvedBillingEmail =
      dto.billingEmail?.trim() || selectedProfile?.billingEmail || customer.email || null;

    const supplyType: 'INTRA_STATE' | 'INTER_STATE' =
      dto.supplyType ||
      (placeOfSupplyCode
        ? placeOfSupplyCode === company.companyStateCode
          ? 'INTRA_STATE'
          : 'INTER_STATE'
        : placeOfSupply.toLowerCase() === company.companyState.toLowerCase()
          ? 'INTRA_STATE'
          : 'INTER_STATE');

    // Build line items from DTO, sourceInvoice, or proposal — using actual configured tax rate (never hardcoded 18%)
    let rawItems: Array<{
      description: string;
      sacHsnCode?: string | null;
      quantity: number;
      unitPrice: number;
      discount: number;
      taxRate: number;
      planId?: number | null;
      productId?: number | null;
    }> = [];

    if (dto.items && dto.items.length > 0) {
      rawItems = dto.items.map((it) => {
        const rate = it.taxRate ?? dto.gstRate;
        if (rate === undefined || rate === null || Number.isNaN(Number(rate))) {
          throw new BadRequestException(`GST rate must be explicitly provided for item "${it.description}".`);
        }
        return {
          description: it.description.trim(),
          sacHsnCode: it.sacHsnCode?.trim() || dto.sacCode?.trim() || company.defaultSacCode || null,
          quantity: Math.max(1, it.quantity),
          unitPrice: round2(it.unitPrice),
          discount: round2(it.discount || 0),
          taxRate: round2(rate),
        };
      });
    } else if (sourceInvoice?.items && sourceInvoice.items.length > 0) {
      rawItems = sourceInvoice.items.map((it) => {
        const rate = dto.gstRate ?? it.taxRate;
        if (rate === undefined || rate === null) {
          throw new BadRequestException('Applicable GST rate is required.');
        }
        return {
          description: it.itemName || sourceInvoice.planName || 'Service',
          sacHsnCode: it.sacHsnCode || dto.sacCode?.trim() || company.defaultSacCode || null,
          quantity: Math.max(1, it.quantity),
          unitPrice: round2(it.unitPrice),
          discount: round2(it.discount || 0),
          taxRate: round2(rate),
          planId: it.planId,
          productId: it.productId,
        };
      });
    } else {
      const proposal =
        dto.proposalId || request?.proposalId
          ? await this.prisma.posProposal.findUnique({
              where: { id: (dto.proposalId || request?.proposalId)! },
              include: { items: true },
            })
          : null;

      if (proposal && proposal.items.length > 0) {
        if (dto.gstRate === undefined || dto.gstRate === null) {
          throw new BadRequestException('Applicable GST rate is required for proposal services.');
        }
        rawItems = proposal.items.map((pi) => ({
          description: `${pi.planName} (${pi.planType})`,
          sacHsnCode: dto.sacCode?.trim() || company.defaultSacCode || null,
          quantity: Math.max(1, pi.quantity),
          unitPrice: round2(pi.unitPrice),
          discount: 0,
          taxRate: round2(dto.gstRate!),
          planId: pi.planId,
        }));
      } else if (sourceInvoice) {
        const rate = dto.gstRate ?? 0;
        rawItems = [
          {
            description: sourceInvoice.planName || 'Subscription / Service',
            sacHsnCode: dto.sacCode?.trim() || company.defaultSacCode || null,
            quantity: 1,
            unitPrice: round2(sourceInvoice.subTotal),
            discount: round2(sourceInvoice.discount || 0),
            taxRate: round2(rate),
          },
        ];
      } else {
        throw new BadRequestException('Line items or a source invoice/proposal are required.');
      }
    }

    let subTotal = 0;
    let totalDiscount = 0;
    let totalCgst = 0;
    let totalSgst = 0;
    let totalIgst = 0;

    const computedItems = rawItems.map((it) => {
      const lineGross = round2(it.unitPrice * it.quantity);
      const lineDiscount = Math.min(lineGross, round2(it.discount));
      const taxable = round2(lineGross - lineDiscount);
      const taxAmt = round2((taxable * it.taxRate) / 100);
      const cgst = supplyType === 'INTRA_STATE' ? round2(taxAmt / 2) : 0;
      const sgst = supplyType === 'INTRA_STATE' ? round2(taxAmt - cgst) : 0;
      const igst = supplyType === 'INTER_STATE' ? taxAmt : 0;
      const lineTotal = round2(taxable + taxAmt);

      subTotal = round2(subTotal + lineGross);
      totalDiscount = round2(totalDiscount + lineDiscount);
      totalCgst = round2(totalCgst + cgst);
      totalSgst = round2(totalSgst + sgst);
      totalIgst = round2(totalIgst + igst);

      return {
        ...it,
        taxAmount: taxAmt,
        cgstAmount: cgst,
        sgstAmount: sgst,
        igstAmount: igst,
        total: lineTotal,
      };
    });

    const totalTax = round2(totalCgst + totalSgst + totalIgst);
    const extraCharges = round2(sourceInvoice?.extraCharges || 0);
    const roundOff = round2(sourceInvoice?.roundOff || 0);
    const grandTotal = round2(subTotal - totalDiscount + totalTax + extraCharges + roundOff);

    const paidAmount = round2(sourceInvoice?.paidAmount || 0);
    const balanceAmount = Math.max(0, round2(grandTotal - paidAmount));
    const derivedStatus: InvoiceStatus =
      balanceAmount <= 0.01 && grandTotal > 0
        ? InvoiceStatus.PAID
        : paidAmount > 0.01
          ? InvoiceStatus.PARTIALLY_PAID
          : InvoiceStatus.DRAFT;

    const distinctRates = Array.from(new Set(computedItems.map((i) => i.taxRate)));
    const headerGstRate = distinctRates.length === 1 ? distinctRates[0] : null;
    const headerSac = dto.sacCode?.trim() || computedItems[0]?.sacHsnCode || company.defaultSacCode || null;

    const invoice = await this.prisma.$transaction(async (tx) => {
      let profileIdToLink = selectedProfile?.id ?? null;

      if (dto.saveAsGstProfile && !profileIdToLink) {
        const createdProfile = await tx.customerGstProfile.create({
          data: {
            customerId: customer.id,
            legalName: resolvedBillingName,
            gstin: customerGstin,
            billingAddress: resolvedBillingAddress,
            addressLine1: dto.addressLine1?.trim() || null,
            addressLine2: dto.addressLine2?.trim() || null,
            city: dto.city?.trim() || customer.city || null,
            state: placeOfSupply,
            stateCode: placeOfSupplyCode,
            pincode: dto.pincode?.trim() || customer.pincode || null,
            contactNumber: resolvedContactNumber,
            billingEmail: resolvedBillingEmail,
            verificationStatus: customerGstin ? 'FORMAT_VALIDATED' : 'UNVERIFIED',
            isVerified: false,
          },
        });
        profileIdToLink = createdProfile.id;
      }

      if (dto.updateCustomerBilling) {
        await tx.customer.update({
          where: { id: customer.id },
          data: {
            ...(customerGstin ? { gstin: customerGstin } : {}),
            ...(resolvedBillingAddress ? { billingAddress: resolvedBillingAddress } : {}),
            ...(placeOfSupply ? { state: placeOfSupply } : {}),
            ...(placeOfSupplyCode ? { stateCode: placeOfSupplyCode } : {}),
          },
        });
      }

      const invoiceNo = await this.allocateInvoiceNumber(tx, company.invoicePrefix);

      const billingSnapshot = {
        customer: {
          id: customer.id,
          name: customer.name,
          companyName: resolvedBillingName,
          legalName: resolvedBillingName,
          gstin: customerGstin,
          billingAddress: resolvedBillingAddress,
          city: dto.city?.trim() || selectedProfile?.city || customer.city || null,
          state: placeOfSupply,
          stateCode: placeOfSupplyCode,
          pincode: dto.pincode?.trim() || selectedProfile?.pincode || customer.pincode || null,
          phone: resolvedContactNumber,
          email: resolvedBillingEmail,
        },
        supplier: {
          companyLegalName: company.companyLegalName,
          companyGstin: company.companyGstin,
          companyState: company.companyState,
          companyStateCode: company.companyStateCode,
          companyAddress: company.companyAddress,
          companyEmail: company.companyEmail,
          companyPhone: company.companyPhone,
        },
        tax: {
          placeOfSupply,
          placeOfSupplyCode,
          supplyType,
          sacCode: headerSac,
          gstRate: headerGstRate,
          cgstAmount: totalCgst,
          sgstAmount: totalSgst,
          igstAmount: totalIgst,
          taxAmount: totalTax,
        },
        totals: {
          subTotal,
          discount: totalDiscount,
          extraCharges,
          roundOff,
          totalAmount: grandTotal,
          paidAmount,
          balanceAmount,
        },
      };

      const created = await tx.invoice.create({
        data: {
          customerId: customer.id,
          contactId: sourceInvoice?.contactId ?? null,
          subscriptionId: sourceInvoice?.subscriptionId ?? null,
          leadId: sourceInvoice?.leadId ?? null,
          invoiceNo,
          status: derivedStatus,
          issueDate: new Date(),
          dueDate: dto.dueDate ? new Date(dto.dueDate) : sourceInvoice?.dueDate || new Date(),
          subTotal,
          discount: totalDiscount,
          taxAmount: totalTax,
          extraCharges,
          roundOff,
          totalAmount: grandTotal,
          paidAmount,
          balanceAmount,
          paymentMode: sourceInvoice?.paymentMode || (paidAmount > 0 ? 'RECORDED' : 'NOT_PAID'),
          planName: sourceInvoice?.planName || computedItems[0]?.description || 'Service',
          billingCycle: sourceInvoice?.billingCycle || null,
          notes: dto.notes?.trim() || sourceInvoice?.notes || null,
          source: sourceInvoice?.source || 'GST_ADMIN',
          isGstInvoice: true,
          gstin: customerGstin,
          companyGstin: company.companyGstin,
          placeOfSupply,
          placeOfSupplyCode,
          supplyType,
          cgstAmount: totalCgst,
          sgstAmount: totalSgst,
          igstAmount: totalIgst,
          sacCode: headerSac,
          gstRate: headerGstRate,
          proposalId: dto.proposalId ?? request?.proposalId ?? null,
          proposalRef: request?.proposalRef || null,
          workId: dto.workId ?? request?.workId ?? null,
          workRef: request?.workRef || null,
          gstRequestId: request?.id ?? null,
          gstProfileId: profileIdToLink,
          billingSnapshot: billingSnapshot as any,
          idempotencyKey: dto.idempotencyKey || null,
          items: {
            create: computedItems.map((ci) => ({
              productId: ci.productId ?? null,
              planId: ci.planId ?? null,
              itemName: ci.description,
              sacHsnCode: ci.sacHsnCode,
              quantity: ci.quantity,
              unitPrice: ci.unitPrice,
              discount: ci.discount,
              taxRate: ci.taxRate,
              taxAmount: ci.taxAmount,
              cgstAmount: ci.cgstAmount,
              sgstAmount: ci.sgstAmount,
              igstAmount: ci.igstAmount,
              total: ci.total,
            })),
          },
        },
        include: { items: true, customer: true, payments: true },
      });

      if (request) {
        await tx.gstInvoiceRequest.update({
          where: { id: request.id },
          data: {
            invoiceId: created.id,
            status: request.status === 'REQUESTED' ? 'APPROVED' : request.status,
            reviewedById: user?.id || user?.userId || null,
            reviewedByName: user?.name || user?.email || 'Admin',
            reviewedAt: new Date(),
          },
        });
      }

      return created;
    });

    await this.logAudit({
      user,
      customerId: customer.id,
      action: 'CREATE',
      description: `Generated GST invoice ${invoice.invoiceNo} (${supplyType})`,
      entityType: 'Invoice',
      entityId: String(invoice.id),
      details: {
        invoiceNo: invoice.invoiceNo,
        totalAmount: invoice.totalAmount,
        taxAmount: invoice.taxAmount,
        supplyType,
        requestId: request?.id,
      },
    });

    if (dto.updateCustomerBilling) {
      await this.logAudit({
        user,
        customerId: customer.id,
        action: 'UPDATE',
        description: `Updated billing/GSTIN details for customer #${customer.id}`,
        entityType: 'Customer',
        entityId: String(customer.id),
        details: { gstin: customerGstin, stateCode: placeOfSupplyCode },
      });
    }

    return { success: true, data: invoice };
  }

  async issueGstInvoice(idStr: string, user: any) {
    this.assertAdmin(user);
    const id = Number(idStr);
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, deletedAt: null },
      include: { items: true, customer: true, gstRequest: true },
    });
    if (!invoice) throw new NotFoundException('Invoice not found.');

    // Idempotent return if already issued with PDF
    if (invoice.isImmutable && invoice.issuedAt && invoice.pdfS3Key) {
      return { success: true, data: invoice, alreadyIssued: true };
    }

    const company = await this.requireCompanyGstConfig();
    if (!invoice.customer) {
      throw new BadRequestException('Cannot issue GST invoice without a valid customer.');
    }

    const items: GstInvoicePdfItem[] =
      invoice.items.length > 0
        ? invoice.items.map((it) => {
            const taxable = round2(it.unitPrice * it.quantity - (it.discount || 0));
            return {
              description: it.itemName || invoice.planName || 'Service',
              sacHsnCode: it.sacHsnCode || invoice.sacCode || company.defaultSacCode,
              quantity: it.quantity,
              unitPrice: it.unitPrice,
              discount: it.discount || 0,
              taxableValue: taxable,
              taxRate: it.taxRate,
              cgstAmount: it.cgstAmount || 0,
              sgstAmount: it.sgstAmount || 0,
              igstAmount: it.igstAmount || 0,
              total: it.total,
            };
          })
        : [
            {
              description: invoice.planName || 'Service',
              sacHsnCode: invoice.sacCode || company.defaultSacCode,
              quantity: 1,
              unitPrice: invoice.subTotal,
              discount: invoice.discount || 0,
              taxableValue: round2(invoice.subTotal - (invoice.discount || 0)),
              taxRate: invoice.gstRate ?? 0,
              cgstAmount: invoice.cgstAmount || 0,
              sgstAmount: invoice.sgstAmount || 0,
              igstAmount: invoice.igstAmount || 0,
              total: invoice.totalAmount,
            },
          ];

    const snap: any = (invoice as any).billingSnapshot || {};
    const snapCust = snap.customer || {};
    const snapSupplier = snap.supplier || company;

    const pdfCustomer = {
      id: invoice.customer.id,
      name: snapCust.name || invoice.customer.name,
      companyName: snapCust.companyName || snapCust.legalName || invoice.customer.companyName,
      billingAddress:
        snapCust.billingAddress ||
        invoice.customer.billingAddress ||
        invoice.customer.address ||
        invoice.customer.city ||
        invoice.placeOfSupply ||
        'Address on file',
      state: snapCust.state || invoice.customer.state || invoice.placeOfSupply,
      stateCode: snapCust.stateCode || invoice.customer.stateCode || invoice.placeOfSupplyCode,
      email: snapCust.email || invoice.customer.email,
      phone: snapCust.phone || invoice.customer.phone,
      gstin: snapCust.gstin !== undefined ? snapCust.gstin : invoice.gstin || invoice.customer.gstin,
    };

    const pdfBuffer = await generateGstInvoicePdfBuffer({
      invoiceNo: invoice.invoiceNo,
      issueDate: invoice.issueDate,
      dueDate: invoice.dueDate,
      status: invoice.status === 'DRAFT' ? 'ISSUED' : invoice.status,
      proposalRef: invoice.proposalRef,
      workRef: invoice.workRef,
      company: snapSupplier,
      customer: pdfCustomer,
      placeOfSupply: invoice.placeOfSupply || pdfCustomer.state || company.companyState,
      placeOfSupplyCode: invoice.placeOfSupplyCode || pdfCustomer.stateCode,
      supplyType: (invoice.supplyType as 'INTRA_STATE' | 'INTER_STATE') || 'INTRA_STATE',
      items,
      subTotal: invoice.subTotal,
      discount: invoice.discount || 0,
      taxableAmount: round2(invoice.subTotal - (invoice.discount || 0)),
      cgstAmount: invoice.cgstAmount || 0,
      sgstAmount: invoice.sgstAmount || 0,
      igstAmount: invoice.igstAmount || 0,
      taxAmount: invoice.taxAmount || 0,
      extraCharges: invoice.extraCharges || 0,
      roundOff: invoice.roundOff || 0,
      totalAmount: invoice.totalAmount,
      paidAmount: invoice.paidAmount || 0,
      balanceAmount: invoice.balanceAmount || 0,
      notes: invoice.notes,
    });

    const storageKey = `gst-invoices/${invoice.customer.id}/${invoice.invoiceNo.replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`;
    await this.s3Service.uploadPrivatePdf(pdfBuffer, storageKey, 'application/pdf');

    const nextStatus =
      invoice.status === InvoiceStatus.DRAFT ? InvoiceStatus.SENT : invoice.status;

    const issued = await this.prisma.$transaction(async (tx) => {
      const updatedInv = await tx.invoice.update({
        where: { id: invoice.id },
        data: {
          isGstInvoice: true,
          companyGstin: company.companyGstin,
          isImmutable: true,
          issuedAt: new Date(),
          issuedById: user?.id || user?.userId || null,
          issuedByName: user?.name || user?.email || 'Admin',
          pdfS3Key: storageKey,
          status: nextStatus,
        },
        include: { items: true, customer: true, payments: true },
      });

      if (invoice.gstRequestId) {
        await tx.gstInvoiceRequest.update({
          where: { id: invoice.gstRequestId },
          data: { status: 'INVOICE_ISSUED' },
        });
      }
      return updatedInv;
    });

    await this.logAudit({
      user,
      customerId: invoice.customer.id,
      action: 'ISSUE',
      description: `Issued GST invoice ${issued.invoiceNo} and stored PDF securely`,
      entityType: 'Invoice',
      entityId: String(issued.id),
      details: { invoiceNo: issued.invoiceNo, pdfS3Key: storageKey },
    });

    // Send customer notifications only after successful issuance
    await this.dispatchIssuedNotifications(issued);

    return { success: true, data: issued };
  }

  private async dispatchIssuedNotifications(invoice: any) {
    const customerId = invoice.customerId;
    if (!customerId) return;

    const title = 'Your GST Invoice Is Ready';
    const message = `Your GST invoice ${invoice.invoiceNo} is available. Open My Invoices to view or download it.`;

    if (this.notificationService) {
      try {
        await this.notificationService.sendPushNotification({
          customerId,
          title,
          body: message,
          type: 'GST_INVOICE_ISSUED',
          data: {
            type: 'GST_INVOICE_ISSUED',
            invoiceId: String(invoice.id),
            invoiceNo: invoice.invoiceNo,
            route: '/customer/invoices',
          },
        });
      } catch (err: any) {
        this.logger.warn(`[GST_NOTIFY_WARN] Push/In-app failed for invoice ${invoice.id}: ${err?.message}`);
      }
    }

    if (this.emailService && invoice.customer?.email) {
      try {
        await this.emailService.sendEmail({
          to: invoice.customer.email,
          subject: `${title} (${invoice.invoiceNo})`,
          html: `<p>Hello ${invoice.customer.name || 'Customer'},</p><p>${message}</p><p><strong>Invoice No:</strong> ${invoice.invoiceNo}<br/><strong>Total Amount:</strong> ₹${Number(invoice.totalAmount || 0).toFixed(2)}</p>`,
          text: `${message} Invoice No: ${invoice.invoiceNo}`,
        });
      } catch (err: any) {
        this.logger.warn(`[GST_EMAIL_WARN] Email skipped/failed for invoice ${invoice.id}: ${err?.message}`);
      }
    }
  }

  async cancelIssuedGstInvoice(idStr: string, dto: CancelIssuedGstInvoiceDto, user: any) {
    this.assertAdmin(user);
    const id = Number(idStr);
    const invoice = await this.prisma.invoice.findFirst({ where: { id, deletedAt: null } });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    if (!dto.reason?.trim()) throw new BadRequestException('Cancellation reason is required.');

    const creditNoteNo =
      dto.issueCreditNote !== false
        ? `CN-${invoice.invoiceNo}-${Date.now().toString().slice(-4)}`
        : null;

    const updated = await this.prisma.invoice.update({
      where: { id },
      data: {
        status: InvoiceStatus.CANCELLED,
        cancelledAt: new Date(),
        cancelReason: dto.reason.trim(),
        creditNoteNo,
      },
    });

    await this.logAudit({
      user,
      customerId: invoice.customerId,
      action: 'CANCEL',
      description: `Cancelled GST invoice ${invoice.invoiceNo}${creditNoteNo ? ` with Credit Note ${creditNoteNo}` : ''}`,
      entityType: 'Invoice',
      entityId: String(id),
      details: { reason: dto.reason, creditNoteNo },
    });

    return { success: true, data: updated };
  }

  // ==========================================
  // Customer Invoices & Secure PDF Streaming
  // ==========================================

  async getCustomerInvoices(customerIdStr: string | number, query: { status?: string; search?: string }) {
    const customerId = Number(customerIdStr);
    const where: Prisma.InvoiceWhereInput = {
      customerId,
      deletedAt: null,
      OR: [{ isGstInvoice: true }, { isImmutable: true }, { status: { not: InvoiceStatus.DRAFT } }],
    };

    if (query.status && query.status !== 'ALL') {
      where.status = String(query.status).toUpperCase() as InvoiceStatus;
    }
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.AND = [
        {
          OR: [
            { invoiceNo: { contains: q, mode: 'insensitive' } },
            { planName: { contains: q, mode: 'insensitive' } },
            { proposalRef: { contains: q, mode: 'insensitive' } },
          ],
        },
      ];
    }

    const invoices = await this.prisma.invoice.findMany({
      where,
      include: { items: true, customer: true, payments: true },
      orderBy: { issueDate: 'desc' },
    });

    return { success: true, data: invoices };
  }

  async getCustomerInvoice(customerIdStr: string | number, idStr: string) {
    const customerId = Number(customerIdStr);
    const id = Number(idStr);
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, customerId, deletedAt: null },
      include: { items: true, customer: true, payments: true },
    });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    return { success: true, data: invoice };
  }

  async downloadGstInvoicePdf(
    idStr: string,
    actor: { customerId?: string | number; user?: any; isCustomerScope: boolean },
    res: Response,
  ) {
    const id = Number(idStr);
    const where: Prisma.InvoiceWhereInput = { id, deletedAt: null };
    if (actor.isCustomerScope) {
      const cid = Number(actor.customerId);
      if (!cid || Number.isNaN(cid)) {
        throw new ForbiddenException('Customer identity required.');
      }
      where.customerId = cid;
    }

    const invoice = await this.prisma.invoice.findFirst({
      where,
      include: { items: true, customer: true },
    });
    if (!invoice) {
      throw new NotFoundException('Invoice not found or access denied.');
    }

    let pdfBuffer: Buffer;
    if (invoice.pdfS3Key) {
      pdfBuffer = await this.s3Service.readPrivateObject(invoice.pdfS3Key);
    } else {
      const company = await this.requireCompanyGstConfig();
      pdfBuffer = await generateGstInvoicePdfBuffer({
        invoiceNo: invoice.invoiceNo,
        issueDate: invoice.issueDate,
        dueDate: invoice.dueDate,
        status: invoice.status,
        proposalRef: invoice.proposalRef,
        workRef: invoice.workRef,
        company,
        customer: {
          id: invoice.customer?.id || invoice.customerId || 0,
          name: invoice.customer?.name || 'Customer',
          companyName: invoice.customer?.companyName,
          billingAddress:
            invoice.customer?.billingAddress ||
            invoice.customer?.address ||
            invoice.placeOfSupply ||
            'Address on file',
          state: invoice.customer?.state || invoice.placeOfSupply,
          stateCode: invoice.customer?.stateCode || invoice.placeOfSupplyCode,
          email: invoice.customer?.email,
          phone: invoice.customer?.phone,
          gstin: invoice.gstin || invoice.customer?.gstin,
        },
        placeOfSupply: invoice.placeOfSupply || invoice.customer?.state || company.companyState,
        placeOfSupplyCode: invoice.placeOfSupplyCode || invoice.customer?.stateCode,
        supplyType: (invoice.supplyType as 'INTRA_STATE' | 'INTER_STATE') || 'INTRA_STATE',
        items: invoice.items.map((it) => ({
          description: it.itemName || invoice.planName || 'Service',
          sacHsnCode: it.sacHsnCode || invoice.sacCode || company.defaultSacCode,
          quantity: it.quantity,
          unitPrice: it.unitPrice,
          discount: it.discount || 0,
          taxableValue: round2(it.unitPrice * it.quantity - (it.discount || 0)),
          taxRate: it.taxRate,
          cgstAmount: it.cgstAmount || 0,
          sgstAmount: it.sgstAmount || 0,
          igstAmount: it.igstAmount || 0,
          total: it.total,
        })),
        subTotal: invoice.subTotal,
        discount: invoice.discount || 0,
        taxableAmount: round2(invoice.subTotal - (invoice.discount || 0)),
        cgstAmount: invoice.cgstAmount || 0,
        sgstAmount: invoice.sgstAmount || 0,
        igstAmount: invoice.igstAmount || 0,
        taxAmount: invoice.taxAmount || 0,
        extraCharges: invoice.extraCharges || 0,
        roundOff: invoice.roundOff || 0,
        totalAmount: invoice.totalAmount,
        paidAmount: invoice.paidAmount || 0,
        balanceAmount: invoice.balanceAmount || 0,
        notes: invoice.notes,
      });
    }

    await this.logAudit({
      user: actor.user,
      customerId: invoice.customerId,
      source: actor.isCustomerScope ? 'MOBILE_APP' : 'ADMIN_PANEL',
      action: 'DOWNLOAD',
      description: `Downloaded GST invoice PDF ${invoice.invoiceNo}`,
      entityType: 'Invoice',
      entityId: String(invoice.id),
    });

    const filename = `GST-Invoice-${invoice.invoiceNo.replace(/[^a-zA-Z0-9_-]/g, '-')}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.end(pdfBuffer);
  }

  // ==========================================
  // Customer GST Profiles (Per-Customer Billing)
  // ==========================================

  async listCustomerGstProfiles(customerIdStr: string | number, user?: any, isCustomerScope = false) {
    if (!isCustomerScope) {
      this.assertAdmin(user);
    }
    const customerId = Number(customerIdStr);
    if (!customerId || Number.isNaN(customerId)) {
      throw new BadRequestException('Valid customer ID is required.');
    }

    const profiles = await this.prisma.customerGstProfile.findMany({
      where: { customerId, deletedAt: null },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });
    return { success: true, data: profiles };
  }

  async createCustomerGstProfile(customerIdStr: string | number, dto: UpsertCustomerGstProfileDto, user: any) {
    this.assertAdmin(user);
    const customerId = Number(customerIdStr);
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null, isDeleted: false },
    });
    if (!customer) throw new NotFoundException('Customer not found.');

    const gstin = this.normalizeGstin(dto.gstin);
    const stateCode = this.normalizeStateCode(dto.stateCode, gstin);
    const state =
      dto.state?.trim() ||
      (stateCode ? INDIAN_STATE_CODES[stateCode] : null) ||
      null;

    if (gstin && stateCode && gstin.slice(0, 2) !== stateCode) {
      throw new BadRequestException(
        `GSTIN state prefix (${gstin.slice(0, 2)}) does not match State Code (${stateCode}).`,
      );
    }

    if (gstin) {
      const existing = await this.prisma.customerGstProfile.findFirst({
        where: { customerId, gstin, deletedAt: null },
      });
      if (existing) {
        throw new ConflictException(`GSTIN ${gstin} is already registered on this customer.`);
      }
    }

    const composedBilling =
      dto.billingAddress?.trim() ||
      [dto.addressLine1, dto.addressLine2, dto.city, state, dto.pincode]
        .map((s) => String(s || '').trim())
        .filter(Boolean)
        .join(', ') ||
      null;

    const existingCount = await this.prisma.customerGstProfile.count({
      where: { customerId, deletedAt: null },
    });
    const makeDefault = dto.isDefault === true || existingCount === 0;

    const created = await this.prisma.$transaction(async (tx) => {
      if (makeDefault) {
        await tx.customerGstProfile.updateMany({
          where: { customerId, deletedAt: null },
          data: { isDefault: false },
        });
      }
      return tx.customerGstProfile.create({
        data: {
          customerId,
          legalName: dto.legalName.trim(),
          gstin,
          billingAddress: composedBilling,
          addressLine1: dto.addressLine1?.trim() || null,
          addressLine2: dto.addressLine2?.trim() || null,
          city: dto.city?.trim() || null,
          state,
          stateCode,
          pincode: dto.pincode?.trim() || null,
          country: dto.country?.trim() || 'India',
          contactNumber: dto.contactNumber?.trim() || null,
          billingEmail: dto.billingEmail?.trim() || null,
          isDefault: makeDefault,
          verificationStatus: gstin ? 'FORMAT_VALIDATED' : 'UNVERIFIED',
          isVerified: false,
        },
      });
    });

    await this.logAudit({
      user,
      customerId,
      action: 'CREATE',
      description: `Created GST profile for customer #${customerId} (${created.legalName}${gstin ? ` - ${gstin}` : ''})`,
      entityType: 'CustomerGstProfile',
      entityId: String(created.id),
      details: { legalName: created.legalName, gstin, stateCode, isDefault: makeDefault },
    });

    return { success: true, data: created };
  }

  async updateCustomerGstProfile(
    customerIdStr: string | number,
    profileIdStr: string,
    dto: UpsertCustomerGstProfileDto,
    user: any,
  ) {
    this.assertAdmin(user);
    const customerId = Number(customerIdStr);
    const profileId = Number(profileIdStr);

    const existing = await this.prisma.customerGstProfile.findFirst({
      where: { id: profileId, customerId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Customer GST profile not found.');

    const gstin = dto.gstin !== undefined ? this.normalizeGstin(dto.gstin) : existing.gstin;
    const stateCode =
      dto.stateCode !== undefined
        ? this.normalizeStateCode(dto.stateCode, gstin)
        : existing.stateCode || (gstin ? gstin.slice(0, 2) : null);
    const state =
      dto.state?.trim() ||
      existing.state ||
      (stateCode ? INDIAN_STATE_CODES[stateCode] : null);

    if (gstin && stateCode && gstin.slice(0, 2) !== stateCode) {
      throw new BadRequestException(
        `GSTIN state prefix (${gstin.slice(0, 2)}) does not match State Code (${stateCode}).`,
      );
    }

    if (gstin && gstin !== existing.gstin) {
      const dup = await this.prisma.customerGstProfile.findFirst({
        where: { customerId, gstin, deletedAt: null, id: { not: profileId } },
      });
      if (dup) {
        throw new ConflictException(`GSTIN ${gstin} already exists for this customer.`);
      }
    }

    const composedBilling =
      dto.billingAddress?.trim() ||
      [
        dto.addressLine1 ?? existing.addressLine1,
        dto.addressLine2 ?? existing.addressLine2,
        dto.city ?? existing.city,
        state,
        dto.pincode ?? existing.pincode,
      ]
        .map((s) => String(s || '').trim())
        .filter(Boolean)
        .join(', ') ||
      existing.billingAddress;

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.isDefault === true) {
        await tx.customerGstProfile.updateMany({
          where: { customerId, deletedAt: null },
          data: { isDefault: false },
        });
      }
      const gstinChanged = gstin !== existing.gstin;
      return tx.customerGstProfile.update({
        where: { id: profileId },
        data: {
          legalName: dto.legalName.trim(),
          gstin,
          billingAddress: composedBilling,
          addressLine1: dto.addressLine1?.trim() ?? existing.addressLine1,
          addressLine2: dto.addressLine2?.trim() ?? existing.addressLine2,
          city: dto.city?.trim() ?? existing.city,
          state,
          stateCode,
          pincode: dto.pincode?.trim() ?? existing.pincode,
          country: dto.country?.trim() || existing.country,
          contactNumber: dto.contactNumber?.trim() ?? existing.contactNumber,
          billingEmail: dto.billingEmail?.trim() ?? existing.billingEmail,
          ...(dto.isDefault !== undefined ? { isDefault: dto.isDefault } : {}),
          ...(gstinChanged
            ? {
                verificationStatus: gstin ? 'FORMAT_VALIDATED' : 'UNVERIFIED',
                isVerified: false,
                verifiedAt: null,
                verifiedById: null,
                verifiedByName: null,
              }
            : {}),
        },
      });
    });

    await this.logAudit({
      user,
      customerId,
      action: 'UPDATE',
      description: `Updated GST profile #${profileId} for customer #${customerId}`,
      entityType: 'CustomerGstProfile',
      entityId: String(profileId),
      details: { previousGstin: existing.gstin, newGstin: gstin, legalName: updated.legalName },
    });

    return { success: true, data: updated };
  }

  async setDefaultCustomerGstProfile(customerIdStr: string | number, profileIdStr: string, user: any) {
    this.assertAdmin(user);
    const customerId = Number(customerIdStr);
    const profileId = Number(profileIdStr);

    const existing = await this.prisma.customerGstProfile.findFirst({
      where: { id: profileId, customerId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Customer GST profile not found.');

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.customerGstProfile.updateMany({
        where: { customerId, deletedAt: null },
        data: { isDefault: false },
      });
      return tx.customerGstProfile.update({
        where: { id: profileId },
        data: { isDefault: true },
      });
    });

    await this.logAudit({
      user,
      customerId,
      action: 'UPDATE',
      description: `Set GST profile #${profileId} as default for customer #${customerId}`,
      entityType: 'CustomerGstProfile',
      entityId: String(profileId),
    });

    return { success: true, data: updated };
  }

  async verifyCustomerGstProfile(
    customerIdStr: string | number,
    profileIdStr: string,
    dto: VerifyCustomerGstProfileDto,
    user: any,
  ) {
    this.assertAdmin(user);
    const customerId = Number(customerIdStr);
    const profileId = Number(profileIdStr);

    const existing = await this.prisma.customerGstProfile.findFirst({
      where: { id: profileId, customerId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Customer GST profile not found.');

    const updated = await this.prisma.customerGstProfile.update({
      where: { id: profileId },
      data: {
        isVerified: dto.isVerified,
        verificationStatus: dto.isVerified
          ? 'VERIFIED'
          : existing.gstin
            ? 'FORMAT_VALIDATED'
            : 'UNVERIFIED',
        verifiedAt: dto.isVerified ? new Date() : null,
        verifiedById: dto.isVerified ? user?.id || user?.userId || null : null,
        verifiedByName: dto.isVerified ? user?.name || user?.email || 'Admin' : null,
      },
    });

    await this.logAudit({
      user,
      customerId,
      action: dto.isVerified ? 'APPROVE' : 'UPDATE',
      description: `${dto.isVerified ? 'Verified' : 'Unverified'} GST profile #${profileId} for customer #${customerId}`,
      entityType: 'CustomerGstProfile',
      entityId: String(profileId),
      details: { gstin: existing.gstin, isVerified: dto.isVerified },
    });

    return { success: true, data: updated };
  }

  async deleteCustomerGstProfile(customerIdStr: string | number, profileIdStr: string, user: any) {
    this.assertAdmin(user);
    const customerId = Number(customerIdStr);
    const profileId = Number(profileIdStr);

    const existing = await this.prisma.customerGstProfile.findFirst({
      where: { id: profileId, customerId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Customer GST profile not found.');

    await this.prisma.customerGstProfile.update({
      where: { id: profileId },
      data: { deletedAt: new Date(), isDefault: false },
    });

    await this.logAudit({
      user,
      customerId,
      action: 'DELETE',
      description: `Removed GST profile #${profileId} for customer #${customerId}`,
      entityType: 'CustomerGstProfile',
      entityId: String(profileId),
    });

    return { success: true };
  }
}
