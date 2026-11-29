import { Module, forwardRef } from '@nestjs/common';
import { DataCaptureController } from './data-capture.controller';
import { DataCaptureService } from './data-capture.service';
import { CrmEmployeeAccessGuard } from '../../common/guards/crm-employee-access.guard';
import { PrismaModule } from '../../prisma/prisma.module';
import { LeadModule } from '../lead/lead.module';
import { NotificationModule } from '../notification/notification.module';

@Module({
  imports: [PrismaModule, forwardRef(() => LeadModule), NotificationModule],
  controllers: [DataCaptureController],
  providers: [DataCaptureService, CrmEmployeeAccessGuard],
  exports: [DataCaptureService],
})
export class DataCaptureModule {}
