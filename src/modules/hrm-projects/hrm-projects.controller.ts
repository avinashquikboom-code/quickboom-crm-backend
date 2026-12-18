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
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { HrmTechCategory } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { HrmProjectsService } from './hrm-projects.service';
import {
  AddProjectTechnologyDto,
  AddTaskCommentDto,
  AssignEmployeeDto,
  AssignTeamsDto,
  BulkAssignEmployeesDto,
  CreateMilestoneDto,
  CreateProjectDocumentDto,
  CreateProjectDto,
  CreateProjectTaskDto,
  CreateResourceRequirementDto,
  CreateTechnologyDto,
  ExtendProjectDeadlineDto,
  LogTaskHoursDto,
  QueryAvailableEmployeesDto,
  QueryAvailableTeamsDto,
  QueryProjectsDto,
  QueryProjectTasksDto,
  UpdateAssignmentDto,
  UpdateMilestoneDto,
  UpdateProjectDto,
  UpdateProjectTaskDto,
  UpsertEmployeeSkillDto,
} from './dto/hrm-project.dto';

@ApiTags('HRM Project & Resource Management')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CustomerGuard)
@Controller('hrm/projects')
export class HrmProjectsController {
  constructor(private readonly service: HrmProjectsService) {}

  @Get('dashboard')
  getDashboard(@CurrentCustomer() tenantId: number, @CurrentUser() user: any) {
    return this.service.getDashboard(tenantId, user);
  }

  @Get('reports')
  getReports(@CurrentCustomer() tenantId: number, @CurrentUser() user: any) {
    return this.service.getReports(tenantId, user);
  }

  @Get('reports/export')
  async exportReports(
    @CurrentCustomer() tenantId: number,
    @Query('format') format: 'csv' | 'xlsx' = 'csv',
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    const file = await this.service.exportProjectsReport(
      tenantId,
      format === 'xlsx' ? 'xlsx' : 'csv',
      user,
    );
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.send(file.buffer);
  }

  @Get('deadlines/summary')
  getDeadlinesSummary(@CurrentCustomer() tenantId: number, @CurrentUser() user: any) {
    return this.service.getDeadlineAlertsSummary(tenantId, user);
  }

  @Post('deadlines/run-reminders')
  runDeadlineReminders(@CurrentUser() user: any) {
    return this.service.triggerDeadlineReminders(user);
  }

  @Post('attachments')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file'))
  uploadAttachment(
    @CurrentCustomer() tenantId: number,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.service.uploadAttachment(tenantId, file);
  }

  @Get('attachments/signed-url')
  getSignedAttachmentUrl(
    @CurrentCustomer() tenantId: number,
    @Query('key') key: string,
  ) {
    return this.service.getSignedAttachmentUrl(key, tenantId);
  }

  // Technologies & Skills
  @Get('technologies')
  listTechnologies(
    @CurrentCustomer() tenantId: number,
    @Query('category') category?: HrmTechCategory,
  ) {
    return this.service.listTechnologies(tenantId, category);
  }

  @Post('technologies')
  createTechnology(
    @CurrentCustomer() tenantId: number,
    @Body() dto: CreateTechnologyDto,
    @CurrentUser() user: any,
  ) {
    return this.service.createTechnology(tenantId, dto, user);
  }

  @Get('skills')
  listEmployeeSkills(
    @CurrentCustomer() tenantId: number,
    @Query('employeeId') employeeId?: string,
  ) {
    return this.service.listEmployeeSkills(
      tenantId,
      employeeId ? Number(employeeId) : undefined,
    );
  }

  @Post('skills')
  upsertEmployeeSkill(
    @CurrentCustomer() tenantId: number,
    @Body() dto: UpsertEmployeeSkillDto,
    @CurrentUser() user: any,
  ) {
    return this.service.upsertEmployeeSkill(tenantId, dto, user);
  }

  @Delete('skills/:id')
  deleteEmployeeSkill(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.service.deleteEmployeeSkill(tenantId, id, user);
  }

  // Available Employees & Resource Allocation
  @Get('resources/available-employees')
  getAvailableEmployees(
    @CurrentCustomer() tenantId: number,
    @Query() query: QueryAvailableEmployeesDto,
    @CurrentUser() user: any,
  ) {
    return this.service.getAvailableEmployees(tenantId, query, user);
  }

  @Get('resources/available-teams')
  getAvailableTeams(
    @CurrentCustomer() tenantId: number,
    @Query() query: QueryAvailableTeamsDto,
    @CurrentUser() user: any,
  ) {
    return this.service.getAvailableTeams(tenantId, query, user);
  }

  @Get('employees/:employeeId/assignments')
  listEmployeeAssignments(
    @CurrentCustomer() tenantId: number,
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.listEmployeeAssignments(tenantId, employeeId, user);
  }

  // Tasks (global + employee self-service)
  @Get('activity')
  getDevelopmentActivity(
    @CurrentCustomer() tenantId: number,
    @Query('limit') limit: string | undefined,
    @CurrentUser() user: any,
  ) {
    return this.service.getDevelopmentActivity(tenantId, user, limit ? Number(limit) : 50);
  }

  @Get('issues')
  listIssues(
    @CurrentCustomer() tenantId: number,
    @Query() query: any,
    @CurrentUser() user: any,
  ) {
    return this.service.listIssues(tenantId, query, user);
  }

  @Get('issues/:issueId')
  getIssue(
    @CurrentCustomer() tenantId: number,
    @Param('issueId', ParseIntPipe) issueId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.getIssueById(tenantId, issueId, user);
  }

  @Post('issues')
  createIssue(
    @CurrentCustomer() tenantId: number,
    @Body() body: any,
    @CurrentUser() user: any,
  ) {
    return this.service.createIssue(tenantId, body, user);
  }

  @Patch('issues/:issueId')
  updateIssue(
    @CurrentCustomer() tenantId: number,
    @Param('issueId', ParseIntPipe) issueId: number,
    @Body() body: any,
    @CurrentUser() user: any,
  ) {
    return this.service.updateIssue(tenantId, issueId, body, user);
  }

  @Post('issues/:issueId/comments')
  addIssueComment(
    @CurrentCustomer() tenantId: number,
    @Param('issueId', ParseIntPipe) issueId: number,
    @Body() body: any,
    @CurrentUser() user: any,
  ) {
    return this.service.addIssueComment(tenantId, issueId, body, user);
  }

  @Delete('issues/:issueId')
  deleteIssue(
    @CurrentCustomer() tenantId: number,
    @Param('issueId', ParseIntPipe) issueId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.deleteIssue(tenantId, issueId, user);
  }

  @Post('issues/bulk-delete')
  bulkDeleteIssues(
    @CurrentCustomer() tenantId: number,
    @Body() body: { ids?: number[] },
    @CurrentUser() user: any,
  ) {
    return this.service.bulkDeleteIssues(tenantId, body?.ids || [], user);
  }

  @Get('tasks')
  listTasks(
    @CurrentCustomer() tenantId: number,
    @Query() query: QueryProjectTasksDto,
    @CurrentUser() user: any,
  ) {
    return this.service.listTasks(tenantId, query, user);
  }

  @Get('tasks/:taskId')
  getTask(
    @CurrentCustomer() tenantId: number,
    @Param('taskId', ParseIntPipe) taskId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.getTaskById(tenantId, taskId, user);
  }

  @Post('tasks')
  createTask(
    @CurrentCustomer() tenantId: number,
    @Body() dto: CreateProjectTaskDto,
    @CurrentUser() user: any,
  ) {
    return this.service.createTask(tenantId, dto, user);
  }

  @Patch('tasks/:taskId')
  updateTask(
    @CurrentCustomer() tenantId: number,
    @Param('taskId', ParseIntPipe) taskId: number,
    @Body() dto: UpdateProjectTaskDto,
    @CurrentUser() user: any,
  ) {
    return this.service.updateTask(tenantId, taskId, dto, user);
  }

  @Post('tasks/:taskId/comments')
  addTaskComment(
    @CurrentCustomer() tenantId: number,
    @Param('taskId', ParseIntPipe) taskId: number,
    @Body() dto: AddTaskCommentDto,
    @CurrentUser() user: any,
  ) {
    return this.service.addTaskComment(tenantId, taskId, dto, user);
  }

  @Post('tasks/:taskId/time-logs')
  logTaskHours(
    @CurrentCustomer() tenantId: number,
    @Param('taskId', ParseIntPipe) taskId: number,
    @Body() dto: LogTaskHoursDto,
    @CurrentUser() user: any,
  ) {
    return this.service.logTaskHours(tenantId, taskId, dto, user);
  }

  // Projects CRUD
  @Get()
  listProjects(
    @CurrentCustomer() tenantId: number,
    @Query() query: QueryProjectsDto,
    @CurrentUser() user: any,
  ) {
    return this.service.listProjects(tenantId, query, user);
  }

  @Post()
  createProject(
    @CurrentCustomer() tenantId: number,
    @Body() dto: CreateProjectDto,
    @CurrentUser() user: any,
  ) {
    return this.service.createProject(tenantId, dto, user);
  }

  @Get(':id/financials')
  getProjectFinancials(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Query() query: any,
    @CurrentUser() user: any,
  ) {
    return this.service.getProjectFinancialOverview(tenantId, id, query, user);
  }

  @Get(':id')
  getProject(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.service.getProjectById(tenantId, id, user);
  }

  @Patch(':id')
  updateProject(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateProjectDto,
    @CurrentUser() user: any,
  ) {
    return this.service.updateProject(tenantId, id, dto, user);
  }

  @Post(':id/approval')
  reviewProjectApproval(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { action: 'APPROVE' | 'REJECT' | 'REQUEST_CHANGES'; reason?: string },
    @CurrentUser() user: any,
  ) {
    return this.service.reviewProjectApproval(tenantId, id, body, user);
  }

  @Post(':id/extend-deadline')
  extendDeadline(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ExtendProjectDeadlineDto,
    @CurrentUser() user: any,
  ) {
    return this.service.extendProjectDeadline(tenantId, id, dto, user);
  }

  // Project Technologies
  @Post(':id/technologies')
  addProjectTechnology(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AddProjectTechnologyDto,
    @CurrentUser() user: any,
  ) {
    return this.service.addProjectTechnology(tenantId, id, dto, user);
  }

  @Delete(':id/technologies/:technologyId')
  removeProjectTechnology(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Param('technologyId', ParseIntPipe) technologyId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.removeProjectTechnology(tenantId, id, technologyId, user);
  }

  // Resource Requirements & Assignments
  @Post(':id/requirements')
  addResourceRequirement(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateResourceRequirementDto,
    @CurrentUser() user: any,
  ) {
    return this.service.addResourceRequirement(tenantId, id, dto, user);
  }

  @Delete('requirements/:requirementId')
  deleteResourceRequirement(
    @CurrentCustomer() tenantId: number,
    @Param('requirementId', ParseIntPipe) requirementId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.deleteResourceRequirement(tenantId, requirementId, user);
  }

  @Get(':id/assignments')
  listProjectAssignments(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Query('includeHistory') includeHistory: string,
    @CurrentUser() user: any,
  ) {
    return this.service.listProjectAssignments(tenantId, id, includeHistory === 'true', user);
  }

  @Post(':id/assignments')
  assignEmployee(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AssignEmployeeDto,
    @CurrentUser() user: any,
  ) {
    return this.service.assignEmployee(tenantId, id, dto, user);
  }

  @Post(':id/assignments/bulk')
  bulkAssignEmployees(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: BulkAssignEmployeesDto,
    @CurrentUser() user: any,
  ) {
    return this.service.bulkAssignEmployees(tenantId, id, dto, user);
  }

  @Get(':id/teams')
  listProjectTeams(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Query('includeHistory') includeHistory: string,
    @CurrentUser() user: any,
  ) {
    return this.service.listProjectTeams(tenantId, id, includeHistory === 'true', user);
  }

  @Post(':id/teams')
  assignTeamsToProject(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AssignTeamsDto,
    @CurrentUser() user: any,
  ) {
    return this.service.assignTeamsToProject(tenantId, id, dto, user);
  }

  @Delete(':id/teams/:teamId')
  removeTeamFromProject(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Param('teamId', ParseIntPipe) teamId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.removeTeamFromProject(tenantId, id, teamId, user);
  }

  @Patch('assignments/:assignmentId')
  updateAssignment(
    @CurrentCustomer() tenantId: number,
    @Param('assignmentId', ParseIntPipe) assignmentId: number,
    @Body() dto: UpdateAssignmentDto,
    @CurrentUser() user: any,
  ) {
    return this.service.updateAssignment(tenantId, assignmentId, dto, user);
  }

  @Delete('assignments/:assignmentId')
  removeAssignment(
    @CurrentCustomer() tenantId: number,
    @Param('assignmentId', ParseIntPipe) assignmentId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.removeAssignment(tenantId, assignmentId, user);
  }

  // Milestones
  @Post(':id/milestones')
  createMilestone(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateMilestoneDto,
    @CurrentUser() user: any,
  ) {
    return this.service.createMilestone(tenantId, id, dto, user);
  }

  @Patch('milestones/:milestoneId')
  updateMilestone(
    @CurrentCustomer() tenantId: number,
    @Param('milestoneId', ParseIntPipe) milestoneId: number,
    @Body() dto: UpdateMilestoneDto,
    @CurrentUser() user: any,
  ) {
    return this.service.updateMilestone(tenantId, milestoneId, dto, user);
  }

  @Delete('milestones/:milestoneId')
  deleteMilestone(
    @CurrentCustomer() tenantId: number,
    @Param('milestoneId', ParseIntPipe) milestoneId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.deleteMilestone(tenantId, milestoneId, user);
  }

  // Documents
  @Post(':id/documents')
  createDocument(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateProjectDocumentDto,
    @CurrentUser() user: any,
  ) {
    return this.service.createDocument(tenantId, id, dto, user);
  }

  @Delete('documents/:docId')
  deleteDocument(
    @CurrentCustomer() tenantId: number,
    @Param('docId', ParseIntPipe) docId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.deleteDocument(tenantId, docId, user);
  }
}
