import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  MessageEvent,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import axios from 'axios';
import { Observable, Subject } from 'rxjs';
import { filter, map } from 'rxjs/operators';
import {
  WhatsAppConversationStatus,
  WhatsAppMessageDeliveryStatus,
  WhatsAppMessageDirection,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../s3/s3.service';
import { NotificationService } from '../notification/notification.service';
import { WhatsappService } from './whatsapp.service';

const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class WhatsappInboxService {
  private readonly logger = new Logger(WhatsappInboxService.name);
  private readonly inboxEvents$ = new Subject<{ tenantId: number; data: Record<string, any> }>();

  subscribeToTenantEvents(tenantId: number, user?: any): Observable<MessageEvent> {
    const isAdmin = this.isInboxAdmin(user);
    const userEmpId = user?.employee?.id ?? user?.employeeId ?? null;
    const userId = this.resolveUserId(user);
    return this.inboxEvents$.pipe(
      filter((evt) => {
        if (evt.tenantId !== tenantId) return false;
        if (isAdmin) return true;
        const allowedEmps: number[] = Array.isArray(evt.data?.allowedEmployeeIds)
          ? evt.data.allowedEmployeeIds
          : [];
        const allowedUsers: number[] = Array.isArray(evt.data?.allowedUserIds)
          ? evt.data.allowedUserIds
          : [];
        if (userEmpId && allowedEmps.includes(Number(userEmpId))) return true;
        if (userId && allowedUsers.includes(userId)) return true;
        return false;
      }),
      map((evt) => ({ data: evt.data }) as MessageEvent),
    );
  }

  private emitInboxEvent(tenantId: number, data: Record<string, any>) {
    this.inboxEvents$.next({ tenantId, data });
  }

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => WhatsappService))
    private readonly whatsappService: WhatsappService,
    @Optional() private readonly s3Service?: S3Service,
    @Optional() private readonly notificationService?: NotificationService,
  ) {}

  isInboxAdmin(user?: any): boolean {
    if (!user) return true; // internal / system context
    if (user?.isSuperAdmin === true) return true;
    const role = String(user?.role || '').toUpperCase();
    const roleType = String(user?.roleType || '').toUpperCase();
    const roles: string[] = Array.isArray(user?.roles)
      ? user.roles.map((r: any) => String(r).toUpperCase())
      : [];
    const adminRoles = new Set(['SUPER_ADMIN', 'SUPER ADMINISTRATOR', 'ADMIN', 'COMPANY_ADMIN', 'MANAGER']);
    return adminRoles.has(role) || adminRoles.has(roleType) || roles.some((r) => adminRoles.has(r));
  }

  private resolveUserId(user?: any): number | null {
    const raw = user?.id ?? user?.userId ?? user?.sub;
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  isTelecallerRole(user?: any): boolean {
    if (!user) return false;
    const role = String(user?.role || '').toUpperCase();
    const roleType = String(user?.roleType || '').toUpperCase();
    const roles: string[] = Array.isArray(user?.roles)
      ? user.roles.map((r: any) => String(typeof r === 'string' ? r : r?.name || r?.type || '').toUpperCase())
      : [];
    const telecallerRoles = new Set([
      'TELECALLER',
      'TELESALES_EXECUTIVE',
      'TELESALES',
      'TELESELLER',
      'SALES_TELECALLER',
      'CALLER',
      'CALL_CENTER_EXECUTIVE',
      'TELECALLER_EXECUTIVE',
    ]);
    return (
      telecallerRoles.has(role) ||
      telecallerRoles.has(roleType) ||
      role.includes('TELECALLER') ||
      roles.some((r) => telecallerRoles.has(r) || r.includes('TELECALLER'))
    );
  }

  private async resolveTeamIds(tenantId: number, myEmpId: number | null): Promise<number[]> {
    if (!myEmpId) return [];
    const teamIds = new Set<number>();
    try {
      if ((this.prisma as any).teamMember?.findMany) {
        const memberships = await (this.prisma as any).teamMember.findMany({
          where: { employeeId: myEmpId, team: { customerId: tenantId } },
          select: { teamId: true },
        });
        for (const m of memberships) {
          if (m?.teamId) teamIds.add(Number(m.teamId));
        }
      }
      if ((this.prisma as any).team?.findMany) {
        const ledTeams = await (this.prisma as any).team.findMany({
          where: { leaderId: myEmpId, customerId: tenantId },
          select: { id: true },
        });
        for (const t of ledTeams) {
          if (t?.id) teamIds.add(Number(t.id));
        }
      }
    } catch {
      // Optional team lookup
    }
    return Array.from(teamIds);
  }

  private canEmployeeAccessConversation(
    conv: any,
    myEmpId: number | null,
    userId: number | null,
    teamIds: number[] = [],
    allowUnassigned = false,
  ): boolean {
    if (!conv) return false;
    if (!myEmpId && !userId) return false;

    if (conv.linkedCustomer?.assignedTeamId != null && teamIds.includes(Number(conv.linkedCustomer.assignedTeamId))) {
      return true;
    }

    if (conv.linkedLead) {
      if (conv.linkedLead.employeeId != null) {
        return myEmpId !== null && Number(conv.linkedLead.employeeId) === myEmpId;
      }
      if (conv.linkedLead.assignedToId != null) {
        return userId !== null && Number(conv.linkedLead.assignedToId) === userId;
      }
      if (myEmpId !== null && conv.assignedEmployeeId != null) {
        return Number(conv.assignedEmployeeId) === myEmpId;
      }
      if (conv.linkedLead.createdById != null && userId !== null && Number(conv.linkedLead.createdById) === userId) {
        return true;
      }
      return allowUnassigned && conv.assignedEmployeeId == null;
    }

    if (conv.linkedCustomer) {
      if (conv.linkedCustomer.originLead?.employeeId != null) {
        return myEmpId !== null && Number(conv.linkedCustomer.originLead.employeeId) === myEmpId;
      }
      if (conv.linkedCustomer.originLead?.assignedToId != null) {
        return userId !== null && Number(conv.linkedCustomer.originLead.assignedToId) === userId;
      }
      if (conv.linkedCustomer.assignedEmployeeId != null) {
        return myEmpId !== null && Number(conv.linkedCustomer.assignedEmployeeId) === myEmpId;
      }
      if (myEmpId !== null && conv.assignedEmployeeId != null) {
        return Number(conv.assignedEmployeeId) === myEmpId;
      }
      return allowUnassigned && conv.assignedEmployeeId == null;
    }

    if (myEmpId !== null && conv.assignedEmployeeId != null) {
      return Number(conv.assignedEmployeeId) === myEmpId;
    }

    return allowUnassigned && conv.assignedEmployeeId == null;
  }

  private buildEmployeeAccessWhere(
    myEmpId: number | null,
    userId: number | null,
    teamIds: number[] = [],
    allowUnassigned = false,
  ) {
    if (!myEmpId && !userId) {
      return { id: -1 };
    }
    const leadFilter: any[] = [];
    if (myEmpId) leadFilter.push({ employeeId: myEmpId });
    if (userId) leadFilter.push({ assignedToId: userId });
    if (userId) leadFilter.push({ AND: [{ employeeId: null }, { assignedToId: null }, { createdById: userId }] });
    if (allowUnassigned) leadFilter.push({ AND: [{ employeeId: null }, { assignedToId: null }] });

    const orClauses: any[] = [
      ...(myEmpId ? [{ assignedEmployeeId: myEmpId }] : []),
      {
        linkedLeadId: { not: null },
        linkedLead: { OR: leadFilter },
      },
      {
        linkedCustomerId: { not: null },
        linkedLeadId: null,
        linkedCustomer: {
          OR: [
            ...(myEmpId ? [{ originLead: { employeeId: myEmpId } }] : []),
            ...(userId ? [{ originLead: { assignedToId: userId } }] : []),
            ...(myEmpId ? [{ AND: [{ originLead: null }, { assignedEmployeeId: myEmpId }] }] : []),
            ...(teamIds.length ? [{ assignedTeamId: { in: teamIds } }] : []),
            ...(allowUnassigned ? [{ AND: [{ originLead: null }, { assignedEmployeeId: null }] }] : []),
          ],
        },
      },
      ...(myEmpId
        ? [
            {
              linkedLeadId: null,
              linkedCustomerId: null,
              assignedEmployeeId: myEmpId,
            },
          ]
        : []),
      ...(allowUnassigned
        ? [
            {
              linkedLeadId: null,
              linkedCustomerId: null,
              assignedEmployeeId: null,
            },
          ]
        : []),
    ];

    return { OR: orClauses };
  }

  async assertConversationAccess(tenantId: number, conversationId: number, user?: any) {
    const conv = await (this.prisma as any).whatsAppConversation.findFirst({
      where: { id: conversationId, customerId: tenantId },
      include: {
        linkedLead: { select: { id: true, employeeId: true, assignedToId: true, createdById: true } },
        linkedCustomer: {
          select: {
            id: true,
            assignedEmployeeId: true,
            assignedTeamId: true,
            originLead: { select: { employeeId: true, assignedToId: true } },
          },
        },
        linkedContact: { select: { id: true, whatsappOptIn: true } },
      },
    });
    if (!conv) {
      throw new NotFoundException('WhatsApp conversation not found');
    }
    if (!this.isInboxAdmin(user)) {
      const myEmpId = await this.resolveEmployeeId(tenantId, user);
      const userId = this.resolveUserId(user);
      const teamIds = await this.resolveTeamIds(tenantId, myEmpId);
      const allowUnassigned = this.isTelecallerRole(user);
      if (!this.canEmployeeAccessConversation(conv, myEmpId, userId, teamIds, allowUnassigned)) {
        throw new ForbiddenException('You do not have permission to access this WhatsApp conversation.');
      }
    }
    return conv;
  }

  normalizePhone(phone?: string | null): string {
    if (!phone) return '';
    return String(phone).replace(/\D/g, '');
  }

  private last10Digits(phone: string): string {
    const digits = this.normalizePhone(phone);
    return digits.length >= 10 ? digits.slice(-10) : digits;
  }

  sanitizeText(text?: string | null): string {
    if (!text) return '';
    return String(text)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .trim()
      .slice(0, 4096);
  }

  computeWindowStatus(lastCustomerMessageAt?: Date | string | null) {
    if (!lastCustomerMessageAt) {
      return {
        isWindowOpen: false,
        windowExpiresAt: null,
        windowState: 'NEVER_CONTACTED' as const,
        remainingMs: 0,
      };
    }
    const last = new Date(lastCustomerMessageAt);
    if (isNaN(last.getTime())) {
      return {
        isWindowOpen: false,
        windowExpiresAt: null,
        windowState: 'NEVER_CONTACTED' as const,
        remainingMs: 0,
      };
    }
    const expiresAtMs = last.getTime() + SERVICE_WINDOW_MS;
    const remainingMs = Math.max(0, expiresAtMs - Date.now());
    const isWindowOpen = remainingMs > 0;
    return {
      isWindowOpen,
      windowExpiresAt: new Date(expiresAtMs).toISOString(),
      windowState: isWindowOpen ? ('OPEN' as const) : ('CLOSED' as const),
      remainingMs,
    };
  }

  private parseMetaTimestamp(timestamp?: string | number | null): Date {
    if (timestamp === undefined || timestamp === null || timestamp === '') {
      return new Date();
    }
    const num = Number(timestamp);
    if (!Number.isFinite(num) || num <= 0) {
      const parsed = new Date(String(timestamp));
      return isNaN(parsed.getTime()) ? new Date() : parsed;
    }
    const ms = num < 1e12 ? num * 1000 : num;
    return new Date(ms);
  }

  private async resolveEmployeeId(tenantId: number, user: any): Promise<number | null> {
    if (user?.employee?.id) return Number(user.employee.id);
    if (user?.employeeId) return Number(user.employeeId);
    const uid = this.resolveUserId(user);
    if (!uid || !(this.prisma as any).employee?.findFirst) return null;
    const emp = await (this.prisma as any).employee.findFirst({
      where: { userId: uid, customerId: tenantId },
      select: { id: true },
    });
    return emp?.id ?? null;
  }

  async matchCrmByPhone(tenantId: number, phone: string) {
    const normalized = this.normalizePhone(phone);
    const last10 = this.last10Digits(phone);
    if (!last10) {
      return { linkedLeadId: null, linkedCustomerId: null, assignedEmployeeId: null };
    }

    const phoneFilters = [
      { phone: normalized },
      { phone: `+${normalized}` },
      { phone: last10 },
      { phone: { endsWith: last10 } },
    ];

    let linkedLead: any = null;
    if ((this.prisma as any).lead?.findFirst) {
      linkedLead = await (this.prisma as any).lead.findFirst({
        where: {
          customerId: tenantId,
          deletedAt: null,
          OR: phoneFilters,
        },
        select: {
          id: true,
          employeeId: true,
          assignedToId: true,
        },
        orderBy: { updatedAt: 'desc' },
      });
    }

    let linkedCustomer: any = null;
    if ((this.prisma as any).customer?.findFirst) {
      linkedCustomer = await (this.prisma as any).customer.findFirst({
        where: {
          deletedAt: null,
          OR: phoneFilters,
        },
        select: { id: true, assignedEmployeeId: true },
        orderBy: { updatedAt: 'desc' },
      });
    }

    return {
      linkedLeadId: linkedLead?.id ?? null,
      linkedCustomerId: linkedCustomer?.id ?? null,
      assignedEmployeeId: linkedLead?.employeeId ?? linkedCustomer?.assignedEmployeeId ?? null,
    };
  }

  /**
   * Called by WhatsappService webhook handler when an incoming WhatsApp message arrives.
   * Idempotent by waMessageId.
   */
  async recordIncomingWebhookMessage(params: {
    customerId: number;
    messageId: string;
    from: string;
    type: string;
    textContent: string;
    timestamp?: string;
    contactName?: string;
    phoneNumberId?: string;
    linkedLeadId?: number | null;
    linkedCustomerId?: number | null;
    assignedEmployeeId?: number | null;
    rawMessage?: any;
  }) {
    const {
      customerId,
      messageId,
      from,
      type,
      textContent,
      timestamp,
      contactName,
      phoneNumberId,
      rawMessage,
    } = params;

    if (!customerId || !messageId || !from) return null;

    const existing = await (this.prisma as any).whatsAppMessage.findUnique({
      where: { waMessageId: messageId },
      select: { id: true },
    });
    if (existing) {
      this.logger.log(`[WHATSAPP_INBOX] Duplicate waMessageId ${messageId} skipped.`);
      return existing;
    }

    const normalizedPhone = this.normalizePhone(from) || from;
    const msgDate = this.parseMetaTimestamp(timestamp);
    const cleanBody = this.sanitizeText(textContent) || `[${String(type || 'message').toUpperCase()}]`;
    const preview = cleanBody.slice(0, 140);

    let crmMatch = {
      linkedLeadId: params.linkedLeadId ?? null,
      linkedCustomerId: params.linkedCustomerId ?? null,
      assignedEmployeeId: params.assignedEmployeeId ?? null,
    };
    if (!crmMatch.linkedLeadId && !crmMatch.linkedCustomerId) {
      crmMatch = await this.matchCrmByPhone(customerId, normalizedPhone);
    }

    let matchedContactId: number | null = null;
    try {
      const last10 = this.last10Digits(normalizedPhone);
      if ((this.prisma as any).contact?.findFirst && last10) {
        const contact = await (this.prisma as any).contact.findFirst({
          where: {
            customerId,
            deletedAt: null,
            OR: [
              { normalizedPhone },
              { phone: `+${normalizedPhone}` },
              { phone: { endsWith: last10 } },
            ],
          },
          select: { id: true },
        });
        matchedContactId = contact?.id ?? null;
      }
    } catch {
      matchedContactId = null;
    }

    const existingConv = await (this.prisma as any).whatsAppConversation.findUnique({
      where: { customerId_phone: { customerId, phone: normalizedPhone } },
    });

    const isNewerCustomerMsg =
      !existingConv?.lastCustomerMessageAt ||
      msgDate.getTime() > new Date(existingConv.lastCustomerMessageAt).getTime();
    const isNewerAnyMsg =
      !existingConv?.lastMessageAt ||
      msgDate.getTime() > new Date(existingConv.lastMessageAt).getTime();

    const conv = existingConv
      ? await (this.prisma as any).whatsAppConversation.update({
          where: { id: existingConv.id },
          data: {
            status: WhatsAppConversationStatus.OPEN,
            unreadCount: { increment: 1 },
            ...(isNewerAnyMsg ? { lastMessageAt: msgDate, lastMessagePreview: preview } : {}),
            ...(isNewerCustomerMsg ? { lastCustomerMessageAt: msgDate } : {}),
            ...(contactName ? { profileName: contactName } : {}),
            ...(phoneNumberId ? { phoneNumberId } : {}),
            ...(!existingConv.linkedContactId && matchedContactId ? { linkedContactId: matchedContactId } : {}),
            ...(!existingConv.linkedLeadId && crmMatch.linkedLeadId ? { linkedLeadId: crmMatch.linkedLeadId } : {}),
            ...(!existingConv.linkedCustomerId && crmMatch.linkedCustomerId
              ? { linkedCustomerId: crmMatch.linkedCustomerId }
              : {}),
            ...(!existingConv.assignedEmployeeId && crmMatch.assignedEmployeeId
              ? { assignedEmployeeId: crmMatch.assignedEmployeeId }
              : {}),
          },
        })
      : await (this.prisma as any).whatsAppConversation.create({
          data: {
            customerId,
            phoneNumberId: phoneNumberId || null,
            phone: normalizedPhone,
            profileName: contactName || null,
            status: WhatsAppConversationStatus.OPEN,
            unreadCount: 1,
            lastMessageAt: msgDate,
            lastMessagePreview: preview,
            lastCustomerMessageAt: msgDate,
            linkedContactId: matchedContactId,
            linkedLeadId: crmMatch.linkedLeadId,
            linkedCustomerId: crmMatch.linkedCustomerId,
            assignedEmployeeId: crmMatch.assignedEmployeeId,
          },
        });

    const normalizedMsgType = type === 'voice' ? 'audio' : (type || 'text');
    const mediaInfo =
      rawMessage?.[type] ||
      rawMessage?.[normalizedMsgType] ||
      rawMessage?.image ||
      rawMessage?.document ||
      rawMessage?.video ||
      rawMessage?.audio ||
      rawMessage?.voice ||
      rawMessage?.sticker ||
      {};
    const isMediaType = ['image', 'document', 'video', 'audio', 'sticker'].includes(normalizedMsgType);

    let storedMediaUrl: string | null = null;
    let storedMimeType: string | null = mediaInfo?.mime_type || null;
    let storedFileName: string | null = mediaInfo?.filename || null;
    let mediaMetaState: Record<string, any> | null = isMediaType
      ? {
          mediaId: mediaInfo?.id ? String(mediaInfo.id) : null,
          waMessageId: messageId,
          s3Key: null,
          mimeType: storedMimeType,
          fileName: storedFileName,
          fileSize: mediaInfo?.file_size ? Number(mediaInfo.file_size) : null,
          sha256: mediaInfo?.sha256 || null,
          attemptCount: 0,
          lastError: null,
          lastRetryAt: null,
          status: 'PENDING',
        }
      : null;

    if (isMediaType && mediaInfo?.id && this.s3Service) {
      mediaMetaState!.attemptCount = 1;
      mediaMetaState!.lastRetryAt = new Date().toISOString();
      try {
        const downloaded = await this.whatsappService.downloadMetaMedia(
          String(mediaInfo.id),
          mediaInfo?.sha256 || null,
        );
        if (downloaded?.buffer?.length) {
          const mime = downloaded.mimeType || storedMimeType || 'application/octet-stream';
          const ext = this.extensionForMime(mime, storedFileName);
          const safeName = (storedFileName || `${normalizedMsgType}-${Date.now()}.${ext}`).replace(/[^a-zA-Z0-9._-]/g, '_');
          const key = `whatsapp-inbox/${customerId}/in-${Date.now()}-${randomBytes(6).toString('hex')}-${safeName}`;
          await this.s3Service.uploadPrivatePdf(downloaded.buffer, key, mime);
          storedMediaUrl = `s3key:${key}`;
          storedMimeType = mime;
          storedFileName = storedFileName || safeName;
          mediaMetaState = {
            ...mediaMetaState,
            s3Key: key,
            mimeType: mime,
            fileName: storedFileName,
            fileSize: downloaded.fileSize || downloaded.buffer.length,
            sha256: downloaded.sha256 || mediaInfo?.sha256 || null,
            lastError: null,
            status: 'AVAILABLE',
          };
        } else if (downloaded?.expired) {
          mediaMetaState = {
            ...mediaMetaState,
            lastError: downloaded.error || 'Meta media ID expired',
            status: 'PERMANENTLY_UNAVAILABLE',
          };
        } else {
          mediaMetaState = {
            ...mediaMetaState,
            lastError: downloaded?.error || 'Download failed',
            status: 'RETRY_PENDING',
          };
        }
      } catch (err: any) {
        mediaMetaState = {
          ...mediaMetaState,
          lastError: err?.message || 'S3 upload failed',
          status: 'RETRY_PENDING',
        };
        this.logger.warn(`[WHATSAPP_INBOX_MEDIA] Failed to persist incoming media ${mediaInfo.id}: ${err?.message}`);
      }
    }

    const enrichedRawPayload = rawMessage
      ? { ...rawMessage, ...(mediaMetaState ? { __mediaMeta: mediaMetaState } : {}) }
      : mediaMetaState
      ? { __mediaMeta: mediaMetaState }
      : undefined;

    const captionText = isMediaType ? this.sanitizeText(mediaInfo?.caption || '') : cleanBody;
    const msg = await (this.prisma as any).whatsAppMessage.create({
      data: {
        customerId,
        conversationId: conv.id,
        waMessageId: messageId,
        direction: WhatsAppMessageDirection.INBOUND,
        type: normalizedMsgType,
        body: isMediaType ? (captionText || null) : cleanBody,
        mediaUrl: storedMediaUrl,
        mediaMimeType: storedMimeType,
        fileName: storedFileName,
        status: WhatsAppMessageDeliveryStatus.DELIVERED,
        sentAt: msgDate,
        deliveredAt: msgDate,
        rawPayload: enrichedRawPayload,
      },
    });

    const enrichedMsg = this.enrichMessageForClient(msg);
    const allowedEmpIds = [conv.assignedEmployeeId, crmMatch.assignedEmployeeId]
      .filter((v) => v != null)
      .map((v) => Number(v));

    this.emitInboxEvent(customerId, {
      type: 'INCOMING_MESSAGE',
      conversationId: conv.id,
      messageId: msg.id,
      waMessageId: msg.waMessageId,
      phone: conv.phone,
      phoneNumberId: conv.phoneNumberId || null,
      profileName: conv.profileName || contactName || null,
      lastMessageAt: conv.lastMessageAt,
      lastMessagePreview: conv.lastMessagePreview,
      unreadCount: conv.unreadCount,
      direction: 'INBOUND',
      allowedEmployeeIds: allowedEmpIds,
      message: enrichedMsg,
    });

    // Notify only the authorized assigned employee via push notification
    if (conv.assignedEmployeeId && this.notificationService && (this.prisma as any).employee?.findFirst) {
      try {
        const emp = await (this.prisma as any).employee.findFirst({
          where: { id: Number(conv.assignedEmployeeId), customerId },
          select: { userId: true },
        });
        if (emp?.userId) {
          const senderLabel = conv.profileName || contactName || `+${conv.phone}`;
          await this.notificationService.sendGeneralNotification(
            Number(emp.userId),
            `WhatsApp: ${senderLabel}`,
            conv.lastMessagePreview || 'New incoming WhatsApp message',
            {
              type: 'WHATSAPP_MESSAGE',
              conversationId: String(conv.id),
              route: '/employee/whatsapp-inbox',
            },
          );
        }
      } catch (err: any) {
        this.logger.warn(`[WHATSAPP_PUSH_NOTIFY] ${err?.message}`);
      }
    }

    return { conversation: conv, message: enrichedMsg };
  }

  /**
   * Called by WhatsappService webhook handler when Meta reports sent / delivered / read / failed.
   */
  async recordWebhookStatusUpdate(messageId: string, status: string, rawStatus: any) {
    if (!messageId || !status) return null;
    const msg = await (this.prisma as any).whatsAppMessage.findUnique({
      where: { waMessageId: messageId },
    });
    if (!msg) return null;

    const upper = String(status).toUpperCase();
    const mappedStatus =
      upper === 'READ'
        ? WhatsAppMessageDeliveryStatus.READ
        : upper === 'DELIVERED'
        ? WhatsAppMessageDeliveryStatus.DELIVERED
        : upper === 'FAILED'
        ? WhatsAppMessageDeliveryStatus.FAILED
        : WhatsAppMessageDeliveryStatus.SENT;

    const statusDate = new Date(Number(rawStatus?.timestamp) * 1000 || Date.now());
    const errObj =
      mappedStatus === WhatsAppMessageDeliveryStatus.FAILED &&
      Array.isArray(rawStatus?.errors) &&
      rawStatus.errors[0]
        ? rawStatus.errors[0]
        : null;

    const updated = await (this.prisma as any).whatsAppMessage.update({
      where: { id: msg.id },
      data: {
        status: mappedStatus,
        ...(mappedStatus === WhatsAppMessageDeliveryStatus.DELIVERED ? { deliveredAt: statusDate } : {}),
        ...(mappedStatus === WhatsAppMessageDeliveryStatus.READ ? { readAt: statusDate, deliveredAt: msg.deliveredAt || statusDate } : {}),
        ...(errObj?.code ? { errorCode: String(errObj.code) } : {}),
        ...(errObj?.message || errObj?.title ? { errorMessage: String(errObj.message || errObj.title) } : {}),
      },
    });
    if (msg.customerId) {
      this.emitInboxEvent(msg.customerId, {
        type: 'MESSAGE_STATUS',
        conversationId: msg.conversationId,
        messageId: msg.id,
        waMessageId: messageId,
        status: mappedStatus,
      });
    }
    return updated;
  }

  async listConversations(
    tenantId: number,
    user: any,
    query: {
      filter?: string;
      assignedEmployeeId?: string;
      phoneNumberId?: string;
      dateFrom?: string;
      dateTo?: string;
      search?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;
    const isAdmin = this.isInboxAdmin(user);
    const myEmpId = await this.resolveEmployeeId(tenantId, user);
    const userId = this.resolveUserId(user);
    const teamIds = !isAdmin ? await this.resolveTeamIds(tenantId, myEmpId) : [];
    const allowUnassigned = !isAdmin && this.isTelecallerRole(user);
    const filter = String(query.filter || 'ALL').toUpperCase();

    const baseScope: any = { customerId: tenantId };
    if (!isAdmin) {
      baseScope.AND = [this.buildEmployeeAccessWhere(myEmpId, userId, teamIds, allowUnassigned)];
    }

    const where: any = { ...baseScope };
    if (filter === 'UNREAD') where.unreadCount = { gt: 0 };
    else if (filter === 'ASSIGNED_TO_ME') where.assignedEmployeeId = myEmpId ?? -1;
    else if (filter === 'UNASSIGNED') where.assignedEmployeeId = isAdmin || allowUnassigned ? null : -1;
    else if (filter === 'OPEN') where.status = WhatsAppConversationStatus.OPEN;
    else if (filter === 'CLOSED' || filter === 'RESOLVED' || filter === 'ARCHIVED') {
      where.status = WhatsAppConversationStatus.CLOSED;
    }

    if (isAdmin && query.assignedEmployeeId && !isNaN(Number(query.assignedEmployeeId))) {
      where.assignedEmployeeId = Number(query.assignedEmployeeId);
    }

    if (query.phoneNumberId && query.phoneNumberId.trim()) {
      where.phoneNumberId = query.phoneNumberId.trim();
    }

    if (query.dateFrom || query.dateTo) {
      where.lastMessageAt = {};
      if (query.dateFrom) where.lastMessageAt.gte = new Date(query.dateFrom);
      if (query.dateTo) {
        const to = new Date(query.dateTo);
        to.setHours(23, 59, 59, 999);
        where.lastMessageAt.lte = to;
      }
    }

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      const searchOr = [
        { profileName: { contains: s, mode: 'insensitive' } },
        { phone: { contains: s, mode: 'insensitive' } },
        { lastMessagePreview: { contains: s, mode: 'insensitive' } },
      ];
      where.AND = [...(where.AND || []), { OR: searchOr }];
    }

    const [
      items,
      total,
      allCount,
      unreadCount,
      assignedToMeCount,
      unassignedCount,
      openCount,
      resolvedCount,
      archivedCount,
      closedCount,
    ] = await Promise.all([
      (this.prisma as any).whatsAppConversation.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { updatedAt: 'desc' }],
        include: {
          assignedEmployee: {
            select: { id: true, firstName: true, lastName: true, email: true },
          },
          linkedLead: {
            select: {
              id: true,
              title: true,
              firstName: true,
              lastName: true,
              companyName: true,
              email: true,
              phone: true,
              status: true,
              employeeId: true,
              createdById: true,
              assignedTo: { select: { id: true, firstName: true, lastName: true } },
            },
          },
          linkedCustomer: {
            select: {
              id: true,
              name: true,
              companyName: true,
              email: true,
              phone: true,
              logo: true,
              assignedEmployeeId: true,
              originLead: { select: { employeeId: true } },
            },
          },
          messages: {
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: 1,
            select: { id: true, direction: true, status: true },
          },
        },
      }),
      (this.prisma as any).whatsAppConversation.count({ where }),
      (this.prisma as any).whatsAppConversation.count({ where: { ...baseScope } }),
      (this.prisma as any).whatsAppConversation.count({ where: { ...baseScope, unreadCount: { gt: 0 } } }),
      (this.prisma as any).whatsAppConversation.count({
        where: { ...baseScope, assignedEmployeeId: myEmpId ?? -1 },
      }),
      isAdmin
        ? (this.prisma as any).whatsAppConversation.count({ where: { ...baseScope, assignedEmployeeId: null } })
        : Promise.resolve(0),
      (this.prisma as any).whatsAppConversation.count({
        where: { ...baseScope, status: WhatsAppConversationStatus.OPEN },
      }),
      (this.prisma as any).whatsAppConversation.count({
        where: { ...baseScope, status: WhatsAppConversationStatus.RESOLVED },
      }),
      (this.prisma as any).whatsAppConversation.count({
        where: { ...baseScope, status: WhatsAppConversationStatus.ARCHIVED },
      }),
      (this.prisma as any).whatsAppConversation.count({
        where: { ...baseScope, status: WhatsAppConversationStatus.CLOSED },
      }),
    ]);

    const data = items.map((c: any) => {
      const latestMsg = Array.isArray(c.messages) ? c.messages[0] : null;
      const { messages: _omit, ...rest } = c;
      return {
        ...rest,
        profilePictureUrl: this.resolveContactAvatarUrl(c),
        lastMessageId: latestMsg?.id || null,
        lastMessageDirection: latestMsg?.direction || null,
        lastMessageStatus: latestMsg?.status || null,
        ...this.computeWindowStatus(c.lastCustomerMessageAt),
      };
    });

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        counts: {
          all: allCount,
          unread: unreadCount,
          assignedToMe: assignedToMeCount,
          unassigned: unassignedCount,
          open: openCount,
          resolved: resolvedCount,
          archived: archivedCount,
          closed: closedCount,
        },
      },
    };
  }

  async getConversationDetail(tenantId: number, conversationId: number, user?: any) {
    await this.assertConversationAccess(tenantId, conversationId, user);
    const conv = await (this.prisma as any).whatsAppConversation.findFirst({
      where: { id: conversationId, customerId: tenantId },
      include: {
        assignedEmployee: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
        linkedLead: {
          select: {
            id: true,
            title: true,
            firstName: true,
            lastName: true,
            companyName: true,
            email: true,
            phone: true,
            status: true,
            stage: { select: { id: true, name: true, color: true } },
            assignedTo: { select: { id: true, firstName: true, lastName: true } },
          },
        },
        linkedCustomer: {
          select: {
            id: true,
            name: true,
            companyName: true,
            email: true,
            phone: true,
            logo: true,
            assignedTeam: { select: { id: true, name: true } },
          },
        },
        linkedContact: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            companyName: true,
            email: true,
            phone: true,
            whatsappOptIn: true,
          },
        },
        messages: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 200,
        },
      },
    });

    if (!conv) {
      throw new NotFoundException('WhatsApp conversation not found');
    }

    let notes: any[] = [];
    try {
      if ((this.prisma as any).whatsAppConversationNote?.findMany) {
        notes = await (this.prisma as any).whatsAppConversationNote.findMany({
          where: { customerId: tenantId, conversationId: conv.id },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 100,
        });
      }
    } catch {
      notes = [];
    }

    let optInStatus: boolean | null =
      conv.linkedContact?.whatsappOptIn !== undefined ? Boolean(conv.linkedContact.whatsappOptIn) : null;
    if (optInStatus === null && (this.prisma as any).contact?.findFirst && conv.phone) {
      try {
        const last10 = this.last10Digits(conv.phone);
        const contact = await (this.prisma as any).contact.findFirst({
          where: {
            customerId: tenantId,
            deletedAt: null,
            OR: [
              { normalizedPhone: this.normalizePhone(conv.phone) },
              { phone: `+${this.normalizePhone(conv.phone)}` },
              ...(last10 ? [{ phone: { endsWith: last10 } }] : []),
            ],
          },
          select: { whatsappOptIn: true },
        });
        if (contact && contact.whatsappOptIn !== undefined) {
          optInStatus = Boolean(contact.whatsappOptIn);
        }
      } catch {
        // ignore if mock doesn't implement contact
      }
    }

    return {
      ...conv,
      profilePictureUrl: this.resolveContactAvatarUrl(conv),
      messages: Array.isArray(conv.messages)
        ? conv.messages.map((m: any) => this.enrichMessageForClient(m))
        : [],
      notes,
      whatsappOptIn: optInStatus,
      hasCustomerMessage: Boolean(conv.lastCustomerMessageAt),
      ...this.computeWindowStatus(conv.lastCustomerMessageAt),
    };
  }

  /**
   * Meta WhatsApp Cloud API (graph.facebook.com) does not expose an endpoint or
   * webhook field for external contacts' personal profile pictures. We surface
   * verified CRM customer avatars/logos when linked and return null otherwise.
   */
  private resolveContactAvatarUrl(conv: any): string | null {
    const raw =
      conv?.profilePictureUrl ||
      conv?.linkedCustomer?.logo ||
      null;
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (
      trimmed.startsWith('https://') ||
      trimmed.startsWith('http://') ||
      trimmed.startsWith('/')
    ) {
      return trimmed;
    }
    return null;
  }

  async markUnread(tenantId: number, conversationId: number, user?: any) {
    const conv = await this.assertConversationAccess(tenantId, conversationId, user);

    const nextCount = conv.unreadCount > 0 ? conv.unreadCount : 1;
    await (this.prisma as any).whatsAppConversation.update({
      where: { id: conv.id },
      data: { unreadCount: nextCount },
    });
    return { success: true, id: conv.id, unreadCount: nextCount };
  }

  async markRead(tenantId: number, conversationId: number, user?: any) {
    const conv = await this.assertConversationAccess(tenantId, conversationId, user);

    await (this.prisma as any).whatsAppConversation.update({
      where: { id: conv.id },
      data: { unreadCount: 0 },
    });
    return { success: true, id: conv.id, unreadCount: 0 };
  }

  async startConversation(
    tenantId: number,
    user: any,
    body: {
      phone?: string;
      leadId?: number;
      contactId?: number;
      customerId?: number;
      profileName?: string;
      phoneNumberId?: string;
    },
  ) {
    let targetPhone = this.normalizePhone(body.phone);
    let linkedLeadId = body.leadId ? Number(body.leadId) : null;
    let linkedContactId = body.contactId ? Number(body.contactId) : null;
    let linkedCustomerId = body.customerId ? Number(body.customerId) : null;
    let profileName = body.profileName?.trim() || null;
    const phoneNumberId = body.phoneNumberId?.trim() || null;

    if (linkedContactId) {
      const contact = await (this.prisma as any).contact.findFirst({
        where: { id: linkedContactId, customerId: tenantId },
        select: {
          id: true,
          phone: true,
          normalizedPhone: true,
          firstName: true,
          lastName: true,
          companyName: true,
          linkedLeadId: true,
          linkedCustomerId: true,
        },
      });
      if (!contact) throw new NotFoundException('Contact not found');
      if (!targetPhone) targetPhone = this.normalizePhone(contact.normalizedPhone || contact.phone);
      if (!linkedLeadId && contact.linkedLeadId) linkedLeadId = contact.linkedLeadId;
      if (!linkedCustomerId && contact.linkedCustomerId) linkedCustomerId = contact.linkedCustomerId;
      profileName =
        profileName ||
        `${contact.firstName || ''} ${contact.lastName || ''}`.trim() ||
        contact.companyName ||
        null;
    }

    if (linkedCustomerId && !targetPhone) {
      const cust = await (this.prisma as any).customer.findFirst({
        where: { id: linkedCustomerId, deletedAt: null },
        select: { id: true, phone: true, name: true, companyName: true },
      });
      if (!cust) throw new NotFoundException('Customer not found');
      targetPhone = this.normalizePhone(cust.phone);
      profileName = profileName || cust.name || cust.companyName || null;
    }

    if (linkedLeadId && !targetPhone) {
      const lead = await (this.prisma as any).lead.findFirst({
        where: { id: linkedLeadId, customerId: tenantId, deletedAt: null },
        select: { id: true, phone: true, companyName: true, firstName: true, lastName: true },
      });
      if (!lead) throw new NotFoundException('Lead not found');
      targetPhone = this.normalizePhone(lead.phone);
      profileName = profileName || lead.companyName || `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || null;
    }

    if (!targetPhone || targetPhone.length < 8) {
      throw new BadRequestException('A valid WhatsApp phone number is required');
    }

    const crmMatch = await this.matchCrmByPhone(tenantId, targetPhone);
    const myEmpId = await this.resolveEmployeeId(tenantId, user);
    const isAdmin = this.isInboxAdmin(user);

    if (!isAdmin) {
      const effectiveEmpId = crmMatch.assignedEmployeeId;
      if (effectiveEmpId && myEmpId && Number(effectiveEmpId) !== myEmpId) {
        throw new ForbiddenException('You do not have permission to start a chat with another employee\'s lead or customer.');
      }
    }

    const existing = await (this.prisma as any).whatsAppConversation.findUnique({
      where: { customerId_phone: { customerId: tenantId, phone: targetPhone } },
    });
    if (existing) {
      if (!isAdmin) {
        await this.assertConversationAccess(tenantId, existing.id, user);
      }
      const patchData: any = {};
      if (!existing.linkedContactId && linkedContactId) patchData.linkedContactId = linkedContactId;
      if (!existing.linkedLeadId && (linkedLeadId ?? crmMatch.linkedLeadId)) {
        patchData.linkedLeadId = linkedLeadId ?? crmMatch.linkedLeadId;
      }
      if (!existing.linkedCustomerId && (linkedCustomerId ?? crmMatch.linkedCustomerId)) {
        patchData.linkedCustomerId = linkedCustomerId ?? crmMatch.linkedCustomerId;
      }
      if (!existing.phoneNumberId && phoneNumberId) patchData.phoneNumberId = phoneNumberId;
      if (!existing.profileName && profileName) patchData.profileName = profileName;
      if (Object.keys(patchData).length > 0) {
        await (this.prisma as any).whatsAppConversation.update({
          where: { id: existing.id },
          data: patchData,
        });
      }
      return this.getConversationDetail(tenantId, existing.id, user);
    }

    const created = await (this.prisma as any).whatsAppConversation.create({
      data: {
        customerId: tenantId,
        phone: targetPhone,
        profileName,
        phoneNumberId,
        status: WhatsAppConversationStatus.OPEN,
        linkedContactId,
        linkedLeadId: linkedLeadId ?? crmMatch.linkedLeadId,
        linkedCustomerId: linkedCustomerId ?? crmMatch.linkedCustomerId,
        assignedEmployeeId: crmMatch.assignedEmployeeId ?? myEmpId,
      },
    });
    return this.getConversationDetail(tenantId, created.id, user);
  }

  async sendMessage(
    tenantId: number,
    conversationId: number,
    user: any,
    dto: {
      type?: string;
      text?: string;
      templateId?: number;
      templateName?: string;
      templateLanguage?: string;
      templateParameters?: string[];
      headerParameters?: string[];
      headerMediaUrl?: string;
      buttonParameters?: Array<{ index: number; subType?: string; value: string }>;
      mediaUrl?: string;
      mediaMimeType?: string;
      fileName?: string;
    },
  ) {
    const conv = await this.assertConversationAccess(tenantId, conversationId, user);

    const msgType = String(dto.type || 'text').toLowerCase();
    const { isWindowOpen } = this.computeWindowStatus(conv.lastCustomerMessageAt);

    if (msgType !== 'template' && !isWindowOpen) {
      throw new BadRequestException(
        'The 24-hour customer service window is closed. Please send an approved WhatsApp template.',
      );
    }

    // Business-initiated template outside an open 24h customer window requires recorded WhatsApp opt-in
    if (msgType === 'template' && !isWindowOpen) {
      let optIn: boolean | null =
        conv.linkedContact?.whatsappOptIn !== undefined ? Boolean(conv.linkedContact.whatsappOptIn) : null;
      if (optIn === null && (this.prisma as any).contact?.findFirst && conv.phone) {
        try {
          const last10 = this.last10Digits(conv.phone);
          const matchedContact = await (this.prisma as any).contact.findFirst({
            where: {
              customerId: tenantId,
              deletedAt: null,
              OR: [
                { normalizedPhone: this.normalizePhone(conv.phone) },
                { phone: `+${this.normalizePhone(conv.phone)}` },
                ...(last10 ? [{ phone: { endsWith: last10 } }] : []),
              ],
            },
            select: { id: true, whatsappOptIn: true },
          });
          if (matchedContact && matchedContact.whatsappOptIn !== undefined) {
            optIn = Boolean(matchedContact.whatsappOptIn);
          }
        } catch {
          // ignore
        }
      }
      if (optIn === false) {
        throw new BadRequestException(
          'WhatsApp opt-in is not recorded for this contact. Enable WhatsApp opt-in before sending business-initiated template messages.',
        );
      }
    }

    let cleanText = this.sanitizeText(dto.text);
    let approvedTemplate: any = null;

    if (msgType === 'template') {
      approvedTemplate = await (this.prisma as any).metaTemplate.findFirst({
        where: {
          deletedAt: null,
          OR: [{ customerId: tenantId }, { customerId: null, isSystem: true }],
          ...(dto.templateId ? { id: Number(dto.templateId) } : { templateName: dto.templateName }),
        },
      });
      if (!approvedTemplate) {
        throw new NotFoundException('WhatsApp template not found');
      }
      if (String(approvedTemplate.status || '').toUpperCase() !== 'APPROVED') {
        throw new BadRequestException(
          `Template "${approvedTemplate.name}" is ${approvedTemplate.status}. Only APPROVED templates can be sent.`,
        );
      }

      // Enforce WABA separation when conversation is bound to a specific phoneNumberId
      if (approvedTemplate.wabaId && conv.phoneNumberId) {
        const resolvedWaba = await this.resolveWabaIdForPhoneNumberId(tenantId, conv.phoneNumberId);
        if (resolvedWaba && resolvedWaba !== approvedTemplate.wabaId) {
          throw new BadRequestException(
            `Template "${approvedTemplate.name}" belongs to WABA ${approvedTemplate.wabaId}, which does not match this conversation's WhatsApp number.`,
          );
        }
      }

      const hdrType = String(approvedTemplate.headerType || 'NONE').toUpperCase();
      if (['IMAGE', 'DOCUMENT', 'VIDEO'].includes(hdrType) && !String(dto.headerMediaUrl || '').trim()) {
        throw new BadRequestException(`Header ${hdrType.toLowerCase()} URL is required for template "${approvedTemplate.name}".`);
      }

      if (hdrType === 'TEXT' && approvedTemplate.headerContent) {
        const hdrMatches = [...String(approvedTemplate.headerContent).matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
        const maxHdrIdx = hdrMatches.length ? Math.max(...hdrMatches) : 0;
        const hdrParams = Array.isArray(dto.headerParameters) ? dto.headerParameters : [];
        for (let i = 0; i < maxHdrIdx; i++) {
          const val = String(hdrParams[i] ?? '').trim();
          if (!val || /\{\{\d+\}\}/.test(val)) {
            throw new BadRequestException(`Header variable {{${i + 1}}} is missing or unresolved.`);
          }
        }
      }

      const bodyMatches = [...String(approvedTemplate.body || '').matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
      const maxBodyIdx = Math.max(
        bodyMatches.length ? Math.max(...bodyMatches) : 0,
        Array.isArray(approvedTemplate.variables) ? approvedTemplate.variables.length : 0,
      );
      const bodyParams = Array.isArray(dto.templateParameters) ? dto.templateParameters : [];
      for (let i = 0; i < maxBodyIdx; i++) {
        const val = String(bodyParams[i] ?? '').trim();
        if (!val || /\{\{\d+\}\}/.test(val)) {
          throw new BadRequestException(`Template variable {{${i + 1}}} is missing or unresolved.`);
        }
      }

      let renderedBody = this.sanitizeText(approvedTemplate.body);
      if (bodyParams.length > 0) {
        bodyParams.forEach((val: any, idx: number) => {
          renderedBody = renderedBody.replaceAll(`{{${idx + 1}}}`, String(val ?? ''));
        });
      }
      cleanText = cleanText || renderedBody || `[Template: ${approvedTemplate.templateName}]`;
    } else if (msgType === 'text' && !cleanText) {
      throw new BadRequestException('Message text is required');
    } else if (['image', 'document', 'audio', 'video'].includes(msgType) && !dto.mediaUrl) {
      throw new BadRequestException('Media URL is required for attachment messages');
    }

    const senderName = `${user?.firstName || ''} ${user?.lastName || ''}`.trim() || user?.email || 'Agent';

    // Create message in SENDING state first
    const msgRecord = await (this.prisma as any).whatsAppMessage.create({
      data: {
        customerId: tenantId,
        conversationId: conv.id,
        direction: WhatsAppMessageDirection.OUTBOUND,
        type: msgType,
        body: cleanText || (dto.fileName ? `[${msgType.toUpperCase()}] ${dto.fileName}` : `[${msgType.toUpperCase()}]`),
        templateName: approvedTemplate?.templateName || null,
        templateLanguage: approvedTemplate?.language || dto.templateLanguage || null,
        mediaUrl: dto.mediaUrl || null,
        mediaMimeType: dto.mediaMimeType || null,
        fileName: dto.fileName || null,
        status: WhatsAppMessageDeliveryStatus.SENDING,
        sentByUserId: user?.id ? Number(user.id) : null,
        sentByName: senderName,
      },
    });

    const dispatchResult = await this.dispatchMessageToMeta(conv.phone, msgRecord, {
      ...dto,
      approvedTemplate,
      phoneNumberId: conv.phoneNumberId || undefined,
    });
    const now = new Date();

    const updatedMsg = await (this.prisma as any).whatsAppMessage.update({
      where: { id: msgRecord.id },
      data: dispatchResult.success
        ? {
            status: WhatsAppMessageDeliveryStatus.SENT,
            waMessageId: dispatchResult.messageId || null,
            sentAt: now,
            ...(dispatchResult.mediaId
              ? {
                  rawPayload: {
                    [msgType]: {
                      id: dispatchResult.mediaId,
                      mime_type: msgRecord.mediaMimeType || undefined,
                      filename: msgRecord.fileName || undefined,
                    },
                  },
                }
              : {}),
          }
        : {
            status: WhatsAppMessageDeliveryStatus.FAILED,
            errorCode: dispatchResult.errorCode ? String(dispatchResult.errorCode) : 'SEND_FAILED',
            errorMessage: dispatchResult.message || dispatchResult.details || 'Failed to send message',
          },
    });

    await (this.prisma as any).whatsAppConversation.update({
      where: { id: conv.id },
      data: {
        lastMessageAt: now,
        lastMessagePreview: String(updatedMsg.body || '').slice(0, 140),
        unreadCount: 0,
      },
    });

    try {
      if ((this.prisma as any).auditLog?.create) {
        await (this.prisma as any).auditLog.create({
          data: {
            customerId: tenantId,
            userId: user?.id ? Number(user.id) : null,
            action: 'WHATSAPP_INBOX_SEND',
            entityType: 'WHATSAPP_MESSAGE',
            entityId: String(updatedMsg.id),
            metadata: {
              conversationId: conv.id,
              type: msgType,
              status: updatedMsg.status,
              templateName: approvedTemplate?.templateName || null,
            },
          },
        });
      }
    } catch {
      // ignore audit errors
    }

    return this.enrichMessageForClient(updatedMsg);
  }

  async retryMessage(tenantId: number, messageId: number, user: any) {
    const msg = await (this.prisma as any).whatsAppMessage.findFirst({
      where: { id: messageId, customerId: tenantId },
      include: { conversation: true },
    });
    if (!msg) throw new NotFoundException('Message not found');
    if (msg.direction !== WhatsAppMessageDirection.OUTBOUND) {
      throw new BadRequestException('Only outbound messages can be retried');
    }
    if (msg.status !== WhatsAppMessageDeliveryStatus.FAILED) {
      throw new BadRequestException('Only failed messages can be retried');
    }

    const { isWindowOpen } = this.computeWindowStatus(msg.conversation?.lastCustomerMessageAt);
    if (msg.type !== 'template' && !isWindowOpen) {
      throw new BadRequestException(
        'The 24-hour customer service window is closed. Send an approved template instead.',
      );
    }

    await (this.prisma as any).whatsAppMessage.update({
      where: { id: msg.id },
      data: { status: WhatsAppMessageDeliveryStatus.SENDING, errorCode: null, errorMessage: null },
    });

    const dispatchResult = await this.dispatchMessageToMeta(msg.conversation.phone, msg, {
      type: msg.type,
      text: msg.body,
      templateName: msg.templateName,
      templateLanguage: msg.templateLanguage,
      mediaUrl: msg.mediaUrl,
      fileName: msg.fileName,
    });

    const now = new Date();
    return (this.prisma as any).whatsAppMessage.update({
      where: { id: msg.id },
      data: dispatchResult.success
        ? {
            status: WhatsAppMessageDeliveryStatus.SENT,
            waMessageId: dispatchResult.messageId || null,
            sentAt: now,
          }
        : {
            status: WhatsAppMessageDeliveryStatus.FAILED,
            errorCode: dispatchResult.errorCode ? String(dispatchResult.errorCode) : 'RETRY_FAILED',
            errorMessage: dispatchResult.message || dispatchResult.details || 'Retry failed',
          },
    });
  }

  private buildTemplateComponents(dto: any): Record<string, any>[] | undefined {
    const components: Record<string, any>[] = [];
    const tpl = dto?.approvedTemplate;
    const headerType = String(tpl?.headerType || '').toUpperCase();

    if (['IMAGE', 'DOCUMENT', 'VIDEO'].includes(headerType) && dto?.headerMediaUrl) {
      const mediaKey = headerType.toLowerCase();
      components.push({
        type: 'header',
        parameters: [
          {
            type: mediaKey,
            [mediaKey]: { link: String(dto.headerMediaUrl).trim() },
          },
        ],
      });
    } else if (Array.isArray(dto?.headerParameters) && dto.headerParameters.length > 0) {
      components.push({
        type: 'header',
        parameters: dto.headerParameters.map((v: any) => ({
          type: 'text',
          text: String(v ?? ''),
        })),
      });
    }

    if (Array.isArray(dto?.templateParameters) && dto.templateParameters.length > 0) {
      components.push({
        type: 'body',
        parameters: dto.templateParameters.map((v: any) => ({
          type: 'text',
          text: String(v ?? ''),
        })),
      });
    }

    if (Array.isArray(dto?.buttonParameters) && dto.buttonParameters.length > 0) {
      for (const btn of dto.buttonParameters) {
        components.push({
          type: 'button',
          sub_type: String(btn.subType || 'url').toLowerCase(),
          index: String(btn.index ?? 0),
          parameters: [{ type: 'text', text: String(btn.value ?? '') }],
        });
      }
    }

    return components.length > 0 ? components : undefined;
  }

  private async dispatchMessageToMeta(phone: string, msg: any, dto: any): Promise<any> {
    if (msg.type === 'template') {
      const params = Array.isArray(dto.templateParameters)
        ? dto.templateParameters.map((v: any) => ({ type: 'text' as const, text: String(v ?? '') }))
        : [];
      const components = this.buildTemplateComponents(dto);
      const tpl = dto?.approvedTemplate;
      return this.whatsappService.sendTemplate(
        phone,
        msg.templateName,
        params,
        msg.templateLanguage || 'en_US',
        undefined,
        undefined,
        msg.customerId,
        msg.sentByUserId || undefined,
        tpl
          ? {
              templateId: tpl.id,
              providerTemplateId: tpl.metaTemplateId || undefined,
              templateStatus: tpl.status,
              wabaId: tpl.wabaId || undefined,
              isApproved: String(tpl.status || '').toUpperCase() === 'APPROVED',
              components,
            }
          : components
          ? { components }
          : undefined,
      );
    }
    if (['image', 'document', 'audio', 'video'].includes(msg.type)) {
      let mediaBuffer: Buffer | undefined;
      let resolvedMediaUrl = msg.mediaUrl;
      if (typeof msg.mediaUrl === 'string' && this.s3Service) {
        const s3Key = msg.mediaUrl.startsWith('s3key:')
          ? msg.mediaUrl.slice('s3key:'.length)
          : msg.mediaUrl.includes('amazonaws.com')
          ? this.s3Service.extractKey?.(msg.mediaUrl)
          : null;
        if (s3Key) {
          try {
            mediaBuffer = await this.s3Service.readPrivateObject(s3Key);
          } catch (err: any) {
            this.logger.warn(`[WHATSAPP_OUTBOUND_S3_READ] msg=${msg.id} key=${s3Key} err="${err?.message}"`);
          }
          if (!mediaBuffer) {
            resolvedMediaUrl = (await this.s3Service.getPresignedUrl(s3Key, 3600)) || resolvedMediaUrl;
          }
        }
      }
      return this.whatsappService.sendInboxMediaMessage({
        to: phone,
        type: msg.type,
        mediaUrl: resolvedMediaUrl,
        buffer: mediaBuffer,
        mimeType: msg.mediaMimeType || undefined,
        caption: dto.text ? this.sanitizeText(dto.text) : undefined,
        fileName: msg.fileName || undefined,
        phoneNumberId: dto.phoneNumberId || undefined,
        customerId: msg.customerId,
        userId: msg.sentByUserId || undefined,
      });
    }
    return this.whatsappService.sendMessage(
      phone,
      msg.body,
      undefined,
      msg.customerId,
      msg.sentByUserId || undefined,
    );
  }

  async deleteConversation(tenantId: number, conversationId: number, user?: any) {
    const conv = await this.assertConversationAccess(tenantId, conversationId, user);
    await (this.prisma as any).whatsAppConversation.delete({
      where: { id: conv.id },
    });
    try {
      if ((this.prisma as any).auditLog?.create) {
        await (this.prisma as any).auditLog.create({
          data: {
            customerId: tenantId,
            userId: this.resolveUserId(user),
            action: 'WHATSAPP_CONVERSATION_DELETE',
            entityType: 'WHATSAPP_CONVERSATION',
            entityId: String(conv.id),
            metadata: { phone: conv.phone },
          },
        });
      }
    } catch {
      // ignore audit errors
    }
    return { success: true, id: conv.id };
  }

  async assignConversation(tenantId: number, conversationId: number, employeeId: number | null, user: any) {
    const conv = await this.assertConversationAccess(tenantId, conversationId, user);
    if (!this.isInboxAdmin(user)) {
      const myEmpId = await this.resolveEmployeeId(tenantId, user);
      if (employeeId !== myEmpId) {
        throw new ForbiddenException('Only managers or admins can reassign conversations to other employees.');
      }
    }

    if (employeeId !== null) {
      const emp = await (this.prisma as any).employee.findFirst({
        where: { id: Number(employeeId), customerId: tenantId },
        select: { id: true },
      });
      if (!emp) throw new NotFoundException('Employee not found in this tenant');
    }

    const updated = await (this.prisma as any).whatsAppConversation.update({
      where: { id: conv.id },
      data: { assignedEmployeeId: employeeId },
      include: {
        assignedEmployee: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    });

    try {
      if ((this.prisma as any).auditLog?.create) {
        await (this.prisma as any).auditLog.create({
          data: {
            customerId: tenantId,
            userId: user?.id ? Number(user.id) : null,
            action: 'WHATSAPP_CONVERSATION_ASSIGN',
            entityType: 'WHATSAPP_CONVERSATION',
            entityId: String(conv.id),
            metadata: { assignedEmployeeId: employeeId },
          },
        });
      }
    } catch {
      // ignore
    }

    return updated;
  }

  async updateStatus(
    tenantId: number,
    conversationId: number,
    status: 'OPEN' | 'CLOSED' | 'RESOLVED' | 'ARCHIVED',
    user?: any,
  ) {
    const conv = await this.assertConversationAccess(tenantId, conversationId, user);

    const normalized = String(status || '').toUpperCase();
    const mapped =
      normalized === 'OPEN'
        ? WhatsAppConversationStatus.OPEN
        : WhatsAppConversationStatus.CLOSED;

    return (this.prisma as any).whatsAppConversation.update({
      where: { id: conv.id },
      data: {
        status: mapped,
        isArchived: normalized === 'ARCHIVED',
        resolvedAt: mapped === WhatsAppConversationStatus.CLOSED ? new Date() : null,
      },
    });
  }

  async autoAssignConversation(tenantId: number, conversationId: number, user: any) {
    const conv = await (this.prisma as any).whatsAppConversation.findFirst({
      where: { id: conversationId, customerId: tenantId },
      select: { id: true },
    });
    if (!conv) throw new NotFoundException('WhatsApp conversation not found');

    const employees = await (this.prisma as any).employee.findMany({
      where: { customerId: tenantId, isActive: true, deletedAt: null },
      select: { id: true, firstName: true, lastName: true, email: true },
      take: 100,
    });
    if (!employees.length) {
      throw new BadRequestException('No active employees available for auto-assignment');
    }

    const openCounts = await (this.prisma as any).whatsAppConversation.groupBy({
      by: ['assignedEmployeeId'],
      where: {
        customerId: tenantId,
        status: WhatsAppConversationStatus.OPEN,
        assignedEmployeeId: { not: null },
      },
      _count: { id: true },
    });
    const loadMap = new Map<number, number>(
      (openCounts || []).map((r: any) => [Number(r.assignedEmployeeId), Number(r._count?.id || 0)]),
    );

    employees.sort((a: any, b: any) => (loadMap.get(a.id) || 0) - (loadMap.get(b.id) || 0));
    const chosen = employees[0];
    return this.assignConversation(tenantId, conversationId, chosen.id, user);
  }

  async addTag(tenantId: number, conversationId: number, rawTag: string) {
    const cleanTag = String(rawTag || '').trim().slice(0, 40);
    if (!cleanTag) throw new BadRequestException('Tag cannot be empty');

    const conv = await (this.prisma as any).whatsAppConversation.findFirst({
      where: { id: conversationId, customerId: tenantId },
      select: { id: true, tags: true },
    });
    if (!conv) throw new NotFoundException('WhatsApp conversation not found');

    const existing: string[] = Array.isArray(conv.tags) ? conv.tags : [];
    if (existing.some((t) => t.toLowerCase() === cleanTag.toLowerCase())) {
      return { id: conv.id, tags: existing };
    }

    const nextTags = [...existing, cleanTag];
    return (this.prisma as any).whatsAppConversation.update({
      where: { id: conv.id },
      data: { tags: nextTags },
      select: { id: true, tags: true },
    });
  }

  async removeTag(tenantId: number, conversationId: number, tag: string) {
    const conv = await (this.prisma as any).whatsAppConversation.findFirst({
      where: { id: conversationId, customerId: tenantId },
      select: { id: true, tags: true },
    });
    if (!conv) throw new NotFoundException('WhatsApp conversation not found');

    const existing: string[] = Array.isArray(conv.tags) ? conv.tags : [];
    const nextTags = existing.filter((t) => t.toLowerCase() !== String(tag || '').trim().toLowerCase());
    return (this.prisma as any).whatsAppConversation.update({
      where: { id: conv.id },
      data: { tags: nextTags },
      select: { id: true, tags: true },
    });
  }

  async listNotes(tenantId: number, conversationId: number) {
    const conv = await (this.prisma as any).whatsAppConversation.findFirst({
      where: { id: conversationId, customerId: tenantId },
      select: { id: true },
    });
    if (!conv) throw new NotFoundException('WhatsApp conversation not found');

    return (this.prisma as any).whatsAppConversationNote.findMany({
      where: { customerId: tenantId, conversationId: conv.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  }

  async addNote(tenantId: number, conversationId: number, user: any, content: string) {
    const clean = this.sanitizeText(content);
    if (!clean) throw new BadRequestException('Note content is required');

    const conv = await (this.prisma as any).whatsAppConversation.findFirst({
      where: { id: conversationId, customerId: tenantId },
      select: { id: true },
    });
    if (!conv) throw new NotFoundException('WhatsApp conversation not found');

    const authorName =
      `${user?.firstName || ''} ${user?.lastName || ''}`.trim() || user?.email || 'Agent';

    return (this.prisma as any).whatsAppConversationNote.create({
      data: {
        customerId: tenantId,
        conversationId: conv.id,
        authorUserId: user?.id ? Number(user.id) : null,
        authorName,
        content: clean,
      },
    });
  }

  async linkCrmRecord(
    tenantId: number,
    conversationId: number,
    dto: { leadId?: number | null; customerId?: number | null },
  ) {
    const conv = await (this.prisma as any).whatsAppConversation.findFirst({
      where: { id: conversationId, customerId: tenantId },
      select: { id: true },
    });
    if (!conv) throw new NotFoundException('WhatsApp conversation not found');

    if (dto.leadId) {
      const lead = await (this.prisma as any).lead.findFirst({
        where: { id: Number(dto.leadId), customerId: tenantId, deletedAt: null },
        select: { id: true },
      });
      if (!lead) throw new NotFoundException('Lead not found');
    }
    if (dto.customerId) {
      const cust = await (this.prisma as any).customer.findFirst({
        where: { id: Number(dto.customerId), deletedAt: null },
        select: { id: true },
      });
      if (!cust) throw new NotFoundException('Customer not found');
    }

    return (this.prisma as any).whatsAppConversation.update({
      where: { id: conv.id },
      data: {
        ...(dto.leadId !== undefined ? { linkedLeadId: dto.leadId ? Number(dto.leadId) : null } : {}),
        ...(dto.customerId !== undefined ? { linkedCustomerId: dto.customerId ? Number(dto.customerId) : null } : {}),
      },
      include: {
        linkedLead: {
          select: {
            id: true,
            title: true,
            firstName: true,
            lastName: true,
            companyName: true,
            email: true,
            phone: true,
            status: true,
          },
        },
        linkedCustomer: {
          select: { id: true, name: true, companyName: true, email: true, phone: true },
        },
      },
    });
  }

  private async resolveWabaIdForPhoneNumberId(tenantId: number, phoneNumberId?: string): Promise<string | undefined> {
    const targetPhoneId = String(phoneNumberId || '').trim();
    if (!targetPhoneId || !(this.prisma as any).metaBillingWabaAccount?.findMany) {
      return undefined;
    }
    try {
      const accounts = await (this.prisma as any).metaBillingWabaAccount.findMany({
        where: { customerId: tenantId },
        select: { wabaId: true, phoneNumbers: true },
      });
      for (const acc of accounts || []) {
        const list = Array.isArray(acc?.phoneNumbers) ? acc.phoneNumbers : [];
        if (list.some((p: any) => String(p?.id || '').trim() === targetPhoneId)) {
          return acc.wabaId || undefined;
        }
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  async listApprovedTemplates(tenantId: number, wabaId?: string, phoneNumberId?: string) {
    let resolvedWabaId = wabaId?.trim() || undefined;
    if (!resolvedWabaId && phoneNumberId) {
      resolvedWabaId = await this.resolveWabaIdForPhoneNumberId(tenantId, phoneNumberId);
    }

    const where: any = {
      deletedAt: null,
      status: 'APPROVED',
      AND: [
        { OR: [{ customerId: tenantId }, { customerId: null, isSystem: true }] },
        ...(resolvedWabaId ? [{ OR: [{ wabaId: resolvedWabaId }, { wabaId: null }] }] : []),
      ],
    };

    return (this.prisma as any).metaTemplate.findMany({
      where,
      orderBy: [{ name: 'asc' }],
      select: {
        id: true,
        name: true,
        templateName: true,
        language: true,
        category: true,
        wabaId: true,
        metaTemplateId: true,
        body: true,
        headerType: true,
        headerContent: true,
        footer: true,
        buttons: true,
        variables: true,
        sampleValues: true,
        status: true,
      },
    });
  }

  async getConnectionStatus(tenantId: number) {
    const [wabaAccounts, creds] = await Promise.all([
      (this.prisma as any).metaBillingWabaAccount?.findMany?.({
        where: {
          customerId: tenantId,
          connection: { deletedAt: null },
        },
        include: {
          connection: {
            select: { businessName: true, status: true },
          },
        },
        orderBy: { updatedAt: 'desc' },
      }) ?? [],
      this.whatsappService.getWhatsAppCredentials({ forceFresh: true }).catch(() => null),
    ]);

    const accounts: Array<{
      wabaId: string | null;
      wabaName: string | null;
      phoneNumberId: string;
      displayPhoneNumber: string | null;
      verifiedName: string | null;
    }> = [];

    for (const waba of wabaAccounts || []) {
      const phoneList: any[] = Array.isArray(waba.phoneNumbers) ? waba.phoneNumbers : [];
      for (const p of phoneList) {
        if (!p?.id) continue;
        accounts.push({
          wabaId: waba.wabaId || null,
          wabaName: waba.wabaName || waba.connection?.businessName || null,
          phoneNumberId: String(p.id),
          displayPhoneNumber: p.display_phone_number || null,
          verifiedName: p.verified_name || waba.wabaName || null,
        });
      }
    }

    if (
      creds?.phoneNumberId &&
      !accounts.some((a) => a.phoneNumberId === String(creds.phoneNumberId))
    ) {
      accounts.unshift({
        wabaId: creds.businessAccountId || null,
        wabaName: null,
        phoneNumberId: String(creds.phoneNumberId),
        displayPhoneNumber: creds.config?.displayPhoneNumber || null,
        verifiedName: null,
      });
    }

    const primary =
      accounts.find((a) => a.phoneNumberId === String(creds?.phoneNumberId || '')) ||
      accounts[0] ||
      null;

    const wabaAccount = (wabaAccounts || [])[0] || null;
    const phoneNumberId = primary?.phoneNumberId || creds?.phoneNumberId || null;
    const wabaId = primary?.wabaId || wabaAccount?.wabaId || creds?.businessAccountId || null;
    const businessName =
      primary?.verifiedName ||
      primary?.wabaName ||
      wabaAccount?.connection?.businessName ||
      null;
    const displayPhoneNumber = primary?.displayPhoneNumber || null;
    const connected = Boolean(
      (creds?.isEnabled && creds?.apiKey && phoneNumberId) ||
      (wabaAccount?.connection?.status === 'CONNECTED' && phoneNumberId),
    );

    return {
      connected,
      status: connected ? 'CONNECTED' : 'DISCONNECTED',
      businessName,
      displayPhoneNumber,
      phoneNumberId,
      wabaId,
      accounts,
    };
  }

  async searchCrmLeadsAndCustomers(tenantId: number, search: string) {
    const q = String(search || '').trim();
    const [leads, customers] = await Promise.all([
      (this.prisma as any).lead.findMany({
        where: {
          customerId: tenantId,
          deletedAt: null,
          ...(q
            ? {
                OR: [
                  { title: { contains: q, mode: 'insensitive' } },
                  { companyName: { contains: q, mode: 'insensitive' } },
                  { firstName: { contains: q, mode: 'insensitive' } },
                  { phone: { contains: q, mode: 'insensitive' } },
                ],
              }
            : {}),
        },
        take: 15,
        orderBy: { updatedAt: 'desc' },
        select: { id: true, title: true, companyName: true, firstName: true, lastName: true, phone: true, status: true },
      }),
      (this.prisma as any).customer.findMany({
        where: {
          deletedAt: null,
          ...(q
            ? {
                OR: [
                  { name: { contains: q, mode: 'insensitive' } },
                  { companyName: { contains: q, mode: 'insensitive' } },
                  { phone: { contains: q, mode: 'insensitive' } },
                ],
              }
            : {}),
        },
        take: 15,
        orderBy: { updatedAt: 'desc' },
        select: { id: true, name: true, companyName: true, phone: true, email: true },
      }),
    ]);
    return { leads, customers };
  }

  private extensionForMime(mimeType?: string | null, fallbackName?: string | null): string {
    const extMap: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'application/pdf': 'pdf',
      'application/msword': 'doc',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
      'application/vnd.ms-excel': 'xls',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
      'application/vnd.ms-powerpoint': 'ppt',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
      'text/plain': 'txt',
      'text/csv': 'csv',
      'application/csv': 'csv',
      'video/mp4': 'mp4',
      'video/3gpp': '3gp',
      'video/quicktime': 'mov',
      'audio/mpeg': 'mp3',
      'audio/mp3': 'mp3',
      'audio/aac': 'aac',
      'audio/ogg': 'ogg',
      'audio/amr': 'amr',
      'audio/mp4': 'm4a',
      'audio/opus': 'opus',
    };
    const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
    if (extMap[cleanMime]) return extMap[cleanMime];
    if (fallbackName && fallbackName.includes('.')) {
      return fallbackName.split('.').pop()!.toLowerCase();
    }
    return 'bin';
  }

  private extractRawMediaMeta(msg: any): {
    mediaId?: string;
    mimeType?: string;
    fileName?: string;
    isVoiceNote: boolean;
    fileSize?: number;
    sha256?: string;
    mediaStatus?: string;
    lastError?: string;
    attemptCount?: number;
  } {
    const raw = msg?.rawPayload || {};
    const meta = raw?.__mediaMeta || {};
    const t = String(msg?.type || '').toLowerCase();
    const node = raw?.[t] || raw?.image || raw?.document || raw?.video || raw?.audio || raw?.voice || raw?.sticker || {};
    const mediaId = meta?.mediaId || node?.id || raw?.id;
    return {
      mediaId: mediaId ? String(mediaId) : undefined,
      mimeType: meta?.mimeType || node?.mime_type || raw?.mime_type || msg?.mediaMimeType || undefined,
      fileName: meta?.fileName || node?.filename || raw?.filename || msg?.fileName || undefined,
      isVoiceNote: Boolean(raw?.audio?.voice || raw?.voice || t === 'voice'),
      fileSize: meta?.fileSize || (node?.file_size ? Number(node.file_size) : undefined),
      sha256: meta?.sha256 || node?.sha256 || undefined,
      mediaStatus: meta?.status || (msg?.mediaUrl ? 'AVAILABLE' : undefined),
      lastError: meta?.lastError || undefined,
      attemptCount: typeof meta?.attemptCount === 'number' ? meta.attemptCount : undefined,
    };
  }

  enrichMessageForClient(msg: any) {
    if (!msg) return msg;
    const rawMeta = this.extractRawMediaMeta(msg);
    const normalizedType = String(msg.type || 'text').trim().toLowerCase();
    const isMediaType = ['image', 'document', 'video', 'audio', 'voice', 'sticker'].includes(normalizedType);
    const hasMedia = isMediaType;
    return {
      ...msg,
      type: normalizedType,
      hasMedia,
      isVoiceNote: isMediaType ? rawMeta.isVoiceNote : false,
      fileSize: isMediaType ? (rawMeta.fileSize || null) : null,
      mediaUrl: isMediaType ? (msg.mediaUrl || null) : null,
      mediaStatus: hasMedia ? rawMeta.mediaStatus || (msg.mediaUrl ? 'AVAILABLE' : 'PENDING') : null,
      mediaError: hasMedia ? (rawMeta.lastError || null) : null,
      mediaId: isMediaType ? (rawMeta.mediaId || null) : null,
      mediaSha256: isMediaType ? (rawMeta.sha256 || null) : null,
      mediaAccessUrl: hasMedia ? `/whatsapp/inbox/messages/${msg.id}/media` : null,
    };
  }

  async uploadInboxMediaFile(
    tenantId: number,
    file: Express.Multer.File,
    mediaType: 'image' | 'document' | 'audio' | 'video',
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Empty file uploaded');
    }
    if (!this.s3Service) {
      throw new BadRequestException('Media storage service is unavailable');
    }
    const maxBytes = mediaType === 'image' ? 5 * 1024 * 1024 : mediaType === 'document' ? 25 * 1024 * 1024 : 16 * 1024 * 1024;
    if (file.buffer.length > maxBytes) {
      throw new BadRequestException(`File exceeds WhatsApp ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
    }

    const safeName = (file.originalname || `upload.${this.extensionForMime(file.mimetype)}`).replace(/[^a-zA-Z0-9._-]/g, '_');
    const key = `whatsapp-inbox/${tenantId}/out-${Date.now()}-${randomBytes(6).toString('hex')}-${safeName}`;
    await this.s3Service.uploadPrivatePdf(file.buffer, key, file.mimetype);
    const reference = `s3key:${key}`;
    const previewUrl = await this.s3Service.getPresignedUrl(key, 3600);

    return {
      type: mediaType,
      reference,
      url: reference,
      previewUrl: previewUrl || reference,
      fileName: file.originalname || safeName,
      mimeType: file.mimetype,
      size: file.buffer.length,
    };
  }

  private resolveS3KeyFromMediaUrl(mediaUrl?: string | null): string | null {
    if (!mediaUrl || typeof mediaUrl !== 'string') return null;
    const trimmed = mediaUrl.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('s3key:')) return trimmed.slice('s3key:'.length);
    if (/^https?:\/\/.*amazonaws\.com\//i.test(trimmed) && this.s3Service?.extractKey) {
      return this.s3Service.extractKey(trimmed);
    }
    return null;
  }

  private isS3AccessDenied(err: any): boolean {
    const code = String(err?.name || err?.Code || '').toLowerCase();
    const status = err?.$metadata?.httpStatusCode;
    return status === 403 || code.includes('accessdenied');
  }

  private isS3NoSuchKey(err: any): boolean {
    const code = String(err?.name || err?.Code || '').toLowerCase();
    const status = err?.$metadata?.httpStatusCode;
    return status === 404 || code.includes('nosuchkey') || code.includes('notfound');
  }

  async getMessageMediaUrl(tenantId: number, messageId: number, user?: any): Promise<{
    url: string;
    mimeType: string;
    fileName: string;
    fileSize: number | null;
    expiresIn: number;
  }> {
    const msg = await (this.prisma as any).whatsAppMessage.findFirst({
      where: { id: messageId, customerId: tenantId },
    });
    if (!msg) throw new NotFoundException('Message not found');
    if (user && msg.conversationId) {
      await this.assertConversationAccess(tenantId, msg.conversationId, user);
    }

    const rawMeta = this.extractRawMediaMeta(msg);
    const mimeType = msg.mediaMimeType || rawMeta.mimeType || 'application/octet-stream';
    const fileName =
      msg.fileName || rawMeta.fileName || `${msg.type || 'attachment'}-${msg.id}.${this.extensionForMime(mimeType)}`;

    let s3Key = this.resolveS3KeyFromMediaUrl(msg.mediaUrl);
    if (s3Key && this.s3Service) {
      const head = this.s3Service.headPrivateObject
        ? await this.s3Service.headPrivateObject(s3Key)
        : { exists: true, contentLength: undefined, errorCode: undefined };
      if (head.exists) {
        const presigned = await this.s3Service.getPresignedUrl(s3Key, 900);
        if (!presigned) {
          this.logger.error(`[S3_PRESIGN_FAIL] msg=${msg.id} key=${s3Key}`);
          throw new BadRequestException('Failed to generate presigned media URL.');
        }
        return {
          url: presigned,
          mimeType,
          fileName,
          fileSize: head.contentLength ?? rawMeta.fileSize ?? null,
          expiresIn: 900,
        };
      }
      if (head.errorCode && head.errorCode.toLowerCase().includes('accessdenied')) {
        throw new ForbiddenException('Storage access denied while retrieving attachment.');
      }
      s3Key = null; // Fall through to Meta recovery if S3 key missing and mediaId exists
    }

    // Attempt historical recovery from Meta if missing in S3
    if (rawMeta.mediaId && this.s3Service) {
      const downloaded = await this.whatsappService.downloadMetaMedia(rawMeta.mediaId);
      if (downloaded?.buffer?.length) {
        const resolvedMime = downloaded.mimeType || mimeType;
        const resolvedName =
          msg.fileName || rawMeta.fileName || `${msg.type || 'attachment'}-${msg.id}.${this.extensionForMime(resolvedMime)}`;
        const key = `whatsapp-inbox/${tenantId}/rec-${msg.id}-${randomBytes(4).toString('hex')}-${resolvedName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        await this.s3Service.uploadPrivatePdf(downloaded.buffer, key, resolvedMime);
        await (this.prisma as any).whatsAppMessage.update({
          where: { id: msg.id },
          data: { mediaUrl: `s3key:${key}`, mediaMimeType: resolvedMime, fileName: resolvedName },
        });
        const presigned = await this.s3Service.getPresignedUrl(key, 900);
        if (presigned) {
          return {
            url: presigned,
            mimeType: resolvedMime,
            fileName: resolvedName,
            fileSize: downloaded.buffer.length,
            expiresIn: 900,
          };
        }
      }
      if (downloaded?.expired) {
        throw new NotFoundException('WhatsApp media has expired on Meta servers and is no longer available.');
      }
    }

    throw new NotFoundException('Attachment file no longer exists in S3 storage.');
  }

  async getMessageMedia(tenantId: number, messageId: number, user?: any): Promise<{
    buffer: Buffer;
    mimeType: string;
    fileName: string;
  }> {
    const msg = await (this.prisma as any).whatsAppMessage.findFirst({
      where: { id: messageId, customerId: tenantId },
    });
    if (!msg) {
      throw new NotFoundException('Message not found');
    }
    if (user && msg.conversationId) {
      await this.assertConversationAccess(tenantId, msg.conversationId, user);
    }

    const rawMeta = this.extractRawMediaMeta(msg);
    if (rawMeta.mediaStatus === 'PERMANENTLY_UNAVAILABLE' && !msg.mediaUrl) {
      throw new NotFoundException('Media unavailable – Meta no longer has this file.');
    }
    let mimeType = msg.mediaMimeType || rawMeta.mimeType || 'application/octet-stream';
    let fileName = msg.fileName || rawMeta.fileName || `${msg.type || 'attachment'}-${msg.id}.${this.extensionForMime(mimeType)}`;
    let s3FailureReason: 'NO_SUCH_KEY' | 'ACCESS_DENIED' | null = null;

    // 1. Try stored S3 reference (both s3key:... and legacy S3 URLs)
    const s3Key = this.resolveS3KeyFromMediaUrl(msg.mediaUrl);
    if (s3Key && this.s3Service) {
      try {
        const buffer = await this.s3Service.readPrivateObject(s3Key);
        if (buffer?.length) {
          // Backfill legacy S3 URL to durable s3key:... reference
          if (typeof msg.mediaUrl === 'string' && !msg.mediaUrl.startsWith('s3key:')) {
            await (this.prisma as any).whatsAppMessage.update({
              where: { id: msg.id },
              data: { mediaUrl: `s3key:${s3Key}` },
            }).catch(() => {});
          }
          return { buffer, mimeType, fileName };
        }
      } catch (err: any) {
        if (this.isS3AccessDenied(err)) {
          s3FailureReason = 'ACCESS_DENIED';
        } else if (this.isS3NoSuchKey(err)) {
          s3FailureReason = 'NO_SUCH_KEY';
        }
        this.logger.warn(`[WHATSAPP_MEDIA_S3_READ] msg=${msg.id} key=${s3Key} reason=${s3FailureReason || 'ERR'} msg="${err?.message}"`);
      }
    }

    // 2. Try non-S3 direct HTTPS URL if stored
    if (!s3Key && typeof msg.mediaUrl === 'string' && /^https?:\/\//i.test(msg.mediaUrl)) {
      try {
        const res = await axios.get(msg.mediaUrl, {
          responseType: 'arraybuffer',
          maxContentLength: 25 * 1024 * 1024,
          timeout: 20000,
        });
        const buffer = Buffer.from(res.data);
        if (buffer.length) {
          return {
            buffer,
            mimeType: res.headers?.['content-type'] || mimeType,
            fileName,
          };
        }
      } catch (err: any) {
        this.logger.warn(`[WHATSAPP_MEDIA_HTTP_READ] msg=${msg.id} err="${err?.message}"`);
      }
    }

    // 3. Historical / missed media recovery from Meta Cloud API using rawPayload media ID
    if (rawMeta.mediaId) {
      const downloaded = await this.whatsappService.downloadMetaMedia(rawMeta.mediaId, rawMeta.sha256);
      if (downloaded?.buffer?.length) {
        mimeType = downloaded.mimeType || mimeType;
        fileName = msg.fileName || rawMeta.fileName || `${msg.type || 'attachment'}-${msg.id}.${this.extensionForMime(mimeType)}`;
        if (this.s3Service) {
          try {
            const key = `whatsapp-inbox/${tenantId}/rec-${msg.id}-${randomBytes(4).toString('hex')}-${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
            await this.s3Service.uploadPrivatePdf(downloaded.buffer, key, mimeType);
            const prevRaw = (msg.rawPayload && typeof msg.rawPayload === 'object') ? msg.rawPayload : {};
            await (this.prisma as any).whatsAppMessage.update({
              where: { id: msg.id },
              data: {
                mediaUrl: `s3key:${key}`,
                mediaMimeType: mimeType,
                fileName,
                rawPayload: {
                  ...prevRaw,
                  __mediaMeta: {
                    ...(prevRaw.__mediaMeta || {}),
                    mediaId: rawMeta.mediaId,
                    s3Key: key,
                    mimeType,
                    fileName,
                    fileSize: downloaded.fileSize || downloaded.buffer.length,
                    sha256: downloaded.sha256 || rawMeta.sha256 || null,
                    attemptCount: (rawMeta.attemptCount || 0) + 1,
                    lastError: null,
                    lastRetryAt: new Date().toISOString(),
                    status: 'AVAILABLE',
                  },
                },
              },
            });
          } catch (err: any) {
            this.logger.warn(`[WHATSAPP_MEDIA_BACKFILL] msg=${msg.id} failed: ${err?.message}`);
          }
        }
        return { buffer: downloaded.buffer, mimeType, fileName };
      }
      if (downloaded?.expired) {
        const prevRaw = (msg.rawPayload && typeof msg.rawPayload === 'object') ? msg.rawPayload : {};
        await (this.prisma as any).whatsAppMessage.update({
          where: { id: msg.id },
          data: {
            rawPayload: {
              ...prevRaw,
              __mediaMeta: {
                ...(prevRaw.__mediaMeta || {}),
                mediaId: rawMeta.mediaId,
                attemptCount: (rawMeta.attemptCount || 0) + 1,
                lastError: downloaded.error || 'Meta media ID expired',
                lastRetryAt: new Date().toISOString(),
                status: 'PERMANENTLY_UNAVAILABLE',
              },
            },
          },
        }).catch(() => {});
        throw new NotFoundException('Media unavailable – Meta no longer has this file.');
      }
    }

    if (s3FailureReason === 'ACCESS_DENIED') {
      throw new ForbiddenException('Storage access denied while retrieving attachment.');
    }
    if (s3FailureReason === 'NO_SUCH_KEY') {
      throw new NotFoundException('Attachment file no longer exists in S3 storage.');
    }
    throw new NotFoundException('Media attachment not found or unavailable.');
  }

  async retryMessageMedia(tenantId: number, messageId: number, user?: any) {
    const msg = await (this.prisma as any).whatsAppMessage.findFirst({
      where: { id: messageId, customerId: tenantId },
    });
    if (!msg) throw new NotFoundException('Message not found');
    if (user && msg.conversationId) {
      await this.assertConversationAccess(tenantId, msg.conversationId, user);
    }

    const rawMeta = this.extractRawMediaMeta(msg);
    if (rawMeta.mediaStatus === 'PERMANENTLY_UNAVAILABLE' && !msg.mediaUrl) {
      return this.enrichMessageForClient(msg);
    }

    const s3Key = this.resolveS3KeyFromMediaUrl(msg.mediaUrl);
    if (s3Key && this.s3Service?.headPrivateObject) {
      const head = await this.s3Service.headPrivateObject(s3Key);
      if (head.exists) {
        const prevRaw = (msg.rawPayload && typeof msg.rawPayload === 'object') ? msg.rawPayload : {};
        const updated = await (this.prisma as any).whatsAppMessage.update({
          where: { id: msg.id },
          data: {
            mediaUrl: `s3key:${s3Key}`,
            rawPayload: {
              ...prevRaw,
              __mediaMeta: {
                ...(prevRaw.__mediaMeta || {}),
                s3Key,
                status: 'AVAILABLE',
                lastError: null,
                lastRetryAt: new Date().toISOString(),
              },
            },
          },
        });
        return this.enrichMessageForClient(updated);
      }
    }

    if (!rawMeta.mediaId) {
      throw new NotFoundException('Original WhatsApp media ID is missing; cannot retry.');
    }

    const downloaded = await this.whatsappService.downloadMetaMedia(rawMeta.mediaId, rawMeta.sha256);
    const prevRaw = (msg.rawPayload && typeof msg.rawPayload === 'object') ? msg.rawPayload : {};
    if (downloaded?.buffer?.length && this.s3Service) {
      const mimeType = downloaded.mimeType || msg.mediaMimeType || 'application/octet-stream';
      const fileName = msg.fileName || rawMeta.fileName || `${msg.type}-${msg.id}.${this.extensionForMime(mimeType)}`;
      const key = `whatsapp-inbox/${tenantId}/rec-${msg.id}-${randomBytes(4).toString('hex')}-${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      await this.s3Service.uploadPrivatePdf(downloaded.buffer, key, mimeType);
      const updated = await (this.prisma as any).whatsAppMessage.update({
        where: { id: msg.id },
        data: {
          mediaUrl: `s3key:${key}`,
          mediaMimeType: mimeType,
          fileName,
          rawPayload: {
            ...prevRaw,
            __mediaMeta: {
              ...(prevRaw.__mediaMeta || {}),
              mediaId: rawMeta.mediaId,
              s3Key: key,
              mimeType,
              fileName,
              fileSize: downloaded.fileSize || downloaded.buffer.length,
              sha256: downloaded.sha256 || rawMeta.sha256 || null,
              attemptCount: (rawMeta.attemptCount || 0) + 1,
              lastError: null,
              lastRetryAt: new Date().toISOString(),
              status: 'AVAILABLE',
            },
          },
        },
      });
      return this.enrichMessageForClient(updated);
    }

    const nextStatus = downloaded?.expired ? 'PERMANENTLY_UNAVAILABLE' : 'FAILED';
    const updated = await (this.prisma as any).whatsAppMessage.update({
      where: { id: msg.id },
      data: {
        rawPayload: {
          ...prevRaw,
          __mediaMeta: {
            ...(prevRaw.__mediaMeta || {}),
            mediaId: rawMeta.mediaId,
            attemptCount: (rawMeta.attemptCount || 0) + 1,
            lastError: downloaded?.error || 'Media retry failed',
            lastRetryAt: new Date().toISOString(),
            status: nextStatus,
          },
        },
      },
    });
    return this.enrichMessageForClient(updated);
  }

  async getMediaDiagnostics(tenantId: number) {
    const mediaTypes = ['image', 'document', 'video', 'audio', 'voice', 'sticker'];
    const rows = await (this.prisma as any).whatsAppMessage.findMany({
      where: { customerId: tenantId, type: { in: mediaTypes } },
      select: { id: true, type: true, mediaUrl: true, rawPayload: true },
      orderBy: { id: 'desc' },
      take: 500,
    });

    let availableInS3 = 0;
    let recoverableFromMeta = 0;
    let permanentlyUnavailable = 0;
    let processingFailures = 0;

    for (const row of rows) {
      const meta = this.extractRawMediaMeta(row);
      if (row.mediaUrl && meta.mediaStatus !== 'PERMANENTLY_UNAVAILABLE') {
        availableInS3++;
      } else if (meta.mediaStatus === 'PERMANENTLY_UNAVAILABLE') {
        permanentlyUnavailable++;
      } else if (meta.mediaStatus === 'FAILED' || meta.mediaStatus === 'RETRY_PENDING') {
        if (meta.mediaId) recoverableFromMeta++;
        else processingFailures++;
      } else if (meta.mediaId) {
        recoverableFromMeta++;
      } else {
        processingFailures++;
      }
    }

    return {
      totalAttachments: rows.length,
      availableInS3,
      recoverableFromMeta,
      permanentlyUnavailable,
      processingFailures,
    };
  }

  async repairHistoricalMedia(tenantId: number) {
    const mediaTypes = ['image', 'document', 'video', 'audio', 'voice', 'sticker'];
    const candidates = await (this.prisma as any).whatsAppMessage.findMany({
      where: {
        customerId: tenantId,
        type: { in: mediaTypes },
        OR: [{ mediaUrl: null }, { mediaUrl: { startsWith: 'http' } }],
      },
      orderBy: { id: 'desc' },
      take: 100,
    });

    let repaired = 0;
    let expired = 0;
    let skipped = 0;

    for (const msg of candidates) {
      const s3Key = this.resolveS3KeyFromMediaUrl(msg.mediaUrl);
      if (s3Key && this.s3Service?.headPrivateObject) {
        const head = await this.s3Service.headPrivateObject(s3Key);
        if (head.exists) {
          await (this.prisma as any).whatsAppMessage.update({
            where: { id: msg.id },
            data: { mediaUrl: `s3key:${s3Key}` },
          });
          repaired++;
          continue;
        }
      }

      const rawMeta = this.extractRawMediaMeta(msg);
      if (!rawMeta.mediaId || !this.s3Service) {
        skipped++;
        continue;
      }

      const downloaded = await this.whatsappService.downloadMetaMedia(rawMeta.mediaId);
      if (downloaded?.buffer?.length) {
        const mimeType = downloaded.mimeType || msg.mediaMimeType || 'application/octet-stream';
        const fileName = msg.fileName || rawMeta.fileName || `${msg.type}-${msg.id}.${this.extensionForMime(mimeType)}`;
        const key = `whatsapp-inbox/${tenantId}/rec-${msg.id}-${randomBytes(4).toString('hex')}-${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        await this.s3Service.uploadPrivatePdf(downloaded.buffer, key, mimeType);
        await (this.prisma as any).whatsAppMessage.update({
          where: { id: msg.id },
          data: { mediaUrl: `s3key:${key}`, mediaMimeType: mimeType, fileName },
        });
        repaired++;
      } else if (downloaded?.expired) {
        expired++;
      } else {
        skipped++;
      }
    }

    return { totalChecked: candidates.length, repaired, expired, skipped };
  }
}
