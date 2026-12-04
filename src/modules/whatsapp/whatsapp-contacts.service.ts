import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ContactType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { parseCsvBuffer } from '../data-capture/csv-import.util';

const SYSTEM_CUSTOMER_EXCLUSIONS = [
  { name: { startsWith: 'System -' } },
  { name: { contains: 'QuickBoom System', mode: 'insensitive' } },
  { customerType: { in: ['SYSTEM', 'INTERNAL', 'SUPER_ADMIN', 'ADMIN'] } },
];

export interface NormalizedPhoneResult {
  normalizedPhone: string;
  displayPhone: string;
  last10: string;
}

@Injectable()
export class WhatsappContactsService {
  constructor(private readonly prisma: PrismaService) {}

  normalizeWhatsAppPhone(
    rawPhone?: string | null,
    countryCode = '+91',
  ): NormalizedPhoneResult | null {
    if (!rawPhone) return null;
    const digits = String(rawPhone).replace(/\D/g, '');
    if (!digits || digits.length < 8 || digits.length > 15) return null;

    const ccDigits = String(countryCode || '+91').replace(/\D/g, '') || '91';
    let normalized = digits;
    if (digits.length === 10) {
      normalized = `${ccDigits}${digits}`;
    } else if (digits.length === 11 && digits.startsWith('0')) {
      normalized = `${ccDigits}${digits.slice(1)}`;
    }
    if (normalized.length < 8 || normalized.length > 15) return null;

    const last10 = normalized.length >= 10 ? normalized.slice(-10) : normalized;
    return {
      normalizedPhone: normalized,
      displayPhone: `+${normalized}`,
      last10,
    };
  }

  private splitName(fullName?: string | null): { firstName: string; lastName: string } {
    const clean = String(fullName || '').trim();
    if (!clean) return { firstName: 'WhatsApp', lastName: 'Contact' };
    const parts = clean.split(/\s+/);
    return {
      firstName: parts[0] || 'WhatsApp',
      lastName: parts.slice(1).join(' ') || '',
    };
  }

  private async findCrmLinks(tenantId: number, normalized: NormalizedPhoneResult) {
    const phoneFilters = [
      { phone: normalized.normalizedPhone },
      { phone: normalized.displayPhone },
      { phone: normalized.last10 },
      { phone: { endsWith: normalized.last10 } },
    ];

    const [lead, customer] = await Promise.all([
      (this.prisma as any).lead?.findFirst?.({
        where: { customerId: tenantId, deletedAt: null, OR: phoneFilters },
        select: { id: true },
        orderBy: { updatedAt: 'desc' },
      }) ?? null,
      (this.prisma as any).customer?.findFirst?.({
        where: { deletedAt: null, NOT: SYSTEM_CUSTOMER_EXCLUSIONS, OR: phoneFilters },
        select: { id: true },
        orderBy: { updatedAt: 'desc' },
      }) ?? null,
    ]);

    return {
      linkedLeadId: lead?.id ?? null,
      linkedCustomerId: customer?.id ?? null,
    };
  }

  async createContact(
    tenantId: number,
    user: any,
    dto: {
      name?: string;
      mobile: string;
      countryCode?: string;
      email?: string;
      companyName?: string;
      whatsappOptIn?: boolean;
      tags?: string[];
      notes?: string;
      updateExisting?: boolean;
    },
  ) {
    const norm = this.normalizeWhatsAppPhone(dto.mobile, dto.countryCode || '+91');
    if (!norm) {
      throw new BadRequestException('A valid mobile number (8–15 digits) is required.');
    }

    const existing = await (this.prisma as any).contact.findFirst({
      where: {
        customerId: tenantId,
        deletedAt: null,
        OR: [
          { normalizedPhone: norm.normalizedPhone },
          { mobile: norm.normalizedPhone },
          { mobile: norm.displayPhone },
          { mobile: { endsWith: norm.last10 } },
          { phone: norm.normalizedPhone },
          { phone: norm.displayPhone },
          { phone: { endsWith: norm.last10 } },
        ],
      },
    });

    if (existing && !dto.updateExisting) {
      throw new ConflictException({
        message: 'A contact with this mobile number already exists.',
        duplicate: true,
        existingContact: existing,
      });
    }

    const { firstName, lastName } = this.splitName(dto.name || dto.companyName);
    const crmLinks = await this.findCrmLinks(tenantId, norm);
    const cleanTags = Array.isArray(dto.tags)
      ? [...new Set(dto.tags.map((t) => String(t).trim()).filter(Boolean))]
      : [];

    if (existing && dto.updateExisting) {
      return (this.prisma as any).contact.update({
        where: { id: existing.id },
        data: {
          ...(dto.name ? { firstName, lastName } : {}),
          ...(dto.email !== undefined ? { email: dto.email?.trim() || null } : {}),
          ...(dto.companyName !== undefined ? { companyName: dto.companyName?.trim() || null } : {}),
          ...(dto.whatsappOptIn !== undefined ? { whatsappOptIn: Boolean(dto.whatsappOptIn) } : {}),
          ...(dto.tags !== undefined ? { tags: cleanTags } : {}),
          ...(dto.notes !== undefined ? { notes: dto.notes?.trim() || null } : {}),
          countryCode: dto.countryCode || existing.countryCode || '+91',
          normalizedPhone: norm.normalizedPhone,
          phone: norm.displayPhone,
          mobile: norm.displayPhone,
          linkedLeadId: existing.linkedLeadId ?? crmLinks.linkedLeadId,
          linkedCustomerId: existing.linkedCustomerId ?? crmLinks.linkedCustomerId,
        },
      });
    }

    const actorUserId = user?.id ?? user?.userId ?? user?.sub ?? null;

    return (this.prisma as any).contact.create({
      data: {
        customerId: tenantId,
        type: crmLinks.linkedCustomerId ? ContactType.CUSTOMER : ContactType.PROSPECT,
        firstName,
        lastName,
        email: dto.email?.trim() || null,
        phone: norm.displayPhone,
        mobile: norm.displayPhone,
        countryCode: dto.countryCode || '+91',
        normalizedPhone: norm.normalizedPhone,
        companyName: dto.companyName?.trim() || null,
        whatsappOptIn: Boolean(dto.whatsappOptIn),
        tags: cleanTags,
        notes: dto.notes?.trim() || null,
        source: 'WHATSAPP_MANUAL',
        status: 'ACTIVE',
        assignedToId: actorUserId != null && !isNaN(Number(actorUserId)) ? Number(actorUserId) : null,
        linkedLeadId: crmLinks.linkedLeadId,
        linkedCustomerId: crmLinks.linkedCustomerId,
      },
    });
  }

  async getContact(tenantId: number, id: number) {
    const contact = await (this.prisma as any).contact.findFirst({
      where: { id, customerId: tenantId, deletedAt: null },
    });
    if (!contact) throw new NotFoundException('Contact not found');
    return contact;
  }

  async updateContact(
    tenantId: number,
    id: number,
    dto: {
      name?: string;
      mobile?: string;
      countryCode?: string;
      email?: string;
      companyName?: string;
      whatsappOptIn?: boolean;
      tags?: string[];
      notes?: string;
      assignedEmployeeId?: number | null;
      assignedToId?: number | null;
    },
    user?: any,
  ) {
    const existing = await (this.prisma as any).contact.findFirst({
      where: { id, customerId: tenantId, deletedAt: null },
    });
    if (!existing) throw new NotFoundException('Contact not found');

    let phonePatch: Record<string, any> = {};
    if (dto.mobile) {
      const norm = this.normalizeWhatsAppPhone(dto.mobile, dto.countryCode || existing.countryCode || '+91');
      if (!norm) throw new BadRequestException('Invalid mobile number');

      const dup = await (this.prisma as any).contact.findFirst({
        where: {
          customerId: tenantId,
          deletedAt: null,
          id: { not: existing.id },
          OR: [
            { normalizedPhone: norm.normalizedPhone },
            { phone: norm.displayPhone },
            { mobile: norm.displayPhone },
            { phone: { endsWith: norm.last10 } },
          ],
        },
        select: { id: true, firstName: true, lastName: true, phone: true },
      });
      if (dup) {
        throw new ConflictException({
          message: `Another contact already uses ${norm.displayPhone}`,
          existingContact: dup,
        });
      }

      phonePatch = {
        phone: norm.displayPhone,
        mobile: norm.displayPhone,
        normalizedPhone: norm.normalizedPhone,
        countryCode: dto.countryCode || existing.countryCode || '+91',
      };
    } else if (dto.countryCode !== undefined) {
      phonePatch = { countryCode: dto.countryCode || '+91' };
    }

    let assignedToPatch: Record<string, any> = {};
    if (dto.assignedEmployeeId !== undefined) {
      if (!dto.assignedEmployeeId) {
        assignedToPatch = { assignedToId: null };
      } else if ((this.prisma as any).employee?.findFirst) {
        const emp = await (this.prisma as any).employee.findFirst({
          where: { id: Number(dto.assignedEmployeeId), customerId: tenantId },
          select: { id: true, userId: true },
        });
        assignedToPatch = { assignedToId: emp?.userId ?? null };
      }
    } else if (dto.assignedToId !== undefined) {
      assignedToPatch = { assignedToId: dto.assignedToId ? Number(dto.assignedToId) : null };
    }

    const namePatch = dto.name ? this.splitName(dto.name) : {};
    const cleanTags = Array.isArray(dto.tags)
      ? [...new Set(dto.tags.map((t) => String(t).trim()).filter(Boolean))]
      : undefined;

    const updated = await (this.prisma as any).contact.update({
      where: { id: existing.id },
      data: {
        ...namePatch,
        ...phonePatch,
        ...assignedToPatch,
        ...(dto.email !== undefined ? { email: dto.email?.trim() || null } : {}),
        ...(dto.companyName !== undefined ? { companyName: dto.companyName?.trim() || null } : {}),
        ...(dto.whatsappOptIn !== undefined ? { whatsappOptIn: Boolean(dto.whatsappOptIn) } : {}),
        ...(cleanTags !== undefined ? { tags: cleanTags } : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes?.trim() || null } : {}),
      },
    });

    // Sync display name / tags / assignment on linked WhatsApp conversations without altering CRM Lead/Customer
    if ((this.prisma as any).whatsAppConversation?.updateMany) {
      try {
        const fullName = `${updated.firstName || ''} ${updated.lastName || ''}`.trim() || updated.companyName || undefined;
        await (this.prisma as any).whatsAppConversation.updateMany({
          where: { customerId: tenantId, linkedContactId: existing.id },
          data: {
            ...(fullName ? { profileName: fullName } : {}),
            ...(cleanTags !== undefined ? { tags: cleanTags } : {}),
            ...(dto.assignedEmployeeId !== undefined
              ? { assignedEmployeeId: dto.assignedEmployeeId ? Number(dto.assignedEmployeeId) : null }
              : {}),
          },
        });
      } catch {
        // ignore if mock does not implement updateMany
      }
    }

    try {
      if ((this.prisma as any).auditLog?.create) {
        await (this.prisma as any).auditLog.create({
          data: {
            customerId: tenantId,
            userId: user?.id ? Number(user.id) : null,
            action: 'WHATSAPP_CONTACT_UPDATE',
            entityType: 'CONTACT',
            entityId: String(existing.id),
            metadata: {
              linkedLeadId: existing.linkedLeadId ?? null,
              linkedCustomerId: existing.linkedCustomerId ?? null,
            },
          },
        });
      }
    } catch {
      // ignore audit errors
    }

    return updated;
  }

  async deleteContact(tenantId: number, id: number, user?: any) {
    const existing = await (this.prisma as any).contact.findFirst({
      where: { id, customerId: tenantId, deletedAt: null },
      select: { id: true, phone: true, linkedLeadId: true, linkedCustomerId: true },
    });
    if (!existing) throw new NotFoundException('Contact not found');

    await (this.prisma as any).contact.update({
      where: { id: existing.id },
      data: { deletedAt: new Date() },
    });

    // Preserve conversation & message history, only unlink the deleted Contact reference
    if ((this.prisma as any).whatsAppConversation?.updateMany) {
      try {
        await (this.prisma as any).whatsAppConversation.updateMany({
          where: { customerId: tenantId, linkedContactId: existing.id },
          data: { linkedContactId: null },
        });
      } catch {
        // ignore if mock does not implement updateMany
      }
    }

    try {
      if ((this.prisma as any).auditLog?.create) {
        await (this.prisma as any).auditLog.create({
          data: {
            customerId: tenantId,
            userId: user?.id ? Number(user.id) : null,
            action: 'WHATSAPP_CONTACT_DELETE',
            entityType: 'CONTACT',
            entityId: String(existing.id),
            metadata: {
              phone: existing.phone,
              preservedLeadId: existing.linkedLeadId ?? null,
              preservedCustomerId: existing.linkedCustomerId ?? null,
            },
          },
        });
      }
    } catch {
      // ignore audit errors
    }

    return { success: true, id: existing.id };
  }

  async previewCsvImport(
    tenantId: number,
    buffer: Buffer,
    customMapping?: Record<string, string>,
  ) {
    const { headers, rows } = parseCsvBuffer(buffer);
    const findHeader = (candidates: string[]) =>
      headers.find((h) => candidates.includes(h.trim().toLowerCase())) || '';

    const mapping = {
      name: customMapping?.name || findHeader(['name', 'contact name', 'full name', 'customer name']),
      mobile: customMapping?.mobile || findHeader(['mobile', 'mobile number', 'phone', 'phone number', 'whatsapp', 'whatsapp number']),
      countryCode: customMapping?.countryCode || findHeader(['country code', 'country_code', 'code']),
      email: customMapping?.email || findHeader(['email', 'email address']),
      companyName: customMapping?.companyName || findHeader(['company', 'company name', 'business name']),
      tags: customMapping?.tags || findHeader(['tags', 'tag']),
      whatsappOptIn: customMapping?.whatsappOptIn || findHeader(['opt-in', 'optin', 'whatsapp opt-in', 'whatsapp opt-in status']),
    };

    const existingContacts = await (this.prisma as any).contact.findMany({
      where: { customerId: tenantId, deletedAt: null },
      select: { id: true, normalizedPhone: true, mobile: true, phone: true },
    });
    const existingByLast10 = new Map<string, number>();
    for (const c of existingContacts) {
      const n = this.normalizeWhatsAppPhone(c.normalizedPhone || c.mobile || c.phone);
      if (n) existingByLast10.set(n.last10, c.id);
    }

    const seenInFile = new Set<string>();
    const previewRows: any[] = [];
    let validCount = 0;
    let duplicateCount = 0;
    let invalidCount = 0;

    for (const row of rows) {
      const getVal = (headerName: string) => {
        if (!headerName) return '';
        const idx = headers.indexOf(headerName);
        return idx >= 0 ? String(row.values[idx] ?? '').trim() : '';
      };

      const rawName = getVal(mapping.name);
      const rawMobile = getVal(mapping.mobile);
      const rawCc = getVal(mapping.countryCode) || '+91';
      const rawEmail = getVal(mapping.email);
      const rawCompany = getVal(mapping.companyName);
      const rawTags = getVal(mapping.tags);
      const rawOptIn = getVal(mapping.whatsappOptIn);

      if (row.error) {
        invalidCount++;
        previewRows.push({
          rowNumber: row.rowNumber,
          status: 'INVALID',
          error: row.error,
          data: { name: rawName, mobile: rawMobile, countryCode: rawCc, email: rawEmail, companyName: rawCompany },
        });
        continue;
      }

      const norm = this.normalizeWhatsAppPhone(rawMobile, rawCc);
      if (!norm) {
        invalidCount++;
        previewRows.push({
          rowNumber: row.rowNumber,
          status: 'INVALID',
          error: 'Invalid or missing mobile number',
          data: { name: rawName, mobile: rawMobile, countryCode: rawCc, email: rawEmail, companyName: rawCompany },
        });
        continue;
      }

      const tags = rawTags
        ? rawTags.split(/[;|,]/).map((t) => t.trim()).filter(Boolean)
        : [];
      const whatsappOptIn = ['true', '1', 'yes', 'opted_in', 'opted-in', 'y'].includes(
        rawOptIn.toLowerCase(),
      );

      const parsedData = {
        name: rawName || rawCompany || `Contact ${norm.last10}`,
        mobile: norm.displayPhone,
        normalizedPhone: norm.normalizedPhone,
        countryCode: rawCc.startsWith('+') ? rawCc : `+${rawCc.replace(/\D/g, '') || '91'}`,
        email: rawEmail || null,
        companyName: rawCompany || null,
        tags,
        whatsappOptIn,
      };

      const isDupExisting = existingByLast10.has(norm.last10);
      const isDupInFile = seenInFile.has(norm.last10);
      seenInFile.add(norm.last10);

      if (isDupExisting || isDupInFile) {
        duplicateCount++;
        previewRows.push({
          rowNumber: row.rowNumber,
          status: 'DUPLICATE',
          error: isDupInFile ? 'Duplicate in CSV file' : 'Already exists in contacts',
          existingContactId: existingByLast10.get(norm.last10) || null,
          data: parsedData,
        });
      } else {
        validCount++;
        previewRows.push({
          rowNumber: row.rowNumber,
          status: 'VALID',
          data: parsedData,
        });
      }
    }

    return {
      headers,
      mapping,
      totalRows: rows.length,
      validCount,
      duplicateCount,
      invalidCount,
      rows: previewRows,
    };
  }

  async commitCsvImport(
    tenantId: number,
    user: any,
    body: { rows: any[]; duplicateMode?: 'SKIP' | 'UPDATE' },
  ) {
    const duplicateMode = body.duplicateMode === 'UPDATE' ? 'UPDATE' : 'SKIP';
    const rows = Array.isArray(body.rows) ? body.rows : [];

    let imported = 0;
    let updated = 0;
    let skipped = 0;
    let failed = 0;
    const invalidRows: any[] = [];

    for (const item of rows) {
      if (item.status === 'INVALID') {
        failed++;
        invalidRows.push(item);
        continue;
      }
      if (item.status === 'DUPLICATE' && duplicateMode === 'SKIP') {
        skipped++;
        continue;
      }
      try {
        if (item.status === 'DUPLICATE' && duplicateMode === 'UPDATE') {
          await this.createContact(tenantId, user, {
            ...item.data,
            updateExisting: true,
          });
          updated++;
        } else {
          const created = await this.createContact(tenantId, user, {
            ...item.data,
            updateExisting: false,
          });
          if (created?.id) {
            await (this.prisma as any).contact.update({
              where: { id: created.id },
              data: { source: 'CSV_IMPORT' },
            });
          }
          imported++;
        }
      } catch (err: any) {
        failed++;
        invalidRows.push({
          ...item,
          status: 'INVALID',
          error: err?.message || 'Import failed',
        });
      }
    }

    return { imported, updated, skipped, failed, invalidRows };
  }

  private isDirectoryAdmin(user?: any): boolean {
    if (!user) return true;
    if (user?.isSuperAdmin === true) return true;
    const roleTokens: string[] = [
      user?.role,
      user?.roleType,
      user?.roleName,
      ...(Array.isArray(user?.roles) ? user.roles.map((r: any) => (typeof r === 'string' ? r : r?.name || r?.key)) : []),
    ]
      .filter(Boolean)
      .map((r) => String(r).trim().toUpperCase());
    return roleTokens.some((token) =>
      ['SUPER_ADMIN', 'SUPER ADMINISTRATOR', 'ADMIN', 'COMPANY_ADMIN', 'TENANT_ADMIN', 'MANAGER'].some((adminRole) =>
        token.includes(adminRole),
      ),
    );
  }

  async listDirectory(
    tenantId: number,
    query: {
      tab?: string;
      search?: string;
      source?: string;
      stage?: string;
      assignedEmployeeId?: string;
      tag?: string;
      page?: number;
      limit?: number;
    },
    user?: any,
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const tab = String(query.tab || 'ALL').toUpperCase();

    const isAdmin = this.isDirectoryAdmin(user);
    const rawUserId = user?.id ?? user?.userId ?? user?.sub ?? null;
    const userId = rawUserId != null && !isNaN(Number(rawUserId)) ? Number(rawUserId) : null;
    const rawEmpId = user?.employee?.id ?? user?.employeeId ?? null;
    let myEmpId: number | null = rawEmpId != null && !isNaN(Number(rawEmpId)) ? Number(rawEmpId) : null;
    if (!isAdmin && myEmpId == null && userId != null && (this.prisma as any).employee?.findFirst) {
      const emp = await (this.prisma as any).employee.findFirst({
        where: { userId, customerId: tenantId },
        select: { id: true },
      });
      if (emp?.id != null) myEmpId = Number(emp.id);
    }

    const leadWhere: any = { customerId: tenantId, deletedAt: null };
    if (!isAdmin) {
      if (myEmpId != null && userId != null) {
        leadWhere.OR = [{ employeeId: myEmpId }, { employeeId: null, createdById: userId }];
      } else if (myEmpId != null) {
        leadWhere.employeeId = myEmpId;
      } else if (userId != null) {
        leadWhere.employeeId = null;
        leadWhere.createdById = userId;
      } else {
        leadWhere.id = -1;
      }
    }

    const [contacts, leads, customers, conversations] = await Promise.all([
      (this.prisma as any).contact.findMany({
        where: { customerId: tenantId, deletedAt: null },
        include: {
          assignedTo: { select: { id: true, firstName: true, lastName: true, email: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 500,
      }),
      (this.prisma as any).lead.findMany({
        where: leadWhere,
        include: {
          stage: { select: { id: true, name: true, key: true, color: true } },
          employee: { select: { id: true, firstName: true, lastName: true } },
          assignedTo: { select: { id: true, firstName: true, lastName: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 500,
      }),
      (this.prisma as any).customer.findMany({
        where: {
          deletedAt: null,
          NOT: SYSTEM_CUSTOMER_EXCLUSIONS,
          OR: [
            { originLead: { customerId: tenantId, deletedAt: null } },
            { leads: { some: { customerId: tenantId, deletedAt: null } } },
          ],
        },
        include: {
          originLead: {
            select: {
              id: true,
              customerId: true,
              employeeId: true,
              createdById: true,
              title: true,
              status: true,
              source: true,
              deletedAt: true,
              stage: { select: { id: true, name: true, key: true } },
            },
          },
          leads: {
            where: { customerId: tenantId, deletedAt: null },
            select: {
              id: true,
              customerId: true,
              employeeId: true,
              createdById: true,
              status: true,
              source: true,
              stage: { select: { id: true, name: true, key: true } },
            },
            take: 5,
          },
          assignedEmployeeRel: { select: { id: true, firstName: true, lastName: true } },
          subscriptions: {
            where: { deletedAt: null },
            include: { plan: { select: { id: true, name: true } } },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
        orderBy: { updatedAt: 'desc' },
        take: 500,
      }),
      (this.prisma as any).whatsAppConversation.findMany({
        where: { customerId: tenantId },
        orderBy: { lastMessageAt: 'desc' },
        take: 500,
      }),
    ]);

    const byKey = new Map<string, any>();
    const upsertEntry = (key: string, patch: Record<string, any>) => {
      const cur = byKey.get(key) || {
        key,
        name: '',
        phone: '',
        normalizedPhone: '',
        email: null,
        companyName: null,
        source: null,
        categories: [] as string[],
        leadId: null,
        leadStage: null,
        customerId: null,
        customerCode: null,
        planName: null,
        contactId: null,
        conversationId: null,
        unreadCount: 0,
        lastMessageAt: null,
        lastMessagePreview: null,
        isWindowOpen: false,
        assignedEmployeeId: null,
        assignedEmployeeName: null,
        tags: [] as string[],
        notes: null,
        whatsappOptIn: false,
      };
      const categories = new Set([...(cur.categories || []), ...(patch.categories || [])]);
      const tags = new Set([...(cur.tags || []), ...(patch.tags || [])]);
      byKey.set(key, {
        ...cur,
        ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined && v !== null && v !== '')),
        categories: [...categories],
        tags: [...tags],
      });
    };

    const eligibleLeadIds = new Set<number>();
    const eligibleCustomerIds = new Set<number>();

    for (const l of leads || []) {
      if (!isAdmin) {
        const isMine =
          (myEmpId != null && l.employeeId != null && Number(l.employeeId) === myEmpId) ||
          (l.employeeId == null && userId != null && l.createdById != null && Number(l.createdById) === userId);
        if (!isMine) continue;
      }
      if (l.id != null) eligibleLeadIds.add(Number(l.id));
      const norm = this.normalizeWhatsAppPhone(l.phone);
      const key = norm ? `p:${norm.last10}` : `lead:${l.id}`;
      const empName = l.employee
        ? `${l.employee.firstName || ''} ${l.employee.lastName || ''}`.trim()
        : l.assignedTo
        ? `${l.assignedTo.firstName || ''} ${l.assignedTo.lastName || ''}`.trim()
        : null;
      upsertEntry(key, {
        name: l.companyName || `${l.firstName || ''} ${l.lastName || ''}`.trim() || l.title,
        phone: norm?.displayPhone || l.phone || '',
        normalizedPhone: norm?.normalizedPhone || '',
        email: l.email,
        companyName: l.companyName,
        source: l.source || 'CRM_LEAD',
        categories: ['CRM_LEADS'],
        leadId: l.id,
        leadStage: l.stage?.name || l.status,
        assignedEmployeeId: l.employeeId || null,
        assignedEmployeeName: empName,
      });
    }

    const isLeadWon = (lead: any): boolean => {
      if (!lead || lead.deletedAt) return false;
      const key = String(lead.stage?.key || '').trim().toUpperCase();
      const name = String(lead.stage?.name || '').trim().toLowerCase();
      const status = String(lead.status || '').trim().toUpperCase();
      if (key === 'WON' || name === 'won') return true;
      if (status === 'WON' || status === 'CONVERTED') {
        if (lead.stage && key && key !== 'WON' && name !== 'won') return false;
        return true;
      }
      return false;
    };

    for (const c of customers || []) {
      const origin = c.originLead && !c.originLead.deletedAt ? c.originLead : null;
      const linkedLead =
        origin ||
        (Array.isArray(c.leads) ? c.leads.find((ld: any) => ld && !ld.deletedAt) : null);
      if (!linkedLead) continue;
      if (linkedLead.customerId !== undefined && Number(linkedLead.customerId) !== tenantId) {
        continue;
      }
      if (!isLeadWon(linkedLead)) continue;
      if (!isAdmin) {
        const isCustMine =
          (myEmpId != null &&
            ((linkedLead.employeeId != null && Number(linkedLead.employeeId) === myEmpId) ||
              (linkedLead.employeeId == null &&
                c.assignedEmployeeId != null &&
                Number(c.assignedEmployeeId) === myEmpId))) ||
          (linkedLead.employeeId == null &&
            c.assignedEmployeeId == null &&
            userId != null &&
            linkedLead.createdById != null &&
            Number(linkedLead.createdById) === userId);
        if (!isCustMine) continue;
      }
      if (c.id != null) eligibleCustomerIds.add(Number(c.id));
      if (linkedLead.id != null) eligibleLeadIds.add(Number(linkedLead.id));

      const norm = this.normalizeWhatsAppPhone(c.phone);
      const key = norm ? `p:${norm.last10}` : `cust:${c.id}`;
      const empName = c.assignedEmployeeRel
        ? `${c.assignedEmployeeRel.firstName || ''} ${c.assignedEmployeeRel.lastName || ''}`.trim()
        : c.assignedEmployee || null;
      upsertEntry(key, {
        name: c.companyName || c.name,
        phone: norm?.displayPhone || c.phone || '',
        normalizedPhone: norm?.normalizedPhone || '',
        email: c.email,
        companyName: c.companyName || c.name,
        source: c.source || linkedLead.source || 'WON_CUSTOMER',
        categories: ['WON_CUSTOMERS'],
        customerId: c.id,
        customerCode: `CUST-${String(c.id).padStart(4, '0')}`,
        leadId: c.leadId || linkedLead.id || undefined,
        leadStage: linkedLead.stage?.name || linkedLead.status || 'Won',
        planName: c.subscriptions?.[0]?.plan?.name || null,
        assignedEmployeeId: c.assignedEmployeeId || null,
        assignedEmployeeName: empName,
        profilePictureUrl:
          typeof c.logo === 'string' &&
          (c.logo.trim().startsWith('https://') ||
            c.logo.trim().startsWith('http://') ||
            c.logo.trim().startsWith('/'))
            ? c.logo.trim()
            : null,
      });
    }

    for (const ct of contacts || []) {
      if (!isAdmin) {
        const isContactMine =
          (userId != null && ct.assignedToId != null && Number(ct.assignedToId) === userId) ||
          (ct.linkedLeadId != null && eligibleLeadIds.has(Number(ct.linkedLeadId))) ||
          (ct.linkedCustomerId != null && eligibleCustomerIds.has(Number(ct.linkedCustomerId)));
        if (!isContactMine) continue;
      }
      const norm = this.normalizeWhatsAppPhone(ct.normalizedPhone || ct.mobile || ct.phone, ct.countryCode || '+91');
      const key = norm ? `p:${norm.last10}` : `contact:${ct.id}`;
      const isImported = String(ct.source || '').toUpperCase() === 'CSV_IMPORT';
      const fullName = `${ct.firstName || ''} ${ct.lastName || ''}`.trim();
      const addedByName = ct.assignedTo
        ? `${ct.assignedTo.firstName || ''} ${ct.assignedTo.lastName || ''}`.trim() || ct.assignedTo.email || null
        : null;
      upsertEntry(key, {
        name: fullName || ct.companyName || '',
        phone: norm?.displayPhone || ct.mobile || ct.phone || '',
        normalizedPhone: norm?.normalizedPhone || '',
        email: ct.email,
        companyName: ct.companyName,
        source: ct.source || 'CONTACT',
        categories: isImported ? ['IMPORTED'] : ['CONTACT'],
        contactId: ct.id,
        countryCode: ct.countryCode || '+91',
        assignedToId: ct.assignedToId || null,
        addedByName,
        leadId: ct.linkedLeadId || undefined,
        customerId: ct.linkedCustomerId || undefined,
        tags: Array.isArray(ct.tags) ? ct.tags : [],
        notes: ct.notes,
        whatsappOptIn: ct.whatsappOptIn,
      });
    }

    for (const conv of conversations || []) {
      if (!isAdmin) {
        const ownedByOther =
          myEmpId != null && conv.assignedEmployeeId != null && Number(conv.assignedEmployeeId) !== myEmpId;
        if (ownedByOther) continue;
        const isConvMine =
          (myEmpId != null && conv.assignedEmployeeId != null && Number(conv.assignedEmployeeId) === myEmpId) ||
          (conv.linkedLeadId != null && eligibleLeadIds.has(Number(conv.linkedLeadId))) ||
          (conv.linkedCustomerId != null && eligibleCustomerIds.has(Number(conv.linkedCustomerId)));
        if (!isConvMine) continue;
      }
      const norm = this.normalizeWhatsAppPhone(conv.phone);
      const key = norm ? `p:${norm.last10}` : `conv:${conv.id}`;
      const windowOpen = conv.lastCustomerMessageAt
        ? Date.now() - new Date(conv.lastCustomerMessageAt).getTime() <= 24 * 60 * 60 * 1000
        : false;
      upsertEntry(key, {
        name: conv.profileName || undefined,
        phone: norm?.displayPhone || `+${conv.phone}`,
        normalizedPhone: norm?.normalizedPhone || conv.phone,
        categories: ['CONVERSATIONS'],
        conversationId: conv.id,
        unreadCount: conv.unreadCount || 0,
        lastMessageAt: conv.lastMessageAt,
        lastMessagePreview: conv.lastMessagePreview,
        isWindowOpen: windowOpen,
        tags: Array.isArray(conv.tags) ? conv.tags : [],
        assignedEmployeeId: conv.assignedEmployeeId || undefined,
        leadId: conv.linkedLeadId || undefined,
        customerId: conv.linkedCustomerId || undefined,
      });
    }

    const allItems = [...byKey.values()];
    const counts = {
      all: allItems.length,
      crmLeads: allItems.filter((i) => i.categories.includes('CRM_LEADS')).length,
      wonCustomers: allItems.filter((i) => i.categories.includes('WON_CUSTOMERS')).length,
      imported: allItems.filter((i) => i.categories.includes('IMPORTED')).length,
      conversations: allItems.filter((i) => i.categories.includes('CONVERSATIONS')).length,
    };

    let filtered = allItems;
    if (tab === 'CRM_LEADS') filtered = filtered.filter((i) => i.categories.includes('CRM_LEADS'));
    else if (tab === 'WON_CUSTOMERS') filtered = filtered.filter((i) => i.categories.includes('WON_CUSTOMERS'));
    else if (tab === 'IMPORTED') filtered = filtered.filter((i) => i.categories.includes('IMPORTED'));
    else if (tab === 'CONVERSATIONS') filtered = filtered.filter((i) => i.categories.includes('CONVERSATIONS'));

    if (query.search && query.search.trim()) {
      const q = query.search.trim().toLowerCase();
      filtered = filtered.filter(
        (i) =>
          String(i.name || '').toLowerCase().includes(q) ||
          String(i.phone || '').toLowerCase().includes(q) ||
          String(i.companyName || '').toLowerCase().includes(q) ||
          String(i.email || '').toLowerCase().includes(q),
      );
    }
    if (query.source && query.source !== 'ALL') {
      filtered = filtered.filter((i) => String(i.source || '').toUpperCase() === query.source!.toUpperCase());
    }
    if (query.stage && query.stage !== 'ALL') {
      filtered = filtered.filter((i) => String(i.leadStage || '').toUpperCase() === query.stage!.toUpperCase());
    }
    if (query.assignedEmployeeId && !isNaN(Number(query.assignedEmployeeId))) {
      filtered = filtered.filter((i) => Number(i.assignedEmployeeId) === Number(query.assignedEmployeeId));
    }
    if (query.tag && query.tag.trim()) {
      const t = query.tag.trim().toLowerCase();
      filtered = filtered.filter((i) => (i.tags || []).some((tg: string) => tg.toLowerCase() === t));
    }

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const paged = filtered.slice((page - 1) * limit, page * limit);

    return {
      data: paged,
      meta: { total, page, limit, totalPages, counts },
    };
  }
}
