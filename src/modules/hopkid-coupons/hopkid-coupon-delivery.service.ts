import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { isSendableMetaTemplate } from '../whatsapp/whatsapp.util';

export type HopKidChannel = 'WHATSAPP' | 'EMAIL';

/** A send still PENDING after this long is treated as interrupted and may be retried. */
const STALE_PENDING_MS = 5 * 60_000;

/**
 * Sends the coupon PDF on each channel independently and records the outcome.
 * Never creates coupons and never changes redemption state.
 */
@Injectable()
export class HopKidCouponDeliveryService {
  private readonly logger = new Logger(HopKidCouponDeliveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly whatsappService: WhatsappService,
  ) {}

  async deliver(coupon: any, pdf: { filename: string; buffer: Buffer }, channels: HopKidChannel[], user?: any) {
    const results = await Promise.allSettled(channels.map((c) => this.deliverChannel(coupon, pdf, c, user)));
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        this.logger.error(`[HOPKID_DELIVERY] coupon=${coupon.id} channel=${channels[i]} ${r.reason?.message}`);
      }
    });
  }

  private async deliverChannel(coupon: any, pdf: { filename: string; buffer: Buffer }, channel: HopKidChannel, user?: any) {
    const recipient = String((channel === 'EMAIL' ? coupon.guardianEmail : coupon.guardianMobile) || '').trim();
    if (!recipient) return;

    const key = { couponId_channel: { couponId: coupon.id, channel } };
    await this.prisma.hopKidCouponDelivery.upsert({
      where: key,
      create: { couponId: coupon.id, channel, recipient },
      update: {},
    });
    // Claim the row so an already-sent or in-flight delivery is never sent twice.
    const claimed = await this.prisma.hopKidCouponDelivery.updateMany({
      where: {
        couponId: coupon.id,
        channel,
        OR: [
          { status: 'FAILED' },
          { attempts: 0 },
          { recipient: { not: recipient } },
          { status: 'PENDING', updatedAt: { lt: new Date(Date.now() - STALE_PENDING_MS) } },
        ],
      },
      data: { status: 'PENDING', recipient, error: null, providerMessageId: null, attempts: { increment: 1 } },
    });
    if (!claimed.count) return;

    let outcome: { status: string; providerMessageId?: string; error?: string };
    try {
      const providerMessageId =
        channel === 'EMAIL'
          ? await this.sendByEmail(coupon, pdf, recipient, user)
          : await this.sendByWhatsApp(coupon, pdf, recipient, user);
      // SENT means the provider accepted it; DELIVERED/READ only come from the Meta webhook.
      outcome = { status: 'SENT', providerMessageId };
    } catch (err: any) {
      outcome = { status: 'FAILED', error: String(err?.message || 'Delivery failed').slice(0, 500) };
    }
    await this.prisma.hopKidCouponDelivery.update({ where: key, data: outcome });

    if (outcome.status === 'SENT') {
      await this.prisma.hopKidGiftCoupon.updateMany({
        where: { id: coupon.id, status: 'ASSIGNED' },
        data: { status: 'SENT', sentAt: new Date() },
      });
    }
  }

  private details(coupon: any) {
    return {
      name: coupon.recipientName || 'HopKid Participant',
      value: `₹${Math.round(coupon.couponValue).toLocaleString('en-IN')}`,
      expiry: new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }).format(
        new Date(coupon.expiryDate),
      ),
    };
  }

  private async sendByEmail(coupon: any, pdf: { filename: string; buffer: Buffer }, to: string, user?: any) {
    const { name, value, expiry } = this.details(coupon);
    const safeName = name.replace(/[<>&]/g, '');
    const result: any = await this.emailService.sendEmail(
      {
        to,
        subject: `Your HopKid ${value} Gift Coupon`,
        body:
          `<p>Hello ${safeName},</p><p>Your HopKid gift coupon worth <strong>${value}</strong> is attached.</p>` +
          `<p>To redeem it, enter the code <strong>${coupon.code}</strong> or scan the QR code at HopKid checkout ` +
          `before ${expiry}.</p><p>HopKid</p>`,
        attachments: [{ filename: pdf.filename, content: pdf.buffer, contentType: 'application/pdf' }],
        recordType: 'HOPKID_COUPON',
        recordId: coupon.id,
      },
      user,
    );
    if (!result?.messageId) throw new Error('Email provider did not return a message ID');
    return String(result.messageId);
  }

  private async sendByWhatsApp(coupon: any, pdf: { filename: string; buffer: Buffer }, to: string, user?: any) {
    const templateName = process.env.HOPKID_COUPON_WA_TEMPLATE || 'hopkid_gift_coupon';
    const template = await this.prisma.metaTemplate.findFirst({
      where: { templateName, status: 'APPROVED', deletedAt: null },
      orderBy: { updatedAt: 'desc' },
    });
    if (!template || !isSendableMetaTemplate(template)) {
      throw new Error(`No approved Meta template "${templateName}" with a document header. Create it in Meta and sync templates.`);
    }
    const media = await this.whatsappService.uploadMediaBuffer(pdf.buffer, pdf.filename);
    if (!media.mediaId) throw new Error(media.error || 'WhatsApp PDF upload failed');

    const { name, value, expiry } = this.details(coupon);
    const text = (t: string) => ({ type: 'text', text: t });
    const result: any = await this.whatsappService.sendTemplate(
      to,
      templateName,
      [],
      template.language,
      undefined,
      undefined,
      coupon.customerId || undefined,
      user?.id,
      {
        components: [
          { type: 'header', parameters: [{ type: 'document', document: { id: media.mediaId, filename: pdf.filename } }] },
          { type: 'body', parameters: [text(name), text(value), text(coupon.code), text(expiry)] },
        ],
      },
    );
    const messageId = result?.messageId || result?.providerMessageId;
    if (!result?.success || !messageId) {
      throw new Error(result?.providerMessage || result?.message || 'WhatsApp did not accept the message');
    }
    return String(messageId);
  }
}
