import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule } from '@nestjs/config';
import { WorkController } from './work.controller';
import { WorkService } from './work.service';
import { WorkPermissionService } from './work-permission.service';
import { WorkChangeRequestService } from './work-change-request.service';
import { PlanScheduleGateway } from './plan-schedule.gateway';
import { PrismaModule } from '../../prisma/prisma.module';
import { NotificationModule } from '../notification/notification.module';

@Module({
  imports: [PrismaModule, JwtModule.register({}), ConfigModule, NotificationModule],
  controllers: [WorkController],
  providers: [WorkService, WorkPermissionService, PlanScheduleGateway, WorkChangeRequestService],
  exports: [WorkService, WorkPermissionService, PlanScheduleGateway],
})
export class WorkModule {}

