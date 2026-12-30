import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isUserSuperAdmin } from '../../common/utils/role.util';

export type AuditActionPolicy =
  | 'DELETE'
  | 'RETAIN_DETACH'
  | 'MARK_LEAD_DELETED'
  | 'CLEANUP_EXTERNAL_FILE'
  | 'BLOCKED_OR_REVIEW';

export interface AuditTableEntry {
  group:
    | 'CRM_DATA'
    | 'CUSTOMER_ACCOUNT_DATA'
    | 'POS_DATA'
    | 'SUBSCRIPTION_DATA'
    | 'PAYMENT_INVOICE_DATA'
    | 'CALENDAR_DATA'
    | 'DOCUMENTS_ATTACHMENTS'
    | 'AUTHENTICATION_DATA';
  module: string;
  tableName: string;
  relationshipType:
    | 'DIRECT_FK'
    | 'ORIGIN_LEAD_FK'
    | 'INDIRECT_VIA_USER'
    | 'INDIRECT_VIA_SUBSCRIPTION'
    | 'POLYMORPHIC_OR_REFERENCE'
    | 'EXTERNAL_STORAGE'
    | 'SHARED_EMAIL_CONFLICT';
  ownership: 'TARGET_CUSTOMER' | 'TARGET_LEAD' | 'RETENTION_DETACHED' | 'SHARED_OR_OTHER_CUSTOMER';
  count: number;
  recordIds: number[];
  oldestCreatedAt: string | null;
  newestUpdatedAt: string | null;
  actionPolicy: AuditActionPolicy;
  reason: string;
}

export interface DataDependencyAuditResult {
  auditedAt: string;
  readOnly: true;
  target: {
    type: 'CUSTOMER' | 'LEAD';
    id: number;
    name: string;
    companyName: string | null;
    email: string | null;
    phone: string | null;
    linkedLeadId: number | null;
    linkedCustomerId: number | null;
    createdAt: string | null;
    updatedAt: string | null;
  };
  summary: {
    totalRecordsFound: number;
    eligibleForDeletionCount: number;
    retainedCount: number;
    externalFilesCount: number;
    blockingCount: number;
    sharedConflictCount: number;
    status: 'SAFE_TO_DELETE' | 'DELETE_WITH_RETENTION' | 'BLOCKED';
    safeToDelete: boolean;
  };
  groups: Record<AuditTableEntry['group'], AuditTableEntry[]>;
  externalFiles: Array<{ source: string; recordId: number; storageKeyOrUrl: string }>;
  sharedConflicts: Array<{
    type: string;
    message: string;
    conflictingCustomerId: number | null;
    conflictingUserId: number | null;
    maskedEmail: string | null;
  }>;
  blockingDependencies: Array<{
    code: string;
    message: string;
    tableName: string;
    count: number;
  }>;
  failedChecks?: Array<{
    group: AuditTableEntry['group'];
    module: string;
    tableName: string;
    error: string;
  }>;
}

function maskEmail(email?: string | null): string | null {
  const e = String(email || '').trim().toLowerCase();
  if (!e || !e.includes('@')) return null;
  const [local, domain] = e.split('@');
  if (local.length <= 2) return `${local[0] || '*'}***@${domain}`;
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

@Injectable()
export class DataDependencyAuditService {
  private readonly logger = new Logger(DataDependencyAuditService.name);
  private readonly dmmfModels: Map<string, Set<string>> = new Map(
    (Prisma?.dmmf?.datamodel?.models || []).map((m) => [
      m.name,
      new Set(m.fields.map((f) => f.name)),
    ]),
  );

  constructor(private readonly prisma: PrismaService) {}

  async auditCustomer(customerId: number | string, user: any): Promise<DataDependencyAuditResult> {
    if (!isUserSuperAdmin(user)) {
      throw new ForbiddenException('Only Super Admin can run customer data dependency audits.');
    }
    const numericId = Number(customerId);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      throw new NotFoundException(`Invalid customer ID: ${customerId}`);
    }

    const customer = await this.prisma.customer.findUnique({
      where: { id: numericId },
      include: { originLead: true },
    });
    if (!customer) {
      throw new NotFoundException(`Customer #${numericId} not found.`);
    }

    return this.buildAudit({
      targetType: 'CUSTOMER',
      customer,
      lead: customer.originLead ?? null,
    });
  }

  async auditLead(leadId: number | string, user: any): Promise<DataDependencyAuditResult> {
    if (!isUserSuperAdmin(user)) {
      throw new ForbiddenException('Only Super Admin can run lead data dependency audits.');
    }
    const numericId = Number(leadId);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      throw new NotFoundException(`Invalid lead ID: ${leadId}`);
    }

    const lead = await this.prisma.lead.findUnique({
      where: { id: numericId },
      include: { convertedCustomer: true },
    });
    if (!lead) {
      throw new NotFoundException(`Lead #${numericId} not found.`);
    }

    return this.buildAudit({
      targetType: 'LEAD',
      customer: lead.convertedCustomer ?? null,
      lead,
    });
  }

  private modelHasField(tableName: string, fieldName: string): boolean | null {
    const cleanName = String(tableName || '').split(' ')[0];
    const fields = this.dmmfModels.get(cleanName);
    if (!fields) return null;
    return fields.has(fieldName);
  }

  private async inspectTable(
    delegate: any,
    where: any,
    meta: Omit<AuditTableEntry, 'count' | 'recordIds' | 'oldestCreatedAt' | 'newestUpdatedAt'>,
    options?: {
      hasUpdatedAt?: boolean;
      hasCreatedAt?: boolean;
      failedChecks?: Array<{
        group: AuditTableEntry['group'];
        module: string;
        tableName: string;
        error: string;
      }>;
    },
  ): Promise<AuditTableEntry> {
    if (!delegate?.findMany || !delegate?.count) {
      return { ...meta, count: 0, recordIds: [], oldestCreatedAt: null, newestUpdatedAt: null };
    }
    const schemaHasCreated = this.modelHasField(meta.tableName, 'createdAt');
    const schemaHasUpdated = this.modelHasField(meta.tableName, 'updatedAt');
    const hasCreated =
      options?.hasCreatedAt === false ? false : schemaHasCreated !== null ? schemaHasCreated : true;
    const hasUpdated =
      options?.hasUpdatedAt === false ? false : schemaHasUpdated !== null ? schemaHasUpdated : true;
    const select: any = { id: true };
    if (hasCreated) select.createdAt = true;
    if (hasUpdated) select.updatedAt = true;

    try {
      const [count, rows] = await Promise.all([
        delegate.count({ where }),
        delegate.findMany({
          where,
          select,
          orderBy: { id: 'asc' },
          take: 50,
        }),
      ]);

      let oldestCreatedAt: string | null = null;
      let newestUpdatedAt: string | null = null;
      for (const r of rows || []) {
        if (r.createdAt) {
          const iso = new Date(r.createdAt).toISOString();
          if (!oldestCreatedAt || iso < oldestCreatedAt) oldestCreatedAt = iso;
        }
        const u = r.updatedAt || r.createdAt;
        if (u) {
          const iso = new Date(u).toISOString();
          if (!newestUpdatedAt || iso > newestUpdatedAt) newestUpdatedAt = iso;
        }
      }

      return {
        ...meta,
        count: Number(count || 0),
        recordIds: (rows || []).map((r: any) => Number(r.id)),
        oldestCreatedAt,
        newestUpdatedAt,
      };
    } catch (err: any) {
      const errMsg = err?.message ? String(err.message).split('\n').slice(-2).join(' ').trim() : 'Query failed';
      this.logger.error(
        `[DATA_AUDIT_SECTION_FAILED] group=${meta.group} module="${meta.module}" table=${meta.tableName} error=${errMsg}`,
        err?.stack,
      );
      options?.failedChecks?.push({
        group: meta.group,
        module: meta.module,
        tableName: meta.tableName,
        error: errMsg,
      });
      return { ...meta, count: 0, recordIds: [], oldestCreatedAt: null, newestUpdatedAt: null };
    }
  }

  private async buildAudit(ctx: {
    targetType: 'CUSTOMER' | 'LEAD';
    customer: any | null;
    lead: any | null;
  }): Promise<DataDependencyAuditResult> {
    const custId = ctx.customer?.id ? Number(ctx.customer.id) : null;
    const leadId = ctx.lead?.id ? Number(ctx.lead.id) : null;
    const p: any = this.prisma;

    const entries: AuditTableEntry[] = [];
    const externalFiles: Array<{ source: string; recordId: number; storageKeyOrUrl: string }> = [];
    const sharedConflicts: DataDependencyAuditResult['sharedConflicts'] = [];
    const blockingDependencies: DataDependencyAuditResult['blockingDependencies'] = [];
    const failedChecks: NonNullable<DataDependencyAuditResult['failedChecks']> = [];

    const check = (
      delegate: any,
      where: any,
      meta: Omit<AuditTableEntry, 'count' | 'recordIds' | 'oldestCreatedAt' | 'newestUpdatedAt'>,
      options?: { hasUpdatedAt?: boolean; hasCreatedAt?: boolean },
    ) => this.inspectTable(delegate, where, meta, { ...options, failedChecks });

    const visitWhere = custId && leadId ? { OR: [{ customerId: custId }, { leadId }] } : custId ? { customerId: custId } : { leadId };
    const waWhere = custId && leadId
      ? { OR: [{ linkedCustomerId: custId }, { linkedLeadId: leadId }] }
      : custId
        ? { linkedCustomerId: custId }
        : { linkedLeadId: leadId };
    const emailLogWhere = custId && leadId ? { OR: [{ customerId: custId }, { leadId }] } : custId ? { customerId: custId } : { leadId };
    const commissionWhere = custId && leadId ? { OR: [{ customerId: custId }, { leadId }] } : custId ? { customerId: custId } : { leadId };
    const posProposalWhere =
      custId && leadId
        ? { OR: [{ linkedCustomerId: custId }, { leadId }] }
        : custId
          ? { linkedCustomerId: custId }
          : { leadId };

    // ---- 1. CRM DATA (Parallelized) ----
    const crmPromises: Promise<AuditTableEntry>[] = [];
    if (leadId) {
      crmPromises.push(
        check(p.lead, { id: leadId }, {
          group: 'CRM_DATA',
          module: 'CRM Leads',
          tableName: 'Lead',
          relationshipType: ctx.targetType === 'LEAD' ? 'DIRECT_FK' : 'ORIGIN_LEAD_FK',
          ownership: 'TARGET_LEAD',
          actionPolicy: 'DELETE',
          reason: 'Primary CRM lead record eligible for permanent hard delete.',
        }),
        check(p.leadNote, { leadId }, {
          group: 'CRM_DATA',
          module: 'Lead Notes',
          tableName: 'LeadNote',
          relationshipType: 'DIRECT_FK',
          ownership: 'TARGET_LEAD',
          actionPolicy: 'DELETE',
          reason: 'Lead notes removed with lead.',
        }),
        check(p.leadActivityTimeline, { leadId }, {
          group: 'CRM_DATA',
          module: 'Lead Timeline',
          tableName: 'LeadActivityTimeline',
          relationshipType: 'DIRECT_FK',
          ownership: 'TARGET_LEAD',
          actionPolicy: 'DELETE',
          reason: 'Lead timeline activities removed with lead.',
        }, { hasUpdatedAt: false }),
        check(p.leadReminder, { leadId }, {
          group: 'CRM_DATA',
          module: 'Lead Reminders',
          tableName: 'LeadReminder',
          relationshipType: 'DIRECT_FK',
          ownership: 'TARGET_LEAD',
          actionPolicy: 'DELETE',
          reason: 'Lead reminders removed with lead.',
        }, { hasUpdatedAt: false }),
        check(p.leadStatusHistory, { leadId }, {
          group: 'CRM_DATA',
          module: 'Lead Status History',
          tableName: 'LeadStatusHistory',
          relationshipType: 'DIRECT_FK',
          ownership: 'TARGET_LEAD',
          actionPolicy: 'DELETE',
          reason: 'Lead stage history removed with lead.',
        }, { hasUpdatedAt: false }),
        check(p.leadSocialProfile, { leadId }, {
          group: 'CRM_DATA',
          module: 'Lead Social Profiles',
          tableName: 'LeadSocialProfile',
          relationshipType: 'DIRECT_FK',
          ownership: 'TARGET_LEAD',
          actionPolicy: 'DELETE',
          reason: 'Lead social profiles removed with lead.',
        }),
        check(p.leadPlanProposal, { leadId }, {
          group: 'CRM_DATA',
          module: 'Telecaller Plan Proposals',
          tableName: 'LeadPlanProposal',
          relationshipType: 'DIRECT_FK',
          ownership: 'TARGET_LEAD',
          actionPolicy: 'DELETE',
          reason: 'Lead plan proposals removed with lead.',
        }),
        check(p.employeeLeadFavourite, { leadId }, {
          group: 'CRM_DATA',
          module: 'Lead Favourites',
          tableName: 'EmployeeLeadFavourite',
          relationshipType: 'DIRECT_FK',
          ownership: 'TARGET_LEAD',
          actionPolicy: 'DELETE',
          reason: 'Employee favourite mappings removed with lead.',
        }, { hasUpdatedAt: false }),
        check(p.sendDetailsDelivery, { leadId }, {
          group: 'CRM_DATA',
          module: 'Lead Send Details',
          tableName: 'SendDetailsDelivery',
          relationshipType: 'DIRECT_FK',
          ownership: 'TARGET_LEAD',
          actionPolicy: 'DELETE',
          reason: 'Send-details delivery logs removed with lead.',
        }, { hasUpdatedAt: false }),
        check(p.leadStageWhatsAppDelivery, { leadId }, {
          group: 'CRM_DATA',
          module: 'Stage WhatsApp Deliveries',
          tableName: 'LeadStageWhatsAppDelivery',
          relationshipType: 'DIRECT_FK',
          ownership: 'TARGET_LEAD',
          actionPolicy: 'DELETE',
          reason: 'Stage WhatsApp delivery logs removed with lead.',
        }, { hasUpdatedAt: false }),
        check(p.leadStageEmailDelivery, { leadId }, {
          group: 'CRM_DATA',
          module: 'Stage Email Deliveries',
          tableName: 'LeadStageEmailDelivery',
          relationshipType: 'DIRECT_FK',
          ownership: 'TARGET_LEAD',
          actionPolicy: 'DELETE',
          reason: 'Stage email delivery logs removed with lead.',
        }, { hasUpdatedAt: false }),
        check(p.dataCapturePlace, { importedLeadId: leadId, deletedAt: null }, {
          group: 'CRM_DATA',
          module: 'Data Capture Import History',
          tableName: 'DataCapturePlace',
          relationshipType: 'POLYMORPHIC_OR_REFERENCE',
          ownership: 'RETENTION_DETACHED',
          actionPolicy: 'MARK_LEAD_DELETED',
          reason: 'Captured place data preserved; status updated to LEAD_DELETED.',
        }),
        check(p.quotation, { leadId }, {
          group: 'CRM_DATA',
          module: 'Quotations',
          tableName: 'Quotation',
          relationshipType: 'DIRECT_FK',
          ownership: 'RETENTION_DETACHED',
          actionPolicy: 'RETAIN_DETACH',
          reason: 'Quotation detached from deleted lead (leadId = null).',
        }),
      );
    }

    crmPromises.push(
      check(p.visit, visitWhere, {
        group: 'CRM_DATA',
        module: 'Field Visits',
        tableName: 'Visit',
        relationshipType: 'DIRECT_FK',
        ownership: custId ? 'TARGET_CUSTOMER' : 'TARGET_LEAD',
        actionPolicy: 'DELETE',
        reason: 'Customer/lead field visits removed on hard delete.',
      }),
      check(p.whatsAppConversation, waWhere, {
        group: 'CRM_DATA',
        module: 'WhatsApp Conversations',
        tableName: 'WhatsAppConversation',
        relationshipType: 'DIRECT_FK',
        ownership: 'RETENTION_DETACHED',
        actionPolicy: 'RETAIN_DETACH',
        reason: 'Conversation history preserved with linkedCustomerId/linkedLeadId set to null.',
      }),
      check(p.emailLog, emailLogWhere, {
        group: 'CRM_DATA',
        module: 'Email Communication Logs',
        tableName: 'EmailLog',
        relationshipType: 'DIRECT_FK',
        ownership: 'RETENTION_DETACHED',
        actionPolicy: 'RETAIN_DETACH',
        reason: 'Email delivery logs preserved with leadId/customerId detached.',
      }, { hasUpdatedAt: false }),
    );
    entries.push(...(await Promise.all(crmPromises)));

    // ---- 2. CUSTOMER ACCOUNT DATA ----
    if (custId) {
      const safeCount = async (label: string, tableName: string, fn: () => Promise<number>): Promise<number> => {
        try {
          return Number(await fn());
        } catch (err: any) {
          const errMsg = err?.message ? String(err.message).split('\n').slice(-2).join(' ').trim() : 'Query failed';
          this.logger.error(`[DATA_AUDIT_SECTION_FAILED] module="${label}" table=${tableName} error=${errMsg}`, err?.stack);
          failedChecks.push({
            group: 'CUSTOMER_ACCOUNT_DATA',
            module: label,
            tableName,
            error: errMsg,
          });
          return 0;
        }
      };

      const [custEntries, tenantEmployees, tenantLeads, processingRequests] = await Promise.all([
        Promise.all([
          check(p.customer, { id: custId }, {
            group: 'CUSTOMER_ACCOUNT_DATA',
            module: 'Customers',
            tableName: 'Customer',
            relationshipType: ctx.targetType === 'CUSTOMER' ? 'DIRECT_FK' : 'ORIGIN_LEAD_FK',
            ownership: 'TARGET_CUSTOMER',
            actionPolicy: 'DELETE',
            reason:
              ctx.targetType === 'CUSTOMER'
                ? 'Primary customer record eligible for permanent hard delete.'
                : 'Converted customer linked to this lead (unlinked unless customer itself is deleted).',
          }),
          check(p.work, { customerId: custId }, {
            group: 'CUSTOMER_ACCOUNT_DATA',
            module: 'Customer Works',
            tableName: 'Work',
            relationshipType: 'DIRECT_FK',
            ownership: 'TARGET_CUSTOMER',
            actionPolicy: 'DELETE',
            reason: 'Customer work items removed on hard delete.',
          }),
          check(p.task, { customerId: custId }, {
            group: 'CUSTOMER_ACCOUNT_DATA',
            module: 'Tasks',
            tableName: 'Task',
            relationshipType: 'DIRECT_FK',
            ownership: 'TARGET_CUSTOMER',
            actionPolicy: 'DELETE',
            reason: 'Customer tasks removed on hard delete.',
          }),
          check(p.notification, { customerId: custId }, {
            group: 'CUSTOMER_ACCOUNT_DATA',
            module: 'Notifications',
            tableName: 'Notification',
            relationshipType: 'DIRECT_FK',
            ownership: 'TARGET_CUSTOMER',
            actionPolicy: 'DELETE',
            reason: 'Customer notifications removed on hard delete.',
          }, { hasUpdatedAt: false }),
          check(p.customerDeletionRequest, { customerId: custId }, {
            group: 'CUSTOMER_ACCOUNT_DATA',
            module: 'Account Deletion Jobs',
            tableName: 'CustomerDeletionRequest',
            relationshipType: 'DIRECT_FK',
            ownership: 'RETENTION_DETACHED',
            actionPolicy: 'RETAIN_DETACH',
            reason: 'Deletion request history detached (customerId = null).',
          }),
        ]),
        p.employee?.count
          ? safeCount('Tenant Employees', 'Employee', () => p.employee.count({ where: { customerId: custId } }))
          : 0,
        p.lead?.count
          ? safeCount('Tenant Leads', 'Lead', () => p.lead.count({ where: { customerId: custId, ...(leadId ? { id: { not: leadId } } : {}) } }))
          : 0,
        p.customerDeletionRequest?.count
          ? safeCount('Active Deletion Jobs', 'CustomerDeletionRequest', () =>
              p.customerDeletionRequest.count({ where: { customerId: custId, status: { in: ['PENDING', 'APPROVED', 'PROCESSING'] } } }),
            )
          : 0,
      ]);
      entries.push(...custEntries);

      if (Number(tenantEmployees) > 0) {
        blockingDependencies.push({
          code: 'TENANT_HAS_ACTIVE_EMPLOYEES',
          message: `Customer #${custId} owns ${tenantEmployees} active Employee record(s). Deleting this tenant would cascade-delete employee data.`,
          tableName: 'Employee',
          count: Number(tenantEmployees),
        });
      }
      if (Number(tenantLeads) > 0) {
        blockingDependencies.push({
          code: 'TENANT_HAS_UNRELATED_LEADS',
          message: `Customer #${custId} is the tenant workspace for ${tenantLeads} other CRM Lead(s).`,
          tableName: 'Lead',
          count: Number(tenantLeads),
        });
      }
      if (Number(processingRequests) > 0) {
        blockingDependencies.push({
          code: 'ACTIVE_DELETION_JOB_IN_PROGRESS',
          message: `Customer #${custId} has ${processingRequests} pending/processing background deletion job(s).`,
          tableName: 'CustomerDeletionRequest',
          count: Number(processingRequests),
        });
      }
    }

    // ---- 3. POS DATA ----
    const posProposalEntry = await check(p.posProposal, posProposalWhere, {
      group: 'POS_DATA',
      module: 'POS Proposals',
      tableName: 'PosProposal',
      relationshipType: 'DIRECT_FK',
      ownership: custId ? 'TARGET_CUSTOMER' : 'TARGET_LEAD',
      actionPolicy: 'DELETE',
      reason: 'POS proposals (and their items/deliveries) removed on hard delete.',
    });
    entries.push(posProposalEntry);

    if (posProposalEntry.count > 0 && p.posProposal?.findMany) {
      const pdfRows = await p.posProposal.findMany({
        where: { ...posProposalWhere, pdfStorageKey: { not: null } },
        select: { id: true, pdfStorageKey: true },
        take: 50,
      });
      for (const r of pdfRows || []) {
        if (r.pdfStorageKey) {
          externalFiles.push({ source: 'PosProposal.pdfStorageKey', recordId: r.id, storageKeyOrUrl: r.pdfStorageKey });
        }
      }
    }

    if (custId) {
      entries.push(
        ...(await Promise.all([
          check(p.invoice, { customerId: custId, source: 'POS' }, {
            group: 'POS_DATA',
            module: 'POS Orders',
            tableName: 'Invoice (POS)',
            relationshipType: 'DIRECT_FK',
            ownership: 'RETENTION_DETACHED',
            actionPolicy: 'RETAIN_DETACH',
            reason: 'POS order/invoice retained for accounting with customerId set to null.',
          }),
          check(p.posSalesReturn, { customerId: custId }, {
            group: 'POS_DATA',
            module: 'POS Sales Returns',
            tableName: 'PosSalesReturn',
            relationshipType: 'POLYMORPHIC_OR_REFERENCE',
            ownership: 'RETENTION_DETACHED',
            actionPolicy: 'RETAIN_DETACH',
            reason: 'POS sales return retained for financial reconciliation.',
          }),
        ])),
      );
    }

    // ---- 4. SUBSCRIPTION DATA ----
    if (custId) {
      entries.push(
        ...(await Promise.all([
          check(p.customerSubscription, { customerId: custId }, {
            group: 'SUBSCRIPTION_DATA',
            module: 'Customer Subscriptions',
            tableName: 'CustomerSubscription',
            relationshipType: 'DIRECT_FK',
            ownership: 'TARGET_CUSTOMER',
            actionPolicy: 'DELETE',
            reason: 'Customer subscriptions removed on hard delete (shared Plan definitions untouched).',
          }),
          check(p.customPlanOrder, { customerId: custId }, {
            group: 'SUBSCRIPTION_DATA',
            module: 'Custom Plan Orders',
            tableName: 'CustomPlanOrder',
            relationshipType: 'DIRECT_FK',
            ownership: 'TARGET_CUSTOMER',
            actionPolicy: 'DELETE',
            reason: 'Customer custom plan orders removed on hard delete.',
          }),
          check(
            p.subscriptionInstallment,
            { customerId: custId, status: { in: ['PENDING', 'OVERDUE', 'CANCELLED'] } },
            {
              group: 'SUBSCRIPTION_DATA',
              module: 'Pending/Unpaid Installments',
              tableName: 'SubscriptionInstallment (Unpaid)',
              relationshipType: 'DIRECT_FK',
              ownership: 'TARGET_CUSTOMER',
              actionPolicy: 'DELETE',
              reason: 'Unpaid/pending installment schedules removed on hard delete.',
            },
          ),
          check(
            p.subscriptionInstallment,
            { customerId: custId, status: 'PAID' },
            {
              group: 'SUBSCRIPTION_DATA',
              module: 'Paid Installments',
              tableName: 'SubscriptionInstallment (Paid)',
              relationshipType: 'DIRECT_FK',
              ownership: 'RETENTION_DETACHED',
              actionPolicy: 'RETAIN_DETACH',
              reason: 'Paid installment records retained with customerId & subscriptionId detached.',
            },
          ),
        ])),
      );
    }

    // ---- 5. PAYMENT AND INVOICE DATA ----
    if (custId) {
      entries.push(
        ...(await Promise.all([
          check(p.invoice, { customerId: custId }, {
            group: 'PAYMENT_INVOICE_DATA',
            module: 'Invoices',
            tableName: 'Invoice',
            relationshipType: 'DIRECT_FK',
            ownership: 'RETENTION_DETACHED',
            actionPolicy: 'RETAIN_DETACH',
            reason: 'Invoices retained under financial retention policy with customerId/contactId set to null.',
          }),
          check(p.paymentHistory, { customerId: custId }, {
            group: 'PAYMENT_INVOICE_DATA',
            module: 'Payments & Transactions',
            tableName: 'PaymentHistory',
            relationshipType: 'DIRECT_FK',
            ownership: 'RETENTION_DETACHED',
            actionPolicy: 'RETAIN_DETACH',
            reason: 'Payment transactions retained under financial retention policy with customerId set to null.',
          }),
        ])),
      );

      if (p.paymentHistory?.findMany) {
        const payFiles = await p.paymentHistory.findMany({
          where: { customerId: custId, invoiceUrl: { not: null } },
          select: { id: true, invoiceUrl: true },
          take: 50,
        });
        for (const pf of payFiles || []) {
          if (pf.invoiceUrl) {
            externalFiles.push({ source: 'PaymentHistory.invoiceUrl', recordId: pf.id, storageKeyOrUrl: pf.invoiceUrl });
          }
        }
      }
    }
    if (custId || leadId) {
      entries.push(
        await check(p.commission, commissionWhere, {
          group: 'PAYMENT_INVOICE_DATA',
          module: 'Commissions',
          tableName: 'Commission',
          relationshipType: 'DIRECT_FK',
          ownership: 'RETENTION_DETACHED',
          actionPolicy: 'RETAIN_DETACH',
          reason: 'Employee commission records retained with customerId/leadId set to null.',
        }),
      );
    }

    // ---- 6. CALENDAR DATA ----
    if (custId) {
      entries.push(
        await check(p.monthlySchedule, { customerId: custId }, {
          group: 'CALENDAR_DATA',
          module: 'Customer Calendar Schedules',
          tableName: 'MonthlySchedule',
          relationshipType: 'DIRECT_FK',
          ownership: 'TARGET_CUSTOMER',
          actionPolicy: 'DELETE',
          reason: 'Generated customer calendar schedules removed on hard delete.',
        }),
      );
    }

    // ---- 7. DOCUMENTS AND ATTACHMENTS ----
    if (leadId) {
      const leadImgEntry = await check(p.leadImage, { leadId }, {
        group: 'DOCUMENTS_ATTACHMENTS',
        module: 'Lead Images',
        tableName: 'LeadImage',
        relationshipType: 'DIRECT_FK',
        ownership: 'TARGET_LEAD',
        actionPolicy: 'CLEANUP_EXTERNAL_FILE',
        reason: 'Lead image records and external storage objects eligible for cleanup.',
      }, { hasUpdatedAt: false });
      entries.push(leadImgEntry);
      if (leadImgEntry.count > 0 && p.leadImage?.findMany) {
        const imgs = await p.leadImage.findMany({ where: { leadId }, select: { id: true, key: true, url: true }, take: 50 });
        for (const img of imgs || []) {
          externalFiles.push({ source: 'LeadImage', recordId: img.id, storageKeyOrUrl: img.key || img.url });
        }
      }
    }
    const visitPhotoEntry = await check(p.visitPhoto, visitWhere, {
      group: 'DOCUMENTS_ATTACHMENTS',
      module: 'Visit Photos',
      tableName: 'VisitPhoto',
      relationshipType: 'DIRECT_FK',
      ownership: custId ? 'TARGET_CUSTOMER' : 'TARGET_LEAD',
      actionPolicy: 'CLEANUP_EXTERNAL_FILE',
      reason: 'Visit photo records and external storage objects eligible for cleanup.',
    }, { hasUpdatedAt: false });
    entries.push(visitPhotoEntry);
    if (visitPhotoEntry.count > 0 && p.visitPhoto?.findMany) {
      const photos = await p.visitPhoto.findMany({ where: visitWhere, select: { id: true, key: true, url: true }, take: 50 });
      for (const ph of photos || []) {
        externalFiles.push({ source: 'VisitPhoto', recordId: ph.id, storageKeyOrUrl: ph.key || ph.url });
      }
    }
    if (ctx.customer?.logo) {
      externalFiles.push({ source: 'Customer.logo', recordId: ctx.customer.id, storageKeyOrUrl: ctx.customer.logo });
    }

    // ---- 8. AUTHENTICATION DATA & DUPLICATE EMAIL CONFLICTS ----
    if (custId) {
      entries.push(
        ...(await Promise.all([
          check(p.user, { customerId: custId }, {
            group: 'AUTHENTICATION_DATA',
            module: 'Customer App Users',
            tableName: 'User',
            relationshipType: 'DIRECT_FK',
            ownership: 'TARGET_CUSTOMER',
            actionPolicy: 'DELETE',
            reason: 'Customer app login accounts removed on hard delete.',
          }),
          check(p.userDeviceToken, { user: { customerId: custId } }, {
            group: 'AUTHENTICATION_DATA',
            module: 'Device Push Tokens',
            tableName: 'UserDeviceToken',
            relationshipType: 'INDIRECT_VIA_USER',
            ownership: 'TARGET_CUSTOMER',
            actionPolicy: 'DELETE',
            reason: 'FCM device tokens revoked and removed.',
          }),
          check(p.refreshToken, { user: { customerId: custId } }, {
            group: 'AUTHENTICATION_DATA',
            module: 'Refresh Tokens',
            tableName: 'RefreshToken',
            relationshipType: 'INDIRECT_VIA_USER',
            ownership: 'TARGET_CUSTOMER',
            actionPolicy: 'DELETE',
            reason: 'JWT refresh tokens revoked and removed.',
          }, { hasUpdatedAt: false }),
          check(p.session, { user: { customerId: custId } }, {
            group: 'AUTHENTICATION_DATA',
            module: 'Active Sessions',
            tableName: 'Session',
            relationshipType: 'INDIRECT_VIA_USER',
            ownership: 'TARGET_CUSTOMER',
            actionPolicy: 'DELETE',
            reason: 'Active sessions terminated and removed.',
          }, { hasUpdatedAt: false }),
        ])),
      );
    }

    const emailToCheck = String(ctx.customer?.email || ctx.lead?.email || '').trim().toLowerCase();
    if (emailToCheck && p.user?.findMany) {
      const otherUsers = await p.user.findMany({
        where: {
          email: { equals: emailToCheck, mode: 'insensitive' },
          ...(custId ? { NOT: { customerId: custId } } : {}),
        },
        select: { id: true, customerId: true, email: true },
        take: 10,
      });
      for (const u of otherUsers || []) {
        sharedConflicts.push({
          type: 'DUPLICATE_EMAIL_OTHER_ACCOUNT',
          message: `Email ${maskEmail(u.email)} is also linked to User #${u.id}${u.customerId ? ` (Customer #${u.customerId})` : ''}. That account will NOT be deleted.`,
          conflictingCustomerId: u.customerId ?? null,
          conflictingUserId: u.id,
          maskedEmail: maskEmail(u.email),
        });
      }
    }

    const groups: Record<AuditTableEntry['group'], AuditTableEntry[]> = {
      CRM_DATA: [],
      CUSTOMER_ACCOUNT_DATA: [],
      POS_DATA: [],
      SUBSCRIPTION_DATA: [],
      PAYMENT_INVOICE_DATA: [],
      CALENDAR_DATA: [],
      DOCUMENTS_ATTACHMENTS: [],
      AUTHENTICATION_DATA: [],
    };
    for (const e of entries) {
      groups[e.group].push(e);
    }

    // Avoid double-counting Invoice (POS) inside totalRecordsFound if Invoice (all) is already counted
    const posInvoiceIds = new Set(
      entries.find((e) => e.tableName === 'Invoice (POS)')?.recordIds ?? [],
    );
    const totalRecordsFound = entries.reduce((sum, e) => {
      if (e.tableName === 'Invoice (POS)') return sum;
      return sum + e.count;
    }, 0);

    const eligibleForDeletionCount = entries
      .filter((e) => e.actionPolicy === 'DELETE' || e.actionPolicy === 'CLEANUP_EXTERNAL_FILE')
      .reduce((sum, e) => sum + e.count, 0);

    const retainedCount = entries
      .filter((e) => {
        if (e.tableName === 'Invoice (POS)' && posInvoiceIds.size > 0) return false;
        return e.actionPolicy === 'RETAIN_DETACH' || e.actionPolicy === 'MARK_LEAD_DELETED';
      })
      .reduce((sum, e) => sum + e.count, 0);

    for (const fc of failedChecks) {
      blockingDependencies.push({
        code: 'AUDIT_SECTION_FAILED',
        message: `Failed to inspect ${fc.module} (${fc.tableName}): ${fc.error}`,
        tableName: fc.tableName,
        count: 0,
      });
    }

    const blockingCount = blockingDependencies.length;
    const status: DataDependencyAuditResult['summary']['status'] =
      blockingCount > 0
        ? 'BLOCKED'
        : retainedCount > 0
          ? 'DELETE_WITH_RETENTION'
          : 'SAFE_TO_DELETE';

    const targetName =
      ctx.customer?.companyName ||
      ctx.customer?.name ||
      ctx.lead?.companyName ||
      [ctx.lead?.firstName, ctx.lead?.lastName].filter(Boolean).join(' ').trim() ||
      ctx.lead?.title ||
      (ctx.targetType === 'CUSTOMER' ? `Customer #${custId}` : `Lead #${leadId}`);

    return {
      auditedAt: new Date().toISOString(),
      readOnly: true,
      target: {
        type: ctx.targetType,
        id: ctx.targetType === 'CUSTOMER' ? custId! : leadId!,
        name: targetName,
        companyName: ctx.customer?.companyName || ctx.lead?.companyName || null,
        email: ctx.customer?.email || ctx.lead?.email || null,
        phone: ctx.customer?.phone || ctx.lead?.phone || null,
        linkedLeadId: leadId,
        linkedCustomerId: custId,
        createdAt: (ctx.targetType === 'CUSTOMER' ? ctx.customer?.createdAt : ctx.lead?.createdAt)
          ? new Date((ctx.targetType === 'CUSTOMER' ? ctx.customer?.createdAt : ctx.lead?.createdAt)).toISOString()
          : null,
        updatedAt: (ctx.targetType === 'CUSTOMER' ? ctx.customer?.updatedAt : ctx.lead?.updatedAt)
          ? new Date((ctx.targetType === 'CUSTOMER' ? ctx.customer?.updatedAt : ctx.lead?.updatedAt)).toISOString()
          : null,
      },
      summary: {
        totalRecordsFound,
        eligibleForDeletionCount,
        retainedCount,
        externalFilesCount: externalFiles.length,
        blockingCount,
        sharedConflictCount: sharedConflicts.length,
        status,
        safeToDelete: blockingCount === 0,
      },
      groups,
      externalFiles,
      sharedConflicts,
      blockingDependencies,
      failedChecks,
    };
  }
}
