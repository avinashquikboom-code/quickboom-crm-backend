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
} from './dto/gst-invoice.dto';
import {
  generateGstInvoicePdfBuffer,
  GstCompanyConfig,
  GstInvoicePdfItem,
} from './gst-invoice-pdf.util';

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const STATE_CODE_REGEX = /^[0-9]{2}$/;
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
    if (!GSTIN_REGEX.test(val)) {
      throw new BadRequestException(
        `Invalid GSTIN format "${val}". Expected 15-character Indian GSTIN (e.g., 24AABCU9603R1ZM).`,
      );
    }
    return val;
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
    const isConfigured = Boolean(
      setting?.companyLegalName?.trim() &&
        setting?.companyGstin?.trim() &&
        setting?.companyState?.trim() &&
        setting?.companyStateCode?.trim() &&
        setting?.companyAddress?.trim(),
    );
    return {
      success: true,
      data: {
        isConfigured,
        companyLegalName: setting?.companyLegalName || '',
        companyGstin: setting?.companyGstin || '',
        companyState: setting?.companyState || '',
        companyStateCode: setting?.companyStateCode || '',
        companyAddress: setting?.companyAddress || '',
        companyEmail: setting?.companyEmail || '',
        companyPhone: setting?.companyPhone || '',
        invoicePrefix: setting?.invoicePrefix || 'INV',
        nextInvoiceSequence: setting?.nextInvoiceSequence || 1,
        defaultSacCode: setting?.defaultSacCode || '',
      },
    };
  }

  async updateCompanyGstSettings(dto: UpdateCompanyGstSettingsDto, user: any) {
    this.assertAdmin(user);
    const gstin = this.normalizeGstin(dto.companyGstin);
    if (!gstin) {
      throw new BadRequestException('Company GSTIN is required.');
    }
    const stateCode = this.normalizeStateCode(dto.companyStateCode, gstin);
    if (!stateCode) {
      throw new BadRequestException('Company 2-digit State Code is required.');
    }
    if (gstin.slice(0, 2) !== stateCode) {
      throw new BadRequestException(
        `Company GSTIN prefix (${gstin.slice(0, 2)}) does not match State Code (${stateCode}).`,
      );
    }

    const prefix = String(dto.invoicePrefix || 'INV')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, '');

    const updated = await this.prisma.generalSetting.upsert({
      where: { singletonKey: 'DEFAULT' },
      create: {
        singletonKey: 'DEFAULT',
        companyLegalName: dto.companyLegalName.trim(),
        companyGstin: gstin,
        companyState: dto.companyState.trim(),
        companyStateCode: stateCode,
        companyAddress: dto.companyAddress.trim(),
        companyEmail: dto.companyEmail?.trim() || null,
        companyPhone: dto.companyPhone?.trim() || null,
        invoicePrefix: prefix || 'INV',
        defaultSacCode: dto.defaultSacCode?.trim() || null,
        updatedByUserId: user?.id || user?.userId || null,
      },
      update: {
        companyLegalName: dto.companyLegalName.trim(),
        companyGstin: gstin,
        companyState: dto.companyState.trim(),
        companyStateCode: stateCode,
        companyAddress: dto.companyAddress.trim(),
        companyEmail: dto.companyEmail?.trim() || null,
        companyPhone: dto.companyPhone?.trim() || null,
        invoicePrefix: prefix || 'INV',
        defaultSacCode: dto.defaultSacCode?.trim() || null,
        updatedByUserId: user?.id || user?.userId || null,
      },
    });

    await this.logAudit({
      user,
      action: 'UPDATE',
      description: 'Updated company GST invoice configuration',
      entityType: 'GeneralSetting',
      entityId: String(updated.id),
      details: { companyGstin: gstin, companyStateCode: stateCode, invoicePrefix: prefix },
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

    const customerGstin = this.normalizeGstin(
      dto.customerGstin ?? request?.customerGstin ?? customer.gstin,
    );
    const placeOfSupply =
      dto.placeOfSupply?.trim() ||
      dto.billingState?.trim() ||
      request?.billingState ||
      customer.state ||
      company.companyState;

    const placeOfSupplyCode = this.normalizeStateCode(
      dto.placeOfSupplyCode || dto.billingStateCode || request?.billingStateCode || customer.stateCode,
      customerGstin,
    );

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
      if (dto.updateCustomerBilling) {
        await tx.customer.update({
          where: { id: customer.id },
          data: {
            ...(customerGstin ? { gstin: customerGstin } : {}),
            ...(dto.billingAddress ? { billingAddress: dto.billingAddress.trim() } : {}),
            ...(dto.billingState ? { state: dto.billingState.trim() } : {}),
            ...(placeOfSupplyCode ? { stateCode: placeOfSupplyCode } : {}),
          },
        });
      }

      const invoiceNo = await this.allocateInvoiceNumber(tx, company.invoicePrefix);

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

    const pdfBuffer = await generateGstInvoicePdfBuffer({
      invoiceNo: invoice.invoiceNo,
      issueDate: invoice.issueDate,
      dueDate: invoice.dueDate,
      status: invoice.status === 'DRAFT' ? 'ISSUED' : invoice.status,
      proposalRef: invoice.proposalRef,
      workRef: invoice.workRef,
      company,
      customer: {
        id: invoice.customer.id,
        name: invoice.customer.name,
        companyName: invoice.customer.companyName,
        billingAddress:
          invoice.customer.billingAddress ||
          invoice.customer.address ||
          invoice.customer.city ||
          invoice.placeOfSupply ||
          'Address on file',
        state: invoice.customer.state || invoice.placeOfSupply,
        stateCode: invoice.customer.stateCode || invoice.placeOfSupplyCode,
        email: invoice.customer.email,
        phone: invoice.customer.phone,
        gstin: invoice.gstin || invoice.customer.gstin,
      },
      placeOfSupply: invoice.placeOfSupply || invoice.customer.state || company.companyState,
      placeOfSupplyCode: invoice.placeOfSupplyCode || invoice.customer.stateCode,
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
}
