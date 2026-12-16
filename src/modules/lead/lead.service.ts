import { pickPosProposal } from "../pos/pos-proposal-offer";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { LeadStatus } from "@prisma/client";
import * as bcrypt from "bcrypt";
import * as crypto from "crypto";
import { resolveCustomerDefaultTempPassword } from "../../common/utils/customer-default-password.util";
import { resolveCreatedFrom } from "../../common/utils/platform.util";
import { LeadRepository } from "./lead.repository";
import { NotificationService } from "../notification/notification.service";
import {
  buildPosProposalVariables,
  mappingUsesPosProposalVariables,
} from "../pos/pos-template-variables.util";
import {
  AddLeadImageDto,
  CheckDuplicateDto,
  ConvertLeadDto,
  CreateLeadDto,
  CreateLeadNoteDto,
  CreateLeadStageDto,
  CreateProposalDto,
  FinalCallDto,
  LogFollowUpDto,
  RescheduleFollowUpDto,
  ManageVisitDto,
  RecordPaymentDto,
  ReorderLeadStagesDto,
  StartWorkDto,
  UpdateLeadDto,
  UpdateLeadStageDto,
  UpdateLeadStatusDto,
  SendLeadWhatsAppDto,
  SendLeadEmailDto,
  normalizeLeadStatus,
} from "./dto/lead.dto";
import { PlanAccessService } from "../subscription/plan-access.service";
import {
  applyWhatsappVariableMapping,
  buildFollowUpTemplateVariables,
  buildStageAutomationIdempotencyKey,
  validateTemplateVariableBag,
  didLeadPipelineStageChange,
  canonicalLeadStageToken,
  isVisitScheduledStageToken,
  isLeadEligibleForVisitorVisitDoneTransition,
  leadStageMatchWhere,
  tenantLeadStageScope,
} from "./lead-stage-automation.util";
import { LeadStageWhatsappDeliveryService } from "./lead-stage-whatsapp-delivery.service";
import { LeadStageEmailDeliveryService } from "./lead-stage-email-delivery.service";
import { PrismaService } from "../../prisma/prisma.service";
import { LeadLimitService } from "../lead-limit/lead-limit.service";
import { EmailService } from "../email/email.service";
import { FinancialMetricsService } from "../invoice/financial-metrics.service";
import {
  EmailTemplateService,
  TELECALLER_STATUS_TO_TEMPLATE_KEY,
  PREDEFINED_SYSTEM_TEMPLATES,
  renderEmailTemplate,
  wrapInQuikboomEmailHtml,
} from "../email/email-template.service";
import {
  WhatsappService,
  STAGE_KEY_TO_WHATSAPP_KEY,
  friendlyWhatsAppErrorMessage,
  WHATSAPP_ERROR_CODES,
} from "../whatsapp/whatsapp.service";
import { isUserSuperAdmin, isUserAdmin } from "../../common/utils/role.util";
import { ContactExtractor } from "../../common/utils/contact-extractor.util";
import { S3Service } from "../s3/s3.service";
import { SendDetailsService } from "../send-details/send-details.service";
import { LeadPlanProposalService } from "./lead-plan-proposal.service";
import {
  CreateCustomPlanProposalDto,
  CreateStandardPlanProposalDto,
  ResendPlanProposalDto,
  SetPlanPreferenceDto,
} from "./dto/lead-plan-proposal.dto";

function maskEmail(email: string): string {
  if (!email || !email.includes("@")) return "***";
  const [user, domain] = email.split("@");
  if (user.length <= 2) return `${user[0]}***@${domain}`;
  return `${user[0]}***${user[user.length - 1]}@${domain}`;
}

function maskPhone(phone?: string | null): string {
  if (!phone) return "none";
  const clean = phone.replace(/\D/g, "");
  if (clean.length <= 4) return "****";
  return `****${clean.slice(-4)}`;
}

function stageTemplateConfigurationStatus(
  channel: "EMAIL" | "WHATSAPP",
  row: any,
): string {
  const status = String(row?.status || "").toUpperCase();
  if (
    ["NOT_CONFIGURED", "INACTIVE", "PENDING_APPROVAL", "REJECTED"].includes(
      status,
    )
  )
    return status;
  if (
    status === "FAILED" &&
    String(row?.error || "")
      .toLowerCase()
      .includes("another workspace")
  )
    return "FAILED";
  if (
    status === "SKIPPED" &&
    /disabled|inactive/i.test(String(row?.error || ""))
  )
    return "INACTIVE";
  const templateId =
    channel === "EMAIL" ? row?.emailTemplateId : row?.metaTemplateId;
  if (templateId == null) return "NOT_CONFIGURED";
  return "CONFIGURED";
}

@Injectable()
export class LeadService {
  private readonly logger = new Logger(LeadService.name);

  constructor(
    private readonly leadRepository: LeadRepository,
    private readonly prisma: PrismaService,
    @Optional() private readonly planAccessService?: PlanAccessService,
    @Optional() private readonly leadLimitService?: LeadLimitService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly emailTemplateService?: EmailTemplateService,
    @Optional() private readonly whatsappService?: WhatsappService,
    @Optional() private readonly s3Service?: S3Service,
    @Optional() private readonly sendDetailsService?: SendDetailsService,
    @Optional()
    private readonly stageWhatsappDeliveryService?: LeadStageWhatsappDeliveryService,
    @Optional()
    private readonly stageEmailDeliveryService?: LeadStageEmailDeliveryService,
    @Optional()
    private readonly leadPlanProposalService?: LeadPlanProposalService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() private readonly financialMetrics?: FinancialMetricsService,
  ) {}

  private getNotificationService(): NotificationService | null {
    if (!this.moduleRef) return null;
    try {
      return this.moduleRef.get(NotificationService, { strict: false });
    } catch {
      return null;
    }
  }

  private async notifyAssignedVisitorVisitScheduled(
    customerId: number,
    leadId: number,
  ) {
    const notificationService = this.getNotificationService();
    if (!notificationService) return;
    try {
      const visit = await this.prisma.visit.findFirst({
        where: {
          customerId,
          leadId,
          status: { in: ["SCHEDULED", "IN_PROGRESS"] },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        include: {
          employee: {
            select: {
              id: true,
              userId: true,
              email: true,
              firstName: true,
              lastName: true,
            },
          },
          lead: {
            select: {
              companyName: true,
              title: true,
              firstName: true,
              lastName: true,
            },
          },
        },
      });
      if (!visit?.employee) return;

      let recipientId = Number(visit.employee.userId) || null;
      if (!recipientId && visit.employee.email) {
        const linkedUser = await this.prisma.user.findFirst({
          where: {
            customerId,
            email: { equals: visit.employee.email.trim(), mode: "insensitive" },
            deletedAt: null,
          },
          select: { id: true },
        });
        recipientId = linkedUser?.id ?? null;
      }
      if (!recipientId) {
        this.logger.warn(
          `[VISIT_SCHEDULED_NOTIFICATION] No linked user for employeeId=${visit.employee.id}`,
        );
        return;
      }

      const name =
        `${visit.lead?.firstName || ""} ${visit.lead?.lastName || ""}`.trim() ||
        visit.lead?.companyName ||
        visit.lead?.title ||
        visit.customerName ||
        "your assigned lead";
      await notificationService.sendPushNotification({
        userId: recipientId,
        customerId,
        title: "Field Visit Scheduled",
        body: `A field visit for ${name} has been scheduled for ${visit.date.toISOString().slice(0, 10)} at ${visit.time || "the scheduled time"}.`,
        type: "VISIT_SCHEDULED",
        data: {
          type: "VISIT_SCHEDULED",
          visitId: String(visit.id),
          leadId: String(leadId),
          employeeId: String(visit.employee.id),
          route: "/visits",
        },
      });
    } catch (error: any) {
      this.logger.warn(
        `[VISIT_SCHEDULED_NOTIFICATION] leadId=${leadId} failed: ${error?.message}`,
      );
    }
  }

  public async sendLeadAssignedNotification(params: {
    customerId: number | string;
    employeeId?: number | string | null;
    userId?: number | string | null;
    leadId: number | string;
    leadName?: string | null;
  }) {
    const notifService = this.getNotificationService();
    if (!notifService) return null;
    return notifService.sendLeadAssignedNotification(params);
  }

  async getSummaryMetrics(customerId: number | string | undefined, user?: any) {
    return this.leadRepository.getSummaryMetrics(customerId, user);
  }

  async convertLead(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: ConvertLeadDto,
    user?: any,
  ) {
    if (await this.leadRepository.isVisitorUser(user))
      throw new ForbiddenException(
        "Visitors cannot convert leads into customers.",
      );
    return this.leadRepository.convertLead(customerId, leadId, userId, dto);
  }

  /**
   * Dedicated mapper to extract and normalize Google Discovery / Google Lead Ads payload structures
   */
  parseGoogleLeadPayload(payload: any): {
    firstName?: string;
    lastName?: string;
    email?: string;
    phone?: string;
    companyName?: string;
    city?: string;
    state?: string;
    googlePlaceId?: string;
    source?: string;
  } {
    if (!payload || typeof payload !== "object") {
      return {};
    }

    const result: {
      firstName?: string;
      lastName?: string;
      email?: string;
      phone?: string;
      companyName?: string;
      city?: string;
      state?: string;
      googlePlaceId?: string;
      source?: string;
    } = {};

    // 1. Unpack nested containers if present (lead_data, google_lead, data, lead)
    const nested =
      payload.lead_data ||
      payload.google_lead ||
      payload.data ||
      payload.lead ||
      {};

    // 2. Unpack Google Lead Ads user_column_data / column_data / form_data / fields
    const colArray =
      payload.user_column_data ||
      payload.column_data ||
      payload.form_data ||
      payload.fields ||
      nested.user_column_data ||
      nested.column_data ||
      nested.form_data ||
      nested.fields;

    if (Array.isArray(colArray)) {
      for (const col of colArray) {
        if (!col || typeof col !== "object") continue;
        const id = String(
          col.column_id ||
            col.column_name ||
            col.field_id ||
            col.key ||
            col.id ||
            col.name ||
            "",
        )
          .toUpperCase()
          .trim();

        const val = col.string_value ?? col.value ?? col.val ?? "";
        const trimmedVal =
          typeof val === "string" ? val.trim() : String(val || "").trim();
        if (!trimmedVal) continue;

        if (id === "FIRST_NAME" || id === "FIRSTNAME" || id === "GIVEN_NAME") {
          if (!result.firstName) result.firstName = trimmedVal;
        } else if (
          id === "LAST_NAME" ||
          id === "LASTNAME" ||
          id === "FAMILY_NAME"
        ) {
          if (!result.lastName) result.lastName = trimmedVal;
        } else if (
          id === "FULL_NAME" ||
          id === "NAME" ||
          id === "CONTACT_NAME"
        ) {
          if (!result.firstName && !result.lastName) {
            const parts = trimmedVal.split(/\s+/);
            result.firstName = parts[0];
            result.lastName = parts.slice(1).join(" ") || parts[0];
          }
        } else if (
          id === "EMAIL" ||
          id === "USER_EMAIL" ||
          id === "WORK_EMAIL" ||
          id === "EMAIL_ADDRESS"
        ) {
          if (!result.email)
            result.email =
              ContactExtractor.normalizeEmail(trimmedVal) || undefined;
        } else if (
          id === "PHONE_NUMBER" ||
          id === "PHONE" ||
          id === "MOBILE" ||
          id === "MOBILE_NUMBER" ||
          id === "USER_PHONE" ||
          id === "WORK_PHONE"
        ) {
          if (!result.phone)
            result.phone =
              ContactExtractor.normalizePhoneNumber(trimmedVal) || undefined;
        } else if (
          id === "COMPANY_NAME" ||
          id === "COMPANY" ||
          id === "BUSINESS_NAME"
        ) {
          if (!result.companyName) result.companyName = trimmedVal;
        } else if (id === "CITY" || id === "LOCATION") {
          if (!result.city) result.city = trimmedVal;
        } else if (id === "STATE" || id === "REGION") {
          if (!result.state) result.state = trimmedVal;
        }
      }
    }

    // 3. Extract direct Google Discovery fields (including snake_case & nested)
    const directFirstName =
      payload.firstName ||
      payload.first_name ||
      nested.firstName ||
      nested.first_name;
    const directLastName =
      payload.lastName ||
      payload.last_name ||
      nested.lastName ||
      nested.last_name;
    const directFullName =
      payload.name ||
      payload.full_name ||
      payload.title ||
      nested.name ||
      nested.full_name;
    const directEmail =
      payload.email ||
      payload.user_email ||
      payload.emailAddress ||
      payload.email_address ||
      nested.email ||
      nested.user_email;
    const directPhone =
      payload.phone ||
      payload.mobile ||
      payload.phoneNumber ||
      payload.phone_number ||
      payload.user_phone ||
      payload.user_phone_number ||
      payload.mobileNumber ||
      payload.contactNumber ||
      nested.phone ||
      nested.mobile ||
      nested.phoneNumber;
    const directCompany =
      payload.companyName ||
      payload.company_name ||
      payload.businessName ||
      payload.business_name ||
      (typeof payload.displayName === "object"
        ? payload.displayName?.text
        : payload.displayName) ||
      payload.placeName ||
      payload.establishmentName ||
      payload.organizationName ||
      payload.formattedName ||
      nested.companyName ||
      nested.company_name ||
      nested.businessName ||
      nested.business_name ||
      (typeof nested.displayName === "object"
        ? nested.displayName?.text
        : nested.displayName);
    const directPlaceId =
      payload.googlePlaceId ||
      payload.placeId ||
      payload.place_id ||
      payload.lead_id ||
      nested.googlePlaceId ||
      nested.lead_id;

    const isGenericContact = (s: any) => {
      if (!s || typeof s !== "string") return true;
      const t = s.trim();
      return (
        !t ||
        t === "Business Lead" ||
        t === "Direct Lead" ||
        t === "New Lead" ||
        t === "Business Owner" ||
        t === "Unknown Business" ||
        t === "Business" ||
        t === "Lead" ||
        t.startsWith("places/")
      );
    };

    if (
      !result.firstName &&
      directFirstName &&
      !isGenericContact(directFirstName)
    )
      result.firstName = String(directFirstName).trim();
    if (!result.lastName && directLastName && !isGenericContact(directLastName))
      result.lastName = String(directLastName).trim();
    if (
      !result.firstName &&
      !result.lastName &&
      directFullName &&
      !isGenericContact(directFullName) &&
      (directFullName === payload.title ||
        directFullName === payload.name ||
        (directFullName !== directCompany &&
          directFullName !== payload.companyName &&
          directFullName !== payload.businessName))
    ) {
      const parts = String(directFullName).trim().split(/\s+/);
      result.firstName = parts[0];
      result.lastName = parts.slice(1).join(" ") || parts[0];
    }
    if (
      result.firstName === "Business" &&
      (result.lastName === "Lead" ||
        result.lastName === "Owner" ||
        result.lastName === "Prospect")
    ) {
      result.firstName = undefined;
      result.lastName = undefined;
    }
    if (!result.email && directEmail)
      result.email = ContactExtractor.normalizeEmail(directEmail) || undefined;
    if (!result.phone && directPhone)
      result.phone =
        ContactExtractor.normalizePhoneNumber(directPhone) || undefined;
    if (
      !result.companyName &&
      directCompany &&
      directCompany !== "Business Lead" &&
      directCompany !== "Direct Lead" &&
      directCompany !== "New Lead"
    )
      result.companyName = String(directCompany).trim();
    if (!result.googlePlaceId && directPlaceId)
      result.googlePlaceId = String(directPlaceId).trim();

    return result;
  }

  private sanitizeLeadFields<T extends Record<string, any>>(dto: T): T {
    const isInvalid = (v: any) => {
      if (v === null || v === undefined) return true;
      if (typeof v === "string") {
        const t = v.trim();
        if (!t) return true;
        const u = t.toUpperCase();
        return (
          u === "N/A" ||
          u === "NA" ||
          u === "NONE" ||
          u === "NULL" ||
          u === "-" ||
          u === "UNDEFINED"
        );
      }
      return false;
    };

    const cleaned = { ...dto } as any;

    // Resolve company / business name aliases directly
    const directResolvedCompany =
      cleaned.companyName ||
      cleaned.company_name ||
      cleaned.businessName ||
      cleaned.business_name ||
      (typeof cleaned.displayName === "object"
        ? cleaned.displayName?.text
        : cleaned.displayName) ||
      cleaned.placeName ||
      cleaned.establishmentName ||
      cleaned.organizationName ||
      cleaned.formattedName;
    if (
      directResolvedCompany &&
      directResolvedCompany !== "Business Lead" &&
      directResolvedCompany !== "Direct Lead" &&
      directResolvedCompany !== "New Lead" &&
      !isInvalid(directResolvedCompany)
    ) {
      cleaned.companyName = String(directResolvedCompany).trim();
    } else if (
      cleaned.name &&
      typeof cleaned.name === "string" &&
      cleaned.name.trim() !== "Business Lead" &&
      cleaned.name.trim() !== "Direct Lead" &&
      cleaned.name.trim() !== "New Lead" &&
      !cleaned.name.startsWith("places/")
    ) {
      cleaned.companyName = cleaned.name.trim();
    }

    // 0. Extract from Google Discovery / Google Lead payload if present
    const isGooglePayload =
      (cleaned.source &&
        String(cleaned.source).toUpperCase().includes("DISCOVERY")) ||
      (cleaned.source &&
        String(cleaned.source).toUpperCase().includes("GOOGLE")) ||
      cleaned.user_column_data ||
      cleaned.column_data ||
      cleaned.form_data ||
      cleaned.fields ||
      cleaned.google_key ||
      cleaned.lead_id;

    if (isGooglePayload) {
      const googleData = this.parseGoogleLeadPayload(cleaned);
      if (googleData.firstName && !cleaned.firstName && !cleaned.first_name)
        cleaned.firstName = googleData.firstName;
      if (googleData.lastName && !cleaned.lastName && !cleaned.last_name)
        cleaned.lastName = googleData.lastName;
      if (googleData.email && !cleaned.email && !cleaned.emailAddress)
        cleaned.email = googleData.email;
      if (googleData.phone && !cleaned.phone && !cleaned.mobile)
        cleaned.phone = googleData.phone;
      if (
        googleData.companyName &&
        (!cleaned.companyName || cleaned.companyName === "Business Lead")
      )
        cleaned.companyName = googleData.companyName;
      if (googleData.city && !cleaned.city) cleaned.city = googleData.city;
      if (googleData.state && !cleaned.state) cleaned.state = googleData.state;
      if (googleData.googlePlaceId && !cleaned.googlePlaceId)
        cleaned.googlePlaceId = googleData.googlePlaceId;
    }

    // Normalize source for Google Discovery
    if (
      (cleaned.source &&
        String(cleaned.source).toUpperCase().includes("DISCOVERY")) ||
      cleaned.user_column_data ||
      cleaned.google_key ||
      cleaned.lead_id
    ) {
      if (!cleaned.source) {
        cleaned.source = "Google Discovery";
      }
    }

    // 1. Resolve Contact Phone Aliases (mobile, mobileNumber, phoneNumber, phone_number, user_phone_number, contactNumber, phone)
    const rawPhone =
      cleaned.phone ??
      cleaned.mobile ??
      cleaned.mobileNumber ??
      cleaned.phoneNumber ??
      cleaned.phone_number ??
      cleaned.user_phone ??
      cleaned.user_phone_number ??
      cleaned.contactNumber;
    if (rawPhone !== undefined) {
      if (isInvalid(rawPhone)) {
        cleaned.phone = null;
      } else {
        const isGoogle =
          (cleaned.source &&
            String(cleaned.source).toUpperCase().includes("DISCOVERY")) ||
          (cleaned.source &&
            String(cleaned.source).toUpperCase().includes("GOOGLE")) ||
          cleaned.user_column_data ||
          cleaned.google_key ||
          cleaned.lead_id;
        if (isGoogle) {
          cleaned.phone =
            ContactExtractor.normalizePhoneNumber(rawPhone) ||
            String(rawPhone).trim();
        } else {
          cleaned.phone = String(rawPhone).trim();
        }
      }
    }

    // 2. Resolve Contact Email Aliases (email, emailAddress, user_email, email_address)
    const rawEmail =
      cleaned.email ??
      cleaned.emailAddress ??
      cleaned.user_email ??
      cleaned.email_address;
    if (rawEmail !== undefined) {
      if (isInvalid(rawEmail)) {
        cleaned.email = null;
      } else {
        cleaned.email = ContactExtractor.normalizeEmail(rawEmail);
      }
    }

    // Preserve captureRequestId and sourceRecordId if provided
    if (cleaned.captureRequestId) {
      cleaned.captureRequestId = String(cleaned.captureRequestId).trim();
    }
    if (cleaned.sourceRecordId) {
      cleaned.sourceRecordId = String(cleaned.sourceRecordId).trim();
    }

    // 3. Resolve Contact Name Aliases (firstName, first_name, lastName, last_name, name, full_name)
    let rawFirstName = cleaned.firstName ?? cleaned.first_name;
    let rawLastName = cleaned.lastName ?? cleaned.last_name;
    // A title often contains the contact's full name for manually captured leads.
    // Use it only when there is no explicit company name to avoid treating a
    // business title as a person's name.
    if (
      (!rawFirstName || isInvalid(rawFirstName)) &&
      (!rawLastName || isInvalid(rawLastName)) &&
      (!cleaned.companyName ||
        cleaned.companyName === cleaned.title ||
        cleaned.companyName === cleaned.name ||
        cleaned.name === cleaned.title) &&
      cleaned.title &&
      cleaned.title !== "Business Lead" &&
      cleaned.title !== "Direct Lead" &&
      cleaned.title !== "New Lead" &&
      String(cleaned.title).trim().includes(" ")
    ) {
      const titleParts = String(cleaned.title).trim().split(/\s+/);
      if (titleParts[0]) {
        rawFirstName = titleParts[0];
        rawLastName = titleParts.slice(1).join(" ") || titleParts[0];
      }
    }

    if (
      (!rawFirstName || isInvalid(rawFirstName)) &&
      (!rawLastName || isInvalid(rawLastName)) &&
      (cleaned.name || cleaned.full_name) &&
      cleaned.name !== cleaned.companyName &&
      cleaned.name !== cleaned.title &&
      cleaned.name !== "Business Lead" &&
      cleaned.name !== "Direct Lead" &&
      cleaned.name !== "New Lead"
    ) {
      const parts = String(cleaned.name || cleaned.full_name)
        .trim()
        .split(/\s+/);
      if (parts.length > 0 && parts[0]) {
        rawFirstName = parts[0];
        rawLastName = parts.slice(1).join(" ") || parts[0];
      }
    }

    if (rawFirstName !== undefined) {
      cleaned.firstName = isInvalid(rawFirstName)
        ? ""
        : String(rawFirstName).trim();
    }
    if (rawLastName !== undefined) {
      cleaned.lastName = isInvalid(rawLastName)
        ? ""
        : String(rawLastName).trim();
    }

    if (
      (!cleaned.firstName || !cleaned.lastName) &&
      typeof cleaned.title === "string" &&
      cleaned.title.trim().includes(" ") &&
      (!cleaned.companyName || cleaned.companyName === cleaned.title)
    ) {
      const titleParts = cleaned.title.trim().split(/\s+/);
      cleaned.firstName = cleaned.firstName || titleParts[0];
      cleaned.lastName =
        cleaned.lastName || titleParts.slice(1).join(" ") || titleParts[0];
    }

    // If firstName is still empty, only derive from explicit human name fields (not business title or companyName)
    const rawContactName =
      cleaned.contactName ||
      cleaned.contact_name ||
      cleaned.fullName ||
      cleaned.full_name ||
      cleaned.contactPerson ||
      cleaned.contact_person;
    if (
      !cleaned.firstName &&
      rawContactName &&
      typeof rawContactName === "string" &&
      !rawContactName.startsWith("places/") &&
      rawContactName.trim() !== "Business Lead" &&
      rawContactName.trim() !== "Direct Lead" &&
      rawContactName.trim() !== "New Lead" &&
      rawContactName.trim() !== cleaned.companyName &&
      rawContactName.trim() !== cleaned.title
    ) {
      const parts = rawContactName.trim().split(/\s+/);
      cleaned.firstName = parts[0] || "";
      if (!cleaned.lastName) {
        cleaned.lastName = parts.slice(1).join(" ") || "";
      }
    }

    // 4. Resolve Title if missing or generic placeholder
    if (
      !cleaned.title ||
      isInvalid(cleaned.title) ||
      cleaned.title === "Business Lead" ||
      cleaned.title === "Direct Lead" ||
      cleaned.title === "New Lead"
    ) {
      if (
        cleaned.companyName &&
        cleaned.companyName !== "Business Lead" &&
        cleaned.companyName !== "Direct Lead" &&
        cleaned.companyName !== "New Lead"
      ) {
        cleaned.title = cleaned.companyName;
      } else if (
        cleaned.name &&
        typeof cleaned.name === "string" &&
        cleaned.name.trim() !== "Business Lead" &&
        cleaned.name.trim() !== "Direct Lead" &&
        cleaned.name.trim() !== "New Lead" &&
        !cleaned.name.startsWith("places/")
      ) {
        cleaned.title = cleaned.name.trim();
        cleaned.companyName = cleaned.name.trim();
      } else {
        const fullName = [cleaned.firstName, cleaned.lastName]
          .filter(Boolean)
          .join(" ")
          .trim();
        if (
          fullName &&
          fullName !== "Business Owner" &&
          fullName !== "Unknown Business" &&
          fullName !== "Business Lead" &&
          fullName !== "Direct Lead" &&
          fullName !== "New Lead"
        ) {
          cleaned.title = fullName;
        } else {
          cleaned.title = "";
        }
      }
    }

    // Also ensure companyName is populated from title if companyName was missing or generic
    if (
      !cleaned.companyName ||
      cleaned.companyName === "Business Lead" ||
      cleaned.companyName === "Direct Lead" ||
      cleaned.companyName === "New Lead"
    ) {
      if (
        cleaned.title &&
        cleaned.title !== "Business Lead" &&
        cleaned.title !== "Direct Lead" &&
        cleaned.title !== "New Lead" &&
        cleaned.title !== "Unnamed Business"
      ) {
        cleaned.companyName = cleaned.title;
      } else if (
        cleaned.name &&
        typeof cleaned.name === "string" &&
        cleaned.name.trim() !== "Business Lead" &&
        cleaned.name.trim() !== "Direct Lead" &&
        cleaned.name.trim() !== "New Lead" &&
        !cleaned.name.startsWith("places/")
      ) {
        cleaned.companyName = cleaned.name.trim();
      } else {
        cleaned.companyName = null;
      }
    }

    const optionalKeys = [
      "companyName",
      "website",
      "address",
      "city",
      "location",
      "state",
      "pincode",
      "category",
      "googlePlaceId",
    ];

    for (const key of optionalKeys) {
      if (key in cleaned) {
        if (isInvalid(cleaned[key])) {
          cleaned[key] = null;
        } else if (typeof cleaned[key] === "string") {
          cleaned[key] = cleaned[key].trim();
        }
      }
    }

    // Bi-directional fallback between city and location
    if (!cleaned.city && cleaned.location) {
      cleaned.city = cleaned.location;
    }
    if (!cleaned.location && cleaned.city) {
      cleaned.location = cleaned.city;
    }

    // Fallback for pincode aliases
    if (!cleaned.pincode) {
      const aliasPin =
        cleaned.postalCode ||
        cleaned.zipCode ||
        cleaned.pinCode ||
        cleaned.pin_code;
      if (aliasPin && !isInvalid(aliasPin)) {
        cleaned.pincode = String(aliasPin).trim();
      }
    }

    // Strip transient webhook / mapper fields so Prisma model does not receive unknown properties
    delete cleaned.lead_stage;
    delete cleaned.user_column_data;
    delete cleaned.column_data;
    delete cleaned.form_data;
    delete cleaned.fields;
    delete cleaned.google_key;
    delete cleaned.lead_id;
    delete cleaned.place_id;
    delete cleaned.lead_data;
    delete cleaned.google_lead;
    delete cleaned.user_email;
    delete cleaned.email_address;
    delete cleaned.emailAddress;
    delete cleaned.user_phone;
    delete cleaned.user_phone_number;
    delete cleaned.phone_number;
    delete cleaned.mobileNumber;
    delete cleaned.contactNumber;
    delete cleaned.first_name;
    delete cleaned.last_name;
    delete cleaned.postalCode;
    delete cleaned.zipCode;
    delete cleaned.pinCode;
    delete cleaned.pin_code;

    return cleaned;
  }

  private async validateEmployeeAssignment(
    customerId: number | string,
    assignedToId?: number | string | null,
    currentAssignedToId?: number | null,
    currentEmployeeId?: number | null,
  ): Promise<
    { assignedToId: number | null; employeeId: number | null } | undefined
  > {
    if (assignedToId === undefined) {
      return undefined;
    }

    if (
      assignedToId === null ||
      assignedToId === "" ||
      assignedToId === 0 ||
      assignedToId === "0"
    ) {
      return { assignedToId: null, employeeId: null };
    }

    const targetId = Number(assignedToId);
    if (isNaN(targetId)) {
      throw new BadRequestException(
        "Invalid employee ID provided for lead assignment",
      );
    }

    // Look up by userId (User table PK) OR by employee record id
    const employee = await this.prisma.employee.findFirst({
      where: {
        OR: [{ userId: targetId }, { id: targetId }],
        customerId: Number(customerId),
      },
      include: {
        department: true,
        designation: true,
        teamMembers: {
          include: {
            team: true,
          },
        },
        ledTeams: true,
      },
    });

    if (!employee) {
      throw new BadRequestException(
        "Assigned employee does not exist in this workspace",
      );
    }

    if (employee.status !== "ACTIVE") {
      throw new BadRequestException(
        "Cannot assign lead to an inactive employee",
      );
    }

    // Requirement 7: If this is the current assignment on an existing lead, preserve historical assignment
    const isHistoricalPreserved =
      (currentAssignedToId != null &&
        (targetId === currentAssignedToId ||
          employee.userId === currentAssignedToId)) ||
      (currentEmployeeId != null &&
        (targetId === currentEmployeeId || employee.id === currentEmployeeId));

    if (!isHistoricalPreserved) {
      // Validate that the assigned employee belongs to the Sales or BPO team / department / designation
      const isSalesOrBpoEmployee =
        // 1. Team member of a team containing 'SALES' or 'BPO'
        employee.teamMembers?.some(
          (tm: any) =>
            /SALES|BPO/i.test(tm.team?.name || "") ||
            /SALES|BPO/i.test(tm.team?.description || ""),
        ) ||
        // 2. Leader of a team containing 'SALES' or 'BPO'
        employee.ledTeams?.some(
          (t: any) =>
            /SALES|BPO/i.test(t.name || "") ||
            /SALES|BPO/i.test(t.description || ""),
        ) ||
        // 3. Department containing 'SALES' or 'BPO'
        /SALES|BPO/i.test(employee.department?.name || "") ||
        /SALES|BPO/i.test(employee.department?.code || "") ||
        // 4. Designation containing 'SALES' or 'BPO'
        /SALES|BPO/i.test(employee.designation?.name || "") ||
        /SALES|BPO/i.test(employee.designation?.code || "");

      if (!isSalesOrBpoEmployee) {
        throw new BadRequestException(
          "Lead can only be assigned to an active BPO team employee or Sales department",
        );
      }
    }

    this.logger.log(
      `[LEAD_ASSIGNMENT] Assigning lead to employee: employeeId=${employee.id} userId=${employee.userId || targetId} customerId=${customerId}`,
    );

    return {
      assignedToId: employee.userId || targetId,
      employeeId: employee.id,
    };
  }

  async createLead(
    customerId: number | string,
    userOrId: any,
    dto: CreateLeadDto,
    req?: any,
  ) {
    this.logger.log("[NewLeadAutomation] 1. Create Lead request received");

    // Safe debug trace for Google Discovery import debugging
    if (
      String((dto as any).source || "")
        .toUpperCase()
        .includes("GOOGLE") ||
      String((dto as any).source || "")
        .toUpperCase()
        .includes("DISCOVERY")
    ) {
      this.logger.log(
        `[LEAD IMPORT TRACE]\n` +
          `captureRequestId: ${(dto as any).captureRequestId || "N/A"}\n` +
          `source: ${(dto as any).source || "N/A"}\n` +
          `sourceRecordId: ${(dto as any).sourceRecordId || "N/A"}\n` +
          `googlePlaceId: ${(dto as any).googlePlaceId || "N/A"}\n` +
          `businessName: ${(dto as any).businessName || "N/A"}\n` +
          `companyName: ${dto.companyName || "N/A"}\n` +
          `title: ${dto.title || "N/A"}\n` +
          `name: ${(dto as any).name || "N/A"}\n` +
          `phone: ${dto.phone || "N/A"}\n` +
          `email: ${dto.email || "N/A"}\n` +
          `website: ${dto.website || "N/A"}\n` +
          `address: ${dto.address || "N/A"}\n` +
          `rating: ${(dto as any).rating ?? "N/A"}\n` +
          `reviewCount: ${(dto as any).reviewCount ?? "N/A"}\n` +
          `latitude: ${(dto as any).latitude ?? "N/A"}\n` +
          `longitude: ${(dto as any).longitude ?? "N/A"}\n` +
          `socialMedia: ${(dto as any).socialMedia ? "present" : "N/A"}\n` +
          `imageCount: ${((dto as any).photos || (dto as any).googlePhotos || []).length}`,
      );
    }

    const rawInputEmail =
      dto.email ||
      (dto as any).emailAddress ||
      (dto as any).user_email ||
      (dto as any).email_address;
    const hasRawEmail = Boolean(
      rawInputEmail &&
      String(rawInputEmail).trim().length > 0 &&
      ![
        "contact@company.com",
        "placeholder@company.com",
        "example@company.com",
      ].includes(String(rawInputEmail).trim().toLowerCase()),
    );
    this.logger.log(`[NewLeadAutomation] 2. Email received:\n${hasRawEmail}`);

    const isGoogleLead =
      String(dto.source || "")
        .toUpperCase()
        .includes("GOOGLE") ||
      String(dto.source || "")
        .toUpperCase()
        .includes("DISCOVERY") ||
      String(dto.source || "") === "GOOGLE_PLACES" ||
      Boolean(
        (dto as any).user_column_data ||
        (dto as any).column_data ||
        (dto as any).google_key ||
        (dto as any).lead_id,
      );
    const isGoogleDiscovery = isGoogleLead;

    if (isGoogleLead) {
      this.logger.log("[GoogleLead]\nNew Google lead received");
      this.logger.log("[GoogleDiscovery]\nNew lead received");
    } else {
      this.logger.log("[LeadCapture]\nRequest received");
    }

    const hasFirstName = Boolean(
      dto.firstName ||
      (dto as any).first_name ||
      (dto as any).name ||
      (dto as any).full_name,
    );
    const hasLastName = Boolean(
      dto.lastName ||
      (dto as any).last_name ||
      (dto as any).name ||
      (dto as any).full_name,
    );
    const hasEmail = hasRawEmail;
    const hasMobile = Boolean(
      dto.phone ||
      (dto as any).mobile ||
      (dto as any).mobileNumber ||
      (dto as any).phoneNumber ||
      (dto as any).phone_number ||
      (dto as any).user_phone ||
      (dto as any).user_phone_number ||
      (dto as any).contactNumber,
    );

    if (!isGoogleLead) {
      this.logger.log(
        `[LeadCapture]\nFirst name present: ${hasFirstName}\nLast name present: ${hasLastName}\nEmail present: ${hasEmail}\nMobile present: ${hasMobile}`,
      );
    }

    const user = typeof userOrId === "object" ? userOrId : { id: userOrId };
    const isSuperAdmin = isUserSuperAdmin(user);

    if (this.planAccessService && !isSuperAdmin) {
      await this.planAccessService.checkLeadLimit(customerId);
    }

    const userId = Number(user.id);

    const ALL_LEAD_STATUSES: string[] = Object.values(LeadStatus);
    const numCustomerId = Number(customerId);
    let resolvedStageId: number | undefined = dto.stageId
      ? Number(dto.stageId)
      : undefined;
    let resolvedStatus: LeadStatus = LeadStatus.NEW;

    const cleaned = this.sanitizeLeadFields(dto);

    // Pre-transaction resolution from DataCapturePlace for Google Discovery / Data Capture leads
    const isFakeCompanyName =
      !cleaned.companyName ||
      cleaned.companyName === "Business Lead" ||
      cleaned.companyName === "Direct Lead" ||
      cleaned.companyName === "New Lead" ||
      cleaned.companyName === "Unnamed Business" ||
      cleaned.companyName === "Lead" ||
      cleaned.companyName === "Business";

    if (
      isFakeCompanyName ||
      !cleaned.sourceRecordId ||
      !cleaned.googlePlaceId
    ) {
      try {
        let matchingPlace: any = null;
        // Priority 1: Match by googlePlaceId
        if (
          cleaned.googlePlaceId &&
          !cleaned.googlePlaceId.startsWith("custom_")
        ) {
          matchingPlace = await this.prisma.dataCapturePlace.findFirst({
            where: {
              customerId: numCustomerId,
              googlePlaceId: cleaned.googlePlaceId,
              deletedAt: null,
            },
          });
        }
        // Priority 2: Match by sourceRecordId
        if (
          !matchingPlace &&
          cleaned.sourceRecordId &&
          !cleaned.sourceRecordId.startsWith("custom_")
        ) {
          const numSourceId = Number(cleaned.sourceRecordId);
          matchingPlace = await this.prisma.dataCapturePlace.findFirst({
            where: {
              customerId: numCustomerId,
              deletedAt: null,
              OR: [
                ...(!isNaN(numSourceId) && numSourceId > 0
                  ? [{ id: numSourceId }]
                  : []),
                { googlePlaceId: cleaned.sourceRecordId },
                { sourceRecordId: cleaned.sourceRecordId },
              ],
            },
          });
        }
        // Priority 3: Match by captureRequestId (e.g. job-0a2ffd2a_custom_7 -> jobId: job-0a2ffd2a, index: 7)
        if (!matchingPlace && cleaned.captureRequestId) {
          const parsedJobId = cleaned.captureRequestId.includes("_custom_")
            ? cleaned.captureRequestId.split("_custom_")[0]
            : cleaned.captureRequestId.match(/^(job-[a-zA-Z0-9_\-]+)/)?.[1] ||
              cleaned.captureRequestId;
          const idxMatch = cleaned.captureRequestId.match(/_custom_(\d+)/);
          const targetIdx = idxMatch ? parseInt(idxMatch[1], 10) : 0;
          const jobPlaces = await this.prisma.dataCapturePlace.findMany({
            where: {
              customerId: numCustomerId,
              jobId: parsedJobId,
              deletedAt: null,
            },
            orderBy: { id: "asc" },
          });
          if (jobPlaces.length > 0) {
            matchingPlace = jobPlaces[targetIdx] || jobPlaces[0];
          }
        }

        if (matchingPlace) {
          const rawBiz = (matchingPlace.businessName || "").trim();
          if (
            rawBiz &&
            rawBiz !== "Business Lead" &&
            rawBiz !== "Direct Lead" &&
            rawBiz !== "New Lead" &&
            rawBiz !== "Unnamed Business"
          ) {
            cleaned.companyName = rawBiz;
            cleaned.title = rawBiz;
          }
          if (
            !cleaned.googlePlaceId &&
            matchingPlace.googlePlaceId &&
            !matchingPlace.googlePlaceId.startsWith("custom_")
          ) {
            cleaned.googlePlaceId = matchingPlace.googlePlaceId;
          }
          if (!cleaned.sourceRecordId) {
            cleaned.sourceRecordId =
              matchingPlace.sourceRecordId || String(matchingPlace.id);
          }
          if (!cleaned.phone && matchingPlace.phone)
            cleaned.phone = matchingPlace.phone;
          if (!cleaned.email && matchingPlace.email)
            cleaned.email = matchingPlace.email;
          if (!cleaned.website && matchingPlace.website)
            cleaned.website = matchingPlace.website;
          if (!cleaned.address && matchingPlace.address)
            cleaned.address = matchingPlace.address;
          if (!cleaned.category && matchingPlace.category)
            cleaned.category = matchingPlace.category;
          if (
            cleaned.rating === undefined &&
            matchingPlace.rating !== null &&
            matchingPlace.rating !== undefined
          )
            cleaned.rating = Number(matchingPlace.rating);
          if (
            cleaned.reviewCount === undefined &&
            matchingPlace.reviewCount !== null &&
            matchingPlace.reviewCount !== undefined
          )
            cleaned.reviewCount = Number(matchingPlace.reviewCount);
          if (
            cleaned.latitude === undefined &&
            matchingPlace.latitude !== null &&
            matchingPlace.latitude !== undefined
          )
            cleaned.latitude = Number(matchingPlace.latitude);
          if (
            cleaned.longitude === undefined &&
            matchingPlace.longitude !== null &&
            matchingPlace.longitude !== undefined
          )
            cleaned.longitude = Number(matchingPlace.longitude);
        }
      } catch (placeErr: any) {
        this.logger.warn(
          `[LeadService] DataCapturePlace pre-resolution warning: ${placeErr?.message}`,
        );
      }
    }

    // Ensure business name does NOT become contact name
    if (
      cleaned.firstName === "Business" &&
      (cleaned.lastName === "Lead" ||
        cleaned.lastName === "Owner" ||
        cleaned.lastName === "Prospect" ||
        !cleaned.lastName)
    ) {
      cleaned.firstName = "";
      cleaned.lastName = "";
    }
    if (
      cleaned.firstName &&
      cleaned.companyName &&
      cleaned.firstName.toLowerCase() === cleaned.companyName.toLowerCase() &&
      cleaned.companyName !== cleaned.title
    ) {
      cleaned.firstName = "";
    }
    if (
      cleaned.lastName &&
      cleaned.companyName &&
      cleaned.lastName.toLowerCase() === cleaned.companyName.toLowerCase() &&
      cleaned.companyName !== cleaned.title
    ) {
      cleaned.lastName = "";
    }

    // Ensure title matches companyName if title was placeholder
    if (
      cleaned.companyName &&
      cleaned.companyName !== "Business Lead" &&
      cleaned.companyName !== "Direct Lead" &&
      cleaned.companyName !== "New Lead" &&
      cleaned.companyName !== "Unnamed Business"
    ) {
      if (
        !cleaned.title ||
        cleaned.title === "Business Lead" ||
        cleaned.title === "Direct Lead" ||
        cleaned.title === "New Lead" ||
        cleaned.title === "Unnamed Business"
      ) {
        cleaned.title = cleaned.companyName;
      }
    }

    if (isGoogleLead) {
      this.logger.log(
        `[GoogleDiscovery]\nFirst name present: ${Boolean(cleaned.firstName)}\nLast name present: ${Boolean(cleaned.lastName)}\nEmail present: ${Boolean(cleaned.email)}\nMobile present: ${Boolean(cleaned.phone)}`,
      );
      this.logger.log("[GoogleDiscovery]\nMapping completed");
    } else {
      this.logger.log("[LeadCapture]\nMapped Lead fields successfully");
    }

    // 1. Check idempotency if captureRequestId is present (rapid double-click protection)
    if (cleaned.captureRequestId) {
      const reqWhere: any = {
        customerId: numCustomerId,
        captureRequestId: cleaned.captureRequestId,
        deletedAt: null,
      };
      if (cleaned.sourceRecordId || cleaned.googlePlaceId) {
        reqWhere.OR = [
          ...(cleaned.sourceRecordId
            ? [{ sourceRecordId: cleaned.sourceRecordId }]
            : []),
          ...(cleaned.googlePlaceId
            ? [{ googlePlaceId: cleaned.googlePlaceId }]
            : []),
        ];
      }
      const existingLeadByReq = await this.prisma.lead.findFirst({
        where: reqWhere,
        include: { stage: true },
      });
      if (existingLeadByReq) {
        this.logger.log(
          `[DATA CAPTURE DEBUG] Idempotency match found for captureRequestId: ${cleaned.captureRequestId}`,
        );
        return this.getLeadById(customerId, existingLeadByReq.id);
      }
    }

    // 2. Check if an existing Lead exists for this customer (Create vs Update)
    let existingLead: any = null;
    const lookupConditions: any[] = [];
    if (cleaned.googlePlaceId) {
      lookupConditions.push({ googlePlaceId: cleaned.googlePlaceId });
    }
    if (
      cleaned.phone &&
      cleaned.phone !== "N/A" &&
      cleaned.phone.length >= 10
    ) {
      lookupConditions.push({ phone: cleaned.phone });
    }
    if (cleaned.email && cleaned.email.includes("@")) {
      lookupConditions.push({ email: cleaned.email });
    }

    if (lookupConditions.length > 0 && isGoogleLead) {
      existingLead = await this.prisma.lead.findFirst({
        where: {
          customerId: numCustomerId,
          deletedAt: null,
          OR: lookupConditions,
        },
        include: {
          stage: true,
        },
      });
    }

    this.logger.log(
      `[DATA CAPTURE DEBUG]\n` +
        `captureRequestId: ${cleaned.captureRequestId || "none"}\n` +
        `source: ${dto.source || "GOOGLE_PLACES"}\n` +
        `sourceRecordId: ${cleaned.sourceRecordId || cleaned.googlePlaceId || "none"}\n` +
        `companyName: ${cleaned.companyName || cleaned.title}\n` +
        `normalizedPhone: ${cleaned.phone || "none"}\n` +
        `normalizedEmail: ${cleaned.email || "none"}\n` +
        `existingLeadId: ${existingLead?.id || "none"}`,
    );

    if (existingLead && isGoogleLead) {
      this.logger.log("[GoogleLead]\nExisting lead found: true");
      this.logger.log("[GoogleDiscovery]\nExisting lead found: true");
      const preservedStageName =
        existingLead.stage?.name || existingLead.status || "Negotiation";
      this.logger.log(
        `[GoogleLead]\nPreserving existing stage: ${preservedStageName}`,
      );
      this.logger.log(
        `[GoogleDiscovery]\nPreserving existing stage: ${preservedStageName}`,
      );

      // Update existing lead without overwriting non-empty fields with blank/null
      const updateData: any = {};
      if (cleaned.firstName) updateData.firstName = cleaned.firstName;
      if (cleaned.lastName) updateData.lastName = cleaned.lastName;
      if (cleaned.phone) updateData.phone = cleaned.phone;
      if (cleaned.email) updateData.email = cleaned.email;
      if (cleaned.companyName) updateData.companyName = cleaned.companyName;
      if (cleaned.city) updateData.city = cleaned.city;
      if (cleaned.state) updateData.state = cleaned.state;
      if (cleaned.category) updateData.category = cleaned.category;
      if (cleaned.website) updateData.website = cleaned.website;
      if (cleaned.address) updateData.address = cleaned.address;
      if (cleaned.googlePlaceId && !existingLead.googlePlaceId)
        updateData.googlePlaceId = cleaned.googlePlaceId;

      await this.leadRepository.update(customerId, existingLead.id, updateData);
      await this.leadRepository.logTimeline(
        existingLead.id,
        "LEAD_UPDATED",
        `Lead updated from ${dto.source || "Google Discovery"}`,
      );

      this.logger.log(
        `[GoogleDiscovery]\nCreating/updating Lead\n\nLead ID: ${existingLead.id}`,
      );

      return this.getLeadById(customerId, existingLead.id);
    }

    if (isGoogleLead) {
      this.logger.log("[GoogleLead]\nExisting lead found: false");
      this.logger.log("[GoogleLead]\nInitial CRM stage resolved: NEW");
      this.logger.log("[GoogleLead]\nCreating Lead");
      this.logger.log("[GoogleDiscovery]\nExisting lead found: false");
      this.logger.log("[GoogleDiscovery]\nAssigning initial CRM stage: New");

      if (!isNaN(numCustomerId) && numCustomerId > 0) {
        try {
          await this.leadRepository.ensureDefaultStagesForCustomer(
            numCustomerId,
          );
        } catch (_) {}
      }

      // For a BRAND-NEW Google Discovery / Google Places lead, stage MUST always be New
      resolvedStatus = LeadStatus.NEW;
      let newStage = await this.prisma.leadStage.findFirst({
        where: {
          customerId: numCustomerId,
          key: "NEW",
          deletedAt: null,
          isActive: true,
        },
        orderBy: { sortOrder: "asc" },
      });
      if (!newStage) {
        newStage = await this.prisma.leadStage.findFirst({
          where: {
            customerId: null,
            key: "NEW",
            deletedAt: null,
            isActive: true,
          },
          orderBy: { sortOrder: "asc" },
        });
      }
      if (!newStage) {
        newStage = await this.prisma.leadStage.findFirst({
          where: {
            key: "NEW",
            deletedAt: null,
          },
          orderBy: { id: "asc" },
        });
      }
      if (newStage) {
        resolvedStageId = newStage.id;
      }
    } else {
      if (resolvedStageId) {
        const stage = await this.leadRepository.findStageById(resolvedStageId);
        if (stage) {
          const normKey = normalizeLeadStatus(stage.key);
          const requestedNew =
            !dto.status || normalizeLeadStatus(dto.status) === "NEW";
          if (requestedNew && normKey !== "NEW") {
            // Prevent stale frontend stageId (e.g. HOT_DEAL first in pipeline) from overriding NEW
            resolvedStageId = undefined;
            resolvedStatus = LeadStatus.NEW;
          } else if (ALL_LEAD_STATUSES.includes(normKey)) {
            resolvedStatus = normKey as LeadStatus;
          }
        }
      } else if (dto.status) {
        const normStatus = normalizeLeadStatus(dto.status);
        if (ALL_LEAD_STATUSES.includes(normStatus)) {
          resolvedStatus = normStatus as LeadStatus;
        }
      }

      // Guarantee newly created leads have a valid persisted stageId
      if (!resolvedStageId && this.prisma.leadStage) {
        if (!isNaN(numCustomerId) && numCustomerId > 0) {
          try {
            await this.leadRepository.ensureDefaultStagesForCustomer(
              numCustomerId,
            );
          } catch (_) {}
        }
        let defaultStage = await this.prisma.leadStage.findFirst({
          where: {
            customerId: numCustomerId,
            key: resolvedStatus || "NEW",
            deletedAt: null,
            isActive: true,
          },
          orderBy: { sortOrder: "asc" },
        });
        if (!defaultStage) {
          defaultStage = await this.prisma.leadStage.findFirst({
            where: {
              customerId: null,
              key: resolvedStatus || "NEW",
              deletedAt: null,
              isActive: true,
            },
            orderBy: { sortOrder: "asc" },
          });
        }
        if (defaultStage) {
          resolvedStageId = defaultStage.id;
        }
      }
    }

    const assignment = await this.validateEmployeeAssignment(
      customerId,
      cleaned.assignedToId,
    );
    const resolvedCreatedFrom = resolveCreatedFrom(
      req,
      userOrId,
      cleaned.createdFrom,
    );

    // Pre-transaction resolution: Fetch employee permissions and limit configuration outside transaction
    const hasEligibilityMethod =
      typeof this.leadLimitService?.resolveAndValidateEmployeeEligibility ===
      "function";
    const eligibility = hasEligibilityMethod
      ? await this.leadLimitService.resolveAndValidateEmployeeEligibility(
          customerId,
          user,
        )
      : { employeeId: null, isExempt: true };

    const isEmployeeCreated =
      Boolean(
        eligibility?.employeeId || user?.employee?.id || user?.employeeId,
      ) || resolvedCreatedFrom === "MOBILE_APP";

    const sanitizedDto = {
      ...cleaned,
      source:
        cleaned.source ||
        (isGoogleDiscovery
          ? "Google Discovery"
          : isEmployeeCreated
            ? "Employee App"
            : "WEBSITE"),
      status: resolvedStatus,
      createdFrom: resolvedCreatedFrom,
      ...(resolvedStageId ? { stageId: resolvedStageId } : {}),
      ...(assignment !== undefined
        ? {
            assignedToId: assignment.assignedToId,
            employeeId: assignment.employeeId,
          }
        : {}),
    };

    const txStartTime = Date.now();
    // Concurrency-safe atomic check and lead creation within a transaction
    const lead = await this.prisma.$transaction(
      async (tx) => {
        let employeeId: number | null = eligibility.employeeId;
        if (this.leadLimitService) {
          if (
            hasEligibilityMethod &&
            typeof this.leadLimitService.enforceLeadLimitInTransaction ===
              "function"
          ) {
            const limitRes =
              await this.leadLimitService.enforceLeadLimitInTransaction(
                tx,
                customerId,
                user,
                eligibility,
              );
            employeeId = limitRes.employeeId;
          } else {
            const limitRes =
              await this.leadLimitService.validateAndConsumeLeadLimit(
                tx,
                customerId,
                user,
              );
            employeeId = limitRes.employeeId;
          }
        }
        return this.leadRepository.create(
          customerId,
          userId,
          sanitizedDto as any,
          employeeId,
          tx,
        );
      },
      {
        maxWait: 10000,
        timeout: 15000,
      },
    );
    this.logger.log(
      `[LeadCapture] Transaction committed in ${Date.now() - txStartTime}ms for lead #${lead.id}`,
    );

    if (isGoogleDiscovery) {
      this.logger.log(
        `[GoogleDiscovery]\nCreating/updating Lead\n\nLead ID: ${lead.id}`,
      );
    } else {
      this.logger.log(
        `[LeadCapture]\nLead created/updated:\nLead ID: ${lead.id}`,
      );
    }

    await this.leadRepository.logTimeline(
      lead.id,
      "LEAD_CREATED",
      `Lead "${lead.title}" was created via ${dto.source || "WEBSITE"}`,
      { source: dto.source, value: dto.value },
    );

    // Retrieve fresh lead with stage and customer relations populated
    const createdLead = await this.getLeadById(customerId, lead.id).catch(
      () => lead,
    );
    const initialStageName =
      createdLead.stage?.name || createdLead.status || "New";
    const savedEmailExists = Boolean(
      createdLead.email && createdLead.email.trim().length > 0,
    );

    if (isGoogleLead) {
      this.logger.log(
        `[GoogleLead]\nLead created:\nLead ID: ${createdLead.id}\nStage: NEW`,
      );
      this.logger.log("[GoogleLead]\nNew-stage automation triggered");
      this.logger.log(
        `[GoogleDiscovery]\nLead created:\nLead ID: ${createdLead.id}\nStage: ${initialStageName}`,
      );
      this.logger.log("[GoogleDiscovery]\nNew-stage automation triggered");
    }

    this.logger.log(
      `[NewLeadAutomation] 3. Lead created:\nLead ID = ${createdLead.id}`,
    );
    this.logger.log(
      `[NewLeadAutomation] 4. Saved email exists:\n${savedEmailExists}`,
    );
    this.logger.log(
      `[NewLeadAutomation] 5. Initial stage:\n${initialStageName}`,
    );
    this.logger.log(
      `[NewLead]\nEmail received: ${hasRawEmail}\nEmail saved: ${savedEmailExists}\nStage: ${initialStageName}`,
    );

    this.logger.log(`[LeadNotification] 1. New lead creation received`);
    this.logger.log(`[LeadNotification] 2. Database update successful`);
    this.logger.log(
      `[LeadNotification] 3. New stage identified: ${initialStageName}`,
    );
    this.logger.log(
      `[LeadNotification]\nTrigger started\nLead ID: ${createdLead.id}\nNew Stage: ${initialStageName}`,
    );

    // Automated communication for NEW LEAD CREATED
    const leadCreatedIso = new Date().toISOString();
    this.logger.log(`[EMAIL_TIMING] Lead created time: ${leadCreatedIso}`);
    this.logger.log(
      `[LEAD_AUTOMATION] leadId=${createdLead.id} stage=NEW tenantId=${customerId} emailTemplateLookup=START whatsappTemplateLookup=START`,
    );

    // 1. Email automation using initial stage template:
    let emailPromise: Promise<any> = Promise.resolve();
    if (!savedEmailExists) {
      this.logger.log("Automatic email skipped because Lead email is missing.");
    } else {
      this.logger.log(
        "[NewLeadAutomation] 6. New-stage email automation started",
      );
      this.logger.log(`[NewLeadEmail]\nStage: ${initialStageName}`);
      emailPromise = this.handleLeadStageChangeNotification(
        customerId,
        createdLead,
        "",
        initialStageName,
        userId,
        undefined,
        undefined,
        undefined,
        "LEAD_CREATED",
        createdLead.stageId,
      ).catch((err) => {
        this.logger.error(
          `[NEW_LEAD_EMAIL_NOTIFICATION_ERROR] ${err?.message}`,
        );
      });
    }

    // 2. WhatsApp automation using initial stage template:
    const whatsappPromise = this.handleLeadStageChangeWhatsappNotification(
      customerId,
      createdLead,
      "",
      initialStageName,
      userId,
      undefined,
      undefined,
      "LEAD_CREATED",
      createdLead.stageId,
    ).catch((err) => {
      this.logger.error(
        `[NEW_LEAD_WHATSAPP_NOTIFICATION_ERROR] ${err?.message}`,
      );
    });

    const notifService = this.getNotificationService();
    let pushPromise = Promise.resolve();
    if (notifService) {
      pushPromise = (async () => {
        try {
          const customerUser = await this.prisma.user
            .findFirst({
              where: { customerId: Number(customerId), deletedAt: null },
              select: { id: true },
            })
            .catch(() => null);
          if (customerUser) {
            await notifService.sendPushNotification({
              customerId: Number(customerId),
              userId: customerUser.id,
              title: `New Lead Created: ${initialStageName}`,
              body: `Lead "${createdLead.title || createdLead.companyName || (createdLead.firstName + " " + createdLead.lastName).trim()}" has been captured.`,
              type: "LEAD_CREATED",
              data: {
                leadId: String(createdLead.id),
                stage: initialStageName,
                channel: "LEAD",
              },
            });
          }
        } catch (err: any) {
          this.logger.warn(
            `[LeadNotification] Push notification error on create: ${err?.message}`,
          );
        }
      })();
    }

    // New-lead notifications must not block lead creation on provider latency.
    const newLeadDeliveries = Promise.allSettled([
      emailPromise,
      whatsappPromise,
      pushPromise,
    ]);
    if (process.env.NODE_ENV === "test") {
      await newLeadDeliveries;
    } else {
      this.pendingStageDeliveries.add(newLeadDeliveries);
      newLeadDeliveries.finally(() =>
        this.pendingStageDeliveries.delete(newLeadDeliveries),
      );
    }

    if (assignment?.assignedToId || assignment?.employeeId) {
      const displayName =
        [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() ||
        lead.companyName ||
        lead.title ||
        lead.firstName ||
        `Lead #${lead.id}`;

      await this.sendLeadAssignedNotification({
        customerId: Number(customerId),
        employeeId: assignment.employeeId,
        userId: assignment.assignedToId,
        leadId: lead.id,
        leadName: displayName,
      }).catch((err) =>
        this.logger.warn(
          `Failed to dispatch LEAD_ASSIGNED push: ${err?.message}`,
        ),
      );
    }

    return createdLead ?? lead;
  }

  async checkDuplicate(
    customerId: number | string,
    dto: CheckDuplicateDto,
    user?: any,
  ) {
    return this.leadRepository.checkDuplicate(customerId, dto, user);
  }

  private async isModuleResetByTenant(
    customerId: number,
    moduleId: string,
  ): Promise<boolean> {
    try {
      const resetAudit = await this.prisma.auditLog.findFirst({
        where: {
          customerId,
          action: "DATA_RESET",
          status: "SUCCESS",
        },
        orderBy: { id: "desc" },
        select: { details: true },
      });
      if (!resetAudit?.details) return false;
      const details = resetAudit.details as any;
      if (details.scope === "application" || details.scope === "global")
        return true;
      if (Array.isArray(details.modules) && details.modules.includes(moduleId))
        return true;
      return false;
    } catch {
      return false;
    }
  }

  async getStages(
    customerId?: number | string,
    includeInactive = true,
    user?: any,
  ) {
    // Stage Management is the SINGLE SOURCE OF TRUTH.
    // Auto-seed default stages for a new workspace on first call.
    const numCustomerId =
      customerId && !isNaN(Number(customerId)) && Number(customerId) > 0
        ? Number(customerId)
        : null;
    try {
      if (
        numCustomerId &&
        !(await this.isModuleResetByTenant(numCustomerId, "stage-management"))
      ) {
        await this.leadRepository.ensureDefaultStagesForCustomer(numCustomerId);
        await this.leadRepository.ensureNewLeadStage(numCustomerId);
      }
    } catch (err) {
      console.warn(
        "[LeadService] ensureDefaultStagesForCustomer failed (non-fatal):",
        err,
      );
    }

    let dbStages: any[] = [];
    try {
      dbStages =
        (await this.leadRepository.findStages(
          customerId,
          includeInactive,
          user,
        )) ?? [];
    } catch (err) {
      console.error("[LeadService] getStages DB query failed:", err);
      return [];
    }

    const legacyCounts =
      !user || isUserAdmin(user)
        ? await this.leadRepository.unassignedStatusCounts(customerId)
        : {};

    const channelConfiguration = (
      stage: any,
      channel: "EMAIL" | "WHATSAPP",
    ) => {
      const enabled =
        channel === "EMAIL"
          ? stage.emailEnabled !== false
          : stage.whatsappEnabled !== false;
      const templateId =
        channel === "EMAIL" ? stage.emailTemplateId : stage.whatsappTemplateId;
      const template =
        channel === "EMAIL" ? stage.emailTemplate : stage.whatsappTemplate;
      let status = "NOT_CONFIGURED";
      if (
        !enabled ||
        stage.isActive === false ||
        template?.isActive === false ||
        template?.isLocalActive === false ||
        template?.deletedAt
      ) {
        status = "INACTIVE";
      } else if (
        templateId != null &&
        template &&
        Number(template.id) === Number(templateId)
      ) {
        if (channel === "WHATSAPP") {
          const approval = String(template.status || "").toUpperCase();
          if (
            ["PENDING", "PENDING_APPROVAL", "APPROVAL_PENDING"].includes(
              approval,
            )
          )
            status = "PENDING_APPROVAL";
          else if (approval === "REJECTED") status = "REJECTED";
          else if (
            approval === "APPROVED" &&
            template.metaTemplateId &&
            !String(template.metaTemplateId).startsWith("seed_")
          )
            status = "CONFIGURED";
          else status = "INACTIVE";
        } else status = "CONFIGURED";
      } else if (templateId != null) status = "INACTIVE";
      return { status, configured: status === "CONFIGURED" };
    };

    return dbStages
      .map((stage: any) => {
        const emailConfiguration = channelConfiguration(stage, "EMAIL");
        const whatsappConfiguration = channelConfiguration(stage, "WHATSAPP");
        return {
          id: stage.id,
          customerId: stage.customerId ?? null,
          key: stage.key,
          name: stage.name,
          label: stage.name,
          color: stage.color,
          bgColor: stage.bgColor,
          borderColor: stage.borderColor,
          sortOrder: stage.sortOrder,
          isActive: stage.isActive,
          isSystem: stage.isSystem ?? false,
          leadsCount:
            (stage._count?.leads ?? 0) + (legacyCounts[stage.key] || 0),
          emailEnabled:
            stage.emailEnabled !== undefined
              ? Boolean(stage.emailEnabled)
              : true,
          emailTemplateId: stage.emailTemplateId ?? null,
          emailTemplate: stage.emailTemplate ?? null,
          emailConfigurationStatus: emailConfiguration.status,
          emailConfigured: emailConfiguration.configured,
          emailVariableMapping: stage.emailVariableMapping ?? null,
          whatsappEnabled:
            stage.whatsappEnabled !== undefined
              ? Boolean(stage.whatsappEnabled)
              : true,
          whatsappTemplateId: stage.whatsappTemplateId ?? null,
          whatsappTemplate: stage.whatsappTemplate ?? null,
          whatsappConfigurationStatus: whatsappConfiguration.status,
          whatsappConfigured: whatsappConfiguration.configured,
          whatsappVariableMapping: stage.whatsappVariableMapping ?? null,
        };
      })
      .sort((a: any, b: any) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  }

  async getStage(customerId: number | string | undefined, id: number | string) {
    const stageId = Number(id);
    if (!Number.isInteger(stageId) || stageId <= 0)
      throw new BadRequestException("Stage ID must be a positive number.");
    const tenantId = Number(customerId);
    if (!Number.isInteger(tenantId) || tenantId <= 0)
      throw new ForbiddenException("This stage belongs to another workspace.");
    const stage = await this.leadRepository.findStageById(stageId);
    if (!stage)
      throw new NotFoundException(`Stage with ID ${stageId} not found`);
    if (stage.customerId != null && Number(stage.customerId) !== tenantId) {
      throw new ForbiddenException("This stage belongs to another workspace.");
    }
    const leadsCount = await this.leadRepository.countLeadsForStage(
      stageId,
      stage.key,
      tenantId,
    );
    return {
      id: stage.id,
      key: stage.key,
      name: stage.name,
      label: stage.name,
      color: stage.color,
      bgColor: stage.bgColor,
      borderColor: stage.borderColor,
      sortOrder: stage.sortOrder,
      isActive: stage.isActive,
      isSystem: stage.isSystem ?? false,
      customerId: stage.customerId,
      leadsCount,
      emailEnabled:
        stage.emailEnabled !== undefined ? Boolean(stage.emailEnabled) : true,
      emailTemplateId: stage.emailTemplateId ?? null,
      emailTemplate: stage.emailTemplate ?? null,
      emailVariableMapping: stage.emailVariableMapping ?? null,
      whatsappEnabled:
        stage.whatsappEnabled !== undefined
          ? Boolean(stage.whatsappEnabled)
          : true,
      whatsappTemplateId: stage.whatsappTemplateId ?? null,
      whatsappTemplate: stage.whatsappTemplate ?? null,
      whatsappVariableMapping: stage.whatsappVariableMapping ?? null,
      createdAt: stage.createdAt,
    };
  }

  private async validateStageTemplates(
    customerId: number | null,
    dto: CreateLeadStageDto | UpdateLeadStageDto,
  ) {
    const ownerScope =
      customerId == null
        ? { customerId: null }
        : { OR: [{ customerId }, { customerId: null }] };
    if (dto.emailTemplateId != null) {
      const template = await this.prisma.emailTemplate.findFirst({
        where: {
          id: Number(dto.emailTemplateId),
          deletedAt: null,
          ...ownerScope,
        },
      });
      if (!template || !template.isActive)
        throw new BadRequestException(
          "Email template is missing, inactive, or belongs to another workspace.",
        );
    }
    if (dto.whatsappTemplateId != null) {
      const template = await this.prisma.metaTemplate.findFirst({
        where: {
          id: Number(dto.whatsappTemplateId),
          deletedAt: null,
          ...ownerScope,
        },
      });
      if (
        !template ||
        !template.isLocalActive ||
        String(template.status).toUpperCase() !== "APPROVED" ||
        !template.metaTemplateId ||
        template.metaTemplateId.startsWith("seed_")
      ) {
        throw new BadRequestException(
          "WhatsApp template is missing, inactive, unapproved, or belongs to another workspace.",
        );
      }
    }
  }

  async createStage(
    customerId: number | string | undefined,
    user: any,
    dto: CreateLeadStageDto,
  ) {
    const tenantId = Number(customerId);
    await this.validateStageTemplates(
      Number.isInteger(tenantId) && tenantId > 0 ? tenantId : null,
      dto,
    );
    return this.leadRepository.createStage(customerId, dto);
  }

  async updateStage(
    customerId: number | string | undefined,
    user: any,
    id: number | string,
    dto: UpdateLeadStageDto,
  ) {
    const stage = await this.leadRepository.findStageById(id);
    if (!stage) throw new NotFoundException(`Stage with ID ${id} not found`);
    const tenantId = Number(customerId);
    if (stage.customerId != null && Number(stage.customerId) !== tenantId) {
      throw new ForbiddenException("This stage belongs to another workspace.");
    }
    if (stage.customerId == null && !isUserSuperAdmin(user)) {
      throw new ForbiddenException(
        "Only a super administrator can modify a shared stage.",
      );
    }
    await this.validateStageTemplates(
      stage.customerId == null ? null : Number(stage.customerId),
      dto,
    );
    return this.leadRepository.updateStage(id, dto);
  }

  async reorderStages(
    customerId: number | string | undefined,
    user: any,
    dto: ReorderLeadStagesDto,
  ) {
    if (!dto.stages || dto.stages.length === 0) {
      throw new BadRequestException("stages array cannot be empty.");
    }
    return this.leadRepository.reorderStages(customerId, dto.stages);
  }

  async deleteStage(
    customerId: number | string | undefined,
    user: any,
    id: number | string,
  ) {
    const stage = await this.leadRepository.findStageById(id);
    if (!stage) {
      throw new NotFoundException(`Stage with ID ${id} not found`);
    }
    if (
      stage.customerId != null &&
      Number(stage.customerId) !== Number(customerId)
    ) {
      throw new ForbiddenException("This stage belongs to another workspace.");
    }
    const leadCount = await this.leadRepository.countLeadsForStage(
      id,
      stage.key,
      customerId,
    );
    if (leadCount > 0) {
      throw new BadRequestException(
        `Cannot delete stage "${stage.name}" because it is currently assigned to ${leadCount} lead(s). Reassign those leads to another lead stage, or deactivate this stage. Leads are not deleted.`,
      );
    }
    if (stage.customerId == null) {
      const tenantId = Number(customerId);
      if (!Number.isInteger(tenantId) || tenantId <= 0) {
        throw new BadRequestException(
          `"${stage.name}" is a shared default stage. Deactivate it instead of deleting it.`,
        );
      }
      return this.leadRepository.retireSharedStage(tenantId, stage);
    }
    return this.leadRepository.deleteStage(id);
  }

  async reassignAndDeleteStage(
    customerId: number | string | undefined,
    id: number | string,
    targetStageId: number | string,
  ) {
    const tenantId = Number(customerId);
    if (!Number.isInteger(tenantId) || tenantId <= 0)
      throw new BadRequestException("A workspace is required.");
    const target = Number(targetStageId);
    if (!Number.isInteger(target) || target <= 0)
      throw new BadRequestException(
        "Choose a lead stage to receive the existing leads.",
      );
    try {
      const result = await this.leadRepository.reassignAndDeleteStage(
        tenantId,
        id,
        target,
      );
      return Array.isArray(result) ? result[1] : result;
    } catch (error: any) {
      if (error?.status) throw error;
      throw new BadRequestException(
        error?.message || "The stage could not be reassigned.",
      );
    }
  }

  /**
   * Sign one lead image reference. Only S3 objects need a presigned URL: app-relative API paths
   * such as the public Google Places photo proxy (/api/v1/data-capture/photo?ref=...) are not S3
   * keys, and signing them produced an S3 link to a non-existent object, so the image never loaded.
   */
  private async signLeadMediaRef(ref: string, fallback = ref): Promise<string> {
    const value = String(ref || "").trim();
    if (!value) return fallback;
    if (value.startsWith("/") && !value.startsWith("/uploads/")) return value;
    const signed = await this.s3Service!.getPresignedUrl(value, 3600).catch(
      () => fallback,
    );
    return signed || fallback;
  }

  private async resolveLeadMediaUrls<T = any>(lead: T): Promise<T> {
    if (!lead || typeof lead !== "object" || !this.s3Service?.getPresignedUrl) {
      return lead;
    }
    const target: any = lead;
    if (Array.isArray(target.images) && target.images.length > 0) {
      target.images = await Promise.all(
        target.images.map(async (img: any) => {
          if (typeof img === "string") {
            return this.signLeadMediaRef(img);
          }
          if (img && typeof img === "object") {
            const ref = img.key || img.url;
            const signed = ref
              ? await this.signLeadMediaRef(ref, img.url)
              : img.url;
            return { ...img, url: signed || img.url };
          }
          return img;
        }),
      );
    }
    if (target.imageUrl && typeof target.imageUrl === "string") {
      target.imageUrl = await this.signLeadMediaRef(target.imageUrl);
    } else if (Array.isArray(target.images) && target.images.length > 0) {
      const first = target.images[0];
      target.imageUrl =
        typeof first === "string" ? first : first?.url || target.imageUrl;
    }
    return target;
  }

  async getLeads(
    customerId: number | string | undefined,
    query: {
      page?: number;
      limit?: number;
      search?: string;
      status?: string;
      stageId?: string | number;
      stageKey?: string;
      createdFrom?: string;
      priority?: string;
      source?: string;
      category?: string;
      assignedToId?: string | number;
      employeeIds?: string;
      departmentId?: string;
      from?: string;
      to?: string;
      dateFilter?: string;
      followUps?: boolean;
      captureJobId?: string;
      leadId?: string;
      includeCounts?: boolean;
      favouritesOnly?: boolean;
    },
    user?: any,
  ) {
    const res: any = await this.leadRepository.findAll(customerId, query, user);
    if (res && Array.isArray(res.data)) {
      res.data = await Promise.all(
        res.data.map((l: any) => this.resolveLeadMediaUrls(l)),
      );
    }
    return res;
  }

  private async resolveAuthenticatedEmployeeId(
    customerId: number | string | undefined,
    user: any,
  ): Promise<number> {
    const numCustomerId = Number(customerId ?? user?.customerId);
    let employeeId = user?.employee?.id ?? user?.employeeId;
    if (!employeeId && user?.id && this.prisma?.employee?.findFirst) {
      const emp = await this.prisma.employee.findFirst({
        where: {
          userId: Number(user.id),
          ...(numCustomerId > 0 ? { customerId: numCustomerId } : {}),
        },
        select: { id: true },
      });
      employeeId = emp?.id;
    }
    const numericEmpId = Number(employeeId);
    if (!Number.isInteger(numericEmpId) || numericEmpId <= 0) {
      throw new ForbiddenException(
        "Authenticated employee profile is required to manage lead favourites.",
      );
    }
    return numericEmpId;
  }

  async addLeadFavourite(
    customerId: number | string,
    leadId: number | string,
    user: any,
  ) {
    const lead = await this.getLeadById(customerId, leadId, user);
    const employeeId = await this.resolveAuthenticatedEmployeeId(
      lead.customerId ?? customerId,
      user,
    );
    const numLeadId = Number(lead.id);
    const numCustomerId = Number(lead.customerId ?? customerId);

    await this.prisma.employeeLeadFavourite.upsert({
      where: {
        employeeId_leadId: {
          employeeId,
          leadId: numLeadId,
        },
      },
      create: {
        customerId: numCustomerId,
        employeeId,
        leadId: numLeadId,
      },
      update: {},
    });

    return {
      success: true,
      leadId: numLeadId,
      isFavourite: true,
    };
  }

  async removeLeadFavourite(
    customerId: number | string,
    leadId: number | string,
    user: any,
  ) {
    const lead = await this.getLeadById(customerId, leadId, user);
    const employeeId = await this.resolveAuthenticatedEmployeeId(
      lead.customerId ?? customerId,
      user,
    );
    const numLeadId = Number(lead.id);
    const numCustomerId = Number(lead.customerId ?? customerId);

    await this.prisma.employeeLeadFavourite.deleteMany({
      where: {
        customerId: numCustomerId,
        employeeId,
        leadId: numLeadId,
      },
    });

    return {
      success: true,
      leadId: numLeadId,
      isFavourite: false,
    };
  }

  async getLeadFavouriteStatus(
    customerId: number | string,
    leadId: number | string,
    user: any,
  ) {
    const lead = await this.getLeadById(customerId, leadId, user);
    const employeeId = await this.resolveAuthenticatedEmployeeId(
      lead.customerId ?? customerId,
      user,
    );
    const numLeadId = Number(lead.id);
    const numCustomerId = Number(lead.customerId ?? customerId);

    const existing = await this.prisma.employeeLeadFavourite.findFirst({
      where: {
        customerId: numCustomerId,
        employeeId,
        leadId: numLeadId,
      },
      select: { id: true },
    });

    return {
      leadId: numLeadId,
      isFavourite: Boolean(existing),
    };
  }

  async bulkUpdateLeads(
    customerId: number | string,
    user: any,
    body: {
      ids?: Array<number | string>;
      selectAll?: boolean;
      filters?: {
        search?: string;
        status?: string;
        priority?: string;
        source?: string;
        assignedToId?: number | string;
        from?: string;
        to?: string;
      };
    },
    patch: UpdateLeadDto,
  ) {
    const ids = body.selectAll
      ? await this.matchingLeadIds(customerId, user, body.filters || {})
      : [
          ...new Set(
            (body.ids || [])
              .map((id) => Number(id))
              .filter((id) => Number.isInteger(id) && id > 0),
          ),
        ];
    let success = 0;
    const failures: Array<{ id: number; message: string }> = [];
    for (const id of ids) {
      try {
        await this.updateLead(customerId, id, patch, user?.id, user);
        success += 1;
      } catch (error: any) {
        failures.push({ id, message: error?.message || "Update failed" });
      }
    }
    return { total: ids.length, success, failed: failures.length, failures };
  }

  private async matchingLeadIds(
    customerId: number | string,
    user: any,
    body: {
      search?: string;
      status?: string;
      priority?: string;
      source?: string;
      assignedToId?: number | string;
      from?: string;
      to?: string;
    },
  ) {
    const ids: number[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const result = await this.leadRepository.findAll(
        customerId,
        { ...body, page, limit: 100 },
        user,
      );
      const rows = result?.data || [];
      ids.push(
        ...rows
          .map((row: any) => Number(row.id))
          .filter((id: number) => id > 0),
      );
      const totalPages = Number(result?.meta?.totalPages || 1);
      if (page >= totalPages) break;
    }
    return [...new Set(ids)];
  }

  async getLeadById(
    customerId: number | string,
    id: number | string,
    user?: any,
  ) {
    const numId = Number(id);
    if (isNaN(numId) || numId <= 0) {
      throw new BadRequestException(
        `Invalid lead ID: "${id}" is not a valid numeric identifier.`,
      );
    }
    const lead = await this.leadRepository.findOne(customerId, numId);
    if (!lead) {
      throw new NotFoundException(`Lead with ID ${id} not found`);
    }

    // CSV-imported leads are visible only to their assigned employee before
    // legacy creator/visit exceptions are evaluated.
    await this.assertCsvLeadAssignment(lead, user);

    if (await this.leadRepository.isVisitorUser(user)) {
      const visitor = await this.leadRepository.findAuthenticatedVisitor(
        lead.customerId,
        user,
      );
      const visit = await this.prisma.visit.findFirst({
        where: { leadId: numId, customerId: lead.customerId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      });
      if (
        !visitor ||
        !visit ||
        visit.employeeId !== visitor.id ||
        !["SCHEDULED", "IN_PROGRESS"].includes(visit.status)
      ) {
        throw new ForbiddenException(
          "Only the active visit assigned to you grants access to this lead.",
        );
      }
      return lead;
    }

    // Employee ownership enforcement: non-admin employees can only access leads assigned to them
    if (user && !isUserAdmin(user)) {
      const empId = user.employee?.id ?? user.employeeId;
      const isVisitor = await this.leadRepository.isVisitorUser(user);
      const hasAssignedVisit =
        isVisitor && empId && Array.isArray((lead as any).visits)
          ? (lead as any).visits.some((v: any) => v.employeeId === empId)
          : false;

      const hasScheduledVisit =
        (empId &&
          Array.isArray((lead as any).visits) &&
          (lead as any).visits.some((v: any) => v.scheduledById === empId)) ||
        (user.id &&
          Array.isArray((lead as any).visits) &&
          (lead as any).visits.some((v: any) => v.scheduledById === user.id));

      const isOwner =
        (empId && (lead as any).employeeId === empId) ||
        lead.assignedToId === user.id ||
        hasAssignedVisit ||
        hasScheduledVisit;

      this.logger.log(
        `[LEAD_VISIBILITY_DEBUG] getLeadById leadId=${numId} authenticatedUserId=${user.id} employeeId=${empId ?? "none"} ` +
          `lead.employeeId=${(lead as any).employeeId ?? "none"} lead.assignedToId=${lead.assignedToId ?? "none"} ` +
          `companyId=${customerId} isOwner=${isOwner}`,
      );

      if (!isOwner) {
        throw new ForbiddenException(
          "You do not have permission to access this lead.",
        );
      }

      if (isVisitor) {
        const stageKey = ((lead as any).stage?.key || "").toUpperCase();
        const stageName = ((lead as any).stage?.name || "").toUpperCase();
        const status = (lead.status || "").toUpperCase();
        const isVisitScheduled =
          isVisitScheduledStageToken(status) ||
          isVisitScheduledStageToken(stageKey) ||
          isVisitScheduledStageToken(stageName);

        if (!isVisitScheduled) {
          throw new ForbiddenException(
            "Visitor employee can only access leads in Visit Scheduled stage.",
          );
        }
      }
    }

    return this.resolveLeadMediaUrls(lead);
  }

  private async assertCsvLeadAssignment(lead: any, user?: any) {
    if (
      !lead ||
      !user ||
      isUserAdmin(user) ||
      !String(lead.sourceRecordId || "").startsWith("csv-import:")
    )
      return;
    let employeeId = user.employee?.id ?? user.employeeId;
    if (!employeeId && user.id) {
      const employee = await this.prisma.employee.findFirst({
        where: { userId: Number(user.id), customerId: lead.customerId },
        select: { id: true },
      });
      employeeId = employee?.id;
    }
    const assigned =
      (employeeId && Number(lead.employeeId) === Number(employeeId)) ||
      (user.id && Number(lead.assignedToId) === Number(user.id));
    if (!assigned)
      throw new ForbiddenException(
        "You do not have permission to access this lead.",
      );
  }

  async getLeadStatus(
    customerId: number | string,
    id: number | string,
    user?: any,
  ) {
    const lead = await this.getLeadById(customerId, id, user);
    let stage = lead.stage;
    if (!stage && lead.stageId) {
      stage = await this.leadRepository.findStageById(lead.stageId);
    }
    if (!stage && lead.status) {
      const stages = await this.leadRepository.findStages(customerId);
      const match = stages.find((s: any) => s.key === lead.status);
      if (match) {
        stage = match;
      }
    }
    return {
      ...lead,
      leadId: lead.id,
      status: lead.status,
      stageId: lead.stageId ?? stage?.id ?? null,
      // Raw persisted stage FK (not resolved from legacy status) — required
      // for optimistic-concurrency comparisons against the actual row.
      dbStageId: lead.stageId ?? null,
      stage: stage ?? null,
      statusHistory: lead.statusHistory ?? [],
    };
  }

  async updateLead(
    customerId: number | string,
    id: number | string,
    dto: UpdateLeadDto,
    userId?: number | string,
    user?: any,
  ) {
    if (await this.leadRepository.isVisitorUser(user))
      throw new ForbiddenException(
        "Visitors may only mark their scheduled visit as Visit Done.",
      );
    const lead = await this.getLeadById(customerId, id, user);

    // Employee ownership: non-admin employees can only update their assigned leads
    if (user && !isUserAdmin(user)) {
      const empId = user.employee?.id;
      const isOwner =
        (empId && (lead as any).employeeId === empId) ||
        lead.assignedToId === user.id;
      if (!isOwner) {
        throw new ForbiddenException(
          "You do not have permission to update this lead as it is not assigned to you.",
        );
      }
    }

    const ALL_LEAD_STATUSES: string[] = Object.values(LeadStatus);

    let resolvedStageId: number | undefined =
      dto.stageId !== undefined
        ? dto.stageId
          ? Number(dto.stageId)
          : undefined
        : undefined;
    let resolvedStatus: LeadStatus | undefined = undefined;
    let stageName: string | undefined = undefined;

    if (resolvedStageId) {
      const stage = await this.leadRepository.findStageById(resolvedStageId);
      if (!stage || stage.deletedAt)
        throw new NotFoundException("Lead stage not found.");
      if (
        stage.customerId != null &&
        Number(stage.customerId) !== Number(customerId)
      ) {
        throw new ForbiddenException(
          "Lead stage does not belong to your company/workspace",
        );
      }
      if (stage.isActive === false && stage.id !== lead.stageId) {
        throw new BadRequestException(
          "Cannot transition to an inactive stage.",
        );
      }
      if (stage) {
        stageName = stage.name;
        const normKey = normalizeLeadStatus(stage.key);
        if (ALL_LEAD_STATUSES.includes(normKey)) {
          resolvedStatus = normKey as LeadStatus;
        } else {
          // Custom stage: keep existing lead status
          resolvedStatus = lead.status as LeadStatus;
        }
      }
    } else if (dto.status) {
      const normStatus = normalizeLeadStatus(dto.status);
      if (ALL_LEAD_STATUSES.includes(normStatus)) {
        resolvedStatus = normStatus as LeadStatus;
      } else {
        resolvedStatus = lead.status as LeadStatus;
      }
    }

    const cleaned = this.sanitizeLeadFields(dto);
    const rawAssignmentTarget =
      cleaned.assignedToId !== undefined
        ? cleaned.assignedToId
        : (dto as any).employeeId !== undefined
          ? (dto as any).employeeId
          : undefined;

    if (
      user &&
      !isUserAdmin(user) &&
      String((lead as any).sourceRecordId || "").startsWith("csv-import:") &&
      rawAssignmentTarget !== undefined
    ) {
      throw new ForbiddenException(
        "Only an authorized admin can reassign a CSV-imported lead.",
      );
    }

    const assignment = await this.validateEmployeeAssignment(
      customerId,
      rawAssignmentTarget,
      lead.assignedToId,
      (lead as any).employeeId,
    );

    const sanitizedDto = {
      ...cleaned,
      ...(resolvedStageId !== undefined ? { stageId: resolvedStageId } : {}),
      ...(resolvedStatus !== undefined ? { status: resolvedStatus } : {}),
      ...(assignment !== undefined
        ? {
            assignedToId: assignment.assignedToId,
            employeeId: assignment.employeeId,
          }
        : {}),
    };

    const previousStageName = lead.stage?.name || lead.status || "NEW";
    const isStageChanged = didLeadPipelineStageChange({
      previousStageId: lead.stageId,
      nextStageId: resolvedStageId ?? lead.stageId,
      previousStageName,
      nextStageName: stageName ?? lead.stage?.name,
      previousStatus: lead.status,
      nextStatus: resolvedStatus ?? lead.status,
    });

    if (isStageChanged && (await this.leadRepository.isVisitorUser(user))) {
      const currentStatus = (lead.status || "").toUpperCase();
      const currentStageKey = (lead.stage?.key || "").toUpperCase();
      const currentStageName = (lead.stage?.name || "").toUpperCase();
      const isCurrentVisitScheduled =
        isVisitScheduledStageToken(currentStatus) ||
        isVisitScheduledStageToken(currentStageKey) ||
        isVisitScheduledStageToken(currentStageName);

      if (!isCurrentVisitScheduled) {
        throw new ForbiddenException(
          "Visitors can only update leads that are currently scheduled for a visit.",
        );
      }

      const targetStatus = (resolvedStatus || "").toUpperCase();
      const targetName = (stageName || "").toUpperCase();
      const isTargetVisitDone =
        targetStatus === "VISIT_DONE" ||
        targetStatus === "VISIT" ||
        targetName === "VISIT DONE" ||
        targetName === "VISIT" ||
        targetName.includes("VISIT DONE");

      if (!isTargetVisitDone) {
        throw new ForbiddenException(
          "Visitor employee can only update leads to Visit Done stage.",
        );
      }
    }
    if (
      isStageChanged &&
      this.isVisitDoneStage(resolvedStatus, stageName, undefined)
    ) {
      await this.leadRepository.requireCompletedAssignedVisit(customerId, id);
    }

    const update = await this.leadRepository.update(
      customerId,
      id,
      sanitizedDto as any,
      isStageChanged
        ? {
            userId: Number(userId),
            previousStatus: lead.status,
            previousStageId:
              lead.dbStageId !== undefined ? lead.dbStageId : lead.stageId,
            expectedUpdatedAt: lead.updatedAt,
            outbox:
              process.env.NODE_ENV === "test" &&
              (!this.stageEmailDeliveryService ||
                !this.stageWhatsappDeliveryService)
                ? undefined
                : {
                    previousStage: previousStageName,
                    newStage: stageName || resolvedStatus || lead.status,
                  },
          }
        : undefined,
    );
    await this.leadRepository.logTimeline(
      id,
      "LEAD_UPDATED",
      `Lead details updated`,
    );

    const hasExplicitAssignment =
      rawAssignmentTarget !== undefined &&
      rawAssignmentTarget !== null &&
      rawAssignmentTarget !== "" &&
      rawAssignmentTarget !== 0 &&
      rawAssignmentTarget !== "0";

    const isNewlyAssigned =
      Boolean(assignment?.assignedToId || assignment?.employeeId) &&
      (hasExplicitAssignment ||
        assignment?.assignedToId !== lead.assignedToId ||
        (assignment?.employeeId &&
          assignment.employeeId !== (lead as any).employeeId));

    if (isNewlyAssigned) {
      const leadDisplayName =
        [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() ||
        lead.companyName ||
        lead.title ||
        lead.firstName ||
        `Lead #${id}`;

      await this.sendLeadAssignedNotification({
        customerId: Number(customerId),
        employeeId: assignment?.employeeId,
        userId: assignment?.assignedToId,
        leadId: id,
        leadName: leadDisplayName,
      }).catch((err) =>
        this.logger.warn(
          `Failed to dispatch LEAD_ASSIGNED push: ${err?.message}`,
        ),
      );
    }

    const updatedLead = await this.getLeadById(customerId, id);

    let emailNotification: {
      sent: boolean;
      status: "SENT" | "FAILED" | "SKIPPED";
      recipient: string | null;
      messageId: string | null;
      error: string | null;
      message: string;
    } = {
      sent: false,
      status: "SKIPPED",
      recipient: null,
      messageId: null,
      error: null,
      message: isStageChanged ? "Email skipped" : "Stage not changed",
    };

    let whatsappNotification: {
      sent: boolean;
      status: "SENT" | "FAILED" | "SKIPPED";
      recipient: string | null;
      messageId: string | null;
      error: string | null;
      message: string;
      details?: string | null;
      errorCode?: string | null;
    } = {
      sent: false,
      status: "SKIPPED",
      recipient: null,
      messageId: null,
      error: null,
      message: isStageChanged ? "WhatsApp skipped" : "Stage not changed",
    };

    if (isStageChanged) {
      const newStageName =
        stageName ||
        updatedLead.stage?.name ||
        resolvedStatus ||
        updatedLead.status ||
        "UPDATED";
      this.logger.log(`[LEAD_STAGE] Stage change detected`);
      this.logger.log(`[LEAD_STAGE] Lead: ${id}`);
      this.logger.log(`[LEAD_STAGE] Old stage: ${previousStageName}`);
      this.logger.log(`[LEAD_STAGE] New stage: ${newStageName}`);

      const emailPromise = this.deliverStageChannel(
        "EMAIL",
        update?.transitionId,
        customerId,
        updatedLead,
        lead.stageId,
        previousStageName,
        newStageName,
        userId,
        (deliveryId) =>
          this.handleLeadStageChangeNotification(
            customerId,
            updatedLead,
            previousStageName,
            newStageName,
            userId,
            undefined,
            undefined,
            undefined,
            "LEAD_STAGE_CHANGED",
            resolvedStageId || updatedLead.stageId,
            lead.stageId,
            deliveryId,
          ),
      );
      const whatsappPromise = this.deliverStageChannel(
        "WHATSAPP",
        update?.transitionId,
        customerId,
        updatedLead,
        lead.stageId,
        previousStageName,
        newStageName,
        userId,
        (deliveryId) =>
          this.handleLeadStageChangeWhatsappNotification(
            customerId,
            updatedLead,
            previousStageName,
            newStageName,
            userId,
            undefined,
            undefined,
            "LEAD_STAGE_CHANGED",
            resolvedStageId || updatedLead.stageId,
            undefined,
            lead.stageId,
            deliveryId,
          ),
      );

      const notifService = this.getNotificationService();
      let pushPromise = Promise.resolve();
      if (notifService) {
        pushPromise = (async () => {
          try {
            const customerUser = await this.prisma.user
              .findFirst({
                where: { customerId: Number(customerId), deletedAt: null },
                select: { id: true },
              })
              .catch(() => null);
            if (customerUser) {
              await notifService.sendPushNotification({
                customerId: Number(customerId),
                userId: customerUser.id,
                title: `Lead Stage Updated: ${newStageName}`,
                body: `Lead "${updatedLead.title || updatedLead.companyName || (updatedLead.firstName + " " + updatedLead.lastName).trim()}" is now in ${newStageName} stage.`,
                type: "LEAD_STAGE_CHANGED",
                data: {
                  leadId: String(updatedLead.id),
                  oldStage: String(previousStageName),
                  newStage: String(newStageName),
                  channel: "LEAD",
                },
              });
            }
          } catch (err: any) {
            this.logger.warn(
              `[LeadNotification] Push notification error on update: ${err?.message}`,
            );
          }
        })();
      }

      const [emailSettled, whatsappSettled] = await Promise.allSettled([
        emailPromise,
        whatsappPromise,
        pushPromise,
      ]);
      if (emailSettled.status === "fulfilled" && emailSettled.value) {
        emailNotification = emailSettled.value as any;
      } else if (emailSettled.status === "rejected") {
        emailNotification = {
          sent: false,
          status: "FAILED",
          recipient: null,
          messageId: null,
          error: emailSettled.reason?.message || "Email delivery failed",
          message: "Email delivery failed",
        };
      }

      if (whatsappSettled.status === "fulfilled" && whatsappSettled.value) {
        whatsappNotification = whatsappSettled.value as any;
      } else if (whatsappSettled.status === "rejected") {
        whatsappNotification = {
          sent: false,
          status: "FAILED",
          recipient: null,
          messageId: null,
          error: whatsappSettled.reason?.message || "WhatsApp delivery failed",
          message: "WhatsApp delivery failed",
        };
      }

      // Automatic Send Details Package delivery if transitioned to DETAILS_SENT stage
      const normNew = (newStageName || "")
        .trim()
        .toUpperCase()
        .replace(/[\s_-]+/g, "");
      const isDetailsSentStage =
        normNew === "DETAILSSENT" ||
        normNew.includes("DETAILSSENT") ||
        resolvedStatus === "DETAILS_SENT" ||
        (updatedLead.stage?.key || "").toUpperCase() === "DETAILS_SENT";

      if (isDetailsSentStage && this.sendDetailsService) {
        this.sendDetailsService
          .triggerAutomaticSendDetails(
            Number(customerId),
            updatedLead,
            previousStageName,
            newStageName,
            userId ? Number(userId) : undefined,
          )
          .catch((err) => {
            this.logger.error(
              `[SEND_DETAILS] Automatic delivery failed for Lead #${id}: ${err?.message}`,
              err?.stack,
            );
          });
      }

      if (
        this.leadPlanProposalService?.isProposalStageToken(
          updatedLead.stage?.key || newStageName,
          updatedLead.status,
        )
      ) {
        this.leadPlanProposalService
          .initiateWorkflow(Number(customerId), updatedLead)
          .catch((err) => {
            this.logger.error(
              `[PLAN_PROPOSAL] Workflow init failed for Lead #${id}: ${err?.message}`,
              err?.stack,
            );
          });
      }
    }

    const effectiveNewStageName =
      stageName ||
      updatedLead.stage?.name ||
      resolvedStatus ||
      updatedLead.status ||
      "UPDATED";
    let customerConversion: any = null;
    if (
      this.isStrictWonStage(
        updatedLead.status,
        updatedLead.stage?.name || effectiveNewStageName,
        updatedLead.stage?.key,
      )
    ) {
      customerConversion = await this.handleLeadWonCustomerConversion(
        customerId,
        updatedLead,
        userId,
        previousStageName,
        effectiveNewStageName,
        user,
      );
    }

    return {
      ...updatedLead,
      customerConversion,
      emailNotification,
      whatsappNotification,
    };
  }

  async updateStatus(
    customerId: number | string,
    id: number | string,
    userId: number | string,
    dto: UpdateLeadStatusDto,
    user?: any,
  ) {
    const lead = await this.getLeadById(customerId, id, user);
    const ALL_LEAD_STATUSES: string[] = Object.values(LeadStatus);

    let resolvedStageId: number | undefined = dto.stageId
      ? Number(dto.stageId)
      : undefined;
    let resolvedStatus: LeadStatus = lead.status as LeadStatus;
    let stageName: string | undefined;
    let targetStageKey: string | undefined;

    if (resolvedStageId) {
      // 1. Resolve LeadStage from DB
      const stage = await this.leadRepository.findStageById(resolvedStageId);
      if (!stage) {
        throw new NotFoundException(
          `Lead stage with ID ${resolvedStageId} not found`,
        );
      }

      stageName = stage.name;
      targetStageKey = stage.key;

      // 2. Tenant verification (workspace/company/tenant isolation)
      const numCustomerId = Number(customerId);
      if (
        stage.customerId !== null &&
        !isNaN(numCustomerId) &&
        numCustomerId > 0 &&
        Number(stage.customerId) !== numCustomerId
      ) {
        throw new ForbiddenException(
          "Lead stage does not belong to your company/workspace",
        );
      }

      // 3. Prevent assigning inactive stages (unless lead was already on this stage)
      if (!stage.isActive && lead.stageId !== stage.id) {
        throw new BadRequestException(
          `Cannot transition lead to inactive stage "${stage.name}"`,
        );
      }

      // 4. Map to legacy status ONLY if there is a valid enum match, otherwise keep existing lead.status
      const normKey = normalizeLeadStatus(stage.key);
      if (ALL_LEAD_STATUSES.includes(normKey)) {
        resolvedStatus = normKey as LeadStatus;
      } else if (dto.status) {
        const normDtoStatus = normalizeLeadStatus(dto.status);
        if (ALL_LEAD_STATUSES.includes(normDtoStatus)) {
          resolvedStatus = normDtoStatus as LeadStatus;
        }
      }
    } else if (dto.status) {
      // Legacy status update without stageId
      const normStatus = normalizeLeadStatus(dto.status);
      if (!ALL_LEAD_STATUSES.includes(normStatus)) {
        throw new BadRequestException(
          `Invalid status "${dto.status}". Must be a recognized status or supply a valid stageId.`,
        );
      }
      resolvedStatus = normStatus as LeadStatus;
      // Try to resolve matching stage for this tenant
      const stages = await this.leadRepository.findStages(customerId);
      const matchStage = stages.find((s: any) => s.key === resolvedStatus);
      if (matchStage) {
        resolvedStageId = matchStage.id;
        stageName = matchStage.name;
      }
    } else {
      throw new BadRequestException(
        "Either stageId or status must be provided.",
      );
    }

    // Visit Done is reserved for the assigned visitor via visit-completion workflow.
    // BPO / Telecaller may change every other valid stage and schedule visits.
    const movingToVisitDone = this.isVisitDoneStage(
      resolvedStatus,
      stageName,
      targetStageKey,
    );
    const actorIsVisitor = await this.leadRepository.isVisitorUser(user);
    if (movingToVisitDone && !actorIsVisitor) {
      await this.leadRepository.requireCompletedAssignedVisit(customerId, id);
    }

    if (actorIsVisitor) {
      const target = normalizeLeadStatus(targetStageKey || resolvedStatus);
      const targetToken = String(target || "").toUpperCase();
      if (targetToken !== "VISIT_DONE" && target !== LeadStatus.VISIT_DONE) {
        throw new ForbiddenException(
          "Visitors may only transition VISIT_SCHEDULED to VISIT_DONE.",
        );
      }
      const visitScheduledStage =
        await this.leadRepository.resolveVisitScheduledLeadStage(
          Number(customerId),
        );
      if (
        !isLeadEligibleForVisitorVisitDoneTransition(lead, visitScheduledStage)
      ) {
        throw new ForbiddenException(
          "Visitors may only transition VISIT_SCHEDULED to VISIT_DONE.",
        );
      }
    }

    // Detect if stage or status actually changed
    const previousStageName = lead.stage?.name || lead.status || "New";
    const newStageName = stageName || resolvedStatus;
    const previousStageId = lead.stageId ?? null;

    const isStageChanged = didLeadPipelineStageChange({
      previousStageId,
      nextStageId: resolvedStageId ?? lead.stageId,
      previousStageName,
      nextStageName: newStageName,
      previousStatus: lead.status,
      nextStatus: resolvedStatus,
    });

    let emailNotification: {
      sent: boolean;
      status: "SENT" | "FAILED" | "SKIPPED";
      recipient: string | null;
      messageId: string | null;
      error: string | null;
      message: string;
    } = {
      sent: false,
      status: "SKIPPED",
      recipient: null,
      messageId: null,
      error: null,
      message: isStageChanged ? "Email skipped" : "Stage not changed",
    };

    let whatsappNotification: {
      sent: boolean;
      status: "SENT" | "FAILED" | "SKIPPED";
      recipient: string | null;
      messageId: string | null;
      error: string | null;
      message: string;
      details?: string | null;
      errorCode?: string | null;
    } = {
      sent: false,
      status: "SKIPPED",
      recipient: null,
      messageId: null,
      error: null,
      message: isStageChanged ? "WhatsApp skipped" : "Stage not changed",
    };

    if (isStageChanged) {
      this.logger.log(`[LEAD_STAGE] Stage change detected`);
      this.logger.log(`[LEAD_STAGE] Lead: ${id}`);
      this.logger.log(`[LEAD_STAGE] Old stage: ${previousStageName}`);
      this.logger.log(`[LEAD_STAGE] New stage: ${newStageName}`);
      this.logger.log(
        `[LEAD_STAGE_CHANGE] leadId: ${id} oldStage: ${previousStageName} newStage: ${newStageName} tenantId: ${customerId}`,
      );
      this.logger.log(
        `[LEAD_AUTOMATION] triggered=true leadId=${id} stage=${newStageName}`,
      );
    } else {
      this.logger.log(
        `[LEAD_AUTOMATION] triggered=false leadId=${id} reason="Stage not changed"`,
      );
    }

    let transitionId: number | undefined;
    if (isStageChanged) {
      transitionId = await this.leadRepository.updateStatus(
        customerId,
        id,
        lead.status,
        resolvedStatus,
        userId,
        dto.notes,
        resolvedStageId,
        lead.dbStageId !== undefined ? lead.dbStageId : lead.stageId,
        stageName,
        false,
        lead.updatedAt,
        process.env.NODE_ENV === "test" &&
          (!this.stageEmailDeliveryService ||
            !this.stageWhatsappDeliveryService)
          ? undefined
          : { previousStage: previousStageName, newStage: newStageName },
      );
    }

    const updatedLead = await this.getLeadById(customerId, id);

    // If stage actually changed, trigger automatic customer Email, WhatsApp & Push notifications concurrently without cross-blocking
    if (isStageChanged) {
      const emailPromise = this.deliverStageChannel(
        "EMAIL",
        transitionId,
        customerId,
        updatedLead,
        previousStageId,
        previousStageName,
        newStageName,
        userId,
        (deliveryId) =>
          this.handleLeadStageChangeNotification(
            customerId,
            updatedLead,
            previousStageName,
            newStageName,
            userId,
            undefined,
            undefined,
            undefined,
            "LEAD_STAGE_CHANGED",
            resolvedStageId || updatedLead.stageId,
            previousStageId,
            deliveryId,
          ),
      );

      const whatsappPromise = this.deliverStageChannel(
        "WHATSAPP",
        transitionId,
        customerId,
        updatedLead,
        previousStageId,
        previousStageName,
        newStageName,
        userId,
        (deliveryId) =>
          this.handleLeadStageChangeWhatsappNotification(
            customerId,
            updatedLead,
            previousStageName,
            newStageName,
            userId,
            undefined,
            undefined,
            "LEAD_STAGE_CHANGED",
            resolvedStageId || updatedLead.stageId,
            undefined,
            previousStageId,
            deliveryId,
          ),
      );

      const notifService = this.getNotificationService();
      let pushPromise = Promise.resolve();
      if (notifService) {
        pushPromise = (async () => {
          try {
            const customerUser = await this.prisma.user
              .findFirst({
                where: { customerId: Number(customerId), deletedAt: null },
                select: { id: true },
              })
              .catch(() => null);
            if (customerUser) {
              await notifService.sendPushNotification({
                customerId: Number(customerId),
                userId: customerUser.id,
                title: `Lead Stage Updated: ${newStageName}`,
                body: `Lead "${updatedLead.title || updatedLead.companyName || (updatedLead.firstName + " " + updatedLead.lastName).trim()}" is now in ${newStageName} stage.`,
                type: "LEAD_STAGE_CHANGED",
                data: {
                  leadId: String(updatedLead.id),
                  oldStage: String(previousStageName),
                  newStage: String(newStageName),
                  channel: "LEAD",
                },
              });
            }
          } catch (err: any) {
            this.logger.warn(
              `[LeadNotification] Push notification error on status update: ${err?.message}`,
            );
          }
        })();
      }

      const [emailSettled, whatsappSettled] = await Promise.allSettled([
        emailPromise,
        whatsappPromise,
        pushPromise,
      ]);
      if (emailSettled.status === "fulfilled" && emailSettled.value) {
        emailNotification = emailSettled.value as any;
      } else if (emailSettled.status === "rejected") {
        emailNotification = {
          sent: false,
          status: "FAILED",
          recipient: null,
          messageId: null,
          error: emailSettled.reason?.message || "Email delivery failed",
          message: "Email delivery failed",
        };
      }

      if (whatsappSettled.status === "fulfilled" && whatsappSettled.value) {
        whatsappNotification = whatsappSettled.value as any;
      } else if (whatsappSettled.status === "rejected") {
        whatsappNotification = {
          sent: false,
          status: "FAILED",
          recipient: null,
          messageId: null,
          error: whatsappSettled.reason?.message || "WhatsApp delivery failed",
          message: "WhatsApp delivery failed",
        };
      }

      // Automatic Send Details Package delivery if transitioned to DETAILS_SENT stage
      const normNew = (newStageName || "")
        .trim()
        .toUpperCase()
        .replace(/[\s_-]+/g, "");
      const isDetailsSentStage =
        normNew === "DETAILSSENT" ||
        normNew.includes("DETAILSSENT") ||
        resolvedStatus === "DETAILS_SENT" ||
        (updatedLead.stage?.key || "").toUpperCase() === "DETAILS_SENT";

      if (isDetailsSentStage && this.sendDetailsService) {
        this.sendDetailsService
          .triggerAutomaticSendDetails(
            Number(customerId),
            updatedLead,
            previousStageName,
            newStageName,
            userId ? Number(userId) : undefined,
          )
          .catch((err) => {
            this.logger.error(
              `[SEND_DETAILS] Automatic delivery failed for Lead #${id}: ${err?.message}`,
              err?.stack,
            );
          });
      }

      if (
        this.leadPlanProposalService?.isProposalStageToken(
          updatedLead.stage?.key || newStageName,
          updatedLead.status,
        )
      ) {
        this.leadPlanProposalService
          .initiateWorkflow(Number(customerId), updatedLead)
          .catch((err) => {
            this.logger.error(
              `[PLAN_PROPOSAL] Workflow init failed for Lead #${id}: ${err?.message}`,
              err?.stack,
            );
          });
      }
    }

    let customerConversion: any = null;
    if (
      this.isStrictWonStage(
        updatedLead.status || resolvedStatus,
        updatedLead.stage?.name || newStageName,
        updatedLead.stage?.key,
      )
    ) {
      customerConversion = await this.handleLeadWonCustomerConversion(
        customerId,
        updatedLead,
        userId,
        previousStageName,
        newStageName,
        user,
      );
    }

    return {
      ...updatedLead,
      customerConversion,
      emailNotification,
      whatsappNotification,
    };
  }

  /**
   * Helper to detect if a given stage name, key, or status represents a WON / CONVERTED state.
   * Completely dynamic - no hardcoded stage IDs.
   */
  isStrictWonStage(
    resolvedStatus?: string | null,
    stageName?: string | null,
    stageKey?: string | null,
  ): boolean {
    const norm = (val?: string | null) =>
      (val || "")
        .trim()
        .toUpperCase()
        .replace(/[\s-]+/g, "_");
    const key = norm(stageKey);
    const name = norm(stageName);
    const status = norm(resolvedStatus);
    const wonTokens = new Set(["WON", "CLOSED_WON"]);
    if (wonTokens.has(key) || wonTokens.has(name)) return true;
    return !key && !name && wonTokens.has(status);
  }

  isVisitDoneStage(
    resolvedStatus?: string | null,
    stageName?: string | null,
    stageKey?: string | null,
  ): boolean {
    const norm = (val?: string | null) =>
      (val || "")
        .trim()
        .toUpperCase()
        .replace(/[\s-]+/g, "_");
    return [norm(stageKey), norm(stageName), norm(resolvedStatus)].includes(
      "VISIT_DONE",
    );
  }

  isWonOrConvertedStage(
    resolvedStatus?: string | null,
    stageName?: string | null,
    stageKey?: string | null,
  ): boolean {
    const norm = (val?: string | null) =>
      (val || "")
        .trim()
        .toUpperCase()
        .replace(/[\s-]+/g, "_");
    const sStatus = norm(resolvedStatus);
    const sStage = norm(stageName);
    const sKey = norm(stageKey);

    const wonIndicators = [
      "WON",
      "CONVERTED",
      "CLOSED_WON",
      "DEAL_WON",
      "SALE_WON",
    ];
    return (
      wonIndicators.includes(sStatus) ||
      wonIndicators.includes(sStage) ||
      wonIndicators.includes(sKey) ||
      sStatus.includes("WON") ||
      sStage.includes("WON") ||
      sKey.includes("WON") ||
      sStatus.includes("CONVERT") ||
      sStage.includes("CONVERT")
    );
  }

  /**
   * Executes the Lead WON -> Customer Creation -> Customer Login Account workflow.
   * Ensures idempotency: will not recreate customer or user if already linked/existing.
   * Guarantees non-blocking execution: errors are logged and caught so lead update doesn't crash.
   */
  async handleLeadWonCustomerConversion(
    customerId: number | string,
    updatedLead: any,
    userId?: number | string,
    previousStageName?: string,
    newStageName?: string,
    user?: any,
  ): Promise<{
    success: boolean;
    customerId?: number;
    customerName?: string;
    isNew?: boolean;
    alreadyConverted?: boolean;
    userCreated?: boolean;
    userExisted?: boolean;
    accountProvisioned?: boolean;
    loginIdentifiers?: { email: boolean; mobile: boolean };
    provisioningError?: string;
    loginStatus?: string;
    lead?: { id: number; stage: string };
    customer?: {
      id: number;
      leadId: number;
      email: string | null;
      name: string;
      loginStatus: string;
      assignedEmployeeId?: number | null;
      createdByEmployeeId?: number | null;
      wonByEmployeeId?: number | null;
      wonByName?: string | null;
      wonAt?: any;
    };
    assignedEmployeeId?: number | null;
    createdByEmployeeId?: number | null;
    wonByEmployeeId?: number | null;
    wonByName?: string | null;
    planAssignment?: any;
    assignedPlan?: any;
    posProposalLink?: any;
    conversionCompleted?: boolean;
    customerCreated?: boolean;
    error?: string;
  }> {
    try {
      if (
        !this.isStrictWonStage(
          updatedLead?.status,
          newStageName || updatedLead?.stage?.name,
          updatedLead?.stage?.key,
        )
      ) {
        return {
          success: false,
          error: "Only a lead in the WON stage can be converted to a customer.",
        };
      }
      this.logger.log(
        `[LEAD_WON_CONVERSION] Starting conversion for Lead #${updatedLead.id} (Stage: ${newStageName})`,
      );

      if (!this.prisma?.customer || !this.prisma?.user) {
        this.logger.warn(
          "[LEAD_WON_CONVERSION] Prisma customer/user delegates are not available",
        );
        return {
          success: false,
          error: "Database service unavailable for customer conversion",
        };
      }

      const leadId = Number(updatedLead.id);
      const rawEmail = updatedLead.email
        ? String(updatedLead.email).trim()
        : null;
      const normalizedEmail = rawEmail
        ? ContactExtractor.normalizeEmail(rawEmail)
        : null;
      // Stricter email validation: must contain @, a dot in domain, and no fake or test domains
      const isEmailValid = Boolean(
        normalizedEmail &&
        normalizedEmail.includes("@") &&
        normalizedEmail.split("@")[1]?.includes(".") &&
        !normalizedEmail.toLowerCase().includes("fake") &&
        !normalizedEmail.toLowerCase().includes("example.com") &&
        !normalizedEmail.toLowerCase().includes("test@test"),
      );
      const validLoginEmail = isEmailValid ? normalizedEmail : null;
      const normalizedPhone = updatedLead.phone
        ? ContactExtractor.normalizePhoneNumber(updatedLead.phone)
        : null;

      // 1. Idempotency Check: Customer already linked to this leadId?
      let customer = await this.prisma.customer.findFirst({
        where: { leadId },
        include: { originLead: true },
      });

      if (customer && customer.deletedAt != null) {
        this.logger.log(
          `[LEAD_WON_CONVERSION] Linked customer #${customer.id} for lead #${leadId} was deleted; skipping auto-recreation.`,
        );
        return {
          success: false,
          error: "Linked customer was previously deleted.",
        };
      }

      // 1b. Check if an unlinked non-system customer matches email or phone (excluding tenant workspace)
      if (!customer && validLoginEmail) {
        customer = await this.prisma.customer.findFirst({
          where: {
            deletedAt: null,
            leadId: null,
            id: { not: Number(updatedLead.customerId) },
            email: { equals: validLoginEmail, mode: "insensitive" },
          },
          include: { originLead: true },
        });
      }

      if (!customer && normalizedPhone) {
        customer = await this.prisma.customer.findFirst({
          where: {
            deletedAt: null,
            leadId: null,
            id: { not: Number(updatedLead.customerId) },
            phone: normalizedPhone,
          },
          include: { originLead: true },
        });
      }

      // 2. Resolve Employee Hierarchy: Authenticated employee who won the lead
      let convertingEmp: any = null;
      const callerEmpId = user?.employeeId || user?.employee?.id;
      if (callerEmpId && this.prisma.employee) {
        convertingEmp = await this.prisma.employee.findFirst({
          where: { id: Number(callerEmpId), status: "ACTIVE" },
          include: { department: true },
        });
      }
      if (!convertingEmp && userId && this.prisma.employee) {
        convertingEmp = await this.prisma.employee.findFirst({
          where: {
            OR: [{ userId: Number(userId) }, { id: Number(userId) }],
            status: "ACTIVE",
          },
          include: { department: true },
        });
      }
      const convertingEmpId =
        convertingEmp?.id || (callerEmpId ? Number(callerEmpId) : null);
      const convertingEmpName = convertingEmp
        ? `${convertingEmp.firstName} ${convertingEmp.lastName || ""}`.trim()
        : null;

      // Assigned employee resolution:
      let assignedEmpId: number | null = updatedLead.employeeId
        ? Number(updatedLead.employeeId)
        : null;
      let assignedEmpName: string | null = null;
      let resolvedDepartment: string | null = null;

      if (!assignedEmpId && updatedLead.assignedToId && this.prisma.employee) {
        const staffEmp: any = await this.prisma.employee.findFirst({
          where: { userId: Number(updatedLead.assignedToId), status: "ACTIVE" },
          include: { department: true },
        });
        if (staffEmp) {
          assignedEmpId = staffEmp.id;
          assignedEmpName =
            `${staffEmp.firstName} ${staffEmp.lastName || ""}`.trim();
          resolvedDepartment = staffEmp.department?.name || null;
        }
      }

      if (assignedEmpId && !assignedEmpName && this.prisma.employee) {
        const assignedEmp: any = await this.prisma.employee.findFirst({
          where: { id: assignedEmpId, status: "ACTIVE" },
          include: { department: true },
        });
        if (assignedEmp) {
          assignedEmpName =
            `${assignedEmp.firstName} ${assignedEmp.lastName || ""}`.trim();
          if (!resolvedDepartment)
            resolvedDepartment = assignedEmp.department?.name || null;
        }
      }

      // Customer ownership: Belongs to the BPO employee who WON the lead!
      const ownerEmpId: number | null = convertingEmpId || assignedEmpId;
      const ownerEmpName: string | null = convertingEmpId
        ? convertingEmpName || assignedEmpName
        : assignedEmpName;
      if (!resolvedDepartment && convertingEmp?.department?.name) {
        resolvedDepartment = convertingEmp.department.name;
      }

      const createdByEmpId: number | null = ownerEmpId;

      let isNewCustomer = false;

      const resolvedTeamId: number | null =
        (updatedLead as any).assignedTeamId ||
        convertingEmp?.teamId ||
        null;

      // 3. Create or Link Customer
      let resolvedLeadLogo: string | null =
        (typeof updatedLead.imageUrl === 'string' && updatedLead.imageUrl.trim()) ||
        (Array.isArray((updatedLead as any).images) && (updatedLead as any).images[0]?.url) ||
        null;
      if (!resolvedLeadLogo && (this.prisma as any).dataCapturePlace?.findFirst) {
        try {
          const capture = await (this.prisma as any).dataCapturePlace.findFirst({
            where: { importedLeadId: leadId },
            select: { photos: true, rawData: true },
          });
          const rawData = capture?.rawData && typeof capture.rawData === 'object' ? capture.rawData : {};
          const capturePhotos = Array.isArray(capture?.photos) ? capture.photos : [];
          const firstPhoto = capturePhotos
            .map((p: any) => (typeof p === 'string' ? p : p?.url))
            .find((u: any) => typeof u === 'string' && u.trim());
          resolvedLeadLogo =
            (typeof rawData.logoUrl === 'string' && rawData.logoUrl.trim()) ||
            (typeof rawData.profileImageUrl === 'string' && rawData.profileImageUrl.trim()) ||
            firstPhoto ||
            null;
        } catch {
          // Ignore optional capture lookup failure
        }
      }

      if (customer) {
        this.logger.log(
          `[LEAD_WON_CONVERSION] Existing customer found: #${customer.id} (${customer.name})`,
        );
        const updateData: any = {};
        if (!customer.logo && resolvedLeadLogo) {
          updateData.logo = resolvedLeadLogo;
        }
        if (!customer.leadId) {
          updateData.leadId = leadId;
        }
        if (!customer.email && validLoginEmail) {
          updateData.email = validLoginEmail;
        }
        if (!customer.phone && normalizedPhone) {
          updateData.phone = normalizedPhone;
        }
        if (!customer.industry && (updatedLead as any).category) {
          updateData.industry = (updatedLead as any).category;
        }
        if (!customer.domain && updatedLead.website) {
          updateData.domain = updatedLead.website.replace(/^https?:\/\//, "");
        }
        if (!customer.address && updatedLead.address) {
          updateData.address = updatedLead.address;
        }
        if (!customer.city && updatedLead.city) {
          updateData.city = updatedLead.city;
        }
        if (!customer.state && updatedLead.state) {
          updateData.state = updatedLead.state;
        }
        if (!customer.assignedEmployeeId && ownerEmpId) {
          updateData.assignedEmployeeId = ownerEmpId;
          updateData.assignedEmployee = ownerEmpName;
        }
        if (!(customer as any).assignedTeamId && resolvedTeamId) {
          updateData.assignedTeamId = resolvedTeamId;
        }
        if (!customer.createdByEmployeeId && createdByEmpId) {
          updateData.createdByEmployeeId = createdByEmpId;
        }
        if (Object.keys(updateData).length > 0) {
          const saveCustomer = (data: any) =>
            this.prisma.customer.update({
              where: { id: customer.id },
              data,
              include: { originLead: true },
            });
          let updatedCust;
          try {
            updatedCust = await saveCustomer(updateData);
          } catch (updateErr: any) {
            const target = [].concat(updateErr?.meta?.target || []).map(String).join(",");
            if (updateErr?.code !== "P2002" || !target.includes("domain") || !updateData.domain) throw updateErr;
            // The website domain already belongs to another customer; it is optional,
            // so keep the rest of the update instead of failing the conversion.
            const { domain: _domain, ...withoutDomain } = updateData;
            updatedCust = Object.keys(withoutDomain).length > 0 ? await saveCustomer(withoutDomain) : null;
          }
          if (updatedCust) {
            customer = updatedCust;
          }
        }
      } else {
        const leadFullName = [updatedLead.firstName, updatedLead.lastName]
          .filter(Boolean)
          .join(" ")
          .trim();
        const customerName = (
          updatedLead.companyName ||
          updatedLead.title ||
          leadFullName ||
          "Customer"
        ).trim();

        const createData: any = {
          name: customerName,
          companyName: updatedLead.companyName || customerName,
          domain: updatedLead.website
            ? updatedLead.website.replace(/^https?:\/\//, "")
            : undefined,
          industry: (updatedLead as any).category || null,
          logo: resolvedLeadLogo || undefined,
          email: validLoginEmail,
          phone: normalizedPhone,
          alternatePhone: updatedLead.alternatePhone || null,
          address: updatedLead.address || null,
          city: updatedLead.city || null,
          state: updatedLead.state || null,
          country: updatedLead.country || "India",
          pincode: updatedLead.pincode || null,
          customerType: "ENTERPRISE",
          source: updatedLead.source || "LEAD_CONVERSION",
          leadId,
          assignedEmployeeId: ownerEmpId,
          assignedEmployee: ownerEmpName,
          assignedTeamId: resolvedTeamId,
          createdByEmployeeId: createdByEmpId,
          department: resolvedDepartment,
          notes: `Converted automatically from Lead #${leadId} upon transition to WON.`,
          userLimit: 15,
          leadLimit: 1000,
        };
        const isUniqueOn = (err: any, field: string) =>
          err?.code === "P2002" &&
          [].concat(err?.meta?.target || []).some((t: any) =>
            String(t).includes(field),
          );
        try {
          customer = await this.prisma.customer.create({
            data: createData,
            include: { originLead: true },
          });
          isNewCustomer = true;
        } catch (createErr: any) {
          if (isUniqueOn(createErr, "leadId")) {
            // A concurrent WON update converted this lead first: link that customer.
            customer = await this.prisma.customer.findFirst({
              where: { leadId },
              include: { originLead: true },
            });
            if (!customer || customer.deletedAt != null) throw createErr;
          } else if (isUniqueOn(createErr, "domain") && createData.domain) {
            // The website domain already belongs to another customer; it is optional,
            // so convert without it instead of failing the conversion.
            const { domain: _domain, ...withoutDomain } = createData;
            customer = await this.prisma.customer.create({
              data: withoutDomain,
              include: { originLead: true },
            });
            isNewCustomer = true;
          } else {
            throw createErr;
          }
        }
        this.logger.log(
          `[LEAD_WON_CONVERSION] ${isNewCustomer ? "Created new" : "Linked concurrently created"} customer: #${customer!.id} (${customer!.name})`,
        );
      }

      // 4. Create or Link Customer User Account
      let userCreated = false;
      let userExisted = false;
      let accountProvisioned = false;
      let loginPhoneAvailable = false;
      let passwordSetupRequired = false;
      let tempPasswordProvisioned = false;
      let provisioningError: string | undefined;

      const phoneDigitsOnly = normalizedPhone
        ? normalizedPhone.replace(/\D/g, "")
        : "";
      const effectiveLoginEmail =
        validLoginEmail ||
        (phoneDigitsOnly.length >= 10
          ? `mobile-${phoneDigitsOnly}@customer.quikboom.local`
          : null);

      if (effectiveLoginEmail) {
        let customerUser: any = validLoginEmail
          ? await this.prisma.user.findFirst({
              where: {
                email: { equals: validLoginEmail, mode: "insensitive" },
                deletedAt: null,
              },
              include: { userRoles: { include: { role: true } } },
            })
          : null;

        // Email is the stable account identity. A phone match with a different
        // email must never cause another tenant's account to be reassigned.
        if (!customerUser && normalizedPhone) {
          customerUser = await this.prisma.user.findFirst({
            where: { phone: normalizedPhone, deletedAt: null },
            include: { userRoles: { include: { role: true } } },
          });
          if (
            customerUser &&
            validLoginEmail &&
            String(customerUser.email).toLowerCase() !== validLoginEmail
          ) {
            provisioningError =
              "The lead mobile number is already linked to a different login email.";
            customerUser = null;
          }
        }

        if (customerUser) {
          userExisted = true;
          const linkedEmployee = this.prisma.employee
            ? await this.prisma.employee.findFirst({
                where: { userId: customerUser.id },
                select: { id: true, customerId: true },
              })
            : null;
          const belongsToAnotherTenant = Boolean(
            (linkedEmployee &&
              Number(linkedEmployee.customerId) !== Number(customer.id)) ||
            (customerUser.customerId &&
              Number(customerUser.customerId) !== Number(customer.id)),
          );
          if (belongsToAnotherTenant) {
            this.logger.warn(
              `[LEAD_WON_CONVERSION] Existing login user #${customerUser.id} belongs to another tenant; not reassigning it to customer #${customer.id}.`,
            );
            provisioningError =
              "This email already belongs to another customer account. Contact support to link it safely.";
          } else if (!customerUser.isActive) {
            provisioningError =
              "The existing login account is inactive and was not reactivated.";
          } else if (!customerUser.isVerified) {
            passwordSetupRequired = true;
            let customerRole: any = this.prisma.role
              ? await this.prisma.role.findFirst({
                  where: {
                    customerId: customer.id,
                    type: "CUSTOMER_ADMIN",
                    deletedAt: null,
                  },
                })
              : null;
            if (!customerRole && this.prisma.role?.create) {
              customerRole = await this.prisma.role.create({
                data: {
                  customerId: customer.id,
                  name: "Customer Administrator",
                  type: "CUSTOMER_ADMIN",
                  description: "Customer portal access",
                },
              });
            }
            const hasRole = (customerUser.userRoles || []).some(
              (entry: any) =>
                Number(entry.roleId ?? entry.role?.id) ===
                Number(customerRole?.id),
            );
            if (customerRole && !hasRole && this.prisma.userRole?.create) {
              await this.prisma.userRole.create({
                data: { userId: customerUser.id, roleId: customerRole.id },
              });
            }
            const configuredDefault = resolveCustomerDefaultTempPassword();
            const tempHash = await bcrypt.hash(configuredDefault, 10);
            const setupLinkData: any = {
              passwordHash: tempHash,
              isVerified: true,
              mustChangePassword: true,
              ...(customer.isActive !== false ? { isActive: true } : {}),
            };
            if (!customerUser.customerId)
              setupLinkData.customerId = customer.id;
            if (normalizedPhone && !customerUser.phone) {
              const phoneConflict = await this.prisma.user.findFirst({
                where: { phone: normalizedPhone, deletedAt: null },
                select: { id: true },
              });
              if (!phoneConflict) {
                setupLinkData.phone = normalizedPhone;
                loginPhoneAvailable = true;
              }
            } else if (
              customerUser.phone &&
              ContactExtractor.normalizePhoneNumber(customerUser.phone) ===
                normalizedPhone
            ) {
              loginPhoneAvailable = true;
            }
            await this.prisma.user.update({
              where: { id: customerUser.id },
              data: setupLinkData,
            });
            passwordSetupRequired = false;
            tempPasswordProvisioned = true;
            accountProvisioned = Boolean(customerRole);
            if (!customerRole)
              provisioningError =
                "Customer role could not be provisioned for this workspace.";
          } else {
            let customerRole: any = this.prisma.role
              ? await this.prisma.role.findFirst({
                  where: {
                    customerId: customer.id,
                    type: "CUSTOMER_ADMIN",
                    deletedAt: null,
                  },
                })
              : null;
            if (!customerRole && this.prisma.role?.create) {
              customerRole = await this.prisma.role.create({
                data: {
                  customerId: customer.id,
                  name: "Customer Administrator",
                  type: "CUSTOMER_ADMIN",
                  description: "Customer portal access",
                },
              });
            }
            const alreadyHasCustomerRole = (customerUser.userRoles || []).some(
              (entry: any) =>
                Number(entry.roleId ?? entry.role?.id) ===
                Number(customerRole?.id),
            );
            if (
              customerRole &&
              !alreadyHasCustomerRole &&
              this.prisma.userRole?.create
            ) {
              await this.prisma.userRole.create({
                data: { userId: customerUser.id, roleId: customerRole.id },
              });
            }
            const userUpdateData: any = {};
            if (!customerUser.customerId)
              userUpdateData.customerId = customer.id;
            if (normalizedPhone) {
              const existingPhone = customerUser.phone
                ? ContactExtractor.normalizePhoneNumber(customerUser.phone)
                : null;
              if (existingPhone === normalizedPhone) {
                loginPhoneAvailable = true;
              } else if (!customerUser.phone) {
                const phoneConflict = await this.prisma.user.findFirst({
                  where: { phone: normalizedPhone, deletedAt: null },
                  select: { id: true },
                });
                if (!phoneConflict) {
                  userUpdateData.phone = normalizedPhone;
                  loginPhoneAvailable = true;
                }
              }
            }
            if (Object.keys(userUpdateData).length) {
              await this.prisma.user.update({
                where: { id: customerUser.id },
                data: userUpdateData,
              });
            }
            accountProvisioned = Boolean(customerRole);
            if (!customerRole)
              provisioningError =
                "Customer role could not be provisioned for this workspace.";
            this.logger.log(
              `[LEAD_WON_CONVERSION] Linked existing login user #${customerUser.id} to Customer #${customer.id}`,
            );
          }
        } else {
          let safePhone: string | null = normalizedPhone;
          if (safePhone) {
            const phoneConflict = await this.prisma.user.findFirst({
              where: { phone: safePhone },
              select: { id: true },
            });
            if (phoneConflict) {
              safePhone = null;
            }
          }
          loginPhoneAvailable = Boolean(safePhone);

          // Use configured backend default temporary password when present; otherwise seed an unguessable secret.
          const configuredDefault = resolveCustomerDefaultTempPassword();
          const hasConfiguredDefault = Boolean(configuredDefault);
          const initialSecret =
            configuredDefault || crypto.randomBytes(48).toString("base64url");
          const passwordHash = await bcrypt.hash(initialSecret, 10);
          const firstName =
            updatedLead.firstName ||
            customer?.name?.split(" ")[0] ||
            "Customer";
          const lastName =
            updatedLead.lastName ||
            customer?.name?.split(" ").slice(1).join(" ") ||
            "";

          let customerRole: any = this.prisma.role
            ? await this.prisma.role.findFirst({
                where: {
                  customerId: customer.id,
                  type: "CUSTOMER_ADMIN",
                  deletedAt: null,
                },
              })
            : null;
          if (!customerRole && this.prisma.role?.create) {
            customerRole = await this.prisma.role.create({
              data: {
                customerId: customer.id,
                name: "Customer Administrator",
                type: "CUSTOMER_ADMIN",
                description: "Customer portal access",
              },
            });
          }

          customerUser = await this.prisma.user.create({
            data: {
              customerId: customer.id,
              email: effectiveLoginEmail,
              phone: safePhone,
              firstName,
              lastName,
              passwordHash,
              isActive: true,
              isVerified: hasConfiguredDefault,
              mustChangePassword: true,
            },
          });

          if (customerRole && this.prisma.userRole) {
            await this.prisma.userRole.create({
              data: {
                userId: customerUser.id,
                roleId: customerRole.id,
              },
            });
          }

          userCreated = true;
          passwordSetupRequired = !hasConfiguredDefault;
          tempPasswordProvisioned = hasConfiguredDefault;
          accountProvisioned = Boolean(customerRole);
          if (!customerRole)
            provisioningError =
              "Customer role could not be provisioned for this workspace.";
          if (this.prisma.auditLog?.create) {
            await this.prisma.auditLog
              .create({
                data: {
                  customerId: customer.id,
                  userId: customerUser.id,
                  action: hasConfiguredDefault
                    ? "CUSTOMER_TEMP_PASSWORD_PROVISIONED"
                    : "CUSTOMER_ACCOUNT_PROVISIONED",
                  module: "Customers",
                  entityType: "Customer",
                  entityId: String(customer.id),
                  details: {
                    leadId,
                    userId: customerUser.id,
                    mustChangePassword: true,
                    tempPasswordProvisioned: hasConfiguredDefault,
                  },
                },
              })
              .catch(() => null);
          }
          this.logger.log(
            hasConfiguredDefault
              ? `[LEAD_WON_CONVERSION] Created Customer User login account #${customerUser.id} with temporary default password (mustChangePassword=true).`
              : `[LEAD_WON_CONVERSION] Created Customer User login account #${customerUser.id}; password setup is required.`,
          );
        }
      } else {
        provisioningError = normalizedEmail
          ? "The lead email is not a valid login email address."
          : "A valid email address or mobile number is required to provision the customer login account.";
        this.logger.log(
          `[LEAD_WON_CONVERSION] Lead #${leadId} cannot provision login without valid email or mobile.`,
        );
      }

      // 5. Update Lead convertedAt, status, and convertedByEmployeeId
      const wonAtTimestamp = updatedLead.convertedAt || new Date();
      if (this.prisma.lead) {
        const wonUpdateData: any = {
          convertedAt: wonAtTimestamp,
          status: LeadStatus.WON,
        };
        // Explicitly set convertedByEmployeeId if not already set, preserving the original WON employee
        if (convertingEmpId && !updatedLead.convertedByEmployeeId) {
          wonUpdateData.convertedByEmployeeId = convertingEmpId;
        }
        await this.prisma.lead.update({
          where: { id: leadId },
          data: wonUpdateData,
        });
      }

      // 6. Assign Telecaller's proposed plan to the converted customer (if a sent/accepted proposal exists)
      const planAssignment = await this.assignProposedPlanToConvertedCustomer(
        leadId,
        customer.id,
      );

      // 6b. Link the lead's Admin POS proposals to this customer (no subscription is created here).
      let posProposalLink: any = null;
      try {
        posProposalLink = await this.linkPosProposalsToConvertedCustomer(
          leadId,
          customer.id,
        );
      } catch (posErr: any) {
        this.logger.warn(
          `[LEAD_WON_POS_PROPOSAL] Could not link POS proposals for Lead #${leadId}: ${posErr?.message}`,
        );
      }

      this.logger.log(
        `[LEAD_WON_CONVERSION] Completed successfully. Lead #${leadId} -> Customer #${customer.id}. ` +
          `AssignedEmp: ${ownerEmpId}, WonByEmp: ${convertingEmpId || ownerEmpId}, UserCreated: ${userCreated}, UserExisted: ${userExisted}, ` +
          `PlanAssignment: ${planAssignment?.status || "SKIPPED"}, POSProposal: ${posProposalLink?.status || "SKIPPED"}`,
      );

      const loginStatus = !effectiveLoginEmail
        ? "EMAIL_REQUIRED"
        : provisioningError
          ? "PROVISIONING_BLOCKED"
          : tempPasswordProvisioned
            ? "TEMP_PASSWORD_READY"
            : passwordSetupRequired
              ? "PASSWORD_SETUP_REQUIRED"
              : "EXISTING_ACCOUNT";

      return {
        success: accountProvisioned,
        conversionCompleted: true,
        customerCreated: true,
        lead: {
          id: leadId,
          stage: "WON",
        },
        customer: {
          id: customer.id,
          leadId,
          email: customer.email || validLoginEmail,
          name: customer.name,
          loginStatus,
          assignedEmployeeId: customer.assignedEmployeeId || ownerEmpId,
          createdByEmployeeId: customer.createdByEmployeeId || createdByEmpId,
          wonByEmployeeId:
            convertingEmpId || customer.assignedEmployeeId || ownerEmpId,
          wonByName:
            convertingEmpName || customer.assignedEmployee || ownerEmpName,
          wonAt: wonAtTimestamp,
        },
        customerId: customer.id,
        customerName: customer.name,
        isNew: isNewCustomer,
        alreadyConverted: !isNewCustomer,
        userCreated,
        userExisted,
        accountProvisioned,
        loginIdentifiers: {
          email: Boolean(validLoginEmail && accountProvisioned),
          mobile: Boolean(loginPhoneAvailable && accountProvisioned),
        },
        provisioningError,
        loginStatus,
        assignedEmployeeId: customer.assignedEmployeeId || ownerEmpId,
        createdByEmployeeId: customer.createdByEmployeeId || createdByEmpId,
        wonByEmployeeId:
          convertingEmpId || customer.assignedEmployeeId || ownerEmpId,
        wonByName:
          convertingEmpName || customer.assignedEmployee || ownerEmpName,
        planAssignment,
        posProposalLink,
        assignedPlan: planAssignment?.planId
          ? {
              planId: planAssignment.planId,
              planCode: planAssignment.planCode,
              planName: planAssignment.planName,
              proposalId: planAssignment.proposalId,
              subscriptionId: planAssignment.subscriptionId,
              subscriptionStatus: planAssignment.subscriptionStatus,
              billingCycle: planAssignment.billingCycle,
              totalAmount: planAssignment.totalAmount,
            }
          : null,
      };
    } catch (err: any) {
      this.logger.error(
        `[LEAD_WON_CONVERSION] Failed to convert Lead #${updatedLead?.id} to Customer: ${err?.message}`,
        err?.stack,
      );
      return {
        success: false,
        error: err?.message || "Conversion failed",
      };
    }
  }

  /**
   * Link a CLOSED_WON lead's Admin POS proposals to the converted customer and mark
   * the proposal the customer agreed to (the latest one sent) ACCEPTED. An already
   * ACCEPTED proposal is kept. Never creates a subscription or a payment.
   */
  async linkPosProposalsToConvertedCustomer(
    leadId: number,
    customerId: number,
  ): Promise<any> {
    const pos = (this.prisma as any).posProposal;
    if (typeof pos?.findMany !== "function") return null;
    const rows = await pos.findMany({
      where: { leadId, deletedAt: null, status: { not: "DRAFT" } },
      select: {
        id: true,
        proposalNumber: true,
        status: true,
        linkedCustomerId: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!rows.length) return { status: "NO_POS_PROPOSAL" };

    const own = rows.filter(
      (r: any) =>
        r.linkedCustomerId == null || Number(r.linkedCustomerId) === customerId,
    );
    const toLink = own
      .filter((r: any) => r.linkedCustomerId == null)
      .map((r: any) => r.id);
    if (toLink.length) {
      await pos.updateMany({
        where: { id: { in: toLink }, linkedCustomerId: null },
        data: { linkedCustomerId: customerId },
      });
    }

    const current = pickPosProposal(own);
    const currentStatus = String(current?.status || "").toUpperCase();
    let acceptedNow = false;
    if (current && ["SENT", "PENDING"].includes(currentStatus)) {
      const updated = await pos.updateMany({
        where: { id: current.id, status: { in: ["SENT", "PENDING"] } },
        data: { status: "ACCEPTED" },
      });
      acceptedNow = Boolean(updated?.count);
      if (acceptedNow) {
        await this.prisma.leadActivityTimeline
          ?.create?.({
            data: {
              leadId,
              action: "POS_PROPOSAL_ACCEPTED",
              description: `POS Proposal ${current.proposalNumber} accepted on CLOSED_WON and linked to customer #${customerId}`,
              metadata: {
                posProposalId: current.id,
                proposalNumber: current.proposalNumber,
                customerId,
              },
            },
          })
          .catch(() => undefined);
      }
    }

    return {
      status: !current
        ? "NO_OPEN_POS_PROPOSAL"
        : acceptedNow
          ? "ACCEPTED"
          : currentStatus,
      posProposalId: current?.id ?? null,
      proposalNumber: current?.proposalNumber ?? null,
      linkedProposalIds: toLink,
    };
  }

  /**
   * Assign the Telecaller's proposed plan to the converted customer as a PENDING subscription.
   * Preserves existing ACTIVE subscriptions, prevents duplicates on repeated WON calls,
   * and never fabricates payments or assigns an arbitrary default plan.
   */
  async assignProposedPlanToConvertedCustomer(
    leadId: number,
    customerId: number,
  ): Promise<any> {
    if (
      !this.prisma.leadPlanProposal ||
      !this.prisma.customerSubscription ||
      !this.prisma.plan
    ) {
      return null;
    }

    // 1. Preserve existing ACTIVE subscription if the customer already has one
    const existingActive = await this.prisma.customerSubscription.findFirst({
      where: { customerId, status: "ACTIVE" },
      include: { plan: true },
      orderBy: { createdAt: "desc" },
    });
    if (existingActive) {
      return {
        status: "PRESERVED_EXISTING_ACTIVE",
        subscriptionId: existingActive.id,
        planId: existingActive.planId,
        planCode: existingActive.plan?.code || null,
        planName: existingActive.plan?.name || null,
        proposalId: existingActive.proposalId ?? null,
        subscriptionStatus: existingActive.status,
        billingCycle: existingActive.billingCycle,
        totalAmount: Number(
          existingActive.customPrice ??
            existingActive.originalAmount ??
            existingActive.plan?.monthlyPrice ??
            0,
        ),
      };
    }

    // 2. Find the lead's ACCEPTED or most recent SENT proposal
    const proposals = await this.prisma.leadPlanProposal.findMany({
      where: {
        leadId,
        status: { in: ["ACCEPTED", "SENT"] },
      },
      orderBy: [{ sentAt: "desc" }, { updatedAt: "desc" }, { id: "desc" }],
    });

    const selectedProposal =
      proposals.find((p: any) => p.status === "ACCEPTED") ||
      proposals.find((p: any) => p.status === "SENT") ||
      null;

    if (!selectedProposal) {
      this.logger.warn(
        `[LEAD_WON_PLAN] Lead #${leadId} has no ACCEPTED or SENT plan proposal.`,
      );
      return {
        status: "NO_PROPOSAL",
        message: "No sent or accepted plan proposal found for this lead.",
      };
    }

    if (!selectedProposal.planId) {
      this.logger.warn(
        `[LEAD_WON_PLAN] Proposal #${selectedProposal.id} for Lead #${leadId} has no planId.`,
      );
      return {
        status: "PROPOSAL_MISSING_PLAN",
        proposalId: selectedProposal.id,
        message: "Proposed plan does not reference a valid catalog plan.",
      };
    }

    // 3. Fetch and validate the exact proposed plan
    const plan = await this.prisma.plan.findUnique({
      where: { id: selectedProposal.planId },
    });
    if (!plan || !plan.isActive) {
      this.logger.warn(
        `[LEAD_WON_PLAN] Proposed Plan #${selectedProposal.planId} (Proposal #${selectedProposal.id}) is missing or inactive.`,
      );
      return {
        status: "PLAN_UNAVAILABLE",
        proposalId: selectedProposal.id,
        planId: selectedProposal.planId,
        message:
          "The proposed plan is no longer available or has been deactivated.",
      };
    }

    // 4. Idempotency: reuse existing PENDING/PAST_DUE subscription for this proposal
    const existingForProposal =
      await this.prisma.customerSubscription.findFirst({
        where: {
          customerId,
          proposalId: selectedProposal.id,
          status: { in: ["PENDING", "PAST_DUE"] },
        },
        orderBy: { createdAt: "desc" },
      });
    if (existingForProposal) {
      return {
        status: "ALREADY_ASSIGNED",
        subscriptionId: existingForProposal.id,
        proposalId: selectedProposal.id,
        proposalVersion: selectedProposal.version,
        planId: plan.id,
        planCode: plan.code,
        planName: plan.name,
        billingCycle: existingForProposal.billingCycle,
        totalAmount: Number(
          existingForProposal.customPrice ??
            existingForProposal.originalAmount ??
            plan.monthlyPrice ??
            0,
        ),
        subscriptionStatus: existingForProposal.status,
      };
    }

    const customConfig =
      (selectedProposal.customConfig as Record<string, any> | null) || {};
    const rawCycle = String(
      customConfig.billingCycle || "MONTHLY",
    ).toUpperCase();
    const billingCycle =
      rawCycle === "YEARLY" || rawCycle === "ANNUAL"
        ? "ANNUAL"
        : rawCycle === "HALF_YEARLY"
          ? "HALF_YEARLY"
          : rawCycle === "QUARTERLY"
            ? "QUARTERLY"
            : "MONTHLY";

    const now = new Date();
    const durationDays =
      billingCycle === "ANNUAL"
        ? 365
        : billingCycle === "HALF_YEARLY"
          ? 180
          : billingCycle === "QUARTERLY"
            ? 90
            : 30;
    const endDate = new Date(
      now.getTime() + durationDays * 24 * 60 * 60 * 1000,
    );

    const fallbackPrice =
      billingCycle === "ANNUAL"
        ? Number(plan.yearlyPrice ?? plan.monthlyPrice ?? 0)
        : Number(plan.monthlyPrice ?? 0);
    const originalAmount = Number(selectedProposal.planPrice ?? fallbackPrice);
    const discountAmount = Number(selectedProposal.discount ?? 0);
    const totalAmount = Math.max(0, originalAmount - discountAmount);

    const runTx = async (tx: any) => {
      const sub = await tx.customerSubscription.create({
        data: {
          customerId,
          planId: plan.id,
          proposalId: selectedProposal.id,
          status: "PENDING",
          billingCycle: billingCycle as any,
          startDate: now,
          endDate,
          autoRenew: false,
          originalAmount,
          discountAmount,
          paidAmount: 0,
          customPrice:
            selectedProposal.proposalType === "CUSTOM" ? totalAmount : null,
          customFeatures: Array.isArray(customConfig.features)
            ? customConfig.features
            : undefined,
          customUserLimit:
            typeof customConfig.userLimit === "number"
              ? customConfig.userLimit
              : undefined,
          customLeadLimit:
            typeof customConfig.leadLimit === "number"
              ? customConfig.leadLimit
              : undefined,
        },
      });

      if (selectedProposal.status === "SENT" && tx.leadPlanProposal?.update) {
        await tx.leadPlanProposal.update({
          where: { id: selectedProposal.id },
          data: {
            status: "ACCEPTED",
          },
        });
      }

      return sub;
    };

    const subscription =
      typeof this.prisma.$transaction === "function"
        ? await this.prisma.$transaction(runTx)
        : await runTx(this.prisma);

    this.logger.log(
      `[LEAD_WON_PLAN] Assigned Plan #${plan.id} (${plan.name}) from Proposal #${selectedProposal.id} to Customer #${customerId} as PENDING Subscription #${subscription.id}.`,
    );

    return {
      status: "ASSIGNED",
      subscriptionId: subscription.id,
      proposalId: selectedProposal.id,
      proposalVersion: selectedProposal.version,
      planId: plan.id,
      planCode: plan.code,
      planName: plan.name,
      billingCycle: subscription.billingCycle,
      totalAmount,
      subscriptionStatus: subscription.status,
    };
  }

  /** Record every channel outcome, including validation skips before provider calls. */
  private async deliverStageChannel(
    channel: "EMAIL" | "WHATSAPP",
    transitionId: number | undefined,
    customerId: number | string,
    lead: any,
    previousStageId: number | null,
    previousStage: string,
    newStage: string,
    userId: number | string | undefined,
    send: (deliveryId?: number) => Promise<any>,
  ) {
    const service =
      channel === "EMAIL"
        ? this.stageEmailDeliveryService
        : this.stageWhatsappDeliveryService;
    // The services are optional only in older module consumers and unit tests.
    if (!service || transitionId == null) {
      if (process.env.NODE_ENV === "test") return send();
      const pending = send().catch(() => null);
      this.pendingStageDeliveries.add(pending);
      pending.finally(() => this.pendingStageDeliveries.delete(pending));
      return {
        sent: false,
        status: "QUEUED",
        recipient: null,
        messageId: null,
        error: null,
        message: "Notification queued for delivery",
      };
    }
    // Report the committed channel row, including disabled and unconfigured
    // channels. The worker alone sends queued records after commit.
    const key = buildStageAutomationIdempotencyKey({
      customerId,
      leadId: lead.id,
      transitionId,
      channel,
    });
    const row = await service.findByIdempotency(key);
    if (row) {
      return {
        sent: ["SENT", "DELIVERED", "READ"].includes(row.status),
        status: row.status,
        configurationStatus: stageTemplateConfigurationStatus(channel, row),
        deliveryId: row.id,
        templateId:
          channel === "EMAIL" ? row.emailTemplateId : row.metaTemplateId,
        templateName: row.templateName,
        recipient: null,
        messageId:
          "metaMessageId" in row ? row.metaMessageId : row.providerMessageId,
        error: row.error,
        message:
          row.error ||
          (row.status === "QUEUED"
            ? "Notification queued for delivery"
            : `Notification ${row.status.toLowerCase()}`),
      };
    }
    return {
      sent: false,
      status: "UNKNOWN",
      recipient: null,
      messageId: null,
      error: "Delivery record not available",
      message: "Delivery status unavailable; refresh the delivery history.",
    };
  }

  private readonly pendingStageDeliveries = new Set<Promise<any>>();

  /** Short window dedupe for channel sends that have no delivery row context. */
  private readonly recentStageNotifications = new Map<string, number>();

  private isDuplicateStageNotification(key: string, windowMs = 60_000) {
    const now = Date.now();
    for (const [k, ts] of this.recentStageNotifications) {
      if (now - ts > windowMs) this.recentStageNotifications.delete(k);
    }
    const last = this.recentStageNotifications.get(key);
    if (last != null && now - last < windowMs) return true;
    this.recentStageNotifications.set(key, now);
    return false;
  }

  /** Test/diagnostic hook: await all in-flight background stage deliveries. */
  async flushStageDeliveries() {
    await Promise.allSettled([...this.pendingStageDeliveries]);
  }

  /**
   * Dispatches automatic email notification to customer upon lead stage change.
   * Ensures email failure never causes the lead update to fail.
   */
  async handleLeadStageChangeNotification(
    customerId: number | string,
    lead: any,
    previousStageName: string,
    newStageName: string,
    userId?: number | string,
    overrideTemplateId?: number,
    customSubject?: string,
    customBody?: string,
    eventType:
      | "LEAD_CREATED"
      | "LEAD_STAGE_CHANGED"
      | "MANUAL_SEND" = "LEAD_STAGE_CHANGED",
    explicitNewStageId?: number,
    previousStageId?: number | null,
    existingDeliveryId?: number,
    deferDeliveryResult = false,
  ): Promise<{
    sent: boolean;
    status: "SENT" | "FAILED" | "SKIPPED";
    recipient: string | null;
    messageId: string | null;
    error: string | null;
    message: string;
    stageProviderOutcome?:
      "RETRYABLE_REJECTION" | "DEFINITE_REJECTION" | "AMBIGUOUS";
    reason?: string;
  }> {
    let deliveryRow: any = null;
    try {
      // 0. Do NOT send email if stage did not actually change (for stage change events)
      const effectiveNewStageId =
        explicitNewStageId ?? lead.stageId ?? lead.stage?.id;
      if (
        eventType === "LEAD_STAGE_CHANGED" &&
        !didLeadPipelineStageChange({
          previousStageId,
          nextStageId: effectiveNewStageId,
          previousStageName,
          nextStageName: newStageName,
          previousStatus: lead.status,
          nextStatus: lead.status,
        })
      ) {
        return {
          sent: false,
          status: "SKIPPED",
          recipient: null,
          messageId: null,
          error: null,
          message: "Stage did not change",
        };
      }

      if (
        existingDeliveryId == null &&
        eventType !== "MANUAL_SEND" &&
        this.isDuplicateStageNotification(
          `EMAIL:${customerId}:${lead.id}:${previousStageName}:${newStageName}:${eventType}`,
        )
      ) {
        return {
          sent: false,
          status: "SKIPPED",
          recipient: null,
          messageId: null,
          error: null,
          message: "Duplicate stage transition email suppressed",
        };
      }

      // Check per-stage email automation settings. The template must belong to
      // the NEW stage: explicit id first, then resolve by new stage name, and
      // only then fall back to the lead's persisted stage id.
      const effectiveStageId =
        explicitNewStageId || lead.stageId || lead.stage?.id;
      let stageConfig: any = null;
      if (explicitNewStageId && this.prisma.leadStage) {
        stageConfig = await this.prisma.leadStage.findFirst({
          where: {
            id: Number(explicitNewStageId),
            deletedAt: null,
            ...tenantLeadStageScope(customerId),
          },
          include: { emailTemplate: true },
        });
      }

      if (
        !stageConfig &&
        !explicitNewStageId &&
        newStageName &&
        this.prisma.leadStage
      ) {
        stageConfig = await this.prisma.leadStage.findFirst({
          where: leadStageMatchWhere(
            newStageName,
            stageConfig?.key,
            lead.customerId ?? customerId,
          ),
          include: { emailTemplate: true },
          orderBy: [{ customerId: "desc" }, { id: "asc" }],
        });
      }

      if (
        !stageConfig &&
        !explicitNewStageId &&
        (lead.stageId || lead.stage?.id) &&
        this.prisma.leadStage
      ) {
        stageConfig = await this.prisma.leadStage.findFirst({
          where: {
            id: Number(lead.stageId || lead.stage?.id),
            deletedAt: null,
            ...tenantLeadStageScope(customerId),
          },
          include: { emailTemplate: true },
        });
      }

      if (eventType === "LEAD_STAGE_CHANGED" && !stageConfig) {
        throw new Error(
          "Unable to resolve the selected stage for email automation.",
        );
      }

      if (
        stageConfig &&
        stageConfig.emailEnabled === false &&
        eventType !== "MANUAL_SEND"
      ) {
        const disabledMsg = `Email automation is disabled for stage "${stageConfig.name}" (ID: ${stageConfig.id})`;
        this.logger.log(`[EMAIL_AUTOMATION] ${disabledMsg}. Skipping email.`);
        await this.leadRepository
          .logTimeline(
            lead.id,
            eventType === "LEAD_CREATED"
              ? "LEAD_CREATED_EMAIL"
              : "STAGE_CHANGE_EMAIL",
            `Automatic stage email skipped: ${disabledMsg}`,
            {
              eventType,
              previousStage: previousStageName,
              newStage: newStageName,
              stageId: stageConfig.id,
              status: "SKIPPED",
              reason: "STAGE_EMAIL_DISABLED",
            },
          )
          .catch(() => null);
        return {
          sent: false,
          status: "SKIPPED",
          recipient: lead.email,
          messageId: null,
          error: null,
          message: disabledMsg,
        };
      }

      if (eventType === "LEAD_STAGE_CHANGED" && !stageConfig?.emailTemplateId) {
        const message = `No email template configured for stage: ${stageConfig?.name || newStageName}`;
        return {
          sent: false,
          status: "SKIPPED",
          recipient: null,
          messageId: null,
          error: null,
          message,
        };
      }

      // 1. Resolve template mapping strictly for the NEW stage
      const normNewStage = canonicalLeadStageToken(newStageName);
      const normLeadStageKey = canonicalLeadStageToken(lead.stage?.key);
      const targetStageKey = normNewStage || normLeadStageKey;

      const candidateKeys = Array.from(
        new Set(
          [
            TELECALLER_STATUS_TO_TEMPLATE_KEY[targetStageKey],
            TELECALLER_STATUS_TO_TEMPLATE_KEY[normLeadStageKey],
            TELECALLER_STATUS_TO_TEMPLATE_KEY[normNewStage],
            targetStageKey === "WON" ? "QUIKBOOM_DEAL_WON" : null,
            targetStageKey === "LOST" ? "QUIKBOOM_DEAL_LOST" : null,
            normNewStage === "WON" ? "QUIKBOOM_DEAL_WON" : null,
            normNewStage === "LOST" ? "QUIKBOOM_DEAL_LOST" : null,
            targetStageKey === "WON" ? "QUIKBOOM_WON" : null,
            targetStageKey === "LOST" ? "QUIKBOOM_LOST" : null,
            normNewStage === "WON" ? "QUIKBOOM_WON" : null,
            normNewStage === "LOST" ? "QUIKBOOM_LOST" : null,
            `QUIKBOOM_${targetStageKey}`,
            `QUIKBOOM_${normLeadStageKey}`,
            `QUIKBOOM_${normNewStage}`,
            `LEAD_STAGE_${targetStageKey}`,
            `LEAD_STAGE_${normLeadStageKey}`,
            targetStageKey,
            normLeadStageKey,
            normNewStage,
          ].filter(Boolean),
        ),
      ) as string[];

      let template: any = null;
      if (
        eventType !== "LEAD_STAGE_CHANGED" &&
        overrideTemplateId &&
        this.emailTemplateService
      ) {
        template = await this.emailTemplateService
          .findOne(Number(overrideTemplateId), lead.customerId)
          .catch(() => null);
      } else if (stageConfig?.emailTemplateId) {
        template =
          stageConfig.emailTemplate ||
          (this.emailTemplateService
            ? await this.emailTemplateService
                .findOne(Number(stageConfig.emailTemplateId), lead.customerId)
                .catch(() => null)
            : null);
      }

      // 1a. Search customer/global DB templates by candidate keys
      if (
        !template &&
        eventType !== "LEAD_STAGE_CHANGED" &&
        this.emailTemplateService
      ) {
        for (const k of candidateKeys) {
          template = await this.emailTemplateService
            .findByKey(k, lead.customerId)
            .catch(() => null);
          if (template) break;
        }
      }

      // 1b. Search DB template by matching name or key (safe AND combination to prevent Prisma OR overwrite)
      if (
        !template &&
        eventType !== "LEAD_STAGE_CHANGED" &&
        this.prisma.emailTemplate &&
        newStageName
      ) {
        const dbTpl = await this.prisma.emailTemplate
          .findFirst({
            where: {
              deletedAt: null,
              isActive: true,
              AND: [
                {
                  OR: [
                    { name: { equals: newStageName, mode: "insensitive" } },
                    { name: { contains: newStageName, mode: "insensitive" } },
                    { key: { in: candidateKeys } },
                  ],
                },
                lead.customerId
                  ? {
                      OR: [
                        { customerId: Number(lead.customerId) },
                        { customerId: null },
                      ],
                    }
                  : { customerId: null },
              ],
            },
            orderBy: { customerId: "desc" },
          })
          .catch(() => null);
        if (dbTpl) {
          template = dbTpl;
        }
      }

      // 1c. Check predefined system fallback templates matching stage keys
      if (!template && eventType !== "LEAD_STAGE_CHANGED") {
        template =
          PREDEFINED_SYSTEM_TEMPLATES.find((t) =>
            candidateKeys.includes(t.key),
          ) || null;
      }

      if (
        template &&
        (template.isActive === false ||
          template.deletedAt ||
          (template.customerId != null &&
            Number(template.customerId) !== Number(customerId)))
      ) {
        this.logger.warn(`[LeadEmailAutomation] Email template is inactive.`);
        return {
          sent: false,
          status: "SKIPPED",
          recipient: null,
          messageId: null,
          error: "Email template is inactive.",
          message: "Email template is inactive.",
        };
      }

      // If no template is configured for this stage and no custom body provided, skip gracefully
      if (!template && !customBody) {
        this.logger.warn(
          `[LeadEmailAutomation] Template not found for status: ${newStageName}`,
        );
        this.logger.warn(
          `[LEAD_STAGE_EMAIL] No email template configured for stage: ${newStageName}`,
        );
        return {
          sent: false,
          status: "SKIPPED",
          recipient: null,
          messageId: null,
          error: "No email template configured for this stage",
          reason: "EMAIL_TEMPLATE_MISSING",
          message: "Email skipped: No template configured for this stage.",
        };
      }

      const templateIdentifier =
        template?.key || template?.name || template?.id || "CUSTOM";

      this.logger.log(
        `[EMAIL_TEMPLATE] leadId=${lead.id} stageId=${stageConfig?.id || effectiveStageId || "N/A"} stageKey=${targetStageKey} templateId=${template?.id || "N/A"} templateName=${templateIdentifier} found=${Boolean(template)}`,
      );

      // 2. Resolve recipient email: strictly comes from the lead or contact associated with the lead
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      let recipientEmail = String(
        lead.email || lead.customerEmail || (lead as any).emailAddress || "",
      ).trim();
      const placeholderEmails = [
        "contact@company.com",
        "placeholder@company.com",
        "example@company.com",
        "test@company.com",
        "user@company.com",
        "admin@quikboom.com",
      ];
      const validRecipient = (value: string) =>
        emailRegex.test(value) &&
        !placeholderEmails.includes(value.toLowerCase());

      // If missing on lead, check associated contact if converted or linked
      if (
        !validRecipient(recipientEmail) &&
        lead.convertedToContactId &&
        this.prisma.contact
      ) {
        const contact = await this.prisma.contact.findFirst({
          where: {
            id: Number(lead.convertedToContactId),
            customerId: Number(customerId),
            deletedAt: null,
          },
          select: { email: true },
        });
        if (contact?.email) {
          recipientEmail = contact.email.trim();
        }
      }

      // If missing on lead, check lead.contact?.email if populated
      if (!validRecipient(recipientEmail) && (lead as any).contact?.email) {
        recipientEmail = String((lead as any).contact.email).trim();
      }

      // Filter out placeholder / invalid dummy emails
      if (placeholderEmails.includes(recipientEmail.toLowerCase())) {
        recipientEmail = "";
      }

      // Handle missing or invalid customer email safely without failing the stage update
      if (!recipientEmail || !emailRegex.test(recipientEmail)) {
        this.logger.warn(`[LEAD_STAGE_EMAIL] Customer email is missing`);
        await this.leadRepository
          .logTimeline(
            lead.id,
            eventType === "LEAD_CREATED"
              ? "LEAD_CREATED_EMAIL"
              : "STAGE_CHANGE_EMAIL",
            `Email: SKIPPED – Customer email is missing`,
            {
              eventType,
              previousStage: previousStageName,
              newStage: newStageName,
              status: "SKIPPED",
              reason: "Customer email is missing",
            },
          )
          .catch(() => null);
        return {
          sent: false,
          status: "SKIPPED",
          recipient: null,
          messageId: null,
          error: "Customer email is missing",
          reason: "CUSTOMER_EMAIL_MISSING",
          message: "Email skipped: Customer email address is missing.",
        };
      }

      const customerIdNum = Number(lead.customerId ?? customerId);
      const idempotencyKey = buildStageAutomationIdempotencyKey({
        customerId: customerIdNum,
        leadId: lead.id,
        channel: "EMAIL",
        previousStageId,
        nextStageId: effectiveStageId,
        templateId: template?.id || stageConfig?.emailTemplateId || null,
      });

      if (this.stageEmailDeliveryService && existingDeliveryId) {
        deliveryRow = await this.stageEmailDeliveryService.findForLead(
          customerIdNum,
          Number(lead.id),
          existingDeliveryId,
        );
      } else if (
        this.stageEmailDeliveryService &&
        eventType !== "MANUAL_SEND"
      ) {
        const existing =
          await this.stageEmailDeliveryService.findByIdempotency(
            idempotencyKey,
          );
        if (
          await this.stageEmailDeliveryService.shouldSkipDuplicate(existing)
        ) {
          this.logger.log(
            `[EMAIL] Idempotent skip for lead #${lead.id} key=${idempotencyKey} status=${existing?.status}`,
          );
          return {
            sent: String(existing?.status || "").toUpperCase() === "SENT",
            status: existing?.status === "FAILED" ? "FAILED" : "SKIPPED",
            recipient: recipientEmail,
            messageId: existing?.providerMessageId || null,
            error: existing?.error || null,
            message: "Duplicate stage transition email already recorded",
          };
        }
        deliveryRow = await this.stageEmailDeliveryService.upsertQueued({
          customerId: customerIdNum,
          leadId: Number(lead.id),
          userId: userId ? Number(userId) : null,
          previousStageId: previousStageId ?? null,
          newStageId: effectiveStageId ?? null,
          previousStage: previousStageName,
          newStage: newStageName,
          emailTemplateId: template?.id ?? null,
          templateName: template?.name || template?.key || null,
          recipientEmail: maskEmail(recipientEmail),
          triggerSource: eventType,
          idempotencyKey,
          variableMapping:
            (stageConfig?.emailVariableMapping as Record<string, unknown>) ||
            null,
        });
        await this.stageEmailDeliveryService.markProcessing(deliveryRow.id);
      }

      // 4. Verify Email Integration is configured and active
      let isIntegrationConfigured = true;
      let isIntegrationEnabled = true;
      let configWarning: string | null = null;

      if (
        this.emailService &&
        typeof (this.emailService as any).getSmtpStatus === "function"
      ) {
        try {
          const smtpStatus = await (this.emailService as any).getSmtpStatus();
          if (smtpStatus) {
            if (!smtpStatus.isConfigured || !smtpStatus.host) {
              isIntegrationConfigured = false;
              configWarning =
                "SMTP Email Integration is not configured in Settings → Integrations";
            } else if (smtpStatus.isEnabled === false) {
              isIntegrationEnabled = false;
              configWarning =
                "SMTP Email Integration is disabled in Settings → Integrations";
            }
          }
        } catch {
          // If status check throws, proceed to sendEmail which has its own verification
        }
      }

      // If email integration is not configured/disabled: log warning, save EmailLog as FAILED, do not crash stage update
      if (!isIntegrationConfigured || !isIntegrationEnabled) {
        this.logger.warn(
          `[LEAD_STAGE_EMAIL] Email integration warning: ${configWarning}`,
        );
        this.logger.error(
          `[EMAIL_SEND_FAILED] leadId=${lead.id} errorCode=INTEGRATION_NOT_CONFIGURED errorMessage="${configWarning}"`,
        );
        await this.prisma.emailLog
          .create({
            data: {
              leadId: Number(lead.id),
              customerId: lead.customerId ? Number(lead.customerId) : null,
              userId: userId ? Number(userId) : null,
              templateId: template?.id || null,
              channel: "EMAIL",
              identifierKey:
                template?.key || candidateKeys[0] || "LEAD_STAGE_CHANGED",
              recipientEmail,
              subject:
                customSubject ||
                template?.subject ||
                "Your Lead Status Has Been Updated",
              renderedContent:
                customBody || template?.body || "Lead status updated",
              eventType,
              previousStage: previousStageName
                ? String(previousStageName)
                : null,
              newStage: String(newStageName),
              status: "FAILED",
              errorMessage:
                configWarning || "Email integration not configured or disabled",
              sentAt: new Date(),
            },
          })
          .catch(() => null);

        if (
          !deferDeliveryResult &&
          deliveryRow?.id &&
          this.stageEmailDeliveryService
        ) {
          await this.stageEmailDeliveryService.markResult(deliveryRow.id, {
            status: "FAILED",
            error:
              configWarning || "Email integration not configured or disabled",
          });
        }

        return {
          sent: false,
          status: "FAILED",
          recipient: recipientEmail,
          messageId: null,
          error:
            configWarning || "Email integration not configured or disabled",
          message:
            configWarning || "Email integration not configured or disabled",
        };
      }

      // 5. Build context variables and resolve dynamic employee signature
      const leadTitle =
        `${lead.firstName || ""} ${lead.lastName || ""}`.trim() ||
        lead.title ||
        lead.companyName ||
        "Valued Client";

      const leadPhone = (lead.phone || lead.mobile || "").trim();
      const leadCompany = (lead.companyName || lead.company?.name || "").trim();

      // Resolve assigned employee details for signature
      let userName = "QuickBoom Team";
      let senderEmail = "sales@quikboom.com";
      let assignedEmployeeName = "QuickBoom Team";
      let assignedEmployeeEmail = "sales@quikboom.com";

      if (lead.assignedTo) {
        const repName =
          `${lead.assignedTo.firstName || ""} ${lead.assignedTo.lastName || ""}`.trim();
        if (repName) {
          userName = repName;
          assignedEmployeeName = repName;
        }
        if (lead.assignedTo.email) {
          senderEmail = lead.assignedTo.email.trim();
          assignedEmployeeEmail = lead.assignedTo.email.trim();
        }
      } else if (lead.assignedToId && this.prisma.user) {
        const assignedUser = await this.prisma.user
          .findUnique({
            where: { id: Number(lead.assignedToId) },
            select: { firstName: true, lastName: true, email: true },
          })
          .catch(() => null);
        if (assignedUser) {
          const repName =
            `${assignedUser.firstName || ""} ${assignedUser.lastName || ""}`.trim();
          if (repName) {
            userName = repName;
            assignedEmployeeName = repName;
          }
          if (assignedUser.email) {
            senderEmail = assignedUser.email.trim();
            assignedEmployeeEmail = assignedUser.email.trim();
          }
        }
      } else if (lead.user?.name) {
        userName = lead.user.name;
        if (lead.user.email) senderEmail = lead.user.email;
      } else if (userId && this.prisma.user) {
        const u = await this.prisma.user
          .findUnique({
            where: { id: Number(userId) },
            select: { firstName: true, lastName: true, email: true },
          })
          .catch(() => null);
        if (u) {
          const uName = `${u.firstName || ""} ${u.lastName || ""}`.trim();
          if (uName) {
            userName = uName;
            assignedEmployeeName = uName;
          }
          if (u.email) {
            senderEmail = u.email.trim();
            assignedEmployeeEmail = u.email.trim();
          }
        }
      } else if (lead.customer?.email) {
        senderEmail = lead.customer.email.trim();
      }

      // Resolve primaryColor from lead stage, database lead_stages, or Admin Panel fallback (#16A34A)
      let primaryColor = lead.stage?.color || null;
      if (!primaryColor && newStageName) {
        const st = await this.prisma.leadStage
          .findFirst({
            where: {
              OR: [
                { name: { equals: newStageName, mode: "insensitive" } },
                { key: { equals: normNewStage, mode: "insensitive" } },
              ],
              deletedAt: null,
            },
            select: { color: true },
          })
          .catch(() => null);
        if (st?.color) {
          primaryColor = st.color;
        }
      }
      if (!primaryColor) {
        primaryColor = process.env.PRIMARY_COLOR || "#16A34A";
      }

      // Resolve public HTTPS logo URL (absolute, public without auth)
      let logoUrl = "https://admin.qbapp.online/logo.png";
      if (lead.customer?.logo) {
        const l = String(lead.customer.logo).trim();
        if (l.startsWith("http://") || l.startsWith("https://")) {
          logoUrl = l;
        } else if (l.startsWith("/")) {
          logoUrl = `https://admin.qbapp.online${l}`;
        }
      }

      let emailSubject = customSubject || "Your Lead Status Has Been Updated";
      let htmlContent = "";
      let textContent = "";

      const tRenderStart = Date.now();

      if (customBody) {
        textContent = customBody;
        htmlContent =
          customBody.includes("<") && customBody.includes(">")
            ? customBody
            : wrapInQuikboomEmailHtml(customBody, {
                primaryColor,
                logoSrc: logoUrl,
              });
      } else if (template) {
        let startDate = "";
        let startTime = "";

        if (
          template.key === "QUIKBOOM_VISIT_SCHEDULED" ||
          normNewStage === "VISIT_SCHEDULED"
        ) {
          const scheduledVisit = await this.prisma.visit
            .findFirst({
              where: {
                leadId: Number(lead.id),
                status: "SCHEDULED",
              },
              orderBy: { date: "desc" },
            })
            .catch(() => null);

          if (scheduledVisit?.date) {
            startDate = new Intl.DateTimeFormat("en-IN", {
              day: "numeric",
              month: "long",
              year: "numeric",
            }).format(new Date(scheduledVisit.date));
            startTime = scheduledVisit.time || "";
          } else if (lead.nextFollowUpDate) {
            startDate = new Intl.DateTimeFormat("en-IN", {
              day: "numeric",
              month: "long",
              year: "numeric",
            }).format(new Date(lead.nextFollowUpDate));
            startTime = lead.nextFollowUpTime || "";
          }
        }

        const now = new Date();
        const currentDate = new Intl.DateTimeFormat("en-IN", {
          day: "numeric",
          month: "long",
          year: "numeric",
        }).format(now);
        const currentTime = new Intl.DateTimeFormat("en-IN", {
          hour: "numeric",
          minute: "numeric",
          hour12: true,
        }).format(now);

        const variables: Record<string, any> = {
          // Dot-notation dynamic variables
          "lead.name": leadTitle,
          "lead.email": recipientEmail,
          "lead.phone": leadPhone,
          "lead.company": leadCompany || "your company",
          "lead.stage": newStageName,
          "lead.status": newStageName,
          "lead.title": leadTitle,
          "lead.firstName": (lead.firstName || "").trim() || leadTitle,
          "lead.lastName": (lead.lastName || "").trim(),

          // Nested lead object
          lead: {
            name: leadTitle,
            email: recipientEmail,
            phone: leadPhone,
            company: leadCompany || "your company",
            stage: newStageName,
            status: newStageName,
            title: leadTitle,
            firstName: (lead.firstName || "").trim() || leadTitle,
            lastName: (lead.lastName || "").trim(),
          },

          // Flat dynamic variables according to prompt requirements:
          // {{customerName}}, {{leadName}}, {{companyName}}, {{customerEmail}}, {{oldStage}}, {{newStage}},
          // {{leadSource}}, {{leadPhone}}, {{salesOwner}}, {{currentDate}}, {{currentTime}}
          customerName: leadTitle,
          leadName: leadTitle,
          leadTitle,
          leadFirstName: (lead.firstName || "").trim() || leadTitle,
          leadLastName: (lead.lastName || "").trim(),
          companyName:
            leadCompany ||
            lead.companyName ||
            lead.customer?.companyName ||
            lead.customer?.name ||
            "QUIKBOOM Digital Marketing Agency",
          company: leadCompany || lead.companyName || "your company",
          customerEmail: recipientEmail,
          leadEmail: recipientEmail,
          oldStage: previousStageName,
          previousStage: previousStageName,
          newStage: newStageName,
          stage: newStageName,
          stageName: newStageName,
          leadSource: lead.source || "WEBSITE",
          source: lead.source || "WEBSITE",
          leadPhone,
          phone: leadPhone,
          salesOwner: assignedEmployeeName || userName,
          assignedUser: userName,
          assignedEmployee: userName,
          assignedEmployeeName,
          assignedEmployeeEmail,
          userName,
          senderName: userName,
          senderEmail,
          email: senderEmail,
          currentDate,
          currentTime,
          startDate: startDate || "To be communicated",
          startTime: startTime || "",
          loginUrl: "https://quikboom.com/login",
          primaryColor,
          logoUrl,
        };

        const flatForMapping: Record<string, string> = {};
        for (const [k, v] of Object.entries(variables)) {
          if (
            v != null &&
            (typeof v === "string" ||
              typeof v === "number" ||
              typeof v === "boolean")
          ) {
            flatForMapping[k] = String(v);
          }
        }
        const mappedFlat = applyWhatsappVariableMapping(
          flatForMapping,
          (stageConfig?.emailVariableMapping as Record<string, unknown>) ||
            null,
        );
        Object.assign(variables, mappedFlat);

        const rendered = renderEmailTemplate(
          { subject: template.subject, body: template.body },
          variables,
        );

        emailSubject = customSubject || rendered.subject;
        textContent = rendered.body;
        htmlContent = wrapInQuikboomEmailHtml(rendered.body, {
          primaryColor,
          logoSrc: logoUrl,
          companyName: variables.companyName,
        });
      }

      const tRenderEnd = Date.now();
      const templateRenderDuration = tRenderEnd - tRenderStart;
      this.logger.log(
        `[EMAIL_TIMING] Template rendered: ${new Date().toISOString()}`,
      );
      this.logger.log(`[EMAIL_TIMING] Duration: ${templateRenderDuration}ms`);

      // Raw variable protection: never send broken emails with raw unresolved {{variables}}
      const unresolvedVars = (emailSubject + " " + textContent).match(
        /\{\{[a-zA-Z0-9_.]+\}\}/g,
      );
      if (unresolvedVars && unresolvedVars.length > 0) {
        const errorMsg = "Email template contains unresolved variables.";
        this.logger.warn(
          `[LeadEmailAutomation] ${errorMsg}: ${unresolvedVars.join(", ")}`,
        );
        await this.prisma.emailLog
          .create({
            data: {
              leadId: Number(lead.id),
              customerId: lead.customerId ? Number(lead.customerId) : null,
              userId: userId ? Number(userId) : null,
              templateId: template?.id || null,
              channel: "EMAIL",
              identifierKey:
                template?.key || candidateKeys[0] || "LEAD_STAGE_CHANGED",
              recipientEmail,
              subject: emailSubject,
              renderedContent: textContent,
              eventType,
              previousStage: previousStageName
                ? String(previousStageName)
                : null,
              newStage: String(newStageName),
              status: "FAILED",
              errorMessage: `${errorMsg} (${unresolvedVars.join(", ")})`,
              sentAt: new Date(),
            },
          })
          .catch(() => null);

        if (
          !deferDeliveryResult &&
          deliveryRow?.id &&
          this.stageEmailDeliveryService
        ) {
          await this.stageEmailDeliveryService.markResult(deliveryRow.id, {
            status: "FAILED",
            error: errorMsg,
          });
        }

        return {
          sent: false,
          status: "FAILED",
          recipient: recipientEmail,
          messageId: null,
          error: errorMsg,
          message: errorMsg,
          stageProviderOutcome: "DEFINITE_REJECTION",
        };
      }

      // 6. Send email via existing EmailService
      this.logger.log(
        `[LeadEmailAutomation]\nLead ID: ${lead.id}\nOld Status: ${previousStageName}\nNew Status: ${newStageName}\nTemplate: ${templateIdentifier}\nRecipient: ${recipientEmail}\nTemplate Found: true\nTemplate Active: true\nEmail Send: STARTED`,
      );
      this.logger.log(`[LEAD_STAGE_EMAIL] Recipient: ${recipientEmail}`);
      this.logger.log(`[LEAD_STAGE_EMAIL] Template: ${templateIdentifier}`);
      this.logger.log(`[LEAD_STAGE_EMAIL] Sending email`);
      this.logger.log(
        `[EMAIL_SEND] leadId=${lead.id} templateId=${template?.id || "N/A"} recipient=${maskEmail(recipientEmail)} provider=SMTP status=START`,
      );

      let messageId: string | null = null;
      let sendError: string | null = null;
      let stageProviderOutcome: any;
      let status = "SENT";
      let providerDurationMs = 0;

      try {
        if (!this.emailService) {
          throw new Error("Email service is not available");
        }

        const sendResult = await this.emailService.sendEmail({
          to: recipientEmail,
          subject: emailSubject,
          html: htmlContent,
          text: textContent,
          body: htmlContent,
          recordType: "lead",
          recordId: lead.id,
          templateId: template?.id || undefined,
          eventType,
          skipEmailLog: true, // LeadService records single authoritative EmailLog with stage transition details
        });

        messageId = sendResult?.messageId || null;
        providerDurationMs = sendResult?.providerDurationMs ?? 0;

        this.logger.log(`[LEAD_STAGE_EMAIL] Email sent successfully`);
        this.logger.log(`[LeadEmailAutomation] Email Send: SUCCESS`);
        this.logger.log(
          `[EMAIL_SEND] leadId=${lead.id} templateId=${template?.id || "N/A"} recipient=${maskEmail(recipientEmail)} provider=SMTP status=SUCCESS messageId=${messageId || "N/A"}`,
        );
      } catch (err: any) {
        status = "FAILED";
        sendError = err?.message || "Failed to dispatch email";
        stageProviderOutcome = err?.stageProviderOutcome || "AMBIGUOUS";
        this.logger.error(`[LEAD_STAGE_EMAIL] Email failed: ${sendError}`);
        this.logger.error(
          `[LeadEmailAutomation] Email Send: FAILED - ${sendError}`,
        );
        this.logger.error(
          `[EMAIL_SEND_FAILED] leadId=${lead.id} errorCode=SMTP_ERROR errorMessage="${sendError}"`,
        );
      }

      // 7. Store authoritative email delivery log in EmailLog table
      await this.prisma.emailLog
        .create({
          data: {
            leadId: Number(lead.id),
            customerId: lead.customerId ? Number(lead.customerId) : null,
            userId: userId ? Number(userId) : null,
            templateId: template?.id || null,
            channel: "EMAIL",
            identifierKey:
              template?.key ||
              candidateKeys[0] ||
              (eventType === "LEAD_CREATED"
                ? "QUIKBOOM_NEW_LEAD"
                : "LEAD_STAGE_CHANGED"),
            recipientEmail,
            subject: emailSubject,
            renderedContent: htmlContent,
            eventType,
            previousStage: previousStageName ? String(previousStageName) : null,
            newStage: String(newStageName),
            status,
            providerMessageId: messageId,
            errorMessage: sendError,
            sentAt: new Date(),
          },
        })
        .catch((logErr) => {
          this.logger.warn(
            `[EMAIL_LOG_WARN] Failed to write EmailLog: ${logErr?.message}`,
          );
        });

      if (
        !deferDeliveryResult &&
        deliveryRow?.id &&
        this.stageEmailDeliveryService
      ) {
        await this.stageEmailDeliveryService.markResult(deliveryRow.id, {
          status: status === "SENT" ? "SENT" : "FAILED",
          providerMessageId: messageId,
          error: sendError,
          stageProviderOutcome,
        });
      }

      // 8. Record timeline event in CRM Lead timeline
      await this.leadRepository
        .logTimeline(
          lead.id,
          eventType === "LEAD_CREATED"
            ? "LEAD_CREATED_EMAIL"
            : "STAGE_CHANGE_EMAIL",
          status === "SENT"
            ? eventType === "LEAD_CREATED"
              ? `Welcome email sent to ${maskEmail(recipientEmail)} (${newStageName} stage)`
              : `Stage transition email sent to ${maskEmail(recipientEmail)} (${previousStageName} → ${newStageName})`
            : eventType === "LEAD_CREATED"
              ? `Welcome email failed for ${maskEmail(recipientEmail)}: ${sendError}`
              : `Stage transition email failed for ${maskEmail(recipientEmail)}: ${sendError}`,
          {
            eventType,
            previousStage: previousStageName,
            newStage: newStageName,
            recipientEmail: maskEmail(recipientEmail),
            status,
            providerMessageId: messageId,
            errorMessage: sendError,
          },
        )
        .catch(() => null);

      return {
        sent: status === "SENT",
        status: status as "SENT" | "FAILED",
        recipient: recipientEmail,
        messageId,
        error: sendError,
        message:
          status === "SENT"
            ? "Customer email sent successfully"
            : sendError || "Email delivery failed",
        stageProviderOutcome,
      };
    } catch (unexpectedError: any) {
      // Must NEVER fail the lead stage update even on unexpected notification errors
      this.logger.error(
        `[EMAIL_NOTIFICATION_UNEXPECTED_ERROR] ${unexpectedError?.message}`,
      );
      if (
        !deferDeliveryResult &&
        deliveryRow?.id &&
        this.stageEmailDeliveryService
      ) {
        await this.stageEmailDeliveryService
          .markResult(deliveryRow.id, {
            status: "FAILED",
            error: unexpectedError?.message || "Unexpected notification error",
            stageProviderOutcome: "AMBIGUOUS",
          })
          .catch(() => null);
      }
      return {
        sent: false,
        status: "FAILED",
        recipient: null,
        messageId: null,
        error: unexpectedError?.message || "Unexpected notification error",
        stageProviderOutcome: "AMBIGUOUS",
        message: "Unexpected notification error",
      };
    }
  }

  async deleteLead(
    customerId: number | string | undefined,
    id: number | string,
    user?: any,
  ) {
    const numId = Number(id);
    if (isNaN(numId) || numId <= 0) {
      throw new BadRequestException(
        `Invalid lead ID: "${id}" is not a valid numeric identifier.`,
      );
    }
    this.logger.log(
      `[SINGLE_LEAD_DELETE] service deleting leadId=${numId} customerId=${customerId} userId=${user?.id}`,
    );
    const lead = await this.getLeadById(customerId, numId, user);
    if (!lead) {
      throw new NotFoundException(`Lead with ID ${id} not found`);
    }

    const numCustomerId =
      customerId !== undefined && customerId !== null
        ? Number(customerId)
        : undefined;
    const isSuperAdmin = isUserSuperAdmin(user);
    const isAdmin = isUserAdmin(user) || isSuperAdmin;

    if (!isSuperAdmin && numCustomerId && lead.customerId !== numCustomerId) {
      throw new ForbiddenException(
        "Lead does not belong to your company/tenant.",
      );
    }

    if (user && !isAdmin) {
      const isAssigned =
        lead.assignedToId === user?.id ||
        (user?.employee?.id && (lead as any).employeeId === user.employee.id) ||
        lead.createdById === user?.id;

      if (!isAssigned) {
        throw new ForbiddenException(
          "You do not have permission to delete this lead as it is not assigned to you.",
        );
      }
    }

    const res = await this.leadRepository.softDelete(customerId, id);
    await this.leadRepository
      .logTimeline(
        lead.id,
        "DELETED",
        `Lead deleted by ${user?.firstName || user?.email || "User"}`,
        {
          deletedBy: user?.id,
          employeeId: user?.employee?.id,
          timestamp: new Date(),
        },
      )
      .catch(() => {});

    return res;
  }

  async bulkDeleteLeads(
    customerId: number | string | undefined,
    user: any,
    ids: number[],
  ) {
    this.logger.log(
      `[BULK_LEAD_DELETE] service bulk deleting ids=${JSON.stringify(ids)} count=${ids?.length} customerId=${customerId} userId=${user?.id}`,
    );
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new BadRequestException("Lead IDs array must not be empty.");
    }

    const uniqueIds = Array.from(
      new Set(ids.map((id) => Number(id)).filter((n) => !isNaN(n) && n > 0)),
    );
    if (uniqueIds.length === 0) {
      throw new BadRequestException("No valid lead IDs provided.");
    }

    const numCustomerId =
      customerId !== undefined && customerId !== null
        ? Number(customerId)
        : undefined;
    const isSuperAdmin = isUserSuperAdmin(user);
    const isAdmin = isUserAdmin(user) || isSuperAdmin;

    const where: any = {
      id: { in: uniqueIds },
      deletedAt: null,
    };
    if (
      !isSuperAdmin &&
      numCustomerId !== undefined &&
      !isNaN(numCustomerId) &&
      numCustomerId > 0
    ) {
      where.customerId = numCustomerId;
    }

    const existingLeads = await this.prisma.lead.findMany({
      where,
      include: {
        convertedCustomer: { select: { id: true } },
      },
    });

    const leadMap = new Map<number, any>();
    existingLeads.forEach((l) => leadMap.set(l.id, l));

    const results: Array<{ id: number; success: boolean; message?: string }> =
      [];
    const eligibleIdsToDelete: number[] = [];

    for (const id of uniqueIds) {
      const lead = leadMap.get(id);

      if (!lead) {
        results.push({
          id,
          success: false,
          message: "Lead not found or does not belong to your company/tenant.",
        });
        continue;
      }

      if (!isSuperAdmin && numCustomerId && lead.customerId !== numCustomerId) {
        results.push({
          id,
          success: false,
          message: "Lead does not belong to your company/tenant.",
        });
        continue;
      }

      if (!isAdmin) {
        const isAssigned =
          lead.assignedToId === user?.id ||
          (user?.employee?.id && lead.employeeId === user.employee.id) ||
          lead.createdById === user?.id;

        if (!isAssigned) {
          results.push({
            id,
            success: false,
            message:
              "You do not have permission to delete this lead as it is not assigned to you.",
          });
          continue;
        }
      }

      eligibleIdsToDelete.push(id);
    }

    if (eligibleIdsToDelete.length > 0) {
      await this.leadRepository.bulkSoftDelete(
        eligibleIdsToDelete,
        isSuperAdmin ? undefined : numCustomerId,
      );

      const deleteTimestamp = new Date();
      for (const id of eligibleIdsToDelete) {
        results.push({
          id,
          success: true,
        });
        await this.leadRepository
          .logTimeline(
            id,
            "BULK_DELETE",
            `Lead deleted by ${user?.firstName || user?.email || "User"}`,
            {
              deletedBy: user?.id,
              employeeId: user?.employee?.id,
              timestamp: deleteTimestamp,
            },
          )
          .catch(() => {});
      }

      if (this.prisma && this.prisma.auditLog) {
        await this.prisma.auditLog
          .create({
            data: {
              customerId:
                !isSuperAdmin && numCustomerId
                  ? numCustomerId
                  : user?.customerId || null,
              userId: user?.id ? Number(user.id) : null,
              userName:
                [user?.firstName, user?.lastName].filter(Boolean).join(" ") ||
                user?.email ||
                "User",
              userRole: user?.role || "USER",
              source: user?.employee ? "MOBILE_APP" : "ADMIN_PANEL",
              action: "BULK_DELETE",
              module: "CRM",
              entityType: "Lead",
              description: `Bulk soft-deleted ${eligibleIdsToDelete.length} leads`,
              endpoint: "/api/v1/leads/bulk",
              method: "DELETE",
              status: "SUCCESS",
              details: {
                requestedCount: uniqueIds.length,
                deletedCount: eligibleIdsToDelete.length,
                failedCount: uniqueIds.length - eligibleIdsToDelete.length,
                leadIds: eligibleIdsToDelete,
                deletedBy: user?.id,
                employeeId: user?.employee?.id,
                timestamp: deleteTimestamp.toISOString(),
              },
            },
          })
          .catch(() => {});
      }
    }

    const deletedCount = eligibleIdsToDelete.length;
    const failedCount = results.filter((r) => !r.success).length;

    return {
      success: deletedCount > 0,
      requested: uniqueIds.length,
      deleted: deletedCount,
      deletedCount: deletedCount,
      failed: failedCount,
      ids: eligibleIdsToDelete,
      results,
    };
  }

  async getNotes(
    customerId: number | string,
    leadId: number | string,
    user?: any,
  ) {
    const lead = await this.getLeadById(customerId, leadId, user);
    const notes = await this.leadRepository.findNotes(lead.id);

    const formatted = notes.map((note: any) => ({
      id: note.id,
      leadId: note.leadId,
      content: note.content,
      userId: note.userId,
      user: note.user,
      authorName: note.user
        ? `${note.user.firstName || ""} ${note.user.lastName || ""}`.trim()
        : "Team Member",
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    }));

    if (formatted.length === 0 && (lead as any).workNotes) {
      formatted.push({
        id: -1,
        leadId: Number(lead.id),
        content: String((lead as any).workNotes).trim(),
        userId: (lead as any).createdById ?? 0,
        user: (lead as any).createdBy ?? null,
        authorName: (lead as any).createdBy
          ? `${(lead as any).createdBy.firstName || ""} ${(lead as any).createdBy.lastName || ""}`.trim()
          : "Team Member",
        createdAt: lead.createdAt,
        updatedAt: lead.updatedAt,
      });
    }

    return formatted;
  }

  async addNote(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: CreateLeadNoteDto,
    user?: any,
  ) {
    await this.getLeadById(customerId, leadId, user);
    const note = await this.leadRepository.addNote(leadId, userId, dto.content);
    await this.leadRepository.logTimeline(
      leadId,
      "NOTE_ADDED",
      `New note added: ${dto.content.substring(0, 40)}...`,
    );
    return note;
  }

  async logFollowUp(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: LogFollowUpDto,
    user: any,
  ) {
    if (!user) throw new ForbiddenException("Authenticated user is required.");
    await this.getLeadById(customerId, leadId, user);
    return this.leadRepository.logFollowUp(customerId, leadId, userId, dto);
  }

  async rescheduleFollowUp(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: RescheduleFollowUpDto,
    user: any,
  ) {
    if (!user) throw new ForbiddenException("Authenticated user is required.");
    await this.getLeadById(customerId, leadId, user);
    let employeeId = Number(user.employee?.id ?? user.employeeId) || null;
    if (!employeeId) {
      const employee = await this.prisma.employee.findFirst({
        where: { userId: Number(userId), customerId: Number(customerId) },
        select: { id: true },
      });
      employeeId = employee?.id ?? null;
    }
    const updated = await this.leadRepository.rescheduleFollowUp(
      customerId,
      leadId,
      Number(userId),
      employeeId,
      dto,
    );
    try {
      const recipientId = Number(
        (updated as any)?.assignedToId ?? (updated as any)?.employee?.userId,
      );
      if (
        Number.isInteger(recipientId) &&
        recipientId > 0 &&
        recipientId !== Number(userId)
      ) {
        const notificationService = this.getNotificationService();
        if (notificationService) {
          const leadName =
            `${(updated as any)?.firstName || ""} ${(updated as any)?.lastName || ""}`.trim() ||
            (updated as any)?.companyName ||
            (updated as any)?.title ||
            `Lead #${leadId}`;
          const nextDate = (updated as any)?.nextFollowUpDate
            ? new Date((updated as any).nextFollowUpDate)
                .toISOString()
                .slice(0, 10)
            : dto.nextFollowUpDate || "";
          const nextTime =
            (updated as any)?.nextFollowUpTime || dto.nextFollowUpTime || "";
          await notificationService.sendPushNotification({
            userId: recipientId,
            customerId: Number(customerId),
            title: "Follow-up Rescheduled",
            body: `Follow-up for ${leadName} has been rescheduled to ${nextDate}${nextTime ? ` at ${nextTime}` : ""}.`,
            type: "FOLLOW_UP_RESCHEDULED",
            data: {
              type: "FOLLOW_UP_RESCHEDULED",
              leadId: String(leadId),
              nextFollowUpDate: nextDate,
              nextFollowUpTime: nextTime,
              route: `/leads/${leadId}`,
            },
          });
        }
      }
    } catch (error: any) {
      this.logger.warn(
        `[FOLLOW_UP_RESCHEDULED_NOTIFICATION] leadId=${leadId} failed: ${error?.message}`,
      );
    }

    const timelineId = Number((updated as any)?.rescheduleTimelineId) || null;
    const notifResult = await this.dispatchFollowUpRescheduleNotifications(
      Number(customerId),
      updated,
      timelineId,
      Number(userId),
      user,
      { email: true, whatsapp: true },
    );
    if (updated && typeof updated === "object" && notifResult) {
      (updated as any).rescheduleNotificationSummary = notifResult;
    }
    return updated;
  }

  async retryFollowUpRescheduleNotification(
    customerId: number | string,
    leadId: number | string,
    timelineId: number | string,
    userId: number | string,
    channel: "EMAIL" | "WHATSAPP" | "BOTH",
    user: any,
  ) {
    if (!user) throw new ForbiddenException("Authenticated user is required.");
    const lead = await this.getLeadById(customerId, leadId, user);
    const numTimelineId = Number(timelineId);
    const timeline = await this.prisma.leadActivityTimeline.findFirst({
      where: {
        id: numTimelineId,
        leadId: Number(leadId),
        action: "FOLLOW_UP_RESCHEDULED",
      },
    });
    if (!timeline) {
      throw new NotFoundException("Reschedule notification record not found.");
    }
    const wantEmail = channel === "EMAIL" || channel === "BOTH";
    const wantWhatsapp = channel === "WHATSAPP" || channel === "BOTH";
    return this.dispatchFollowUpRescheduleNotifications(
      Number(customerId),
      { ...lead, rescheduleEvent: timeline, rescheduleTimelineId: timeline.id },
      timeline.id,
      Number(userId),
      user,
      { email: wantEmail, whatsapp: wantWhatsapp },
    );
  }

  private escapeRescheduleHtml(value: string): string {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  private async dispatchFollowUpRescheduleNotifications(
    tenantId: number,
    lead: any,
    timelineId: number | null,
    userId: number,
    user: any,
    channels: { email: boolean; whatsapp: boolean },
  ) {
    if (!lead || (!this.emailService && !this.whatsappService)) {
      return null;
    }
    try {
      let existingMeta: Record<string, any> =
        lead?.rescheduleEvent?.metadata &&
        typeof lead.rescheduleEvent.metadata === "object" &&
        !Array.isArray(lead.rescheduleEvent.metadata)
          ? { ...lead.rescheduleEvent.metadata }
          : {};

      if (
        timelineId != null &&
        Object.keys(existingMeta).length === 0 &&
        this.prisma?.leadActivityTimeline?.findUnique
      ) {
        const tl = await this.prisma.leadActivityTimeline
          .findUnique({ where: { id: timelineId } })
          .catch(() => null);
        if (
          tl?.metadata &&
          typeof tl.metadata === "object" &&
          !Array.isArray(tl.metadata)
        ) {
          existingMeta = { ...(tl.metadata as Record<string, any>) };
        }
      }

      const tenant = this.prisma?.customer?.findUnique
        ? await this.prisma.customer
            .findUnique({
              where: { id: tenantId },
              select: {
                name: true,
                companyName: true,
                phone: true,
                email: true,
              },
            })
            .catch(() => null)
        : null;

      const customerName =
        `${lead?.firstName || ""} ${lead?.lastName || ""}`.trim() ||
        String(lead?.companyName || "").trim() ||
        String(lead?.title || "").trim() ||
        "Valued Customer";
      const employeeName =
        `${lead?.assignedTo?.firstName || ""} ${lead?.assignedTo?.lastName || ""}`.trim() ||
        `${lead?.employee?.firstName || ""} ${lead?.employee?.lastName || ""}`.trim() ||
        "Assigned Representative";
      const companyName =
        String(tenant?.companyName || tenant?.name || "").trim() ||
        "QuickBoom CRM";
      const companyPhone = String(tenant?.phone || "").trim() || "N/A";
      const companyEmail = String(tenant?.email || "").trim() || "N/A";

      const oldDate = String(existingMeta.previousDate || "N/A");
      const oldTime = String(existingMeta.previousTime || "N/A");
      const newDate = String(
        existingMeta.nextFollowUpDate ||
          (lead?.nextFollowUpDate
            ? new Date(lead.nextFollowUpDate).toISOString().slice(0, 10)
            : "N/A"),
      );
      const newTime = String(
        existingMeta.nextFollowUpTime || lead?.nextFollowUpTime || "N/A",
      );
      const rescheduleReason =
        String(existingMeta.reason || "").trim() || "Schedule updated";

      const nowIso = new Date().toISOString();
      let emailNotification = existingMeta.emailNotification || null;
      let whatsappNotification = existingMeta.whatsappNotification || null;

      // 1. Email Channel (independent)
      if (channels.email) {
        const alreadySent = ["SENT", "DELIVERED"].includes(
          String(emailNotification?.status || "").toUpperCase(),
        );
        if (!alreadySent) {
          const prevAttempts = Number(emailNotification?.attempts || 0);
          const rawEmail = String(lead?.email || "").trim();
          const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail);

          if (!emailValid) {
            emailNotification = {
              status: "SKIPPED",
              recipient: rawEmail || null,
              templateName: "followup_rescheduled_email",
              followUpId: timelineId,
              timestamp: nowIso,
              failureReason: "Customer email address is missing or invalid.",
              providerResponse: null,
              messageId: null,
              attempts: prevAttempts + 1,
            };
          } else if (!this.emailService?.sendEmail) {
            emailNotification = {
              status: "SKIPPED",
              recipient: rawEmail,
              templateName: "followup_rescheduled_email",
              followUpId: timelineId,
              timestamp: nowIso,
              failureReason: "Email service is not configured.",
              providerResponse: null,
              messageId: null,
              attempts: prevAttempts + 1,
            };
          } else {
            const subject =
              "Your Follow-up Appointment Has Been Successfully Rescheduled";
            const textBody = [
              `Dear ${customerName},`,
              "",
              "We would like to inform you that your follow-up appointment has been successfully rescheduled.",
              "",
              "Updated Appointment Details:",
              `- Previous Date: ${oldDate}`,
              `- Previous Time: ${oldTime}`,
              `- New Date: ${newDate}`,
              `- New Time: ${newTime}`,
              `- Assigned Representative: ${employeeName}`,
              `- Reschedule Reason: ${rescheduleReason}`,
              "",
              "Please make a note of your updated appointment schedule.",
              "",
              "If you have any questions or require further assistance, please feel free to contact us.",
              "",
              "Thank you for your understanding.",
              "",
              "Best regards,",
              companyName,
              companyPhone,
              companyEmail,
            ].join("\n");

            const e = this.escapeRescheduleHtml;
            const htmlBody = `
              <div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:600px;margin:0 auto;">
                <p>Dear ${e(customerName)},</p>
                <p>We would like to inform you that your follow-up appointment has been successfully rescheduled.</p>
                <p><strong>Updated Appointment Details:</strong></p>
                <ul>
                  <li><strong>Previous Date:</strong> ${e(oldDate)}</li>
                  <li><strong>Previous Time:</strong> ${e(oldTime)}</li>
                  <li><strong>New Date:</strong> ${e(newDate)}</li>
                  <li><strong>New Time:</strong> ${e(newTime)}</li>
                  <li><strong>Assigned Representative:</strong> ${e(employeeName)}</li>
                  <li><strong>Reschedule Reason:</strong> ${e(rescheduleReason)}</li>
                </ul>
                <p>Please make a note of your updated appointment schedule.</p>
                <p>If you have any questions or require further assistance, please feel free to contact us.</p>
                <p>Thank you for your understanding.</p>
                <p>Best regards,<br/>
                  <strong>${e(companyName)}</strong><br/>
                  ${e(companyPhone)}<br/>
                  ${e(companyEmail)}
                </p>
              </div>
            `.trim();

            try {
              const mailRes = await this.emailService.sendEmail(
                {
                  to: rawEmail,
                  subject,
                  html: htmlBody,
                  text: textBody,
                  recordType: "lead",
                  recordId: lead.id,
                },
                user,
              );
              emailNotification = {
                status: "SENT",
                recipient: rawEmail,
                templateName: "followup_rescheduled_email",
                followUpId: timelineId,
                timestamp: new Date().toISOString(),
                failureReason: null,
                providerResponse: mailRes?.messageId ? "SENT" : "OK",
                messageId: mailRes?.messageId || null,
                attempts: prevAttempts + 1,
              };
            } catch (emailErr: any) {
              emailNotification = {
                status: "FAILED",
                recipient: rawEmail,
                templateName: "followup_rescheduled_email",
                followUpId: timelineId,
                timestamp: new Date().toISOString(),
                failureReason:
                  emailErr?.message || "Failed to send reschedule email.",
                providerResponse: null,
                messageId: null,
                attempts: prevAttempts + 1,
              };
            }
          }
        }
      }

      // 2. WhatsApp Channel (independent)
      if (channels.whatsapp) {
        const alreadySent = ["SENT", "DELIVERED"].includes(
          String(whatsappNotification?.status || "").toUpperCase(),
        );
        if (!alreadySent) {
          const prevAttempts = Number(whatsappNotification?.attempts || 0);
          const rawPhone = String(lead?.phone || "").trim();
          const digits = rawPhone.replace(/\D/g, "");
          const phoneValid = digits.length >= 8 && digits.length <= 15;

          if (!phoneValid) {
            whatsappNotification = {
              status: "SKIPPED",
              recipient: rawPhone || null,
              templateName: "followup_rescheduled",
              followUpId: timelineId,
              timestamp: nowIso,
              failureReason:
                "Customer WhatsApp phone number is missing or invalid.",
              providerResponse: null,
              messageId: null,
              attempts: prevAttempts + 1,
            };
          } else {
            let optedOut = false;
            if (this.prisma?.whatsAppConversation?.findFirst) {
              const conv = await (this.prisma as any).whatsAppConversation
                .findFirst({
                  where: { customerId: tenantId, linkedLeadId: lead.id },
                  select: { optInStatus: true },
                })
                .catch(() => null);
              if (conv && conv.optInStatus === false) optedOut = true;
            }
            if (!optedOut && (this.prisma as any)?.contact?.findFirst) {
              const ct = await (this.prisma as any).contact
                .findFirst({
                  where: {
                    customerId: tenantId,
                    linkedLeadId: lead.id,
                    deletedAt: null,
                  },
                  select: { whatsappOptIn: true },
                })
                .catch(() => null);
              if (ct && ct.whatsappOptIn === false) optedOut = true;
            }

            if (optedOut) {
              whatsappNotification = {
                status: "SKIPPED",
                recipient: rawPhone,
                templateName: "followup_rescheduled",
                followUpId: timelineId,
                timestamp: nowIso,
                failureReason:
                  "Customer has opted out of WhatsApp notifications.",
                providerResponse: null,
                messageId: null,
                attempts: prevAttempts + 1,
              };
            } else if (!this.whatsappService?.sendTemplate) {
              whatsappNotification = {
                status: "SKIPPED",
                recipient: rawPhone,
                templateName: "followup_rescheduled",
                followUpId: timelineId,
                timestamp: nowIso,
                failureReason: "WhatsApp service is not configured.",
                providerResponse: null,
                messageId: null,
                attempts: prevAttempts + 1,
              };
            } else {
              const dbTemplate = (this.prisma as any)?.metaTemplate?.findFirst
                ? await (this.prisma as any).metaTemplate
                    .findFirst({
                      where: {
                        templateName: "followup_rescheduled",
                        deletedAt: null,
                        OR: [{ customerId: tenantId }, { customerId: null }],
                      },
                      orderBy: { customerId: "desc" },
                    })
                    .catch(() => null)
                : null;

              const tplStatus = String(
                dbTemplate?.status || "",
              ).toUpperCase();
              if (!dbTemplate || tplStatus !== "APPROVED") {
                whatsappNotification = {
                  status: "SKIPPED",
                  recipient: rawPhone,
                  templateName: "followup_rescheduled",
                  followUpId: timelineId,
                  timestamp: nowIso,
                  failureReason: dbTemplate
                    ? `WhatsApp template "followup_rescheduled" status is ${dbTemplate.status} (must be APPROVED).`
                    : 'WhatsApp template "followup_rescheduled" is not configured or not APPROVED in Meta.',
                  providerResponse: null,
                  messageId: null,
                  attempts: prevAttempts + 1,
                };
              } else {
                const parameters = [
                  customerName,
                  oldDate,
                  oldTime,
                  newDate,
                  newTime,
                  employeeName,
                  rescheduleReason,
                  companyName,
                ].map((val) => ({
                  type: "text" as const,
                  text: String(val || "N/A").trim() || "N/A",
                }));
                const fallbackText =
                  `Hello Customer, Your follow-up appointment for ${customerName} has been rescheduled from ${oldDate} ${oldTime} to ${newDate} ${newTime}. Assigned Representative: ${employeeName}. Reason: ${rescheduleReason}. Thank you for choosing ${companyName}.`;

                try {
                  const waRes = await this.whatsappService.sendTemplate(
                    rawPhone,
                    "followup_rescheduled",
                    parameters,
                    dbTemplate.language || "en",
                    fallbackText,
                    "FOLLOW_UP_RESCHEDULED",
                    tenantId,
                    userId,
                    {
                      templateId: dbTemplate.id,
                      providerTemplateId: dbTemplate.metaTemplateId,
                      templateStatus: dbTemplate.status,
                      isApproved: true,
                    },
                  );

                  if (waRes?.success) {
                    whatsappNotification = {
                      status: "SENT",
                      recipient: rawPhone,
                      templateName: "followup_rescheduled",
                      followUpId: timelineId,
                      timestamp: new Date().toISOString(),
                      failureReason: null,
                      providerResponse: waRes.message || "SENT",
                      messageId: waRes.messageId || null,
                      attempts: prevAttempts + 1,
                    };
                  } else if (waRes?.skipped) {
                    whatsappNotification = {
                      status: "SKIPPED",
                      recipient: rawPhone,
                      templateName: "followup_rescheduled",
                      followUpId: timelineId,
                      timestamp: new Date().toISOString(),
                      failureReason:
                        waRes.message ||
                        waRes.reason ||
                        "WhatsApp notification skipped.",
                      providerResponse: waRes.reason || null,
                      messageId: null,
                      attempts: prevAttempts + 1,
                    };
                  } else {
                    whatsappNotification = {
                      status: "FAILED",
                      recipient: rawPhone,
                      templateName: "followup_rescheduled",
                      followUpId: timelineId,
                      timestamp: new Date().toISOString(),
                      failureReason:
                        waRes?.message ||
                        waRes?.details ||
                        waRes?.reason ||
                        "WhatsApp template delivery failed.",
                      providerResponse: waRes?.providerMessage || null,
                      messageId: null,
                      attempts: prevAttempts + 1,
                    };
                  }
                } catch (waErr: any) {
                  whatsappNotification = {
                    status: "FAILED",
                    recipient: rawPhone,
                    templateName: "followup_rescheduled",
                    followUpId: timelineId,
                    timestamp: new Date().toISOString(),
                    failureReason:
                      waErr?.message || "WhatsApp template delivery failed.",
                    providerResponse: null,
                    messageId: null,
                    attempts: prevAttempts + 1,
                  };
                }
              }
            }
          }
        }
      }

      if (timelineId != null && this.prisma?.leadActivityTimeline?.update) {
        await this.prisma.leadActivityTimeline
          .update({
            where: { id: timelineId },
            data: {
              metadata: {
                ...existingMeta,
                emailNotification,
                whatsappNotification,
              },
            },
          })
          .catch(() => null);
      }

      return {
        timelineId,
        emailNotification,
        whatsappNotification,
      };
    } catch (err: any) {
      this.logger.warn(
        `[FOLLOW_UP_RESCHEDULE_NOTIF_DISPATCH] leadId=${lead?.id} failed: ${err?.message}`,
      );
      return null;
    }
  }

  private async runStageAutomationsAfterTransition(
    customerId: number | string,
    updatedLead: any,
    previousStageId: number | null | undefined,
    previousStageName: string,
    previousStatus: string | undefined,
    userId?: number | string,
  ) {
    const newStageId = updatedLead.stageId ?? updatedLead.stage?.id ?? null;
    const newStageName =
      updatedLead.stage?.name || String(updatedLead.status || "");
    if (
      !didLeadPipelineStageChange({
        previousStageId,
        nextStageId: newStageId,
        previousStageName,
        nextStageName: newStageName,
        previousStatus,
        nextStatus: updatedLead.status,
      })
    ) {
      return;
    }
    await Promise.allSettled([
      this.handleLeadStageChangeNotification(
        customerId,
        updatedLead,
        previousStageName,
        newStageName,
        userId,
        undefined,
        undefined,
        undefined,
        "LEAD_STAGE_CHANGED",
        newStageId ?? undefined,
        previousStageId ?? undefined,
      ).catch((err) => {
        this.logger.warn(
          `[VISIT_SCHEDULE] Stage email automation failed: ${err?.message}`,
        );
        return null;
      }),
      this.handleLeadStageChangeWhatsappNotification(
        customerId,
        updatedLead,
        previousStageName,
        newStageName,
        userId,
        undefined,
        undefined,
        "LEAD_STAGE_CHANGED",
        newStageId ?? undefined,
        undefined,
        previousStageId ?? undefined,
      ).catch((err) => {
        this.logger.warn(
          `[VISIT_SCHEDULE] Stage WhatsApp automation failed: ${err?.message}`,
        );
        return null;
      }),
    ]);
  }

  /** Used when a visit is created via POST /visits (admin) after the lead stage was synced. */
  async syncStageAutomationsAfterVisitSchedule(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    snapshot: { stageId?: number | null; stageName?: string; status?: string },
  ) {
    const updated = await this.getLeadById(customerId, leadId);
    await this.runStageAutomationsAfterTransition(
      customerId,
      updated,
      snapshot.stageId,
      snapshot.stageName || String(snapshot.status || ""),
      snapshot.status,
      userId,
    );
    return updated;
  }

  async manageVisit(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: ManageVisitDto,
    user?: any,
  ) {
    const lead = await this.getLeadById(customerId, leadId, user);
    if (
      dto.action === "COMPLETE" &&
      !(await this.leadRepository.isVisitorUser(user))
    ) {
      throw new ForbiddenException(
        "Visit Done must be completed by the assigned visitor employee through the visit-completion workflow.",
      );
    }
    if (
      dto.action === "SCHEDULE" &&
      (await this.leadRepository.isVisitorUser(user))
    ) {
      throw new ForbiddenException(
        "Visitors cannot schedule visits. Telecaller or BPO staff schedule visits for visitor employees.",
      );
    }
    if (await this.leadRepository.isVisitorUser(user)) {
      if (dto.action === "SCHEDULE" || dto.employeeId != null) {
        throw new ForbiddenException(
          "Visitors cannot schedule visits or reassign visitors.",
        );
      }
      if (dto.action === "COMPLETE") {
        const visitScheduledStage =
          await this.leadRepository.resolveVisitScheduledLeadStage(
            lead.customerId,
          );
        const activeVisit = await this.prisma.visit.findFirst({
          where: {
            leadId: Number(leadId),
            customerId: lead.customerId,
            status: { in: ["SCHEDULED", "IN_PROGRESS"] },
            employeeId: (
              await this.prisma.employee.findFirst({
                where: { customerId: lead.customerId, userId: Number(userId) },
                select: { id: true },
              })
            )?.id,
          },
          select: { id: true },
        });
        if (
          !isLeadEligibleForVisitorVisitDoneTransition(
            lead,
            visitScheduledStage,
            {
              hasActiveScheduledVisit: Boolean(activeVisit),
            },
          )
        ) {
          throw new ForbiddenException(
            "Visitors may only transition VISIT_SCHEDULED to VISIT_DONE.",
          );
        }
      }
    }
    if (dto.action === "SCHEDULE") {
      const employeeId = Number(dto.employeeId);
      if (!Number.isInteger(employeeId) || employeeId <= 0)
        throw new BadRequestException("Select an active Visitor employee.");
      if (
        !dto.date ||
        !Number.isFinite(Date.parse(dto.date)) ||
        !dto.time?.trim()
      )
        throw new BadRequestException("Visit date and time are required.");
      const visitor = await this.prisma.employee.findFirst({
        where: {
          id: employeeId,
          customerId: lead.customerId,
          status: "ACTIVE",
          mobileLoginEnabled: true,
        },
        include: { designation: true, user: { select: { isActive: true } } },
      });
      if (
        !visitor ||
        visitor.user?.isActive === false ||
        visitor.designation?.name !== "Field Sales Executive"
      ) {
        throw new BadRequestException(
          "Selected employee must be an active Field Sales Executive belonging to this company.",
        );
      }
    }

    const previousStageId = lead.stageId ?? null;
    const previousStageName = lead.stage?.name || String(lead.status || "");

    const updated = await this.leadRepository.manageVisit(
      customerId,
      leadId,
      userId,
      dto,
    );

    if (updated && dto.action === "SCHEDULE") {
      await this.notifyAssignedVisitorVisitScheduled(
        Number(lead.customerId),
        Number(leadId),
      );
      await this.runStageAutomationsAfterTransition(
        customerId,
        updated,
        previousStageId,
        previousStageName,
        lead.status,
        userId,
      );
    }

    return updated;
  }

  async createProposal(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: CreateProposalDto,
    user?: any,
  ) {
    await this.getLeadById(customerId, leadId, user);
    return this.leadRepository.createProposal(customerId, leadId, userId, dto);
  }

  async recordFinalCall(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: FinalCallDto,
    user?: any,
  ) {
    await this.getLeadById(customerId, leadId, user);
    return this.leadRepository.recordFinalCall(customerId, leadId, userId, dto);
  }

  async recordPayment(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: RecordPaymentDto,
    user?: any,
  ) {
    await this.getLeadById(customerId, leadId, user);
    return this.leadRepository.recordPayment(customerId, leadId, userId, dto);
  }

  async startWork(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: StartWorkDto,
    user?: any,
  ) {
    await this.getLeadById(customerId, leadId, user);
    return this.leadRepository.startWork(customerId, leadId, userId, dto);
  }

  /**
   * Dispatches complete lead profile and account details to the lead's email
   * using the configured SMTP Email Integration.
   */
  async sendLeadDetails(
    customerId: number | string | undefined,
    leadId: number | string,
    user?: any,
  ) {
    const id = Number(leadId);
    if (isNaN(id)) {
      throw new BadRequestException("Invalid lead ID");
    }

    const parsedCustomerId =
      customerId !== undefined && customerId !== null
        ? Number(customerId)
        : undefined;

    const lead = await this.prisma.lead.findFirst({
      where: {
        id,
        ...(parsedCustomerId ? { customerId: parsedCustomerId } : {}),
        deletedAt: null,
      },
      include: {
        stage: true,
        assignedTo: {
          select: { firstName: true, lastName: true, email: true, phone: true },
        },
        customer: {
          select: {
            name: true,
            companyName: true,
            email: true,
            phone: true,
            logo: true,
          },
        },
      },
    });

    if (!lead) {
      throw new NotFoundException(`Lead record #${leadId} not found`);
    }
    await this.assertCsvLeadAssignment(lead, user);

    const recipient = (lead.email || "").trim();
    if (!recipient) {
      throw new BadRequestException(
        `Lead "${lead.companyName || lead.title || `${lead.firstName} ${lead.lastName}`}" has no email address configured. Please add an email address to the lead first.`,
      );
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(recipient)) {
      throw new BadRequestException(
        `Lead "${lead.companyName || lead.title || `${lead.firstName} ${lead.lastName}`}" has an invalid email address "${recipient}". Please update the lead with a valid email address.`,
      );
    }

    if (!this.emailService) {
      throw new BadRequestException("Email service is not available");
    }

    const leadFullName =
      `${lead.firstName || ""} ${lead.lastName || ""}`.trim() ||
      "Valued Contact";
    const businessName =
      lead.companyName || lead.title || "Client Organization";
    const senderOrgName =
      lead.customer?.companyName || lead.customer?.name || "QuickBoom CRM";

    const primaryColor =
      lead.stage?.color || process.env.PRIMARY_COLOR || "#16A34A";
    let logoUrl = "https://admin.qbapp.online/logo.png";
    const customerObj = lead.customer as any;
    if (customerObj?.logo) {
      const l = String(customerObj.logo).trim();
      if (l.startsWith("http://") || l.startsWith("https://")) {
        logoUrl = l;
      } else if (l.startsWith("/")) {
        logoUrl = `https://admin.qbapp.online${l}`;
      }
    }

    // HTML Email Template
    const htmlContent = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; margin: 0; padding: 24px; color: #1e293b; }
    .card { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05); }
    .header { background-color: #ffffff; background: #ffffff; padding: 28px 32px; color: #0f172a; text-align: center; border-bottom: 1px solid #e2e8f0; }
    .header img { max-height: 48px; width: auto; display: inline-block; margin-bottom: 12px; border: 0; }
    .header h1 { margin: 0 0 4px; font-size: 20px; font-weight: 800; color: #0f172a; }
    .header p { margin: 0; font-size: 13px; color: #64748b; }
    .body { padding: 32px; }
    .intro { font-size: 14px; line-height: 1.6; margin-bottom: 24px; color: #334155; }
    .section-title { font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; margin-bottom: 12px; }
    .details-table { width: 100%; border-collapse: collapse; margin-bottom: 24px; background: #f8fafc; border-radius: 12px; overflow: hidden; border: 1px solid #e2e8f0; }
    .details-table td { padding: 12px 16px; font-size: 13px; border-bottom: 1px solid #e2e8f0; }
    .details-table tr:last-child td { border-bottom: none; }
    .label { font-weight: 700; color: #64748b; width: 38%; }
    .value { font-weight: 600; color: #0f172a; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 9999px; font-size: 11px; font-weight: 700; background: #dcfce7; color: #15803d; }
    .footer { padding: 20px 32px; background: #f8fafc; border-top: 1px solid #e2e8f0; font-size: 12px; color: #64748b; text-align: center; }
  </style>
</head>
<body>
  <div class="card" style="max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden;">
    <div class="header" style="background-color: #ffffff; background: #ffffff; padding: 28px 32px; color: #0f172a; text-align: center; border-bottom: 1px solid #e2e8f0;">
      <img src="${logoUrl}" alt="${senderOrgName}" width="160" style="max-height: 48px; width: auto; display: inline-block; margin-bottom: 12px; border: 0;" />
      <h1 style="margin: 0 0 4px; font-size: 20px; font-weight: 800; color: #0f172a;">${businessName}</h1>
      <p style="margin: 0; font-size: 13px; color: #64748b;">Lead Reference #${lead.id} • Registered Profile Details</p>
    </div>
    <div class="body">
      <p class="intro">
        Hello <strong>${leadFullName}</strong>,<br><br>
        Here are the recorded account and lead details on file with <strong>${senderOrgName}</strong>:
      </p>

      <div class="section-title">Lead & Contact Information</div>
      <table class="details-table">
        <tr>
          <td class="label">Lead / Opportunity</td>
          <td class="value">${lead.title}</td>
        </tr>
        <tr>
          <td class="label">Business / Account</td>
          <td class="value">${businessName}</td>
        </tr>
        <tr>
          <td class="label">Primary Contact</td>
          <td class="value">${leadFullName}</td>
        </tr>
        <tr>
          <td class="label">Email Address</td>
          <td class="value">${lead.email || "—"}</td>
        </tr>
        <tr>
          <td class="label">Phone Number</td>
          <td class="value">${lead.phone || "—"}</td>
        </tr>
        ${
          lead.website
            ? `
        <tr>
          <td class="label">Website</td>
          <td class="value">${lead.website}</td>
        </tr>`
            : ""
        }
        ${
          lead.address || lead.city
            ? `
        <tr>
          <td class="label">Location / City</td>
          <td class="value">${[lead.address, lead.city, lead.state, lead.country].filter(Boolean).join(", ")}</td>
        </tr>`
            : ""
        }
        ${
          lead.category
            ? `
        <tr>
          <td class="label">Industry / Category</td>
          <td class="value">${lead.category}</td>
        </tr>`
            : ""
        }
      </table>

      <div class="section-title">Account Engagement Overview</div>
      <table class="details-table">
        <tr>
          <td class="label">Status / Stage</td>
          <td class="value"><span class="badge">${lead.stage?.name || lead.status}</span></td>
        </tr>
        <tr>
          <td class="label">Priority</td>
          <td class="value">${lead.priority || "MEDIUM"}</td>
        </tr>
        ${
          lead.value
            ? `
        <tr>
          <td class="label">Estimated Deal Value</td>
          <td class="value">₹${Number(lead.value).toLocaleString("en-IN")}</td>
        </tr>`
            : ""
        }
        ${
          lead.assignedTo
            ? `
        <tr>
          <td class="label">Assigned Representative</td>
          <td class="value">${lead.assignedTo.firstName} ${lead.assignedTo.lastName} (${lead.assignedTo.email})</td>
        </tr>`
            : ""
        }
        <tr>
          <td class="label">Lead Source</td>
          <td class="value">${lead.source}</td>
        </tr>
      </table>

      <p style="font-size: 13px; color: #64748b; margin: 0;">
        If you have any questions or updates regarding these details, please reply directly to this email or get in touch with our team.
      </p>
    </div>
    <div class="footer">
      Sent by <strong>${senderOrgName}</strong> via CRM
    </div>
  </div>
</body>
</html>
    `.trim();

    // Plain text fallback
    const textContent = `
Lead & Account Details
---------------------------------------------
Opportunity: ${lead.title}
Business: ${businessName}
Contact: ${leadFullName}
Email: ${lead.email || "—"}
Phone: ${lead.phone || "—"}
Website: ${lead.website || "—"}
Location: ${[lead.address, lead.city, lead.state, lead.country].filter(Boolean).join(", ") || "—"}
Stage: ${lead.stage?.name || lead.status}
Priority: ${lead.priority || "MEDIUM"}
Deal Value: ₹${Number(lead.value || 0).toLocaleString("en-IN")}
Assigned Rep: ${lead.assignedTo ? `${lead.assignedTo.firstName} ${lead.assignedTo.lastName} (${lead.assignedTo.email})` : "Unassigned"}
Source: ${lead.source}

Sent by ${senderOrgName} via CRM.
    `.trim();

    try {
      const result = await this.emailService.sendEmail(
        {
          to: recipient,
          subject: `Lead Details: ${businessName}`,
          html: htmlContent,
          text: textContent,
          recordType: "lead",
          recordId: lead.id,
        },
        user,
      );

      // Write to activity timeline
      await this.prisma.leadActivityTimeline
        .create({
          data: {
            leadId: lead.id,
            action: "EMAIL_SENT",
            description: `Lead details dispatched via SMTP to ${recipient} (Message ID: ${result.messageId || "sent"})`,
          },
        })
        .catch(() => null);

      return {
        success: true,
        message: `Lead details successfully sent to ${recipient}`,
        messageId: result.messageId,
      };
    } catch (err: any) {
      await this.prisma.leadActivityTimeline
        .create({
          data: {
            leadId: lead.id,
            action: "EMAIL_FAILED",
            description: `Failed to send email to ${recipient}: ${err.message || "SMTP Error"}`,
          },
        })
        .catch(() => null);

      const targetUserId =
        lead.assignedToId || (user?.id ? Number(user.id) : undefined);
      if (targetUserId && lead.customerId) {
        const notifService = this.getNotificationService();
        if (notifService) {
          notifService
            .sendPushNotification({
              userId: targetUserId,
              customerId: lead.customerId,
              title: "Email Delivery Failed",
              body: `Failed to send email to "${businessName}": ${err.message || "SMTP Error"}`,
              type: "EMAIL_FAILED",
              data: {
                leadId: String(lead.id),
                customerId: String(lead.customerId),
                channel: "EMAIL",
                error: String(err.message || "SMTP Error"),
                click_action: "FLUTTER_NOTIFICATION_CLICK",
              },
            })
            .catch((e) =>
              this.logger.warn(
                `Failed to dispatch EMAIL_FAILED push: ${e.message}`,
              ),
            );
        }
      }
      throw err;
    }
  }

  /**
   * Sends custom email or details email to lead.
   */
  async sendLeadEmail(
    customerId: number | string | undefined,
    leadId: number | string,
    user?: any,
    dto?: SendLeadEmailDto,
  ) {
    const id = Number(leadId);
    if (isNaN(id)) throw new BadRequestException("Invalid lead ID");
    const parsedCustomerId =
      customerId !== undefined && customerId !== null
        ? Number(customerId)
        : undefined;

    const lead = await this.prisma.lead.findFirst({
      where: {
        id,
        ...(parsedCustomerId ? { customerId: parsedCustomerId } : {}),
        deletedAt: null,
      },
      include: {
        customer: {
          select: { name: true, companyName: true, email: true, phone: true },
        },
        stage: true,
        assignedTo: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
      },
    });

    if (!lead) throw new NotFoundException(`Lead record #${leadId} not found`);
    await this.assertCsvLeadAssignment(lead, user);

    // If no custom message and no subject supplied, send current stage Email template
    if (!dto?.message && !dto?.subject) {
      const currentStageName = lead.stage?.name || lead.status || "NEW";
      const notificationResult = await this.handleLeadStageChangeNotification(
        customerId,
        lead,
        currentStageName,
        currentStageName,
        user?.id,
        dto?.templateId,
        undefined,
        undefined,
        "MANUAL_SEND",
        lead.stageId,
      );

      if (notificationResult.status === "FAILED") {
        throw new BadRequestException(
          notificationResult.error || "Failed to send stage email",
        );
      }

      return {
        success: notificationResult.sent,
        message:
          notificationResult.message ||
          `Stage email for ${currentStageName} sent to ${lead.email}`,
        messageId: notificationResult.messageId,
      };
    }

    const recipient = (lead.email || "").trim();
    if (!recipient) {
      throw new BadRequestException(`Lead has no email address configured.`);
    }

    if (!this.emailService) {
      throw new BadRequestException("Email service is not available");
    }

    const senderOrgName =
      lead.customer?.companyName || lead.customer?.name || "QuickBoom CRM";
    const subject = dto.subject?.trim() || `Update from ${senderOrgName}`;
    const bodyContent = dto.message || "";

    const htmlContent = wrapInQuikboomEmailHtml(
      `<div style="font-size: 14px; line-height: 1.6; color: #334155; white-space: pre-wrap;">${bodyContent}</div>`,
      { previewText: subject, companyName: senderOrgName },
    );

    try {
      const result = await this.emailService.sendEmail(
        {
          to: recipient,
          subject,
          html: htmlContent,
          text: bodyContent,
          recordType: "lead",
          recordId: lead.id,
        },
        user,
      );

      await this.prisma.leadActivityTimeline
        .create({
          data: {
            leadId: lead.id,
            action: "EMAIL_SENT",
            description: `Custom email sent to ${recipient}: "${subject}"`,
          },
        })
        .catch(() => null);

      return {
        success: true,
        message: `Email successfully sent to ${recipient}`,
        messageId: result.messageId,
      };
    } catch (err: any) {
      await this.prisma.leadActivityTimeline
        .create({
          data: {
            leadId: lead.id,
            action: "EMAIL_FAILED",
            description: `Failed to send email to ${recipient}: ${err.message || "SMTP Error"}`,
          },
        })
        .catch(() => null);

      const targetUserId =
        lead.assignedToId || (user?.id ? Number(user.id) : undefined);
      if (targetUserId && lead.customerId) {
        const notifService = this.getNotificationService();
        if (notifService) {
          notifService
            .sendPushNotification({
              userId: targetUserId,
              customerId: lead.customerId,
              title: "Email Delivery Failed",
              body: `Failed to send email to "${recipient}": ${err.message || "SMTP Error"}`,
              type: "EMAIL_FAILED",
              data: {
                leadId: String(lead.id),
                customerId: String(lead.customerId),
                channel: "EMAIL",
                error: String(err.message || "SMTP Error"),
                click_action: "FLUTTER_NOTIFICATION_CLICK",
              },
            })
            .catch((e) =>
              this.logger.warn(
                `Failed to dispatch EMAIL_FAILED push: ${e.message}`,
              ),
            );
        }
      }
      throw err;
    }
  }

  /**
   * Unified communication history for a lead (EmailLogs + WhatsApp / Email timelines)
   */
  async getLeadCommunications(
    customerId: number | string | undefined,
    leadId: number | string,
    user?: any,
  ) {
    const id = Number(leadId);
    if (isNaN(id)) {
      throw new BadRequestException("Invalid lead ID");
    }
    const parsedCustomerId =
      customerId !== undefined && customerId !== null
        ? Number(customerId)
        : undefined;

    const lead = await this.prisma.lead.findFirst({
      where: {
        id,
        ...(parsedCustomerId ? { customerId: parsedCustomerId } : {}),
        deletedAt: null,
      },
      select: {
        id: true,
        customerId: true,
        assignedToId: true,
        employeeId: true,
        sourceRecordId: true,
        firstName: true,
        lastName: true,
        companyName: true,
        title: true,
        email: true,
        phone: true,
      },
    });

    if (!lead) {
      throw new NotFoundException(`Lead #${leadId} not found`);
    }
    await this.assertCsvLeadAssignment(lead, user);

    // 1. Fetch email logs
    const emailLogs = await this.prisma.emailLog.findMany({
      where: {
        leadId: id,
      },
      include: {
        user: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });

    // 2. Fetch timeline records with communication actions
    const emailActions = [
      "EMAIL_SENT",
      "EMAIL_FAILED",
      "STAGE_CHANGE_EMAIL",
      "LEAD_CREATED_EMAIL",
    ];
    const whatsappActions = [
      "WHATSAPP_SENT",
      "WHATSAPP_INCOMING",
      "WHATSAPP_FAILED",
      "LEAD_CREATED_WHATSAPP",
      "STAGE_CHANGE_WHATSAPP",
    ];
    const commActions = [...emailActions, ...whatsappActions];
    const timelineLogs = await this.prisma.leadActivityTimeline.findMany({
      where: {
        leadId: id,
        action: { in: commActions },
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    });

    // 3. Build unified communication items
    const items: Array<{
      id: string;
      channel: "EMAIL" | "WHATSAPP";
      direction: "OUTBOUND" | "INBOUND";
      action: string;
      status: "QUEUED" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "RECEIVED";
      title: string;
      content: string;
      recipient: string;
      sender: string;
      errorMessage: string | null;
      providerMessageId: string | null;
      createdAt: string;
      metadata?: any;
    }> = [];

    for (const el of emailLogs) {
      const senderName = el.user
        ? `${el.user.firstName || ""} ${el.user.lastName || ""}`.trim() ||
          el.user.email
        : "System / CRM";
      const rawStatus = (el.status || "SENT").toUpperCase();
      let status:
        "QUEUED" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "RECEIVED" =
        "SENT";
      if (rawStatus === "FAILED") status = "FAILED";
      else if (rawStatus === "QUEUED") status = "QUEUED";
      else if (rawStatus === "DELIVERED") status = "DELIVERED";

      items.push({
        id: `email-${el.id}`,
        channel: "EMAIL",
        direction: "OUTBOUND",
        action: "EMAIL_SENT",
        status,
        title: el.subject || "Email to Lead",
        content: el.renderedContent
          ? el.renderedContent
              .replace(/<[^>]*>?/gm, " ")
              .replace(/\s+/g, " ")
              .trim()
              .substring(0, 300)
          : el.subject || "",
        recipient: el.recipientEmail || lead.email || "",
        sender: senderName,
        errorMessage: el.errorMessage || null,
        providerMessageId: el.providerMessageId || null,
        createdAt: el.createdAt
          ? el.createdAt.toISOString()
          : new Date().toISOString(),
        metadata: {
          eventType: el.eventType,
          emailLogId: el.id,
        },
      });
    }

    for (const tl of timelineLogs) {
      const meta = (tl.metadata as any) || {};
      const action = tl.action;

      if (emailActions.includes(action)) {
        const isDuplicate = emailLogs.some((el) => {
          const diff = Math.abs(
            new Date(el.createdAt).getTime() - new Date(tl.createdAt).getTime(),
          );
          return diff < 60000;
        });
        if (isDuplicate) continue;

        const isFailed = action === "EMAIL_FAILED" || meta.status === "FAILED";
        items.push({
          id: `timeline-${tl.id}`,
          channel: "EMAIL",
          direction: "OUTBOUND",
          action,
          status: isFailed ? "FAILED" : "SENT",
          title:
            meta.eventType === "LEAD_STAGE_CHANGED"
              ? `Stage Email: ${meta.newStage || "Updated"}`
              : "Email Communication",
          content: tl.description || "",
          recipient: meta.recipientEmail || lead.email || "",
          sender: "CRM",
          errorMessage: isFailed ? meta.errorMessage || tl.description : null,
          providerMessageId: meta.providerMessageId || meta.messageId || null,
          createdAt: tl.createdAt.toISOString(),
          metadata: meta,
        });
      } else if (action === "WHATSAPP_INCOMING") {
        items.push({
          id: `timeline-${tl.id}`,
          channel: "WHATSAPP",
          direction: "INBOUND",
          action,
          status: "RECEIVED",
          title: `Incoming WhatsApp from ${meta.from || lead.phone || "Lead"}`,
          content: meta.text || tl.description || "",
          recipient: "CRM / You",
          sender: meta.from || lead.phone || "Lead",
          errorMessage: null,
          providerMessageId: meta.messageId || null,
          createdAt: tl.createdAt.toISOString(),
          metadata: meta,
        });
      } else {
        let status:
          "QUEUED" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "RECEIVED" =
          "SENT";
        const metaStatus = (meta.status || "").toUpperCase();
        if (
          action === "WHATSAPP_FAILED" ||
          metaStatus === "FAILED" ||
          meta.success === false
        ) {
          status = "FAILED";
        } else if (metaStatus === "READ") {
          status = "READ";
        } else if (metaStatus === "DELIVERED") {
          status = "DELIVERED";
        } else if (metaStatus === "SENT" || metaStatus === "SUCCESS") {
          status = "SENT";
        } else if (metaStatus === "SKIPPED") {
          status = "FAILED";
        } else if (metaStatus === "QUEUED" || metaStatus === "PENDING") {
          status = "QUEUED";
        } else {
          status = action === "WHATSAPP_SENT" ? "SENT" : "FAILED";
        }

        items.push({
          id: `timeline-${tl.id}`,
          channel: "WHATSAPP",
          direction: "OUTBOUND",
          action,
          status,
          title: meta.stageName
            ? `WhatsApp: ${meta.stageName}`
            : "WhatsApp Message",
          content: tl.description || "",
          recipient: meta.phone || lead.phone || "",
          sender: "CRM Team",
          errorMessage:
            meta.errorReason || meta.errorCode || meta.errorDetails || null,
          providerMessageId: meta.messageId || null,
          createdAt: tl.createdAt.toISOString(),
          metadata: meta,
        });
      }
    }

    // 4. Incorporate Stage Email Deliveries if available
    if ((this.prisma as any).leadStageEmailDelivery) {
      const stageDeliveries = await (this.prisma as any).leadStageEmailDelivery
        .findMany({
          where: { leadId: id },
          orderBy: { createdAt: "desc" },
          take: 50,
        })
        .catch(() => []);

      for (const sd of stageDeliveries) {
        const isDuplicate = items.some((it) => {
          if (it.channel !== "EMAIL") return false;
          const diff = Math.abs(
            new Date(it.createdAt).getTime() - new Date(sd.createdAt).getTime(),
          );
          return diff < 60000;
        });
        if (isDuplicate) continue;

        const rawStatus = (sd.status || "SENT").toUpperCase();
        let status:
          "QUEUED" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "RECEIVED" =
          "SENT";
        if (rawStatus === "FAILED") status = "FAILED";
        else if (rawStatus === "QUEUED") status = "QUEUED";
        else if (rawStatus === "DELIVERED") status = "DELIVERED";

        items.push({
          id: `stage-email-${sd.id}`,
          channel: "EMAIL",
          direction: "OUTBOUND",
          action: "STAGE_CHANGE_EMAIL",
          status,
          title: sd.templateName
            ? `Stage Email: ${sd.templateName}`
            : "Stage Transition Email",
          content: sd.error || sd.status || "Stage Email Dispatched",
          recipient: sd.recipientEmail || lead.email || "",
          sender: "System / CRM",
          errorMessage: sd.error || null,
          providerMessageId: sd.providerMessageId || null,
          createdAt: sd.createdAt
            ? sd.createdAt.toISOString()
            : new Date().toISOString(),
          metadata: sd,
        });
      }
    }

    items.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    const successfulItems = items.filter((i) => i.status !== "FAILED");
    const totalEmails = items.filter(
      (i) => i.channel === "EMAIL" && i.status !== "FAILED",
    ).length;
    const totalWhatsApp = items.filter(
      (i) => i.channel === "WHATSAPP" && i.status !== "FAILED",
    ).length;
    const lastItem = successfulItems[0] || items[0];

    return {
      leadId: id,
      summary: {
        totalCommunications: items.length,
        totalEmails,
        totalWhatsApp,
        attemptedEmails: items.filter((i) => i.channel === "EMAIL").length,
        acceptedEmails: totalEmails,
        failedEmails: items.filter(
          (i) => i.channel === "EMAIL" && i.status === "FAILED",
        ).length,
        attemptedWhatsApp: items.filter((i) => i.channel === "WHATSAPP").length,
        acceptedWhatsApp: totalWhatsApp,
        deliveredWhatsApp: items.filter(
          (i) =>
            i.channel === "WHATSAPP" &&
            (i.status === "DELIVERED" || i.status === "READ"),
        ).length,
        readWhatsApp: items.filter(
          (i) => i.channel === "WHATSAPP" && i.status === "READ",
        ).length,
        failedWhatsApp: items.filter(
          (i) => i.channel === "WHATSAPP" && i.status === "FAILED",
        ).length,
        lastContactAt: lastItem ? lastItem.createdAt : null,
        lastChannel: lastItem ? lastItem.channel : null,
        lastStatus: lastItem ? lastItem.status : null,
      },
      communications: items,
    };
  }

  /**
   * Returns all available WhatsApp templates for lead stages.
   * Prioritizes approved templates from the meta_templates database table.
   */
  async getWhatsAppTemplates(customerId?: number | string) {
    if (this.prisma.metaTemplate) {
      try {
        const templates = await this.prisma.metaTemplate.findMany({
          where: {
            status: "APPROVED",
            isLocalActive: true,
            ...(customerId
              ? {
                  OR: [
                    { customerId: Number(customerId) },
                    { customerId: null },
                  ],
                }
              : {}),
          },
          orderBy: { id: "asc" },
        });
        if (templates && templates.length > 0) {
          return templates.map((tpl) => ({
            id: tpl.id,
            key: tpl.templateName,
            templateName: tpl.templateName,
            title: tpl.name || `${tpl.templateName} WhatsApp`,
            name: tpl.name || tpl.templateName,
            language: tpl.language || "en",
            category: tpl.category || "MARKETING",
            status: tpl.status,
            body: tpl.body || "",
          }));
        }
      } catch (err: any) {
        this.logger.warn(
          `Failed to fetch meta_templates from DB: ${err?.message}`,
        );
      }
    }

    if (!this.whatsappService) return [];
    return this.whatsappService.getAllStageTemplates().map((tpl) => ({
      id: tpl.id,
      key: tpl.key,
      templateName: tpl.templateName,
      title: `${tpl.name} WhatsApp`,
      name: tpl.name,
      language: tpl.language || "en",
      category: "MARKETING",
      status: tpl.status || "APPROVED",
      body: tpl.body,
    }));
  }

  /**
   * Dispatches a WhatsApp message for a lead and logs it to activity timeline.
   * Strictly uses the WhatsApp template configured specifically for the target Lead Stage.
   * Zero hardcoded fallback to hello_world or templates[0].
   */
  async sendLeadWhatsApp(
    customerId: number | string,
    id: number | string,
    userId?: number | string,
    dto?: SendLeadWhatsAppDto & {
      eventType?: "LEAD_CREATED" | "LEAD_STAGE_CHANGED" | "MANUAL_SEND";
      stageId?: number;
      whatsappTemplateId?: number;
    },
    leadSnapshot?: any,
    user?: any,
  ) {
    const lead = leadSnapshot || (await this.getLeadById(customerId, id, user));
    if (!lead) {
      throw new NotFoundException(`Lead #${id} not found`);
    }

    const phone = String(lead.phone || lead.mobile || "").trim();
    if (!phone) {
      return {
        success: false,
        skipped: true,
        reason: "NO_PHONE",
        message: "No phone number is registered for this lead.",
      };
    }

    const normalizedPhone = this.whatsappService?.normalizePhoneNumber(phone);
    if (!normalizedPhone) {
      return {
        success: false,
        reason: "INVALID_PHONE",
        message: `Phone number "${maskPhone(phone)}" is not a valid mobile number for WhatsApp.`,
      };
    }

    const targetStageName =
      dto?.stageName || lead.stage?.name || lead.status || "NEW";
    const normStage = targetStageName
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, "_");
    const rawKey = dto?.stageName
      ? normStage
      : lead.stage?.key
        ? String(lead.stage.key)
            .trim()
            .toUpperCase()
            .replace(/[\s-]+/g, "_")
        : normStage;
    const stageKey =
      STAGE_KEY_TO_WHATSAPP_KEY[rawKey] ||
      STAGE_KEY_TO_WHATSAPP_KEY[normStage] ||
      rawKey;

    // 1. Resolve Target Lead Stage Configuration from DB
    const effectiveStageId = dto?.stageId || lead.stageId || lead.stage?.id;
    let configuredStage: any = null;

    if (effectiveStageId && this.prisma.leadStage) {
      configuredStage = await this.prisma.leadStage
        .findFirst({
          where: {
            id: Number(effectiveStageId),
            deletedAt: null,
            ...tenantLeadStageScope(customerId),
          },
          include: { whatsappTemplate: true },
        })
        .catch(() => null);
    }

    if (!configuredStage && this.prisma.leadStage) {
      configuredStage = await this.prisma.leadStage
        .findFirst({
          where: {
            deletedAt: null,
            AND: [
              {
                OR: [
                  { key: normStage },
                  { name: { equals: targetStageName, mode: "insensitive" } },
                  { key: stageKey },
                ],
              },
              tenantLeadStageScope(customerId),
            ],
          },
          include: { whatsappTemplate: true },
          orderBy: [{ customerId: "desc" }, { id: "asc" }],
        })
        .catch(() => null);
    }

    // 2. Check if WhatsApp automation is explicitly disabled for this stage
    if (
      configuredStage &&
      configuredStage.whatsappEnabled === false &&
      dto?.eventType !== "MANUAL_SEND"
    ) {
      this.logger.log(
        `[WHATSAPP_AUTOMATION] Stage: ${configuredStage.name} | ID: ${configuredStage.id} | Automation Enabled: false. Skipping WhatsApp message.`,
      );
      return {
        success: false,
        skipped: true,
        reason: "STAGE_WHATSAPP_DISABLED",
        message: `WhatsApp automation is disabled for stage "${configuredStage.name}".`,
      };
    }

    // 3. Resolve Exact WhatsApp Meta Template
    let metaTemplate: any = null;
    const requestedTemplateId =
      dto?.whatsappTemplateId || configuredStage?.whatsappTemplateId;

    if (requestedTemplateId) {
      metaTemplate =
        configuredStage?.whatsappTemplate &&
        configuredStage.whatsappTemplate.id === Number(requestedTemplateId)
          ? configuredStage.whatsappTemplate
          : this.prisma.metaTemplate
            ? typeof this.prisma.metaTemplate.findUnique === "function"
              ? await this.prisma.metaTemplate
                  .findUnique({ where: { id: Number(requestedTemplateId) } })
                  .catch(() => null)
              : await this.prisma.metaTemplate
                  .findFirst({
                    where: { id: Number(requestedTemplateId), deletedAt: null },
                  })
                  .catch(() => null)
            : null;

      if (!metaTemplate) {
        this.logger.error(
          `[WHATSAPP_AUTOMATION] Configured template ID #${requestedTemplateId} not found in database. Skipping without fallback.`,
        );
        return {
          success: false,
          skipped: true,
          reason: "TEMPLATE_NOT_FOUND",
          message: `Configured WhatsApp template #${requestedTemplateId} not found in database.`,
        };
      }

      if (
        metaTemplate.status !== "APPROVED" ||
        metaTemplate.isLocalActive === false ||
        metaTemplate.deletedAt ||
        (metaTemplate.customerId != null &&
          Number(metaTemplate.customerId) !== Number(customerId))
      ) {
        this.logger.warn(
          `[WHATSAPP_AUTOMATION] Template "${metaTemplate.templateName}" (ID: ${metaTemplate.id}) has status "${metaTemplate.status}". Expected APPROVED. Skipping without fallback.`,
        );
        return {
          success: false,
          skipped: true,
          reason: "TEMPLATE_NOT_APPROVED",
          message: `WhatsApp template "${metaTemplate.templateName}" has status "${metaTemplate.status}" (must be APPROVED).`,
        };
      }
    } else if (dto?.templateName && this.prisma.metaTemplate) {
      metaTemplate = await this.prisma.metaTemplate
        .findFirst({
          where: {
            deletedAt: null,
            status: "APPROVED",
            isLocalActive: true,
            AND: [
              {
                OR: [
                  { templateName: dto.templateName },
                  { name: dto.templateName },
                ],
              },
              tenantLeadStageScope(customerId),
            ],
          },
          orderBy: [{ customerId: "desc" }, { id: "asc" }],
        })
        .catch(() => null);
    } else if (
      !metaTemplate &&
      !requestedTemplateId &&
      !(configuredStage && configuredStage.whatsappTemplateId === null) &&
      this.prisma.metaTemplate
    ) {
      // Auto-match approved Meta template by stage key/name
      const candidateKeys = Array.from(
        new Set(
          [
            stageKey,
            normStage,
            rawKey,
            targetStageName,
            `lead_stage_${normStage.toLowerCase()}`,
            `lead_stage_${stageKey.toLowerCase()}`,
          ].filter(Boolean),
        ),
      ) as string[];

      metaTemplate = await this.prisma.metaTemplate
        .findFirst({
          where: {
            deletedAt: null,
            isLocalActive: true,
            status: "APPROVED",
            AND: [
              {
                OR: [
                  { key: { in: candidateKeys } },
                  {
                    templateName: {
                      in: candidateKeys.map((k) => k.toLowerCase()),
                    },
                  },
                  { name: { in: candidateKeys } },
                ],
              },
              tenantLeadStageScope(customerId),
            ],
          },
          orderBy: [{ customerId: "desc" }, { updatedAt: "desc" }],
        })
        .catch(() => null);
    }

    // If no template is configured and no custom message is provided, fail/skip cleanly
    let fallbackTemplate: any = null;
    if (!metaTemplate && !dto?.message) {
      // Check legacy in-memory templates
      fallbackTemplate =
        typeof this.whatsappService?.getStageTemplate === "function"
          ? this.whatsappService.getStageTemplate(stageKey) ||
            this.whatsappService.getStageTemplate(normStage)
          : null;

      if (!fallbackTemplate) {
        this.logger.warn(
          `[WHATSAPP_AUTOMATION] No WhatsApp template configured for stage "${targetStageName}" (Stage ID: ${configuredStage?.id || effectiveStageId || "N/A"}). Skipping message without fallback.`,
        );
        return {
          success: false,
          skipped: true,
          reason: "NO_TEMPLATE_CONFIGURED",
          message: `No WhatsApp template is configured for stage "${targetStageName}". Skipping.`,
        };
      }
    }

    // Diagnostic logging (Section 4 & 21)
    const stageIdStr = String(configuredStage?.id || effectiveStageId || "N/A");
    const templateIdStr = String(metaTemplate?.id || "N/A");
    const templateNameStr =
      metaTemplate?.templateName ||
      (dto?.message
        ? "custom_message"
        : fallbackTemplate?.templateName || stageKey);
    const templateLangStr =
      metaTemplate?.language || fallbackTemplate?.language || "en_US";

    const phoneNumberIdForLog =
      this.whatsappService &&
      typeof (this.whatsappService as any).getWhatsAppStatus === "function"
        ? (
            await (this.whatsappService as any)
              .getWhatsAppStatus()
              .catch(() => null)
          )?.phoneNumberId || "N/A"
        : "N/A";

    this.logger.log(
      `[STAGE_CHANGE] Lead ID: ${lead.id} | Stage: ${targetStageName} | Stage ID: ${stageIdStr}`,
    );
    this.logger.log(
      `[WHATSAPP_AUTOMATION] Stage: ${targetStageName} | Stage ID: ${stageIdStr} | Automation Enabled: ${configuredStage ? configuredStage.whatsappEnabled : true}`,
    );
    this.logger.log(
      `[WHATSAPP_TEMPLATE] Template ID: ${templateIdStr} | Meta Name: ${templateNameStr} | Language: ${templateLangStr} | Status: ${metaTemplate?.status || "APPROVED"}`,
    );
    this.logger.log(
      `[WHATSAPP_SEND] leadId=${lead.id} templateId=${templateIdStr} templateName=${templateNameStr} phone=${maskPhone(phone)} phoneNumberId=${phoneNumberIdForLog} status=START`,
    );

    const leadFullName =
      `${lead.firstName || ""} ${lead.lastName || ""}`.trim() ||
      lead.title ||
      "Valued Prospect";
    const companyName =
      lead.customer?.companyName ||
      lead.customer?.name ||
      lead.companyName ||
      "QUIKBOOM Digital Marketing Agency";

    let userName = "QuickBoom Team";
    let assignedEmployeeName = "QuickBoom Team";
    let assignedEmployeeEmail = "";
    let assignedEmployeePhone = "";

    const assignedUser =
      lead.assignedTo ||
      (lead.assignedToId && this.prisma.user
        ? await this.prisma.user
            .findUnique({
              where: { id: lead.assignedToId },
              select: {
                firstName: true,
                lastName: true,
                email: true,
                phone: true,
              },
            })
            .catch(() => null)
        : null);

    if (assignedUser) {
      const repName =
        `${assignedUser.firstName || ""} ${assignedUser.lastName || ""}`.trim();
      if (repName) {
        userName = repName;
        assignedEmployeeName = repName;
      }
      if (assignedUser.email) assignedEmployeeEmail = assignedUser.email.trim();
      if (assignedUser.phone) assignedEmployeePhone = assignedUser.phone.trim();
    } else if (userId && this.prisma.user) {
      const u = await this.prisma.user
        .findUnique({
          where: { id: Number(userId) },
          select: { firstName: true, lastName: true, email: true, phone: true },
        })
        .catch(() => null);
      if (u) {
        const uName = `${u.firstName || ""} ${u.lastName || ""}`.trim();
        if (uName) {
          userName = uName;
          assignedEmployeeName = uName;
        }
        if (u.email) assignedEmployeeEmail = u.email.trim();
        if (u.phone) assignedEmployeePhone = u.phone.trim();
      }
    }

    const followUpVars = buildFollowUpTemplateVariables({
      nextFollowUpDate: lead.nextFollowUpDate,
      nextFollowUpTime: lead.nextFollowUpTime,
      notes: (dto as any)?.notes || (dto as any)?.remark || lead.notes || "",
      assignedEmployeeName,
      assignedEmployeePhone,
    });
    const followUpDateStr = followUpVars.follow_up_date;
    const followUpTimeStr = followUpVars.follow_up_time;

    let variables: Record<string, string> = {
      leadName: leadFullName,
      name: leadFullName,
      customerName: leadFullName,
      firstName: lead.firstName || leadFullName,
      lastName: lead.lastName || "",
      phone,
      mobile: phone,
      companyName,
      businessName: lead.companyName || companyName,
      leadTitle: lead.title || leadFullName,
      leadId: String(lead.id),
      userName,
      assignedUser: userName,
      assignedEmployeeName,
      assignedEmployeeEmail,
      assignedEmployeePhone,
      stage: targetStageName,
      startDate: followUpDateStr,
      startTime: followUpTimeStr,
      nextFollowUpDate: followUpDateStr,
      nextFollowUpTime: followUpTimeStr,
      ...followUpVars,
    };

    const stageMapping =
      (configuredStage?.whatsappVariableMapping as Record<string, unknown>) ||
      null;
    if (
      mappingUsesPosProposalVariables(stageMapping) &&
      typeof (this.prisma as any).posProposal?.findFirst === "function"
    ) {
      const latestProposal = await (this.prisma as any).posProposal.findFirst({
        where: { customerId: Number(customerId) },
        include: { items: true },
        orderBy: { createdAt: "desc" },
      });
      if (latestProposal) {
        variables = {
          ...variables,
          ...buildPosProposalVariables(latestProposal),
        };
      }
    }

    variables = applyWhatsappVariableMapping(variables, stageMapping);

    const templateBodyForValidation =
      metaTemplate?.body || fallbackTemplate?.body || "";
    const varCheck = validateTemplateVariableBag(
      templateBodyForValidation,
      variables,
    );
    if (!varCheck.ok) {
      this.logger.warn(`[WHATSAPP_AUTOMATION] ${varCheck.message}`);
      return {
        success: false,
        skipped: false,
        reason: "MISSING_TEMPLATE_VARIABLES",
        message:
          varCheck.message ||
          "Required WhatsApp template variables are missing.",
        stageProviderOutcome: "DEFINITE_REJECTION",
      };
    }

    let result: any = { success: false, messageId: undefined, skipped: true };
    if (this.whatsappService) {
      try {
        result = await this.whatsappService.sendLeadStageMessage({
          to: normalizedPhone,
          stageKey: String(stageKey),
          variables,
          customMessage: dto?.message,
          stageName: targetStageName,
          customerId: Number(customerId),
          userId: userId ? Number(userId) : undefined,
          metaTemplateId: metaTemplate?.id,
          metaTemplate: metaTemplate || fallbackTemplate,
          validateOnMeta: true,
        });
      } catch (sendErr: any) {
        result = {
          success: false,
          skipped: false,
          errorCode: "PROVIDER_ERROR",
          reason: "PROVIDER_ERROR",
          stageProviderOutcome: "AMBIGUOUS",
          message: sendErr?.message || "WhatsApp message failed to send",
          details: sendErr?.message || "WhatsApp message failed to send",
        };
      }
    } else {
      result = {
        success: false,
        skipped: true,
        reason: "WHATSAPP_SERVICE_UNAVAILABLE",
        message: "WhatsApp service is not available",
      };
    }

    this.logger.log(
      `[WHATSAPP_PROVIDER] Status: ${result.success ? "SUCCESS" : result.skipped ? "SKIPPED" : "FAILED"} | Message ID: ${result.messageId || "N/A"} | Provider Status: ${result.providerStatus || result.reason || "N/A"}`,
    );

    // Write to LeadActivityTimeline
    const eventType = dto?.eventType || "LEAD_STAGE_CHANGED";
    const action = result.success
      ? eventType === "LEAD_CREATED"
        ? "LEAD_CREATED_WHATSAPP"
        : "WHATSAPP_SENT"
      : "WHATSAPP_FAILED";
    const templateDisplay =
      metaTemplate?.name || metaTemplate?.templateName || templateNameStr;

    await this.prisma.leadActivityTimeline
      .create({
        data: {
          leadId: Number(lead.id),
          action,
          description: result.success
            ? eventType === "LEAD_CREATED"
              ? `Welcome WhatsApp message sent to ${maskPhone(phone)} for ${targetStageName} stage (template: "${templateDisplay}")`
              : `WhatsApp notification sent to ${maskPhone(phone)} for stage ${targetStageName} (template: "${templateDisplay}")`
            : `WhatsApp notification failed for ${maskPhone(phone)}: ${result.message || result.reason || result.error || "Not delivered"}`,
          metadata: {
            eventType,
            phone: maskPhone(phone),
            normalizedPhone: maskPhone(normalizedPhone),
            stageId: configuredStage?.id || effectiveStageId || null,
            stageName: targetStageName,
            stageKey,
            templateId: metaTemplate?.id || null,
            templateName: metaTemplate?.templateName || null,
            templateTitle: metaTemplate?.name || null,
            language: metaTemplate?.language || "en",
            status: result.success
              ? "SENT"
              : result.skipped
                ? "SKIPPED"
                : "FAILED",
            success: result.success,
            messageId: result.messageId || null,
            errorCode: result.errorCode || result.error || null,
            metaErrorCode: result.metaErrorCode || null,
            metaErrorSubcode: result.metaErrorSubcode || null,
            fbtraceId: result.fbtraceId || null,
            errorReason: result.reason || null,
            errorDetails: result.providerMessage || result.details || null,
            providerResponse: result.providerResponse || null,
          } as any,
        },
      })
      .catch(() => null);

    const errorCode =
      result.errorCode ||
      result.reason ||
      (result.success ? undefined : "WHATSAPP_UNKNOWN_ERROR");
    const safeDetails =
      result.providerMessage ||
      result.details ||
      (errorCode ? friendlyWhatsAppErrorMessage(errorCode) : undefined);
    const failureMessage =
      result.message ||
      (safeDetails
        ? `WhatsApp message could not be sent: ${safeDetails}`
        : `WhatsApp message could not be sent: ${result.reason || result.error || "Provider error"}`);

    if (result.success) {
      this.logger.log(
        `[WHATSAPP_SEND] leadId=${lead.id} templateId=${templateIdStr} templateName=${templateNameStr} phone=${maskPhone(phone)} phoneNumberId=${phoneNumberIdForLog} status=SUCCESS messageId=${result.messageId || "N/A"}`,
      );
    } else if (!result.skipped) {
      this.logger.error(
        `[WHATSAPP_SEND_FAILED] leadId=${lead.id} httpStatus=${result.providerStatus || 400} metaErrorCode=${result.metaErrorCode || result.errorCode || result.error || "ERROR"} metaErrorMessage="${result.metaErrorMessage || result.providerMessage || result.details || result.message || "WhatsApp message failed"}"`,
      );
    }

    return {
      success: result.success,
      provider: "WHATSAPP",
      messageId: result.messageId,
      errorCode: result.errorCode,
      providerStatus: result.providerStatus,
      stageProviderOutcome: result.stageProviderOutcome,
      providerMessage: result.providerMessage || result.details,
      message: result.success
        ? `WhatsApp message sent successfully to ${phone}`
        : failureMessage,
      details: safeDetails,
      skipped: result.skipped,
      reason: result.reason || result.error,
    };
  }

  /**
   * Dispatches automatic WhatsApp notification upon lead creation or stage change with debouncing.
   * Resolves the configured WhatsApp template strictly from the target Lead Stage in database.
   */
  async handleLeadStageChangeWhatsappNotification(
    customerId: number | string,
    lead: any,
    previousStageName: string,
    newStageName: string,
    userId?: number | string,
    customMessage?: string,
    templateName?: string,
    eventType:
      | "LEAD_CREATED"
      | "LEAD_STAGE_CHANGED"
      | "MANUAL_SEND" = "LEAD_STAGE_CHANGED",
    explicitNewStageId?: number,
    whatsappTemplateId?: number,
    previousStageId?: number | null,
    existingDeliveryId?: number,
    deferDeliveryResult = false,
  ): Promise<{
    sent: boolean;
    status: "SENT" | "FAILED" | "SKIPPED";
    recipient: string | null;
    messageId: string | null;
    error: string | null;
    message: string;
    details?: string | null;
    errorCode?: string | null;
    stageProviderOutcome?:
      "RETRYABLE_REJECTION" | "DEFINITE_REJECTION" | "AMBIGUOUS";
  }> {
    let deliveryRow: any = null;
    try {
      this.logger.log(
        `[WHATSAPP] Handling ${eventType} WhatsApp notification for lead #${lead.id} (${previousStageName} → ${newStageName})`,
      );

      // 0. Do NOT send if stage did not actually change for stage change events
      const effectiveNewStageId =
        explicitNewStageId ?? lead.stageId ?? lead.stage?.id;
      if (
        eventType === "LEAD_STAGE_CHANGED" &&
        !didLeadPipelineStageChange({
          previousStageId,
          nextStageId: effectiveNewStageId,
          previousStageName,
          nextStageName: newStageName,
          previousStatus: lead.status,
          nextStatus: lead.status,
        })
      ) {
        this.logger.log(
          `[WHATSAPP] Stage unchanged (${previousStageName} → ${newStageName}). Skipping automatic WhatsApp.`,
        );
        return {
          sent: false,
          status: "SKIPPED",
          recipient: null,
          messageId: null,
          error: null,
          message: "Stage did not change",
        };
      }

      if (
        existingDeliveryId == null &&
        eventType !== "MANUAL_SEND" &&
        this.isDuplicateStageNotification(
          `WHATSAPP:${customerId}:${lead.id}:${previousStageName}:${newStageName}:${eventType}`,
        )
      ) {
        return {
          sent: false,
          status: "SKIPPED",
          recipient: null,
          messageId: null,
          error: null,
          message: "Duplicate stage transition WhatsApp suppressed",
        };
      }

      if (
        existingDeliveryId == null &&
        eventType !== "MANUAL_SEND" &&
        this.prisma.leadActivityTimeline?.findFirst
      ) {
        const recentSent = await this.prisma.leadActivityTimeline
          .findFirst({
            where: {
              leadId: Number(lead.id),
              action: "WHATSAPP_SENT",
              createdAt: { gte: new Date(Date.now() - 60_000) },
            },
            orderBy: { createdAt: "desc" },
          })
          .catch(() => null);
        if (recentSent) {
          // Only debounce repeats of the same stage transition; a genuinely
          // different new stage within the window must still be sent. Legacy
          // entries without stage metadata debounce conservatively.
          const meta = (recentSent as any).metadata as any;
          const recentStageId =
            meta?.stageId != null ? Number(meta.stageId) : null;
          const recentStageName = meta?.stageName
            ? String(meta.stageName).trim().toUpperCase()
            : null;
          const targetStageId =
            explicitNewStageId != null ? Number(explicitNewStageId) : null;
          const sameStage =
            (recentStageId == null && recentStageName == null) ||
            (targetStageId != null && recentStageId === targetStageId) ||
            (recentStageName != null &&
              newStageName != null &&
              recentStageName === String(newStageName).trim().toUpperCase());
          if (sameStage) {
            return {
              sent: false,
              status: "SKIPPED",
              recipient: null,
              messageId: null,
              error: null,
              message:
                "WhatsApp message was already sent recently for this stage",
            };
          }
        }
      }

      // 1. Resolve and validate recipient phone number
      const phone = (lead.phone || lead.mobile || "").trim();
      if (!phone) {
        this.logger.warn(
          `[WHATSAPP] Lead #${lead.id} has no phone registered. Skipping.`,
        );
        await this.leadRepository
          .logTimeline(
            lead.id,
            eventType === "LEAD_CREATED"
              ? "LEAD_CREATED_WHATSAPP"
              : "STAGE_CHANGE_WHATSAPP",
            `Automatic stage WhatsApp skipped: Lead has no phone number`,
            {
              eventType,
              previousStage: previousStageName,
              newStage: newStageName,
              status: "SKIPPED",
              reason: "NO_PHONE",
            },
          )
          .catch(() => null);
        return {
          sent: false,
          status: "SKIPPED",
          recipient: null,
          messageId: null,
          error: "Lead has no phone number registered",
          message:
            "Automatic stage WhatsApp skipped: Lead has no phone number registered",
        };
      }

      const normalizedPhone = this.whatsappService?.normalizePhoneNumber
        ? this.whatsappService.normalizePhoneNumber(phone)
        : phone.replace(/[^\d+]/g, "");
      const digitsOnly = (normalizedPhone || phone).replace(/\D/g, "");
      if (!normalizedPhone || digitsOnly.length < 10) {
        const errorMsg = `Phone number "${maskPhone(phone)}" is not a valid mobile number for WhatsApp`;
        this.logger.warn(`[WHATSAPP] Lead #${lead.id} ${errorMsg}.`);
        await this.leadRepository
          .logTimeline(
            lead.id,
            eventType === "LEAD_CREATED"
              ? "LEAD_CREATED_WHATSAPP"
              : "STAGE_CHANGE_WHATSAPP",
            `Automatic stage WhatsApp skipped: ${errorMsg}`,
            {
              eventType,
              previousStage: previousStageName,
              newStage: newStageName,
              status: "SKIPPED",
              reason: "INVALID_PHONE",
              errorMessage: errorMsg,
            },
          )
          .catch(() => null);
        return {
          sent: false,
          status: "SKIPPED",
          recipient: maskPhone(phone),
          messageId: null,
          error: errorMsg,
          message: errorMsg,
        };
      }

      // 2. Resolve Stage Automation Configuration from DB. The template must
      // belong to the NEW stage: explicit id first, then resolve by new stage
      // name, and only then fall back to the lead's persisted stage id.
      const effectiveStageId =
        explicitNewStageId || lead.stageId || lead.stage?.id;
      let stageConfig: any = null;
      if (explicitNewStageId && this.prisma.leadStage) {
        stageConfig = await this.prisma.leadStage.findFirst({
          where: {
            id: Number(explicitNewStageId),
            deletedAt: null,
            ...tenantLeadStageScope(customerId),
          },
          include: { whatsappTemplate: true },
        });
      }

      if (
        !stageConfig &&
        !explicitNewStageId &&
        newStageName &&
        this.prisma.leadStage
      ) {
        stageConfig = await this.prisma.leadStage.findFirst({
          where: leadStageMatchWhere(
            newStageName,
            stageConfig?.key,
            customerId,
          ),
          include: { whatsappTemplate: true },
          orderBy: [{ customerId: "desc" }, { id: "asc" }],
        });
      }

      if (
        !stageConfig &&
        !explicitNewStageId &&
        (lead.stageId || lead.stage?.id) &&
        this.prisma.leadStage
      ) {
        stageConfig = await this.prisma.leadStage.findFirst({
          where: {
            id: Number(lead.stageId || lead.stage?.id),
            deletedAt: null,
            ...tenantLeadStageScope(customerId),
          },
          include: { whatsappTemplate: true },
        });
      }

      if (eventType === "LEAD_STAGE_CHANGED" && !stageConfig) {
        throw new Error(
          "Unable to resolve the selected stage for WhatsApp automation.",
        );
      }

      // Check if WhatsApp is disabled for this stage (manual retries may still send)
      if (
        stageConfig &&
        stageConfig.whatsappEnabled === false &&
        eventType !== "MANUAL_SEND"
      ) {
        const disabledMsg = `WhatsApp automation disabled for stage "${stageConfig.name}" (ID: ${stageConfig.id})`;
        this.logger.log(`[WHATSAPP_AUTOMATION] ${disabledMsg}. Skipping.`);
        await this.leadRepository
          .logTimeline(
            lead.id,
            eventType === "LEAD_CREATED"
              ? "LEAD_CREATED_WHATSAPP"
              : "STAGE_CHANGE_WHATSAPP",
            `Automatic stage WhatsApp skipped: ${disabledMsg}`,
            {
              eventType,
              previousStage: previousStageName,
              newStage: newStageName,
              stageId: stageConfig.id,
              status: "SKIPPED",
              reason: "STAGE_WHATSAPP_DISABLED",
            },
          )
          .catch(() => null);
        return {
          sent: false,
          status: "SKIPPED",
          recipient: maskPhone(phone),
          messageId: null,
          error: null,
          message: disabledMsg,
        };
      }

      if (
        eventType === "LEAD_STAGE_CHANGED" &&
        !stageConfig?.whatsappTemplateId
      ) {
        const message = `No WhatsApp template configured for stage: ${stageConfig?.name || newStageName}`;
        return {
          sent: false,
          status: "SKIPPED",
          recipient: maskPhone(phone),
          messageId: null,
          error: null,
          message,
        };
      }

      // Resolve the target Meta template for the NEW stage
      let targetMetaTemplate: any = null;
      const resolvedTplId =
        eventType === "LEAD_STAGE_CHANGED"
          ? stageConfig?.whatsappTemplateId
          : whatsappTemplateId || stageConfig?.whatsappTemplateId;

      if (resolvedTplId) {
        targetMetaTemplate =
          stageConfig?.whatsappTemplate &&
          stageConfig.whatsappTemplate.id === Number(resolvedTplId)
            ? stageConfig.whatsappTemplate
            : this.prisma.metaTemplate
              ? typeof this.prisma.metaTemplate.findUnique === "function"
                ? await this.prisma.metaTemplate
                    .findUnique({ where: { id: Number(resolvedTplId) } })
                    .catch(() => null)
                : await this.prisma.metaTemplate
                    .findFirst({
                      where: { id: Number(resolvedTplId), deletedAt: null },
                    })
                    .catch(() => null)
              : null;
      }
      if (
        !targetMetaTemplate &&
        eventType !== "LEAD_STAGE_CHANGED" &&
        templateName &&
        this.prisma.metaTemplate
      ) {
        targetMetaTemplate = await this.prisma.metaTemplate
          .findFirst({
            where: {
              deletedAt: null,
              AND: [
                { OR: [{ templateName }, { name: templateName }] },
                tenantLeadStageScope(customerId),
              ],
            },
            orderBy: [{ customerId: "desc" }, { id: "asc" }],
          })
          .catch(() => null);
      }
      if (
        !targetMetaTemplate &&
        eventType !== "LEAD_STAGE_CHANGED" &&
        !(stageConfig && stageConfig.whatsappTemplateId === null) &&
        this.prisma.metaTemplate
      ) {
        const targetKey = (stageConfig?.key || newStageName || "")
          .trim()
          .toUpperCase()
          .replace(/[\s-]+/g, "_");
        const mappedKey = STAGE_KEY_TO_WHATSAPP_KEY[targetKey] || targetKey;
        const candidateKeys = Array.from(
          new Set(
            [
              targetKey,
              mappedKey,
              `lead_stage_${targetKey.toLowerCase()}`,
              `lead_stage_${mappedKey.toLowerCase()}`,
            ].filter(Boolean),
          ),
        );

        targetMetaTemplate = await this.prisma.metaTemplate
          .findFirst({
            where: {
              deletedAt: null,
              isLocalActive: true,
              status: "APPROVED",
              AND: [
                {
                  OR: [
                    { key: { in: candidateKeys } },
                    {
                      templateName: {
                        in: candidateKeys.map((k) => k.toLowerCase()),
                      },
                    },
                    { name: { in: candidateKeys } },
                  ],
                },
                tenantLeadStageScope(customerId),
              ],
            },
            orderBy: [{ customerId: "desc" }, { updatedAt: "desc" }],
          })
          .catch(() => null);
      }

      const normNewStage = canonicalLeadStageToken(newStageName);
      const normNewStageKey = canonicalLeadStageToken(stageConfig?.key);
      const targetStageKey = normNewStageKey || normNewStage;
      const stageKey =
        STAGE_KEY_TO_WHATSAPP_KEY[targetStageKey] ||
        STAGE_KEY_TO_WHATSAPP_KEY[normNewStage] ||
        targetStageKey;

      const hasInMemoryFallback =
        eventType !== "LEAD_STAGE_CHANGED" &&
        typeof this.whatsappService?.getStageTemplate === "function" &&
        Boolean(
          this.whatsappService.getStageTemplate(stageKey) ||
          this.whatsappService.getStageTemplate(normNewStage),
        );

      const hasConfiguredTemplate = Boolean(
        targetMetaTemplate ||
        customMessage ||
        templateName ||
        hasInMemoryFallback,
      );

      this.logger.log(
        `[WHATSAPP_TEMPLATE] leadId=${lead.id} stageId=${stageConfig?.id || effectiveStageId || "N/A"} stageKey=${stageKey} templateId=${targetMetaTemplate?.id || "N/A"} templateName=${targetMetaTemplate?.templateName || targetMetaTemplate?.name || (hasInMemoryFallback ? stageKey : "N/A")} found=${hasConfiguredTemplate}`,
      );

      if (!hasConfiguredTemplate) {
        const skipMsg = `No WhatsApp template configured for stage: ${stageConfig?.name || newStageName}`;
        this.logger.warn(`[WHATSAPP_AUTOMATION] ${skipMsg}`);
        await this.leadRepository
          .logTimeline(
            lead.id,
            eventType === "LEAD_CREATED"
              ? "LEAD_CREATED_WHATSAPP"
              : "STAGE_CHANGE_WHATSAPP",
            `Automatic stage WhatsApp skipped: ${skipMsg}`,
            {
              eventType,
              previousStage: previousStageName,
              newStage: newStageName,
              stageId: stageConfig?.id || effectiveStageId || null,
              status: "SKIPPED",
              reason: "NO_TEMPLATE_CONFIGURED",
              errorMessage: skipMsg,
            },
          )
          .catch(() => null);
        return {
          sent: false,
          status: "SKIPPED",
          recipient: maskPhone(phone),
          messageId: null,
          error: skipMsg,
          message: skipMsg,
        };
      }

      // 3. Persistent idempotency for this stage transition
      const idempotencyKey = buildStageAutomationIdempotencyKey({
        customerId,
        leadId: lead.id,
        channel: "WHATSAPP",
        previousStageId,
        nextStageId: effectiveStageId,
        templateId:
          targetMetaTemplate?.id || stageConfig?.whatsappTemplateId || null,
      });

      if (this.stageWhatsappDeliveryService && existingDeliveryId) {
        deliveryRow = await this.stageWhatsappDeliveryService.findForLead(
          Number(customerId),
          Number(lead.id),
          existingDeliveryId,
        );
      } else if (
        this.stageWhatsappDeliveryService &&
        eventType !== "MANUAL_SEND"
      ) {
        const existing =
          await this.stageWhatsappDeliveryService.findByIdempotency(
            idempotencyKey,
          );
        if (
          await this.stageWhatsappDeliveryService.shouldSkipDuplicate(existing)
        ) {
          this.logger.log(
            `[WHATSAPP] Idempotent skip for lead #${lead.id} key=${idempotencyKey} status=${existing?.status}`,
          );
          return {
            sent: ["SENT", "DELIVERED", "READ"].includes(
              String(existing?.status || "").toUpperCase(),
            ),
            status: existing?.status === "FAILED" ? "FAILED" : "SKIPPED",
            recipient: maskPhone(phone),
            messageId: existing?.metaMessageId || null,
            error: existing?.error || null,
            message: "Duplicate stage transition WhatsApp already recorded",
          };
        }
        deliveryRow = await this.stageWhatsappDeliveryService.upsertQueued({
          customerId: Number(customerId),
          leadId: Number(lead.id),
          userId: userId ? Number(userId) : null,
          previousStageId: previousStageId ?? null,
          newStageId: effectiveStageId ?? null,
          previousStage: previousStageName,
          newStage: newStageName,
          metaTemplateId: targetMetaTemplate?.id ?? null,
          templateName:
            targetMetaTemplate?.name ||
            targetMetaTemplate?.templateName ||
            null,
          recipientPhone: maskPhone(phone),
          triggerSource: eventType,
          idempotencyKey,
          variableMapping:
            (stageConfig?.whatsappVariableMapping as Record<string, unknown>) ||
            null,
        });
        await this.stageWhatsappDeliveryService.markProcessing(deliveryRow.id);
      }

      // 4. Verify WhatsApp Integration is configured and enabled in Settings
      let isIntegrationConfigured = true;
      let isIntegrationEnabled = true;
      let configWarning: string | null = null;

      if (
        this.whatsappService &&
        typeof (this.whatsappService as any).getWhatsAppStatus === "function"
      ) {
        try {
          const waStatus = await (
            this.whatsappService as any
          ).getWhatsAppStatus();
          if (waStatus) {
            if (!waStatus.isConfigured) {
              isIntegrationConfigured = false;
              configWarning =
                "WhatsApp Integration is not configured in Settings → Integrations";
            } else if (waStatus.isEnabled === false) {
              isIntegrationEnabled = false;
              configWarning =
                "WhatsApp Integration is disabled in Settings → Integrations";
            }
          }
        } catch {
          // Proceed to send which handles individual errors
        }
      }

      if (!isIntegrationConfigured || !isIntegrationEnabled) {
        this.logger.warn(
          `[LEAD_STAGE_WHATSAPP] WhatsApp integration warning: ${configWarning}`,
        );
        this.logger.error(
          `[WHATSAPP_SEND_FAILED] leadId=${lead.id} httpStatus=400 metaErrorCode=INTEGRATION_NOT_CONFIGURED metaErrorMessage="${configWarning}"`,
        );
        await this.leadRepository
          .logTimeline(
            lead.id,
            eventType === "LEAD_CREATED"
              ? "LEAD_CREATED_WHATSAPP"
              : "STAGE_CHANGE_WHATSAPP",
            `Automatic stage WhatsApp failed: ${configWarning}`,
            {
              eventType,
              previousStage: previousStageName,
              newStage: newStageName,
              recipientPhone: maskPhone(phone),
              status: "FAILED",
              errorMessage: configWarning,
            },
          )
          .catch(() => null);

        return {
          sent: false,
          status: "FAILED",
          recipient: maskPhone(phone),
          messageId: null,
          error: configWarning,
          message:
            configWarning || "WhatsApp integration not configured or disabled",
          stageProviderOutcome: "DEFINITE_REJECTION",
        };
      }

      // 5. Dispatch message via sendLeadWhatsApp
      const sendRes = await this.sendLeadWhatsApp(
        customerId,
        lead.id,
        userId,
        {
          message: customMessage,
          templateName,
          stageName: stageConfig?.name || newStageName,
          stageId: stageConfig?.id || effectiveStageId,
          whatsappTemplateId: targetMetaTemplate?.id || resolvedTplId,
          eventType,
        },
        lead,
      );

      const isSent = Boolean(sendRes && sendRes.success && !sendRes.skipped);
      const notifStatus: "SENT" | "FAILED" | "SKIPPED" = isSent
        ? "SENT"
        : sendRes?.skipped
          ? "SKIPPED"
          : "FAILED";

      if (
        !deferDeliveryResult &&
        deliveryRow?.id &&
        this.stageWhatsappDeliveryService
      ) {
        await this.stageWhatsappDeliveryService.markResult(deliveryRow.id, {
          status: notifStatus,
          metaMessageId: sendRes?.messageId || null,
          error: isSent
            ? null
            : sendRes?.reason ||
              (sendRes as any)?.error ||
              sendRes?.message ||
              null,
          stageProviderOutcome: (sendRes as any)?.stageProviderOutcome,
        });
      }

      return {
        sent: isSent,
        status: notifStatus,
        recipient: maskPhone(phone),
        messageId: sendRes?.messageId || null,
        error: isSent
          ? null
          : sendRes?.reason ||
            (sendRes as any)?.error ||
            sendRes?.message ||
            null,
        errorCode: isSent
          ? null
          : sendRes?.errorCode || sendRes?.reason || null,
        message:
          sendRes?.message ||
          (isSent
            ? "Customer WhatsApp message sent successfully"
            : "WhatsApp delivery failed"),
        details: (sendRes as any)?.details || null,
        stageProviderOutcome: (sendRes as any)?.stageProviderOutcome,
      };
    } catch (err: any) {
      this.logger.error(
        `[WHATSAPP] Failed to send lead ${eventType} WhatsApp: ${err?.message}`,
      );
      if (
        !deferDeliveryResult &&
        deliveryRow?.id &&
        this.stageWhatsappDeliveryService
      ) {
        await this.stageWhatsappDeliveryService
          .markResult(deliveryRow.id, {
            status: "FAILED",
            error: err?.message || "WhatsApp delivery failed",
            stageProviderOutcome: "AMBIGUOUS",
          })
          .catch(() => null);
      }
      return {
        sent: false,
        status: "FAILED",
        recipient: lead?.phone ? maskPhone(String(lead.phone)) : null,
        messageId: null,
        error: err?.message || "WhatsApp delivery failed",
        stageProviderOutcome: "AMBIGUOUS",
        message: err?.message || "WhatsApp delivery failed",
      };
    }
  }

  async addImage(
    customerId: number | string,
    leadId: number | string,
    file?: Express.Multer.File,
    dto?: AddLeadImageDto,
    user?: any,
  ) {
    const lead = await this.getLeadById(customerId, leadId, user);
    let imageUrl = dto?.url ? String(dto.url).trim() : undefined;
    let imageKey = dto?.key ? String(dto.key).trim() : undefined;
    const caption = dto?.caption ? String(dto.caption).trim() : undefined;

    if (file) {
      if (this.s3Service) {
        try {
          const res = await this.s3Service.uploadFile(
            file,
            `leads/${customerId}/${lead.id}`,
          );
          imageUrl = res.imageUrl;
          imageKey = res.imageKey;
        } catch (err: any) {
          this.logger.warn(`[LEAD_IMAGE_S3_FAILED] ${err?.message}`);
          throw new BadRequestException(
            "The image could not be stored. Check the file and try again.",
          );
        }
      } else {
        throw new BadRequestException("Image storage is not configured.");
      }
    }

    if (!imageUrl) {
      throw new BadRequestException(
        "Image file or valid image URL is required",
      );
    }

    const image = await this.leadRepository.addImage(Number(lead.id), {
      url: imageUrl,
      key: imageKey,
      caption,
      isPrimary: dto?.isPrimary,
    });

    await this.leadRepository.logTimeline(
      lead.id,
      "IMAGE_ADDED",
      caption ? `Lead photo uploaded: ${caption}` : "New lead photo uploaded",
    );

    if (image && this.s3Service?.getPresignedUrl) {
      const signed = await this.signLeadMediaRef(
        image.key || image.url,
        image.url,
      );
      if (signed) (image as any).url = signed;
    }

    return image;
  }

  async getLeadImages(customerId: number | string, leadId: number | string) {
    const lead = await this.getLeadById(customerId, leadId);
    const images = await this.leadRepository.findImagesByLeadId(
      Number(lead.id),
    );
    if (Array.isArray(images) && this.s3Service?.getPresignedUrl) {
      return Promise.all(
        images.map(async (img: any) => {
          const signed = await this.signLeadMediaRef(img.key || img.url, img.url);
          return { ...img, url: signed || img.url };
        }),
      );
    }
    return images;
  }

  async setPrimaryImage(
    customerId: number | string,
    leadId: number | string,
    imageId: number | string,
  ) {
    const lead = await this.getLeadById(customerId, leadId);
    const numImageId = Number(imageId);
    const existing = await this.leadRepository.findImageById(
      Number(lead.id),
      numImageId,
    );
    if (!existing) {
      throw new NotFoundException("Lead image not found");
    }

    const updated = await this.leadRepository.setPrimaryImage(
      Number(lead.id),
      numImageId,
    );

    await this.leadRepository.logTimeline(
      lead.id,
      "PRIMARY_IMAGE_UPDATED",
      "Lead primary photo updated",
    );

    return updated;
  }

  async deleteImage(
    customerId: number | string,
    leadId: number | string,
    imageId: number | string,
  ) {
    const lead = await this.getLeadById(customerId, leadId);
    const numImageId = Number(imageId);
    const existing = await this.leadRepository.findImageById(
      Number(lead.id),
      numImageId,
    );
    if (!existing) {
      throw new NotFoundException("Lead image not found");
    }

    if (existing.key && !existing.key.startsWith("inline-") && this.s3Service) {
      try {
        await this.s3Service.deleteFile(existing.key);
      } catch (err: any) {
        this.logger.warn(
          `Failed to delete S3 file ${existing.key}: ${err?.message}`,
        );
      }
    }

    await this.leadRepository.deleteImage(Number(lead.id), numImageId);

    await this.leadRepository.logTimeline(
      lead.id,
      "IMAGE_DELETED",
      "Lead photo deleted",
    );

    return { success: true, message: "Image deleted successfully" };
  }

  async getStageWhatsappHistory(
    customerId: number | string,
    leadId: number | string,
    user?: any,
  ) {
    await this.getLeadById(customerId, leadId, user);
    if (!this.stageWhatsappDeliveryService) return [];
    return this.stageWhatsappDeliveryService.listForLead(
      Number(customerId),
      Number(leadId),
    );
  }

  async retryStageWhatsappDelivery(
    customerId: number | string,
    leadId: number | string,
    deliveryId: number | string,
    userId?: number | string,
    user?: any,
  ) {
    const lead = await this.getLeadById(customerId, leadId, user);
    if (!this.stageWhatsappDeliveryService) {
      throw new BadRequestException(
        "Stage WhatsApp delivery tracking is not available.",
      );
    }
    const row = await this.stageWhatsappDeliveryService.retry(
      Number(customerId),
      Number(leadId),
      Number(deliveryId),
    );
    await this.leadRepository.logTimeline(
      lead.id,
      "STAGE_NOTIFICATION_RETRY",
      "WhatsApp notification retry requested",
      {
        channel: "WHATSAPP",
        deliveryId: row.id,
        previousStatus: row.status,
        previousError: row.error,
        attempt: row.attemptCount + 1,
        userId,
      },
    );
    const sendRes = await this.handleLeadStageChangeWhatsappNotification(
      customerId,
      lead,
      row.previousStage || "Previous",
      row.newStage || lead.stage?.name || lead.status || "Updated",
      userId,
      undefined,
      undefined,
      "LEAD_STAGE_CHANGED",
      row.newStageId ?? lead.stageId ?? undefined,
      undefined,
      row.previousStageId ?? undefined,
      row.id,
    );
    const delivery = await this.stageWhatsappDeliveryService.markResult(
      row.id,
      {
        status: sendRes.status,
        metaMessageId: sendRes.messageId,
        error:
          sendRes.error || (sendRes.status !== "SENT" ? sendRes.message : null),
        stageProviderOutcome: sendRes.stageProviderOutcome,
      },
    );
    return { delivery, send: sendRes };
  }

  async getStageEmailHistory(
    customerId: number | string,
    leadId: number | string,
    user?: any,
  ) {
    await this.getLeadById(customerId, leadId, user);
    if (!this.stageEmailDeliveryService) return [];
    return this.stageEmailDeliveryService.listForLead(
      Number(customerId),
      Number(leadId),
    );
  }

  async retryStageEmailDelivery(
    customerId: number | string,
    leadId: number | string,
    deliveryId: number | string,
    userId?: number | string,
    user?: any,
  ) {
    const lead = await this.getLeadById(customerId, leadId, user);
    if (!this.stageEmailDeliveryService) {
      throw new BadRequestException(
        "Stage email delivery tracking is not available.",
      );
    }
    const row = await this.stageEmailDeliveryService.retry(
      Number(customerId),
      Number(leadId),
      Number(deliveryId),
    );
    await this.leadRepository.logTimeline(
      lead.id,
      "STAGE_NOTIFICATION_RETRY",
      "Email notification retry requested",
      {
        channel: "EMAIL",
        deliveryId: row.id,
        previousStatus: row.status,
        previousError: row.error,
        attempt: row.attemptCount + 1,
        userId,
      },
    );
    const sendRes = await this.handleLeadStageChangeNotification(
      customerId,
      lead,
      row.previousStage || "Previous",
      row.newStage || lead.stage?.name || lead.status || "Updated",
      userId,
      undefined,
      undefined,
      undefined,
      "LEAD_STAGE_CHANGED",
      row.newStageId ?? lead.stageId ?? undefined,
      row.previousStageId ?? undefined,
      row.id,
    );
    const delivery = await this.stageEmailDeliveryService.markResult(row.id, {
      status: sendRes.status,
      providerMessageId: sendRes.messageId,
      error:
        sendRes.error || (sendRes.status !== "SENT" ? sendRes.message : null),
      stageProviderOutcome: sendRes.stageProviderOutcome,
    });
    return { delivery, send: sendRes };
  }

  async listTenantPlanProposals(customerId: string, query: any) {
    if (!this.leadPlanProposalService)
      throw new BadRequestException("Plan proposal module is unavailable.");
    return this.leadPlanProposalService.listForTenant(
      Number(customerId),
      query,
    );
  }

  async listMyPlanProposals(customerId: string, userId: number, query: any) {
    if (!this.leadPlanProposalService)
      throw new BadRequestException("Plan proposal module is unavailable.");
    return this.leadPlanProposalService.listForTenant(Number(customerId), {
      ...query,
      status:
        query?.status && query.status !== "ALL" ? query.status : undefined,
      createdById: Number(userId),
    });
  }

  async listAvailableProposalPlans(customerId: string, leadId: string) {
    if (!this.leadPlanProposalService)
      throw new BadRequestException("Plan proposal module is unavailable.");
    return this.leadPlanProposalService.availablePlans(
      Number(customerId),
      Number(leadId),
    );
  }

  async createStandardProposalDraft(
    customerId: string,
    leadId: string,
    userId: string,
    dto: CreateStandardPlanProposalDto,
  ) {
    if (!this.leadPlanProposalService)
      throw new BadRequestException("Plan proposal module is unavailable.");
    return this.leadPlanProposalService.createStandardDraft(
      Number(customerId),
      Number(leadId),
      Number(userId),
      dto,
    );
  }

  async getProposalPdf(customerId: string, leadId: string, proposalId: string) {
    if (!this.leadPlanProposalService)
      throw new BadRequestException("Plan proposal module is unavailable.");
    return this.leadPlanProposalService.pdfForProposal(
      Number(customerId),
      Number(leadId),
      Number(proposalId),
    );
  }

  async listPlanProposals(
    customerId: number | string,
    leadId: number | string,
  ) {
    if (!this.leadPlanProposalService)
      throw new BadRequestException("Plan proposal module is unavailable.");
    return this.leadPlanProposalService.listForLead(
      Number(customerId),
      Number(leadId),
    );
  }

  async setPlanProposalPreference(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: SetPlanPreferenceDto,
  ) {
    if (!this.leadPlanProposalService)
      throw new BadRequestException("Plan proposal module is unavailable.");
    return this.leadPlanProposalService.setPreference(
      Number(customerId),
      Number(leadId),
      Number(userId),
      dto,
    );
  }

  async previewDefaultPlanProposal(
    customerId: number | string,
    leadId: number | string,
  ) {
    if (!this.leadPlanProposalService)
      throw new BadRequestException("Plan proposal module is unavailable.");
    return this.leadPlanProposalService.previewDefault(
      Number(customerId),
      Number(leadId),
    );
  }

  async sendDefaultPlanProposal(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
  ) {
    if (!this.leadPlanProposalService)
      throw new BadRequestException("Plan proposal module is unavailable.");
    return this.leadPlanProposalService.sendDefaultPlan(
      Number(customerId),
      Number(leadId),
      Number(userId),
    );
  }

  async createCustomPlanProposal(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: CreateCustomPlanProposalDto,
  ) {
    if (!this.leadPlanProposalService)
      throw new BadRequestException("Plan proposal module is unavailable.");
    return this.leadPlanProposalService.createCustomProposal(
      Number(customerId),
      Number(leadId),
      Number(userId),
      dto,
    );
  }

  async sendPlanProposalDraft(
    customerId: number | string,
    leadId: number | string,
    proposalId: number | string,
    userId: number | string,
  ) {
    if (!this.leadPlanProposalService)
      throw new BadRequestException("Plan proposal module is unavailable.");
    const result = await this.leadPlanProposalService.sendDraft(
      Number(customerId),
      Number(leadId),
      Number(proposalId),
      Number(userId),
    );
    await this.getLeadById(customerId, leadId);
    return result;
  }

  async resendPlanProposal(
    customerId: number | string,
    leadId: number | string,
    proposalId: number | string,
    userId: number | string,
    dto: ResendPlanProposalDto,
  ) {
    if (!this.leadPlanProposalService)
      throw new BadRequestException("Plan proposal module is unavailable.");
    return this.leadPlanProposalService.resend(
      Number(customerId),
      Number(leadId),
      Number(proposalId),
      Number(userId),
      dto,
    );
  }

  async getCrmDashboard(
    customerId: number | string | undefined,
    filters: {
      fromDate?: string;
      toDate?: string;
      departmentId?: number | null;
      employeeId?: number | null;
      branchId?: number | null;
      leadSource?: string;
      leadStageId?: number | null;
    },
    user?: any,
  ) {
    const parsedCust = Number(customerId);
    const hasCust = !Number.isNaN(parsedCust) && parsedCust > 0;
    const custFilter = hasCust ? { customerId: parsedCust } : {};

    const range = this.financialMetrics
      ? this.financialMetrics.resolveDateBounds(
          filters.fromDate,
          filters.toDate,
        )
      : { start: undefined, end: undefined };
    const dateCond =
      range.start && range.end
        ? { gte: range.start, lte: range.end }
        : range.start
          ? { gte: range.start }
          : range.end
            ? { lte: range.end }
            : undefined;

    const empWhere: any = {
      ...custFilter,
      status: "ACTIVE",
      ...(filters.departmentId ? { departmentId: filters.departmentId } : {}),
      ...(filters.employeeId ? { id: filters.employeeId } : {}),
      ...(filters.branchId ? { officeId: filters.branchId } : {}),
    };
    const scopedEmployees = await this.prisma.employee.findMany({
      where: empWhere,
      select: {
        id: true,
        userId: true,
        firstName: true,
        lastName: true,
        employeeCode: true,
        departmentId: true,
        department: { select: { name: true } },
      },
    });
    const hasOrgScope = Boolean(
      filters.departmentId || filters.employeeId || filters.branchId,
    );
    const userIds = scopedEmployees
      .map((e) => e.userId)
      .filter((id): id is number => Boolean(id));

    const leadWhere: any = {
      ...custFilter,
      deletedAt: null,
      ...(dateCond ? { createdAt: dateCond } : {}),
      ...(filters.leadSource && filters.leadSource !== "ALL"
        ? { source: { equals: filters.leadSource, mode: "insensitive" } }
        : {}),
      ...(filters.leadStageId ? { stageId: filters.leadStageId } : {}),
      ...(hasOrgScope
        ? { assignedToId: { in: userIds.length ? userIds : [-1] } }
        : {}),
    };

    const dealWhere: any = {
      ...custFilter,
      deletedAt: null,
      ...(dateCond ? { createdAt: dateCond } : {}),
      ...(hasOrgScope
        ? { assignedToId: { in: userIds.length ? userIds : [-1] } }
        : {}),
    };

    const [stages, leads, deals, financial] = await Promise.all([
      this.prisma.leadStage.findMany({
        where: { ...custFilter, isActive: true },
        orderBy: { sortOrder: "asc" },
      }),
      this.prisma.lead.findMany({
        where: leadWhere,
        select: {
          id: true,
          status: true,
          stageId: true,
          source: true,
          assignedToId: true,
          createdAt: true,
        },
      }),
      this.prisma.deal.findMany({
        where: dealWhere,
        select: {
          id: true,
          isWon: true,
          isLost: true,
          amount: true,
          assignedToId: true,
        },
      }),
      this.financialMetrics
        ? this.financialMetrics.getFinancialSummary({
            customerId: hasCust ? parsedCust : null,
            fromDate: filters.fromDate,
            toDate: filters.toDate,
          })
        : Promise.resolve(null),
    ]);

    // Count each lead ONCE by its current stage
    const stageCounts = stages.map((st) => ({
      stageId: st.id,
      name: st.name,
      color: st.color || "#123D32",
      sortOrder: st.sortOrder,
      count: 0,
      percentage: 0,
    }));

    const stageById = new Map(stageCounts.map((s) => [s.stageId, s]));
    const stageByToken = new Map(
      stageCounts.map((s) => [canonicalLeadStageToken(s.name), s]),
    );
    let unmatchedCount = 0;

    for (const l of leads) {
      let bucket = l.stageId ? stageById.get(l.stageId) : undefined;
      if (!bucket && l.status) {
        bucket = stageByToken.get(canonicalLeadStageToken(String(l.status)));
      }
      if (bucket) {
        bucket.count += 1;
      } else {
        unmatchedCount += 1;
      }
    }

    const totalLeads = leads.length;
    for (const s of stageCounts) {
      s.percentage =
        totalLeads > 0 ? Math.round((s.count / totalLeads) * 1000) / 10 : 0;
    }

    const wonLeads = leads.filter((l) =>
      ["WON", "CONVERTED"].includes(String(l.status || "").toUpperCase()),
    ).length;
    const lostLeads = leads.filter(
      (l) => String(l.status || "").toUpperCase() === "LOST",
    ).length;
    const activeDeals = deals.filter((d) => !d.isWon && !d.isLost).length;
    const wonDeals = deals.filter((d) => Boolean(d.isWon)).length;

    const sourceMap = new Map<string, number>();
    for (const l of leads) {
      const src = (l.source || "DIRECT").trim().toUpperCase();
      sourceMap.set(src, (sourceMap.get(src) || 0) + 1);
    }

    const employeePerformance = scopedEmployees
      .map((emp) => {
        const empLeads = leads.filter(
          (l) => emp.userId && l.assignedToId === emp.userId,
        );
        const empWonLeads = empLeads.filter((l) =>
          ["WON", "CONVERTED"].includes(String(l.status || "").toUpperCase()),
        ).length;
        const empDeals = deals.filter(
          (d) => emp.userId && d.assignedToId === emp.userId,
        );
        const empWonDeals = empDeals.filter((d) => Boolean(d.isWon));
        return {
          employeeId: emp.id,
          employeeCode: emp.employeeCode,
          name:
            `${emp.firstName || ""} ${emp.lastName || ""}`.trim() || "Employee",
          department: emp.department?.name || "General",
          totalLeads: empLeads.length,
          wonLeads: empWonLeads,
          activeDeals: empDeals.filter((d) => !d.isWon && !d.isLost).length,
          wonDeals: empWonDeals.length,
          dealValue: empWonDeals.reduce(
            (sum, d) => sum + Number(d.amount || 0),
            0,
          ),
          conversionRate:
            empLeads.length > 0
              ? Math.round((empWonLeads / empLeads.length) * 1000) / 10
              : 0,
        };
      })
      .sort((a, b) => b.totalLeads - a.totalLeads);

    return {
      dateRange: { from: filters.fromDate || null, to: filters.toDate || null },
      lastSyncedAt: new Date().toISOString(),
      summary: {
        totalLeads,
        wonLeads,
        lostLeads,
        activeDeals,
        wonDeals,
        totalDeals: deals.length,
        conversionRate:
          totalLeads > 0 ? Math.round((wonLeads / totalLeads) * 1000) / 10 : 0,
        revenueCollected: financial?.totalCollectedAmount ?? 0,
        totalInvoiced: financial?.totalInvoicedAmount ?? 0,
        unmatchedStageLeads: unmatchedCount,
      },
      stages: stageCounts,
      leadsBySource: Array.from(sourceMap.entries()).map(([source, count]) => ({
        source,
        count,
        percentage:
          totalLeads > 0 ? Math.round((count / totalLeads) * 1000) / 10 : 0,
      })),
      employeePerformance,
      employees: scopedEmployees.map((e) => ({
        id: e.id,
        name: `${e.firstName || ""} ${e.lastName || ""}`.trim(),
        departmentId: e.departmentId,
      })),
    };
  }
}
