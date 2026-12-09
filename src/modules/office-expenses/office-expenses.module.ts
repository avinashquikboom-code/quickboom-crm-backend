import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { S3Module } from '../s3/s3.module';
import { NotificationModule } from '../notification/notification.module';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { OfficeExpensesController } from './office-expenses.controller';
import { OfficeExpensesService } from './office-expenses.service';

@Module({
  imports: [PrismaModule, S3Module, NotificationModule, AuditLogModule],
  controllers: [OfficeExpensesController],
  providers: [OfficeExpensesService],
  exports: [OfficeExpensesService],
})
export class OfficeExpensesModule {}
