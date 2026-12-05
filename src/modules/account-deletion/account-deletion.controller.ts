import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AccountDeletionService } from './account-deletion.service';
import { AccountDeletionWorker } from './account-deletion.worker';
import {
  ApproveAccountDeletionDto,
  CreateAccountDeletionRequestDto,
  ListAccountDeletionRequestsDto,
  RejectAccountDeletionDto,
} from './dto/account-deletion.dto';
import { CONFIRMATION_TEXT, RETENTION_POLICY } from './account-deletion.constants';

@ApiTags('Account Deletion (Customer App)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('mobile/account-deletion')
export class MobileAccountDeletionController {
  constructor(private readonly service: AccountDeletionService) {}

  @Post('request')
  @ApiOperation({ summary: 'Request deletion of the authenticated customer account (needs admin approval)' })
  create(@CurrentUser() user: any, @Body() dto: CreateAccountDeletionRequestDto) {
    return this.service.createRequest(user, dto);
  }

  @Get('status')
  @ApiOperation({ summary: 'Latest deletion request status for the authenticated customer' })
  async status(@CurrentUser() user: any) {
    return { ...(await this.service.getOwnStatus(user)), confirmationText: CONFIRMATION_TEXT };
  }

  @Delete('request')
  @ApiOperation({ summary: 'Cancel the pending deletion request' })
  cancel(@CurrentUser() user: any) {
    return this.service.cancelOwnRequest(user);
  }
}

@ApiTags('Account Deletion (Admin)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('admin/account-deletion-requests')
export class AdminAccountDeletionController {
  constructor(
    private readonly service: AccountDeletionService,
    private readonly worker: AccountDeletionWorker,
  ) {}

  @Get()
  list(@CurrentUser() user: any, @Query() q: ListAccountDeletionRequestsDto) {
    return this.service.list(user, q);
  }

  @Get('retention-policy')
  policy() {
    return RETENTION_POLICY;
  }

  @Get(':id')
  detail(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    return this.service.detail(user, id);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  async approve(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number, @Body() dto: ApproveAccountDeletionDto) {
    const res = await this.service.approve(user, id, dto);
    this.worker.trigger();
    return res;
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  reject(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number, @Body() dto: RejectAccountDeletionDto) {
    return this.service.reject(user, id, dto);
  }

  @Post(':id/retry')
  @HttpCode(HttpStatus.OK)
  async retry(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number) {
    const res = await this.service.retry(user, id);
    this.worker.trigger();
    return res;
  }
}
