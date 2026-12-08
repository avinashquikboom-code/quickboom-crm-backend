import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import {
  HopKidCouponsAdminController,
  HopKidCouponsIntegrationController,
} from './hopkid-coupons.controller';
import { HopKidCouponsService } from './hopkid-coupons.service';
import { HopKidCouponPdfService } from './hopkid-coupon-pdf.service';
import { HopKidCouponDeliveryService } from './hopkid-coupon-delivery.service';
import { WhatsappModule } from '../whatsapp/whatsapp.module';

@Module({
  imports: [PrismaModule, WhatsappModule],
  controllers: [HopKidCouponsAdminController, HopKidCouponsIntegrationController],
  providers: [HopKidCouponsService, HopKidCouponPdfService, HopKidCouponDeliveryService],
  exports: [HopKidCouponsService],
})
export class HopKidCouponsModule {}
