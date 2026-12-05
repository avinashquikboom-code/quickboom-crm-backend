import { Module, forwardRef } from '@nestjs/common';
import { ScheduleService } from './schedule.service';
import { PlanPurchaseNotificationsService } from './plan-purchase-notifications.service';
import { ScheduleController } from './schedule.controller';
import { MobileScheduleController } from './mobile-schedule.controller';
import { PrismaModule } from '../../prisma/prisma.module';
import { WorkModule } from '../work/work.module';
import { EmailModule } from '../email/email.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';

@Module({
  imports: [PrismaModule, WorkModule, EmailModule, forwardRef(() => WhatsappModule)],
  controllers: [ScheduleController, MobileScheduleController],
  providers: [ScheduleService, PlanPurchaseNotificationsService],
  exports: [ScheduleService, PlanPurchaseNotificationsService],
})
export class ScheduleModule {}
