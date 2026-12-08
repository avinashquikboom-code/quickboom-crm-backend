import {
  Controller,
  ForbiddenException,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  ParseIntPipe,
  Req,
  Logger,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { MetaTemplateMediaService } from './meta-template-media.service';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { RoleType } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { isUserSuperAdmin } from '../../common/utils/role.util';
import { RESERVED_WHATSAPP_EVENT_KEYS } from '../../common/constants/whatsapp-events';
import { MetaTemplateService } from './meta-template.service';
import { WhatsAppCampaignService } from './whatsapp-campaign.service';
import {
  CreateMetaTemplateDto,
  UpdateMetaTemplateDto,
  QueryMetaTemplateDto,
  PreviewMetaTemplateDto,
  TestSendMetaTemplateDto,
  DeleteMetaTemplateDto,
  BulkDeleteMetaTemplatesDto,
} from './dto/meta-template.dto';
import { CreateWhatsAppCampaignDto, QueryWhatsAppCampaignDto } from './dto/whatsapp-campaign.dto';

@ApiTags('Meta WhatsApp Templates')
@Controller(['templates/meta', 'meta-templates', 'admin/meta-templates'])
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class MetaTemplateController {
  private readonly logger = new Logger(MetaTemplateController.name);

  constructor(
    private readonly metaTemplateService: MetaTemplateService,
    private readonly whatsAppCampaignService: WhatsAppCampaignService,
    private readonly mediaService: MetaTemplateMediaService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Get all Meta message templates with filters and pagination' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'category', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'language', required: false })
  @ApiQuery({ name: 'isLocalActive', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  async findAll(
    @CurrentUser() user: any,
    @Query() query: QueryMetaTemplateDto,
    @Req() req: any,
  ) {
    const effectiveStatus = query.status || query.metaStatus || 'ALL';
    this.logger.log(
      `[META_TEMPLATES_REQUEST]\nmethod=${req?.method || 'GET'}\npath=${req?.originalUrl || req?.url || '/api/v1/templates/meta'}\nadminUserId=${user?.id || 'none'}\ncompanyId=${user?.customerId ?? 'NONE'}\ntenantId=${user?.customerId ?? 'NONE'}\npage=${query.page || 1}\nlimit=${query.limit || 50}\nstatus=${effectiveStatus}`,
    );

    const result = await this.metaTemplateService.findAll(user?.customerId, query);

    this.logger.log(
      `[META_TEMPLATES_RESULT]\nstatus=200\ncount=${result?.items?.length ?? 0}`,
    );

    return result;
  }

  @Get('stats')
  @ApiOperation({ summary: 'Get aggregated statistics of Meta message templates' })
  async getStats(@CurrentUser() user: any, @Req() req: any) {
    this.logger.log(
      `[META_TEMPLATES_REQUEST]\nmethod=${req?.method || 'GET'}\npath=${req?.originalUrl || req?.url || '/api/v1/templates/meta/stats'}\nadminUserId=${user?.id || 'none'}\ncompanyId=${user?.customerId ?? 'NONE'}\ntenantId=${user?.customerId ?? 'NONE'}\npage=1\nlimit=1\nstatus=ALL`,
    );

    const result = await this.metaTemplateService.getStats(user?.customerId);

    this.logger.log(
      `[META_TEMPLATES_RESULT]\nstatus=200\ncount=${result?.total ?? 0}`,
    );

    return result;
  }

  @Get('variables')
  @ApiOperation({ summary: 'Get supported CRM template variables for Meta templates' })
  async getVariables() {
    return this.metaTemplateService.getVariables();
  }

  @Get('capabilities')
  @ApiOperation({ summary: 'Get Meta Cloud API button capabilities, limits, and WABA eligibility' })
  async getCapabilities(@CurrentUser() user: any) {
    return this.metaTemplateService.getCapabilities(user?.customerId);
  }

  @Get('flows')
  @ApiOperation({ summary: 'Fetch WhatsApp Flows from connected WABA' })
  async getFlows(@CurrentUser() user: any) {
    return this.metaTemplateService.getFlows(user?.customerId);
  }

  @Get('catalogs')
  @ApiOperation({ summary: 'Fetch connected Commerce catalogs from WABA' })
  async getCatalogs(@CurrentUser() user: any) {
    return this.metaTemplateService.getCatalogs(user?.customerId);
  }

  @Get('catalogs/:catalogId/products')
  @ApiOperation({ summary: 'Fetch products for a connected Commerce catalog' })
  async getCatalogProducts(
    @Param('catalogId') catalogId: string,
    @CurrentUser() user: any,
  ) {
    return this.metaTemplateService.getCatalogProducts(user?.customerId, catalogId);
  }

  @Get('campaigns/stats')
  @ApiOperation({ summary: 'Campaign dashboard metrics (static route before :id)' })
  getCampaignStats(@CurrentUser() user: any) {
    return this.whatsAppCampaignService.getStats(user?.customerId);
  }

  @Get('campaigns')
  @ApiOperation({ summary: 'List WhatsApp messaging campaigns (static route before :id)' })
  findAllCampaigns(@CurrentUser() user: any, @Query() query: QueryWhatsAppCampaignDto) {
    return this.whatsAppCampaignService.findAll(user?.customerId, query);
  }

  @Get('campaigns/:campaignId')
  @ApiOperation({ summary: 'Get campaign with delivery details (static route before :id)' })
  findOneCampaign(
    @Param('campaignId', ParseIntPipe) campaignId: number,
    @CurrentUser() user: any,
  ) {
    return this.whatsAppCampaignService.findOne(campaignId, user?.customerId);
  }

  @Post('campaigns')
  @ApiOperation({ summary: 'Create a WhatsApp campaign (draft or scheduled)' })
  createCampaign(@Body() dto: CreateWhatsAppCampaignDto, @CurrentUser() user: any) {
    return this.whatsAppCampaignService.create(dto, user?.customerId, user?.id);
  }

  @Post('campaigns/:campaignId/launch')
  @ApiOperation({ summary: 'Launch campaign sending via WhatsApp Cloud API' })
  launchCampaign(@Param('campaignId', ParseIntPipe) campaignId: number, @CurrentUser() user: any) {
    return this.whatsAppCampaignService.launch(campaignId, user?.customerId);
  }

  @Post('campaigns/:campaignId/cancel')
  @ApiOperation({ summary: 'Cancel a draft or scheduled campaign' })
  cancelCampaign(@Param('campaignId', ParseIntPipe) campaignId: number, @CurrentUser() user: any) {
    return this.whatsAppCampaignService.cancel(campaignId, user?.customerId);
  }

  @Post('media/image')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  @ApiOperation({ summary: 'Upload a WhatsApp template header image' })
  async uploadImage(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: any) {
    return this.mediaService.uploadImage(file, user?.customerId);
  }

  @Post('media/document')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 25 * 1024 * 1024 } }))
  @ApiOperation({ summary: 'Upload a WhatsApp template header PDF document' })
  async uploadDocument(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: any) {
    return this.mediaService.uploadDocument(file, user?.customerId);
  }

  @Post('media/video')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 16 * 1024 * 1024 } }))
  @ApiOperation({ summary: 'Upload a WhatsApp template header video (MP4/3GP, H.264 + AAC)' })
  async uploadVideo(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: any) {
    return this.mediaService.uploadVideo(file, user?.customerId);
  }

  @Post('media/preview')
  @ApiOperation({ summary: 'Get a temporary preview URL for a workspace template image' })
  async previewImage(@Body('reference') reference: string, @CurrentUser() user: any) {
    return { url: await this.mediaService.previewImage(reference, user?.customerId) };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get single Meta template by ID' })
  async findOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: any) {
    return this.metaTemplateService.findOne(id, user?.customerId);
  }

  @Post()
  @ApiOperation({ summary: 'Create a new Meta message template' })
  async create(@Body() dto: CreateMetaTemplateDto, @CurrentUser() user: any) {
    this.assertMayUseKey(dto.key, user);
    return this.metaTemplateService.create(dto, user?.customerId);
  }

  @Post(':id/duplicate')
  @ApiOperation({ summary: 'Duplicate an existing Meta template as a local draft' })
  async duplicate(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: any) {
    return this.metaTemplateService.duplicate(id, user?.customerId);
  }

  @Put(':id')
  @ApiOperation({ summary: 'Update an existing Meta message template' })
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateMetaTemplateDto,
    @CurrentUser() user: any,
  ) {
    this.assertMayUseKey(dto.key, user);
    return this.metaTemplateService.update(id, dto, user?.customerId);
  }

  @Patch(':id/event')
  @ApiOperation({ summary: 'Choose the system event this template is used for (Super Admin)' })
  async setEvent(
    @Param('id', ParseIntPipe) id: number,
    @Body('event') event: string,
    @CurrentUser() user: any,
  ) {
    if (!isUserSuperAdmin(user)) throw new ForbiddenException('Only a Super Admin can change system event templates.');
    return this.metaTemplateService.setEventKey(id, String(event || ''), user?.customerId);
  }

  private assertMayUseKey(key: string | undefined, user: any) {
    const normalized = String(key || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (RESERVED_WHATSAPP_EVENT_KEYS.includes(normalized) && !isUserSuperAdmin(user)) {
      throw new ForbiddenException('This key is reserved for system messages.');
    }
  }

  @Patch(':id/toggle')
  @ApiOperation({ summary: 'Toggle local active status of a Meta template' })
  async toggleActive(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: any) {
    return this.metaTemplateService.toggleActive(id, user?.customerId);
  }

  @Delete('bulk')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleType.SUPER_ADMIN, RoleType.TENANT_ADMIN, RoleType.CUSTOMER_ADMIN)
  @ApiOperation({ summary: 'Permanently delete multiple Meta templates in bulk' })
  async bulkRemove(
    @Body() dto: BulkDeleteMetaTemplatesDto,
    @CurrentUser() user: any,
  ) {
    return this.metaTemplateService.bulkRemove(dto, user);
  }

  @Post('bulk-delete')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleType.SUPER_ADMIN, RoleType.TENANT_ADMIN, RoleType.CUSTOMER_ADMIN)
  @ApiOperation({ summary: 'Permanently delete multiple Meta templates in bulk (POST fallback)' })
  async bulkRemovePost(
    @Body() dto: BulkDeleteMetaTemplatesDto,
    @CurrentUser() user: any,
  ) {
    return this.metaTemplateService.bulkRemove(dto, user);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleType.SUPER_ADMIN, RoleType.TENANT_ADMIN, RoleType.CUSTOMER_ADMIN)
  @ApiOperation({ summary: 'Permanently delete a Meta template from Meta and QB Suite database' })
  async remove(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
    @Body() dto: DeleteMetaTemplateDto,
  ) {
    return this.metaTemplateService.remove(id, user, dto);
  }

  @Post(':id/delete-preview')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleType.SUPER_ADMIN, RoleType.TENANT_ADMIN, RoleType.CUSTOMER_ADMIN)
  @ApiOperation({ summary: 'Show lead-stage, campaign, and delivery references before deleting a Meta template' })
  async deletePreview(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: any) {
    return this.metaTemplateService.previewDelete(id, user);
  }

  @Post(['sync', 'sync-meta'])
  @ApiOperation({ summary: 'Synchronize templates from Meta Business Cloud API' })
  async syncFromMeta(@CurrentUser() user: any) {
    return this.metaTemplateService.syncFromMeta(user?.customerId);
  }

  @Post(':id/sync')
  @ApiOperation({ summary: 'Refresh one template status from its connected Meta WABA' })
  async syncOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: any) {
    return this.metaTemplateService.syncOne(id, user?.customerId);
  }

  @Post(':id/submit')
  @ApiOperation({ summary: 'Sync or submit one local template to Meta without creating duplicates' })
  async submitOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: any) {
    return this.metaTemplateService.submitOne(id, user?.customerId);
  }

  @Post('preview')
  @ApiOperation({ summary: 'Preview Meta message template with interpolated variables' })
  async preview(@Body() dto: PreviewMetaTemplateDto, @CurrentUser() user: any) {
    return this.metaTemplateService.preview(dto, user?.customerId);
  }

  @Post('test-send')
  @ApiOperation({ summary: 'Send a live test WhatsApp message using the selected Meta template via Meta Cloud API' })
  async testSend(@Body() dto: TestSendMetaTemplateDto, @CurrentUser() user: any) {
    return this.metaTemplateService.testSend(dto, user);
  }
}

