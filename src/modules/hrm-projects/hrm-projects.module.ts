import { Module, forwardRef } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { S3Module } from '../s3/s3.module';
import { NotificationModule } from '../notification/notification.module';
import { HrmProjectsController } from './hrm-projects.controller';
import { DevAppController } from './dev-app.controller';
import { HrmProjectsService } from './hrm-projects.service';
import { DevelopmentDepartmentGuard } from '../../common/guards/development-department.guard';

@Module({
  imports: [PrismaModule, S3Module, forwardRef(() => NotificationModule)],
  controllers: [HrmProjectsController, DevAppController],
  providers: [HrmProjectsService, DevelopmentDepartmentGuard],
  exports: [HrmProjectsService],
})
export class HrmProjectsModule {}
