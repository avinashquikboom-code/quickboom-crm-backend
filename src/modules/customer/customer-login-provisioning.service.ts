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
  canonicalCustomerId?: number;
  userCreated: boolean;
  userExisted: boolean;
  /** True only when THIS call wrote the temporary default password. */
  passwordInitialized: boolean;
  loginPhoneAvailable: boolean;
  /** Safe, human-readable reason. Never contains the password. */
  error?: string;
  errorCode?: string;
  duplicateConflict?: {
    leadId: number | null;
    newCustomerId: number;
    existingCustomerId: number | null;
    existingUserId: number;
    maskedEmail: string;
  };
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

  private maskEmail(email?: string | null): string {
    const raw = String(email || '').trim();
    const at = raw.indexOf('@');
    if (at <= 1) return raw ? '***' : '';
    return `${raw[0]}***${raw.slice(at - 1)}`;
  }

  private maskPhone(phone?: string | null): string {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 4) return digits ? '***' : '';
    return `***${digits.slice(-4)}`;
  }

  private last10Digits(phone?: string | null): string {
    const digits = String(phone || '').replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : digits;
  }

  private logWonLink(
    step: string,
    ctx: {
      correlationId?: string;
      leadId?: number | null;
      customerId?: number;
      existingAccountId?: number | null;
      outcome?: string;
      errorCode?: string;
      reason?: string;
      durationMs?: number;
      extra?: Record<string, any>;
    },
  ) {
    this.logger.log(
      `[WON_CUSTOMER_LINK] ${step} ${JSON.stringify({
        operation: 'WON_CUSTOMER_LINK',
        ...ctx,
      })}`,
    );
  }

  async provision(
    params: ProvisionCustomerLoginParams,
  ): Promise<ProvisionCustomerLoginResult> {
    const startedAt = Date.now();
    const customerId = Number(params.customerId);
    const correlationId = `won_${customerId}_${startedAt.toString(36)}`;
    const syntheticEmail = this.syntheticEmail(params.phone);
    const effectiveEmail = params.loginEmail || syntheticEmail;

    this.logWonLink('START', {
      correlationId,
      leadId: params.leadId ?? null,
      customerId,
      outcome: 'STARTED',
      extra: { source: params.source },
    });
    this.logWonLink('EMAIL_NORMALIZED', {
      correlationId,
      leadId: params.leadId ?? null,
      customerId,
      extra: {
        maskedEmail: this.maskEmail(effectiveEmail),
        maskedPhone: this.maskPhone(params.phone),
      },
    });

    if (!effectiveEmail) {
      const error =
        'A valid email address or 10-digit mobile number is required to provision the customer login account.';
      await this.recordStatus(customerId, 'PENDING', error);
      this.logWonLink('FAILED', {
        correlationId,
        leadId: params.leadId ?? null,
        customerId,
        outcome: 'PENDING',
        errorCode: 'MISSING_LOGIN_IDENTIFIER',
        reason: error,
        durationMs: Date.now() - startedAt,
      });
      return this.result('PENDING', { error, errorCode: 'MISSING_LOGIN_IDENTIFIER' });
    }

    let outcome: Outcome;
    try {
      const run = (tx: any) => this.provisionInTransaction(tx, params, effectiveEmail, correlationId);
      // Real PrismaClient always has $transaction; lightweight test doubles may not.
      outcome =
        typeof (this.prisma as any).$transaction === 'function'
          ? await this.prisma.$transaction(run, { timeout: 20000 })
          : await run(this.prisma);
    } catch (err: any) {
      const error = this.safeError(err);
      this.logWonLink('FAILED', {
        correlationId,
        leadId: params.leadId ?? null,
        customerId,
        outcome: 'FAILED',
        errorCode: 'PROVISION_TX_ERROR',
        reason: error,
        durationMs: Date.now() - startedAt,
      });
      await this.recordStatus(customerId, 'FAILED', error);
      return this.result('FAILED', { error, errorCode: 'PROVISION_TX_ERROR' });
    }

    if (outcome.error) {
      await this.recordStatus(customerId, 'FAILED', outcome.error);
      this.logWonLink('FAILED', {
        correlationId,
        leadId: params.leadId ?? null,
        customerId,
        existingAccountId: outcome.duplicateConflict?.existingUserId ?? null,
        outcome: 'FAILED',
        errorCode: outcome.errorCode || 'PROVISION_FAILED',
        reason: outcome.error,
        durationMs: Date.now() - startedAt,
      });
      return this.result('FAILED', outcome);
    }
    const targetCustomerId = outcome.canonicalCustomerId || customerId;
    await this.recordStatus(targetCustomerId, 'PROVISIONED', null);
    this.logWonLink('SUCCESS', {
      correlationId,
      leadId: params.leadId ?? null,
      customerId: targetCustomerId,
      existingAccountId: outcome.userId ?? null,
      outcome: 'PROVISIONED',
      durationMs: Date.now() - startedAt,
    });
    if (outcome.passwordInitialized) {
      this.logger.log(
        `[LOGIN_PROVISIONING] Customer #${targetCustomerId} user #${outcome.userId}: temporary default password initialized (${params.source}; no forced change).`,
      );
      await this.audit(targetCustomerId, outcome.userId, params, outcome);
    }
    return this.result('PROVISIONED', outcome);
  }

  private async provisionInTransaction(
    tx: any,
    params: ProvisionCustomerLoginParams,
    effectiveEmail: string,
    correlationId?: string,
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
        this.logWonLink('DUPLICATE_EMAIL_FOUND', {
          correlationId,
          leadId: params.leadId ?? null,
          customerId,
          existingAccountId: user.id,
          extra: { existingCustomerId: user.customerId ?? null },
        });

        const existingCustomer =
          !linkedEmployee && user.customerId && typeof tx.customer?.findUnique === 'function'
            ? await tx.customer.findUnique({
                where: { id: Number(user.customerId) },
                select: {
                  id: true,
                  phone: true,
                  email: true,
                  leadId: true,
                  deletedAt: true,
                  isDeleted: true,
                },
              })
            : null;

        const incomingPhone10 = this.last10Digits(params.phone);
        const existingPhone10 = this.last10Digits(existingCustomer?.phone || user.phone);
        const phoneMatches =
          Boolean(incomingPhone10) && Boolean(existingPhone10) && incomingPhone10 === existingPhone10;
        const existingDeleted = Boolean(
          existingCustomer && (existingCustomer.deletedAt || existingCustomer.isDeleted),
        );
        const sameLeadOrUnlinked =
          !existingCustomer?.leadId ||
          (params.leadId != null && Number(existingCustomer.leadId) === Number(params.leadId));

        if (!linkedEmployee && existingCustomer && !existingDeleted && phoneMatches && sameLeadOrUnlinked) {
          this.logWonLink('ACCOUNT_OWNERSHIP_VALIDATION', {
            correlationId,
            leadId: params.leadId ?? null,
            customerId,
            existingAccountId: user.id,
            outcome: 'VERIFIED_SAME_CUSTOMER',
          });
          this.logWonLink('CANONICAL_CUSTOMER_SELECTED', {
            correlationId,
            leadId: params.leadId ?? null,
            customerId: existingCustomer.id,
            existingAccountId: user.id,
            outcome: 'REUSED_CANONICAL_CUSTOMER',
          });
          if (params.leadId && !existingCustomer.leadId && typeof tx.customer?.update === 'function') {
            await tx.customer.update({
              where: { id: existingCustomer.id },
              data: { leadId: Number(params.leadId) },
            });
            this.logWonLink('LEAD_LINKED', {
              correlationId,
              leadId: params.leadId,
              customerId: existingCustomer.id,
              outcome: 'LINKED',
            });
          }
          await tx.user.update({
            where: { id: user.id },
            data: { isActive: true, isVerified: true },
          });
          this.logWonLink('LOGIN_ACTIVATION', {
            correlationId,
            leadId: params.leadId ?? null,
            customerId: existingCustomer.id,
            existingAccountId: user.id,
            outcome: 'ACTIVATED_EXISTING_CREDENTIALS',
          });
          return {
            ...base,
            userId: user.id,
            canonicalCustomerId: existingCustomer.id,
            userExisted: true,
            loginPhoneAvailable: Boolean(user.phone),
          };
        }

        if (!linkedEmployee && (!user.customerId || existingDeleted)) {
          this.logWonLink('ACCOUNT_OWNERSHIP_VALIDATION', {
            correlationId,
            leadId: params.leadId ?? null,
            customerId,
            existingAccountId: user.id,
            outcome: 'REATTACHED_ORPHAN_OR_DELETED_CUSTOMER_USER',
          });
          await tx.user.update({
            where: { id: user.id },
            data: { customerId, isActive: true, isVerified: true },
          });
          return {
            ...base,
            userId: user.id,
            canonicalCustomerId: customerId,
            userExisted: true,
            loginPhoneAvailable: Boolean(user.phone),
          };
        }

        this.logWonLink('ACCOUNT_OWNERSHIP_VALIDATION', {
          correlationId,
          leadId: params.leadId ?? null,
          customerId,
          existingAccountId: user.id,
          outcome: 'OWNERSHIP_MISMATCH',
          errorCode: 'DUPLICATE_EMAIL_OWNERSHIP_MISMATCH',
        });
        return {
          ...base,
          userExisted: true,
          error:
            'This email already belongs to another customer account. Contact support to link it safely.',
          errorCode: 'DUPLICATE_EMAIL_OWNERSHIP_MISMATCH',
          duplicateConflict: {
            leadId: params.leadId ?? null,
            newCustomerId: customerId,
            existingCustomerId: user.customerId ? Number(user.customerId) : null,
            existingUserId: user.id,
            maskedEmail: this.maskEmail(effectiveEmail),
          },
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
      canonicalCustomerId: o.canonicalCustomerId,
      userCreated: Boolean(o.userCreated),
      userExisted: Boolean(o.userExisted),
      passwordInitialized: Boolean(o.passwordInitialized),
      loginPhoneAvailable: Boolean(o.loginPhoneAvailable),
      errorCode: o.errorCode,
      error: o.error,
      duplicateConflict: o.duplicateConflict,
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
