import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import {
  HopKidCouponsAdminController,
  HopKidCouponsIntegrationController,
} from './hopkid-coupons.controller';
import { HopKidCouponsService } from './hopkid-coupons.service';
import { HopKidCouponPdfService } from './hopkid-coupon-pdf.service';

@Module({
  imports: [PrismaModule],
  controllers: [HopKidCouponsAdminController, HopKidCouponsIntegrationController],
  providers: [HopKidCouponsService, HopKidCouponPdfService],
  exports: [HopKidCouponsService],
})
export class HopKidCouponsModule {}
