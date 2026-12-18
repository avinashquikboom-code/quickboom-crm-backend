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
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { DevelopmentDepartmentGuard } from '../../common/guards/development-department.guard';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import {
  AddTaskCommentDto,
  CreateProjectTaskDto,
  LogTaskHoursDto,
  QueryProjectsDto,
  QueryProjectTasksDto,
  UpdateProjectTaskDto,
  UpsertEmployeeSkillDto,
} from './dto/hrm-project.dto';
import { HrmProjectsService } from './hrm-projects.service';
import { WorkSessionService } from './work-session.service';
import {
  CompleteWorkSessionDto,
  PauseWorkSessionDto,
  QueryWorkSessionHistoryDto,
  ResumeWorkSessionDto,
  StartWorkSessionDto,
} from './dto/work-session.dto';
import { OvertimeService } from '../overtime/overtime.service';
import {
  CancelOvertimeDto,
  CreateOvertimeDto,
  OvertimeQueryDto,
} from '../overtime/dto/overtime.dto';

@ApiTags('Development Department App')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CustomerGuard, DevelopmentDepartmentGuard)
@Controller(['dev-app', 'development'])
export class DevAppController {
  constructor(
    private readonly service: HrmProjectsService,
    private readonly workSessionService: WorkSessionService,
    private readonly overtimeService: OvertimeService,
  ) {}

  @Get('me')
  getMyDevProfile(@Req() req: any) {
    const emp = req.developmentEmployee;
    return {
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      firstName: emp.firstName,
      lastName: emp.lastName,
      email: emp.email,
      department: emp.department,
      designation: emp.designation,
      status: emp.status,
    };
  }

  @Get('dashboard')
  getDashboard(@CurrentCustomer() tenantId: number, @Req() req: any) {
    return this.service.getDevDashboard(
      tenantId,
      Number(req.developmentEmployee?.id),
    );
  }

  @Get('tasks')
  listTasks(
    @CurrentCustomer() tenantId: number,
    @Query() query: QueryProjectTasksDto,
    @CurrentUser() user: any,
  ) {
    return this.service.listTasks(tenantId, query, user);
  }

  @Get('tasks/assigned-to-me')
  listAssignedToMe(
    @CurrentCustomer() tenantId: number,
    @Query() query: QueryProjectTasksDto,
    @CurrentUser() user: any,
  ) {
    return this.service.listTasks(tenantId, { ...query, scope: 'ASSIGNED_TO_ME' }, user);
  }

  @Get('tasks/created-by-me')
  listCreatedByMe(
    @CurrentCustomer() tenantId: number,
    @Query() query: QueryProjectTasksDto,
    @CurrentUser() user: any,
  ) {
    return this.service.listTasks(tenantId, { ...query, scope: 'CREATED_BY_ME' }, user);
  }

  @Get('tasks/assigned-by-me')
  listAssignedByMe(
    @CurrentCustomer() tenantId: number,
    @Query() query: QueryProjectTasksDto,
    @CurrentUser() user: any,
  ) {
    return this.service.listTasks(tenantId, { ...query, scope: 'ASSIGNED_BY_ME' }, user);
  }

  @Get('tasks/transferred-by-me')
  listTransferredByMe(
    @CurrentCustomer() tenantId: number,
    @Query() query: QueryProjectTasksDto,
    @CurrentUser() user: any,
  ) {
    return this.service.listTasks(tenantId, { ...query, scope: 'TRANSFERRED_BY_ME' }, user);
  }

  @Get('tasks/transferred-to-me')
  listTransferredToMe(
    @CurrentCustomer() tenantId: number,
    @Query() query: QueryProjectTasksDto,
    @CurrentUser() user: any,
  ) {
    return this.service.listTasks(tenantId, { ...query, scope: 'TRANSFERRED_TO_ME' }, user);
  }

  @Get('tasks/:taskId')
  getTask(
    @CurrentCustomer() tenantId: number,
    @Param('taskId', ParseIntPipe) taskId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.getTaskById(tenantId, taskId, user);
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

  @Post('tasks/:taskId/assign')
  assignTask(
    @CurrentCustomer() tenantId: number,
    @Param('taskId', ParseIntPipe) taskId: number,
    @Body() body: any,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    return this.service.assignDevTask(
      tenantId,
      taskId,
      body,
      user,
      req.developmentEmployee,
    );
  }

  @Post('tasks/:taskId/transfer')
  transferTask(
    @CurrentCustomer() tenantId: number,
    @Param('taskId', ParseIntPipe) taskId: number,
    @Body() body: any,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    return this.service.transferDevTask(
      tenantId,
      taskId,
      body,
      user,
      req.developmentEmployee,
    );
  }

  @Get('tasks/:taskId/assignment-history')
  getTaskAssignmentHistory(
    @CurrentCustomer() tenantId: number,
    @Param('taskId', ParseIntPipe) taskId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.getTaskAssignmentHistory(tenantId, taskId, user);
  }

  @Get('projects')
  listProjects(
    @CurrentCustomer() tenantId: number,
    @Query() query: QueryProjectsDto,
    @CurrentUser() user: any,
  ) {
    return this.service.listProjects(tenantId, query, user);
  }

  @Post('projects')
  createDevProject(
    @CurrentCustomer() tenantId: number,
    @Body() body: any,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    return this.service.createDevProject(tenantId, body, user, req.developmentEmployee);
  }

  @Post('projects/:id/submit')
  resubmitDevProject(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    return this.service.resubmitDevProject(tenantId, id, body, user, req.developmentEmployee);
  }

  @Get('projects/:id')
  getProject(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.service.getProjectById(tenantId, id, user);
  }

  @Get('projects/:id/team')
  getProjectTeam(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.service.listProjectAssignmentsForEmployee(tenantId, id, user);
  }

  @Post('projects/:id/team')
  addProjectTeamMember(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    return this.service.devAddProjectMember(tenantId, id, body, user, req.developmentEmployee);
  }

  @Patch('projects/:id/team/:assignmentId')
  updateProjectTeamMember(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Param('assignmentId', ParseIntPipe) assignmentId: number,
    @Body() body: any,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    return this.service.devUpdateProjectMember(
      tenantId,
      id,
      assignmentId,
      body,
      user,
      req.developmentEmployee,
    );
  }

  @Delete('projects/:id/team/:assignmentId')
  removeProjectTeamMember(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Param('assignmentId', ParseIntPipe) assignmentId: number,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    return this.service.devRemoveProjectMember(
      tenantId,
      id,
      assignmentId,
      user,
      req.developmentEmployee,
    );
  }

  @Get('projects/:id/tasks')
  listProjectTasks(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Query() query: QueryProjectTasksDto,
    @CurrentUser() user: any,
  ) {
    return this.service.listTasks(tenantId, { ...query, projectId: id }, user);
  }

  @Get('projects/:id/issues')
  listProjectIssues(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Query() query: any,
    @CurrentUser() user: any,
  ) {
    return this.service.listIssues(tenantId, { ...query, projectId: id }, user);
  }

  @Get('issues/stats')
  getIssueStats(@CurrentCustomer() tenantId: number) {
    return this.service.getDevIssueStats(tenantId);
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

  @Post('issues/:issueId/assign')
  assignIssue(
    @CurrentCustomer() tenantId: number,
    @Param('issueId', ParseIntPipe) issueId: number,
    @Body() body: any,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    return this.service.assignDevIssue(
      tenantId,
      issueId,
      body,
      user,
      req.developmentEmployee,
    );
  }

  @Patch('issues/:issueId/status')
  updateIssueStatus(
    @CurrentCustomer() tenantId: number,
    @Param('issueId', ParseIntPipe) issueId: number,
    @Body() body: any,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    return this.service.updateDevIssueStatus(
      tenantId,
      issueId,
      body,
      user,
      req.developmentEmployee,
    );
  }

  @Post('issues/:issueId/feature-review')
  reviewFeatureRequest(
    @CurrentCustomer() tenantId: number,
    @Param('issueId', ParseIntPipe) issueId: number,
    @Body() body: any,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    return this.service.reviewFeatureRequest(
      tenantId,
      issueId,
      body,
      user,
      req.developmentEmployee,
    );
  }

  @Post('tasks/:taskId/attachments')
  addTaskAttachments(
    @CurrentCustomer() tenantId: number,
    @Param('taskId', ParseIntPipe) taskId: number,
    @Body() body: any,
    @CurrentUser() user: any,
  ) {
    return this.service.addTaskAttachments(tenantId, taskId, body, user);
  }

  @Post('issues/:issueId/attachments')
  addIssueAttachments(
    @CurrentCustomer() tenantId: number,
    @Param('issueId', ParseIntPipe) issueId: number,
    @Body() body: any,
    @CurrentUser() user: any,
  ) {
    return this.service.addIssueAttachments(tenantId, issueId, body, user);
  }

  @Get('issues/:issueId/history')
  getIssueHistory(
    @CurrentCustomer() tenantId: number,
    @Param('issueId', ParseIntPipe) issueId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.getIssueHistory(tenantId, issueId, user);
  }

  @Get('issues/:issueId/related-tasks')
  getIssueRelatedTasks(
    @CurrentCustomer() tenantId: number,
    @Param('issueId', ParseIntPipe) issueId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.getIssueRelatedTasks(tenantId, issueId, user);
  }

  @Get('activity')
  getActivity(
    @CurrentCustomer() tenantId: number,
    @Query('limit') limit: string | undefined,
    @CurrentUser() user: any,
  ) {
    return this.service.getDevelopmentActivity(tenantId, user, limit ? Number(limit) : 50);
  }

  @Post('tasks')
  createTask(
    @CurrentCustomer() tenantId: number,
    @Body() dto: CreateProjectTaskDto,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    return this.service.createDevTask(tenantId, dto, user, req.developmentEmployee);
  }

  @Get('team-members')
  listTeamMembers(@CurrentCustomer() tenantId: number) {
    return this.service.listDevTeamMembers(tenantId);
  }

  @Post('issues/:issueId/convert-to-task')
  convertIssueToTask(
    @CurrentCustomer() tenantId: number,
    @Param('issueId', ParseIntPipe) issueId: number,
    @Body() body: any,
    @CurrentUser() user: any,
    @Req() req: any,
  ) {
    return this.service.convertIssueToTask(
      tenantId,
      issueId,
      body,
      user,
      req.developmentEmployee,
    );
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

  @Delete('issues/:issueId')
  deleteIssue(
    @CurrentCustomer() tenantId: number,
    @Param('issueId', ParseIntPipe) issueId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.deleteIssue(tenantId, issueId, user);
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

  @Get('skills')
  listSkills(@CurrentCustomer() tenantId: number, @Query('employeeId') employeeId?: string) {
    return this.service.listEmployeeSkills(tenantId, employeeId ? Number(employeeId) : undefined);
  }

  @Post('skills')
  upsertSkill(
    @CurrentCustomer() tenantId: number,
    @Body() dto: UpsertEmployeeSkillDto,
    @CurrentUser() user: any,
  ) {
    return this.service.upsertEmployeeSkill(tenantId, dto, user);
  }

  @Get('roles')
  listRolesAndMembers(@CurrentCustomer() tenantId: number) {
    return this.service.listDevDepartmentMembers(tenantId);
  }

  @Get('reports')
  getReports(@CurrentCustomer() tenantId: number, @CurrentUser() user: any) {
    return this.service.getReports(tenantId, user);
  }

  @Get('notifications')
  getNotifications(
    @CurrentCustomer() tenantId: number,
    @CurrentUser() user: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.getDevNotifications(
      tenantId,
      Number(user?.id),
      page ? Number(page) : 1,
      limit ? Number(limit) : 30,
    );
  }

  @Patch('notifications/read-all')
  markAllNotificationsRead(
    @CurrentCustomer() tenantId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.markAllDevNotificationsRead(tenantId, Number(user?.id));
  }

  @Patch('notifications/:id/read')
  markNotificationRead(
    @Param('id', ParseIntPipe) id: number,
    @CurrentCustomer() tenantId: number,
    @CurrentUser() user: any,
  ) {
    return this.service.markDevNotificationRead(id, tenantId, Number(user?.id));
  }

  // ─── Work Sessions (Start / Pause / Resume / Complete / History) ───

  @Post('work-sessions/start')
  startWorkSession(
    @CurrentCustomer() tenantId: number,
    @Req() req: any,
    @Body() dto: StartWorkSessionDto,
  ) {
    return this.workSessionService.start(
      tenantId,
      Number(req.developmentEmployee?.id),
      dto,
    );
  }

  @Get('work-sessions/current')
  currentWorkSession(@CurrentCustomer() tenantId: number, @Req() req: any) {
    return this.workSessionService.current(
      tenantId,
      Number(req.developmentEmployee?.id),
    );
  }

  @Post('work-sessions/pause')
  pauseWorkSession(
    @CurrentCustomer() tenantId: number,
    @Req() req: any,
    @Body() dto: PauseWorkSessionDto,
  ) {
    return this.workSessionService.pause(
      tenantId,
      Number(req.developmentEmployee?.id),
      dto,
    );
  }

  @Post('work-sessions/resume')
  resumeWorkSession(
    @CurrentCustomer() tenantId: number,
    @Req() req: any,
    @Body() dto: ResumeWorkSessionDto,
  ) {
    return this.workSessionService.resume(
      tenantId,
      Number(req.developmentEmployee?.id),
      dto,
    );
  }

  @Post('work-sessions/complete')
  completeWorkSession(
    @CurrentCustomer() tenantId: number,
    @Req() req: any,
    @Body() dto: CompleteWorkSessionDto,
  ) {
    return this.workSessionService.complete(
      tenantId,
      Number(req.developmentEmployee?.id),
      dto,
    );
  }

  @Get('work-sessions/history')
  workSessionHistory(
    @CurrentCustomer() tenantId: number,
    @Req() req: any,
    @Query() query: QueryWorkSessionHistoryDto,
  ) {
    return this.workSessionService.history(
      tenantId,
      Number(req.developmentEmployee?.id),
      query,
    );
  }

  // ─── Development Overtime (Apply / List / Detail / Cancel) ───

  @Post('overtime')
  applyOvertime(
    @CurrentUser() user: any,
    @CurrentCustomer() tenantId: number,
    @Body() dto: CreateOvertimeDto,
  ) {
    return this.overtimeService.create(user, tenantId, dto, true);
  }

  @Get('overtime')
  listOvertime(
    @CurrentUser() user: any,
    @CurrentCustomer() tenantId: number,
    @Query() query: OvertimeQueryDto,
  ) {
    return this.overtimeService.findAll(user, tenantId, query);
  }

  @Get('overtime/:id')
  getOvertime(
    @CurrentUser() user: any,
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.overtimeService.findOne(user, tenantId, id);
  }

  @Post('overtime/:id/cancel')
  cancelOvertime(
    @CurrentUser() user: any,
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CancelOvertimeDto,
  ) {
    return this.overtimeService.cancel(user, tenantId, id, dto);
  }
}
