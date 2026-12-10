import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { S3Module } from '../s3/s3.module';
import { NotificationModule } from '../notification/notification.module';
import { EmailModule } from '../email/email.module';
import {
  AdminStorageController,
  MobileEmployeeStorageController,
  PublicFileShareController,
} from './storage-management.controller';
import { StorageManagementService } from './storage-management.service';

@Module({
  imports: [PrismaModule, S3Module, NotificationModule, EmailModule],
  controllers: [AdminStorageController, MobileEmployeeStorageController, PublicFileShareController],
  providers: [StorageManagementService],
  exports: [StorageManagementService],
})
export class StorageManagementModule {}
