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
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { OfficeExpenseType } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CustomerGuard } from '../../common/guards/customer.guard';
import { CurrentCustomer } from '../../common/decorators/current-customer.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OfficeExpensesService } from './office-expenses.service';
import {
  ApproveOfficeExpenseDto,
  CancelOfficeExpenseDto,
  CreateOfficeExpenseCategoryDto,
  CreateOfficeExpenseDto,
  CreateRecurringOfficeExpenseDto,
  PayOfficeExpenseDto,
  QueryOfficeExpensesDto,
  RejectOfficeExpenseDto,
  UpdateExpenseAllocationsDto,
  UpdateOfficeExpenseDto,
  UpdateRecurringOfficeExpenseDto,
} from './dto/office-expense.dto';

@ApiTags('HRM Office Expenses')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, CustomerGuard)
@Controller('hrm/office-expenses')
export class OfficeExpensesController {
  constructor(private readonly service: OfficeExpensesService) {}

  @Get('dashboard')
  @ApiOperation({ summary: 'Get HRM Office Expenses KPI summary, monthly trend, and category breakdown' })
  getDashboard(
    @CurrentCustomer() tenantId: string,
    @Query() query: QueryOfficeExpensesDto,
    @CurrentUser() user: any,
  ) {
    return this.service.getDashboard(Number(tenantId), query, user);
  }

  @Get('categories')
  @ApiOperation({ summary: 'List Fixed and Regular office expense categories' })
  listCategories(
    @CurrentCustomer() tenantId: string,
    @Query('expenseType') expenseType?: OfficeExpenseType,
  ) {
    return this.service.listCategories(Number(tenantId), expenseType);
  }

  @Post('categories')
  @ApiOperation({ summary: 'Create a custom office expense category' })
  createCategory(
    @CurrentCustomer() tenantId: string,
    @Body() dto: CreateOfficeExpenseCategoryDto,
    @CurrentUser() user: any,
  ) {
    return this.service.createCategory(Number(tenantId), dto, user);
  }

  @Post('attachments')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }))
  @ApiOperation({ summary: 'Upload receipt or invoice attachment to S3' })
  uploadAttachment(
    @CurrentCustomer() tenantId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.service.uploadAttachment(Number(tenantId), file);
  }

  @Get('recurring')
  @ApiOperation({ summary: 'List recurring fixed expense configurations' })
  listRecurring(@CurrentCustomer() tenantId: string, @CurrentUser() user: any) {
    return this.service.listRecurringConfigs(Number(tenantId), user);
  }

  @Post('recurring')
  @ApiOperation({ summary: 'Create a recurring fixed office expense configuration' })
  createRecurring(
    @CurrentCustomer() tenantId: string,
    @Body() dto: CreateRecurringOfficeExpenseDto,
    @CurrentUser() user: any,
  ) {
    return this.service.createRecurringConfig(Number(tenantId), dto, user);
  }

  @Patch('recurring/:id')
  @ApiOperation({ summary: 'Update, pause, or discontinue a recurring fixed expense configuration' })
  updateRecurring(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateRecurringOfficeExpenseDto,
    @CurrentUser() user: any,
  ) {
    return this.service.updateRecurringConfig(Number(tenantId), id, dto, user);
  }

  @Post('recurring/:id/generate')
  @ApiOperation({ summary: 'Generate next due occurrence for a recurring fixed expense' })
  generateOccurrence(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.service.generateOccurrenceForConfig(id, user);
  }

  @Post('recurring/run-scheduler')
  @ApiOperation({ summary: 'Run recurring expense scheduler for the tenant' })
  runScheduler(@CurrentCustomer() tenantId: string) {
    return this.service.runRecurringScheduler(Number(tenantId));
  }

  @Get('export')
  @ApiOperation({ summary: 'Export office expenses as CSV or Excel' })
  async exportExpenses(
    @CurrentCustomer() tenantId: string,
    @Query() query: QueryOfficeExpensesDto,
    @Query('format') format: 'csv' | 'xlsx' = 'csv',
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    const fmt = format === 'xlsx' ? 'xlsx' : 'csv';
    const file = await this.service.exportExpenses(Number(tenantId), query, fmt, user);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.send(file.buffer);
  }

  @Get()
  @ApiOperation({ summary: 'List fixed and regular office expenses with filters and pagination' })
  listExpenses(
    @CurrentCustomer() tenantId: string,
    @Query() query: QueryOfficeExpensesDto,
    @CurrentUser() user: any,
  ) {
    return this.service.listExpenses(Number(tenantId), query, user);
  }

  @Get('reconciliation')
  @ApiOperation({ summary: 'Company-wide project vs common vs unallocated expense reconciliation' })
  getReconciliation(
    @CurrentCustomer() tenantId: string,
    @CurrentUser() user: any,
  ) {
    return this.service.getCompanyReconciliationSummary(Number(tenantId), user);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get office expense details and audit history' })
  getOne(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.service.getExpenseById(Number(tenantId), id, user);
  }

  @Post()
  @ApiOperation({ summary: 'Create a fixed or regular office expense' })
  createExpense(
    @CurrentCustomer() tenantId: string,
    @Body() dto: CreateOfficeExpenseDto,
    @CurrentUser() user: any,
  ) {
    return this.service.createExpense(Number(tenantId), dto, user);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update an unpaid office expense' })
  updateExpense(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateOfficeExpenseDto,
    @CurrentUser() user: any,
  ) {
    return this.service.updateExpense(Number(tenantId), id, dto, user);
  }

  @Patch(':id/allocations')
  @ApiOperation({ summary: 'Update project or common expense allocation (Admin only)' })
  updateAllocations(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateExpenseAllocationsDto,
    @CurrentUser() user: any,
  ) {
    return this.service.updateExpenseAllocations(Number(tenantId), id, dto, user);
  }

  @Post(':id/submit')
  @ApiOperation({ summary: 'Submit a draft or rejected expense for admin approval' })
  submitExpense(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: any,
  ) {
    return this.service.submitExpense(Number(tenantId), id, user);
  }

  @Post(':id/approve')
  @ApiOperation({ summary: 'Approve a pending office expense (Admin only)' })
  approveExpense(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ApproveOfficeExpenseDto,
    @CurrentUser() user: any,
  ) {
    return this.service.approveExpense(Number(tenantId), id, dto, user);
  }

  @Post(':id/reject')
  @ApiOperation({ summary: 'Reject a pending office expense with reason (Admin only)' })
  rejectExpense(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RejectOfficeExpenseDto,
    @CurrentUser() user: any,
  ) {
    return this.service.rejectExpense(Number(tenantId), id, dto, user);
  }

  @Post(':id/pay')
  @ApiOperation({ summary: 'Record payment for an approved office expense (Admin only)' })
  payExpense(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: PayOfficeExpenseDto,
    @CurrentUser() user: any,
  ) {
    return this.service.payExpense(Number(tenantId), id, dto, user);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Cancel an unpaid office expense' })
  cancelExpense(
    @CurrentCustomer() tenantId: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CancelOfficeExpenseDto,
    @CurrentUser() user: any,
  ) {
    return this.service.cancelExpense(Number(tenantId), id, dto, user);
  }
}
