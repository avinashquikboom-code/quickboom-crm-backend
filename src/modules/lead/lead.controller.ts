import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  ParseIntPipe,
  Req,
  Logger,
  BadRequestException,
  ForbiddenException,
  Res,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { memoryStorage } from "multer";
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiQuery,
} from "@nestjs/swagger";
import { LeadService } from "./lead.service";
import { getStageVariableFieldRegistry } from "../whatsapp/whatsapp-field-registry";
import { VisitorLeadActionsGuard } from "./visitor-lead-actions.guard";
import {
  CheckDuplicateDto,
  ConvertLeadDto,
  CreateLeadDto,
  CreateLeadNoteDto,
  CreateLeadStageDto,
  CreateProposalDto,
  FinalCallDto,
  LogFollowUpDto,
  RescheduleFollowUpDto,
  ManageVisitDto,
  RecordPaymentDto,
  ReorderLeadStagesDto,
  StartWorkDto,
  UpdateLeadDto,
  UpdateLeadStageDto,
  UpdateLeadStatusDto,
  SendLeadWhatsAppDto,
  SendLeadEmailDto,
  BulkDeleteLeadsDto,
} from "./dto/lead.dto";
import {
  CreateCustomPlanProposalDto,
  CreateStandardPlanProposalDto,
  ResendPlanProposalDto,
  SetPlanPreferenceDto,
} from "./dto/lead-plan-proposal.dto";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { CustomerGuard } from "../../common/guards/customer.guard";
import { PermissionsGuard } from "../../common/guards/permissions.guard";
import { CrmEmployeeAccessGuard } from "../../common/guards/crm-employee-access.guard";
import { CrmCategory } from "../../common/decorators/crm-category.decorator";
import { RequirePermissions } from "../../common/decorators/permissions.decorator";
import { CurrentCustomer } from "../../common/decorators/current-customer.decorator";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { isUserAdmin } from "../../common/utils/role.util";
import { DataDependencyAuditService } from "../customer/data-dependency-audit.service";

@ApiTags("Leads")
@ApiBearerAuth()
@UseGuards(
  JwtAuthGuard,
  CustomerGuard,
  PermissionsGuard,
  CrmEmployeeAccessGuard,
  VisitorLeadActionsGuard,
)
@Controller(["leads", "admin/leads"])
export class LeadController {
  private readonly logger = new Logger(LeadController.name);

  constructor(
    private readonly leadService: LeadService,
    private readonly dataAuditService: DataDependencyAuditService,
  ) {}

  @Post()
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "CREATE" })
  @ApiOperation({ summary: "Create a new CRM lead" })
  async create(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() dto: CreateLeadDto,
    @Req() req?: any,
  ) {
    return this.leadService.createLead(customerId, user, dto, req);
  }

  @Post("check-duplicate")
  @ApiOperation({
    summary:
      "Check if lead already exists by phone, company, website, or Google Place ID",
  })
  async checkDuplicate(
    @CurrentCustomer() customerId: string,
    @Body() dto: CheckDuplicateDto,
    @CurrentUser() user: any,
  ) {
    return this.leadService.checkDuplicate(customerId, dto, user);
  }

  @Get("dashboard")
  @ApiOperation({
    summary: "Get complete CRM Dashboard metrics with server-side filters",
  })
  async getDashboard(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Query("fromDate") fromDate?: string,
    @Query("toDate") toDate?: string,
    @Query("dateFrom") dateFrom?: string,
    @Query("dateTo") dateTo?: string,
    @Query("departmentId") departmentId?: string,
    @Query("employeeId") employeeId?: string,
    @Query("branchId") branchId?: string,
    @Query("leadSource") leadSource?: string,
    @Query("leadStageId") leadStageId?: string,
  ) {
    return this.leadService.getCrmDashboard(
      customerId,
      {
        fromDate: fromDate || dateFrom,
        toDate: toDate || dateTo,
        departmentId: departmentId ? Number(departmentId) : null,
        employeeId: employeeId ? Number(employeeId) : null,
        branchId: branchId ? Number(branchId) : null,
        leadSource,
        leadStageId: leadStageId ? Number(leadStageId) : null,
      },
      user,
    );
  }

  @Get("metrics")
  @ApiOperation({ summary: "Get summary metrics count for leads" })
  async getMetrics(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
  ) {
    return this.leadService.getSummaryMetrics(customerId, user);
  }

  @Get("stages")
  @ApiOperation({
    summary:
      "Get configured lead stages / statuses with sort order, label, and colors",
  })
  @ApiQuery({ name: "includeInactive", required: false })
  async getStages(
    @CurrentCustomer() customerId?: string,
    @CurrentUser() user?: any,
    @Query("includeInactive") includeInactive?: string,
  ) {
    const shouldInclude =
      includeInactive === undefined ? true : includeInactive === "true";
    return this.leadService.getStages(customerId, shouldInclude, user);
  }

  @Get("stages/variable-fields")
  @ApiOperation({
    summary:
      "Get registered CRM and POS variable fields for stage WhatsApp and Email template mapping",
  })
  getStageVariableFields() {
    return getStageVariableFieldRegistry();
  }

  @Get("stages/:id")
  @ApiOperation({ summary: "Get one lead stage for the current workspace" })
  async getStage(
    @CurrentCustomer() customerId: string,
    @Param("id", ParseIntPipe) id: number,
  ) {
    return this.leadService.getStage(customerId, id);
  }

  @Post("stages")
  @CrmCategory("SALES")
  @ApiOperation({ summary: "Create a new lead stage" })
  async createStage(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() dto: CreateLeadStageDto,
  ) {
    return this.leadService.createStage(customerId, user, dto);
  }

  @Patch("stages/reorder")
  @CrmCategory("SALES")
  @ApiOperation({
    summary:
      "Reorder lead stages by updating their sort order positions in bulk",
  })
  async reorderStages(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() dto: ReorderLeadStagesDto,
  ) {
    return this.leadService.reorderStages(customerId, user, dto);
  }

  @Patch("stages/:id")
  @CrmCategory("SALES")
  @ApiOperation({ summary: "Update lead stage details or active status" })
  async updateStage(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param("id") id: string,
    @Body() dto: UpdateLeadStageDto,
  ) {
    return this.leadService.updateStage(customerId, user, id, dto);
  }

  @Post("stages/:id/reassign")
  @CrmCategory("SALES")
  @ApiOperation({
    summary: "Move leads to another lead stage, then delete the source stage",
  })
  async reassignStage(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @Body() body: { targetStageId?: number | string },
  ) {
    return this.leadService.reassignAndDeleteStage(
      customerId,
      id,
      body?.targetStageId as any,
    );
  }

  @Delete("stages/:id")
  @CrmCategory("SALES")
  @ApiOperation({ summary: "Delete lead stage if no leads are assigned" })
  async deleteStage(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param("id") id: string,
  ) {
    return this.leadService.deleteStage(customerId, user, id);
  }

  @Get()
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({ summary: "Get paginated list of leads" })
  @ApiQuery({ name: "page", required: false })
  @ApiQuery({ name: "limit", required: false })
  @ApiQuery({ name: "search", required: false })
  @ApiQuery({ name: "status", required: false })
  @ApiQuery({ name: "stageId", required: false })
  @ApiQuery({
    name: "stageKey",
    required: false,
    description: "Comma-separated exact lead stage keys",
  })
  @ApiQuery({ name: "dateFilter", required: false })
  @ApiQuery({ name: "startDate", required: false })
  @ApiQuery({ name: "createdFrom", required: false })
  async findAll(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
    @Query("search") search?: string,
    @Query("status") status?: string,
    @Query("stageId") stageId?: string,
    @Query("stageKey") stageKey?: string,
    @Query("createdFrom") createdFrom?: string,
    @Query("priority") priority?: string,
    @Query("source") source?: string,
    @Query("category") category?: string,
    @Query("assignedToId") assignedToId?: string,
    @Query("employeeIds") employeeIds?: string,
    @Query("departmentId") departmentId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("dateFilter") dateFilter?: string,
    @Query("followUps") followUps?: string,
    @Query("captureJobId") captureJobId?: string,
    @Query("leadId") leadId?: string,
    @Query("includeCounts") includeCounts?: string,
    @Query("favouritesOnly") favouritesOnly?: string,
  ) {
    return this.leadService.getLeads(
      customerId,
      {
        page: page ? Number(page) : 1,
        limit: limit ? Number(limit) : 50,
        includeCounts: includeCounts === "true",
        favouritesOnly: favouritesOnly === "true",
        search,
        status,
        stageId,
        stageKey,
        createdFrom,
        priority,
        source,
        category,
        assignedToId,
        employeeIds,
        departmentId,
        from,
        to,
        dateFilter,
        captureJobId,
        leadId,
        followUps: followUps === "true",
      },
      user,
    );
  }

  @Post("bulk/assign")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @ApiOperation({ summary: "Assign selected leads to an employee" })
  bulkAssign(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() body: any,
  ) {
    return this.leadService.bulkUpdateLeads(customerId, user, body, {
      assignedToId: body.assignedToId,
      ...(body.assignedTeam ? { assignedTeam: body.assignedTeam } : {}),
    });
  }

  @Post("bulk/status")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @ApiOperation({ summary: "Change status for selected leads" })
  bulkStatus(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() body: any,
  ) {
    return this.leadService.bulkUpdateLeads(customerId, user, body, {
      status: body.status,
      ...(body.stageId != null ? { stageId: Number(body.stageId) } : {}),
    });
  }

  @Post("bulk/priority")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @ApiOperation({ summary: "Change priority for selected leads" })
  bulkPriority(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() body: any,
  ) {
    return this.leadService.bulkUpdateLeads(customerId, user, body, {
      priority: body.priority,
    });
  }

  private parseBulkDeleteIds(
    dto?: BulkDeleteLeadsDto,
    queryIds?: string | string[],
    queryLeadIds?: string | string[],
  ): number[] {
    const fromDto = dto?.resolvedIds ?? dto?.ids ?? [];
    const fromQueries: number[] = [];
    for (const q of [queryIds, queryLeadIds]) {
      if (q !== undefined && q !== null) {
        const raw = Array.isArray(q) ? q.join(",") : String(q);
        raw
          .split(",")
          .map((v) => Number(v.trim()))
          .filter((n) => !isNaN(n) && n > 0)
          .forEach((n) => fromQueries.push(n));
      }
    }
    return Array.from(new Set([...fromDto, ...fromQueries]));
  }

  @Delete("bulk")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "DELETE" })
  @ApiOperation({ summary: "Bulk permanently hard-delete leads via DELETE /leads/bulk" })
  async bulkRemove(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() dto?: BulkDeleteLeadsDto,
    @Query("ids") queryIds?: string | string[],
    @Query("leadIds") queryLeadIds?: string | string[],
  ) {
    const ids = this.parseBulkDeleteIds(dto, queryIds, queryLeadIds);
    this.logger.log(
      `[BULK_LEAD_DELETE] handler=bulk method=DELETE path=/leads/bulk ids=${JSON.stringify(ids)} count=${ids.length} customerId=${customerId} userId=${user?.id}`,
    );
    return this.leadService.bulkDeleteLeads(customerId, user, ids, {
      confirm: dto?.confirm,
      confirmation: dto?.confirmation,
      reason: dto?.reason,
    });
  }

  @Post("bulk-delete")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "DELETE" })
  @ApiOperation({
    summary: "Bulk permanently hard-delete leads via POST /leads/bulk-delete",
  })
  async bulkRemovePost(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() dto?: BulkDeleteLeadsDto,
    @Query("ids") queryIds?: string | string[],
    @Query("leadIds") queryLeadIds?: string | string[],
  ) {
    const ids = this.parseBulkDeleteIds(dto, queryIds, queryLeadIds);
    this.logger.log(
      `[BULK_LEAD_DELETE] handler=bulk method=POST path=/leads/bulk-delete ids=${JSON.stringify(ids)} count=${ids.length} customerId=${customerId} userId=${user?.id}`,
    );
    return this.leadService.bulkDeleteLeads(customerId, user, ids, {
      confirm: dto?.confirm,
      confirmation: dto?.confirmation,
      reason: dto?.reason,
    });
  }

  @Post("bulk")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "DELETE" })
  @ApiOperation({ summary: "Bulk permanently hard-delete leads via POST /leads/bulk" })
  async bulkRemovePostBulk(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() dto?: BulkDeleteLeadsDto,
    @Query("ids") queryIds?: string | string[],
    @Query("leadIds") queryLeadIds?: string | string[],
  ) {
    const ids = this.parseBulkDeleteIds(dto, queryIds, queryLeadIds);
    this.logger.log(
      `[BULK_LEAD_DELETE] handler=bulk method=POST path=/leads/bulk ids=${JSON.stringify(ids)} count=${ids.length} customerId=${customerId} userId=${user?.id}`,
    );
    return this.leadService.bulkDeleteLeads(customerId, user, ids, {
      confirm: dto?.confirm,
      confirmation: dto?.confirmation,
      reason: dto?.reason,
    });
  }

  @Delete("bulk-delete")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "DELETE" })
  @ApiOperation({
    summary: "Bulk permanently hard-delete leads via DELETE /leads/bulk-delete",
  })
  async bulkRemoveDeleteBulk(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Body() dto?: BulkDeleteLeadsDto,
    @Query("ids") queryIds?: string | string[],
    @Query("leadIds") queryLeadIds?: string | string[],
  ) {
    const ids = this.parseBulkDeleteIds(dto, queryIds, queryLeadIds);
    this.logger.log(
      `[BULK_LEAD_DELETE] handler=bulk method=DELETE path=/leads/bulk-delete ids=${JSON.stringify(ids)} count=${ids.length} customerId=${customerId} userId=${user?.id}`,
    );
    return this.leadService.bulkDeleteLeads(customerId, user, ids, {
      confirm: dto?.confirm,
      confirmation: dto?.confirmation,
      reason: dto?.reason,
    });
  }

  @Post(":id/convert")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @ApiOperation({ summary: "Convert lead to customer account" })
  async convert(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @Body() dto: ConvertLeadDto,
    @CurrentUser() user: any,
  ) {
    return this.leadService.convertLead(customerId, id, userId, dto, user);
  }

  @Get(["whatsapp-templates", "whatsapp/templates"])
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({ summary: "Get all available WhatsApp templates for leads" })
  async getWhatsAppTemplates(@CurrentCustomer() customerId?: string) {
    return this.leadService.getWhatsAppTemplates(customerId);
  }

  @Get("plan-proposals/my")
  async listMyProposals(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Query() query: any,
  ) {
    return this.leadService.listMyPlanProposals(
      customerId,
      Number(user?.id),
      query,
    );
  }

  @Get("plan-proposals")
  @RequirePermissions({ module: "PROPOSALS", action: "VIEW" })
  async listTenantProposals(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Query() query: any,
  ) {
    if (!isUserAdmin(user))
      throw new ForbiddenException("Admin access required.");
    return this.leadService.listTenantPlanProposals(customerId, query);
  }

  @Get("favourites")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({ summary: "Get authenticated employee favourite leads" })
  async getFavouriteLeads(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
    @Query("search") search?: string,
    @Query("status") status?: string,
    @Query("stageId") stageId?: string,
    @Query("stageKey") stageKey?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("dateFilter") dateFilter?: string,
    @Query("includeCounts") includeCounts?: string,
  ) {
    return this.leadService.getLeads(
      customerId,
      {
        page: page ? Number(page) : 1,
        limit: limit ? Number(limit) : 50,
        search,
        status,
        stageId,
        stageKey,
        from,
        to,
        dateFilter: dateFilter || "all",
        includeCounts: includeCounts === "true",
        favouritesOnly: true,
      },
      user,
    );
  }

  @Get(":id/favourite")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({
    summary: "Check if a lead is favourited by the authenticated employee",
  })
  async getLeadFavouriteStatus(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param("id", ParseIntPipe) id: number,
  ) {
    return this.leadService.getLeadFavouriteStatus(customerId, id, user);
  }

  @Post(":id/favourite")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({ summary: "Add a lead to authenticated employee favourites" })
  async addLeadFavourite(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param("id", ParseIntPipe) id: number,
  ) {
    return this.leadService.addLeadFavourite(customerId, id, user);
  }

  @Delete(":id/favourite")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({
    summary: "Remove a lead from authenticated employee favourites",
  })
  async removeLeadFavourite(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param("id", ParseIntPipe) id: number,
  ) {
    return this.leadService.removeLeadFavourite(customerId, id, user);
  }

  @Get(":id/status")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({ summary: "Get lead status and stage details by ID" })
  async getStatus(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser() user: any,
  ) {
    return this.leadService.getLeadStatus(customerId, id, user);
  }

  @Get(":id/communications")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({
    summary:
      "Get unified Email and WhatsApp communication history and delivery tracking",
  })
  async getCommunications(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser() user: any,
  ) {
    return this.leadService.getLeadCommunications(customerId, id, user);
  }

  @Get(":id")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({
    summary:
      "Get lead details by ID with notes, timeline, status history, visits, proposals",
  })
  async findOne(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param("id", ParseIntPipe) id: number,
  ) {
    return this.leadService.getLeadById(customerId, id, user);
  }

  @Patch(":id")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @ApiOperation({ summary: "Update lead details" })
  async update(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser() user: any,
    @Body() dto: UpdateLeadDto,
  ) {
    return this.leadService.updateLead(customerId, id, dto, user?.id, user);
  }

  @Patch(":id/status")
  @RequirePermissions({ module: "LEADS", action: "CHANGE_STAGE" })
  @ApiOperation({ summary: "Update lead stage status with history audit" })
  async updateStatus(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @CurrentUser() user: any,
    @Body() dto: UpdateLeadStatusDto,
  ) {
    return this.leadService.updateStatus(customerId, id, userId, dto, user);
  }

  @Delete(":id")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "DELETE" })
  @ApiOperation({ summary: "Permanently hard-delete lead (Super Admin only)" })
  async remove(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param("id") rawId: string | number,
    @Body() dto?: BulkDeleteLeadsDto,
    @Query("ids") queryIds?: string | string[],
    @Query("leadIds") queryLeadIds?: string | string[],
    @Query("confirm") queryConfirm?: string,
    @Query("reason") queryReason?: string,
  ) {
    if (rawId === "bulk" || rawId === "bulk-delete") {
      this.logger.warn(
        `[ROUTE_SAFETY_NET] DELETE /leads/:id caught "${rawId}" — redirecting internally to bulkRemove`,
      );
      return this.bulkRemove(customerId, user, dto, queryIds, queryLeadIds);
    }
    const id = Number(rawId);
    if (isNaN(id) || id <= 0) {
      throw new BadRequestException("Lead ID must be a positive integer");
    }
    this.logger.log(
      `[SINGLE_LEAD_DELETE] handler=single method=DELETE path=/leads/:id id=${id} customerId=${customerId} userId=${user?.id}`,
    );
    return this.leadService.deleteLead(customerId, id, user, {
      confirm: dto?.confirm ?? (queryConfirm === 'true'),
      confirmation: dto?.confirmation,
      reason: dto?.reason ?? queryReason,
    });
  }

  @Get(":id/data-audit")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({ summary: "Read-only database-wide dependency audit and hard-delete preview for a lead" })
  async getDataAudit(
    @Param("id") rawId: string,
    @CurrentUser() user: any,
  ) {
    return this.dataAuditService.auditLead(rawId, user);
  }

  @Get(":id/notes")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({ summary: "Get all notes for a lead" })
  async getNotes(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser() user: any,
  ) {
    return this.leadService.getNotes(customerId, id, user);
  }

  @Post(":id/images")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @UseInterceptors(
    FileInterceptor("image", {
      storage: memoryStorage(),
      limits: { fileSize: 10 * 1024 * 1024 },
    }),
  )
  @ApiOperation({
    summary: "Upload a lead business image to storage and save its URL",
  })
  async addImage(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @UploadedFile() file?: Express.Multer.File,
    @Body("isPrimary") isPrimaryRaw?: any,
    @Body("caption") caption?: string,
    @CurrentUser() user?: any,
  ) {
    const allowed = ["image/jpeg", "image/jpg", "image/png", "image/webp"];
    if (!file)
      throw new BadRequestException("Choose a JPG, PNG, or WebP image.");
    if (!allowed.includes(String(file.mimetype || "").toLowerCase())) {
      throw new BadRequestException("Use a JPG, JPEG, PNG, or WebP image.");
    }
    const isPrimary =
      isPrimaryRaw === undefined
        ? true
        : isPrimaryRaw === true ||
          String(isPrimaryRaw).toLowerCase() === "true";
    return this.leadService.addImage(
      customerId,
      id,
      file,
      { isPrimary, caption },
      user,
    );
  }

  @Get(":id/stage-whatsapp/history")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({
    summary: "Stage automation WhatsApp message history for a lead",
  })
  getStageWhatsappHistory(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser() user: any,
  ) {
    return this.leadService.getStageWhatsappHistory(customerId, id, user);
  }

  @Post(":id/stage-whatsapp/:deliveryId/retry")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @ApiOperation({
    summary: "Retry a failed stage automation WhatsApp delivery",
  })
  retryStageWhatsapp(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @Param("deliveryId", ParseIntPipe) deliveryId: number,
    @CurrentUser("id") userId: string,
    @CurrentUser() user: any,
  ) {
    return this.leadService.retryStageWhatsappDelivery(
      customerId,
      id,
      deliveryId,
      userId,
      user,
    );
  }

  @Get(":id/stage-email/history")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({
    summary: "Stage automation email message history for a lead",
  })
  getStageEmailHistory(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser() user: any,
  ) {
    return this.leadService.getStageEmailHistory(customerId, id, user);
  }

  @Post(":id/stage-email/:deliveryId/retry")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @ApiOperation({ summary: "Retry a failed stage automation email delivery" })
  retryStageEmail(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @Param("deliveryId", ParseIntPipe) deliveryId: number,
    @CurrentUser("id") userId: string,
    @CurrentUser() user: any,
  ) {
    return this.leadService.retryStageEmailDelivery(
      customerId,
      id,
      deliveryId,
      userId,
      user,
    );
  }

  @Post(":id/notes")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @ApiOperation({ summary: "Add note to lead" })
  async addNote(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @Body() dto: CreateLeadNoteDto,
    @CurrentUser() user: any,
  ) {
    return this.leadService.addNote(customerId, id, userId, dto, user);
  }

  @Post(":id/follow-ups")
  @RequirePermissions({ module: "FOLLOW_UP", action: "CREATE" })
  @ApiOperation({
    summary:
      "Log follow-up outcome or schedule a follow-up (schedule=true keeps lead stage unchanged)",
  })
  async logFollowUp(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @Body() dto: LogFollowUpDto,
    @CurrentUser() user: any,
  ) {
    return this.leadService.logFollowUp(customerId, id, userId, dto, user);
  }

  @Patch(":id/follow-ups/reschedule")
  @RequirePermissions({ module: "FOLLOW_UP", action: "EDIT" })
  @ApiOperation({ summary: "Reschedule the existing follow-up for a lead" })
  async rescheduleFollowUp(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @Body() dto: RescheduleFollowUpDto,
    @CurrentUser() user: any,
  ) {
    return this.leadService.rescheduleFollowUp(
      customerId,
      id,
      userId,
      dto,
      user,
    );
  }

  @Post(":id/follow-ups/reschedule-notifications/:timelineId/retry")
  @RequirePermissions({ module: "FOLLOW_UP", action: "EDIT" })
  @ApiOperation({
    summary: "Retry failed or skipped follow-up reschedule notifications",
  })
  async retryFollowUpRescheduleNotification(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @Param("timelineId") timelineId: string,
    @CurrentUser("id") userId: string,
    @Body() body: { channel?: "EMAIL" | "WHATSAPP" | "BOTH" },
    @CurrentUser() user: any,
  ) {
    const channel =
      body?.channel === "EMAIL" || body?.channel === "WHATSAPP"
        ? body.channel
        : "BOTH";
    return this.leadService.retryFollowUpRescheduleNotification(
      customerId,
      id,
      timelineId,
      userId,
      channel,
      user,
    );
  }

  @Post(":id/visits")
  @RequirePermissions({ module: "VISITS", action: "CREATE" })
  @ApiOperation({
    summary: "Manage field visit: schedule, start (GPS), or complete",
  })
  async manageVisit(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @Body() dto: ManageVisitDto,
    @CurrentUser() user: any,
  ) {
    return this.leadService.manageVisit(customerId, id, userId, dto, user);
  }

  @Post(":id/proposals")
  @CrmCategory("SALES")
  @ApiOperation({
    summary:
      "Create & send commercial proposal/quotation, move status to PROPOSAL",
  })
  async createProposal(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @Body() dto: CreateProposalDto,
    @CurrentUser() user: any,
  ) {
    return this.leadService.createProposal(customerId, id, userId, dto, user);
  }

  @Post(":id/final-call")
  @CrmCategory("SALES")
  @ApiOperation({
    summary: "Log final negotiation call, move status to FINAL_CALL or PAYMENT",
  })
  async recordFinalCall(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @Body() dto: FinalCallDto,
    @CurrentUser() user: any,
  ) {
    return this.leadService.recordFinalCall(customerId, id, userId, dto, user);
  }

  @Post(":id/payments")
  @CrmCategory("SALES")
  @ApiOperation({
    summary: "Record payment verification, move status to PAYMENT",
  })
  async recordPayment(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @Body() dto: RecordPaymentDto,
    @CurrentUser() user: any,
  ) {
    return this.leadService.recordPayment(customerId, id, userId, dto, user);
  }

  @Post(":id/start-work")
  @CrmCategory("SALES")
  @ApiOperation({
    summary: "Kick off project work, move status to WORK_STARTED",
  })
  async startWork(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @Body() dto: StartWorkDto,
    @CurrentUser() user: any,
  ) {
    return this.leadService.startWork(customerId, id, userId, dto, user);
  }

  @Get(":id/plan-proposals/plans")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  async availableProposalPlans(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser() user: any,
  ) {
    await this.leadService.getLeadById(customerId, id, user);
    return this.leadService.listAvailableProposalPlans(customerId, id);
  }

  @Post(":id/plan-proposals/standard")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  async createStandardProposal(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @Body() dto: CreateStandardPlanProposalDto,
    @CurrentUser() user: any,
  ) {
    await this.leadService.getLeadById(customerId, id, user);
    return this.leadService.createStandardProposalDraft(
      customerId,
      id,
      userId,
      dto,
    );
  }

  @Get(":id/plan-proposals/:proposalId/pdf")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  async proposalPdf(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @Param("proposalId") proposalId: string,
    @CurrentUser() user: any,
    @Res() response: any,
  ) {
    await this.leadService.getLeadById(customerId, id, user);
    const pdf = await this.leadService.getProposalPdf(
      customerId,
      id,
      proposalId,
    );
    response.setHeader("Content-Type", "application/pdf");
    response.setHeader(
      "Content-Disposition",
      'inline; filename="proposal.pdf"',
    );
    response.send(pdf);
  }

  @Get(":id/plan-proposals")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({
    summary: "List plan proposal workflow state and version history for a lead",
  })
  async listPlanProposals(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser() user: any,
  ) {
    await this.leadService.getLeadById(customerId, id, user);
    return this.leadService.listPlanProposals(customerId, id);
  }

  @Post(":id/plan-proposals/preference")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @ApiOperation({
    summary:
      "Record customer plan preference and requirements before sending proposals",
  })
  async setPlanProposalPreference(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @Body() dto: SetPlanPreferenceDto,
    @CurrentUser() user: any,
  ) {
    await this.leadService.getLeadById(customerId, id, user);
    return this.leadService.setPlanProposalPreference(
      customerId,
      id,
      userId,
      dto,
    );
  }

  @Get(":id/plan-proposals/default/preview")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "VIEW" })
  @ApiOperation({
    summary: "Preview default subscription plan proposal content",
  })
  async previewDefaultPlanProposal(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser() user: any,
  ) {
    await this.leadService.getLeadById(customerId, id, user);
    return this.leadService.previewDefaultPlanProposal(customerId, id);
  }

  @Post(":id/plan-proposals/default/send")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @ApiOperation({
    summary: "Send default plan proposal via email and WhatsApp",
  })
  async sendDefaultPlanProposal(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @CurrentUser() user: any,
  ) {
    await this.leadService.getLeadById(customerId, id, user);
    return this.leadService.sendDefaultPlanProposal(customerId, id, userId);
  }

  @Post(":id/plan-proposals/custom")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @ApiOperation({
    summary: "Create and optionally send a customized plan proposal",
  })
  async createCustomPlanProposal(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @Body() dto: CreateCustomPlanProposalDto,
    @CurrentUser() user: any,
  ) {
    await this.leadService.getLeadById(customerId, id, user);
    return this.leadService.createCustomPlanProposal(
      customerId,
      id,
      userId,
      dto,
    );
  }

  @Post(":id/plan-proposals/:proposalId/send")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @ApiOperation({ summary: "Send a drafted plan proposal version" })
  async sendPlanProposalDraft(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @Param("proposalId") proposalId: string,
    @CurrentUser("id") userId: string,
    @CurrentUser() user: any,
  ) {
    await this.leadService.getLeadById(customerId, id, user);
    return this.leadService.sendPlanProposalDraft(
      customerId,
      id,
      proposalId,
      userId,
    );
  }

  @Post(":id/plan-proposals/:proposalId/resend")
  @CrmCategory("SALES")
  @RequirePermissions({ module: "LEADS", action: "EDIT" })
  @ApiOperation({
    summary: "Resend plan proposal on failed email or WhatsApp channels",
  })
  async resendPlanProposal(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @Param("proposalId") proposalId: string,
    @CurrentUser("id") userId: string,
    @Body() dto: ResendPlanProposalDto,
    @CurrentUser() user: any,
  ) {
    await this.leadService.getLeadById(customerId, id, user);
    return this.leadService.resendPlanProposal(
      customerId,
      id,
      proposalId,
      userId,
      dto,
    );
  }

  @Post(":id/send-details")
  @CrmCategory("SALES")
  @ApiOperation({
    summary:
      "Send lead profile and account details to the lead email via configured SMTP",
  })
  async sendLeadDetails(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param("id") id: string,
  ) {
    return this.leadService.sendLeadDetails(customerId, id, user);
  }

  @Post(":id/send-email")
  @CrmCategory("SALES")
  @ApiOperation({
    summary:
      "Send a custom email or details email to the lead via configured SMTP",
  })
  async sendLeadEmail(
    @CurrentCustomer() customerId: string,
    @CurrentUser() user: any,
    @Param("id") id: string,
    @Body() dto: SendLeadEmailDto,
  ) {
    return this.leadService.sendLeadEmail(customerId, id, user, dto);
  }

  @Post(":id/send-whatsapp")
  @CrmCategory("SALES")
  @ApiOperation({
    summary: "Send a WhatsApp message or template to the lead phone",
  })
  async sendLeadWhatsApp(
    @CurrentCustomer() customerId: string,
    @Param("id") id: string,
    @CurrentUser("id") userId: string,
    @Body() dto: SendLeadWhatsAppDto,
    @CurrentUser() user: any,
  ) {
    return this.leadService.sendLeadWhatsApp(
      customerId,
      id,
      userId,
      dto,
      undefined,
      user,
    );
  }
}
