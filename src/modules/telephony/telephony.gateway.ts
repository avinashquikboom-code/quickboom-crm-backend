import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';

@Injectable()
@WebSocketGateway({
  path: '/ws/telephony',
  namespace: '/ws/telephony',
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
    credentials: true,
  },
})
export class TelephonyGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(TelephonyGateway.name);

  constructor(
    @Optional() private readonly jwtService?: JwtService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  async handleConnection(client: Socket) {
    const authHeader = client.handshake.headers?.authorization;
    const token =
      client.handshake.auth?.token ||
      (typeof authHeader === 'string' ? authHeader.replace(/^Bearer\s+/i, '').trim() : null) ||
      (client.handshake.query?.token as string);

    if (!token || !this.jwtService) {
      client.disconnect(true);
      return;
    }

    try {
      const secret = this.configService?.get<string>('JWT_SECRET') || process.env.JWT_SECRET;
      const payload: any = this.jwtService.verify(token, { secret });
      const role = String(payload?.role || '').toUpperCase();
      if (role === 'SUPER_ADMIN' || role === 'ADMIN' || role === 'COMPANY_ADMIN') {
        client.join('telephony:admin');
      }
      if (payload?.employeeId) {
        client.join(`telephony:employee:${payload.employeeId}`);
      }
      if (payload?.sub) {
        client.join(`telephony:user:${payload.sub}`);
      }
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.debug(`Telephony socket disconnected: ${client.id}`);
  }

  emitCallUpdate(call: any) {
    if (!this.server) return;
    this.server.to('telephony:admin').emit('CALL_STATE_CHANGED', call);
    if (call?.employeeId) {
      this.server.to(`telephony:employee:${call.employeeId}`).emit('CALL_STATE_CHANGED', call);
    }
  }

  emitIncomingCall(call: any, employeeIds: number[] = []) {
    if (!this.server) return;
    this.server.to('telephony:admin').emit('INCOMING_CALL', call);
    for (const empId of employeeIds) {
      this.server.to(`telephony:employee:${empId}`).emit('INCOMING_CALL', call);
    }
  }
}
