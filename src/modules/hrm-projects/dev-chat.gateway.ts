import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../../prisma/prisma.service';
import { isDevelopmentDepartmentRecord } from '../../common/guards/development-department.guard';

@Injectable()
@WebSocketGateway({
  path: '/ws/dev-chat',
  namespace: '/ws/dev-chat',
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
    credentials: true,
  },
})
export class DevChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(DevChatGateway.name);
  private readonly onlineSockets = new Map<number, Set<string>>();

  constructor(
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly jwtService?: JwtService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  async handleConnection(client: Socket) {
    const authHeader = client.handshake.headers?.authorization;
    const token =
      client.handshake.auth?.token ||
      (typeof authHeader === 'string'
        ? authHeader.replace(/^Bearer\s+/i, '').trim()
        : null) ||
      (client.handshake.query?.token as string);

    if (!token || !this.jwtService || !this.prisma) {
      client.emit('error', { statusCode: 401, message: 'Authentication token required.' });
      client.disconnect(true);
      return;
    }

    try {
      const secret =
        this.configService?.get<string>('JWT_SECRET') ||
        'quikboom_super_secret_jwt_access_key_2026';
      const payload: any = this.jwtService.verify(String(token).trim(), { secret });
      const userId = Number(payload.sub ?? payload.id ?? payload.userId);

      const employee = await this.prisma.employee.findFirst({
        where: { userId },
        include: {
          department: { select: { id: true, name: true, code: true } },
          user: { select: { id: true, isActive: true, deletedAt: true } },
        },
      });

      if (
        !employee ||
        String(employee.status || '').toUpperCase() !== 'ACTIVE' ||
        !employee.user?.isActive ||
        employee.user?.deletedAt !== null ||
        !isDevelopmentDepartmentRecord(employee.department)
      ) {
        client.emit('error', { statusCode: 403, message: 'Development Department access required.' });
        client.disconnect(true);
        return;
      }

      client.data.employeeId = employee.id;
      client.data.tenantId = employee.customerId;
      client.data.employeeName = `${employee.firstName} ${employee.lastName}`.trim();

      await client.join(`emp:${employee.id}`);
      await client.join(`tenant:${employee.customerId}`);

      const memberships = await this.prisma.devChatConversationMember.findMany({
        where: { employeeId: employee.id, isActive: true },
        select: { conversationId: true },
      });
      for (const m of memberships) {
        await client.join(`conv:${m.conversationId}`);
      }

      const wasOffline = !this.onlineSockets.has(employee.id);
      const sockets = this.onlineSockets.get(employee.id) || new Set<string>();
      sockets.add(client.id);
      this.onlineSockets.set(employee.id, sockets);

      if (wasOffline) {
        this.server
          ?.to(`tenant:${employee.customerId}`)
          .emit('user:online', { employeeId: employee.id, isOnline: true });
      }
    } catch (err: any) {
      this.logger.warn(`[DEV_CHAT_AUTH_REJECTED] ${err?.message || 'Invalid token'}`);
      client.emit('error', { statusCode: 401, message: 'Invalid or expired token.' });
      client.disconnect(true);
    }
  }

  async handleDisconnect(client: Socket) {
    const employeeId = Number(client.data?.employeeId || 0);
    const tenantId = Number(client.data?.tenantId || 0);
    if (!employeeId) return;

    const sockets = this.onlineSockets.get(employeeId);
    if (!sockets) return;
    sockets.delete(client.id);
    if (sockets.size === 0) {
      this.onlineSockets.delete(employeeId);
      if (tenantId) {
        this.server?.to(`tenant:${tenantId}`).emit('user:offline', {
          employeeId,
          isOnline: false,
          lastSeenAt: new Date().toISOString(),
        });
      }
    }
  }

  isEmployeeOnline(employeeId: number): boolean {
    const set = this.onlineSockets.get(employeeId);
    return Boolean(set && set.size > 0);
  }

  emitToConversation(conversationId: number, event: string, payload: any) {
    this.server?.to(`conv:${conversationId}`).emit(event, payload);
  }

  emitToEmployee(employeeId: number, event: string, payload: any) {
    this.server?.to(`emp:${employeeId}`).emit(event, payload);
  }

  async joinEmployeeToConversation(employeeId: number, conversationId: number) {
    const sockets = this.onlineSockets.get(employeeId);
    if (!sockets || !this.server) return;
    for (const sid of sockets) {
      const sock = this.server.sockets.sockets.get(sid);
      if (sock) {
        await sock.join(`conv:${conversationId}`);
      }
    }
  }

  @SubscribeMessage('conversation:join')
  async handleJoinConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { conversationId?: number },
  ) {
    const employeeId = Number(client.data?.employeeId || 0);
    const conversationId = Number(body?.conversationId || 0);
    if (!employeeId || !conversationId || !this.prisma) return;

    const member = await this.prisma.devChatConversationMember.findFirst({
      where: { conversationId, employeeId, isActive: true },
    });
    if (member) {
      await client.join(`conv:${conversationId}`);
    }
  }

  @SubscribeMessage('typing:start')
  async handleTypingStart(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { conversationId?: number },
  ) {
    const employeeId = Number(client.data?.employeeId || 0);
    const conversationId = Number(body?.conversationId || 0);
    if (!employeeId || !conversationId || !this.prisma) return;

    const member = await this.prisma.devChatConversationMember.findFirst({
      where: { conversationId, employeeId, isActive: true },
    });
    if (!member) return;

    client.to(`conv:${conversationId}`).emit('typing:start', {
      conversationId,
      employeeId,
      employeeName: client.data?.employeeName || 'Developer',
    });
  }

  @SubscribeMessage('typing:stop')
  async handleTypingStop(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { conversationId?: number },
  ) {
    const employeeId = Number(client.data?.employeeId || 0);
    const conversationId = Number(body?.conversationId || 0);
    if (!employeeId || !conversationId) return;

    client.to(`conv:${conversationId}`).emit('typing:stop', {
      conversationId,
      employeeId,
    });
  }
}
