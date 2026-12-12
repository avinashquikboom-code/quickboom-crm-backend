import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { S3Module } from '../s3/s3.module';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { DynamicFormsService } from './dynamic-forms.service';
import { DynamicFormsAdminController } from './dynamic-forms-admin.controller';
import { DynamicFormsPublicController } from './dynamic-forms-public.controller';

@Module({
  imports: [PrismaModule, S3Module, AuditLogModule],
  controllers: [DynamicFormsAdminController, DynamicFormsPublicController],
  providers: [DynamicFormsService],
  exports: [DynamicFormsService],
})
export class DynamicFormsModule {}
