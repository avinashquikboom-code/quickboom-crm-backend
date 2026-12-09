import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../../prisma/prisma.module';
import { S3Module } from '../s3/s3.module';
import { AsteriskAriClient } from './asterisk-ari.client';
import {
  MobileEmployeeTelephonyController,
  TelephonyController,
  TelephonyInternalController,
} from './telephony.controller';
import { TelephonyGateway } from './telephony.gateway';
import { TelephonyService } from './telephony.service';
import { CampaignExecutionService } from './campaign-execution.service';

@Module({
  imports: [PrismaModule, S3Module, JwtModule.register({})],
  controllers: [
    TelephonyController,
    TelephonyInternalController,
    MobileEmployeeTelephonyController,
  ],
  providers: [TelephonyService, CampaignExecutionService, AsteriskAriClient, TelephonyGateway],
  exports: [TelephonyService, CampaignExecutionService],
})
export class TelephonyModule {}
