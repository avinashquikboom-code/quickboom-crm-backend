import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { GstIntegrationController } from './gst-integration.controller';
import { GstIntegrationService } from './gst-integration.service';
import { GstProviderAdapter } from './gst-provider.adapter';
import { GstinApiController } from './gstinapi.controller';
import { GstinApiService } from './gstinapi.service';

@Module({
  imports: [PrismaModule],
  controllers: [GstIntegrationController, GstinApiController],
  providers: [GstIntegrationService, GstProviderAdapter, GstinApiService],
  exports: [GstIntegrationService, GstinApiService],
})
export class GstIntegrationModule {}
