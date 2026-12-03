import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { MetaBillingController } from './meta-billing.controller';
import { MetaBillingService } from './meta-billing.service';
import { MetaGraphClientService } from './meta-graph-client.service';

@Module({
  imports: [PrismaModule, AuditLogModule],
  controllers: [MetaBillingController],
  providers: [MetaBillingService, MetaGraphClientService],
  exports: [MetaBillingService, MetaGraphClientService],
})
export class MetaBillingModule {}
