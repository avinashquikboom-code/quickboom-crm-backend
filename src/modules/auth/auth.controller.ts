import { BadRequestException, Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger';
import { AuthService } from './auth.service';
import {
  LoginDto,
  RegisterCustomerDto,
  RegisterEmployeeDto,
  RefreshTokenDto,
  ForgotPasswordDto,
  ResetPasswordDto,
  CustomerPasswordResetRequestDto,
  CustomerPasswordResetVerifyDto,
  CustomerPasswordResetCompleteDto,
  SendOtpDto,
  VerifyMobileOtpDto,
  SendEmailOtpDto,
  VerifyOtpDto,
} from './dto/auth.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { SetMetadata } from '@nestjs/common';

export const Public = () => SetMetadata('isPublic', true);

@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @Post('send-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send 6-digit OTP code to mobile number or email address' })
  @ApiResponse({ status: 200, description: 'OTP sent successfully' })
  async sendOtp(@Body() dto: SendOtpDto) {
    return this.authService.sendOtp(dto);
  }

  @Public()
  @Post('send-email-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send 6-digit verification OTP code via configured SMTP email' })
  @ApiResponse({ status: 200, description: 'Email OTP sent successfully' })
  async sendEmailOtp(@Body() dto: SendEmailOtpDto) {
    return this.authService.sendEmailOtp(dto);
  }

  @Public()
  @Post('email/send-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Alias for sending email verification OTP' })
  async emailSendOtpAlias(@Body() dto: SendEmailOtpDto) {
    return this.authService.sendEmailOtp(dto);
  }

  @Public()
  @Post('resend-email-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resend 6-digit email OTP (enforces 60-second cooldown)' })
  async resendEmailOtp(@Body() dto: SendEmailOtpDto) {
    return this.authService.sendEmailOtp(dto);
  }

  @Public()
  @Post('email/resend-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Alias for resending email OTP' })
  async emailResendOtpAlias(@Body() dto: SendEmailOtpDto) {
    return this.authService.sendEmailOtp(dto);
  }

  @Public()
  @Post('verify-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify OTP code and authenticate user' })
  @ApiResponse({ status: 200, description: 'User authenticated successfully' })
  async verifyOtp(@Body() dto: VerifyOtpDto | VerifyMobileOtpDto, @Headers('x-app') app?: string) {
    const appName = String(app || '').toLowerCase();
    return this.authService.verifyOtp(dto as any, appName === 'crm', false, appName === 'company_admin');
  }

  @Public()
  @Post('verify-email-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify 6-digit Email OTP and authenticate user' })
  @ApiResponse({ status: 200, description: 'User authenticated successfully via email OTP' })
  async verifyEmailOtp(@Body() dto: VerifyOtpDto, @Headers('x-app') app?: string) {
    const appName = String(app || '').toLowerCase();
    return this.authService.verifyEmailOtp(dto, appName === 'crm', appName === 'company_admin');
  }

  @Public()
  @Post('email/verify-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Alias for verifying email OTP' })
  async emailVerifyOtpAlias(@Body() dto: VerifyOtpDto, @Headers('x-app') app?: string) {
    const appName = String(app || '').toLowerCase();
    return this.authService.verifyEmailOtp(dto, appName === 'crm', appName === 'company_admin');
  }

  @Public()
  @Post('register')
  @ApiOperation({ summary: 'Register a new Customer and Customer Admin' })
  @ApiResponse({ status: 210, description: 'Customer created successfully' })
  async register(@Body() dto: RegisterCustomerDto) {
    return this.authService.registerCustomer(dto);
  }

  @Public()
  @Post('register/employee')
  @ApiOperation({ summary: 'Register a new Employee (Company or Freelancer)' })
  @ApiResponse({ status: 201, description: 'Employee created successfully' })
  async registerEmployee(@Body() dto: RegisterEmployeeDto) {
    return this.authService.registerEmployee(dto);
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'User login with email and password' })
  @ApiResponse({ status: 200, description: 'Logged in successfully' })
  async login(@Body() dto: LoginDto, @Headers('x-client-type') clientType?: string, @Headers('x-app') app?: string) {
    const appName = String(app || '').toLowerCase();
    return this.authService.login(dto, clientType, undefined, appName === 'crm', appName === 'customer', appName === 'company_admin');
  }

  @Public()
  @Post('admin/login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Super Admin login for Admin Panel' })
  async adminLogin(@Body() dto: LoginDto) {
    return this.authService.login(dto, 'ADMIN');
  }

  @Public()
  @Post('employee/login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Employee mobile application login' })
  async employeeLogin(@Body() dto: LoginDto, @Headers('x-app') app?: string) {
    const appName = String(app || '').toLowerCase();
    return this.authService.login(dto, 'EMPLOYEE_MOBILE', undefined, appName === 'crm', false, appName === 'company_admin');
  }

  @Public()
  @Post('login/employee')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Employee mobile application login alias' })
  async loginEmployee(@Body() dto: LoginDto, @Headers('x-app') app?: string) {
    const appName = String(app || '').toLowerCase();
    return this.authService.login(dto, 'EMPLOYEE', undefined, appName === 'crm', false, appName === 'company_admin');
  }

  @Public()
  @Post('mobile/login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mobile application login alias' })
  async mobileLogin(@Body() dto: LoginDto, @Headers('x-app') app?: string) {
    const appName = String(app || '').toLowerCase();
    return this.authService.login(dto, 'EMPLOYEE_MOBILE', undefined, appName === 'crm', false, appName === 'company_admin');
  }

  @Public()
  @Post(['customer/login', 'customer/auth/login', 'login/customer'])
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Customer mobile/web portal login with email and password' })
  @ApiResponse({ status: 200, description: 'Customer logged in successfully' })
  async customerLogin(@Body() dto: LoginDto, @Headers('x-app') app?: string) {
    const appName = String(app || '').toLowerCase();
    return this.authService.login(dto, 'CUSTOMER_MOBILE', undefined, appName === 'crm', false, appName === 'company_admin');
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refresh JWT Access Token using Refresh Token' })
  async refresh(@Body() dto: RefreshTokenDto, @Headers('x-app') app?: string) {
    const appName = String(app || '').toLowerCase();
    return this.authService.refreshToken(dto, appName === 'crm', appName === 'company_admin');
  }

  @Public()
  @Post('refresh-tokens')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Alias for refresh token' })
  async refreshTokensAlias(@Body() dto: RefreshTokenDto, @Headers('x-app') app?: string) {
    const appName = String(app || '').toLowerCase();
    return this.authService.refreshToken(dto, appName === 'crm', appName === 'company_admin');
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Logout and terminate session' })
  async logout(
    @Body() body: { refreshToken?: string; accessToken?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const accessToken = body?.accessToken || authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    return this.authService.logout(body?.refreshToken, accessToken);
  }

  @Public()
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request password reset OTP via email' })
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto);
  }

  @Public()
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset password using OTP token' })
  async resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }

  @Public()
  @Post('customer/password-reset/request')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send one customer password-reset OTP to email and WhatsApp' })
  async requestCustomerPasswordReset(@Body() dto: CustomerPasswordResetRequestDto) {
    return this.authService.requestCustomerPasswordReset(dto);
  }

  @Public()
  @Post('customer/password-reset/verify-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify customer password-reset OTP and issue one-time reset authorization' })
  async verifyCustomerPasswordResetOtp(@Body() dto: CustomerPasswordResetVerifyDto) {
    return this.authService.verifyCustomerPasswordResetOtp(dto);
  }

  @Public()
  @Post('customer/password-reset/complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Set a new password using one-time customer reset authorization' })
  async completeCustomerPasswordReset(@Body() dto: CustomerPasswordResetCompleteDto) {
    return this.authService.completeCustomerPasswordReset(dto);
  }

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Get('profile')
  @ApiOperation({ summary: 'Get current logged-in user profile' })
  async getProfile(@CurrentUser() user: any) {
    return this.authService.getProfile(user.id || user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Get('me')
  @ApiOperation({ summary: 'Get current user identity' })
  async getMe(@CurrentUser() user: any) {
    return this.authService.getProfile(user.id || user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Get('roles')
  @ApiOperation({ summary: 'Get all database roles' })
  async getRoles(@CurrentUser() user: any) {
    return this.authService.getRoles(user.customerId);
  }

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Post('roles')
  @ApiOperation({ summary: 'Create a new security role' })
  async createRole(
    @CurrentUser() user: any,
    @Body() body: { name: string; description?: string; permissions?: (string | { module: string; action: string })[] },
  ) {
    return this.authService.createRole(user.customerId, body, user);
  }

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Get('roles/:id')
  @ApiOperation({ summary: 'Get single role details by ID' })
  async getRoleById(@Param('id') id: string) {
    const numId = parseInt(id, 10);
    if (isNaN(numId)) {
      throw new BadRequestException(`Invalid role ID: ${id}`);
    }
    return this.authService.getRoleById(numId);
  }

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Put('roles/:id')
  @ApiOperation({ summary: 'Update role details' })
  async updateRole(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Body() body: { name?: string; description?: string; isActive?: boolean },
  ) {
    const numId = parseInt(id, 10);
    if (isNaN(numId)) {
      throw new BadRequestException(`Invalid role ID: ${id}`);
    }
    return this.authService.updateRole(numId, body, user);
  }

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Delete('roles/:id')
  @ApiOperation({ summary: 'Deactivate / delete a custom role' })
  async deleteRole(@Param('id') id: string, @CurrentUser() user: any) {
    const numId = parseInt(id, 10);
    if (isNaN(numId)) {
      throw new BadRequestException(`Invalid role ID: ${id}`);
    }
    return this.authService.deleteRole(numId, user);
  }

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Get('permissions')
  @ApiOperation({ summary: 'Get all available permissions' })
  async getAllPermissions() {
    return this.authService.getAllPermissions();
  }

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Get('roles/:id/permissions')
  @ApiOperation({ summary: 'Get permissions for a specific role' })
  async getRolePermissions(@Param('id') id: string) {
    const numId = parseInt(id, 10);
    if (isNaN(numId)) {
      throw new BadRequestException(`Invalid role ID: ${id}`);
    }
    return this.authService.getRolePermissions(numId);
  }

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Put('roles/:id/permissions')
  @ApiOperation({ summary: 'Update permissions for a specific role' })
  async updateRolePermissions(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Body() body: { permissions: (string | { module?: string; action?: string; key?: string })[] },
  ) {
    const numId = parseInt(id, 10);
    if (isNaN(numId)) {
      throw new BadRequestException(`Invalid role ID: ${id}`);
    }
    return this.authService.updateRolePermissions(numId, body.permissions || [], user);
  }

  @UseGuards(JwtAuthGuard)
  @Get('application-access')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Check application-level access for the authenticated user' })
  @ApiResponse({ status: 200, description: 'Application access status returned' })
  async checkApplicationAccess(
    @Query('application') application: string,
    @CurrentUser() user: any,
  ) {
    return this.authService.checkApplicationAccess(application, user);
  }
}


