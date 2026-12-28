import { Body, Controller, Get, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { GstinApiService } from './gstinapi.service';

@ApiTags('GSTINAPI Integration')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('admin/integrations/gstinapi')
export class GstinApiController {
  constructor(private readonly gstinApiService: GstinApiService) {}

  @Get()
  @ApiOperation({ summary: 'Get masked GSTINAPI integration configuration (Super Admin)' })
  getRootConfig(@CurrentUser() user: any) {
    return this.gstinApiService.getConfig(user);
  }

  @Put()
  @ApiOperation({ summary: 'Save encrypted GSTINAPI key and settings (Super Admin)' })
  saveRootConfig(@Body() dto: any, @CurrentUser() user: any) {
    return this.gstinApiService.saveConfig(dto, user);
  }

  @Post('test')
  @ApiOperation({ summary: 'Test GSTINAPI connectivity using sandbox/test GSTIN (Super Admin)' })
  testRoot(@Body() dto: any, @CurrentUser() user: any) {
    return this.gstinApiService.testConnection(dto, user);
  }

  @Post('enable')
  @ApiOperation({ summary: 'Enable GSTINAPI integration (Super Admin)' })
  enable(@CurrentUser() user: any) {
    return this.gstinApiService.setEnabledState(true, user);
  }

  @Post('disable')
  @ApiOperation({ summary: 'Disable GSTINAPI integration (Super Admin)' })
  disable(@CurrentUser() user: any) {
    return this.gstinApiService.setEnabledState(false, user);
  }

  @Get('config')
  @ApiOperation({ summary: 'Get masked GSTINAPI integration configuration (Super Admin)' })
  getConfig(@CurrentUser() user: any) {
    return this.gstinApiService.getConfig(user);
  }

  @Put('config')
  @ApiOperation({ summary: 'Save encrypted GSTINAPI key and settings (Super Admin)' })
  saveConfig(@Body() dto: any, @CurrentUser() user: any) {
    return this.gstinApiService.saveConfig(dto, user);
  }

  @Post('test-connection')
  @ApiOperation({ summary: 'Test GSTINAPI connectivity using sandbox/test GSTIN (Super Admin)' })
  testConnection(@Body() dto: any, @CurrentUser() user: any) {
    return this.gstinApiService.testConnection(dto, user);
  }

  @Post('verify-test')
  @ApiOperation({ summary: 'Verify a test GSTIN via GSTINAPI (Super Admin)' })
  verifyTest(@Body() dto: any, @CurrentUser() user: any) {
    return this.gstinApiService.testConnection(dto, user);
  }

  @Post('disconnect')
  @ApiOperation({ summary: 'Disconnect GSTINAPI integration (Super Admin)' })
  disconnect(@CurrentUser() user: any) {
    return this.gstinApiService.disconnect(user);
  }

  @Get('status')
  @ApiOperation({ summary: 'Get GSTINAPI connection status and telemetry' })
  getStatus(@CurrentUser() user: any) {
    return this.gstinApiService.getStatus(user);
  }

  @Get('usage')
  @ApiOperation({ summary: 'Get GSTINAPI credit balance and verification logs' })
  getUsage(@CurrentUser() user: any) {
    return this.gstinApiService.getUsage(user);
  }
}
