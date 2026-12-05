import { WorkStatus } from '@prisma/client';
import { WorkService } from './work.service';

const fcmOk = { status: 'DELIVERED', fcm: { successCount: 1, failureCount: 0, messageIds: ['msg-1'] } };

describe('work task notifications (employee <-> customer)', () => {
  it('Completed: saves "Work Completed" for the customer in the transaction, pushes after commit, keeps the submission when push fails', async () => {
    const current: any = { id: 12, customerId: 3, title: 'Video', status: WorkStatus.IN_PROGRESS, revisionCount: 0, scheduledDate: new Date(), subscriptionId: null };
    const tx: any = {
      $queryRaw: jest.fn(),
      work: { findUniqueOrThrow: jest.fn().mockResolvedValue(current), update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...current, ...data })) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 77 }]) },
      employee: { findUnique: jest.fn().mockResolvedValue({ firstName: 'Test', lastName: 'Employee' }) },
      notification: { create: jest.fn().mockResolvedValue({ id: 45 }) },
    };
    const prisma: any = {
      work: { findFirst: jest.fn().mockResolvedValue(current) },
      notification: { update: jest.fn() },
      $transaction: jest.fn(async (fn) => fn(tx)),
    };
    const push: any = { sendPushNotification: jest.fn().mockRejectedValue(new Error('unavailable')) };
    const service = new WorkService(prisma, {} as any, undefined, push);

    const result = await service.update(undefined, 12, { status: WorkStatus.COMPLETED }, 5);

    expect(result.status).toBe(WorkStatus.CUSTOMER_REVIEW);
    expect(tx.user.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ customerId: 3, employee: null }) }));
    expect(tx.notification.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        customerId: 3,
        userId: 77,
        type: 'TASK_COMPLETED',
        title: 'Work Completed',
        message: 'Test Employee has completed "Video". Please review the completed work and provide your approval.',
      }),
    }));
    expect(push.sendPushNotification).toHaveBeenCalledWith(expect.objectContaining({ existingNotificationId: 45, userId: 77, customerId: 3, type: 'TASK_COMPLETED' }));
    // the failure is recorded on the notification row, not thrown
    expect(prisma.notification.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 45 },
      data: { data: expect.objectContaining({ delivery: expect.objectContaining({ status: 'ERROR', error: 'unavailable' }) }) },
    }));
  });

  it('Started: sends "Work Started" once to the customer, records the FCM message id, and ignores a repeated request', async () => {
    const current: any = { id: 12, customerId: 3, title: 'Reel #2: Post', status: WorkStatus.ASSIGNED, scheduledDate: new Date(), subscriptionId: null, assignedTo: { firstName: 'Asha', lastName: 'Rao' } };
    const tx: any = { work: { update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...current, ...data })) } };
    const prisma: any = {
      work: { findFirst: jest.fn().mockResolvedValue(current) },
      employee: { findUnique: jest.fn().mockResolvedValue({ firstName: 'Asha', lastName: 'Rao' }) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 77 }]) },
      notification: {
        findFirst: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 46 }),
        create: jest.fn().mockResolvedValue({ id: 46 }),
        update: jest.fn(),
      },
      $transaction: jest.fn(async (fn) => fn(tx)),
    };
    const push: any = { sendPushNotification: jest.fn().mockResolvedValue(fcmOk) };
    const service = new WorkService(prisma, {} as any, undefined, push);

    await service.update(undefined, 12, { status: WorkStatus.IN_PROGRESS }, 5);
    await service.update(undefined, 12, { status: WorkStatus.IN_PROGRESS }, 5);

    expect(prisma.notification.create).toHaveBeenCalledTimes(1);
    expect(prisma.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        customerId: 3,
        userId: 77,
        type: 'TASK_STARTED',
        title: 'Work Started',
        message: 'Your assigned work "Reel #2: Post" has been started by Asha Rao.',
      }),
    });
    expect(push.sendPushNotification).toHaveBeenCalledTimes(1);
    expect(prisma.notification.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { data: expect.objectContaining({ delivery: expect.objectContaining({ status: 'FCM_ACCEPTED', fcmMessageIds: ['msg-1'] }) }) },
    }));
  });

  it('Approved: notifies only the employee assigned to that work, after the approval commits', async () => {
    const submittedAt = new Date();
    const existing: any = { id: 12, customerId: 3, title: 'Creative Post #2: Design', status: WorkStatus.CUSTOMER_REVIEW, submittedAt };
    const approved: any = {
      ...existing,
      status: WorkStatus.COMPLETED,
      approvedAt: new Date(),
      entitlementId: null,
      customer: { id: 3, name: 'Sibex', companyName: 'Sibex Fitness' },
      assignedTo: { id: 5, userId: 50 },
      editor: null,
    };
    const order: string[] = [];
    const tx: any = {
      work: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), update: jest.fn().mockResolvedValue(approved) },
      workTask: { updateMany: jest.fn() },
      user: { findUnique: jest.fn().mockResolvedValue({ customerId: 1 }) },
      notification: { create: jest.fn().mockImplementation(async () => { order.push('db'); return { id: 99 }; }) },
    };
    const prisma: any = {
      notification: { update: jest.fn() },
      $transaction: jest.fn(async (fn) => { const r = await fn(tx); order.push('commit'); return r; }),
    };
    const push: any = { sendPushNotification: jest.fn().mockImplementation(async () => { order.push('push'); return fcmOk; }) };
    const service = new WorkService(prisma, {} as any, undefined, push);
    jest.spyOn(service as any, 'findOne').mockResolvedValue(existing);

    const result: any = await service.approveWork(3, 12);

    expect(result.success).toBe(true);
    expect(tx.notification.create).toHaveBeenCalledTimes(1);
    expect(tx.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        customerId: 1,
        userId: 50,
        type: 'TASK_APPROVED',
        title: 'Task Approved',
        message: 'Sibex Fitness has approved your completed task "Creative Post #2: Design".',
        data: expect.objectContaining({ workId: '12', customerId: '3', employeeId: '5' }),
      }),
    });
    expect(push.sendPushNotification).toHaveBeenCalledTimes(1);
    expect(push.sendPushNotification).toHaveBeenCalledWith(expect.objectContaining({ existingNotificationId: 99, userId: 50, type: 'TASK_APPROVED' }));
    expect(order).toEqual(['db', 'commit', 'push']);
  });

  it('Approved: a push failure does not undo the approval', async () => {
    const submittedAt = new Date();
    const existing: any = { id: 12, customerId: 3, title: 'Reel', status: WorkStatus.CUSTOMER_REVIEW, submittedAt };
    const approved: any = { ...existing, status: WorkStatus.COMPLETED, approvedAt: new Date(), entitlementId: null, customer: { name: 'Sibex' }, assignedTo: { id: 5, userId: 50 }, editor: null };
    const tx: any = {
      work: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), update: jest.fn().mockResolvedValue(approved) },
      workTask: { updateMany: jest.fn() },
      user: { findUnique: jest.fn().mockResolvedValue({ customerId: 1 }) },
      notification: { create: jest.fn().mockResolvedValue({ id: 99 }) },
    };
    const prisma: any = { notification: { update: jest.fn() }, $transaction: jest.fn(async (fn) => fn(tx)) };
    const push: any = { sendPushNotification: jest.fn().mockRejectedValue(new Error('fcm down')) };
    const service = new WorkService(prisma, {} as any, undefined, push);
    jest.spyOn(service as any, 'findOne').mockResolvedValue(existing);

    await expect(service.approveWork(3, 12)).resolves.toEqual(expect.objectContaining({ success: true }));
  });
});
