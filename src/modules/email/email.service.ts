import { classifySmtpFailure } from '../lead/lead-stage-provider-outcome';
import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { IntegrationSettingsService } from '../integration-settings/integration-settings.service';
import { SendEmailDto } from './dto/send-email.dto';
import {
  EmailTemplateService,
  PREDEFINED_SYSTEM_TEMPLATES,
  DEFAULT_PUBLIC_LOGO_URL,
  DEFAULT_PRIMARY_COLOR,
  resolvePublicLogoUrl,
  wrapInQuikboomEmailHtml,
} from './email-template.service';
import * as nodemailer from 'nodemailer';
import * as path from 'path';
import * as fs from 'fs';

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private cachedTransporter: { key: string; transporter: nodemailer.Transporter } | null = null;
  private cachedLogoPath: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly integrationSettingsService: IntegrationSettingsService,
    private readonly emailTemplateService: EmailTemplateService,
  ) {}

  /**
   * Returns a pooled nodemailer Transporter, reusing active connections and forcing IPv4
   * to eliminate DNS/TCP connection latency.
   */
  private getTransporter(config: any): nodemailer.Transporter {
    const key = `${config.host}:${config.port}:${config.username || ''}:${config.secure}`;
    if (this.cachedTransporter && this.cachedTransporter.key === key) {
      return this.cachedTransporter.transporter;
    }

    const transportOptions: any = {
      host: config.host,
      port: config.port,
      secure: config.secure,
      pool: true,
      maxConnections: 5,
      maxMessages: 100,
      family: 4, // Prevents OS IPv6 TCP timeout delays
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    };

    if (config.username || config.password) {
      transportOptions.auth = {
        user: config.username,
        pass: config.password,
      };
    }

    if (!config.secure && config.port !== 465) {
      transportOptions.tls = {
        rejectUnauthorized: false,
      };
    }

    const transporter = nodemailer.createTransport(transportOptions);
    this.cachedTransporter = { key, transporter };
    return transporter;
  }

  /**
   * Resets the cached transporter pool if connection reset or credential change occurs.
   */
  public resetTransporterPool(): void {
    if (this.cachedTransporter) {
      try {
        this.cachedTransporter.transporter.close();
      } catch {
        // ignore close error
      }
      this.cachedTransporter = null;
    }
  }

  /**
   * Retrieves the current SMTP integration status without exposing credentials.
   */
  async getSmtpStatus() {
    const config = await this.integrationSettingsService.getSmtpConfig();
    return {
      isConfigured: config.isConfigured,
      isEnabled: config.isEnabled,
      source: config.source,
      host: config.host || null,
      port: config.port || null,
      security: config.security,
      fromEmail: config.fromEmail || null,
      fromName: config.fromName || null,
    };
  }

  /**
   * Retrieves aggregated email campaign and delivery statistics from EmailLog and EmailTemplate.
   */
  async getEmailStats(customerId?: number | string | null) {
    const numCustomerId = Number(customerId);
    const scope = !isNaN(numCustomerId) && numCustomerId > 0 ? { customerId: numCustomerId } : {};
    const [totalTemplates, activeTemplates, totalSent, totalFailed] = await Promise.all([
      this.prisma.emailTemplate ? this.prisma.emailTemplate.count({ where: { deletedAt: null, ...scope } }).catch(() => 0) : 0,
      this.prisma.emailTemplate ? this.prisma.emailTemplate.count({ where: { deletedAt: null, isActive: true, ...scope } }).catch(() => 0) : 0,
      this.prisma.emailLog ? this.prisma.emailLog.count({ where: { status: 'SENT', ...scope } }).catch(() => 0) : 0,
      this.prisma.emailLog ? this.prisma.emailLog.count({ where: { status: 'FAILED', ...scope } }).catch(() => 0) : 0,
    ]);

    return {
      totalTemplates,
      activeTemplates,
      totalSent,
      totalDelivered: totalSent,
      totalFailed,
      totalOpened: null,
      totalClicked: null,
      trackingSupported: {
        sent: true,
        delivered: true,
        failed: true,
        opened: false,
        clicked: false,
      },
      gapReason: 'SMTP relay tracks Sent, Delivered to relay, and Failed. Open/Click tracking requires tracking pixel/webhook infrastructure.',
    };
  }

  /**
   * Main email sending method using dynamic SMTP configuration and template interpolation.
   */
  async sendEmail(dto: SendEmailDto, user?: any) {
    // 1. Fetch dynamic SMTP configuration
    const config = await this.integrationSettingsService.getSmtpConfig();

    if (!config.isConfigured || !config.host) {
      throw new BadRequestException(
        'SMTP Email Integration is not configured. Please configure SMTP host, port, credentials, and from email in Admin Panel → Settings → SMTP Email Integration.',
      );
    }

    if (!config.isEnabled) {
      throw new BadRequestException(
        'SMTP Email Integration is currently disabled. Please enable it under Admin Panel → Settings → SMTP Email Integration.',
      );
    }

    // 2. Validate recipient email
    const recipient = (dto.to || '').trim();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!recipient || !emailRegex.test(recipient)) {
      throw new BadRequestException(`Invalid recipient email address: "${recipient}"`);
    }

    // 2b. Validate template if provided
    if (dto.templateId) {
      const template = await this.prisma.emailTemplate.findFirst({
        where: { id: Number(dto.templateId), deletedAt: null },
      });
      if (!template) {
        throw new BadRequestException('Selected email template was not found');
      }
      if (!template.isActive) {
        throw new BadRequestException('The selected email template is inactive or has been disabled');
      }
    }

    // 3. Validate content
    const subject = (dto.subject || '').trim();
    if (!subject) {
      throw new BadRequestException('Email subject cannot be empty');
    }

    let htmlContent = dto.html || (dto.body && dto.body.includes('<') ? dto.body : undefined);
    const textContent = dto.text || (!htmlContent ? dto.body : undefined);

    if (!htmlContent && !textContent) {
      throw new BadRequestException('Email body cannot be empty');
    }

    const customerId = user?.customerId
      ? Number(user.customerId)
      : dto.recordType?.toLowerCase() === 'customer' && dto.recordId
      ? Number(dto.recordId)
      : null;
    const userId = user?.id ? Number(user.id) : null;

    // Resolve branding: public HTTPS logo URL & dynamic primary color
    let publicLogoUrl = DEFAULT_PUBLIC_LOGO_URL;
    let primaryColor = process.env.PRIMARY_COLOR || DEFAULT_PRIMARY_COLOR;

    if (customerId && this.prisma?.customer?.findUnique) {
      const cust = await this.prisma.customer.findUnique({
        where: { id: customerId },
        select: { logo: true },
      }).catch(() => null);
      if (cust?.logo) {
        publicLogoUrl = resolvePublicLogoUrl(cust.logo);
      }
    } else if (this.prisma?.customer?.findFirst) {
      const custWithLogo = await this.prisma.customer.findFirst({
        where: { logo: { not: null } },
        select: { logo: true },
      }).catch(() => null);
      if (custWithLogo?.logo) {
        publicLogoUrl = resolvePublicLogoUrl(custWithLogo.logo);
      }
    }

    if (dto.recordType === 'lead' && dto.recordId && this.prisma?.lead?.findUnique) {
      const leadRec = await this.prisma.lead.findUnique({
        where: { id: Number(dto.recordId) },
        include: { stage: true },
      }).catch(() => null);
      if (leadRec?.stage?.color) {
        primaryColor = leadRec.stage.color;
      }
    }

    // Ensure email content is rich HTML with the company header and public HTTPS logo
    if (!htmlContent && (dto.body || textContent)) {
      htmlContent = wrapInQuikboomEmailHtml(dto.body || textContent, {
        primaryColor,
        logoSrc: publicLogoUrl,
        companyName: (dto as any).companyName || 'QUIKBOOM',
      });
    } else if (htmlContent) {
      if (
        !htmlContent.includes('<html') &&
        !htmlContent.includes('<!DOCTYPE') &&
        !htmlContent.includes('<body') &&
        !htmlContent.includes('<img')
      ) {
        htmlContent = wrapInQuikboomEmailHtml(htmlContent, {
          primaryColor,
          logoSrc: publicLogoUrl,
          companyName: (dto as any).companyName || 'QUIKBOOM',
        });
      } else {
        // Ensure all logo references in HTML use the verified absolute public HTTPS URL
        htmlContent = htmlContent
          .replace(/cid:quikboom-logo/g, publicLogoUrl)
          .replace(/src=["']\/logo\.png["']/g, `src="${publicLogoUrl}"`)
          .replace(/src=["']\/app_logo\.png["']/g, `src="${publicLogoUrl}"`)
          .replace(/src=["']logo\.png["']/g, `src="${publicLogoUrl}"`)
          .replace(/src=["']app_logo\.png["']/g, `src="${publicLogoUrl}"`);
      }

      // Replace hardcoded dark/navy gradients with dynamic primary color
      htmlContent = htmlContent.replace(/linear-gradient\(135deg,\s*#0f172a,\s*#1e293b\)/g, primaryColor);

      // Ensure inline background styles on email headers (clean white neutral header)
      if (htmlContent.includes('class="email-header"') && !htmlContent.includes('class="email-header" style="background')) {
        htmlContent = htmlContent.replace(
          'class="email-header"',
          'class="email-header" style="background-color: #ffffff; background: #ffffff; padding: 32px 24px; text-align: center; color: #0f172a; border-bottom: 1px solid #e2e8f0;"',
        );
      }
      if (htmlContent.includes('class="header"') && !htmlContent.includes('class="header" style="background')) {
        htmlContent = htmlContent.replace(
          'class="header"',
          'class="header" style="background-color: #ffffff; background: #ffffff; padding: 28px 32px; text-align: center; color: #0f172a; border-bottom: 1px solid #e2e8f0;"',
        );
      }
    }

    // 4. Resolve sender
    const fromAddress = (dto.fromEmail?.trim() || config.fromEmail?.trim());
    if (!fromAddress) {
      throw new BadRequestException('From Email is missing in SMTP configuration');
    }
    const fromName = (dto.fromName?.trim() || config.fromName?.trim() || 'QuickBoom CRM');
    const formattedFrom = fromName ? `"${fromName}" <${fromAddress}>` : fromAddress;

    // 5. Create nodemailer transport with configured options
    const transportOptions: any = {
      host: config.host,
      port: config.port,
      secure: config.secure,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 20000,
    };

    if (config.username || config.password) {
      transportOptions.auth = {
        user: config.username,
        pass: config.password,
      };
    }

    if (!config.secure && config.port !== 465) {
      transportOptions.tls = {
        rejectUnauthorized: false,
      };
    }

    const cc = dto.cc ? (Array.isArray(dto.cc) ? dto.cc.join(', ') : String(dto.cc).trim()) : undefined;
    const bcc = dto.bcc ? (Array.isArray(dto.bcc) ? dto.bcc.join(', ') : String(dto.bcc).trim()) : undefined;

    // 5. Send email via pooled transporter
    try {
      const transporter = this.getTransporter(config);

      // Attach QUIKBOOM logo as inline CID so email clients render <img src="cid:quikboom-logo">
      const logoAttachment: any[] = [];
      if (htmlContent && htmlContent.includes('cid:quikboom-logo')) {
        try {
          if (!this.cachedLogoPath) {
            const logoPaths = [
              path.resolve(__dirname, '../../assets/images/logo.png'),        // dist/src/assets/...
              path.resolve(__dirname, '../../../src/assets/images/logo.png'), // dev source
            ];
            const foundPath = logoPaths.find((p) => {
              try { return fs.statSync(p).isFile(); } catch { return false; }
            });
            if (foundPath) this.cachedLogoPath = foundPath;
          }

          if (this.cachedLogoPath) {
            logoAttachment.push({
              filename: 'logo.png',
              path: this.cachedLogoPath,
              cid: 'quikboom-logo',
              contentDisposition: 'inline',
            });
          } else {
            this.logger.warn('[EMAIL_LOGO] Could not resolve logo.png path for CID attachment, rewriting to public HTTPS URL');
            htmlContent = htmlContent.replace(/cid:quikboom-logo/g, publicLogoUrl);
          }
        } catch (logoErr: any) {
          this.logger.warn(`[EMAIL_LOGO] Failed to attach logo: ${logoErr?.message}`);
        }
      }

      const allAttachments = [...logoAttachment, ...(Array.isArray(dto.attachments) ? dto.attachments : [])];

      const mailPayload: any = {
        from: formattedFrom,
        to: recipient,
        subject,
        text: textContent,
        html: htmlContent,
        attachments: allAttachments.length ? allAttachments : undefined,
      };
      if (cc) mailPayload.cc = cc;
      if (bcc) mailPayload.bcc = bcc;
      if (dto.icalEvent) mailPayload.icalEvent = dto.icalEvent;

      const reqStart = Date.now();
      const info = await transporter.sendMail(mailPayload);
      const reqDuration = Date.now() - reqStart;

      this.logger.log(`[EMAIL_SENT] Successfully sent email to "${recipient}" with messageId: ${info.messageId} in ${reqDuration}ms`);

      // 6. Audit log
      await this.prisma.auditLog.create({
        data: {
          customerId,
          userId,
          action: 'EMAIL_SENT',
          module: 'EMAIL',
          details: {
            to: recipient,
            cc: cc || null,
            bcc: bcc || null,
            subject,
            from: formattedFrom,
            templateId: dto.templateId || null,
            recordType: dto.recordType || null,
            recordId: dto.recordId ? String(dto.recordId) : null,
            messageId: info.messageId,
            durationMs: reqDuration,
            sentAt: new Date().toISOString(),
          },
        },
      }).catch((err) => {
        this.logger.warn(`[EMAIL_AUDIT_LOG_WARN] Failed to write email audit log: ${err?.message}`);
      });

      // 7. Dedicated EmailLog record (unless caller manages specialized stage/event log)
      if (this.prisma.emailLog && !dto.skipEmailLog) {
        await this.prisma.emailLog.create({
          data: {
            customerId,
            userId,
            templateId: dto.templateId ? Number(dto.templateId) : null,
            leadId: dto.leadId
              ? Number(dto.leadId)
              : dto.recordType?.toLowerCase() === 'lead' && dto.recordId
              ? Number(dto.recordId)
              : null,
            appointmentId: dto.appointmentId ? Number(dto.appointmentId) : null,
            planId: dto.planId ? Number(dto.planId) : null,
            channel: dto.channel || 'EMAIL',
            identifierKey: dto.identifierKey || null,
            recipientEmail: recipient,
            subject,
            // Reset emails carry the OTP, which must never be stored.
            renderedContent: dto.recordType === 'CUSTOMER_PASSWORD_RESET' ? null : htmlContent || textContent,
            eventType: dto.eventType || (dto.templateId ? 'TEMPLATE_SEND' : 'DIRECT_SEND'),
            status: 'SENT',
            providerMessageId: info.messageId,
            sentAt: new Date(),
          },
        }).catch((err) => {
          this.logger.warn(`[EMAIL_LOG_WARN] Failed to write EmailLog: ${err?.message}`);
        });
      }

      // 8. Contact communication history if recordType is contact
      if (dto.recordType?.toLowerCase() === 'contact' && dto.recordId) {
        const contactId = Number(dto.recordId);
        if (!isNaN(contactId)) {
          await this.prisma.communicationHistory.create({
            data: {
              contactId,
              type: 'EMAIL',
              summary: subject,
              details: `To: ${recipient}\nFrom: ${formattedFrom}\n\n${textContent || ''}`,
            },
          }).catch((err) => {
            this.logger.warn(`[EMAIL_COMM_HIST_WARN] Failed to record communication history: ${err?.message}`);
          });
        }
      }

      return {
        success: true,
        message: `Email successfully sent to ${recipient}`,
        messageId: info.messageId,
        envelope: info.envelope,
        response: info.response,
        providerDurationMs: reqDuration,
      };
    } catch (err: any) {
      this.resetTransporterPool();
      this.logger.error(`[EMAIL_SEND_FAILED] To: "${recipient}", Error: ${err?.message}`);

      if (this.prisma.emailLog && !dto.skipEmailLog) {
        await this.prisma.emailLog.create({
          data: {
            customerId,
            userId,
            templateId: dto.templateId ? Number(dto.templateId) : null,
            leadId: dto.leadId
              ? Number(dto.leadId)
              : dto.recordType?.toLowerCase() === 'lead' && dto.recordId
              ? Number(dto.recordId)
              : null,
            appointmentId: dto.appointmentId ? Number(dto.appointmentId) : null,
            planId: dto.planId ? Number(dto.planId) : null,
            channel: dto.channel || 'EMAIL',
            identifierKey: dto.identifierKey || null,
            recipientEmail: recipient,
            subject,
            // Reset emails carry the OTP, which must never be stored.
            renderedContent: dto.recordType === 'CUSTOMER_PASSWORD_RESET' ? null : htmlContent || textContent,
            eventType: dto.eventType || (dto.templateId ? 'TEMPLATE_SEND' : 'DIRECT_SEND'),
            status: 'FAILED',
            errorMessage: err?.message || 'Email delivery failed',
            sentAt: new Date(),
          },
        }).catch((logErr) => {
          this.logger.warn(`[EMAIL_LOG_WARN] Failed to write failure EmailLog: ${logErr?.message}`);
        });
      }

      const failure = new BadRequestException(
        `Failed to send email via SMTP (${config.host}:${config.port}): ${err?.message || 'Email delivery failed'}`,
      );
      Object.assign(failure, { stageProviderOutcome: classifySmtpFailure(err) });
      throw failure;
    }
  }

  /**
   * Resolves an email template by key, interpolates placeholders, and sends via existing SMTP.
   * Seamless fallback to default template if custom template is absent or inactive.
   */
  async sendTemplateEmail(
    key: string,
    to: string,
    variables: Record<string, any> = {},
    options?: Partial<SendEmailDto>,
    user?: any,
  ) {
    const customerId = user?.customerId ? Number(user.customerId) : null;
    const template = await this.emailTemplateService.findByKey(key, customerId);

    let subject: string;
    let body: string;

    if (template && template.isActive) {
      subject = this.emailTemplateService.interpolate(template.subject, variables);
      body = this.emailTemplateService.interpolate(template.body, variables);
    } else {
      this.logger.warn(`Template "${key}" not active or not found. Falling back to default system definition.`);
      const fallback = PREDEFINED_SYSTEM_TEMPLATES.find((t) => t.key === key.trim().toUpperCase());
      if (fallback) {
        subject = this.emailTemplateService.interpolate(fallback.subject, variables);
        body = this.emailTemplateService.interpolate(fallback.body, variables);
      } else {
        subject = options?.subject || `Notification: ${key}`;
        body = options?.body || `Hello,\n\nThis is an automated notification.`;
      }
    }

    const isHtml = body.includes('<') && body.includes('>');

    return this.sendEmail(
      {
        to,
        subject,
        body,
        html: isHtml ? body : undefined,
        text: !isHtml ? body : undefined,
        fromEmail: options?.fromEmail,
        fromName: options?.fromName,
        recordType: options?.recordType || 'TEMPLATE',
        recordId: options?.recordId || key,
      },
      user,
    );
  }
}
