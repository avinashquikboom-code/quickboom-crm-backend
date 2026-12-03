import { Module } from '@nestjs/common';
import { S3Module } from '../s3/s3.module';
import { MetaTemplateMediaService } from '../meta-template/meta-template-media.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { IntegrationSettingsModule } from '../integration-settings/integration-settings.module';
import { WhatsappService } from './whatsapp.service';
import { WhatsappWebhookController } from './whatsapp-webhook.controller';
import { WhatsappInboxController } from './whatsapp-inbox.controller';
import { WhatsappInboxService } from './whatsapp-inbox.service';

@Module({
  imports: [PrismaModule, IntegrationSettingsModule, S3Module],
  controllers: [WhatsappWebhookController, WhatsappInboxController],
  providers: [WhatsappService, WhatsappInboxService, MetaTemplateMediaService],
  exports: [WhatsappService, WhatsappInboxService],
})
export class WhatsappModule {}
