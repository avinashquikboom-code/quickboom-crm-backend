import {
  Controller,
  Post,
  Get,
  Body,
  Headers,
  UseGuards,
  Req,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { PaymentService } from './payment.service';
import {
  CreateRazorpayOrderDto,
  VerifyRazorpayPaymentDto,
  SendPaymentReminderDto,
  VerifyAppleIapDto,
  CreateBalanceOrderDto,
  VerifyBalancePaymentDto,
} from './dto/payment.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';

@ApiTags('Payments & Razorpay')
@Controller('payments')
export class PaymentController {
  constructor(private readonly paymentService: PaymentService) {}

  @Get('config')
  @Get('settings')
  @ApiOperation({ summary: 'Get dynamic public payment configuration from database (single source of truth)' })
  async getPaymentConfig() {
    return this.paymentService.getPublicPaymentConfig();
  }

  @Post('razorpay/order')
  @Post('create-order')
  @UseGuards(JwtAuthGuard, CustomerGuard, PermissionsGuard)
  @RequirePermissions({ module: 'CUSTOMER_PLANS', action: 'CREATE' })
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create Razorpay Order for customer plan purchase' })
  async createRazorpayOrder(
    @CurrentUser() user: any,
    @Req() req: any,
    @Body() dto: CreateRazorpayOrderDto,
  ) {
    const customerId = req?.customerId || user?.customerId;
    return this.paymentService.createRazorpayOrder(user, dto, customerId);
  }

  @Post('razorpay/verify')
  @Post('verify')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Verify Razorpay payment signature & activate subscription with schedules' })
  async verifyRazorpayPayment(
    @CurrentUser() user: any,
    @Req() req: any,
    @Body() dto: VerifyRazorpayPaymentDto,
  ) {
    const customerId = req?.customerId || user?.customerId;
    return this.paymentService.verifyRazorpayPayment(user, dto, customerId);
  }

  @Post('balance/order')
  @UseGuards(JwtAuthGuard, CustomerGuard, PermissionsGuard)
  @RequirePermissions({ module: 'CUSTOMER_PLANS', action: 'CREATE' })
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a Razorpay order for the outstanding balance of the customer\'s own plan' })
  async createBalanceOrder(@CurrentUser() user: any, @Req() req: any, @Body() dto: CreateBalanceOrderDto) {
    const customerId = req?.customerId || user?.customerId;
    return this.paymentService.createBalanceOrder(user, dto, customerId);
  }

  @Post('balance/verify')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Verify signature + gateway order, then settle the plan balance (idempotent)' })
  async verifyBalancePayment(@CurrentUser() user: any, @Req() req: any, @Body() dto: VerifyBalancePaymentDto) {
    const customerId = req?.customerId || user?.customerId;
    return this.paymentService.verifyBalancePayment(user, dto, customerId);
  }

  @Post('offline/order')
  @Post('offline/request')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create offline payment request (Bank Transfer / Cash) pending Admin approval' })
  async createOfflinePayment(
    @CurrentUser() user: any,
    @Req() req: any,
    @Body() dto: any,
  ) {
    const customerId = req?.customerId || user?.customerId;
    return this.paymentService.createOfflinePayment(user, dto, customerId);
  }

  @Post('razorpay/webhook')
  @ApiOperation({ summary: 'Razorpay webhook handler for server-to-server payment updates' })
  async handleWebhook(
    @Req() req: any,
    @Headers('x-razorpay-signature') signature: string,
    @Body() body: any,
  ) {
    const rawBody = typeof body === 'string' ? body : JSON.stringify(body);
    return this.paymentService.handleWebhook(rawBody, signature);
  }

  @Get('history')
  @Get('orders')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get authenticated customer purchase and payment transaction history' })
  async getPaymentHistory(@CurrentUser() user: any, @Req() req: any) {
    const customerId = req?.customerId || user?.customerId;
    return this.paymentService.getPaymentHistory(user, customerId);
  }

  @Get('apple/products')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get Apple App Store IAP product IDs mapped to plans and AI credit packs' })
  async getAppleIapProducts() {
    return this.paymentService.getAppleIapProducts();
  }

  @Post('apple/verify')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Verify Apple StoreKit 2 transaction JWS and activate subscription or AI credits' })
  async verifyAppleIap(
    @CurrentUser() user: any,
    @Req() req: any,
    @Body() dto: VerifyAppleIapDto,
  ) {
    const customerId = req?.customerId || user?.customerId;
    return this.paymentService.verifyAppleIapPayment(user, dto, customerId);
  }

  @Post('apple/webhook')
  @ApiOperation({ summary: 'Apple App Store Server Notifications V2 webhook handler' })
  async handleAppleWebhook(@Body() body: any) {
    return this.paymentService.handleAppleWebhook(body);
  }

  @Get('status')
  @UseGuards(JwtAuthGuard, CustomerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Check payment status by orderId or paymentId for delayed/pending confirmation' })
  async getPaymentStatus(@CurrentUser() user: any, @Req() req: any) {
    const customerId = req?.customerId || user?.customerId;
    const orderId = req?.query?.orderId as string | undefined;
    const paymentId = req?.query?.paymentId as string | undefined;
    return this.paymentService.getPaymentStatus(user, customerId, orderId, paymentId);
  }

  @Post('remind')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Send payment reminder notification to customer with remaining balance' })
  async sendPaymentReminder(@CurrentUser() user: any, @Body() dto: SendPaymentReminderDto) {
    return this.paymentService.sendPaymentReminder(user, dto);
  }
}

