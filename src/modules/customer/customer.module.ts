import { Module } from '@nestjs/common';
import { CustomerController } from './customer.controller';
import { CustomerService } from './customer.service';
import { CustomerMobilePermissionService } from './customer-mobile-permission.service';
import { ShowcaseController } from './showcase.controller';
import { ShowcaseService } from './showcase.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { ScheduleModule } from '../schedule/schedule.module';
import { WorkModule } from '../work/work.module';
import { AiStudioModule } from '../ai-studio/ai-studio.module';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { S3Module } from '../s3/s3.module';
import { QBIdGenerator } from '../auth/qb-id.generator';
import { DataDependencyAuditService } from './data-dependency-audit.service';

@Module({
  imports: [PrismaModule, ScheduleModule, WorkModule, AiStudioModule, AuditLogModule, S3Module],
  controllers: [CustomerController, ShowcaseController],
  providers: [CustomerService, ShowcaseService, QBIdGenerator, CustomerMobilePermissionService, DataDependencyAuditService],
  exports: [CustomerService, ShowcaseService, DataDependencyAuditService],
})
export class CustomerModule {}

