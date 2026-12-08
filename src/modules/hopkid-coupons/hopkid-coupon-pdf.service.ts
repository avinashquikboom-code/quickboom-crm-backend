import { Injectable } from '@nestjs/common';
import PDFDocument = require('pdfkit');
import * as QRCode from 'qrcode';
import * as fs from 'fs';
import * as path from 'path';

export interface HopKidPdfCouponData {
  publicId: string;
  code: string;
  name: string;
  couponValue: number;
  recipientName: string;
  guardianMobile: string;
  issueDate: Date;
  expiryDate: Date;
  activityType: string;
  activityName?: string | null;
  redemptionUrl: string;
  status?: string;
}

@Injectable()
export class HopKidCouponPdfService {
  private formatDate(value: Date): string {
    return new Intl.DateTimeFormat('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(new Date(value));
  }

  private maskMobile(mobile: string): string {
    const clean = (mobile || '').trim();
    if (!clean) return 'Registered Guardian';
    return clean;
  }

  async generateCouponPdf(coupon: HopKidPdfCouponData): Promise<Buffer> {
    const qrDataUrl = await QRCode.toDataURL(coupon.redemptionUrl, {
      width: 240,
      margin: 1,
      color: {
        dark: '#133C33',
        light: '#FFFFFF',
      },
    });
    const qrBuffer = Buffer.from(qrDataUrl.split(',')[1], 'base64');

    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({
        size: 'A4',
        margin: 36,
        info: {
          Title: `HopKid Gift Coupon - ${coupon.code}`,
          Author: 'HopKid & Quickboom CRM',
        },
      });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // The built-in PDF fonts have no rupee glyph, so embed Roboto.
      const dir = [
        path.resolve(__dirname, '../../assets/fonts'),
        path.resolve(process.cwd(), 'src/assets/fonts'),
        path.resolve(process.cwd(), 'dist/src/assets/fonts'),
      ].find((d) => fs.existsSync(path.join(d, 'Roboto-Bold.ttf')));
      doc.registerFont('HK', dir ? path.join(dir, 'Roboto-Regular.ttf') : 'Helvetica');
      doc.registerFont('HK-Bold', dir ? path.join(dir, 'Roboto-Bold.ttf') : 'Helvetica-Bold');

      const pageWidth = doc.page.width - 72; // 523pt
      const brandTeal = '#3BA38B';
      const brandDark = '#133C33';
      const peachBg = '#FFF5F0';
      const mintBg = '#EDF9F5';
      const lavenderBg = '#F4F2FF';
      const mutedText = '#526560';

      // Outer card frame
      doc
        .roundedRect(36, 36, pageWidth, 760, 16)
        .fillAndStroke('#FFFFFF', '#D7EBE5');

      // Top HopKid Brand Banner
      doc.roundedRect(36, 36, pageWidth, 128, 16).fill(brandTeal);
      doc.rect(36, 120, pageWidth, 44).fill(brandTeal);

      doc
        .fillColor('#FFFFFF')
        .font('HK-Bold')
        .fontSize(24)
        .text('HopKid', 60, 56);
      doc
        .font('HK')
        .fontSize(10.5)
        .fillColor('#E4F7F2')
        .text('KIDS WEAR • AUDITIONS • TALENT & REWARDS', 60, 86);

      // GIFT COUPON badge + Worth ₹1,000 pill
      doc
        .roundedRect(pageWidth - 150, 54, 160, 34, 17)
        .fill('#FFFFFF');
      doc
        .fillColor(brandDark)
        .font('HK-Bold')
        .fontSize(12)
        .text('GIFT COUPON', pageWidth - 150, 65, {
          width: 160,
          align: 'center',
        });

      doc
        .roundedRect(pageWidth - 150, 96, 160, 42, 10)
        .fill('#FF8A65');
      doc
        .fillColor('#FFFFFF')
        .font('HK-Bold')
        .fontSize(17)
        .text(`Worth ₹${Math.round(coupon.couponValue).toLocaleString('en-IN')}`, pageWidth - 150, 108, {
          width: 160,
          align: 'center',
        });

      // Recipient & Credential Card
      const infoTop = 184;
      doc
        .roundedRect(56, infoTop, pageWidth - 40, 165, 12)
        .fillAndStroke(mintBg, '#CDEBE2');

      // Left column: Recipient details
      doc
        .fillColor(mutedText)
        .font('HK-Bold')
        .fontSize(9)
        .text('RECIPIENT NAME', 74, infoTop + 18);
      doc
        .fillColor(brandDark)
        .font('HK-Bold')
        .fontSize(15)
        .text(coupon.recipientName || 'Valued HopKid Participant', 74, infoTop + 32, {
          width: 280,
        });

      doc
        .fillColor(mutedText)
        .font('HK-Bold')
        .fontSize(9)
        .text('GUARDIAN MOBILE NUMBER', 74, infoTop + 62);
      doc
        .fillColor(brandDark)
        .font('HK-Bold')
        .fontSize(12.5)
        .text(this.maskMobile(coupon.guardianMobile), 74, infoTop + 76);

      doc
        .fillColor(mutedText)
        .font('HK-Bold')
        .fontSize(9)
        .text('UNIQUE COUPON CODE', 74, infoTop + 106);
      doc
        .roundedRect(74, infoTop + 120, 220, 28, 6)
        .fillAndStroke('#FFFFFF', brandTeal);
      doc
        .fillColor(brandDark)
        .font('HK-Bold')
        .fontSize(14)
        .text(coupon.code, 74, infoTop + 127, {
          width: 220,
          align: 'center',
        });

      // Right column: QR Code + Dates
      doc.image(qrBuffer, pageWidth - 122, infoTop + 14, {
        width: 104,
        height: 104,
      });
      doc
        .fillColor(mutedText)
        .font('HK')
        .fontSize(8.5)
        .text('Scan to Verify / Redeem', pageWidth - 132, infoTop + 122, {
          width: 124,
          align: 'center',
        });

      // Issue & Expiry strip
      const dateTop = 362;
      doc
        .roundedRect(56, dateTop, pageWidth - 40, 44, 10)
        .fillAndStroke('#F8FAFC', '#E2E8F0');
      doc
        .fillColor(mutedText)
        .font('HK-Bold')
        .fontSize(8.5)
        .text('ISSUE DATE', 74, dateTop + 10)
        .text('EXPIRY DATE', 230, dateTop + 10)
        .text('ACTIVITY', 380, dateTop + 10);

      doc
        .fillColor(brandDark)
        .font('HK-Bold')
        .fontSize(11)
        .text(this.formatDate(coupon.issueDate), 74, dateTop + 23)
        .text(this.formatDate(coupon.expiryDate), 230, dateTop + 23)
        .text(
          (coupon.activityName || coupon.activityType.replace(/_/g, ' ')).slice(0, 26),
          380,
          dateTop + 23,
        );

      if (coupon.status) {
        doc
          .fillColor(brandDark)
          .font('HK-Bold')
          .fontSize(9)
          .text(`STATUS AT ISSUE OF THIS COPY: ${coupon.status.replace(/_/g, ' ')}`, 56, 410, {
            width: pageWidth - 40,
            align: 'right',
          });
      }

      // Promotional Journey Sections (5 steps from HopKid design)
      const promoTop = 424;
      doc
        .fillColor(brandDark)
        .font('HK-Bold')
        .fontSize(12)
        .text('HOW YOUR HOPKID REWARD WORKS', 56, promoTop);

      const steps = [
        {
          title: '1. Audition',
          desc: 'Kids participated in the HopKid audition.',
          bg: peachBg,
        },
        {
          title: '2. Clothing Shoot',
          desc: 'Selected kids were taken for a HopKid clothing shoot.',
          bg: mintBg,
        },
        {
          title: '3. Reward',
          desc: 'They received this ₹1,000 gift coupon after the shoot.',
          bg: lavenderBg,
        },
        {
          title: '4. Shop for Kids Wear',
          desc: 'Use the ₹1,000 gift coupon to shop for kids wear at HopKid.',
          bg: mintBg,
        },
        {
          title: '5. Or Get ₹1,000 Cash',
          desc: 'If you do not wish to buy clothes, you may request ₹1,000 cash instead.',
          bg: peachBg,
        },
      ];

      let y = promoTop + 20;
      steps.forEach((step) => {
        doc.roundedRect(56, y, pageWidth - 40, 36, 8).fill(step.bg);
        doc
          .fillColor(brandDark)
          .font('HK-Bold')
          .fontSize(10)
          .text(step.title, 70, y + 7);
        doc
          .fillColor(mutedText)
          .font('HK')
          .fontSize(9.5)
          .text(step.desc, 70, y + 20);
        y += 42;
      });

      // Terms and Conditions
      const termsTop = y + 10;
      doc
        .fillColor(brandDark)
        .font('HK-Bold')
        .fontSize(10.5)
        .text('TERMS & CONDITIONS', 56, termsTop);

      const terms = [
        '• Valid for a one-time benefit of ₹1,000 (either HopKid Kids Wear shopping OR ₹1,000 cash reward — never both).',
        '• Non-transferable and valid only until the printed Expiry Date. Expired, redeemed, or cancelled coupons cannot be reused.',
        '• Shopping redemption is verified at HopKid checkout (hopkid.in / HopKid App). Cash reward requires Quickboom Admin verification & approval.',
        '• For minor participants, guardian verification is required for redemption or cash payout.',
      ];

      let ty = termsTop + 16;
      terms.forEach((line) => {
        doc
          .fillColor(mutedText)
          .font('HK')
          .fontSize(8.5)
          .text(line, 56, ty, { width: pageWidth - 40 });
        ty += doc.heightOfString(line, { width: pageWidth - 40 }) + 6;
      });

      // Footer
      doc
        .fillColor(brandTeal)
        .font('HK-Bold')
        .fontSize(9)
        .text(
          `HopKid Rewards • Ref: ${coupon.publicId} • support@hopkid.in`,
          56,
          766,
          { width: pageWidth - 40, align: 'center' },
        );

      doc.end();
    });
  }
}
