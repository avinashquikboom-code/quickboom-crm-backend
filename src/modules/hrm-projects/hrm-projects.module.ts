import { Module, forwardRef } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../../prisma/prisma.module';
import { S3Module } from '../s3/s3.module';
import { NotificationModule } from '../notification/notification.module';
import { OvertimeModule } from '../overtime/overtime.module';
import { HrmProjectsController } from './hrm-projects.controller';
import { DevAppController } from './dev-app.controller';
import { DevChatController } from './dev-chat.controller';
import { HrmProjectsService } from './hrm-projects.service';
import { WorkSessionService } from './work-session.service';
import { DevChatService } from './dev-chat.service';
import { DevChatGateway } from './dev-chat.gateway';
import { DevelopmentDepartmentGuard } from '../../common/guards/development-department.guard';

@Module({
  imports: [
    PrismaModule,
    S3Module,
    OvertimeModule,
    ConfigModule,
    JwtModule.register({}),
    forwardRef(() => NotificationModule),
  ],
  controllers: [HrmProjectsController, DevAppController, DevChatController],
  providers: [
    HrmProjectsService,
    WorkSessionService,
    DevChatService,
    DevChatGateway,
    DevelopmentDepartmentGuard,
  ],
  exports: [HrmProjectsService, WorkSessionService, DevChatService],
})
export class HrmProjectsModule {}
