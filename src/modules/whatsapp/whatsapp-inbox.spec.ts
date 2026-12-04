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

    const sent = await service.sendMessage(1, conv!.conversation.id, { id: 9, email: 'agent@qb.com' }, {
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
      service.sendMessage(1, 1, { id: 9 }, { type: 'text', text: 'Hello' }),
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
      service.sendMessage(1, 1, { id: 9 }, { type: 'template', templateId: 10 }),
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
    const sentTpl = await service.sendMessage(1, 1, { id: 9 }, { type: 'template', templateId: 11 });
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
      service.sendMessage(1, 5, { id: 9 }, { type: 'template', templateId: 11 }),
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
});

describe('WhatsappInboxController', () => {
  it('routes conversation list requests to the tenant scoped inbox service', async () => {
    const service = { listConversations: jest.fn().mockResolvedValue({ data: [], meta: { total: 0 } }) };
    const controller = new WhatsappInboxController(service as any, {} as any, {} as any);
    const query = { filter: 'ALL', page: '1', limit: '25' };
    await expect(controller.listConversations('12', { id: 5 }, query)).resolves.toEqual({ data: [], meta: { total: 0 } });
    expect(service.listConversations).toHaveBeenCalledWith(12, { id: 5 }, query);
  });
});
