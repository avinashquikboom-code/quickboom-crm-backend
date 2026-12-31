import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { assertPosScopeAccess } from '../../common/utils/pos-access.util';
import { PosService } from './pos.service';
import { PosBillingService } from './pos-billing.service';
import { GstinApiService } from '../gst-integration/gstinapi.service';

@ApiTags('Point of Sale (POS)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller(['admin/pos', 'pos'])
export class PosController {
  constructor(
    private readonly posService: PosService,
    private readonly posBillingService: PosBillingService,
    private readonly gstinApiService: GstinApiService,
  ) {}

  @Get('me')
  @ApiOperation({ summary: 'Verify POS access and return authenticated POS employee & branch context' })
  async getPosMe(@CurrentUser() user: any) {
    const ctx = assertPosScopeAccess(user, 'VIEW');
    return {
      success: true,
      data: ctx,
    };
  }

  @Get('plans')
  @ApiOperation({ summary: 'Fetch all active subscription plans for POS' })
  async getPlans(@CurrentUser() user: any) {
    const data = await this.posService.getPlans(user);
    return {
      data,
      message: 'Subscription plans retrieved successfully',
    };
  }

  @Get('telecallers')
  @ApiOperation({ summary: 'List active, eligible telecaller/sales employees with commission rates' })
  async getEligibleTelecallers(@CurrentUser() user: any) {
    return this.posBillingService.listEligibleTelecallers(user);
  }

  @Get('leads')
  @ApiOperation({ summary: 'Fetch eligible CRM leads at DETAILS_SENT stage or beyond' })
  async getEligibleLeads(
    @CurrentUser() user: any,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
  ) {
    return this.posService.getEligibleLeads(
      { search, limit: limit ? Number(limit) : undefined },
      user,
    );
  }

  @Post('proposals')
  @ApiOperation({ summary: 'Create a POS proposal with server-side calculation and idempotency' })
  async createProposal(@Body() body: any, @CurrentUser() user: any) {
    return this.posService.createProposal(body, user);
  }

  @Post('proposals/generate')
  @ApiOperation({ summary: 'Generate and send a POS proposal without creating an invoice' })
  async generateProposalOnly(@Body() body: any, @CurrentUser() user: any) {
    return this.posBillingService.generateProposalOnly(body, user);
  }

  @Get('proposals/summary')
  @ApiOperation({ summary: 'Get POS proposal summary counts' })
  async getProposalSummary(@CurrentUser() user: any) {
    return this.posService.getProposalSummary(user);
  }

  @Get('proposals')
  @ApiOperation({ summary: 'List POS proposals with filters and pagination' })
  async listProposals(
    @CurrentUser() user: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('paymentStatus') paymentStatus?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('datePreset') datePreset?: string,
    @Query('customerId') customerId?: string,
    @Query('leadId') leadId?: string,
    @Query('assignedEmployeeId') assignedEmployeeId?: string,
    @Query('createdById') createdById?: string,
    @Query('branchName') branchName?: string,
  ) {
    return this.posService.listProposals(
      {
        leadId: leadId ? Number(leadId) : undefined,
        customerId: customerId ? Number(customerId) : undefined,
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
        search,
        status,
        paymentStatus,
        fromDate,
        toDate,
        datePreset,
        assignedEmployeeId: assignedEmployeeId ? Number(assignedEmployeeId) : undefined,
        createdById: createdById ? Number(createdById) : undefined,
        branchName,
      },
      user,
    );
  }

  @Get('proposals/:id')
  @ApiOperation({ summary: 'Get POS proposal details by ID' })
  async getProposalById(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.posService.getProposalById(id, user);
  }

  @Get('proposals/:id/pdf')
  @ApiOperation({ summary: 'Generate and download POS proposal PDF' })
  async downloadProposalPdf(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    const { buffer, filename } = await this.posService.generateProposalPdf(id, user);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Cache-Control', 'no-store');
    res.send(buffer);
  }

  @Post('proposals/:id/invoice')
  @ApiOperation({ summary: 'Generate the invoice for a saved POS proposal, or return the existing one' })
  async generateProposalInvoice(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: any) {
    return this.posBillingService.generateInvoiceFromProposal(id, user);
  }

  @Post('proposals/:id/send')
  @ApiOperation({ summary: 'Send POS proposal PDF via WhatsApp, Email, or Both to one or multiple recipients' })
  async sendProposal(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
    @CurrentUser() user: any,
  ) {
    return this.posService.sendProposal(id, body, user);
  }

  @Post('proposals/:id/retry')
  @ApiOperation({ summary: 'Retry failed POS proposal recipients without resending successful ones' })
  async retryFailedRecipients(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
    @CurrentUser() user: any,
  ) {
    return this.posService.retryFailedRecipients(id, body, user);
  }

  @Patch('proposals/:id/recipients')
  @ApiOperation({ summary: 'Save additional WhatsApp/Email recipients for a POS proposal' })
  async updateRecipients(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
    @CurrentUser() user: any,
  ) {
    return this.posService.updateRecipients(id, body, user);
  }

  @Get('proposals/:id/delivery-status')
  @ApiOperation({ summary: 'Get WhatsApp and Email delivery status for a POS proposal' })
  async getDeliveryStatus(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.posService.getDeliveryStatus(id, user);
  }

  @Post('proposals/:id/duplicate')
  @ApiOperation({ summary: 'Duplicate an existing POS proposal as a new draft' })
  async duplicateProposal(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.posService.duplicateProposal(id, user);
  }

  @Delete('proposals/:id')
  @ApiOperation({ summary: 'Soft-delete (archive) a POS proposal while preserving audit history' })
  async deleteProposal(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.posService.deleteProposal(id, user);
  }

  // ── POS Billing, Orders, Hold Bills, Payments, Returns & Reports ─────────

  @Get('catalog')
  @ApiOperation({ summary: 'Get POS catalog (products, plans, and customers)' })
  async getCatalog(@CurrentUser() user: any) {
    return this.posBillingService.getCatalog(user);
  }

  @Post('bills')
  @ApiOperation({ summary: 'Create a POS bill / sales invoice with payment & stock update' })
  async createBill(@Body() body: any, @CurrentUser() user: any) {
    return this.posBillingService.createBill(body, user);
  }

  @Get('orders')
  @ApiOperation({ summary: 'List POS orders & invoices with filters, sorting, pagination' })
  async listOrders(@Query() query: any, @CurrentUser() user: any) {
    return this.posBillingService.listOrders(query, user);
  }

  @Get('orders/:id')
  @ApiOperation({ summary: 'Get POS order / invoice details' })
  async getOrderById(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.getOrderById(id, user);
  }

  @Post('orders/:id/sync-calendar')
  @ApiOperation({ summary: 'Idempotently sync POS order subscription activation and calendar generation' })
  async syncOrderCalendar(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.syncOrderCalendar(id, user);
  }

  @Delete('orders/:id')
  @ApiOperation({ summary: 'Soft-delete a single POS order / invoice' })
  async deleteOrder(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.deleteOrder(id, user);
  }

  @Post('orders/bulk-delete')
  @ApiOperation({ summary: 'Bulk soft-delete POS orders / invoices' })
  async bulkDeleteOrders(@Body() body: any, @CurrentUser() user: any) {
    return this.posBillingService.bulkDeleteOrders(body?.ids, user);
  }

  @Post('hold-bills')
  @ApiOperation({ summary: 'Save a POS bill on hold without creating an invoice' })
  async createHoldBill(@Body() body: any, @CurrentUser() user: any) {
    return this.posBillingService.createHoldBill(body, user);
  }

  @Get('hold-bills')
  @ApiOperation({ summary: 'List held POS bills' })
  async listHoldBills(@Query() query: any, @CurrentUser() user: any) {
    return this.posBillingService.listHoldBills(query, user);
  }

  @Get('hold-bills/:id')
  @ApiOperation({ summary: 'Get held POS bill by ID' })
  async getHoldBillById(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.getHoldBillById(id, user);
  }

  @Patch('hold-bills/:id/resume')
  @ApiOperation({ summary: 'Resume a held POS bill into cart' })
  async resumeHoldBill(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.resumeHoldBill(id, user);
  }

  @Delete('hold-bills/:id')
  @ApiOperation({ summary: 'Cancel a held POS bill' })
  async cancelHoldBill(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.cancelHoldBill(id, user);
  }

  @Get('payments')
  @ApiOperation({ summary: 'List POS payment transactions' })
  async listPayments(@Query() query: any, @CurrentUser() user: any) {
    return this.posBillingService.listPayments(query, user);
  }

  @Post('returns')
  @ApiOperation({ summary: 'Initiate a POS sales return and restore stock' })
  async createReturn(@Body() body: any, @CurrentUser() user: any) {
    return this.posBillingService.createReturn(body, user);
  }

  @Get('returns')
  @ApiOperation({ summary: 'List POS sales returns' })
  async listReturns(@Query() query: any, @CurrentUser() user: any) {
    return this.posBillingService.listReturns(query, user);
  }

  @Delete('returns/:id')
  @ApiOperation({ summary: 'Delete a single POS sales return' })
  async deleteReturn(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.deleteReturn(id, user);
  }

  @Post('returns/bulk-delete')
  @ApiOperation({ summary: 'Bulk delete POS sales returns' })
  async bulkDeleteReturns(@Body() body: any, @CurrentUser() user: any) {
    return this.posBillingService.bulkDeleteReturns(body?.ids, user);
  }

  @Get('reports')
  @ApiOperation({ summary: 'Get POS sales & collection reports' })
  async getReports(@Query() query: any, @CurrentUser() user: any) {
    return this.posBillingService.getReports(query, user);
  }

  @Post('reconcile-billing')
  @ApiOperation({ summary: 'Backfill missing next billing/installment dates on existing POS subscription invoices' })
  async reconcileBilling(@CurrentUser() user: any) {
    return this.posBillingService.reconcilePosSubscriptionInvoices(user);
  }

  @Get('last-bill')
  @ApiOperation({ summary: 'Fetch the latest POS bill/proposal across any customer' })
  async getLatestPosBill(@CurrentUser() user: any) {
    return this.posBillingService.getLatestPosBill(user);
  }

  @Get('customers/:customerId/last-bill')
  @ApiOperation({ summary: 'Get latest issued bill / invoice for a POS customer' })
  async getCustomerLastBill(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Query('kind') kind: string | undefined,
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.getCustomerLastBill(customerId, kind, user);
  }

  @Get('customers/:customerId/last-bill/pdf')
  @ApiOperation({ summary: 'Stream latest issued bill PDF for a POS customer' })
  async getCustomerLastBillPdf(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Query('kind') kind: string | undefined,
    @Query('invoiceId') invoiceId: string | undefined,
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    return this.posBillingService.downloadCustomerLastBillPdf(
      customerId,
      kind,
      invoiceId ? Number(invoiceId) : undefined,
      user,
      res,
    );
  }

  @Post('customers/:customerId/last-bill/resend-whatsapp')
  @ApiOperation({ summary: 'Resend latest issued bill PDF to customer WhatsApp' })
  async resendCustomerLastBillWhatsapp(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Body() body: { invoiceId?: number; kind?: string },
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.resendCustomerLastBillWhatsapp(customerId, body, user);
  }

  @Get('tax-config')
  @ApiOperation({ summary: 'Get POS GST configuration, supplier state & configured tax slabs' })
  async getTaxConfig(@CurrentUser() user: any) {
    return this.posBillingService.getTaxConfig(user);
  }

  @Get('customers/:customerId/gst-profiles')
  @ApiOperation({ summary: 'Get customer GST billing profiles for POS' })
  async getPosCustomerGstProfiles(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Query('kind') kind: string | undefined,
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.getPosCustomerGstProfiles(customerId, kind, user);
  }

  @Post('tax/preview')
  @ApiOperation({ summary: 'Calculate backend-verified POS GST breakdown and totals' })
  async previewTax(@Body() body: any, @CurrentUser() user: any) {
    return this.posBillingService.previewTax(body, user);
  }

  @Get('products/:productId/pricing')
  @ApiOperation({ summary: 'Get product/plan tax classification, SAC/HSN, GST rate & automatic discount' })
  async getProductPricing(
    @Param('productId', ParseIntPipe) productId: number,
    @Query('kind') kind: string | undefined,
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.getProductPricing(productId, kind, user);
  }

  @Get('products/:productId/discounts')
  @ApiOperation({ summary: 'Get active automatic discounts and eligible coupons for a product/plan' })
  async getProductDiscounts(
    @Param('productId', ParseIntPipe) productId: number,
    @Query('kind') kind: string | undefined,
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.getProductDiscounts(productId, kind, user);
  }

  @Post('discounts/preview')
  @ApiOperation({ summary: 'Preview automatic and coupon discounts for POS cart' })
  async previewDiscounts(@Body() body: any, @CurrentUser() user: any) {
    return this.posBillingService.previewDiscounts(body, user);
  }

  @Post('billing/preview')
  @ApiOperation({ summary: 'Full backend-verified POS billing preview (item GST + discounts + totals)' })
  async previewBilling(@Body() body: any, @CurrentUser() user: any) {
    return this.posBillingService.previewBilling(body, user);
  }

  @Get('customers/:customerId/proposals')
  @ApiOperation({ summary: 'List proposals (POS & Admin Panel) for a selected customer/lead' })
  async getCustomerProposals(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Query() query: any,
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.getCustomerProposals(customerId, query, user);
  }

  @Get('customers/:customerId/payment-history')
  @ApiOperation({ summary: 'Get verified invoice & payment history for a selected customer/lead' })
  async getCustomerPaymentHistory(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Query() query: any,
    @CurrentUser() user: any,
  ) {
    return this.posBillingService.getCustomerPaymentHistory(customerId, query, user);
  }

  @Post('gst/verify-gstin')
  @ApiOperation({ summary: 'Verify customer GSTIN via GSTINAPI (with local format/checksum & cache)' })
  async verifyPosGstin(
    @Body()
    body: {
      gstin: string;
      customerId?: number;
      saveProfile?: boolean;
      includeProfile?: boolean;
      forceRefresh?: boolean;
    },
    @CurrentUser() user: any,
  ) {
    return this.gstinApiService.verifyGstinForPos(body, user);
  }
}
