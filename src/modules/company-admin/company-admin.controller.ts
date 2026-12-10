import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import {
  CompanyAdminGuard,
  RequireWorkspacePermissions,
  WorkspaceContext,
} from './company-admin.guard';
import { CompanyAdminService } from './company-admin.service';

@ApiTags('Company Admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CustomerGuard, CompanyAdminGuard)
@Controller('company-admin')
export class CompanyAdminController {
  constructor(private readonly service: CompanyAdminService) {}

  private ctx(req: any): WorkspaceContext {
    return req.workspaceContext;
  }

  @Get('me')
  getMe(@Req() req: any) {
    return this.service.getMe(this.ctx(req));
  }

  @Get('dashboard')
  @RequireWorkspacePermissions('dashboard:view')
  getDashboard(@Req() req: any) {
    return this.service.getDashboard(this.ctx(req));
  }

  @Get('departments')
  @RequireWorkspacePermissions('employees:view')
  listDepartments(@Req() req: any) {
    return this.service.listDepartments(this.ctx(req));
  }

  @Get('employees')
  @RequireWorkspacePermissions('employees:view')
  listEmployees(@Req() req: any, @Query() query: any) {
    return this.service.listEmployees(this.ctx(req), query);
  }

  @Get('employees/:id')
  @RequireWorkspacePermissions('employees:view')
  getEmployeeDetails(
    @Req() req: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.getEmployeeDetails(this.ctx(req), id);
  }

  @Get('attendance')
  @RequireWorkspacePermissions('attendance:view')
  listAttendance(@Req() req: any, @Query() query: any) {
    return this.service.listAttendance(this.ctx(req), query);
  }

  @Get('work-sessions')
  @RequireWorkspacePermissions('work_sessions:view')
  listWorkSessions(@Req() req: any, @Query() query: any) {
    return this.service.listWorkSessions(this.ctx(req), query);
  }

  @Get('overtime')
  @RequireWorkspacePermissions('overtime:view')
  listOvertime(@Req() req: any, @Query() query: any) {
    return this.service.listOvertime(this.ctx(req), query);
  }

  @Patch('overtime/:id/approve')
  @RequireWorkspacePermissions('overtime:approve')
  approveOvertime(
    @Req() req: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.decideOvertime(this.ctx(req), id, 'APPROVED');
  }

  @Patch('overtime/:id/reject')
  @RequireWorkspacePermissions('overtime:approve')
  rejectOvertime(
    @Req() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { reason?: string },
  ) {
    return this.service.decideOvertime(this.ctx(req), id, 'REJECTED', body?.reason);
  }

  @Post('issues/:id/convert-to-task')
  @RequireWorkspacePermissions('issues:manage', 'tasks:manage')
  convertIssueToTask(
    @Req() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
  ) {
    return this.service.convertIssueToTask(this.ctx(req), id, body);
  }

  @Get('reports')
  @RequireWorkspacePermissions('reports:view')
  getReports(@Req() req: any, @Query() query: any) {
    return this.service.getReports(this.ctx(req), query);
  }
}
