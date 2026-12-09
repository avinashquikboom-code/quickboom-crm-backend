import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  WhatsAppConversationStatus,
  WhatsAppMessageDeliveryStatus,
  WhatsAppMessageDirection,
} from '@prisma/client';
import { WhatsappInboxService } from './whatsapp-inbox.service';
import { WhatsappInboxController } from './whatsapp-inbox.controller';

describe('WhatsappInboxService', () => {
  const makeService = () => {
    const messages = new Map<number, any>();
    const conversations = new Map<number, any>();
    let seq = 1;

    const prisma: any = {
      lead: {
        findFirst: jest.fn().mockResolvedValue({ id: 50, employeeId: 7, assignedToId: 7 }),
      },
      customer: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      employee: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
          if (where.customerId === 1 && where.id === 7) return { id: 7 };
          return null;
        }),
      },
      metaTemplate: {
        findFirst: jest.fn(),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      whatsAppConversation: {
        findUnique: jest.fn().mockImplementation(async ({ where }: any) => {
          const { customerId, phone } = where.customerId_phone;
          return [...conversations.values()].find((c) => c.customerId === customerId && c.phone === phone) || null;
        }),
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
          return [...conversations.values()].find((c) => c.id === where.id && c.customerId === where.customerId) || null;
        }),
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          const id = seq++;
          const rec = { id, ...data };
          conversations.set(id, rec);
          return rec;
        }),
        update: jest.fn().mockImplementation(async ({ where, data }: any) => {
          const cur = conversations.get(where.id);
          const next = {
            ...cur,
            ...data,
            unreadCount: data.unreadCount?.increment
              ? (cur.unreadCount || 0) + data.unreadCount.increment
              : data.unreadCount ?? cur.unreadCount,
          };
          conversations.set(where.id, next);
          return next;
        }),
      },
      whatsAppMessage: {
        findUnique: jest.fn().mockImplementation(async ({ where }: any) => {
          return [...messages.values()].find((m) => m.waMessageId === where.waMessageId) || null;
        }),
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
          const msg = [...messages.values()].find((m) => m.id === where.id && m.customerId === where.customerId) || null;
          if (!msg) return null;
          return { ...msg, conversation: conversations.get(msg.conversationId) };
        }),
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          const id = seq++;
          const rec = { id, ...data };
          messages.set(id, rec);
          return rec;
        }),
        update: jest.fn().mockImplementation(async ({ where, data }: any) => {
          const cur = messages.get(where.id);
          const next = { ...cur, ...data };
          messages.set(where.id, next);
          return next;
        }),
      },
    };

    const whatsappService: any = {
      sendMessage: jest.fn().mockResolvedValue({ success: true, messageId: 'wamid.out.1' }),
      sendTemplate: jest.fn().mockResolvedValue({ success: true, messageId: 'wamid.tpl.1' }),
      sendInboxMediaMessage: jest.fn().mockResolvedValue({ success: true, messageId: 'wamid.media.1' }),
    };

    const service = new WhatsappInboxService(prisma, whatsappService);
    return { service, prisma, whatsappService, conversations, messages };
  };

  it('records incoming webhook message idempotently and links CRM lead', async () => {
    const { service, conversations, messages } = makeService();

    const first = await service.recordIncomingWebhookMessage({
      customerId: 1,
      messageId: 'wamid.in.1',
      from: '919876543210',
      type: 'text',
      textContent: 'Hello, need pricing details',
      contactName: 'Amit Sharma',
      phoneNumberId: '123456',
    });

    expect(first?.conversation?.unreadCount).toBe(1);
    expect(first?.conversation?.linkedLeadId).toBe(50);
    expect(first?.message?.direction).toBe(WhatsAppMessageDirection.INBOUND);

    // Duplicate webhook retry with same waMessageId -> skipped safely
    await service.recordIncomingWebhookMessage({
      customerId: 1,
      messageId: 'wamid.in.1',
      from: '919876543210',
      type: 'text',
      textContent: 'Hello, need pricing details',
    });

    expect(messages.size).toBe(1);
    expect([...conversations.values()][0].unreadCount).toBe(1);
  });

  it('updates message delivery status from webhook events', async () => {
    const { service, messages } = makeService();
    const conv = await service.recordIncomingWebhookMessage({
      customerId: 1,
      messageId: 'wamid.in.2',
      from: '919876543210',
      type: 'text',
      textContent: 'Hi',
    });

    const sent = await service.sendMessage(1, conv!.conversation.id, { id: 9, email: 'agent@qb.com', role: 'ADMIN' }, {
      type: 'text',
      text: 'Welcome!',
    });
    expect(sent.status).toBe(WhatsAppMessageDeliveryStatus.SENT);

    const delivered = await service.recordWebhookStatusUpdate('wamid.out.1', 'delivered', { timestamp: '1700000000' });
    expect(delivered.status).toBe(WhatsAppMessageDeliveryStatus.DELIVERED);

    const read = await service.recordWebhookStatusUpdate('wamid.out.1', 'read', { timestamp: '1700000010' });
    expect(read.status).toBe(WhatsAppMessageDeliveryStatus.READ);
    expect(messages.get(sent.id).status).toBe(WhatsAppMessageDeliveryStatus.READ);
  });

  it('enforces 24h customer service window and approved templates only', async () => {
    const { service, prisma, conversations } = makeService();
    conversations.set(1, {
      id: 1,
      customerId: 1,
      phone: '919876543210',
      status: WhatsAppConversationStatus.OPEN,
      lastCustomerMessageAt: new Date(Date.now() - 26 * 60 * 60 * 1000), // 26h ago -> closed
    });

    // Free-form text outside 24h window -> rejected
    await expect(
      service.sendMessage(1, 1, { id: 9, role: 'ADMIN' }, { type: 'text', text: 'Hello' }),
    ).rejects.toThrow(BadRequestException);

    // Unapproved template -> rejected
    prisma.metaTemplate.findFirst.mockResolvedValueOnce({
      id: 10,
      name: 'Promo',
      templateName: 'promo_v1',
      status: 'REJECTED',
      body: 'Hi',
    });
    await expect(
      service.sendMessage(1, 1, { id: 9, role: 'ADMIN' }, { type: 'template', templateId: 10 }),
    ).rejects.toThrow(BadRequestException);

    // Approved template outside 24h window -> allowed
    prisma.metaTemplate.findFirst.mockResolvedValueOnce({
      id: 11,
      name: 'Followup',
      templateName: 'followup_v1',
      language: 'en',
      status: 'APPROVED',
      body: 'Hello from QB Suite',
    });
    const sentTpl = await service.sendMessage(1, 1, { id: 9, role: 'ADMIN' }, { type: 'template', templateId: 11 });
    expect(sentTpl.status).toBe(WhatsAppMessageDeliveryStatus.SENT);
  });

  it('enforces tenant isolation on conversation lookup and assignment', async () => {
    const { service, conversations } = makeService();
    conversations.set(1, {
      id: 1,
      customerId: 2, // tenant 2
      phone: '919876543210',
      status: WhatsAppConversationStatus.OPEN,
    });

    await expect(service.getConversationDetail(1, 1)).rejects.toThrow(NotFoundException);
    await expect(service.assignConversation(1, 1, 7, { id: 9 })).rejects.toThrow(NotFoundException);
  });

  it('computes OPEN, CLOSED, and NEVER_CONTACTED window states and blocks business-initiated templates without opt-in', async () => {
    const { service, conversations } = makeService();
    expect(service.computeWindowStatus(null).windowState).toBe('NEVER_CONTACTED');
    expect(service.computeWindowStatus(new Date(Date.now() - 25 * 60 * 60 * 1000)).windowState).toBe('CLOSED');
    const open = service.computeWindowStatus(new Date(Date.now() - 2 * 60 * 60 * 1000));
    expect(open.windowState).toBe('OPEN');
    expect(open.isWindowOpen).toBe(true);
    expect(open.remainingMs).toBeGreaterThan(0);

    conversations.set(5, {
      id: 5,
      customerId: 1,
      phone: '919876543210',
      status: WhatsAppConversationStatus.OPEN,
      lastCustomerMessageAt: null,
      linkedContact: { id: 44, whatsappOptIn: false },
    });

    await expect(
      service.sendMessage(1, 5, { id: 9, role: 'ADMIN' }, { type: 'template', templateId: 11 }),
    ).rejects.toThrow(BadRequestException);
  });

  it('emits tenant-scoped real-time SSE events on incoming messages without cross-tenant leakage', async () => {
    const { service } = makeService();
    const tenant1Events: any[] = [];
    const tenant2Events: any[] = [];

    const sub1 = service.subscribeToTenantEvents(1).subscribe((evt) => tenant1Events.push(evt.data));
    const sub2 = service.subscribeToTenantEvents(2).subscribe((evt) => tenant2Events.push(evt.data));

    await service.recordIncomingWebhookMessage({
      customerId: 1,
      messageId: 'wamid.sse.1',
      from: '919876543210',
      type: 'text',
      textContent: 'Hello real-time',
      timestamp: '1700000100',
    });

    sub1.unsubscribe();
    sub2.unsubscribe();

    expect(tenant1Events).toHaveLength(1);
    expect(tenant1Events[0].type).toBe('INCOMING_MESSAGE');
    expect(tenant1Events[0].lastMessagePreview).toBe('Hello real-time');
    expect(tenant2Events).toHaveLength(0);
  });

  it('persists incoming media to S3, recovers historical media from Meta, and enforces tenant isolation', async () => {
    const { prisma, whatsappService, messages } = makeService();
    const s3Store = new Map<string, Buffer>();
    const mockS3 = {
      uploadPrivatePdf: jest.fn(async (buf: Buffer, key: string) => {
        s3Store.set(key, buf);
        return { key };
      }),
      readPrivateObject: jest.fn(async (key: string) => {
        const b = s3Store.get(key);
        if (!b) throw new Error('Not found');
        return b;
      }),
      getPresignedUrl: jest.fn(async (key: string) => `https://s3.example/${key}`),
    };
    whatsappService.downloadMetaMedia = jest.fn(async (mediaId: string) => {
      if (mediaId === 'expired_media_1') return { expired: true, error: 'Expired' };
      return {
        buffer: Buffer.from(`bytes-${mediaId}`),
        mimeType: mediaId === 'hist_pdf_1' ? 'application/pdf' : 'image/jpeg',
        fileSize: 128,
      };
    });

    const service = new WhatsappInboxService(prisma, whatsappService, mockS3 as any);

    // 1. Incoming image webhook -> downloads & persists s3key:... with caption
    const incoming = await service.recordIncomingWebhookMessage({
      customerId: 1,
      messageId: 'wamid.img.1',
      from: '919876543210',
      type: 'image',
      textContent: '[IMAGE]',
      timestamp: '1700000200',
      rawMessage: { image: { id: 'meta_img_1', mime_type: 'image/jpeg', caption: 'Product photo' } },
    });

    expect(incoming.message.mediaUrl).toMatch(/^s3key:whatsapp-inbox\/1\//);
    expect(incoming.message.body).toBe('Product photo');
    expect(incoming.message.hasMedia).toBe(true);
    expect(incoming.message.mediaAccessUrl).toBe(`/whatsapp/inbox/messages/${incoming.message.id}/media`);

    const served = await service.getMessageMedia(1, incoming.message.id);
    expect(served.buffer.toString()).toBe('bytes-meta_img_1');
    expect(served.mimeType).toBe('image/jpeg');

    // Tenant 2 cannot access Tenant 1 media
    await expect(service.getMessageMedia(2, incoming.message.id)).rejects.toThrow(NotFoundException);

    // 2. Historical message without mediaUrl -> recovers from rawPayload.document.id and backfills mediaUrl
    messages.set(900, {
      id: 900,
      customerId: 1,
      conversationId: 1,
      type: 'document',
      mediaUrl: null,
      mediaMimeType: 'application/pdf',
      fileName: 'Invoice_Dec.pdf',
      rawPayload: { document: { id: 'hist_pdf_1', filename: 'Invoice_Dec.pdf', mime_type: 'application/pdf' } },
    });
    const recovered = await service.getMessageMedia(1, 900);
    expect(recovered.buffer.toString()).toBe('bytes-hist_pdf_1');
    expect(recovered.fileName).toBe('Invoice_Dec.pdf');
    expect(messages.get(900).mediaUrl).toMatch(/^s3key:whatsapp-inbox\/1\/rec-900-/);

    // 3. Expired Meta media -> throws NotFoundException
    messages.set(901, {
      id: 901,
      customerId: 1,
      conversationId: 1,
      type: 'image',
      mediaUrl: null,
      rawPayload: { image: { id: 'expired_media_1', mime_type: 'image/jpeg' } },
    });
    await expect(service.getMessageMedia(1, 901)).rejects.toThrow(NotFoundException);
  });

  it('enforces Telecaller lead/customer ownership and returns ForbiddenException on unauthorized access', async () => {
    const { service, conversations } = makeService();
    const empA = { id: 101, role: 'TELECALLER', employee: { id: 10 } };
    const empB = { id: 102, role: 'TELECALLER', employee: { id: 20 } };
    const superAdmin = { id: 1, role: 'SUPER_ADMIN', isSuperAdmin: true };

    conversations.set(50, {
      id: 50,
      customerId: 1,
      phone: '919800000050',
      status: WhatsAppConversationStatus.OPEN,
      assignedEmployeeId: 10,
      linkedLeadId: 500,
      linkedLead: { id: 500, employeeId: 10, createdById: 101 },
      linkedCustomer: null,
      messages: [],
    });

    conversations.set(51, {
      id: 51,
      customerId: 1,
      phone: '919800000051',
      status: WhatsAppConversationStatus.OPEN,
      assignedEmployeeId: 20,
      linkedCustomerId: 600,
      linkedCustomer: { id: 600, assignedEmployeeId: 20, originLead: { employeeId: 20 } },
      linkedLead: null,
      messages: [],
    });

    // Employee A can access conversation 50 (their lead)
    await expect(service.getConversationDetail(1, 50, empA)).resolves.toMatchObject({ id: 50 });

    // Employee A gets ForbiddenException (403) on Employee B's Won customer / conversation 51
    await expect(service.getConversationDetail(1, 51, empA)).rejects.toThrow('You do not have permission');
    await expect(service.sendMessage(1, 51, empA, { type: 'text', text: 'Hi' })).rejects.toThrow(
      'You do not have permission',
    );

    // Reassign Lead 500 from Employee A (10) to Employee B (20) -> Employee A immediately loses access
    conversations.get(50).linkedLead.employeeId = 20;
    await expect(service.getConversationDetail(1, 50, empA)).rejects.toThrow('You do not have permission');
    await expect(service.getConversationDetail(1, 50, empB)).resolves.toMatchObject({ id: 50 });

    // Super Admin retains access
    await expect(service.getConversationDetail(1, 51, superAdmin)).resolves.toMatchObject({ id: 51 });
  });

  it('allows Telecaller access to assignedToId leads, unassigned inbound chats, and team-assigned customers while blocking cross-tenant', async () => {
    const { prisma, service, conversations } = makeService();
    prisma.teamMember = { findMany: jest.fn().mockResolvedValue([{ teamId: 77 }]) };
    prisma.team = { findMany: jest.fn().mockResolvedValue([]) };
    const telecaller = { id: 101, role: 'TELECALLER', employee: { id: 10 } };

    // Unassigned inbound conversation in tenant 1
    conversations.set(60, {
      id: 60,
      customerId: 1,
      phone: '919800000060',
      status: WhatsAppConversationStatus.OPEN,
      assignedEmployeeId: null,
      linkedLead: null,
      linkedCustomer: null,
      messages: [],
    });
    // Lead assigned via User assignedToId (employeeId null)
    conversations.set(61, {
      id: 61,
      customerId: 1,
      phone: '919800000061',
      status: WhatsAppConversationStatus.OPEN,
      assignedEmployeeId: null,
      linkedLead: { id: 700, employeeId: null, assignedToId: 101, createdById: 999 },
      linkedCustomer: null,
      messages: [],
    });
    // Team-assigned customer
    conversations.set(62, {
      id: 62,
      customerId: 1,
      phone: '919800000062',
      status: WhatsAppConversationStatus.OPEN,
      assignedEmployeeId: null,
      linkedLead: null,
      linkedCustomer: { id: 800, assignedEmployeeId: null, assignedTeamId: 77, originLead: null },
      messages: [],
    });
    // Cross-tenant conversation
    conversations.set(63, {
      id: 63,
      customerId: 2,
      phone: '919800000063',
      status: WhatsAppConversationStatus.OPEN,
      assignedEmployeeId: 10,
      linkedLead: null,
      linkedCustomer: null,
      messages: [],
    });

    await expect(service.getConversationDetail(1, 60, telecaller)).resolves.toMatchObject({ id: 60 });
    await expect(service.getConversationDetail(1, 61, telecaller)).resolves.toMatchObject({ id: 61 });
    await expect(service.getConversationDetail(1, 62, telecaller)).resolves.toMatchObject({ id: 62 });
    await expect(service.getConversationDetail(1, 63, telecaller)).rejects.toThrow(NotFoundException);
  });

  it('extracts S3 keys from legacy S3 URLs, generates presigned URLs, and classifies NoSuchKey vs AccessDenied', async () => {
    const { prisma, whatsappService, conversations, messages } = makeService();
    conversations.set(1, { id: 1, customerId: 1, phone: '919876543210' });
    const s3Store = new Map<string, Buffer>([
      ['whatsapp-inbox/1/legacy.png', Buffer.from('legacy-png-bytes')],
    ]);
    const mockS3 = {
      extractKey: jest.fn((url: string) =>
        url.startsWith('s3key:') ? url.slice(6) : 'whatsapp-inbox/1/legacy.png',
      ),
      headPrivateObject: jest.fn(async (key: string) => ({
        exists: s3Store.has(key),
        contentLength: s3Store.get(key)?.length,
      })),
      readPrivateObject: jest.fn(async (key: string) => {
        if (key === 'whatsapp-inbox/1/denied.pdf') {
          const err: any = new Error('Access Denied');
          err.name = 'AccessDenied';
          throw err;
        }
        const b = s3Store.get(key);
        if (!b) {
          const err: any = new Error('NoSuchKey');
          err.name = 'NoSuchKey';
          throw err;
        }
        return b;
      }),
      getPresignedUrl: jest.fn(async (key: string, exp = 900) => `https://signed.s3/${key}?exp=${exp}`),
    };

    const service = new WhatsappInboxService(prisma, whatsappService, mockS3 as any);
    const admin = { id: 1, role: 'ADMIN' };

    messages.set(950, {
      id: 950,
      customerId: 1,
      conversationId: 1,
      type: 'image',
      mediaUrl: 'https://quikboom-bucket.s3.ap-south-1.amazonaws.com/whatsapp-inbox/1/legacy.png?X-Amz-Signature=old',
      mediaMimeType: 'image/png',
      fileName: 'legacy.png',
    });

    const servedLegacy = await service.getMessageMedia(1, 950, admin);
    expect(servedLegacy.buffer.toString()).toBe('legacy-png-bytes');
    expect(messages.get(950).mediaUrl).toBe('s3key:whatsapp-inbox/1/legacy.png');

    const urlRes = await service.getMessageMediaUrl(1, 950, admin);
    expect(urlRes.url).toBe('https://signed.s3/whatsapp-inbox/1/legacy.png?exp=900');
    expect(urlRes.expiresIn).toBe(900);

    messages.set(951, {
      id: 951,
      customerId: 1,
      conversationId: 1,
      type: 'document',
      mediaUrl: 's3key:whatsapp-inbox/1/missing.pdf',
      mediaMimeType: 'application/pdf',
    });
    await expect(service.getMessageMedia(1, 951, admin)).rejects.toThrow('no longer exists in S3 storage');

    messages.set(952, {
      id: 952,
      customerId: 1,
      conversationId: 1,
      type: 'document',
      mediaUrl: 's3key:whatsapp-inbox/1/denied.pdf',
      mediaMimeType: 'application/pdf',
    });
    await expect(service.getMessageMedia(1, 952, admin)).rejects.toThrow('Storage access denied');
  });

  it('tracks PERMANENTLY_UNAVAILABLE status, retries recoverable media, and computes diagnostics', async () => {
    const { prisma, whatsappService, conversations, messages } = makeService();
    conversations.set(1, { id: 1, customerId: 1, phone: '919876543210' });
    const s3Store = new Map<string, Buffer>();
    const mockS3 = {
      extractKey: jest.fn((u: string) => u.replace(/^s3key:/, '')),
      uploadPrivatePdf: jest.fn(async (buf: Buffer, key: string) => {
        s3Store.set(key, buf);
        return { key };
      }),
      headPrivateObject: jest.fn(async (key: string) => ({ exists: s3Store.has(key) })),
      readPrivateObject: jest.fn(async (key: string) => s3Store.get(key)!),
      getPresignedUrl: jest.fn(async (key: string) => `https://signed.s3/${key}`),
    };
    whatsappService.downloadMetaMedia = jest.fn(async (mediaId: string) => {
      if (mediaId === 'expired_forever') {
        return { expired: true, errorReason: 'META_MEDIA_EXPIRED', error: 'Expired' };
      }
      return { buffer: Buffer.from('recovered-bytes'), mimeType: 'image/jpeg', sha256: 'abc' };
    });

    const service = new WhatsappInboxService(prisma, whatsappService, mockS3 as any);
    const admin = { id: 1, role: 'ADMIN' };

    messages.set(960, {
      id: 960,
      customerId: 1,
      conversationId: 1,
      type: 'image',
      mediaUrl: null,
      rawPayload: { image: { id: 'expired_forever', mime_type: 'image/jpeg' } },
    });
    messages.set(961, {
      id: 961,
      customerId: 1,
      conversationId: 1,
      type: 'image',
      mediaUrl: null,
      rawPayload: { image: { id: 'recoverable_img', mime_type: 'image/jpeg' } },
    });

    // Expired media -> marks PERMANENTLY_UNAVAILABLE and refuses subsequent Meta calls
    await expect(service.getMessageMedia(1, 960, admin)).rejects.toThrow('Meta no longer has this file');
    expect(messages.get(960).rawPayload.__mediaMeta.status).toBe('PERMANENTLY_UNAVAILABLE');

    whatsappService.downloadMetaMedia.mockClear();
    await expect(service.getMessageMedia(1, 960, admin)).rejects.toThrow('Meta no longer has this file');
    expect(whatsappService.downloadMetaMedia).not.toHaveBeenCalled();

    // Retry recoverable media -> uploads to S3 and marks AVAILABLE
    const retried = await service.retryMessageMedia(1, 961, admin);
    expect(retried.mediaStatus).toBe('AVAILABLE');
    expect(retried.mediaUrl).toMatch(/^s3key:whatsapp-inbox\/1\/rec-961-/);

    prisma.whatsAppMessage.findMany = jest.fn(async () => [messages.get(960), messages.get(961)]);
    const diag = await service.getMediaDiagnostics(1);
    expect(diag).toEqual({
      totalAttachments: 2,
      availableInS3: 1,
      recoverableFromMeta: 0,
      permanentlyUnavailable: 1,
      processingFailures: 0,
    });
  });
});

describe('WhatsappInboxController', () => {
  it('routes conversation list requests to the tenant scoped inbox service', async () => {
    const service = { listConversations: jest.fn().mockResolvedValue({ data: [], meta: { total: 0 } }) };
    const controller = new WhatsappInboxController(service as any, {} as any, {} as any);
    const query = { filter: 'ALL', page: '1', limit: '25' };
    await expect(controller.listConversations('12', { id: 5 }, query)).resolves.toEqual({ data: [], meta: { total: 0 } });
    expect(service.listConversations).toHaveBeenCalledWith(12, { id: 5 }, query);
  });

  it('never marks TEXT messages as hasMedia even if mediaUrl or media metadata is present, while preserving DOCUMENT/IMAGE/VIDEO/AUDIO', () => {
    const inboxService = new WhatsappInboxService({} as any, {} as any, {} as any, {} as any);
    const enrichedText = inboxService.enrichMessageForClient({
      id: 10,
      type: 'TEXT',
      body: 'Hello https://example.com',
      mediaUrl: 'https://example.com',
      rawPayload: { __mediaMeta: { mediaId: 'legacy-1' } },
    });
    expect(enrichedText.type).toBe('text');
    expect(enrichedText.hasMedia).toBe(false);
    expect(enrichedText.mediaAccessUrl).toBeNull();
    expect(enrichedText.mediaUrl).toBeNull();

    const enrichedDoc = inboxService.enrichMessageForClient({
      id: 11,
      type: 'document',
      fileName: 'Proposal-POS-1001.pdf',
      mediaUrl: 'https://cdn.example.com/Proposal-POS-1001.pdf',
    });
    expect(enrichedDoc.type).toBe('document');
    expect(enrichedDoc.hasMedia).toBe(true);
    expect(enrichedDoc.mediaAccessUrl).toBe('/whatsapp/inbox/messages/11/media');
  });
});
