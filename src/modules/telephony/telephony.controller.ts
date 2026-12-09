import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UnauthorizedException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AgentCallAvailability } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AsteriskAriClient } from './asterisk-ari.client';
import { CampaignExecutionService } from './campaign-execution.service';
import { TelephonyService } from './telephony.service';

@ApiTags('Telephony & IVR (Admin)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('telephony')
export class TelephonyController {
  constructor(
    private readonly service: TelephonyService,
    private readonly campaigns: CampaignExecutionService,
    private readonly ari: AsteriskAriClient,
  ) {}

  @Get('dashboard')
  @ApiOperation({ summary: 'Get Telephony & IVR dashboard KPIs and recent calls' })
  getDashboard(
    @CurrentUser() user: any,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('department') department?: string,
    @Query('employeeId') employeeId?: string,
    @Query('direction') direction?: string,
  ) {
    return this.service.getDashboard(user, { fromDate, toDate, department, employeeId, direction });
  }

  @Get('calls')
  @ApiOperation({ summary: 'List incoming and outgoing call records' })
  listCalls(@CurrentUser() user: any, @Query() q: any) {
    return this.service.listCalls(user, q);
  }

  @Post('calls/outbound')
  @ApiOperation({ summary: 'Initiate an agent-assisted outbound call through Asterisk' })
  originateOutbound(
    @CurrentUser() user: any,
    @Body() body: { toNumber: string; leadId?: number; customerId?: number },
  ) {
    return this.service.initiateOutboundCall(user, body);
  }

  @Patch('calls/:id/notes')
  @ApiOperation({ summary: 'Save call notes and outcome' })
  updateNotes(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { notes?: string; outcome?: string },
  ) {
    return this.service.updateCallNotes(user, id, body);
  }

  // SIP Trunks
  @Get('sip-trunks')
  listSipTrunks(@CurrentUser() user: any) {
    return this.service.listSipTrunks(user);
  }

  @Post('sip-trunks')
  createSipTrunk(@CurrentUser() user: any, @Body() body: any) {
    return this.service.saveSipTrunk(user, body);
  }

  @Patch('sip-trunks/:id')
  updateSipTrunk(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.service.saveSipTrunk(user, body, id);
  }

  @Post('sip-trunks/:id/test')
  @HttpCode(HttpStatus.OK)
  testSipTrunk(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.service.testSipTrunkConnection(user, id);
  }

  @Get('asterisk/health')
  asteriskHealth() {
    return this.ari.ping();
  }

  // IVR Flow Builder
  @Get('ivr-flows')
  listIvrFlows(@CurrentUser() user: any) {
    return this.service.listIvrFlows(user);
  }

  @Post('ivr-flows/draft')
  saveIvrDraft(@CurrentUser() user: any, @Body() body: any) {
    return this.service.saveIvrFlowDraft(user, body);
  }

  @Post('ivr-flows/:id/publish')
  @HttpCode(HttpStatus.OK)
  publishIvrFlow(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body?: { versionId?: number },
  ) {
    return this.service.publishIvrFlow(user, id, body?.versionId);
  }

  // Queues & Extensions & Business Hours
  @Get('queues')
  listQueues(@CurrentUser() user: any) {
    return this.service.listQueues(user);
  }

  @Post('queues')
  createQueue(@CurrentUser() user: any, @Body() body: any) {
    return this.service.saveQueue(user, body);
  }

  @Patch('queues/:id')
  updateQueue(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.service.saveQueue(user, body, id);
  }

  @Get('extensions')
  listExtensions(@CurrentUser() user: any) {
    return this.service.listExtensions(user);
  }

  @Post('extensions')
  createExtension(@CurrentUser() user: any, @Body() body: any) {
    return this.service.saveExtension(user, body);
  }

  @Patch('extensions/:id')
  updateExtension(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.service.saveExtension(user, body, id);
  }

  @Get('business-hours')
  listBusinessHours(@CurrentUser() user: any) {
    return this.service.listBusinessHours(user);
  }

  @Post('business-hours')
  createBusinessHours(@CurrentUser() user: any, @Body() body: any) {
    return this.service.saveBusinessHours(user, body);
  }

  @Patch('business-hours/:id')
  updateBusinessHours(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.service.saveBusinessHours(user, body, id);
  }

  // Campaigns (Auto IVR & Auto Agent Dialer)
  @Get('campaigns')
  listCampaigns(@CurrentUser() user: any, @Query() q: any) {
    return this.campaigns.listCampaigns(user, q);
  }

  @Post('campaigns')
  createCampaign(@CurrentUser() user: any, @Body() body: any) {
    return this.campaigns.createCampaign(user, body);
  }

  @Get('campaigns/:id')
  getCampaign(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.campaigns.getCampaign(user, id);
  }

  @Patch('campaigns/:id')
  updateCampaign(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.campaigns.updateCampaign(user, id, body);
  }

  @Delete('campaigns/:id')
  deleteCampaign(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.campaigns.deleteCampaign(user, id);
  }

  @Post('campaigns/:id/crm-contacts')
  addCrmContacts(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { leadIds?: number[]; customerIds?: number[]; consentConfirmed?: boolean },
  ) {
    return this.campaigns.addCrmContacts(user, id, body);
  }

  @Post('campaigns/:id/import/preview')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file'))
  previewImport(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File,
    @Body('columnMapping') columnMapping?: string,
  ) {
    let parsedMap: Record<string, string> | undefined;
    if (columnMapping) {
      try {
        parsedMap = JSON.parse(columnMapping);
      } catch {
        parsedMap = undefined;
      }
    }
    return this.campaigns.previewImport(user, id, file, parsedMap);
  }

  @Post('campaigns/:id/import')
  @HttpCode(HttpStatus.OK)
  confirmImport(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { jobId: number; consentConfirmed?: boolean },
  ) {
    return this.campaigns.confirmImport(user, id, Number(body.jobId), { consentConfirmed: body.consentConfirmed });
  }

  @Get('campaigns/:id/import/:jobId')
  getImportJob(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Param('jobId', ParseIntPipe) jobId: number,
  ) {
    return this.campaigns.getImportJob(user, id, jobId);
  }

  @Get('campaigns/:id/stats')
  getCampaignStats(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.campaigns.getCampaignStats(user, id);
  }

  @Get('campaigns/:id/contacts')
  getCampaignContacts(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number, @Query() q: any) {
    return this.campaigns.getCampaignContacts(user, id, q);
  }

  @Get('campaigns/:id/call-logs')
  getCampaignCallLogs(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.campaigns.getCampaignCallLogs(user, id);
  }

  @Get('campaigns/:id/callbacks')
  getCampaignCallbacks(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.campaigns.listCallbacks(user, id);
  }

  @Post('campaigns/:id/test-call')
  @HttpCode(HttpStatus.OK)
  sendCampaignTestCall(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { toNumber: string },
  ) {
    return this.campaigns.sendTestCall(user, id, body.toNumber);
  }

  @Post('campaigns/:id/:action')
  @HttpCode(HttpStatus.OK)
  updateCampaignStatus(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Param('action') action: 'start' | 'pause' | 'resume' | 'stop',
  ) {
    return this.campaigns.startOrControlCampaign(user, id, action);
  }

  // Callbacks & DNC Suppression
  @Get('callbacks')
  listCallbacks(@CurrentUser() user: any) {
    return this.campaigns.listCallbacks(user);
  }

  @Patch('callbacks/:id/complete')
  completeCallback(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { outcome?: string; notes?: string },
  ) {
    return this.campaigns.completeCallback(user, id, body);
  }

  @Get('suppressions')
  listSuppressions(@CurrentUser() user: any) {
    return this.campaigns.listSuppressions(user);
  }

  @Post('suppressions')
  addSuppression(@CurrentUser() user: any, @Body() body: { phone: string; reason?: string }) {
    return this.campaigns.addSuppression(user, body.phone, body.reason);
  }

  // Recordings
  @Get('recordings')
  listRecordings(@CurrentUser() user: any) {
    return this.service.listRecordings(user);
  }

  @Get('recordings/:id/playback-url')
  getPlaybackUrl(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.service.getRecordingPlaybackUrl(user, id);
  }
}

@ApiTags('Telephony Internal ARI Bridge')
@Controller('telephony/internal')
export class TelephonyInternalController {
  constructor(private readonly service: TelephonyService) {}

  @Post('ari-events')
  @HttpCode(HttpStatus.OK)
  handleAriEvent(
    @Headers('x-asterisk-internal-token') token: string | undefined,
    @Body() body: any,
  ) {
    const expected = process.env.ASTERISK_INTERNAL_WEBHOOK_SECRET;
    if (!expected || token !== expected) {
      throw new UnauthorizedException('Invalid internal Asterisk ARI webhook secret.');
    }
    return this.service.handleAriEvent(body?.eventKey, body);
  }
}

@ApiTags('Telephony (Employee App)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('mobile/employee/telephony')
export class MobileEmployeeTelephonyController {
  constructor(private readonly service: TelephonyService) {}

  @Get('me')
  getMyState(@CurrentUser() user: any) {
    return this.service.getMyEmployeeTelephonyState(user);
  }

  @Patch('availability')
  setAvailability(
    @CurrentUser() user: any,
    @Body() body: { availability: AgentCallAvailability },
  ) {
    return this.service.setMyAvailability(user, body.availability);
  }

  @Post('call')
  originate(
    @CurrentUser() user: any,
    @Body() body: { toNumber: string; leadId?: number; customerId?: number },
  ) {
    return this.service.initiateOutboundCall(user, body);
  }

  @Patch('calls/:id/notes')
  updateNotes(
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { notes?: string; outcome?: string },
  ) {
    return this.service.updateCallNotes(user, id, body);
  }
}
