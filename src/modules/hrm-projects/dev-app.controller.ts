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

@ApiTags('Development Department App')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CustomerGuard, DevelopmentDepartmentGuard)
@Controller('dev-app')
export class DevAppController {
  constructor(private readonly service: HrmProjectsService) {}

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
  getDashboard(@CurrentCustomer() tenantId: number, @CurrentUser() user: any) {
    return this.service.getDashboard(tenantId, user);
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

  @Get('projects')
  listProjects(
    @CurrentCustomer() tenantId: number,
    @Query() query: QueryProjectsDto,
    @CurrentUser() user: any,
  ) {
    return this.service.listProjects(tenantId, query, user);
  }

  @Get('projects/:id')
  getProject(
    @CurrentCustomer() tenantId: number,
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.service.getProjectById(tenantId, id, user);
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
  ) {
    return this.service.createTask(tenantId, dto, user);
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
  getSignedAttachmentUrl(@Query('key') key: string) {
    return this.service.getSignedAttachmentUrl(key);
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
  getNotifications(@CurrentCustomer() tenantId: number, @CurrentUser() user: any) {
    return this.service.getDevNotifications(tenantId, Number(user?.id));
  }

  @Patch('notifications/:id/read')
  markNotificationRead(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: any) {
    return this.service.markDevNotificationRead(id, Number(user?.id));
  }
}
