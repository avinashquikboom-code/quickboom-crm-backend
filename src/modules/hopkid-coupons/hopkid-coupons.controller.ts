import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { isUserSuperAdmin } from '../../common/utils/role.util';
import { HopKidCouponsService } from './hopkid-coupons.service';
import {
  AssignHopKidCouponDto,
  BulkAssignHopKidCouponsDto,
  BulkGenerateHopKidCouponsDto,
  CancelHopKidCouponDto,
  CashRewardApproveDto,
  CashRewardPayDto,
  CashRewardRequestDto,
  CreateHopKidCouponDto,
  HopKidSyncWebhookDto,
  MarkSentHopKidCouponDto,
  QueryHopKidCouponsDto,
  RedeemHopKidShoppingDto,
  ReverseHopKidOrderDto,
  VerifyHopKidCouponDto,
} from './dto/hopkid-coupon.dto';

@ApiTags('HopKid Gift Coupons (Admin)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('hopkid-coupons')
export class HopKidCouponsAdminController {
  constructor(private readonly service: HopKidCouponsService) {}

  private assertAuthorized(user: any) {
    if (isUserSuperAdmin(user)) return;
    const role = String(user?.role || '').toUpperCase();
    const roles: string[] = Array.isArray(user?.roles)
      ? user.roles.map((r: any) =>
          String(typeof r === 'string' ? r : r?.name || r?.slug || '').toUpperCase(),
        )
      : [];
    const allowed = ['ADMIN', 'COMPANY_ADMIN', 'SUPER_ADMIN', 'EMPLOYEE', 'MARKETING_ADMIN'];
    if (!allowed.includes(role) && !roles.some((r) => allowed.includes(r))) {
      throw new ForbiddenException('Insufficient permissions for HopKid Gift Coupons.');
    }
  }

  @Get('stats')
  @ApiOperation({ summary: 'Get HopKid ₹1,000 Gift Coupon dashboard statistics' })
  getStats(@CurrentUser() user: any, @CurrentCustomer() customerId: number | null) {
    this.assertAuthorized(user);
    return this.service.getStats(isUserSuperAdmin(user) ? null : customerId);
  }

  @Get('export')
  @ApiOperation({ summary: 'Export HopKid coupons as CSV or Excel' })
  async exportCoupons(
    @Query() query: QueryHopKidCouponsDto,
    @Query('format') format: 'csv' | 'xlsx' = 'csv',
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | null,
    @Res() res: Response,
  ) {
    this.assertAuthorized(user);
    const fmt = format === 'xlsx' ? 'xlsx' : 'csv';
    const file = await this.service.exportCoupons(
      query,
      fmt,
      user,
      isUserSuperAdmin(user) ? null : customerId,
    );
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.send(file.buffer);
  }

  @Get()
  @ApiOperation({ summary: 'List HopKid gift coupons with filters' })
  listCoupons(
    @Query() query: QueryHopKidCouponsDto,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | null,
  ) {
    this.assertAuthorized(user);
    return this.service.listCoupons(
      query,
      user,
      isUserSuperAdmin(user) ? null : customerId,
    );
  }

  @Get(':publicId')
  @ApiOperation({ summary: 'Get HopKid gift coupon detail & audit timeline' })
  getOne(@Param('publicId') publicId: string, @CurrentUser() user: any) {
    this.assertAuthorized(user);
    return this.service.getCouponByPublicId(publicId, user);
  }

  @Post()
  @ApiOperation({ summary: 'Generate a single HopKid ₹1,000 gift coupon' })
  create(
    @Body() dto: CreateHopKidCouponDto,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | null,
  ) {
    this.assertAuthorized(user);
    return this.service.createCoupon(dto, user, isUserSuperAdmin(user) ? null : customerId);
  }

  @Post('bulk')
  @ApiOperation({ summary: 'Bulk generate HopKid ₹1,000 gift coupons' })
  bulkGenerate(
    @Body() dto: BulkGenerateHopKidCouponsDto,
    @CurrentUser() user: any,
    @CurrentCustomer() customerId: number | null,
  ) {
    this.assertAuthorized(user);
    return this.service.bulkGenerate(dto, user, isUserSuperAdmin(user) ? null : customerId);
  }

  @Patch(':publicId/assign')
  @ApiOperation({ summary: 'Assign a HopKid coupon to a recipient & employee' })
  assign(
    @Param('publicId') publicId: string,
    @Body() dto: AssignHopKidCouponDto,
    @CurrentUser() user: any,
  ) {
    this.assertAuthorized(user);
    return this.service.assignCoupon(publicId, dto, user);
  }

  @Post('bulk-assign')
  @ApiOperation({ summary: 'Bulk assign HopKid coupons' })
  bulkAssign(@Body() dto: BulkAssignHopKidCouponsDto, @CurrentUser() user: any) {
    this.assertAuthorized(user);
    return this.service.bulkAssign(dto, user);
  }

  @Patch(':publicId/mark-sent')
  @ApiOperation({ summary: 'Mark coupon as sent to recipient' })
  markSent(
    @Param('publicId') publicId: string,
    @Body() dto: MarkSentHopKidCouponDto,
    @CurrentUser() user: any,
  ) {
    this.assertAuthorized(user);
    return this.service.markSent(publicId, dto, user);
  }

  @Patch(':publicId/cancel')
  @ApiOperation({ summary: 'Cancel an unused HopKid coupon' })
  cancel(
    @Param('publicId') publicId: string,
    @Body() dto: CancelHopKidCouponDto,
    @CurrentUser() user: any,
  ) {
    this.assertAuthorized(user);
    return this.service.cancelCoupon(publicId, dto, user);
  }

  @Post(':publicId/deliveries/:channel/send')
  @ApiOperation({ summary: 'Send or retry the coupon PDF on one channel (whatsapp | email)' })
  sendDelivery(
    @Param('publicId') publicId: string,
    @Param('channel') channel: string,
    @CurrentUser() user: any,
  ) {
    this.assertAuthorized(user);
    const upper = String(channel).toUpperCase();
    if (upper !== 'WHATSAPP' && upper !== 'EMAIL') throw new BadRequestException('Channel must be whatsapp or email.');
    return this.service.deliverCoupon(publicId, [upper], user);
  }

  @Get(':publicId/pdf')
  @ApiOperation({ summary: 'Download printable HopKid ₹1,000 Gift Coupon PDF' })
  async downloadPdf(
    @Param('publicId') publicId: string,
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    this.assertAuthorized(user);
    const pdf = await this.service.generatePdfBuffer(publicId, user);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${pdf.filename}"`);
    res.send(pdf.buffer);
  }

  @Post(':publicId/cash-reward/request')
  @ApiOperation({ summary: 'Request ₹1,000 cash reward instead of shopping' })
  requestCash(
    @Param('publicId') publicId: string,
    @Body() dto: CashRewardRequestDto,
    @CurrentUser() user: any,
  ) {
    this.assertAuthorized(user);
    return this.service.requestCashReward(publicId, dto, user);
  }

  @Post(':publicId/cash-reward/approve')
  @ApiOperation({ summary: 'Approve ₹1,000 cash reward (Admin only)' })
  approveCash(
    @Param('publicId') publicId: string,
    @Body() dto: CashRewardApproveDto,
    @CurrentUser() user: any,
  ) {
    this.assertAuthorized(user);
    return this.service.approveCashReward(publicId, dto, user);
  }

  @Post(':publicId/cash-reward/pay')
  @ApiOperation({ summary: 'Confirm ₹1,000 cash reward payout (Admin only)' })
  payCash(
    @Param('publicId') publicId: string,
    @Body() dto: CashRewardPayDto,
    @CurrentUser() user: any,
  ) {
    this.assertAuthorized(user);
    return this.service.payCashReward(publicId, dto, user);
  }

  @Post('sync/:eventId/retry')
  @ApiOperation({ summary: 'Retry a Quickboom ↔ HopKid sync event' })
  retrySync(@Param('eventId', ParseIntPipe) eventId: number, @CurrentUser() user: any) {
    this.assertAuthorized(user);
    return this.service.retrySyncEvent(eventId, user);
  }
}

@ApiTags('HopKid Ecommerce Coupon Integration & Sync')
@Controller('hopkid/coupons')
export class HopKidCouponsIntegrationController {
  constructor(private readonly service: HopKidCouponsService) {}

  private assertSyncSecret(apiKey?: string) {
    const expected = process.env.HOPKID_SYNC_API_KEY;
    // Fail closed: without a configured key anyone could mark coupons as redeemed.
    if (!expected || apiKey !== expected) {
      throw new ForbiddenException('Invalid HopKid sync credentials.');
    }
  }

  @Post('verify')
  @ApiOperation({ summary: 'Verify a HopKid ₹1,000 gift coupon at checkout' })
  verify(@Body() dto: VerifyHopKidCouponDto) {
    return this.service.verifyForEcommerce(dto);
  }

  @Post('redeem/shopping')
  @ApiOperation({ summary: 'Redeem a HopKid ₹1,000 gift coupon on a confirmed shopping order' })
  redeemShopping(
    @Body() dto: RedeemHopKidShoppingDto,
    @Headers('x-hopkid-api-key') apiKey?: string,
  ) {
    this.assertSyncSecret(apiKey);
    return this.service.redeemForShopping(dto);
  }

  @Post('cash-reward/request')
  @ApiOperation({ summary: 'Recipient/guardian requests ₹1,000 cash reward instead of shopping' })
  requestCashRewardFromHopKid(
    @Body() dto: { code?: string; token?: string; guardianMobile: string; notes?: string },
  ) {
    return this.service.requestCashRewardByCodeOrToken(dto);
  }

  @Post('orders/:orderId/reverse')
  @ApiOperation({ summary: 'Reverse coupon redemption if HopKid order is cancelled/refunded' })
  reverseOrder(
    @Param('orderId') orderId: string,
    @Body() dto: ReverseHopKidOrderDto,
    @Headers('x-hopkid-api-key') apiKey?: string,
  ) {
    this.assertSyncSecret(apiKey);
    return this.service.reverseOrderRedemption(orderId, dto);
  }

  @Post('sync/webhook')
  @ApiOperation({ summary: 'Idempotent Quickboom ↔ HopKid coupon synchronization webhook' })
  syncWebhook(
    @Body() dto: HopKidSyncWebhookDto,
    @Headers('x-hopkid-api-key') apiKey?: string,
  ) {
    this.assertSyncSecret(apiKey);
    return this.service.processSyncWebhook(dto);
  }
}
