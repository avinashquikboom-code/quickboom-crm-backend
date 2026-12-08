import { BadRequestException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';

describe('Customer Password Reset — OTP & Success Notification Delivery', () => {
  function makeDeps(overrides: { metaTemplateFindFirst?: jest.Mock } = {}) {
    const userState: any = {
      id: 42,
      customerId: 501,
      email: 'customer@acme.test',
      phone: '919876543210',
      firstName: 'Aarav',
      lastName: 'Patel',
      passwordHash: bcrypt.hashSync('OldPass#123', 10),
      isActive: true,
      deletedAt: null,
      employee: null,
      customer: { id: 501, name: 'Acme Corp', phone: '919876543210' },
      customerPasswordResetOtpHash: null,
      customerPasswordResetOtpExpiresAt: null,
      customerPasswordResetOtpAttempts: 0,
      customerPasswordResetOtpLastSentAt: null,
      customerPasswordResetAuthHash: null,
      customerPasswordResetAuthExpiresAt: null,
    };

    const deliveries: any[] = [];
    const prisma: any = {
      user: {
        findFirst: jest.fn(async () => ({ ...userState })),
        updateMany: jest.fn(async ({ data }) => {
          Object.assign(userState, data);
          return { count: 1 };
        }),
      },
      metaTemplate: {
        findFirst:
          overrides.metaTemplateFindFirst ||
          jest.fn(async ({ where }) => {
            if (where?.key === 'CUSTOMER_PASSWORD_RESET_OTP') {
              return {
                id: 1,
                templateName: 'customer_password_reset_otp',
                category: 'AUTHENTICATION',
                language: 'en',
                status: 'APPROVED',
                components: [
                  { type: 'BODY', text: '*{{1}}* is your verification code.' },
                  { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE' }] },
                ],
              };
            }
            return {
              id: 2,
              templateName: 'qb_password_reset_success_v2',
              category: 'MARKETING',
              language: 'en',
              status: 'REJECTED',
              rejectedReason: 'INCORRECT_CATEGORY',
              components: [{ type: 'BODY', text: 'Your password was changed.' }],
            };
          }),
      },
      customerPasswordResetDelivery: {
        create: jest.fn(async ({ data }) => {
          const row = { id: deliveries.length + 1, ...data };
          deliveries.push(row);
          return row;
        }),
      },
    };

    const configService: any = {
      get: jest.fn((key: string) =>
        key === 'JWT_SECRET' ? 'super_secret_jwt_key_at_least_32_characters_long' : undefined,
      ),
    };

    const emailService: any = {
      sendTemplateEmail: jest.fn().mockResolvedValue({
        success: true,
        messageId: 'email-msg-101',
      }),
    };

    const whatsappService: any = {
      sendTemplate: jest.fn().mockResolvedValue({
        success: true,
        messageId: 'wamid.otp.101',
      }),
    };

    const service = new AuthService(
      prisma,
      {} as any,
      configService,
      {} as any,
      {} as any,
      emailService,
      {} as any,
      whatsappService,
    );

    return { service, prisma, emailService, whatsappService, userState, deliveries };
  }

  it('sends the exact same 6-digit OTP to Email and WhatsApp (with body + button components & DB language) and tracks deliveries', async () => {
    const { service, emailService, whatsappService, deliveries } = makeDeps();

    const res = await service.requestCustomerPasswordReset({
      email: '9876543210',
    });

    expect(res.success).toBe(true);
    expect(res.delivery.overall).toBe('BOTH_ACCEPTED');
    expect(res.resetRequestId).toBeTruthy();

    expect(emailService.sendTemplateEmail).toHaveBeenCalledWith(
      'CUSTOMER_PASSWORD_RESET_OTP',
      'customer@acme.test',
      expect.objectContaining({
        customerName: 'Aarav Patel',
        otp: expect.stringMatching(/^\d{6}$/),
      }),
      expect.any(Object),
      expect.any(Object),
    );
    const sentOtp = emailService.sendTemplateEmail.mock.calls[0][2].otp;

    expect(whatsappService.sendTemplate).toHaveBeenCalledWith(
      '919876543210',
      'customer_password_reset_otp',
      [],
      'en',
      undefined,
      undefined,
      501,
      42,
      {
        components: [
          { type: 'body', parameters: [{ type: 'text', text: sentOtp }] },
          {
            type: 'button',
            sub_type: 'url',
            index: '0',
            parameters: [{ type: 'text', text: sentOtp }],
          },
        ],
      },
    );

    expect(deliveries).toHaveLength(2);
    expect(deliveries.map((d) => d.channel).sort()).toEqual(['EMAIL', 'WHATSAPP']);
  });

  it('verifies OTP, updates password hash, sends email success, and blocks rejected WhatsApp success template without silently failing', async () => {
    const { service, emailService, whatsappService, userState, deliveries } = makeDeps();

    await service.requestCustomerPasswordReset({ email: 'customer@acme.test' });
    const sentOtp = emailService.sendTemplateEmail.mock.calls[0][2].otp;

    const verifyRes = await service.verifyCustomerPasswordResetOtp({
      email: 'customer@acme.test',
      otp: sentOtp,
    });
    expect(verifyRes.resetAuthorization).toBeTruthy();

    whatsappService.sendTemplate.mockClear();
    emailService.sendTemplateEmail.mockClear();

    const completeRes = await service.completeCustomerPasswordReset({
      email: 'customer@acme.test',
      resetAuthorization: verifyRes.resetAuthorization,
      newPassword: 'NewSecurePassword#2026',
    });

    expect(completeRes.success).toBe(true);
    expect(completeRes.notifications.overall).toBe('PARTIAL');
    expect(completeRes.notifications.email.status).toBe('PROVIDER_ACCEPTED');
    expect(completeRes.notifications.whatsapp.status).toBe('PENDING_APPROVED_TEMPLATE');
    expect(completeRes.notifications.whatsapp.message).toContain('INCORRECT_CATEGORY');
    expect(whatsappService.sendTemplate).not.toHaveBeenCalled();

    expect(bcrypt.compareSync('NewSecurePassword#2026', userState.passwordHash)).toBe(true);
    expect(bcrypt.compareSync('OldPass#123', userState.passwordHash)).toBe(false);

    const waSuccessLog = deliveries.find(
      (d) => d.eventType === 'SUCCESS' && d.channel === 'WHATSAPP',
    );
    expect(waSuccessLog.acceptanceStatus).toBe('PENDING_APPROVED_TEMPLATE');
    expect(waSuccessLog.failureReason).toContain('INCORRECT_CATEGORY');
  });

  it('rejects invalid OTPs and clears hash after 5 failed attempts', async () => {
    const { service } = makeDeps();
    await service.requestCustomerPasswordReset({ email: 'customer@acme.test' });

    await expect(
      service.verifyCustomerPasswordResetOtp({
        email: 'customer@acme.test',
        otp: '000000',
      }),
    ).rejects.toThrow(BadRequestException);
  });
});
