import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import * as crypto from 'crypto';
import * as ExcelJS from 'exceljs';
import {
  AgentCallAvailability,
  CallCampaignStatus,
  CallDirection,
  CallLifecycleStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isUserAdmin, isUserSuperAdmin } from '../../common/utils/role.util';
import { AsteriskAriClient } from './asterisk-ari.client';
import { formatE164India, normalizePhoneDigits } from './telephony.crypto';
import { TelephonyGateway } from './telephony.gateway';

@Injectable()
export class CampaignExecutionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CampaignExecutionService.name);
  private workerTimer: NodeJS.Timeout | null = null;
  private isTickRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ari: AsteriskAriClient,
    private readonly gateway: TelephonyGateway,
  ) {}

  onModuleInit() {
    // Recover stale locks on startup and run campaign tick every 15s (non-blocking)
    this.recoverStaleContacts().catch(() => undefined);
    if (process.env.NODE_ENV !== 'test') {
      this.workerTimer = setInterval(() => {
        this.processRunningCampaignsTick().catch((e) =>
          this.logger.warn(`[CAMPAIGN_TICK_WARN] ${e?.message}`),
        );
      }, 15000);
    }
  }

  onModuleDestroy() {
    if (this.workerTimer) {
      clearInterval(this.workerTimer);
      this.workerTimer = null;
    }
  }

  private assertAdmin(user: any) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException('Only authorized Admin or Super Admin users can manage calling campaigns.');
    }
  }

  private resolveTenantId(user: any): number | null {
    if (isUserSuperAdmin(user)) return null;
    const cid = Number(user?.customerId);
    return Number.isInteger(cid) && cid > 0 ? cid : null;
  }

  private async logExec(campaignId: number, event: string, message: string, level = 'INFO', recipientId?: number, details?: any) {
    try {
      await this.prisma.campaignExecutionLog.create({
        data: { campaignId, recipientId: recipientId ?? null, level, event, message, details: details || undefined },
      });
    } catch {
      // non-fatal
    }
  }

  // ───────────────────────── Campaign CRUD ─────────────────────────

  async listCampaigns(user: any, query: { campaignType?: string; status?: string; search?: string; page?: number; limit?: number }) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const where: Prisma.CallCampaignWhereInput = {
      ...(tenantId !== null ? { tenantId } : {}),
    };
    if (query.campaignType) where.campaignType = query.campaignType;
    if (query.status) where.status = query.status as CallCampaignStatus;
    if (query.search?.trim()) {
      where.OR = [
        { name: { contains: query.search.trim(), mode: 'insensitive' } },
        { description: { contains: query.search.trim(), mode: 'insensitive' } },
      ];
    }

    const [total, data] = await Promise.all([
      this.prisma.callCampaign.count({ where }),
      this.prisma.callCampaign.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          _count: { select: { recipients: true, calls: true, callbacks: true } },
        },
      }),
    ]);

    return { data, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
  }

  async getCampaign(user: any, id: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const campaign = await this.prisma.callCampaign.findFirst({
      where: { id, ...(tenantId !== null ? { tenantId } : {}) },
      include: {
        _count: { select: { recipients: true, calls: true, callbacks: true, importJobs: true } },
        executionLogs: { orderBy: { createdAt: 'desc' }, take: 25 },
      },
    });
    if (!campaign) throw new NotFoundException(`Campaign #${id} not found.`);
    return campaign;
  }

  async createCampaign(user: any, body: any) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    if (!body?.name?.trim()) throw new BadRequestException('Campaign name is required.');
    const campaignType = body.campaignType === 'AUTO_DIALER' ? 'AUTO_DIALER' : 'AUTO_IVR';
    if (campaignType === 'AUTO_DIALER' && body.dialingStrategy === 'PREDICTIVE') {
      throw new BadRequestException('Predictive dialing is disabled by compliance policy. Use PREVIEW, PROGRESSIVE, or POWER.');
    }

    const created = await this.prisma.callCampaign.create({
      data: {
        name: body.name.trim(),
        description: body.description || null,
        campaignType,
        dialingStrategy: campaignType === 'AUTO_DIALER' ? (body.dialingStrategy || 'PROGRESSIVE') : null,
        priority: Math.min(10, Math.max(1, Number(body.priority) || 5)),
        status: CallCampaignStatus.DRAFT,
        ivrFlowId: body.ivrFlowId ? Number(body.ivrFlowId) : null,
        sipTrunkId: body.sipTrunkId ? Number(body.sipTrunkId) : null,
        queueId: body.queueId ? Number(body.queueId) : null,
        businessHoursId: body.businessHoursId ? Number(body.businessHoursId) : null,
        callerId: body.callerId || null,
        language: body.language || 'en-IN',
        audioPromptText: body.audioPromptText || null,
        collectDtmf: Boolean(body.collectDtmf),
        keypadConfigJson: body.keypadConfigJson || null,
        scheduleJson: body.scheduleJson || { timezone: 'Asia/Kolkata' },
        maxConcurrentCalls: Math.min(20, Math.max(1, Number(body.maxConcurrentCalls) || 3)),
        callsPerMinute: Math.min(60, Math.max(1, Number(body.callsPerMinute) || 10)),
        dailyLimit: Math.max(1, Number(body.dailyLimit) || 200),
        maxRetries: Math.min(5, Math.max(0, Number(body.maxRetries) || 1)),
        retryIntervalMinutes: Math.max(5, Number(body.retryIntervalMinutes) || 15),
        maxAttemptsPerContact: Math.max(1, Number(body.maxAttemptsPerContact) || 2),
        consentVerified: Boolean(body.consentVerified),
        dltVoiceApproved: Boolean(body.dltVoiceApproved),
        scheduledAt: body.scheduledAt ? new Date(body.scheduledAt) : null,
        createdById: Number(user?.id) || null,
        tenantId,
      },
    });
    await this.logExec(created.id, 'CAMPAIGN_CREATED', `Campaign "${created.name}" (${created.campaignType}) created.`);
    return created;
  }

  async updateCampaign(user: any, id: number, body: any) {
    this.assertAdmin(user);
    const existing = await this.getCampaign(user, id);
    if (existing.status === CallCampaignStatus.RUNNING) {
      throw new ConflictException('Pause or stop the campaign before editing its configuration.');
    }
    return this.prisma.callCampaign.update({
      where: { id },
      data: {
        name: body.name ? String(body.name).trim() : existing.name,
        description: body.description !== undefined ? body.description : existing.description,
        dialingStrategy: body.dialingStrategy !== undefined ? body.dialingStrategy : existing.dialingStrategy,
        ivrFlowId: body.ivrFlowId !== undefined ? (body.ivrFlowId ? Number(body.ivrFlowId) : null) : existing.ivrFlowId,
        sipTrunkId: body.sipTrunkId !== undefined ? (body.sipTrunkId ? Number(body.sipTrunkId) : null) : existing.sipTrunkId,
        queueId: body.queueId !== undefined ? (body.queueId ? Number(body.queueId) : null) : existing.queueId,
        callerId: body.callerId !== undefined ? body.callerId : existing.callerId,
        language: body.language || existing.language,
        audioPromptText: body.audioPromptText !== undefined ? body.audioPromptText : existing.audioPromptText,
        collectDtmf: body.collectDtmf !== undefined ? Boolean(body.collectDtmf) : existing.collectDtmf,
        keypadConfigJson: body.keypadConfigJson !== undefined ? body.keypadConfigJson : existing.keypadConfigJson,
        scheduleJson: body.scheduleJson !== undefined ? body.scheduleJson : existing.scheduleJson,
        maxConcurrentCalls: body.maxConcurrentCalls ? Math.min(20, Math.max(1, Number(body.maxConcurrentCalls))) : existing.maxConcurrentCalls,
        callsPerMinute: body.callsPerMinute ? Math.min(60, Math.max(1, Number(body.callsPerMinute))) : existing.callsPerMinute,
        dailyLimit: body.dailyLimit ? Math.max(1, Number(body.dailyLimit)) : existing.dailyLimit,
        retryIntervalMinutes: body.retryIntervalMinutes ? Math.max(5, Number(body.retryIntervalMinutes)) : existing.retryIntervalMinutes,
        maxAttemptsPerContact: body.maxAttemptsPerContact ? Math.max(1, Number(body.maxAttemptsPerContact)) : existing.maxAttemptsPerContact,
        consentVerified: body.consentVerified !== undefined ? Boolean(body.consentVerified) : existing.consentVerified,
        dltVoiceApproved: body.dltVoiceApproved !== undefined ? Boolean(body.dltVoiceApproved) : existing.dltVoiceApproved,
      },
    });
  }

  async deleteCampaign(user: any, id: number) {
    this.assertAdmin(user);
    const existing = await this.getCampaign(user, id);
    if (existing.status === CallCampaignStatus.RUNNING) {
      throw new ConflictException('Cannot delete a running campaign. Stop it first.');
    }
    await this.prisma.callCampaign.delete({ where: { id } });
    return { success: true };
  }

  // ───────────────────────── CRM Contact Selection ─────────────────────────

  async addCrmContacts(
    user: any,
    campaignId: number,
    body: { leadIds?: number[]; customerIds?: number[]; consentConfirmed?: boolean },
  ) {
    this.assertAdmin(user);
    const campaign = await this.getCampaign(user, campaignId);
    const tenantId = this.resolveTenantId(user);
    const leadIds = Array.from(new Set((body.leadIds || []).map(Number).filter((n) => n > 0)));
    const customerIds = Array.from(new Set((body.customerIds || []).map(Number).filter((n) => n > 0)));

    if (leadIds.length === 0 && customerIds.length === 0) {
      throw new BadRequestException('Select at least one CRM lead or customer.');
    }

    const [leads, customers, existingRecipients, suppressions] = await Promise.all([
      leadIds.length
        ? this.prisma.lead.findMany({
            where: { id: { in: leadIds }, deletedAt: null },
            select: { id: true, firstName: true, lastName: true, companyName: true, phone: true, email: true },
          })
        : Promise.resolve([]),
      customerIds.length
        ? this.prisma.customer.findMany({
            where: { id: { in: customerIds }, isDeleted: false },
            select: { id: true, name: true, companyName: true, phone: true, email: true },
          })
        : Promise.resolve([]),
      this.prisma.callCampaignRecipient.findMany({
        where: { campaignId },
        select: { normalizedPhone: true },
      }),
      this.prisma.campaignSuppressionEntry.findMany({
        where: { ...(tenantId !== null ? { tenantId } : {}) },
        select: { normalizedPhone: true },
      }),
    ]);

    const seenPhones = new Set(existingRecipients.map((r) => r.normalizedPhone));
    const suppressedSet = new Set(suppressions.map((s) => s.normalizedPhone));
    const toCreate: Prisma.CallCampaignRecipientCreateManyInput[] = [];
    let skippedDuplicate = 0;
    let skippedInvalid = 0;
    let skippedSuppressed = 0;

    const pushCandidate = (cand: {
      phone?: string | null;
      name?: string | null;
      email?: string | null;
      company?: string | null;
      leadId?: number;
      customerId?: number;
      source: string;
    }) => {
      const norm = normalizePhoneDigits(cand.phone);
      if (norm.length !== 10) {
        skippedInvalid++;
        return;
      }
      if (seenPhones.has(norm)) {
        skippedDuplicate++;
        return;
      }
      if (suppressedSet.has(norm)) {
        skippedSuppressed++;
        return;
      }
      seenPhones.add(norm);
      toCreate.push({
        campaignId: campaign.id,
        phone: formatE164India(norm),
        normalizedPhone: norm,
        name: cand.name || null,
        email: cand.email || null,
        company: cand.company || null,
        leadId: cand.leadId ?? null,
        customerId: cand.customerId ?? null,
        source: cand.source,
        consentConfirmed: Boolean(body.consentConfirmed),
        status: 'PENDING',
      });
    };

    for (const l of leads) {
      pushCandidate({
        phone: l.phone,
        name: [l.firstName, l.lastName].filter(Boolean).join(' ').trim() || l.companyName,
        email: l.email,
        company: l.companyName,
        leadId: l.id,
        source: 'CRM_LEAD',
      });
    }
    for (const c of customers) {
      pushCandidate({
        phone: c.phone,
        name: c.name,
        email: c.email,
        company: c.companyName,
        customerId: c.id,
        source: 'CRM_CUSTOMER',
      });
    }

    if (toCreate.length > 0) {
      await this.prisma.callCampaignRecipient.createMany({ data: toCreate });
    }

    await this.logExec(
      campaign.id,
      'CRM_CONTACTS_ADDED',
      `Added ${toCreate.length} CRM contacts (duplicates=${skippedDuplicate}, invalid=${skippedInvalid}, suppressed=${skippedSuppressed}).`,
    );

    return {
      addedCount: toCreate.length,
      skippedDuplicate,
      skippedInvalid,
      skippedSuppressed,
    };
  }

  // ───────────────────────── Excel / CSV Import ─────────────────────────

  private async parseSpreadsheetBuffer(buffer: Buffer, originalName: string): Promise<{ headers: string[]; rows: Record<string, string>[] }> {
    const ext = (originalName.split('.').pop() || '').toLowerCase();
    if (!['xlsx', 'xls', 'csv'].includes(ext)) {
      throw new BadRequestException('Only XLSX, XLS, and CSV files are supported.');
    }

    const workbook = new ExcelJS.Workbook();
    if (ext === 'csv') {
      const text = buffer.toString('utf8');
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.length < 2) {
        throw new BadRequestException('CSV file must include a header row and at least one contact row.');
      }
      const splitCsvLine = (line: string) =>
        line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((c) => c.replace(/^"|"$/g, '').trim());
      const headers = splitCsvLine(lines[0]);
      const rows = lines.slice(1).map((line) => {
        const vals = splitCsvLine(line);
        const obj: Record<string, string> = {};
        headers.forEach((h, i) => {
          obj[h] = vals[i] ?? '';
        });
        return obj;
      });
      return { headers, rows };
    }

    await workbook.xlsx.load(buffer as any);
    const sheet = workbook.worksheets[0];
    if (!sheet || sheet.rowCount < 2) {
      throw new BadRequestException('Spreadsheet must contain a header row and at least one data row.');
    }
    const headerRow = sheet.getRow(1);
    const headers: string[] = [];
    headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      headers[colNumber - 1] = String(cell.value ?? `Column_${colNumber}`).trim();
    });
    const rows: Record<string, string>[] = [];
    for (let r = 2; r <= sheet.rowCount; r++) {
      const row = sheet.getRow(r);
      const obj: Record<string, string> = {};
      let hasAny = false;
      headers.forEach((h, idx) => {
        if (!h) return;
        const val = row.getCell(idx + 1).text?.trim() ?? '';
        if (val) hasAny = true;
        obj[h] = val;
      });
      if (hasAny) rows.push(obj);
    }
    return { headers: headers.filter(Boolean), rows };
  }

  private autoDetectMapping(headers: string[]) {
    const find = (patterns: RegExp[]) => headers.find((h) => patterns.some((p) => p.test(h.toLowerCase()))) || '';
    return {
      name: find([/name/, /customer/, /contact/]),
      phone: find([/phone/, /mobile/, /number/, /tel/]),
      email: find([/email/, /mail/]),
      company: find([/company/, /business/, /org/]),
      crmId: find([/crm/, /lead_?id/, /customer_?id/]),
      customReference: find([/ref/, /tag/, /note/]),
    };
  }

  async previewImport(
    user: any,
    campaignId: number,
    file: Express.Multer.File,
    customMapping?: Record<string, string>,
  ) {
    this.assertAdmin(user);
    const campaign = await this.getCampaign(user, campaignId);
    const tenantId = this.resolveTenantId(user);
    if (!file?.buffer) throw new BadRequestException('Spreadsheet file is required.');

    const { headers, rows } = await this.parseSpreadsheetBuffer(file.buffer, file.originalname);
    const mapping = { ...this.autoDetectMapping(headers), ...(customMapping || {}) };

    const [existingRecipients, suppressions] = await Promise.all([
      this.prisma.callCampaignRecipient.findMany({ where: { campaignId }, select: { normalizedPhone: true } }),
      this.prisma.campaignSuppressionEntry.findMany({ where: { ...(tenantId !== null ? { tenantId } : {}) }, select: { normalizedPhone: true } }),
    ]);

    const existingSet = new Set(existingRecipients.map((r) => r.normalizedPhone));
    const suppressedSet = new Set(suppressions.map((s) => s.normalizedPhone));
    const fileSeen = new Set<string>();

    let validRows = 0;
    let rejectedRows = 0;
    let duplicateRows = 0;

    const previewRows = rows.slice(0, 500).map((row, index) => {
      const rawPhone = mapping.phone ? row[mapping.phone] : '';
      const norm = normalizePhoneDigits(rawPhone);
      let status = 'VALID';
      let reason = '';
      if (norm.length !== 10) {
        status = 'INVALID';
        reason = 'Invalid phone number';
        rejectedRows++;
      } else if (fileSeen.has(norm) || existingSet.has(norm)) {
        status = 'DUPLICATE';
        reason = 'Duplicate phone number';
        duplicateRows++;
      } else if (suppressedSet.has(norm)) {
        status = 'SUPPRESSED';
        reason = 'Opted out / DNC';
        rejectedRows++;
      } else {
        fileSeen.add(norm);
        validRows++;
      }
      return {
        rowNumber: index + 2,
        name: mapping.name ? row[mapping.name] : '',
        phone: rawPhone,
        normalizedPhone: norm,
        email: mapping.email ? row[mapping.email] : '',
        company: mapping.company ? row[mapping.company] : '',
        crmId: mapping.crmId ? row[mapping.crmId] : '',
        customReference: mapping.customReference ? row[mapping.customReference] : '',
        status,
        reason,
      };
    });

    const job = await this.prisma.campaignImportJob.create({
      data: {
        campaignId: campaign.id,
        filename: file.originalname,
        fileType: (file.originalname.split('.').pop() || 'csv').toLowerCase(),
        totalRows: rows.length,
        validRows,
        rejectedRows,
        duplicateRows,
        detectedColumnsJson: headers,
        columnMappingJson: mapping,
        previewRowsJson: previewRows,
        status: 'PREVIEW',
        createdById: Number(user?.id) || null,
      },
    });

    return job;
  }

  async confirmImport(
    user: any,
    campaignId: number,
    jobId: number,
    opts?: { consentConfirmed?: boolean },
  ) {
    this.assertAdmin(user);
    await this.getCampaign(user, campaignId);
    const job = await this.prisma.campaignImportJob.findFirst({ where: { id: jobId, campaignId } });
    if (!job) throw new NotFoundException('Import job not found.');
    if (job.status === 'COMPLETED') {
      throw new ConflictException('This import job has already been confirmed.');
    }

    const preview = (job.previewRowsJson as any[]) || [];
    const valid = preview.filter((r) => r.status === 'VALID');
    if (valid.length > 0) {
      await this.prisma.callCampaignRecipient.createMany({
        data: valid.map((r) => ({
          campaignId,
          phone: formatE164India(r.normalizedPhone),
          normalizedPhone: r.normalizedPhone,
          name: r.name || null,
          email: r.email || null,
          company: r.company || null,
          customReference: r.customReference || null,
          source: job.fileType.toUpperCase() === 'CSV' ? 'CSV' : 'EXCEL',
          consentConfirmed: Boolean(opts?.consentConfirmed),
          status: 'PENDING',
        })),
      });
    }

    const updated = await this.prisma.campaignImportJob.update({
      where: { id: jobId },
      data: { status: 'COMPLETED' },
    });

    await this.logExec(campaignId, 'IMPORT_CONFIRMED', `Imported ${valid.length} valid contacts from ${job.filename}.`);
    return { job: updated, importedCount: valid.length };
  }

  async getImportJob(user: any, campaignId: number, jobId: number) {
    this.assertAdmin(user);
    const job = await this.prisma.campaignImportJob.findFirst({ where: { id: jobId, campaignId } });
    if (!job) throw new NotFoundException('Import job not found.');
    return job;
  }

  // ───────────────────────── Lifecycle & Execution Engine ─────────────────────────

  async startOrControlCampaign(user: any, id: number, action: 'start' | 'pause' | 'resume' | 'stop') {
    this.assertAdmin(user);
    const campaign = await this.getCampaign(user, id);

    if (action === 'start' || action === 'resume') {
      if (!campaign.consentVerified || !campaign.dltVoiceApproved) {
        throw new BadRequestException(
          'TRAI/TCCCPR compliance check failed: confirm customer consent and approved voice DLT/numbering series before activating.',
        );
      }
      const trunk = await this.prisma.sipTrunk.findFirst({
        where: { isActive: true, ...(campaign.sipTrunkId ? { id: campaign.sipTrunkId } : {}) },
      });
      if (!trunk) {
        throw new BadRequestException('No active SIP trunk configured. Configure a SIP trunk first.');
      }
      if (campaign.campaignType === 'AUTO_DIALER') {
        const onlineAgents = await this.prisma.employeeExtension.count({
          where: {
            availability: AgentCallAvailability.ONLINE,
            ...(campaign.queueId ? { queueId: campaign.queueId } : {}),
          },
        });
        if (onlineAgents === 0) {
          throw new BadRequestException(
            'Auto Dialer requires at least one ONLINE employee extension before starting (prevents connecting customers to silence).',
          );
        }
      }
      const pendingCount = await this.prisma.callCampaignRecipient.count({
        where: { campaignId: id, status: 'PENDING' },
      });
      if (action === 'start' && pendingCount === 0) {
        throw new BadRequestException('Add at least one eligible contact before starting the campaign.');
      }
    }

    const nextStatus =
      action === 'start' || action === 'resume'
        ? CallCampaignStatus.RUNNING
        : action === 'pause'
        ? CallCampaignStatus.PAUSED
        : CallCampaignStatus.STOPPED;

    const updated = await this.prisma.callCampaign.update({
      where: { id },
      data: {
        status: nextStatus,
        ...(action === 'start' && !campaign.startedAt ? { startedAt: new Date() } : {}),
        ...(action === 'stop' ? { completedAt: new Date() } : {}),
      },
    });
    await this.logExec(id, `CAMPAIGN_${action.toUpperCase()}`, `Campaign transitioned to ${nextStatus}.`);
    return updated;
  }

  async recoverStaleContacts() {
    const staleCutoff = new Date(Date.now() - 5 * 60 * 1000);
    await this.prisma.callCampaignRecipient.updateMany({
      where: { status: { in: ['QUEUED', 'DIALING'] }, lockedAt: { lt: staleCutoff } },
      data: { status: 'PENDING', lockedAt: null },
    });
  }

  async processRunningCampaignsTick() {
    if (this.isTickRunning) return;
    this.isTickRunning = true;
    try {
      const running = await this.prisma.callCampaign.findMany({
        where: { status: CallCampaignStatus.RUNNING },
        orderBy: [{ priority: 'desc' }, { id: 'asc' }],
      });
      for (const camp of running) {
        await this.dispatchCampaignBatch(camp);
      }
    } finally {
      this.isTickRunning = false;
    }
  }

  private async dispatchCampaignBatch(camp: any) {
    const now = new Date();
    const activeDialing = await this.prisma.callCampaignRecipient.count({
      where: { campaignId: camp.id, status: { in: ['QUEUED', 'DIALING', 'RINGING'] } },
    });
    const slots = Math.max(0, camp.maxConcurrentCalls - activeDialing);
    if (slots === 0) return;

    const candidates = await this.prisma.callCampaignRecipient.findMany({
      where: {
        campaignId: camp.id,
        status: 'PENDING',
        attempts: { lt: camp.maxAttemptsPerContact },
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
      },
      take: slots,
      orderBy: { id: 'asc' },
    });

    for (const contact of candidates) {
      const lockRes = await this.prisma.callCampaignRecipient.updateMany({
        where: { id: contact.id, status: 'PENDING' },
        data: { status: 'QUEUED', lockedAt: now, attempts: { increment: 1 }, lastAttemptAt: now },
      });
      if (lockRes.count === 0) continue;

      try {
        const callUuid = crypto.randomUUID();
        const { channelId } = await this.ari.originateCall({
          endpoint: `PJSIP/${contact.normalizedPhone}@sip-trunk`,
          extension: contact.normalizedPhone,
          context: 'to-sip-trunk',
          callerId: camp.callerId || undefined,
          variables: {
            QB_CALL_UUID: callUuid,
            QB_CAMPAIGN_ID: String(camp.id),
            QB_RECIPIENT_ID: String(contact.id),
            QB_MODE: camp.campaignType,
          },
        });
        await this.prisma.callCampaignRecipient.update({
          where: { id: contact.id },
          data: { status: 'DIALING' },
        });
        await this.prisma.callRecord.create({
          data: {
            callUuid,
            asteriskChannelId: channelId,
            direction: CallDirection.OUTBOUND_CAMPAIGN,
            status: CallLifecycleStatus.INITIATED,
            fromNumber: camp.callerId || 'CAMPAIGN',
            toNumber: contact.phone,
            normalizedCaller: contact.normalizedPhone,
            callerName: contact.name,
            leadId: contact.leadId,
            customerId: contact.customerId,
            campaignId: camp.id,
            tenantId: camp.tenantId,
          },
        });
      } catch (err: any) {
        const retryAt =
          contact.attempts + 1 < camp.maxAttemptsPerContact
            ? new Date(Date.now() + camp.retryIntervalMinutes * 60 * 1000)
            : null;
        await this.prisma.callCampaignRecipient.update({
          where: { id: contact.id },
          data: {
            status: retryAt ? 'PENDING' : 'FAILED',
            lockedAt: null,
            nextRetryAt: retryAt,
            outcome: err?.message || 'Asterisk originate failed',
          },
        });
        await this.logExec(camp.id, 'ORIGINATE_FAILED', err?.message || 'Originate failed', 'WARN', contact.id);
      }
    }
  }

  async sendTestCall(user: any, campaignId: number, toNumber: string) {
    this.assertAdmin(user);
    const camp = await this.getCampaign(user, campaignId);
    const norm = normalizePhoneDigits(toNumber);
    if (norm.length !== 10) throw new BadRequestException('Enter a valid 10-digit test phone number.');

    const callUuid = crypto.randomUUID();
    const { channelId } = await this.ari.originateCall({
      endpoint: `PJSIP/${norm}@sip-trunk`,
      extension: norm,
      context: 'to-sip-trunk',
      callerId: camp.callerId || undefined,
      variables: { QB_CALL_UUID: callUuid, QB_CAMPAIGN_ID: String(camp.id), QB_TEST: 'true' },
    });

    return this.prisma.callRecord.create({
      data: {
        callUuid,
        asteriskChannelId: channelId,
        direction: CallDirection.OUTBOUND_CAMPAIGN,
        status: CallLifecycleStatus.INITIATED,
        fromNumber: camp.callerId || 'TEST',
        toNumber: formatE164India(norm),
        normalizedCaller: norm,
        campaignId: camp.id,
        tenantId: camp.tenantId,
      },
    });
  }

  // ───────────────────────── Stats, Contacts, Callbacks & DNC ─────────────────────────

  async getCampaignStats(user: any, campaignId: number) {
    const camp = await this.getCampaign(user, campaignId);
    const grouped = await this.prisma.callCampaignRecipient.groupBy({
      by: ['status'],
      where: { campaignId },
      _count: { _all: true },
    });
    const map: Record<string, number> = {};
    grouped.forEach((g) => (map[g.status] = g._count._all));
    const c = (s: string) => map[s] || 0;
    const totalContacts = Object.values(map).reduce((a, b) => a + b, 0);
    const answeredCalls = c('ANSWERED') + c('CONNECTED') + c('COMPLETED');

    return {
      campaign: camp,
      counts: {
        totalContacts,
        eligibleContacts: totalContacts - c('REJECTED'),
        pendingCalls: c('PENDING'),
        callsQueued: c('QUEUED'),
        callsDialing: c('DIALING'),
        ringingCalls: c('RINGING'),
        answeredCalls,
        connectedCalls: c('CONNECTED'),
        completedCalls: c('COMPLETED'),
        busyCalls: c('BUSY'),
        noAnswer: c('NO_ANSWER'),
        failedCalls: c('FAILED'),
        optedOut: c('OPTED_OUT'),
        callbackRequests: c('CALLBACK_REQUESTED'),
        remainingContacts: c('PENDING') + c('QUEUED') + c('DIALING') + c('RINGING'),
      },
      rates: {
        answerRate: totalContacts ? Number(((answeredCalls / totalContacts) * 100).toFixed(1)) : 0,
        completionRate: totalContacts ? Number(((c('COMPLETED') / totalContacts) * 100).toFixed(1)) : 0,
      },
    };
  }

  async getCampaignContacts(user: any, campaignId: number, query: { status?: string; search?: string; page?: number; limit?: number }) {
    await this.getCampaign(user, campaignId);
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const where: Prisma.CallCampaignRecipientWhereInput = { campaignId };
    if (query.status) where.status = query.status;
    if (query.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { name: { contains: s, mode: 'insensitive' } },
        { phone: { contains: s } },
        { company: { contains: s, mode: 'insensitive' } },
      ];
    }
    const [total, data] = await Promise.all([
      this.prisma.callCampaignRecipient.count({ where }),
      this.prisma.callCampaignRecipient.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return { data, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
  }

  async getCampaignCallLogs(user: any, campaignId: number) {
    await this.getCampaign(user, campaignId);
    return this.prisma.callRecord.findMany({
      where: { campaignId },
      orderBy: { startedAt: 'desc' },
      take: 100,
    });
  }

  async listCallbacks(user: any, campaignId?: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    return this.prisma.callbackRequest.findMany({
      where: {
        ...(tenantId !== null ? { tenantId } : {}),
        ...(campaignId ? { campaignId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async createCallbackRequest(params: {
    campaignId?: number;
    callId?: number;
    recipientId?: number;
    phone: string;
    contactName?: string;
    departmentName?: string;
    customerId?: number;
    leadId?: number;
    tenantId?: number | null;
  }) {
    const norm = normalizePhoneDigits(params.phone);
    if (params.callId) {
      const dup = await this.prisma.callbackRequest.findFirst({ where: { callId: params.callId } });
      if (dup) return dup;
    }
    return this.prisma.callbackRequest.create({
      data: {
        campaignId: params.campaignId ?? null,
        callId: params.callId ?? null,
        recipientId: params.recipientId ?? null,
        phone: formatE164India(norm),
        normalizedPhone: norm,
        contactName: params.contactName ?? null,
        departmentName: params.departmentName ?? 'Sales',
        customerId: params.customerId ?? null,
        leadId: params.leadId ?? null,
        tenantId: params.tenantId ?? null,
        status: 'PENDING',
      },
    });
  }

  async completeCallback(user: any, id: number, body: { outcome?: string; notes?: string }) {
    this.assertAdmin(user);
    return this.prisma.callbackRequest.update({
      where: { id },
      data: {
        status: 'COMPLETED',
        outcome: body.outcome || 'Completed',
        notes: body.notes || null,
        completedAt: new Date(),
      },
    });
  }

  async addSuppression(user: any, phone: string, reason = 'MANUAL', sourceCampaignId?: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const norm = normalizePhoneDigits(phone);
    if (norm.length !== 10) throw new BadRequestException('Valid 10-digit phone required.');
    const existing = await this.prisma.campaignSuppressionEntry.findFirst({
      where: { normalizedPhone: norm, tenantId },
    });
    if (existing) return existing;
    return this.prisma.campaignSuppressionEntry.create({
      data: {
        phone: formatE164India(norm),
        normalizedPhone: norm,
        reason,
        sourceCampaignId: sourceCampaignId ?? null,
        tenantId,
      },
    });
  }

  async listSuppressions(user: any) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    return this.prisma.campaignSuppressionEntry.findMany({
      where: { ...(tenantId !== null ? { tenantId } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }
}
