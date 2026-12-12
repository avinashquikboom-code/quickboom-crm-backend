import {
  Controller,
  Get,
  Patch,
  Post,
  Param,
  Query,
  Body,
  Req,
  UseGuards,
  ParseIntPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { CompanyAdminGuard, WorkspaceContext } from './company-admin.guard';
import { CompanyAdminService } from './company-admin.service';

@ApiTags('Company Admin')
@ApiBearerAuth()
@Controller('company-admin')
@UseGuards(JwtAuthGuard, CustomerGuard, CompanyAdminGuard)
export class CompanyAdminController {
  constructor(private readonly service: CompanyAdminService) {}

  private ctx(req: any): WorkspaceContext {
    return req.workspaceContext;
  }

  @Get('me')
  @ApiOperation({ summary: 'Get current admin workspace context' })
  getMe(@Req() req: any) {
    return this.service.getMe(this.ctx(req));
  }

  @Get('dashboard')
  @ApiOperation({ summary: 'Company admin dashboard KPIs' })
  getDashboard(@Req() req: any) {
    return this.service.getDashboard(this.ctx(req));
  }

  @Get('analytics')
  @ApiOperation({ summary: 'Company admin visual analytics and KPI aggregations' })
  getAnalytics(@Req() req: any, @Query() query: any) {
    return this.service.getAnalytics(this.ctx(req), query);
  }

  @Get('departments')
  @ApiOperation({ summary: 'List departments' })
  listDepartments(@Req() req: any) {
    return this.service.listDepartments(this.ctx(req));
  }

  @Get('employees')
  @ApiOperation({ summary: 'List employees' })
  listEmployees(@Req() req: any, @Query() query: any) {
    return this.service.listEmployees(this.ctx(req), query);
  }

  @Get('employees/:id')
  @ApiOperation({ summary: 'Get employee details' })
  getEmployeeDetails(
    @Req() req: any,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.service.getEmployeeDetails(this.ctx(req), id);
  }

  @Get('attendance')
  @ApiOperation({ summary: 'List attendance records' })
  listAttendance(@Req() req: any, @Query() query: any) {
    return this.service.listAttendance(this.ctx(req), query);
  }

  @Get('work-sessions')
  @ApiOperation({ summary: 'List work sessions' })
  listWorkSessions(@Req() req: any, @Query() query: any) {
    return this.service.listWorkSessions(this.ctx(req), query);
  }

  @Get('overtime')
  @ApiOperation({ summary: 'List overtime requests' })
  listOvertime(@Req() req: any, @Query() query: any) {
    return this.service.listOvertime(this.ctx(req), query);
  }

  @Patch('overtime/:id/approve')
  @ApiOperation({ summary: 'Approve overtime request' })
  approveOvertime(
    @Req() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
  ) {
    return this.service.decideOvertime(this.ctx(req), id, 'APPROVED', body?.reason);
  }

  @Patch('overtime/:id/reject')
  @ApiOperation({ summary: 'Reject overtime request' })
  rejectOvertime(
    @Req() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
  ) {
    return this.service.decideOvertime(this.ctx(req), id, 'REJECTED', body?.reason);
  }

  @Post('issues/:id/convert-to-task')
  @ApiOperation({ summary: 'Convert issue to task' })
  convertIssueToTask(
    @Req() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
  ) {
    return this.service.convertIssueToTask(this.ctx(req), id, body);
  }

  @Get('reports')
  @ApiOperation({ summary: 'Get workspace reports' })
  getReports(@Req() req: any, @Query() query: any) {
    return this.service.getReports(this.ctx(req), query);
  }

  @Get('requests')
  @ApiOperation({ summary: 'List actionable approval requests across Leaves, Overtime, and Projects' })
  listRequests(@Req() req: any, @Query() query: any) {
    return this.service.listRequests(this.ctx(req), query);
  }

  @Post('requests/:type/:id/decision')
  @ApiOperation({ summary: 'Approve, reject, or request additional info on a company request' })
  decideRequest(
    @Req() req: any,
    @Param('type') type: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
  ) {
    return this.service.decideRequest(this.ctx(req), type, id, body);
  }
}
