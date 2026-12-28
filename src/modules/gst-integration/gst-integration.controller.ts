import { Body, Controller, Get, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { GstIntegrationService } from './gst-integration.service';

@ApiTags('GSTN Integration')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('admin/integrations/gstn')
export class GstIntegrationController {
  constructor(private readonly gstIntegrationService: GstIntegrationService) {}

  @Get('config')
  @ApiOperation({ summary: 'Get masked GSTN API integration configuration (Super Admin)' })
  getConfig(@CurrentUser() user: any) {
    return this.gstIntegrationService.getConfig(user);
  }

  @Put('config')
  @ApiOperation({ summary: 'Save encrypted GSTN API integration configuration (Super Admin)' })
  saveConfig(@Body() dto: any, @CurrentUser() user: any) {
    return this.gstIntegrationService.saveConfig(dto, user);
  }

  @Post('test')
  @ApiOperation({ summary: 'Test GSP provider connectivity (Super Admin)' })
  testConnection(@Body() dto: any, @CurrentUser() user: any) {
    return this.gstIntegrationService.testConnection(dto, user);
  }

  @Post('connect')
  @ApiOperation({ summary: 'Enable GSTN API integration (Super Admin)' })
  connect(@CurrentUser() user: any) {
    return this.gstIntegrationService.setConnectionState(true, user);
  }

  @Post('disconnect')
  @ApiOperation({ summary: 'Disable GSTN API integration (Super Admin)' })
  disconnect(@CurrentUser() user: any) {
    return this.gstIntegrationService.setConnectionState(false, user);
  }

  @Post('verify-gstin')
  @ApiOperation({ summary: 'Verify a customer GSTIN via configured authorized GSP' })
  verifyGstin(
    @Body() dto: { gstin: string; customerId?: number; saveProfile?: boolean },
    @CurrentUser() user: any,
  ) {
    return this.gstIntegrationService.verifyGstin(dto, user);
  }

  @Get('capabilities')
  @ApiOperation({ summary: 'Get supported GST compliance extension capabilities' })
  getCapabilities(@CurrentUser() user: any) {
    return this.gstIntegrationService.getCapabilities(user);
  }

  @Get('logs')
  @ApiOperation({ summary: 'Get GSTN integration & verification audit logs (Super Admin)' })
  getLogs(@CurrentUser() user: any) {
    return this.gstIntegrationService.getLogs(user);
  }
}
