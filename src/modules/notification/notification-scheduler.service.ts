import { Injectable, Logger, OnModuleInit, OnModuleDestroy, Optional, Inject, forwardRef } from '@nestjs/common';
import { HrmProjectsService } from '../hrm-projects/hrm-projects.service';
import { appLogger } from '../../common/logger/app-logger.service';
import { generateCorrelationId, runWithRequestContext } from '../../common/logger/request-context';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationService } from './notification.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { SubscriptionStatus, WorkStatus } from '@prisma/client';

/**
 * Returns UTC Date range matching start and end of day in Indian Standard Time (IST: UTC+5:30)
 */
function getIstDayWindow(dayOffset: number): { start: Date; end: Date } {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowUtc = new Date();
  const nowIst = new Date(nowUtc.getTime() + IST_OFFSET_MS);

  // Advance by dayOffset in IST
  const targetIst = new Date(nowIst.getTime() + dayOffset * 24 * 60 * 60 * 1000);
  const year = targetIst.getUTCFullYear();
  const month = targetIst.getUTCMonth();
  const date = targetIst.getUTCDate();

  // Construct start and end of target IST day in UTC
  const startIst = new Date(Date.UTC(year, month, date, 0, 0, 0, 0));
  const endIst = new Date(Date.UTC(year, month, date, 23, 59, 59, 999));

  return {
    start: new Date(startIst.getTime() - IST_OFFSET_MS),
    end: new Date(endIst.getTime() - IST_OFFSET_MS),
  };
}

@Injectable()
export class NotificationSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationSchedulerService.name);
  private timer: NodeJS.Timeout | null = null;
  private campaignTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationService: NotificationService,
    @Optional() private readonly whatsappService?: WhatsappService,
    @Optional() @Inject(forwardRef(() => HrmProjectsService)) private readonly hrmProjectsService?: HrmProjectsService,
  ) {}

  onModuleInit() {
    // Warmup delay (10s) to allow app bootstrap before first check
    setTimeout(() => {
      this.runAllScheduledChecks().catch((err) => {
        this.logger.error(`Initial scheduled check error: ${err?.message}`, err?.stack);
      });
    }, 10000);

    // Periodic check every 1 hour (3600000 ms) for general reminders & cleanup
    this.timer = setInterval(() => {
      this.whatsappService?.retryTransientCustomerDeliveries().catch((err) => {
        this.logger.warn(`WhatsApp retry error: ${err?.message}`);
      });
      this.runAllScheduledChecks().catch((err) => {
        this.logger.error(`Periodic scheduled check error: ${err?.message}`, err?.stack);
      });
    }, 60 * 60 * 1000);

    // Prompt check every 1 minute for scheduled offer campaigns
    this.campaignTimer = setInterval(() => {
      this.notificationService.processScheduledCampaigns().catch((err) => {
        this.logger.error(`Scheduled offer campaign check error: ${err?.message}`);
      });
    }, 60 * 1000);
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.campaignTimer) {
      clearInterval(this.campaignTimer);
      this.campaignTimer = null;
    }
  }

  /**
   * Run all automated notifications:
   * 1. Day-before subscription expiry reminders (Customer)
   * 2. Tomorrow's calendar activity reminders (Customer + Employee)
   * 3. Pending scheduled offer notifications
   * 4. 7-day notification cleanup
   */
  async runAllScheduledChecks() {
    const executionId = generateCorrelationId('cron');
    const startedAt = Date.now();
    return runWithRequestContext({ requestId: executionId }, async () => {
      appLogger.event('info', 'CRON', 'NOTIFICATION_SCHEDULER_STARTED', 'Notification scheduler cycle started', {
        executionId,
      });

      // The cycle runs hourly; hold reminders until 9 AM IST so nobody is woken at midnight.
      const istHour = new Date(Date.now() + 5.5 * 60 * 60 * 1000).getUTCHours();
      const subCount = istHour >= 9 ? await this.checkSubscriptionExpiries() : 0;
      const projectReminders = istHour >= 9 ? await this.hrmProjectsService?.runProjectDeadlineReminders() : null;
      const { customerCount, employeeCount } = await this.checkTomorrowCalendarSchedules();
      const scheduledOffersCount = await this.notificationService.processScheduledCampaigns();
      const cleanupCount = await this.cleanupOldNotifications();

      const durationMs = Date.now() - startedAt;
      appLogger.event(
        'info',
        'CRON',
        'NOTIFICATION_SCHEDULER_COMPLETED',
        `Notification scheduler cycle completed in ${durationMs}ms`,
        {
          executionId,
          subscriptionsNotified: subCount,
          projectDeadlinesSent: (projectReminders as any)?.sent ?? 0,
          customerCalendarNotified: customerCount,
          employeeCalendarNotified: employeeCount,
          scheduledOffersNotified: scheduledOffersCount,
          notificationsCleaned: cleanupCount,
        },
        { durationMs },
      );

      return {
        subscriptionsNotified: subCount,
        customerCalendarNotified: customerCount,
        employeeCalendarNotified: employeeCount,
        scheduledOffersNotified: scheduledOffersCount,
        notificationsCleaned: cleanupCount,
      };
    });
  }

  /**
   * Cleanup notifications older than 7 days
   */
  async cleanupOldNotifications(): Promise<number> {
    try {
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const res = await this.prisma.notification.deleteMany({
        where: {
          createdAt: { lt: sevenDaysAgo },
        },
      });
      return res.count;
    } catch (err: any) {
      this.logger.error(`Failed to cleanup old notifications: ${err?.message}`, err?.stack);
      return 0;
    }
  }

  /**
   * Reminds customers whose subscription ends tomorrow (IST), once per subscription and end date.
   */
  async checkSubscriptionExpiries(dayOffset = 1): Promise<number> {
    const { start, end } = getIstDayWindow(dayOffset);
    let notifiedCount = 0;

    try {
      const expiringSubs = await this.prisma.customerSubscription.findMany({
        where: {
          status: SubscriptionStatus.ACTIVE,
          deletedAt: null,
          customer: { deletedAt: null, isDeleted: false, isActive: true },
          endDate: { gte: start, lte: end },
        },
        include: { plan: { select: { id: true, name: true } } },
      });

      for (const sub of expiringSubs) {
        // Already renewed or extended: another subscription runs past this one.
        const renewal = await this.prisma.customerSubscription.findFirst({
          where: {
            customerId: sub.customerId,
            id: { not: sub.id },
            deletedAt: null,
            status: SubscriptionStatus.ACTIVE,
            endDate: { gt: end },
          },
          select: { id: true },
        });
        if (renewal) continue;

        const eventKey = `SUBSCRIPTION_EXPIRY:${sub.id}:${new Date(sub.endDate).toISOString().slice(0, 10)}`;
        const sent: any = await this.prisma.notification.findFirst({
          where: {
            customerId: sub.customerId,
            type: 'SUBSCRIPTION_EXPIRING_SOON',
            data: { path: ['eventKey'], equals: eventKey },
          },
        });
        if (sent) {
          // Retry only the push on the same row; never a second notification, email or WhatsApp.
          if (sent.data?.deliveryStatus === 'FCM_DELIVERY_FAILED') {
            await this.notificationService.sendPushNotification({
              existingNotificationId: sent.id,
              userId: sent.userId,
              customerId: sent.customerId,
              title: sent.title,
              body: sent.message,
              type: sent.type,
              data: sent.data,
            });
          }
          continue;
        }

        const res = await this.notificationService.sendSubscriptionExpiringNotification(
          sub.customerId,
          sub,
          dayOffset,
          eventKey,
        );
        if (res) {
          notifiedCount++;
          this.logger.log(`Sent expiry reminder to customer #${sub.customerId} for subscription #${sub.id}`);
        }
      }
    } catch (err: any) {
      this.logger.error(`Error in checkSubscriptionExpiries: ${err?.message}`, err?.stack);
    }

    return notifiedCount;
  }

  /**
   * Check for calendar schedules occurring tomorrow (Day offset = 1)
   */
  async checkTomorrowCalendarSchedules(): Promise<{ customerCount: number; employeeCount: number }> {
    const { start: tomorrowStart, end: tomorrowEnd } = getIstDayWindow(1);
    let customerCount = 0;
    let employeeCount = 0;

    try {
      const upcomingWorks = await this.prisma.work.findMany({
        where: {
          scheduledDate: { gte: tomorrowStart, lte: tomorrowEnd },
          status: { notIn: [WorkStatus.CANCELLED, WorkStatus.COMPLETED] },
        },
        include: {
          customer: {
            select: {
              id: true,
              name: true,
              companyName: true,
              users: { where: { deletedAt: null }, select: { id: true }, take: 1 },
            },
          },
          assignedTo: {
            select: { id: true, userId: true, firstName: true, lastName: true },
          },
        },
      });

      const todayStart = getIstDayWindow(0).start;

      for (const work of upcomingWorks) {
        // 1. Notify Customer
        const customerUser = work.customer?.users?.[0];
        if (customerUser) {
          const alreadyNotifiedCustomer = await this.prisma.notification.findFirst({
            where: {
              customerId: work.customerId,
              userId: customerUser.id,
              type: 'CALENDAR_SCHEDULE_REMINDER',
              createdAt: { gte: todayStart },
            },
          });

          if (!alreadyNotifiedCustomer) {
            const res = await this.notificationService.sendCalendarReminderNotification({
              recipientType: 'CUSTOMER',
              userId: customerUser.id,
              customerId: work.customerId,
              work,
            });
            if (res) customerCount++;
          }
        }

        // 2. Notify Assigned Employee
        if (work.assignedTo && work.assignedTo.userId) {
          const employeeUserId = work.assignedTo.userId;

          const alreadyNotifiedEmp = await this.prisma.notification.findFirst({
            where: {
              userId: employeeUserId,
              type: 'CALENDAR_SCHEDULE_REMINDER',
              createdAt: { gte: todayStart },
            },
          });

          if (!alreadyNotifiedEmp) {
            const res = await this.notificationService.sendCalendarReminderNotification({
              recipientType: 'EMPLOYEE',
              userId: employeeUserId,
              customerId: work.customerId,
              work,
            });
            if (res) employeeCount++;
          }
        }
      }
    } catch (err: any) {
      this.logger.error(`Error in checkTomorrowCalendarSchedules: ${err?.message}`, err?.stack);
    }

    return { customerCount, employeeCount };
  }
}
