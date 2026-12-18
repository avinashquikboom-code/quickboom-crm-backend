import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DevChatConversationType, DevChatMessageType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../s3/s3.service';
import { NotificationService } from '../notification/notification.service';
import { isDevelopmentDepartmentRecord } from '../../common/guards/development-department.guard';
import { DevChatGateway } from './dev-chat.gateway';
import {
  ALLOWED_CHAT_EXTENSIONS,
  DEFAULT_MAX_CHAT_ATTACHMENT_BYTES,
  validateChatAttachment,
} from './dev-chat-file-policy';

@Injectable()
export class DevChatService {
  private readonly logger = new Logger(DevChatService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: DevChatGateway,
    @Optional() private readonly s3Service?: S3Service,
    @Optional() private readonly notificationService?: NotificationService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  private getMaxAttachmentBytes(): number {
    const raw = Number(this.configService?.get<string>('DEV_CHAT_MAX_FILE_BYTES'));
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_CHAT_ATTACHMENT_BYTES;
  }

  getAttachmentConfig() {
    const maxBytes = this.getMaxAttachmentBytes();
    return {
      maxFileSizeBytes: maxBytes,
      maxFileSizeMb: Math.round(maxBytes / (1024 * 1024)),
      allowedExtensions: Object.keys(ALLOWED_CHAT_EXTENSIONS),
    };
  }

  private assertDevEmployee(employee: any) {
    if (
      !employee ||
      String(employee.status || '').toUpperCase() !== 'ACTIVE' ||
      !isDevelopmentDepartmentRecord(employee.department)
    ) {
      throw new ForbiddenException(
        'Access Restricted. Internal Team Chat is available only to active Development Department employees.',
      );
    }
  }

  private async assertConversationAccess(
    tenantId: number,
    conversationId: number,
    employeeId: number,
  ) {
    const conv = await this.prisma.devChatConversation.findFirst({
      where: { id: conversationId, customerId: tenantId },
      include: {
        project: { select: { id: true, name: true, code: true, projectManagerId: true } },
        members: {
          where: { employeeId },
          take: 1,
        },
      },
    });
    if (!conv) throw new NotFoundException('Conversation not found.');

    const member = conv.members[0];
    if (!member || !member.isActive) {
      throw new ForbiddenException('You do not have access to this conversation.');
    }

    if (conv.type === DevChatConversationType.PROJECT_GROUP && conv.projectId) {
      const isManager = conv.project?.projectManagerId === employeeId;
      if (!isManager) {
        const activeAssign = await this.prisma.hrmProjectAssignment.findFirst({
          where: {
            customerId: tenantId,
            projectId: conv.projectId,
            employeeId,
            isActive: true,
          },
          select: { id: true },
        });
        if (!activeAssign) {
          await this.prisma.devChatConversationMember.update({
            where: { id: member.id },
            data: { isActive: false },
          });
          throw new ForbiddenException(
            'Your access to this project group chat has been revoked because you are no longer assigned to the project.',
          );
        }
      }
    }

    return { conv, member };
  }

  async getTeamMembers(
    tenantId: number,
    employee: any,
    search?: string,
    page = 1,
    limit = 50,
  ) {
    this.assertDevEmployee(employee);
    const departments = await this.prisma.department.findMany({
      where: { customerId: tenantId },
      select: { id: true, name: true, code: true },
    });
    const devDeptIds = departments
      .filter((d) => isDevelopmentDepartmentRecord(d))
      .map((d) => d.id);

    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));

    if (devDeptIds.length === 0) {
      return {
        items: [],
        pagination: { page: safePage, limit: safeLimit, total: 0, totalPages: 1 },
      };
    }

    const where: any = {
      customerId: tenantId,
      status: 'ACTIVE',
      departmentId: { in: devDeptIds },
      id: { not: employee.id },
    };

    if (search?.trim()) {
      const s = search.trim();
      where.OR = [
        { firstName: { contains: s, mode: 'insensitive' } },
        { lastName: { contains: s, mode: 'insensitive' } },
        { employeeCode: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [total, rows] = await Promise.all([
      this.prisma.employee.count({ where }),
      this.prisma.employee.findMany({
        where,
        select: {
          id: true,
          firstName: true,
          lastName: true,
          employeeCode: true,
          email: true,
          designation: { select: { id: true, name: true } },
          department: { select: { id: true, name: true, code: true } },
        },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
    ]);

    return {
      items: rows.map((r) => ({
        ...r,
        fullName: `${r.firstName} ${r.lastName}`.trim(),
        isOnline: this.gateway.isEmployeeOnline(r.id),
      })),
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      },
    };
  }

  private async syncProjectGroupMembers(
    tenantId: number,
    conversationId: number,
    projectId: number,
  ) {
    const [project, assignments] = await Promise.all([
      this.prisma.hrmProject.findFirst({
        where: { id: projectId, customerId: tenantId },
        select: { projectManagerId: true },
      }),
      this.prisma.hrmProjectAssignment.findMany({
        where: { customerId: tenantId, projectId, isActive: true },
        select: { employeeId: true },
      }),
    ]);

    const eligibleIds = new Set<number>(assignments.map((a) => a.employeeId));
    if (project?.projectManagerId) {
      eligibleIds.add(project.projectManagerId);
    }

    for (const empId of eligibleIds) {
      await this.prisma.devChatConversationMember.upsert({
        where: { conversationId_employeeId: { conversationId, employeeId: empId } },
        create: { conversationId, employeeId: empId, isActive: true, role: 'MEMBER' },
        update: { isActive: true },
      });
    }
  }

  async getConversations(
    tenantId: number,
    employee: any,
    query?: { search?: string; unreadOnly?: boolean },
  ) {
    this.assertDevEmployee(employee);

    // Ensure project group chats exist for active assigned projects
    const activeAssignments = await this.prisma.hrmProjectAssignment.findMany({
      where: { customerId: tenantId, employeeId: employee.id, isActive: true },
      select: {
        project: { select: { id: true, name: true, code: true, description: true, deletedAt: true } },
      },
    });
    for (const a of activeAssignments) {
      if (a.project && !a.project.deletedAt) {
        const existingGroup = await this.prisma.devChatConversation.findFirst({
          where: { customerId: tenantId, projectId: a.project.id },
          select: { id: true },
        });
        if (!existingGroup) {
          await this.createOrGetProjectGroup(tenantId, employee, a.project.id);
        } else {
          await this.prisma.devChatConversationMember.upsert({
            where: {
              conversationId_employeeId: {
                conversationId: existingGroup.id,
                employeeId: employee.id,
              },
            },
            create: { conversationId: existingGroup.id, employeeId: employee.id, isActive: true },
            update: { isActive: true },
          });
        }
      }
    }

    const memberships = await this.prisma.devChatConversationMember.findMany({
      where: { employeeId: employee.id, isActive: true },
      include: {
        conversation: {
          include: {
            project: { select: { id: true, name: true, code: true } },
            members: {
              where: { isActive: true },
              include: {
                employee: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    employeeCode: true,
                    designation: { select: { id: true, name: true } },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: [{ conversation: { lastMessageAt: 'desc' } }, { conversation: { updatedAt: 'desc' } }],
    });

    const items = await Promise.all(
      memberships
        .filter((m) => m.conversation.customerId === tenantId)
        .map(async (m) => {
          const conv = m.conversation;
          const unreadCount = await this.prisma.devChatMessage.count({
            where: {
              conversationId: conv.id,
              deletedAt: null,
              senderId: { not: employee.id },
              ...(m.lastReadAt ? { createdAt: { gt: m.lastReadAt } } : {}),
            },
          });

          const peerMember =
            conv.type === DevChatConversationType.DIRECT
              ? conv.members.find((cm) => cm.employeeId !== employee.id)
              : null;

          const peer = peerMember?.employee
            ? {
                ...peerMember.employee,
                fullName: `${peerMember.employee.firstName} ${peerMember.employee.lastName}`.trim(),
                isOnline: this.gateway.isEmployeeOnline(peerMember.employee.id),
              }
            : null;

          const displayTitle =
            conv.type === DevChatConversationType.DIRECT
              ? peer?.fullName || 'Direct Chat'
              : conv.title || conv.project?.name || 'Project Group';

          return {
            id: conv.id,
            type: conv.type,
            title: displayTitle,
            description: conv.description,
            projectId: conv.projectId,
            project: conv.project,
            peer,
            memberCount: conv.members.length,
            lastMessageAt: conv.lastMessageAt,
            lastMessageText: conv.lastMessageText,
            unreadCount,
            lastReadAt: m.lastReadAt,
            mutedNotifications: m.mutedNotifications,
          };
        }),
    );

    let filtered = items;
    if (query?.unreadOnly) {
      filtered = filtered.filter((c) => c.unreadCount > 0);
    }
    if (query?.search?.trim()) {
      const q = query.search.trim().toLowerCase();
      filtered = filtered.filter(
        (c) =>
          c.title.toLowerCase().includes(q) ||
          (c.lastMessageText || '').toLowerCase().includes(q) ||
          (c.project?.code || '').toLowerCase().includes(q),
      );
    }

    return filtered;
  }

  async getUnreadSummary(tenantId: number, employee: any) {
    const convs = await this.getConversations(tenantId, employee);
    const totalUnread = convs.reduce((sum, c) => sum + (c.unreadCount || 0), 0);
    return {
      totalUnread,
      unreadConversations: convs.filter((c) => c.unreadCount > 0).length,
    };
  }

  async createOrGetDirectConversation(
    tenantId: number,
    employee: any,
    targetEmployeeId: number,
  ) {
    this.assertDevEmployee(employee);
    if (targetEmployeeId === employee.id) {
      throw new BadRequestException('Cannot start a direct chat with yourself.');
    }

    const target = await this.prisma.employee.findFirst({
      where: { id: targetEmployeeId, customerId: tenantId },
      include: { department: { select: { id: true, name: true, code: true } } },
    });
    if (!target || String(target.status || '').toUpperCase() !== 'ACTIVE') {
      throw new NotFoundException('Target employee not found or inactive.');
    }
    if (!isDevelopmentDepartmentRecord(target.department)) {
      throw new ForbiddenException(
        'Direct chats are restricted to active Development Department employees.',
      );
    }

    const pairKey = [
      Math.min(employee.id, targetEmployeeId),
      Math.max(employee.id, targetEmployeeId),
    ].join(':');

    let conv = await this.prisma.devChatConversation.findFirst({
      where: { customerId: tenantId, directPairKey: pairKey },
    });

    if (!conv) {
      conv = await this.prisma.devChatConversation.create({
        data: {
          customerId: tenantId,
          type: DevChatConversationType.DIRECT,
          directPairKey: pairKey,
          createdById: employee.id,
          members: {
            create: [
              { employeeId: employee.id, isActive: true, role: 'MEMBER' },
              { employeeId: targetEmployeeId, isActive: true, role: 'MEMBER' },
            ],
          },
        },
      });
    } else {
      await Promise.all([
        this.prisma.devChatConversationMember.upsert({
          where: { conversationId_employeeId: { conversationId: conv.id, employeeId: employee.id } },
          create: { conversationId: conv.id, employeeId: employee.id, isActive: true },
          update: { isActive: true },
        }),
        this.prisma.devChatConversationMember.upsert({
          where: { conversationId_employeeId: { conversationId: conv.id, employeeId: targetEmployeeId } },
          create: { conversationId: conv.id, employeeId: targetEmployeeId, isActive: true },
          update: { isActive: true },
        }),
      ]);
    }

    await Promise.all([
      this.gateway.joinEmployeeToConversation(employee.id, conv.id),
      this.gateway.joinEmployeeToConversation(targetEmployeeId, conv.id),
    ]);

    return this.getConversationDetails(tenantId, employee, conv.id);
  }

  async createOrGetProjectGroup(
    tenantId: number,
    employee: any,
    projectId: number,
    options?: {
      title?: string;
      description?: string;
      imageUrl?: string;
      visibility?: string;
      memberIds?: number[];
      adminEmployeeId?: number;
    },
  ) {
    this.assertDevEmployee(employee);

    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
      select: { id: true, name: true, code: true, description: true, projectManagerId: true },
    });
    if (!project) throw new NotFoundException('Project not found.');

    const isMember =
      project.projectManagerId === employee.id ||
      Boolean(
        await this.prisma.hrmProjectAssignment.findFirst({
          where: { customerId: tenantId, projectId, employeeId: employee.id, isActive: true },
          select: { id: true },
        }),
      );
    if (!isMember) {
      throw new ForbiddenException(
        'Only employees assigned to this project can access its project group chat.',
      );
    }

    let conv = await this.prisma.devChatConversation.findFirst({
      where: { customerId: tenantId, projectId },
    });
    let createdNew = false;

    if (!conv) {
      conv = await this.prisma.$transaction(async (tx) => {
        const existingInsideTx = await tx.devChatConversation.findFirst({
          where: { customerId: tenantId, projectId },
        });
        if (existingInsideTx) return existingInsideTx;

        createdNew = true;
        const created = await tx.devChatConversation.create({
          data: {
            customerId: tenantId,
            type: DevChatConversationType.PROJECT_GROUP,
            projectId,
            title: options?.title?.trim() || `${project.name} (${project.code})`,
            description:
              options?.description?.trim() ||
              project.description ||
              `Project team discussion for ${project.name}`,
            imageUrl: options?.imageUrl?.trim() || null,
            visibility: options?.visibility || 'PROJECT_MEMBERS',
            createdById: employee.id,
          },
        });

        await tx.devChatMembershipLog.create({
          data: {
            conversationId: created.id,
            employeeId: employee.id,
            actorEmployeeId: employee.id,
            action: 'GROUP_CREATED',
            note: `Created canonical project group for ${project.name}`,
          },
        });

        return created;
      });
    }

    await this.syncProjectGroupMembers(tenantId, conv.id, projectId);

    const adminEmpId = options?.adminEmployeeId || project.projectManagerId || employee.id;
    if (adminEmpId) {
      await this.prisma.devChatConversationMember.updateMany({
        where: { conversationId: conv.id, employeeId: adminEmpId, isActive: true },
        data: { role: 'ADMIN' },
      });
    }

    await this.gateway.joinEmployeeToConversation(employee.id, conv.id);

    if (createdNew && this.notificationService) {
      const members = await this.prisma.devChatConversationMember.findMany({
        where: { conversationId: conv.id, isActive: true, employeeId: { not: employee.id } },
        include: { employee: { select: { id: true, userId: true } } },
      });
      for (const m of members) {
        if (m.employee?.userId) {
          await this.dispatchChatPush({
            tenantId,
            recipientEmployeeId: m.employee.id,
            recipientUserId: m.employee.userId,
            notificationType: 'CHAT_GROUP_ADDED',
            conversationId: conv.id,
            conversationType: 'PROJECT_GROUP',
            projectId,
            senderId: employee.id,
            title: `Joined Project Group: ${conv.title}`,
            body: `You were added to the ${project.name} project group chat.`,
            isMuted: false,
          });
        }
      }
    }

    return this.getConversationDetails(tenantId, employee, conv.id);
  }

  async getAuthorizedChatProjects(tenantId: number, employee: any) {
    this.assertDevEmployee(employee);
    const projects = await this.prisma.hrmProject.findMany({
      where: {
        customerId: tenantId,
        deletedAt: null,
        isArchived: false,
        OR: [
          { projectManagerId: employee.id },
          { assignments: { some: { employeeId: employee.id, isActive: true } } },
        ],
      },
      include: {
        devChatConversations: {
          where: { type: DevChatConversationType.PROJECT_GROUP },
          select: { id: true, title: true },
          take: 1,
        },
        _count: {
          select: { assignments: { where: { isActive: true } } },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    return projects.map((p) => ({
      id: p.id,
      name: p.name,
      code: p.code,
      description: p.description,
      status: p.status,
      memberCount: p._count.assignments,
      existingGroupId: p.devChatConversations[0]?.id || null,
      existingGroupTitle: p.devChatConversations[0]?.title || null,
    }));
  }

  async getProjectEligibleMembers(tenantId: number, employee: any, projectId: number) {
    this.assertDevEmployee(employee);
    const project = await this.prisma.hrmProject.findFirst({
      where: { id: projectId, customerId: tenantId, deletedAt: null },
      select: { id: true, projectManagerId: true },
    });
    if (!project) throw new NotFoundException('Project not found.');

    const assignments = await this.prisma.hrmProjectAssignment.findMany({
      where: { customerId: tenantId, projectId, isActive: true },
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            status: true,
            department: { select: { id: true, name: true, code: true } },
            designation: { select: { id: true, name: true } },
          },
        },
      },
    });

    return assignments
      .filter(
        (a) =>
          a.employee &&
          String(a.employee.status || '').toUpperCase() === 'ACTIVE' &&
          isDevelopmentDepartmentRecord(a.employee.department),
      )
      .map((a) => ({
        id: a.employee.id,
        employeeCode: a.employee.employeeCode,
        fullName: `${a.employee.firstName} ${a.employee.lastName}`.trim(),
        roleName: a.roleName,
        designation: a.employee.designation,
        department: a.employee.department,
        isOnline: this.gateway.isEmployeeOnline(a.employee.id),
      }));
  }

  async listProjectGroups(tenantId: number, employee: any, search?: string) {
    const all = await this.getConversations(tenantId, employee, { search });
    return all.filter((c) => c.type === DevChatConversationType.PROJECT_GROUP);
  }

  async updateProjectGroup(
    tenantId: number,
    employee: any,
    conversationId: number,
    dto: { title?: string; description?: string; imageUrl?: string; visibility?: string },
  ) {
    this.assertDevEmployee(employee);
    const { conv } = await this.assertConversationAccess(tenantId, conversationId, employee.id);
    if (conv.type !== DevChatConversationType.PROJECT_GROUP) {
      throw new BadRequestException('Only project group chats can be updated here.');
    }

    const updated = await this.prisma.devChatConversation.update({
      where: { id: conversationId },
      data: {
        title: dto.title !== undefined ? dto.title.trim() || conv.title : undefined,
        description: dto.description !== undefined ? dto.description.trim() || null : undefined,
        imageUrl: dto.imageUrl !== undefined ? dto.imageUrl.trim() || null : undefined,
        visibility: dto.visibility !== undefined ? dto.visibility : undefined,
      },
    });

    await this.prisma.devChatMembershipLog.create({
      data: {
        conversationId,
        employeeId: employee.id,
        actorEmployeeId: employee.id,
        action: 'GROUP_UPDATED',
        note: `Updated group details (${updated.title})`,
      },
    });

    this.gateway.emitToConversation(conversationId, 'group:updated', {
      conversationId,
      title: updated.title,
      description: updated.description,
      imageUrl: updated.imageUrl,
    });

    return this.getConversationDetails(tenantId, employee, conversationId);
  }

  async getMembershipHistory(tenantId: number, employee: any, conversationId: number) {
    this.assertDevEmployee(employee);
    await this.assertConversationAccess(tenantId, conversationId, employee.id);
    return this.prisma.devChatMembershipLog.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async syncEmployeeProjectAssignment(
    tenantId: number,
    projectId: number,
    employeeId: number,
    isAssigned: boolean,
    actorEmployeeId?: number | null,
  ) {
    const conv = await this.prisma.devChatConversation.findFirst({
      where: { customerId: tenantId, projectId, type: DevChatConversationType.PROJECT_GROUP },
    });
    if (!conv) return;

    if (isAssigned) {
      await this.prisma.devChatConversationMember.upsert({
        where: { conversationId_employeeId: { conversationId: conv.id, employeeId } },
        create: {
          conversationId: conv.id,
          employeeId,
          isActive: true,
          membershipStatus: 'ACTIVE',
          role: 'MEMBER',
        },
        update: {
          isActive: true,
          membershipStatus: 'ACTIVE',
          leftAt: null,
        },
      });
      await this.prisma.devChatMembershipLog.create({
        data: {
          conversationId: conv.id,
          employeeId,
          actorEmployeeId: actorEmployeeId || null,
          action: 'JOINED',
          note: 'Automatically added via Project Resources assignment',
        },
      });
      await this.gateway.joinEmployeeToConversation(employeeId, conv.id);
      this.gateway.emitToConversation(conv.id, 'group:member_joined', {
        conversationId: conv.id,
        employeeId,
      });
    } else {
      const now = new Date();
      await this.prisma.devChatConversationMember.updateMany({
        where: { conversationId: conv.id, employeeId },
        data: { isActive: false, leftAt: now, membershipStatus: 'REMOVED' },
      });
      await this.prisma.devChatMembershipLog.create({
        data: {
          conversationId: conv.id,
          employeeId,
          actorEmployeeId: actorEmployeeId || null,
          action: 'REMOVED',
          note: 'Access revoked after removal from project',
        },
      });
      this.gateway.emitToConversation(conv.id, 'group:member_removed', {
        conversationId: conv.id,
        employeeId,
      });
    }
  }

  async getConversationDetails(tenantId: number, employee: any, conversationId: number) {
    this.assertDevEmployee(employee);
    await this.assertConversationAccess(tenantId, conversationId, employee.id);

    const conv = await this.prisma.devChatConversation.findUnique({
      where: { id: conversationId },
      include: {
        project: { select: { id: true, name: true, code: true, status: true } },
        createdBy: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
        members: {
          where: { isActive: true },
          include: {
            employee: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                employeeCode: true,
                designation: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
    });
    if (!conv) throw new NotFoundException('Conversation not found.');

    const members = conv.members.map((m) => ({
      ...m,
      employee: {
        ...m.employee,
        fullName: `${m.employee.firstName} ${m.employee.lastName}`.trim(),
        isOnline: this.gateway.isEmployeeOnline(m.employee.id),
      },
    }));

    const onlineCount = members.filter((m) => m.employee.isOnline).length;
    const sharedAttachmentsRaw = await this.prisma.devChatAttachment.findMany({
      where: { deletedAt: null, message: { conversationId, deletedAt: null } },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
    const sharedMedia = await this.signAttachments(sharedAttachmentsRaw);

    const peer =
      conv.type === DevChatConversationType.DIRECT
        ? members.find((m) => m.employeeId !== employee.id)?.employee || null
        : null;

    return {
      ...conv,
      title:
        conv.type === DevChatConversationType.DIRECT
          ? peer?.fullName || 'Direct Chat'
          : conv.title || conv.project?.name || 'Project Group',
      peer,
      members,
      onlineCount,
      totalCount: members.length,
      sharedMedia,
    };
  }

  async addGroupMember(
    tenantId: number,
    employee: any,
    conversationId: number,
    targetEmployeeId: number,
  ) {
    this.assertDevEmployee(employee);
    const { conv } = await this.assertConversationAccess(tenantId, conversationId, employee.id);
    if (conv.type !== DevChatConversationType.PROJECT_GROUP) {
      throw new BadRequestException('Members can only be added to project group chats.');
    }

    const target = await this.prisma.employee.findFirst({
      where: { id: targetEmployeeId, customerId: tenantId, status: 'ACTIVE' },
      include: { department: { select: { id: true, name: true, code: true } } },
    });
    if (!target || !isDevelopmentDepartmentRecord(target.department)) {
      throw new BadRequestException('Only active Development Department employees can be added.');
    }

    await this.prisma.devChatConversationMember.upsert({
      where: { conversationId_employeeId: { conversationId, employeeId: targetEmployeeId } },
      create: { conversationId, employeeId: targetEmployeeId, isActive: true, membershipStatus: 'ACTIVE', role: 'MEMBER' },
      update: { isActive: true, membershipStatus: 'ACTIVE', leftAt: null },
    });
    await this.prisma.devChatMembershipLog.create({
      data: {
        conversationId,
        employeeId: targetEmployeeId,
        actorEmployeeId: employee.id,
        action: 'JOINED',
        note: 'Added to project group',
      },
    });
    await this.gateway.joinEmployeeToConversation(targetEmployeeId, conversationId);
    this.gateway.emitToConversation(conversationId, 'group:member_joined', {
      conversationId,
      employeeId: targetEmployeeId,
    });
    return this.getConversationDetails(tenantId, employee, conversationId);
  }

  async removeGroupMember(
    tenantId: number,
    employee: any,
    conversationId: number,
    targetEmployeeId: number,
  ) {
    this.assertDevEmployee(employee);
    const { conv } = await this.assertConversationAccess(tenantId, conversationId, employee.id);
    if (conv.type !== DevChatConversationType.PROJECT_GROUP) {
      throw new BadRequestException('Members can only be removed from project group chats.');
    }

    await this.prisma.devChatConversationMember.updateMany({
      where: { conversationId, employeeId: targetEmployeeId },
      data: { isActive: false, leftAt: new Date(), membershipStatus: 'REMOVED' },
    });
    await this.prisma.devChatMembershipLog.create({
      data: {
        conversationId,
        employeeId: targetEmployeeId,
        actorEmployeeId: employee.id,
        action: 'REMOVED',
        note: 'Removed from project group',
      },
    });
    this.gateway.emitToConversation(conversationId, 'group:member_removed', {
      conversationId,
      employeeId: targetEmployeeId,
    });
    return { removed: true };
  }

  private async signAttachments(attachments: any[]) {
    if (!attachments?.length || !this.s3Service) return attachments || [];
    return Promise.all(
      attachments.map(async (att) => ({
        ...att,
        signedUrl: await this.s3Service!.getPresignedUrl(att.storageKey, 900).catch(() => null),
      })),
    );
  }

  private async formatMessage(msg: any) {
    const attachments = await this.signAttachments(msg.attachments || []);
    return {
      ...msg,
      content: msg.deletedAt ? 'This message was deleted' : msg.content,
      isDeleted: Boolean(msg.deletedAt),
      sender: msg.sender
        ? {
            ...msg.sender,
            fullName: `${msg.sender.firstName} ${msg.sender.lastName}`.trim(),
          }
        : null,
      attachments,
    };
  }

  async getMessages(
    tenantId: number,
    employee: any,
    conversationId: number,
    query?: { beforeId?: number; limit?: number; search?: string },
  ) {
    this.assertDevEmployee(employee);
    await this.assertConversationAccess(tenantId, conversationId, employee.id);

    const limit = Math.min(100, Math.max(1, Number(query?.limit) || 40));
    const where: any = { conversationId };
    if (query?.beforeId) {
      where.id = { lt: Number(query.beforeId) };
    }
    if (query?.search?.trim()) {
      where.content = { contains: query.search.trim(), mode: 'insensitive' };
      where.deletedAt = null;
    }

    const rows = await this.prisma.devChatMessage.findMany({
      where,
      include: {
        sender: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
          },
        },
        replyTo: {
          select: {
            id: true,
            senderId: true,
            content: true,
            messageType: true,
            deletedAt: true,
            sender: { select: { id: true, firstName: true, lastName: true } },
          },
        },
        attachments: true,
        reactions: true,
        receipts: true,
      },
      orderBy: { id: 'desc' },
      take: limit,
    });

    const formatted = await Promise.all(rows.reverse().map((m) => this.formatMessage(m)));
    return {
      items: formatted,
      hasMore: rows.length === limit,
      oldestId: rows.length > 0 ? rows[0].id : null,
    };
  }

  private async resolveShareMetadata(
    tenantId: number,
    employeeId: number,
    referenceType?: string,
    referenceId?: number,
  ) {
    if (!referenceType || !referenceId) return null;
    const type = referenceType.toUpperCase();

    if (type === 'PROJECT') {
      const project = await this.prisma.hrmProject.findFirst({
        where: { id: referenceId, customerId: tenantId, deletedAt: null },
        select: { id: true, name: true, code: true, status: true, priority: true },
      });
      if (!project) throw new NotFoundException('Referenced project not found.');
      return {
        id: project.id,
        title: project.name,
        code: project.code,
        status: project.status,
        priority: project.priority,
      };
    }

    if (type === 'TASK') {
      const task = await this.prisma.hrmProjectTask.findFirst({
        where: { id: referenceId, customerId: tenantId, deletedAt: null },
        include: { project: { select: { id: true, name: true, code: true } } },
      });
      if (!task) throw new NotFoundException('Referenced task not found.');
      return {
        id: task.id,
        title: task.title,
        status: task.status,
        priority: task.priority,
        projectId: task.projectId,
        projectName: task.project?.name,
        projectCode: task.project?.code,
      };
    }

    if (type === 'ISSUE') {
      const issue = await this.prisma.hrmProjectIssue.findFirst({
        where: { id: referenceId, customerId: tenantId },
        include: { project: { select: { id: true, name: true, code: true } } },
      });
      if (!issue) throw new NotFoundException('Referenced issue not found.');
      return {
        id: issue.id,
        title: issue.title,
        issueKey: `ISS-${issue.id}`,
        status: issue.status,
        severity: issue.severity,
        priority: issue.priority,
        projectId: issue.projectId,
        projectName: issue.project?.name,
      };
    }

    throw new BadRequestException('Unsupported shared referenceType.');
  }

  async sendMessage(
    tenantId: number,
    employee: any,
    conversationId: number,
    dto: {
      clientMessageId?: string;
      messageType?: DevChatMessageType;
      content?: string;
      replyToMessageId?: number;
      referenceType?: string;
      referenceId?: number;
      attachments?: Array<{
        fileName: string;
        fileType: string;
        fileSize: number;
        storageKey: string;
      }>;
    },
  ) {
    this.assertDevEmployee(employee);
    const { conv } = await this.assertConversationAccess(tenantId, conversationId, employee.id);

    if (dto.clientMessageId) {
      const existing = await this.prisma.devChatMessage.findFirst({
        where: {
          conversationId,
          senderId: employee.id,
          clientMessageId: dto.clientMessageId,
        },
        include: {
          sender: {
            select: { id: true, firstName: true, lastName: true, employeeCode: true },
          },
          replyTo: true,
          attachments: true,
          reactions: true,
          receipts: true,
        },
      });
      if (existing) {
        return this.formatMessage(existing);
      }
    }

    const hasAttachments = Boolean(dto.attachments && dto.attachments.length > 0);
    const hasRef = Boolean(dto.referenceType && dto.referenceId);
    const trimmedContent = dto.content?.trim() || '';

    if (!trimmedContent && !hasAttachments && !hasRef) {
      throw new BadRequestException('Message content, attachment, or shared reference is required.');
    }

    if (dto.replyToMessageId) {
      const replyTarget = await this.prisma.devChatMessage.findFirst({
        where: { id: dto.replyToMessageId, conversationId },
        select: { id: true },
      });
      if (!replyTarget) {
        throw new BadRequestException('Reply target message does not belong to this conversation.');
      }
    }

    const referenceMeta = hasRef
      ? await this.resolveShareMetadata(tenantId, employee.id, dto.referenceType, dto.referenceId)
      : null;

    let msgType: DevChatMessageType = dto.messageType || DevChatMessageType.TEXT;
    if (hasRef && dto.referenceType) {
      const rt = dto.referenceType.toUpperCase();
      msgType =
        rt === 'PROJECT'
          ? DevChatMessageType.PROJECT_REF
          : rt === 'TASK'
            ? DevChatMessageType.TASK_REF
            : DevChatMessageType.ISSUE_REF;
    } else if (hasAttachments && !dto.messageType) {
      const cat = String((dto.attachments![0] as any).attachmentType || '').toUpperCase();
      const firstType = (dto.attachments![0].fileType || '').toLowerCase();
      if (cat === 'IMAGE' || firstType.startsWith('image/')) {
        msgType = DevChatMessageType.IMAGE;
      } else if (cat === 'VIDEO' || firstType.startsWith('video/')) {
        msgType = DevChatMessageType.VIDEO;
      } else if (cat === 'AUDIO' || firstType.startsWith('audio/')) {
        msgType = DevChatMessageType.AUDIO;
      } else if (cat === 'PDF' || firstType === 'application/pdf') {
        msgType = DevChatMessageType.PDF;
      } else if (cat === 'ARCHIVE') {
        msgType = DevChatMessageType.ARCHIVE;
      } else if (cat === 'CODE') {
        msgType = DevChatMessageType.CODE;
      } else {
        msgType = DevChatMessageType.DOCUMENT;
      }
    }

    const activeMembers = await this.prisma.devChatConversationMember.findMany({
      where: { conversationId, isActive: true, employeeId: { not: employee.id } },
      include: {
        employee: {
          select: { id: true, userId: true, firstName: true, lastName: true, employeeCode: true },
        },
      },
    });

    const previewText =
      trimmedContent ||
      (hasRef ? `Shared ${dto.referenceType?.toLowerCase()}: ${referenceMeta?.title || ''}` : '') ||
      (hasAttachments ? `Sent attachment: ${dto.attachments![0].fileName}` : 'New message');

    const created = await this.prisma.$transaction(async (tx) => {
      const msg = await tx.devChatMessage.create({
        data: {
          conversationId,
          senderId: employee.id,
          clientMessageId: dto.clientMessageId || null,
          messageType: msgType,
          content: trimmedContent || null,
          replyToMessageId: dto.replyToMessageId || null,
          referenceType: hasRef ? dto.referenceType!.toUpperCase() : null,
          referenceId: hasRef ? dto.referenceId! : null,
          referenceMeta: referenceMeta ?? undefined,
          attachments: hasAttachments
            ? {
                create: dto.attachments!.map((a: any) => ({
                  uploadedById: employee.id,
                  fileName: a.fileName,
                  originalFileName: a.originalFileName || a.fileName,
                  storedFileName: a.storedFileName || a.fileName,
                  fileType: a.fileType,
                  fileExtension: a.fileExtension || null,
                  fileSize: a.fileSize,
                  storageKey: a.storageKey,
                  attachmentType: a.attachmentType || 'DOCUMENT',
                  uploadStatus: 'COMPLETED',
                })),
              }
            : undefined,
          receipts:
            activeMembers.length > 0
              ? {
                  create: activeMembers.map((m) => ({
                    employeeId: m.employeeId,
                    deliveredAt: this.gateway.isEmployeeOnline(m.employeeId) ? new Date() : null,
                  })),
                }
              : undefined,
        },
        include: {
          sender: {
            select: { id: true, firstName: true, lastName: true, employeeCode: true },
          },
          replyTo: {
            select: {
              id: true,
              senderId: true,
              content: true,
              messageType: true,
              deletedAt: true,
              sender: { select: { id: true, firstName: true, lastName: true } },
            },
          },
          attachments: true,
          reactions: true,
          receipts: true,
        },
      });

      await tx.devChatConversation.update({
        where: { id: conversationId },
        data: {
          lastMessageAt: msg.createdAt,
          lastMessageText: previewText.slice(0, 200),
        },
      });

      return msg;
    });

    const formatted = await this.formatMessage(created);

    const replyTargetMsg = dto.replyToMessageId
      ? await this.prisma.devChatMessage.findFirst({
          where: { id: dto.replyToMessageId, conversationId },
          select: { senderId: true },
        })
      : null;

    this.gateway.emitToConversation(conversationId, 'message:new', formatted);
    for (const m of activeMembers) {
      this.gateway.emitToEmployee(m.employeeId, 'conversation:updated', {
        conversationId,
        lastMessageAt: created.createdAt,
        lastMessageText: previewText.slice(0, 200),
        senderId: employee.id,
      });

      if (!m.mutedNotifications && m.employee?.userId) {
        const senderName = `${employee.firstName} ${employee.lastName}`.trim();
        const lowerText = trimmedContent.toLowerCase();
        const empFirst = String(m.employee.firstName || '').toLowerCase();
        const empCode = String(m.employee.employeeCode || '').toLowerCase();
        const isMentioned =
          trimmedContent.includes('@') &&
          ((empFirst.length > 0 && lowerText.includes(`@${empFirst}`)) ||
            (empCode.length > 0 && lowerText.includes(`@${empCode}`)));
        const isReplyToRecipient = replyTargetMsg?.senderId === m.employeeId;

        const notificationType = isMentioned
          ? 'CHAT_MENTION'
          : isReplyToRecipient
            ? 'CHAT_REPLY'
            : hasAttachments
              ? 'CHAT_ATTACHMENT'
              : conv.type === DevChatConversationType.PROJECT_GROUP
                ? 'CHAT_GROUP_MESSAGE'
                : 'CHAT_DIRECT_MESSAGE';

        const title =
          conv.type === DevChatConversationType.PROJECT_GROUP
            ? `${conv.title || 'Project Chat'} · ${senderName}`
            : isMentioned
              ? `${senderName} mentioned you`
              : senderName;

        await this.dispatchChatPush({
          tenantId,
          recipientEmployeeId: m.employeeId,
          recipientUserId: m.employee.userId,
          notificationType,
          conversationId,
          conversationType: conv.type,
          projectId: conv.projectId ?? undefined,
          messageId: created.id,
          senderId: employee.id,
          title,
          body: previewText.slice(0, 140),
          isMuted: m.mutedNotifications,
        });
      }
    }

    return formatted;
  }

  async editMessage(tenantId: number, employee: any, messageId: number, content: string) {
    this.assertDevEmployee(employee);
    const msg = await this.prisma.devChatMessage.findUnique({
      where: { id: messageId },
      include: { conversation: { select: { customerId: true } } },
    });
    if (!msg || msg.conversation.customerId !== tenantId) {
      throw new NotFoundException('Message not found.');
    }
    if (msg.senderId !== employee.id) {
      throw new ForbiddenException('You can only edit your own messages.');
    }
    if (msg.deletedAt) {
      throw new BadRequestException('Deleted messages cannot be edited.');
    }
    const trimmed = content?.trim();
    if (!trimmed) throw new BadRequestException('Message content cannot be empty.');

    const updated = await this.prisma.devChatMessage.update({
      where: { id: messageId },
      data: { content: trimmed, editedAt: new Date() },
      include: {
        sender: {
          select: { id: true, firstName: true, lastName: true, employeeCode: true },
        },
        attachments: true,
        reactions: true,
        receipts: true,
      },
    });

    const formatted = await this.formatMessage(updated);
    this.gateway.emitToConversation(msg.conversationId, 'message:edited', formatted);
    return formatted;
  }

  async deleteMessage(tenantId: number, employee: any, messageId: number) {
    this.assertDevEmployee(employee);
    const msg = await this.prisma.devChatMessage.findUnique({
      where: { id: messageId },
      include: { conversation: { select: { customerId: true } } },
    });
    if (!msg || msg.conversation.customerId !== tenantId) {
      throw new NotFoundException('Message not found.');
    }
    if (msg.senderId !== employee.id) {
      throw new ForbiddenException('You can only delete your own messages.');
    }

    const updated = await this.prisma.devChatMessage.update({
      where: { id: messageId },
      data: { deletedAt: new Date(), content: null },
    });

    this.gateway.emitToConversation(msg.conversationId, 'message:deleted', {
      conversationId: msg.conversationId,
      messageId: updated.id,
      deletedAt: updated.deletedAt,
    });
    return { deleted: true, id: updated.id };
  }

  async toggleReaction(tenantId: number, employee: any, messageId: number, reaction: string) {
    this.assertDevEmployee(employee);
    const msg = await this.prisma.devChatMessage.findUnique({
      where: { id: messageId },
      include: { conversation: { select: { customerId: true } } },
    });
    if (!msg || msg.conversation.customerId !== tenantId) {
      throw new NotFoundException('Message not found.');
    }
    await this.assertConversationAccess(tenantId, msg.conversationId, employee.id);

    const existing = await this.prisma.devChatMessageReaction.findUnique({
      where: {
        messageId_employeeId_reaction: {
          messageId,
          employeeId: employee.id,
          reaction,
        },
      },
    });

    if (existing) {
      await this.prisma.devChatMessageReaction.delete({ where: { id: existing.id } });
    } else {
      await this.prisma.devChatMessageReaction.create({
        data: { messageId, employeeId: employee.id, reaction },
      });
    }

    const reactions = await this.prisma.devChatMessageReaction.findMany({ where: { messageId } });
    this.gateway.emitToConversation(msg.conversationId, 'message:reaction', {
      conversationId: msg.conversationId,
      messageId,
      reactions,
    });
    return { messageId, reactions };
  }

  async markConversationRead(tenantId: number, employee: any, conversationId: number) {
    this.assertDevEmployee(employee);
    const { member } = await this.assertConversationAccess(tenantId, conversationId, employee.id);
    const now = new Date();

    await this.prisma.$transaction([
      this.prisma.devChatConversationMember.update({
        where: { id: member.id },
        data: { lastReadAt: now },
      }),
      this.prisma.devChatMessageReceipt.updateMany({
        where: {
          employeeId: employee.id,
          readAt: null,
          message: { conversationId },
        },
        data: {
          readAt: now,
          deliveredAt: now,
        },
      }),
    ]);

    this.gateway.emitToConversation(conversationId, 'message:read', {
      conversationId,
      employeeId: employee.id,
      readAt: now.toISOString(),
    });
    this.gateway.emitToEmployee(employee.id, 'conversation:updated', {
      conversationId,
      readAt: now.toISOString(),
    });
    return { readAt: now.toISOString() };
  }

  async getNotificationPreferences(employee: any) {
    this.assertDevEmployee(employee);
    const existing = await this.prisma.devChatNotificationPreference.findUnique({
      where: { employeeId: employee.id },
    });
    if (existing) return existing;
    return this.prisma.devChatNotificationPreference.create({
      data: { employeeId: employee.id },
    });
  }

  async updateNotificationPreferences(
    employee: any,
    dto: {
      directMessages?: boolean;
      projectGroups?: boolean;
      mentions?: boolean;
      attachments?: boolean;
      soundEnabled?: boolean;
      showMessagePreview?: boolean;
    },
  ) {
    this.assertDevEmployee(employee);
    return this.prisma.devChatNotificationPreference.upsert({
      where: { employeeId: employee.id },
      create: {
        employeeId: employee.id,
        directMessages: dto.directMessages ?? true,
        projectGroups: dto.projectGroups ?? true,
        mentions: dto.mentions ?? true,
        attachments: dto.attachments ?? true,
        soundEnabled: dto.soundEnabled ?? true,
        showMessagePreview: dto.showMessagePreview ?? true,
      },
      update: {
        directMessages: dto.directMessages,
        projectGroups: dto.projectGroups,
        mentions: dto.mentions,
        attachments: dto.attachments,
        soundEnabled: dto.soundEnabled,
        showMessagePreview: dto.showMessagePreview,
      },
    });
  }

  async setConversationMuted(
    tenantId: number,
    employee: any,
    conversationId: number,
    muted: boolean,
  ) {
    this.assertDevEmployee(employee);
    const { member } = await this.assertConversationAccess(tenantId, conversationId, employee.id);
    await this.prisma.devChatConversationMember.update({
      where: { id: member.id },
      data: { mutedNotifications: Boolean(muted) },
    });
    return { conversationId, mutedNotifications: Boolean(muted) };
  }

  private async dispatchChatPush(params: {
    tenantId: number;
    recipientEmployeeId: number;
    recipientUserId: number;
    notificationType: string;
    conversationId: number;
    conversationType: string;
    projectId?: number;
    messageId?: number;
    senderId: number;
    title: string;
    body: string;
    isMuted: boolean;
  }) {
    if (params.isMuted || !this.notificationService) return;
    try {
      const pref = await this.prisma.devChatNotificationPreference.findUnique({
        where: { employeeId: params.recipientEmployeeId },
      });
      if (pref) {
        if (params.notificationType === 'CHAT_DIRECT_MESSAGE' && !pref.directMessages) return;
        if (params.notificationType === 'CHAT_GROUP_MESSAGE' && !pref.projectGroups) return;
        if (params.notificationType === 'CHAT_MENTION' && !pref.mentions) return;
        if (params.notificationType === 'CHAT_ATTACHMENT' && !pref.attachments) return;
      }

      const showPreview = pref ? pref.showMessagePreview : true;
      const soundEnabled = pref ? pref.soundEnabled : true;
      const safeBody = showPreview ? params.body : 'You have a new message';

      const svc: any = this.notificationService;
      if (typeof svc.sendPushNotification === 'function') {
        await svc.sendPushNotification({
          userId: params.recipientUserId,
          customerId: params.tenantId,
          title: params.title,
          body: safeBody,
          type: 'DEV_CHAT',
          data: {
            notificationType: params.notificationType,
            conversationId: String(params.conversationId),
            conversationType: params.conversationType,
            senderId: String(params.senderId),
            ...(params.messageId ? { messageId: String(params.messageId) } : {}),
            ...(params.projectId ? { projectId: String(params.projectId) } : {}),
            soundEnabled: soundEnabled ? 'true' : 'false',
          },
        });
      }
    } catch {
      // Do not fail message persistence if FCM dispatch fails
    }
  }

  async uploadAttachment(
    tenantId: number,
    employee: any,
    conversationId: number,
    file?: Express.Multer.File,
  ) {
    this.assertDevEmployee(employee);
    if (!conversationId || Number.isNaN(conversationId)) {
      throw new BadRequestException('conversationId is required.');
    }
    if (!file) {
      throw new BadRequestException('File is required.');
    }
    await this.assertConversationAccess(tenantId, conversationId, employee.id);

    const validated = validateChatAttachment(file, this.getMaxAttachmentBytes());
    if (!this.s3Service) {
      throw new BadRequestException('S3 storage service is not configured.');
    }

    const storageKey = `dev-chat/${tenantId}/${conversationId}/${validated.storedFileName}`;
    try {
      await this.s3Service.uploadBuffer(validated.buffer, storageKey, validated.mimeType);
    } catch (err: any) {
      this.logger.error(
        `[DEV_CHAT_UPLOAD_FAIL] tenant=${tenantId} emp=${employee.id} conv=${conversationId} key=${storageKey} err=${err?.message || err}`,
      );
      if (err?.status && err?.response) throw err;
      throw new BadRequestException(
        err?.message || 'Unable to store attachment. Please verify storage configuration.',
      );
    }
    const signedUrl = await this.s3Service.getPresignedUrl(storageKey, 900).catch(() => null);

    this.logger.log(
      `[DEV_CHAT_UPLOAD] tenant=${tenantId} emp=${employee.id} conv=${conversationId} ext=${validated.extension} size=${validated.buffer.length}`,
    );

    return {
      storageKey,
      fileName: validated.originalFileName,
      originalFileName: validated.originalFileName,
      storedFileName: validated.storedFileName,
      fileType: validated.mimeType,
      fileExtension: validated.extension,
      fileSize: validated.buffer.length,
      attachmentType: validated.attachmentType,
      uploadStatus: 'COMPLETED',
      signedUrl,
    };
  }

  async getAttachmentMetadata(tenantId: number, employee: any, attachmentId: number) {
    this.assertDevEmployee(employee);
    const att = await this.prisma.devChatAttachment.findFirst({
      where: { id: attachmentId, deletedAt: null },
      include: { message: { select: { conversationId: true } } },
    });
    if (!att) throw new NotFoundException('Attachment not found.');
    await this.assertConversationAccess(tenantId, att.message.conversationId, employee.id);
    const signedUrl = this.s3Service
      ? await this.s3Service.getPresignedUrl(att.storageKey, 900).catch(() => null)
      : null;
    return { ...att, signedUrl };
  }

  async getAttachmentSignedUrl(tenantId: number, employee: any, attachmentId: number) {
    this.assertDevEmployee(employee);
    const att = await this.prisma.devChatAttachment.findFirst({
      where: { id: attachmentId, deletedAt: null },
      include: { message: { select: { conversationId: true } } },
    });
    if (!att) throw new NotFoundException('Attachment not found.');
    await this.assertConversationAccess(tenantId, att.message.conversationId, employee.id);
    if (!this.s3Service) {
      throw new BadRequestException('S3 storage service is not configured.');
    }
    const signedUrl = await this.s3Service.getPresignedUrl(att.storageKey, 900);
    this.logger.log(
      `[DEV_CHAT_DOWNLOAD] tenant=${tenantId} emp=${employee.id} attachment=${attachmentId}`,
    );
    return {
      signedUrl,
      expiresInSeconds: 900,
      fileName: att.originalFileName || att.fileName,
      fileType: att.fileType,
      fileSize: att.fileSize,
    };
  }

  async deleteAttachment(tenantId: number, employee: any, attachmentId: number) {
    this.assertDevEmployee(employee);
    const att = await this.prisma.devChatAttachment.findFirst({
      where: { id: attachmentId, deletedAt: null },
      include: { message: { select: { conversationId: true, senderId: true } } },
    });
    if (!att) throw new NotFoundException('Attachment not found.');
    await this.assertConversationAccess(tenantId, att.message.conversationId, employee.id);
    if (att.uploadedById !== employee.id && att.message.senderId !== employee.id) {
      throw new ForbiddenException('You can only delete your own attachments.');
    }
    await this.prisma.devChatAttachment.update({
      where: { id: attachmentId },
      data: { deletedAt: new Date() },
    });
    return { deleted: true, id: attachmentId };
  }
}
