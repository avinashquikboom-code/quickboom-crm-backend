import { actorFromUser, markCapturesLeadDeleted } from '../data-capture/lead-deletion-sync.util';
import { buildPosProposalOffer, findCustomerPosProposal, pickPosProposal } from '../pos/pos-proposal-offer';
import { buildLeadProposalEntry, buildPosProposalEntry, buildSubscriptionEntry, selectCanonicalPlanEntries } from './customer-plans.util';
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  UnauthorizedException,
  BadRequestException,
  ConflictException,
  Logger,
  InternalServerErrorException,
  Optional,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { resolveCustomerDefaultTempPassword, hashCustomerPassword } from '../../common/utils/customer-default-password.util';
import { ContactExtractor } from '../../common/utils/contact-extractor.util';
import { CustomerLoginProvisioningService } from './customer-login-provisioning.service';
import {
  cleanLocationValue,
  firstValidName,
  isPlaceholderCustomerName,
  resolveCustomerDisplayFields,
} from './customer-display.util';
import { PrismaService } from '../../prisma/prisma.service';
import { Prisma, RoleType, CommissionStatus, ScheduleStatus, SubscriptionStatus, TaskStatus, WorkStatus } from '@prisma/client';
import {
  AdminSetCustomerPasswordDto,
  CreateCustomerDto,
  UpdateCustomerDto,
  UpdateCustomerProfileDto,
} from './dto/customer.dto';
import { AuditLogService } from '../audit-log/audit-log.service';
import { S3Service } from '../s3/s3.service';
import { ScheduleService } from '../schedule/schedule.service';
import { WorkService } from '../work/work.service';
import { QBIdGenerator } from '../auth/qb-id.generator';
import { generatePlanProposalPdfBuffer } from '../../common/utils/plan-proposal-pdf.util';
import {
  CustomerCalendarScheduleActivity,
  generateCustomerWorkCalendarPdfBuffer,
} from '../../common/utils/calendar-pdf.util';
import { BUSINESS_TIMEZONE } from '../../common/utils/timezone.util';
import { loadProposalDocument, proposalDocumentFromRecord } from '../../common/utils/plan-proposal-document.util';
import { calculatePlanExpiry, calculateSubscriptionStartDate } from '../../common/utils/subscription-date.util';
import { isUserSuperAdmin, isUserAdmin, isUserAdminOrStaff } from '../../common/utils/role.util';
import { resolvePlanPriceForCycle } from '../subscription/billing-cycle.util';
import { ResetCustomerDataDto } from './dto/reset-customer.dto';

/**
 * Filter conditions to strictly exclude Super Admin, Admin, and system accounts
 * from ever being returned or treated as customers.
 */
export const SYSTEM_CUSTOMER_EXCLUSIONS: Prisma.CustomerWhereInput[] = [
  // 1. Exclude customer records linked to Super Admin or Admin users
  {
    users: {
      some: {
        userRoles: {
          some: {
            role: {
              OR: [
                { type: RoleType.SUPER_ADMIN },
                { name: { in: ['SUPER_ADMIN', 'Super Administrator', 'Super Admin', 'ADMIN', 'Admin', 'System Admin'] } },
              ],
            },
          },
        },
      },
    },
  },
  // 2. Exclude customer records with explicit platform admin roles
  {
    roles: {
      some: {
        OR: [
          { type: RoleType.SUPER_ADMIN },
          { name: { in: ['SUPER_ADMIN', 'Super Administrator', 'Super Admin', 'ADMIN', 'Admin', 'System Admin'] } },
        ],
      },
    },
  },
  // 3. Exclude non-customer system account types
  {
    customerType: {
      in: ['SYSTEM', 'INTERNAL', 'SUPER_ADMIN', 'ADMIN'],
    },
  },
];

export interface UpcomingCallInfo {
  type: 'Final Call' | 'Next Call' | 'Follow-up';
  callType: 'FINAL_CALL' | 'NEXT_CALL' | 'FOLLOW_UP';
  date: string;
  formattedDate: string;
  time: string;
  formattedTime: string;
  scheduledAt: string;
  status: 'SCHEDULED';
  notes?: string;
}

export interface CustomerTeamAssignmentActor {
  id?: number | string;
  name?: string;
  email?: string;
  role?: string;
  roleType?: string;
  roles?: Array<string | { type?: string; name?: string }>;
  customerId?: number | string;
  employeeId?: number | string;
  employee?: { id?: number | string; customerId?: number | string };
}

export function parseCallDateTime(dateVal: Date | string, timeStr?: string | null): Date {
  const d = new Date(dateVal);
  if (isNaN(d.getTime())) return new Date(0);

  let year = d.getFullYear();
  let month = d.getMonth();
  let day = d.getDate();

  if (typeof dateVal === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateVal.trim())) {
    const parts = dateVal.trim().split('-').map(Number);
    year = parts[0];
    month = parts[1] - 1;
    day = parts[2];
  }

  let hours = d.getHours();
  let minutes = d.getMinutes();
  let hasExplicitTime = false;

  if (timeStr && typeof timeStr === 'string' && timeStr.trim()) {
    const trimmed = timeStr.trim();
    const match12 = trimmed.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i);
    if (match12) {
      let h = parseInt(match12[1], 10);
      const m = parseInt(match12[2], 10);
      const meridiem = match12[3]?.toUpperCase();
      if (meridiem === 'PM' && h < 12) h += 12;
      if (meridiem === 'AM' && h === 12) h = 0;
      hours = h;
      minutes = m;
      hasExplicitTime = true;
    } else {
      const match24 = trimmed.match(/^(\d{1,2}):(\d{2})$/);
      if (match24) {
        hours = parseInt(match24[1], 10);
        minutes = parseInt(match24[2], 10);
        hasExplicitTime = true;
      }
    }
  }

  if (!hasExplicitTime) {
    if (hours === 0 && minutes === 0) {
      hours = 23;
      minutes = 59;
    }
  }

  return new Date(year, month, day, hours, minutes, 0, 0);
}

export function formatCallDate(d: Date): string {
  const day = String(d.getDate()).padStart(2, '0');
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const month = months[d.getMonth()];
  const year = d.getFullYear();
  return `${day} ${month} ${year}`;
}

export function formatCallTime(d: Date, originalTimeStr?: string | null): string {
  if (originalTimeStr && /^\d{1,2}:\d{2}\s*(AM|PM)$/i.test(originalTimeStr.trim())) {
    const parts = originalTimeStr.trim().split(/\s+/);
    const timeParts = parts[0].split(':');
    const h = timeParts[0].padStart(2, '0');
    const m = timeParts[1].padStart(2, '0');
    const meridiem = parts[1].toUpperCase();
    return `${h}:${m} ${meridiem}`;
  }
  let h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, '0');
  const meridiem = h >= 12 ? 'PM' : 'AM';
  h = h % 12;
  if (h === 0) h = 12;
  const hStr = String(h).padStart(2, '0');
  return `${hStr}:${m} ${meridiem}`;
}

/** Pipeline stage WON is the only stage that makes a lead eligible as an Inactive customer. */
export function leadStageIsWon(lead: any): boolean {
  if (!lead || lead.deletedAt) return false;
  const norm = (v: unknown) =>
    String(v || '')
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
  const key = norm(lead.stage?.key);
  const name = norm(lead.stage?.name);
  const status = norm(lead.status);
  const wonTokens = new Set(['WON', 'CLOSED_WON']);
  if (wonTokens.has(key) || wonTokens.has(name)) return true;
  if (status === 'WON' || status === 'CONVERTED') {
    // Only treat as not-WON if explicitly moved to a different non-WON stage
    if (lead.stage && key && !wonTokens.has(key) && !wonTokens.has(name)) {
      return false;
    }
    return true;
  }
  return false;
}

/** FINAL_CALL leads appear in Customers → Upcoming before WON conversion. */
export function leadStageIsFinalCall(lead: any, finalCallStageIds?: Set<number>): boolean {
  if (!lead || lead.deletedAt) return false;
  if (leadStageIsWon(lead)) return false;
  const key = String(lead.stage?.key || '').trim().toUpperCase();
  const name = String(lead.stage?.name || '').trim().toLowerCase();
  const status = String(lead.status || '').trim().toUpperCase();
  if (key === 'FINAL_CALL' || status === 'FINAL_CALL') return true;
  if (finalCallStageIds?.size) {
    if (lead.stageId && finalCallStageIds.has(Number(lead.stageId))) return true;
    if (lead.stage?.id && finalCallStageIds.has(Number(lead.stage.id))) return true;
  }
  return name.includes('final call') || name === 'final call';
}

export function customerOriginIsWon(customer: any): boolean {
  const origin = customer?.originLead && !customer.originLead.deletedAt ? customer.originLead : null;
  const linked = origin || (Array.isArray(customer?.leads) ? customer.leads.find((lead: any) => lead && !lead.deletedAt) : null);
  return leadStageIsWon(linked);
}

/** A lead-backed customer is listed only while that lead is WON. Manually created non-system customers stay visible. */
export function customerListed(customer: any, requireWonOrigin: boolean): boolean {
  const origin = customer?.originLead && !customer.originLead.deletedAt ? customer.originLead : null;
  const linked = origin || (Array.isArray(customer?.leads) ? customer.leads.find((lead: any) => lead && !lead.deletedAt) : null);
  if (!linked) {
    if (String(customer?.source || '').toUpperCase() === 'SYSTEM') return false;
    return !requireWonOrigin || customer?.leadId == null;
  }
  return leadStageIsWon(linked);
}

export function extractUpcomingCall(
  c: any,
  now: Date = new Date(),
  finalCallStageIds?: Set<number>,
  followUpStageIds?: Set<number>,
): UpcomingCallInfo | null {
  const linkedLeads = [
    ...((c as any).originLead ? [(c as any).originLead] : []),
    ...((c as any).leads || []),
  ].filter((l: any) => l && !l.deletedAt);

  const candidates: Array<{
    type: 'Final Call' | 'Next Call' | 'Follow-up';
    callType: 'FINAL_CALL' | 'NEXT_CALL' | 'FOLLOW_UP';
    scheduledAt: Date;
    originalTime?: string | null;
    notes?: string;
  }> = [];

  for (const l of linkedLeads) {
    const st = String(l.status || '').toUpperCase();
    const stageKey = String(l.stage?.key || '').toUpperCase();
    const stageName = String(l.stage?.name || '').toLowerCase();

    // Check if the lead is terminal LOST or CANCELLED without reminders/calls
    const isLeadLostOrCancelled =
      ['LOST', 'CANCELLED'].includes(st) ||
      ['LOST', 'CANCELLED'].includes(stageKey) ||
      ['lost', 'cancelled'].includes(stageName);

    // Final Call stage detection using configured key, stageId, status enum, or fallback name
    const isFinalCallStage =
      st === 'FINAL_CALL' ||
      stageKey === 'FINAL_CALL' ||
      (l.stageId && finalCallStageIds?.has(Number(l.stageId))) ||
      (l.stage?.id && finalCallStageIds?.has(Number(l.stage.id))) ||
      stageName.includes('final') ||
      l.isFinalCall === true ||
      String(l.callType || '').toUpperCase() === 'FINAL_CALL';

    // Follow-up stage detection using configured key, stageId, status enum, or fallback name
    const isFollowUpStage =
      st === 'FOLLOW_UP' ||
      st === 'FOLLOWUP' ||
      stageKey === 'FOLLOW_UP' ||
      stageKey === 'FOLLOWUP' ||
      (l.stageId && followUpStageIds?.has(Number(l.stageId))) ||
      (l.stage?.id && followUpStageIds?.has(Number(l.stage.id))) ||
      stageName.includes('follow');

    // Check if lead has reached WON or has been converted to customer (and is not currently in follow-up/final call)
    const isLeadWon =
      !isFinalCallStage &&
      !isFollowUpStage &&
      (['WON', 'CONVERTED'].includes(st) ||
        ['WON', 'CONVERTED'].includes(stageKey) ||
        stageName.includes('won') ||
        stageName.includes('converted') ||
        Boolean(l.convertedAt) ||
        Boolean(l.convertedCustomer));

    // Call completion and cancellation flags
    const isFinalCallCompleted =
      l.isFinalCallCompleted === true ||
      l.finalCallCompleted === true ||
      ['COMPLETED', 'DONE'].includes(String(l.finalCallStatus || '').toUpperCase());

    const isFinalCallCancelled =
      l.isFinalCallCancelled === true ||
      ['CANCELLED'].includes(String(l.finalCallStatus || '').toUpperCase());

    const isLeadCallCompleted =
      l.isCompleted === true ||
      l.isCallCompleted === true ||
      ['COMPLETED', 'DONE'].includes(String(l.callStatus || '').toUpperCase());

    const isLeadCallCancelled =
      l.isCancelled === true ||
      ['CANCELLED'].includes(String(l.callStatus || '').toUpperCase()) ||
      st === 'CANCELLED';

    // 1. Follow-up / Final call scheduled via nextFollowUpDate
    if (l.nextFollowUpDate && !isLeadLostOrCancelled) {
      const scheduledAt = parseCallDateTime(l.nextFollowUpDate, l.nextFollowUpTime);

      // Only scheduled calls strictly in the future are upcoming candidates (overdue calls are excluded)
      if (scheduledAt > now) {
        const isDateCompletedFinalCall =
          (isFinalCallCompleted || isFinalCallCancelled) &&
          (!l.finalCallDate || new Date(l.nextFollowUpDate).getTime() <= new Date(l.finalCallDate).getTime());

        if (isFinalCallStage) {
          if (!isFinalCallCompleted && !isFinalCallCancelled && !isLeadCallCompleted && !isLeadCallCancelled) {
            candidates.push({
              type: 'Final Call',
              callType: 'FINAL_CALL',
              scheduledAt,
              originalTime: l.nextFollowUpTime || '11:00 AM',
              notes: l.workNotes || undefined,
            });
          }
        } else if (!isDateCompletedFinalCall && !isLeadCallCompleted && !isLeadCallCancelled) {
          const callTypeTitle = (isFinalCallCompleted || isFinalCallCancelled)
            ? 'Next Call'
            : isFollowUpStage
            ? 'Follow-up'
            : 'Next Call';
          const callTypeEnum = (isFinalCallCompleted || isFinalCallCancelled)
            ? 'NEXT_CALL'
            : isFollowUpStage
            ? 'FOLLOW_UP'
            : 'NEXT_CALL';

          candidates.push({
            type: callTypeTitle,
            callType: callTypeEnum,
            scheduledAt,
            originalTime: l.nextFollowUpTime || '11:00 AM',
            notes: l.workNotes || undefined,
          });
        }
      }
    }

    // 1b. Check explicit nextCallDate if provided separately
    if (l.nextCallDate && !isLeadLostOrCancelled) {
      const nextCallAt = parseCallDateTime(l.nextCallDate, l.nextCallTime);
      const isDateCompletedFinalCall =
        (isFinalCallCompleted || isFinalCallCancelled) &&
        (!l.finalCallDate || new Date(l.nextCallDate).getTime() <= new Date(l.finalCallDate).getTime());

      if (nextCallAt > now && !isDateCompletedFinalCall && !isLeadCallCompleted && !isLeadCallCancelled) {
        const callTypeTitle = (isFinalCallCompleted || isFinalCallCancelled)
          ? 'Next Call'
          : isFollowUpStage
          ? 'Follow-up'
          : 'Next Call';
        const callTypeEnum = (isFinalCallCompleted || isFinalCallCancelled)
          ? 'NEXT_CALL'
          : isFollowUpStage
          ? 'FOLLOW_UP'
          : 'NEXT_CALL';

        candidates.push({
          type: callTypeTitle,
          callType: callTypeEnum,
          scheduledAt: nextCallAt,
          originalTime: l.nextCallTime || null,
          notes: l.workNotes || undefined,
        });
      }
    }

    const isCallCompleted =
      isFinalCallCompleted ||
      l.isCompleted === true ||
      l.isCallCompleted === true ||
      ['COMPLETED', 'DONE'].includes(String(l.callStatus || '').toUpperCase());

    const isCallCancelled =
      isFinalCallCancelled ||
      l.isCancelled === true ||
      ['CANCELLED'].includes(String(l.callStatus || '').toUpperCase()) ||
      st === 'CANCELLED';

    const explicitDate = l.nextFollowUpDate || l.nextCallDate;
    const isExplicitlyOverdue = explicitDate && parseCallDateTime(explicitDate, l.nextFollowUpTime || l.nextCallTime) < now;

    // 1c. Lead in Final Call stage automatically qualifies as an Upcoming prospect
    // If an explicit follow-up date was set in the past, it is overdue rather than upcoming.
    if (
      isFinalCallStage &&
      !isCallCompleted &&
      !isCallCancelled &&
      !isLeadLostOrCancelled &&
      !isLeadWon &&
      !isExplicitlyOverdue
    ) {
      const alreadyHasFinalCall = candidates.some((c) => c.callType === 'FINAL_CALL');
      if (!alreadyHasFinalCall) {
        // Use the scheduled date for sorting; fall back to now
        const scheduledAt = explicitDate
          ? parseCallDateTime(explicitDate, l.nextFollowUpTime || l.nextCallTime)
          : now;
        candidates.push({
          type: 'Final Call',
          callType: 'FINAL_CALL',
          scheduledAt,
          originalTime: l.nextFollowUpTime || l.nextCallTime || (explicitDate ? null : '11:00 AM'),
          notes: l.workNotes || 'Lead reached Final Call stage',
        });
      }
    }

    // 1d. Lead in Follow-up stage automatically qualifies as an Upcoming prospect
    // If an explicit follow-up date was set in the past, it is overdue rather than upcoming.
    if (
      isFollowUpStage &&
      !isCallCompleted &&
      !isCallCancelled &&
      !isLeadLostOrCancelled &&
      !isLeadWon &&
      !isExplicitlyOverdue
    ) {
      const alreadyHasFollowUp = candidates.some((c) => c.callType === 'FOLLOW_UP');
      if (!alreadyHasFollowUp) {
        // Use the scheduled date for sorting; fall back to now
        const scheduledAt = explicitDate
          ? parseCallDateTime(explicitDate, l.nextFollowUpTime || l.nextCallTime)
          : now;
        candidates.push({
          type: 'Follow-up',
          callType: 'FOLLOW_UP',
          scheduledAt,
          originalTime: l.nextFollowUpTime || l.nextCallTime || (explicitDate ? null : '11:00 AM'),
          notes: l.workNotes || 'Lead in Follow-up stage',
        });
      }
    }

    // 2. Active uncompleted reminders on the lead
    if (Array.isArray(l.reminders)) {
      for (const r of l.reminders) {
        const rCompleted = r.isCompleted === true || ['COMPLETED', 'DONE'].includes(String(r.status || '').toUpperCase());
        const rCancelled = r.isCancelled === true || String(r.status || '').toUpperCase() === 'CANCELLED';
        if (!rCompleted && !rCancelled && r.remindAt) {
          const remDate = new Date(r.remindAt);
          if (!isNaN(remDate.getTime()) && remDate > now) {
            const rTitle = String(r.title || '').toLowerCase();
            const rIsFinal = isFinalCallStage || rTitle.includes('final');
            const rIsFollow = isFollowUpStage || rTitle.includes('follow');
            candidates.push({
              type: rIsFinal ? 'Final Call' : rIsFollow ? 'Follow-up' : 'Next Call',
              callType: rIsFinal ? 'FINAL_CALL' : rIsFollow ? 'FOLLOW_UP' : 'NEXT_CALL',
              scheduledAt: remDate,
              originalTime: null,
              notes: r.title,
            });
          }
        }
      }
    }

    // 3. Explicit scheduled calls on the lead (e.g. calls array)
    if (Array.isArray((l as any).calls)) {
      for (const call of (l as any).calls) {
        const cCompleted = call.isCompleted === true || ['COMPLETED', 'DONE'].includes(String(call.status || '').toUpperCase());
        const cCancelled = call.isCancelled === true || String(call.status || '').toUpperCase() === 'CANCELLED';
        if (!cCompleted && !cCancelled) {
          const callDate = call.scheduledAt ? new Date(call.scheduledAt) : (call.date ? parseCallDateTime(call.date, call.time) : null);
          if (callDate && !isNaN(callDate.getTime()) && callDate > now) {
            const callTitle = String(call.title || call.type || '').toLowerCase();
            const isCallFinal = isFinalCallStage || callTitle.includes('final');
            const isCallFollow = isFollowUpStage || callTitle.includes('follow');
            candidates.push({
              type: isCallFinal ? 'Final Call' : isCallFollow ? 'Follow-up' : 'Next Call',
              callType: isCallFinal ? 'FINAL_CALL' : isCallFollow ? 'FOLLOW_UP' : 'NEXT_CALL',
              scheduledAt: callDate,
              originalTime: call.time || null,
              notes: call.notes || call.title,
            });
          }
        }
      }
    }
  }

  // 4. Customer-level direct reminders/calls if any
  if (Array.isArray((c as any).reminders)) {
    for (const r of (c as any).reminders) {
      const rCompleted = r.isCompleted === true || ['COMPLETED', 'DONE'].includes(String(r.status || '').toUpperCase());
      const rCancelled = r.isCancelled === true || String(r.status || '').toUpperCase() === 'CANCELLED';
      if (!rCompleted && !rCancelled && r.remindAt) {
        const remDate = new Date(r.remindAt);
        if (!isNaN(remDate.getTime()) && remDate > now) {
          const rTitle = String(r.title || '').toLowerCase();
          const rIsFinal = rTitle.includes('final');
          const rIsFollow = rTitle.includes('follow');
          candidates.push({
            type: rIsFinal ? 'Final Call' : rIsFollow ? 'Follow-up' : 'Next Call',
            callType: rIsFinal ? 'FINAL_CALL' : rIsFollow ? 'FOLLOW_UP' : 'NEXT_CALL',
            scheduledAt: remDate,
            originalTime: null,
            notes: r.title,
          });
        }
      }
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  // Sort strictly by scheduledAt ascending: earliest / nearest future call first
  candidates.sort((a, b) => a.scheduledAt.getTime() - b.scheduledAt.getTime());
  const earliest = candidates[0];

  const formattedDate = formatCallDate(earliest.scheduledAt);
  const formattedTime = formatCallTime(earliest.scheduledAt, earliest.originalTime);
  const isoDate = `${earliest.scheduledAt.getFullYear()}-${String(earliest.scheduledAt.getMonth() + 1).padStart(2, '0')}-${String(earliest.scheduledAt.getDate()).padStart(2, '0')}`;

  return {
    type: earliest.type,
    callType: earliest.callType,
    date: isoDate,
    formattedDate,
    time: formattedTime,
    formattedTime,
    scheduledAt: earliest.scheduledAt.toISOString(),
    status: 'SCHEDULED',
    notes: earliest.notes,
  };
}


/** Platform-level Admin (plain ADMIN role). Tenant/Customer admins are intentionally excluded. */
function isPlatformAdmin(user: any): boolean {
  const raw: any[] = [user?.role, user?.roleType, ...(Array.isArray(user?.roles) ? user.roles : [])];
  for (const ur of Array.isArray(user?.userRoles) ? user.userRoles : []) raw.push(ur?.role?.type, ur?.role?.name);
  return raw.some((r) => {
    const v = typeof r === 'string' ? r : r?.type || r?.name || '';
    return String(v).toUpperCase().replace(/[\s_-]+/g, '') === 'ADMIN';
  });
}
function canDeleteCustomers(user: any): boolean {
  return isUserSuperAdmin(user);
}

@Injectable()
export class CustomerService {
  private readonly logger = new Logger(CustomerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly scheduleService: ScheduleService,
    private readonly qbIdGenerator: QBIdGenerator,
    private readonly workService?: WorkService,
    @Optional()
    private readonly auditLogService?: AuditLogService,
    @Optional()
    private readonly s3Service?: S3Service,
  ) {}

  /**
   * Maps an unconverted CRM Lead to the unified Customer Card format for Upcoming / All tabs
   */
  /** One row per lead/customer — same set used for tab counts and listings. */
  private deduplicateCustomerDirectory(items: any[]): any[] {
    const seenLeadIds = new Set<string>();
    const seenCustomerKeys = new Set<string>();
    const unique: any[] = [];
    for (const item of items) {
      const leadId = item?.leadId != null ? String(item.leadId).trim() : '';
      const custKey = item?.customerId
        ? String(item.customerId).trim().toUpperCase()
        : item?.id != null
        ? `ID:${item.id}`
        : '';
      if (leadId && seenLeadIds.has(leadId)) continue;
      if (custKey && seenCustomerKeys.has(custKey)) continue;
      if (leadId) seenLeadIds.add(leadId);
      if (custKey) seenCustomerKeys.add(custKey);
      unique.push(item);
    }
    return unique;
  }

  private directoryBucket(item: any): string {
    return String(item?.customerStatus || item?.status || '').trim().toUpperCase();
  }

  public mapLeadToCustomerItem(l: any, upcomingCall: UpcomingCallInfo | null): any {
    const contactName = `${l.firstName || ''} ${l.lastName || ''}`.trim();
    const companyName = (l.companyName || '').trim();
    const businessName = firstValidName(companyName, l.title, contactName) || `Lead #${l.id}`;
    const resolvedCustomerName = firstValidName(contactName, l.title, businessName) || businessName;
    const resolvedCompanyName = firstValidName(companyName, l.title) || businessName;

    const stageName = l.stage?.name || (l.status === 'NEW' ? 'New' : l.status);
    const stageColor = l.stage?.color || (l.status === 'WON' ? '#10B981' : '#6366F1');
    const stageId = l.stage?.id || l.stageId || null;
    const stageKey = l.stage?.key || l.status;
    const stageNameLower = (stageName || '').toLowerCase();
    const resolvedAssignedName = l.employee
      ? `${l.employee.firstName || ''} ${l.employee.lastName || ''}`.trim()
      : (l.assignedTo?.firstName ? `${l.assignedTo.firstName} ${l.assignedTo.lastName || ''}`.trim() : 'Assigned');

    const isFinalCallStage =
      l.status === 'FINAL_CALL' ||
      stageKey === 'FINAL_CALL' ||
      stageNameLower.includes('final') ||
      upcomingCall?.callType === 'FINAL_CALL';

    const isFollowUpStage =
      l.status === 'FOLLOW_UP' ||
      l.status === 'FOLLOWUP' ||
      stageKey === 'FOLLOW_UP' ||
      stageKey === 'FOLLOWUP' ||
      stageNameLower.includes('follow') ||
      upcomingCall?.callType === 'FOLLOW_UP';

    const hasExplicitCallDate = Boolean(
      l.nextFollowUpDate ||
      l.nextCallDate ||
      (upcomingCall && upcomingCall.notes !== 'Lead in Follow-up stage' && upcomingCall.notes !== 'Lead reached Final Call stage')
    );

    const resolvedCallType =
      upcomingCall?.type ||
      (isFinalCallStage ? 'Final Call' : isFollowUpStage ? 'Follow-up' : null);

    const resolvedCallDate = l.nextFollowUpDate
      ? formatCallDate(parseCallDateTime(l.nextFollowUpDate, l.nextFollowUpTime))
      : l.nextCallDate
      ? formatCallDate(parseCallDateTime(l.nextCallDate, l.nextCallTime))
      : hasExplicitCallDate
      ? upcomingCall?.formattedDate || null
      : null;

    const resolvedCallTime = l.nextFollowUpDate
      ? formatCallTime(parseCallDateTime(l.nextFollowUpDate, l.nextFollowUpTime), l.nextFollowUpTime)
      : l.nextCallDate
      ? formatCallTime(parseCallDateTime(l.nextCallDate, l.nextCallTime), l.nextCallTime)
      : hasExplicitCallDate
      ? upcomingCall?.formattedTime || null
      : null;

    return {
      id: -(l.id),
      customerId: `LEAD-${String(l.id).padStart(4, '0')}`,
      name: businessName,
      customerName: resolvedCustomerName,
      companyName: resolvedCompanyName,
      company: resolvedCompanyName,
      workspaceName: resolvedCompanyName,
      contactFirstName: l.firstName || '',
      contactLastName: l.lastName || '',
      contactFullName: contactName || resolvedCustomerName,
      contactPerson: contactName || resolvedCustomerName,
      domain: l.website || (l.email ? l.email.split('@')[1] : null) || 'N/A',
      email: l.email || 'N/A',
      phone: l.phone || 'N/A',
      alternatePhone: null,
      address: cleanLocationValue(l.address),
      city: cleanLocationValue(l.city),
      state: cleanLocationValue(l.state),
      country: l.country || 'India',
      pincode: null,
      customerType: 'LEAD',
      industry: l.category || 'General',
      source: l.source || 'LEAD',
      teamId: null,
      team: null,
      assignedEmployeeId: l.employeeId,
      assignedEmployee: resolvedAssignedName,
      department: 'Sales',
      notes: l.workNotes,
      isActive: false,
      status: upcomingCall ? 'UPCOMING' : 'INACTIVE',
      customerStatus: upcomingCall ? 'UPCOMING' : 'INACTIVE',
      upcomingCall: upcomingCall || null,
      hasUpcomingCall: upcomingCall !== null,
      upcomingCallType: resolvedCallType,
      upcomingCallDate: resolvedCallDate,
      upcomingCallTime: resolvedCallTime,
      leadId: String(l.id),
      leadStatus: l.status,
      leadStageId: stageId,
      leadStageName: stageName,
      leadStageColor: stageColor,
      lead: {
        id: l.id,
        status: l.status,
        stageId: stageId,
        stage: l.stage
          ? {
              id: l.stage.id,
              name: l.stage.name,
              color: l.stage.color,
              key: l.stage.key,
            }
          : {
              id: stageId,
              name: stageName,
              color: stageColor,
            },
      },
      plan: 'No Active Plan',
      planName: 'No Active Plan',
      planCode: 'NONE',
      billingCycle: 'MONTHLY',
      subscriptionStatus: 'NO_PLAN',
      subscriptionStartDate: null,
      subscriptionEndDate: null,
      subscriptionAmount: 0,
      baseAmount: 0,
      gstAmount: 0,
      users: 1,
      leads: 1,
      deals: 0,
      contacts: 1,
      tasks: 0,
      storageUsed: 0,
      storage: '0 MB',
      mrr: 0,
      aiCredits: 0,
      aiWallet: { balance: 0, totalEarned: 0, totalSpent: 0 },
      commission: null,
      upcomingCommission: null,
      lastActivity: l.updatedAt || l.createdAt,
      createdAt: l.createdAt,
    };
  }

  /**
   * Helper to safely serialize BigInt fields to numbers/strings
   */
  private serializeBigInt(obj: any): any {
    if (obj === null || obj === undefined) return obj;
    if (typeof obj === 'bigint') return Number(obj);
    if (Array.isArray(obj)) return obj.map((item) => this.serializeBigInt(item));
    if (typeof obj === 'object' && !(obj instanceof Date)) {
      const copy: any = {};
      for (const key of Object.keys(obj)) {
        copy[key] = this.serializeBigInt(obj[key]);
      }
      return copy;
    }
    return obj;
  }

  /**
   * Get Customer Resource Consumption analytics, breakdown, and KPI metrics
   */
  async getResourceConsumption(query: {
    search?: string;
    status?: string;
    dateFrom?: string;
    dateTo?: string;
    page?: number;
    limit?: number;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
  }) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;

    const where: any = {
      deletedAt: null,
      NOT: SYSTEM_CUSTOMER_EXCLUSIONS,
    };

    if (query.status && query.status !== 'ALL' && query.status.trim() !== '') {
      if (query.status.toUpperCase() === 'ACTIVE') {
        where.isActive = true;
      } else if (query.status.toUpperCase() === 'INACTIVE') {
        where.isActive = false;
      }
    }

    if (query.search && query.search.trim() !== '') {
      const searchTerm = query.search.trim();
      where.OR = [
        { name: { contains: searchTerm, mode: 'insensitive' } },
        { companyName: { contains: searchTerm, mode: 'insensitive' } },
        { domain: { contains: searchTerm, mode: 'insensitive' } },
        { email: { contains: searchTerm, mode: 'insensitive' } },
      ];
    }

    if (query.dateFrom || query.dateTo) {
      where.createdAt = {};
      if (query.dateFrom) {
        where.createdAt.gte = new Date(query.dateFrom);
      }
      if (query.dateTo) {
        const to = new Date(query.dateTo);
        to.setHours(23, 59, 59, 999);
        where.createdAt.lte = to;
      }
    }

    const allowedSortFields = ['name', 'createdAt', 'storageUsed'] as const;
    const sortBy = allowedSortFields.includes(query.sortBy as (typeof allowedSortFields)[number])
      ? query.sortBy!
      : 'createdAt';
    const orderBy: any = { [sortBy]: query.sortOrder === 'asc' ? 'asc' : 'desc' };

    const [total, customers, allCustomersStats] = await Promise.all([
      this.prisma.customer.count({ where }),
      this.prisma.customer.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: {
          subscriptions: {
            where: { deletedAt: null },
            orderBy: { createdAt: 'desc' },
            take: 1,
            include: {
              plan: true,
              payments: { where: { deletedAt: null }, select: { id: true, status: true, amount: true, totalAmount: true } },
              installments: { where: { deletedAt: null }, select: { id: true, status: true, amount: true, totalAmount: true } },
            },
          },
          originLead: {
            include: { stage: true },
          },
          leads: {
            where: { deletedAt: null },
            orderBy: { updatedAt: 'desc' },
            take: 1,
            include: { stage: true },
          },
          works: {
            select: { id: true, status: true, title: true, scheduledDate: true },
            orderBy: { updatedAt: 'desc' },
            take: 5,
          },
          _count: {
            select: {
              users: { where: { deletedAt: null } },
              leads: { where: { deletedAt: null } },
              works: true,
              dataCapturePlaces: { where: { deletedAt: null } },
            },
          },
        },
      }),
      this.prisma.customer.findMany({
        where,
        select: {
          id: true,
          isActive: true,
          storageUsed: true,
          userLimit: true,
          subscriptions: {
            where: { deletedAt: null },
            orderBy: { createdAt: 'desc' },
            take: 1,
            include: {
              plan: true,
              payments: { where: { deletedAt: null }, select: { id: true, status: true, amount: true, totalAmount: true } },
              installments: { where: { deletedAt: null }, select: { id: true, status: true, amount: true, totalAmount: true } },
            },
          },
          works: { select: { status: true } },
          _count: {
            select: {
              users: { where: { deletedAt: null } },
              leads: { where: { deletedAt: null } },
              dataCapturePlaces: { where: { deletedAt: null } },
            },
          },
        },
      }),
    ]);

    // Format Storage Helper
    const formatStorage = (bytes: number | bigint): string => {
      const numBytes = Number(bytes || 0);
      if (numBytes >= 1024 * 1024 * 1024) {
        return (numBytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
      }
      return (numBytes / (1024 * 1024)).toFixed(1) + ' MB';
    };

    // Calculate Global Aggregated KPIs
    let totalAllocatedSeats = 0;
    let totalMaxSeats = 0;
    let totalLeads = 0;
    let totalStorageBytes = 0;
    let activeCustomersCount = 0;
    let upcomingCustomersCount = 0;
    let completedCustomersCount = 0;

    // Derive customer status using the single centralized subscription-based calculation:
    // ACTIVE only when customer is not suspended and has a valid ACTIVE subscription; otherwise INACTIVE.
    for (const c of allCustomersStats as any[]) {
      const st = this.computeCustomerStatus(c);
      if (st === 'ACTIVE') activeCustomersCount++;
      else if (st === 'UPCOMING') upcomingCustomersCount++;
      else completedCustomersCount++;

      const userCount = c._count?.users || 0;
      const leadCount = c._count?.leads || 0;
      const sub = c.subscriptions?.[0];
      const maxUsers = sub?.customUserLimit ?? sub?.plan?.userLimit ?? c.userLimit ?? 0;
      const storageBytes = Number(c.storageUsed || 0);

      totalAllocatedSeats += userCount;
      totalMaxSeats += maxUsers;
      totalLeads += leadCount;
      totalStorageBytes += storageBytes;
    }

    const overallSeatUtilizationPct =
      totalMaxSeats > 0 ? ((totalAllocatedSeats / totalMaxSeats) * 100).toFixed(1) + '%' : '0.0%';

    // Map Items for current page
    let items = (customers as any[]).map((c) => {
      const sub = c.subscriptions?.[0];
      const users = c._count?.users || 0;
      const maxUsers = sub?.customUserLimit ?? sub?.plan?.userLimit ?? c.userLimit ?? null;
      const leads = c._count?.leads || 0;
      const maxLeads = sub?.customLeadLimit ?? sub?.plan?.leadLimit ?? c.leadLimit ?? null;
      const storageBytes = Number(c.storageUsed || 0);
      const rawStorageLimit = sub?.customStorageLimit ?? sub?.plan?.storageLimit ?? c.storageLimit ?? null;
      const maxStorageBytes = rawStorageLimit === null ? null : Number(rawStorageLimit);
      const seatPct = maxUsers !== null && maxUsers > 0 ? Math.min(100, Math.round((users / maxUsers) * 100)) : null;
      const leadPct = maxLeads !== null && maxLeads > 0 ? Math.min(100, Math.round((leads / maxLeads) * 100)) : null;

      const customerStatus = this.computeCustomerStatus(c);
      const linkedLead = (c as any).originLead || c.leads?.[0];
      const leadStatus = linkedLead?.status || (c.leads?.length > 0 ? 'WON' : null);
      const leadStageName = linkedLead?.stage?.name || (leadStatus ? 'Won' : null);
      const leadStageColor = linkedLead?.stage?.color || (leadStatus === 'WON' ? '#10B981' : '#6366F1');
      const rawLeadId = linkedLead?.id ? String(linkedLead.id) : null;
      const contactPerson = linkedLead ? `${linkedLead.firstName || ''} ${linkedLead.lastName || ''}`.trim() : (c.name || '');
      const display = resolveCustomerDisplayFields(c, linkedLead);

      return {
        id: c.id,
        customerId: `CUST-${c.id}`,
        name: display.name,
        companyName: display.companyName,
        city: display.city,
        state: display.state,
        address: display.address,
        customerName: contactPerson || display.name,
        contactPerson: contactPerson || display.name,
        domain: c.domain || (c.email ? c.email.split('@')[1] : '') || 'N/A',
        email: c.email || linkedLead?.email || '',
        phone: c.phone || linkedLead?.phone || '',
        isActive: c.isActive,
        status: customerStatus,
        customerStatus: customerStatus,
        leadId: rawLeadId,
        leadStatus: leadStatus,
        leadStageName: leadStageName,
        leadStageColor: leadStageColor,
        planName: sub ? (sub.customFeatures ? 'Custom Plan' : sub.plan?.name || 'Standard Plan') : 'No Active Plan',
        users,
        maxUsers,
        seatUtilization: seatPct,
        leads,
        maxLeads,
        leadUtilization: leadPct,
        storageBytes,
        maxStorageBytes,
        storage: formatStorage(storageBytes),
        maxStorage: maxStorageBytes === null ? null : formatStorage(maxStorageBytes),
        worksCount: c._count?.works || 0,
        dataCapturePlacesCount: c._count?.dataCapturePlaces || 0,
        createdAt: c.createdAt,
      };
    });

    if (query.status && query.status !== 'ALL' && query.status.trim() !== '') {
      const targetStatus = query.status.trim().toUpperCase();
      if (['ACTIVE', 'UPCOMING', 'COMPLETED'].includes(targetStatus)) {
        items = items.filter((item) => item.customerStatus === targetStatus);
      }
    }

    return {
      success: true,
      summary: {
        totalAllocatedSeats,
        totalMaxSeats,
        overallSeatUtilization: overallSeatUtilizationPct,
        totalLeads,
        totalStorageBytes,
        totalStorage: formatStorage(totalStorageBytes),
        totalCustomers: allCustomersStats.length,
        activeCustomers: activeCustomersCount,
        upcomingCustomers: upcomingCustomersCount,
        completedCustomers: completedCustomersCount,
      },
      meta: {
        counts: {
          active: activeCustomersCount,
          upcoming: upcomingCustomersCount,
          completed: completedCustomersCount,
          all: allCustomersStats.length,
        },
      },
      items,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get KPI Summary metrics and monthly growth for Customer screen
   */
  async getMetrics(filters?: { dateFrom?: string; dateTo?: string; status?: string }, user?: any) {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const baseWhere: any = {
      deletedAt: null,
      NOT: SYSTEM_CUSTOMER_EXCLUSIONS,
    };

    if (filters?.dateFrom || filters?.dateTo) {
      baseWhere.createdAt = {};
      if (filters.dateFrom) baseWhere.createdAt.gte = new Date(filters.dateFrom);
      if (filters.dateTo) {
        const to = new Date(filters.dateTo);
        to.setHours(23, 59, 59, 999);
        baseWhere.createdAt.lte = to;
      }
    }

    const currentTime = new Date();
    const activeSubscriptionWhere: Prisma.CustomerWhereInput = {
      isActive: true,
      subscriptions: {
        some: {
          deletedAt: null,
          endDate: { gte: currentTime },
          OR: [
            { status: SubscriptionStatus.ACTIVE },
            {
              status: SubscriptionStatus.PENDING,
              payments: {
                some: {
                  deletedAt: null,
                  status: { in: ['SUCCESS', 'PAID', 'COMPLETED'] },
                },
              },
            },
          ],
        },
      },
    };

    const statusWhere: Prisma.CustomerWhereInput =
      filters?.status === 'ACTIVE'
        ? activeSubscriptionWhere
        : filters?.status === 'INACTIVE'
        ? { NOT: activeSubscriptionWhere }
        : {};

    const scopedWhere: any = {
      ...baseWhere,
      ...statusWhere,
    };

    let [totalCustomers, activeCustomers, inactiveCustomers, newCustomers, customersWithDeals, allCustomersForGrowth] =
      await Promise.all([
        this.prisma.customer.count({ where: scopedWhere }),
        this.prisma.customer.count({ where: { ...baseWhere, ...activeSubscriptionWhere } }),
        this.prisma.customer.count({ where: { ...baseWhere, NOT: activeSubscriptionWhere } }),
        this.prisma.customer.count({
          where: {
            ...scopedWhere,
            createdAt: { gte: thirtyDaysAgo },
          },
        }),
        this.prisma.customer.count({
          where: {
            ...scopedWhere,
            deals: { some: { deletedAt: null, isWon: false, isLost: false } },
          },
        }),
        this.prisma.customer.findMany({
          where: {
            deletedAt: null,
            NOT: SYSTEM_CUSTOMER_EXCLUSIONS,
            ...statusWhere,
          },
          select: {
            id: true,
            createdAt: true,
            isActive: true,
          },
          orderBy: { createdAt: 'asc' },
        }),
      ]);

    if (user) {
      try {
        const unified = await this.findAll(
          {
            page: 1,
            limit: 1,
            wonOnly: true,
            dateFrom: filters?.dateFrom,
            dateTo: filters?.dateTo,
            status: filters?.status,
          },
          user,
        );
        const counts = unified?.meta?.counts;
        if (counts) {
          activeCustomers = Number(counts.active ?? activeCustomers);
          inactiveCustomers = Number(counts.inactive ?? inactiveCustomers);
          totalCustomers =
            filters?.status === 'ACTIVE'
              ? activeCustomers
              : filters?.status === 'INACTIVE'
              ? inactiveCustomers
              : Number(counts.all ?? totalCustomers);
        }
      } catch (err: any) {
        this.logger.warn(`[CUSTOMER_METRICS_SYNC] ${err?.message}`);
      }
    }

    // Compute monthly growth distribution
    const now = new Date();
    const monthsMap = new Map<string, { label: string; shortLabel: string; count: number; cumulative: number }>();

    let startMonthDate: Date;
    let endMonthDate: Date = filters?.dateTo ? new Date(filters.dateTo) : new Date(now.getFullYear(), now.getMonth(), 1);

    if (filters?.dateFrom) {
      startMonthDate = new Date(filters.dateFrom);
    } else {
      startMonthDate = new Date(now.getFullYear(), now.getMonth() - 11, 1);
    }

    const cursor = new Date(startMonthDate.getFullYear(), startMonthDate.getMonth(), 1);
    const endCursor = new Date(endMonthDate.getFullYear(), endMonthDate.getMonth(), 1);

    while (cursor <= endCursor) {
      const year = cursor.getFullYear();
      const monthIdx = cursor.getMonth();
      const key = `${year}-${String(monthIdx + 1).padStart(2, '0')}`;
      const shortLabel = cursor.toLocaleString('en-US', { month: 'short' });
      const label = `${shortLabel} ${year}`;
      monthsMap.set(key, { label, shortLabel, count: 0, cumulative: 0 });
      cursor.setMonth(cursor.getMonth() + 1);
    }

    allCustomersForGrowth.forEach((c) => {
      if (!c.createdAt) return;
      const cDate = new Date(c.createdAt);
      const key = `${cDate.getFullYear()}-${String(cDate.getMonth() + 1).padStart(2, '0')}`;
      if (monthsMap.has(key)) {
        monthsMap.get(key)!.count += 1;
      }
    });

    let runningCumulative = 0;
    const monthlyGrowth = Array.from(monthsMap.entries()).map(([key, data]) => {
      runningCumulative += data.count;
      return {
        month: key,
        label: data.label,
        shortLabel: data.shortLabel,
        count: data.count,
        cumulative: runningCumulative,
      };
    });

    return {
      totalCustomers,
      activeCustomers,
      inactiveCustomers,
      newCustomers,
      customersWithOpenDeals: customersWithDeals,
      monthlyGrowth,
    };
  }

  /**
   * Extract HRM Team Pod code and metadata from description [CODE][CAP:xx] or id
   */
  private extractTeamMeta(team: any) {
    if (!team) return { code: null, capacity: 10, cleanDescription: '' };
    let code = (team as any).code;
    let capacity = (team as any).capacity;
    let cleanDescription = team.description || '';

    const metaMatch = String(team.description || '').match(/^\[([A-Z0-9_-]+)\](?:\[CAP:(\d+)\])?\s*(.*)$/is);
    if (metaMatch) {
      if (!code) code = metaMatch[1];
      if (!capacity && metaMatch[2]) capacity = parseInt(metaMatch[2], 10);
      cleanDescription = metaMatch[3] || '';
    }

    if (!code) code = `POD-${String(team.id).padStart(3, '0')}`;
    return { code, capacity: capacity ? Number(capacity) : 10, cleanDescription };
  }

  /**
   * Resolve current subscription details for a customer using actual database records and status rules.
   * Prevents hardcoded plan names, handles expired/inactive/unpurchased states, and detects multiple active subscriptions.
   */
  resolveCustomerSubscription(customer: any, now: Date = new Date()) {
    const subs: any[] = Array.isArray(customer?.subscriptions) ? customer.subscriptions : [];
    const nonDeletedSubs = subs.filter((s) => !s.deletedAt);
    const confirmedStatuses = new Set(['SUCCESS', 'PAID', 'COMPLETED']);

    const getConfirmedPaidAmount = (sub: any): number => {
      if (!sub) return 0;
      const payments: any[] = Array.isArray(sub.payments)
        ? sub.payments.filter((p: any) => !p.deletedAt && confirmedStatuses.has(String(p.status || '').toUpperCase()))
        : [];
      if (payments.length > 0) {
        return payments.reduce((sum: number, p: any) => sum + Math.max(0, Number(p.totalAmount ?? p.amount ?? 0)), 0);
      }
      const paidInstallments: any[] = Array.isArray(sub.installments)
        ? sub.installments.filter((i: any) => !i.deletedAt && String(i.status || '').toUpperCase() === 'PAID')
        : [];
      if (paidInstallments.length > 0) {
        return paidInstallments.reduce((sum: number, i: any) => sum + Math.max(0, Number(i.totalAmount ?? i.amount ?? 0)), 0);
      }
      if (sub.paidAmount != null && Number(sub.paidAmount) > 0) {
        return Number(sub.paidAmount);
      }
      return 0;
    };

    if (nonDeletedSubs.length === 0) {
      return {
        subscription: null,
        subscriptionId: null,
        planId: null,
        planName: 'Not Purchased',
        plan: 'Not Purchased',
        planCode: 'NONE',
        subscriptionStatus: 'NOT_PURCHASED',
        paymentStatus: 'NONE',
        paidAmount: 0,
        remainingBalance: 0,
        subscriptionStartDate: null,
        subscriptionEndDate: null,
        startDate: null,
        endDate: null,
        billingCycle: 'MONTHLY',
        basePrice: 0,
        gst: 0,
        totalAmount: 0,
        mrr: 0,
        isMultipleActiveDetected: false,
      };
    }

    // A subscription is actively running when not cancelled/expired, endDate is valid, and either
    // status is ACTIVE or it is PENDING with at least one confirmed payment (partial or full).
    const activeSubs = nonDeletedSubs.filter((s) => {
      const upperStatus = String(s.status || '').toUpperCase();
      if (['CANCELLED', 'CANCELED', 'EXPIRED'].includes(upperStatus)) return false;
      const endValid = !s.endDate || new Date(s.endDate) >= now;
      if (!endValid) return false;
      const isStatusActive = upperStatus === 'ACTIVE' || (SubscriptionStatus && s.status === SubscriptionStatus.ACTIVE);
      const hasConfirmedPayment = upperStatus === 'PENDING' && getConfirmedPaidAmount(s) > 0;
      return isStatusActive || hasConfirmedPayment;
    });

    let isMultipleActiveDetected = false;
    if (activeSubs.length > 1) {
      isMultipleActiveDetected = true;
      this.logger.warn(
        `[DATA_INCONSISTENCY] Customer #${customer.id} (${customer.name}) has ${activeSubs.length} concurrent ACTIVE subscriptions: ${activeSubs
          .map((s) => `Sub #${s.id} (Plan #${s.planId}: ${s.plan?.name || 'Unknown'})`)
          .join(', ')}`,
      );
    }

    let selectedSub: any = null;
    let derivedStatus = 'ACTIVE';

    if (activeSubs.length > 0) {
      // If multiple, prioritize the one with latest startDate or createdAt
      selectedSub = activeSubs[0];
      derivedStatus = 'ACTIVE';
    } else {
      // No active subscription right now. Check latest subscription by createdAt
      const latestSub = nonDeletedSubs[0];
      selectedSub = latestSub;
      const isExpiredByDate = latestSub.endDate && new Date(latestSub.endDate) < now;
      const upperLatest = String(latestSub.status || '').toUpperCase();

      if (upperLatest === 'CANCELED' || upperLatest === 'CANCELLED') {
        derivedStatus = 'CANCELLED';
      } else if (upperLatest === 'EXPIRED' || isExpiredByDate) {
        derivedStatus = 'EXPIRED';
      } else if (upperLatest === 'ACTIVE') {
        derivedStatus = 'ACTIVE';
      } else if (upperLatest === 'TRIAL') {
        derivedStatus = 'TRIAL';
      } else if (upperLatest === 'PAST_DUE') {
        derivedStatus = 'PAST_DUE';
      } else if (upperLatest === 'PENDING') {
        derivedStatus = 'PENDING';
      } else {
        derivedStatus = 'INACTIVE';
      }
    }

    const actualPlanName =
      selectedSub.plan?.name || (selectedSub.planId ? `Plan #${selectedSub.planId}` : 'Custom Plan');
    const planCode = selectedSub.plan?.code || 'CUSTOM';
    const billingCycle = selectedSub.billingCycle || 'MONTHLY';
    const planMonthlyPrice = selectedSub.plan ? Number(selectedSub.plan.monthlyPrice || 0) : 0;
    const planYearlyPrice = selectedSub.plan ? Number(selectedSub.plan.yearlyPrice || 0) : 0;
    // Quarterly / Half-Yearly use their own configured plan price; when that price is not
    // configured the previous behaviour (monthly price) is kept rather than inventing one.
    let cyclePlanPrice = billingCycle === 'YEARLY' ? planYearlyPrice : planMonthlyPrice;
    if (selectedSub.plan && (billingCycle === 'QUARTERLY' || billingCycle === 'HALF_YEARLY')) {
      try {
        cyclePlanPrice = resolvePlanPriceForCycle(selectedSub.plan, billingCycle);
      } catch {
        cyclePlanPrice = planMonthlyPrice;
      }
    }
    const basePrice =
      selectedSub.customPrice !== null && selectedSub.customPrice !== undefined
        ? Number(selectedSub.customPrice)
        : cyclePlanPrice;

    const gst = Math.round(basePrice * 0.18);
    const totalAmount = basePrice + gst;
    const mrr = billingCycle === 'YEARLY' ? Math.round(planYearlyPrice / 12) : planMonthlyPrice;

    const paidAmount = Math.round(getConfirmedPaidAmount(selectedSub) * 100) / 100;
    const remainingBalance = Math.max(0, Math.round((totalAmount - paidAmount) * 100) / 100);
    const hasFailedPayment = Array.isArray(selectedSub.payments)
      ? selectedSub.payments.some(
          (p: any) => !p.deletedAt && ['FAILED', 'REJECTED'].includes(String(p.status || '').toUpperCase()),
        )
      : false;
    const paymentStatus =
      paidAmount > 0
        ? totalAmount <= 0 || paidAmount >= totalAmount
          ? 'PAID'
          : 'PARTIALLY_PAID'
        : hasFailedPayment
        ? 'FAILED'
        : 'PENDING';

    return {
      subscription: {
        id: selectedSub.id,
        subscriptionId: `SUB-${String(selectedSub.id).padStart(4, '0')}`,
        customerId: customer.id,
        planId: selectedSub.planId || selectedSub.plan?.id || null,
        planName: actualPlanName,
        planCode,
        status: derivedStatus,
        rawStatus: selectedSub.status,
        paymentStatus,
        paidAmount,
        remainingBalance,
        billingCycle,
        customPrice: selectedSub.customPrice,
        customFeatures: selectedSub.customFeatures,
        customUserLimit: selectedSub.customUserLimit,
        customLeadLimit: selectedSub.customLeadLimit,
        customStorageLimit: selectedSub.customStorageLimit,
        startDate: selectedSub.startDate || null,
        endDate: selectedSub.endDate || null,
        isExpired: derivedStatus === 'EXPIRED',
        isActive: derivedStatus === 'ACTIVE',
      },
      subscriptionId: selectedSub.id,
      planId: selectedSub.planId || selectedSub.plan?.id || null,
      planName: actualPlanName,
      plan: actualPlanName,
      planCode,
      subscriptionStatus: derivedStatus,
      paymentStatus,
      paidAmount,
      remainingBalance,
      subscriptionStartDate: selectedSub.startDate || null,
      subscriptionEndDate: selectedSub.endDate || null,
      startDate: selectedSub.startDate || null,
      endDate: selectedSub.endDate || null,
      billingCycle,
      basePrice,
      gst,
      totalAmount,
      mrr,
      isMultipleActiveDetected,
    };
  }

  /**
   * Get all customers with search, advanced filtering, sorting, and pagination
   */
  async findAll(query: {
    search?: string;
    status?: string;
    stage?: string;
    isActive?: boolean;
    source?: string;
    assignedEmployee?: string;
    teamId?: number | string;
    assignedTeamId?: number | string;
    company?: string;
    dateFrom?: string;
    dateTo?: string;
    page?: number;
    limit?: number;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
    excludeAdmins?: boolean;
    wonOnly?: boolean;
  }, user?: any) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const limit = query.limit && query.limit > 0 ? Math.min(query.limit, 100) : 20;
    const skip = (page - 1) * limit;

    const employeeId = user?.employeeId || user?.employee?.id;
    const companyId = user?.customerId || user?.employee?.customerId;
    const isSuperAdmin = !user || isUserSuperAdmin(user);
    const isPrivilegedAdmin = isSuperAdmin || isUserAdmin(user);
    const wonCustomersOnly = !isSuperAdmin;

    let effectiveEmployeeId = employeeId;
    if (!effectiveEmployeeId && user?.id && !isPrivilegedAdmin) {
      const emp = await this.prisma.employee.findFirst({
        where: { userId: user.id },
        select: { id: true },
      });
      if (emp) {
        effectiveEmployeeId = emp.id;
      }
    }

    const where: any = {
      deletedAt: null,
    };

    // Customer directory and customer APIs must ALWAYS exclude Super Admin, Admin, and system accounts by default
    const shouldExcludeAdmins = query.excludeAdmins !== false;
    if (shouldExcludeAdmins) {
      where.NOT = SYSTEM_CUSTOMER_EXCLUSIONS;
    }

  // Lifecycle tab status (ACTIVE/INACTIVE/UPCOMING) must not map to customer.isActive — applied after unified classification.
    if (query.isActive !== undefined) {
      where.isActive = query.isActive;
    }

    if (query.source && query.source !== 'ALL' && query.source.trim() !== '') {
      where.source = { equals: query.source.trim(), mode: 'insensitive' };
    }

    const filterTeamId = query.teamId || query.assignedTeamId;
    if (filterTeamId && filterTeamId !== 'ALL' && String(filterTeamId).trim() !== '') {
      const numTeam = Number(filterTeamId);
      if (!isNaN(numTeam) && numTeam > 0) {
        where.assignedTeamId = numTeam;
      }
    }

    const andConditions: any[] = [];

    // Strict Employee Scoping & Tenant Isolation (Requirements 1, 3, 4, 7, 8)
    // The Customer screen is employee-specific. The authenticated employee should see only customers they are authorized to see:
    // 1. customer.assignedEmployeeId == loggedInEmployeeId
    // 2. Or linked originLead / leads assigned to that employee (assignedToId == userId OR employeeId == loggedInEmployeeId)
    // Exclude unassigned, other employee's customers, and do NOT use createdById as replacement for assignedToId!
    if (effectiveEmployeeId && !isPrivilegedAdmin) {
      andConditions.push({
        OR: [
          // 1. Directly assigned to this employee
          { assignedEmployeeId: effectiveEmployeeId },
          // 2. Created by this employee
          { createdByEmployeeId: effectiveEmployeeId },
          // 3. Won by this employee via originLead
          {
            originLead: {
              deletedAt: null,
              convertedByEmployeeId: effectiveEmployeeId,
            },
          },
          // 4. Linked leads where originLead has no separate convertedByEmployeeId but is assigned to this employee
          {
            originLead: {
              deletedAt: null,
              convertedByEmployeeId: null,
              OR: [
                { employeeId: effectiveEmployeeId },
                ...(user?.id ? [{ assignedToId: user.id }] : []),
              ],
            },
          },
          // 5. Customer with no originLead, but leads assigned to this employee (excluding the root tenant workspace)
          {
            leadId: null,
            ...(companyId ? { id: { not: Number(companyId) } } : {}),
            leads: {
              some: {
                deletedAt: null,
                OR: [
                  { employeeId: effectiveEmployeeId },
                  ...(user?.id ? [{ assignedToId: user.id }] : []),
                ],
              },
            },
          },
        ],
      });
    }

    if (query.assignedEmployee && query.assignedEmployee !== 'ALL' && query.assignedEmployee.trim() !== '') {
      const trimmedEmp = query.assignedEmployee.trim();
      const numEmpId = Number(trimmedEmp);
      if (!isNaN(numEmpId) && numEmpId > 0) {
        andConditions.push({
          OR: [
            { assignedEmployeeId: numEmpId },
            { assignedEmployee: { contains: trimmedEmp, mode: 'insensitive' } },
          ],
        });
      } else {
        andConditions.push({
          OR: [
            { assignedEmployee: { contains: trimmedEmp, mode: 'insensitive' } },
            {
              assignedEmployeeRel: {
                OR: [
                  { firstName: { contains: trimmedEmp, mode: 'insensitive' } },
                  { lastName: { contains: trimmedEmp, mode: 'insensitive' } },
                ],
              },
            },
          ],
        });
      }
    }

    if (query.company && query.company.trim()) {
      const c = query.company.trim();
      andConditions.push({
        OR: [
          { name: { contains: c, mode: 'insensitive' } },
          { companyName: { contains: c, mode: 'insensitive' } },
        ],
      });
    }

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      andConditions.push({
        OR: [
          { name: { contains: s, mode: 'insensitive' } },
          { companyName: { contains: s, mode: 'insensitive' } },
          { email: { contains: s, mode: 'insensitive' } },
          { phone: { contains: s, mode: 'insensitive' } },
          { city: { contains: s, mode: 'insensitive' } },
          { domain: { contains: s, mode: 'insensitive' } },
          { assignedTeam: { name: { contains: s, mode: 'insensitive' } } },
          {
            users: {
              some: {
                AND: [
                  { deletedAt: null },
                  {
                    OR: [
                      { email: { contains: s, mode: 'insensitive' } },
                      { phone: { contains: s, mode: 'insensitive' } },
                      { firstName: { contains: s, mode: 'insensitive' } },
                      { lastName: { contains: s, mode: 'insensitive' } },
                    ],
                  },
                  {
                    NOT: {
                      userRoles: {
                        some: {
                          role: {
                            OR: [
                              { type: RoleType.SUPER_ADMIN },
                              { name: { in: ['SUPER_ADMIN', 'Super Administrator', 'Super Admin', 'ADMIN', 'Admin', 'System Admin'] } },
                            ],
                          },
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        ],
      });
    }

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    if (query.dateFrom || query.dateTo) {
      where.createdAt = {};
      if (query.dateFrom) where.createdAt.gte = new Date(query.dateFrom);
      if (query.dateTo) where.createdAt.lte = new Date(query.dateTo);
    }

    const orderBy: any = {};
    const validSortFields = ['name', 'createdAt', 'updatedAt', 'city', 'isActive'];
    const sortField = query.sortBy && validSortFields.includes(query.sortBy) ? query.sortBy : 'createdAt';
    orderBy[sortField] = query.sortOrder === 'asc' ? 'asc' : 'desc';

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    // Resolve configured Upcoming (Final Call & Follow Up) stage IDs from LeadStage table
    let finalCallStageIds: Set<number> | undefined;
    let followUpStageIds: Set<number> | undefined;
    let wonStageIds: Set<number> | undefined;
    try {
      if (this.prisma.leadStage && typeof this.prisma.leadStage.findMany === 'function') {
        const upcomingStages = await this.prisma.leadStage.findMany({
          where: {
            OR: [
              { key: { in: ['FINAL_CALL', 'FOLLOW_UP', 'FOLLOWUP', 'WON', 'CONVERTED'] } },
              { name: { contains: 'final', mode: 'insensitive' } },
              { name: { contains: 'follow', mode: 'insensitive' } },
              { name: { contains: 'won', mode: 'insensitive' } },
              { name: { contains: 'converted', mode: 'insensitive' } },
            ],
            deletedAt: null,
          },
          select: { id: true, key: true, name: true },
        });
        if (upcomingStages.length > 0) {
          finalCallStageIds = new Set(
            upcomingStages
              .filter((s: any) => s.key === 'FINAL_CALL' || s.name?.toLowerCase().includes('final'))
              .map((s: any) => s.id),
          );
          followUpStageIds = new Set(
            upcomingStages
              .filter((s: any) => ['FOLLOW_UP', 'FOLLOWUP'].includes(s.key) || s.name?.toLowerCase().includes('follow'))
              .map((s: any) => s.id),
          );
          wonStageIds = new Set(
            upcomingStages
              .filter((s: any) => ['WON', 'CONVERTED'].includes(s.key) || s.name?.toLowerCase().includes('won') || s.name?.toLowerCase().includes('converted'))
              .map((s: any) => s.id),
          );
        }
      }
    } catch (err) {
      this.logger.debug(`Could not query leadStage for upcoming stageIds: ${err}`);
    }

    const countsWhere: any = {
      deletedAt: null,
      ...(shouldExcludeAdmins ? { NOT: SYSTEM_CUSTOMER_EXCLUSIONS } : {}),
      ...(andConditions.length > 0 ? { AND: andConditions } : {}),
      ...(where.createdAt ? { createdAt: where.createdAt } : {}),
      ...(where.source ? { source: where.source } : {}),
      ...(where.assignedTeamId ? { assignedTeamId: where.assignedTeamId } : {}),
    };

    // Calculate dynamic counts and matching ID sets across customers for [ All ] [ Active ] [ Upcoming ] [ Inactive ] tabs
    const allCustomersForCounts = await this.prisma.customer.findMany({
      where: countsWhere,
      select: {
        id: true,
        isActive: true,
        subscriptions: {
          where: { deletedAt: null },
          select: {
            status: true,
            startDate: true,
            endDate: true,
            billingCycle: true,
            customPrice: true,
            paidAmount: true,
            planId: true,
            plan: { select: { id: true, name: true, code: true, monthlyPrice: true, yearlyPrice: true } },
            payments: { where: { deletedAt: null }, select: { id: true, status: true, amount: true, totalAmount: true } },
            installments: { where: { deletedAt: null }, select: { id: true, status: true, amount: true, totalAmount: true } },
          },
          orderBy: { createdAt: 'desc' },
        },
        works: {
          select: { status: true, scheduledDate: true },
        },
        leads: {
          where: { deletedAt: null },
          select: {
            id: true,
            status: true,
            nextFollowUpDate: true,
            nextFollowUpTime: true,
            stage: { select: { id: true, name: true, key: true, color: true } },
            reminders: {
              where: { isCompleted: false },
              select: { id: true, remindAt: true, isCompleted: true, title: true },
            },
          },
        },
        originLead: {
          select: {
            id: true,
            status: true,
            nextFollowUpDate: true,
            nextFollowUpTime: true,
            stage: { select: { id: true, name: true, key: true, color: true } },
            reminders: {
              where: { isCompleted: false },
              select: { id: true, remindAt: true, isCompleted: true, title: true },
            },
          },
        },
        tasks: {
          where: { deletedAt: null, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
          select: { dueAt: true, dueDate: true },
        },
      },
    });

    let activeCount = 0;
    let upcomingCount = 0;
    let inactiveCount = 0;
    let completedCount = 0;
    const upcomingCustomerIds: number[] = [];
    const activeCustomerIds: number[] = [];
    const inactiveCustomerIds: number[] = [];
    const completedCustomerIds: number[] = [];
    const countableCustomers = allCustomersForCounts.filter((customer) => customerListed(customer, wonCustomersOnly));

    for (const c of countableCustomers) {
      const bucket = this.computeCustomerStatus(c, finalCallStageIds, followUpStageIds);
      if (bucket === 'ACTIVE') {
        activeCount++;
        activeCustomerIds.push(c.id);
      } else if (bucket === 'UPCOMING') {
        upcomingCount++;
        upcomingCustomerIds.push(c.id);
      } else {
        inactiveCount++;
        inactiveCustomerIds.push(c.id);
      }

      const st = bucket;
      if (st === 'INACTIVE' || st === 'ACTIVE') {
        completedCount++;
        completedCustomerIds.push(c.id);
      }
    }

    // Query unconverted Leads accessible to the employee/tenant
    const unconvertedUpcomingLeads: any[] = [];
    const unconvertedInactiveLeads: any[] = [];
    const unconvertedActiveLeads: any[] = [];
    const unconvertedAllLeads: any[] = [];

    if (this.prisma.lead) {
      try {
        const leadWhere: any = {
          deletedAt: null,
        };

        if (companyId) {
          leadWhere.customerId = companyId;
        }

        const leadAndConditions: any[] = [];
        const currentUserId = user?.id || user?.employee?.userId || user?.sub;

        if (effectiveEmployeeId && !isPrivilegedAdmin) {
          const empOrClauses: any[] = [{ employeeId: effectiveEmployeeId }];
          if (currentUserId) {
            empOrClauses.push({ assignedToId: currentUserId });
          }
          // Strict: DO NOT include createdById as replacement for assignedToId!
          leadAndConditions.push({ OR: empOrClauses });
        }

        if (query.search && query.search.trim()) {
          const s = query.search.trim();
          leadAndConditions.push({
            OR: [
              { firstName: { contains: s, mode: 'insensitive' } },
              { lastName: { contains: s, mode: 'insensitive' } },
              { companyName: { contains: s, mode: 'insensitive' } },
              { phone: { contains: s, mode: 'insensitive' } },
              { email: { contains: s, mode: 'insensitive' } },
              { city: { contains: s, mode: 'insensitive' } },
            ],
          });
        }

        if (query.stage && query.stage.trim() && query.stage.trim().toUpperCase() !== 'ALL') {
          const targetStage = query.stage.trim().toUpperCase();
          const isTargetFollowUp = targetStage === 'FOLLOW_UP' || targetStage === 'FOLLOWUP';
          const isTargetFinalCall = targetStage === 'FINAL_CALL';
          const matchingStageIds = isTargetFollowUp
            ? Array.from(followUpStageIds || [])
            : isTargetFinalCall
            ? Array.from(finalCallStageIds || [])
            : [];

          const stageConditions: any[] = [];
          if (matchingStageIds.length > 0) {
            stageConditions.push({ stageId: { in: matchingStageIds } });
          }
          if (['FOLLOW_UP', 'FINAL_CALL', 'NEW', 'WON', 'LOST'].includes(targetStage)) {
            stageConditions.push({ status: targetStage });
          }
          stageConditions.push({
            stage: {
              OR: [
                { key: { equals: targetStage, mode: 'insensitive' } },
                { name: { contains: query.stage.trim(), mode: 'insensitive' } },
              ],
            },
          });
          leadAndConditions.push({ OR: stageConditions });
        }

        const pipelineLeadOr: any[] = [
          { stage: { key: 'FINAL_CALL', deletedAt: null } },
          { status: 'FINAL_CALL' },
          { stage: { key: 'WON', deletedAt: null } },
          { stage: { name: { equals: 'Won', mode: 'insensitive' }, deletedAt: null } },
          { status: { in: ['WON', 'CONVERTED'] } },
        ];
        if (finalCallStageIds?.size) {
          pipelineLeadOr.push({ stageId: { in: Array.from(finalCallStageIds) } });
        }
        if (wonStageIds?.size) {
          pipelineLeadOr.push({ stageId: { in: Array.from(wonStageIds) } });
        }
        leadAndConditions.push({ OR: pipelineLeadOr });
        leadWhere.AND = leadAndConditions;

        const leads = await this.prisma.lead.findMany({
          where: leadWhere,
          include: {
            stage: true,
            employee: true,
            convertedCustomer: { select: { id: true, deletedAt: true } },
            reminders: {
              where: { isCompleted: false },
              orderBy: { remindAt: 'asc' },
            },
          },
        });

        // Set of lead IDs already converted to a Customer
        const convertedLeadIds = new Set<number>();
        for (const c of allCustomersForCounts) {
          if ((c as any).leadId) convertedLeadIds.add(Number((c as any).leadId));
          if ((c as any).originLead?.id) convertedLeadIds.add(Number((c as any).originLead.id));
        }

        for (const l of leads) {
          if (l.convertedCustomer?.deletedAt != null) {
            continue;
          }
          if ((l.convertedCustomer && l.convertedCustomer.deletedAt == null) || convertedLeadIds.has(l.id)) {
            this.logger.log(
              `[UPCOMING_FILTERED]\nleadId=${l.id}\nstage=${l.stage?.key || l.stage?.name || l.stageId}\nreason=already_converted_to_customer`,
            );
            continue;
          }

          if (leadStageIsFinalCall(l, finalCallStageIds)) {
            const call = extractUpcomingCall({ leads: [l] }, now, finalCallStageIds, followUpStageIds);
            const leadItem = this.mapLeadToCustomerItem(l, call);
            leadItem.customerStatus = 'UPCOMING';
            leadItem.status = 'UPCOMING';
            leadItem.hasUpcomingCall = true;
            if (!leadItem.upcomingCallType) leadItem.upcomingCallType = 'Final Call';
            unconvertedUpcomingLeads.push(leadItem);
            unconvertedAllLeads.push(leadItem);
            continue;
          }

          if (leadStageIsWon(l)) {
            const leadItem = this.mapLeadToCustomerItem(l, null);
            leadItem.customerStatus = 'INACTIVE';
            leadItem.status = 'INACTIVE';
            leadItem.hasUpcomingCall = false;
            unconvertedInactiveLeads.push(leadItem);
            unconvertedAllLeads.push(leadItem);
          }
        }
      } catch (err) {
        this.logger.warn(`Failed to fetch leads for upcoming customer list: ${err}`);
      }
    }

    const items = await this.prisma.customer.findMany({
      where,
      orderBy,
      include: {
        mobileRole: { select: { id: true, name: true, audience: true } },
        assignedTeam: {
          select: {
            id: true,
            name: true,
            description: true,
            leader: {
              select: { id: true, firstName: true, lastName: true },
            },
            members: {
              include: {
                employee: {
                  select: { id: true, firstName: true, lastName: true },
                },
              },
            },
            _count: {
              select: { members: true },
            },
          },
        },
        assignedEmployeeRel: {
          include: { department: true, designation: true },
        },
        users: {
          where: { deletedAt: null },
          select: {
            id: true,
            email: true,
            phone: true,
            firstName: true,
            lastName: true,
            isActive: true,
            mustChangePassword: true,
            employee: { select: { id: true } },
          },
          take: 5,
        },
        subscriptions: {
          where: { deletedAt: null },
          include: {
            plan: true,
            payments: { where: { deletedAt: null }, orderBy: { createdAt: 'desc' } },
            installments: { where: { deletedAt: null }, orderBy: { installmentNumber: 'asc' } },
          },
          orderBy: { createdAt: 'desc' },
        },
        leads: {
          where: { deletedAt: null },
          orderBy: { updatedAt: 'desc' },
          include: {
            stage: true,
            images: {
              orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }],
              take: 3,
            },
            reminders: {
              where: { isCompleted: false },
              orderBy: { remindAt: 'asc' },
            },
          },
        },
        createdByEmployeeRel: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
        originLead: {
          include: {
            stage: true,
            images: {
              orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }],
              take: 3,
            },
            convertedByEmployee: {
              select: { id: true, firstName: true, lastName: true, email: true },
            },
            reminders: {
              where: { isCompleted: false },
              orderBy: { remindAt: 'asc' },
            },
          },
        },
        tasks: {
          where: { deletedAt: null, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
          select: { id: true, title: true, status: true, dueDate: true, dueAt: true },
        },
        works: {
          select: { id: true, status: true, title: true, scheduledDate: true },
          orderBy: { updatedAt: 'desc' },
          take: 5,
        },
        _count: {
          select: {
            users: true,
            leads: true,
            deals: true,
            contacts: true,
            tasks: true,
            tickets: true,
          },
        },
        aiWallet: {
          select: {
            id: true,
            balance: true,
            totalEarned: true,
            totalSpent: true,
          },
        },
        commissions: {
          where: {
            status: { in: [CommissionStatus.PENDING, CommissionStatus.APPROVED, CommissionStatus.PAID] },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    const visibleItems = items.filter((customer) =>
      query.wonOnly
        ? customerOriginIsWon(customer) ||
          (!(customer as any)?.originLead &&
            !((customer as any)?.leads?.length) &&
            (customer as any)?.leadId == null &&
            String(customer?.source || '').toUpperCase() !== 'SYSTEM')
        : customerListed(customer, wonCustomersOnly),
    );
    let formatted = visibleItems.map((c) => {
      const primaryUser = (c as any).users?.[0];
      const resolvedSub = this.resolveCustomerSubscription(c, now);
      const activeSub = resolvedSub.subscription;
      const planName = resolvedSub.planName;
      const planCode = resolvedSub.planCode;
      const billingCycle = resolvedSub.billingCycle;
      const subStatus = resolvedSub.subscriptionStatus;
      const basePrice = resolvedSub.basePrice;
      const gst = resolvedSub.gst;
      const totalAmount = resolvedSub.totalAmount;
      const mrr = resolvedSub.mrr;

      const resolvedAssignedName = c.assignedEmployeeRel
        ? `${c.assignedEmployeeRel.firstName} ${c.assignedEmployeeRel.lastName}`.trim()
        : (c.assignedEmployee || 'Unassigned');

      const resolvedDepartment =
        c.assignedEmployeeRel?.department?.name || c.department || 'General';

      const customerStatus = this.computeCustomerStatus(c, finalCallStageIds, followUpStageIds);
      const upcomingCall =
        customerStatus === 'UPCOMING'
          ? extractUpcomingCall(c, now, finalCallStageIds, followUpStageIds)
          : null;
      const hasUpcomingCall = customerStatus === 'UPCOMING';
      const linkedLead = (c as any).originLead || (c as any).leads?.[0];
      const rawLeadId = linkedLead?.id ? String(linkedLead.id) : (c.leadId ? String(c.leadId) : null);
      const leadStatus = linkedLead?.status || (c.leads?.length > 0 || c.leadId ? 'WON' : null);
      const leadStageName = linkedLead?.stage?.name || (leadStatus ? 'Won' : null);
      const leadStageColor = linkedLead?.stage?.color || (leadStatus === 'WON' ? '#10B981' : '#6366F1');
      const leadStageId = linkedLead?.stage?.id || linkedLead?.stageId || null;
      const contactPerson = primaryUser
        ? `${primaryUser.firstName || ''} ${primaryUser.lastName || ''}`.trim()
        : (linkedLead ? `${linkedLead.firstName || ''} ${linkedLead.lastName || ''}`.trim() : '');

      const display = resolveCustomerDisplayFields(c, linkedLead);
      const resolvedCompanyName = display.companyName;
      const resolvedCustomerName = (contactPerson && contactPerson !== 'Primary Contact' && contactPerson.toLowerCase() !== resolvedCompanyName.toLowerCase())
        ? contactPerson
        : display.name;

      const primaryDisplayName = display.companyName;
      const rawCustomerImage =
        [
          c.logo,
          linkedLead?.imageUrl,
          Array.isArray(linkedLead?.images) ? linkedLead.images[0]?.url : null,
          primaryUser?.avatar,
        ].find((v) => typeof v === 'string' && v.trim().length > 0 && !/unsplash|pexels|placeholder|dummy/i.test(v)) || null;

      // Commission Resolution (Strict Employee Scoping & Single Source of Truth)
      const empCommissions = (c.commissions || []).filter((comm: any) => {
        if (effectiveEmployeeId) {
          return comm.employeeId === effectiveEmployeeId;
        }
        return true;
      });

      const upcomingList = empCommissions.filter(
        (comm: any) =>
          (comm.status === CommissionStatus.PENDING || comm.status === CommissionStatus.APPROVED) &&
          Number(comm.commissionAmount) > 0,
      );

      const upcomingAmount = upcomingList.reduce(
        (acc: number, curr: any) => acc + Number(curr.commissionAmount || 0),
        0,
      );

      const latestUpcoming = upcomingList[0];

      let commissionData: any = null;
      let upcomingCommissionVal: number | null = null;

      if (upcomingAmount > 0) {
        commissionData = {
          amount: upcomingAmount,
          status: 'UPCOMING',
          rate: latestUpcoming?.commissionRate,
          type: latestUpcoming?.commissionType,
        };
        upcomingCommissionVal = upcomingAmount;
      } else {
        const paidList = empCommissions.filter(
          (comm: any) => comm.status === CommissionStatus.PAID && Number(comm.commissionAmount) > 0,
        );
        if (paidList.length > 0) {
          const paidAmount = paidList.reduce(
            (acc: number, curr: any) => acc + Number(curr.commissionAmount || 0),
            0,
          );
          commissionData = {
            amount: paidAmount,
            status: 'PAID',
            paidAt: paidList[0]?.paidAt,
          };
          upcomingCommissionVal = null;
        }
      }

      return {
        id: c.id,
        customerId: `CUST-${String(c.id).padStart(4, '0')}`,
        name: display.name,
        customerName: resolvedCustomerName,
        companyName: display.companyName,
        company: display.companyName,
        workspaceName: display.companyName,
        contactFirstName: primaryUser?.firstName || linkedLead?.firstName || '',
        contactLastName: primaryUser?.lastName || linkedLead?.lastName || '',
        contactFullName: contactPerson || resolvedCustomerName,
        contactPerson: contactPerson || resolvedCustomerName,
        domain: c.domain,
        logo: rawCustomerImage,
        imageUrl: rawCustomerImage,
        profileImage: rawCustomerImage,
        avatar: primaryUser?.avatar || rawCustomerImage,
        email: c.email || primaryUser?.email || linkedLead?.email || 'N/A',
        phone: c.phone || primaryUser?.phone || linkedLead?.phone || 'N/A',
        alternatePhone: c.alternatePhone,
        address: display.address,
        city: display.city,
        state: display.state,
        country: c.country || 'India',
        pincode: c.pincode,
        customerType: c.customerType || 'ENTERPRISE',
        industry: c.industry || 'General',
        source: c.source || linkedLead?.source || 'DIRECT',
        teamId: c.assignedTeamId,
        assignedTeamId: c.assignedTeamId,
        assignedTeamName: (c as any).assignedTeam?.name || null,
        assignedTeamCode: (c as any).assignedTeam ? this.extractTeamMeta((c as any).assignedTeam).code : null,
        assignedTeam: (c as any).assignedTeam
          ? {
              id: (c as any).assignedTeam.id,
              name: (c as any).assignedTeam.name,
              code: this.extractTeamMeta((c as any).assignedTeam).code,
              description: this.extractTeamMeta((c as any).assignedTeam).cleanDescription || (c as any).assignedTeam.description,
              leader: (c as any).assignedTeam.leader
                ? `${(c as any).assignedTeam.leader.firstName || ''} ${(c as any).assignedTeam.leader.lastName || ''}`.trim()
                : null,
              leaderId: (c as any).assignedTeam.leader?.id || null,
              memberCount:
                (c as any).assignedTeam._count?.members ||
                ((c as any).assignedTeam.members || []).length,
              members: ((c as any).assignedTeam.members || []).map((m: any) => ({
                id: m.employee?.id || m.employeeId,
                name: `${m.employee?.firstName || ''} ${m.employee?.lastName || ''}`.trim() || 'Team Member',
                firstName: m.employee?.firstName,
                lastName: m.employee?.lastName,
                email: m.employee?.email,
                phone: m.employee?.phone,
                role: m.role || 'MEMBER',
              })),
            }
          : null,
        team: (c as any).assignedTeam
          ? {
              id: (c as any).assignedTeam.id,
              name: (c as any).assignedTeam.name,
              code: this.extractTeamMeta((c as any).assignedTeam).code,
              description: this.extractTeamMeta((c as any).assignedTeam).cleanDescription || (c as any).assignedTeam.description,
              leader: (c as any).assignedTeam.leader
                ? `${(c as any).assignedTeam.leader.firstName || ''} ${(c as any).assignedTeam.leader.lastName || ''}`.trim()
                : null,
              leaderId: (c as any).assignedTeam.leader?.id || null,
              memberCount:
                (c as any).assignedTeam._count?.members ||
                ((c as any).assignedTeam.members || []).length,
              members: ((c as any).assignedTeam.members || []).map((m: any) => ({
                id: m.employee?.id || m.employeeId,
                name: `${m.employee?.firstName || ''} ${m.employee?.lastName || ''}`.trim() || 'Team Member',
                firstName: m.employee?.firstName,
                lastName: m.employee?.lastName,
                email: m.employee?.email,
                phone: m.employee?.phone,
                role: m.role || 'MEMBER',
              })),
            }
          : null,
        assignedEmployeeId: c.assignedEmployeeId,
        assignedEmployee: resolvedAssignedName,
        department: resolvedDepartment,
        wonByEmployeeId: (c as any).originLead?.convertedByEmployeeId || (c as any).originLead?.employeeId || c.createdByEmployeeId || null,
        wonBy: (c as any).originLead?.convertedByEmployee
          ? {
              id: (c as any).originLead.convertedByEmployee.id,
              name: `${(c as any).originLead.convertedByEmployee.firstName || ''} ${(c as any).originLead.convertedByEmployee.lastName || ''}`.trim() || null,
            }
          : (c as any).createdByEmployeeRel
          ? {
              id: (c as any).createdByEmployeeRel.id,
              name: `${(c as any).createdByEmployeeRel.firstName || ''} ${(c as any).createdByEmployeeRel.lastName || ''}`.trim() || null,
            }
          : null,
        wonByName: (c as any).originLead?.convertedByEmployee
          ? `${(c as any).originLead.convertedByEmployee.firstName || ''} ${(c as any).originLead.convertedByEmployee.lastName || ''}`.trim() || null
          : (c as any).createdByEmployeeRel
          ? `${(c as any).createdByEmployeeRel.firstName || ''} ${(c as any).createdByEmployeeRel.lastName || ''}`.trim() || null
          : null,
        wonAt: (c as any).originLead?.convertedAt || c.createdAt || null,
        notes: c.notes || linkedLead?.workNotes,
        isActive: c.isActive,
        status: customerStatus,
        customerStatus,
        upcomingCall: upcomingCall || null,
        hasUpcomingCall,
        upcomingCallType: upcomingCall?.type || null,
        upcomingCallDate: upcomingCall?.formattedDate || null,
        upcomingCallTime: upcomingCall?.formattedTime || null,
        leadId: rawLeadId,
        leadStatus,
        leadStageId,
        leadStageName,
        leadStageColor,
        lead: linkedLead
          ? {
              id: linkedLead.id,
              status: linkedLead.status,
              stageId: leadStageId,
              stage: linkedLead.stage
                ? {
                    id: linkedLead.stage.id,
                    name: linkedLead.stage.name,
                    color: linkedLead.stage.color,
                    key: linkedLead.stage.key,
                  }
                : (leadStageName
                    ? {
                        id: leadStageId,
                        name: leadStageName,
                        color: leadStageColor,
                      }
                    : null),
            }
          : null,
        subscriptionId: resolvedSub.subscriptionId,
        planId: resolvedSub.planId,
        plan: planName,
        planName,
        planCode,
        billingCycle,
        subscriptionStatus: subStatus,
        paymentStatus: resolvedSub.paymentStatus,
        paidAmount: resolvedSub.paidAmount,
        totalPaid: resolvedSub.paidAmount,
        remainingBalance: resolvedSub.remainingBalance,
        balanceAmount: resolvedSub.remainingBalance,
        subscriptionStartDate: resolvedSub.subscriptionStartDate,
        subscriptionEndDate: resolvedSub.subscriptionEndDate,
        startDate: resolvedSub.startDate,
        endDate: resolvedSub.endDate,
        currentSubscription: resolvedSub.subscription,
        isMultipleActiveDetected: resolvedSub.isMultipleActiveDetected,
        subscriptionAmount: totalAmount,
        baseAmount: basePrice,
        gstAmount: gst,
        commission: commissionData,
        upcomingCommission: upcomingCommissionVal,
        users: c._count?.users || 1,
        leads: c._count?.leads || 0,
        deals: c._count?.deals || 0,
        contacts: c._count?.contacts || 0,
        tasks: c._count?.tasks || 0,
        storageUsed: Number(c.storageUsed || 0),
        storage: `${(Number(c.storageUsed || 0) / (1024 * 1024)).toFixed(1)} MB`,
        mrr,
        aiCredits: (c as any).aiWallet?.balance ?? 20,
        aiWallet: (c as any).aiWallet || { balance: 20, totalEarned: 20, totalSpent: 0 },
        lastActivity: c.updatedAt,
        createdAt: c.createdAt,
        mobileRoleId: (c as any).mobileRoleId || (c as any).mobileRole?.id || null,
        mobileRole: (c as any).mobileRole
          ? { id: (c as any).mobileRole.id, name: (c as any).mobileRole.name, audience: (c as any).mobileRole.audience }
          : null,
        hasAuthAccount: Boolean(
          Array.isArray((c as any).users) && (c as any).users.some((u: any) => !u.employee),
        ),
        authUserId:
          (Array.isArray((c as any).users)
            ? ((c as any).users.find((u: any) => !u.employee) || (c as any).users[0])?.id
            : null) ?? null,
      };
    });

    const targetStatus = query.status ? query.status.trim().toUpperCase() : 'ALL';
    let finalItems: any[] = [];
    let effectiveTotal = 0;

    const unifiedDirectory = this.deduplicateCustomerDirectory([
      ...formatted,
      ...(query.wonOnly ? [] : unconvertedUpcomingLeads),
      ...unconvertedInactiveLeads,
      ...(query.wonOnly ? [] : unconvertedActiveLeads),
    ]);

    // Newest-first ordering for every tab: creation timestamp desc, id desc as stable tiebreak.
    unifiedDirectory.sort((a, b) => {
      const timeA = new Date(a.createdAt || a.created_at || 0).getTime() || 0;
      const timeB = new Date(b.createdAt || b.created_at || 0).getTime() || 0;
      if (timeB !== timeA) return timeB - timeA;
      return (Number(b.id) || 0) - (Number(a.id) || 0);
    });

    const totalActive = unifiedDirectory.filter((item) => this.directoryBucket(item) === 'ACTIVE').length;
    const totalUpcoming = unifiedDirectory.filter((item) => this.directoryBucket(item) === 'UPCOMING').length;
    const totalInactive = unifiedDirectory.filter((item) => this.directoryBucket(item) === 'INACTIVE').length;
    const totalAll = unifiedDirectory.length;

    let filteredDirectory = unifiedDirectory;
    if (targetStatus === 'UPCOMING') {
      // Keep newest-first; only break ties by soonest scheduled call.
      filteredDirectory = unifiedDirectory
        .filter((item) => this.directoryBucket(item) === 'UPCOMING')
        .sort((a, b) => {
          const timeA = new Date(a.createdAt || a.created_at || 0).getTime() || 0;
          const timeB = new Date(b.createdAt || b.created_at || 0).getTime() || 0;
          if (timeB !== timeA) return timeB - timeA;
          const callA = a.upcomingCall?.scheduledAt ? new Date(a.upcomingCall.scheduledAt).getTime() : 0;
          const callB = b.upcomingCall?.scheduledAt ? new Date(b.upcomingCall.scheduledAt).getTime() : 0;
          return callA - callB || (Number(b.id) || 0) - (Number(a.id) || 0);
        });
    } else if (targetStatus === 'ACTIVE') {
      filteredDirectory = unifiedDirectory.filter((item) => this.directoryBucket(item) === 'ACTIVE');
    } else if (targetStatus === 'INACTIVE') {
      filteredDirectory = unifiedDirectory.filter((item) => this.directoryBucket(item) === 'INACTIVE');
    } else if (targetStatus === 'COMPLETED') {
      filteredDirectory = unifiedDirectory.filter(
        (item) =>
          this.directoryBucket(item) === 'COMPLETED' ||
          String(item.leadStatus || '').toUpperCase() === 'WON',
      );
    }

    effectiveTotal = filteredDirectory.length;
    finalItems = filteredDirectory.slice(skip, skip + limit);

    const totalPages = Math.ceil(effectiveTotal / limit) || 1;

    // Safe Diagnostic Logs (Requirements 20 & 26)
    const employeeIdentifier =
      user?.employee?.employeeCode ||
      (effectiveEmployeeId ? `EMP-${effectiveEmployeeId}` : null) ||
      (user?.id ? `USER-${user.id}` : 'none');

    const followUpStageIdStr = Array.from(followUpStageIds || []).join(',') || 'none';
    const finalCallStageIdStr = Array.from(finalCallStageIds || []).join(',') || 'none';
    this.logger.log(
      `[CUSTOMER_UPCOMING]\nemployeeId=${employeeIdentifier}\ncompanyId=${companyId || 'none'}\nfollowUpStageId=${followUpStageIdStr}\nfinalCallStageId=${finalCallStageIdStr}\nresultCount=${totalUpcoming}`,
    );

    for (const item of finalItems) {
      const leadId = item.leadId || (item as any).lead?.id || 'none';
      const custId = item.id && item.id > 0 ? item.id : (item.customerId || 'none');
      const stageId = (item as any).lead?.stage?.id || (item as any).leadStageId || 'none';
      const stageKey = (item as any).lead?.stage?.key || (item as any).leadStatus || 'none';
      const planId = (item as any).activeSub?.planId || (item as any).planId || (item.subscriptionStatus === 'ACTIVE' ? 'ACTIVE_PLAN' : 'none');
      const planStatus = item.subscriptionStatus || 'none';
      const purchaseStatus = item.subscriptionStatus === 'ACTIVE' ? 'SUCCESS' : 'NONE';
      const classification = item.customerStatus;

      this.logger.log(
        `[CUSTOMER_CLASSIFICATION]\nleadId=${leadId}\ncustomerId=${custId}\nemployeeId=${item.assignedEmployeeId || employeeIdentifier}\nstageId=${stageId}\nstageKey=${stageKey}\nplanId=${planId}\nplanStatus=${planStatus}\npurchaseStatus=${purchaseStatus}\nclassification=${classification}`,
      );
    }

    this.logger.log(
      `[UPCOMING_QUERY]\nemployeeId=${employeeIdentifier}\nstage=FINAL_CALL\ncount=${totalUpcoming}`,
    );
    this.logger.log(
      `[CUSTOMER_QUERY]\nemployeeId=${employeeIdentifier}\ncount=${finalItems.length}`,
    );

    const safeFilter = query.status || 'ALL';
    const safeSearch = query.search ? query.search.trim().slice(0, 50) : '';
    this.logger.log(
      `[CUSTOMERS] employeeId=${employeeId || 'none'} companyId=${companyId || 'none'} filter=${safeFilter} search=${safeSearch} page=${page} limit=${limit} counts={all:${totalAll},active:${totalActive},inactive:${totalInactive},upcoming:${totalUpcoming}} returned=${finalItems.length} totalForFilter=${effectiveTotal} directorySize=${unifiedDirectory.length}`,
    );

    for (const c of finalItems) {
      this.logger.log(
        `[CUSTOMER_LEAD] customerId=${c.id} leadId=${c.leadId || 'none'} leadStageId=${(c as any).lead?.stage?.id || (c as any).leadStageId || 'none'} leadStageName=${c.leadStageName || 'none'} upcomingCall=${c.hasUpcomingCall ? `${c.upcomingCallType} @ ${c.upcomingCallDate} ${c.upcomingCallTime}` : 'none'}`,
      );
    }

    if (this.s3Service) {
      await Promise.all(
        finalItems.map(async (item) => {
          const candidate = item?.logo || item?.imageUrl;
          if (!candidate || typeof candidate !== 'string') return;
          try {
            const signed = await this.s3Service!.getPresignedUrl(candidate);
            if (signed) {
              item.logo = signed;
              item.imageUrl = signed;
              item.profileImage = signed;
            }
          } catch {
            // Keep original URL on presign failure
          }
        }),
      );
    }

    return {
      data: finalItems,
      items: finalItems,
      pagination: {
        page,
        pageSize: limit,
        total: effectiveTotal,
        totalPages,
      },
      meta: {
        total: effectiveTotal,
        page,
        limit,
        totalPages,
        counts: {
          all: totalAll,
          active: totalActive,
          upcoming: totalUpcoming,
          inactive: totalInactive,
          completed: completedCount,
        },
      },
    };
  }

  /**
   * Converted customers vs. their CRM lead's Admin POS proposals. Matches only by
   * Customer.leadId === PosProposal.leadId (never by name). Dry run by default;
   * applying links unlinked proposals and accepts the current sent proposal for
   * customers without an active subscription. Never creates proposals, customers,
   * subscriptions or payments, and never relinks a proposal owned by another customer.
   */
  async reconcilePosProposalLinks(user: any, dryRun = true) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException('Only admins can reconcile POS proposals.');
    }
    const tenantId = isUserSuperAdmin(user) ? null : Number(user?.customerId) || null;
    const proposals = await this.prisma.posProposal.findMany({
      where: { deletedAt: null, status: { not: 'DRAFT' }, ...(tenantId ? { tenantId } : {}) },
      select: { id: true, proposalNumber: true, leadId: true, linkedCustomerId: true, status: true, netTotal: true, createdAt: true, updatedAt: true },
    });
    const byLead = new Map<number, any[]>();
    for (const p of proposals) byLead.set(p.leadId, [...(byLead.get(p.leadId) || []), p]);
    const customers = byLead.size
      ? await this.prisma.customer.findMany({
          where: { leadId: { in: [...byLead.keys()] }, deletedAt: null },
          select: { id: true, name: true, leadId: true },
        })
      : [];

    const results: any[] = [];
    for (const customer of customers) {
      const rows = byLead.get(Number(customer.leadId)) || [];
      const issues: string[] = [];
      const foreign = rows.filter((r) => r.linkedCustomerId != null && r.linkedCustomerId !== customer.id);
      if (foreign.length) issues.push('LINKED_TO_OTHER_CUSTOMER');
      const own = rows.filter((r) => r.linkedCustomerId == null || r.linkedCustomerId === customer.id);
      const toLink = own.filter((r) => r.linkedCustomerId == null).map((r) => r.id);
      if (toLink.length) issues.push('PROPOSAL_NOT_LINKED');
      const current = pickPosProposal(own);
      const currentStatus = String(current?.status || '').toUpperCase();
      const [activeSub, loginUsers] = await Promise.all([
        this.prisma.customerSubscription.findFirst({
          where: { customerId: customer.id, deletedAt: null, status: SubscriptionStatus.ACTIVE },
          select: { id: true },
        }),
        this.prisma.user.count({ where: { customerId: customer.id, deletedAt: null } }),
      ]);
      const accept = Boolean(current && ['SENT', 'PENDING'].includes(currentStatus) && !activeSub);
      if (accept) issues.push('ACCEPTED_PROPOSAL_MISSING');
      if (current && !(Number(current.netTotal) > 0)) issues.push('ZERO_AMOUNT_PROPOSAL');
      if (!loginUsers) issues.push('NO_LOGIN_USER');
      if (!issues.length) continue;

      if (!dryRun) {
        await this.prisma.$transaction(async (tx) => {
          if (toLink.length) {
            await tx.posProposal.updateMany({ where: { id: { in: toLink }, linkedCustomerId: null }, data: { linkedCustomerId: customer.id } });
          }
          if (accept) {
            const updated = await tx.posProposal.updateMany({
              where: { id: current.id, status: { in: ['SENT', 'PENDING'] } },
              data: { status: 'ACCEPTED' },
            });
            if (updated.count) {
              await tx.leadActivityTimeline.create({
                data: {
                  leadId: Number(customer.leadId),
                  action: 'POS_PROPOSAL_ACCEPTED',
                  description: `POS Proposal ${current.proposalNumber} accepted by reconciliation and linked to customer #${customer.id}`,
                  metadata: { posProposalId: current.id, proposalNumber: current.proposalNumber, customerId: customer.id, source: 'RECONCILIATION' },
                },
              });
            }
          }
        });
      }
      results.push({
        customerId: customer.id,
        customerName: customer.name,
        leadId: customer.leadId,
        issues,
        currentProposal: current ? { id: current.id, proposalNumber: current.proposalNumber, status: currentStatus, netTotal: current.netTotal } : null,
        actions: dryRun
          ? [...(toLink.length ? [`WOULD_LINK ${toLink.join(',')}`] : []), ...(accept ? [`WOULD_ACCEPT ${current.id}`] : [])]
          : [...(toLink.length ? [`LINKED ${toLink.join(',')}`] : []), ...(accept ? [`ACCEPTED ${current.id}`] : [])],
        otherCustomerProposalIds: foreign.map((r) => r.id),
      });
    }
    const convertedLeadIds = new Set(customers.map((c) => Number(c.leadId)));
    return {
      dryRun,
      scannedProposals: proposals.length,
      convertedCustomers: customers.length,
      leadsNotConverted: [...byLead.keys()].filter((id) => !convertedLeadIds.has(id)).length,
      results,
    };
  }

  async backfillWonLeads(
    user?: any,
    options?: { dryRun?: boolean; tenantId?: number },
  ) {
    const isSuperAdmin = !user || isUserSuperAdmin(user);
    const callerTenantId = user?.customerId || user?.employee?.customerId || null;
    const targetTenantId = isSuperAdmin
      ? options?.tenantId
        ? Number(options.tenantId)
        : null
      : callerTenantId
      ? Number(callerTenantId)
      : null;

    const leadWhere: any = {
      deletedAt: null,
      OR: [
        { stage: { key: { in: ['WON', 'CLOSED_WON'] }, deletedAt: null } },
        { stage: { name: { in: ['Won', 'Closed Won', 'CLOSED_WON'], mode: 'insensitive' }, deletedAt: null } },
        { status: { in: ['WON', 'CONVERTED'] } },
      ],
    };
    if (targetTenantId) {
      leadWhere.customerId = targetTenantId;
    }

    const wonLeads = await this.prisma.lead.findMany({
      where: leadWhere,
      include: {
        stage: true,
        employee: { include: { department: true } },
        assignedTo: true,
        convertedByEmployee: { include: { department: true } },
        convertedCustomer: true,
      },
      orderBy: { id: 'asc' },
    });

    const eligibleWonLeads = wonLeads.filter((l: any) => leadStageIsWon(l));
    let existingCustomers = 0;
    let missingCustomerRecords = 0;
    let createdCount = 0;
    let linkedCount = 0;
    let skippedDeletedCount = 0;
    const reconciled: Array<{ leadId: number; customerId: number | null; action: 'CREATED' | 'LINKED' | 'WOULD_CREATE' | 'WOULD_LINK' }> = [];
    const failed: Array<{ leadId: number; reason: string }> = [];
    const duplicatesForReview: Array<{
      leadId: number;
      leadName: string;
      matchingCustomerIds: number[];
      reason: string;
    }> = [];

    for (const lead of eligibleWonLeads) {
      const existingByLeadId =
        lead.convertedCustomer ||
        (await this.prisma.customer.findFirst({
          where: { leadId: lead.id },
        }));

      if (existingByLeadId) {
        if (existingByLeadId.deletedAt != null) {
          skippedDeletedCount++;
          continue;
        }
        existingCustomers++;
        if (!options?.dryRun) {
          const patch: any = {};
          if (!existingByLeadId.email && lead.email) patch.email = lead.email.trim();
          if (!existingByLeadId.phone && lead.phone) patch.phone = lead.phone.trim();
          if (!existingByLeadId.industry && lead.category) patch.industry = lead.category;
          if (!existingByLeadId.domain && lead.website) {
            patch.domain = lead.website.replace(/^https?:\/\//, '');
          }
          if (!existingByLeadId.assignedEmployeeId && (lead.convertedByEmployeeId || lead.employeeId)) {
            const emp = lead.convertedByEmployee || lead.employee;
            patch.assignedEmployeeId = lead.convertedByEmployeeId || lead.employeeId;
            if (emp) patch.assignedEmployee = `${emp.firstName || ''} ${emp.lastName || ''}`.trim() || null;
          }
          if (!existingByLeadId.assignedTeamId && (lead as any).assignedTeamId) {
            patch.assignedTeamId = (lead as any).assignedTeamId;
          }
          if (Object.keys(patch).length > 0) {
            try {
              await this.prisma.customer.update({ where: { id: existingByLeadId.id }, data: patch });
            } catch (err: any) {
              const target = [].concat(err?.meta?.target || []).map(String).join(',');
              if (err?.code !== 'P2002' || !target.includes('domain') || !patch.domain) throw err;
              // Website domain already used by another customer: it is optional, skip only that field.
              const { domain: _domain, ...withoutDomain } = patch;
              if (Object.keys(withoutDomain).length > 0) {
                await this.prisma.customer.update({ where: { id: existingByLeadId.id }, data: withoutDomain });
              }
            }
          }
        }
        continue;
      }

      missingCustomerRecords++;

      // Check unlinked customers matching email or phone without merging blindly on duplicates
      const orMatches: any[] = [];
      if (lead.email && lead.email.trim()) {
        orMatches.push({ email: { equals: lead.email.trim(), mode: 'insensitive' } });
      }
      if (lead.phone && lead.phone.trim()) {
        orMatches.push({ phone: lead.phone.trim() });
      }

      let matches: any[] = [];
      if (orMatches.length > 0) {
        matches = await this.prisma.customer.findMany({
          where: {
            deletedAt: null,
            leadId: null,
            id: { not: Number(lead.customerId) },
            NOT: SYSTEM_CUSTOMER_EXCLUSIONS,
            OR: orMatches,
          },
          select: { id: true, name: true, email: true, phone: true, assignedEmployeeId: true, assignedTeamId: true },
        });
      }

      if (matches.length > 1) {
        duplicatesForReview.push({
          leadId: lead.id,
          leadName: lead.companyName || lead.title || `${lead.firstName || ''} ${lead.lastName || ''}`.trim(),
          matchingCustomerIds: matches.map((m) => m.id),
          reason: 'Multiple unlinked customer records matched email/phone.',
        });
        continue;
      }

      if (options?.dryRun) {
        reconciled.push({ leadId: lead.id, customerId: matches[0]?.id ?? null, action: matches.length === 1 ? 'WOULD_LINK' : 'WOULD_CREATE' });
        continue;
      }

      const ownerEmp = lead.convertedByEmployee || lead.employee;
      const ownerEmpId = lead.convertedByEmployeeId || lead.employeeId || null;
      const ownerEmpName = ownerEmp
        ? `${ownerEmp.firstName || ''} ${ownerEmp.lastName || ''}`.trim() || null
        : null;

      try {
      if (matches.length === 1) {
        const target = matches[0];
        const fullName = [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim();
        const validBusiness = firstValidName(lead.companyName, lead.title, fullName);
        // Link only: fill empty or placeholder fields, never overwrite valid customer data.
        await this.prisma.customer.update({
          where: { id: target.id },
          data: {
            leadId: lead.id,
            ...(isPlaceholderCustomerName(target.name) && validBusiness ? { name: validBusiness } : {}),
            ...(isPlaceholderCustomerName(target.companyName) && validBusiness ? { companyName: validBusiness } : {}),
            ...(!cleanLocationValue(target.address) && cleanLocationValue(lead.address) ? { address: cleanLocationValue(lead.address) } : {}),
            ...(!cleanLocationValue(target.city) && cleanLocationValue(lead.city) ? { city: cleanLocationValue(lead.city) } : {}),
            ...(!cleanLocationValue(target.state) && cleanLocationValue(lead.state) ? { state: cleanLocationValue(lead.state) } : {}),
            ...(!target.email && lead.email ? { email: lead.email.trim() } : {}),
            ...(!target.phone && lead.phone ? { phone: lead.phone.trim() } : {}),
            ...(!target.assignedEmployeeId && ownerEmpId ? { assignedEmployeeId: ownerEmpId, assignedEmployee: ownerEmpName } : {}),
            ...(!target.assignedTeamId && (lead as any).assignedTeamId ? { assignedTeamId: (lead as any).assignedTeamId } : {}),
          },
        });
        linkedCount++;
        reconciled.push({ leadId: lead.id, customerId: target.id, action: 'LINKED' });
        await this.provisionBackfilledLogin(target.id);
      } else {
        const fullName = [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim();
        const validBusiness = firstValidName(lead.companyName, lead.title, fullName);
        const customerName = validBusiness || `Customer #${lead.id}`;
        const createData: any = {
            name: customerName,
            companyName: validBusiness || null,
            domain: lead.website ? lead.website.replace(/^https?:\/\//, '') : undefined,
            industry: lead.category || null,
            email: lead.email?.trim() || null,
            phone: lead.phone?.trim() || null,
            alternatePhone: (lead as any).alternatePhone || null,
            address: cleanLocationValue(lead.address),
            city: cleanLocationValue(lead.city),
            state: cleanLocationValue(lead.state),
            country: lead.country || 'India',
            pincode: lead.pincode || null,
            customerType: 'ENTERPRISE',
            source: lead.source || 'LEAD_CONVERSION',
            leadId: lead.id,
            assignedEmployeeId: ownerEmpId,
            assignedEmployee: ownerEmpName,
            assignedTeamId: (lead as any).assignedTeamId || null,
            createdByEmployeeId: ownerEmpId,
            department: ownerEmp?.department?.name || null,
            notes: `Backfilled from WON Lead #${lead.id}.`,
            userLimit: 15,
            leadLimit: 1000,
        };
        let created: { id: number };
        try {
          created = await this.prisma.customer.create({ data: createData, select: { id: true } });
        } catch (err: any) {
          const target = [].concat(err?.meta?.target || []).map(String).join(',');
          if (err?.code !== 'P2002' || !target.includes('domain') || !createData.domain) throw err;
          // Website domain already used by another customer: it is optional, create without it.
          const { domain: _domain, ...withoutDomain } = createData;
          created = await this.prisma.customer.create({ data: withoutDomain, select: { id: true } });
        }
        createdCount++;
        reconciled.push({ leadId: lead.id, customerId: created.id, action: 'CREATED' });
        await this.provisionBackfilledLogin(created.id);
      }
      } catch (err: any) {
        // One bad record must not abort the run; it is reported for manual review.
        failed.push({ leadId: lead.id, reason: err?.code === 'P2002' ? `Duplicate value (${[].concat(err?.meta?.target || []).join(',')})` : err?.message || 'Failed' });
      }
    }

    return {
      totalWonLeads: eligibleWonLeads.length,
      existingCustomers,
      missingCustomerRecords,
      createdCount,
      linkedCount,
      skippedDeletedCount,
      duplicatesForReview,
      // Customer status is derived from verified subscriptions, so reconciled customers without
      // a paid ACTIVE subscription are listed as INACTIVE; no status is written here.
      reconciled,
      failed,
      dryRun: Boolean(options?.dryRun),
    };
  }

  /**
   * Customer list bucket priority:
   * 1. ACTIVE — confirmed active subscription/plan
   * 2. INACTIVE — WON lead/customer without active plan
   * 3. UPCOMING — reserved for unconverted FINAL_CALL leads (not customer rows)
   */
  /** Backfilled/linked WON customers must get the same login provisioning as live conversions. */
  private async provisionBackfilledLogin(customerId: number) {
    try {
      const customer = await this.prisma.customer.findFirst({
        where: { id: customerId, deletedAt: null },
        include: { originLead: true },
      });
      if (customer) await this.provisionLoginForCustomer(customer, 'BACKFILL');
    } catch (err: any) {
      this.logger.warn(`[BACKFILL] Login provisioning failed for customer #${customerId}: ${err?.message}`);
    }
  }

  public computeCustomerStatus(
    c: any,
    _finalCallStageIds?: Set<number>,
    _followUpStageIds?: Set<number>,
  ): 'ACTIVE' | 'UPCOMING' | 'INACTIVE' {
    if (c?.isActive === false) {
      return 'INACTIVE';
    }
    const resolved = this.resolveCustomerSubscription(c, new Date());
    if (resolved.subscriptionStatus === 'ACTIVE') {
      return 'ACTIVE';
    }
    return 'INACTIVE';
  }

  /**
   * Helper to validate and convert raw customer ID to positive integer
   */
  private parseCustomerId(id: number | string): number {
    // Negative IDs / LEAD-xxxx are unconverted lead rows from the customer directory.
    // Stripping the sign or prefix would silently target a different, real customer.
    const rawId = typeof id === 'string' ? id.trim() : id;
    if ((typeof rawId === 'number' && rawId < 0) || (typeof rawId === 'string' && /^(-|lead-)/i.test(rawId))) {
      throw new BadRequestException('This record is an unconverted lead, not a customer. Manage it from Leads.');
    }
    let cleanId = id;
    if (typeof id === 'string') {
      const match = id.match(/\d+/);
      if (match) {
        cleanId = match[0];
      }
    }
    const numericId = Number(cleanId);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      throw new BadRequestException('Invalid customer ID');
    }
    return numericId;
  }

  /**
   * Get single customer with complete overview and related CRM entity counts
   */
  async findOne(id: number | string, user?: any, options?: { includeDeleted?: boolean }) {
    const numericId = this.parseCustomerId(id);
    const includeDeleted =
      Boolean(options?.includeDeleted) && (isUserSuperAdmin(user) || isUserAdmin(user));
    this.logger.log(
      `[GET_CUSTOMER_DETAILS] Fetching details for customerId=${numericId}`,
    );
    const customer = await this.prisma.customer.findFirst({
      where: includeDeleted
        ? { id: numericId, permanentlyDeletedAt: null }
        : { id: numericId, deletedAt: null, isDeleted: false, permanentlyDeletedAt: null },
      include: {
        assignedTeam: {
          include: {
            leader: {
              select: { id: true, firstName: true, lastName: true, email: true, phone: true },
            },
            members: {
              include: {
                employee: {
                  select: { id: true, firstName: true, lastName: true, email: true, phone: true },
                },
              },
            },
            _count: {
              select: { members: true },
            },
          },
        },
        assignedEmployeeRel: {
          include: { department: true, designation: true },
        },
        subscriptions: {
          where: { deletedAt: null },
          include: {
            plan: true,
            payments: { where: { deletedAt: null }, orderBy: { createdAt: 'desc' } },
            installments: { where: { deletedAt: null }, orderBy: { installmentNumber: 'asc' } },
          },
          orderBy: { createdAt: 'desc' },
        },
        users: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
            designation: true,
            isActive: true,
          },
        },
        leads: {
          where: { deletedAt: null },
          orderBy: { updatedAt: 'desc' },
          take: 1,
          include: {
            stage: true,
            reminders: {
              where: { isCompleted: false },
              select: { id: true, remindAt: true, title: true, isCompleted: true },
            },
          },
        },
        createdByEmployeeRel: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
        originLead: {
          include: {
            stage: true,
            convertedByEmployee: {
              select: { id: true, firstName: true, lastName: true, email: true },
            },
            reminders: {
              where: { isCompleted: false },
              select: { id: true, remindAt: true, title: true, isCompleted: true },
            },
          },
        },
        works: {
          select: { id: true, status: true, title: true, scheduledDate: true },
          orderBy: { updatedAt: 'desc' },
          take: 5,
        },
        _count: {
          select: {
            users: true,
            leads: true,
            deals: true,
            contacts: true,
            tasks: true,
            tickets: true,
            companies: true,
          },
        },
        commissions: {
          where: {
            status: { in: [CommissionStatus.PENDING, CommissionStatus.APPROVED, CommissionStatus.PAID] },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (
      customer &&
      !includeDeleted &&
      !customer.deletedAt &&
      ((customer as any).originLead || (customer as any).leads?.length) &&
      !customerOriginIsWon(customer)
    ) {
      throw new NotFoundException(`Customer #${id} not found.`);
    }

    if (!customer || customer.deletedAt) {
      if (this.prisma.lead) {
        const lead = await this.prisma.lead.findFirst({
          where: { id: numericId, deletedAt: null },
          include: {
            stage: true,
            employee: true,
            reminders: { where: { isCompleted: false }, orderBy: { remindAt: 'asc' } },
          },
        });
        if (lead) {
          if (!leadStageIsWon(lead) && !leadStageIsFinalCall(lead)) {
            throw new NotFoundException(`Customer #${id} not found.`);
          }
          const empId = user?.employeeId || user?.employee?.id;
          const uId = user?.id || user?.sub;
          const isPrivileged = isUserSuperAdmin(user) || isUserAdmin(user);
          const isOwner =
            isPrivileged ||
            (empId && lead.employeeId === empId) ||
            (uId && lead.assignedToId === uId) ||
            (empId && lead.assignedToId === empId);
          if (!isOwner) {
            throw new ForbiddenException('You do not have permission to access details for this customer.');
          }
          const call = extractUpcomingCall({ leads: [lead] }, new Date());
          return this.mapLeadToCustomerItem(lead, call);
        }
      }
      throw new NotFoundException(`Customer #${id} not found.`);
    }

    // Tenant / Role Authorization Check
    if (user && !isUserSuperAdmin(user) && !isUserAdmin(user)) {
      const callerCustomerId = Number(user.customerId);
      const employeeId = user?.employeeId || user?.employee?.id;
      let effectiveEmployeeId = employeeId;
      if (!effectiveEmployeeId && user?.id) {
        const emp = await this.prisma.employee?.findFirst?.({
          where: { userId: user.id },
          select: { id: true },
        });
        if (emp) effectiveEmployeeId = emp.id;
      }

      const isAssignedEmployee =
        Boolean(effectiveEmployeeId && customer.assignedEmployeeId === effectiveEmployeeId);

      const isWonByEmployee =
        Boolean(effectiveEmployeeId && (
          customer.createdByEmployeeId === effectiveEmployeeId ||
          (customer as any).originLead?.convertedByEmployeeId === effectiveEmployeeId
        ));

      const isAssignedTeamMember = Boolean(
        effectiveEmployeeId &&
        (customer.assignedTeam as any)?.members?.some(
          (m: any) => m.employeeId === effectiveEmployeeId || m.employee?.id === effectiveEmployeeId,
        ),
      );

      // Check if caller is user belonging to this customer
      const isCustomerUser =
        callerCustomerId === numericId ||
        customer.users.some((u) => u.id === user.id);

      const isLeadEmployee = Boolean(
        effectiveEmployeeId &&
        customer.leads?.some(
          (l: any) => l.employeeId === effectiveEmployeeId || l.createdById === user.id || l.assignedToId === user.id,
        ),
      );

      if (!isCustomerUser && !isAssignedEmployee && !isWonByEmployee && !isLeadEmployee && !isAssignedTeamMember) {
        throw new ForbiddenException(
          'You do not have permission to access details for this customer.',
        );
      }
    }

    const employeeId = user?.employeeId || user?.employee?.id;
    let effectiveEmployeeId = employeeId;
    if (!effectiveEmployeeId && user?.id && !isUserSuperAdmin(user) && !isUserAdmin(user)) {
      const emp = await this.prisma.employee?.findFirst?.({
        where: { userId: user.id },
        select: { id: true },
      });
      if (emp) {
        effectiveEmployeeId = emp.id;
      }
    }

    const empCommissions = (customer.commissions || []).filter((comm: any) => {
      if (effectiveEmployeeId) {
        return comm.employeeId === effectiveEmployeeId;
      }
      return true;
    });

    const upcomingList = empCommissions.filter(
      (comm: any) =>
        (comm.status === CommissionStatus.PENDING || comm.status === CommissionStatus.APPROVED) &&
        Number(comm.commissionAmount) > 0,
    );

    const upcomingAmount = upcomingList.reduce(
      (acc: number, curr: any) => acc + Number(curr.commissionAmount || 0),
      0,
    );

    const latestUpcoming = upcomingList[0];

    let commissionData: any = null;
    let upcomingCommissionVal: number | null = null;

    if (upcomingAmount > 0) {
      commissionData = {
        amount: upcomingAmount,
        status: 'UPCOMING',
        rate: latestUpcoming?.commissionRate,
        type: latestUpcoming?.commissionType,
      };
      upcomingCommissionVal = upcomingAmount;
    } else {
      const paidList = empCommissions.filter(
        (comm: any) => comm.status === CommissionStatus.PAID && Number(comm.commissionAmount) > 0,
      );
      if (paidList.length > 0) {
        const paidAmount = paidList.reduce(
          (acc: number, curr: any) => acc + Number(curr.commissionAmount || 0),
          0,
        );
        commissionData = {
          amount: paidAmount,
          status: 'PAID',
          paidAt: paidList[0]?.paidAt,
        };
        upcomingCommissionVal = null;
      }
    }

    const now = new Date();
    const resolvedSub = this.resolveCustomerSubscription(customer, now);
    const activeSub = resolvedSub.subscription;
    const planName = resolvedSub.planName;
    const subStatus = resolvedSub.subscriptionStatus;

    const safeCustomer = this.serializeBigInt(customer);

    const resolvedAssignedName = customer.assignedEmployeeRel
      ? `${customer.assignedEmployeeRel.firstName} ${customer.assignedEmployeeRel.lastName}`.trim()
      : (customer.assignedEmployee || 'Unassigned');

    const resolvedDepartment =
      customer.assignedEmployeeRel?.department?.name || customer.department || 'General';

    const assignedTeamObj = (customer as any).assignedTeam;
    const customerStatus = this.computeCustomerStatus(customer);
    const linkedLead = (customer as any).originLead || (customer as any).leads?.[0];
    const rawLeadId = linkedLead?.id ? String(linkedLead.id) : (customer.leadId ? String(customer.leadId) : null);
    const leadStatus = linkedLead?.status || ((customer as any).leads?.length > 0 || customer.leadId ? 'WON' : null);
    const leadStageName = linkedLead?.stage?.name || (leadStatus ? 'Won' : null);
    const leadStageColor = linkedLead?.stage?.color || (leadStatus === 'WON' ? '#10B981' : '#6366F1');
    const leadStageId = linkedLead?.stage?.id || linkedLead?.stageId || null;

    const upcomingCall = extractUpcomingCall(customer, now);
    const hasUpcomingCall = upcomingCall !== null;

    const display = resolveCustomerDisplayFields(customer, linkedLead);

    return {
      ...safeCustomer,
      name: display.name,
      companyName: display.companyName,
      city: display.city,
      state: display.state,
      address: display.address,
      customerId: `CUST-${String(customer.id).padStart(4, '0')}`,
      company: display.companyName,
      status: customerStatus,
      customerStatus,
      upcomingCall: upcomingCall || null,
      hasUpcomingCall,
      upcomingCallType: upcomingCall?.type || null,
      upcomingCallDate: upcomingCall?.formattedDate || null,
      upcomingCallTime: upcomingCall?.formattedTime || null,
      leadId: rawLeadId,
      leadStatus,
      leadStageId,
      leadStageName,
      leadStageColor,
      lead: linkedLead
        ? {
            id: linkedLead.id,
            status: linkedLead.status,
            stageId: leadStageId,
            stage: linkedLead.stage
              ? {
                  id: linkedLead.stage.id,
                  name: linkedLead.stage.name,
                  color: linkedLead.stage.color,
                  key: linkedLead.stage.key,
                }
              : (leadStageName
                  ? {
                      id: leadStageId,
                      name: leadStageName,
                      color: leadStageColor,
                    }
                  : null),
          }
        : null,
      teamId: customer.assignedTeamId,
      assignedTeamId: customer.assignedTeamId,
      assignedTeamName: assignedTeamObj?.name || null,
      assignedTeamCode: assignedTeamObj ? this.extractTeamMeta(assignedTeamObj).code : null,
      assignedTeam: assignedTeamObj
        ? {
            id: assignedTeamObj.id,
            name: assignedTeamObj.name,
            code: this.extractTeamMeta(assignedTeamObj).code,
            description: this.extractTeamMeta(assignedTeamObj).cleanDescription || assignedTeamObj.description,
            leader: assignedTeamObj.leader
              ? `${assignedTeamObj.leader.firstName || ''} ${assignedTeamObj.leader.lastName || ''}`.trim()
              : null,
            leaderId: assignedTeamObj.leader?.id || null,
            memberCount:
              assignedTeamObj._count?.members ||
              (assignedTeamObj.members || []).length,
            members: (assignedTeamObj.members || []).map((m: any) => ({
              id: m.employee?.id || m.employeeId,
              name: `${m.employee?.firstName || ''} ${m.employee?.lastName || ''}`.trim() || 'Team Member',
              email: m.employee?.email,
              phone: m.employee?.phone,
              role: m.role,
            })),
          }
        : null,
      team: assignedTeamObj
        ? {
            id: assignedTeamObj.id,
            name: assignedTeamObj.name,
            code: this.extractTeamMeta(assignedTeamObj).code,
            description: this.extractTeamMeta(assignedTeamObj).cleanDescription || assignedTeamObj.description,
            leader: assignedTeamObj.leader
              ? `${assignedTeamObj.leader.firstName || ''} ${assignedTeamObj.leader.lastName || ''}`.trim()
              : null,
            leaderId: assignedTeamObj.leader?.id || null,
            memberCount:
              assignedTeamObj._count?.members ||
              (assignedTeamObj.members || []).length,
            members: (assignedTeamObj.members || []).map((m: any) => ({
              id: m.employee?.id || m.employeeId,
              name: `${m.employee?.firstName || ''} ${m.employee?.lastName || ''}`.trim() || 'Team Member',
              email: m.employee?.email,
              phone: m.employee?.phone,
              role: m.role,
            })),
          }
        : null,
      assignedEmployeeId: customer.assignedEmployeeId,
      assignedEmployee: resolvedAssignedName,
      department: resolvedDepartment,
      wonByEmployeeId: (customer as any).originLead?.convertedByEmployeeId || (customer as any).originLead?.employeeId || customer.createdByEmployeeId || null,
      wonBy: (customer as any).originLead?.convertedByEmployee
        ? {
            id: (customer as any).originLead.convertedByEmployee.id,
            name: `${(customer as any).originLead.convertedByEmployee.firstName || ''} ${(customer as any).originLead.convertedByEmployee.lastName || ''}`.trim() || null,
          }
        : (customer as any).createdByEmployeeRel
        ? {
            id: (customer as any).createdByEmployeeRel.id,
            name: `${(customer as any).createdByEmployeeRel.firstName || ''} ${(customer as any).createdByEmployeeRel.lastName || ''}`.trim() || null,
          }
        : null,
      wonByName: (customer as any).originLead?.convertedByEmployee
        ? `${(customer as any).originLead.convertedByEmployee.firstName || ''} ${(customer as any).originLead.convertedByEmployee.lastName || ''}`.trim() || null
        : (customer as any).createdByEmployeeRel
        ? `${(customer as any).createdByEmployeeRel.firstName || ''} ${(customer as any).createdByEmployeeRel.lastName || ''}`.trim() || null
        : null,
      wonAt: (customer as any).originLead?.convertedAt || customer.createdAt || null,
      subscriptionId: resolvedSub.subscriptionId,
      planId: resolvedSub.planId,
      plan: planName,
      planName,
      planCode: resolvedSub.planCode,
      billingCycle: resolvedSub.billingCycle,
      subscriptionStatus: subStatus,
      paymentStatus: resolvedSub.paymentStatus,
      paidAmount: resolvedSub.paidAmount,
      totalPaid: resolvedSub.paidAmount,
      remainingBalance: resolvedSub.remainingBalance,
      balanceAmount: resolvedSub.remainingBalance,
      subscriptionStartDate: resolvedSub.subscriptionStartDate,
      subscriptionEndDate: resolvedSub.subscriptionEndDate,
      startDate: resolvedSub.startDate,
      endDate: resolvedSub.endDate,
      currentSubscription: resolvedSub.subscription,
      isMultipleActiveDetected: resolvedSub.isMultipleActiveDetected,
      commission: commissionData,
      upcomingCommission: upcomingCommissionVal,
      userCount: customer._count.users,
      leadCount: customer._count.leads,
      dealCount: customer._count.deals,
      contactCount: customer._count.contacts,
      taskCount: customer._count.tasks,
    };
  }

  /**
   * Get Activities & Audit Logs for Customer
   */
  async getCustomerActivities(customerId: number | string) {
    const numericId = this.parseCustomerId(customerId);
    const logs = await this.prisma.auditLog.findMany({
      where: { customerId: numericId, customer: { deletedAt: null, isActive: true } },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { user: { select: { firstName: true, lastName: true, email: true } } },
    });
    return logs;
  }

  /**
   * Get Tasks for Customer
   */
  async getCustomerTasks(customerId: number | string) {
    const numericId = this.parseCustomerId(customerId);
    const tasks = await this.prisma.task.findMany({
      where: { customerId: numericId, deletedAt: null, customer: { deletedAt: null, isActive: true } },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        assignedTo: { select: { firstName: true, lastName: true, email: true } },
      },
    });
    return tasks;
  }

  /**
   * Get Visits for Customer
   */
  async getCustomerVisits(customerId: number | string) {
    const numericId = this.parseCustomerId(customerId);
    const customer = await this.prisma.customer.findFirst({
      where: { id: numericId, deletedAt: null, isActive: true },
      select: { id: true },
    });
    if (!customer) return [];
    const visits = await this.prisma.visit.findMany({
      where: { customerId: numericId },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        employee: { select: { firstName: true, lastName: true, employeeCode: true } },
      },
    });
    return visits;
  }

  /**
   * Get Deals for Customer
   */
  async getCustomerDeals(customerId: number | string) {
    const numericId = this.parseCustomerId(customerId);
    const deals = await this.prisma.deal.findMany({
      where: { customerId: numericId, deletedAt: null, customer: { deletedAt: null, isActive: true } },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        assignedTo: { select: { firstName: true, lastName: true } },
      },
    });
    return deals;
  }

  /**
   * Create new Customer organization
   */
  async create(dto: CreateCustomerDto, user?: any) {
    const normalizedEmail = dto.email?.trim().toLowerCase();
    if (normalizedEmail) {
      const existing = await this.prisma.customer.findFirst({
        where: { email: normalizedEmail, deletedAt: null },
      });
      if (existing) {
        throw new ConflictException({
          success: false,
          message: 'A customer with this email is already registered.',
          error: 'CUSTOMER_ALREADY_EXISTS',
        });
      }
    }

    let assignedTeamId: number | null = dto.assignedTeamId !== undefined
      ? (dto.assignedTeamId ? Number(dto.assignedTeamId) : null)
      : (dto.teamId !== undefined ? (dto.teamId ? Number(dto.teamId) : null) : null);

    if (assignedTeamId) {
      const team = await this.prisma.team.findUnique({
        where: { id: assignedTeamId },
      });
      if (!team) {
        throw new NotFoundException(`Team #${assignedTeamId} not found.`);
      }
    }

    const callerEmpId = user?.employeeId || user?.employee?.id;
    let createdByEmpId: number | null = dto.createdByEmployeeId ? Number(dto.createdByEmployeeId) : (callerEmpId ? Number(callerEmpId) : null);

    let assignedEmpId: number | null = dto.assignedEmployeeId ? Number(dto.assignedEmployeeId) : null;
    let assignedEmpName: string | null = dto.assignedEmployee || null;
    let resolvedDepartment: string | null = dto.department || null;

    // If assigned employee was not provided and creator is an employee, default assigned to creator
    if (!assignedEmpId && callerEmpId && !dto.assignedEmployee) {
      assignedEmpId = Number(callerEmpId);
      if (user?.employee) {
        assignedEmpName = `${user.employee.firstName} ${user.employee.lastName}`.trim();
        if (!resolvedDepartment && user.employee.department?.name) {
          resolvedDepartment = user.employee.department.name;
        }
      }
    }

    if (assignedEmpId) {
      const emp = await this.prisma.employee.findUnique({
        where: { id: assignedEmpId },
        include: { department: true },
      });
      if (emp) {
        assignedEmpName = `${emp.firstName} ${emp.lastName}`.trim();
        if (!resolvedDepartment && emp.department?.name) {
          resolvedDepartment = emp.department.name;
        }
      } else {
        assignedEmpId = null;
      }
    } else if (assignedEmpName && assignedEmpName !== 'Unassigned') {
      const parts = assignedEmpName.trim().split(/\s+/);
      const emp = await this.prisma.employee.findFirst({
        where: {
          OR: [
            { firstName: { contains: parts[0], mode: 'insensitive' } },
            { lastName: { contains: parts[parts.length - 1], mode: 'insensitive' } },
          ],
        },
        include: { department: true },
      });
      if (emp) {
        assignedEmpId = emp.id;
        if (!resolvedDepartment && emp.department?.name) {
          resolvedDepartment = emp.department.name;
        }
      }
    }

    const customer = await this.prisma.$transaction(async (tx) => {
      const created = await tx.customer.create({
        data: {
          name: dto.name,
          companyName: dto.companyName || dto.name,
          domain: dto.domain,
          email: normalizedEmail || null,
          phone: dto.phone,
          alternatePhone: dto.alternatePhone,
          address: dto.address,
          city: dto.city,
          state: dto.state,
          country: dto.country || 'India',
          pincode: dto.pincode,
          customerType: dto.customerType || 'ENTERPRISE',
          industry: dto.industry,
          source: dto.source || 'DIRECT',
          assignedTeamId: assignedTeamId,
          assignedEmployeeId: assignedEmpId,
          assignedEmployee: assignedEmpName,
          createdByEmployeeId: createdByEmpId,
          department: resolvedDepartment,
          notes: dto.notes,
          userLimit: dto.userLimit || 15,
          leadLimit: dto.leadLimit || 1000,
        },
        include: {
          assignedTeam: {
            select: {
              id: true,
              name: true,
              description: true,
              leader: { select: { id: true, firstName: true, lastName: true } },
              _count: { select: { members: true } },
            },
          },
        },
      });

      return created;
    });

    const safeCustomer = this.serializeBigInt(customer);
    const assignedTeamObj = (customer as any).assignedTeam;
    return {
      ...safeCustomer,
      teamId: safeCustomer.assignedTeamId,
      team: assignedTeamObj
        ? {
            id: assignedTeamObj.id,
            name: assignedTeamObj.name,
            description: assignedTeamObj.description,
            leader: assignedTeamObj.leader
              ? `${assignedTeamObj.leader.firstName || ''} ${assignedTeamObj.leader.lastName || ''}`.trim()
              : null,
            memberCount: assignedTeamObj._count?.members || 0,
          }
        : null,
    };
  }

  private async resolveOrMaterializeCustomerId(id: number | string): Promise<number> {
    const rawNum = Number(id);
    if (Number.isInteger(rawNum) && rawNum < 0) {
      const leadId = Math.abs(rawNum);
      const existing = await this.prisma.customer.findFirst({
        where: { leadId, deletedAt: null },
        select: { id: true },
      });
      if (existing) {
        return existing.id;
      }

      const lead = await this.prisma.lead.findFirst({
        where: { id: leadId, deletedAt: null },
        include: { employee: { select: { id: true, firstName: true, lastName: true } } },
      });
      if (!lead) {
        throw new NotFoundException(`Customer or Lead #${leadId} not found.`);
      }

      const fullName = [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim();
      const customerName = (lead.companyName || lead.title || fullName || `Lead #${lead.id}`).trim();
      const assignedEmpName = lead.employee
        ? `${lead.employee.firstName || ''} ${lead.employee.lastName || ''}`.trim()
        : null;

      const created = await this.prisma.customer.create({
        data: {
          name: customerName,
          companyName: lead.companyName || customerName,
          email: lead.email || null,
          phone: lead.phone || null,
          city: lead.city || null,
          state: lead.state || null,
          country: lead.country || 'India',
          address: lead.address || null,
          source: lead.source || 'LEAD_CONVERSION',
          leadId: lead.id,
          assignedEmployeeId: lead.employeeId || null,
          assignedEmployee: assignedEmpName,
          isActive: true,
        },
        select: { id: true },
      });
      return created.id;
    }

    return this.parseCustomerId(id);
  }

  /**
   * Update Customer
   */
  async update(id: number | string, dto: UpdateCustomerDto) {
    const numericId = await this.resolveOrMaterializeCustomerId(id);
    const existing = await this.prisma.customer.findUnique({
      where: { id: numericId },
    });

    if (!existing) {
      throw new NotFoundException(`Customer #${id} not found.`);
    }
    if (existing.deletedAt) {
      throw new ConflictException(`Customer #${id} is already archived.`);
    }

    let assignedTeamId: number | null | undefined = undefined;
    if (dto.assignedTeamId !== undefined) {
      assignedTeamId = dto.assignedTeamId ? Number(dto.assignedTeamId) : null;
    } else if (dto.teamId !== undefined) {
      assignedTeamId = dto.teamId ? Number(dto.teamId) : null;
    }

    if (assignedTeamId) {
      const team = await this.prisma.team.findUnique({
        where: { id: assignedTeamId },
      });
      if (!team) {
        throw new NotFoundException(`Team #${assignedTeamId} not found.`);
      }
    }

    let assignedEmpId: number | null | undefined = undefined;
    let assignedEmpName: string | null | undefined = undefined;
    let resolvedDepartment: string | undefined = dto.department;

    if (dto.assignedEmployeeId !== undefined) {
      if (dto.assignedEmployeeId) {
        const emp = await this.prisma.employee.findUnique({
          where: { id: Number(dto.assignedEmployeeId) },
          include: { department: true },
        });
        if (emp) {
          assignedEmpId = emp.id;
          assignedEmpName = `${emp.firstName} ${emp.lastName}`.trim();
          if (!resolvedDepartment && emp.department?.name) {
            resolvedDepartment = emp.department.name;
          }
        } else {
          assignedEmpId = null;
          assignedEmpName = null;
        }
      } else {
        assignedEmpId = null;
        assignedEmpName = null;
      }
    } else if (dto.assignedEmployee !== undefined) {
      assignedEmpName = dto.assignedEmployee;
    }

    const updated = await this.prisma.customer.update({
      where: { id: numericId },
      data: {
        name: dto.name,
        companyName: dto.companyName,
        email: dto.email,
        phone: dto.phone,
        alternatePhone: dto.alternatePhone,
        address: dto.address,
        city: dto.city,
        state: dto.state,
        country: dto.country,
        pincode: dto.pincode,
        customerType: dto.customerType,
        industry: dto.industry,
        source: dto.source,
        assignedTeamId: assignedTeamId !== undefined ? assignedTeamId : undefined,
        assignedEmployeeId: assignedEmpId !== undefined ? assignedEmpId : undefined,
        assignedEmployee: assignedEmpName !== undefined ? assignedEmpName : undefined,
        department: resolvedDepartment !== undefined ? resolvedDepartment : undefined,
        notes: dto.notes,
        isActive:
          dto.isActive !== undefined
            ? dto.isActive
            : dto.status !== undefined
            ? dto.status === 'ACTIVE'
            : undefined,
        deletedAt:
          dto.isActive === true || dto.status === 'ACTIVE'
            ? null
            : undefined,
        userLimit: dto.userLimit,
        leadLimit: dto.leadLimit,
      },
      include: {
        assignedTeam: {
          select: {
            id: true,
            name: true,
            description: true,
            leader: { select: { id: true, firstName: true, lastName: true } },
            _count: { select: { members: true } },
          },
        },
      },
    });

    if (assignedTeamId && this.workService && typeof this.workService.syncCustomerTeamWorkAssignments === 'function') {
      try {
        await this.workService.syncCustomerTeamWorkAssignments(numericId, assignedTeamId);
      } catch (syncErr: any) {
        this.logger.warn(`Failed to sync team work assignments for customer ${numericId}: ${syncErr?.message}`);
      }
    }

    const safeUpdated = this.serializeBigInt(updated);
    const assignedTeamObj = (updated as any).assignedTeam;
    return {
      ...safeUpdated,
      teamId: safeUpdated.assignedTeamId,
      team: assignedTeamObj
        ? {
            id: assignedTeamObj.id,
            name: assignedTeamObj.name,
            description: assignedTeamObj.description,
            leader: assignedTeamObj.leader
              ? `${assignedTeamObj.leader.firstName || ''} ${assignedTeamObj.leader.lastName || ''}`.trim()
              : null,
            memberCount: assignedTeamObj._count?.members || 0,
          }
        : null,
    };
  }

  /**
   * Get assigned team for a customer
   */
  async getAssignedTeam(id: number | string, user?: any) {
    const numericId = this.parseCustomerId(id);
    const customer = await this.prisma.customer.findUnique({
      where: { id: numericId },
      include: {
        assignedTeam: {
          include: {
            leader: {
              select: { id: true, firstName: true, lastName: true, email: true, phone: true },
            },
            members: {
              include: {
                employee: {
                  select: { id: true, firstName: true, lastName: true, email: true, phone: true },
                },
              },
            },
            _count: {
              select: { members: true },
            },
          },
        },
        users: {
          where: { deletedAt: null },
          select: { id: true },
        },
      },
    });

    if (!customer || customer.deletedAt) {
      throw new NotFoundException(`Customer #${id} not found.`);
    }

    if (user && !isUserSuperAdmin(user)) {
      const callerCustomerId = Number(user.customerId);
      const isStaff = isUserAdminOrStaff(user);
      const isCustomerUser =
        callerCustomerId === numericId ||
        customer.users.some((u) => u.id === user.id);

      if (!isStaff && !isCustomerUser) {
        throw new ForbiddenException(
          'You do not have permission to view team assignment for this customer.',
        );
      }
    }

    const assignedTeamObj = (customer as any).assignedTeam;
    const meta = this.extractTeamMeta(assignedTeamObj);
    const teamData = assignedTeamObj
      ? {
          id: assignedTeamObj.id,
          name: assignedTeamObj.name,
          code: meta.code,
          description: meta.cleanDescription || assignedTeamObj.description,
          leader: assignedTeamObj.leader
            ? `${assignedTeamObj.leader.firstName || ''} ${assignedTeamObj.leader.lastName || ''}`.trim()
            : null,
          leaderId: assignedTeamObj.leader?.id || null,
          memberCount:
            assignedTeamObj._count?.members ||
            (assignedTeamObj.members || []).length,
          members: (assignedTeamObj.members || []).map((m: any) => ({
            id: m.employee?.id || m.employeeId,
            name: `${m.employee?.firstName || ''} ${m.employee?.lastName || ''}`.trim() || 'Team Member',
            email: m.employee?.email,
            phone: m.employee?.phone,
            role: m.role,
          })),
        }
      : null;

    const history = await (this.prisma as any).auditLog.findMany({
      where: {
        customerId: numericId,
        action: 'TEAM_ASSIGNMENT',
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: {
        id: true,
        userName: true,
        userRole: true,
        action: true,
        description: true,
        createdAt: true,
      },
    }).catch(() => []);

    return {
      statusCode: 200,
      success: true,
      message: 'Assigned team retrieved successfully.',
      data: {
        customerId: numericId,
        teamId: customer.assignedTeamId,
        assignedTeamId: customer.assignedTeamId,
        assignedTeamName: teamData?.name || null,
        assignedTeamCode: teamData?.code || null,
        team: teamData,
        assignedTeam: teamData,
        history,
      },
      customerId: numericId,
      teamId: customer.assignedTeamId,
      assignedTeamId: customer.assignedTeamId,
      assignedTeamName: teamData?.name || null,
      assignedTeamCode: teamData?.code || null,
      team: teamData,
      assignedTeam: teamData,
      history,
    };
  }

  /**
   * Assign or reassign customer to an operating team
   */
  async assignTeam(
    id: number | string,
    teamId?: number | null,
    user?: CustomerTeamAssignmentActor,
    reassignPendingTasks = false,
  ) {
    const numericId = await this.resolveOrMaterializeCustomerId(id);

    // Role authorization check: only super admin or admin/staff can assign teams
    if (user && !isUserAdminOrStaff(user)) {
      throw new ForbiddenException(
        'You do not have permission to assign teams to customers.',
      );
    }

    const resolvedTeamId = teamId === undefined || teamId === null ? null : Number(teamId);
    if (teamId !== undefined && teamId !== null && (!Number.isInteger(resolvedTeamId) || resolvedTeamId! <= 0)) {
      throw new BadRequestException('A valid team ID is required.');
    }
    if (reassignPendingTasks && !resolvedTeamId) {
      throw new BadRequestException('A team must be selected to reassign pending tasks.');
    }

    const actorCustomerId = Number(user?.customerId ?? user?.employee?.customerId);
    const actorRoleNames = [user?.role, user?.roleType, ...(user?.roles || [])]
      .map((role) => typeof role === 'string' ? role : role?.type || role?.name || '')
      .map((role) => String(role).toUpperCase().replace(/[\s_-]+/g, ''));
    const isGlobalAdmin = isUserSuperAdmin(user) || actorRoleNames.includes('ADMIN');
    const tenantScoped = Boolean(user && !isGlobalAdmin);
    if (tenantScoped && (!Number.isInteger(actorCustomerId) || actorCustomerId <= 0)) {
      throw new ForbiddenException('Your account is missing its tenant context.');
    }
    if (user && !isGlobalAdmin && !isUserAdmin(user)) {
      await this.findOne(numericId, user);
    }
    const actorId = Number(user?.id);
    const performedById = Number.isInteger(actorId) && actorId > 0 ? actorId : null;
    const performedByName = user?.name || user?.email || 'Administrator';

    const result = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.customer.findUnique({
        where: { id: numericId },
        include: { assignedTeam: { select: { id: true, name: true } } },
      });
      if (!existing || existing.deletedAt) {
        throw new NotFoundException(`Customer #${id} not found.`);
      }

      let targetTeamName = '';
      let newAssignee: { id: number; firstName: string; lastName: string } | null = null;
      if (resolvedTeamId !== null) {
        const team = await tx.team.findFirst({
          where: {
            id: resolvedTeamId,
            ...(tenantScoped ? { customerId: actorCustomerId } : {}),
          },
          include: {
            leader: { select: { id: true, customerId: true, status: true, firstName: true, lastName: true } },
            members: {
              where: { employee: { status: 'ACTIVE' } },
              orderBy: { joinedAt: 'asc' },
              include: {
                employee: { select: { id: true, customerId: true, status: true, firstName: true, lastName: true } },
              },
            },
          },
        });
        if (!team) {
          throw new NotFoundException(`Team #${resolvedTeamId} not found in your organization.`);
        }
        if (!team.isActive) {
          throw new BadRequestException('The selected team is inactive.');
        }
        targetTeamName = team.name;

        if (reassignPendingTasks) {
          const eligibleLeader = team.leader?.status === 'ACTIVE' && team.leader.customerId === team.customerId
            ? team.leader
            : null;
          const eligibleMember = team.members.find(
            (member) => member.employee.status === 'ACTIVE' && member.employee.customerId === team.customerId,
          )?.employee;
          newAssignee = eligibleLeader || eligibleMember || null;
          if (!newAssignee) {
            throw new BadRequestException('The selected team has no active leader or member eligible for task assignment.');
          }
        }
      }

      const updated = await tx.customer.update({
        where: { id: numericId },
        data: { assignedTeamId: resolvedTeamId },
        include: {
          assignedTeam: {
            include: {
              leader: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
              members: {
                include: {
                  employee: {
                    select: { id: true, firstName: true, lastName: true, email: true, phone: true },
                  },
                },
              },
              _count: { select: { members: true } },
            },
          },
        },
      });

      let reassignedTaskCount = 0;
      if (reassignPendingTasks && newAssignee) {
        const pendingTasks = await tx.task.findMany({
          where: {
            customerId: numericId,
            status: { in: [TaskStatus.PENDING, TaskStatus.IN_PROGRESS] },
            deletedAt: null,
          },
          select: {
            id: true,
            employeeId: true,
            employee: { select: { firstName: true, lastName: true } },
          },
          orderBy: { id: 'asc' },
        });

        for (const task of pendingTasks) {
          if (task.employeeId === newAssignee.id) continue;
          const changed = await tx.task.updateMany({
            where: {
              id: task.id,
              customerId: numericId,
              deletedAt: null,
              status: { in: [TaskStatus.PENDING, TaskStatus.IN_PROGRESS] },
              employeeId: task.employeeId,
            },
            data: { employeeId: newAssignee.id },
          });
          if (changed.count !== 1) continue;

          const previousEmployeeName = task.employee
            ? `${task.employee.firstName} ${task.employee.lastName}`.trim()
            : null;
          await tx.taskHistory.create({
            data: {
              taskId: task.id,
              action: 'TASK_REALLOCATED',
              performedById,
              performedByName,
              previousEmployeeId: task.employeeId,
              previousEmployeeName,
              newEmployeeId: newAssignee.id,
              newEmployeeName: `${newAssignee.firstName} ${newAssignee.lastName}`.trim(),
              comment: `Reassigned to Team "${targetTeamName}" (#${resolvedTeamId}) during customer team assignment.`,
            },
          });
          reassignedTaskCount += 1;
        }
      }

      let synchronizedWorkCount = 0;
      if (
        reassignPendingTasks &&
        resolvedTeamId !== null &&
        this.workService &&
        typeof this.workService.syncCustomerTeamWorkAssignments === 'function'
      ) {
        synchronizedWorkCount = await this.workService.syncCustomerTeamWorkAssignments(
          numericId,
          resolvedTeamId,
          tx,
        );
      }

      const previousTeamName = existing.assignedTeam?.name || (existing.assignedTeamId ? `Team #${existing.assignedTeamId}` : 'None');
      await tx.auditLog.create({
        data: {
          customerId: numericId,
          userId: performedById,
          userName: performedByName,
          userRole: user?.role || user?.roleType || 'ADMIN',
          action: 'TEAM_ASSIGNMENT',
          module: 'CRM',
          entityType: 'Customer',
          entityId: String(numericId),
          description: resolvedTeamId
            ? `Customer assigned to Team "${targetTeamName}" (#${resolvedTeamId}) (previous: ${previousTeamName}); ${reassignedTaskCount} pending tasks reassigned.`
            : `Customer unassigned from ${previousTeamName}`,
          details: {
            previousTeamId: existing.assignedTeamId,
            teamId: resolvedTeamId,
            reassignPendingTasks,
            reassignedTaskCount,
            synchronizedWorkCount,
          },
        },
      });

      return { updated, reassignedTaskCount, synchronizedWorkCount };
    });

    const safeUpdated = this.serializeBigInt(result.updated);
    const assignedTeamObj = result.updated.assignedTeam;
    const meta = this.extractTeamMeta(assignedTeamObj);
    const teamData = assignedTeamObj
      ? {
          id: assignedTeamObj.id,
          name: assignedTeamObj.name,
          code: meta.code,
          description: meta.cleanDescription || assignedTeamObj.description,
          leader: assignedTeamObj.leader
            ? `${assignedTeamObj.leader.firstName || ''} ${assignedTeamObj.leader.lastName || ''}`.trim()
            : null,
          leaderId: assignedTeamObj.leader?.id || null,
          memberCount:
            assignedTeamObj._count?.members ||
            (assignedTeamObj.members || []).length,
          members: (assignedTeamObj.members || []).map((m: any) => ({
            id: m.employee?.id || m.employeeId,
            name: `${m.employee?.firstName || ''} ${m.employee?.lastName || ''}`.trim() || 'Team Member',
            email: m.employee?.email,
            phone: m.employee?.phone,
            role: m.role,
          })),
        }
      : null;

    return {
      statusCode: 200,
      success: true,
      message: resolvedTeamId
        ? 'Customer successfully assigned to team.'
        : 'Customer team unassigned.',
      data: {
        ...safeUpdated,
        customerId: numericId,
        teamId: safeUpdated.assignedTeamId,
        assignedTeamId: safeUpdated.assignedTeamId,
        assignedTeamName: teamData?.name || null,
        assignedTeamCode: teamData?.code || null,
        team: teamData,
        assignedTeam: teamData,
        reassignedTaskCount: result.reassignedTaskCount,
        synchronizedWorkCount: result.synchronizedWorkCount,
      },
      customerId: numericId,
      teamId: safeUpdated.assignedTeamId,
      assignedTeamId: safeUpdated.assignedTeamId,
      assignedTeamName: teamData?.name || null,
      assignedTeamCode: teamData?.code || null,
      team: teamData,
      assignedTeam: teamData,
      reassignedTaskCount: result.reassignedTaskCount,
      synchronizedWorkCount: result.synchronizedWorkCount,
    };
  }

  /**
   * Archive a customer while preserving billing, audit, task, and subscription history.
   * Unstarted customer work is cancelled so it cannot reappear in active calendars.
   */
  async bulkRemove(ids: Array<number | string>, user?: any, reason?: string) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new BadRequestException('At least one customer ID is required.');
    }
    if (!isUserSuperAdmin(user)) {
      throw new ForbiddenException('Only Super Admin can delete customers.');
    }
    const numericIds = Array.from(new Set(ids.map((id) => this.parseCustomerId(id))));
    const isSuperAdmin = isUserSuperAdmin(user);
    for (const customerId of numericIds) {
      const customer = await this.prisma.customer.findUnique({ where: { id: customerId } });
      if (!customer) throw new NotFoundException(`Customer #${customerId} not found.`);
      if (user && !isSuperAdmin && Number(user.customerId) !== customerId) {
        throw new ForbiddenException('You do not have permission to delete this customer.');
      }
    }

    const results = [];
    for (const customerId of numericIds) {
      results.push(await this.remove(customerId, user, reason));
    }
    return { success: true, archivedCount: results.length, results };
  }

  /**
   * Pre-deletion preview for the confirmation dialog: how many CRM leads are explicitly linked
   * (Customer.leadId) and will be deleted with the customer. Admin / Super Admin only.
   */
  async getDeletionImpact(id: number | string, user?: any) {
    if (!canDeleteCustomers(user)) {
      throw new ForbiddenException('Only Admin or Super Admin can delete customers.');
    }
    const numericId = this.parseCustomerId(id);
    const customer = await this.prisma.customer.findUnique({
      where: { id: numericId },
      select: { id: true, name: true, leadId: true, permanentlyDeletedAt: true },
    });
    if (!customer || customer.permanentlyDeletedAt) {
      throw new NotFoundException(`Customer #${id} not found.`);
    }
    const leads = customer.leadId
      ? await this.prisma.lead.findMany({
          where: { id: customer.leadId, deletedAt: null },
          select: { id: true, title: true, firstName: true, lastName: true, status: true },
        })
      : [];
    return { customerId: customer.id, linkedLeadCount: leads.length, linkedLeads: leads };
  }

  /**
   * SOFT DELETE (moves customer to Recycle Bin).
   * Preserves the customer record, financial history, completed work, and audit logs.
   * Revokes active sessions/refresh tokens and cancels pending schedules/work/subscriptions.
   */
  async remove(id: number | string, user?: any, reason?: string) {
    if (!isUserSuperAdmin(user)) {
      throw new ForbiddenException('Only Super Admin can delete customers.');
    }
    const deletionReason = String(reason || '').trim();
    if (!deletionReason) {
      throw new BadRequestException('A deletion reason is required.');
    }
    const numericId = this.parseCustomerId(id);
    const existing = await this.prisma.customer.findUnique({
      where: { id: numericId },
    });

    if (!existing || existing.permanentlyDeletedAt) {
      throw new NotFoundException(`Customer #${id} not found.`);
    }
    if (existing.isDeleted || existing.deletedAt) {
      throw new BadRequestException(`Customer #${id} is already in the Recycle Bin.`);
    }

    const now = new Date();
    const actorName =
      [user?.firstName, user?.lastName].filter(Boolean).join(' ') ||
      user?.name ||
      user?.email ||
      'Super Admin';
    const actorId = Number(user?.id) || null;

    const updated = await this.prisma.$transaction(async (tx) => {
      // 1. Soft-delete customer record
      const softDeleted = await tx.customer.update({
        where: { id: numericId },
        data: {
          isDeleted: true,
          deletedAt: now,
          isActive: false,
          deletedById: actorId,
          deletedByName: actorName,
          deletionReason,
        },
      });

      // 2. Deactivate linked customer user accounts & revoke all active sessions/tokens
      await tx.user?.updateMany?.({
        where: { customerId: numericId, deletedAt: null },
        data: { isActive: false, deletedAt: now },
      });
      await tx.refreshToken?.updateMany?.({
        where: { user: { customerId: numericId }, isRevoked: false },
        data: { isRevoked: true },
      });
      await tx.session?.deleteMany?.({
        where: { user: { customerId: numericId } },
      });
      await tx.userDeviceToken?.deleteMany?.({
        where: { user: { customerId: numericId } },
      });
      // Employees of this workspace are linked through Employee.customerId (User.customerId can
      // drift). Revoke their tokens/sessions/devices too. Their User rows are NOT deactivated:
      // the auth guard blocks them while the workspace is deleted and Restore re-enables them.
      const employeeUsers = { user: { employee: { is: { customerId: numericId } } } };
      await tx.refreshToken?.updateMany?.({ where: { ...employeeUsers, isRevoked: false }, data: { isRevoked: true } });
      await tx.session?.deleteMany?.({ where: employeeUsers });
      await tx.userDeviceToken?.deleteMany?.({ where: employeeUsers });

      // 3. Deactivate active/trial subscriptions (do not delete historical subscription records)
      await tx.customerSubscription?.updateMany?.({
        where: {
          customerId: numericId,
          deletedAt: null,
          status: { in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIAL, SubscriptionStatus.PENDING] },
        },
        data: {
          status: SubscriptionStatus.CANCELED,
          autoRenew: false,
        },
      });

      // 4. Cancel unstarted/pending operational schedules, work, and follow-up reminders
      await tx.monthlySchedule?.updateMany?.({
        where: {
          customerId: numericId,
          deletedAt: null,
          status: { in: ['PLANNED', 'IN_PROGRESS', 'OVERDUE'] as any },
        },
        data: { status: 'CANCELLED' as any },
      });
      // Cancel every unfinished work item; completed/approved history is preserved.
      await tx.work?.updateMany?.({
        where: {
          customerId: numericId,
          status: { notIn: ['COMPLETED', 'APPROVED', 'CANCELLED'] as any },
        },
        data: { status: 'CANCELLED' as any },
      });
      await tx.task?.updateMany?.({
        where: {
          customerId: numericId,
          deletedAt: null,
          status: { in: ['PENDING', 'IN_PROGRESS', 'BLOCKED'] as any },
        },
        data: { status: 'CANCELLED' as any },
      });
      await tx.visit?.updateMany?.({
        where: { customerId: numericId, status: { in: ['SCHEDULED', 'IN_PROGRESS'] as any } },
        data: { status: 'CANCELLED' as any },
      });
      await tx.notification?.deleteMany?.({
        where: { customerId: numericId, isRead: false },
      });
      await tx.leadReminder?.updateMany?.({
        where: {
          isCompleted: false,
          OR: [
            ...(existing.leadId ? [{ leadId: existing.leadId }] : []),
            { lead: { customerId: numericId } },
          ],
        },
        data: { isCompleted: true },
      });

      // 5. Audit log
      await tx.auditLog?.create?.({
        data: {
          customerId: numericId,
          userId: actorId || undefined,
          userName: actorName,
          userRole: 'SUPER_ADMIN',
          source: 'ADMIN_PANEL',
          action: 'DELETE',
          module: 'CUSTOMERS',
          description: `Customer ${numericId} (${existing.name}) soft-deleted and moved to Recycle Bin. Reason: ${deletionReason}`,
          entityType: 'Customer',
          entityId: String(numericId),
          method: 'DELETE',
          details: {
            mode: 'SOFT_DELETE',
            reason: deletionReason,
            customerName: existing.name,
            leadId: existing.leadId ?? null,
          },
        },
      });

      return softDeleted;
    });

    this.logger.log(`[CUSTOMER_SOFT_DELETE] Customer #${numericId} moved to Recycle Bin.`);
    return this.serializeBigInt({
      ...updated,
      deletionStatus: 'SOFT_DELETED',
      deletionReason,
    });
  }

  /**
   * List soft-deleted customers in the Recycle Bin with search, date filters, and pagination.
   */
  async getRecycleBin(
    query: {
      page?: number;
      limit?: number;
      search?: string;
      fromDate?: string;
      toDate?: string;
    },
    user?: any,
  ) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException('Only authorized Admin or Super Admin can view the Customer Recycle Bin.');
    }

    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query?.limit) || 20));
    const skip = (page - 1) * limit;

    const where: any = {
      AND: [
        {
          OR: [{ isDeleted: true }, { deletedAt: { not: null } }],
        },
        { permanentlyDeletedAt: null },
      ],
    };

    // Tenant isolation for non-Super-Admin users
    if (!isUserSuperAdmin(user) && user?.customerId) {
      where.AND.push({ id: Number(user.customerId) });
    }

    if (query?.search && query.search.trim()) {
      const s = query.search.trim();
      const numericPart = s.replace(/^QB-CUST-/i, '').trim();
      const parsedId = /^\d+$/.test(numericPart) ? Number(numericPart) : null;
      where.AND.push({
        OR: [
          { name: { contains: s, mode: 'insensitive' } },
          { companyName: { contains: s, mode: 'insensitive' } },
          { phone: { contains: s, mode: 'insensitive' } },
          { email: { contains: s, mode: 'insensitive' } },
          ...(parsedId && Number.isInteger(parsedId) ? [{ id: parsedId }] : []),
        ],
      });
    }

    if (query?.fromDate || query?.toDate) {
      const dateFilter: any = {};
      if (query.fromDate) {
        const d = new Date(query.fromDate);
        if (!Number.isNaN(d.getTime())) dateFilter.gte = d;
      }
      if (query.toDate) {
        const d = new Date(query.toDate);
        if (!Number.isNaN(d.getTime())) {
          d.setHours(23, 59, 59, 999);
          dateFilter.lte = d;
        }
      }
      if (Object.keys(dateFilter).length > 0) {
        where.AND.push({ deletedAt: dateFilter });
      }
    }

    const [rows, total] = await Promise.all([
      this.prisma.customer.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ deletedAt: 'desc' }, { updatedAt: 'desc' }],
        include: {
          assignedEmployeeRel: {
            select: { id: true, firstName: true, lastName: true, email: true },
          },
          assignedTeam: {
            select: { id: true, name: true },
          },
          subscriptions: {
            where: { deletedAt: null },
            orderBy: { createdAt: 'desc' },
            take: 1,
            include: { plan: { select: { id: true, name: true, code: true } } },
          },
        },
      }),
      this.prisma.customer.count({ where }),
    ]);

    const data = rows.map((c: any) => {
      const latestSub = c.subscriptions?.[0] || null;
      const empName = c.assignedEmployeeRel
        ? [c.assignedEmployeeRel.firstName, c.assignedEmployeeRel.lastName].filter(Boolean).join(' ').trim()
        : c.assignedEmployee || null;
      return this.serializeBigInt({
        id: c.id,
        customerCode: `QB-CUST-${String(c.id).padStart(4, '0')}`,
        name: c.name,
        companyName: c.companyName,
        phone: c.phone,
        email: c.email,
        assignedEmployeeId: c.assignedEmployeeId,
        assignedEmployeeName: empName,
        assignedTeamId: c.assignedTeamId,
        assignedTeamName: c.assignedTeam?.name || null,
        planName: latestSub?.plan?.name || null,
        subscriptionStatus: latestSub?.status || null,
        deletedAt: c.deletedAt,
        deletedById: c.deletedById,
        deletedByName: c.deletedByName || null,
        deletionReason: c.deletionReason || null,
        isDeleted: Boolean(c.isDeleted || c.deletedAt),
        isActive: c.isActive,
      });
    });

    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  /**
   * Restore a soft-deleted customer from the Recycle Bin.
   * Preserves original Customer ID, payments, invoices, and communication history.
   * Does NOT automatically reactivate old cancelled subscriptions or recreate old calendar tasks.
   */
  async restoreCustomer(id: number | string, user?: any) {
    if (!isUserSuperAdmin(user)) {
      throw new ForbiddenException('Only Super Admin can restore deleted customers.');
    }

    const numericId = this.parseCustomerId(id);
    const existing = await this.prisma.customer.findUnique({
      where: { id: numericId },
    });

    if (!existing || existing.permanentlyDeletedAt) {
      throw new NotFoundException(`Customer #${id} not found.`);
    }
    if (!existing.isDeleted && !existing.deletedAt) {
      throw new BadRequestException(`Customer #${id} is not deleted.`);
    }
    // An approved account-deletion request is mid-flight: restoring would re-enable logins.
    const pendingDeletion = await this.prisma.customerDeletionRequest?.findFirst?.({
      where: { customerId: numericId, status: { in: ['APPROVED', 'PROCESSING', 'FAILED'] } },
      select: { id: true },
    });
    if (pendingDeletion) {
      throw new BadRequestException(`Customer #${id} has an approved account-deletion request (#${pendingDeletion.id}) and cannot be restored.`);
    }

    const actorName =
      [user?.firstName, user?.lastName].filter(Boolean).join(' ') ||
      user?.name ||
      user?.email ||
      'Super Admin';
    const actorId = Number(user?.id) || null;

    const restored = await this.prisma.$transaction(async (tx) => {
      const updatedCustomer = await tx.customer.update({
        where: { id: numericId },
        data: {
          isDeleted: false,
          deletedAt: null,
          isActive: true,
          deletedById: null,
          deletedByName: null,
          deletionReason: null,
        },
      });

      // Re-enable login only for verified customer users (following account activation policy)
      await tx.user?.updateMany?.({
        where: { customerId: numericId, isVerified: true },
        data: { deletedAt: null, isActive: true },
      });
      await tx.user?.updateMany?.({
        where: { customerId: numericId, isVerified: false },
        data: { deletedAt: null, isActive: false },
      });

      await tx.auditLog?.create?.({
        data: {
          customerId: numericId,
          userId: actorId || undefined,
          userName: actorName,
          userRole: 'SUPER_ADMIN',
          source: 'ADMIN_PANEL',
          action: 'RESTORE',
          module: 'CUSTOMERS',
          description: `Customer ${numericId} (${existing.name}) restored from Recycle Bin by ${actorName}.`,
          entityType: 'Customer',
          entityId: String(numericId),
          method: 'POST',
          details: {
            customerName: existing.name,
            previousDeletionReason: existing.deletionReason || null,
          },
        },
      });

      return updatedCustomer;
    });

    this.logger.log(`[CUSTOMER_RESTORE] Customer #${numericId} restored from Recycle Bin.`);
    return this.serializeBigInt({
      success: true,
      customer: restored,
      message: `Customer "${existing.name}" restored successfully.`,
    });
  }

  /**
   * PERMANENT delete (Super Admin only).
   * Preserves required financial & legal retention records (PaymentHistory, Invoice,
   * SubscriptionInstallment, Commission, AuditLog). Anonymizes customer PII when financial
   * records exist, or removes the customer row when no financial records exist.
   */
  async permanentDeleteCustomer(
    id: number | string,
    user?: any,
    reason?: string,
    options?: { requireSoftDeleted?: boolean; confirm?: boolean; confirmation?: string },
  ) {
    if (!canDeleteCustomers(user)) {
      throw new ForbiddenException('Only Super Admin can permanently delete customers.');
    }
    const isConfirmed =
      options?.confirm === true ||
      String(options?.confirmation || '').trim().toUpperCase() === 'HARD DELETE';
    if (!isConfirmed) {
      throw new BadRequestException('Explicit confirmation (confirm: true) is required for permanent deletion.');
    }
    const deletionReason = String(reason || '').trim();
    if (!deletionReason) {
      throw new BadRequestException('A permanent deletion reason is required.');
    }

    const numericId = this.parseCustomerId(id);
    const existing = await this.prisma.customer.findUnique({
      where: { id: numericId },
    });

    if (!existing) {
      throw new NotFoundException(`Customer #${id} not found.`);
    }

    if (options?.requireSoftDeleted && !existing.isDeleted && !existing.deletedAt) {
      throw new BadRequestException(
        `Customer #${numericId} is active and cannot be permanently deleted. Soft-delete it to the Recycle Bin first.`,
      );
    }

    const now = new Date();
    const actorName =
      [user?.firstName, user?.lastName].filter(Boolean).join(' ') ||
      user?.name ||
      user?.email ||
      'Super Admin';
    const actorId = Number(user?.id) || null;

    const [paymentCount, invoiceCount, installmentCount, commissionCount] = await Promise.all([
      this.prisma.paymentHistory?.count ? this.prisma.paymentHistory.count({ where: { customerId: numericId } }) : 0,
      this.prisma.invoice?.count ? this.prisma.invoice.count({ where: { customerId: numericId } }) : 0,
      this.prisma.subscriptionInstallment?.count ? this.prisma.subscriptionInstallment.count({ where: { customerId: numericId } }) : 0,
      this.prisma.commission?.count ? this.prisma.commission.count({ where: { customerId: numericId } }) : 0,
    ]);

    const hasFinancialRecords =
      Number(paymentCount) > 0 ||
      Number(invoiceCount) > 0 ||
      Number(installmentCount) > 0 ||
      Number(commissionCount) > 0;

    let linkedLeadsDeleted = 0;
    let posProposalsDeleted = 0;
    let subscriptionsDeleted = 0;
    let schedulesDeleted = 0;
    let paidInstallmentsRetained = 0;

    await this.prisma.$transaction(async (tx) => {
      // 0. Permanently hard-delete the CRM lead explicitly linked via Customer.leadId.
      if (existing.leadId) {
        // Data Capture record that produced this lead keeps its data but becomes LEAD_DELETED.
        await markCapturesLeadDeleted(tx, [existing.leadId], actorFromUser(user), now, 'CUSTOMER_DELETE');
        const leadProposalRes = await tx.posProposal?.deleteMany?.({
          where: { leadId: existing.leadId },
        });
        posProposalsDeleted += Number(leadProposalRes?.count ?? 0);
        await tx.quotation?.updateMany?.({ where: { leadId: existing.leadId }, data: { leadId: null } });
        await tx.commission?.updateMany?.({ where: { leadId: existing.leadId }, data: { leadId: null } });
        await tx.invoice?.updateMany?.({ where: { leadId: existing.leadId }, data: { leadId: null } });
        await tx.whatsAppConversation?.updateMany?.({ where: { linkedLeadId: existing.leadId }, data: { linkedLeadId: null } });
        await tx.emailLog?.updateMany?.({ where: { leadId: existing.leadId }, data: { leadId: null } });
        await tx.visitPhoto?.deleteMany?.({ where: { leadId: existing.leadId } });
        await tx.visit?.deleteMany?.({ where: { leadId: existing.leadId } });
        await tx.leadNote?.deleteMany?.({ where: { leadId: existing.leadId } });
        await tx.leadActivityTimeline?.deleteMany?.({ where: { leadId: existing.leadId } });
        await tx.leadReminder?.deleteMany?.({ where: { leadId: existing.leadId } });
        await tx.leadStatusHistory?.deleteMany?.({ where: { leadId: existing.leadId } });
        await tx.leadSocialProfile?.deleteMany?.({ where: { leadId: existing.leadId } });
        await tx.leadImage?.deleteMany?.({ where: { leadId: existing.leadId } });
        await tx.employeeLeadFavourite?.deleteMany?.({ where: { leadId: existing.leadId } });
        await tx.leadPlanProposal?.deleteMany?.({ where: { leadId: existing.leadId } });
        await tx.sendDetailsDelivery?.deleteMany?.({ where: { leadId: existing.leadId } });
        await tx.leadStageWhatsAppDelivery?.deleteMany?.({ where: { leadId: existing.leadId } });
        await tx.leadStageEmailDelivery?.deleteMany?.({ where: { leadId: existing.leadId } });

        // Unlink first so the FK never blocks, then permanently remove the lead row.
        await tx.customer.update({ where: { id: numericId }, data: { leadId: null } });
        const r = await tx.lead.deleteMany({ where: { id: existing.leadId } });
        linkedLeadsDeleted = r.count;
      }

      // 1. Revoke & delete auth credentials, sessions, and tokens
      await tx.userRole?.deleteMany?.({ where: { user: { customerId: numericId } } });
      await tx.userDeviceToken?.deleteMany?.({ where: { user: { customerId: numericId } } });
      await tx.refreshToken?.deleteMany?.({ where: { user: { customerId: numericId } } });
      await tx.session?.deleteMany?.({ where: { user: { customerId: numericId } } });
      await tx.user?.deleteMany?.({ where: { customerId: numericId } });

      // 2. Clean up non-financial operational, schedule, proposal & subscription records
      const custProposalRes = await tx.posProposal?.deleteMany?.({
        where: { linkedCustomerId: numericId },
      });
      posProposalsDeleted += Number(custProposalRes?.count ?? 0);

      const schedRes = await tx.monthlySchedule?.deleteMany?.({ where: { customerId: numericId } });
      schedulesDeleted = Number(schedRes?.count ?? 0);

      await tx.customPlanOrder?.deleteMany?.({ where: { customerId: numericId } });

      // Remove pending/unpaid/cancelled installments; preserve PAID installments detached from customer/subscription
      await tx.subscriptionInstallment?.deleteMany?.({
        where: {
          customerId: numericId,
          status: { in: ['PENDING', 'OVERDUE', 'CANCELLED'] },
        },
      });
      const paidInstRes = await tx.subscriptionInstallment?.updateMany?.({
        where: { customerId: numericId },
        data: { customerId: null, subscriptionId: null },
      });
      paidInstallmentsRetained = Number(paidInstRes?.count ?? 0);

      const subRes = await tx.customerSubscription?.deleteMany?.({ where: { customerId: numericId } });
      subscriptionsDeleted = Number(subRes?.count ?? 0);

      await tx.workTask?.deleteMany?.({ where: { work: { customerId: numericId } } });
      await tx.work?.deleteMany?.({ where: { customerId: numericId } });
      await tx.taskReview?.deleteMany?.({ where: { task: { customerId: numericId } } });
      await tx.taskProof?.deleteMany?.({ where: { task: { customerId: numericId } } });
      await tx.taskHistory?.deleteMany?.({ where: { task: { customerId: numericId } } });
      await tx.task?.deleteMany?.({ where: { customerId: numericId } });
      await tx.visit?.deleteMany?.({ where: { customerId: numericId } });
      await tx.notification?.deleteMany?.({ where: { customerId: numericId } });
      await tx.whatsAppConversation?.updateMany?.({
        where: { linkedCustomerId: numericId },
        data: { linkedCustomerId: null },
      });

      // 3. Detach retained financial & audit records before permanently deleting the Customer row
      await tx.invoice?.updateMany?.({
        where: { customerId: numericId },
        data: { customerId: null, contactId: null, leadId: null },
      });
      await tx.paymentHistory?.updateMany?.({
        where: { customerId: numericId },
        data: { customerId: null, subscriptionId: null },
      });
      await tx.commission?.updateMany?.({
        where: { customerId: numericId },
        data: { customerId: null, leadId: null },
      });
      await tx.auditLog?.updateMany?.({
        where: { customerId: numericId },
        data: { customerId: null },
      });

      // 4. Permanently delete the Customer row from the database (no tombstone / soft-delete substitute)
      await tx.customer.delete({ where: { id: numericId } });

      // 5. Record independent deletion audit log + general AuditLog
      await tx.deletionAuditLog?.create?.({
        data: {
          deletedRecordId: numericId,
          recordType: 'CUSTOMER',
          previousName: existing.companyName || existing.name,
          referenceId: existing.email || existing.phone || (existing.leadId ? `Lead #${existing.leadId}` : null),
          deletedById: actorId,
          deletedByName: actorName,
          deletedAt: now,
          reason: deletionReason,
          relatedCounts: {
            linkedLeadsDeleted,
            posProposalsDeleted,
            subscriptionsDeleted,
            schedulesDeleted,
            invoicesRetained: invoiceCount,
            paymentsRetained: paymentCount,
            commissionsRetained: commissionCount,
            paidInstallmentsRetained,
          },
        },
      });

      await tx.auditLog?.create?.({
        data: {
          userId: actorId || undefined,
          userName: actorName,
          userRole: 'SUPER_ADMIN',
          source: 'ADMIN_PANEL',
          action: 'PERMANENT_DELETE',
          module: 'CUSTOMERS',
          description: `Customer ${numericId} (${existing.companyName || existing.name}) permanently deleted by ${actorName}. Linked leads deleted: ${linkedLeadsDeleted}. Reason: ${deletionReason}`,
          entityType: 'Customer',
          entityId: String(numericId),
          method: 'DELETE',
          details: {
            reason: deletionReason,
            customerName: existing.name,
            companyName: existing.companyName ?? null,
            preservedFinancialRecords: hasFinancialRecords,
            leadId: existing.leadId ?? null,
            linkedLeadsDeleted,
            posProposalsDeleted,
            subscriptionsDeleted,
            schedulesDeleted,
            paymentCount,
            invoiceCount,
            installmentCount,
            commissionCount,
          },
        },
      });
    });

    this.logger.log(
      `[CUSTOMER_PERMANENT_DELETE] Customer #${numericId} permanently deleted from database (preservedFinancialRecords=${hasFinancialRecords}).`,
    );
    return {
      success: true,
      deletionStatus: 'PERMANENTLY_DELETED',
      preservedFinancialRecords: hasFinancialRecords,
      linkedLeadsDeleted,
      posProposalsDeleted,
      subscriptionsDeleted,
      schedulesDeleted,
      deletionReason,
    };
  }

  /**
   * Admin "Delete Customer": permanent hard delete of the customer (financial/audit records retained)
   * together with its explicitly linked CRM lead. Super Admin only.
   */
  async deleteCustomerPermanently(
    id: number | string,
    user?: any,
    reason?: string,
    options?: { confirm?: boolean; confirmation?: string },
  ) {
    return this.permanentDeleteCustomer(id, user, reason, {
      requireSoftDeleted: false,
      confirm: options?.confirm,
      confirmation: options?.confirmation,
    });
  }

  async bulkDeleteCustomersPermanently(
    ids: Array<number | string>,
    user?: any,
    reason?: string,
    options?: { confirm?: boolean; confirmation?: string },
  ) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new BadRequestException('At least one customer ID is required.');
    }
    if (!canDeleteCustomers(user)) {
      throw new ForbiddenException('Only Super Admin can permanently delete customers.');
    }
    const numericIds = Array.from(new Set(ids.map((i) => this.parseCustomerId(i))));
    const results: any[] = [];
    for (const cid of numericIds) {
      results.push({ id: cid, ...(await this.deleteCustomerPermanently(cid, user, reason, options)) });
    }
    return { success: true, archivedCount: results.length, deletedCount: results.length, results };
  }

  /**
   * BULK PERMANENT delete (Super Admin only).
   * Verifies each customer is currently soft-deleted in the Recycle Bin,
   * deduplicates IDs, executes each deletion in its own transaction according to
   * retention policy, and returns individual success/failure results.
   */
  async bulkPermanentDeleteCustomers(
    ids: Array<number | string>,
    user?: any,
    reason?: string,
    options?: { confirm?: boolean; confirmation?: string },
  ) {
    if (!isUserSuperAdmin(user)) {
      throw new ForbiddenException('Only Super Admin can permanently delete customers.');
    }

    const isConfirmed =
      options?.confirm === true ||
      String(options?.confirmation || '').trim().toUpperCase() === 'HARD DELETE';
    if (!isConfirmed) {
      throw new BadRequestException('Explicit confirmation (confirm: true) is required for permanent deletion.');
    }

    if (!Array.isArray(ids) || ids.length === 0) {
      throw new BadRequestException('At least one customer ID is required for bulk permanent deletion.');
    }

    const deletionReason =
      String(reason || '').trim() || 'Bulk permanent deletion from Customer Recycle Bin';

    const seenIds = new Set<number>();
    const results: Array<{
      id: number | string;
      success: boolean;
      status: 'PERMANENTLY_DELETED' | 'FAILED';
      preservedFinancialRecords?: boolean;
      reason?: string;
    }> = [];
    const deletedIds: number[] = [];

    for (const rawId of ids) {
      let numericId: number;
      try {
        numericId = this.parseCustomerId(rawId);
      } catch (err: any) {
        results.push({
          id: rawId,
          success: false,
          status: 'FAILED',
          reason: err?.message || `Invalid customer ID: ${rawId}`,
        });
        continue;
      }

      if (seenIds.has(numericId)) {
        continue; // Prevent duplicate deletion requests for the same ID
      }
      seenIds.add(numericId);

      try {
        const res = await this.permanentDeleteCustomer(numericId, user, deletionReason, {
          requireSoftDeleted: true,
          confirm: options?.confirm,
          confirmation: options?.confirmation,
        });
        deletedIds.push(numericId);
        results.push({
          id: numericId,
          success: true,
          status: 'PERMANENTLY_DELETED',
          preservedFinancialRecords: Boolean(res?.preservedFinancialRecords),
        });
      } catch (err: any) {
        const errMessage =
          err?.code === 'P2003'
            ? `Customer #${numericId} has dependent records that block permanent deletion.`
            : err?.message || `Failed to permanently delete customer #${numericId}.`;
        results.push({
          id: numericId,
          success: false,
          status: 'FAILED',
          reason: errMessage,
        });
      }
    }

    const deletedCount = deletedIds.length;
    const failedCount = results.filter((r) => !r.success).length;

    this.logger.log(
      `[CUSTOMER_BULK_PERMANENT_DELETE] requested=${ids.length}, unique=${seenIds.size}, deleted=${deletedCount}, failed=${failedCount}`,
    );

    return {
      success: deletedCount > 0 && failedCount === 0,
      partialSuccess: deletedCount > 0 && failedCount > 0,
      totalRequested: results.length,
      deletedCount,
      failedCount,
      deletedIds,
      results,
    };
  }

  /**
   * Get live summary of customer data that would be reset
   */
  async getResetSummary(id: number | string, user?: any) {
    const numericId = this.parseCustomerId(id);
    const customer = await this.prisma.customer.findUnique({
      where: { id: numericId },
      select: {
        id: true,
        name: true,
        companyName: true,
        email: true,
        isActive: true,
      },
    });

    if (!customer) {
      throw new NotFoundException(`Customer #${id} not found.`);
    }

    // Tenant Isolation Check
    if (user && !isUserSuperAdmin(user)) {
      const callerCustomerId = Number(user.customerId);
      if (!callerCustomerId || callerCustomerId !== numericId) {
        throw new ForbiddenException('You do not have permission to view data for this customer.');
      }
    }

    const [
      leadsCount,
      contactsCount,
      companiesCount,
      dealsCount,
      tasksCount,
      visitsCount,
      quotationsCount,
      invoicesCount,
      paymentsCount,
      installmentsCount,
      dataCapturePlacesCount,
      dataCaptureJobsCount,
      worksCount,
      monthlySchedulesCount,
      ticketsCount,
      notificationsCount,
      attendancesCount,
      breaksCount,
      leavesCount,
      remotesCount,
      locationsCount,
      payrollsCount,
      slipsCount,
      claimsCount,
      loansCount,
      marketingCount,
      socialCount,
      aiGenerationsCount,
      bookingsCount,
      // Protected Master data
      employeesCount,
      departmentsCount,
      designationsCount,
      usersCount,
      subscriptionsCount,
    ] = await Promise.all([
      this.prisma.lead.count({ where: { customerId: numericId } }),
      this.prisma.contact.count({ where: { customerId: numericId } }),
      this.prisma.company.count({ where: { customerId: numericId } }),
      this.prisma.deal.count({ where: { customerId: numericId } }),
      this.prisma.task.count({ where: { customerId: numericId } }),
      this.prisma.visit.count({ where: { customerId: numericId } }),
      this.prisma.quotation.count({ where: { customerId: numericId } }),
      this.prisma.invoice.count({ where: { customerId: numericId } }),
      this.prisma.paymentHistory.count({ where: { customerId: numericId } }),
      this.prisma.subscriptionInstallment?.count
        ? this.prisma.subscriptionInstallment.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.dataCapturePlace?.count
        ? this.prisma.dataCapturePlace.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.dataCaptureJob?.count
        ? this.prisma.dataCaptureJob.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.work?.count
        ? this.prisma.work.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.monthlySchedule?.count
        ? this.prisma.monthlySchedule.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.supportTicket?.count
        ? this.prisma.supportTicket.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.notification?.count
        ? this.prisma.notification.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.attendance?.count
        ? this.prisma.attendance.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.attendanceBreak?.count
        ? this.prisma.attendanceBreak.count({ where: { attendance: { customerId: numericId } } })
        : Promise.resolve(0),
      this.prisma.leaveRequest?.count
        ? this.prisma.leaveRequest.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.remoteRequest?.count
        ? this.prisma.remoteRequest.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.employeeLocation?.count
        ? this.prisma.employeeLocation.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.payroll?.count
        ? this.prisma.payroll.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.salarySlip?.count
        ? this.prisma.salarySlip.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.employeeClaim?.count
        ? this.prisma.employeeClaim.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      this.prisma.employeeLoan?.count
        ? this.prisma.employeeLoan.count({ where: { customerId: numericId } })
        : Promise.resolve(0),
      // Marketing & Campaigns
      this.prisma.marketingBanner?.count
        ? this.prisma.marketingBanner.count({ where: { customerId: numericId } })
            .then(async (banners) => {
              const videos = this.prisma.marketingVideo?.count ? await this.prisma.marketingVideo.count({ where: { customerId: numericId } }) : 0;
              const trending = this.prisma.trendingContent?.count ? await this.prisma.trendingContent.count({ where: { customerId: numericId } }) : 0;
              return banners + videos + trending;
            })
            .catch(() => 0)
        : Promise.resolve(0),
      // Social Media
      this.prisma.socialPublish?.count
        ? this.prisma.socialPublish.count({ where: { customerId: numericId } })
            .then(async (publishes) => {
              const accounts = this.prisma.socialAccount?.count ? await this.prisma.socialAccount.count({ where: { customerId: numericId } }) : 0;
              return publishes + accounts;
            })
            .catch(() => 0)
        : Promise.resolve(0),
      // AI Studio
      this.prisma.aiGeneration?.count
        ? this.prisma.aiGeneration.count({ where: { customerId: numericId } }).catch(() => 0)
        : Promise.resolve(0),
      // Influencer Bookings
      this.prisma.influencerBooking?.count
        ? this.prisma.influencerBooking.count({ where: { customerId: numericId } }).catch(() => 0)
        : Promise.resolve(0),
      // Protected Master data
      this.prisma.employee.count({ where: { customerId: numericId } }),
      this.prisma.department.count({ where: { customerId: numericId } }),
      this.prisma.designation.count({ where: { customerId: numericId } }),
      this.prisma.user.count({ where: { customerId: numericId } }),
      this.prisma.customerSubscription.count({ where: { customerId: numericId } }),
    ]);

    const totalRecordsToReset =
      leadsCount +
      contactsCount +
      companiesCount +
      dealsCount +
      tasksCount +
      visitsCount +
      quotationsCount +
      invoicesCount +
      paymentsCount +
      installmentsCount +
      dataCapturePlacesCount +
      dataCaptureJobsCount +
      worksCount +
      monthlySchedulesCount +
      ticketsCount +
      notificationsCount +
      attendancesCount +
      breaksCount +
      leavesCount +
      remotesCount +
      locationsCount +
      payrollsCount +
      slipsCount +
      claimsCount +
      loansCount +
      marketingCount +
      socialCount +
      aiGenerationsCount +
      bookingsCount;

    return {
      customer: {
        id: customer.id,
        name: customer.name,
        companyName: customer.companyName,
        displayName: customer.companyName || customer.name,
      },
      summary: {
        crm: {
          leads: leadsCount,
          contacts: contactsCount,
          companies: companiesCount,
          deals: dealsCount,
          tasks: tasksCount,
          visits: visitsCount,
          quotations: quotationsCount,
          total: leadsCount + contactsCount + companiesCount + dealsCount + tasksCount + visitsCount + quotationsCount,
        },
        billing: {
          invoices: invoicesCount,
          payments: paymentsCount,
          installments: installmentsCount,
          total: invoicesCount + paymentsCount + installmentsCount,
        },
        dataCapture: {
          places: dataCapturePlacesCount,
          jobs: dataCaptureJobsCount,
          total: dataCapturePlacesCount + dataCaptureJobsCount,
        },
        marketing: {
          campaigns: marketingCount,
          social: socialCount,
          total: marketingCount + socialCount,
        },
        aiStudio: {
          generations: aiGenerationsCount,
          total: aiGenerationsCount,
        },
        bookings: {
          influencerBookings: bookingsCount,
          total: bookingsCount,
        },
        operations: {
          works: worksCount,
          schedules: monthlySchedulesCount,
          tickets: ticketsCount,
          notifications: notificationsCount,
          attendances: attendancesCount,
          breaks: breaksCount,
          leaves: leavesCount,
          remotes: remotesCount,
          locations: locationsCount,
          payrolls: payrollsCount,
          salarySlips: slipsCount,
          claims: claimsCount,
          loans: loansCount,
          total:
            worksCount +
            monthlySchedulesCount +
            ticketsCount +
            notificationsCount +
            attendancesCount +
            breaksCount +
            leavesCount +
            remotesCount +
            locationsCount +
            payrollsCount +
            slipsCount +
            claimsCount +
            loansCount,
        },
        totalRecords: totalRecordsToReset,
      },
      masterDataPreserved: {
        employees: employeesCount,
        departments: departmentsCount,
        designations: designationsCount,
        users: usersCount,
        subscriptions: subscriptionsCount,
        accountRemains: true,
      },
    };
  }

  /**
   * Reset all customer business and transactional data within a Prisma transaction
   * - Scoped exclusively to the target customerId
   * - Enforces tenant isolation (Super Admin or authorized tenant admin)
   * - Requires typing exact customer name or company name for confirmation
   * - Preserves customer account, login accounts, and master configuration
   */
  async resetCustomerData(id: number | string, user?: any, dto?: ResetCustomerDataDto) {
    const numericId = this.parseCustomerId(id);
    const existing = await this.prisma.customer.findUnique({
      where: { id: numericId },
    });

    if (!existing) {
      throw new NotFoundException(`Customer #${id} not found.`);
    }

    // 1. Tenant Isolation & Authorization Check
    if (user && !isUserSuperAdmin(user)) {
      if (!isUserAdminOrStaff(user)) {
        throw new ForbiddenException('Only administrators can perform customer data resets.');
      }
      const callerCustomerId = Number(user.customerId);
      if (!callerCustomerId || callerCustomerId !== numericId) {
        throw new ForbiddenException('Cross-tenant data reset forbidden. You can only reset your own organization.');
      }
    }

    // 2. Strong Confirmation Check
    const confirmation = (dto?.confirmation || '').trim().toLowerCase();
    const primaryName = existing.name.trim().toLowerCase();
    const compName = (existing.companyName || '').trim().toLowerCase();
    const allowed = [primaryName, 'reset all data'];
    if (compName) allowed.push(compName);

    if (!allowed.includes(confirmation)) {
      const displayName = existing.companyName || existing.name;
      throw new BadRequestException(
        `Confirmation mismatch. You must type "${displayName}" to confirm customer data reset.`,
      );
    }

    // NOTE: preserveSubscriptions flag is intentionally ignored.
    // Subscription/plan state is ALWAYS fully reset — keeping subscriptions would
    // leave the customer appearing active in the Plans screen, Profile, and Admin panel.
    // The DTO field is retained for backward compatibility but has no effect.
    const preserveInvoices = dto?.preserveInvoices === true;

    // 3. Atomic Prisma Transaction with Foreign Key Order
    const resetResult = await this.prisma.$transaction(async (tx) => {
      const cnt = (res: any) => (res && typeof res.count === 'number' ? res.count : 0);

      // Step A: Dependent leaf child tables without direct customerId
      if (tx.leadActivityTimeline?.deleteMany) await tx.leadActivityTimeline.deleteMany({ where: { lead: { customerId: numericId } } });
      if (tx.leadNote?.deleteMany) await tx.leadNote.deleteMany({ where: { lead: { customerId: numericId } } });
      if (tx.leadReminder?.deleteMany) await tx.leadReminder.deleteMany({ where: { lead: { customerId: numericId } } });
      if (tx.leadStatusHistory?.deleteMany) await tx.leadStatusHistory.deleteMany({ where: { lead: { customerId: numericId } } });
      if (tx.communicationHistory?.deleteMany) await tx.communicationHistory.deleteMany({ where: { contact: { customerId: numericId } } });
      if (tx.taskReview?.deleteMany) await tx.taskReview.deleteMany({ where: { task: { customerId: numericId } } });
      if (tx.taskProof?.deleteMany) await tx.taskProof.deleteMany({ where: { task: { customerId: numericId } } });
      if (tx.taskHistory?.deleteMany) await tx.taskHistory.deleteMany({ where: { task: { customerId: numericId } } });
      if (tx.quotationItem?.deleteMany) await tx.quotationItem.deleteMany({ where: { quotation: { customerId: numericId } } });
      if (tx.workTask?.deleteMany) await tx.workTask.deleteMany({ where: { work: { customerId: numericId } } });
      if (tx.ticketComment?.deleteMany) await tx.ticketComment.deleteMany({ where: { ticket: { customerId: numericId } } });
      if (tx.attendanceBreak?.deleteMany) await tx.attendanceBreak.deleteMany({ where: { attendance: { customerId: numericId } } });
      if (tx.aiGenerationAsset?.deleteMany) await tx.aiGenerationAsset.deleteMany({ where: { generation: { customerId: numericId } } });

      // Step B: Marketing, Campaigns & Social Media
      const videoViews = tx.customerMarketingVideoView?.deleteMany ? await tx.customerMarketingVideoView.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const videos = tx.marketingVideo?.deleteMany ? await tx.marketingVideo.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const banners = tx.marketingBanner?.deleteMany ? await tx.marketingBanner.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const trending = tx.trendingContent?.deleteMany ? await tx.trendingContent.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const socialPublishes = tx.socialPublish?.deleteMany ? await tx.socialPublish.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const socialAccounts = tx.socialAccount?.deleteMany ? await tx.socialAccount.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const socialHandlers = tx.socialMediaHandler?.deleteMany ? await tx.socialMediaHandler.deleteMany({ where: { customerId: numericId } }) : { count: 0 };

      // Step C: AI Studio
      const aiGens = tx.aiGeneration?.deleteMany ? await tx.aiGeneration.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const aiTxns = tx.aiCreditTransaction?.deleteMany ? await tx.aiCreditTransaction.deleteMany({ where: { customerId: numericId } }) : { count: 0 };

      // Step D: Influencer Bookings & Reviews
      const bookingPayments = tx.influencerBookingPayment?.deleteMany ? await tx.influencerBookingPayment.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const reviews = tx.influencerReview?.deleteMany ? await tx.influencerReview.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const bookings = tx.influencerBooking?.deleteMany ? await tx.influencerBooking.deleteMany({ where: { customerId: numericId } }) : { count: 0 };

      // Step E: Calendar / Schedules, Works, Work Access & Limits
      const schedules = tx.monthlySchedule?.deleteMany ? await tx.monthlySchedule.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const workAccess = tx.workAccessRequest?.deleteMany ? await tx.workAccessRequest.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      if (tx.roleWorkPermission?.deleteMany) await tx.roleWorkPermission.deleteMany({ where: { customerId: numericId } });
      if (tx.employeeModuleOverride?.deleteMany) await tx.employeeModuleOverride.deleteMany({ where: { customerId: numericId } });
      if (tx.employeeLeadLimit?.deleteMany) await tx.employeeLeadLimit.deleteMany({ where: { customerId: numericId } });
      if (tx.roleLeadLimit?.deleteMany) await tx.roleLeadLimit.deleteMany({ where: { customerId: numericId } });
      const works = tx.work?.deleteMany ? await tx.work.deleteMany({ where: { customerId: numericId } }) : { count: 0 };

      // Step F: Billing items & invoices (if not preserved)
      let deletedInvoices = 0;
      let deletedPayments = 0;
      let deletedInstallments = 0;
      if (!preserveInvoices) {
        if (tx.invoiceItem?.deleteMany) await tx.invoiceItem.deleteMany({ where: { invoice: { customerId: numericId } } });
        const invRes = tx.invoice?.deleteMany ? await tx.invoice.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
        const payRes = tx.paymentHistory?.deleteMany ? await tx.paymentHistory.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
        const instRes = tx.subscriptionInstallment?.deleteMany ? await tx.subscriptionInstallment.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
        if (tx.customPlanOrder?.deleteMany) await tx.customPlanOrder.deleteMany({ where: { customerId: numericId } });
        deletedInvoices = cnt(invRes);
        deletedPayments = cnt(payRes);
        deletedInstallments = cnt(instRes);
      }

      // Step G: CRM parent tables
      const quotations = tx.quotation?.deleteMany ? await tx.quotation.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const visits = tx.visit?.deleteMany ? await tx.visit.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const tasks = tx.task?.deleteMany ? await tx.task.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const deals = tx.deal?.deleteMany ? await tx.deal.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const leads = tx.lead?.deleteMany ? await tx.lead.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const contacts = tx.contact?.deleteMany ? await tx.contact.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const companies = tx.company?.deleteMany ? await tx.company.deleteMany({ where: { customerId: numericId } }) : { count: 0 };

      // Step H: Data Capture
      const dcPlaces = tx.dataCapturePlace?.deleteMany ? await tx.dataCapturePlace.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const dcJobs = tx.dataCaptureJob?.deleteMany ? await tx.dataCaptureJob.deleteMany({ where: { customerId: numericId } }) : { count: 0 };

      // Step I: Operations & HR Transactional
      const tickets = tx.supportTicket?.deleteMany ? await tx.supportTicket.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const notifications = tx.notification?.deleteMany ? await tx.notification.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const locations = tx.employeeLocation?.deleteMany ? await tx.employeeLocation.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      if (tx.locationTrackingSetting?.deleteMany) await tx.locationTrackingSetting.deleteMany({ where: { customerId: numericId } });
      const attendances = tx.attendance?.deleteMany ? await tx.attendance.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const leaves = tx.leaveRequest?.deleteMany ? await tx.leaveRequest.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      if (tx.leaveAdjustmentHistory?.deleteMany) await tx.leaveAdjustmentHistory.deleteMany({ where: { customerId: numericId } });
      if (tx.employeeLeaveBalance?.deleteMany) await tx.employeeLeaveBalance.deleteMany({ where: { customerId: numericId } });
      const remotes = tx.remoteRequest?.deleteMany ? await tx.remoteRequest.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const slips = tx.salarySlip?.deleteMany ? await tx.salarySlip.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const payrollItems = tx.payrollItem?.deleteMany ? await tx.payrollItem.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const payrolls = tx.payroll?.deleteMany ? await tx.payroll.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const claims = tx.employeeClaim?.deleteMany ? await tx.employeeClaim.deleteMany({ where: { customerId: numericId } }) : { count: 0 };
      const loans = tx.employeeLoan?.deleteMany ? await tx.employeeLoan.deleteMany({ where: { customerId: numericId } }) : { count: 0 };

      // Step J: Subscription & Plan state — ALWAYS fully reset
      // Rationale: The purpose of "Reset Data" is to make the customer behave as
      // a fresh account. Leaving subscriptions/plan entitlements active contradicts
      // that goal and was the primary reported bug (subscription still showed after reset).
      //
      // FK ordering:
      //   MonthlySchedule  (subscriptionId FK) → already deleted in Step E
      //   Work             (subscriptionId FK) → already deleted in Step E
      //   SubscriptionInstallment (subscriptionId FK) → already deleted in Step F
      //   CustomPlanOrder  (subscriptionId FK) → already deleted in Step F
      //   PaymentHistory   (subscriptionId FK, onDelete: SetNull) → already deleted in Step F
      //   PlanEntitlement  (customerId FK)     → delete now (no sub FK)
      //   FeatureToggle    (customerId FK)     → delete now (plan-driven flags)
      //   AiCreditWallet   (customerId unique) → reset balance to 0 (preserve row for fresh start)
      //   CustomerSubscription → delete last

      // J-1: Plan quota entitlements (tracks slots used by subscription)
      const planEntitlements = tx.planEntitlement?.deleteMany
        ? await tx.planEntitlement.deleteMany({ where: { customerId: numericId } })
        : { count: 0 };

      // J-2: Feature toggles driven by plan (e.g. AI enabled, lead limits)
      if (tx.featureToggle?.deleteMany) {
        await tx.featureToggle.deleteMany({ where: { customerId: numericId } });
      }

      // J-3: AI credit wallet — reset balance to 0 (keep the row so wallet is re-created
      //       fresh on next plan activation; do NOT delete because it has @unique customerId)
      if (tx.aiCreditWallet?.updateMany) {
        await tx.aiCreditWallet.updateMany({
          where: { customerId: numericId },
          data: { balance: 0, totalEarned: 0, totalSpent: 0, updatedAt: new Date() },
        });
      }

      // J-4: Delete all customer subscription rows (children already cleaned above)
      const subscriptions = tx.customerSubscription?.deleteMany
        ? await tx.customerSubscription.deleteMany({ where: { customerId: numericId } })
        : { count: 0 };

      const totalDeleted =
        deletedInvoices +
        deletedPayments +
        deletedInstallments +
        cnt(quotations) +
        cnt(tasks) +
        cnt(deals) +
        cnt(visits) +
        cnt(leads) +
        cnt(contacts) +
        cnt(companies) +
        cnt(dcPlaces) +
        cnt(dcJobs) +
        cnt(works) +
        cnt(schedules) +
        cnt(tickets) +
        cnt(notifications) +
        cnt(locations) +
        cnt(attendances) +
        cnt(leaves) +
        cnt(remotes) +
        cnt(slips) +
        cnt(payrollItems) +
        cnt(payrolls) +
        cnt(claims) +
        cnt(loans) +
        cnt(videoViews) +
        cnt(videos) +
        cnt(banners) +
        cnt(trending) +
        cnt(socialPublishes) +
        cnt(socialAccounts) +
        cnt(socialHandlers) +
        cnt(aiGens) +
        cnt(aiTxns) +
        cnt(bookingPayments) +
        cnt(reviews) +
        cnt(bookings) +
        cnt(workAccess) +
        cnt(subscriptions) +
        cnt(planEntitlements);

      // Step K: Reset storage usage
      if (tx.customer?.update) {
        await tx.customer.update({
          where: { id: numericId },
          data: {
            storageUsed: 0,
            updatedAt: new Date(),
          },
        });
      }

      // Step L: Audit Log
      const auditDetails = {
        action: 'CUSTOMER_DATA_RESET',
        scope: 'CUSTOMER_SCOPED',
        customerId: numericId,
        customerName: existing.name,
        companyName: existing.companyName,
        performedBy: user?.email || user?.id || 'Admin',
        performedByRole: user?.role || 'SUPER_ADMIN',
        reason: dto?.reason || 'Customer-scoped data reset initiated by Admin',
        deletedCounts: {
          leads: cnt(leads),
          contacts: cnt(contacts),
          companies: cnt(companies),
          deals: cnt(deals),
          tasks: cnt(tasks),
          visits: cnt(visits),
          quotations: cnt(quotations),
          invoices: deletedInvoices,
          payments: deletedPayments,
          installments: deletedInstallments,
          dataCapturePlaces: cnt(dcPlaces),
          dataCaptureJobs: cnt(dcJobs),
          works: cnt(works),
          schedules: cnt(schedules),
          tickets: cnt(tickets),
          notifications: cnt(notifications),
          attendances: cnt(attendances),
          leaves: cnt(leaves),
          remotes: cnt(remotes),
          locations: cnt(locations),
          payrolls: cnt(payrolls),
          claims: cnt(claims),
          loans: cnt(loans),
          marketing: cnt(banners) + cnt(videos) + cnt(trending),
          social: cnt(socialPublishes) + cnt(socialAccounts),
          aiGenerations: cnt(aiGens),
          bookings: cnt(bookings),
          subscriptions: cnt(subscriptions),
          planEntitlements: cnt(planEntitlements),
          aiCreditWalletReset: true,
          featureTogglesCleared: true,
        },
        totalDeleted,
        timestamp: new Date().toISOString(),
        status: 'SUCCESS',
      };

      if (tx.auditLog?.create) {
        await tx.auditLog.create({
          data: {
            customerId: numericId,
            userId: user?.id && !isNaN(Number(user.id)) ? Number(user.id) : null,
            action: 'CUSTOMER_DATA_RESET',
            module: 'CUSTOMER_MANAGEMENT',
            details: auditDetails,
          },
        });
      }

      // Step M: Verification before committing transaction
      if (typeof (tx.lead as any)?.count === 'function') {
        const remaining = await Promise.all([
          tx.lead.count({ where: { customerId: numericId } }),
          tx.contact?.count ? tx.contact.count({ where: { customerId: numericId } }) : 0,
          tx.company?.count ? tx.company.count({ where: { customerId: numericId } }) : 0,
          tx.deal?.count ? tx.deal.count({ where: { customerId: numericId } }) : 0,
          tx.task?.count ? tx.task.count({ where: { customerId: numericId } }) : 0,
          tx.visit?.count ? tx.visit.count({ where: { customerId: numericId } }) : 0,
          tx.quotation?.count ? tx.quotation.count({ where: { customerId: numericId } }) : 0,
          tx.dataCaptureJob?.count ? tx.dataCaptureJob.count({ where: { customerId: numericId } }) : 0,
          tx.dataCapturePlace?.count ? tx.dataCapturePlace.count({ where: { customerId: numericId } }) : 0,
          tx.work?.count ? tx.work.count({ where: { customerId: numericId } }) : 0,
          tx.monthlySchedule?.count ? tx.monthlySchedule.count({ where: { customerId: numericId } }) : 0,
          tx.supportTicket?.count ? tx.supportTicket.count({ where: { customerId: numericId } }) : 0,
          tx.notification?.count ? tx.notification.count({ where: { customerId: numericId } }) : 0,
          tx.attendance?.count ? tx.attendance.count({ where: { customerId: numericId } }) : 0,
          tx.leaveRequest?.count ? tx.leaveRequest.count({ where: { customerId: numericId } }) : 0,
          tx.remoteRequest?.count ? tx.remoteRequest.count({ where: { customerId: numericId } }) : 0,
          tx.employeeLocation?.count ? tx.employeeLocation.count({ where: { customerId: numericId } }) : 0,
          tx.payroll?.count ? tx.payroll.count({ where: { customerId: numericId } }) : 0,
          tx.employeeClaim?.count ? tx.employeeClaim.count({ where: { customerId: numericId } }) : 0,
          tx.employeeLoan?.count ? tx.employeeLoan.count({ where: { customerId: numericId } }) : 0,
        ]);

        if (remaining.some((count) => count !== 0)) {
          throw new InternalServerErrorException(
            'Customer reset verification failed; transaction was rolled back.',
          );
        }
      }

      return auditDetails;
    });

    this.logger.log(
      `[CUSTOMER_DATA_RESET] Successfully reset data for Customer #${numericId} (${existing.name}). Total deleted records: ${resetResult.totalDeleted}. Customer account preserved.`,
    );

    return {
      success: true,
      message: `Customer data for "${existing.companyName || existing.name}" has been successfully reset. All ${resetResult.totalDeleted} business records were deleted. Customer account and master records remain intact.`,
      data: {
        customerId: existing.id,
        activeSubscription: null,       // Always null after reset — subscriptions fully removed
        currentPlan: null,
        subscriptionsDeleted: resetResult.deletedCounts?.subscriptions ?? 0,
        planEntitlementsCleared: resetResult.deletedCounts?.planEntitlements ?? 0,
        aiWalletReset: resetResult.deletedCounts?.aiCreditWalletReset ?? false,
      },
      deletedCounts: resetResult.deletedCounts,
      totalDeleted: resetResult.totalDeleted,
      customer: {
        id: existing.id,
        name: existing.name,
        companyName: existing.companyName,
        isActive: existing.isActive,
      },
    };
  }

  /**
   * Get plan details for customer

   */
  async getCustomerPlan(id: number | string) {
    const numericId = this.parseCustomerId(id);
    const customer = await this.prisma.customer.findUnique({
      where: { id: numericId },
      include: {
        subscriptions: {
          include: { plan: true },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });

    if (!customer) {
      throw new NotFoundException(`Customer with ID ${id} not found`);
    }

    const resolvedSub = this.resolveCustomerSubscription(customer, new Date());
    const rawSub = customer.subscriptions[0];
    const availablePlans = await this.prisma.plan.findMany({
      where: { deletedAt: null, isActive: true },
      orderBy: { monthlyPrice: 'asc' },
    });

    const basePlan = resolvedSub.subscriptionId ? (rawSub?.plan || null) : null;
    const basePrice = resolvedSub.basePrice;
    const customPrice = rawSub?.customPrice !== null && rawSub?.customPrice !== undefined
      ? Number(rawSub.customPrice)
      : null;

    const effectiveFeatures = rawSub?.customFeatures || basePlan?.features || [
      'Customer Management',
      'Calendar',
      'Works',
      'Tasks',
      'Reports',
      'Notifications',
    ];

    const effectiveUserLimit = rawSub?.customUserLimit || customer.userLimit || basePlan?.userLimit || 10;
    const effectiveLeadLimit = rawSub?.customLeadLimit || customer.leadLimit || basePlan?.leadLimit || 500;
    const effectiveStorageLimit = rawSub?.customStorageLimit
      ? Number(rawSub.customStorageLimit)
      : (basePlan?.storageLimit ? Number(basePlan.storageLimit) : 10737418240);

    return {
      customerId: customer.id,
      customerName: customer.name,
      subscriptionId: resolvedSub.subscriptionId,
      planId: resolvedSub.planId,
      planName: resolvedSub.planName,
      status: resolvedSub.subscriptionStatus,
      startDate: resolvedSub.startDate,
      endDate: resolvedSub.endDate,
      basePrice,
      customPrice: customPrice !== null ? customPrice : basePrice,
      isCustomized: customPrice !== null || Boolean(rawSub?.customFeatures) || Boolean(rawSub?.customUserLimit),
      features: effectiveFeatures,
      userLimit: effectiveUserLimit,
      leadLimit: effectiveLeadLimit,
      storageLimit: effectiveStorageLimit,
      availablePlans: availablePlans.map((p) => ({
        id: p.id,
        name: p.name,
        code: p.code,
        monthlyPrice: Number(p.monthlyPrice),
        yearlyPrice: Number(p.yearlyPrice),
        userLimit: p.userLimit,
        leadLimit: p.leadLimit,
        features: p.features,
      })),
    };
  }

  async getCustomerPlanHistory(id: number | string) {
    const numericId = this.parseCustomerId(id);
    const subscriptions = await this.prisma.customerSubscription.findMany({
      where: { customerId: numericId, deletedAt: null },
      include: { plan: true },
      orderBy: { createdAt: 'desc' },
    });

    return subscriptions.map((s) => ({
      id: s.id,
      planId: s.planId,
      planName: s.plan.name,
      status: s.status,
      billingCycle: s.billingCycle,
      startDate: s.startDate,
      endDate: s.endDate,
      basePrice: Number(s.plan.monthlyPrice),
      effectivePrice: s.customPrice !== null ? Number(s.customPrice) : Number(s.plan.monthlyPrice),
      customPrice: s.customPrice !== null ? Number(s.customPrice) : null,
      isCustomized: s.customPrice !== null || Boolean(s.customFeatures) || Boolean(s.customUserLimit),
      userLimit: s.customUserLimit || s.plan.userLimit,
      createdAt: s.createdAt,
    }));
  }

  async customizeCustomerPlan(id: number | string, dto: any) {
    const numericId = this.parseCustomerId(id);
    const customer = await this.prisma.customer.findUnique({
      where: { id: numericId },
    });

    if (!customer) {
      throw new NotFoundException(`Customer with ID ${id} not found`);
    }

    const planId = Number(dto.planId);
    const plan = await this.prisma.plan.findFirst({
      where: { id: planId, deletedAt: null, isActive: true },
    });

    if (!plan) {
      throw new BadRequestException('This subscription plan is no longer available.');
    }

    const startDate = dto.startDate ? new Date(dto.startDate) : calculateSubscriptionStartDate(new Date());
    const durationMonths = dto.duration
      ? Number(dto.duration)
      : dto.endDate
      ? Math.max(1, Math.round((new Date(dto.endDate).getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24 * 30)))
      : (dto.billingCycle === 'YEARLY' ? 12 : 1);

    const endDate = dto.endDate ? new Date(dto.endDate) : calculatePlanExpiry(startDate, durationMonths);

    const customPrice = dto.customPrice !== undefined && dto.customPrice !== null && dto.customPrice !== ''
      ? Number(dto.customPrice)
      : null;

    const customUserLimit = dto.userLimit !== undefined && dto.userLimit !== null
      ? Number(dto.userLimit)
      : plan.userLimit;

    const customLeadLimit = dto.leadLimit !== undefined && dto.leadLimit !== null
      ? Number(dto.leadLimit)
      : plan.leadLimit;

    const customFeatures = Array.isArray(dto.features) ? dto.features : plan.features;
    const status = dto.status || 'ACTIVE';

    // Handle existing active subscriptions and their future unstarted schedules
    const existingActiveSubs = await this.prisma.customerSubscription.findMany({
      where: {
        customerId: numericId,
        deletedAt: null,
        status: 'ACTIVE',
      },
    });

    for (const sub of existingActiveSubs) {
      await this.scheduleService.handleSubscriptionCancellation(sub.id);
    }

    await this.prisma.customerSubscription.updateMany({
      where: {
        customerId: numericId,
        status: 'ACTIVE',
      },
      data: {
        status: 'CANCELED',
      },
    });

    const newSubscription = await this.prisma.customerSubscription.create({
      data: {
        customerId: numericId,
        planId: plan.id,
        status: status as any,
        billingCycle: durationMonths >= 12 ? 'YEARLY' : 'MONTHLY',
        duration: durationMonths,
        durationUnit: 'MONTH',
        startDate,
        endDate,
        customPrice,
        customFeatures,
        customUserLimit,
        customLeadLimit,
        autoRenew: true,
      },
      include: {
        plan: true,
      },
    });

    await this.prisma.customer.update({
      where: { id: numericId },
      data: {
        userLimit: customUserLimit,
        leadLimit: customLeadLimit,
      },
    });

    // Auto-generate monthly schedule records and work deliverable schedules strictly for this plan
    let generatedSchedules = [];
    try {
      if (this.scheduleService) {
        const scheduleResult = await this.scheduleService.generateSchedulesForSubscription(newSubscription.id);
        generatedSchedules = scheduleResult?.schedules || [];
      }
      if (this.workService) {
        await this.workService.generatePlanSchedules(numericId, newSubscription.id);
      }
    } catch (err) {
      // Non-blocking fallback
    }

    return {
      success: true,
      message: `Customer ${customer.name} plan updated to ${plan.name}`,
      subscription: {
        id: newSubscription.id,
        customerId: newSubscription.customerId,
        planId: newSubscription.planId,
        planName: newSubscription.plan.name,
        status: newSubscription.status,
        startDate: newSubscription.startDate,
        purchaseDate: newSubscription.startDate,
        expiryDate: newSubscription.endDate,
        endDate: newSubscription.endDate,
        duration: newSubscription.duration,
        durationUnit: newSubscription.durationUnit,
        basePrice: Number(newSubscription.plan.monthlyPrice),
        customPrice: newSubscription.customPrice !== null ? Number(newSubscription.customPrice) : null,
        features: newSubscription.customFeatures,
        userLimit: newSubscription.customUserLimit,
        leadLimit: newSubscription.customLeadLimit,
        schedulesCount: generatedSchedules.length,
      },
    };
  }

  /**
   * Get authenticated customer profile strictly isolated by JWT identity.
   */
  async getMe(user: any) {
    const userId = Number(user?.id || user?.userId || user?.sub);
    if (!userId || isNaN(userId)) {
      throw new UnauthorizedException('Invalid user session');
    }

    const userRecord = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        customer: {
          include: {
            originLead: true,
            subscriptions: {
              where: { deletedAt: null },
              orderBy: { createdAt: 'desc' },
              take: 5,
              include: { plan: true },
            },
          },
        },
      },
    });

    if (!userRecord || !userRecord.isActive || userRecord.deletedAt) {
      throw new UnauthorizedException('User account inactive or missing');
    }

    const customerId = userRecord.customerId || (user.customerId ? Number(user.customerId) : null);
    if (!customerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }

    const customer = userRecord.customer || (await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: {
        originLead: true,
        subscriptions: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
          take: 5,
          include: { plan: true },
        },
      },
    }));

    if (!customer || customer.deletedAt) {
      throw new NotFoundException('Customer profile not found');
    }

    const resolvedSub = this.resolveCustomerSubscription(customer, new Date());
    const qbCode = this.qbIdGenerator.generateQBUserId('CUSTOMER', customer.id);
    const customerCode = `CUST-${String(customer.id).padStart(4, '0')}`;

    // Cleanly separate person name from business/company name, using linked originLead if customer fields are empty or Lead # placeholders
    const display = resolveCustomerDisplayFields(customer, (customer as any).originLead);
    const rawCompany = isPlaceholderCustomerName(customer.companyName) ? '' : (customer.companyName || '').trim();
    const rawCustName = isPlaceholderCustomerName(customer.name) ? '' : (customer.name || '').trim();
    const resolvedBusiness =
      firstValidName(
        rawCompany,
        display.companyName,
        rawCustName.toLowerCase() !== (userRecord.firstName || '').toLowerCase() ? rawCustName : '',
        // Same last-resort the Admin Panel uses (companyName || name): a customer saved with only a
        // name (even one equal to the login user's first name) still shows it as the organisation.
        rawCustName,
      ) || 'Customer Workspace';

    let pFirst = (userRecord.firstName || '').trim();
    let pMiddle = ((userRecord as any).middleName || '').trim();
    let pLast = (userRecord.lastName || '').trim();

    // Prevent accidental company name bleed into user lastName
    const compLower = (rawCompany || resolvedBusiness).toLowerCase().trim();
    if (compLower.length > 0) {
      if (pLast.toLowerCase() === compLower || (compLower.length >= 3 && pLast.toLowerCase().endsWith(compLower))) {
        pLast = '';
      }
    }

    // If customer.name contains the customer's actual full name entered in Admin Panel
    // (e.g. "Avinash Sanjay Magar" vs Company "QuikBoom Digital Marketing")
    if (rawCustName && rawCustName.toLowerCase() !== resolvedBusiness.toLowerCase()) {
      const parts = rawCustName.split(/\s+/).filter(Boolean);
      if (parts.length === 1) {
        if (!pFirst) pFirst = parts[0];
      } else if (parts.length === 2) {
        if (!pFirst) pFirst = parts[0];
        if (!pLast) pLast = parts[1];
      } else if (parts.length >= 3) {
        if (!pFirst) pFirst = parts[0];
        if (!pMiddle) pMiddle = parts.slice(1, -1).join(' ');
        if (!pLast) pLast = parts[parts.length - 1];
      }
    }

    const pFullName = [pFirst, pMiddle, pLast].filter(Boolean).join(' ').trim() ||
      (rawCustName.toLowerCase() !== resolvedBusiness.toLowerCase() ? rawCustName : pFirst) ||
      'Customer';

    const safeCustomer = this.serializeBigInt(customer);

    return {
      success: true,
      data: {
        id: customer.id,
        customerId: customerCode,
        customerCode: customerCode,
        qbCustomerId: qbCode,
        name: display.name,
        firstName: pFirst,
        middleName: pMiddle || null,
        lastName: pLast,
        fullName: pFullName,
        contactFirstName: pFirst,
        contactMiddleName: pMiddle || null,
        contactLastName: pLast,
        contactFullName: pFullName,
        companyName: resolvedBusiness,
        businessName: resolvedBusiness,
        domain: customer.domain,
        logo: customer.logo,
        profileImage: customer.logo || userRecord.avatar,
        phone: customer.phone || userRecord.phone,
        alternatePhone: customer.alternatePhone,
        email: customer.email || userRecord.email,
        address: display.address,
        city: display.city,
        state: display.state,
        country: customer.country || 'India',
        pincode: customer.pincode,
        customerType: customer.customerType || 'ENTERPRISE',
        industry: customer.industry || 'General',
        source: customer.source || 'DIRECT',
        assignedEmployee: customer.assignedEmployee,
        department: customer.department,
        notes: customer.notes,
        isActive: customer.isActive,
        userLimit: customer.userLimit,
        leadLimit: customer.leadLimit,
        storageUsed: Number(customer.storageUsed || 0),
        storageLimit: Number(customer.storageLimit || 0),
        subscriptionId: resolvedSub.subscriptionId,
        planId: resolvedSub.planId,
        plan: resolvedSub.planName,
        planName: resolvedSub.planName,
        planCode: resolvedSub.planCode,
        subscriptionStatus: resolvedSub.subscriptionStatus,
        subscriptionStartDate: resolvedSub.subscriptionStartDate,
        subscriptionEndDate: resolvedSub.subscriptionEndDate,
        startDate: resolvedSub.startDate,
        endDate: resolvedSub.endDate,
        currentSubscription: resolvedSub.subscription,
        user: {
          id: userRecord.id,
          email: userRecord.email,
          phone: userRecord.phone,
          firstName: pFirst || userRecord.firstName,
          middleName: pMiddle || (userRecord as any).middleName || null,
          lastName: pLast,
          fullName: pFullName,
          avatar: userRecord.avatar,
          designation: userRecord.designation,
        },
        createdAt: customer.createdAt,
        updatedAt: customer.updatedAt,
      },
    };
  }

  /**
   * Update authenticated customer profile data.
   */
  async updateMe(user: any, dto: UpdateCustomerProfileDto) {
    const userId = Number(user?.id || user?.userId || user?.sub);
    if (!userId || isNaN(userId)) {
      throw new UnauthorizedException('Invalid user session');
    }

    const userRecord = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!userRecord || !userRecord.isActive || userRecord.deletedAt) {
      throw new UnauthorizedException('User account inactive or missing');
    }

    const customerId = userRecord.customerId || (user.customerId ? Number(user.customerId) : null);
    if (!customerId) {
      throw new ForbiddenException('User does not belong to any customer');
    }

    const existingCustomer = await this.prisma.customer.findUnique({
      where: { id: customerId },
    });

    if (!existingCustomer || existingCustomer.deletedAt) {
      throw new NotFoundException('Customer profile not found');
    }

    const logoUrl = dto.logo !== undefined ? dto.logo : (dto.profileImage !== undefined ? dto.profileImage : undefined);

    await this.prisma.customer.update({
      where: { id: customerId },
      data: {
        name: dto.name !== undefined && dto.name.trim() !== '' ? dto.name.trim() : undefined,
        companyName: dto.companyName !== undefined && dto.companyName.trim() !== '' ? dto.companyName.trim() : undefined,
        phone: dto.phone !== undefined ? dto.phone.trim() : undefined,
        alternatePhone: dto.alternatePhone !== undefined ? dto.alternatePhone.trim() : undefined,
        address: dto.address !== undefined ? dto.address.trim() : undefined,
        city: dto.city !== undefined ? dto.city.trim() : undefined,
        state: dto.state !== undefined ? dto.state.trim() : undefined,
        country: dto.country !== undefined ? dto.country.trim() : undefined,
        pincode: dto.pincode !== undefined ? dto.pincode.trim() : undefined,
        industry: dto.industry !== undefined ? dto.industry.trim() : undefined,
        logo: logoUrl,
      },
    });

    // Optionally update user name if contactPerson is provided
    if (dto.contactPerson && dto.contactPerson.trim().length > 0) {
      const parts = dto.contactPerson.trim().split(/\s+/);
      const firstName = parts[0];
      const lastName = parts.slice(1).join(' ') || '';
      await this.prisma.user.update({
        where: { id: userRecord.id },
        data: {
          firstName,
          lastName: lastName.length > 0 ? lastName : userRecord.lastName,
        },
      });
    }

    return this.getMe(user);
  }

  async getCustomerProfile(userId: number, explicitCustomerId?: number | string) {
    return this.getMe({ id: userId, customerId: explicitCustomerId });
  }

  private async resolveCustomerOriginLead(customerId: number) {
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { id: true, name: true, companyName: true, email: true, phone: true, leadId: true },
    });
    if (!customer) throw new NotFoundException('Customer account not found');
    let leadId = customer.leadId || null;
    if (!leadId && (customer.email || customer.phone)) {
      const matchedLead = await this.prisma.lead.findFirst({
        where: {
          deletedAt: null,
          OR: [
            ...(customer.email ? [{ email: { equals: customer.email, mode: 'insensitive' as const } }] : []),
            ...(customer.phone ? [{ phone: customer.phone }] : []),
          ],
        },
        orderBy: { updatedAt: 'desc' },
        select: { id: true },
      });
      leadId = matchedLead?.id || null;
    }
    return { customer, leadId };
  }

  async getCustomerProposals(customerId: number) {
    const { customer, leadId } = await this.resolveCustomerOriginLead(customerId);
    if (!leadId) return [];

    const [proposals, activeSub, successfulPayments, paidSubs] = await Promise.all([
      this.prisma.leadPlanProposal.findMany({
        where: { leadId, status: { not: 'DRAFT' } },
        orderBy: [{ version: 'desc' }, { id: 'desc' }],
        include: {
          plan: true,
          createdBy: { select: { id: true, firstName: true, lastName: true } },
        },
      }),
      this.prisma.customerSubscription.findFirst({
        where: { customerId, deletedAt: null, status: SubscriptionStatus.ACTIVE },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.paymentHistory.findMany({
        where: { customerId, status: 'SUCCESS', deletedAt: null },
        select: { id: true, planId: true, totalAmount: true, createdAt: true },
      }),
      this.prisma.customerSubscription.findMany?.({
        where: { customerId, deletedAt: null, proposalId: { not: null }, OR: [{ paidAmount: { gt: 0 } }, { status: SubscriptionStatus.ACTIVE }] },
        select: { proposalId: true },
      }) ?? [],
    ]);

    const totalPaid = successfulPayments.reduce((s, p) => s + Number(p.totalAmount || 0), 0);

    return proposals.map((p) => {
      const cfg = (p.customConfig || {}) as Record<string, any>;
      // Saved proposal content only: later catalog edits must not change a sent proposal.
      const document = proposalDocumentFromRecord(p, {
        customerName: customer.name,
        businessName: customer.companyName,
      });
      const features = document.items.map((item) => ({
        ...item,
        quantity: item.quantity || '',
        description: item.description || '',
      }));

      const billingCycle = String(cfg.billingCycle || 'MONTHLY').toUpperCase() === 'YEARLY' ? 'YEARLY' : 'MONTHLY';
      const agreedPrice = Number(p.planPrice ?? 0);
      // ACCEPTED alone is not payment: a lead marked Won accepts its proposal before any money.
      const alreadyPaid =
        p.status === 'CONVERTED' ||
        (paidSubs || []).some((s) => s.proposalId === p.id) ||
        (p.status === 'ACCEPTED' && successfulPayments.some((pay) => pay.planId === p.planId)) ||
        Boolean(
          activeSub &&
            (p.planId ? activeSub.planId === p.planId : true) &&
            totalPaid > 0,
        );

      return {
        id: p.id,
        leadId: p.leadId,
        customerId: customer.id,
        version: p.version,
        proposalNo: `PLAN-${p.leadId}-${p.version}`,
        proposalType: p.proposalType,
        status: alreadyPaid ? 'ACCEPTED' : p.status,
        planId: p.planId,
        planName: p.planName || p.plan?.name || 'Custom Plan',
        planCode: cfg.planCode || p.plan?.code || null,
        description: document.description || '',
        agreedPrice,
        billingCycle,
        monthlyPrice: cfg.monthlyPrice ?? p.plan?.monthlyPrice ?? agreedPrice,
        yearlyPrice: cfg.yearlyPrice ?? p.plan?.yearlyPrice ?? agreedPrice,
        userLimit: cfg.userLimit ?? p.plan?.userLimit ?? null,
        leadLimit: cfg.leadLimit ?? p.plan?.leadLimit ?? null,
        storageLimit: cfg.storageLimit ?? (p.plan?.storageLimit != null ? Number(p.plan.storageLimit) : null),
        storageUnit: cfg.storageUnit || (cfg.storageLimit ? 'GB' : 'BYTES'),
        features,
        discount: Number(p.discount || 0),
        validUntil: p.validUntil ? new Date(p.validUntil).toISOString().slice(0, 10) : null,
        terms: p.terms || '',
        proposalDate: (p.sentAt || p.createdAt).toISOString(),
        createdAt: p.createdAt.toISOString(),
        emailStatus: p.emailStatus,
        whatsappStatus: p.whatsappStatus,
        alreadyPaid,
        totalPaid,
        createdByName: p.createdBy
          ? `${p.createdBy.firstName || ''} ${p.createdBy.lastName || ''}`.trim()
          : 'Sales Team',
      };
    });
  }

  /**
   * The customer's own Admin POS proposal (linked customer or origin lead), as
   * saved when it was sent. Null when there is none.
   */
  async getCustomerPosProposalOffer(customerId: number) {
    const proposal = await findCustomerPosProposal(this.prisma, customerId);
    if (!proposal) return { success: true, data: null };
    const subscription = await this.prisma.customerSubscription.findFirst({
      where: { customerId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      select: { status: true },
    });
    return { success: true, data: buildPosProposalOffer(proposal, subscription) };
  }

  /**
   * Every plan the authenticated customer has, whatever its channel (customer app, Admin POS bill,
   * Admin POS proposal, lead proposal, custom plan). Read-only: reuses existing records, creates none.
   * `customerId` must come from the authenticated session, never from client input.
   */
  async getCustomerPlans(customerId: number) {
    const now = new Date();
    const subs = await this.prisma.customerSubscription.findMany({
      where: { customerId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      include: {
        plan: true,
        customPlanOrders: { select: { id: true } },
        invoices: { where: { deletedAt: null }, include: { payments: true, items: true } },
        installments: { where: { deletedAt: null }, include: { paymentHistory: { select: { status: true } } } },
        payments: true,
      },
    });
    const entries: any[] = subs.map((s) => buildSubscriptionEntry(s, now));

    const latestSub = subs[0];
    const posProposal = await findCustomerPosProposal(this.prisma, customerId);
    if (posProposal) {
      const linkedSubId = Number((posProposal as any)?.items?.[0]?.planSnapshot?.subscriptionId || 0);
      const alreadyInSubs = linkedSubId > 0 && subs.some((s) => Number(s.id) === linkedSubId);
      if (!alreadyInSubs) {
        const e = buildPosProposalEntry(posProposal, latestSub ? { status: latestSub.status } : null);
        if (e) entries.push(e);
      }
    }
    const leadProposals = await this.getCustomerProposals(customerId);
    for (const p of leadProposals) {
      const e = buildLeadProposalEntry(p, now);
      if (e) entries.push(e);
    }

    const plans = selectCanonicalPlanEntries(entries);
    return {
      success: true,
      data: {
        plans,
        hasAnyPlan: plans.length > 0,
        hasActivePlan: plans.some((p) => p.isActive),
        hasPendingPayment: plans.some((p) => p.canPayNow),
      },
    };
  }

  async getCustomerProposalPdf(customerId: number, proposalId: number): Promise<Buffer> {
    const { customer, leadId } = await this.resolveCustomerOriginLead(customerId);
    if (!leadId) throw new NotFoundException('Proposal not found');

    const record = await this.prisma.leadPlanProposal.findFirst({
      where: { id: proposalId, leadId },
    });
    if (!record) throw new NotFoundException('Proposal not found for this customer');

    return generatePlanProposalPdfBuffer(await loadProposalDocument(this.prisma, record));
  }

  private assertAdminCustomerPasswordAccess(actor: any, targetCustomerId: number) {
    const superAdmin = isUserSuperAdmin(actor);
    const admin = isUserAdmin(actor);
    const permissions = Array.isArray(actor?.permissions) ? actor.permissions : [];
    const hasExplicitPermission = permissions.some((permission: any) => {
      const code = String(
        typeof permission === 'string'
          ? permission
          : permission?.code || `${permission?.module}:${permission?.action}`,
      ).toUpperCase();
      const [moduleName, permissionAction] = code.split(':');
      return (
        code === '*' ||
        ((moduleName === 'CUSTOMER' || moduleName === 'CUSTOMERS') &&
          ['ALL', 'MANAGE', 'EDIT', 'UPDATE'].includes(permissionAction))
      );
    });

    if (!superAdmin && !admin && !hasExplicitPermission) {
      throw new ForbiddenException(
        'Access denied: authorized admin permission is required to manage customer passwords.',
      );
    }

    if (!superAdmin && actor?.customerId && Number(actor.customerId) !== targetCustomerId) {
      const isPlatformStaff = isUserAdminOrStaff(actor);
      if (!isPlatformStaff) {
        throw new ForbiddenException('Access denied: customer belongs to a different tenant.');
      }
    }
  }

  private validateCustomerPasswordInput(dto: AdminSetCustomerPasswordDto) {
    const password = String(dto.newPassword ?? '');
    const confirm = String(dto.confirmPassword ?? '');
    if (!password) {
      throw new BadRequestException('New password is required.');
    }
    if (password !== confirm) {
      throw new BadRequestException('New password and confirm password do not match.');
    }
    if (password.length < 6) {
      throw new BadRequestException('Password must be at least 6 characters long.');
    }
    if (Buffer.byteLength(password, 'utf8') > 72) {
      throw new BadRequestException('Password must not exceed 72 UTF-8 bytes.');
    }
  }

  private async logCustomerPasswordAudit(params: {
    adminUserId?: number;
    customerId: number;
    action: string;
    status: 'SUCCESS' | 'FAILED';
    details?: Record<string, any>;
  }) {
    try {
      await this.auditLogService?.create({
        action: params.action,
        module: 'Customers',
        entityType: 'Customer',
        entityId: String(params.customerId),
        userId: params.adminUserId,
        customerId: params.customerId,
        source: 'ADMIN_PANEL',
        status: params.status,
        details: {
          customerId: params.customerId,
          ...(params.details || {}),
        },
      });
    } catch (err) {
      this.logger.warn(`Audit log write skipped for ${params.action}: ${(err as Error)?.message}`);
    }
  }

  private async findCustomerWithAuthAccount(customerId: number) {
    const customer = await this.prisma.customer.findFirst({
      where: {
        id: customerId,
        deletedAt: null,
        NOT: { OR: SYSTEM_CUSTOMER_EXCLUSIONS },
      },
      select: {
        id: true,
        name: true,
        companyName: true,
        email: true,
        phone: true,
        isActive: true,
        users: {
          where: { deletedAt: null },
          select: {
            id: true,
            email: true,
            phone: true,
            firstName: true,
            lastName: true,
            isActive: true,
            isVerified: true,
            isPhoneVerified: true,
            mustChangePassword: true,
            updatedAt: true,
            employee: { select: { id: true } },
            userRoles: {
              select: {
                role: { select: { id: true, name: true, type: true } },
              },
            },
          },
          orderBy: { id: 'asc' },
        },
      },
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    const portalUsers = (customer.users || []).filter((u: any) => !u.employee);
    let authUser =
      portalUsers.find((u: any) =>
        (u.userRoles || []).some((ur: any) => ur.role?.type === RoleType.CUSTOMER_ADMIN),
      ) || portalUsers[0] || null;

    if (!authUser && customer.email && this.prisma.user?.findFirst) {
      const normalizedEmail = String(customer.email).trim().toLowerCase();
      if (normalizedEmail) {
        const emailMatchedUser = await this.prisma.user.findFirst({
          where: {
            email: { equals: normalizedEmail, mode: 'insensitive' },
            deletedAt: null,
            employee: null,
          },
          select: {
            id: true,
            customerId: true,
            email: true,
            phone: true,
            firstName: true,
            lastName: true,
            isActive: true,
            isVerified: true,
            isPhoneVerified: true,
            mustChangePassword: true,
            updatedAt: true,
            employee: { select: { id: true } },
            userRoles: {
              select: {
                role: { select: { id: true, name: true, type: true } },
              },
            },
          },
        });
        if (emailMatchedUser && (emailMatchedUser.customerId == null || emailMatchedUser.customerId === customer.id)) {
          authUser = emailMatchedUser;
        }
      }
    }

    return { customer, authUser };
  }

  async getCustomerAccountStatus(id: string | number, actor: any) {
    const customerId = await this.resolveOrMaterializeCustomerId(id);
    this.assertAdminCustomerPasswordAccess(actor, customerId);

    const { customer, authUser } = await this.findCustomerWithAuthAccount(customerId);
    const now = new Date();
    let activeRefreshTokenCount = 0;
    let activeSessionCount = 0;

    if (authUser) {
      const [refreshCount, sessionCount] = await Promise.all([
        this.prisma.refreshToken.count({
          where: {
            userId: authUser.id,
            isRevoked: false,
            expiresAt: { gt: now },
          },
        }),
        this.prisma.session.count({
          where: { userId: authUser.id },
        }),
      ]);
      activeRefreshTokenCount = refreshCount;
      activeSessionCount = sessionCount;
    }

    return {
      success: true,
      data: {
        customerId: customer.id,
        customerName: customer.companyName || customer.name,
        customerActive: customer.isActive !== false,
        hasAuthAccount: Boolean(authUser),
        userId: authUser?.id ?? null,
        email: authUser?.email || customer.email || null,
        phone: authUser?.phone || customer.phone || null,
        isActive: authUser ? authUser.isActive !== false : customer.isActive !== false,
        isVerified: authUser?.isVerified ?? false,
        mustChangePassword: authUser?.mustChangePassword ?? false,
        activeRefreshTokenCount,
        activeSessionCount,
        passwordUpdatedAt: authUser?.updatedAt ?? null,
      },
    };
  }

  async setOrResetCustomerPassword(params: {
    id: string | number;
    actor: any;
    dto: AdminSetCustomerPasswordDto;
    actionType?: 'SET' | 'RESET';
  }) {
    const customerId = await this.resolveOrMaterializeCustomerId(params.id);
    this.assertAdminCustomerPasswordAccess(params.actor, customerId);

    const actionType = params.actionType || params.dto.mode || 'SET';
    const auditAction = actionType === 'RESET' ? 'CUSTOMER_PASSWORD_RESET' : 'CUSTOMER_PASSWORD_SET';

    const { customer, authUser } = await this.findCustomerWithAuthAccount(customerId);

    try {
      this.validateCustomerPasswordInput(params.dto);

      const passwordHash = await bcrypt.hash(params.dto.newPassword, 10);
      // The Customer App no longer forces a password change; the DTO option is accepted for backward
      // compatibility but ignored (customers change their password voluntarily from Profile).
      const forcePasswordChange = false;

      let targetUserId: number;
      let accountCreated = false;

      if (authUser) {
        await this.prisma.$transaction(async (tx) => {
          await tx.user.update({
            where: { id: authUser.id },
            data: {
              passwordHash,
              isVerified: true,
              ...(customer.isActive !== false ? { isActive: true } : {}),
              ...((authUser as any).customerId == null ? { customerId: customer.id } : {}),
              mustChangePassword: false,
            },
          });

          await tx.refreshToken.updateMany({
            where: { userId: authUser.id, isRevoked: false },
            data: { isRevoked: true },
          });

          await tx.session.deleteMany({
            where: { userId: authUser.id },
          });
        });
        targetUserId = authUser.id;
      } else {
        if (actionType === 'RESET') {
          throw new BadRequestException(
            'Customer does not have an authentication account yet. Use Set Password to create login access.',
          );
        }

        const normalizedEmail = String(customer.email || '').trim().toLowerCase();
        if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
          throw new BadRequestException(
            'Customer email is required to create login access. Please add a valid email address first.',
          );
        }

        const cleanPhone = String(customer.phone || '').trim() || null;

        const resolution = await this.prisma.$transaction((tx) =>
          this.resolveOrCreateCustomerAuthUserInTx(tx, {
            customer,
            loginEmail: normalizedEmail,
            cleanPhone,
            passwordHash,
            preserveExistingPassword: false,
          }),
        );
        targetUserId = resolution.userId;
        accountCreated = resolution.accountCreated;
      }

      await this.logCustomerPasswordAudit({
        adminUserId: params.actor?.id,
        customerId: customer.id,
        action: auditAction,
        status: 'SUCCESS',
        details: {
          targetUserId,
          accountCreated,
          forcePasswordChange,
          sessionsRevoked: !accountCreated,
        },
      });

      return {
        success: true,
        message: accountCreated
          ? 'Customer login access created and password set successfully.'
          : actionType === 'RESET'
            ? 'Customer password reset successfully. Active sessions have been invalidated.'
            : 'Customer password updated successfully. Active sessions have been invalidated.',
        customerId: customer.id,
        userId: targetUserId,
        accountCreated,
        hasAuthAccount: true,
        forcePasswordChange,
        customerActive: customer.isActive !== false,
      };
    } catch (error) {
      await this.logCustomerPasswordAudit({
        adminUserId: params.actor?.id,
        customerId: customer.id,
        action: auditAction,
        status: 'FAILED',
        details: {
          targetUserId: authUser?.id ?? null,
          reason: (error as Error)?.message || 'Customer password update failed',
        },
      });
      throw error;
    }
  }

  private loginProvisioningSvc?: CustomerLoginProvisioningService;
  private getLoginProvisioning(): CustomerLoginProvisioningService {
    return (this.loginProvisioningSvc ??= new CustomerLoginProvisioningService(this.prisma));
  }

  /** Valid login email / phone for a lead-converted customer (customer record first, then origin lead). */
  private loginIdentityFor(customer: any, lead?: any) {
    const pickEmail = (raw: any) => {
      const e = raw ? ContactExtractor.normalizeEmail(String(raw).trim()) : null;
      return e &&
        e.includes('@') &&
        e.split('@')[1]?.includes('.') &&
        !/fake|example\.com|test@test/i.test(e)
        ? e
        : null;
    };
    const rawPhone = customer?.phone || lead?.phone || null;
    return {
      loginEmail: pickEmail(customer?.email) || pickEmail(lead?.email),
      phone: rawPhone ? ContactExtractor.normalizePhoneNumber(rawPhone) : null,
    };
  }

  private async provisionLoginForCustomer(
    customer: any,
    source: 'BACKFILL' | 'RETRY' | 'REPAIR',
  ) {
    const lead = customer.originLead || null;
    const { loginEmail, phone } = this.loginIdentityFor(customer, lead);
    const parts = String(customer.name || 'Customer').trim().split(/\s+/);
    return this.getLoginProvisioning().provision({
      customerId: customer.id,
      leadId: customer.leadId ?? null,
      loginEmail,
      phone,
      firstName: lead?.firstName || parts[0] || 'Customer',
      lastName: lead?.lastName || parts.slice(1).join(' '),
      customerActive: customer.isActive !== false,
      source,
    });
  }

  /**
   * Admin retry of login provisioning for ONE customer (after FAILED / PENDING).
   * Safe to repeat: existing real passwords are never overwritten.
   */
  async retryLoginProvisioning(id: string | number, actor: any) {
    const customerId = await this.resolveOrMaterializeCustomerId(id);
    this.assertAdminCustomerPasswordAccess(actor, customerId);
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      include: { originLead: true },
    });
    if (!customer) throw new NotFoundException('Customer not found');
    const result = await this.provisionLoginForCustomer(customer, 'RETRY');
    await this.logCustomerPasswordAudit({
      adminUserId: actor?.id,
      customerId,
      action: 'CUSTOMER_LOGIN_PROVISIONING_RETRY',
      status: result.success ? 'SUCCESS' : 'FAILED',
      details: { provisioningStatus: result.status, error: result.error ?? null },
    });
    return {
      success: result.success,
      customerId,
      provisioningStatus: result.status,
      passwordInitialized: result.passwordInitialized,
      accountCreated: result.userCreated,
      mustChangePassword: result.success ? false : undefined,
      error: result.error,
    };
  }

  /**
   * Find lead-converted customers whose portal login was never set up (no portal user, blank
   * password hash, or never-verified lead account) and — unless dryRun — provision them.
   * Super Admin: all tenants (or tenantId). Other admins: own tenant only.
   * Customers that already have a real password are untouched.
   */
  async repairLoginProvisioning(
    actor: any,
    options?: { dryRun?: boolean; tenantId?: number; limit?: number },
  ) {
    const superAdmin = isUserSuperAdmin(actor);
    if (!superAdmin && !isUserAdmin(actor)) {
      throw new ForbiddenException('Access denied: admin permission is required.');
    }
    const dryRun = options?.dryRun !== false;
    const limit = Math.min(Math.max(Number(options?.limit) || 500, 1), 2000);
    const customers = await this.prisma.customer.findMany({
      where: {
        leadId: { not: null },
        deletedAt: null,
        isDeleted: false,
        NOT: SYSTEM_CUSTOMER_EXCLUSIONS,
        ...(!superAdmin && actor?.customerId ? { id: Number(actor.customerId) } : {}),
        ...(superAdmin && options?.tenantId ? { id: Number(options.tenantId) } : {}),
      },
      include: {
        originLead: true,
        users: {
          where: { deletedAt: null, employee: null },
          select: { id: true, passwordHash: true, isVerified: true },
        },
      },
      orderBy: { id: 'asc' },
      take: limit,
    });

    const candidates = customers.filter((c: any) => {
      const users: any[] = c.users || [];
      if (!users.length) return true;
      return users.every(
        (u) => !String(u.passwordHash || '').trim() || !u.isVerified,
      );
    });

    const repaired: number[] = [];
    const failed: Array<{ customerId: number; error?: string }> = [];
    if (!dryRun) {
      for (const c of candidates) {
        const r = await this.provisionLoginForCustomer(c, 'REPAIR');
        if (r.success) repaired.push(c.id);
        else failed.push({ customerId: c.id, error: r.error });
      }
      await this.logCustomerPasswordAudit({
        adminUserId: actor?.id,
        customerId: Number(actor?.customerId) || candidates[0]?.id || 0,
        action: 'CUSTOMER_LOGIN_PROVISIONING_REPAIR',
        status: failed.length ? 'FAILED' : 'SUCCESS',
        details: { repaired: repaired.length, failed: failed.length },
      });
    }
    return {
      dryRun,
      scanned: customers.length,
      needsProvisioning: candidates.map((c: any) => c.id),
      needsProvisioningCount: candidates.length,
      repairedCount: repaired.length,
      repaired,
      failed,
    };
  }

  /**
   * Authorized Admin action to initialize the configured temporary default
   * password for an existing customer account that does not yet have an active
   * password set (never overwrites existing verified credentials).
   */
  async initializeCustomerTempPassword(id: string | number, actor: any) {
    const customerId = await this.resolveOrMaterializeCustomerId(id);
    this.assertAdminCustomerPasswordAccess(actor, customerId);

    const tempPassword = resolveCustomerDefaultTempPassword();
    if (!tempPassword) {
      throw new BadRequestException(
        'Temporary customer default password is not configured on the server.',
      );
    }

    const { customer, authUser } = await this.findCustomerWithAuthAccount(customerId);

    if (authUser) {
      const userRecord = await this.prisma.user.findUnique({
        where: { id: authUser.id },
        select: { id: true, passwordHash: true, isVerified: true, customerId: true },
      });
      const hasPassword =
        typeof userRecord?.passwordHash === 'string' &&
        userRecord.passwordHash.trim().length > 0;
      if (hasPassword && userRecord?.isVerified) {
        throw new ConflictException(
          'Customer already has an active password. Existing credentials cannot be overwritten by temporary password initialization.',
        );
      }

      const passwordHash = await hashCustomerPassword(tempPassword);
      await this.prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: authUser.id },
          data: {
            passwordHash,
            isVerified: true,
            ...(customer.isActive !== false ? { isActive: true } : {}),
            ...(userRecord?.customerId == null ? { customerId: customer.id } : {}),
            mustChangePassword: false,
          },
        });
        await tx.refreshToken.updateMany({
          where: { userId: authUser.id, isRevoked: false },
          data: { isRevoked: true },
        });
        await tx.session.deleteMany({
          where: { userId: authUser.id },
        });
      });

      await this.logCustomerPasswordAudit({
        adminUserId: actor?.id,
        customerId: customer.id,
        action: 'CUSTOMER_TEMP_PASSWORD_INITIALIZED',
        status: 'SUCCESS',
        details: {
          targetUserId: authUser.id,
          accountCreated: false,
          mustChangePassword: false,
        },
      });

      return {
        success: true,
        message: 'Temporary default password initialized. Customer must change password on first login.',
        customerId: customer.id,
        userId: authUser.id,
        accountCreated: false,
        mustChangePassword: false,
      };
    }

    const rawEmail = String(customer.email || '').trim().toLowerCase();
    const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : null;
    const phoneDigits = String(customer.phone || '').replace(/\D/g, '');
    const loginEmail =
      validEmail ||
      (phoneDigits.length >= 10 ? `mobile-${phoneDigits}@customer.quikboom.local` : null);

    if (!loginEmail) {
      throw new BadRequestException(
        'Customer email or a valid 10-digit mobile number is required to initialize login access.',
      );
    }

    const passwordHash = await hashCustomerPassword(tempPassword);
    const cleanPhone = String(customer.phone || '').trim() || null;
    const resolution = await this.prisma.$transaction((tx) =>
      this.resolveOrCreateCustomerAuthUserInTx(tx, {
        customer,
        loginEmail,
        cleanPhone,
        passwordHash,
        preserveExistingPassword: true,
      }),
    );

    await this.logCustomerPasswordAudit({
      adminUserId: actor?.id,
      customerId: customer.id,
      action: 'CUSTOMER_TEMP_PASSWORD_INITIALIZED',
      status: 'SUCCESS',
      details: {
        targetUserId: resolution.userId,
        accountCreated: resolution.accountCreated,
        reusedExisting: resolution.reusedExisting,
        linkedFromCustomerId: resolution.linkedFromCustomerId ?? null,
        mustChangePassword: false,
      },
    });

    return {
      success: true,
      message: resolution.accountCreated
        ? 'Customer login created with temporary default password.'
        : resolution.reusedExisting
          ? 'Existing customer login account verified and linked safely (existing credentials preserved).'
          : 'Temporary default password initialized.',
      customerId: customer.id,
      userId: resolution.userId,
      accountCreated: resolution.accountCreated,
      reusedExisting: resolution.reusedExisting,
      mustChangePassword: false,
    };
  }

  private maskLoginIdentifier(val?: string | null): string | null {
    const s = String(val || '').trim();
    if (!s) return null;
    if (s.includes('@')) {
      const [local, domain] = s.split('@');
      if (local.length <= 2) return `${local[0] || '*'}***@${domain}`;
      return `${local[0]}***${local[local.length - 1]}@${domain}`;
    }
    const digits = s.replace(/\D/g, '');
    return digits.length >= 4 ? `***${digits.slice(-4)}` : '***';
  }

  private sameLast10Digits(a?: string | null, b?: string | null): boolean {
    const da = String(a || '').replace(/\D/g, '').slice(-10);
    const db = String(b || '').replace(/\D/g, '').slice(-10);
    return da.length === 10 && db.length === 10 && da === db;
  }

  private async resolveOrCreateCustomerAuthUserInTx(
    tx: any,
    opts: {
      customer: any;
      loginEmail: string;
      cleanPhone: string | null;
      passwordHash: string;
      preserveExistingPassword: boolean;
    },
  ): Promise<{
    userId: number;
    accountCreated: boolean;
    reusedExisting: boolean;
    linkedFromCustomerId?: number | null;
  }> {
    const { customer, loginEmail, cleanPhone, passwordHash, preserveExistingPassword } = opts;

    const ensureRole = async () => {
      let customerRole = await tx.role.findFirst({
        where: { customerId: customer.id, type: RoleType.CUSTOMER_ADMIN, deletedAt: null },
      });
      if (!customerRole) {
        customerRole = await tx.role.create({
          data: {
            customerId: customer.id,
            name: 'Customer Administrator',
            type: RoleType.CUSTOMER_ADMIN,
            description: 'Customer portal access',
          },
        });
      }
      return customerRole;
    };

    const ensureUserRole = async (userId: number, roleId: number) => {
      const existingRole = await tx.userRole?.findFirst?.({
        where: { userId, roleId },
        select: { userId: true },
      });
      if (!existingRole) {
        await tx.userRole.create({ data: { userId, roleId } });
      }
    };

    const findConflictingUser = async () => {
      const byEmail = await tx.user.findFirst({
        where: { email: { equals: loginEmail, mode: 'insensitive' }, deletedAt: null },
        select: {
          id: true,
          customerId: true,
          email: true,
          phone: true,
          passwordHash: true,
          isVerified: true,
          isActive: true,
        },
      });
      if (byEmail) return { user: byEmail, matchedBy: 'EMAIL' as const };

      if (cleanPhone) {
        const byPhone = await tx.user.findFirst({
          where: { phone: cleanPhone, deletedAt: null },
          select: {
            id: true,
            customerId: true,
            email: true,
            phone: true,
            passwordHash: true,
            isVerified: true,
            isActive: true,
          },
        });
        if (byPhone) return { user: byPhone, matchedBy: 'PHONE' as const };
      }
      return null;
    };

    const existingMatch = await findConflictingUser();
    if (existingMatch) {
      const { user: existingUser, matchedBy } = existingMatch;
      const otherCust = existingUser.customerId
        ? await tx.customer.findUnique({
            where: { id: existingUser.customerId },
            select: { id: true, phone: true, leadId: true, deletedAt: true, isDeleted: true },
          })
        : null;

      const sameCustomer = Number(existingUser.customerId) === Number(customer.id);
      const isOrphanOrDeletedCustomer =
        existingUser.customerId == null || Boolean(otherCust?.deletedAt || otherCust?.isDeleted);
      const verifiedSameOwner =
        Boolean(otherCust) &&
        this.sameLast10Digits(otherCust?.phone || existingUser.phone, customer.phone) &&
        (otherCust?.leadId == null ||
          (customer as any).leadId == null ||
          Number(otherCust?.leadId) === Number((customer as any).leadId));

      if (!sameCustomer && !isOrphanOrDeletedCustomer && !verifiedSameOwner) {
        throw new ConflictException({
          statusCode: 409,
          code: 'DUPLICATE_LOGIN_IDENTIFIER_CONFLICT',
          message:
            'A login account with this identifier already belongs to another active customer. Use Admin Conflict Resolution to verify and link safely.',
          conflict: {
            identifierType: matchedBy,
            maskedIdentifier: this.maskLoginIdentifier(
              matchedBy === 'EMAIL' ? existingUser.email : existingUser.phone,
            ),
            targetCustomerId: customer.id,
            conflictingCustomerId: existingUser.customerId,
            conflictingUserId: existingUser.id,
          },
        });
      }

      // Safe reuse / link to canonical customer without creating a duplicate User
      const hasExistingPassword =
        typeof existingUser.passwordHash === 'string' && existingUser.passwordHash.trim().length > 0;
      const updateData: any = {
        ...(!sameCustomer ? { customerId: customer.id } : {}),
        ...(customer.isActive !== false ? { isActive: true } : {}),
      };
      if (!preserveExistingPassword || !hasExistingPassword || !existingUser.isVerified) {
        updateData.passwordHash = passwordHash;
        updateData.isVerified = true;
        updateData.mustChangePassword = false;
      }

      if (Object.keys(updateData).length > 0) {
        await tx.user.update({ where: { id: existingUser.id }, data: updateData });
      }
      const role = await ensureRole();
      await ensureUserRole(existingUser.id, role.id);

      return {
        userId: existingUser.id,
        accountCreated: false,
        reusedExisting: true,
        linkedFromCustomerId: sameCustomer ? null : existingUser.customerId,
      };
    }

    let safePhone: string | null = cleanPhone;
    if (cleanPhone) {
      const phoneOwner = await tx.user.findFirst({
        where: { phone: cleanPhone, deletedAt: null },
        select: { id: true },
      });
      if (phoneOwner) safePhone = null;
    }

    const customerRole = await ensureRole();
    const parts = String(customer.name || 'Customer').trim().split(/\s+/);

    try {
      const created = await tx.user.create({
        data: {
          customerId: customer.id,
          email: loginEmail,
          phone: safePhone,
          firstName: parts[0] || 'Customer',
          lastName: parts.slice(1).join(' '),
          passwordHash,
          isActive: customer.isActive !== false,
          isVerified: true,
          mustChangePassword: false,
        },
      });
      await ensureUserRole(created.id, customerRole.id);
      return { userId: created.id, accountCreated: true, reusedExisting: false };
    } catch (err: any) {
      // Handle concurrent P2002 unique constraint race gracefully
      if (err?.code === 'P2002') {
        const raced = await findConflictingUser();
        if (raced && Number(raced.user.customerId) === Number(customer.id)) {
          await ensureUserRole(raced.user.id, customerRole.id);
          return { userId: raced.user.id, accountCreated: false, reusedExisting: true };
        }
        throw new ConflictException({
          statusCode: 409,
          code: 'DUPLICATE_LOGIN_IDENTIFIER_CONFLICT',
          message:
            'A login account with this identifier already exists due to a concurrent request. Refresh and verify the existing account.',
          conflict: {
            identifierType: 'EMAIL',
            maskedIdentifier: this.maskLoginIdentifier(loginEmail),
            targetCustomerId: customer.id,
            conflictingCustomerId: raced?.user?.customerId ?? null,
            conflictingUserId: raced?.user?.id ?? null,
          },
        });
      }
      throw err;
    }
  }

  async inspectCustomerLoginConflict(id: string | number, actor: any) {
    const customerId = await this.resolveOrMaterializeCustomerId(id);
    this.assertAdminCustomerPasswordAccess(actor, customerId);

    const { customer, authUser } = await this.findCustomerWithAuthAccount(customerId);
    const normalizedEmail = String(customer.email || '').trim().toLowerCase();
    const cleanPhone = String(customer.phone || '').trim() || null;

    const conflicts: any[] = [];
    if (normalizedEmail) {
      const emailUsers = await this.prisma.user.findMany({
        where: {
          email: { equals: normalizedEmail, mode: 'insensitive' },
          deletedAt: null,
          NOT: { customerId: customer.id },
        },
        select: { id: true, customerId: true, email: true, phone: true, isVerified: true, isActive: true },
        take: 10,
      });
      for (const u of emailUsers) {
        conflicts.push({
          identifierType: 'EMAIL',
          maskedIdentifier: this.maskLoginIdentifier(u.email),
          conflictingUserId: u.id,
          conflictingCustomerId: u.customerId,
          isVerified: u.isVerified,
          isActive: u.isActive,
        });
      }
    }
    if (cleanPhone) {
      const phoneUsers = await this.prisma.user.findMany({
        where: {
          phone: cleanPhone,
          deletedAt: null,
          NOT: { customerId: customer.id },
        },
        select: { id: true, customerId: true, email: true, phone: true, isVerified: true, isActive: true },
        take: 10,
      });
      for (const u of phoneUsers) {
        if (!conflicts.some((c) => c.conflictingUserId === u.id)) {
          conflicts.push({
            identifierType: 'PHONE',
            maskedIdentifier: this.maskLoginIdentifier(u.phone),
            conflictingUserId: u.id,
            conflictingCustomerId: u.customerId,
            isVerified: u.isVerified,
            isActive: u.isActive,
          });
        }
      }
    }

    return {
      customerId: customer.id,
      customerName: customer.companyName || customer.name,
      hasOwnAuthAccount: Boolean(authUser),
      ownUserId: authUser?.id ?? null,
      conflictCount: conflicts.length,
      conflicts,
    };
  }

  async resolveCustomerLoginConflict(
    id: string | number,
    actor: any,
    body: { targetUserId: number; confirm?: boolean; reason?: string },
  ) {
    const customerId = await this.resolveOrMaterializeCustomerId(id);
    this.assertAdminCustomerPasswordAccess(actor, customerId);

    if (body?.confirm !== true) {
      throw new BadRequestException('Explicit confirmation (confirm: true) is required to link an existing login account.');
    }
    const reason = String(body?.reason || '').trim();
    if (!reason) {
      throw new BadRequestException('An audit reason is required to resolve a login account conflict.');
    }
    const targetUserId = Number(body?.targetUserId);
    if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
      throw new BadRequestException('A valid targetUserId is required.');
    }

    const { customer } = await this.findCustomerWithAuthAccount(customerId);
    const result = await this.prisma.$transaction(async (tx) => {
      const targetUser = await tx.user.findUnique({
        where: { id: targetUserId },
        select: { id: true, customerId: true, email: true, phone: true, deletedAt: true },
      });
      if (!targetUser || targetUser.deletedAt) {
        throw new NotFoundException(`User #${targetUserId} not found.`);
      }
      const previousCustomerId = targetUser.customerId ?? null;

      let customerRole = await tx.role.findFirst({
        where: { customerId: customer.id, type: RoleType.CUSTOMER_ADMIN, deletedAt: null },
      });
      if (!customerRole) {
        customerRole = await tx.role.create({
          data: {
            customerId: customer.id,
            name: 'Customer Administrator',
            type: RoleType.CUSTOMER_ADMIN,
            description: 'Customer portal access',
          },
        });
      }

      await tx.user.update({
        where: { id: targetUserId },
        data: { customerId: customer.id, isActive: customer.isActive !== false },
      });
      const hasRole = await tx.userRole?.findFirst?.({
        where: { userId: targetUserId, roleId: customerRole.id },
        select: { userId: true },
      });
      if (!hasRole) {
        await tx.userRole.create({ data: { userId: targetUserId, roleId: customerRole.id } });
      }

      await tx.auditLog?.create?.({
        data: {
          customerId: customer.id,
          userId: actor?.id ? Number(actor.id) : undefined,
          action: 'CUSTOMER_LOGIN_CONFLICT_RESOLVED',
          module: 'CUSTOMERS',
          entityType: 'User',
          entityId: String(targetUserId),
          description: `Linked existing User #${targetUserId} from Customer #${previousCustomerId ?? 'none'} to Customer #${customer.id}. Reason: ${reason}`,
          details: {
            previousCustomerId,
            canonicalCustomerId: customer.id,
            targetUserId,
            maskedEmail: this.maskLoginIdentifier(targetUser.email),
            reason,
          },
        },
      });

      return { previousCustomerId, targetUserId };
    });

    return {
      success: true,
      customerId: customer.id,
      userId: result.targetUserId,
      previousCustomerId: result.previousCustomerId,
      message: 'Existing login account verified and linked to customer (existing password and history preserved).',
    };
  }

  async generateCustomerCalendarSchedulePdf(
    customerId: number,
    options?: { month?: number; year?: number },
  ): Promise<{ buffer: Buffer; filename: string; activityCount: number }> {
    const numCustomerId = Number(customerId);
    if (!Number.isInteger(numCustomerId) || numCustomerId <= 0) {
      throw new BadRequestException('Valid customer ID is required.');
    }

    const customer = await this.prisma.customer.findFirst({
      where: { id: numCustomerId, deletedAt: null },
      include: { assignedEmployeeRel: true },
    });
    if (!customer) {
      throw new NotFoundException('Customer account not found or has been deleted.');
    }

    const now = new Date();
    const subscriptions = await this.prisma.customerSubscription.findMany({
      where: {
        customerId: numCustomerId,
        deletedAt: null,
        status: { notIn: [SubscriptionStatus.CANCELED, SubscriptionStatus.EXPIRED] },
      },
      include: { plan: true },
      orderBy: [{ status: 'asc' }, { endDate: 'desc' }, { id: 'desc' }],
    });

    const activeSubs = subscriptions.filter(
      (s: any) =>
        s.status === SubscriptionStatus.ACTIVE &&
        (!s.endDate || new Date(s.endDate).getTime() >= now.getTime()),
    );
    const activeSub =
      activeSubs[0] ||
      subscriptions.find(
        (s: any) => !s.endDate || new Date(s.endDate).getTime() >= now.getTime(),
      );

    if (!activeSub) {
      throw new NotFoundException('No active subscription found for calendar PDF export.');
    }

    const activeSubIds =
      activeSubs.length > 0 ? activeSubs.map((s: any) => s.id) : [activeSub.id];

    const fetchActivities = () =>
      Promise.all([
        (this.prisma as any).work?.findMany
          ? (this.prisma as any).work.findMany({
              where: {
                customerId: numCustomerId,
                OR: [{ subscriptionId: { in: activeSubIds } }, { subscriptionId: null }],
              },
              include: { assignedTo: true },
              orderBy: [{ scheduledDate: 'asc' }, { id: 'asc' }],
            })
          : Promise.resolve([]),
        this.prisma.monthlySchedule?.findMany
          ? this.prisma.monthlySchedule.findMany({
              where: {
                customerId: numCustomerId,
                subscriptionId: { in: activeSubIds },
                deletedAt: null,
              },
              include: { assignedEmployee: true },
              orderBy: [{ year: 'asc' }, { month: 'asc' }, { startDate: 'asc' }],
            })
          : Promise.resolve([]),
      ]);

    let [works, monthlySchedules] = await fetchActivities();

    // Idempotent recovery: if an ACTIVE subscription has no generated activities yet,
    // trigger calendar generation once before reporting 404.
    if (
      (works?.length || 0) === 0 &&
      (monthlySchedules?.length || 0) === 0 &&
      this.workService?.generatePlanSchedules
    ) {
      const eligibleToGenerate = (activeSubs.length > 0 ? activeSubs : [activeSub]).filter(
        (s: any) =>
          s.status === SubscriptionStatus.ACTIVE &&
          s.calendarGenerationStatus !== 'CANCELLED',
      );
      if (eligibleToGenerate.length > 0) {
        for (const s of eligibleToGenerate) {
          await this.workService
            .generatePlanSchedules(numCustomerId, s.id)
            .catch(() => null);
        }
        [works, monthlySchedules] = await fetchActivities();
      }
    }

    const formatTzDate = (dt: Date | string | null | undefined) => {
      if (!dt) return 'N/A';
      const d = new Date(dt);
      if (Number.isNaN(d.getTime())) return 'N/A';
      return d.toLocaleDateString('en-IN', {
        timeZone: BUSINESS_TIMEZONE,
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
    };

    const formatDayOfWeek = (dt: Date | string) => {
      const d = new Date(dt);
      if (Number.isNaN(d.getTime())) return '';
      return d.toLocaleDateString('en-IN', { timeZone: BUSINESS_TIMEZONE, weekday: 'long' });
    };

    const formatMonthLabel = (dt: Date | string) => {
      const d = new Date(dt);
      if (Number.isNaN(d.getTime())) return '';
      return d.toLocaleDateString('en-IN', {
        timeZone: BUSINESS_TIMEZONE,
        month: 'long',
        year: 'numeric',
      });
    };

    const defaultEmployee =
      (customer.assignedEmployeeRel
        ? `${customer.assignedEmployeeRel.firstName || ''} ${customer.assignedEmployeeRel.lastName || ''}`.trim()
        : '') ||
      String(customer.assignedEmployee || '').trim() ||
      'Assigned Representative';

    const seenWorkIds = new Set<number>();
    const rawItems: Array<{ sortMs: number; item: CustomerCalendarScheduleActivity }> = [];

    for (const w of works || []) {
      if (w.id != null && seenWorkIds.has(Number(w.id))) continue;
      if (w.id != null) seenWorkIds.add(Number(w.id));
      const d = new Date(w.scheduledDate);
      if (Number.isNaN(d.getTime())) continue;
      if (options?.month && d.getUTCMonth() + 1 !== options.month) continue;
      if (options?.year && d.getUTCFullYear() !== options.year) continue;

      const emp = w.assignedTo
        ? `${w.assignedTo.firstName || ''} ${w.assignedTo.lastName || ''}`.trim()
        : defaultEmployee;
      rawItems.push({
        sortMs: d.getTime(),
        item: {
          date: formatTzDate(d),
          isoDate: d.toISOString(),
          dayOfWeek: formatDayOfWeek(d),
          monthLabel: formatMonthLabel(d),
          startTime: w.scheduledTime || '10:00 AM',
          endTime: '11:00 AM',
          activityName: w.title || String(w.workType || 'Scheduled Work'),
          workDescription: w.description || w.notes || `${activeSub.plan?.name || 'Plan'} deliverable`,
          assignedEmployee: emp || defaultEmployee,
          status: String(w.status || 'SCHEDULED'),
          instructions: w.notes || undefined,
        },
      });
    }

    if (rawItems.length === 0) {
      for (const ms of monthlySchedules || []) {
        const d = new Date(ms.startDate);
        if (Number.isNaN(d.getTime())) continue;
        if (options?.month && d.getUTCMonth() + 1 !== options.month) continue;
        if (options?.year && d.getUTCFullYear() !== options.year) continue;
        const emp = ms.assignedEmployee
          ? `${ms.assignedEmployee.firstName || ''} ${ms.assignedEmployee.lastName || ''}`.trim()
          : defaultEmployee;
        rawItems.push({
          sortMs: d.getTime(),
          item: {
            date: formatTzDate(d),
            isoDate: d.toISOString(),
            dayOfWeek: formatDayOfWeek(d),
            monthLabel: formatMonthLabel(d),
            startTime: '10:00 AM',
            endTime: '11:00 AM',
            activityName: ms.title || `${activeSub.plan?.name || 'Plan'} Schedule`,
            workDescription: ms.notes || `${activeSub.plan?.name || 'Subscription'} scheduled milestone`,
            assignedEmployee: emp || defaultEmployee,
            status: String(ms.status || 'PLANNED'),
            instructions: ms.notes || undefined,
          },
        });
      }
    }

    if (rawItems.length === 0) {
      throw new NotFoundException('No scheduled calendar activities found for your active subscription.');
    }

    rawItems.sort((a, b) => a.sortMs - b.sortMs);
    const activities = rawItems.map((r) => r.item);

    const customerName = String(customer.name || customer.companyName || 'Customer').trim();
    const businessName = String(customer.companyName || customer.name || 'Customer').trim();
    const safeName = businessName.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'Customer';
    const filename = `${safeName}_Work_Calendar_Schedule.pdf`;

    const buffer = await generateCustomerWorkCalendarPdfBuffer({
      customerName,
      businessName,
      customerPhone: customer.phone || 'N/A',
      customerEmail: customer.email || 'N/A',
      subscriptionId: activeSub.id,
      companyName: businessName,
      planName:
        activeSubs.length > 1
          ? activeSubs.map((s: any) => s.plan?.name).filter(Boolean).join(', ')
          : activeSub.plan?.name || 'Subscription Plan',
      purchaseDate: formatTzDate(activeSub.createdAt),
      planStartDate: formatTzDate(activeSub.startDate),
      planEndDate: formatTzDate(activeSub.endDate),
      workStartDate: activities[0]?.date || formatTzDate(activeSub.startDate),
      timezone: BUSINESS_TIMEZONE,
      activities,
    });

    return { buffer, filename, activityCount: activities.length };
  }
}
