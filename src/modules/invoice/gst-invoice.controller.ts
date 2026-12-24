import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { GstInvoiceService } from './gst-invoice.service';
import {
  CancelIssuedGstInvoiceDto,
  CreateGstInvoiceRequestDto,
  GenerateGstInvoiceDto,
  UpdateCompanyGstSettingsDto,
  UpdateGstInvoiceRequestStatusDto,
  UpsertCustomerGstProfileDto,
  ValidateGstinDto,
  VerifyCustomerGstProfileDto,
} from './dto/gst-invoice.dto';

@ApiTags('GST Invoices & Requests')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CustomerGuard)
@Controller()
export class GstInvoiceController {
  constructor(private readonly gstInvoiceService: GstInvoiceService) {}

  // ==========================================
  // Company GST Configuration (Admin)
  // ==========================================

  @Get('admin/gst-settings')
  @ApiOperation({ summary: 'Get company GST billing & invoice numbering configuration' })
  async getCompanyGstSettings() {
    return this.gstInvoiceService.getCompanyGstSettings();
  }

  @Put('admin/gst-settings')
  @ApiOperation({ summary: 'Update company GST billing & invoice numbering configuration' })
  async updateCompanyGstSettings(
    @Body() dto: UpdateCompanyGstSettingsDto,
    @CurrentUser() user: any,
  ) {
    return this.gstInvoiceService.updateCompanyGstSettings(dto, user);
  }

  // ==========================================
  // Customer GST Invoice Requests
  // ==========================================

  @Post('customer/invoice-requests')
  @ApiOperation({ summary: 'Customer requests a GST invoice after work completion' })
  async createCustomerRequest(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() dto: CreateGstInvoiceRequestDto,
  ) {
    return this.gstInvoiceService.createCustomerRequest(customerId, dto, user);
  }

  @Get('customer/invoice-requests')
  @ApiOperation({ summary: 'List GST invoice requests for authenticated customer' })
  async listCustomerRequests(@CurrentCustomer() customerId: string) {
    return this.gstInvoiceService.listCustomerRequests(customerId);
  }

  @Get('customer/invoice-requests/:id')
  @ApiOperation({ summary: 'Get GST invoice request details for authenticated customer' })
  async getCustomerRequest(
    @CurrentCustomer() customerId: string,
    @Param('id') id: string,
  ) {
    return this.gstInvoiceService.getCustomerRequest(customerId, id);
  }

  // ==========================================
  // Admin GST Invoice Request Management
  // ==========================================

  @Get('admin/invoice-requests')
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'CUSTOMER_INVOICES', action: 'VIEW' })
  @ApiOperation({ summary: 'List all GST invoice requests (Admin)' })
  async listAdminRequests(
    @CurrentUser() user: any,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.gstInvoiceService.listAdminRequests(
      {
        status,
        search,
        page: page ? Number(page) : 1,
        limit: limit ? Number(limit) : 20,
      },
      user,
    );
  }

  @Get('admin/invoice-requests/:id')
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'CUSTOMER_INVOICES', action: 'VIEW' })
  @ApiOperation({ summary: 'Get GST invoice request full details (Admin)' })
  async getAdminRequest(@Param('id') id: string, @CurrentUser() user: any) {
    return this.gstInvoiceService.getAdminRequest(id, user);
  }

  @Patch('admin/invoice-requests/:id/status')
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'CUSTOMER_INVOICES', action: 'EDIT' })
  @ApiOperation({ summary: 'Approve, mark under review, or reject a GST invoice request' })
  async updateAdminRequestStatus(
    @Param('id') id: string,
    @Body() dto: UpdateGstInvoiceRequestStatusDto,
    @CurrentUser() user: any,
  ) {
    return this.gstInvoiceService.updateAdminRequestStatus(id, dto, user);
  }

  // ==========================================
  // Admin GST Invoice Generation & Issuance
  // ==========================================

  @Post('admin/invoices/gst')
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'CUSTOMER_INVOICES', action: 'CREATE' })
  @ApiOperation({ summary: 'Generate a GST invoice (Admin)' })
  async generateGstInvoice(@Body() dto: GenerateGstInvoiceDto, @CurrentUser() user: any) {
    return this.gstInvoiceService.generateGstInvoice(dto, user);
  }

  @Post('admin/invoices/:id/issue')
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'CUSTOMER_INVOICES', action: 'EDIT' })
  @ApiOperation({ summary: 'Issue GST invoice, generate private S3 PDF, lock immutability & notify customer' })
  async issueGstInvoice(@Param('id') id: string, @CurrentUser() user: any) {
    return this.gstInvoiceService.issueGstInvoice(id, user);
  }

  @Get('admin/invoices/:id/pdf')
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'CUSTOMER_INVOICES', action: 'DOWNLOAD' })
  @ApiOperation({ summary: 'Download GST invoice PDF (Admin)' })
  async downloadAdminInvoicePdf(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    return this.gstInvoiceService.downloadGstInvoicePdf(
      id,
      { user, isCustomerScope: false },
      res,
    );
  }

  @Post('admin/invoices/:id/cancel-gst')
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'CUSTOMER_INVOICES', action: 'EDIT' })
  @ApiOperation({ summary: 'Cancel issued GST invoice with Credit Note reference' })
  async cancelIssuedGstInvoice(
    @Param('id') id: string,
    @Body() dto: CancelIssuedGstInvoiceDto,
    @CurrentUser() user: any,
  ) {
    return this.gstInvoiceService.cancelIssuedGstInvoice(id, dto, user);
  }

  // ==========================================
  // Customer Invoices (Strict Customer Scope)
  // ==========================================

  @Get('customer/invoices')
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'CUSTOMER_INVOICES', action: 'VIEW' })
  @ApiOperation({ summary: 'List issued GST & tax invoices for authenticated customer' })
  async getCustomerInvoices(
    @CurrentCustomer() customerId: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.gstInvoiceService.getCustomerInvoices(customerId, { status, search });
  }

  @Get('customer/invoices/:id')
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'CUSTOMER_INVOICES', action: 'VIEW' })
  @ApiOperation({ summary: 'Get GST invoice detail for authenticated customer' })
  async getCustomerInvoice(
    @CurrentCustomer() customerId: string,
    @Param('id') id: string,
  ) {
    return this.gstInvoiceService.getCustomerInvoice(customerId, id);
  }

  @Get('customer/invoices/:id/download')
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'CUSTOMER_INVOICES', action: 'DOWNLOAD' })
  @ApiOperation({ summary: 'Securely stream GST invoice PDF for authenticated customer' })
  async downloadCustomerInvoicePdf(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    return this.gstInvoiceService.downloadGstInvoicePdf(
      id,
      { customerId, user, isCustomerScope: true },
      res,
    );
  }

  // ==========================================
  // Customer-Wise GST Profiles & Validation
  // ==========================================

  @Post('admin/gstin/validate')
  @ApiOperation({ summary: 'Validate GSTIN format, state code, and checksum' })
  async validateGstin(@Body() dto: ValidateGstinDto) {
    return this.gstInvoiceService.validateGstin(dto.gstin);
  }

  @Get('admin/customers/:customerId/gst-profiles')
  @ApiOperation({ summary: 'List all GST billing profiles for a customer (Admin)' })
  async listAdminCustomerGstProfiles(
    @Param('customerId') customerId: string,
    @CurrentUser() user: any,
  ) {
    return this.gstInvoiceService.listCustomerGstProfiles(customerId, user, false);
  }

  @Post('admin/customers/:customerId/gst-profiles')
  @ApiOperation({ summary: 'Create a customer GST billing profile (Admin)' })
  async createAdminCustomerGstProfile(
    @Param('customerId') customerId: string,
    @Body() dto: UpsertCustomerGstProfileDto,
    @CurrentUser() user: any,
  ) {
    return this.gstInvoiceService.createCustomerGstProfile(customerId, dto, user);
  }

  @Patch('admin/customers/:customerId/gst-profiles/:profileId')
  @ApiOperation({ summary: 'Update a customer GST billing profile (Admin)' })
  async updateAdminCustomerGstProfile(
    @Param('customerId') customerId: string,
    @Param('profileId') profileId: string,
    @Body() dto: UpsertCustomerGstProfileDto,
    @CurrentUser() user: any,
  ) {
    return this.gstInvoiceService.updateCustomerGstProfile(customerId, profileId, dto, user);
  }

  @Patch('admin/customers/:customerId/gst-profiles/:profileId/default')
  @ApiOperation({ summary: 'Set default GST billing profile for a customer (Admin)' })
  async setDefaultAdminCustomerGstProfile(
    @Param('customerId') customerId: string,
    @Param('profileId') profileId: string,
    @CurrentUser() user: any,
  ) {
    return this.gstInvoiceService.setDefaultCustomerGstProfile(customerId, profileId, user);
  }

  @Patch('admin/customers/:customerId/gst-profiles/:profileId/verify')
  @ApiOperation({ summary: 'Mark a customer GST billing profile as verified/unverified (Admin)' })
  async verifyAdminCustomerGstProfile(
    @Param('customerId') customerId: string,
    @Param('profileId') profileId: string,
    @Body() dto: VerifyCustomerGstProfileDto,
    @CurrentUser() user: any,
  ) {
    return this.gstInvoiceService.verifyCustomerGstProfile(customerId, profileId, dto, user);
  }

  @Delete('admin/customers/:customerId/gst-profiles/:profileId')
  @ApiOperation({ summary: 'Delete a customer GST billing profile (Admin)' })
  async deleteAdminCustomerGstProfile(
    @Param('customerId') customerId: string,
    @Param('profileId') profileId: string,
    @CurrentUser() user: any,
  ) {
    return this.gstInvoiceService.deleteCustomerGstProfile(customerId, profileId, user);
  }

  @Get('customer/gst-profiles')
  @ApiOperation({ summary: 'Get authenticated customer GST billing profiles' })
  async listOwnGstProfiles(@CurrentCustomer() customerId: string) {
    return this.gstInvoiceService.listCustomerGstProfiles(customerId, null, true);
  }
}
