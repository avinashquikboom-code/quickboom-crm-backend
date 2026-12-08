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
import { PosService } from './pos.service';

@ApiTags('Point of Sale (POS)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller(['admin/pos', 'pos'])
export class PosController {
  constructor(private readonly posService: PosService) {}

  @Get('plans')
  @ApiOperation({ summary: 'Fetch all active subscription plans for POS' })
  async getPlans(@CurrentUser() user: any) {
    const data = await this.posService.getPlans(user);
    return {
      data,
      message: 'Subscription plans retrieved successfully',
    };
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
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('leadId') leadId?: string,
  ) {
    return this.posService.listProposals(
      {
        leadId: leadId ? Number(leadId) : undefined,
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
        search,
        status,
        fromDate,
        toDate,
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
}
