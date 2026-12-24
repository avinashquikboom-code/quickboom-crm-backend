import { Module } from '@nestjs/common';
import { InvoiceController } from './invoice.controller';
import { InvoiceService } from './invoice.service';
import { FinancialMetricsService } from './financial-metrics.service';
import { GstInvoiceController } from './gst-invoice.controller';
import { GstInvoiceService } from './gst-invoice.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { EmailModule } from '../email/email.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { S3Module } from '../s3/s3.module';
import { NotificationModule } from '../notification/notification.module';
import { AuditLogModule } from '../audit-log/audit-log.module';

@Module({
  imports: [
    PrismaModule,
    EmailModule,
    WhatsappModule,
    S3Module,
    NotificationModule,
    AuditLogModule,
  ],
  controllers: [InvoiceController, GstInvoiceController],
  providers: [InvoiceService, FinancialMetricsService, GstInvoiceService],
  exports: [InvoiceService, FinancialMetricsService, GstInvoiceService],
})
export class InvoiceModule {}
