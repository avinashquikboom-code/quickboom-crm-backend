import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { SubscriptionModule } from '../subscription/subscription.module';
import { EmailModule } from '../email/email.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { S3Module } from '../s3/s3.module';
import { LeadModule } from '../lead/lead.module';
import { PosController } from './pos.controller';
import { PosService } from './pos.service';
import { PosBillingService } from './pos-billing.service';

@Module({
  imports: [PrismaModule, SubscriptionModule, EmailModule, WhatsappModule, S3Module, LeadModule],
  controllers: [PosController],
  providers: [PosService, PosBillingService],
  exports: [PosService, PosBillingService],
})
export class PosModule {}
