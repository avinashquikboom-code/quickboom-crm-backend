import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  hashCustomerPassword,
  resolveCustomerDefaultTempPassword,
} from '../../common/utils/customer-default-password.util';

export type LoginProvisioningStatus = 'PENDING' | 'PROVISIONED' | 'FAILED';

export interface ProvisionCustomerLoginParams {
  customerId: number;
  leadId?: number | null;
  /** Already validated login email (null when only a mobile number is available). */
  loginEmail: string | null;
  /** Already normalized phone (digits/E.164 as stored on User.phone). */
  phone: string | null;
  firstName?: string | null;
  lastName?: string | null;
  customerActive?: boolean;
  source: 'LEAD_WON' | 'BACKFILL' | 'RETRY' | 'REPAIR';
}

export interface ProvisionCustomerLoginResult {
  status: LoginProvisioningStatus;
  success: boolean;
  userId?: number;
  userCreated: boolean;
  userExisted: boolean;
  /** True only when THIS call wrote the temporary default password. */
  passwordInitialized: boolean;
  loginPhoneAvailable: boolean;
  /** Safe, human-readable reason. Never contains the password. */
  error?: string;
}

type Outcome = Omit<ProvisionCustomerLoginResult, 'status' | 'success'> & {
  blocked?: boolean;
};

/**
 * Single place that creates/links the customer portal User for a WON-lead customer
 * and initializes the configured temporary default password.
 *
 * Rules (match the Admin set/reset flow in CustomerService):
 *  - hash: hashCustomerPassword (bcrypt) → User.passwordHash, the field login compares
 *  - isVerified=true, isActive=true (if customer active); mustChangePassword stays false (no forced change)
 *  - an existing password is NEVER overwritten: only a missing/blank hash, or a lead-converted
 *    account that was never set up (isVerified=false — exactly what login reports as
 *    PASSWORD_NOT_SET) is initialized.
 *  - idempotent + serialized per customer by a transaction-scoped advisory lock.
 */
@Injectable()
export class CustomerLoginProvisioningService {
  private readonly logger = new Logger(CustomerLoginProvisioningService.name);

  constructor(private readonly prisma: PrismaService) {}

  async provision(
    params: ProvisionCustomerLoginParams,
  ): Promise<ProvisionCustomerLoginResult> {
    const customerId = Number(params.customerId);
    const syntheticEmail = this.syntheticEmail(params.phone);
    const effectiveEmail = params.loginEmail || syntheticEmail;

    if (!effectiveEmail) {
      const error =
        'A valid email address or 10-digit mobile number is required to provision the customer login account.';
      await this.recordStatus(customerId, 'PENDING', error);
      return this.result('PENDING', { error });
    }

    let outcome: Outcome;
    try {
      const run = (tx: any) => this.provisionInTransaction(tx, params, effectiveEmail);
      // Real PrismaClient always has $transaction; lightweight test doubles may not.
      outcome =
        typeof (this.prisma as any).$transaction === 'function'
          ? await this.prisma.$transaction(run, { timeout: 20000 })
          : await run(this.prisma);
    } catch (err: any) {
      const error = this.safeError(err);
      this.logger.error(
        `[LOGIN_PROVISIONING] Customer #${customerId} (${params.source}) failed: ${error}`,
      );
      await this.recordStatus(customerId, 'FAILED', error);
      return this.result('FAILED', { error });
    }

    if (outcome.error) {
      await this.recordStatus(customerId, 'FAILED', outcome.error);
      return this.result('FAILED', outcome);
    }
    await this.recordStatus(customerId, 'PROVISIONED', null);
    if (outcome.passwordInitialized) {
      this.logger.log(
        `[LOGIN_PROVISIONING] Customer #${customerId} user #${outcome.userId}: temporary default password initialized (${params.source}; no forced change).`,
      );
      await this.audit(customerId, outcome.userId, params, outcome);
    }
    return this.result('PROVISIONED', outcome);
  }

  private async provisionInTransaction(
    tx: any,
    params: ProvisionCustomerLoginParams,
    effectiveEmail: string,
  ): Promise<Outcome> {
    const customerId = Number(params.customerId);
    if (typeof tx.$executeRaw === 'function') {
      // Serialize concurrent provisioning of the same customer (double-click, retry + WON race).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(7311::int, ${customerId}::int)`;
    }

    const base: Outcome = {
      userCreated: false,
      userExisted: false,
      passwordInitialized: false,
      loginPhoneAvailable: false,
    };

    const customerRole = await this.ensureCustomerRole(tx, customerId);

    let user: any = params.loginEmail
      ? await tx.user.findFirst({
          where: { email: { equals: params.loginEmail, mode: 'insensitive' }, deletedAt: null },
          include: { userRoles: true },
        })
      : null;
    if (!user && params.phone) {
      user = await tx.user.findFirst({
        where: { phone: params.phone, deletedAt: null },
        include: { userRoles: true },
      });
      if (
        user &&
        params.loginEmail &&
        String(user.email).toLowerCase() !== params.loginEmail
      ) {
        return {
          ...base,
          error: 'The lead mobile number is already linked to a different login email.',
        };
      }
    }
    if (!user && !params.loginEmail && syntheticOnly(effectiveEmail)) {
      user = await tx.user.findFirst({
        where: { email: { equals: effectiveEmail, mode: 'insensitive' }, deletedAt: null },
        include: { userRoles: true },
      });
    }
    if (!user) {
      // Reuse the customer's own portal account (created earlier under a different email, e.g. the
      // lead email) instead of creating a duplicate. Only when it is unambiguous.
      const own: any[] = !tx.user.findMany ? [] : await tx.user.findMany({
        where: { customerId, deletedAt: null, employee: null },
        include: { userRoles: true },
        orderBy: { id: 'asc' },
        take: 2,
      });
      if (own.length === 1) user = own[0];
    }

    if (user) {
      const linkedEmployee = tx.employee?.findFirst
        ? await tx.employee.findFirst({
            where: { userId: user.id },
            select: { id: true, customerId: true },
          })
        : null;
      if (
        (linkedEmployee && Number(linkedEmployee.customerId) !== customerId) ||
        (user.customerId && Number(user.customerId) !== customerId)
      ) {
        return {
          ...base,
          userExisted: true,
          error:
            'This email already belongs to another customer account. Contact support to link it safely.',
        };
      }
      if (!user.isActive) {
        return {
          ...base,
          userExisted: true,
          error: 'The existing login account is inactive and was not reactivated.',
        };
      }

      const hasHash =
        typeof user.passwordHash === 'string' && user.passwordHash.trim().length > 0;
      // Same condition auth login uses to answer PASSWORD_NOT_SET for lead-converted accounts.
      const needsPassword = !hasHash || !user.isVerified;

      const data: any = {};
      if (!user.customerId) data.customerId = customerId;
      let loginPhoneAvailable = false;
      if (params.phone) {
        if (user.phone && this.samePhone(user.phone, params.phone)) {
          loginPhoneAvailable = true;
        } else if (!user.phone) {
          const conflict = await tx.user.findFirst({
            where: { phone: params.phone, deletedAt: null },
            select: { id: true },
          });
          if (!conflict) {
            data.phone = params.phone;
            loginPhoneAvailable = true;
          }
        }
      }
      if (needsPassword) {
        data.passwordHash = await hashCustomerPassword(resolveCustomerDefaultTempPassword());
        data.isVerified = true;
        data.mustChangePassword = false;
        if (params.customerActive !== false) data.isActive = true;
      }
      if (Object.keys(data).length) {
        await tx.user.update({ where: { id: user.id }, data });
      }
      if (needsPassword) {
        // Old sessions of a never-set-up account are meaningless; drop them like Admin reset does.
        await tx.refreshToken?.updateMany?.({
          where: { userId: user.id, isRevoked: false },
          data: { isRevoked: true },
        });
        await tx.session?.deleteMany?.({ where: { userId: user.id } });
      }
      await this.ensureUserRole(tx, user, customerRole.id);
      return {
        ...base,
        userId: user.id,
        userExisted: true,
        passwordInitialized: needsPassword,
        loginPhoneAvailable,
      };
    }

    let safePhone: string | null = params.phone;
    if (safePhone) {
      const conflict = await tx.user.findFirst({
        where: { phone: safePhone },
        select: { id: true },
      });
      if (conflict) safePhone = null;
    }
    const created = await tx.user.create({
      data: {
        customerId,
        email: effectiveEmail,
        phone: safePhone,
        firstName: (params.firstName || '').trim() || 'Customer',
        lastName: (params.lastName || '').trim(),
        passwordHash: await hashCustomerPassword(resolveCustomerDefaultTempPassword()),
        isActive: params.customerActive !== false,
        isVerified: true,
        mustChangePassword: false,
      },
    });
    await this.ensureUserRole(tx, { id: created.id, userRoles: [] }, customerRole.id);
    return {
      ...base,
      userId: created.id,
      userCreated: true,
      passwordInitialized: true,
      loginPhoneAvailable: Boolean(safePhone),
    };
  }

  private async ensureCustomerRole(tx: any, customerId: number) {
    let role = await tx.role.findFirst({
      where: { customerId, type: 'CUSTOMER_ADMIN', deletedAt: null },
    });
    if (!role) {
      role = await tx.role.create({
        data: {
          customerId,
          name: 'Customer Administrator',
          type: 'CUSTOMER_ADMIN',
          description: 'Customer portal access',
        },
      });
    }
    return role;
  }

  private async ensureUserRole(tx: any, user: any, roleId: number) {
    const has = (user.userRoles || []).some(
      (ur: any) => Number(ur.roleId ?? ur.role?.id) === Number(roleId),
    );
    if (!has) {
      await tx.userRole.create({ data: { userId: user.id, roleId } });
    }
  }

  private syntheticEmail(phone: string | null): string | null {
    const digits = String(phone || '').replace(/\D/g, '');
    return digits.length >= 10 ? `mobile-${digits}@customer.quikboom.local` : null;
  }

  private samePhone(a: string, b: string) {
    const d = (v: string) => v.replace(/\D/g, '').slice(-10);
    return d(a) === d(b);
  }

  private safeError(err: any): string {
    const code = err?.code ? `${err.code}: ` : '';
    const msg = String(err?.message || 'Unknown error').split('\n').pop() || 'Unknown error';
    return `${code}${msg}`.slice(0, 500);
  }

  private result(
    status: LoginProvisioningStatus,
    o: Partial<Outcome>,
  ): ProvisionCustomerLoginResult {
    return {
      status,
      success: status === 'PROVISIONED',
      userId: o.userId,
      userCreated: Boolean(o.userCreated),
      userExisted: Boolean(o.userExisted),
      passwordInitialized: Boolean(o.passwordInitialized),
      loginPhoneAvailable: Boolean(o.loginPhoneAvailable),
      error: o.error,
    };
  }

  private async recordStatus(
    customerId: number,
    status: LoginProvisioningStatus,
    error: string | null,
  ) {
    try {
      const now = new Date();
      await this.prisma.customer.update({
        where: { id: customerId },
        data: {
          loginProvisioningStatus: status,
          loginProvisioningError: error,
          loginProvisioningUpdatedAt: now,
          loginProvisioningAttempts: { increment: 1 },
          ...(status === 'PROVISIONED' ? { loginProvisionedAt: now } : {}),
        },
      });
    } catch (err: any) {
      this.logger.warn(
        `[LOGIN_PROVISIONING] Could not record status for customer #${customerId}: ${err?.message}`,
      );
    }
  }

  private async audit(
    customerId: number,
    userId: number | undefined,
    params: ProvisionCustomerLoginParams,
    outcome: Outcome,
  ) {
    await this.prisma.auditLog
      ?.create?.({
        data: {
          customerId,
          userId,
          action: 'CUSTOMER_TEMP_PASSWORD_PROVISIONED',
          module: 'Customers',
          entityType: 'Customer',
          entityId: String(customerId),
          details: {
            leadId: params.leadId ?? null,
            userId,
            source: params.source,
            accountCreated: outcome.userCreated,
            mustChangePassword: false,
          },
        },
      })
      ?.catch(() => null);
  }
}

function syntheticOnly(email: string) {
  return /^mobile-\d{10,}@customer\.quikboom\.local$/i.test(email);
}
