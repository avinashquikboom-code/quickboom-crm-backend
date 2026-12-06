import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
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

  @Get('proposals')
  @ApiOperation({ summary: 'List POS proposals' })
  async listProposals(
    @CurrentUser() user: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
  ) {
    return this.posService.listProposals(
      {
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
        search,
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
}
