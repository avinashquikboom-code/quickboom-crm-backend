import { WhatsappService } from './whatsapp.service';

describe('customer event WhatsApp delivery', () => {
  const template = { templateName: 'any_approved', language: 'en_US', headerType: 'NONE', body: 'Hi {{1}}, {{2}}', customerId: 1 };
  const input = { eventKey: 'CUSTOMER_SCHEDULE_CREATED', customerId: 5, idempotencyKey: 'k1', params: ['A', 'B'] };
  let prisma: any;
  let service: WhatsappService;
  let send: jest.SpyInstance;

  beforeEach(() => {
    prisma = {
      customerWhatsAppDelivery: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 1 }),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      metaTemplate: { findFirst: jest.fn().mockResolvedValue(template) },
      whatsAppConversation: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    service = new WhatsappService(prisma, {} as any);
    jest.spyOn(service, 'resolveCustomerPhone').mockResolvedValue({ phone: '919876543210', customerName: 'A' });
    send = jest.spyOn(service, 'sendTemplate').mockResolvedValue({ success: true, messageId: 'wamid.1' } as any);
  });

  const lastStatus = () => prisma.customerWhatsAppDelivery.update.mock.calls.at(-1)[0].data;

  it('sends the assigned template and records the message id', async () => {
    expect((await service.sendCustomerEvent(input)).success).toBe(true);
    expect(send.mock.calls[0][1]).toBe('any_approved');
    expect(lastStatus()).toMatchObject({ status: 'SENT', providerMessageId: 'wamid.1' });
  });

  it('does not send the same event twice', async () => {
    prisma.customerWhatsAppDelivery.create.mockRejectedValue({ code: 'P2002' });
    await service.sendCustomerEvent(input);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['TEMPLATE_NOT_ASSIGNED', () => prisma.metaTemplate.findFirst.mockResolvedValue(null)],
    ['TEMPLATE_PARAMETER_MISMATCH', () => prisma.metaTemplate.findFirst.mockResolvedValue({ ...template, body: '{{1}}' })],
    ['OPTED_OUT', () => prisma.whatsAppConversation.findFirst.mockResolvedValue({ id: 1 })],
    ['INVALID_PHONE', () => jest.spyOn(service, 'resolveCustomerPhone').mockResolvedValue({ phone: null, customerName: 'A' })],
  ])('records %s without sending', async (code, arrange) => {
    arrange();
    expect((await service.sendCustomerEvent(input)).success).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(lastStatus()).toMatchObject({ status: 'FAILED', errorCode: code });
  });

  it.each([
    [429, true],
    [400, false],
  ])('marks a %s response retryable=%s', async (providerStatus, retryable) => {
    send.mockResolvedValue({ success: false, providerStatus, metaErrorCode: 100 } as any);
    await service.sendCustomerEvent(input);
    expect(lastStatus()).toMatchObject({ status: 'FAILED', retryable });
  });
});
