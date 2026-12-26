import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import {
  Controller,
  UploadedFile,
  UseInterceptors,
  Post,
  Get,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  ValidationPipe,
  UsePipes,
  ForbiddenException,
  BadRequestException,
  Res,
  Req,
} from '@nestjs/common';
import { Response } from 'express';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { CrmEmployeeAccessGuard } from '../../common/guards/crm-employee-access.guard';
import { CrmCategory } from '../../common/decorators/crm-category.decorator';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { DataCaptureService } from './data-capture.service';
import {
  ExtractPlacesDto,
  ImportToLeadsDto,
  CreateDataCaptureDto,
  UpdateDataCaptureDto,
  DataCaptureQueryDto,
  RejectDataCaptureDto,
  BulkActionDto,
  CreateLeadFromPlaceDto,
  CaptureSessionQueryDto,
  ManageEmployeeQuotaDto,
  BulkManageQuotaDto,
} from './dto/data-capture.dto';
import { CSV_IMPORT_MAX_BYTES } from './csv-import.util';

@ApiTags('Data Capture (Google Places & Leads Extraction)')
@ApiBearerAuth()
@Controller('data-capture')
@CrmCategory('SALES')
@UseGuards(JwtAuthGuard, CustomerGuard, PermissionsGuard, CrmEmployeeAccessGuard)
@UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
export class DataCaptureController {
  constructor(private readonly dataCaptureService: DataCaptureService) {}

  /**
   * GET /api/v1/data-capture
   * List captured places with pagination, search, status, and source filters
   */
  @Get()
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'VIEW' })
  @ApiOperation({ summary: 'List captured places with pagination and filtering' })
  async listPlaces(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Query() query: DataCaptureQueryDto,
  ) {
    return this.dataCaptureService.listPlaces(customerId, query, user);
  }

  @Post('backfill-google-place-details')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' })
  @ApiOperation({ summary: 'Enrich missing Google Places category and location fields on existing records' })
  async backfillGooglePlaceDetails(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() body?: { limit?: number; dryRun?: boolean },
  ) {
    const dryRun = body?.dryRun === true || String(body?.dryRun).toLowerCase() === 'true';
    return this.dataCaptureService.backfillGooglePlaceDetails(customerId, user, body?.limit, dryRun);
  }

  /**
   * GET & POST /api/v1/data-capture/usage
   * Retrieves extraction quota and Google Places API consumption metrics
   */
  @Get('config')
  @ApiOperation({ summary: 'Get shared Data Capture categories, quick cities, and result limits' })
  getCaptureConfig() {
    return this.dataCaptureService.getCaptureConfig();
  }

  @Get('usage')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'VIEW' })
  @ApiOperation({ summary: 'Get customer extraction usage and remaining quota' })
  async getUsageSummary(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
  ) {
    return this.dataCaptureService.getUsageSummary(customerId, user);
  }

  @Post('usage')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'VIEW' })
  @ApiOperation({ summary: 'Alias for get usage summary (POST)' })
  async postUsageSummary(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
  ) {
    return this.dataCaptureService.getUsageSummary(customerId, user);
  }

  @Get('quotas')
  @UseGuards(RolesGuard)
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  @ApiOperation({ summary: 'List employee-wise Data Capture quotas' })
  async listEmployeeQuotas(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Query('departmentId') departmentId?: string,
    @Query('search') search?: string,
  ) {
    return this.dataCaptureService.listEmployeeQuotas(customerId, user, {
      departmentId: departmentId ? Number(departmentId) : undefined,
      search,
    });
  }

  @Get('quotas/history')
  @UseGuards(RolesGuard)
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  @ApiOperation({ summary: 'Get Data Capture quota change & reset history' })
  async getQuotaHistory(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Query('employeeId') employeeId?: string,
  ) {
    return this.dataCaptureService.getQuotaHistory(
      customerId,
      user,
      employeeId ? Number(employeeId) : undefined,
    );
  }

  @Post('quotas/bulk')
  @UseGuards(RolesGuard)
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  @ApiOperation({ summary: 'Bulk manage employee Data Capture quotas' })
  async bulkManageQuotas(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() dto: BulkManageQuotaDto,
  ) {
    return this.dataCaptureService.bulkManageEmployeeQuotas(customerId, user, dto);
  }

  @Post('quotas/:employeeId/manage')
  @UseGuards(RolesGuard)
  @Roles('SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'SALES_MANAGER')
  @ApiOperation({ summary: 'Increase, edit, or reset an employee Data Capture quota' })
  async manageEmployeeQuota(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param('employeeId') employeeId: string,
    @Body() dto: ManageEmployeeQuotaDto,
  ) {
    return this.dataCaptureService.manageEmployeeQuota(
      customerId,
      user,
      Number(employeeId),
      dto,
    );
  }

  @Post('location-suggestions')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'CREATE' })
  @ApiOperation({ summary: 'Suggest locations from Google Places without exposing the API key' })
  async suggestLocations(@Body() body: { input?: string }) {
    return this.dataCaptureService.suggestLocations(body?.input || '');
  }

  @Post('location-details')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'CREATE' })
  @ApiOperation({ summary: 'Resolve a selected Google location to an address and coordinates' })
  async resolveLocation(@Body() body: { placeId?: string }) {
    return this.dataCaptureService.resolveLocation(body?.placeId || '');
  }

  /**
   * POST /api/v1/data-capture/extract
   * Searches & captures verified business records via Google Places API (New) - Text Search
   */
  @Post('extract')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'CREATE' })
  @ApiOperation({ summary: 'Extract places from Google Places API' })
  async extractPlaces(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() dto: ExtractPlacesDto,
    @Req() req: any,
  ) {
    return this.dataCaptureService.extractPlaces(customerId, user, dto, req);
  }

  /**
   * POST /api/v1/data-capture/import-to-leads
   * Batch imports captured prospects into CRM Leads with duplicate detection
   */
  @Post('import-to-leads')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' }, { module: 'LEADS', action: 'CREATE' })
  @ApiOperation({ summary: 'Import captured places into CRM Leads in batch' })
  async importToLeads(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() dto: ImportToLeadsDto,
    @Req() req: any,
  ) {
    return this.dataCaptureService.importToLeads(customerId, user, dto, req);
  }

  /**
   * POST /api/v1/data-capture/reconcile-deleted-leads
   * Marks Imported records whose linked CRM lead was deleted as LEAD_DELETED (dry run by default).
   */
  @Post('reconcile-deleted-leads')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' })
  @ApiOperation({ summary: 'Reconcile Data Capture statuses for deleted CRM leads (dryRun=true by default)' })
  async reconcileDeletedLeads(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() body: { dryRun?: boolean },
  ) {
    return this.dataCaptureService.reconcileDeletedLeadStatuses(customerId, user, { dryRun: body?.dryRun });
  }

  @Post('csv/preview')
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: CSV_IMPORT_MAX_BYTES, files: 1 },
    fileFilter: (_req, file, callback) => callback(null, /\.csv$/i.test(file.originalname) && ['text/csv', 'application/csv', 'application/vnd.ms-excel', 'text/plain', 'application/octet-stream'].includes(file.mimetype)),
  }))
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' }, { module: 'LEADS', action: 'CREATE' })
  @ApiOperation({ summary: 'Read CSV headers and preview records before column mapping' })
  async previewCsvFile(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('Choose a valid CSV file of 5 MB or smaller.');
    return this.dataCaptureService.previewCsvFile(customerId, user, file);
  }

  @Post('csv/validate')
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: CSV_IMPORT_MAX_BYTES, files: 1 },
    fileFilter: (_req, file, callback) => callback(null, /\.csv$/i.test(file.originalname) && ['text/csv', 'application/csv', 'application/vnd.ms-excel', 'text/plain', 'application/octet-stream'].includes(file.mimetype)),
  }))
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' }, { module: 'LEADS', action: 'CREATE' })
  @ApiOperation({ summary: 'Validate a CSV file against tenant leads before import' })
  async validateCsvImport(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @UploadedFile() file: Express.Multer.File,
    @Body('mapping') mappingInput: string,
  ) {
    if (!file) throw new BadRequestException('Choose a valid CSV file of 5 MB or smaller.');
    return this.dataCaptureService.previewCsvLeadImport(customerId, user, file, this.parseCsvMapping(mappingInput));
  }

  @Post('csv/import')
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: CSV_IMPORT_MAX_BYTES, files: 1 },
    fileFilter: (_req, file, callback) => callback(null, /\.csv$/i.test(file.originalname) && ['text/csv', 'application/csv', 'application/vnd.ms-excel', 'text/plain', 'application/octet-stream'].includes(file.mimetype)),
  }))
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' }, { module: 'LEADS', action: 'CREATE' })
  @ApiOperation({ summary: 'Import validated CSV rows as assigned CRM leads' })
  async importCsvLeads(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @UploadedFile() file: Express.Multer.File,
    @Body('mapping') mappingInput: string,
    @Body('employeeId') employeeId: string,
    @Req() req: any,
  ) {
    if (!file) throw new BadRequestException('Choose a valid CSV file of 5 MB or smaller.');
    return this.dataCaptureService.importCsvLeads(customerId, user, file, this.parseCsvMapping(mappingInput), employeeId, req);
  }

  private parseCsvMapping(value?: string): Record<string, string> {
    if (!value) throw new BadRequestException('CSV column mapping is required.');
    try {
      const parsed = JSON.parse(value);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      return parsed;
    } catch {
      throw new BadRequestException('CSV column mapping must be valid JSON.');
    }
  }

  /**
   * POST /api/v1/data-capture/backfill-lead-images
   * Copy stored capture photos to imported CRM leads that have no images (dry run by default)
   */
  @Post('backfill-lead-images')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' }, { module: 'LEADS', action: 'EDIT' })
  @ApiOperation({ summary: 'Backfill business images on imported CRM leads that have none (dry run unless dryRun=false)' })
  async backfillLeadImages(
    @CurrentCustomer() customerId: string,
    @Body() dto?: { dryRun?: boolean },
    @Query('dryRun') dryRunQuery?: string,
  ) {
    const isDryRun = dto?.dryRun !== undefined ? Boolean(dto.dryRun) : dryRunQuery === 'false' ? false : true;
    return this.dataCaptureService.backfillImportedLeadImages(customerId, isDryRun);
  }

  /**
   * POST /api/v1/data-capture/backfill-imported-leads
   * Backfill missing contact fields on previously imported leads
   */
  @Post('backfill-imported-leads')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' }, { module: 'LEADS', action: 'EDIT' })
  @ApiOperation({ summary: 'Backfill missing contact fields (phone, email, website) on previously imported CRM leads' })
  async backfillImportedLeads(
    @CurrentCustomer() customerId: string,
    @Body() dto?: { dryRun?: boolean },
    @Query('dryRun') dryRunQuery?: string,
  ) {
    const isDryRun = dto?.dryRun !== undefined ? Boolean(dto.dryRun) : dryRunQuery === 'false' ? false : true;
    return this.dataCaptureService.backfillImportedLeads(customerId, isDryRun);
  }

  /**
   * GET /api/v1/data-capture/jobs & /api/v1/data-capture/history
   * Retrieves past extraction jobs for the customer
   */
  @Get('jobs')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'VIEW' })
  @ApiOperation({ summary: 'Get extraction job history' })
  async getCustomerJobs(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Query() query: Record<string, string>,
  ) {
    return this.dataCaptureService.getCustomerJobs(customerId, user, query);
  }

  @Get('history')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'VIEW' })
  @ApiOperation({ summary: 'Alias for extraction job history' })
  async getCustomerHistory(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Query() query: Record<string, string>,
  ) {
    return this.dataCaptureService.getCustomerJobs(customerId, user, query);
  }

  @Get('sessions')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'VIEW' })
  @ApiOperation({ summary: 'Capture session history with import counts' })
  async listSessions(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Query() query: CaptureSessionQueryDto,
  ) {
    return this.dataCaptureService.listCaptureSessions(customerId, query, user);
  }

  @Get('sessions/export')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'VIEW' })
  @ApiOperation({ summary: 'Export capture history as CSV or PDF' })
  async exportSessions(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Query() query: CaptureSessionQueryDto,
    @Query('format') format: string,
    @Res() res: Response,
  ) {
    const file = await this.dataCaptureService.exportCaptureSessions(customerId, query, format === 'pdf' ? 'pdf' : 'csv', user);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.send(file.body);
  }

  @Get('sessions/:jobId')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'VIEW' })
  @ApiOperation({ summary: 'Capture session details and record outcomes' })
  async getSession(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param('jobId') jobId: string,
  ) {
    return this.dataCaptureService.getCaptureSession(customerId, jobId, user);
  }

  @Post('sessions/:jobId/retry-failed')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' }, { module: 'LEADS', action: 'CREATE' })
  @ApiOperation({ summary: 'Retry failed imports for records still stored on the session' })
  async retrySession(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param('jobId') jobId: string,
    @Req() req: any,
  ) {
    return this.dataCaptureService.retryFailedCapture(customerId, user, jobId, req);
  }

  /**
   * GET /api/v1/data-capture/jobs/:id
   * Retrieves single extraction job details and captured places
   */
  @Get('jobs/:id')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'VIEW' })
  @ApiOperation({ summary: 'Get single extraction job details' })
  async getJobById(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param('id') id: string,
  ) {
    return this.dataCaptureService.getJobById(customerId, id, user);
  }

  /**
   * POST /api/v1/data-capture/bulk
   * Executes bulk action (validate, reject, delete, mark duplicate, import)
   */
  @Post('bulk')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' })
  @ApiOperation({ summary: 'Execute bulk operations on Data Capture records' })
  async handleBulkAction(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() dto: BulkActionDto,
  ) {
    if (String(dto.action).toLowerCase() === 'import_leads') {
      const roles = (Array.isArray(user.roles) ? user.roles : [user.role]).map((role: any) => String(role).toUpperCase().replace(/\s+/g, '_'));
      const admin = roles.some((role: string) => ['SUPER_ADMIN', 'TENANT_ADMIN', 'ADMIN', 'CUSTOMER', 'CUSTOMER_ADMIN'].includes(role));
      const canCreate = (user.permissions || []).some((permission: any) =>
        ['LEADS', 'LEAD'].includes(String(permission.module).toUpperCase().replace(/^EMPLOYEE\./, '')) &&
        ['CREATE', 'MANAGE', 'ALL'].includes(String(permission.action).toUpperCase()));
      if (!admin && !canCreate) throw new ForbiddenException('Access denied: Missing required permission [LEADS:CREATE]');
    }
    if (String(dto.action).toUpperCase() === 'DELETE') {
      const userRoles: string[] = Array.isArray(user.roles)
        ? user.roles.map((r: any) => String(r).toUpperCase().replace(/\s+/g, '_'))
        : (user.role ? [String(user.role).toUpperCase().replace(/\s+/g, '_')] : []);
      const isSuper = userRoles.some((r) => ['SUPER_ADMIN', 'CUSTOMER_ADMIN', 'TENANT_ADMIN', 'ADMIN', 'CUSTOMER'].includes(r));
      if (!isSuper) {
        const userPerms: { module?: string; action?: string }[] = user.permissions || [];
        const hasDelete = userPerms.some((p) => {
          const mod = (p.module || '').toUpperCase().replace(/^EMPLOYEE\./, '').replace(/\./g, '_');
          const act = (p.action || '').toUpperCase();
          return (mod === 'DATA_CAPTURE' || mod === 'DATACAPTURE') && (act === 'DELETE' || act === 'MANAGE' || act === 'ALL');
        });
        if (!hasDelete) {
          throw new ForbiddenException('Access denied: Missing required permission [DATA_CAPTURE:DELETE]');
        }
      }
    }
    const userId = user?.id || user?.userId || '';
    return this.dataCaptureService.handleBulkAction(customerId, String(userId), dto);
  }

  /**
   * POST /api/v1/data-capture
   * Manually create a Data Capture record
   */
  @Post('photos')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'CREATE' })
  @UseInterceptors(FileInterceptor('image', { storage: memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } }))
  uploadPhoto(
    @CurrentCustomer() customerId: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.dataCaptureService.uploadCapturePhoto(customerId, file);
  }

  @Post()
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'CREATE' })
  @ApiOperation({ summary: 'Manually create a new Data Capture record' })
  async createPlace(
    @CurrentCustomer() customerId: string,
    @CurrentUser('id') userId: string,
    @Body() dto: CreateDataCaptureDto,
    @Req() req: any,
  ) {
    return this.dataCaptureService.createPlace(customerId, userId, dto, req);
  }

  /**
   * POST /api/v1/data-capture/:id/create-lead
   * Direct 1-click lead conversion from captured record with duplicate checking
   */
  @Post(':id/create-lead')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' }, { module: 'LEADS', action: 'CREATE' })
  @ApiOperation({ summary: 'Convert single captured record to CRM Lead' })
  async createLeadFromPlace(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto?: CreateLeadFromPlaceDto,
    @Req() req?: any,
  ) {
    return this.dataCaptureService.createLeadFromPlace(customerId, user, id, dto?.captureRequestId, dto, req);
  }

  /**
   * POST /api/v1/data-capture/:id/validate
   * Mark record as VALIDATED
   */
  @Post(':id/validate')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' })
  @ApiOperation({ summary: 'Mark captured record as VALIDATED' })
  async validatePlace(
    @CurrentCustomer() customerId: string,
    @Param('id') id: string,
  ) {
    return this.dataCaptureService.validatePlace(customerId, id);
  }

  /**
   * POST /api/v1/data-capture/:id/reject
   * Mark record as REJECTED
   */
  @Post(':id/reject')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' })
  @ApiOperation({ summary: 'Mark captured record as REJECTED with optional reason' })
  async rejectPlace(
    @CurrentCustomer() customerId: string,
    @Param('id') id: string,
    @Body() dto: RejectDataCaptureDto,
  ) {
    return this.dataCaptureService.rejectPlace(customerId, id, dto);
  }

  /**
   * POST /api/v1/data-capture/:id/duplicate-check
   * Check duplicate matches for record
   */
  @Post(':id/duplicate-check')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' })
  @ApiOperation({ summary: 'Scan CRM database for possible duplicates' })
  async checkDuplicates(
    @CurrentCustomer() customerId: string,
    @Param('id') id: string,
  ) {
    return this.dataCaptureService.checkDuplicates(customerId, id);
  }

  /**
   * POST /api/v1/data-capture/:id/import
   * Alias for job places import
   */
  @Post(':id/import')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' }, { module: 'LEADS', action: 'CREATE' })
  @ApiOperation({ summary: 'Import job places into CRM Leads' })
  async importJobToLeads(
    @CurrentCustomer() customerId: string,
    @CurrentUser('id') userId: string,
    @Param('id') jobId: string,
    @Body() dto: { placeIds?: string[] },
  ) {
    return this.dataCaptureService.importToLeads(customerId, userId, {
      jobId,
      placeIds: dto?.placeIds,
    });
  }

  /**
   * PATCH /api/v1/data-capture/:id
   * Update Data Capture record fields
   */
  @Patch(':id')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'EDIT' })
  @ApiOperation({ summary: 'Update Data Capture record details' })
  async updatePlace(
    @CurrentCustomer() customerId: string,
    @Param('id') id: string,
    @Body() dto: UpdateDataCaptureDto,
  ) {
    return this.dataCaptureService.updatePlace(customerId, id, dto);
  }

  /**
   * DELETE /api/v1/data-capture/:id
   * Soft delete Data Capture record
   */
  @Delete(':id')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'DELETE' })
  @ApiOperation({ summary: 'Soft delete Data Capture record' })
  async deletePlace(
    @CurrentCustomer() customerId: string,
    @Param('id') id: string,
  ) {
    return this.dataCaptureService.deletePlace(customerId, id);
  }

  /**
   * GET /api/v1/data-capture/photo
   * Public photo proxy endpoint resolving Google Places photos or CDN links safely without exposing credentials
   */
  @Public()
  @Get('photo')
  @ApiOperation({ summary: 'Proxy and resolve Google Places photo safely without exposing API keys' })
  async proxyPhoto(
    @Query('ref') ref: string,
    @Query('url') url: string,
    @Query('maxHeight') maxHeight: number,
    @Query('maxWidth') maxWidth: number,
    @Res() res: Response,
  ) {
    return this.dataCaptureService.proxyPhoto(ref || url, maxHeight, maxWidth, res);
  }

  /**
   * GET /api/v1/data-capture/places/:id/photo
   * Public endpoint resolving photo by place ID and index
   */
  @Public()
  @Get('places/:id/photo')
  @ApiOperation({ summary: 'Get primary or indexed photo for a captured place' })
  async getPlacePhoto(
    @Param('id') id: string,
    @Query('index') index: number,
    @Res() res: Response,
  ) {
    return this.dataCaptureService.proxyPlacePhoto(id, index, res);
  }

  /**
   * GET /api/v1/data-capture/:id
   * Retrieves single Data Capture place (or extraction job if ID starts with job-)
   */
  @Get(':id')
  @RequirePermissions({ module: 'DATA_CAPTURE', action: 'VIEW' })
  @ApiOperation({ summary: 'Get single Data Capture record or job details' })
  async getPlaceOrJobById(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param('id') id: string,
  ) {
    if (id.startsWith('job-')) {
      return this.dataCaptureService.getJobById(customerId, id, user);
    }
    return this.dataCaptureService.getPlaceById(customerId, id, user);
  }
}
