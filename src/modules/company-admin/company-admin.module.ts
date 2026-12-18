import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { CompanyAdminController } from './company-admin.controller';
import { CompanyAdminService } from './company-admin.service';
import { CompanyAdminReportsController } from './company-admin-reports.controller';
import { CompanyAdminReportsService } from './company-admin-reports.service';
import { NotificationModule } from '../notification/notification.module';

@Module({
  imports: [PrismaModule, NotificationModule],
  controllers: [CompanyAdminController, CompanyAdminReportsController],
  providers: [CompanyAdminService, CompanyAdminReportsService],
})
export class CompanyAdminModule {}
