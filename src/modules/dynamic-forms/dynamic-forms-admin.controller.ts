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
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { RoleType } from '@prisma/client';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import {
  AddSubmissionNoteDto,
  AssignSubmissionDto,
  CreateDynamicFormDto,
  CreateFormTemplateDto,
  CreateFromTemplateDto,
  ListFormsQueryDto,
  ListSubmissionsQueryDto,
  UpdateDynamicFormDto,
  UpdateSubmissionStatusDto,
} from './dto/dynamic-forms.dto';
import { DynamicFormsService } from './dynamic-forms.service';

@ApiTags('Dynamic Forms (Admin)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CustomerGuard, RolesGuard, PermissionsGuard)
@Roles(RoleType.SUPER_ADMIN, RoleType.TENANT_ADMIN, RoleType.CUSTOMER_ADMIN)
@RequirePermissions({ module: 'FORMS_MANAGEMENT', action: 'READ' })
@Controller('admin')
export class DynamicFormsAdminController {
  constructor(private readonly service: DynamicFormsService) {}

  // -------------------------------------------------------------------------
  // Templates
  // -------------------------------------------------------------------------

  @Get('form-templates')
  @ApiOperation({ summary: 'List system and company form templates' })
  listTemplates(@CurrentCustomer('id') customerId: number) {
    return this.service.listTemplates(customerId);
  }

  @Post('form-templates')
  @ApiOperation({ summary: 'Create a reusable form template' })
  createTemplate(
    @CurrentCustomer('id') customerId: number,
    @CurrentUser() user: any,
    @Body() dto: CreateFormTemplateDto,
  ) {
    return this.service.createTemplate(customerId, user?.id ?? null, dto);
  }

  @Post('forms/from-template')
  @ApiOperation({ summary: 'Create a new dynamic form from a template' })
  createFromTemplate(
    @CurrentCustomer('id') customerId: number,
    @CurrentUser() user: any,
    @Body() dto: CreateFromTemplateDto,
  ) {
    return this.service.createFormFromTemplate(customerId, user?.id ?? null, dto);
  }

  // -------------------------------------------------------------------------
  // Submissions Detail, Status, Notes, Assignment, Files
  // -------------------------------------------------------------------------

  @Get('form-submissions/:submissionId')
  @ApiOperation({ summary: 'Get submission details with versioned field labels' })
  getSubmissionDetail(
    @CurrentCustomer('id') customerId: number,
    @Param('submissionId', ParseIntPipe) submissionId: number,
  ) {
    return this.service.getSubmissionDetail(customerId, submissionId);
  }

  @Patch('form-submissions/:submissionId/status')
  @ApiOperation({ summary: 'Update submission review status' })
  updateSubmissionStatus(
    @CurrentCustomer('id') customerId: number,
    @CurrentUser() user: any,
    @Param('submissionId', ParseIntPipe) submissionId: number,
    @Body() dto: UpdateSubmissionStatusDto,
  ) {
    return this.service.updateSubmissionStatus(
      customerId,
      user?.id ?? null,
      submissionId,
      dto,
    );
  }

  @Post('form-submissions/:submissionId/notes')
  @ApiOperation({ summary: 'Add an internal reviewer note to a submission' })
  addSubmissionNote(
    @CurrentCustomer('id') customerId: number,
    @CurrentUser() user: any,
    @Param('submissionId', ParseIntPipe) submissionId: number,
    @Body() dto: AddSubmissionNoteDto,
  ) {
    return this.service.addSubmissionNote(customerId, user, submissionId, dto);
  }

  @Post('form-submissions/:submissionId/assign')
  @ApiOperation({ summary: 'Assign a submission to an employee for review' })
  assignSubmission(
    @CurrentCustomer('id') customerId: number,
    @CurrentUser() user: any,
    @Param('submissionId', ParseIntPipe) submissionId: number,
    @Body() dto: AssignSubmissionDto,
  ) {
    return this.service.assignSubmission(
      customerId,
      user?.id ?? null,
      submissionId,
      dto,
    );
  }

  @Get('form-submissions/:submissionId/files')
  @ApiOperation({ summary: 'Get authorized file access URLs for a submission' })
  async getSubmissionFiles(
    @CurrentCustomer('id') customerId: number,
    @Param('submissionId', ParseIntPipe) submissionId: number,
  ) {
    const detail = await this.service.getSubmissionDetail(customerId, submissionId);
    return detail.files;
  }

  // -------------------------------------------------------------------------
  // Forms CRUD & Lifecycle
  // -------------------------------------------------------------------------

  @Get('forms')
  @ApiOperation({ summary: 'List dynamic forms with search, filter and pagination' })
  listForms(
    @CurrentCustomer('id') customerId: number,
    @Query() query: ListFormsQueryDto,
  ) {
    return this.service.listForms(customerId, query);
  }

  @Post('forms')
  @ApiOperation({ summary: 'Create a new dynamic form' })
  createForm(
    @CurrentCustomer('id') customerId: number,
    @CurrentUser() user: any,
    @Body() dto: CreateDynamicFormDto,
  ) {
    return this.service.createForm(customerId, user?.id ?? null, dto);
  }

  @Get('forms/:id')
  @ApiOperation({ summary: 'Get a dynamic form with its current editable schema' })
  getForm(
    @CurrentCustomer('id') customerId: number,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.getForm(customerId, id);
  }

  @Patch('forms/:id')
  @ApiOperation({ summary: 'Update form metadata, design, settings, or schema' })
  updateForm(
    @CurrentCustomer('id') customerId: number,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateDynamicFormDto,
  ) {
    return this.service.updateForm(customerId, user?.id ?? null, id, dto);
  }

  @Delete('forms/:id')
  @ApiOperation({ summary: 'Delete a dynamic form' })
  deleteForm(
    @CurrentCustomer('id') customerId: number,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.deleteForm(customerId, user?.id ?? null, id);
  }

  @Post('forms/:id/duplicate')
  @ApiOperation({ summary: 'Duplicate an existing form into a new draft' })
  duplicateForm(
    @CurrentCustomer('id') customerId: number,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.duplicateForm(customerId, user?.id ?? null, id);
  }

  @Post('forms/:id/publish')
  @ApiOperation({ summary: 'Publish the current draft version of a form' })
  publishForm(
    @CurrentCustomer('id') customerId: number,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.publishForm(customerId, user?.id ?? null, id);
  }

  @Post('forms/:id/close')
  @ApiOperation({ summary: 'Close a published form to stop new submissions' })
  closeForm(
    @CurrentCustomer('id') customerId: number,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.closeForm(customerId, user?.id ?? null, id);
  }

  @Post('forms/:id/archive')
  @ApiOperation({ summary: 'Archive a form' })
  archiveForm(
    @CurrentCustomer('id') customerId: number,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.archiveForm(customerId, user?.id ?? null, id);
  }

  @Post('forms/:id/restore')
  @ApiOperation({ summary: 'Restore an archived form to draft' })
  restoreForm(
    @CurrentCustomer('id') customerId: number,
    @CurrentUser() user: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.restoreForm(customerId, user?.id ?? null, id);
  }

  @Get('forms/:id/analytics')
  @ApiOperation({ summary: 'Get form views, submission conversion & status breakdown' })
  getFormAnalytics(
    @CurrentCustomer('id') customerId: number,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.getFormAnalytics(customerId, id);
  }

  @Get('forms/:id/submissions')
  @ApiOperation({ summary: 'List submissions for a dynamic form' })
  listSubmissions(
    @CurrentCustomer('id') customerId: number,
    @Param('id', ParseIntPipe) id: number,
    @Query() query: ListSubmissionsQueryDto,
  ) {
    return this.service.listSubmissions(customerId, id, query);
  }

  @Get('forms/:id/export')
  @ApiOperation({ summary: 'Export form submissions as CSV' })
  async exportSubmissions(
    @CurrentCustomer('id') customerId: number,
    @Param('id', ParseIntPipe) id: number,
    @Query() query: ListSubmissionsQueryDto,
    @Res() res: Response,
  ) {
    const { filename, csv } = await this.service.exportSubmissionsCsv(
      customerId,
      id,
      query,
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  }
}
