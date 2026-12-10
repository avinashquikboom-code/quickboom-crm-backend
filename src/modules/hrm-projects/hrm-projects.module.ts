import { Module, forwardRef } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { S3Module } from '../s3/s3.module';
import { NotificationModule } from '../notification/notification.module';
import { OvertimeModule } from '../overtime/overtime.module';
import { HrmProjectsController } from './hrm-projects.controller';
import { DevAppController } from './dev-app.controller';
import { HrmProjectsService } from './hrm-projects.service';
import { WorkSessionService } from './work-session.service';
import { DevelopmentDepartmentGuard } from '../../common/guards/development-department.guard';

@Module({
  imports: [
    PrismaModule,
    S3Module,
    OvertimeModule,
    forwardRef(() => NotificationModule),
  ],
  controllers: [HrmProjectsController, DevAppController],
  providers: [HrmProjectsService, WorkSessionService, DevelopmentDepartmentGuard],
  exports: [HrmProjectsService, WorkSessionService],
})
export class HrmProjectsModule {}
