import { PlanPurchaseNotificationsService } from './plan-purchase-notifications.service';

describe('PlanPurchaseNotificationsService', () => {
  function createHarness(overrides?: {
    email?: string | null;
    phone?: string | null;
    optedOut?: boolean;
    works?: any[];
    monthlySchedules?: any[];
    emailFails?: boolean;
    waFails?: boolean;
  }) {
    let seq = 1;
    const auditLogs: any[] = [];
    const sentEmails: any[] = [];
    const sentWaTemplates: any[] = [];
    const uploadedPdfs: any[] = [];

    const prisma: any = {
      customer: {
        findUnique: jest.fn(async () => ({
          id: 101,
          name: 'Acme Technologies',
          companyName: 'Acme Technologies Pvt Ltd',
          email: overrides?.email !== undefined ? overrides.email : 'billing@acme.com',
          phone: overrides?.phone !== undefined ? overrides.phone : '+919876543210',
          assignedEmployee: 'Rohan Sharma',
          assignedEmployeeRel: { id: 12, firstName: 'Rohan', lastName: 'Sharma' },
        })),
      },
      customerSubscription: {
        findUnique: jest.fn(async () => ({
          id: 201,
          customerId: 101,
          planId: 5,
          billingCycle: 'MONTHLY',
          startDate: new Date('2026-12-05T00:00:00.000Z'),
          endDate: new Date('2027-01-05T00:00:00.000Z'),
          createdAt: new Date('2026-12-05T00:00:00.000Z'),
          plan: { id: 5, name: 'Growth Plan', monthlyPrice: 15000, yearlyPrice: 150000 },
        })),
      },
      paymentHistory: {
        findMany: jest.fn(async () => [
          { id: 901, subscriptionId: 201, status: 'SUCCESS', totalAmount: 15000, transactionId: 'pay_rzp_123' },
        ]),
      },
      work: {
        findMany: jest.fn(async () =>
          overrides?.works !== undefined
            ? overrides.works
            : [
                {
                  id: 1,
                  title: 'Kickoff Strategy Call',
                  description: 'Onboarding & brand brief',
                  scheduledDate: new Date('2026-12-07T00:00:00.000Z'),
                  scheduledTime: '10:00 AM',
                  status: 'SCHEDULED',
                  notes: 'Keep brand guidelines ready',
                  assignedTo: { firstName: 'Rohan', lastName: 'Sharma' },
                },
                {
                  id: 2,
                  title: 'Reel Shoot Session',
                  description: 'On-site video shoot',
                  scheduledDate: new Date('2026-12-10T00:00:00.000Z'),
                  scheduledTime: '02:00 PM',
                  status: 'SCHEDULED',
                  assignedTo: { firstName: 'Rohan', lastName: 'Sharma' },
                },
              ],
        ),
      },
      monthlySchedule: {
        findMany: jest.fn(async () =>
          overrides?.monthlySchedules !== undefined ? overrides.monthlySchedules : [],
        ),
      },
      whatsAppConversation: {
        findFirst: jest.fn(async () => ({ optInStatus: overrides?.optedOut ? false : true })),
      },
      contact: {
        findFirst: jest.fn(async () => ({ whatsappOptIn: overrides?.optedOut ? false : true })),
      },
      metaTemplate: {
        findFirst: jest.fn(async ({ where }: any) => ({
          id: where.templateName === 'customer_plan_purchase_confirmation' ? 11 : 12,
          templateName: where.templateName,
          status: 'APPROVED',
          language: 'en',
          metaTemplateId: `meta-${where.templateName}`,
        })),
      },
      auditLog: {
        findMany: jest.fn(async () => [...auditLogs].reverse()),
        findFirst: jest.fn(async ({ where }: any) => auditLogs.find((a) => a.id === where.id) || null),
        create: jest.fn(async ({ data }: any) => {
          const rec = { id: seq++, createdAt: new Date(), ...data };
          auditLogs.push(rec);
          return rec;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = auditLogs.findIndex((a) => a.id === where.id);
          if (idx >= 0) {
            auditLogs[idx] = { ...auditLogs[idx], ...data };
            return auditLogs[idx];
          }
          return null;
        }),
      },
    };

    const emailService: any = {
      sendEmail: jest.fn(async (dto: any) => {
        if (overrides?.emailFails) throw new Error('SMTP connection refused');
        sentEmails.push(dto);
        return { messageId: `smtp-${sentEmails.length}` };
      }),
    };

    const whatsappService: any = {
      uploadMediaBuffer: jest.fn(async () => ({ success: true, mediaId: 'meta-media-pdf-1' })),
      sendTemplate: jest.fn(async (...args: any[]) => {
        if (overrides?.waFails) return { success: false, message: 'Meta rate limit' };
        sentWaTemplates.push(args);
        return { success: true, messageId: `wamid-${sentWaTemplates.length}` };
      }),
    };

    const s3Service: any = {
      uploadPrivatePdf: jest.fn(async (buf: Buffer, key: string) => {
        uploadedPdfs.push({ size: buf.length, key });
        return { key };
      }),
    };

    const scheduleService: any = {
      generateSchedulesForSubscription: jest.fn(async () => []),
    };

    const service = new PlanPurchaseNotificationsService(
      prisma,
      emailService,
      whatsappService,
      s3Service,
      scheduleService,
    );

    return { service, prisma, auditLogs, sentEmails, sentWaTemplates, uploadedPdfs, emailService, whatsappService };
  }

  it('sends all 4 notifications (WhatsApp & Email confirmation + Calendar PDF) with S3 storage and prevents duplicates', async () => {
    const h = createHarness();
    const res = await h.service.dispatchAllForPurchase({
      customerId: 101,
      subscriptionId: 201,
      paymentId: 'pay_rzp_123',
      transactionId: 'pay_rzp_123',
      paymentMode: 'ONLINE',
      amountPaid: 15000,
      totalAmount: 15000,
      isFullyPaid: true,
    });

    expect(res.records).toHaveLength(4);
    expect(res.records.every((r) => r.status === 'SENT')).toBe(true);
    expect(h.uploadedPdfs).toHaveLength(1);
    expect(h.uploadedPdfs[0].key).toBe('plan-purchase-calendars/101/subscription-201-calendar.pdf');
    expect(h.uploadedPdfs[0].size).toBeGreaterThan(500);

    // Email confirmation + Email Calendar PDF attachment
    expect(h.sentEmails).toHaveLength(2);
    expect(h.sentEmails[0].subject).toContain('Plan Purchase and Payment Confirmation');
    expect(h.sentEmails[1].subject).toContain('Your Work Calendar Schedule PDF Is Ready');
    expect(h.sentEmails[1].attachments[0].contentType).toBe('application/pdf');
    expect(h.sentEmails[1].attachments[0].filename).toContain('Work_Calendar_Schedule.pdf');

    // WhatsApp confirmation + WhatsApp Calendar PDF with Meta document header
    expect(h.sentWaTemplates).toHaveLength(2);
    expect(h.sentWaTemplates[0][1]).toBe('customer_plan_purchase_confirmation');
    expect(h.sentWaTemplates[1][1]).toBe('customer_calendar_schedule_pdf');
    expect(h.sentWaTemplates[1][8].components[0]).toEqual({
      type: 'header',
      parameters: [{ type: 'document', document: { id: 'meta-media-pdf-1', filename: expect.stringContaining('.pdf') } }],
    });

    // Duplicate webhook replay must NOT resend any notifications
    await h.service.dispatchAllForPurchase({
      customerId: 101,
      subscriptionId: 201,
      paymentId: 'pay_rzp_123',
      paymentMode: 'ONLINE',
    });
    expect(h.sentEmails).toHaveLength(2);
    expect(h.sentWaTemplates).toHaveLength(2);
  });

  it('handles offline partial payment, missing email, WhatsApp opt-out, and missing schedule gracefully', async () => {
    const hNoEmail = createHarness({ email: null });
    const r1 = await hNoEmail.service.dispatchAllForPurchase({
      customerId: 101,
      subscriptionId: 201,
      paymentId: 55,
      receiptNumber: 'RCPT-0055',
      paymentMode: 'OFFLINE',
      amountPaid: 7500,
      totalAmount: 15000,
      isFullyPaid: false,
    });
    expect(r1.records.filter((r) => r.channel === 'EMAIL').every((r) => r.status === 'SKIPPED')).toBe(true);
    expect(r1.records.filter((r) => r.channel === 'WHATSAPP').every((r) => r.status === 'SENT')).toBe(true);
    expect(hNoEmail.sentWaTemplates[0][2][11].text).toBe('OFFLINE');
    expect(hNoEmail.sentWaTemplates[0][2][12].text).toBe('PARTIALLY_PAID');

    const hOptOut = createHarness({ optedOut: true, works: [], monthlySchedules: [] });
    const r2 = await hOptOut.service.dispatchAllForPurchase({
      customerId: 101,
      subscriptionId: 201,
      paymentId: 56,
      paymentMode: 'OFFLINE',
    });
    expect(r2.records.find((r) => r.notificationType === 'PLAN_PURCHASE_CONFIRMATION' && r.channel === 'WHATSAPP')?.status).toBe('SKIPPED');
    expect(r2.records.find((r) => r.notificationType === 'PLAN_PURCHASE_CONFIRMATION' && r.channel === 'EMAIL')?.status).toBe('SENT');
    expect(r2.records.filter((r) => r.notificationType === 'CALENDAR_SCHEDULE_PDF').every((r) => r.status === 'SKIPPED')).toBe(true);
    expect(hOptOut.uploadedPdfs).toHaveLength(0);
  });

  it('isolates channel failures and supports safe retry without duplicating sent channels', async () => {
    const h = createHarness({ emailFails: true });
    const r1 = await h.service.dispatchAllForPurchase({
      customerId: 101,
      subscriptionId: 201,
      paymentId: 'pay_fail_1',
      paymentMode: 'ONLINE',
    });
    const failedEmail = r1.records.find((r) => r.notificationType === 'PLAN_PURCHASE_CONFIRMATION' && r.channel === 'EMAIL')!;
    expect(failedEmail.status).toBe('FAILED');
    expect(r1.records.filter((r) => r.channel === 'WHATSAPP').every((r) => r.status === 'SENT')).toBe(true);

    // Fix SMTP and retry only the failed email notification
    h.emailService.sendEmail.mockImplementation(async (dto: any) => {
      h.sentEmails.push(dto);
      return { messageId: 'smtp-retry-1' };
    });
    await h.service.retryNotification(201, failedEmail.id!, 101);
    const history = await h.service.getNotificationHistory(201, 101);
    const retried = history.find((x: any) => x.id === failedEmail.id);
    expect(retried.status).toBe('SENT');
    expect(h.sentWaTemplates).toHaveLength(2); // WhatsApp not duplicated
  });
});
