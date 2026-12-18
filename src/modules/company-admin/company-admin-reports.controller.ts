import { Controller, Get, Logger, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { CompanyAdminGuard, WorkspaceContext } from './company-admin.guard';
import { CompanyAdminReportsService, ReportQueryParams } from './company-admin-reports.service';

@ApiTags('Company Admin Reports')
@ApiBearerAuth()
@Controller('company-admin/reports')
@UseGuards(JwtAuthGuard, CustomerGuard, CompanyAdminGuard)
export class CompanyAdminReportsController {
  private readonly logger = new Logger(CompanyAdminReportsController.name);
  constructor(private readonly reports: CompanyAdminReportsService) {}

  private ctx(req: any): WorkspaceContext {
    return req.workspaceContext;
  }

  @Get('dashboard')
  @ApiOperation({ summary: 'Company Admin reports overview dashboard' })
  getDashboard(@Req() req: any, @Query() query: ReportQueryParams) {
    return this.reports.getDashboard(this.ctx(req), query);
  }

  @Get('employees')
  @ApiOperation({ summary: 'Employee performance and directory reports' })
  getEmployees(@Req() req: any, @Query() query: ReportQueryParams) {
    return this.reports.getEmployeesReport(this.ctx(req), query);
  }

  @Get('tasks')
  @ApiOperation({ summary: 'Task completion and assignment reports' })
  getTasks(@Req() req: any, @Query() query: ReportQueryParams) {
    return this.reports.getTasksReport(this.ctx(req), query);
  }

  @Get('issues')
  @ApiOperation({ summary: 'Issues & Bugs tracking reports' })
  getIssues(@Req() req: any, @Query() query: ReportQueryParams) {
    return this.reports.getIssuesReport(this.ctx(req), query);
  }

  @Get('projects')
  @ApiOperation({ summary: 'Project progress and deadline reports' })
  getProjects(@Req() req: any, @Query() query: ReportQueryParams) {
    return this.reports.getProjectsReport(this.ctx(req), query);
  }

  @Get('attendance')
  @ApiOperation({ summary: 'Attendance reports' })
  getAttendance(@Req() req: any, @Query() query: ReportQueryParams) {
    return this.reports.getAttendanceReport(this.ctx(req), query);
  }

  @Get('work-sessions')
  @ApiOperation({ summary: 'Work session active/paused duration reports' })
  getWorkSessions(@Req() req: any, @Query() query: ReportQueryParams) {
    return this.reports.getWorkSessionsReport(this.ctx(req), query);
  }

  @Get('teams')
  @ApiOperation({ summary: 'Team performance reports' })
  getTeams(@Req() req: any, @Query() query: ReportQueryParams) {
    return this.reports.getTeamsReport(this.ctx(req), query);
  }

  @Get('departments')
  @ApiOperation({ summary: 'Department performance reports' })
  getDepartments(@Req() req: any, @Query() query: ReportQueryParams) {
    return this.reports.getDepartmentsReport(this.ctx(req), query);
  }

  @Get('export')
  @ApiOperation({ summary: 'Export filtered Company Admin report as PDF or Excel' })
  async exportReport(
    @Req() req: any,
    @Query('type') type: string,
    @Query('format') format: string,
    @Query() query: ReportQueryParams,
    @Res() res: Response,
  ) {
    const fmt = format === 'pdf' ? 'pdf' : 'xlsx';
    try {
      const file = await this.reports.exportReport(this.ctx(req), type || 'employees', fmt, query);
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
      res.setHeader('Content-Length', String(file.buffer.length));
      res.send(file.buffer);
    } catch (err: any) {
      const reqId = req?.headers?.['x-request-id'] || 'unknown';
      this.logger.error(
        `[EXPORT_FAIL] reqId=${reqId} type=${type} fmt=${fmt} msg=${err?.message || err}`,
        err?.stack,
      );
      throw err;
    }
  }
}
