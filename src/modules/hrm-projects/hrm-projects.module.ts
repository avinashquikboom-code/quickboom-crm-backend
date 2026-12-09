import { Module, forwardRef } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { S3Module } from '../s3/s3.module';
import { NotificationModule } from '../notification/notification.module';
import { HrmProjectsController } from './hrm-projects.controller';
import { HrmProjectsService } from './hrm-projects.service';

@Module({
  imports: [PrismaModule, S3Module, forwardRef(() => NotificationModule)],
  controllers: [HrmProjectsController],
  providers: [HrmProjectsService],
  exports: [HrmProjectsService],
})
export class HrmProjectsModule {}
