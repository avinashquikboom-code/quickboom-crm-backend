import {
  Injectable,
  UnauthorizedException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  NotFoundException,
  HttpException,
  HttpStatus,
  Logger,
  Optional,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { resolvePosAccessContext } from '../../common/utils/pos-access.util';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import {
  LoginDto,
  PosLoginDto,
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
import { EmployeeType, RoleType, SubscriptionStatus } from '@prisma/client';
import { QBIdGenerator } from './qb-id.generator';
import { CrmEmployeeCategory, classifyCrmEmployee, isAuthorizedSalesTelecaller, isSalesDepartmentEmployee } from '../../common/crm/crm-employee-category';
import { assertCrmAppEmployee, crmCategoryForEmployee } from '../../common/crm/crm-app-access';
import { Msg91Service } from '../msg91/msg91.service';
import { EmailService } from '../email/email.service';
import { WHATSAPP_EVENT_KEYS } from '../../common/constants/whatsapp-events';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { NotificationService } from '../notification/notification.service';
import { PlanScheduleGateway } from '../work/plan-schedule.gateway';
import { assertCustomerAccountActive, assertCustomerLeadWon, isUserOfDeletedCustomer } from '../../common/utils/customer-account-state.util';
import {
  ALL_STANDARD_MODULES,
  ROLE_PERMISSION_DEFAULTS,
  STANDARD_PERMISSIONS,
  toPermissionKey,
  fromPermissionKey,
} from '../../common/constants/rbac.constants';
import {
  applyPermissionItems,
  resolveCustomerAppPermissionItems,
} from '../../common/utils/customer-app-permissions.util';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly refreshGraceCache = new Map<string, { response: any; expiresAt: number }>();
  private readonly loginAttempts = new Map<string, { count: number; resetAt: number }>();
  private static readonly LOGIN_RATE_LIMIT_MAX = 15;
  private static readonly LOGIN_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

  private assertLoginRateLimit(identifier: string) {
    if (!identifier) return;
    const now = Date.now();
    const entry = this.loginAttempts.get(identifier);
    if (entry && entry.resetAt > now && entry.count >= AuthService.LOGIN_RATE_LIMIT_MAX) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: 'Too many failed login attempts. Please wait a few minutes before trying again.',
          code: 'TOO_MANY_LOGIN_ATTEMPTS',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (entry && entry.resetAt <= now) {
      this.loginAttempts.delete(identifier);
    }
  }

  private recordFailedLoginAttempt(identifier: string) {
    if (!identifier) return;
    const now = Date.now();
    const entry = this.loginAttempts.get(identifier);
    if (!entry || entry.resetAt <= now) {
      this.loginAttempts.set(identifier, {
        count: 1,
        resetAt: now + AuthService.LOGIN_RATE_LIMIT_WINDOW_MS,
      });
    } else {
      entry.count += 1;
    }
  }

  private clearLoginAttempts(identifier: string) {
    if (identifier) this.loginAttempts.delete(identifier);
  }

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private qbIdGenerator: QBIdGenerator,
    private msg91Service: Msg91Service,
    @Optional() private emailService?: EmailService,
    @Optional() private notificationService?: NotificationService,
    @Optional() private whatsappService?: WhatsappService,
    @Optional()
    @Inject(forwardRef(() => PlanScheduleGateway))
    private planScheduleGateway?: PlanScheduleGateway,
  ) {}

  async registerCustomer(dto: RegisterCustomerDto) {
    const normalizedEmail = (dto.email || '').trim().toLowerCase();
    const normalizedPhone = dto.phone?.trim() ? dto.phone.trim() : null;
    const normalizedCity = dto.city?.trim() ? dto.city.trim() : null;

    if (!normalizedEmail) {
      throw new BadRequestException('Email address is required');
    }

    const companyOrCustomerName = (dto.companyName || dto.fullName || 'Customer').trim();
    if (!companyOrCustomerName) {
      throw new BadRequestException('Business name or full name is required');
    }

    this.logger.log('[AUTH] Customer registration started');
    this.logger.log(
      `[REGISTRATION_REQUEST] Registering customer email=${normalizedEmail} company=${companyOrCustomerName} city=${normalizedCity || 'N/A'}`,
    );

    // Only match non-deleted (active) users. Soft-deleted users (archived customers)
    // must be allowed to re-register — their user record has deletedAt set by the
    // Admin archive flow. We keep the auto-heal path below for orphan users.
    const existingUser = await this.prisma.user.findFirst({
      where: {
        deletedAt: null,
        OR: [
          { email: normalizedEmail },
          ...(normalizedPhone ? [{ phone: normalizedPhone }] : []),
        ],
      },
      include: {
        customer: true,
      },
    });

    const existingCustomer = await this.prisma.customer.findFirst({
      where: {
        email: normalizedEmail,
        deletedAt: null,
      },
    });

    const hasActiveCustomer = Boolean(existingUser?.customer && !existingUser.customer.deletedAt);
    if (existingUser || existingCustomer) {
      if (existingUser?.email === normalizedEmail || existingCustomer?.email === normalizedEmail) {
        throw new ConflictException('Email is already registered');
      }
      if (normalizedPhone && existingUser?.phone === normalizedPhone) {
        throw new ConflictException('Phone number is already registered');
      }
      throw new ConflictException('Email is already registered');
    }

    // Determine first and last name from fullName or explicit fields
    let firstName = dto.firstName?.trim() || '';
    let lastName = dto.lastName?.trim() || '';
    if (dto.fullName && (!firstName || !lastName)) {
      const parts = dto.fullName.trim().split(/\s+/);
      firstName = parts[0] || 'Customer';
      lastName = parts.slice(1).join(' ');
    }
    if (!firstName) firstName = companyOrCustomerName.split(/\s+/)[0] || 'Customer';
    if (!lastName) lastName = '';

    const rawPassword = dto.password;
    if (!rawPassword) {
      throw new BadRequestException('Password is required');
    }
    const hashedPassword = await bcrypt.hash(rawPassword, 10);

    let createdResult: any;
    try {
      createdResult = await this.prisma.$transaction(async (tx) => {
        // Create Customer
        const customer = await tx.customer.create({
          data: {
            name: companyOrCustomerName,
            companyName: companyOrCustomerName,
            email: normalizedEmail,
            phone: normalizedPhone,
            city: normalizedCity,
            isActive: true,
            source: 'APP_REGISTRATION',
            customerType: 'ENTERPRISE',
          },
        });

        // Create Admin Role for Customer
        const adminRole = await tx.role.create({
          data: {
            customerId: customer.id,
            name: 'Customer Administrator',
            type: RoleType.CUSTOMER_ADMIN,
            description: 'Full administrative access to customer workspace',
          },
        });

        // Create or Link Admin User (auto-heal orphan user if exists)
        let user;
        if (existingUser && !hasActiveCustomer) {
          // Reuse an active orphan user (no active customer linked)
          user = await tx.user.update({
            where: { id: existingUser.id },
            data: {
              customerId: customer.id,
              email: normalizedEmail,
              phone: normalizedPhone,
              firstName: firstName,
              lastName: lastName,
              passwordHash: hashedPassword,
              isVerified: true,
              isActive: true,
              deletedAt: null,
            },
          });
        } else {
          // Check for a soft-deleted user with the same email (archived customer scenario).
          // The outer lookup only finds non-deleted users, so we must check here inside
          // the transaction to avoid a unique-constraint violation on User.email.
          const archivedUser = await tx.user.findFirst({
            where: {
              email: normalizedEmail,
              deletedAt: { not: null },
            },
          });

          if (archivedUser) {
            // Restore and reassign the archived user to the new customer account
            user = await tx.user.update({
              where: { id: archivedUser.id },
              data: {
                customerId: customer.id,
                email: normalizedEmail,
                phone: normalizedPhone,
                firstName: firstName,
                lastName: lastName,
                passwordHash: hashedPassword,
                isVerified: true,
                isActive: true,
                deletedAt: null,
              },
            });
          } else {
            user = await tx.user.create({
              data: {
                customerId: customer.id,
                email: normalizedEmail,
                phone: normalizedPhone,
                firstName: firstName,
                lastName: lastName,
                passwordHash: hashedPassword,
                isVerified: true,
              },
            });
          }
        }

        // Assign Admin Role
        await tx.userRole.create({
          data: {
            userId: user.id,
            roleId: adminRole.id,
          },
        });

        return {
          user: {
            id: user.id,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            customerId: customer.id,
            customerName: customer.name,
            role: 'CUSTOMER',
          },
          customer: {
            id: customer.id,
            name: customer.name,
            email: customer.email,
            phone: customer.phone,
            city: customer.city,
          },
        };
      });
    } catch (err: any) {
      this.logger.error(`[REGISTRATION_FAILED] Error registering customer: ${err?.message}`, err?.stack);
      if (err?.code === 'P2002') {
        const target = err?.meta?.target;
        if (Array.isArray(target) && target.includes('email')) {
          throw new ConflictException('Email is already registered');
        }
        if (Array.isArray(target) && target.includes('phone')) {
          throw new ConflictException('Phone number is already registered');
        }
        throw new ConflictException('An account with these details already exists');
      }
      throw err;
    }

    // Generate tokens AFTER transaction has committed so user.id exists in database for RefreshToken table
    const tokens = await this.generateTokens(
      createdResult.user.id,
      createdResult.user.customerId,
      createdResult.user.email,
      'CUSTOMER',
    );

    this.logger.log(`[AUTH] Customer created successfully: ${createdResult.customer.id}`);
    this.logger.log(
      `[REGISTRATION_SUCCESS] Customer created → customerId=${createdResult.customer.id} (${createdResult.customer.name}), email=${createdResult.user.email}, userId=${createdResult.user.id}`,
    );

    // If initial FCM device token was provided during registration, register it now
    if (dto.fcmToken && dto.fcmToken.trim()) {
      try {
        await this.notificationService?.registerDeviceToken(createdResult.user.id, {
          token: dto.fcmToken.trim(),
          platform: dto.platform || 'ANDROID',
        });
      } catch (tokenErr: any) {
        this.logger.warn(`Non-fatal: Failed to register initial FCM token: ${tokenErr?.message}`);
      }
    }

    // Send welcome in-app notification and FCM push to the newly registered customer.
    // Wrapped in try/catch — a notification failure must never break registration.
    try {
      if (this.notificationService) {
        await this.notificationService.sendCustomerWelcomeNotification({
          customerId: createdResult.customer.id,
          userId: createdResult.user.id,
          customerName: createdResult.customer.name,
        });
      }
    } catch (notifErr: any) {
      this.logger.warn(
        `[NOTIFICATION] Welcome notification failed (non-fatal): ${notifErr?.message}`,
      );
    }

    return {
      success: true,
      message: 'Account created successfully',
      user: createdResult.user,
      tokens,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      customerId: createdResult.user.customerId,
      userId: createdResult.user.id,
    };
  }

  async registerEmployee(dto: RegisterEmployeeDto) {
    const normalizedEmail = (dto.email || '').trim().toLowerCase();
    const normalizedPhone = (dto.mobile || dto.phone || '').trim();
    const normalizedCity = (dto.city || '').trim();

    if (!normalizedEmail) {
      throw new BadRequestException('Email address is required');
    }
    if (!normalizedCity) {
      throw new BadRequestException('City is required');
    }
    if (!dto.employeeType || !['COMPANY', 'FREELANCER'].includes(dto.employeeType)) {
      throw new BadRequestException('Please select employee type.');
    }
    if (dto.password != null && dto.password.length < 6) {
      throw new BadRequestException('Password must be at least 6 characters');
    }
    if (dto.confirmPassword && dto.password !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match');
    }

    const fullName = (dto.fullName || '').trim();
    if (!fullName) {
      throw new BadRequestException('Full name is required');
    }

    let firstName = dto.firstName?.trim() || '';
    let lastName = dto.lastName?.trim() || '';
    if (!firstName || !lastName) {
      const parts = fullName.split(/\s+/);
      firstName = parts[0] || 'Employee';
      lastName = parts.slice(1).join(' ') || 'User';
    }

    this.logger.log(
      `[EMPLOYEE_REGISTRATION_REQUEST] Registering employee email=${normalizedEmail} type=${dto.employeeType} city=${normalizedCity}`,
    );

    // Check duplicate email or phone in users and employees
    const existingUser = await this.prisma.user.findFirst({
      where: {
        OR: [
          { email: normalizedEmail },
          ...(normalizedPhone ? [{ phone: normalizedPhone }] : []),
          { employee: { email: normalizedEmail } },
          ...(normalizedPhone ? [{ employee: { phone: normalizedPhone } }] : []),
        ],
      },
    });
    const existingEmp = await this.prisma.employee.findFirst({
      where: {
        OR: [
          { email: normalizedEmail },
          ...(normalizedPhone ? [{ phone: normalizedPhone }] : []),
        ],
      },
    });
    if (existingUser || existingEmp) {
      if (existingUser?.email === normalizedEmail || existingEmp?.email === normalizedEmail) {
        throw new ConflictException('Email is already registered. Please login instead.');
      }
      if (normalizedPhone && (existingUser?.phone === normalizedPhone || existingEmp?.phone === normalizedPhone)) {
        throw new ConflictException('Phone number is already registered. Please login instead.');
      }
      throw new ConflictException('An account with these details already exists.');
    }

    const hashedPassword = await bcrypt.hash(dto.password ?? '123456', 10);

    let createdResult: any;
    try {
      createdResult = await this.prisma.$transaction(async (tx) => {
        // 1. Resolve Customer/Tenant Isolation:
        let targetCustomerId: number;
        if (dto.employeeType === 'FREELANCER') {
          // Freelancer is isolated in their own customer workspace
          const freelancerCustomer = await tx.customer.create({
            data: {
              name: `${fullName} (Freelancer)`,
              companyName: `${fullName} Freelance Services`,
              email: normalizedEmail,
              phone: normalizedPhone || null,
              city: normalizedCity,
              isActive: true,
              source: 'EMPLOYEE_FREELANCER_REGISTRATION',
              customerType: 'INDIVIDUAL',
            },
          });
          targetCustomerId = freelancerCustomer.id;
        } else {
          // COMPANY employee
          if (dto.companyName?.trim()) {
            const matchedCompany = await tx.customer.findFirst({
              where: {
                OR: [
                  { name: { equals: dto.companyName.trim(), mode: 'insensitive' } },
                  { companyName: { equals: dto.companyName.trim(), mode: 'insensitive' } },
                ],
              },
            });
            if (matchedCompany) {
              targetCustomerId = matchedCompany.id;
            } else {
              const newCompany = await tx.customer.create({
                data: {
                  name: dto.companyName.trim(),
                  companyName: dto.companyName.trim(),
                  email: normalizedEmail,
                  phone: normalizedPhone || null,
                  city: normalizedCity,
                  isActive: true,
                  source: 'EMPLOYEE_COMPANY_REGISTRATION',
                  customerType: 'ENTERPRISE',
                },
              });
              targetCustomerId = newCompany.id;
            }
          } else {
            const defaultCust =
              (await tx.customer.findUnique({ where: { id: 1 } })) ||
              (await tx.customer.findFirst({ where: { isActive: true } }));
            if (!defaultCust) {
              const root = await tx.customer.create({
                data: {
                  name: 'Default Workspace',
                  companyName: 'Default Workspace',
                  email: 'admin@quikboom.com',
                  isActive: true,
                  customerType: 'ENTERPRISE',
                },
              });
              targetCustomerId = root.id;
            } else {
              targetCustomerId = defaultCust.id;
            }
          }
        }

        // 2. Create User account (isVerified: true, isActive: true)
        const user = await tx.user.create({
          data: {
            customerId: targetCustomerId,
            email: normalizedEmail,
            phone: normalizedPhone || null,
            passwordHash: hashedPassword,
            firstName,
            lastName,
            isActive: true,
            isVerified: true,
          },
        });

        // 3. Auto-generate sequential employeeCode (e.g. QB-EMP-001)
        const count = await tx.employee.count({ where: { customerId: targetCustomerId } });
        const paddedNum = String(count + 1).padStart(3, '0');
        const employeeCode = `QB-EMP-${paddedNum}`;

        // 4. Create Employee record
        const employee = await tx.employee.create({
          data: {
            customerId: targetCustomerId,
            userId: user.id,
            employeeCode,
            firstName,
            lastName,
            email: normalizedEmail,
            phone: normalizedPhone || null,
            city: normalizedCity,
            employeeType: dto.employeeType as EmployeeType,
            employmentType: dto.employeeType === 'FREELANCER' ? 'CONTRACT' : 'FULL_TIME',
            status: 'ACTIVE',
            mobileLoginEnabled: true,
          },
        });

        // 5. Ensure employee role exists and assign it
        let employeeRole = await tx.role.findFirst({
          where: {
            customerId: targetCustomerId,
            name: { in: ['Employee', 'EMPLOYEE', 'Staff'] },
          },
        });
        if (!employeeRole) {
          employeeRole = await tx.role.create({
            data: {
              customerId: targetCustomerId,
              name: 'Employee',
              type: RoleType.CUSTOM,
              description: 'Employee member role',
            },
          });
        }

        await tx.userRole.create({
          data: {
            userId: user.id,
            roleId: employeeRole.id,
          },
        });

        // 6. Handle Plan selection if requested
        if (dto.planId) {
          const plan = await tx.plan.findUnique({ where: { id: Number(dto.planId) } });
          if (plan) {
            await tx.customerSubscription.create({
              data: {
                customerId: targetCustomerId,
                planId: plan.id,
                startDate: new Date(),
                endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
                status: dto.paymentMethod === 'ONLINE' ? 'ACTIVE' : 'PENDING',
              },
            });
          }
        }

        return { user, employee, customerId: targetCustomerId };
      });
    } catch (err: any) {
      this.logger.error(`[EMPLOYEE_REGISTRATION_FAILED] Error registering employee: ${err?.message}`, err?.stack);
      if (err instanceof PrismaService && (err as any).code === 'P2002') {
        throw new ConflictException('Email or phone number is already registered.');
      }
      throw err;
    }

    const tokens = await this.generateTokens(
      createdResult.user.id,
      createdResult.user.customerId,
      createdResult.user.email,
      'EMPLOYEE',
      RoleType.CUSTOM,
    );

    return {
      success: true,
      message: 'Employee registered successfully',
      user: {
        id: createdResult.user.id,
        email: createdResult.user.email,
        firstName: createdResult.user.firstName,
        lastName: createdResult.user.lastName,
        role: 'EMPLOYEE',
        employeeId: createdResult.employee.id,
        employeeCode: createdResult.employee.employeeCode,
        employeeType: createdResult.employee.employeeType,
        city: createdResult.employee.city,
        customerId: createdResult.customerId,
      },
      tokens,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    };
  }

  /**
   * Returns normalized email lookup variants to transparently support
   * domain aliases between @quikboom.com and @quickboom.com.
   */
  getEmailLookupVariants(email: string): string[] {
    const raw = (email || '').trim().toLowerCase();
    if (!raw) return [];
    const variants = new Set<string>([raw]);
    if (raw.endsWith('@quikboom.com')) {
      variants.add(raw.replace('@quikboom.com', '@quickboom.com'));
    } else if (raw.endsWith('@quickboom.com')) {
      variants.add(raw.replace('@quickboom.com', '@quikboom.com'));
    }
    return Array.from(variants);
  }

  public isFieldSalesEmployee(user: any): boolean {
    if (!user) return false;
    const cat = user.employee ? this.crmCategoryFor(user.employee) : null;
    if (cat === 'FIELD_SALES_EXECUTIVE' || cat === 'VISITOR') return true;
    const desigName = String(user.employee?.designation?.name || user.designation || '').toUpperCase();
    const desigCode = String(user.employee?.designation?.code || user.designationCode || '').toUpperCase();
    if (
      desigName.includes('FIELD SALES') ||
      desigName.includes('FIELD_SALES') ||
      desigCode.includes('FIELD_SALES') ||
      desigName.includes('VISITOR') ||
      desigName === 'VISIT' ||
      desigCode === 'VISITOR' ||
      desigCode === 'VISIT'
    ) {
      return true;
    }
    const roles = [
      user.role,
      user.roleType,
      ...(user.userRoles?.map((ur: any) => ur.role?.name || ur.role?.type) || []),
      ...(Array.isArray(user.roles) ? user.roles : []),
    ];
    return roles.some((r: any) => {
      const n = String(r || '').toUpperCase().replace(/[\s_]+/g, '');
      return n.includes('FIELDSALES') || n.includes('VISITOR');
    });
  }

  /**
   * Employee IDs (e.g. EMP-011) are unique only within a company, so one ID can belong to
   * active employees of several companies. When it does, return the one whose password matches.
   * Returns null when the ID is not shared (normal lookup continues) or no password matches
   * (normal lookup then reports "Invalid credentials"). Throws when the ID and password match
   * employees in more than one company, so we never guess which account to open.
   */
  private async resolveSharedEmployeeId(employeeId: string, password: string) {
    const sameCode = await this.prisma.user.findMany({
      where: {
        deletedAt: null,
        employee: { is: { status: 'ACTIVE', mobileLoginEnabled: true, employeeCode: { equals: employeeId, mode: 'insensitive' } } },
      },
      include: {
        customer: true,
        employee: { include: { department: true, designation: true } },
        userRoles: { include: { role: true } },
      },
      take: 50,
    });
    if (sameCode.length < 2) return null;
    const matches: any[] = [];
    for (const candidate of sameCode) {
      if (!candidate.passwordHash) continue;
      const ok = (await bcrypt.compare(password, candidate.passwordHash))
        || (password !== password.trim() && (await bcrypt.compare(password.trim(), candidate.passwordHash)));
      if (ok) matches.push(candidate);
    }
    if (matches.length > 1) {
      throw new UnauthorizedException({
        statusCode: 401,
        message: 'This Employee ID is used in more than one company. Please log in with your email address or mobile number.',
        code: 'AMBIGUOUS_EMPLOYEE_ID',
        error: 'Unauthorized',
      });
    }
    return matches[0] ?? null;
  }

  async loginPos(dto: PosLoginDto) {
    const rawIdentifier = String(dto.identifier || dto.email || dto.employeeId || '').trim();
    const password = String(dto.password || '');

    if (!rawIdentifier || !password) {
      throw new BadRequestException('Employee ID or Email Address and password are required.');
    }

    this.assertLoginRateLimit(rawIdentifier.toLowerCase());

    const isEmailInput = rawIdentifier.includes('@');
    const numericEmpId = !isEmailInput && /^\d+$/.test(rawIdentifier) ? Number(rawIdentifier) : null;

    const whereClause = isEmailInput
      ? {
          OR: [
            { email: { equals: rawIdentifier, mode: 'insensitive' as const } },
            { user: { email: { equals: rawIdentifier, mode: 'insensitive' as const } } },
          ],
        }
      : {
          OR: [
            { employeeCode: { equals: rawIdentifier, mode: 'insensitive' as const } },
            ...(numericEmpId && numericEmpId > 0 ? [{ id: numericEmpId }] : []),
          ],
        };

    const empCandidates = await this.prisma.employee.findMany({
      where: whereClause,
      include: {
        designation: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        employeeModuleOverrides: true,
        user: {
          include: {
            userRoles: {
              include: {
                role: {
                  include: {
                    rolePermissions: { include: { permission: true } },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!empCandidates || empCandidates.length === 0) {
      throw new UnauthorizedException('Invalid Employee ID / Email Address or password.');
    }

    // Verify POS password (dedicated posPasswordHash when configured, else regular passwordHash)
    let matchedEmployee: any = null;
    for (const candidate of empCandidates) {
      const usr = candidate.user;
      const hashToCheck = candidate.posPasswordHash || usr?.passwordHash;
      if (!usr || usr.deletedAt || !hashToCheck) continue;
      const ok = await bcrypt.compare(password, hashToCheck);
      if (ok) {
        matchedEmployee = candidate;
        break;
      }
    }

    if (!matchedEmployee) {
      throw new UnauthorizedException('Invalid Employee ID / Email Address or password.');
    }

    const user = matchedEmployee.user;

    if (String(matchedEmployee.status || '').toUpperCase() !== 'ACTIVE' || !user.isActive) {
      throw new ForbiddenException(
        'Your employee account is inactive or disabled. Please contact your administrator.',
      );
    }

    const roles: string[] = [];
    const perms: Array<{ module: string; action: string }> = [];
    let primaryRole = 'EMPLOYEE';
    let primaryRoleType: any = 'CUSTOM';
    let roleId: number | null = null;

    for (const ur of user.userRoles || []) {
      if (ur?.role?.name) {
        roles.push(String(ur.role.name));
        if (!roleId) {
          roleId = ur.role.id;
          primaryRole = ur.role.name;
          primaryRoleType = ur.role.type;
        }
      }
      if (ur?.role?.type) {
        roles.push(String(ur.role.type));
      }
      for (const rp of ur?.role?.rolePermissions || []) {
        if (rp?.permission) {
          perms.push({
            module: String(rp.permission.module || '').toUpperCase(),
            action: String(rp.permission.action || '').toUpperCase(),
          });
        }
      }
    }

    const posContext = resolvePosAccessContext({
      ...user,
      role: primaryRole,
      roles,
      permissions: perms,
      employee: matchedEmployee,
    });

    if (!posContext.authorized) {
      throw new ForbiddenException(
        posContext.reason || 'Access restricted. Allow POS Login is not enabled for this employee.',
      );
    }

    const tokens = await this.generateTokens(
      user.id,
      posContext.customerId,
      user.email,
      primaryRole,
      primaryRoleType,
      roleId,
      { rememberMe: Boolean(dto.rememberMe) },
    );

    const posScope = posContext.isAdmin ? null : 'POS_ONLY';
    let accessToken = tokens.accessToken;
    if (posScope) {
      const accessExpiresIn =
        this.configService.get('JWT_ACCESS_EXPIRES_IN') ||
        this.configService.get('JWT_EXPIRATION') ||
        '15m';
      const accessSecret = (
        this.configService.get<string>('JWT_SECRET') ||
        process.env.JWT_SECRET ||
        'quikboom_super_secret_jwt_access_key_2026'
      )
        .replace(/^["']|["']$/g, '')
        .trim();

      accessToken = this.jwtService.sign(
        {
          sub: user.id,
          userId: user.id,
          customerId: posContext.customerId,
          email: user.email,
          role: primaryRole,
          roleType: primaryRoleType,
          roleId,
          posScope,
        },
        { secret: accessSecret, expiresIn: accessExpiresIn },
      );
    }

    return {
      user: {
        id: user.id,
        email: user.email,
        firstName: matchedEmployee.firstName || user.firstName,
        lastName: matchedEmployee.lastName || user.lastName,
        customerId: posContext.customerId,
        role: primaryRole,
        roles,
        posScope,
        posContext,
      },
      tokens: {
        ...tokens,
        accessToken,
      },
      accessToken,
      refreshToken: tokens.refreshToken,
      posContext,
    };
  }

  async login(
    emailOrDto: string | LoginDto,
    passwordOrApp?: string,
    targetApp?: string,
    crmApp = false,
    customerApp = false,
  ) {
    let email: string;
    let password = '';
    let appType: string | undefined;

    if (typeof emailOrDto === 'object' && emailOrDto !== null) {
      email = emailOrDto.email;
      password = emailOrDto.password;
      appType = passwordOrApp || emailOrDto.appType;
    } else {
      email = String(emailOrDto || '');
      password = passwordOrApp || '';
      appType = targetApp;
    }

    const upperExpectedRole = (appType || '').trim().toUpperCase();
    const isAdminPanelLogin = upperExpectedRole === 'ADMIN' || upperExpectedRole === 'SUPER_ADMIN';
    const isEmployeeLogin = ['EMPLOYEE', 'EMPLOYEE_MOBILE', 'MOBILE_EMPLOYEE'].includes(upperExpectedRole);
    const inactiveEmployeeMessage =
      'Your employee account is inactive or has been deleted. Please contact your administrator.';

    // Only customer logins get the specific first-time-setup / not-found errors.
    const isCustomerLogin =
      !isEmployeeLogin &&
      (customerApp || ['CUSTOMER', 'CUSTOMER_MOBILE', 'CUSTOMER_ADMIN'].includes(upperExpectedRole));

    const rawInput = (email || '').trim();
    const normalizedEmail = rawInput.toLowerCase();
    this.assertLoginRateLimit(normalizedEmail);
    const emailLookupVariants = this.getEmailLookupVariants(normalizedEmail);
    const emailConditions = emailLookupVariants.map((e) => ({
      email: { equals: e, mode: 'insensitive' as const },
    }));
    const empEmailConditions = emailLookupVariants.map((e) => ({
      employee: { email: { equals: e, mode: 'insensitive' as const } },
    }));

    const phoneDigits = rawInput.replace(/\D/g, '');

    const phoneConditions: any[] = [
      { phone: rawInput },
      { employee: { phone: rawInput } },
    ];
    const empWhere: any[] = [
      { employeeCode: { equals: rawInput, mode: 'insensitive' } },
      ...emailLookupVariants.map((e) => ({ email: { equals: e, mode: 'insensitive' } })),
      { phone: rawInput },
    ];

    if (phoneDigits.length >= 10) {
      const last10 = phoneDigits.slice(-10);
      const p1 = last10.slice(0, 5);
      const p2 = last10.slice(5);
      const phoneVariants = [
        last10,
        `+91${last10}`,
        `+91 ${last10}`,
        `+91 ${p1} ${p2}`,
        `${p1} ${p2}`,
        `${p1}-${p2}`,
        `+91-${last10}`,
      ];
      for (const variant of phoneVariants) {
        phoneConditions.push(
          { phone: { equals: variant, mode: 'insensitive' } },
          { phone: { contains: variant, mode: 'insensitive' } },
          { employee: { phone: { equals: variant, mode: 'insensitive' } } },
          { employee: { phone: { contains: variant, mode: 'insensitive' } } },
        );
        empWhere.push(
          { phone: { equals: variant, mode: 'insensitive' } },
          { phone: { contains: variant, mode: 'insensitive' } },
        );
      }
    }

    let user: any = null;

    // Employee IDs (e.g. EMP-011) are unique only within a company, so the same ID can belong to
    // employees of several companies. Picking the first match compared the password against the
    // wrong person and failed with "Invalid credentials". When an ID matches more than one active,
    // mobile-enabled employee, use the one whose password matches.
    if (isEmployeeLogin && rawInput && !rawInput.includes('@')) {
      user = await this.resolveSharedEmployeeId(rawInput, password);
    }

    if (isEmployeeLogin && !user) {
      // 1. Prioritize User account with an active linked Employee
      user = await this.prisma.user.findFirst({
        where: {
          employee: { is: { status: 'ACTIVE', mobileLoginEnabled: true } },
          OR: [
            ...emailConditions,
            { employee: { employeeCode: { equals: rawInput, mode: 'insensitive' } } },
            ...empEmailConditions,
            ...phoneConditions,
          ],
        },
        include: {
          customer: true,
          employee: {
            include: {
              department: true,
              designation: true,
            },
          },
          userRoles: {
            include: { role: true },
          },
        },
      });

      // 2. If not found, lookup directly in Employee table to avoid customer-account collision
      if (!user) {
        const matchedEmployee = await this.prisma.employee.findFirst({
          where: {
            status: 'ACTIVE',
            mobileLoginEnabled: true,
            OR: empWhere,
          },
          include: {
            customer: true,
            department: true,
            designation: true,
            user: {
              include: {
                customer: true,
                employee: {
                  include: {
                    department: true,
                    designation: true,
                  },
                },
                userRoles: {
                  include: { role: true },
                },
              },
            },
          },
        });

        if (matchedEmployee?.user) {
          user = matchedEmployee.user;
          if (!user.employee) {
            user.employee = matchedEmployee;
          }
        }
      }
    }

    if (!user) {
      if (isAdminPanelLogin) {
        const adminInclude = {
          customer: true,
          userRoles: {
            include: { role: true },
          },
        };
        const adminOr = [
          ...emailConditions,
          ...(rawInput ? [{ phone: rawInput }] : []),
        ];
        user = await this.prisma.user.findFirst({
          where: {
            deletedAt: null,
            OR: adminOr,
          },
          include: adminInclude,
          orderBy: [{ isActive: 'desc' }, { id: 'asc' }],
        });
        if (!user) {
          user = await this.prisma.user.findFirst({
            where: { OR: adminOr },
            include: adminInclude,
          });
        }
      } else {
        user = await this.prisma.user.findFirst({
          where: {
            OR: [
              ...emailConditions,
              { employee: { employeeCode: { equals: rawInput, mode: 'insensitive' } } },
              ...empEmailConditions,
              ...phoneConditions,
            ],
          },
          include: {
            customer: true,
            employee: {
              include: {
                department: true,
                designation: true,
              },
            },
            userRoles: {
              include: { role: true },
            },
          },
        });
      }
    }

    if (!user && !isAdminPanelLogin) {
      const matchedEmployee = await this.prisma.employee.findFirst({
        where: {
          ...(isEmployeeLogin ? { status: 'ACTIVE', mobileLoginEnabled: true } : {}),
          OR: empWhere,
        },
        include: {
          customer: true,
          department: true,
          designation: true,
          user: {
            include: {
              customer: true,
              employee: {
                include: {
                  department: true,
                  designation: true,
                },
              },
              userRoles: {
                include: { role: true },
              },
            },
          },
        },
      });

      if (matchedEmployee?.user) {
        user = matchedEmployee.user;
        if (!user.employee) {
          user.employee = matchedEmployee;
        }
      }
    }

    if (isEmployeeLogin && user?.employee?.status === 'PAYMENT_PENDING') {
      throw new UnauthorizedException('Payment verification pending.');
    }
    if (isEmployeeLogin && user?.employee?.status === 'PAYMENT_REJECTED') {
      throw new UnauthorizedException('Payment verification rejected. Please contact administrator.');
    }
    if (isEmployeeLogin && user?.employee && (
      user.employee.userId !== user.id ||
      user.employee.status !== 'ACTIVE' ||
      user.employee.mobileLoginEnabled === false
    )) {
      throw new UnauthorizedException(inactiveEmployeeMessage);
    }

    if (isCustomerLogin && !rawInput.includes('@') && phoneDigits.length >= 10) {
      user = await this.resolveCustomerPhoneAccount(user, phoneDigits, password);
    }

    if (!user && isCustomerLogin && rawInput.includes('@')) {
      // The customer's own email may differ from the login User email (e.g. account created from the
      // lead email). Resolve ONLY an unambiguous portal account of that customer; password is still verified.
      const linked = await this.prisma.user.findMany({
        where: {
          deletedAt: null,
          employee: { is: null },
          customer: { email: { equals: rawInput, mode: 'insensitive' }, deletedAt: null },
        },
        include: {
          customer: true,
          employee: { include: { department: true, designation: true } },
          userRoles: { include: { role: true } },
        },
        take: 2,
      });
      if (linked.length === 1) user = linked[0];
    }

    if (!user && isCustomerLogin) {
      throw await this.customerLoginMissingException(rawInput);
    }

    if (!user) {
      throw new UnauthorizedException({
        statusCode: 401,
        message: isEmployeeLogin ? inactiveEmployeeMessage : 'Invalid credentials',
        code: 'INVALID_CREDENTIALS',
        error: 'Unauthorized',
      });
    }

    if (
      user.deletedAt &&
      (user.customer?.deletedAt ||
        (user.customer as any)?.isDeleted ||
        (user.customer as any)?.permanentlyDeletedAt ||
        (['CUSTOMER', 'CUSTOMER_MOBILE', 'CUSTOMER_ADMIN'].includes(upperExpectedRole) && !user.employee))
    ) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'Your account has been deleted or deactivated. Please contact the administrator for assistance.',
        code: 'CUSTOMER_ACCOUNT_DELETED',
        error: 'Forbidden',
      });
    }

    if (user.deletedAt) {
      throw new UnauthorizedException({
        statusCode: 401,
        message: isEmployeeLogin ? inactiveEmployeeMessage : 'Invalid credentials',
        code: 'INVALID_CREDENTIALS',
        error: 'Unauthorized',
      });
    }

    if (isEmployeeLogin && !user.employee) {
      throw new UnauthorizedException(inactiveEmployeeMessage);
    }

    const hasHash = typeof user.passwordHash === 'string' && user.passwordHash.trim().length > 0;
    let isPasswordValid = hasHash ? await bcrypt.compare(password, user.passwordHash) : false;
    if (!isPasswordValid && hasHash && password.trim() !== password) {
      isPasswordValid = await bcrypt.compare(password.trim(), user.passwordHash);
    }
    if (!isPasswordValid) {
      this.recordFailedLoginAttempt(normalizedEmail);
      // A lead-converted login that was never verified or has no password hash yet.
      if (
        isCustomerLogin &&
        !user.employee &&
        user.isActive &&
        (!hasHash || (!user.isVerified && user.customer?.leadId))
      ) {
        await assertCustomerAccountActive(this.prisma, user);
        await assertCustomerLeadWon(this.prisma, user);
        throw new UnauthorizedException({
          statusCode: 401,
          message: 'Your password has not been set up yet. Use Forgot Password to create it.',
          code: 'PASSWORD_NOT_SET',
          error: 'Unauthorized',
        });
      }
      throw new UnauthorizedException({
        statusCode: 401,
        message: 'Invalid credentials',
        code: 'INVALID_CREDENTIALS',
        error: 'Unauthorized',
      });
    }

    this.clearLoginAttempts(normalizedEmail);

    // Never issue tokens for a deleted / mid-deletion workspace, whatever the User row says.
    await assertCustomerAccountActive(this.prisma, user);
    await assertCustomerLeadWon(this.prisma, user);

    if (!user.isActive) {
      // Never auto-reactivate a credential during login. In particular, removed
      // employees retain a disabled User row so old credentials stay revoked.
      if (['CUSTOMER', 'CUSTOMER_MOBILE', 'CUSTOMER_ADMIN'].includes(upperExpectedRole) || (isCustomerLogin && !user.employee)) {
        throw new ForbiddenException({
          statusCode: 403,
          message: 'Your customer account has been deactivated.',
          code: 'ACCOUNT_DEACTIVATED',
        });
      }
      throw new UnauthorizedException(
        user.employee || isEmployeeLogin ? inactiveEmployeeMessage : 'Your account has been deactivated',
      );
    }

    if (user.employee && user.employee.userId !== user.id) {
      throw new UnauthorizedException(inactiveEmployeeMessage);
    }

    // Auto-heal Super Admin role for System Admin account (User ID 1 or admin@quikboom.com / admin@quickboom.com)
    const isSystemAdminEmail =
      emailLookupVariants.some((v) => v === 'admin@quikboom.com' || v === 'admin@quickboom.com') ||
      (user.email && (user.email.toLowerCase() === 'admin@quikboom.com' || user.email.toLowerCase() === 'admin@quickboom.com'));
    const isRootAdminUser = user.id === 1 || Boolean(isSystemAdminEmail);

    let isSuperAdminRole = (user.userRoles || []).some((ur: any) => {
      const type = ur.role?.type ? String(ur.role.type).toUpperCase() : '';
      const name = ur.role?.name ? String(ur.role.name).toUpperCase().replace(/[\s_]+/g, '') : '';
      return type === RoleType.SUPER_ADMIN || name === 'SUPERADMIN' || name === 'SUPERADMINISTRATOR';
    });

    if (isRootAdminUser && !isSuperAdminRole) {
      let superAdminRole = await this.prisma.role.findFirst({
        where: {
          OR: [
            { type: RoleType.SUPER_ADMIN },
            { name: 'SUPER_ADMIN' },
            { name: 'Super Administrator' },
          ],
        },
      });
      if (!superAdminRole) {
        superAdminRole = await this.prisma.role.create({
          data: {
            name: 'Super Administrator',
            type: RoleType.SUPER_ADMIN,
            description: 'Platform Super Administrator with full system control',
          },
        });
      }
      await this.prisma.userRole.upsert({
        where: {
          userId_roleId: {
            userId: user.id,
            roleId: superAdminRole.id,
          },
        },
        create: {
          userId: user.id,
          roleId: superAdminRole.id,
        },
        update: {},
      }).catch(() => null);

      if (!user.userRoles) {
        user.userRoles = [];
      }
      user.userRoles.push({
        id: -1,
        userId: user.id,
        roleId: superAdminRole.id,
        role: superAdminRole,
        assignedAt: new Date(),
      } as any);

      isSuperAdminRole = true;
    }

    // 1. Role identification based dynamically on database Role/UserRole attributes (role.type & role.name)

    const isCustomerAdminRole =
      !isSuperAdminRole &&
      user.userRoles.some((ur) => {
        const type = ur.role?.type ? String(ur.role.type).toUpperCase() : '';
        const name = ur.role?.name ? String(ur.role.name).toUpperCase().replace(/[\s_]+/g, '') : '';
        return (
          type === RoleType.CUSTOMER_ADMIN ||
          name.includes('CUSTOMERADMIN') ||
          name.includes('CUSTOMERADMINISTRATOR')
        );
      });

    const isTenantAdminRole =
      !isSuperAdminRole &&
      !isCustomerAdminRole &&
      user.userRoles.some((ur) => {
        const type = ur.role?.type ? String(ur.role.type).toUpperCase() : '';
        const name = ur.role?.name ? String(ur.role.name).toUpperCase().replace(/[\s_-]+/g, '') : '';
        return (
          type === RoleType.TENANT_ADMIN ||
          name.includes('TENANTADMIN')
        );
      });

    const isEmployeeRole =
      !isSuperAdminRole &&
      !isCustomerAdminRole &&
      !isTenantAdminRole &&
      Boolean(
        user.employee ||
        user.userRoles.some((ur) => {
          const type = ur.role?.type ? String(ur.role.type).toUpperCase() : '';
          const name = ur.role?.name ? String(ur.role.name).toUpperCase().replace(/[\s_]+/g, '') : '';
          return (
            type === RoleType.SALES_EXECUTIVE ||
            type === RoleType.SALES_MANAGER ||
            type === RoleType.SUPPORT_AGENT ||
            name.includes('EMPLOYEE') ||
            name.includes('STAFF')
          );
        }),
      );

    const isCustomerRole =
      !isSuperAdminRole &&
      !isTenantAdminRole &&
      !isEmployeeRole &&
      Boolean(
        isCustomerAdminRole ||
        user.customerId ||
        user.userRoles.some((ur) => {
          const name = ur.role?.name ? String(ur.role.name).toUpperCase().replace(/[\s_]+/g, '') : '';
          return name.includes('CUSTOMER') || name.includes('CLIENT');
        }),
      );

    let userRole: 'SUPER_ADMIN' | 'CUSTOMER_ADMIN' | 'TENANT_ADMIN' | 'EMPLOYEE' | 'CUSTOMER';
    let userRoleType: string;
    if (isSuperAdminRole) {
      userRole = 'SUPER_ADMIN';
      userRoleType = RoleType.SUPER_ADMIN;
    } else if (isCustomerAdminRole) {
      userRole = 'CUSTOMER_ADMIN';
      userRoleType = RoleType.CUSTOMER_ADMIN;
    } else if (isTenantAdminRole) {
      userRole = 'TENANT_ADMIN';
      userRoleType = RoleType.TENANT_ADMIN;
    } else if (isEmployeeRole) {
      userRole = 'EMPLOYEE';
      userRoleType = RoleType.CUSTOM;
    } else if (isCustomerRole) {
      userRole = 'CUSTOMER';
      userRoleType = RoleType.CUSTOM;
    } else {
      const firstRoleName = user.userRoles[0]?.role?.name?.toUpperCase() || '';
      if (firstRoleName.includes('SUPER')) {
        userRole = 'SUPER_ADMIN';
        userRoleType = RoleType.SUPER_ADMIN;
      } else if (firstRoleName.includes('CUSTOMER')) {
        userRole = 'CUSTOMER_ADMIN';
        userRoleType = RoleType.CUSTOMER_ADMIN;
      } else if (firstRoleName.includes('TENANT') || firstRoleName.includes('ADMIN')) {
        userRole = 'TENANT_ADMIN';
        userRoleType = RoleType.TENANT_ADMIN;
      } else if (firstRoleName.includes('EMPLOYEE') || firstRoleName.includes('STAFF')) {
        userRole = 'EMPLOYEE';
        userRoleType = RoleType.CUSTOM;
      } else {
        userRole = 'CUSTOMER';
        userRoleType = RoleType.CUSTOM;
      }
    }

    // Align user.customerId with employee.customerId if employee is present and user.customerId is missing or unaligned
    if (user.employee?.customerId && (!user.customerId || user.customerId !== user.employee.customerId)) {
      user.customerId = user.employee.customerId;
      if (!user.customer || user.customer.id !== user.employee.customerId) {
        user.customer = await this.prisma.customer.findUnique({
          where: { id: user.employee.customerId },
        });
      }
      await this.prisma.user.update({
        where: { id: user.id },
        data: { customerId: user.employee.customerId },
      }).catch(() => null);
    }

    // Auto-heal Root Customer 1 (system default organization) if inactive or soft-deleted
    const targetCust = user.customer || (user.employee?.customerId === 1 ? await this.prisma.customer.findUnique({ where: { id: 1 } }) : null);
    if (targetCust && targetCust.id === 1 && (!targetCust.isActive || targetCust.deletedAt)) {
      try {
        await this.prisma.customer.update({
          where: { id: 1 },
          data: { isActive: true, deletedAt: null },
        });
        if (user.customer) {
          user.customer.isActive = true;
          user.customer.deletedAt = null;
        }
      } catch (err) {
        this.logger.warn(`Failed to auto-heal Root Customer 1: ${err.message}`);
      }
    }

    const rawApp = (appType || '').trim().toLowerCase();

    if (['EMPLOYEE', 'EMPLOYEE_MOBILE', 'MOBILE_EMPLOYEE'].includes(upperExpectedRole) && user.employee && user.employee.status === 'ACTIVE') {
      if (!isSuperAdminRole && !isTenantAdminRole) {
        userRole = 'EMPLOYEE';
        userRoleType = RoleType.CUSTOM;
      }
    }

    // 2. Strict Target App / Expected Role Login Validation (Must precede generic suspension checks)
    const isFieldSalesUser = this.isFieldSalesEmployee(user);

    if (upperExpectedRole === 'SUPER_ADMIN' || upperExpectedRole === 'ADMIN') {
      if (isFieldSalesUser) {
        throw new ForbiddenException('Field Sales Executive accounts are not permitted to access the Admin Panel. Please use the Visitor App.');
      }
      if (userRole !== 'SUPER_ADMIN' && !isSuperAdminRole && userRole !== 'TENANT_ADMIN' && !isTenantAdminRole) {
        throw new ForbiddenException('These credentials are not registered as an Admin account.');
      }
    } else if (upperExpectedRole === 'TENANT_ADMIN') {
      if (isFieldSalesUser) {
        throw new ForbiddenException('Field Sales Executive accounts are not permitted to access the Admin Panel. Please use the Visitor App.');
      }
      if (userRole !== 'SUPER_ADMIN' && userRole !== 'CUSTOMER_ADMIN' && userRole !== 'TENANT_ADMIN') {
        throw new ForbiddenException('These credentials are not registered as an Admin account.');
      }
    } else if (['CUSTOMER', 'CUSTOMER_MOBILE', 'CUSTOMER_ADMIN'].includes(upperExpectedRole)) {
      if (isFieldSalesUser) {
        throw new ForbiddenException('Field Sales Executive accounts cannot log in through the customer mobile portal. Please use the Visitor App.');
      }
      if (userRole === 'EMPLOYEE' || isEmployeeRole) {
        throw new ForbiddenException('Employee accounts cannot log in through the customer mobile portal. Please use the employee login.');
      }
      if (userRole === 'SUPER_ADMIN' || isSuperAdminRole) {
        throw new ForbiddenException('Super Admin accounts must use the Admin Panel login.');
      }
      if (userRole === 'TENANT_ADMIN') {
        throw new ForbiddenException('Admin accounts cannot log in through the customer mobile portal.');
      }
      if (userRole !== 'CUSTOMER_ADMIN' && userRole !== 'CUSTOMER') {
        throw new ForbiddenException('These credentials are not registered as a Customer account.');
      }
      const customerRecord =
        user.customer ||
        (user.customerId
          ? await this.prisma.customer.findUnique({ where: { id: user.customerId } })
          : null);
      if (!customerRecord) {
        throw new ForbiddenException({
          statusCode: 403,
          message: 'Customer workspace is missing for this account.',
          code: 'WORKSPACE_NOT_FOUND',
          error: 'Unauthorized',
        });
      }
      if (
        customerRecord.deletedAt ||
        (customerRecord as any).isDeleted ||
        (customerRecord as any).permanentlyDeletedAt
      ) {
        throw new ForbiddenException({
          statusCode: 403,
          message: 'Your account has been deleted or deactivated. Please contact the administrator for assistance.',
          code: 'CUSTOMER_ACCOUNT_DELETED',
          error: 'Forbidden',
        });
      }
      if (!customerRecord.isActive) {
        throw new ForbiddenException({
          statusCode: 403,
          message: 'Your customer workspace has been suspended. Please contact support.',
          code: 'WORKSPACE_SUSPENDED',
          error: 'Unauthorized',
        });
      }
      if (!user.isVerified) {
        throw new ForbiddenException({
          statusCode: 403,
          message: 'Your customer account has not been verified. Please complete account verification.',
          code: 'ACCOUNT_NOT_VERIFIED',
        });
      }

      // Check subscription: do not treat subscription expiry as workspace suspension
      if (typeof this.prisma?.customerSubscription?.findMany === 'function') {
        const customerSubscriptions = await this.prisma.customerSubscription.findMany({
          where: {
            customerId: customerRecord.id,
            deletedAt: null,
          },
          orderBy: { createdAt: 'desc' },
        });

        if (customerSubscriptions && customerSubscriptions.length > 0) {
          const now = new Date();
          const hasActiveSub = customerSubscriptions.some(
            (s) =>
              (s.status === SubscriptionStatus.ACTIVE && (!s.endDate || new Date(s.endDate) >= now)) ||
              (s.status === SubscriptionStatus.TRIAL && (!s.trialEndsAt || new Date(s.trialEndsAt) >= now)),
          );

          if (!hasActiveSub) {
            // A PENDING subscription was never paid (e.g. a proposed plan from lead
            // conversion): the customer is simply INACTIVE and must still be able to log
            // in and buy it. Only a subscription that was actually running can expire.
            const hasExpiredSub = customerSubscriptions.some(
              (s) =>
                s.status !== SubscriptionStatus.PENDING &&
                (s.status === SubscriptionStatus.EXPIRED ||
                  (s.endDate && new Date(s.endDate) < now) ||
                  s.status === SubscriptionStatus.PAST_DUE),
            );
            if (hasExpiredSub) {
              throw new UnauthorizedException({
                statusCode: 401,
                message: 'Your subscription has expired. Please renew your subscription to continue.',
                code: 'SUBSCRIPTION_EXPIRED',
                error: 'Unauthorized',
              });
            }
          }
        }
      }

    } else if (['EMPLOYEE', 'EMPLOYEE_MOBILE', 'MOBILE_EMPLOYEE'].includes(upperExpectedRole)) {
      if (userRole === 'SUPER_ADMIN' || isSuperAdminRole) {
        throw new ForbiddenException('Super Admin accounts must use the Admin Panel login.');
      }
      if (userRole === 'CUSTOMER_ADMIN') {
        throw new ForbiddenException('Customer Admin accounts cannot log in through the employee mobile portal. Please use the customer login.');
      }
      if (userRole === 'TENANT_ADMIN') {
        throw new ForbiddenException('Admin accounts cannot log in through the employee mobile portal.');
      }
      if (userRole !== 'EMPLOYEE') {
        throw new ForbiddenException('These credentials are not registered as an Employee account.');
      }
      if (!user.employee) {
        throw new UnauthorizedException('Employee profile not found.');
      }
      if (user.employee.status === 'PAYMENT_PENDING' || user.employee.status === 'PENDING') {
        throw new UnauthorizedException('Payment verification pending.');
      }
      if (user.employee.status === 'PAYMENT_REJECTED') {
        throw new UnauthorizedException('Payment verification rejected. Please contact administrator.');
      }
      if (user.employee.status !== 'ACTIVE') {
        throw new UnauthorizedException('Employee account is inactive or no longer exists.');
      }
      if (user.employee.mobileLoginEnabled === false) {
        throw new UnauthorizedException('Mobile login is disabled for this employee.');
      }
      if (user.customer && !user.customer.isActive) {
        throw new UnauthorizedException('Your company account is suspended.');
      }
    } else if (rawApp === 'mobile') {
      const allowedRoles = ['CUSTOMER', 'CUSTOMER_ADMIN', 'EMPLOYEE', 'TENANT_ADMIN', 'SUPER_ADMIN'];
      if (!allowedRoles.includes(userRole)) {
        throw new ForbiddenException('This account cannot access the mobile application.');
      }
    }

    // 3. General Company suspension and account status verification
    if (userRole === 'SUPER_ADMIN') {
      // Platform Super Admin is never blocked by tenant/customer suspension status
    } else if (userRole === 'TENANT_ADMIN') {
      if (!user.isActive) {
        throw new UnauthorizedException('Admin account is inactive.');
      }
      if (user.customer && !user.customer.isActive) {
        throw new UnauthorizedException('Your company account is suspended.');
      }
    } else if (userRole === 'EMPLOYEE') {
      if (!user.employee) {
        throw new UnauthorizedException('Employee profile not found.');
      }
      if (user.employee.status === 'PAYMENT_PENDING' || user.employee.status === 'PENDING') {
        throw new UnauthorizedException('Payment verification pending.');
      }
      if (user.employee.status === 'PAYMENT_REJECTED') {
        throw new UnauthorizedException('Payment verification rejected. Please contact administrator.');
      }
      if (user.employee.status !== 'ACTIVE') {
        throw new UnauthorizedException('Employee account is no longer active.');
      }
      if (user.employee.mobileLoginEnabled === false) {
        throw new UnauthorizedException('Mobile login is disabled for this employee.');
      }
      if (user.customer && !user.customer.isActive) {
        throw new UnauthorizedException('Your company account is suspended.');
      }
    } else if (userRole === 'CUSTOMER' || userRole === 'CUSTOMER_ADMIN') {
      if (!user.isActive) {
        throw new ForbiddenException({
          statusCode: 403,
          message: 'Your customer account has been deactivated.',
          code: 'ACCOUNT_DEACTIVATED',
          error: 'Unauthorized',
        });
      }
      const customerRecord =
        user.customer ||
        (user.customerId
          ? await this.prisma.customer.findUnique({ where: { id: user.customerId } })
          : null);
      if (
        customerRecord &&
        (customerRecord.deletedAt ||
          (customerRecord as any).isDeleted ||
          (customerRecord as any).permanentlyDeletedAt)
      ) {
        throw new ForbiddenException({
          statusCode: 403,
          message: 'Your account has been deleted or deactivated. Please contact the administrator for assistance.',
          code: 'CUSTOMER_ACCOUNT_DELETED',
          error: 'Forbidden',
        });
      }
      if (customerRecord && !customerRecord.isActive) {
        throw new ForbiddenException({
          statusCode: 403,
          message: 'Your customer workspace has been suspended. Please contact support.',
          code: 'WORKSPACE_SUSPENDED',
          error: 'Unauthorized',
        });
      }
    }

    const rawRoles = isEmployeeRole
      ? ['EMPLOYEE', RoleType.CUSTOM]
      : user.userRoles.map((ur) => ur.role?.type || ur.role?.name).filter(Boolean);

    const roles = Array.from(new Set([userRole, userRoleType, ...rawRoles]));

    const primaryRole = user.userRoles?.[0]?.role;
    const roleId = primaryRole?.id || (user.userRoles?.[0]?.roleId ?? null);

    let effectiveCustomerId = user.customerId || user.customer?.id || user.employee?.customerId || null;
    if (!effectiveCustomerId && userRole !== 'SUPER_ADMIN') {
      const cust = await this.prisma.customer.findFirst({
        where: {
          OR: [
            { users: { some: { id: user.id } } },
            ...(user.email ? [{ email: user.email }] : []),
            ...(user.phone ? [{ phone: user.phone }] : []),
          ],
          deletedAt: null,
          isActive: true,
        },
        select: { id: true, name: true },
      });
      if (cust) {
        effectiveCustomerId = cust.id;
        if (!user.customer) {
          (user as any).customer = cust;
        }
      }
    }

    if (effectiveCustomerId && !user.customerId && userRole !== 'SUPER_ADMIN') {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { customerId: effectiveCustomerId },
      }).catch(() => null);
      user.customerId = effectiveCustomerId;
    }

    if (crmApp) {
      if (this.isFieldSalesEmployee(user)) {
        throw new ForbiddenException('Field Sales Executive accounts must use the QB Suite Visitor App. Access to the CRM mobile app is not permitted.');
      }
      await assertCrmAppEmployee(this.prisma, user);
    }


    const tokens = await this.generateTokens(
      user.id,
      effectiveCustomerId,
      user.email,
      userRole,
      userRoleType,
      roleId,
      { rememberMe: typeof emailOrDto === 'object' ? Boolean(emailOrDto?.rememberMe) : false },
    );

    this.emitAuthEvent('AUTH_LOGIN_SUCCESS', {
      userId: user.id,
      role: userRole,
      rememberMe: typeof emailOrDto === 'object' ? Boolean(emailOrDto?.rememberMe) : false,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
    });

    let emp: any = null;
    let employeeData: any = null;
    if (userRole === 'EMPLOYEE') {
      if (!user.employee || user.employee.status !== 'ACTIVE') {
        throw new UnauthorizedException('Employee account is no longer active.');
      }
      if (user.employee.mobileLoginEnabled === false) {
        throw new UnauthorizedException('Mobile login is disabled for this employee.');
      }
      emp = user.employee;
      const targetNumericId = emp.id || user.id;
      const qbCode = emp.employeeCode || this.qbIdGenerator.generateQBUserId(userRole, targetNumericId);
      const isCrmEligible = this.determineCrmEligibility(emp);
      employeeData = {
        id: emp.id,
        employeeId: qbCode,
        employeeCode: qbCode,
        firstName: emp.firstName || user.firstName,
        lastName: emp.lastName || user.lastName,
        email: emp.email || user.email,
        mobile: emp.phone || user.phone,
        phone: emp.phone || user.phone,
        branch: emp.branch || 'Head Office',
        office: emp.branch || 'Head Office',
        department: emp.department?.name || 'General',
        designation: emp.designation?.name || 'Staff',
        status: emp.status || 'ACTIVE',
        mobileLoginEnabled: emp.mobileLoginEnabled !== false,
        joiningDate: emp.joiningDate || user.createdAt,
        isCrmEligible,
        crmMobileAccess: isCrmEligible,
        crmCategory: this.crmCategoryFor(emp),
      };
    }

    const targetNumericId = userRole === 'EMPLOYEE'
      ? (emp?.id || user.id)
      : (userRole === 'TENANT_ADMIN' || userRole === 'CUSTOMER' ? (effectiveCustomerId || user.id) : user.id);
    const qbCode = this.qbIdGenerator.generateQBUserId(userRole, targetNumericId);

    const company = (user.customer?.companyName || user.customer?.name || '').trim();
    const rawLastName = (user.lastName || '').trim();
    const rawMiddleName = ((user as any).middleName || '').trim();
    const compLower = company.toLowerCase();
    const cleanUserLastName = (rawLastName.toLowerCase() === compLower || (compLower.length >= 3 && rawLastName.toLowerCase().endsWith(compLower))) ? '' : rawLastName;
    const personFullName = [user.firstName, rawMiddleName, cleanUserLastName].filter(Boolean).join(' ').trim();
    const customerCode = effectiveCustomerId ? `CUST-${String(effectiveCustomerId).padStart(4, '0')}` : null;

    const userData: any = {
      id: user.id,
      email: user.email,
      phone: user.phone || null,
      firstName: user.firstName,
      middleName: rawMiddleName || null,
      lastName: cleanUserLastName,
      fullName: personFullName || user.firstName,
      avatar: user.avatar || null,
      // Customer App never forces a temporary-password change (voluntary: Profile -> Change Password).
      mustChangePassword: ['CUSTOMER', 'CUSTOMER_ADMIN', 'TENANT_ADMIN'].includes(userRole) ? false : Boolean((user as any).mustChangePassword),
      role: userRole,
      roleId: roleId,
      roleType: userRoleType,
      roles: roles.length > 0 ? roles : [userRole],
      userId: qbCode,
      ...(userRole !== 'SUPER_ADMIN' && effectiveCustomerId && {
        customerId: effectiveCustomerId,
        customerCode: customerCode,
        customerName: personFullName || user.customer?.name || null,
        businessName: company || null,
        companyName: company || null,
      }),
    };

    if (employeeData) {
      userData.employeeId = qbCode;
      userData.employeeCode = qbCode;
      userData.employee = employeeData;
    }

    const rbacData = await this.resolveUserEffectivePermissions(user.id, user);
    userData.role = userRole;
    userData.effectiveRole = rbacData.role || userRole;
    userData.permissions = rbacData.permissions;
    userData.effectivePermissions = rbacData.effectivePermissions;
    userData.permissionKeys = rbacData.permissionKeys;
    userData.isCrmEligible = rbacData.isCrmEligible ?? false;
    userData.crmMobileAccess = rbacData.crmMobileAccess ?? false;
    userData.crmCategory = rbacData.crmCategory ?? 'NONE';

    const customerPayload = user.customer ? {
      id: user.customer.id,
      name: user.customer.name,
      companyName: user.customer.companyName,
      email: user.customer.email,
      phone: user.customer.phone,
    } : (effectiveCustomerId ? { id: effectiveCustomerId, name: userData.customerName, email: user.email } : undefined);

    return {
      success: true,
      data: {
        user: userData,
        tokens,
        ...(customerPayload ? { customer: customerPayload } : {}),
      },
      user: userData,
      tokens,
      ...(customerPayload ? { customer: customerPayload } : {}),
    };
  }

  /** Returns the employee already linked to the authenticated user. */
  private async ensureEmployee(user: any): Promise<any> {
    if (user.employee) {
      return user.employee;
    }
    throw new UnauthorizedException(
      'Your employee account is inactive or has been deleted. Please contact your administrator.',
    );
  }

  async refreshToken(dto: RefreshTokenDto, crmApp = false, _companyAdminApp = false) {
    const rawToken = (dto.refreshToken || '').trim();
    if (!rawToken) {
      this.emitAuthEvent('AUTH_REFRESH_FAILED', { reason: 'MISSING_REFRESH_TOKEN' });
      throw new UnauthorizedException('Refresh token is required');
    }

    const tokenDigest = crypto.createHash('sha256').update(rawToken).digest('hex');
    const cachedGrace = this.refreshGraceCache.get(tokenDigest);
    if (cachedGrace && cachedGrace.expiresAt > Date.now()) {
      this.emitAuthEvent('AUTH_REFRESH_SUCCESS', {
        userId: cachedGrace.response?.user?.id,
        graceReuse: true,
        sessionId: tokenDigest.slice(0, 12),
      });
      return cachedGrace.response;
    }
    if (cachedGrace) {
      this.refreshGraceCache.delete(tokenDigest);
    }

    const rawRefreshSecret =
      this.configService.get('JWT_REFRESH_SECRET') ||
      process.env.JWT_REFRESH_SECRET ||
      'quikboom_super_secret_jwt_refresh_key_2026';
    const rawAccessSecret =
      this.configService.get('JWT_SECRET') ||
      process.env.JWT_SECRET ||
      'quikboom_super_secret_jwt_access_key_2026';

    const candidateSecrets = Array.from(
      new Set(
        [
          rawRefreshSecret,
          rawAccessSecret,
          'quikboom_jwt_refresh_secret_key_9281734918',
          'quikboom_super_secret_jwt_refresh_key_2026',
          'quikboom_jwt_secret_development_key_3847291847',
          'quikboom_super_secret_jwt_access_key_2026',
          'quikboom_production_secure_token_secret_key_3847291847',
        ]
          .map((s) => (s ? s.replace(/^["']|["']$/g, '').trim() : ''))
          .filter((s): s is string => Boolean(s && s.length > 0)),
      ),
    );

    let payload: any = null;
    for (const sec of candidateSecrets) {
      try {
        payload = this.jwtService.verify(rawToken, { secret: sec });
        break;
      } catch (err: any) {
        // continue checking candidate secrets
      }
    }

    if (!payload) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const userId = Number(payload.sub ?? payload.id ?? payload.userId);
    if (!userId || isNaN(userId)) {
      throw new UnauthorizedException('Invalid refresh token payload');
    }

    const existingToken = await this.prisma.refreshToken.findUnique({
      where: { token: rawToken },
      include: {
        user: {
          include: {
            userRoles: {
              include: {
                role: true,
              },
            },
            employee: true,
            customer: true,
          },
        },
      },
    });

    if (existingToken && (existingToken.isRevoked || existingToken.expiresAt < new Date())) {
      this.emitAuthEvent(existingToken.isRevoked ? 'AUTH_SESSION_REVOKED' : 'AUTH_SESSION_EXPIRED', {
        userId,
        sessionId: tokenDigest.slice(0, 12),
        reason: existingToken.isRevoked ? 'REFRESH_TOKEN_REVOKED' : 'REFRESH_TOKEN_EXPIRED',
      });
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const user =
      existingToken?.user ||
      (await this.prisma.user.findUnique({
        where: { id: userId },
        include: {
          userRoles: {
            include: {
              role: true,
            },
          },
          employee: true,
          customer: true,
        },
      }));

    if (!user) {
      throw new UnauthorizedException('Account is inactive, suspended, or does not exist.');
    }

    const isCustomerDeleted =
      Boolean(
        (user.customer &&
          (user.customer.deletedAt ||
            (user.customer as any).isDeleted ||
            (user.customer as any).permanentlyDeletedAt)) ||
          (user.deletedAt && user.customerId && !user.employee),
      ) || (await isUserOfDeletedCustomer(this.prisma, user));
    if (isCustomerDeleted) {
      if (existingToken) {
        await this.prisma.refreshToken.update({
          where: { id: existingToken.id },
          data: { isRevoked: true },
        }).catch(() => null);
      }
      await this.prisma.refreshToken?.updateMany?.({
        where: { userId: user.id, isRevoked: false },
        data: { isRevoked: true },
      }).catch(() => null);
      throw new ForbiddenException({
        statusCode: 403,
        message: 'Your account has been deleted or deactivated. Please contact the administrator for assistance.',
        code: 'CUSTOMER_ACCOUNT_DELETED',
        error: 'Forbidden',
      });
    }

    if (user.deletedAt) {
      throw new UnauthorizedException('Account is inactive, suspended, or does not exist.');
    }

    if (user.customer && user.customer.isActive === false) {
      if (existingToken) {
        await this.prisma.refreshToken.update({
          where: { id: existingToken.id },
          data: { isRevoked: true },
        }).catch(() => null);
      }
      throw new UnauthorizedException({
        statusCode: 401,
        message: 'Customer account is inactive or no longer available.',
        code: 'ACCOUNT_DISABLED',
      });
    }

    if (!user.isActive) {
      throw new UnauthorizedException('Account is inactive, suspended, or does not exist.');
    }

    try {
      await assertCustomerLeadWon(this.prisma, user);
    } catch (err) {
      if (existingToken) {
        await this.prisma.refreshToken.update({
          where: { id: existingToken.id },
          data: { isRevoked: true },
        }).catch(() => null);
      }
      await this.prisma.refreshToken?.updateMany?.({
        where: { userId: user.id, isRevoked: false },
        data: { isRevoked: true },
      }).catch(() => null);
      throw err;
    }

    const isSuperAdminRole = (user as any).userRoles?.some((ur: any) => {
      const type = ur.role?.type ? String(ur.role.type).toUpperCase() : '';
      const name = ur.role?.name ? String(ur.role.name).toUpperCase().replace(/[\s_]+/g, '') : '';
      return type === RoleType.SUPER_ADMIN || name === 'SUPERADMIN' || name === 'SUPERADMINISTRATOR';
    });

    const isCustomerAdminRole =
      !isSuperAdminRole &&
      (user as any).userRoles?.some((ur: any) => {
        const type = ur.role?.type ? String(ur.role.type).toUpperCase() : '';
        const name = ur.role?.name ? String(ur.role.name).toUpperCase().replace(/[\s_]+/g, '') : '';
        return (
          type === RoleType.CUSTOMER_ADMIN ||
          name.includes('CUSTOMERADMIN') ||
          name.includes('CUSTOMERADMINISTRATOR')
        );
      });

    const isTenantAdminRole =
      !isSuperAdminRole &&
      !isCustomerAdminRole &&
      (user as any).userRoles?.some((ur: any) => {
        const type = ur.role?.type ? String(ur.role.type).toUpperCase() : '';
        const name = ur.role?.name ? String(ur.role.name).toUpperCase().replace(/[\s_]+/g, '') : '';
        return (
          type === RoleType.TENANT_ADMIN ||
          name.includes('TENANTADMIN')
        );
      });

    const payloadRole = payload.role ? String(payload.role).toUpperCase() : '';
    const isEmployeeRoleCheck =
      payloadRole === 'EMPLOYEE' ||
      (payload.roleType === RoleType.CUSTOM && Boolean((user as any).employee)) ||
      Boolean((user as any).employee) ||
      (user as any).userRoles?.some((ur: any) => {
        const type = ur.role?.type ? String(ur.role.type).toUpperCase() : '';
        const name = ur.role?.name ? String(ur.role.name).toUpperCase().replace(/[\s_]+/g, '') : '';
        return (
          type === RoleType.SALES_EXECUTIVE ||
          type === RoleType.SALES_MANAGER ||
          type === RoleType.SUPPORT_AGENT ||
          name.includes('EMPLOYEE') ||
          name.includes('STAFF')
        );
      });

    const isEmployeeRole = !isSuperAdminRole && !isCustomerAdminRole && !isTenantAdminRole && isEmployeeRoleCheck;

    // A User row linked to an employee is an employee credential even if an old
    // token carries a different role claim. Employee deletion disables this row;
    // checking the relation here makes all authenticated APIs fail closed.
    if ((user as any).employee && (
      !(user as any).employee.userId ||
      Number((user as any).employee.userId) !== Number(user.id) ||
      (user as any).employee.status !== 'ACTIVE' ||
      (user as any).employee.mobileLoginEnabled === false
    )) {
      throw new UnauthorizedException('Your employee account is inactive or has been deleted. Please contact your administrator.');
    }

    if (isEmployeeRole || Boolean((user as any).employee)) {
      const empStatus = (user as any).employee?.status || 'ACTIVE';
      if (!(user as any).employee || Number((user as any).employee.userId) !== Number(user.id) || empStatus !== 'ACTIVE' || (user as any).employee.mobileLoginEnabled === false) {
        if (existingToken) {
          await this.prisma.refreshToken.update({
            where: { id: existingToken.id },
            data: { isRevoked: true },
          }).catch(() => null);
        }
        throw new UnauthorizedException('Employee account is inactive or no longer exists.');
      }
    }

    if (existingToken) {
      await this.prisma.refreshToken.update({
        where: { id: existingToken.id },
        data: { isRevoked: true },
      });
    }

    let resolvedRole: string;
    let resolvedRoleType: string;
    if (isSuperAdminRole) {
      resolvedRole = 'SUPER_ADMIN';
      resolvedRoleType = RoleType.SUPER_ADMIN;
    } else if (isCustomerAdminRole) {
      resolvedRole = 'CUSTOMER_ADMIN';
      resolvedRoleType = RoleType.CUSTOMER_ADMIN;
    } else if (isTenantAdminRole) {
      resolvedRole = 'TENANT_ADMIN';
      resolvedRoleType = RoleType.TENANT_ADMIN;
    } else if (isEmployeeRole) {
      resolvedRole = 'EMPLOYEE';
      resolvedRoleType = RoleType.CUSTOM;
    } else {
      resolvedRole = 'CUSTOMER';
      resolvedRoleType = RoleType.CUSTOM;
    }

    const primaryRole = (user as any).userRoles?.[0]?.role;
    const roleId = primaryRole?.id || ((user as any).userRoles?.[0]?.roleId ?? null);

    if (crmApp) {
      if (this.isFieldSalesEmployee(user)) {
        throw new ForbiddenException('Field Sales Executive accounts must use the QB Suite Visitor App. Access to the CRM mobile app is not permitted.');
      }
      await assertCrmAppEmployee(this.prisma, user);
    }

    const rememberMe = Boolean(payload?.rememberMe);
    const tokens = await this.generateTokens(
      user.id,
      user.customerId,
      user.email,
      resolvedRole,
      resolvedRoleType,
      roleId,
      { rememberMe },
    );

    const refreshResponse = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      tokens,
      user: {
        id: user.id,
        email: user.email,
        customerId: user.customerId,
        role: resolvedRole,
        roleType: resolvedRoleType,
      },
    };

    // 15-second grace window so concurrent/retried refresh calls with the same token
    // receive the newly rotated pair instead of triggering a false-positive logout.
    this.refreshGraceCache.set(tokenDigest, {
      response: refreshResponse,
      expiresAt: Date.now() + 15000,
    });
    if (this.refreshGraceCache.size > 500) {
      const now = Date.now();
      for (const [k, v] of this.refreshGraceCache.entries()) {
        if (v.expiresAt <= now) this.refreshGraceCache.delete(k);
      }
    }

    this.emitAuthEvent('AUTH_REFRESH_SUCCESS', {
      userId: user.id,
      role: resolvedRole,
      rememberMe,
      sessionId: tokenDigest.slice(0, 12),
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
    });

    return refreshResponse;
  }

  async forgotPassword(dto: ForgotPasswordDto) {
    return this.sendEmailOtp({ email: dto.email });
  }

  private customerPasswordResetSecret(): string {
    const secret = this.configService.get<string>('JWT_SECRET') || this.configService.get<string>('ENCRYPTION_KEY');
    if (!secret || secret.length < 32) {
      throw new Error('A 32-character JWT_SECRET or ENCRYPTION_KEY is required for password reset security');
    }
    return secret;
  }

  private customerResetDigest(value: string, purpose: string, userId: number): string {
    return crypto.createHmac('sha256', this.customerPasswordResetSecret()).update(`${purpose}:${userId}:${value}`).digest('hex');
  }

  private timingSafeDigestMatch(actual: string | null | undefined, expected: string): boolean {
    if (!actual || !/^[a-f0-9]{64}$/i.test(actual)) return false;
    return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
  }

  /**
   * A converted customer can have no User.phone (the number was already taken by another user),
   * so mobile login also has to look at Customer.phone. A different account than the one already
   * resolved is only chosen when its password matches.
   */
  private async resolveCustomerPhoneAccount(user: any, phoneDigits: string, password: string) {
    if (user && (await bcrypt.compare(password, user.passwordHash))) return user;
    const candidates: any[] =
      (await this.prisma.user.findMany?.({
        where: {
          deletedAt: null,
          employee: { is: null },
          customer: { phone: { in: this.customerPhoneVariants(phoneDigits) } },
        },
        include: {
          customer: true,
          employee: { include: { department: true, designation: true } },
          userRoles: { include: { role: true } },
        },
        take: 5,
      })) || [];
    const matches: any[] = [];
    for (const candidate of candidates) {
      if (await bcrypt.compare(password, candidate.passwordHash)) matches.push(candidate);
    }
    if (matches.length === 1) return matches[0];
    return user || (candidates.length === 1 ? candidates[0] : null);
  }

  private customerPhoneVariants(phoneDigits: string): string[] {
    const last10 = phoneDigits.slice(-10);
    return [last10, `91${last10}`, `+91${last10}`, `+91 ${last10}`];
  }

  /** Tells "no such customer" apart from "customer exists but has no app login". */
  private async customerLoginMissingException(identifier: string) {
    const digits = identifier.replace(/\D/g, '');
    const contact = identifier.includes('@')
      ? { email: { equals: identifier, mode: 'insensitive' as const } }
      : digits.length >= 10
        ? { phone: { in: this.customerPhoneVariants(digits) } }
        : null;
    const customer = contact
      ? await this.prisma.customer?.findFirst?.({ where: { ...contact, deletedAt: null }, select: { id: true } })
      : null;
    return new UnauthorizedException({
      statusCode: 401,
      message: customer
        ? 'App login has not been set up for this customer yet. Please contact your administrator.'
        : 'No customer account was found for this email or mobile number.',
      code: customer ? 'CUSTOMER_LOGIN_NOT_SET_UP' : 'CUSTOMER_ACCOUNT_NOT_FOUND',
      error: 'Unauthorized',
    });
  }

  private async findResetCustomer(identifier: string) {
    const raw = (identifier || '').trim();
    if (!raw) return null;

    const normalizedEmail = raw.toLowerCase();
    const digits = raw.replace(/\D/g, '');
    const isEmailInput = raw.includes('@');

    let where: any;
    if (isEmailInput) {
      where = { email: { equals: normalizedEmail, mode: 'insensitive' }, isActive: true, deletedAt: null };
    } else if (digits.length >= 10) {
      const last10 = digits.slice(-10);
      const phoneVariants = Array.from(new Set([raw, digits, last10, `91${last10}`, `+91${last10}`]));
      where = {
        OR: [
          ...phoneVariants.map((p) => ({ phone: p })),
          ...phoneVariants.map((p) => ({ customer: { phone: p } })),
        ],
        isActive: true,
        deletedAt: null,
      };
    } else {
      where = { email: { equals: normalizedEmail, mode: 'insensitive' }, isActive: true, deletedAt: null };
    }

    const user = await this.prisma.user.findFirst({
      where,
      include: { customer: true, employee: true },
    });
    if (!user || !user.customerId || !user.customer || user.employee) return null;
    return user;
  }

  /** The template an administrator assigned to this event; see WHATSAPP_EVENT_KEYS. */
  private async resolveWhatsAppResetTemplate(eventType: 'OTP' | 'SUCCESS') {
    const eventKey =
      eventType === 'OTP' ? WHATSAPP_EVENT_KEYS.PASSWORD_RESET_OTP : WHATSAPP_EVENT_KEYS.PASSWORD_RESET_SUCCESS;
    // Not filtered by the recipient's company: these are platform templates. An OTP may only
    // use Meta's AUTHENTICATION category, which does not allow custom links or wording.
    const find = (extra: any) =>
      (this.prisma as any).metaTemplate?.findFirst({
        where: {
          key: eventKey,
          deletedAt: null,
          isLocalActive: true,
          ...(eventType === 'OTP' ? { category: 'AUTHENTICATION' } : {}),
          ...extra,
        },
        orderBy: { updatedAt: 'desc' },
      });
    // An unapproved assignment is still returned so the delivery log can say why it was blocked.
    const template = (await find({ status: 'APPROVED' })) || (await find({}));
    return {
      templateName: (template?.templateName || eventKey) as string,
      language: (template?.language || undefined) as string | undefined,
      dbTemplate: (template || null) as any,
    };
  }

  private buildWhatsAppOtpMetadata(otp: string, dbTemplate: any) {
    const components: any[] = [];
    const tplComponents = Array.isArray(dbTemplate?.components) ? dbTemplate.components : null;

    if (tplComponents) {
      const bodyComp = tplComponents.find((c: any) => String(c?.type || '').toUpperCase() === 'BODY');
      if (!bodyComp || /\{\{\d+\}\}/.test(String(bodyComp.text || '{{1}}'))) {
        components.push({
          type: 'body',
          parameters: [{ type: 'text', text: otp }],
        });
      }
      const buttonsComp = tplComponents.find((c: any) => String(c?.type || '').toUpperCase() === 'BUTTONS');
      const buttons = Array.isArray(buttonsComp?.buttons) ? buttonsComp.buttons : [];
      buttons.forEach((btn: any, idx: number) => {
        const bType = String(btn?.type || '').toUpperCase();
        if (bType === 'OTP' || bType === 'URL' || bType === 'COPY_CODE') {
          components.push({
            type: 'button',
            sub_type: bType === 'COPY_CODE' ? 'copy_code' : 'url',
            index: String(idx),
            parameters: [{ type: 'text', text: otp }],
          });
        }
      });
    } else {
      components.push(
        { type: 'body', parameters: [{ type: 'text', text: otp }] },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: otp }] },
      );
    }

    return components.length > 0 ? { components } : undefined;
  }

  private async recordPasswordResetDelivery(params: {
    customerId: number;
    userId: number;
    resetRequestId: string;
    eventType: 'OTP' | 'SUCCESS';
    channel: 'EMAIL' | 'WHATSAPP';
    recipient: string;
    templateName: string;
    providerMessageId?: string | null;
    acceptanceStatus: 'PROVIDER_ACCEPTED' | 'FAILED' | 'PENDING_APPROVED_TEMPLATE';
    deliveryStatus?: string;
    failureReason?: string | null;
  }) {
    if (!(this.prisma as any).customerPasswordResetDelivery?.create) return;
    try {
      await (this.prisma as any).customerPasswordResetDelivery.create({
        data: {
          customerId: params.customerId,
          userId: params.userId,
          resetRequestId: params.resetRequestId,
          eventType: params.eventType,
          channel: params.channel,
          recipient: params.recipient,
          templateName: params.templateName,
          providerMessageId: params.providerMessageId || null,
          acceptanceStatus: params.acceptanceStatus,
          deliveryStatus: params.deliveryStatus || null,
          failureReason: params.failureReason || null,
        },
      });
    } catch (err: any) {
      this.logger.warn(`[RESET_DELIVERY_LOG_SKIP] ${err?.message}`);
    }
  }

  private async deliverCustomerReset(
    email: string | undefined,
    phone: string | undefined,
    templateEmail: string,
    variables: Record<string, string>,
    user: any,
    eventType: 'OTP' | 'SUCCESS' = variables.otp ? 'OTP' : 'SUCCESS',
  ) {
    const resetRequestId = crypto.randomUUID();
    const resolvedWhatsapp = await this.resolveWhatsAppResetTemplate(eventType);

    const assigned = resolvedWhatsapp.dbTemplate;
    const rejection = assigned?.rejectionReason || assigned?.rejectedReason;
    const whatsappBlockedReason = !assigned
      ? `No WhatsApp template is assigned to ${resolvedWhatsapp.templateName}. Assign one in Admin → Meta Templates.`
      : assigned.status !== 'APPROVED'
        ? `WhatsApp template "${resolvedWhatsapp.templateName}" is ${assigned.status}${rejection ? ` (${rejection})` : ''}.`
        : null;

    const whatsappBodyParams: Array<{ type: 'text'; text: string }> =
      eventType === 'SUCCESS' && Array.isArray(resolvedWhatsapp.dbTemplate?.components)
        ? (() => {
            const body = resolvedWhatsapp.dbTemplate.components.find(
              (c: any) => String(c?.type || '').toUpperCase() === 'BODY',
            );
            const matches = String(body?.text || '').match(/\{\{\d+\}\}/g) || [];
            return matches.length > 0
              ? [{ type: 'text' as const, text: variables.customerName || variables.userName || 'Customer' }]
              : [];
          })()
        : [];

    const [emailResult, whatsappResult] = await Promise.allSettled([
      email && this.emailService
        ? this.emailService.sendTemplateEmail(
            templateEmail,
            email,
            variables,
            { recordType: 'CUSTOMER_PASSWORD_RESET', recordId: user.id },
            user,
          )
        : Promise.reject(new Error('Email delivery is not configured')),
      whatsappBlockedReason
        ? Promise.resolve({
            success: false,
            pendingTemplateApproval: true,
            reason: 'PENDING_APPROVED_TEMPLATE',
            message: whatsappBlockedReason,
          })
        : phone && this.whatsappService
          ? this.whatsappService.sendTemplate(
              phone,
              resolvedWhatsapp.templateName,
              whatsappBodyParams,
              resolvedWhatsapp.language,
              undefined,
              undefined,
              // sendTemplate looks the template up within this company.
              resolvedWhatsapp.dbTemplate?.customerId ?? user.customerId,
              user.id,
              variables.otp
                ? this.buildWhatsAppOtpMetadata(variables.otp, resolvedWhatsapp.dbTemplate)
                : undefined,
            )
          : Promise.reject(
              new Error(phone ? 'WhatsApp delivery is not configured' : 'No registered WhatsApp number'),
            ),
    ]);

    const parseStatus = (result: PromiseSettledResult<any>) => {
      if (result.status === 'fulfilled') {
        if (result.value?.pendingTemplateApproval) {
          return {
            status: 'PENDING_APPROVED_TEMPLATE' as const,
            messageId: null,
            message: result.value.message,
          };
        }
        if (result.value?.success === true && (result.value?.messageId || result.value?.providerMessageId)) {
          return {
            status: 'PROVIDER_ACCEPTED' as const,
            messageId: result.value.messageId || result.value.providerMessageId,
            message: null,
          };
        }
        return {
          status: 'FAILED' as const,
          messageId: null,
          message:
            result.value?.message ||
            result.value?.metaErrorMessage ||
            result.value?.error ||
            'Provider did not accept message',
        };
      }
      return {
        status: 'FAILED' as const,
        messageId: null,
        message: result.reason?.message || 'Delivery failed',
      };
    };

    const emailStatus = parseStatus(emailResult);
    const whatsappStatus = parseStatus(whatsappResult);

    await Promise.all([
      this.recordPasswordResetDelivery({
        customerId: user.customerId,
        userId: user.id,
        resetRequestId,
        eventType,
        channel: 'EMAIL',
        recipient: email || 'N/A',
        templateName: templateEmail,
        providerMessageId: emailStatus.messageId,
        acceptanceStatus: emailStatus.status,
        deliveryStatus: emailStatus.status === 'PROVIDER_ACCEPTED' ? 'ACCEPTED' : 'FAILED',
        failureReason: emailStatus.message,
      }),
      this.recordPasswordResetDelivery({
        customerId: user.customerId,
        userId: user.id,
        resetRequestId,
        eventType,
        channel: 'WHATSAPP',
        recipient: phone || 'N/A',
        templateName: resolvedWhatsapp.templateName,
        providerMessageId: whatsappStatus.messageId,
        acceptanceStatus: whatsappStatus.status,
        deliveryStatus:
          whatsappStatus.status === 'PROVIDER_ACCEPTED'
            ? 'ACCEPTED'
            : whatsappStatus.status === 'PENDING_APPROVED_TEMPLATE'
              ? 'REJECTED'
              : 'FAILED',
        failureReason: whatsappStatus.message,
      }),
    ]);

    const accepted = [emailStatus.status, whatsappStatus.status].filter(
      (value) => value === 'PROVIDER_ACCEPTED',
    ).length;

    return {
      resetRequestId,
      email: emailStatus,
      whatsapp: whatsappStatus,
      overall: accepted === 2 ? 'BOTH_ACCEPTED' : accepted === 1 ? 'PARTIAL' : 'FAILED',
    };
  }

  async requestCustomerPasswordReset(dto: CustomerPasswordResetRequestDto) {
    const user = await this.findResetCustomer(dto.email);
    if (!user) return { success: true, message: 'If the account is eligible, reset instructions will be sent.' };
    const now = new Date();
    const lastSentAt = user.customerPasswordResetOtpLastSentAt;
    const elapsed = lastSentAt ? now.getTime() - new Date(lastSentAt).getTime() : 60_000;
    if (elapsed < 60_000) throw new BadRequestException(`Please wait ${Math.ceil((60_000 - elapsed) / 1000)} seconds before requesting another code.`);

    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = this.customerResetDigest(otp, 'customer-password-reset-otp', user.id);
    const claimed = await this.prisma.user.updateMany({
      where: { id: user.id, customerPasswordResetOtpLastSentAt: lastSentAt },
      data: {
        customerPasswordResetOtpHash: otpHash,
        customerPasswordResetOtpExpiresAt: new Date(now.getTime() + 10 * 60_000),
        customerPasswordResetOtpAttempts: 0,
        customerPasswordResetOtpLastSentAt: now,
        customerPasswordResetAuthHash: null,
        customerPasswordResetAuthExpiresAt: null,
      },
    });
    if (!claimed.count) throw new BadRequestException('A reset request is already in progress. Please try again shortly.');

    const fullName = `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.customer?.name || 'Customer';
    const registeredPhone = (user.phone || user.customer?.phone || '').trim() || undefined;
    const variables = { otp, customerName: fullName, userName: fullName, companyName: 'QUIKBOOM' };
    const delivery = await this.deliverCustomerReset(
      user.email,
      registeredPhone,
      'CUSTOMER_PASSWORD_RESET_OTP',
      variables,
      user,
      'OTP',
    );
    return {
      success: delivery.overall !== 'FAILED',
      resetRequestId: delivery.resetRequestId,
      message:
        delivery.overall === 'BOTH_ACCEPTED'
          ? 'Reset code accepted by both delivery providers.'
          : delivery.overall === 'PARTIAL'
            ? 'Reset code delivery was partial. Use resend after 60 seconds if needed.'
            : 'Reset code could not be delivered. Use resend after 60 seconds.',
      delivery,
      expiresInSeconds: 600,
      resendAfterSeconds: 60,
    };
  }

  async verifyCustomerPasswordResetOtp(dto: CustomerPasswordResetVerifyDto) {
    const user = await this.findResetCustomer(dto.email);
    const now = new Date();
    if (!user || !user.customerPasswordResetOtpHash || !user.customerPasswordResetOtpExpiresAt || new Date(user.customerPasswordResetOtpExpiresAt) <= now) {
      if (user?.customerPasswordResetOtpHash) await this.prisma.user.updateMany({ where: { id: user.id }, data: { customerPasswordResetOtpHash: null, customerPasswordResetOtpExpiresAt: null, customerPasswordResetOtpAttempts: 0 } });
      throw new BadRequestException('Invalid or expired reset code. Request a new code.');
    }
    if (user.customerPasswordResetOtpAttempts >= 5) {
      await this.prisma.user.updateMany({
        where: { id: user.id, customerPasswordResetOtpHash: user.customerPasswordResetOtpHash },
        data: { customerPasswordResetOtpHash: null, customerPasswordResetOtpExpiresAt: null },
      });
      throw new BadRequestException('Too many incorrect attempts. Request a new code.');
    }
    const expected = this.customerResetDigest(dto.otp, 'customer-password-reset-otp', user.id);
    if (!this.timingSafeDigestMatch(user.customerPasswordResetOtpHash, expected)) {
      const result = await this.prisma.user.updateMany({
        where: { id: user.id, customerPasswordResetOtpHash: user.customerPasswordResetOtpHash, customerPasswordResetOtpAttempts: { lt: 5 } },
        data: {
          customerPasswordResetOtpAttempts: { increment: 1 },
          ...(user.customerPasswordResetOtpAttempts >= 4 ? { customerPasswordResetOtpHash: null, customerPasswordResetOtpExpiresAt: null } : {}),
        },
      });
      await this.prisma.user.updateMany({
        where: { id: user.id, customerPasswordResetOtpAttempts: { gte: 5 } },
        data: { customerPasswordResetOtpHash: null, customerPasswordResetOtpExpiresAt: null },
      });
      const attemptsRemaining = 4 - user.customerPasswordResetOtpAttempts;
      throw new BadRequestException(!result.count || attemptsRemaining <= 0 ? 'Too many incorrect attempts. Request a new code.' : 'Invalid reset code.');
    }
    const resetAuthorization = crypto.randomBytes(32).toString('base64url');
    const updated = await this.prisma.user.updateMany({
      where: { id: user.id, customerPasswordResetOtpHash: user.customerPasswordResetOtpHash, customerPasswordResetOtpExpiresAt: { gt: now }, customerPasswordResetOtpAttempts: { lt: 5 } },
      data: { customerPasswordResetOtpHash: null, customerPasswordResetOtpExpiresAt: null, customerPasswordResetOtpAttempts: 0, customerPasswordResetAuthHash: this.customerResetDigest(resetAuthorization, 'customer-password-reset-auth', user.id), customerPasswordResetAuthExpiresAt: new Date(now.getTime() + 10 * 60_000) },
    });
    if (!updated.count) throw new BadRequestException('Invalid or expired reset code. Request a new code.');
    return { success: true, resetAuthorization, expiresInSeconds: 600 };
  }

  async completeCustomerPasswordReset(dto: CustomerPasswordResetCompleteDto) {
    const user = await this.findResetCustomer(dto.email);
    const now = new Date();
    if (!user || !user.customerPasswordResetAuthHash || !user.customerPasswordResetAuthExpiresAt || new Date(user.customerPasswordResetAuthExpiresAt) <= now) {
      throw new BadRequestException('Reset authorization is invalid or expired. Verify a new code.');
    }
    const authHash = this.customerResetDigest(dto.resetAuthorization, 'customer-password-reset-auth', user.id);
    if (!this.timingSafeDigestMatch(user.customerPasswordResetAuthHash, authHash)) throw new BadRequestException('Reset authorization is invalid or expired. Verify a new code.');
    const passwordHash = await bcrypt.hash(dto.newPassword, 10);
    const updated = await this.prisma.user.updateMany({
      where: { id: user.id, customerPasswordResetAuthHash: user.customerPasswordResetAuthHash, customerPasswordResetAuthExpiresAt: { gt: now } },
      data: { passwordHash, isVerified: true, mustChangePassword: false, customerPasswordResetOtpHash: null, customerPasswordResetOtpExpiresAt: null, customerPasswordResetOtpAttempts: 0, customerPasswordResetAuthHash: null, customerPasswordResetAuthExpiresAt: null },
    });
    if (!updated.count) throw new BadRequestException('Reset authorization has already been used or expired.');
    const fullName = `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.customer?.name || 'Customer';
    const registeredPhone = (user.phone || user.customer?.phone || '').trim() || undefined;
    const delivery = await this.deliverCustomerReset(
      user.email,
      registeredPhone,
      'CUSTOMER_PASSWORD_RESET_SUCCESS',
      { customerName: fullName, userName: fullName, companyName: 'QUIKBOOM' },
      user,
      'SUCCESS',
    );
    return {
      success: true,
      resetRequestId: delivery.resetRequestId,
      message: 'Password reset successfully.',
      notifications: delivery,
    };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const user = await this.prisma.user.findFirst({
      where: {
        otpCode: dto.token,
        otpExpiresAt: { gte: new Date() },
      },
    });

    if (!user) {
      throw new BadRequestException('Invalid or expired reset token');
    }

    const hashedPassword = await bcrypt.hash(dto.newPassword, 10);
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: hashedPassword,
        isVerified: true,
        otpCode: null,
        otpExpiresAt: null,
      },
    });

    return { message: 'Password reset successfully' };
  }

  /**
   * Dispatches a 6-digit OTP to an Indian mobile number via MSG91.
   */
  async sendOtp(dto: SendOtpDto) {
    if (dto.email && !dto.mobile) {
      return this.sendEmailOtp({ email: dto.email });
    }

    const rawMobile = dto.mobile?.trim();
    if (!rawMobile) {
      throw new BadRequestException('Mobile number or email address is required');
    }

    const normalizedFullMobile = this.msg91Service.normalizeMobile(rawMobile);
    const tenDigit = this.msg91Service.extract10DigitMobile(rawMobile);
    const maskedMobile = this.msg91Service.maskMobile(rawMobile);

    // Look for existing user with 10-digit, 91+10-digit, or +91+10-digit phone
    const user = await this.prisma.user.findFirst({
      where: {
        OR: [
          { phone: tenDigit },
          { phone: `91${tenDigit}` },
          { phone: `+91${tenDigit}` },
        ],
        deletedAt: null,
      },
      include: { employee: true },
    });

    if (!user) {
      throw new BadRequestException('No account found matching this mobile number. Please check the number or register first.');
    }
    if (!user.isActive) {
      throw new ForbiddenException(user.employee
        ? 'Your employee account is inactive or has been deleted. Please contact your administrator.'
        : 'User account is deactivated. Please contact support.');
    }
    if (user.employee && (user.employee.userId !== user.id || user.employee.status !== 'ACTIVE' || !user.employee.mobileLoginEnabled)) {
      throw new ForbiddenException('Your employee account is inactive or has been deleted. Please contact your administrator.');
    }
    await assertCustomerLeadWon(this.prisma, user);

    // Resend cooldown check (60 seconds)
    if (user.otpLastSentAt) {
      const secondsSinceLastSent = (Date.now() - new Date(user.otpLastSentAt).getTime()) / 1000;
      if (secondsSinceLastSent < 60) {
        const remainingSeconds = Math.ceil(60 - secondsSinceLastSent);
        throw new BadRequestException(
          `Please wait ${remainingSeconds} seconds before requesting a new OTP.`,
        );
      }
    }

    // Generate cryptographically secure 6-digit OTP (crypto.randomInt is CSPRNG-backed)
    const otp = crypto.randomInt(100000, 1000000).toString();
    const expiryMinutes = parseInt(process.env.MSG91_OTP_EXPIRY || '10', 10) || 10;
    const expiresAt = new Date(Date.now() + expiryMinutes * 60 * 1000);

    // Update user record with OTP and reset attempt counter
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        otpCode: otp,
        otpExpiresAt: expiresAt,
        otpAttempts: 0,
        otpLastSentAt: new Date(),
      },
    });

    // Send through MSG91 service
    await this.msg91Service.sendOtp(normalizedFullMobile, otp);

    this.logger.log(`[AUTH_OTP_SENT] OTP dispatched to ${maskedMobile} for userId: ${user.id}`);

    return {
      statusCode: 200,
      success: true,
      message: 'OTP sent successfully to registered mobile number',
    };
  }

  /**
   * Verifies OTP code and logs the user in, issuing JWT tokens and roles.
   */
  async verifyOtp(dto: VerifyMobileOtpDto | VerifyOtpDto, crmApp = false, customerApp = false, _companyAdminApp = false) {
    if ((dto as any).email && !(dto as any).mobile) {
      return this.verifyEmailOtp(dto as any, crmApp);
    }

    const rawMobile = (dto as any).mobile?.trim();
    const otpCode = dto.otp?.trim();

    if (!rawMobile || !otpCode) {
      throw new BadRequestException('Mobile number and OTP code are required');
    }

    const tenDigit = this.msg91Service.extract10DigitMobile(rawMobile);
    const maskedMobile = this.msg91Service.maskMobile(rawMobile);

    const user = await this.prisma.user.findFirst({
      where: {
        OR: [
          { phone: tenDigit },
          { phone: `91${tenDigit}` },
          { phone: `+91${tenDigit}` },
        ],
      },
      include: {
        customer: true,
        employee: {
          include: {
            department: true,
            designation: true,
          },
        },
        userRoles: {
          include: {
            role: true,
          },
        },
      },
    });

    if (!user) {
      throw new BadRequestException('No account found matching this mobile number.');
    }

    if (
      (user.customer &&
        (user.customer.deletedAt ||
          (user.customer as any).isDeleted ||
          (user.customer as any).permanentlyDeletedAt)) ||
      (user.deletedAt && user.customerId && !user.employee) ||
      (await isUserOfDeletedCustomer(this.prisma, user))
    ) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'Your account has been deleted or deactivated. Please contact the administrator for assistance.',
        code: 'CUSTOMER_ACCOUNT_DELETED',
        error: 'Forbidden',
      });
    }
    if (user.deletedAt) {
      throw new BadRequestException('No account found matching this mobile number.');
    }

    if (!user.isActive) {
      throw new ForbiddenException(user.employee
        ? 'Your employee account is inactive or has been deleted. Please contact your administrator.'
        : 'User account is deactivated. Please contact support.');
    }
    if (user.customer && user.customer.isActive === false) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'Your customer workspace has been suspended. Please contact support.',
        code: 'WORKSPACE_SUSPENDED',
        error: 'Unauthorized',
      });
    }
    if (user.employee && (user.employee.userId !== user.id || user.employee.status !== 'ACTIVE' || !user.employee.mobileLoginEnabled)) {
      throw new ForbiddenException('Your employee account is inactive or has been deleted. Please contact your administrator.');
    }
    await assertCustomerLeadWon(this.prisma, user);

    // Check if OTP was generated
    if (!user.otpCode || !user.otpExpiresAt) {
      throw new BadRequestException('No active OTP request found. Please request a new OTP.');
    }

    // Check expiry
    if (new Date(user.otpExpiresAt) < new Date()) {
      throw new BadRequestException('OTP has expired. Please request a new OTP.');
    }

    // Check maximum attempts (5 max)
    if (user.otpAttempts >= 5) {
      // Invalidate OTP
      await this.prisma.user.update({
        where: { id: user.id },
        data: { otpCode: null, otpExpiresAt: null },
      });
      throw new BadRequestException('Maximum OTP verification attempts exceeded. Please request a new OTP.');
    }

    // Validate OTP match
    if (user.otpCode !== otpCode) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { otpAttempts: { increment: 1 } },
      });
      const remainingAttempts = 5 - (user.otpAttempts + 1);
      throw new BadRequestException(
        `Invalid OTP code. ${remainingAttempts > 0 ? `${remainingAttempts} attempt(s) remaining.` : 'Please request a new OTP.'}`,
      );
    }

    // Success: Clear OTP & mark phone verified
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        otpCode: null,
        otpExpiresAt: null,
        otpAttempts: 0,
        isPhoneVerified: true,
        isVerified: true,
      },
    });

    this.logger.log(`[AUTH_OTP_VERIFIED_SUCCESS] User ${user.id} logged in via mobile ${maskedMobile}`);

    if (crmApp) {
      if (this.isFieldSalesEmployee(user)) {
        throw new ForbiddenException('Field Sales Executive accounts must use the QB Suite Visitor App. Access to the CRM mobile app is not permitted.');
      }
      await assertCrmAppEmployee(this.prisma, user);
    }
    if (customerApp) {
      const origin = String(user.customer?.source || '').trim().toUpperCase();
      const fromMobileRegistration = origin === 'APP_REGISTRATION';
      const fromLead = user.customer?.leadId != null || origin.includes('LEAD');
      if (!user.customer || (!fromMobileRegistration && !fromLead) || user.employee) {
        throw new ForbiddenException(
          'This app is only for customers registered on mobile or created from a lead.',
        );
      }
    }

    // Resolve primary role
    const isEmployee = user.employee !== null;
    const isCustomerAdmin = user.userRoles.some(
      (ur) => ur.role.type === RoleType.CUSTOMER_ADMIN,
    );
    const isTenantAdmin = user.userRoles.some(
      (ur) => ur.role.type === RoleType.TENANT_ADMIN,
    );
    const hasSuperAdminRole = user.userRoles.some(
      (ur) => ur.role.type === RoleType.SUPER_ADMIN,
    );

    let userRole = 'CUSTOMER';
    if (hasSuperAdminRole) {
      userRole = 'SUPER_ADMIN';
    } else if (isCustomerAdmin) {
      userRole = 'CUSTOMER_ADMIN';
    } else if (isTenantAdmin) {
      userRole = 'TENANT_ADMIN';
    } else if (isEmployee) {
      userRole = 'EMPLOYEE';
    }

    const roles = isEmployee && !hasSuperAdminRole
      ? ['EMPLOYEE', RoleType.CUSTOM]
      : user.userRoles.map((ur) => ur.role.type);

    const tokens = await this.generateTokens(user.id, user.customerId, user.email);

    let emp: any = null;
    let employeeData: any = null;
    if (userRole === 'EMPLOYEE') {
      emp = await this.ensureEmployee(user);
      const targetNumericId = emp?.id || user.id;
      const qbCode = this.qbIdGenerator.generateQBUserId(userRole, targetNumericId);
      const isCrmEligible = this.determineCrmEligibility(emp);
      employeeData = {
        id: emp.id,
        employeeId: qbCode,
        employeeCode: qbCode,
        firstName: emp.firstName || user.firstName,
        lastName: emp.lastName || user.lastName,
        email: emp.email || user.email,
        mobile: emp.phone || user.phone,
        phone: emp.phone || user.phone,
        branch: emp.branch || 'Head Office',
        office: emp.branch || 'Head Office',
        department: emp.department?.name || 'General',
        designation: emp.designation?.name || 'Staff',
        status: emp.status || 'ACTIVE',
        mobileLoginEnabled: emp.mobileLoginEnabled ?? true,
        joiningDate: emp.joiningDate || user.createdAt,
        isCrmEligible,
        crmMobileAccess: isCrmEligible,
        crmCategory: this.crmCategoryFor(emp),
      };
    }

    const targetNumericId = userRole === 'EMPLOYEE'
      ? (emp?.id || user.id)
      : (userRole === 'TENANT_ADMIN' || userRole === 'CUSTOMER' ? (user.customerId || user.id) : user.id);
    const qbCode = this.qbIdGenerator.generateQBUserId(userRole, targetNumericId);

    const userData: any = {
      id: user.id,
      email: user.email,
      phone: user.phone || null,
      firstName: user.firstName,
      lastName: user.lastName,
      role: userRole,
      roles: roles.length > 0 ? roles : [userRole],
      userId: qbCode,
      ...(userRole !== 'SUPER_ADMIN' && { customerId: user.customerId }),
      ...(userRole !== 'SUPER_ADMIN' && { customerName: user.customer?.name ?? null }),
    };

    if (userRole === 'EMPLOYEE' && employeeData) {
      userData.employeeId = qbCode;
      userData.employeeCode = qbCode;
      userData.employee = employeeData;
    }

    const rbacData = await this.resolveUserEffectivePermissions(user.id, user);
    userData.role = userRole;
    userData.effectiveRole = rbacData.role || userRole;
    userData.permissions = rbacData.permissions;
    userData.effectivePermissions = rbacData.effectivePermissions;
    userData.permissionKeys = rbacData.permissionKeys;
    userData.isCrmEligible = rbacData.isCrmEligible ?? false;
    userData.crmMobileAccess = rbacData.crmMobileAccess ?? false;
    userData.crmCategory = rbacData.crmCategory ?? 'NONE';

    return {
      statusCode: 200,
      success: true,
      message: 'Logged in successfully via mobile OTP verification',
      data: {
        user: userData,
        tokens,
      },
      user: userData,
      tokens,
    };
  }

  /**
   * Generates and dispatches a 6-digit Email OTP via the existing SMTP integration
   * using the Admin Panel configured EMAIL_OTP template.
   */
  async sendEmailOtp(dto: SendEmailOtpDto) {
    const rawEmail = dto.email?.trim().toLowerCase();
    if (!rawEmail) {
      throw new BadRequestException('Email address is required');
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(rawEmail)) {
      throw new BadRequestException('Invalid email address format');
    }

    const emailLookupVariants = this.getEmailLookupVariants(rawEmail);
    const user = await this.prisma.user.findFirst({
      where: {
        OR: emailLookupVariants.map((e) => ({ email: { equals: e, mode: 'insensitive' as const } })),
        deletedAt: null,
      },
      include: { customer: true, employee: true },
    });

    // To prevent user enumeration, return generic success if email does not exist
    if (!user) {
      this.logger.warn(`[EMAIL_OTP] Request for non-existent email "${rawEmail}". Returning generic response.`);
      return {
        statusCode: 200,
        success: true,
        message: 'If an account exists with this email address, a verification OTP has been sent.',
      };
    }
    if (!user.isActive) {
      throw new ForbiddenException(user.employee
        ? 'Your employee account is inactive or has been deleted. Please contact your administrator.'
        : 'User account is deactivated. Please contact support.');
    }
    if (user.employee && (user.employee.userId !== user.id || user.employee.status !== 'ACTIVE' || !user.employee.mobileLoginEnabled)) {
      throw new ForbiddenException('Your employee account is inactive or has been deleted. Please contact your administrator.');
    }
    await assertCustomerLeadWon(this.prisma, user);

    // Enforce 60 seconds cooldown
    if (user.otpLastSentAt) {
      const secondsSinceLastSent = (Date.now() - new Date(user.otpLastSentAt).getTime()) / 1000;
      if (secondsSinceLastSent < 60) {
        const remainingSeconds = Math.ceil(60 - secondsSinceLastSent);
        throw new BadRequestException(
          `Please wait ${remainingSeconds} seconds before requesting a new OTP.`,
        );
      }
    }

    // Generate cryptographically secure random 6-digit OTP
    const otp = crypto.randomInt(100000, 1000000).toString();
    const expiryMinutes = 5; // Exactly 5 minutes expiry
    const expiresAt = new Date(Date.now() + expiryMinutes * 60 * 1000);

    // Invalidate prior OTP and persist new OTP details
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        otpCode: otp,
        otpExpiresAt: expiresAt,
        otpAttempts: 0,
        otpLastSentAt: new Date(),
      },
    });

    const companyName = user.customer?.companyName || user.customer?.name || 'QuickBoom CRM';
    const userName = `${user.firstName || ''} ${user.lastName || ''}`.trim() || 'User';

    // Dispatch OTP strictly through existing SMTP email service using EMAIL_OTP template
    if (this.emailService) {
      try {
        await this.emailService.sendTemplateEmail(
          'EMAIL_OTP',
          user.email,
          {
            userName,
            companyName,
            otp,
          },
          {
            recordType: 'USER_OTP',
            recordId: String(user.id),
          },
          { id: user.id, customerId: user.customerId },
        );
      } catch (err: any) {
        this.logger.error(`[EMAIL_OTP_FAILED] To: "${user.email}", Error: ${err?.message}`);
        throw new BadRequestException(
          `Failed to deliver OTP verification email: ${err?.message || 'SMTP service error'}. Please check your SMTP configuration in Admin Panel → Settings → SMTP Email Integration.`,
        );
      }
    } else {
      this.logger.warn(`[EMAIL_OTP] EmailService not available. OTP code generated for userId: ${user.id}`);
    }

    this.logger.log(`[EMAIL_OTP_SENT] Verification OTP dispatched via SMTP to userId: ${user.id} (${user.email})`);

    return {
      statusCode: 200,
      success: true,
      message: 'OTP sent successfully to registered email address',
    };
  }

  /**
   * Verifies 6-digit Email OTP and authenticates the user, issuing tokens and roles.
   */
  async verifyEmailOtp(dto: VerifyOtpDto, crmApp = false, _companyAdminApp = false) {
    const rawEmail = dto.email?.trim().toLowerCase();
    const otpCode = dto.otp?.trim();

    if (!rawEmail || !otpCode) {
      throw new BadRequestException('Email address and OTP code are required');
    }

    const emailLookupVariants = this.getEmailLookupVariants(rawEmail);
    const user = await this.prisma.user.findFirst({
      where: {
        OR: emailLookupVariants.map((e) => ({ email: { equals: e, mode: 'insensitive' as const } })),
      },
      include: {
        customer: true,
        employee: {
          include: {
            department: true,
            designation: true,
          },
        },
        userRoles: {
          include: {
            role: true,
          },
        },
      },
    });

    if (!user) {
      throw new BadRequestException('No account found matching this email address.');
    }

    if (
      (user.customer &&
        (user.customer.deletedAt ||
          (user.customer as any).isDeleted ||
          (user.customer as any).permanentlyDeletedAt)) ||
      (user.deletedAt && user.customerId && !user.employee) ||
      (await isUserOfDeletedCustomer(this.prisma, user))
    ) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'Your account has been deleted or deactivated. Please contact the administrator for assistance.',
        code: 'CUSTOMER_ACCOUNT_DELETED',
        error: 'Forbidden',
      });
    }
    if (user.deletedAt) {
      throw new BadRequestException('No account found matching this email address.');
    }

    if (!user.isActive) {
      throw new ForbiddenException(user.employee
        ? 'Your employee account is inactive or has been deleted. Please contact your administrator.'
        : 'User account is deactivated. Please contact support.');
    }
    if (user.customer && user.customer.isActive === false) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'Your customer workspace has been suspended. Please contact support.',
        code: 'WORKSPACE_SUSPENDED',
        error: 'Unauthorized',
      });
    }
    if (user.employee && (user.employee.userId !== user.id || user.employee.status !== 'ACTIVE' || !user.employee.mobileLoginEnabled)) {
      throw new ForbiddenException('Your employee account is inactive or has been deleted. Please contact your administrator.');
    }
    await assertCustomerLeadWon(this.prisma, user);

    // Check if OTP was generated
    if (!user.otpCode || !user.otpExpiresAt) {
      throw new BadRequestException('No active OTP request found. Please request a new OTP.');
    }

    // Check expiry (5 minutes)
    if (new Date(user.otpExpiresAt) < new Date()) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { otpCode: null, otpExpiresAt: null },
      });
      throw new BadRequestException('OTP has expired. Please request a new OTP.');
    }

    // Check maximum attempts (5 max)
    if (user.otpAttempts >= 5) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { otpCode: null, otpExpiresAt: null },
      });
      throw new BadRequestException('Maximum OTP verification attempts exceeded. Please request a new OTP.');
    }

    // Validate OTP match
    if (user.otpCode !== otpCode) {
      const updated = await this.prisma.user.update({
        where: { id: user.id },
        data: { otpAttempts: { increment: 1 } },
      });
      const remainingAttempts = 5 - updated.otpAttempts;
      throw new BadRequestException(
        `Invalid OTP code. ${remainingAttempts > 0 ? `${remainingAttempts} attempt(s) remaining.` : 'Please request a new OTP.'}`,
      );
    }

    // Success: Clear OTP & mark email verified
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        otpCode: null,
        otpExpiresAt: null,
        otpAttempts: 0,
        isVerified: true,
      },
    });

    this.logger.log(`[AUTH_EMAIL_OTP_VERIFIED] User ${user.id} (${user.email}) successfully logged in via email OTP`);

    if (crmApp) {
      if (this.isFieldSalesEmployee(user)) {
        throw new ForbiddenException('Field Sales Executive accounts must use the QB Suite Visitor App. Access to the CRM mobile app is not permitted.');
      }
      await assertCrmAppEmployee(this.prisma, user);
    }

    // Resolve primary role
    const isEmployee = user.employee !== null;
    const isCustomerAdmin = user.userRoles.some(
      (ur) => ur.role.type === RoleType.CUSTOMER_ADMIN,
    );
    const isTenantAdmin = user.userRoles.some(
      (ur) => ur.role.type === RoleType.TENANT_ADMIN,
    );
    const hasSuperAdminRole = user.userRoles.some(
      (ur) => ur.role.type === RoleType.SUPER_ADMIN,
    );

    let userRole = 'CUSTOMER';
    if (hasSuperAdminRole) {
      userRole = 'SUPER_ADMIN';
    } else if (isCustomerAdmin) {
      userRole = 'CUSTOMER_ADMIN';
    } else if (isTenantAdmin) {
      userRole = 'TENANT_ADMIN';
    } else if (isEmployee) {
      userRole = 'EMPLOYEE';
    }

    const roles = isEmployee && !hasSuperAdminRole
      ? ['EMPLOYEE', RoleType.CUSTOM]
      : user.userRoles.map((ur) => ur.role.type);

    const tokens = await this.generateTokens(user.id, user.customerId, user.email);

    let emp: any = null;
    let employeeData: any = null;
    if (userRole === 'EMPLOYEE') {
      emp = await this.ensureEmployee(user);
      const targetNumericId = emp?.id || user.id;
      const qbCode = this.qbIdGenerator.generateQBUserId(userRole, targetNumericId);
      const isCrmEligible = this.determineCrmEligibility(emp);
      employeeData = {
        id: emp.id,
        employeeId: qbCode,
        employeeCode: qbCode,
        firstName: emp.firstName || user.firstName,
        lastName: emp.lastName || user.lastName,
        email: emp.email || user.email,
        mobile: emp.phone || user.phone,
        phone: emp.phone || user.phone,
        branch: emp.branch || 'Head Office',
        office: emp.branch || 'Head Office',
        department: emp.department?.name || 'General',
        designation: emp.designation?.name || 'Staff',
        status: emp.status || 'ACTIVE',
        mobileLoginEnabled: emp.mobileLoginEnabled ?? true,
        joiningDate: emp.joiningDate || user.createdAt,
        isCrmEligible,
        crmMobileAccess: isCrmEligible,
        crmCategory: this.crmCategoryFor(emp),
      };
    }

    const targetNumericId = userRole === 'EMPLOYEE'
      ? (emp?.id || user.id)
      : (userRole === 'TENANT_ADMIN' || userRole === 'CUSTOMER' ? (user.customerId || user.id) : user.id);
    const qbCode = this.qbIdGenerator.generateQBUserId(userRole, targetNumericId);

    const userData: any = {
      id: user.id,
      email: user.email,
      phone: user.phone || null,
      firstName: user.firstName,
      lastName: user.lastName,
      role: userRole,
      roles: roles.length > 0 ? roles : [userRole],
      userId: qbCode,
      ...(userRole !== 'SUPER_ADMIN' && { customerId: user.customerId }),
      ...(userRole !== 'SUPER_ADMIN' && { customerName: user.customer?.name ?? null }),
    };

    if (userRole === 'EMPLOYEE' && employeeData) {
      userData.employeeId = qbCode;
      userData.employeeCode = qbCode;
      userData.employee = employeeData;
    }

    const rbacData = await this.resolveUserEffectivePermissions(user.id, user);
    userData.role = userRole;
    userData.effectiveRole = rbacData.role || userRole;
    userData.permissions = rbacData.permissions;
    userData.effectivePermissions = rbacData.effectivePermissions;
    userData.permissionKeys = rbacData.permissionKeys;
    userData.isCrmEligible = rbacData.isCrmEligible ?? false;
    userData.crmMobileAccess = rbacData.crmMobileAccess ?? false;
    userData.crmCategory = rbacData.crmCategory ?? 'NONE';

    return {
      statusCode: 200,
      success: true,
      message: 'Logged in successfully via email OTP verification',
      data: {
        user: userData,
        tokens,
      },
      user: userData,
      tokens,
    };
  }

  async getProfile(userId: number | string) {
    const numericUserId = Number(userId);
    const user = await this.prisma.user.findUnique({
      where: { id: numericUserId },
      include: {
        customer: true,
        employee: {
          include: {
            department: true,
            designation: true,
          },
        },
        userRoles: {
          include: {
            role: true,
          },
        },
      },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const roles = user.userRoles.map((ur) => ur.role.type);
    const hasSuperAdminRole = roles.includes(RoleType.SUPER_ADMIN);
    const hasCustomerAdminRole = user.userRoles.some(
      (ur) =>
        ur.role?.type === RoleType.CUSTOMER_ADMIN ||
        ur.role?.name?.toUpperCase().includes('CUSTOMER'),
    );
    const isEmployee = Boolean(
      (user.employee || user.userRoles.some((ur) => ur.role?.name?.toUpperCase().includes('EMPLOYEE'))) &&
      !hasSuperAdminRole &&
      !hasCustomerAdminRole,
    );
    const isCustomer = Boolean(!hasSuperAdminRole && !isEmployee && (hasCustomerAdminRole || user.customerId));

    let userRole: string;
    if (hasSuperAdminRole) {
      userRole = 'SUPER_ADMIN';
    } else if (isCustomer) {
      userRole = 'CUSTOMER';
    } else if (isEmployee) {
      userRole = 'EMPLOYEE';
    } else {
      userRole = user.userRoles[0]?.role?.name?.toUpperCase().replace(/\s+/g, '_') || 'CUSTOMER';
    }

    let emp: any = null;
    let employeeData: any = null;
    if (userRole === 'EMPLOYEE') {
      emp = await this.ensureEmployee(user);
      const targetNumericId = emp?.id || user.id;
      const qbCode = this.qbIdGenerator.generateQBUserId(userRole, targetNumericId);
      const isCrmEligible = this.determineCrmEligibility(emp);
      employeeData = {
        id: emp.id,
        employeeId: qbCode,
        employeeCode: qbCode,
        firstName: emp.firstName || user.firstName,
        lastName: emp.lastName || user.lastName,
        email: emp.email || user.email,
        mobile: emp.phone || user.phone,
        phone: emp.phone || user.phone,
        branch: emp.branch || 'Head Office',
        office: emp.branch || 'Head Office',
        department: emp.department?.name || 'General',
        designation: emp.designation?.name || 'Staff',
        status: emp.status || 'ACTIVE',
        mobileLoginEnabled: emp.mobileLoginEnabled ?? true,
        joiningDate: emp.joiningDate || user.createdAt,
        isCrmEligible,
        crmMobileAccess: isCrmEligible,
        crmCategory: this.crmCategoryFor(emp),
      };
    }

    const targetNumericId = userRole === 'EMPLOYEE'
      ? (emp?.id || user.id)
      : (userRole === 'TENANT_ADMIN' || userRole === 'CUSTOMER_ADMIN' || userRole === 'CUSTOMER' ? (user.customerId || user.id) : user.id);
    const qbCode = this.qbIdGenerator.generateQBUserId(userRole, targetNumericId);

    const profileData: any = {
      avatar: user.avatar,
      isActive: user.isActive,
      organizationName: user.customer?.companyName || user.customer?.name || null,
      id: user.id,
      email: user.email,
      phone: user.phone,
      firstName: user.firstName,
      lastName: user.lastName,
      role: userRole,
      roles,
      userId: qbCode,
      createdAt: user.createdAt,
      // Conditional: Only include customerId and customerName for non-super-admin
      ...(!hasSuperAdminRole && { customerId: user.customerId }),
      ...(!hasSuperAdminRole && { customerName: user.customer?.name ?? null }),
    };

    if (userRole === 'EMPLOYEE' && employeeData) {
      profileData.employee = employeeData;
      profileData.employeeId = qbCode;
      profileData.employeeCode = qbCode;
    }

    const rbacData = await this.resolveUserEffectivePermissions(user.id, user);
    profileData.role = userRole;
    profileData.effectiveRole = rbacData.role || userRole;
    profileData.permissions = rbacData.permissions;
    profileData.effectivePermissions = rbacData.effectivePermissions;
    profileData.permissionKeys = rbacData.permissionKeys;
    profileData.isCrmEligible = rbacData.isCrmEligible ?? false;
    profileData.crmMobileAccess = rbacData.crmMobileAccess ?? false;
    profileData.crmCategory = rbacData.crmCategory ?? 'NONE';

    return profileData;
  }

  async resolveUserEffectivePermissions(userId: number, preloadedUser?: any) {
    let user =
      preloadedUser?.userRoles?.[0]?.role?.rolePermissions !== undefined
        ? preloadedUser
        : null;

    if (!user && this.prisma?.user?.findUnique) {
      try {
        const queryPromise = this.prisma.user.findUnique({
          where: { id: Number(userId) },
          include: {
            customer: true,
            employee: {
              include: {
                department: true,
                designation: true,
                employeeModuleOverrides: true,
              },
            },
            userRoles: {
              include: {
                role: {
                  include: {
                    rolePermissions: {
                      include: {
                        permission: true,
                      },
                    },
                  },
                },
              },
            },
          },
        });
        if (queryPromise && typeof queryPromise.then === 'function') {
          user = await queryPromise;
        } else {
          user = queryPromise;
        }
      } catch (_) {
        user = null;
      }
    }

    if (!user && preloadedUser) {
      user = preloadedUser;
    }

    if (!user) {
      return {
        role: 'CUSTOMER',
        roles: ['CUSTOMER'],
        permissions: [] as { module: string; action: string }[],
        effectivePermissions: {} as Record<string, Record<string, boolean>>,
      };
    }

    const isSuperAdmin = user.userRoles?.some((ur: any) => {
      const type = ur.role?.type ? String(ur.role.type).toUpperCase() : '';
      const name = ur.role?.name ? String(ur.role.name).toUpperCase().replace(/[\s_]+/g, '') : '';
      return type === RoleType.SUPER_ADMIN || name === 'SUPERADMIN' || name === 'SUPERADMINISTRATOR';
    });

    const isCustomerAdmin =
      !isSuperAdmin &&
      user.userRoles?.some((ur: any) => {
        const type = ur.role?.type ? String(ur.role.type).toUpperCase() : '';
        const name = ur.role?.name ? String(ur.role.name).toUpperCase().replace(/[\s_]+/g, '') : '';
        return (
          type === RoleType.CUSTOMER_ADMIN ||
          type === RoleType.TENANT_ADMIN ||
          name.includes('CUSTOMERADMIN') ||
          name.includes('TENANTADMIN')
        );
      });

    const permissionsMap = new Map<string, { module: string; action: string }>();

    const roleNames: string[] = [];
    let designationPermissionCount = 0;

    // 1. First, load user's system roles permissions
    (user.userRoles || []).forEach((ur: any) => {
      if (ur.role) {
        roleNames.push(ur.role.name);
        if (ur.role.rolePermissions && ur.role.rolePermissions.length > 0) {
          const rNameUpper = String(ur.role.name).toUpperCase();
          const rTypeUpper = ur.role.type ? String(ur.role.type).toUpperCase() : '';
          if (user.employee && (rNameUpper === 'EMPLOYEE' || rTypeUpper === 'EMPLOYEE')) {
            return;
          }
          ur.role.rolePermissions.forEach((rp: any) => {
            if (rp.permission) {
              permissionsMap.set(
                `${rp.permission.module.toUpperCase()}:${rp.permission.action.toUpperCase()}`,
                {
                  module: rp.permission.module.toUpperCase(),
                  action: rp.permission.action.toUpperCase(),
                },
              );
            }
          });
        }
      }
    });

    const desigName = user.employee?.designation?.name?.trim() || user.designation?.trim();
    if (desigName) {
      roleNames.push(desigName);
    }
    if (roleNames.length === 0 && user.employee) {
      roleNames.push('TELECALLER');
    }

    // Existing designation-linked roles may have only a partial permission
    // set. Supply the required CRM actions only for the explicitly enabled
    // Sales Telecaller cohort; employee DENY overrides are applied below.
    if (isAuthorizedSalesTelecaller(user.employee)) {
      for (const [module, action] of [
        ['DATA_CAPTURE', 'VIEW'],
        ['DATA_CAPTURE', 'CREATE'],
        ['DATA_CAPTURE', 'EDIT'],
        ['LEADS', 'VIEW'],
        ['LEADS', 'CREATE'],
        ['LEADS', 'EDIT'],
      ]) {
        permissionsMap.set(`${module}:${action}`, { module, action });
      }
    }
    // Keep Sales lead deletion tenant-scoped and preserve per-employee DENY.
    if (isSalesDepartmentEmployee(user.employee)) {
      permissionsMap.set('LEADS:DELETE', { module: 'LEADS', action: 'DELETE' });
    }

    let desigId = user.employee?.designationId;
    if (!desigId && desigName && user.employee?.customerId && this.prisma?.designation?.findFirst) {
      try {
        const matchedDesig = await this.prisma.designation.findFirst({
          where: {
            customerId: user.employee.customerId,
            name: { equals: desigName, mode: 'insensitive' },
            isActive: true,
          },
        });
        if (matchedDesig) {
          desigId = matchedDesig.id;
        }
      } catch (_) {}
    }

    // 2. If user is an employee with a designation, load Designation Role permissions (Single Source of Truth)
    if (desigId && this.prisma?.role?.findFirst) {
      try {
        const desigRole = await this.prisma.role.findFirst({
          where: {
            designationId: desigId,
            OR: [
              { customerId: user.employee?.customerId },
              { customerId: null },
            ],
            deletedAt: null,
          },
          include: {
            rolePermissions: {
              include: { permission: true },
            },
          },
          orderBy: { customerId: 'desc' },
        });

        if (desigRole?.rolePermissions && desigRole.rolePermissions.length > 0) {
          designationPermissionCount = desigRole.rolePermissions.length;
          desigRole.rolePermissions.forEach((rp: any) => {
            if (rp.permission) {
              permissionsMap.set(
                `${rp.permission.module.toUpperCase()}:${rp.permission.action.toUpperCase()}`,
                {
                  module: rp.permission.module.toUpperCase(),
                  action: rp.permission.action.toUpperCase(),
                },
              );
            }
          });
        }
      } catch (_) {}
    }

    // 3. If designation permissions still 0, check role matching designation name in DB
    if (designationPermissionCount === 0 && roleNames.length > 0 && this.prisma?.role?.findMany) {
      try {
        const queryRes = this.prisma.role.findMany({
          where: {
            OR: [
              { name: { in: roleNames, mode: 'insensitive' }, customerId: user.employee?.customerId || user.customerId },
              { name: { in: roleNames, mode: 'insensitive' }, customerId: null },
            ],
            deletedAt: null,
          },
          include: {
            rolePermissions: {
              include: { permission: true },
            },
          },
          orderBy: { customerId: 'desc' },
        });
        const matchingDbRoles = queryRes && typeof queryRes.then === 'function' ? await queryRes : (queryRes || []);

        if (Array.isArray(matchingDbRoles)) {
          for (const r of matchingDbRoles) {
            if (r.rolePermissions && r.rolePermissions.length > 0) {
              designationPermissionCount += r.rolePermissions.length;
              r.rolePermissions.forEach((rp: any) => {
                if (rp.permission) {
                  permissionsMap.set(
                    `${rp.permission.module.toUpperCase()}:${rp.permission.action.toUpperCase()}`,
                    {
                      module: rp.permission.module.toUpperCase(),
                      action: rp.permission.action.toUpperCase(),
                    },
                  );
                }
              });
            }
          }
        }
      } catch (_) {}
    }

    // 4. If permissionsMap still has no business modules (or 0 permissions), fallback to role defaults
    const hasAnyModulePerm = Array.from(permissionsMap.keys()).some((k: string) =>
      ['DASHBOARD', 'ATTENDANCE', 'CALENDAR', 'MY_WORK', 'LEADS', 'TASKS', 'LEAVE', 'SALARY'].some((m) =>
        k.startsWith(`${m}:`),
      ),
    );

    if (permissionsMap.size === 0 || (!hasAnyModulePerm && user.employee)) {
      if (isSuperAdmin) {
        STANDARD_PERMISSIONS.forEach((p) => {
          permissionsMap.set(`${p.module.toUpperCase()}:${p.action.toUpperCase()}`, {
            module: p.module.toUpperCase(),
            action: p.action.toUpperCase(),
          });
        });
      } else if (isCustomerAdmin) {
        (ROLE_PERMISSION_DEFAULTS.TENANT_ADMIN || STANDARD_PERMISSIONS).forEach((p) => {
          permissionsMap.set(`${p.module.toUpperCase()}:${p.action.toUpperCase()}`, {
            module: p.module.toUpperCase(),
            action: p.action.toUpperCase(),
          });
        });
      } else {
        const nonGenericRoles = roleNames.filter((r) => r && !['EMPLOYEE', 'CUSTOMER'].includes(String(r).toUpperCase()));
        const candidates = [
          desigName,
          ...nonGenericRoles,
          'TELECALLER',
          'EMPLOYEE',
        ].filter(Boolean);

        for (const rName of candidates) {
          if (!rName) continue;
          const upper = String(rName).toUpperCase().replace(/\s+/g, '_');
          let matchedKey: string | null = null;
          if (ROLE_PERMISSION_DEFAULTS[upper]) {
            matchedKey = upper;
          } else if (upper.includes('FIELD_SALES_EXECUTIVE') || upper.includes('FIELD_SALES') || upper.includes('VISITOR') || upper === 'VISIT' || upper.includes('FIELD_VISIT') || upper.includes('FIELD_OFFICER')) {
            matchedKey = 'FIELD_SALES_EXECUTIVE';
          } else if (upper.includes('TELECALL') || upper.includes('TELESALES') || upper.includes('TELESELL') || upper.includes('BPO')) {
            matchedKey = 'TELECALLER';
          } else if (upper.includes('SALES')) {
            matchedKey = 'SALES_EXECUTIVE';
          } else if (upper.includes('HR')) {
            matchedKey = 'HR';
          } else if (upper.includes('MANAGER')) {
            matchedKey = 'MANAGER';
          } else if (upper.includes('DESIGNER')) {
            matchedKey = 'DESIGNER';
          } else if (upper.includes('EDITOR')) {
            matchedKey = 'EDITOR';
          } else if (upper.includes('PHOTOGRAPH')) {
            matchedKey = 'PHOTOGRAPHER';
          } else if (upper.includes('SOCIAL')) {
            matchedKey = 'SOCIAL_MEDIA_MANAGER';
          } else if (upper.includes('EMPLOYEE')) {
            matchedKey = 'EMPLOYEE';
          } else {
            matchedKey = 'TELECALLER';
          }

          if (matchedKey && ROLE_PERMISSION_DEFAULTS[matchedKey]) {
            ROLE_PERMISSION_DEFAULTS[matchedKey].forEach((p) => {
              permissionsMap.set(`${p.module.toUpperCase()}:${p.action.toUpperCase()}`, {
                module: p.module.toUpperCase(),
                action: p.action.toUpperCase(),
              });
            });
            break;
          }
        }
      }
    }

    const desigUpper = (desigName || '').toUpperCase();
    const roleNamesUpper = roleNames.map((name) => String(name || '').trim().toUpperCase());
    const isVisitorDesignation = Boolean(
      desigUpper && (
        desigUpper.includes('FIELD_SALES_EXECUTIVE') ||
        desigUpper.includes('FIELD SALES EXECUTIVE') ||
        desigUpper.includes('FIELD_SALES') ||
        desigUpper.includes('FIELD SALES') ||
        desigUpper.includes('VISITOR') ||
        desigUpper === 'VISIT' ||
        desigUpper.includes('FIELD VISIT') ||
        desigUpper.includes('FIELD_VISIT') ||
        desigUpper.includes('FIELD OFFICER')
      )
    ) || roleNamesUpper.some((name) =>
      name.includes('FIELD_SALES_EXECUTIVE') ||
      name.includes('FIELD SALES') ||
      name.includes('VISITOR') ||
      name === 'VISIT'
    );

    if (isVisitorDesignation) {
      // Visitors only view, start (check-in), and complete assigned visits.
      // They intentionally do NOT have VISITS:CREATE or LEADS:SCHEDULE_VISIT.
      if (!permissionsMap.has('VISITS:VIEW')) {
        permissionsMap.set('VISITS:VIEW', { module: 'VISITS', action: 'VIEW' });
      }
      if (!permissionsMap.has('VISITS:START')) {
        permissionsMap.set('VISITS:START', { module: 'VISITS', action: 'START' });
      }
      if (!permissionsMap.has('VISITS:COMPLETE')) {
        permissionsMap.set('VISITS:COMPLETE', { module: 'VISITS', action: 'COMPLETE' });
      }
    } else {
      // For CRM / calling / sales designations (BPO, Telecaller, Sales Executive, etc.),
      // ensure baseline role defaults (e.g. VISITS:CREATE) are populated if not explicitly denied
      const isCrmDesignation = Boolean(
        (desigUpper && (
          desigUpper.includes('BPO') ||
          desigUpper.includes('TELE') ||
          desigUpper.includes('SALES') ||
          desigUpper.includes('CALL') ||
          desigUpper.includes('MANAGER') ||
          desigUpper.includes('FIELD') ||
          desigUpper.includes('CRM') ||
          desigUpper.includes('LEAD') ||
          desigUpper.includes('EXECUTIVE') ||
          desigUpper.includes('BD') ||
          desigUpper.includes('OFFICER') ||
          desigUpper.includes('AGENT') ||
          desigUpper.includes('COORDINATOR') ||
          desigUpper.includes('MARKETING') ||
          desigUpper.includes('CONSULTANT')
        )) ||
        user.employee?.designation?.crmMobileAccess === true ||
        roleNamesUpper.some((name) =>
          name.includes('TELECALL') || name.includes('TELESALES') || name.includes('TELESELL') || name.includes('BPO'),
        ) ||
        permissionsMap.has('LEADS:VIEW') ||
        permissionsMap.has('LEADS:CREATE') ||
        permissionsMap.has('LEADS:CHANGE_STAGE') ||
        permissionsMap.has('LEADS:SCHEDULE_VISIT') ||
        permissionsMap.has('LEADS:CALL') ||
        (user.employee && !user.employee.designationId && !permissionsMap.has('MY_WORK:VIEW'))
      );

      if (isCrmDesignation) {
        if (!permissionsMap.has('VISITS:CREATE')) {
          permissionsMap.set('VISITS:CREATE', { module: 'VISITS', action: 'CREATE' });
        }
        if (!permissionsMap.has('VISITS:VIEW')) {
          permissionsMap.set('VISITS:VIEW', { module: 'VISITS', action: 'VIEW' });
        }
        if (!permissionsMap.has('LEADS:SCHEDULE_VISIT')) {
          permissionsMap.set('LEADS:SCHEDULE_VISIT', { module: 'LEADS', action: 'SCHEDULE_VISIT' });
        }
        // Keep the profile/login permission payload aligned with JwtStrategy:
        // eligible CRM users can schedule follow-ups, while employee DENY
        // overrides below still remove these grants.
        if (!permissionsMap.has('FOLLOW_UP:VIEW')) {
          permissionsMap.set('FOLLOW_UP:VIEW', { module: 'FOLLOW_UP', action: 'VIEW' });
        }
        if (!permissionsMap.has('FOLLOW_UP:CREATE')) {
          permissionsMap.set('FOLLOW_UP:CREATE', { module: 'FOLLOW_UP', action: 'CREATE' });
        }
        for (const waAct of ['VIEW', 'SEND', 'MEDIA_UPLOAD', 'RESOLVE', 'TEMPLATE_VIEW']) {
          const waKey = `WHATSAPP:${waAct}`;
          if (!permissionsMap.has(waKey)) {
            permissionsMap.set(waKey, { module: 'WHATSAPP', action: waAct });
          }
        }
      }
    }

    // Apply individual employee overrides (Hierarchy: Role Defaults -> Employee Overrides -> Effective Permissions)
    const employeeId = user.employee?.id;
    if (employeeId && !isSuperAdmin && !isCustomerAdmin) {
      const overrides =
        user.employee?.employeeModuleOverrides ||
        (this.prisma.employeeModuleOverride
          ? await this.prisma.employeeModuleOverride.findMany({
              where: { employeeId: Number(employeeId) },
            })
          : []);

      if (overrides && overrides.length > 0) {
        for (const ov of overrides) {
          const modKey = (ov.moduleKey || '').trim();
          const ovType = String(ov.override).toUpperCase();
          if (ovType === 'DEFAULT') continue;

          // Granular permission key check (e.g. employee.calendar.view)
          if (modKey.startsWith('employee.') || modKey.includes(':')) {
            const { module, action } = fromPermissionKey(modKey);
            const permKey = `${module.toUpperCase()}:${action.toUpperCase()}`;
            if (ovType === 'ALLOW') {
              permissionsMap.set(permKey, { module: module.toUpperCase(), action: action.toUpperCase() });
            } else if (ovType === 'DENY') {
              permissionsMap.delete(permKey);
            }
          } else {
            // Module-level override (e.g. CALENDAR, MY_WORK, LEADS, etc.)
            const modUpper = modKey.toUpperCase().replace(/\s+/g, '_');
            if (ovType === 'ALLOW') {
              const stdModPerms = STANDARD_PERMISSIONS.filter(
                (p) => p.module === modUpper || p.module === modUpper.replace(/_/g, ''),
              );
              if (stdModPerms.length > 0) {
                stdModPerms.forEach((p) => {
                  permissionsMap.set(`${p.module}:${p.action}`, { module: p.module, action: p.action });
                });
              } else {
                permissionsMap.set(`${modUpper}:VIEW`, { module: modUpper, action: 'VIEW' });
              }
            } else if (ovType === 'DENY') {
              for (const [k] of permissionsMap.entries()) {
                const parts = k.split(':');
                const m = parts[0].toUpperCase();
                if (m === modUpper || m === modUpper.replace(/_/g, '')) {
                  permissionsMap.delete(k);
                }
              }
            }
          }
        }
      }
    }

    // BPO / Telecaller policy: scheduling visits is allowed when lead schedule/stage
    // permissions remain. Restore VISITS:CREATE if a module DENY stripped it.
    if (!isVisitorDesignation) {
      const mayScheduleVisits =
        permissionsMap.has('LEADS:SCHEDULE_VISIT') ||
        permissionsMap.has('LEADS:CHANGE_STAGE') ||
        permissionsMap.has('VISITS:CREATE');
      if (mayScheduleVisits) {
        if (!permissionsMap.has('VISITS:CREATE')) {
          permissionsMap.set('VISITS:CREATE', { module: 'VISITS', action: 'CREATE' });
        }
        if (!permissionsMap.has('VISITS:VIEW')) {
          permissionsMap.set('VISITS:VIEW', { module: 'VISITS', action: 'VIEW' });
        }
        if (!permissionsMap.has('LEADS:SCHEDULE_VISIT')) {
          permissionsMap.set('LEADS:SCHEDULE_VISIT', { module: 'LEADS', action: 'SCHEDULE_VISIT' });
        }
      }
    }

    if (!user.employee) {
      const customerItems = await resolveCustomerAppPermissionItems(
        this.prisma,
        user.customerId,
      );
      applyPermissionItems(permissionsMap, customerItems);
    }

    const permissions = Array.from(permissionsMap.values());

    const effectivePermissions: Record<string, Record<string, boolean>> = {};
    ALL_STANDARD_MODULES.forEach((mod) => {
      const lowerMod = mod.toLowerCase();
      const modPerms: Record<string, boolean> = {
        view: permissionsMap.has(`${mod}:VIEW`),
        create: permissionsMap.has(`${mod}:CREATE`),
        edit: permissionsMap.has(`${mod}:EDIT`),
        delete: permissionsMap.has(`${mod}:DELETE`),
      };

      for (const [key] of permissionsMap.entries()) {
        if (key.startsWith(`${mod}:`)) {
          const act = key.split(":")[1].toLowerCase();
          modPerms[act] = true;
        }
      }

      effectivePermissions[lowerMod] = modPerms;
      effectivePermissions[mod] = modPerms;
    });

    // Also capture any custom or dynamic module permissions in permissionsMap
    for (const [key] of permissionsMap.entries()) {
      const parts = key.split(":");
      const mod = parts[0];
      const act = (parts[1] || "").toLowerCase();
      const lowerMod = mod.toLowerCase();
      if (!effectivePermissions[lowerMod]) {
        effectivePermissions[lowerMod] = {
          view: false,
          create: false,
          edit: false,
          delete: false,
        };
        effectivePermissions[mod] = effectivePermissions[lowerMod];
      }
      effectivePermissions[lowerMod][act] = true;
      if (act === "view") effectivePermissions[lowerMod].view = true;
      if (act === "create") effectivePermissions[lowerMod].create = true;
      if (act === "edit") effectivePermissions[lowerMod].edit = true;
      if (act === "delete") effectivePermissions[lowerMod].delete = true;
    }

    let specificRoleName = 'TELECALLER';
    if (isSuperAdmin) {
      specificRoleName = 'SUPER_ADMIN';
    } else if (isCustomerAdmin) {
      specificRoleName = 'TENANT_ADMIN';
    } else {
      const candidate =
        (user.userRoles || []).find(
          (ur: any) =>
            ur.role?.name &&
            !['SUPER_ADMIN', 'TENANT_ADMIN', 'CUSTOMER', 'EMPLOYEE'].includes(ur.role.name.toUpperCase()),
        )?.role?.name ||
        user.employee?.designation?.name ||
        'TELECALLER';
      specificRoleName = candidate.toUpperCase().replace(/\s+/g, '_');
      if (specificRoleName === 'VISITOR' || specificRoleName === 'FIELD_VISITOR') {
        specificRoleName = 'FIELD_SALES_EXECUTIVE';
      }
    }

    const permissionKeys = permissions.map((p) => toPermissionKey(p.module, p.action));
    const employeeCategory = this.crmCategoryFor(user.employee);
    const crmCategory = isVisitorDesignation
      ? 'FIELD_SALES_EXECUTIVE'
      : employeeCategory !== 'NONE'
        ? employeeCategory
        : classifyCrmEmployee({
            departmentName: user.employee?.department?.name,
            departmentCode: user.employee?.department?.code,
            designationName: user.employee?.designation?.name,
            designationCode: user.employee?.designation?.code,
            roles: roleNames,
          });
    const isCrmEligible = crmCategory === 'SALES';

    return {
      role: specificRoleName,
      roles: [specificRoleName],
      permissions,
      effectivePermissions,
      permissionKeys,
      isCrmEligible,
      crmMobileAccess: isCrmEligible,
      crmCategory,
    };
  }

  private crmCategoryFor(emp: any): CrmEmployeeCategory {
    return crmCategoryForEmployee(emp);
  }

  private determineCrmEligibility(emp: any): boolean {
    const category = this.crmCategoryFor(emp);
    return category === 'SALES';
  }

  private formatRoleDisplayName(name: string): string {
    if (!name) return '';
    const clean = name.trim();
    if (clean.toUpperCase() === 'SUPER_ADMIN') return 'Super Admin';
    if (clean.toUpperCase() === 'TENANT_ADMIN') return 'Tenant Admin';
    if (clean.toUpperCase() === 'FIELD_SALES_EXECUTIVE' || clean.toUpperCase() === 'VISITOR' || clean.toUpperCase() === 'FIELD_VISITOR') return 'Field Sales Executive';
    if (clean.toUpperCase() === 'HR') return 'HR';
    if (clean.toUpperCase() === 'BPO_CALLER') return 'BPO Caller';
    if (clean.toUpperCase() === 'SALES_EXECUTIVE') return 'Sales Executive';
    if (clean.toUpperCase() === 'SOCIAL_MEDIA_MANAGER') return 'Social Media Manager';
    return clean
      .toLowerCase()
      .split(/[_\s]+/)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  }

  async getRoles(customerId?: number) {
    // 1. Auto-sync designations into roles so newly created employee designations appear in permission page
    try {
      const designations = await this.prisma.designation.findMany({
        where: customerId ? { customerId } : {},
        select: { id: true, name: true, description: true, customerId: true },
      });

      const existingRoles = await this.prisma.role.findMany({
        where: customerId ? { OR: [{ customerId }, { customerId: null }] } : {},
        select: { id: true, name: true },
      });

      for (const d of designations) {
        const match = existingRoles.some(
          (r) => r.name.trim().toLowerCase() === d.name.trim().toLowerCase()
        );
        if (!match) {
          await this.prisma.role.create({
            data: {
              name: d.name.trim(),
              description: d.description || `${d.name.trim()} role`,
              type: RoleType.CUSTOM,
              customerId: d.customerId || customerId || null,
            },
          }).catch(() => {});
        }
      }
    } catch (syncErr) {
      this.logger.warn(`Failed auto-syncing designations to roles: ${syncErr}`);
    }

    // 2. Database Safety: Soft-delete legacy generic EMPLOYEE roles and preserve/migrate any assigned employees
    try {
      const legacyRoles = await this.prisma.role.findMany({
        where: {
          name: { in: ['EMPLOYEE', 'Employee', 'employee'] },
          deletedAt: null,
        },
        include: {
          userRoles: {
            include: {
              user: {
                include: {
                  employee: {
                    include: { designation: true },
                  },
                },
              },
            },
          },
        },
      });

      for (const legRole of legacyRoles) {
        for (const ur of legRole.userRoles) {
          const desigName = ur.user?.employee?.designation?.name?.trim();
          if (desigName) {
            const targetRole = await this.prisma.role.findFirst({
              where: {
                OR: [
                  { customerId: legRole.customerId, name: { equals: desigName, mode: 'insensitive' } },
                  { customerId: null, name: { equals: desigName, mode: 'insensitive' } },
                  { customerId: null, name: { equals: 'TELECALLER', mode: 'insensitive' } },
                ],
                deletedAt: null,
                name: { notIn: ['CUSTOMER', 'EMPLOYEE', 'Employee', 'employee'] },
              },
            });
            if (targetRole) {
              const alreadyHas = await this.prisma.userRole.findFirst({
                where: { userId: ur.userId, roleId: targetRole.id },
              });
              if (!alreadyHas) {
                await this.prisma.userRole.create({
                  data: { userId: ur.userId, roleId: targetRole.id },
                }).catch(() => null);
              }
            }
          }
        }
        // Safely soft-delete legacy role without destroying historical relationships
        await this.prisma.role.update({
          where: { id: legRole.id },
          data: { deletedAt: new Date() },
        }).catch(() => null);
      }
    } catch (cleanErr) {
      this.logger.warn(`Failed safely cleaning legacy employee roles: ${cleanErr}`);
    }

    // 3. Fetch real functional roles (excluding CUSTOMER and legacy generic EMPLOYEE)
    const roles = await this.prisma.role.findMany({
      where: customerId
        ? {
            OR: [{ customerId }, { customerId: null }],
            deletedAt: null,
            name: { notIn: ['CUSTOMER', 'EMPLOYEE', 'Employee', 'employee'] },
          }
        : {
            deletedAt: null,
            name: { notIn: ['CUSTOMER', 'EMPLOYEE', 'Employee', 'employee'] },
          },
      include: {
        _count: {
          select: {
            rolePermissions: true,
            userRoles: true,
          },
        },
        rolePermissions: {
          include: {
            permission: true,
          },
        },
      },
      orderBy: { id: 'asc' },
    });

    // 4. Fetch employee counts to accurately report staff assigned to each role
    const employees = await this.prisma.employee.findMany({
      where: customerId ? { customerId } : {},
      select: {
        id: true,
        designation: { select: { id: true, name: true } },
        user: {
          select: {
            userRoles: { select: { roleId: true } },
          },
        },
      },
    });

    const formattedRoles = roles.map((r) => {
      const displayName = this.formatRoleDisplayName(r.name);
      const assignedCount = employees.filter((e) => {
        const hasUr = e.user?.userRoles?.some((ur) => ur.roleId === r.id);
        const hasDesig =
          e.designation?.name &&
          (e.designation.name.trim().toLowerCase() === r.name.trim().toLowerCase() ||
            r.name.trim().toLowerCase().replace(/_/g, ' ') === e.designation.name.trim().toLowerCase() ||
            e.designation.name.trim().toLowerCase().replace(/_/g, ' ') === r.name.trim().toLowerCase() ||
            displayName.toLowerCase() === e.designation.name.trim().toLowerCase());
        return Boolean(hasUr || hasDesig);
      }).length;

      return {
        id: String(r.id),
        name: displayName,
        rawName: r.name,
        type: r.type,
        description: r.description || `${displayName} role`,
        permissionsCount: r.rolePermissions?.length || r._count.rolePermissions || 0,
        usersCount: Math.max(assignedCount, r._count.userRoles || 0),
        isSystem: r.type === RoleType.SUPER_ADMIN || !r.customerId,
        isActive: !r.deletedAt,
        customerId: r.customerId,
        permissions: (r.rolePermissions || []).map((rp) => ({
          module: rp.permission.module,
          action: rp.permission.action,
          key: toPermissionKey(rp.permission.module, rp.permission.action),
          description: rp.permission.description,
        })),
      };
    });

    // 5. Deduplicate: If multiple roles map to the same name (e.g. global + customer), prefer customer role
    const dedupedMap = new Map<string, (typeof formattedRoles)[0]>();
    for (const item of formattedRoles) {
      const key = item.name.trim().toLowerCase();
      const existing = dedupedMap.get(key);
      if (!existing) {
        dedupedMap.set(key, item);
      } else if (item.customerId && !existing.customerId) {
        dedupedMap.set(key, item);
      }
    }

    return Array.from(dedupedMap.values());
  }

  async getRoleById(roleId: number) {
    this.logger.log(`[ROLE API DEBUG] requested role ID = ${roleId}, source = getRoleById`);
    const numId = Number(roleId);
    if (!numId || isNaN(numId)) {
      throw new NotFoundException(`Invalid role ID: ${roleId}`);
    }

    // 1. Try finding by role.id
    let role = await this.prisma.role.findFirst({
      where: { id: numId, deletedAt: null },
      include: {
        _count: { select: { rolePermissions: true, userRoles: true } },
        rolePermissions: { include: { permission: true } },
      },
    });

    // 2. If not found by role.id, try finding by designationId (in case designationId was passed)
    if (!role) {
      role = await this.prisma.role.findFirst({
        where: { designationId: numId, deletedAt: null },
        include: {
          _count: { select: { rolePermissions: true, userRoles: true } },
          rolePermissions: { include: { permission: true } },
        },
      });
    }

    // 3. If still not found, check if Designation exists and auto-provision linked role
    if (!role) {
      const designation = await this.prisma.designation.findUnique({
        where: { id: numId },
      });
      if (designation) {
        const upperName = designation.name.toUpperCase().replace(/\s+/g, '_');
        const createdRole = await this.prisma.role.create({
          data: {
            name: designation.name,
            description: designation.description || `${designation.name} role`,
            type: RoleType.CUSTOM,
            customerId: designation.customerId,
            designationId: designation.id,
          },
        });

        let defaultKeys: { module: string; action: string }[] = [];
        if (ROLE_PERMISSION_DEFAULTS[upperName]) {
          defaultKeys = ROLE_PERMISSION_DEFAULTS[upperName];
        } else if (upperName.includes('DESIGNER')) {
          defaultKeys = ROLE_PERMISSION_DEFAULTS.DESIGNER || [];
        } else if (upperName.includes('EDITOR')) {
          defaultKeys = ROLE_PERMISSION_DEFAULTS.EDITOR || [];
        } else if (upperName.includes('SOCIAL') || upperName.includes('SMM')) {
          defaultKeys = ROLE_PERMISSION_DEFAULTS.SOCIAL_MEDIA_MANAGER || [];
        } else if (upperName.includes('PHOTO')) {
          defaultKeys = ROLE_PERMISSION_DEFAULTS.PHOTOGRAPHER || [];
        } else {
          defaultKeys = ROLE_PERMISSION_DEFAULTS.TELECALLER || [];
        }

        for (const p of defaultKeys) {
          let permRecord = await this.prisma.permission.findUnique({
            where: { module_action: { module: p.module, action: p.action } },
          });
          if (!permRecord) {
            permRecord = await this.prisma.permission.create({
              data: {
                module: p.module,
                action: p.action,
                description: `${p.action} permission for ${p.module}`,
              },
            }).catch(() => null);
          }
          if (permRecord) {
            await this.prisma.rolePermission.create({
              data: { roleId: createdRole.id, permissionId: permRecord.id },
            }).catch(() => null);
          }
        }

        role = await this.prisma.role.findFirst({
          where: { id: createdRole.id },
          include: {
            _count: { select: { rolePermissions: true, userRoles: true } },
            rolePermissions: { include: { permission: true } },
          },
        });
      }
    }

    if (!role) {
      throw new NotFoundException(`Role #${roleId} not found`);
    }

    const employees = await this.prisma.employee.findMany({
      where: role.customerId ? { customerId: role.customerId } : {},
      select: {
        id: true,
        designation: { select: { id: true, name: true } },
        user: {
          select: {
            userRoles: { select: { roleId: true } },
          },
        },
      },
    });

    const displayName = this.formatRoleDisplayName(role.name);
    const assignedCount = employees.filter((e) => {
      const hasUr = e.user?.userRoles?.some((ur) => ur.roleId === role.id);
      const hasDesig =
        e.designation?.name &&
        (e.designation.name.trim().toLowerCase() === role.name.trim().toLowerCase() ||
          role.name.trim().toLowerCase().replace(/_/g, ' ') === e.designation.name.trim().toLowerCase() ||
          e.designation.name.trim().toLowerCase().replace(/_/g, ' ') === role.name.trim().toLowerCase() ||
          displayName.toLowerCase() === e.designation.name.trim().toLowerCase());
      return Boolean(hasUr || hasDesig);
    }).length;

    return {
      id: String(role.id),
      name: displayName,
      rawName: role.name,
      type: role.type,
      description: role.description || `${displayName} role`,
      permissionsCount: role.rolePermissions?.length || 0,
      usersCount: Math.max(assignedCount, role._count.userRoles || 0),
      isSystem: role.type === RoleType.SUPER_ADMIN || !role.customerId,
      isActive: !role.deletedAt,
      permissions: (role.rolePermissions || []).map((rp) => ({
        module: rp.permission.module,
        action: rp.permission.action,
        key: toPermissionKey(rp.permission.module, rp.permission.action),
        description: rp.permission.description,
      })),
    };
  }

  async createRole(
    customerId: number | null,
    data: { name: string; description?: string; permissions?: (string | { module: string; action: string })[] },
    adminUser?: any,
  ) {
    const trimmedName = data.name.trim();
    if (!trimmedName) {
      throw new BadRequestException('Role name is required');
    }

    // Check for existing active role
    const existing = await this.prisma.role.findFirst({
      where: {
        name: { equals: trimmedName, mode: 'insensitive' },
        customerId: customerId ?? undefined,
        deletedAt: null,
      },
    });
    if (existing) {
      throw new BadRequestException(`Role "${trimmedName}" already exists`);
    }

    const newRole = await this.prisma.role.create({
      data: {
        customerId: customerId || null,
        name: trimmedName,
        description: data.description?.trim() || null,
        type: RoleType.CUSTOM,
      },
    });

    // Also auto-create corresponding Designation if not exists
    if (customerId) {
      try {
        const desigExists = await this.prisma.designation.findFirst({
          where: { customerId, name: { equals: trimmedName, mode: 'insensitive' } },
        });
        if (!desigExists) {
          const code = trimmedName.replace(/[^A-Za-z0-9]/g, '').toUpperCase().substring(0, 6) || 'ROLE';
          await this.prisma.designation.create({
            data: {
              customerId,
              name: trimmedName,
              code: `${code}${Math.floor(10 + Math.random() * 90)}`,
              description: data.description?.trim() || null,
            },
          });
        }
      } catch (_) {}
    }

    // Assign initial permissions if provided
    if (data.permissions && data.permissions.length > 0) {
      await this.updateRolePermissions(newRole.id, data.permissions, adminUser);
    }

    // Log to AuditLog
    try {
      await this.prisma.auditLog.create({
        data: {
          customerId: customerId || adminUser?.customerId || null,
          userId: adminUser?.id || adminUser?.userId || null,
          userName: adminUser?.firstName ? `${adminUser.firstName} ${adminUser.lastName || ''}`.trim() : adminUser?.email,
          userRole: adminUser?.role || 'ADMIN',
          source: 'ADMIN_PANEL',
          action: 'CREATE',
          module: 'Settings',
          description: `Created new role "${newRole.name}"`,
          entityType: 'Role',
          entityId: String(newRole.id),
          details: { roleName: newRole.name, description: newRole.description },
        },
      });
    } catch (auditErr) {
      this.logger.warn(`Failed to create audit log for createRole: ${auditErr}`);
    }

    return this.getRoleById(newRole.id);
  }

  async updateRole(
    roleId: number,
    data: { name?: string; description?: string; isActive?: boolean },
    adminUser?: any,
  ) {
    const numId = Number(roleId);
    let role = await this.prisma.role.findFirst({
      where: { id: numId },
    });
    if (!role) {
      role = await this.prisma.role.findFirst({
        where: { designationId: numId },
      });
    }
    if (!role) {
      throw new NotFoundException(`Role with ID ${roleId} not found`);
    }

    const updateData: any = {};
    if (data.name !== undefined) {
      const trimmed = data.name.trim();
      if (!trimmed) throw new BadRequestException('Role name cannot be empty');
      updateData.name = trimmed;
    }
    if (data.description !== undefined) {
      updateData.description = data.description.trim();
    }
    if (data.isActive !== undefined) {
      updateData.deletedAt = data.isActive ? null : new Date();
    }

    const updated = await this.prisma.role.update({
      where: { id: role.id },
      data: updateData,
    });

    try {
      await this.prisma.auditLog.create({
        data: {
          customerId: role.customerId || adminUser?.customerId || null,
          userId: adminUser?.id || adminUser?.userId || null,
          userName: adminUser?.firstName ? `${adminUser.firstName} ${adminUser.lastName || ''}`.trim() : adminUser?.email,
          userRole: adminUser?.role || 'ADMIN',
          source: 'ADMIN_PANEL',
          action: 'UPDATE',
          module: 'Settings',
          description: `Updated role "${updated.name}" details`,
          entityType: 'Role',
          entityId: String(updated.id),
          details: { old: { name: role.name, description: role.description }, updated: updateData },
        },
      });
    } catch (auditErr) {
      this.logger.warn(`Failed to create audit log for updateRole: ${auditErr}`);
    }

    return this.getRoleById(updated.id);
  }

  async deleteRole(roleId: number, adminUser?: any) {
    const numId = Number(roleId);
    let role = await this.prisma.role.findFirst({
      where: { id: numId, deletedAt: null },
      include: {
        _count: { select: { userRoles: true } },
      },
    });
    if (!role) {
      role = await this.prisma.role.findFirst({
        where: { designationId: numId, deletedAt: null },
        include: {
          _count: { select: { userRoles: true } },
        },
      });
    }
    if (!role) {
      throw new NotFoundException(`Role with ID ${roleId} not found`);
    }

    if (role.type === RoleType.SUPER_ADMIN || role.name.toUpperCase() === 'SUPER_ADMIN') {
      throw new BadRequestException('Cannot delete system SUPER_ADMIN role');
    }

    if (role._count.userRoles > 0) {
      throw new BadRequestException(
        `Cannot delete role "${role.name}" because it is currently assigned to ${role._count.userRoles} user(s). Reassign them first.`,
      );
    }

    await this.prisma.role.update({
      where: { id: role.id },
      data: { deletedAt: new Date() },
    });

    try {
      await this.prisma.auditLog.create({
        data: {
          customerId: role.customerId || adminUser?.customerId || null,
          userId: adminUser?.id || adminUser?.userId || null,
          userName: adminUser?.firstName ? `${adminUser.firstName} ${adminUser.lastName || ''}`.trim() : adminUser?.email,
          userRole: adminUser?.role || 'ADMIN',
          source: 'ADMIN_PANEL',
          action: 'DELETE',
          module: 'Settings',
          description: `Deactivated role "${role.name}"`,
          entityType: 'Role',
          entityId: String(role.id),
          details: { roleName: role.name },
        },
      });
    } catch (auditErr) {
      this.logger.warn(`Failed to create audit log for deleteRole: ${auditErr}`);
    }

    return { success: true, message: `Role "${role.name}" deactivated successfully` };
  }

  async getAllPermissions() {
    // Return standard catalog combined with any custom database permissions
    const dbPerms = await this.prisma.permission.findMany({
      orderBy: [{ module: 'asc' }, { action: 'asc' }],
    });

    const catalogMap = new Map<string, any>();
    // Seed with official standard permission catalog definitions
    for (const p of STANDARD_PERMISSIONS) {
      catalogMap.set(`${p.module}:${p.action}`, {
        id: undefined,
        module: p.module,
        action: p.action,
        key: p.key,
        label: p.label,
        category: p.category,
        description: p.description,
      });
    }

    // Merge database IDs and descriptions
    for (const dbP of dbPerms) {
      const k = `${dbP.module.toUpperCase()}:${dbP.action.toUpperCase()}`;
      const existing = catalogMap.get(k);
      if (existing) {
        existing.id = dbP.id;
      } else {
        catalogMap.set(k, {
          id: dbP.id,
          module: dbP.module,
          action: dbP.action,
          key: toPermissionKey(dbP.module, dbP.action),
          label: `${dbP.action} ${dbP.module}`,
          category: 'CRM',
          description: dbP.description || '',
        });
      }
    }

    return Array.from(catalogMap.values());
  }

  async getRolePermissions(roleId: number) {
    this.logger.log(`[ROLE API DEBUG] requested role ID = ${roleId}, source = getRolePermissions`);
    const numId = Number(roleId);
    let role = await this.prisma.role.findFirst({
      where: { id: numId, deletedAt: null },
      include: {
        rolePermissions: {
          include: { permission: true },
        },
      },
    });
    if (!role) {
      role = await this.prisma.role.findFirst({
        where: { designationId: numId, deletedAt: null },
        include: {
          rolePermissions: {
            include: { permission: true },
          },
        },
      });
    }
    if (!role) {
      const desig = await this.prisma.designation.findUnique({ where: { id: numId } });
      if (desig) {
        const fullRole = await this.getRoleById(numId);
        if (fullRole) {
          return {
            roleId: Number(fullRole.id),
            roleName: fullRole.name,
            permissions: fullRole.permissions,
            permissionKeys: fullRole.permissions.map((p: any) => p.key),
          };
        }
      }
    }
    if (!role) {
      throw new NotFoundException(`Role with ID ${roleId} not found`);
    }
    return {
      roleId: role.id,
      roleName: role.name,
      permissions: role.rolePermissions.map((rp) => ({
        module: rp.permission.module,
        action: rp.permission.action,
        key: toPermissionKey(rp.permission.module, rp.permission.action),
        description: rp.permission.description,
      })),
      permissionKeys: role.rolePermissions.map((rp) =>
        toPermissionKey(rp.permission.module, rp.permission.action),
      ),
    };
  }

  async updateRolePermissions(
    roleId: number,
    permissions: (string | { module?: string; action?: string; key?: string })[],
    adminUser?: any,
  ) {
    const numId = Number(roleId);
    let role = await this.prisma.role.findFirst({
      where: { id: numId, deletedAt: null },
      include: {
        rolePermissions: {
          include: { permission: true },
        },
      },
    });
    if (!role) {
      role = await this.prisma.role.findFirst({
        where: { designationId: numId, deletedAt: null },
        include: {
          rolePermissions: {
            include: { permission: true },
          },
        },
      });
    }
    if (!role) {
      throw new NotFoundException(`Role with ID ${roleId} not found`);
    }

    // Normalize incoming permissions (supports dot keys, uppercase colon strings, and objects)
    const normalizedList: { module: string; action: string }[] = [];
    const seen = new Set<string>();

    for (const item of permissions) {
      let m = '';
      let a = '';
      if (typeof item === 'string') {
        const parsed = fromPermissionKey(item);
        m = parsed.module;
        a = parsed.action;
      } else if (item && typeof item === 'object') {
        if (item.key) {
          const parsed = fromPermissionKey(item.key);
          m = parsed.module;
          a = parsed.action;
        } else if (item.module && item.action) {
          m = item.module.trim().toUpperCase();
          a = item.action.trim().toUpperCase();
        }
      }

      if (m && a) {
        const uniqueKey = `${m}:${a}`;
        if (!seen.has(uniqueKey)) {
          seen.add(uniqueKey);
          normalizedList.push({ module: m, action: a });
        }
      }
    }

    const previousKeys = role.rolePermissions.map((rp) =>
      toPermissionKey(rp.permission.module, rp.permission.action),
    );
    const newKeys = normalizedList.map((p) => toPermissionKey(p.module, p.action));

    const added = newKeys.filter((k) => !previousKeys.includes(k));
    const removed = previousKeys.filter((k) => !newKeys.includes(k));

    // Clear existing permissions for this role
    await this.prisma.rolePermission.deleteMany({
      where: { roleId: role.id },
    });

    // Ensure permission records exist and link them
    for (const p of normalizedList) {
      let permRecord = await this.prisma.permission.findUnique({
        where: {
          module_action: {
            module: p.module,
            action: p.action,
          },
        },
      });
      if (!permRecord) {
        const standardMatch = STANDARD_PERMISSIONS.find(
          (sp) => sp.module === p.module && sp.action === p.action,
        );
        permRecord = await this.prisma.permission.create({
          data: {
            module: p.module,
            action: p.action,
            description: standardMatch?.description || `${p.action} permission for ${p.module}`,
          },
        });
      }
      if (permRecord) {
        await this.prisma.rolePermission.create({
          data: {
            roleId: role.id,
            permissionId: permRecord.id,
          },
        });
      }
    }

    // Update permissionsUpdatedAt timestamp on role
    const now = new Date();
    await this.prisma.role.update({
      where: { id: role.id },
      data: { permissionsUpdatedAt: now },
    }).catch(() => null);

    // If role is linked to a designation, update affected employees and trigger real-time refresh
    let desigId = role.designationId;
    if (!desigId) {
      const matchingDesig = await this.prisma.designation.findFirst({
        where: {
          OR: [
            { name: { equals: role.name, mode: 'insensitive' } },
            { name: { equals: role.name.replace(/_/g, ' '), mode: 'insensitive' } },
          ],
        },
        select: { id: true },
      });
      if (matchingDesig) desigId = matchingDesig.id;
    }

    if (desigId) {
      const activeEmps = await this.prisma.employee.findMany({
        where: { designationId: desigId, status: 'ACTIVE' },
        select: { id: true },
      });
      const empIds = activeEmps.map((e) => e.id);
      if (empIds.length > 0) {
        await this.prisma.employee.updateMany({
          where: { id: { in: empIds } },
          data: { permissionsUpdatedAt: now },
        }).catch(() => null);
      }
      if (this.planScheduleGateway) {
        this.planScheduleGateway.notifyDesignationPermissionsUpdated(desigId, empIds);
      }
    }

    // Audit Log recording
    try {
      await this.prisma.auditLog.create({
        data: {
          customerId: role.customerId || adminUser?.customerId || null,
          userId: adminUser?.id || adminUser?.userId || null,
          userName: adminUser?.firstName ? `${adminUser.firstName} ${adminUser.lastName || ''}`.trim() : adminUser?.email,
          userRole: adminUser?.role || 'ADMIN',
          source: 'ADMIN_PANEL',
          action: 'UPDATE',
          module: 'Settings',
          description: `Updated permissions for role "${role.name}" (added: ${added.length}, removed: ${removed.length})`,
          entityType: 'RolePermission',
          entityId: String(role.id),
          details: {
            roleId: role.id,
            roleName: role.name,
            added,
            removed,
            totalAssigned: newKeys.length,
          },
        },
      });
    } catch (auditErr) {
      this.logger.warn(`Failed to log audit for updateRolePermissions: ${auditErr}`);
    }

    return this.getRolePermissions(role.id);
  }

  async logout(refreshToken?: string, accessToken?: string) {
    let revokedRefreshTokens = 0;
    if (typeof refreshToken === 'string' && refreshToken.length > 0) {
      const result = await this.prisma.refreshToken.updateMany({
        where: { token: refreshToken, isRevoked: false },
        data: { isRevoked: true },
      });
      revokedRefreshTokens = result.count;
    }

    let revokedAccessToken = false;
    if (typeof accessToken === 'string' && accessToken.length > 0) {
      const cleanToken = accessToken.replace(/^Bearer\s+/i, '').trim();
      const secrets = Array.from(new Set([
        this.configService.get<string>('JWT_SECRET'),
        process.env.JWT_SECRET,
        this.configService.get<string>('JWT_ACCESS_SECRET'),
        process.env.JWT_ACCESS_SECRET,
      ].map((secret) => secret?.replace(/^['"]|['"]$/g, '').trim()).filter(Boolean)));

      let payload: any = null;
      for (const secret of secrets) {
        try {
          payload = this.jwtService.verify(cleanToken, { secret, ignoreExpiration: true });
          break;
        } catch {
          // Check the legacy access-token secret as well.
        }
      }

      const userId = Number(payload?.sub ?? payload?.userId ?? payload?.id);
      if (payload && Number.isInteger(userId) && userId > 0) {
        const digest = crypto.createHash('sha256').update(cleanToken).digest('hex');
        const marker = `qb-revoked-access:${digest}`;
        const existing = await this.prisma.session.findFirst({ where: { device: marker }, select: { id: true } });
        if (!existing) {
          await this.prisma.session.create({ data: { userId, device: marker } });
        }
        revokedAccessToken = true;
      }
    }

    this.emitAuthEvent('AUTH_LOGOUT_TRIGGERED', {
      revokedRefreshTokens,
      revokedAccessToken,
      reason: 'EXPLICIT_LOGOUT',
    });

    return {
      success: true,
      revokedRefreshTokens,
      revokedAccessToken,
      message: 'Logged out successfully',
    };
  }

  private parseDurationToSeconds(raw: string | number | undefined, fallbackSeconds: number): number {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
    if (typeof raw !== 'string') return fallbackSeconds;
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) return Math.max(60, Number(trimmed));
    const match = trimmed.match(/^(\d+)\s*(s|m|h|d)$/i);
    if (!match) return fallbackSeconds;
    const num = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (unit === 's') return num;
    if (unit === 'm') return num * 60;
    if (unit === 'h') return num * 3600;
    if (unit === 'd') return num * 86400;
    return fallbackSeconds;
  }

  private emitAuthEvent(event: string, meta: Record<string, any> = {}) {
    try {
      const sanitized: Record<string, any> = {
        event,
        timestamp: new Date().toISOString(),
        environment: process.env.NODE_ENV || 'development',
      };
      for (const [key, value] of Object.entries(meta)) {
        if (value === undefined) continue;
        if (/token|password|secret|authorization|cookie|otp/i.test(key)) continue;
        sanitized[key] = value;
      }
      this.logger.log(`[AUTH_EVENT] ${JSON.stringify(sanitized)}`);
    } catch {
      // Never block auth flow on telemetry
    }
  }

  private async generateTokens(
    userId: number,
    customerId: number | null,
    email: string,
    role?: string,
    roleType?: string,
    roleId?: number | null,
    options?: { rememberMe?: boolean },
  ) {
    const resolvedRole = role || (customerId ? 'TENANT_ADMIN' : 'SUPER_ADMIN');
    const resolvedRoleType = roleType || role || (customerId ? RoleType.CUSTOMER_ADMIN : RoleType.SUPER_ADMIN);
    const rememberMe = Boolean(options?.rememberMe);
    const isAdminSession = ['SUPER_ADMIN', 'ADMIN', 'TENANT_ADMIN', 'CUSTOMER_ADMIN']
      .includes(String(resolvedRole).toUpperCase());

    const payload: any = {
      sub: userId,
      userId,
      customerId,
      email,
      role: resolvedRole,
      roleType: resolvedRoleType,
      roleId: roleId ?? null,
    };

    const accessExpiresIn =
      this.configService.get('JWT_ACCESS_EXPIRES_IN') ||
      this.configService.get('JWT_EXPIRATION') ||
      '15m';

    const accessTtlSeconds = this.parseDurationToSeconds(accessExpiresIn, 900);

    const accessSecret = (
      this.configService.get<string>('JWT_SECRET') ||
      process.env.JWT_SECRET ||
      'quikboom_super_secret_jwt_access_key_2026'
    )
      .replace(/^["']|["']$/g, '')
      .trim();

    const accessToken = this.jwtService.sign(payload, {
      secret: accessSecret,
      expiresIn: accessExpiresIn,
    });

    const configuredRefreshExpiresIn =
      this.configService.get('JWT_REFRESH_EXPIRES_IN') ||
      this.configService.get('JWT_REFRESH_EXPIRATION');
    const refreshExpiresIn = isAdminSession
      ? '7d'
      : configuredRefreshExpiresIn || (rememberMe ? '30d' : '24h');
    const refreshTtlSeconds = this.parseDurationToSeconds(
      refreshExpiresIn,
      isAdminSession ? 7 * 86400 : rememberMe ? 30 * 86400 : 86400,
    );

    const refreshPayload = {
      sub: userId,
      customerId,
      email,
      role: resolvedRole,
      roleType: resolvedRoleType,
      rememberMe,
      jti: `${userId}-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`,
    };

    const refreshSecret = (
      this.configService.get<string>('JWT_REFRESH_SECRET') ||
      process.env.JWT_REFRESH_SECRET ||
      'quikboom_super_secret_jwt_refresh_key_2026'
    )
      .replace(/^["']|["']$/g, '')
      .trim();

    const refreshToken = this.jwtService.sign(refreshPayload, {
      secret: refreshSecret,
      expiresIn: refreshExpiresIn,
    });

    const nowMs = Date.now();
    const accessTokenExpiresAt = new Date(nowMs + accessTtlSeconds * 1000).toISOString();
    const refreshTokenExpiresDate = new Date(nowMs + refreshTtlSeconds * 1000);

    await this.prisma.refreshToken.create({
      data: {
        userId,
        token: refreshToken,
        expiresAt: refreshTokenExpiresDate,
      },
    });

    const configuredInactivityTimeout = Number(
      this.configService.get('ADMIN_INACTIVITY_TIMEOUT_SECONDS') ||
      process.env.ADMIN_INACTIVITY_TIMEOUT_SECONDS ||
      1800,
    );
    const inactivityTimeoutSeconds = isAdminSession
      ? 7 * 86400
      : configuredInactivityTimeout;

    return {
      accessToken,
      refreshToken,
      expiresIn: accessTtlSeconds,
      accessTokenExpiresAt,
      refreshTokenExpiresAt: refreshTokenExpiresDate.toISOString(),
      sessionPolicy: {
        accessTokenTtlSeconds: accessTtlSeconds,
        refreshTokenTtlSeconds: refreshTtlSeconds,
        rememberMe,
        inactivityTimeoutSeconds: Number.isFinite(inactivityTimeoutSeconds) ? inactivityTimeoutSeconds : 1800,
      },
    };
  }

  /**
   * Secure Super Admin Password Recovery and Session Revocation Utility.
   * Updates only the intended root administrator account, hashes password using bcrypt (10 rounds),
   * assigns/preserves SUPER_ADMIN role, revokes stale refresh tokens & active sessions, and logs an AuditLog event.
   */
  async recoverSuperAdminPassword(newPassword: string, targetEmailOrId?: string | number) {
    if (!newPassword || newPassword.length < 6) {
      throw new BadRequestException('Password must be at least 6 characters long.');
    }

    const emailVariants = targetEmailOrId && typeof targetEmailOrId === 'string'
      ? this.getEmailLookupVariants(targetEmailOrId)
      : ['admin@quikboom.com', 'admin@quickboom.com'];

    let user = await this.prisma.user.findFirst({
      where: {
        OR: [
          { id: typeof targetEmailOrId === 'number' ? targetEmailOrId : 1 },
          ...emailVariants.map((e) => ({ email: { equals: e, mode: 'insensitive' as const } })),
        ],
      },
      include: {
        userRoles: { include: { role: true } },
      },
    });

    if (!user) {
      throw new NotFoundException('Super Admin user account not found.');
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);

    // 1. Update user password and ensure active status
    const updatedUser = await this.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        isActive: true,
        isVerified: true,
        deletedAt: null,
      },
    });

    // 2. Ensure SUPER_ADMIN role is attached
    let superAdminRole = await this.prisma.role.findFirst({
      where: {
        OR: [
          { type: RoleType.SUPER_ADMIN },
          { name: 'SUPER_ADMIN' },
          { name: 'Super Administrator' },
        ],
      },
    });
    if (!superAdminRole) {
      superAdminRole = await this.prisma.role.create({
        data: {
          name: 'Super Administrator',
          type: RoleType.SUPER_ADMIN,
          description: 'Platform Super Administrator with full system control',
        },
      });
    }

    await this.prisma.userRole.upsert({
      where: {
        userId_roleId: {
          userId: updatedUser.id,
          roleId: superAdminRole.id,
        },
      },
      create: {
        userId: updatedUser.id,
        roleId: superAdminRole.id,
      },
      update: {},
    });

    // 3. Revoke all stale refresh tokens
    const revokedTokens = await this.prisma.refreshToken.updateMany({
      where: { userId: updatedUser.id, isRevoked: false },
      data: { isRevoked: true },
    });

    // 4. Terminate active sessions
    const deletedSessions = await this.prisma.session.deleteMany({
      where: { userId: updatedUser.id },
    });

    // 5. Create audit log entry
    await this.prisma.auditLog.create({
      data: {
        userId: updatedUser.id,
        userName: `${updatedUser.firstName} ${updatedUser.lastName}`.trim(),
        userRole: 'SUPER_ADMIN',
        source: 'ADMIN_RECOVERY',
        action: 'PASSWORD_RESET',
        module: 'Security',
        description: 'Super Admin password recovered and sessions revoked securely via recovery utility.',
        status: 'SUCCESS',
        details: {
          targetUserId: updatedUser.id,
          targetEmail: updatedUser.email,
          revokedTokensCount: revokedTokens.count,
          deletedSessionsCount: deletedSessions.count,
          timestamp: new Date().toISOString(),
        },
      },
    });

    return {
      success: true,
      userId: updatedUser.id,
      email: updatedUser.email,
      role: 'SUPER_ADMIN',
      revokedTokensCount: revokedTokens.count,
      deletedSessionsCount: deletedSessions.count,
      message: 'Super Admin password successfully updated, sessions revoked, and audit log recorded.',
    };
  }

  async checkApplicationAccess(application: string, user: any) {
    const app = String(application || '').trim().toLowerCase().replace(/[\s-]+/g, '_');

    if (app === 'company_admin' || app === 'company-admin') {
      const userRole = String(user?.role || '').toUpperCase().replace(/[\s_-]+/g, '');
      const userRoles = Array.isArray(user?.userRoles) ? user.userRoles : [];
      const hasAdminRole =
        userRole === 'SUPERADMIN' ||
        userRole === 'CUSTOMERADMIN' ||
        userRole === 'TENANTADMIN' ||
        userRoles.some((ur: any) => {
          const type = String(ur?.role?.type || '').toUpperCase();
          return type === RoleType.SUPER_ADMIN || type === RoleType.CUSTOMER_ADMIN || type === RoleType.TENANT_ADMIN;
        });

      if (hasAdminRole) {
        return {
          success: true,
          allowed: true,
          application: 'company_admin',
          category: userRole === 'SUPERADMIN' ? 'SUPER_ADMIN' : 'TENANT_ADMIN',
          role: String(user?.role || ''),
          companyId: user?.customerId || user?.employee?.customerId || null,
          department: user?.employee?.department?.name || null,
          permissions: this.resolvePermissions(user),
        };
      }
      return {
        success: true,
        allowed: false,
        application: 'company_admin',
        reason: 'Your account is not authorized to access the Admin application. Only existing Admin Panel accounts can log in.',
      };
    }

    if (app === 'crm') {
      try {
        const category = await assertCrmAppEmployee(this.prisma, user);
        return {
          success: true,
          allowed: true,
          application: 'crm',
          category,
          role: String(user?.role || ''),
          companyId: user?.customerId || user?.employee?.customerId || null,
          department: user?.employee?.department?.name || null,
        };
      } catch (error) {
        return {
          success: true,
          allowed: false,
          application: 'crm',
          reason: error instanceof ForbiddenException
            ? (error.getResponse() as any)?.message || error.message
            : 'CRM access denied.',
        };
      }
    }

    return {
      success: false,
      allowed: false,
      application: app || null,
      reason: `Unknown application: ${application}. Valid applications: company_admin, crm.`,
    };
  }

  private resolvePermissions(user: any): string[] {
    const permissions = Array.isArray(user?.permissions) ? user.permissions : [];
    return permissions.map((p: any) => `${p?.module || ''}.${p?.action || ''}`).filter(Boolean);
  }
}
