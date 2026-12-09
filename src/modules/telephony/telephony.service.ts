import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import * as crypto from 'crypto';
import {
  AgentCallAvailability,
  CallCampaignStatus,
  CallDirection,
  CallLifecycleStatus,
  CallQueueStrategy,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../s3/s3.service';
import { isUserAdmin, isUserSuperAdmin } from '../../common/utils/role.util';
import { AsteriskAriClient } from './asterisk-ari.client';
import { TelephonyGateway } from './telephony.gateway';
import {
  encryptTelephonySecret,
  formatE164India,
  maskSecret,
  normalizePhoneDigits,
} from './telephony.crypto';

@Injectable()
export class TelephonyService {
  private readonly logger = new Logger(TelephonyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ari: AsteriskAriClient,
    private readonly gateway: TelephonyGateway,
    @Optional() private readonly s3?: S3Service,
  ) {}

  private assertAdmin(user: any) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException('Only authorized Admin or Super Admin users can manage Telephony & IVR.');
    }
  }

  private resolveTenantId(user: any): number | null {
    if (isUserSuperAdmin(user)) return null;
    const cid = Number(user?.customerId);
    return Number.isInteger(cid) && cid > 0 ? cid : null;
  }

  private actorName(user: any): string {
    return (
      [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() ||
      user?.name ||
      user?.email ||
      'Admin'
    );
  }

  private async audit(user: any, action: string, entityType: string, entityId: string, details?: any) {
    try {
      await this.prisma.callAuditLog.create({
        data: {
          actorUserId: Number(user?.id) || null,
          actorName: user ? this.actorName(user) : 'System',
          action,
          entityType,
          entityId,
          details: details || undefined,
          tenantId: this.resolveTenantId(user),
        },
      });
    } catch (e: any) {
      this.logger.warn(`[CALL_AUDIT_WARN] ${e?.message}`);
    }
  }

  // ───────────────────────── Dashboard & Reports ─────────────────────────

  async getDashboard(user: any, query: { fromDate?: string; toDate?: string; department?: string; employeeId?: string; direction?: string }) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const where: Prisma.CallRecordWhereInput = {
      ...(tenantId !== null ? { tenantId } : {}),
    };
    if (query.department) where.departmentName = query.department;
    if (query.employeeId) where.employeeId = Number(query.employeeId);
    if (query.direction) where.direction = query.direction as CallDirection;
    if (query.fromDate || query.toDate) {
      where.startedAt = {
        ...(query.fromDate ? { gte: new Date(query.fromDate) } : {}),
        ...(query.toDate ? { lte: new Date(query.toDate) } : {}),
      };
    }

    const [
      totalIncoming,
      totalOutgoing,
      answered,
      missed,
      abandoned,
      activeCalls,
      durationAgg,
      availableEmployees,
      recentCalls,
    ] = await Promise.all([
      this.prisma.callRecord.count({ where: { ...where, direction: CallDirection.INBOUND } }),
      this.prisma.callRecord.count({
        where: { ...where, direction: { in: [CallDirection.OUTBOUND_AGENT, CallDirection.OUTBOUND_CAMPAIGN] } },
      }),
      this.prisma.callRecord.count({
        where: { ...where, status: { in: [CallLifecycleStatus.ANSWERED, CallLifecycleStatus.BRIDGED, CallLifecycleStatus.COMPLETED] } },
      }),
      this.prisma.callRecord.count({ where: { ...where, status: CallLifecycleStatus.NO_ANSWER } }),
      this.prisma.callRecord.count({ where: { ...where, status: CallLifecycleStatus.CANCELLED } }),
      this.prisma.callRecord.count({
        where: {
          ...where,
          status: { in: [CallLifecycleStatus.INITIATED, CallLifecycleStatus.RINGING, CallLifecycleStatus.ANSWERED, CallLifecycleStatus.BRIDGED, CallLifecycleStatus.ON_HOLD] },
        },
      }),
      this.prisma.callRecord.aggregate({
        where,
        _avg: { durationSeconds: true, waitSeconds: true },
      }),
      this.prisma.employeeExtension.count({
        where: { ...(tenantId !== null ? { tenantId } : {}), availability: AgentCallAvailability.ONLINE },
      }),
      this.prisma.callRecord.findMany({
        where,
        orderBy: { startedAt: 'desc' },
        take: 25,
        include: { queue: { select: { name: true } }, recording: { select: { id: true, durationSeconds: true, status: true } } },
      }),
    ]);

    return {
      stats: {
        totalIncoming,
        totalOutgoing,
        answered,
        missed,
        abandoned,
        activeCalls,
        avgDurationSeconds: Math.round(durationAgg._avg?.durationSeconds || 0),
        avgWaitSeconds: Math.round(durationAgg._avg?.waitSeconds || 0),
        availableEmployees,
      },
      recentCalls,
    };
  }

  async listCalls(user: any, query: { direction?: string; status?: string; search?: string; fromDate?: string; toDate?: string; page?: number; limit?: number }) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const where: Prisma.CallRecordWhereInput = {
      ...(tenantId !== null ? { tenantId } : {}),
    };
    if (query.direction) where.direction = query.direction as CallDirection;
    if (query.status) where.status = query.status as CallLifecycleStatus;
    if (query.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { fromNumber: { contains: s, mode: 'insensitive' } },
        { toNumber: { contains: s, mode: 'insensitive' } },
        { callerName: { contains: s, mode: 'insensitive' } },
        { callUuid: { contains: s, mode: 'insensitive' } },
      ];
    }
    if (query.fromDate || query.toDate) {
      where.startedAt = {
        ...(query.fromDate ? { gte: new Date(query.fromDate) } : {}),
        ...(query.toDate ? { lte: new Date(query.toDate) } : {}),
      };
    }
    const [total, data] = await Promise.all([
      this.prisma.callRecord.count({ where }),
      this.prisma.callRecord.findMany({
        where,
        orderBy: { startedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          queue: { select: { id: true, name: true } },
          recording: { select: { id: true, durationSeconds: true, status: true } },
        },
      }),
    ]);
    return { data, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
  }

  // ───────────────────────── SIP Trunk Configuration ─────────────────────────

  private sanitizeTrunk(t: any) {
    if (!t) return null;
    const { sipPasswordEncrypted, ...rest } = t;
    return {
      ...rest,
      hasPassword: Boolean(sipPasswordEncrypted),
      sipPasswordMasked: sipPasswordEncrypted ? maskSecret(sipPasswordEncrypted) : null,
    };
  }

  async listSipTrunks(user: any) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const rows = await this.prisma.sipTrunk.findMany({
      where: { ...(tenantId !== null ? { tenantId } : {}) },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => this.sanitizeTrunk(r));
  }

  async saveSipTrunk(user: any, body: any, id?: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    if (!body?.providerName || !body?.sipServer || !body?.businessNumber) {
      throw new BadRequestException('Provider name, SIP server, and business phone number are required.');
    }

    const data: any = {
      providerName: String(body.providerName).trim(),
      sipServer: String(body.sipServer).trim(),
      sipPort: Number(body.sipPort) || 5060,
      transport: String(body.transport || 'UDP').toUpperCase(),
      authMode: String(body.authMode || 'REGISTRATION').toUpperCase(),
      sipUsername: body.sipUsername ? String(body.sipUsername).trim() : null,
      authorizedIps: Array.isArray(body.authorizedIps)
        ? body.authorizedIps.map((x: any) => String(x).trim()).filter(Boolean)
        : String(body.authorizedIps || '')
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean),
      businessNumber: String(body.businessNumber).trim(),
      callerId: body.callerId ? String(body.callerId).trim() : String(body.businessNumber).trim(),
      maxConcurrentChannels: Math.max(1, Number(body.maxConcurrentChannels) || 10),
      outboundPrefix: body.outboundPrefix ? String(body.outboundPrefix).trim() : null,
      isActive: body.isActive !== false,
      tenantId,
    };

    if (body.sipPassword && String(body.sipPassword).trim()) {
      data.sipPasswordEncrypted = encryptTelephonySecret(String(body.sipPassword).trim());
    }

    const saved = id
      ? await this.prisma.sipTrunk.update({ where: { id }, data })
      : await this.prisma.sipTrunk.create({ data: { ...data, registrationStatus: 'CONFIGURED' } });

    await this.audit(user, id ? 'SIP_TRUNK_UPDATED' : 'SIP_TRUNK_CREATED', 'SipTrunk', String(saved.id), {
      providerName: saved.providerName,
      sipServer: saved.sipServer,
    });

    return this.sanitizeTrunk(saved);
  }

  async testSipTrunkConnection(user: any, id: number) {
    this.assertAdmin(user);
    const trunk = await this.prisma.sipTrunk.findUnique({ where: { id } });
    if (!trunk) throw new NotFoundException('SIP Trunk not found.');

    const ariStatus = await this.ari.ping();
    const status = ariStatus.reachable ? 'ARI_CONNECTED_PENDING_TRUNK_REG' : 'ARI_UNREACHABLE';
    const updated = await this.prisma.sipTrunk.update({
      where: { id },
      data: {
        registrationStatus: status,
        lastTestedAt: new Date(),
        lastError: ariStatus.error || null,
      },
    });

    return {
      trunk: this.sanitizeTrunk(updated),
      ariReachable: ariStatus.reachable,
      ariVersion: ariStatus.version || null,
      message: ariStatus.reachable
        ? `Asterisk ARI (${ariStatus.version}) is reachable. Verify provider SIP trunk registration with ${trunk.providerName}.`
        : ariStatus.error,
    };
  }

  // ───────────────────────── IVR Flow Builder & Versioning ─────────────────────────

  validateIvrGraph(nodes: any[], edges: any[]) {
    if (!Array.isArray(nodes) || nodes.length === 0) {
      throw new BadRequestException('IVR flow must contain at least one node before publishing.');
    }
    const nodeIds = new Set(nodes.map((n) => String(n.id)));
    const hasWelcomeOrEntry = nodes.some((n) => ['WELCOME', 'BUSINESS_HOURS', 'KEYPAD_INPUT', 'VOICE_PROMPT'].includes(String(n.type).toUpperCase()));
    if (!hasWelcomeOrEntry) {
      throw new BadRequestException('IVR flow must start with a Welcome, Prompt, Business Hours, or Keypad node.');
    }
    const hasTerminalOrRoute = nodes.some((n) =>
      ['DEPARTMENT_ROUTING', 'QUEUE', 'EMPLOYEE_EXTENSION', 'VOICEMAIL', 'CALL_TRANSFER', 'END_CALL'].includes(String(n.type).toUpperCase()),
    );
    if (!hasTerminalOrRoute) {
      throw new BadRequestException('IVR flow must include at least one routing, queue, voicemail, or end-call destination.');
    }
    for (const edge of edges || []) {
      if (!nodeIds.has(String(edge.source)) || !nodeIds.has(String(edge.target))) {
        throw new BadRequestException('IVR flow contains a broken connection referencing a deleted node.');
      }
    }
    for (const n of nodes) {
      if (String(n.type).toUpperCase() === 'KEYPAD_INPUT') {
        const outgoing = (edges || []).filter((e) => String(e.source) === String(n.id));
        if (outgoing.length === 0) {
          throw new BadRequestException(`Keypad node "${n.label || n.id}" must have at least one connected destination.`);
        }
      }
    }
  }

  async listIvrFlows(user: any) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    return this.prisma.ivrFlow.findMany({
      where: { ...(tenantId !== null ? { tenantId } : {}) },
      orderBy: { updatedAt: 'desc' },
      include: {
        versions: { orderBy: { versionNumber: 'desc' }, take: 10 },
      },
    });
  }

  async saveIvrFlowDraft(user: any, body: { id?: number; name: string; description?: string; isDefault?: boolean; nodes: any[]; edges: any[] }) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    if (!body?.name?.trim()) throw new BadRequestException('IVR flow name is required.');

    return this.prisma.$transaction(async (tx) => {
      let flow = body.id
        ? await tx.ivrFlow.update({
            where: { id: Number(body.id) },
            data: { name: body.name.trim(), description: body.description || null, isDefault: Boolean(body.isDefault) },
          })
        : await tx.ivrFlow.create({
            data: {
              name: body.name.trim(),
              description: body.description || null,
              isDefault: Boolean(body.isDefault),
              status: 'DRAFT',
              tenantId,
              createdById: Number(user?.id) || null,
            },
          });

      const latestVer = await tx.ivrFlowVersion.findFirst({
        where: { flowId: flow.id },
        orderBy: { versionNumber: 'desc' },
      });
      const nextVersionNumber = (latestVer?.versionNumber || 0) + 1;

      const version = await tx.ivrFlowVersion.create({
        data: {
          flowId: flow.id,
          versionNumber: nextVersionNumber,
          nodesJson: body.nodes || [],
          edgesJson: body.edges || [],
          isPublished: false,
        },
      });

      return { flow, version };
    });
  }

  async publishIvrFlow(user: any, flowId: number, versionId?: number) {
    this.assertAdmin(user);
    const flow = await this.prisma.ivrFlow.findUnique({
      where: { id: flowId },
      include: { versions: { orderBy: { versionNumber: 'desc' } } },
    });
    if (!flow) throw new NotFoundException('IVR flow not found.');

    const targetVer = versionId
      ? flow.versions.find((v) => v.id === versionId)
      : flow.versions[0];
    if (!targetVer) throw new BadRequestException('No IVR flow version available to publish.');

    this.validateIvrGraph(targetVer.nodesJson as any[], targetVer.edgesJson as any[]);

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.ivrFlowVersion.update({
        where: { id: targetVer.id },
        data: {
          isPublished: true,
          publishedAt: new Date(),
          publishedById: Number(user?.id) || null,
          publishedByName: this.actorName(user),
        },
      });
      return tx.ivrFlow.update({
        where: { id: flowId },
        data: { status: 'PUBLISHED', activeVersionId: targetVer.id },
      });
    });

    await this.audit(user, 'IVR_FLOW_PUBLISHED', 'IvrFlow', String(flowId), { versionId: targetVer.id, versionNumber: targetVer.versionNumber });
    return updated;
  }

  // ───────────────────────── Queues, Extensions & Business Hours ─────────────────────────

  async listQueues(user: any) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    return this.prisma.callQueue.findMany({
      where: { ...(tenantId !== null ? { tenantId } : {}) },
      orderBy: { name: 'asc' },
      include: { members: true },
    });
  }

  async saveQueue(user: any, body: any, id?: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    if (!body?.name?.trim()) throw new BadRequestException('Queue name is required.');
    const data = {
      name: body.name.trim(),
      departmentName: body.departmentName || null,
      strategy: (body.strategy || CallQueueStrategy.RING_ALL) as CallQueueStrategy,
      maxWaitSeconds: Math.max(10, Number(body.maxWaitSeconds) || 45),
      fallbackAction: body.fallbackAction || 'VOICEMAIL',
      fallbackTarget: body.fallbackTarget || null,
      isActive: body.isActive !== false,
      tenantId,
    };
    return id
      ? this.prisma.callQueue.update({ where: { id }, data })
      : this.prisma.callQueue.create({ data });
  }

  async listExtensions(user: any) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const rows = await this.prisma.employeeExtension.findMany({
      where: { ...(tenantId !== null ? { tenantId } : {}) },
      orderBy: { extensionNumber: 'asc' },
      include: { queue: { select: { id: true, name: true } } },
    });
    const empIds = rows.map((r) => r.employeeId);
    const emps = empIds.length
      ? await this.prisma.employee.findMany({
          where: { id: { in: empIds } },
          select: { id: true, firstName: true, lastName: true, email: true, employeeCode: true },
        })
      : [];
    const empMap = new Map(emps.map((e) => [e.id, e]));
    return rows.map((r) => {
      const { sipPasswordEncrypted, ...rest } = r;
      const emp = empMap.get(r.employeeId);
      return {
        ...rest,
        employeeName: emp ? `${emp.firstName || ''} ${emp.lastName || ''}`.trim() : `Employee #${r.employeeId}`,
        employeeCode: emp?.employeeCode || null,
        hasSipSecret: Boolean(sipPasswordEncrypted),
      };
    });
  }

  async saveExtension(user: any, body: any, id?: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const employeeId = Number(body.employeeId);
    const extNum = String(body.extensionNumber || '').trim();
    if (!employeeId || !extNum) {
      throw new BadRequestException('Employee and extension number are required.');
    }

    const sipSecret = crypto.randomBytes(16).toString('hex');
    const data: any = {
      employeeId,
      extensionNumber: extNum,
      sipEndpoint: body.sipEndpoint || `PJSIP/${extNum}`,
      departmentName: body.departmentName || null,
      availability: (body.availability || AgentCallAvailability.OFFLINE) as AgentCallAvailability,
      canMakeOutbound: body.canMakeOutbound !== false,
      canReceiveInbound: body.canReceiveInbound !== false,
      canTransfer: body.canTransfer !== false,
      maxConcurrentCalls: Math.max(1, Number(body.maxConcurrentCalls) || 1),
      queueId: body.queueId ? Number(body.queueId) : null,
      tenantId,
    };
    if (!id) {
      data.sipPasswordEncrypted = encryptTelephonySecret(sipSecret);
    }

    const saved = id
      ? await this.prisma.employeeExtension.update({ where: { id }, data })
      : await this.prisma.employeeExtension.upsert({
          where: { employeeId },
          create: data,
          update: data,
        });
    const { sipPasswordEncrypted, ...safe } = saved;
    return safe;
  }

  async listBusinessHours(user: any) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    return this.prisma.telephonyBusinessHours.findMany({
      where: { ...(tenantId !== null ? { tenantId } : {}) },
      orderBy: { createdAt: 'desc' },
    });
  }

  async saveBusinessHours(user: any, body: any, id?: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    if (!body?.name?.trim()) throw new BadRequestException('Schedule name is required.');
    const data = {
      name: body.name.trim(),
      timezone: body.timezone || 'Asia/Kolkata',
      scheduleJson: body.scheduleJson || {},
      holidaysJson: body.holidaysJson || [],
      afterHoursAction: body.afterHoursAction || 'VOICEMAIL',
      afterHoursGreeting: body.afterHoursGreeting || null,
      isDefault: body.isDefault !== false,
      tenantId,
    };
    return id
      ? this.prisma.telephonyBusinessHours.update({ where: { id }, data })
      : this.prisma.telephonyBusinessHours.create({ data });
  }

  // ───────────────────────── Outgoing Agent-Assisted & Campaigns ─────────────────────────

  async initiateOutboundCall(user: any, body: { toNumber: string; leadId?: number; customerId?: number }) {
    const tenantId = this.resolveTenantId(user);
    const empId = Number(user?.employee?.id || user?.employeeId);
    const isAdmin = isUserSuperAdmin(user) || isUserAdmin(user);

    if (!isAdmin && !empId) {
      throw new ForbiddenException('Employee profile is required to place calls.');
    }

    const normalized = normalizePhoneDigits(body.toNumber);
    if (normalized.length < 10) {
      throw new BadRequestException('Enter a valid 10-digit destination phone number.');
    }

    const extension = empId
      ? await this.prisma.employeeExtension.findUnique({ where: { employeeId: empId } })
      : await this.prisma.employeeExtension.findFirst({ where: { ...(tenantId !== null ? { tenantId } : {}) } });

    if (!extension || !extension.canMakeOutbound) {
      throw new ForbiddenException('Your extension is not provisioned or authorized for outbound calling.');
    }

    const trunk = await this.prisma.sipTrunk.findFirst({
      where: { isActive: true, ...(tenantId !== null ? { tenantId } : {}) },
      orderBy: { updatedAt: 'desc' },
    });
    if (!trunk) {
      throw new BadRequestException('No active SIP trunk configured. Configure a SIP trunk in Telephony → SIP & PBX Settings.');
    }

    const callUuid = crypto.randomUUID();
    const e164Target = formatE164India(normalized);

    // Originate through private Asterisk ARI (never mocked — fails honestly if Asterisk/trunk isn't live)
    const { channelId } = await this.ari.originateCall({
      endpoint: extension.sipEndpoint,
      extension: normalized,
      context: 'to-sip-trunk',
      callerId: trunk.callerId || trunk.businessNumber,
      variables: {
        QB_CALL_UUID: callUuid,
        QB_DIRECTION: 'OUTBOUND_AGENT',
        QB_EMPLOYEE_ID: String(extension.employeeId),
      },
    });

    const record = await this.prisma.callRecord.create({
      data: {
        callUuid,
        asteriskChannelId: channelId,
        direction: CallDirection.OUTBOUND_AGENT,
        status: CallLifecycleStatus.INITIATED,
        fromNumber: trunk.callerId || trunk.businessNumber,
        toNumber: e164Target,
        normalizedCaller: normalized,
        leadId: body.leadId ? Number(body.leadId) : null,
        customerId: body.customerId ? Number(body.customerId) : null,
        employeeId: extension.employeeId,
        extensionId: extension.id,
        sipTrunkId: trunk.id,
        departmentName: extension.departmentName,
        tenantId,
      },
    });

    this.gateway.emitCallUpdate(record);
    return record;
  }

  async listCampaigns(user: any) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    return this.prisma.callCampaign.findMany({
      where: { ...(tenantId !== null ? { tenantId } : {}) },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { recipients: true } } },
    });
  }

  async createCampaign(user: any, body: any) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    if (!body?.name?.trim()) throw new BadRequestException('Campaign name is required.');

    return this.prisma.callCampaign.create({
      data: {
        name: body.name.trim(),
        description: body.description || null,
        status: CallCampaignStatus.DRAFT,
        ivrFlowId: body.ivrFlowId ? Number(body.ivrFlowId) : null,
        audioPromptText: body.audioPromptText || null,
        collectDtmf: Boolean(body.collectDtmf),
        maxConcurrentCalls: Math.min(20, Math.max(1, Number(body.maxConcurrentCalls) || 3)),
        callsPerMinute: Math.min(60, Math.max(1, Number(body.callsPerMinute) || 10)),
        dailyLimit: Math.max(1, Number(body.dailyLimit) || 200),
        maxRetries: Math.min(3, Math.max(0, Number(body.maxRetries) || 1)),
        consentVerified: Boolean(body.consentVerified),
        dltVoiceApproved: Boolean(body.dltVoiceApproved),
        scheduledAt: body.scheduledAt ? new Date(body.scheduledAt) : null,
        createdById: Number(user?.id) || null,
        tenantId,
      },
    });
  }

  async updateCampaignStatus(user: any, id: number, action: 'start' | 'pause' | 'resume' | 'stop') {
    this.assertAdmin(user);
    const campaign = await this.prisma.callCampaign.findUnique({ where: { id } });
    if (!campaign) throw new NotFoundException('Campaign not found.');

    if (action === 'start' || action === 'resume') {
      if (!campaign.consentVerified || !campaign.dltVoiceApproved) {
        throw new BadRequestException(
          'TRAI/TCCCPR voice compliance required: confirm customer consent and approved voice DLT/numbering series before starting.',
        );
      }
      const trunk = await this.prisma.sipTrunk.findFirst({ where: { isActive: true } });
      if (!trunk) {
        throw new BadRequestException('No active SIP trunk configured.');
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
        ...(action === 'start' ? { startedAt: new Date() } : {}),
        ...(action === 'stop' ? { completedAt: new Date() } : {}),
      },
    });
    await this.audit(user, `CAMPAIGN_${action.toUpperCase()}`, 'CallCampaign', String(id));
    return updated;
  }

  // ───────────────────────── Asterisk ARI Event Ingestion & CRM Sync ─────────────────────────

  async handleAriEvent(eventKey: string, payload: any) {
    if (!eventKey) throw new BadRequestException('eventKey is required.');
    const dup = await this.prisma.callEvent.findUnique({ where: { eventKey } });
    if (dup) return { deduplicated: true };

    const callUuid = payload.callUuid || payload.channelId;
    const fromNum = String(payload.fromNumber || '');
    const toNum = String(payload.toNumber || '');
    const normalized = normalizePhoneDigits(fromNum);

    let call = await this.prisma.callRecord.findFirst({
      where: { OR: [{ callUuid: String(callUuid) }, { asteriskChannelId: String(payload.channelId || '') }] },
    });

    if (!call) {
      // Match incoming caller to existing Customer or Lead without creating duplicates
      const [matchedCustomer, matchedLead] = normalized.length === 10
        ? await Promise.all([
            this.prisma.customer.findFirst({
              where: { phone: { endsWith: normalized }, isDeleted: false },
              select: { id: true, name: true, assignedEmployeeId: true },
            }),
            this.prisma.lead.findFirst({
              where: { phone: { endsWith: normalized }, deletedAt: null },
              select: { id: true, firstName: true, lastName: true, companyName: true, assignedToId: true },
            }),
          ])
        : [null, null];

      call = await this.prisma.callRecord.create({
        data: {
          callUuid: String(callUuid),
          asteriskChannelId: payload.channelId || null,
          direction: (payload.direction || CallDirection.INBOUND) as CallDirection,
          status: (payload.status || CallLifecycleStatus.RINGING) as CallLifecycleStatus,
          fromNumber: fromNum,
          toNumber: toNum,
          normalizedCaller: normalized || null,
          callerName:
            matchedCustomer?.name ||
            (matchedLead
              ? [matchedLead.firstName, matchedLead.lastName].filter(Boolean).join(' ').trim() || matchedLead.companyName
              : null) ||
            null,
          customerId: matchedCustomer?.id || null,
          leadId: matchedLead?.id || null,
          employeeId: matchedCustomer?.assignedEmployeeId || matchedLead?.assignedToId || null,
        },
      });
    } else if (payload.status) {
      const nextStatus = payload.status as CallLifecycleStatus;
      call = await this.prisma.callRecord.update({
        where: { id: call.id },
        data: {
          status: nextStatus,
          ...(nextStatus === CallLifecycleStatus.ANSWERED && !call.answeredAt ? { answeredAt: new Date() } : {}),
          ...(nextStatus === CallLifecycleStatus.COMPLETED && !call.endedAt
            ? {
                endedAt: new Date(),
                durationSeconds: Number(payload.durationSeconds) || call.durationSeconds,
              }
            : {}),
          ...(payload.dtmfDigits ? { dtmfDigits: String(payload.dtmfDigits) } : {}),
        },
      });
    }

    await this.prisma.callEvent.create({
      data: {
        callId: call.id,
        eventKey,
        eventType: String(payload.eventType || payload.status || 'STATE_UPDATE'),
        status: call.status,
        payload,
      },
    });

    this.gateway.emitCallUpdate(call);
    return { processed: true, call };
  }

  // ───────────────────────── Recordings (Private S3) ─────────────────────────

  async listRecordings(user: any) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    return this.prisma.callRecording.findMany({
      where: { ...(tenantId !== null ? { tenantId } : {}), status: { not: 'DELETED' } },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        call: { select: { id: true, callUuid: true, direction: true, fromNumber: true, toNumber: true, callerName: true, startedAt: true } },
      },
    });
  }

  async getRecordingPlaybackUrl(user: any, recordingId: number) {
    this.assertAdmin(user);
    const rec = await this.prisma.callRecording.findUnique({ where: { id: recordingId } });
    if (!rec || rec.status === 'DELETED') throw new NotFoundException('Recording not found.');
    if (!this.s3) throw new BadRequestException('S3 service is unavailable.');
    const url = await this.s3.getPresignedUrl(rec.s3Key, 120);
    await this.audit(user, 'RECORDING_PLAYBACK_URL_ISSUED', 'CallRecording', String(recordingId));
    return { url, expiresInSeconds: 120 };
  }

  // ───────────────────────── Employee App Endpoints ─────────────────────────

  async getMyEmployeeTelephonyState(user: any) {
    const empId = Number(user?.employee?.id || user?.employeeId);
    if (!empId) throw new ForbiddenException('Employee profile required.');

    const [extension, recentCalls] = await Promise.all([
      this.prisma.employeeExtension.findUnique({
        where: { employeeId: empId },
        include: { queue: { select: { id: true, name: true, departmentName: true } } },
      }),
      this.prisma.callRecord.findMany({
        where: { employeeId: empId },
        orderBy: { startedAt: 'desc' },
        take: 40,
      }),
    ]);

    let safeExt: any = null;
    if (extension) {
      const { sipPasswordEncrypted, ...rest } = extension;
      safeExt = rest;
    }

    return { extension: safeExt, recentCalls };
  }

  async setMyAvailability(user: any, availability: AgentCallAvailability) {
    const empId = Number(user?.employee?.id || user?.employeeId);
    if (!empId) throw new ForbiddenException('Employee profile required.');
    const ext = await this.prisma.employeeExtension.findUnique({ where: { employeeId: empId } });
    if (!ext) throw new NotFoundException('No extension assigned to your employee profile.');
    const updated = await this.prisma.employeeExtension.update({
      where: { id: ext.id },
      data: { availability },
    });
    const { sipPasswordEncrypted, ...safe } = updated;
    return safe;
  }

  async updateCallNotes(user: any, callId: number, body: { notes?: string; outcome?: string }) {
    const call = await this.prisma.callRecord.findUnique({ where: { id: callId } });
    if (!call) throw new NotFoundException('Call record not found.');
    const updated = await this.prisma.callRecord.update({
      where: { id: callId },
      data: {
        notes: body.notes ?? call.notes,
        outcome: body.outcome ?? call.outcome,
      },
    });
    return updated;
  }
}
