import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { NotificationModule } from '../notification/notification.module';
import { CompanyAdminController } from './company-admin.controller';
import { CompanyAdminGuard } from './company-admin.guard';
import { CompanyAdminService } from './company-admin.service';

@Module({
  imports: [PrismaModule, NotificationModule],
  controllers: [CompanyAdminController],
  providers: [CompanyAdminService, CompanyAdminGuard],
  exports: [CompanyAdminService, CompanyAdminGuard],
})
export class CompanyAdminModule {}
