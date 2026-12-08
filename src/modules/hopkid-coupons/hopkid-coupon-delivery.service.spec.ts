import { HopKidCouponDeliveryService } from './hopkid-coupon-delivery.service';

describe('HopKid coupon PDF delivery', () => {
  const coupon = {
    id: 1, code: 'HOPKID-AAAA-BBBB', couponValue: 1000, recipientName: 'Test', guardianMobile: '9000000000',
    guardianEmail: 'test@invalid.test', expiryDate: new Date('2027-01-01'), issueDate: new Date('2026-12-08'), customerId: null,
  };
  const pdf = { filename: 'c.pdf', buffer: Buffer.from('%PDF') };
  const build = (claim = 1) => {
    const prisma: any = {
      hopKidCouponDelivery: { upsert: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: claim }), update: jest.fn() },
      hopKidGiftCoupon: { updateMany: jest.fn() },
      metaTemplate: { findFirst: jest.fn().mockResolvedValue({ status: 'APPROVED', metaTemplateId: '1', language: 'en' }) },
    };
    const email: any = { sendEmail: jest.fn().mockResolvedValue({ messageId: 'm1' }) };
    const wa: any = {
      uploadMediaBuffer: jest.fn().mockResolvedValue({ success: true, mediaId: 'media' }),
      sendTemplate: jest.fn().mockResolvedValue({ success: true, messageId: 'wamid' }),
    };
    return { prisma, email, wa, service: new HopKidCouponDeliveryService(prisma, email, wa) };
  };
  const statuses = (prisma: any) => prisma.hopKidCouponDelivery.update.mock.calls.map((c: any) => c[0].data.status).sort();

  it('attaches the PDF on both channels', async () => {
    const t = build();
    await t.service.deliver(coupon, pdf, ['WHATSAPP', 'EMAIL']);
    expect(t.email.sendEmail.mock.calls[0][0].attachments[0].content).toBe(pdf.buffer);
    expect(t.wa.sendTemplate.mock.calls[0][8].components[0].parameters[0].document.id).toBe('media');
    expect(statuses(t.prisma)).toEqual(['SENT', 'SENT']);
  });

  it('one channel failing does not stop the other, and both can fail', async () => {
    const t = build();
    t.wa.uploadMediaBuffer.mockResolvedValue({ success: false, error: 'rejected' });
    await t.service.deliver(coupon, pdf, ['WHATSAPP', 'EMAIL']);
    expect(statuses(t.prisma)).toEqual(['FAILED', 'SENT']);
    const both = build();
    both.email.sendEmail.mockRejectedValue(new Error('smtp'));
    both.prisma.metaTemplate.findFirst.mockResolvedValue(null);
    await both.service.deliver(coupon, pdf, ['WHATSAPP', 'EMAIL']);
    expect(statuses(both.prisma)).toEqual(['FAILED', 'FAILED']);
    expect(both.prisma.hopKidGiftCoupon.updateMany).not.toHaveBeenCalled();
  });

  it('does not resend an already sent delivery', async () => {
    const t = build(0);
    await t.service.deliver(coupon, pdf, ['EMAIL']);
    expect(t.email.sendEmail).not.toHaveBeenCalled();
  });
});
