import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DevChatConversationType } from '@prisma/client';
import { DevChatService } from './dev-chat.service';

describe('DevChatService', () => {
  const devEmp1 = {
    id: 50,
    customerId: 100,
    firstName: 'Aarav',
    lastName: 'Patel',
    status: 'ACTIVE',
    department: { id: 1, name: 'Development', code: 'DEV' },
  };
  const devEmp2 = {
    id: 51,
    customerId: 100,
    firstName: 'Meera',
    lastName: 'Shah',
    status: 'ACTIVE',
    department: { id: 1, name: 'Development', code: 'DEV' },
  };
  const salesEmp = {
    id: 60,
    customerId: 100,
    firstName: 'Raj',
    lastName: 'Sales',
    status: 'ACTIVE',
    department: { id: 3, name: 'Sales & Business Development', code: 'SALES' },
  };

  let prisma: any;
  let gateway: any;
  let s3Service: any;
  let notificationService: any;
  let service: DevChatService;

  beforeEach(() => {
    prisma = {
      department: { findMany: jest.fn().mockResolvedValue([{ id: 1, name: 'Development', code: 'DEV' }]) },
      employee: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      hrmProject: { findFirst: jest.fn() },
      hrmProjectAssignment: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      hrmProjectTask: { findFirst: jest.fn() },
      hrmProjectIssue: { findFirst: jest.fn() },
      devChatConversation: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      devChatConversationMember: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      devChatMessage: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      devChatMessageReaction: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]), create: jest.fn(), delete: jest.fn() },
      devChatMessageReceipt: { updateMany: jest.fn() },
      devChatAttachment: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      devChatMembershipLog: { create: jest.fn().mockResolvedValue({ id: 1 }), findMany: jest.fn().mockResolvedValue([]) },
      devChatNotificationPreference: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 1, ...data })),
        upsert: jest.fn().mockImplementation(async ({ create }: any) => ({ id: 1, ...create })),
      },
      $transaction: jest.fn(async (cb: any) => (typeof cb === 'function' ? cb(prisma) : Promise.all(cb))),
    };
    gateway = {
      isEmployeeOnline: jest.fn().mockReturnValue(true),
      emitToConversation: jest.fn(),
      emitToEmployee: jest.fn(),
      joinEmployeeToConversation: jest.fn().mockResolvedValue(undefined),
    };
    s3Service = {
      uploadBuffer: jest.fn().mockResolvedValue('ok'),
      getPresignedUrl: jest.fn().mockResolvedValue('https://signed.example/file'),
    };
    notificationService = {
      sendPushNotification: jest.fn().mockResolvedValue(undefined),
    };
    service = new DevChatService(prisma, gateway, s3Service, notificationService);
  });

  it('rejects non-Development department employees from creating direct chat', async () => {
    await expect(
      service.createOrGetDirectConversation(100, salesEmp, 51),
    ).rejects.toThrow(ForbiddenException);

    prisma.employee.findFirst.mockResolvedValueOnce(salesEmp);
    await expect(
      service.createOrGetDirectConversation(100, devEmp1, 60),
    ).rejects.toThrow(ForbiddenException);
  });

  it('creates or reuses a single direct conversation using canonical pair key', async () => {
    prisma.employee.findFirst.mockResolvedValueOnce(devEmp2);
    prisma.devChatConversation.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 10,
        customerId: 100,
        type: DevChatConversationType.DIRECT,
        members: [{ employeeId: 50, isActive: true }],
      });
    prisma.devChatConversation.create.mockResolvedValueOnce({ id: 10 });
    prisma.devChatConversation.findUnique.mockResolvedValueOnce({
      id: 10,
      customerId: 100,
      type: DevChatConversationType.DIRECT,
      members: [
        { employeeId: 50, employee: devEmp1 },
        { employeeId: 51, employee: devEmp2 },
      ],
    });

    const conv = await service.createOrGetDirectConversation(100, devEmp1, 51);
    expect(conv.id).toBe(10);
    expect(prisma.devChatConversation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          directPairKey: '50:51',
        }),
      }),
    );
  });

  it('revokes project group chat access when employee is removed from project', async () => {
    prisma.devChatConversation.findFirst.mockResolvedValueOnce({
      id: 20,
      customerId: 100,
      type: DevChatConversationType.PROJECT_GROUP,
      projectId: 7,
      project: { id: 7, name: 'QB App', code: 'QBA', projectManagerId: null },
      members: [{ id: 90, employeeId: 50, isActive: true }],
    });
    prisma.hrmProjectAssignment.findFirst.mockResolvedValueOnce(null);

    await expect(
      service.getMessages(100, devEmp1, 20),
    ).rejects.toThrow(ForbiddenException);
    expect(prisma.devChatConversationMember.update).toHaveBeenCalledWith({
      where: { id: 90 },
      data: { isActive: false },
    });
  });

  it('prevents duplicate messages using clientMessageId idempotency key', async () => {
    prisma.devChatConversation.findFirst.mockResolvedValueOnce({
      id: 10,
      customerId: 100,
      type: DevChatConversationType.DIRECT,
      members: [{ id: 1, employeeId: 50, isActive: true }],
    });
    prisma.devChatMessage.findFirst.mockResolvedValueOnce({
      id: 555,
      conversationId: 10,
      senderId: 50,
      clientMessageId: 'cid-123',
      content: 'Hello',
      sender: devEmp1,
      attachments: [],
      reactions: [],
      receipts: [],
    });

    const msg = await service.sendMessage(100, devEmp1, 10, {
      clientMessageId: 'cid-123',
      content: 'Hello',
    });
    expect(msg.id).toBe(555);
    expect(prisma.devChatMessage.create).not.toHaveBeenCalled();
  });

  it('prevents editing another user message and validates attachment size', async () => {
    prisma.devChatMessage.findUnique.mockResolvedValueOnce({
      id: 700,
      senderId: 51,
      conversation: { customerId: 100 },
    });
    await expect(service.editMessage(100, devEmp1, 700, 'Hacked')).rejects.toThrow(
      ForbiddenException,
    );

    prisma.devChatConversation.findFirst.mockResolvedValueOnce({
      id: 10,
      customerId: 100,
      type: DevChatConversationType.DIRECT,
      members: [{ id: 1, employeeId: 50, isActive: true }],
    });
    await expect(
      service.uploadAttachment(100, devEmp1, 10, {
        originalname: 'huge.zip',
        mimetype: 'application/zip',
        size: 26 * 1024 * 1024,
        buffer: Buffer.from('x'),
      } as any),
    ).rejects.toThrow(BadRequestException);
  });

  it('allows safe dev/document/image files and rejects .env, .apk, and spoofed extensions', async () => {
    const mockConv = {
      id: 10,
      customerId: 100,
      type: DevChatConversationType.DIRECT,
      members: [{ id: 1, employeeId: 50, isActive: true }],
    };

    prisma.devChatConversation.findFirst.mockResolvedValue(mockConv);

    // Reject .env secret
    await expect(
      service.uploadAttachment(100, devEmp1, 10, {
        originalname: '.env',
        mimetype: 'text/plain',
        size: 100,
        buffer: Buffer.from('DB_PASS=secret'),
      } as any),
    ).rejects.toThrow(BadRequestException);

    // Reject .apk executable
    await expect(
      service.uploadAttachment(100, devEmp1, 10, {
        originalname: 'app-release.apk',
        mimetype: 'application/vnd.android.package-archive',
        size: 100,
        buffer: Buffer.from('PK\x03\x04'),
      } as any),
    ).rejects.toThrow(BadRequestException);

    // Reject spoofed PNG magic bytes
    await expect(
      service.uploadAttachment(100, devEmp1, 10, {
        originalname: 'fake.png',
        mimetype: 'image/png',
        size: 100,
        buffer: Buffer.from('NOT_A_PNG'),
      } as any),
    ).rejects.toThrow(BadRequestException);

    // Allow Dart source file
    const dartRes = await service.uploadAttachment(100, devEmp1, 10, {
      originalname: 'main.dart',
      mimetype: 'text/plain',
      size: 24,
      buffer: Buffer.from('void main() {}'),
    } as any);
    expect(dartRes.attachmentType).toBe('CODE');
    expect(dartRes.fileExtension).toBe('dart');

    // Sanitize SVG scripts
    const svgRes = await service.uploadAttachment(100, devEmp1, 10, {
      originalname: 'diagram.svg',
      mimetype: 'image/svg+xml',
      size: 64,
      buffer: Buffer.from('<svg><script>alert(1)</script><rect/></svg>'),
    } as any);
    expect(svgRes.attachmentType).toBe('IMAGE');
    expect(s3Service.uploadBuffer).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.stringContaining('diagram.svg'),
      'image/svg+xml',
    );
    const uploadedBuf: Buffer = s3Service.uploadBuffer.mock.calls.at(-1)[0];
    expect(uploadedBuf.toString('utf8')).not.toContain('<script>');
  });

  it('creates one canonical project group per project and syncs assignment changes with history', async () => {
    prisma.hrmProject.findFirst.mockResolvedValue({
      id: 7,
      name: 'QB Mobile',
      code: 'QBM',
      description: 'Mobile app',
      projectManagerId: 50,
    });
    prisma.devChatConversation.findFirst
      .mockResolvedValueOnce(null) // outer check
      .mockResolvedValueOnce(null) // inner tx check
      .mockResolvedValueOnce({
        id: 30,
        customerId: 100,
        type: DevChatConversationType.PROJECT_GROUP,
        projectId: 7,
        project: { id: 7, name: 'QB Mobile', code: 'QBM', projectManagerId: 50 },
        members: [{ id: 1, employeeId: 50, isActive: true }],
      });
    prisma.devChatConversation.create.mockResolvedValueOnce({
      id: 30,
      customerId: 100,
      type: DevChatConversationType.PROJECT_GROUP,
      projectId: 7,
      title: 'QB Mobile (QBM)',
    });
    prisma.devChatConversation.findUnique.mockResolvedValueOnce({
      id: 30,
      customerId: 100,
      type: DevChatConversationType.PROJECT_GROUP,
      projectId: 7,
      title: 'QB Mobile (QBM)',
      project: { id: 7, name: 'QB Mobile', code: 'QBM', status: 'ACTIVE' },
      createdBy: devEmp1,
      members: [{ employeeId: 50, role: 'ADMIN', employee: devEmp1 }],
    });

    const group = await service.createOrGetProjectGroup(100, devEmp1, 7);
    expect(group.id).toBe(30);
    expect(prisma.devChatMembershipLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'GROUP_CREATED', conversationId: 30 }),
      }),
    );

    // Sync removal from project
    prisma.devChatConversation.findFirst.mockResolvedValueOnce({ id: 30, projectId: 7 });
    await service.syncEmployeeProjectAssignment(100, 7, 51, false, 50);
    expect(prisma.devChatConversationMember.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { conversationId: 30, employeeId: 51 },
        data: expect.objectContaining({ isActive: false, membershipStatus: 'REMOVED' }),
      }),
    );
    expect(gateway.emitToConversation).toHaveBeenCalledWith(
      30,
      'group:member_removed',
      { conversationId: 30, employeeId: 51 },
    );
  });

  it('dispatches FCM push for mentions, respects muted conversations, and hides previews when disabled', async () => {
    prisma.devChatConversation.findFirst.mockResolvedValue({
      id: 10,
      customerId: 100,
      type: DevChatConversationType.DIRECT,
      members: [{ id: 1, employeeId: 50, isActive: true }],
    });
    prisma.devChatConversationMember.findMany.mockResolvedValueOnce([
      {
        employeeId: 51,
        mutedNotifications: false,
        employee: { id: 51, userId: 201, firstName: 'Meera', lastName: 'Shah', employeeCode: 'EMP51' },
      },
      {
        employeeId: 52,
        mutedNotifications: true,
        employee: { id: 52, userId: 202, firstName: 'Muted', lastName: 'User', employeeCode: 'EMP52' },
      },
    ]);
    prisma.devChatMessage.create.mockResolvedValueOnce({
      id: 800,
      conversationId: 10,
      senderId: 50,
      content: 'Hey @Meera check this',
      createdAt: new Date(),
      sender: devEmp1,
      attachments: [],
      reactions: [],
      receipts: [],
    });
    prisma.devChatNotificationPreference.findUnique.mockResolvedValueOnce({
      employeeId: 51,
      directMessages: true,
      projectGroups: true,
      mentions: true,
      attachments: true,
      soundEnabled: false,
      showMessagePreview: false,
    });

    await service.sendMessage(100, devEmp1, 10, { content: 'Hey @Meera check this' });

    expect(notificationService.sendPushNotification).toHaveBeenCalledTimes(1);
    expect(notificationService.sendPushNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 201,
        body: 'You have a new message',
        data: expect.objectContaining({
          notificationType: 'CHAT_MENTION',
          conversationId: '10',
          soundEnabled: 'false',
        }),
      }),
    );
  });
});
