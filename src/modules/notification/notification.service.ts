import { BadRequestException, Injectable, Logger, NotFoundException, ForbiddenException, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { FcmService, FcmSendResult } from './fcm.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { EmailService } from '../email/email.service';
import { EmailTemplateService, renderEmailTemplate } from '../email/email-template.service';
import { S3Service } from '../s3/s3.service';
import { RegisterDeviceTokenDto, TestTokenDto, AdminOfferNotificationDto } from './dto/device-token.dto';

export interface SendPushOptions {
  existingNotificationId?: number;
  userId?: number;
  customerId?: number;
  title: string;
  body: string;
  type?: string;
  data?: Record<string, string>;
}

@Injectable()
export class NotificationService {
  private readonly logger = new Logger(NotificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fcmService: FcmService,
    @Optional() private readonly whatsappService?: WhatsappService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly emailTemplateService?: EmailTemplateService,
    @Optional() private readonly s3Service?: S3Service,
  ) {}

  async resolveCustomerEmail(customerId: number): Promise<{ email: string | null; customerName: string; companyName: string }> {
    try {
      const customer = await this.prisma.customer.findUnique({
        where: { id: customerId },
        select: {
          id: true,
          name: true,
          companyName: true,
          email: true,
          users: {
            where: { deletedAt: null },
            select: { email: true, firstName: true, lastName: true },
            take: 1,
          },
        },
      });
      if (!customer) return { email: null, customerName: 'Customer', companyName: 'QUIKBOOM' };
      const rawEmail = customer.email || customer.users[0]?.email || null;
      const customerName = customer.name || (customer.users[0] ? `${customer.users[0].firstName || ''} ${customer.users[0].lastName || ''}`.trim() : 'Customer');
      const companyName = customer.companyName || customer.name || 'QUIKBOOM Digital Marketing Agency';
      return { email: rawEmail ? rawEmail.trim() : null, customerName, companyName };
    } catch {
      return { email: null, customerName: 'Customer', companyName: 'QUIKBOOM' };
    }
  }

  async findAll(
    customerId?: number | string,
    userId?: number | string,
    unreadOnly = false,
    page = 1,
    limit = 20,
    search?: string,
  ) {
    const numCustomerId = customerId !== undefined && customerId !== null ? Number(customerId) : NaN;
    const numPage = Math.max(Number(page) || 1, 1);
    const numLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const skip = (numPage - 1) * numLimit;

    const where: any = {};
    if (!isNaN(numCustomerId)) {
      where.customerId = numCustomerId;
    }
    if (userId && !isNaN(Number(userId))) {
      where.userId = Number(userId);
    }
    if (unreadOnly) {
      where.isRead = false;
    }

    if (search && search.trim()) {
      where.OR = [
        { title: { contains: search.trim(), mode: 'insensitive' } },
        { message: { contains: search.trim(), mode: 'insensitive' } },
        { type: { contains: search.trim(), mode: 'insensitive' } },
      ];
    }

    const unreadWhere = { ...where, isRead: false };
    const [items, total, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: numLimit,
      }),
      this.prisma.notification.count({ where }),
      this.prisma.notification.count({ where: unreadWhere }),
    ]);

    const totalPages = Math.ceil(total / numLimit) || 1;
    const displayItems = await Promise.all(items.map(async (item) => {
      const data = item.data && typeof item.data === 'object' && !Array.isArray(item.data) ? item.data as Record<string, any> : null;
      if (!data?.imageUrl || !this.s3Service) return item;
      const imageUrl = await this.s3Service.getPresignedUrl(String(data.imageUrl), 3600).catch(() => null);
      return { ...item, data: { ...data, imageUrl: imageUrl || data.imageUrl } };
    }));

    return {
      data: displayItems,
      items: displayItems,
      unreadCount,
      pagination: {
        page: numPage,
        pageSize: numLimit,
        total,
        totalPages,
      },
      meta: {
        page: numPage,
        limit: numLimit,
        total,
        totalPages,
      },
    };
  }

  async getUnreadCount(customerId?: number | string, userId?: number | string) {
    const numCustomerId = customerId !== undefined && customerId !== null ? Number(customerId) : NaN;
    const where: any = { isRead: false };
    if (!isNaN(numCustomerId)) {
      where.customerId = numCustomerId;
    }
    if (userId && !isNaN(Number(userId))) {
      where.userId = Number(userId);
    }
    const count = await this.prisma.notification.count({ where });
    return { count, unreadCount: count };
  }

  async markAsRead(
    id: number | string,
    customerId?: number | string,
    userId?: number | string,
  ) {
    const numId = Number(id);
    const numUserId = userId ? Number(userId) : undefined;
    const where: any = { id: numId };
    if (numUserId) {
      where.userId = numUserId;
    }
    return this.prisma.notification.updateMany({
      where,
      data: { isRead: true },
    });
  }

  async markAllAsRead(customerId?: number | string, userId?: number | string) {
    const numUserId = userId ? Number(userId) : undefined;
    const numCustomerId = customerId ? Number(customerId) : undefined;
    const where: any = { isRead: false };
    if (numUserId) {
      where.userId = numUserId;
    } else if (numCustomerId) {
      where.customerId = numCustomerId;
    }
    return this.prisma.notification.updateMany({
      where,
      data: { isRead: true },
    });
  }

  /**
   * Register or update an active FCM device token for a user
   */
  async registerDeviceToken(userId: number, dto: RegisterDeviceTokenDto) {
    const cleanToken = dto.token.trim();
    const platform = dto.platform ? dto.platform.toUpperCase() : 'ANDROID';

    const deviceToken = await this.prisma.userDeviceToken.upsert({
      where: { token: cleanToken },
      update: {
        userId,
        platform,
        isActive: true,
        updatedAt: new Date(),
      },
      create: {
        userId,
        token: cleanToken,
        platform,
        isActive: true,
      },
    });

    this.logger.log(`Registered device token for userId ${userId} (platform: ${platform}, length: ${cleanToken.length})`);

    // Check if user has an unread recent WELCOME notification and deliver it to this newly registered device
    try {
      const pendingWelcome = await this.prisma.notification.findFirst({
        where: {
          userId,
          type: 'WELCOME',
          isRead: false,
          createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        },
        orderBy: { createdAt: 'desc' },
      });

      if (pendingWelcome) {
        this.logger.log(`[WELCOME] Delivering pending welcome push to newly registered token for userId=${userId}`);
        const payload: Record<string, string> = {
          type: 'WELCOME',
          customerId: String(pendingWelcome.customerId || ''),
          notificationId: String(pendingWelcome.id),
        };
        await this.fcmService.sendToSingleToken(cleanToken, pendingWelcome.title, pendingWelcome.message, payload, {
          customerId: pendingWelcome.customerId || undefined,
          notificationType: 'WELCOME',
        });
      }

      // Check if user has an unread recent PLAN_PURCHASE_SUCCESS notification to deliver
      const pendingPlan = await this.prisma.notification.findFirst({
        where: {
          userId,
          type: 'PLAN_PURCHASE_SUCCESS',
          isRead: false,
          createdAt: { gte: new Date(Date.now() - 2 * 60 * 60 * 1000) },
        },
        orderBy: { createdAt: 'desc' },
      });

      if (pendingPlan) {
        this.logger.log(`[PLAN] Delivering pending plan purchase push to newly registered token for userId=${userId}`);
        const planData = (pendingPlan.data as any) || {};
        const payload: Record<string, string> = {
          type: 'PLAN_PURCHASE_SUCCESS',
          subscriptionId: String(planData.subscriptionId || ''),
          planId: String(planData.planId || ''),
          planName: String(planData.planName || ''),
          customerId: String(pendingPlan.customerId || ''),
          notificationId: String(pendingPlan.id),
        };
        await this.fcmService.sendToSingleToken(cleanToken, pendingPlan.title, pendingPlan.message, payload, {
          customerId: pendingPlan.customerId || undefined,
          notificationType: 'PLAN_PURCHASE_SUCCESS',
        });
      }
    } catch (pendingErr: any) {
      this.logger.warn(`Non-fatal: Failed to deliver pending push to new token: ${pendingErr?.message}`);
    }

    return {
      success: true,
      message: 'Device token registered successfully',
      data: {
        id: deviceToken.id,
        userId: deviceToken.userId,
        platform: deviceToken.platform,
        isActive: deviceToken.isActive,
      },
    };
  }

  /**
   * Deactivate a device token when user logs out
   */
  async unregisterDeviceToken(userId: number, token: string) {
    const cleanToken = (token || '').trim();
    if (!cleanToken) return { success: false, message: 'Token required' };

    await this.prisma.userDeviceToken.updateMany({
      where: {
        token: cleanToken,
        userId,
      },
      data: {
        isActive: false,
        updatedAt: new Date(),
      },
    });

    this.logger.log(`Deactivated device token for userId ${userId} (token length: ${cleanToken.length})`);

    return {
      success: true,
      message: 'Device token unregistered successfully',
    };
  }

  /**
   * Delete a single notification (ensuring ownership)
   */
  async deleteNotification(
    notificationId: string,
    customerId: string | number,
    userId: string | number,
  ) {
    const numericId = parseInt(String(notificationId), 10);
    const numCustomerId = parseInt(String(customerId), 10);
    const numUserId = parseInt(String(userId), 10);

    const notif = await this.prisma.notification.findUnique({
      where: { id: numericId },
    });

    if (!notif) {
      throw new NotFoundException('Notification not found');
    }

    if (notif.customerId !== numCustomerId || notif.userId !== numUserId) {
      throw new ForbiddenException('You do not have permission to delete this notification');
    }

    return this.prisma.notification.delete({
      where: { id: numericId },
    });
  }

  /**
   * Send push notification & store in-app notification record
   */
  async sendPushNotification(options: SendPushOptions) {
    const { userId, customerId, title, body, type = 'GENERAL', data = {} } = options;

    let targetUserId = userId;
    let targetCustomerId = customerId;

    if (!targetUserId && !targetCustomerId) {
      throw new Error('Either userId or customerId must be provided to send a notification');
    }

    // Resolve customerId if userId is given but customerId isn't
    if (targetUserId && !targetCustomerId) {
      const user = await this.prisma.user.findUnique({
        where: { id: targetUserId },
        select: { customerId: true },
      });
      if (!user?.customerId) {
        throw new BadRequestException('The notification recipient is not associated with a customer.');
      }
      targetCustomerId = user.customerId;
    }

    // If customerId is given without userId, find customer owner/first user
    if (!targetUserId && targetCustomerId) {
      // Prefer the customer's own login over an employee of that company.
      const firstUser =
        (await this.prisma.user.findFirst({
          where: { customerId: targetCustomerId, deletedAt: null, employee: null },
          select: { id: true },
        })) ||
        (await this.prisma.user.findFirst({
          where: { customerId: targetCustomerId, deletedAt: null },
          select: { id: true },
        }));
      if (firstUser) {
        targetUserId = firstUser.id;
      } else {
        throw new BadRequestException('The customer has no active user to receive this notification.');
      }
    }

    // 1. Create in-app Notification database record
    let dbNotification: any = null;
    if (options.existingNotificationId) {
      dbNotification = await this.prisma.notification.findFirst({ where: { id: options.existingNotificationId, userId: targetUserId, customerId: targetCustomerId } });
      if (!dbNotification) throw new NotFoundException('Notification recipient mismatch.');
    } else if (targetUserId && targetCustomerId) {
      dbNotification = await this.prisma.notification.create({
        data: {
          customerId: targetCustomerId,
          userId: targetUserId,
          title,
          message: body,
          type,
          data: data as any,
          isRead: false,
        },
      });
    }

    // 2. Fetch all active device tokens for the recipient(s)
    const tokenQuery: any = { isActive: true };
    if (targetUserId) {
      tokenQuery.userId = targetUserId;
    } else if (targetCustomerId) {
      tokenQuery.user = { customerId: targetCustomerId, deletedAt: null };
    }

    const deviceRecords = await this.prisma.userDeviceToken.findMany({
      where: tokenQuery,
      select: { token: true },
    });

    const tokens = deviceRecords.map((d) => d.token);

    if (tokens.length === 0) {
      this.logger.warn(
        `[PUSH_DISPATCH] No active device tokens found for userId=${targetUserId || 'none'}, customerId=${targetCustomerId || 'none'}. In-app notification #${dbNotification?.id || 'none'} created.`,
      );
    } else {
      this.logger.log(
        `[PUSH_DISPATCH] Dispatching push notification to ${tokens.length} active device(s) for userId=${targetUserId || 'none'}, customerId=${targetCustomerId || 'none'} (Title: "${title}")`,
      );
    }

    // Ensure data payload includes type & notification metadata
    const deliveryImageUrl = data.imageUrl && this.s3Service
      ? await this.s3Service.getPresignedUrl(data.imageUrl, 604800).catch(() => null)
      : null;
    const payloadData: Record<string, string> = {
      type,
      title,
      body,
      notificationId: dbNotification ? String(dbNotification.id) : '',
      ...data,
      ...(deliveryImageUrl ? { imageUrl: deliveryImageUrl } : {}),
    };

    // 3. Dispatch multicast push via FCM Service
    const fcmResult = await this.fcmService.sendMulticast(tokens, title, body, payloadData, {
      customerId: targetCustomerId,
      notificationType: type,
    });

    // 4. Automatically deactivate invalid / stale tokens in database
    if (fcmResult.invalidTokens.length > 0) {
      await this.prisma.userDeviceToken.updateMany({
        where: {
          token: { in: fcmResult.invalidTokens },
        },
        data: {
          isActive: false,
          updatedAt: new Date(),
        },
      });
      this.logger.log(`Cleaned up ${fcmResult.invalidTokens.length} invalid FCM token(s).`);
    }

    const deliveryStatus =
      tokens.length === 0 ? 'NO_ACTIVE_TOKENS' : fcmResult.successCount > 0 ? 'FCM_ACCEPTED' : 'FCM_DELIVERY_FAILED';
    if (dbNotification?.id) {
      await this.prisma.notification
        .update?.({
          where: { id: dbNotification.id },
          data: {
            data: {
              ...((dbNotification.data as any) || data),
              deliveryStatus,
              ...(deliveryStatus === 'FCM_ACCEPTED' ? { sentAt: new Date().toISOString() } : {}),
            },
          },
        })
        ?.catch?.(() => null);
    }

    return {
      notification: dbNotification,
      fcm: fcmResult,
      delivered: fcmResult.successCount > 0,
      status:
        tokens.length === 0
          ? 'NO_ACTIVE_TOKENS'
          : fcmResult.successCount > 0
          ? 'DELIVERED'
          : 'FCM_DELIVERY_FAILED',
    };
  }

  /**
   * Directly test push delivery to a single FCM token (Requirement 10)
   */
  async sendDirectTestToToken(dto: TestTokenDto) {
    const title = dto.title || 'Test Push Notification';
    const body = dto.body || 'This is a test notification outside the app.';
    const data = dto.data || { type: 'TEST', timestamp: new Date().toISOString() };
    return this.fcmService.sendToSingleToken(dto.token, title, body, data, {
      notificationType: 'TEST_DIRECT_TOKEN',
    });
  }

  /**
   * Protected test endpoint for Section 14: POST /api/v1/notifications/test
   * Finds valid FCM tokens for the given customer, dispatches test FCM message,
   * logs with [FCM] prefix, and returns the messageId.
   */
  async sendCustomerTestNotification(targetCustomerId: number | string | undefined) {
    const customerId = Number(targetCustomerId);
    if (!customerId || isNaN(customerId)) {
      throw new BadRequestException('A valid customerId must be provided.');
    }

    const deviceRecords = await this.prisma.userDeviceToken.findMany({
      where: {
        isActive: true,
        user: { customerId, deletedAt: null },
      },
      select: { token: true, userId: true },
    });

    const tokens = deviceRecords.map((d) => d.token);

    if (tokens.length === 0) {
      this.logger.warn(
        `[FCM]\ncustomerId: ${customerId}\ntoken: none\nnotificationType: TEST\nmessageId: none\nsend result: NO_VALID_TOKEN`,
      );
      return {
        success: false,
        message: 'No active FCM device tokens registered for this customer.',
        customerId,
      };
    }

    const title = 'Test Push Notification 🚀';
    const body = 'This is a test notification outside the app to verify background FCM delivery.';
    const payloadData: Record<string, string> = {
      type: 'TEST',
      customerId: String(customerId),
      timestamp: new Date().toISOString(),
    };

    const fcmResult = await this.fcmService.sendMulticast(tokens, title, body, payloadData, {
      customerId,
      notificationType: 'TEST',
    });

    const messageId = fcmResult.messageIds.length > 0 ? fcmResult.messageIds[0] : undefined;

    return {
      success: fcmResult.successCount > 0,
      messageId: messageId || (fcmResult.successCount > 0 ? 'FCM_SENT' : undefined),
      deliveredCount: fcmResult.successCount,
      failureCount: fcmResult.failureCount,
      customerId,
    };
  }

  // Business Event Notification Helpers

  async sendNewOrderNotification(userId: number, orderId: string | number, amount?: number) {
    const formattedAmount = amount ? ` for ₹${amount.toLocaleString('en-IN')}` : '';
    return this.sendPushNotification({
      userId,
      title: 'New Order Received',
      body: `You have received a new order #${orderId}${formattedAmount}.`,
      type: 'NEW_ORDER',
      data: {
        type: 'ORDER',
        orderId: String(orderId),
      },
    });
  }

  async sendOrderConfirmedNotification(userId: number, orderId: string | number) {
    return this.sendPushNotification({
      userId,
      title: 'Order Confirmed',
      body: `Your order #${orderId} has been successfully confirmed.`,
      type: 'ORDER_CONFIRMED',
      data: {
        type: 'ORDER',
        orderId: String(orderId),
      },
    });
  }

  async sendOrderCancelledNotification(userId: number, orderId: string | number, reason?: string) {
    const reasonText = reason ? ` Reason: ${reason}` : '';
    return this.sendPushNotification({
      userId,
      title: 'Order Cancelled',
      body: `Order #${orderId} was cancelled.${reasonText}`,
      type: 'ORDER_CANCELLED',
      data: {
        type: 'ORDER',
        orderId: String(orderId),
      },
    });
  }

  async sendPaymentSuccessfulNotification(userId: number, orderId: string | number, amount: number) {
    return this.sendPushNotification({
      userId,
      title: 'Payment Successful',
      body: `Payment of ₹${amount.toLocaleString('en-IN')} for order #${orderId} was successful.`,
      type: 'PAYMENT_SUCCESSFUL',
      data: {
        type: 'PAYMENT',
        orderId: String(orderId),
        amount: String(amount),
      },
    });
  }

  async sendGeneralNotification(userId: number, title: string, body: string, data?: Record<string, string>) {
    return this.sendPushNotification({
      userId,
      title,
      body,
      type: 'GENERAL',
      data,
    });
  }

  /**
   * Send Leave Approval Notification (Full-day or Half-day) to Employee
   */
  async sendLeaveApprovalNotification(employeeId: number, leave: any, isHalfDay = false) {
    try {
      const emp = await this.prisma.employee.findUnique({
        where: { id: employeeId },
        select: { userId: true, customerId: true, firstName: true },
      });

      if (!emp || !emp.userId) {
        this.logger.warn(`Cannot send leave notification: employee #${employeeId} has no linked userId`);
        return null;
      }

      const leaveTypeName = leave.leaveType?.name || 'Leave';
      const fromStr = leave.fromDate ? new Date(leave.fromDate).toISOString().split('T')[0] : '';
      const toStr = leave.toDate ? new Date(leave.toDate).toISOString().split('T')[0] : '';
      const dateText = fromStr === toStr ? fromStr : `${fromStr} to ${toStr}`;

      const title = isHalfDay ? 'Half-Day Leave Approved' : 'Leave Request Approved';
      const body = `Your ${isHalfDay ? 'half-day ' : ''}${leaveTypeName} request for ${dateText} has been approved.`;

      return await this.sendPushNotification({
        userId: emp.userId,
        customerId: emp.customerId,
        title,
        body,
        type: 'LEAVE_APPROVED',
        data: {
          type: 'LEAVE',
          leaveId: String(leave.id),
          leaveType: leaveTypeName,
          status: 'APPROVED',
          isHalfDay: String(isHalfDay),
          dates: dateText,
        },
      });
    } catch (err: any) {
      this.logger.error(`Error sending leave approval notification: ${err?.message}`, err?.stack);
      return null;
    }
  }

  /**
   * Send Employee Penalty/Deduction Notification to the affected employee only.
   */
  async sendDeductionNotification(
    employeeId: number,
    params: { title: string; body: string; type?: string; deductionId?: number | string; status?: string; amount?: number | string },
  ) {
    try {
      const emp = await this.prisma.employee.findUnique({
        where: { id: employeeId },
        select: { userId: true, customerId: true },
      });
      if (!emp || !emp.userId) {
        this.logger.warn(`Cannot send deduction notification: employee #${employeeId} has no linked userId`);
        return null;
      }
      return await this.sendPushNotification({
        userId: emp.userId,
        customerId: emp.customerId,
        title: params.title,
        body: params.body,
        type: params.type || 'DEDUCTION',
        data: {
          type: 'DEDUCTION',
          deductionId: String(params.deductionId ?? ''),
          status: params.status || '',
          amount: String(params.amount ?? ''),
        },
      });
    } catch (err: any) {
      this.logger.error(`Error sending deduction notification: ${err?.message}`, err?.stack);
      return null;
    }
  }

  /**
   * Send New Lead Assignment Push Notification to Employee (Requirement: Task Send Push Notification when a new Lead is assigned)
   */
  async sendLeadAssignedNotification(params: {
    customerId: number | string;
    employeeId?: number | string | null;
    userId?: number | string | null;
    leadId: number | string;
    leadName?: string | null;
  }) {
    const { customerId, employeeId, userId, leadId, leadName } = params;
    const numCustomerId = Number(customerId);
    const numLeadId = Number(leadId);

    try {
      let targetUserId: number | null = userId ? Number(userId) : null;
      let targetEmployeeId: number | null = employeeId ? Number(employeeId) : null;

      // 1. Resolve employee and userId
      if (targetEmployeeId && !targetUserId) {
        const emp = await this.prisma.employee.findUnique({
          where: { id: targetEmployeeId },
          select: { id: true, userId: true, email: true },
        });
        if (emp?.userId) {
          targetUserId = emp.userId;
        } else if (emp?.email) {
          const linkedUser = await this.prisma.user.findFirst({
            where: { email: emp.email, deletedAt: null },
            select: { id: true },
          });
          if (linkedUser) {
            targetUserId = linkedUser.id;
          }
        }
      } else if (targetUserId && !targetEmployeeId) {
        const emp = await this.prisma.employee.findFirst({
          where: { userId: targetUserId, customerId: numCustomerId },
          select: { id: true },
        });
        if (emp) {
          targetEmployeeId = emp.id;
        }
      }

      // If targetUserId is not found in User table, check if targetUserId was actually an Employee ID
      if (targetUserId) {
        const userExists = await this.prisma.user.findUnique({
          where: { id: targetUserId },
          select: { id: true },
        });
        if (!userExists) {
          const emp = await this.prisma.employee.findUnique({
            where: { id: targetUserId },
            select: { id: true, userId: true },
          });
          if (emp?.userId) {
            targetEmployeeId = emp.id;
            targetUserId = emp.userId;
          }
        }
      }

      if (!targetUserId) {
        this.logger.warn(
          `[FCM] Lead assignment notification:\nEmployee ID: ${targetEmployeeId ?? 'none'}\nLead ID: ${numLeadId}\nToken found: no\nSend status: skipped (no linked userId)`,
        );
        return null;
      }

      // 2. Resolve lead name if not provided
      let resolvedLeadName = (leadName || '').trim();
      if (!resolvedLeadName) {
        const lead = await this.prisma.lead.findUnique({
          where: { id: numLeadId },
          select: { id: true, firstName: true, lastName: true, companyName: true, title: true },
        });
        if (lead) {
          const fullName = `${lead.firstName || ''} ${lead.lastName || ''}`.trim();
          resolvedLeadName = fullName || lead.companyName || lead.title || lead.firstName || `Lead #${lead.id}`;
        } else {
          resolvedLeadName = `Lead #${numLeadId}`;
        }
      }

      const title = 'New Lead Assigned';
      const body = `You have been assigned a new lead: ${resolvedLeadName}`;

      const res = await this.sendPushNotification({
        userId: targetUserId,
        customerId: numCustomerId,
        title,
        body,
        type: 'LEAD_ASSIGNED',
        data: {
          type: 'LEAD_ASSIGNED',
          leadId: String(numLeadId),
          customerId: String(numCustomerId),
          channel: 'LEAD',
          click_action: 'FLUTTER_NOTIFICATION_CLICK',
        },
      });

      const tokenFound = (res?.status === 'NO_ACTIVE_TOKENS') ? 'no' : 'yes';
      const sendStatus = (res?.delivered) ? 'success' : (res?.status === 'NO_ACTIVE_TOKENS' ? 'skipped (no tokens)' : 'failed');

      this.logger.log(
        `[FCM] Lead assignment notification:\nEmployee ID: ${targetEmployeeId ?? targetUserId ?? 'none'}\nLead ID: ${numLeadId}\nToken found: ${tokenFound}\nSend status: ${sendStatus}`,
      );

      return res;
    } catch (err: any) {
      this.logger.warn(
        `[FCM] Lead assignment notification:\nEmployee ID: ${employeeId ?? 'none'}\nLead ID: ${numLeadId}\nToken found: unknown\nSend status: failed (${err?.message})`,
      );
      return null;
    }
  }

  /**
   * Send Work Assignment Notification to Employee
   */
  async sendWorkAssignmentNotification(employeeId: number, work: any, isReassignment = false) {
    try {
      const emp = await this.prisma.employee.findUnique({
        where: { id: employeeId },
        select: { userId: true, customerId: true, firstName: true },
      });

      if (!emp || !emp.userId) {
        this.logger.warn(`Cannot send work assignment notification: employee #${employeeId} has no linked userId`);
        return null;
      }

      // Fetch customer / company info
      let companyName = 'Customer Workspace';
      if (work.customerId) {
        const cust = await this.prisma.customer.findUnique({
          where: { id: work.customerId },
          select: { companyName: true, name: true },
        });
        if (cust) {
          companyName = cust.companyName || cust.name || 'Customer Workspace';
        }
      }

      const workTitle = work.title || 'Scheduled Activity';
      const dateStr = work.scheduledDate ? new Date(work.scheduledDate).toISOString().split('T')[0] : '';
      const timeStr = work.scheduledTime ? ` at ${work.scheduledTime}` : '';

      const title = isReassignment ? `Work Reassigned: ${workTitle}` : `New Work Assigned: ${workTitle}`;
      const body = `You have been assigned to "${workTitle}" for ${companyName}${dateStr ? ` scheduled for ${dateStr}${timeStr}` : ''}.`;

      return await this.sendPushNotification({
        userId: emp.userId,
        customerId: emp.customerId,
        title,
        body,
        type: 'WORK_ASSIGNMENT',
        data: {
          type: 'WORK',
          workId: String(work.id),
          customerId: String(work.customerId),
          title: workTitle,
          company: companyName,
          scheduledDate: dateStr,
        },
      });
    } catch (err: any) {
      this.logger.error(`Error sending work assignment notification: ${err?.message}`, err?.stack);
      return null;
    }
  }

  /**
   * Send Subscription Expiry Notification to Customer
   */
  async sendSubscriptionExpiringNotification(customerId: number, subscription: any, daysRemaining = 1, eventKey?: string) {
    try {
      const planName = subscription.plan?.name || 'Subscription Plan';
      const endDate = subscription.endDate ? new Date(subscription.endDate).toISOString().split('T')[0] : 'soon';

      const when = daysRemaining === 1 ? 'Tomorrow' : `in ${daysRemaining} Days`;
      const title = `Your Plan Expires ${when}!`;
      const body = `Your ${planName} subscription will expire on ${endDate}. Renew your plan to continue enjoying our services.`;

      const pushResult = await this.sendPushNotification({
        customerId,
        title,
        body,
        type: 'SUBSCRIPTION_EXPIRING_SOON',
        data: {
          type: 'SUBSCRIPTION',
          subscriptionId: String(subscription.id),
          customerId: String(customerId),
          planName,
          planId: String(subscription.plan?.id ?? subscription.planId ?? ''),
          expiryDate: endDate,
          endDate,
          screen: 'subscription_details',
          ...(eventKey ? { eventKey } : {}),
        },
      });

      // 2. Email Plan Expiry Reminder
      try {
        if (this.emailService && this.emailTemplateService) {
          const { email, customerName, companyName } = await this.resolveCustomerEmail(customerId);
          if (email) {
            const template = await this.emailTemplateService.findByKey('PLAN_EXPIRY_REMINDER', customerId);
            const rendered = renderEmailTemplate(
              { subject: template?.subject || 'Action Required: Your {{planName}} Plan Expires in {{daysRemaining}} Day(s) – {{companyName}}', body: template?.body || '' },
              {
                customerName,
                planName,
                expiryDate: endDate,
                daysRemaining: String(daysRemaining),
                companyName,
              },
            );

            await this.emailService.sendEmail({
              to: email,
              subject: rendered.subject,
              html: rendered.body,
              text: rendered.body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
              recordType: 'customer',
              recordId: customerId,
              eventType: 'PLAN_EXPIRY_REMINDER',
              templateId: template?.id,
            });
            this.logger.log(`[EMAIL] Plan expiry reminder email sent to customer #${customerId} (${email})`);
          }
        }
      } catch (emailErr: any) {
        this.logger.warn(`[EMAIL] Plan expiry reminder email notice: ${emailErr?.message}`);
      }

      // 3. WhatsApp Plan Expiry Reminder
      try {
        if (this.whatsappService) {
          await this.whatsappService.sendPlanExpiryReminderMessage({
            customerId,
            planName,
            expiryDate: endDate,
            daysRemaining,
          });
          this.logger.log(`[WHATSAPP] Plan expiry reminder WhatsApp sent to customer #${customerId}`);
        }
      } catch (waErr: any) {
        this.logger.warn(`[WHATSAPP] Plan expiry reminder WhatsApp notice: ${waErr?.message}`);
      }

      return pushResult;
    } catch (err: any) {
      this.logger.error(`Error sending subscription expiry notification: ${err?.message}`, err?.stack);
      return null;
    }
  }

  /**
   * Send Tomorrow's Calendar Schedule Reminder
   */
  async sendCalendarReminderNotification(params: {
    recipientType: 'CUSTOMER' | 'EMPLOYEE';
    userId: number;
    customerId: number;
    work: any;
  }) {
    try {
      const { recipientType, userId, customerId, work } = params;
      const workTitle = work.title || 'Scheduled Activity';
      const timeStr = work.scheduledTime ? ` at ${work.scheduledTime}` : '';

      let companyName = 'Customer Workspace';
      if (work.customer) {
        companyName = work.customer.companyName || work.customer.name || 'Customer Workspace';
      }

      const title = `Tomorrow's Schedule: ${workTitle}`;
      const body =
        recipientType === 'CUSTOMER'
          ? `Reminder: You have "${workTitle}" scheduled for tomorrow${timeStr}.`
          : `Reminder: You are scheduled for "${workTitle}" for ${companyName} tomorrow${timeStr}.`;

      return await this.sendPushNotification({
        userId,
        customerId,
        title,
        body,
        type: 'CALENDAR_SCHEDULE_REMINDER',
        data: {
          type: 'CALENDAR',
          workId: String(work.id),
          customerId: String(customerId),
          title: workTitle,
          recipientType,
        },
      });
    } catch (err: any) {
      this.logger.error(`Error sending calendar reminder notification: ${err?.message}`, err?.stack);
      return null;
    }
  }

  /**
   * Send Leave Rejection Notification to Employee
   */
  async sendLeaveRejectionNotification(employeeId: number, leave: any, isHalfDay = false) {
    try {
      const emp = await this.prisma.employee.findUnique({
        where: { id: employeeId },
        select: { userId: true, customerId: true, firstName: true },
      });

      if (!emp || !emp.userId) {
        this.logger.warn(`Cannot send leave rejection notification: employee #${employeeId} has no linked userId`);
        return null;
      }

      const leaveTypeName = leave.leaveType?.name || 'Leave';
      const fromStr = leave.fromDate ? new Date(leave.fromDate).toISOString().split('T')[0] : '';
      const toStr = leave.toDate ? new Date(leave.toDate).toISOString().split('T')[0] : '';
      const dateText = fromStr === toStr ? fromStr : `${fromStr} to ${toStr}`;
      const reasonText = leave.rejectionReason ? ` Reason: ${leave.rejectionReason}` : '';

      const title = isHalfDay ? 'Half-Day Leave Rejected' : 'Leave Request Rejected';
      const body = `Your ${isHalfDay ? 'half-day ' : ''}${leaveTypeName} request for ${dateText} has been rejected.${reasonText}`;

      return await this.sendPushNotification({
        userId: emp.userId,
        customerId: emp.customerId,
        title,
        body,
        type: 'LEAVE_REJECTED',
        data: {
          type: 'LEAVE',
          leaveId: String(leave.id),
          leaveType: leaveTypeName,
          status: 'REJECTED',
          isHalfDay: String(isHalfDay),
          dates: dateText,
        },
      });
    } catch (err: any) {
      this.logger.error(`Error sending leave rejection notification: ${err?.message}`, err?.stack);
      return null;
    }
  }

  /**
   * Send Remote Work Approval/Rejection Notification to Employee
   */
  async sendRemoteWorkNotification(employeeId: number, remoteRequest: any, approved: boolean) {
    try {
      const emp = await this.prisma.employee.findUnique({
        where: { id: employeeId },
        select: { userId: true, customerId: true, firstName: true },
      });

      if (!emp || !emp.userId) {
        this.logger.warn(`Cannot send remote-work notification: employee #${employeeId} has no linked userId`);
        return null;
      }

      const fromStr = remoteRequest.fromDate
        ? new Date(remoteRequest.fromDate).toISOString().split('T')[0]
        : '';
      const toStr = remoteRequest.toDate
        ? new Date(remoteRequest.toDate).toISOString().split('T')[0]
        : '';
      const dateText = fromStr === toStr ? fromStr : `${fromStr} to ${toStr}`;
      const reasonText =
        !approved && remoteRequest.rejectionReason ? ` Reason: ${remoteRequest.rejectionReason}` : '';

      const title = approved ? 'Remote Work Request Approved' : 'Remote Work Request Rejected';
      const body = `Your remote work request for ${dateText} has been ${approved ? 'approved' : 'rejected'}.${reasonText}`;

      return await this.sendPushNotification({
        userId: emp.userId,
        customerId: emp.customerId,
        title,
        body,
        type: approved ? 'REMOTE_WORK_APPROVED' : 'REMOTE_WORK_REJECTED',
        data: {
          type: 'REMOTE_WORK',
          remoteRequestId: String(remoteRequest.id),
          status: approved ? 'APPROVED' : 'REJECTED',
          dates: dateText,
        },
      });
    } catch (err: any) {
      this.logger.error(`Error sending remote-work notification: ${err?.message}`, err?.stack);
      return null;
    }
  }

  /**
   * Send Claim Approval/Rejection Notification to Employee
   */
  async sendClaimNotification(employeeId: number, claim: any, approved: boolean) {
    try {
      const emp = await this.prisma.employee.findUnique({
        where: { id: employeeId },
        select: { userId: true, customerId: true, firstName: true },
      });

      if (!emp || !emp.userId) {
        this.logger.warn(`Cannot send claim notification: employee #${employeeId} has no linked userId`);
        return null;
      }

      const category = claim.category || 'Expense';
      const amountStr =
        claim.approvedAmount != null
          ? `₹${Number(claim.approvedAmount).toLocaleString('en-IN')}`
          : claim.amount != null
            ? `₹${Number(claim.amount).toLocaleString('en-IN')}`
            : '';
      const amountText = amountStr ? ` (${amountStr})` : '';
      const reasonText = !approved && claim.rejectionReason ? ` Reason: ${claim.rejectionReason}` : '';

      const title = approved ? 'Claim Request Approved' : 'Claim Request Rejected';
      const body = `Your ${category} claim request #${claim.id}${amountText} has been ${approved ? 'approved' : 'rejected'}.${reasonText}`;

      return await this.sendPushNotification({
        userId: emp.userId,
        customerId: emp.customerId,
        title,
        body,
        type: approved ? 'CLAIM_APPROVED' : 'CLAIM_REJECTED',
        data: {
          type: 'CLAIM',
          claimId: String(claim.id),
          category,
          status: approved ? 'APPROVED' : 'REJECTED',
        },
      });
    } catch (err: any) {
      this.logger.error(`Error sending claim notification: ${err?.message}`, err?.stack);
      return null;
    }
  }

  /**
   * Send Loan Approval/Rejection Notification to Employee
   */
  async sendLoanNotification(employeeId: number, loan: any, approved: boolean) {
    try {
      const emp = await this.prisma.employee.findUnique({
        where: { id: employeeId },
        select: { userId: true, customerId: true, firstName: true },
      });

      if (!emp || !emp.userId) {
        this.logger.warn(`Cannot send loan notification: employee #${employeeId} has no linked userId`);
        return null;
      }

      const amountStr =
        loan.approvedAmount != null
          ? `₹${Number(loan.approvedAmount).toLocaleString('en-IN')}`
          : loan.loanAmount != null
            ? `₹${Number(loan.loanAmount).toLocaleString('en-IN')}`
            : '';
      const amountText = amountStr ? ` of ${amountStr}` : '';
      const reasonText = !approved && loan.rejectionReason ? ` Reason: ${loan.rejectionReason}` : '';

      const title = approved ? 'Loan Request Approved' : 'Loan Request Rejected';
      const body = `Your loan request #${loan.id}${amountText} has been ${approved ? 'approved' : 'rejected'}.${reasonText}`;

      return await this.sendPushNotification({
        userId: emp.userId,
        customerId: emp.customerId,
        title,
        body,
        type: approved ? 'LOAN_APPROVED' : 'LOAN_REJECTED',
        data: {
          type: 'LOAN',
          loanId: String(loan.id),
          status: approved ? 'APPROVED' : 'REJECTED',
        },
      });
    } catch (err: any) {
      this.logger.error(`Error sending loan notification: ${err?.message}`, err?.stack);
      return null;
    }
  }

  /**
   * Send Influencer Application Approval/Rejection Notification to the Influencer user
   *
   * Influencers have their own user account (userId field on the Influencer record).
   * We use it directly so the notification lands on the correct device.
   */
  async sendInfluencerApplicationNotification(influencer: any, approved: boolean) {
    try {
      if (!influencer.userId) {
        this.logger.warn(`Cannot send influencer notification: influencer #${influencer.id} has no linked userId`);
        return null;
      }

      const name = influencer.name || 'Creator';
      const reasonText =
        !approved && influencer.rejectionReason ? ` Reason: ${influencer.rejectionReason}` : '';

      const title = approved ? 'Application Approved! 🎉' : 'Application Status Update';
      const body = approved
        ? `Congratulations ${name}! Your influencer application has been approved. You are now live on the platform.`
        : `Your influencer application has been reviewed and rejected.${reasonText}`;

      return await this.sendPushNotification({
        userId: influencer.userId,
        title,
        body,
        type: approved ? 'INFLUENCER_APPROVED' : 'INFLUENCER_REJECTED',
        data: {
          type: 'INFLUENCER',
          influencerId: String(influencer.id),
          status: approved ? 'APPROVED' : 'REJECTED',
        },
      });
    } catch (err: any) {
      this.logger.error(`Error sending influencer application notification: ${err?.message}`, err?.stack);
      return null;
    }
  }

  /**
   * Send Admin Offer Notification to targeted customer(s) or employee(s), or schedule for future delivery.
   */
  async sendAdminOfferNotification(dto: AdminOfferNotificationDto, adminUserId?: number) {
    if (!dto.title || !dto.title.trim()) {
      throw new BadRequestException('Notification title is required.');
    }
    if (!dto.message || !dto.message.trim()) {
      throw new BadRequestException('Notification message is required.');
    }

    // CTA Button validation: if showCta is enabled, button text is required
    if (dto.showCta) {
      if (!dto.ctaText || !dto.ctaText.trim()) {
        throw new BadRequestException('Button text is required when CTA button is enabled.');
      }
      if (dto.ctaActionType === 'WEB_URL' && dto.ctaActionValue) {
        try {
          const parsed = new URL(dto.ctaActionValue.trim());
          if (!['http:', 'https:'].includes(parsed.protocol)) {
            throw new Error('Invalid protocol');
          }
        } catch (_) {
          throw new BadRequestException('Please provide a valid web URL (e.g. https://example.com)');
        }
      }
    }

    const isScheduled = dto.scheduledAt && new Date(dto.scheduledAt).getTime() > Date.now();
    const targetType = (dto.targetType || 'CUSTOMERS').toUpperCase();
    const audience = (dto.audience || (dto.customerId ? 'SPECIFIC' : 'ALL')).toUpperCase();
    let specificIds: number[] = [];
    if (Array.isArray(dto.targetIds) && dto.targetIds.length > 0) {
      specificIds = dto.targetIds.map(Number).filter((n) => !isNaN(n) && n > 0);
    } else if (dto.customerId) {
      specificIds = [Number(dto.customerId)];
    }

    if (dto.saveAsDraft) {
      const campaign = await this.prisma.notificationCampaign.create({
        data: {
          title: dto.title.trim(),
          message: dto.message.trim(),
          notificationType: 'OFFER',
          targetType,
          audience,
          targetIds: specificIds.length > 0 ? specificIds : null,
          imageUrl: dto.imageUrl?.trim() || null,
          showCta: Boolean(dto.showCta),
          ctaText: dto.showCta ? dto.ctaText?.trim() || null : null,
          ctaActionType: dto.showCta ? (dto.ctaActionType || 'DEEP_LINK').toUpperCase() : null,
          ctaActionValue: dto.showCta ? (dto.ctaActionValue?.trim() || dto.deepLink?.trim() || null) : null,
          status: 'DRAFT',
          createdById: adminUserId ? Number(adminUserId) : null,
        },
      });
      return {
        success: true,
        status: 'DRAFT',
        campaignId: campaign.id,
        message: 'Campaign saved as a draft. It has not been sent.',
      };
    }

    // If future scheduled delivery is requested, save as SCHEDULED campaign
    if (isScheduled) {
      const scheduledDate = new Date(dto.scheduledAt!);
      const campaign = await this.prisma.notificationCampaign.create({
        data: {
          title: dto.title.trim(),
          message: dto.message.trim(),
          notificationType: 'OFFER',
          targetType,
          audience,
          targetIds: specificIds.length > 0 ? specificIds : null,
          imageUrl: dto.imageUrl?.trim() || null,
          showCta: Boolean(dto.showCta),
          ctaText: dto.showCta ? dto.ctaText?.trim() || null : null,
          ctaActionType: dto.showCta ? (dto.ctaActionType || 'DEEP_LINK').toUpperCase() : null,
          ctaActionValue: dto.showCta ? (dto.ctaActionValue?.trim() || dto.deepLink?.trim() || null) : null,
          scheduledAt: scheduledDate,
          status: 'SCHEDULED',
          createdById: adminUserId ? Number(adminUserId) : null,
        },
      });

      this.logger.log(
        `[OFFER_CAMPAIGN_SCHEDULED] Campaign #${campaign.id} "${dto.title}" scheduled for ${scheduledDate.toISOString()} (Target: ${targetType}, Audience: ${audience})`,
      );

      return {
        success: true,
        status: 'SCHEDULED',
        campaignId: campaign.id,
        scheduledAt: campaign.scheduledAt,
        message: `Offer notification successfully scheduled for ${scheduledDate.toLocaleString()}.`,
      };
    }

    // Immediate dispatch
    return this.dispatchOfferNotification(dto, adminUserId);
  }

  /**
   * Core dispatcher that sends rich offer notifications and creates DB in-app history
   */
  async dispatchOfferNotification(
    dto: AdminOfferNotificationDto,
    adminUserId?: number,
    existingCampaignId?: number,
  ) {
    const targetType = (dto.targetType || 'CUSTOMERS').toUpperCase();
    const audience = (dto.audience || (dto.customerId ? 'SPECIFIC' : 'ALL')).toUpperCase();
    let specificIds: number[] = [];
    if (Array.isArray(dto.targetIds) && dto.targetIds.length > 0) {
      specificIds = dto.targetIds.map(Number).filter((n) => !isNaN(n) && n > 0);
    } else if (dto.customerId) {
      specificIds = [Number(dto.customerId)];
    }

    const recipientPairs: { customerId: number; userId: number }[] = [];

    if (targetType === 'EMPLOYEES') {
      const whereClause: any = {
        status: 'ACTIVE',
        userId: { not: null },
      };
      if (audience === 'SPECIFIC' && specificIds.length > 0) {
        whereClause.id = { in: specificIds };
      }

      const employees = await this.prisma.employee.findMany({
        where: whereClause,
        select: {
          id: true,
          firstName: true,
          lastName: true,
          customerId: true,
          userId: true,
        },
      });

      for (const emp of employees) {
        if (emp.userId) {
          recipientPairs.push({
            customerId: emp.customerId,
            userId: emp.userId,
          });
        }
      }
    } else {
      // Default: CUSTOMERS
      const whereClause: any = {
        deletedAt: null,
        isActive: true,
      };
      if (audience === 'SPECIFIC' && specificIds.length > 0) {
        whereClause.id = { in: specificIds };
      }

      const customers = await this.prisma.customer.findMany({
        where: whereClause,
        select: {
          id: true,
          name: true,
          users: {
            where: { deletedAt: null, isActive: true },
            select: { id: true },
          },
        },
      });

      for (const cust of customers) {
        for (const u of cust.users) {
          recipientPairs.push({
            customerId: cust.id,
            userId: u.id,
          });
        }
      }
    }

    if (recipientPairs.length === 0) {
      if (existingCampaignId) {
        await this.prisma.notificationCampaign.update({
          where: { id: existingCampaignId },
          data: { status: 'FAILED', recipientCount: 0, sentCount: 0, failedCount: 0 },
        });
      }
      return {
        success: true,
        totalTargeted: 0,
        sentCount: 0,
        failedCount: 0,
        message: `No active recipients found for target ${targetType} (${audience}).`,
      };
    }

    // Keep the stable S3 reference in campaign storage, but send a fresh
    // presigned URL so private-bucket images are accessible to FCM clients.
    const storedImageUrl = dto.imageUrl?.trim();
    const deliveryImageUrl =
      storedImageUrl && this.s3Service
        ? (await this.s3Service.getPresignedUrl(storedImageUrl, 604800)) ||
          storedImageUrl
        : storedImageUrl;

    // Build payload
    const payloadData: Record<string, string> = {
      type: 'OFFER',
      title: dto.title.trim(),
      body: dto.message.trim(),
      message: dto.message.trim(),
    };
    if (deliveryImageUrl) {
      payloadData.imageUrl = deliveryImageUrl;
    }
    if (dto.showCta) {
      payloadData.showCta = 'true';
      if (dto.ctaText?.trim()) payloadData.ctaText = dto.ctaText.trim();
      if (dto.ctaActionType) payloadData.ctaActionType = (dto.ctaActionType || 'DEEP_LINK').toUpperCase();
      const actionVal = dto.ctaActionValue?.trim() || dto.deepLink?.trim();
      if (actionVal) {
        payloadData.ctaActionValue = actionVal;
        if (dto.ctaActionType === 'DEEP_LINK' || (!dto.ctaActionType && actionVal.startsWith('/'))) {
          payloadData.route = actionVal;
        }
      }
    } else {
      payloadData.showCta = 'false';
    }
    if (dto.offerCode?.trim()) {
      payloadData.offerCode = dto.offerCode.trim();
    }

    // 1. Create in-app Notification records for all recipients
    const uniqueRecipientMap = new Map<string, { customerId: number; userId: number }>();
    for (const r of recipientPairs) {
      uniqueRecipientMap.set(`${r.customerId}_${r.userId}`, r);
    }
    const deduplicatedRecipients = Array.from(uniqueRecipientMap.values());

    const inAppNotifications = deduplicatedRecipients.map((r) => ({
      customerId: r.customerId,
      userId: r.userId,
      title: dto.title.trim(),
      message: dto.message.trim(),
      type: 'ADMIN_OFFER',
      data: payloadData as any,
      isRead: false,
    }));

    await this.prisma.notification.createMany({
      data: inAppNotifications,
    });

    // 2. Fetch active FCM device tokens for all recipient userIds
    const recipientUserIds = deduplicatedRecipients.map((r) => r.userId);
    const deviceRecords = await this.prisma.userDeviceToken.findMany({
      where: {
        userId: { in: recipientUserIds },
        isActive: true,
      },
      select: { token: true },
    });
    const tokens = Array.from(new Set(deviceRecords.map((d) => d.token.trim()).filter((t) => t.length > 0)));

    let fcmResult: FcmSendResult = {
      successCount: 0,
      failureCount: 0,
      invalidTokens: [],
      messageIds: [],
    };

    if (tokens.length > 0) {
      this.logger.log(
        `[OFFER_PUSH] Dispatching rich offer push to ${tokens.length} active device(s) across ${deduplicatedRecipients.length} user(s)...`,
      );
      fcmResult = await this.fcmService.sendMulticast(
        tokens,
        dto.title.trim(),
        dto.message.trim(),
        payloadData,
        { notificationType: 'OFFER' },
      );
    } else {
      this.logger.warn(
        `[OFFER_PUSH] No active device tokens found for ${deduplicatedRecipients.length} recipients. In-app notifications stored.`,
      );
    }

    // 3. Clean up invalid tokens
    if (fcmResult.invalidTokens && fcmResult.invalidTokens.length > 0) {
      await this.prisma.userDeviceToken.updateMany({
        where: { token: { in: fcmResult.invalidTokens } },
        data: { isActive: false, updatedAt: new Date() },
      });
      this.logger.log(`Cleaned up ${fcmResult.invalidTokens.length} invalid FCM token(s).`);
    }

    // 4. Update or Create NotificationCampaign record
    let campaignId = existingCampaignId;
    if (campaignId) {
      await this.prisma.notificationCampaign.update({
        where: { id: campaignId },
        data: {
          status: 'SENT',
          recipientCount: deduplicatedRecipients.length,
          sentCount: fcmResult.successCount,
          failedCount: fcmResult.failureCount,
        },
      });
    } else {
      const createdCampaign = await this.prisma.notificationCampaign.create({
        data: {
          title: dto.title.trim(),
          message: dto.message.trim(),
          notificationType: 'OFFER',
          targetType,
          audience,
          targetIds: specificIds.length > 0 ? specificIds : null,
          imageUrl: dto.imageUrl?.trim() || null,
          showCta: Boolean(dto.showCta),
          ctaText: dto.showCta ? dto.ctaText?.trim() || null : null,
          ctaActionType: dto.showCta ? (dto.ctaActionType || 'DEEP_LINK').toUpperCase() : null,
          ctaActionValue: dto.showCta ? (dto.ctaActionValue?.trim() || dto.deepLink?.trim() || null) : null,
          status: 'SENT',
          recipientCount: deduplicatedRecipients.length,
          sentCount: fcmResult.successCount,
          failedCount: fcmResult.failureCount,
          createdById: adminUserId ? Number(adminUserId) : null,
        },
      });
      campaignId = createdCampaign.id;
    }

    this.logger.log(
      `[OFFER_CAMPAIGN_COMPLETE] Campaign #${campaignId} dispatched: ${fcmResult.successCount} sent, ${fcmResult.failureCount} failed, ${deduplicatedRecipients.length} in-app recipients`,
    );

    return {
      success: true,
      campaignId,
      totalTargeted: deduplicatedRecipients.length,
      activeDevices: tokens.length,
      sentCount: fcmResult.successCount,
      failedCount: fcmResult.failureCount,
      message: `Offer notification successfully sent to ${deduplicatedRecipients.length} recipient(s) (${fcmResult.successCount} push delivered).`,
    };
  }

  /**
   * Get paginated offer campaigns history for Admin
   */
  async getOfferCampaigns(page = 1, limit = 20, search?: string, status?: string) {
    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.max(1, Math.min(100, Number(limit) || 20));
    const skip = (pageNum - 1) * limitNum;
    const where: any = {};
    if (status && status.toUpperCase() !== 'ALL') where.status = status.toUpperCase();
    if (search?.trim()) where.title = { contains: search.trim(), mode: 'insensitive' };

    const [storedItems, total] = await Promise.all([
      this.prisma.notificationCampaign.findMany({
        where,
        skip,
        take: limitNum,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.notificationCampaign.count({ where }),
    ]);

    const items = await Promise.all(
      storedItems.map(async (item) => ({
        ...item,
        imageUrl:
          item.imageUrl && this.s3Service
            ? (await this.s3Service.getPresignedUrl(item.imageUrl, 604800)) ||
              item.imageUrl
            : item.imageUrl,
      })),
    );

    return {
      items,
      pagination: {
        page: pageNum,
        pageSize: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    };
  }

  /**
   * Resend an existing offer campaign as a NEW broadcast.
   * Loads stored campaign configuration and reuses sendAdminOfferNotification.
   * Does not modify the original campaign record.
   */
  async resendOfferCampaign(campaignId: number, adminUserId?: number) {
    const id = Number(campaignId);
    if (!id || Number.isNaN(id)) {
      throw new BadRequestException('A valid campaign ID is required.');
    }

    const campaign = await this.prisma.notificationCampaign.findUnique({
      where: { id },
    });
    if (!campaign) {
      throw new NotFoundException('Offer notification campaign not found');
    }

    const rawIds = campaign.targetIds;
    const targetIds = Array.isArray(rawIds)
      ? rawIds.map(Number).filter((n) => !Number.isNaN(n) && n > 0)
      : undefined;

    const dto: AdminOfferNotificationDto = {
      title: campaign.title,
      message: campaign.message,
      targetType: campaign.targetType,
      audience: campaign.audience,
      targetIds: targetIds && targetIds.length > 0 ? targetIds : undefined,
      imageUrl: campaign.imageUrl || undefined,
      showCta: Boolean(campaign.showCta),
      ctaText: campaign.ctaText || undefined,
      ctaActionType: campaign.ctaActionType || undefined,
      ctaActionValue: campaign.ctaActionValue || undefined,
    };

    return this.sendAdminOfferNotification(dto, adminUserId);
  }

  /**
   * Delete offer campaign history records by ID.
   * Follows existing in-app notification delete semantics (hard delete of the history row).
   * Does not modify FCM delivery or recipient in-app notifications.
   */
  async deleteOfferCampaigns(ids: number[]) {
    const uniqueIds = Array.from(
      new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)),
    );

    if (uniqueIds.length === 0) {
      throw new BadRequestException('At least one valid campaign ID is required.');
    }

    const existing = await this.prisma.notificationCampaign.findMany({
      where: { id: { in: uniqueIds } },
      select: { id: true },
    });
    const foundIds = existing.map((item) => item.id);
    const failedIds = uniqueIds.filter((id) => !foundIds.includes(id));

    if (foundIds.length > 0) {
      await this.prisma.notificationCampaign.deleteMany({
        where: { id: { in: foundIds } },
      });
    }

    const success = failedIds.length === 0;
    return {
      success,
      deletedCount: foundIds.length,
      requestedCount: uniqueIds.length,
      failedIds,
      message: success
        ? `Deleted ${foundIds.length} offer notification campaign(s).`
        : `Deleted ${foundIds.length} of ${uniqueIds.length} campaign(s). ${failedIds.length} not found.`,
    };
  }

  /**
   * Process all pending scheduled notifications (triggered by scheduler)
   */
  async getOfferCampaignSummary() {
    const statuses = ['SENT', 'SCHEDULED', 'DRAFT', 'FAILED', 'CANCELLED'] as const;
    const counts = await Promise.all(statuses.map((status) => this.prisma.notificationCampaign.count({ where: { status } })));
    const total = counts.reduce((sum, count) => sum + count, 0);
    return {
      total,
      sent: counts[0],
      scheduled: counts[1],
      draft: counts[2],
      failed: counts[3],
      cancelled: counts[4],
    };
  }

  async cancelOfferCampaign(campaignId: number) {
    const id = Number(campaignId);
    if (!id || Number.isNaN(id)) throw new BadRequestException('A valid campaign ID is required.');
    const campaign = await this.prisma.notificationCampaign.findUnique({ where: { id } });
    if (!campaign) throw new NotFoundException('Offer notification campaign not found');
    if (!['SCHEDULED', 'DRAFT'].includes(campaign.status)) {
      throw new BadRequestException(`A ${campaign.status.toLowerCase()} campaign cannot be cancelled.`);
    }
    const updated = await this.prisma.notificationCampaign.update({ where: { id }, data: { status: 'CANCELLED' } });
    return { success: true, campaignId: updated.id, status: updated.status, message: 'Campaign cancelled. It will not be sent.' };
  }

  async deleteOfferDeliveryHistory(id: string, customerId: number | string | undefined) {
    const numericId = Number(id);
    if (!Number.isInteger(numericId) || numericId <= 0) throw new BadRequestException('Invalid notification ID');
    const where: any = { id: numericId, type: 'ADMIN_OFFER' };
    const tenantId = Number(customerId);
    if (Number.isInteger(tenantId) && tenantId > 0) where.customerId = tenantId;
    const result = await this.prisma.notification.deleteMany({ where });
    if (!result.count) throw new NotFoundException('Notification not found');
    return { deleted: true };
  }

  async listOfferDeliveryHistory(
    customerId: number | string | undefined,
    query: { page?: number; limit?: number; search?: string; status?: string; from?: string; to?: string } = {},
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    const where: any = { type: 'ADMIN_OFFER' };
    const tenantId = Number(customerId);
    if (!Number.isNaN(tenantId) && tenantId > 0) where.customerId = tenantId;
    if (query.search?.trim()) {
      where.OR = [
        { title: { contains: query.search.trim(), mode: 'insensitive' } },
        { message: { contains: query.search.trim(), mode: 'insensitive' } },
      ];
    }
    if (query.status === 'READ') where.isRead = true;
    if (query.status === 'UNREAD') where.isRead = false;
    const createdAt: { gte?: Date; lte?: Date } = {};
    if (query.from) {
      const from = new Date(query.from);
      if (!Number.isNaN(from.getTime())) createdAt.gte = from;
    }
    if (query.to) {
      const to = new Date(query.to);
      if (!Number.isNaN(to.getTime())) createdAt.lte = to;
    }
    if (createdAt.gte || createdAt.lte) where.createdAt = createdAt;
    const [rows, total] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: { user: { select: { id: true, firstName: true, lastName: true, email: true } } },
      }),
      this.prisma.notification.count({ where }),
    ]);
    return {
      items: rows.map((row) => ({
        id: row.id,
        campaignTitle: row.title,
        message: row.message,
        imageUrl: (row.data as any)?.imageUrl || null,
        recipient: `${row.user?.firstName || ''} ${row.user?.lastName || ''}`.trim() || row.user?.email || `User ${row.userId}`,
        channel: 'IN_APP',
        pushStatus: 'ACCEPTED_SEPARATELY',
        status: row.isRead ? 'READ' : 'STORED',
        sentAt: row.createdAt,
        deliveredAt: null,
        failureReason: null,
      })),
      pagination: { page, pageSize: limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  async processScheduledCampaigns(): Promise<number> {
    const now = new Date();
    const scheduled = await this.prisma.notificationCampaign.findMany({
      where: {
        status: 'SCHEDULED',
        scheduledAt: { lte: now },
      },
    });

    if (scheduled.length === 0) return 0;

    let processedCount = 0;
    for (const campaign of scheduled) {
      try {
        const dto: AdminOfferNotificationDto = {
          title: campaign.title,
          message: campaign.message,
          targetType: campaign.targetType,
          audience: campaign.audience,
          targetIds: Array.isArray(campaign.targetIds) ? (campaign.targetIds as number[]) : undefined,
          imageUrl: campaign.imageUrl || undefined,
          showCta: campaign.showCta,
          ctaText: campaign.ctaText || undefined,
          ctaActionType: campaign.ctaActionType || undefined,
          ctaActionValue: campaign.ctaActionValue || undefined,
        };

        await this.dispatchOfferNotification(dto, campaign.createdById || undefined, campaign.id);
        processedCount++;
      } catch (err: any) {
        this.logger.error(`Failed to process scheduled campaign #${campaign.id}: ${err?.message}`, err?.stack);
        await this.prisma.notificationCampaign.update({
          where: { id: campaign.id },
          data: { status: 'FAILED' },
        });
      }
    }

    return processedCount;
  }

  /**
   * Send Customer Registration Welcome Notification
   * Triggers after customer account is committed in the database.
   * Creates in-app DB notification and dispatches FCM push to all valid customer devices.
   */
  async sendCustomerWelcomeNotification(params: {
    customerId: number;
    userId?: number;
    customerName?: string;
  }) {
    const { customerId } = params;
    let targetUserId = params.userId;

    this.logger.log(`[WELCOME] Customer created: ${params.customerName || 'Customer'}`);
    this.logger.log(`[WELCOME] Customer ID: ${customerId}`);
    this.logger.log(`[FCM] Notification recipient customerId: ${customerId}`);

    try {
      // 1. Resolve userId if not explicitly provided
      if (!targetUserId) {
        const firstUser = await this.prisma.user.findFirst({
          where: { customerId, deletedAt: null },
          select: { id: true },
        });
        if (firstUser) {
          targetUserId = firstUser.id;
        }
      }

      if (!targetUserId) {
        this.logger.warn(
          `[NOTIFICATION] No active user found for customerId=${customerId} to link welcome notification.`,
        );
        return null;
      }

      // 2. Idempotency Check: prevent duplicate welcome notifications for same customer
      const existingNotif = await this.prisma.notification.findFirst({
        where: {
          customerId,
          type: { in: ['WELCOME', 'CUSTOMER_WELCOME'] },
        },
      });

      const title = 'Welcome to QuikBoom! 🎉';
      const body = 'Your account has been created successfully. Welcome to QuikBoom!';
      const payloadData: Record<string, string> = {
        type: 'WELCOME',
        customerId: String(customerId),
      };

      let dbNotification = existingNotif;
      if (!dbNotification) {
        dbNotification = await this.prisma.notification.create({
          data: {
            customerId,
            userId: targetUserId,
            title,
            message: body,
            type: 'WELCOME',
            isRead: false,
            data: payloadData as any,
          },
        });
      } else {
        this.logger.log(
          `[NOTIFICATION] Welcome notification already exists for customerId=${customerId}. Skipping DB duplicate.`,
        );
      }

      this.logger.log(`[NOTIFICATION] WELCOME created`);
      this.logger.log(`[FCM] Customer ID found`);

      // 3. Find active device tokens for the customer and target user
      this.logger.log(`[WELCOME] Looking for FCM tokens...`);
      this.logger.log(`[FCM] Customer token lookup started`);
      this.logger.log(`[FCM] Customer ID: ${customerId}`);
      const deviceRecords = await this.prisma.userDeviceToken.findMany({
        where: {
          isActive: true,
          OR: [
            { userId: targetUserId },
            { user: { customerId: Number(customerId), deletedAt: null } },
          ],
        },
        select: { token: true },
      });

      const rawTokens = deviceRecords.map((d) => d.token.trim()).filter((t) => t.length > 0);
      const tokens = Array.from(new Set(rawTokens));
      const tokenFound = tokens.length > 0;

      this.logger.log(`[FCM] Token found: ${tokenFound ? 'YES' : 'NO'}`);
      this.logger.log(`[FCM] Number of active tokens: ${tokens.length}`);

      let fcmSent = false;
      let fcmResult: any = null;

      if (tokens.length === 0) {
        this.logger.log(`[FCM] No active device tokens found for customer ${customerId}`);
        this.logger.log(`[WELCOME] Notification completed`);
      } else {
        this.logger.log(`[FCM] Device token found`);
        const maskedTokens = tokens.map((t) => (t.length > 8 ? `****${t.slice(-4)}` : '****'));
        this.logger.log(`[FCM] Active token suffix: ${maskedTokens.join(', ')}`);
        this.logger.log(`[WELCOME] FCM tokens found: ${tokens.length}`);
        this.logger.log(`[WELCOME] Calling FCM service...`);

        // 4. Send FCM Push Notification to all active customer devices
        const fcmPayload: Record<string, string> = {
          ...payloadData,
          notificationId: dbNotification ? String(dbNotification.id) : '',
        };

        fcmResult = await this.fcmService.sendMulticast(tokens, title, body, fcmPayload, {
          customerId,
          notificationType: 'WELCOME',
        });

        this.logger.log(
          `[WELCOME] FCM response: successCount=${fcmResult.successCount}, failureCount=${fcmResult.failureCount}`,
        );

        if (fcmResult.successCount > 0) {
          fcmSent = true;
        }

        // 5. Clean up any invalid or expired tokens
        if (fcmResult.invalidTokens.length > 0) {
          await this.prisma.userDeviceToken.updateMany({
            where: { token: { in: fcmResult.invalidTokens } },
            data: { isActive: false, updatedAt: new Date() },
          });
          this.logger.log(
            `[FCM] Cleaned up ${fcmResult.invalidTokens.length} invalid FCM token(s).`,
          );
        }

        this.logger.log(`[WELCOME] Notification completed`);
      }

      // WhatsApp Customer Welcome Message (independent of FCM, non-blocking)
      try {
        if (this.whatsappService) {
          await this.whatsappService.sendCustomerWelcomeMessage({
            customerId,
            customerName: params.customerName,
            notificationId: dbNotification?.id,
          });
        }
      } catch (waErr: any) {
        this.logger.warn(`[WHATSAPP] Customer welcome message notice: ${waErr?.message}`);
      }

      // 5b. Email Customer Welcome (independent of FCM & WhatsApp, non-blocking)
      try {
        if (this.emailService && this.emailTemplateService) {
          const { email, customerName, companyName } = await this.resolveCustomerEmail(customerId);
          if (email) {
            const template = await this.emailTemplateService.findByKey('CUSTOMER_WELCOME', customerId);
            const rendered = renderEmailTemplate(
              { subject: template?.subject || 'Welcome to {{companyName}}!', body: template?.body || '' },
              {
                customerName: params.customerName || customerName,
                companyName,
                contactEmail: email,
                supportPhone: 'Support Desk',
                email,
              },
            );

            await this.emailService.sendEmail({
              to: email,
              subject: rendered.subject,
              html: rendered.body,
              text: rendered.body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
              recordType: 'customer',
              recordId: customerId,
              eventType: 'CUSTOMER_WELCOME',
              templateId: template?.id,
            });
            this.logger.log(`[EMAIL] Welcome email sent to customer #${customerId} (${email})`);
          }
        }
      } catch (emailErr: any) {
        this.logger.warn(`[EMAIL] Customer welcome email notice: ${emailErr?.message}`);
      }

      // 6. Non-blocking Notification to Super Admins / Platform Admins
      this.notifyAdmins({
        title: 'New Customer Registered',
        body: `A new customer account has been created successfully.`,
        type: 'CUSTOMER_REGISTERED',
        data: {
          type: 'CUSTOMER_REGISTERED',
          customerId: String(customerId),
          route: '/customers',
        },
      }).catch((adminErr) =>
        this.logger.warn(`Failed notifying admins of customer registration: ${adminErr?.message}`),
      );

      return {
        notification: dbNotification,
        fcmSent,
        result: fcmResult,
        reason: tokens.length === 0 ? 'NO_DEVICE_TOKEN' : undefined,
      };
    } catch (err: any) {
      this.logger.error(`[FCM] Send failed:\n${err?.message}`);
      return null;
    }
  }

  /**
   * Notify the BPO assigned to a lead when a field visit is completed.
   */
  async sendVisitCompletedNotification(params: {
    customerId: number;
    visitId: number;
    leadId?: number | null;
    visitorName?: string | null;
    leadName?: string | null;
  }) {
    const { customerId, visitId, leadId, visitorName, leadName } = params;
    try {
      const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
      const duplicate = await this.prisma.notification.findFirst({
        where: {
          customerId,
          type: 'VISIT_COMPLETED',
          createdAt: { gte: fifteenMinutesAgo },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (duplicate) {
        const data = (duplicate.data as any) || {};
        if (String(data.visitId) === String(visitId)) {
          return { skippedDuplicate: true };
        }
      }

      let targetUserId: number | null = null;
      let resolvedLeadName = (leadName || '').trim();

      if (leadId) {
        const lead = await this.prisma.lead.findFirst({
          where: { id: Number(leadId), customerId, deletedAt: null },
          select: {
            id: true,
            assignedToId: true,
            createdById: true,
            firstName: true,
            lastName: true,
            companyName: true,
            title: true,
          },
        });
        if (lead) {
          targetUserId = lead.assignedToId ? Number(lead.assignedToId) : null;
          if (!targetUserId && lead.createdById) {
            targetUserId = Number(lead.createdById);
          }
          if (!resolvedLeadName) {
            const fullName = `${lead.firstName || ''} ${lead.lastName || ''}`.trim();
            resolvedLeadName = fullName || lead.companyName || lead.title || `Lead #${lead.id}`;
          }
        }
      }

      if (!targetUserId) {
        this.logger.warn(
          `[FCM] Visit completed notification skipped — no BPO user for visitId=${visitId}, leadId=${leadId ?? 'none'}`,
        );
        return null;
      }

      const visitorLabel = (visitorName || '').trim() || 'Field Sales Executive';
      const title = 'Visit Completed';
      const body = `${visitorLabel} completed the visit for ${resolvedLeadName || 'the lead'}.`;

      return await this.sendPushNotification({
        userId: targetUserId,
        customerId,
        title,
        body,
        type: 'VISIT_COMPLETED',
        data: {
          type: 'VISIT_COMPLETED',
          visitId: String(visitId),
          leadId: leadId ? String(leadId) : '',
          leadName: resolvedLeadName,
          fieldSalesExecutiveName: visitorLabel,
          visitorName: visitorLabel,
        },
      });
    } catch (err: any) {
      this.logger.warn(`[FCM] Visit completed notification failed: ${err?.message}`);
      return null;
    }
  }

  private async resolveBpoUserIdForCustomer(customerId: number): Promise<number | null> {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        assignedEmployeeId: true,
        assignedEmployeeRel: { select: { userId: true } },
        originLead: {
          select: { assignedToId: true, createdById: true },
        },
      },
    });
    if (!customer) {
      return null;
    }

    const fromLead = customer.originLead?.assignedToId
      ? Number(customer.originLead.assignedToId)
      : null;
    if (fromLead) {
      return fromLead;
    }
    if (customer.assignedEmployeeRel?.userId) {
      return Number(customer.assignedEmployeeRel.userId);
    }
    if (customer.originLead?.createdById) {
      return Number(customer.originLead.createdById);
    }
    return null;
  }

  /**
   * Notify the relevant BPO when a customer successfully purchases a plan.
   */
  async sendPlanPurchaseBpoNotification(params: {
    customerId: number;
    subscriptionId: number;
    planId: number;
    planName: string;
    paymentId?: string | number;
    purchaseAmount?: number;
  }) {
    const { customerId, subscriptionId, planId, planName, paymentId, purchaseAmount } = params;
    try {
      const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
      const recent = await this.prisma.notification.findMany({
        where: {
          customerId,
          type: 'PLAN_PURCHASE_BPO',
          createdAt: { gte: fifteenMinutesAgo },
        },
        orderBy: { createdAt: 'desc' },
        take: 5,
      });
      const isDuplicate = recent.some((n) => {
        const data = (n.data as any) || {};
        if (paymentId && data.paymentId && String(data.paymentId) === String(paymentId)) {
          return true;
        }
        return (
          String(data.subscriptionId) === String(subscriptionId) &&
          String(data.planId) === String(planId)
        );
      });
      if (isDuplicate) {
        return { skippedDuplicate: true };
      }

      const targetUserId = await this.resolveBpoUserIdForCustomer(customerId);
      if (!targetUserId) {
        this.logger.warn(
          `[FCM] Plan purchase BPO notification skipped — no assigned BPO for customerId=${customerId}`,
        );
        return null;
      }

      const customer = await this.prisma.customer.findUnique({
        where: { id: customerId },
        select: { name: true, companyName: true },
      });
      const customerLabel = customer?.companyName || customer?.name || `Customer #${customerId}`;
      const title = 'Plan Purchased';
      const amountSuffix =
        purchaseAmount != null && purchaseAmount > 0 ? ` (₹${Math.round(purchaseAmount)})` : '';
      const body = `${customerLabel} purchased ${planName}${amountSuffix}.`;

      return await this.sendPushNotification({
        userId: targetUserId,
        customerId,
        title,
        body,
        type: 'PLAN_PURCHASE_BPO',
        data: {
          type: 'PLAN_PURCHASE_BPO',
          customerId: String(customerId),
          subscriptionId: String(subscriptionId),
          planId: String(planId),
          planName,
          paymentId: paymentId ? String(paymentId) : '',
        },
      });
    } catch (err: any) {
      this.logger.warn(`[FCM] Plan purchase BPO notification failed: ${err?.message}`);
      return null;
    }
  }

  /**
   * Send Plan Purchase Success Notification
   * Triggers after payment verification succeeds and subscription is activated (ACTIVE).
   * Creates in-app DB notification and dispatches FCM push to all valid customer devices.
   */
  async sendPlanPurchaseSuccessNotification(params: {
    customerId: number;
    userId?: number;
    subscriptionId: number;
    planId: number;
    planName: string;
    paymentId?: string | number;
  }) {
    const { customerId, subscriptionId, planId, planName, paymentId } = params;
    let targetUserId = params.userId;

    this.logger.log(`[PLAN] Payment verified: ${paymentId || 'N/A'}`);
    this.logger.log(`[PLAN] Subscription ID: ${subscriptionId}`);
    this.logger.log(`[PLAN] Subscription activated: ${subscriptionId}`);
    this.logger.log(`[PLAN] Customer ID: ${customerId}`);
    this.logger.log(`[PLAN] Plan status: ACTIVE`);
    this.logger.log(`[PLAN] Triggering plan activation notification`);
    this.logger.log(`[FCM] Notification recipient customerId: ${customerId}`);

    try {
      // 1. Resolve userId if not explicitly provided
      if (!targetUserId) {
        const firstUser = await this.prisma.user.findFirst({
          where: { customerId, deletedAt: null, employee: null },
          select: { id: true },
        });
        if (firstUser) {
          targetUserId = firstUser.id;
        }
      }

      if (!targetUserId) {
        this.logger.warn(
          `[NOTIFICATION] No active user found for customerId=${customerId} to link plan purchase notification.`,
        );
        return null;
      }

      // 2. Idempotency Check: Prevent duplicate notifications within 15 minutes for the same payment or subscription
      const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
      const recentNotifs = await this.prisma.notification.findMany({
        where: {
          customerId,
          type: 'PLAN_PURCHASE_SUCCESS',
          createdAt: { gte: fifteenMinutesAgo },
        },
        orderBy: { createdAt: 'desc' },
        take: 5,
      });

      // A webhook retried hours later must not notify again for the same payment.
      const samePayment = paymentId
        ? await this.prisma.notification.findFirst({
            where: { customerId, type: 'PLAN_PURCHASE_SUCCESS', data: { path: ['paymentId'], equals: String(paymentId) } },
          })
        : null;
      if (samePayment) {
        return { notification: samePayment, fcmSent: true, skippedDuplicate: true };
      }

      const isDuplicate = recentNotifs.some((n) => {
        const data = (n.data as any) || {};
        if (paymentId && data.paymentId && String(data.paymentId) === String(paymentId)) {
          return true;
        }
        if (
          String(data.subscriptionId) === String(subscriptionId) &&
          String(data.planId) === String(planId)
        ) {
          return true;
        }
        return false;
      });

      if (isDuplicate) {
        this.logger.log(
          `[NOTIFICATION] Plan purchase notification already sent for customerId=${customerId}, subscriptionId=${subscriptionId}. Skipping duplicate.`,
        );
        return {
          notification: recentNotifs[0],
          fcmSent: true,
          skippedDuplicate: true,
        };
      }

      const subscription = await this.prisma.customerSubscription
        ?.findUnique?.({ where: { id: Number(subscriptionId) }, select: { endDate: true } })
        ?.catch?.(() => null);
      const validUntil = subscription?.endDate
        ? new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(new Date(subscription.endDate))
        : null;
      const title = 'Plan Activated Successfully!';
      const body = `Your ${planName} plan has been activated successfully.${validUntil ? ` Your subscription is valid until ${validUntil}.` : ''}`;
      const payloadData: Record<string, string> = {
        type: 'PLAN_PURCHASE_SUCCESS',
        subscriptionId: String(subscriptionId),
        planId: String(planId),
        planName,
        customerId: String(customerId),
        status: 'ACTIVE',
        screen: 'subscription_details',
      };

      // 3. Create in-app Notification database record
      const dbNotification = await this.prisma.notification.create({
        data: {
          customerId,
          userId: targetUserId,
          title,
          message: body,
          type: 'PLAN_PURCHASE_SUCCESS',
          isRead: false,
          data: {
            ...payloadData,
            status: 'ACTIVE',
            paymentId: paymentId ? String(paymentId) : '',
          } as any,
        },
      });

      this.logger.log(`[NOTIFICATION] PLAN_PURCHASE_SUCCESS created`);
      this.logger.log(`[FCM] Customer ID found`);

      // 4. Fetch active device tokens for the customer and target user
      this.logger.log(`[PLAN] Looking for FCM tokens...`);
      this.logger.log(`[FCM] Customer token lookup started`);
      this.logger.log(`[FCM] Customer ID: ${customerId}`);
      const deviceRecords = await this.prisma.userDeviceToken.findMany({
        where: {
          isActive: true,
          OR: [
            { userId: targetUserId },
            { user: { customerId: Number(customerId), deletedAt: null, employee: null } },
          ],
        },
        select: { token: true },
      });

      const rawTokens = deviceRecords.map((d) => d.token.trim()).filter((t) => t.length > 0);
      const tokens = Array.from(new Set(rawTokens));
      const tokenFound = tokens.length > 0;

      this.logger.log(`[FCM] Token found: ${tokenFound ? 'YES' : 'NO'}`);
      this.logger.log(`[FCM] Number of active tokens: ${tokens.length}`);

      if (tokens.length === 0) {
        this.logger.log(`[FCM] No active device tokens found for customer ${customerId}`);
        this.logger.log(`[PLAN] Notification completed`);
      } else {
        this.logger.log(`[FCM] Device token found`);
        const maskedTokens = tokens.map((t) => (t.length > 8 ? `****${t.slice(-4)}` : '****'));
        this.logger.log(`[FCM] Active token suffix: ${maskedTokens.join(', ')}`);
        this.logger.log(`[PLAN] FCM tokens found: ${tokens.length}`);
        this.logger.log(`[PLAN] Calling FCM service...`);

        // 5. Dispatch multicast push via FCM Service
        const fcmPayload: Record<string, string> = {
          ...payloadData,
          notificationId: String(dbNotification.id),
        };

        const fcmResult = await this.fcmService.sendMulticast(tokens, title, body, fcmPayload, {
          customerId,
          notificationType: 'PLAN_PURCHASE_SUCCESS',
        });

        this.logger.log(
          `[PLAN] FCM response: successCount=${fcmResult.successCount}, failureCount=${fcmResult.failureCount}`,
        );

        // 6. Clean up invalid tokens
        if (fcmResult.invalidTokens.length > 0) {
          await this.prisma.userDeviceToken.updateMany({
            where: { token: { in: fcmResult.invalidTokens } },
            data: { isActive: false, updatedAt: new Date() },
          });
          this.logger.log(
            `[FCM] Cleaned up ${fcmResult.invalidTokens.length} invalid FCM token(s).`,
          );
        }

        this.logger.log(`[PLAN] Notification completed`);
      }

      // WhatsApp Plan Activation Message (independent of FCM, non-blocking)
      try {
        if (this.whatsappService) {
          const subDetails = await this.prisma.customerSubscription.findUnique({
            where: { id: subscriptionId },
            select: { billingCycle: true, startDate: true, endDate: true },
          });

          await this.whatsappService.sendPlanActivationMessage({
            customerId,
            planName,
            subscriptionId,
            paymentId,
            billingCycle: subDetails?.billingCycle || 'Monthly',
            startDate: subDetails?.startDate,
            expiryDate: subDetails?.endDate,
            notificationId: dbNotification?.id,
          });
        }
      } catch (waErr: any) {
        this.logger.warn(`[WHATSAPP] Plan activation message notice: ${waErr?.message}`);
      }

      // 6b. Email Plan Activation (independent of FCM & WhatsApp, non-blocking)
      try {
        if (this.emailService && this.emailTemplateService) {
          const { email, customerName, companyName } = await this.resolveCustomerEmail(customerId);
          if (email) {
            const subDetails = await this.prisma.customerSubscription.findUnique({
              where: { id: subscriptionId },
              include: { plan: true },
            });
            const cycle = subDetails?.billingCycle || 'Monthly';
            const startStr = subDetails?.startDate ? new Date(subDetails.startDate).toLocaleDateString('en-IN') : new Date().toLocaleDateString('en-IN');
            const expiryStr = subDetails?.endDate ? new Date(subDetails.endDate).toLocaleDateString('en-IN') : 'Ongoing';
            const plan = subDetails?.plan?.name || planName;

            const template = await this.emailTemplateService.findByKey('PLAN_PURCHASE_SUCCESS', customerId);
            const rendered = renderEmailTemplate(
              { subject: template?.subject || 'Plan Activated: {{planName}} – {{companyName}}', body: template?.body || '' },
              {
                customerName: customerName || 'Valued Customer',
                planName: plan,
                billingCycle: cycle,
                startDate: startStr,
                expiryDate: expiryStr,
                price: subDetails?.plan ? String(cycle === 'YEARLY' ? subDetails.plan.yearlyPrice : subDetails.plan.monthlyPrice) : '',
                transactionId: paymentId ? String(paymentId) : 'Verified',
                companyName,
              },
            );

            await this.emailService.sendEmail({
              to: email,
              subject: rendered.subject,
              html: rendered.body,
              text: rendered.body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
              recordType: 'customer',
              recordId: customerId,
              eventType: 'PLAN_PURCHASE_SUCCESS',
              templateId: template?.id,
            });
            this.logger.log(`[EMAIL] Plan activation email sent to customer #${customerId} (${email}) for plan "${plan}"`);
          }
        }
      } catch (emailErr: any) {
        this.logger.warn(`[EMAIL] Plan activation email notice: ${emailErr?.message}`);
      }

      // 7. Non-blocking Notification to Super Admins / Platform Admins
      this.notifyAdmins({
        title: 'New Plan Purchase',
        body: `Customer #${customerId} has successfully purchased plan "${planName}".`,
        type: 'PLAN_PURCHASE_SUCCESS',
        data: {
          type: 'PLAN_PURCHASE_SUCCESS',
          customerId: String(customerId),
          subscriptionId: String(subscriptionId),
          planId: String(planId),
          planName,
          route: '/subscriptions',
        },
      }).catch((adminErr) =>
        this.logger.warn(`Failed notifying admins of plan purchase: ${adminErr?.message}`),
      );

      await this.sendPlanPurchaseBpoNotification({
        customerId,
        subscriptionId,
        planId,
        planName,
        paymentId,
      }).catch((bpoErr) =>
        this.logger.warn(`Failed notifying BPO of plan purchase: ${bpoErr?.message}`),
      );

      return {
        notification: dbNotification,
        fcmSent: tokens.length > 0,
      };
    } catch (err: any) {
      this.logger.error(`[FCM] Send failed:\n${err?.message}`);
      return null;
    }
  }

  /**
   * Send notification to all active Super Admins & Platform Admins (both in-app and FCM push)
   * Supports webpush (Admin Panel) and mobile.
   */
  async notifyAdmins(params: {
    title: string;
    body: string;
    type: string;
    data?: Record<string, string>;
    customerId?: number | string;
  }) {
    const { title, body, type, data = {}, customerId } = params;
    const numCustomerId = customerId ? Number(customerId) : undefined;

    try {
      // 1. Find all active Admin / Super Admin users (and company admins if customerId is specified)
      const orConditions: any[] = [
        {
          userRoles: {
            some: {
              role: {
                OR: [
                  { type: 'SUPER_ADMIN' as any },
                  { name: { in: ['SUPER_ADMIN', 'Super Admin', 'Super Administrator', 'ADMIN', 'Admin'] } },
                ],
              },
            },
          },
        },
        { customerId: null },
      ];

      if (numCustomerId) {
        orConditions.push({
          customerId: numCustomerId,
          userRoles: {
            some: {
              role: {
                name: { in: ['ADMIN', 'Admin', 'COMPANY_ADMIN', 'Company Admin', 'SUPER_ADMIN', 'Super Admin'] },
              },
            },
          },
        });
      }

      const adminUsers = await this.prisma.user.findMany({
        where: {
          deletedAt: null,
          isActive: true,
          OR: orConditions,
        },
        select: { id: true, customerId: true },
      });

      if (adminUsers.length === 0) {
        this.logger.log(`[FCM] Target user: admin, Tokens found: 0 (no admin users found in DB)`);
        return;
      }

      const adminUserIds = adminUsers.map((u) => u.id);

      // 2. Create in-app Notification database records for each admin
      for (const admin of adminUsers) {
        const fallbackCustomerId = admin.customerId || numCustomerId || 1;
        try {
          await this.prisma.notification.create({
            data: {
              customerId: fallbackCustomerId,
              userId: admin.id,
              title,
              message: body,
              type,
              data: data as any,
              isRead: false,
            },
          });
        } catch (dbErr: any) {
          this.logger.warn(`Failed to create admin notification DB record for userId=${admin.id}: ${dbErr?.message}`);
        }
      }

      // 3. Find active device tokens for all admin users
      const deviceRecords = await this.prisma.userDeviceToken.findMany({
        where: {
          isActive: true,
          userId: { in: adminUserIds },
        },
        select: { token: true, userId: true, platform: true },
      });

      const tokens = deviceRecords.map((d) => d.token);
      this.logger.log(
        `[FCM] Target user: admin (${adminUsers.length}), Tokens found: ${tokens.length}, Sending notification: "${title}"`,
      );

      if (tokens.length === 0) {
        return;
      }

      const payloadData: Record<string, string> = {
        type,
        title,
        body,
        targetRole: 'SUPER_ADMIN',
        ...data,
      };

      const fcmResult = await this.fcmService.sendMulticast(tokens, title, body, payloadData, {
        notificationType: type,
      });

      // 4. Cleanup invalid tokens
      if (fcmResult.invalidTokens.length > 0) {
        await this.prisma.userDeviceToken.updateMany({
          where: { token: { in: fcmResult.invalidTokens } },
          data: { isActive: false, updatedAt: new Date() },
        });
        this.logger.log(`[FCM] Invalid token removed: ${fcmResult.invalidTokens.length}`);
      }
    } catch (err: any) {
      this.logger.error(`[FCM] Error notifying admins (non-fatal): ${err?.message}`);
    }
  }
}


