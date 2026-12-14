import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { isUserAdmin, isUserSuperAdmin } from '../../common/utils/role.util';
import { BusinessGrowthService } from './business-growth.service';
import {
  CreateCampaignDto,
  QueryCampaignsDto,
  UpdateCampaignBudgetDto,
  UpdateCampaignStatusDto,
  UpdateBusinessProfileDto,
  AddProfilePhotoDto,
  QueryReviewsDto,
  ReplyReviewDto,
  GenerateAiReplyDto,
  UpdateGrowthSettingsDto,
  GoogleOAuthConnectDto,
  SelectLocationDto,
} from './dto/business-growth.dto';

@ApiTags('Business Growth & Advertising')
@ApiBearerAuth()
@Controller(['business-growth', 'admin/business-growth'])
export class BusinessGrowthController {
  constructor(private readonly service: BusinessGrowthService) {}

  private assertAdmin(user: any) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException(
        'Only Super Admin or Admin can access Business Growth integrations.',
      );
    }
  }

  @ApiOperation({ summary: 'Get unified Business Growth overview dashboard data' })
  @UseGuards(JwtAuthGuard)
  @Get('overview')
  async getOverview(@CurrentUser() user: any) {
    this.assertAdmin(user);
    return this.service.getOverview();
  }

  @ApiOperation({ summary: 'Get connected Google Ads accounts' })
  @UseGuards(JwtAuthGuard)
  @Get('google-ads/accounts')
  async getGoogleAdsAccounts(@CurrentUser() user: any) {
    this.assertAdmin(user);
    return this.service.getGoogleAdsAccounts();
  }

  @ApiOperation({ summary: 'Get Google Ads campaigns' })
  @UseGuards(JwtAuthGuard)
  @Get('google-ads/campaigns')
  async getCampaigns(@CurrentUser() user: any, @Query() query: QueryCampaignsDto) {
    this.assertAdmin(user);
    return this.service.getCampaigns(query);
  }

  @ApiOperation({ summary: 'Create new Google Ads campaign' })
  @UseGuards(JwtAuthGuard)
  @Post('google-ads/campaigns')
  async createCampaign(@CurrentUser() user: any, @Body() dto: CreateCampaignDto) {
    this.assertAdmin(user);
    return this.service.createCampaign(dto);
  }

  @ApiOperation({ summary: 'Pause / Resume Google Ads campaign' })
  @UseGuards(JwtAuthGuard)
  @Patch('google-ads/campaigns/:id/status')
  async updateCampaignStatus(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: UpdateCampaignStatusDto,
  ) {
    this.assertAdmin(user);
    return this.service.updateCampaignStatus(id, dto);
  }

  @ApiOperation({ summary: 'Update Google Ads campaign budget' })
  @UseGuards(JwtAuthGuard)
  @Patch('google-ads/campaigns/:id/budget')
  async updateCampaignBudget(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: UpdateCampaignBudgetDto,
  ) {
    this.assertAdmin(user);
    return this.service.updateCampaignBudget(id, dto);
  }

  @ApiOperation({ summary: 'Manually synchronize Google Ads data' })
  @UseGuards(JwtAuthGuard)
  @Post('google-ads/sync')
  async syncGoogleAds(@CurrentUser() user: any) {
    this.assertAdmin(user);
    return this.service.syncGoogleAds();
  }

  @ApiOperation({ summary: 'Get Google Business Profile details' })
  @UseGuards(JwtAuthGuard)
  @Get('business-profile')
  async getBusinessProfile(
    @CurrentUser() user: any,
    @Query('locationId') locationId?: string,
  ) {
    this.assertAdmin(user);
    return this.service.getBusinessProfile(locationId);
  }

  @ApiOperation({ summary: 'Update Google Business Profile details' })
  @UseGuards(JwtAuthGuard)
  @Patch('business-profile')
  async updateBusinessProfile(
    @CurrentUser() user: any,
    @Body() dto: UpdateBusinessProfileDto,
  ) {
    this.assertAdmin(user);
    return this.service.updateBusinessProfile(dto);
  }

  @ApiOperation({ summary: 'Add photo to Google Business Profile' })
  @UseGuards(JwtAuthGuard)
  @Post('business-profile/photos')
  async addProfilePhoto(@CurrentUser() user: any, @Body() photo: AddProfilePhotoDto) {
    this.assertAdmin(user);
    return this.service.addProfilePhoto(photo);
  }

  @ApiOperation({ summary: 'Manually synchronize Google Business Profile details & reviews' })
  @UseGuards(JwtAuthGuard)
  @Post('business-profile/sync')
  async syncBusinessProfile(
    @CurrentUser() user: any,
    @Query('locationId') locationId?: string,
  ) {
    this.assertAdmin(user);
    return this.service.syncBusinessProfile(locationId);
  }

  @ApiOperation({ summary: 'Select active Google Business Profile location' })
  @UseGuards(JwtAuthGuard)
  @Post('business-profile/select-location')
  async selectLocation(@CurrentUser() user: any, @Body() dto: SelectLocationDto) {
    this.assertAdmin(user);
    return this.service.selectLocation(dto.locationId);
  }

  @ApiOperation({ summary: 'Get Google Reviews & Ratings with distribution' })
  @UseGuards(JwtAuthGuard)
  @Get('reviews')
  async getReviews(@CurrentUser() user: any, @Query() query: QueryReviewsDto) {
    this.assertAdmin(user);
    return this.service.getReviews(query);
  }

  @ApiOperation({ summary: 'Publish reply to a Google Review' })
  @UseGuards(JwtAuthGuard)
  @Post('reviews/:id/reply')
  async replyToReview(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: ReplyReviewDto,
  ) {
    this.assertAdmin(user);
    return this.service.replyToReview(id, dto);
  }

  @ApiOperation({ summary: 'Generate AI-assisted response draft for a Google Review' })
  @UseGuards(JwtAuthGuard)
  @Post('reviews/:id/generate-ai-reply')
  async generateAiReply(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: GenerateAiReplyDto,
  ) {
    this.assertAdmin(user);
    return this.service.generateAiReply(id, dto);
  }

  @ApiOperation({ summary: 'Get unified Business Growth & Ads Analytics' })
  @UseGuards(JwtAuthGuard)
  @Get('analytics')
  async getAnalytics(
    @CurrentUser() user: any,
    @Query('dateRange') dateRange?: string,
  ) {
    this.assertAdmin(user);
    return this.service.getAnalytics(dateRange);
  }

  @ApiOperation({ summary: 'Get Business Growth integration settings & OAuth status' })
  @UseGuards(JwtAuthGuard)
  @Get('settings')
  async getSettings(@CurrentUser() user: any) {
    this.assertAdmin(user);
    return this.service.getSettings();
  }

  @ApiOperation({ summary: 'Update Business Growth settings' })
  @UseGuards(JwtAuthGuard)
  @Patch('settings')
  async updateSettings(@CurrentUser() user: any, @Body() dto: UpdateGrowthSettingsDto) {
    this.assertAdmin(user);
    return this.service.updateSettings(dto, user?.id);
  }

  @ApiOperation({ summary: 'Connect Google OAuth integration' })
  @UseGuards(JwtAuthGuard)
  @Post('google/oauth/connect')
  async connectGoogleOAuth(
    @CurrentUser() user: any,
    @Body() dto: GoogleOAuthConnectDto,
  ) {
    this.assertAdmin(user);
    return this.service.connectGoogleOAuth(dto.provider, user?.id);
  }

  @ApiOperation({ summary: 'Google OAuth callback' })
  @Get('google/oauth/callback')
  async handleOAuthCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Query('error') oauthError: string,
    @Res() res: Response,
  ) {
    const redirectTarget = await this.service.handleOAuthCallback({
      code,
      state,
      oauthError,
    });
    return res.redirect(redirectTarget);
  }

  @ApiOperation({ summary: 'Disconnect Google OAuth integration' })
  @UseGuards(JwtAuthGuard)
  @Post('google/oauth/disconnect')
  async disconnectGoogleOAuth(
    @CurrentUser() user: any,
    @Body() dto: GoogleOAuthConnectDto,
  ) {
    this.assertAdmin(user);
    return this.service.disconnectGoogleOAuth(dto.provider, user?.id);
  }
}
