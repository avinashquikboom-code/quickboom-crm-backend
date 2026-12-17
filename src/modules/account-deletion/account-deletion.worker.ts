import { SubscriptionStatus } from '@prisma/client';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CustomerService } from '../customer/customer.service';
import { AccountDeletionService } from './account-deletion.service';
import { DELETION_STAGES, DeletionStage, STALE_LOCK_MS } from './account-deletion.constants';

/**
 * Executes APPROVED deletion requests stage by stage.
 *  - Claiming is an atomic UPDATE, so two workers/instances never run the same request.
 *  - Completed stages are persisted and skipped on retry (idempotent, never repeated destructively).
 *  - COMPLETED is written only after VERIFY proves every mandatory stage took effect.
 *  - The destructive logic is the EXISTING CustomerService.remove / permanentDeleteCustomer
 *    (same code the Recycle Bin uses), invoked as the approving Super Admin.
 */
@Injectable()
export class AccountDeletionWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AccountDeletionWorker.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly customers: CustomerService,
    private readonly deletion: AccountDeletionService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    setTimeout(() => this.trigger(), 15000);
    this.timer = setInterval(() => this.trigger(), 30000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Fire-and-forget; safe to call repeatedly. */
  trigger() {
    setImmediate(() => {
      this.drain().catch((e) => this.logger.error(`Deletion worker error: ${e?.message}`));
    });
  }

  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const claimed = await this.claimNext();
        if (!claimed) break;
        await this.execute(claimed);
      }
    } finally {
      this.running = false;
    }
  }

  async claimNext() {
    const staleBefore = new Date(Date.now() - STALE_LOCK_MS);
    const cand = await this.prisma.customerDeletionRequest.findFirst({
      where: { OR: [{ status: 'APPROVED' }, { status: 'PROCESSING', lockedAt: { lt: staleBefore } }] },
      orderBy: { approvedAt: 'asc' },
    });
    if (!cand) return null;
    const res = await this.prisma.customerDeletionRequest.updateMany({
      where: { id: cand.id, status: cand.status, ...(cand.status === 'PROCESSING' ? { lockedAt: cand.lockedAt } : {}) },
      data: { status: 'PROCESSING', lockedAt: new Date(), attemptCount: { increment: 1 }, failureReason: null },
    });
    if (res.count === 0) return null; // lost the race; another worker owns it
    return this.prisma.customerDeletionRequest.findUnique({ where: { id: cand.id } });
  }

  async execute(request: any) {
    const done = new Set<string>(Array.isArray(request.completedStages) ? request.completedStages : []);
    const cid: number | null = request.customerId ?? null;
    const actor = { id: request.reviewedBy ?? null, role: 'SUPER_ADMIN', name: request.reviewedByName || 'Super Admin' };
    const reason = `Account deletion request #${request.id} approved by ${request.reviewedByName || 'Super Admin'}`;

    for (const stage of DELETION_STAGES) {
      if (done.has(stage)) continue;
      await this.prisma.customerDeletionRequest.update({ where: { id: request.id }, data: { currentStage: stage, lockedAt: new Date() } });
      try {
        await this.runStage(stage, cid, actor, reason);
        done.add(stage);
        await this.prisma.customerDeletionRequest.update({
          where: { id: request.id },
          data: { completedStages: Array.from(done), stageLog: await this.appendLog(request.id, { stage, ok: true }) },
        });
      } catch (e: any) {
        await this.fail(request, stage, e);
        return;
      }
    }

    await this.prisma.customerDeletionRequest.update({
      where: { id: request.id },
      data: { status: 'COMPLETED', completedAt: new Date(), currentStage: null, lockedAt: null, failureReason: null },
    });
    await this.deletion.audit(cid, { id: request.reviewedBy, role: 'SUPER_ADMIN', firstName: request.reviewedByName }, 'ACCOUNT_DELETION_COMPLETED',
      `Account deletion request #${request.id} completed.`, { requestId: request.id, stages: Array.from(done) });
    await this.deletion.notifyCustomer(cid ?? 0, request.id, 'Your account has been deleted',
      'Your QB Suite account and associated services have been permanently deleted according to our data-retention policy.', 'ACCOUNT_DELETION_COMPLETED', false, request.customerSnapshot);
    await this.scrubSnapshot(request.id, request.customerSnapshot);
  }

  private async runStage(stage: DeletionStage, cid: number | null, actor: any, reason: string) {
    if (!cid) return; // customer row already hard-deleted by an earlier attempt
    const customer = await this.prisma.customer.findUnique({ where: { id: cid } });
    if (stage === 'VERIFY') return this.verify(cid); // always runs: it is the proof for COMPLETED
    if (!customer || customer.permanentlyDeletedAt) return; // already gone: stage is a no-op (idempotent)
    switch (stage) {
      case 'REVOKE_ACCESS':
        // Soft delete = isDeleted + users deactivated + refresh tokens revoked + sessions/device
        // tokens deleted + subscriptions/schedules/works/tasks/visits cancelled. JwtStrategy then
        // answers CUSTOMER_ACCOUNT_DELETED for every existing access token.
        if (!customer.isDeleted && !customer.deletedAt) {
          await this.customers.remove(cid, actor, reason);
        }
        return;
      case 'PERMANENT_DELETE':
        await this.customers.permanentDeleteCustomer(cid, actor, reason, { confirm: true });
        return;
    }
  }

  /** Mandatory-stage proof. Any leftover blocks COMPLETED. */
  async verify(cid: number) {
    const customer = await this.prisma.customer.findUnique({ where: { id: cid } });
    if (!customer) return; // hard-deleted: nothing can remain reachable via this id
    const problems: string[] = [];
    if (!customer.permanentlyDeletedAt) problems.push('customer not marked permanently deleted');
    const [users, openWorks, openTasks, openVisits, openSubs, schedules] = await Promise.all([
      this.prisma.user.count({ where: { customerId: cid } }),
      this.prisma.work.count({ where: { customerId: cid } }),
      this.prisma.task.count({ where: { customerId: cid } }),
      this.prisma.visit.count({ where: { customerId: cid } }),
      this.prisma.customerSubscription.count({ where: { customerId: cid, status: { in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIAL, SubscriptionStatus.PENDING, SubscriptionStatus.PAST_DUE] } } }),
      this.prisma.monthlySchedule.count({ where: { customerId: cid } }),
    ]);
    if (users) problems.push(`${users} user account(s) remain`);
    if (openWorks) problems.push(`${openWorks} work(s) remain`);
    if (openTasks) problems.push(`${openTasks} task(s) remain`);
    if (openVisits) problems.push(`${openVisits} visit(s) remain`);
    if (openSubs) problems.push(`${openSubs} active subscription(s) remain`);
    if (schedules) problems.push(`${schedules} schedule(s) remain`);
    if (problems.length) throw new Error(`Verification failed: ${problems.join('; ')}`);
  }

  private async fail(request: any, stage: string, e: any) {
    const message = String(e?.message || e).slice(0, 500);
    this.logger.error(`Deletion request #${request.id} failed at ${stage}: ${message}`);
    // A partial failure must never leave the customer able to sign in.
    if (request.customerId) await this.emergencyLockout(request.customerId).catch(() => undefined);
    await this.prisma.customerDeletionRequest.update({
      where: { id: request.id },
      data: {
        status: 'FAILED',
        failureReason: `${stage}: ${message}`,
        lockedAt: null,
        stageLog: await this.appendLog(request.id, { stage, ok: false, error: message }),
      },
    });
    await this.deletion.audit(request.customerId ?? null, { id: request.reviewedBy, role: 'SUPER_ADMIN', firstName: request.reviewedByName }, 'ACCOUNT_DELETION_FAILED',
      `Account deletion request #${request.id} failed at ${stage}.`, { requestId: request.id, stage, error: message });
    if (request.attemptCount <= 1 && request.customerId) {
      await this.deletion.notifyCustomer(request.customerId, request.id, 'Account deletion needs attention',
        'We could not finish deleting your account. Our team has been notified and will retry.', 'ACCOUNT_DELETION_FAILED', false, request.customerSnapshot);
    }
  }

  /** Last-resort lock: deactivate logins and revoke tokens even if the main stage rolled back. */
  private async emergencyLockout(cid: number) {
    await this.prisma.user.updateMany({ where: { customerId: cid }, data: { isActive: false } });
    await this.prisma.refreshToken.updateMany({ where: { user: { customerId: cid }, isRevoked: false }, data: { isRevoked: true } });
    await this.prisma.userDeviceToken.deleteMany({ where: { user: { customerId: cid } } });
  }

  private async appendLog(id: number, entry: Record<string, any>) {
    const cur = await this.prisma.customerDeletionRequest.findUnique({ where: { id }, select: { stageLog: true } });
    const log = Array.isArray(cur?.stageLog) ? (cur!.stageLog as any[]) : [];
    return [...log, { ...entry, at: new Date().toISOString() }] as any;
  }

  /** After the completion notice, drop the contact details kept only for notifying the customer. */
  private async scrubSnapshot(id: number, snap: any) {
    const name = String(snap?.name || '');
    await this.prisma.customerDeletionRequest.update({
      where: { id },
      data: { customerSnapshot: { name: name ? `${name.slice(0, 1)}***` : null, scrubbed: true } as any },
    });
  }
}
