import { LeadStageOutboxWorker } from './lead-stage-outbox.worker';
import { Module, forwardRef } from '@nestjs/common';
import { LeadService } from './lead.service';
import { LeadController } from './lead.controller';
import { LeadRepository } from './lead.repository';
import { VisitorLeadActionsGuard } from './visitor-lead-actions.guard';
import { CrmEmployeeAccessGuard } from '../../common/guards/crm-employee-access.guard';
import { SubscriptionModule } from '../subscription/subscription.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { LeadLimitModule } from '../lead-limit/lead-limit.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { S3Module } from '../s3/s3.module';
import { SendDetailsModule } from '../send-details/send-details.module';
import { LeadStageWhatsappDeliveryService } from './lead-stage-whatsapp-delivery.service';
import { LeadStageEmailDeliveryService } from './lead-stage-email-delivery.service';
import { LeadPlanProposalService } from './lead-plan-proposal.service';
import { EmailModule } from '../email/email.module';
import { InvoiceModule } from '../invoice/invoice.module';
import { DataDependencyAuditService } from '../customer/data-dependency-audit.service';

@Module({
  imports: [
    SubscriptionModule,
    PrismaModule,
    forwardRef(() => LeadLimitModule),
    WhatsappModule,
    S3Module,
    forwardRef(() => SendDetailsModule),
    EmailModule,
    InvoiceModule,
  ],
  controllers: [LeadController],
  providers: [LeadService, LeadRepository, LeadStageOutboxWorker, LeadStageWhatsappDeliveryService, LeadStageEmailDeliveryService, LeadPlanProposalService, VisitorLeadActionsGuard, CrmEmployeeAccessGuard, DataDependencyAuditService],
  exports: [LeadService, LeadRepository, LeadStageWhatsappDeliveryService, LeadStageEmailDeliveryService, LeadPlanProposalService],
})
export class LeadModule {}
