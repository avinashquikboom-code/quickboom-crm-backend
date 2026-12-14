import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { PaymentVerificationSettingsController } from './payment-verification-settings.controller';
import { PaymentVerificationSettingsService } from './payment-verification-settings.service';

@Module({
  imports: [PrismaModule],
  controllers: [PaymentVerificationSettingsController],
  providers: [PaymentVerificationSettingsService],
  exports: [PaymentVerificationSettingsService],
})
export class PaymentVerificationModule {}
