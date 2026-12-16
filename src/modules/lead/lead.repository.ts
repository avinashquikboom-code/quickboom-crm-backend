import { LeadDeletionActor, markCapturesLeadDeleted } from "../data-capture/lead-deletion-sync.util";
import { createStageOutbox } from "./lead-stage-outbox";
import {
  getBusinessDate,
  getBusinessDayRange,
} from "../../common/utils/timezone.util";
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from "@nestjs/common";
import { ContactExtractor } from "../../common/utils/contact-extractor.util";
import { PhotoLookupCache } from "../data-capture/photo-lookup-cache";
import { PrismaService } from "../../prisma/prisma.service";
import { IntegrationSettingsService } from "../integration-settings/integration-settings.service";
import { TelecallerTargetsService } from "../telecaller-targets/telecaller-targets.service";
import {
  CheckDuplicateDto,
  ConvertLeadDto,
  CreateLeadDto,
  CreateProposalDto,
  FinalCallDto,
  LogFollowUpDto,
  RescheduleFollowUpDto,
  ManageVisitDto,
  RecordPaymentDto,
  StartWorkDto,
  UpdateLeadDto,
  normalizeLeadStatus,
} from "./dto/lead.dto";
import { LeadStatus, Prisma, VisitStatus } from "@prisma/client";
import { isUserSuperAdmin, isUserAdmin } from "../../common/utils/role.util";
import {
  googlePhotoResource,
  isPlaceholderPhoto,
} from "../data-capture/google-photo";
import {
  isLeadAlreadyOnVisitScheduledStage,
  isLeadOnVisitDoneStage,
  shouldMoveLeadToVisitScheduledOnExplicitSchedule,
  visitDoneStageCandidateWhere,
  visitScheduledStageCandidateWhere,
} from "./lead-stage-automation.util";

const SOCIAL_PROFILE_KEYS: Array<[string, string]> = [
  ["instagram", "INSTAGRAM"],
  ["facebook", "FACEBOOK"],
  ["youtube", "YOUTUBE"],
  ["linkedin", "LINKEDIN"],
  ["twitter", "TWITTER"],
  ["tiktok", "TIKTOK"],
  ["pinterest", "PINTEREST"],
  ["whatsapp", "WHATSAPP"],
  ["other", "OTHER"],
];

function normalizeSocialLink(key: string, value: unknown): string {
  const raw = String(value ?? "").trim();
  if (raw.startsWith("@")) {
    const handle = raw.slice(1).replace(/^@+/, "");
    if (!handle) return "";
    const hosts: Record<string, string> = {
      instagram: "https://instagram.com/",
      facebook: "https://facebook.com/",
      linkedin: "https://www.linkedin.com/in/",
      twitter: "https://x.com/",
      x: "https://x.com/",
      youtube: "https://youtube.com/@",
      tiktok: "https://www.tiktok.com/@",
    };
    const prefix = hosts[key.toLowerCase()];
    if (prefix) return safeHttpUrl(`${prefix}${handle}`);
  }
  return safeHttpUrl(raw);
}

function safeHttpUrl(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (
    !raw ||
    raw === "N/A" ||
    raw.toLowerCase() === "null" ||
    raw.toLowerCase() === "undefined"
  )
    return "";
  const withScheme = /^https?:\/\//i.test(raw)
    ? raw
    : /^[\w.-]+\.[a-z]{2,}([/:?#].*)?$/i.test(raw)
      ? `https://${raw}`
      : "";
  if (!withScheme) return "";
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.toString();
  } catch {
    return "";
  }
}

function socialProfileRows(social: Record<string, any>) {
  return SOCIAL_PROFILE_KEYS.flatMap(([key, platform]) => {
    const url = safeHttpUrl(social?.[key]);
    return url ? [{ platform, url }] : [];
  });
}

@Injectable()
export class LeadRepository {
  private readonly logger = new Logger(LeadRepository.name);
  private readonly photoLookups = new PhotoLookupCache();
  private readonly placePhotoLookup = new Map<string, number>();

  constructor(
    private prisma: PrismaService,
    @Optional()
    @Inject(IntegrationSettingsService)
    private integrationSettings?: IntegrationSettingsService,
    @Optional()
    private readonly telecallerTargetsService?: TelecallerTargetsService,
  ) {}

  async create(
    customerId: number | string,
    createdById: number | string,
    dto: CreateLeadDto,
    employeeId?: number | null,
    prismaClient?: any,
  ) {
    const client = prismaClient || this.prisma;
    const numCustomerId = Number(customerId);
    const numCreatedById = Number(createdById);
    const ALL_LEAD_STATUSES: string[] = Object.values(LeadStatus);
    let status: LeadStatus = LeadStatus.NEW;
    let stageId = dto.stageId ? Number(dto.stageId) : undefined;

    if (stageId && client.leadStage) {
      const stage = await client.leadStage.findUnique({
        where: { id: stageId },
      });
      if (stage) {
        const normKey = normalizeLeadStatus(stage.key);
        if (ALL_LEAD_STATUSES.includes(normKey)) {
          status = normKey as LeadStatus;
        } else if (dto.status) {
          const normDto = normalizeLeadStatus(dto.status);
          if (ALL_LEAD_STATUSES.includes(normDto)) {
            status = normDto as LeadStatus;
          }
        }
      }
    } else if (dto.status) {
      const norm = normalizeLeadStatus(dto.status);
      if (ALL_LEAD_STATUSES.includes(norm)) {
        status = norm as LeadStatus;
      }
    }

    if (!stageId && client.leadStage) {
      if (!isNaN(numCustomerId) && numCustomerId > 0) {
        try {
          await this.ensureDefaultStagesForCustomer(numCustomerId);
        } catch (_) {}
      }
      const matchStage = await client.leadStage.findFirst({
        where: {
          key: status,
          deletedAt: null,
          OR: [
            ...(!isNaN(numCustomerId) && numCustomerId > 0
              ? [{ customerId: numCustomerId }]
              : []),
            { customerId: null },
          ],
        },
        orderBy: { customerId: "desc" },
      });
      if (matchStage) stageId = matchStage.id;
    }

    const {
      notes,
      location,
      first_name,
      last_name,
      name,
      full_name,
      mobile,
      mobileNumber,
      phoneNumber,
      phone_number,
      contactNumber,
      user_phone,
      user_phone_number,
      emailAddress,
      email_address,
      user_email,
      postalCode,
      zipCode,
      pinCode,
      pin_code,
      stage: rawStageArg,
      stage_name: rawStageNameArg,
      lead_stage: rawLeadStageArg,
      user_column_data: rawUserColArg,
      column_data: rawColDataArg,
      form_data: rawFormDataArg,
      fields: rawFieldsArg,
      google_key: rawGoogleKeyArg,
      lead_id: rawLeadIdArg,
      place_id: rawPlaceIdArg,
      lead_data: rawLeadDataArg,
      google_lead: rawGoogleLeadArg,
      data: rawNestedDataArg,
      ...leadData
    } = dto as any;
    const resolvedCity = (leadData.city || location || "").trim() || null;
    const rawPin =
      leadData.pincode ?? postalCode ?? zipCode ?? pinCode ?? pin_code;
    const resolvedPincode =
      rawPin &&
      String(rawPin).trim() !== "N/A" &&
      String(rawPin).trim() !== "null"
        ? String(rawPin).trim()
        : null;
    const titleParts =
      typeof leadData.title === "string"
        ? leadData.title.trim().split(/\s+/)
        : [];
    const titleLooksLikeContact =
      titleParts.length > 1 &&
      (leadData.title === name || leadData.title === full_name);
    const rawFirstName =
      leadData.firstName !== undefined &&
      leadData.firstName !== null &&
      String(leadData.firstName).trim()
        ? String(leadData.firstName).trim()
        : titleLooksLikeContact
          ? titleParts[0]
          : "";
    const rawLastName =
      leadData.lastName !== undefined &&
      leadData.lastName !== null &&
      String(leadData.lastName).trim()
        ? String(leadData.lastName).trim()
        : titleLooksLikeContact
          ? titleParts.slice(1).join(" ")
          : "";
    const isFakeName = (s: string) =>
      ["business", "lead", "owner", "unknown", "direct", "prospect"].includes(
        s.toLowerCase(),
      );
    let resolvedFirstName: string | null = isFakeName(rawFirstName)
      ? ""
      : rawFirstName;
    let resolvedLastName: string | null = isFakeName(rawLastName)
      ? ""
      : rawLastName;
    const resolvedPhone = leadData.phone
      ? String(leadData.phone).trim()
      : undefined;
    const resolvedEmail = leadData.email
      ? String(leadData.email).trim().toLowerCase()
      : undefined;

    let resolvedBusinessName =
      (leadData.companyName &&
      leadData.companyName !== "Business Lead" &&
      leadData.companyName !== "Direct Lead" &&
      leadData.companyName !== "New Lead"
        ? leadData.companyName
        : null) ||
      (leadData.businessName &&
      leadData.businessName !== "Business Lead" &&
      leadData.businessName !== "Direct Lead" &&
      leadData.businessName !== "New Lead"
        ? leadData.businessName
        : null) ||
      (typeof leadData.displayName === "object"
        ? leadData.displayName?.text
        : leadData.displayName) ||
      ((dto as any).businessName &&
      (dto as any).businessName !== "Business Lead" &&
      (dto as any).businessName !== "Direct Lead" &&
      (dto as any).businessName !== "New Lead"
        ? (dto as any).businessName
        : null) ||
      ((dto as any).companyName &&
      (dto as any).companyName !== "Business Lead" &&
      (dto as any).companyName !== "Direct Lead" &&
      (dto as any).companyName !== "New Lead"
        ? (dto as any).companyName
        : null) ||
      (typeof (dto as any).displayName === "object"
        ? (dto as any).displayName?.text
        : (dto as any).displayName) ||
      (leadData.title &&
      leadData.title !== "Business Lead" &&
      leadData.title !== "Direct Lead" &&
      leadData.title !== "New Lead"
        ? leadData.title
        : null) ||
      (name &&
      !String(name).startsWith("places/") &&
      name !== "Business Lead" &&
      name !== "Direct Lead" &&
      name !== "New Lead"
        ? name
        : null) ||
      (full_name &&
      !String(full_name).startsWith("places/") &&
      full_name !== "Business Lead" &&
      full_name !== "Direct Lead" &&
      full_name !== "New Lead"
        ? full_name
        : null);

    if (
      !resolvedBusinessName &&
      (leadData.googlePlaceId ||
        leadData.sourceRecordId ||
        leadData.captureRequestId)
    ) {
      try {
        const numSrc = Number(leadData.sourceRecordId);
        let matchPlace: any = null;
        if (
          leadData.googlePlaceId &&
          !leadData.googlePlaceId.startsWith("custom_")
        ) {
          matchPlace = await this.prisma.dataCapturePlace.findFirst({
            where: {
              customerId: numCustomerId,
              googlePlaceId: leadData.googlePlaceId,
              deletedAt: null,
            },
          });
        }
        if (
          !matchPlace &&
          leadData.sourceRecordId &&
          !leadData.sourceRecordId.startsWith("custom_")
        ) {
          matchPlace = await this.prisma.dataCapturePlace.findFirst({
            where: {
              customerId: numCustomerId,
              deletedAt: null,
              OR: [
                ...(!isNaN(numSrc) && numSrc > 0 ? [{ id: numSrc }] : []),
                { googlePlaceId: leadData.sourceRecordId },
                { sourceRecordId: leadData.sourceRecordId },
              ],
            },
          });
        }
        if (!matchPlace && leadData.captureRequestId) {
          const parsedJobId = leadData.captureRequestId.includes("_custom_")
            ? leadData.captureRequestId.split("_custom_")[0]
            : leadData.captureRequestId.match(/^(job-[a-zA-Z0-9_\-]+)/)?.[1] ||
              leadData.captureRequestId;
          const idxMatch = leadData.captureRequestId.match(/_custom_(\d+)/);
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
            matchPlace = jobPlaces[targetIdx] || jobPlaces[0];
          }
        }
        if (
          matchPlace?.businessName &&
          matchPlace.businessName !== "Business Lead" &&
          matchPlace.businessName !== "Direct Lead" &&
          matchPlace.businessName !== "New Lead" &&
          matchPlace.businessName !== "Unnamed Business"
        ) {
          resolvedBusinessName = matchPlace.businessName.trim();
          if (!leadData.sourceRecordId)
            leadData.sourceRecordId =
              matchPlace.sourceRecordId || String(matchPlace.id);
          if (
            !leadData.googlePlaceId &&
            matchPlace.googlePlaceId &&
            !matchPlace.googlePlaceId.startsWith("custom_")
          )
            leadData.googlePlaceId = matchPlace.googlePlaceId;
        }
      } catch (_) {}
    }

    if (
      resolvedFirstName === "Business" &&
      (resolvedLastName === "Lead" ||
        resolvedLastName === "Owner" ||
        resolvedLastName === "Prospect" ||
        !resolvedLastName)
    ) {
      resolvedFirstName = null;
      resolvedLastName = null;
    }
    if (
      resolvedFirstName &&
      resolvedBusinessName &&
      resolvedFirstName.toLowerCase() === resolvedBusinessName.toLowerCase() &&
      resolvedBusinessName !== leadData.title &&
      resolvedBusinessName !== name
    ) {
      resolvedFirstName = null;
    }
    if (
      resolvedLastName &&
      resolvedBusinessName &&
      resolvedLastName.toLowerCase() === resolvedBusinessName.toLowerCase() &&
      resolvedBusinessName !== leadData.title &&
      resolvedBusinessName !== name
    ) {
      resolvedLastName = null;
    }

    const contactPerson =
      resolvedFirstName || resolvedLastName
        ? `${resolvedFirstName || ""} ${resolvedLastName || ""}`.trim()
        : null;
    const validContact =
      contactPerson &&
      contactPerson !== "Business Lead" &&
      contactPerson !== "Business Owner" &&
      contactPerson !== "Unknown Business"
        ? contactPerson
        : null;

    const resolvedTitle =
      (leadData.title &&
      leadData.title !== "Business Lead" &&
      leadData.title !== "Direct Lead" &&
      leadData.title !== "New Lead"
        ? leadData.title
        : null) ||
      resolvedBusinessName ||
      validContact ||
      "";

    const finalCompanyName =
      resolvedBusinessName ||
      (leadData.companyName &&
      leadData.companyName !== "Business Lead" &&
      leadData.companyName !== "Direct Lead" &&
      leadData.companyName !== "New Lead"
        ? leadData.companyName
        : null) ||
      null;

    const createData: any = {
      ...leadData,
      title: resolvedTitle,
      companyName: finalCompanyName,
      city: resolvedCity,
      pincode: resolvedPincode,
      firstName: resolvedFirstName || "",
      lastName: resolvedLastName || "",
      assignedToId:
        dto.assignedToId === null
          ? null
          : dto.assignedToId
            ? Number(dto.assignedToId)
            : employeeId && numCreatedById
              ? numCreatedById
              : numCreatedById || undefined,
      status,
      stageId,
      customerId: numCustomerId,
      createdById: numCreatedById,
      employeeId: employeeId ? Number(employeeId) : undefined,
    };
    delete createData.businessName;
    delete createData.displayName;
    delete createData.placeName;
    delete createData.establishmentName;
    delete createData.organizationName;
    delete createData.formattedName;
    delete createData.name;
    delete createData.full_name;
    if (resolvedPhone) {
      createData.phone = resolvedPhone;
    } else {
      delete createData.phone;
    }
    if (resolvedEmail) {
      createData.email = resolvedEmail;
    } else {
      delete createData.email;
    }

    // Process and sanitize social media
    let resolvedSocialMedia = leadData.socialMedia;
    if (
      typeof resolvedSocialMedia === "string" &&
      resolvedSocialMedia.trim().startsWith("{")
    ) {
      try {
        resolvedSocialMedia = JSON.parse(resolvedSocialMedia);
      } catch (_) {}
    }
    const incomingSocial =
      typeof resolvedSocialMedia === "object" && resolvedSocialMedia !== null
        ? resolvedSocialMedia
        : {};
    const mergedSocial: Record<string, any> = {
      ...incomingSocial,
      ...(leadData.instagram
        ? { instagram: String(leadData.instagram).trim() }
        : {}),
      ...(leadData.facebook
        ? { facebook: String(leadData.facebook).trim() }
        : {}),
      ...(leadData.linkedin
        ? { linkedin: String(leadData.linkedin).trim() }
        : {}),
      ...(leadData.youtube ? { youtube: String(leadData.youtube).trim() } : {}),
      ...(leadData.twitter ? { twitter: String(leadData.twitter).trim() } : {}),
      ...(leadData.x ? { twitter: String(leadData.x).trim() } : {}),
      ...(leadData.tiktok ? { tiktok: String(leadData.tiktok).trim() } : {}),
      ...(leadData.pinterest
        ? { pinterest: String(leadData.pinterest).trim() }
        : {}),
      ...(leadData.whatsapp && safeHttpUrl(leadData.whatsapp)
        ? { whatsapp: String(leadData.whatsapp).trim() }
        : {}),
      ...(leadData.other ? { other: String(leadData.other).trim() } : {}),
      ...(leadData.website ? { website: String(leadData.website).trim() } : {}),
    };
    if (
      typeof resolvedSocialMedia === "string" &&
      resolvedSocialMedia.trim().length > 0 &&
      !resolvedSocialMedia.trim().startsWith("{")
    ) {
      const trimmed = resolvedSocialMedia.trim();
      if (trimmed.includes("instagram.com")) mergedSocial.instagram = trimmed;
      else if (trimmed.includes("facebook.com"))
        mergedSocial.facebook = trimmed;
      else if (trimmed.includes("linkedin.com"))
        mergedSocial.linkedin = trimmed;
      else if (trimmed.includes("youtube.com")) mergedSocial.youtube = trimmed;
      else if (trimmed.includes("twitter.com") || trimmed.includes("x.com"))
        mergedSocial.twitter = trimmed;
      else if (trimmed.includes("tiktok.com")) mergedSocial.tiktok = trimmed;
      else if (trimmed.includes("pinterest.com"))
        mergedSocial.pinterest = trimmed;
      else if (trimmed.includes("wa.me") || trimmed.includes("whatsapp.com"))
        mergedSocial.whatsapp = trimmed;
      else mergedSocial.website = trimmed;
    }
    Object.keys(mergedSocial).forEach((k) => {
      if (k === "website") {
        if (
          !mergedSocial[k] ||
          mergedSocial[k] === "N/A" ||
          mergedSocial[k] === "null"
        )
          delete mergedSocial[k];
        return;
      }
      const safe = safeHttpUrl(mergedSocial[k]);
      if (!safe) delete mergedSocial[k];
      else mergedSocial[k] = safe;
    });

    if (Object.keys(mergedSocial).length > 0) {
      createData.socialMedia = mergedSocial;
    } else {
      delete createData.socialMedia;
    }
    delete createData.instagram;
    delete createData.facebook;
    delete createData.linkedin;
    delete createData.youtube;
    delete createData.twitter;
    delete createData.x;
    delete createData.tiktok;
    delete createData.pinterest;
    delete createData.photos;
    delete createData.googlePhotos;
    delete createData.images;

    // Safe trace logging for Google Discovery import debugging
    if (
      createData.source &&
      (String(createData.source).toUpperCase().includes("GOOGLE") ||
        String(createData.source).toUpperCase().includes("DISCOVERY"))
    ) {
      this.logger.log(
        `[LEAD REPOSITORY TRACE] prisma.lead.create() data:\n` +
          `title: ${createData.title}\n` +
          `companyName: ${createData.companyName}\n` +
          `firstName: ${createData.firstName}\n` +
          `lastName: ${createData.lastName}\n` +
          `phone: ${createData.phone || "N/A"}\n` +
          `email: ${createData.email || "N/A"}\n` +
          `googlePlaceId: ${createData.googlePlaceId || "N/A"}\n` +
          `sourceRecordId: ${createData.sourceRecordId || "N/A"}\n` +
          `captureRequestId: ${createData.captureRequestId || "N/A"}\n` +
          `rating: ${createData.rating ?? "N/A"}\n` +
          `reviewCount: ${createData.reviewCount ?? "N/A"}`,
      );
    }

    const lead = await client.lead.create({
      data: createData,
      include: {
        stage: true,
        assignedTo: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
        createdBy: {
          select: { id: true, firstName: true, lastName: true },
        },
      },
    });

    // Sync social profiles into lead_social_profiles table if present
    if (Object.keys(mergedSocial).length > 0 && client.leadSocialProfile) {
      const spPlatforms = socialProfileRows(mergedSocial);
      if (mergedSocial.website && safeHttpUrl(mergedSocial.website))
        spPlatforms.push({
          platform: "WEBSITE",
          url: safeHttpUrl(mergedSocial.website),
        });

      for (const sp of spPlatforms) {
        try {
          await client.leadSocialProfile.upsert({
            where: {
              leadId_platform: {
                leadId: lead.id,
                platform: sp.platform,
              },
            },
            create: {
              leadId: lead.id,
              platform: sp.platform,
              url: sp.url,
              source: "USER_PROVIDED",
              verificationStatus: "UNVERIFIED",
              lastCheckedAt: null,
            },
            update: {
              url: sp.url,
              source: "USER_PROVIDED",
              verificationStatus: "UNVERIFIED",
              lastCheckedAt: null,
            },
          });
        } catch (_) {}
      }
    }

    if (notes) {
      await client.leadNote.create({
        data: {
          leadId: lead.id,
          userId: numCreatedById,
          content: notes,
        },
      });
    }

    // Record initial status history
    await client.leadStatusHistory.create({
      data: {
        leadId: lead.id,
        fromStatus: null,
        toStatus: status,
        toStageId: lead.stageId ?? null,
        changedById: numCreatedById,
        notes: `Lead created via ${dto.source || "WEBSITE"}`,
      },
    });

    if (this.telecallerTargetsService) {
      const creatorEmpId =
        lead.createdByEmployeeId || lead.employeeId || employeeId;
      this.telecallerTargetsService
        .recordActivityEvent({
          customerId: numCustomerId,
          employeeId: creatorEmpId,
          metricKey: "NEW_LEADS_CREATED",
          eventType: "LEAD_CREATED",
          entityType: "Lead",
          entityId: lead.id,
          idempotencyKey: `lead_created:${lead.id}`,
        })
        .catch(() => {});
    }

    return lead;
  }

  private async csvLeadVisibilityWhere(customerId: number, user?: any) {
    if (!user || isUserAdmin(user)) return null;
    let employeeId = user.employee?.id ?? user.employeeId;
    if (!employeeId && user.id) {
      const employee = await this.prisma.employee.findFirst({
        where: { userId: Number(user.id), customerId },
        select: { id: true },
      });
      employeeId = employee?.id;
    }
    return {
      OR: [
        { sourceRecordId: null },
        { sourceRecordId: { not: { startsWith: "csv-import:" } } },
        {
          AND: [
            { sourceRecordId: { startsWith: "csv-import:" } },
            {
              OR: [
                ...(employeeId ? [{ employeeId: Number(employeeId) }] : []),
                ...(user.id ? [{ assignedToId: Number(user.id) }] : []),
              ],
            },
          ],
        },
      ],
    };
  }

  async checkDuplicate(
    customerId: number | string,
    dto: CheckDuplicateDto,
    user?: any,
  ) {
    const numCustomerId = Number(customerId);
    const csvVisibility = await this.csvLeadVisibilityWhere(
      numCustomerId,
      user,
    );
    const placeId = (dto.googlePlaceId || "").trim();
    const normPhone = (dto.phone || "").replace(/\D/g, "");
    const cleanCompany = (dto.companyName || "").toLowerCase().trim();
    const cleanWebsite = (dto.website || "")
      .toLowerCase()
      .trim()
      .replace(/^https?:\/\//, "");
    const cleanEmail = (dto.email || "").toLowerCase().trim();

    if (placeId) {
      const placeMatch = await this.prisma.lead.findFirst({
        where: {
          customerId: numCustomerId,
          googlePlaceId: placeId,
          deletedAt: null,
          ...(csvVisibility ? { AND: [csvVisibility] } : {}),
        },
        select: {
          id: true,
          title: true,
          companyName: true,
          firstName: true,
          lastName: true,
          phone: true,
          website: true,
          googlePlaceId: true,
          status: true,
          createdAt: true,
        },
      });
      if (placeMatch) {
        return {
          isDuplicate: true,
          matchReason: "Google Place ID match",
          existingLead: placeMatch,
        };
      }
    }

    const orClauses: Prisma.LeadWhereInput[] = [];

    if (placeId) {
      orClauses.push({ googlePlaceId: placeId });
    }
    if (normPhone.length >= 10) {
      orClauses.push({ phone: { contains: normPhone.slice(-10) } });
      if (dto.phone && dto.phone.trim()) {
        orClauses.push({ phone: dto.phone.trim() });
      }
    }
    if (cleanEmail.length >= 5 && cleanEmail.includes("@")) {
      orClauses.push({ email: { equals: cleanEmail, mode: "insensitive" } });
    }
    if (cleanWebsite.length >= 4) {
      orClauses.push({
        website: { contains: cleanWebsite, mode: "insensitive" },
      });
    }

    if (orClauses.length === 0) {
      return { isDuplicate: false, matchReason: null, existingLead: null };
    }

    const candidates = await this.prisma.lead.findMany({
      where: {
        customerId: numCustomerId,
        deletedAt: null,
        OR: orClauses,
        ...(csvVisibility ? { AND: [csvVisibility] } : {}),
      },
      take: 20,
      select: {
        id: true,
        title: true,
        companyName: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        website: true,
        googlePlaceId: true,
        status: true,
        createdAt: true,
      },
    });

    for (const lead of candidates) {
      const leadPhone = (lead.phone || "").replace(/\D/g, "");
      const leadWebsite = (lead.website || "")
        .toLowerCase()
        .trim()
        .replace(/^https?:\/\//, "")
        .replace(/\/$/, "");
      const leadEmail = (lead.email || "").toLowerCase().trim();

      const isPlaceMatch = Boolean(
        placeId && lead.googlePlaceId && lead.googlePlaceId === placeId,
      );
      const isPhoneMatch = Boolean(
        normPhone.length >= 10 &&
        leadPhone.length >= 10 &&
        normPhone.slice(-10) === leadPhone.slice(-10),
      );
      const isEmailMatch = Boolean(
        cleanEmail.length >= 5 &&
        cleanEmail.includes("@") &&
        leadEmail &&
        leadEmail === cleanEmail,
      );
      const isWebsiteMatch = Boolean(
        cleanWebsite.length >= 4 &&
        leadWebsite &&
        (leadWebsite === cleanWebsite ||
          leadWebsite.includes(cleanWebsite) ||
          cleanWebsite.includes(leadWebsite)),
      );

      if (isPlaceMatch || isPhoneMatch || isEmailMatch || isWebsiteMatch) {
        return {
          isDuplicate: true,
          matchReason: isPlaceMatch
            ? "Google Place ID match"
            : isPhoneMatch
              ? "Phone number match"
              : isEmailMatch
                ? "Email address match"
                : "Website match",
          existingLead: lead,
        };
      }
    }

    return {
      isDuplicate: false,
      matchReason: null,
      existingLead: null,
    };
  }

  async getSummaryMetrics(customerId: number | string | undefined, user?: any) {
    const numCustomerId = Number(customerId || user?.customerId);
    const isSuperAdmin =
      user?.role === "SUPER_ADMIN" ||
      user?.roleType === "SUPER_ADMIN" ||
      user?.roles?.includes("SUPER_ADMIN") ||
      user?.roles?.includes("Super Administrator") ||
      customerId === undefined;

    const baseWhere: any = { deletedAt: null };
    const isAdmin = isUserAdmin(user);
    if (!isSuperAdmin) {
      if (!isNaN(numCustomerId) && numCustomerId > 0) {
        baseWhere.customerId = numCustomerId;
      } else {
        baseWhere.customerId = 0;
      }
    } else if (!isNaN(numCustomerId) && numCustomerId > 0) {
      baseWhere.customerId = numCustomerId;
    }

    // Employee RBAC Isolation: Non-admin employees only see leads strictly assigned to them via employeeId
    if (user && !isAdmin) {
      let empId = user.employee?.id ?? user.employeeId;
      if (!empId && user.id && this.prisma?.employee?.findFirst) {
        const employee = await this.prisma.employee.findFirst({
          where: { userId: Number(user.id), customerId: numCustomerId },
          select: { id: true },
        });
        empId = employee?.id;
      }
      if (empId) {
        // Strict: only leads where employeeId = this employee's record ID
        baseWhere.employeeId = Number(empId);
      } else {
        // Employee user but no employee record found — return nothing (safety net)
        baseWhere.id = -1;
      }
    }

    const [total, newCount, contacted, qualified, converted, lost] =
      await Promise.all([
        this.prisma.lead.count({ where: { ...baseWhere } }),
        this.prisma.lead.count({ where: { ...baseWhere, status: "NEW" } }),
        this.prisma.lead.count({
          where: { ...baseWhere, status: "CONTACTED" },
        }),
        this.prisma.lead.count({
          where: { ...baseWhere, status: "QUALIFIED" },
        }),
        this.prisma.lead.count({
          where: {
            ...baseWhere,
            status: { in: [LeadStatus.CONVERTED, LeadStatus.WON] },
          },
        }),
        this.prisma.lead.count({ where: { ...baseWhere, status: "LOST" } }),
      ]);

    let stages: Array<{
      id: number;
      name: string;
      color: string | null;
      sortOrder: number;
      count: number;
    }> = [];
    if (
      typeof this.prisma.lead?.groupBy === "function" &&
      typeof this.prisma.leadStage?.findMany === "function"
    ) {
      try {
        const grouped = await this.prisma.lead.groupBy({
          by: ["stageId"],
          where: baseWhere,
          _count: { _all: true },
        });
        const orderBy = [{ sortOrder: "asc" as const }, { id: "asc" as const }];
        let stageRows = baseWhere.customerId
          ? await this.prisma.leadStage.findMany({
              where: {
                customerId: baseWhere.customerId,
                deletedAt: null,
                isActive: true,
              },
              orderBy,
            })
          : [];
        if (!stageRows.length) {
          stageRows = await this.prisma.leadStage.findMany({
            where: { customerId: null, deletedAt: null, isActive: true },
            orderBy,
          });
        }
        stages = stageRows.map((stage: any) => ({
          id: stage.id,
          name: stage.name,
          color: stage.color || null,
          sortOrder: stage.sortOrder,
          count: Number(
            grouped.find((row: any) => row.stageId === stage.id)?._count
              ?._all || 0,
          ),
        }));
      } catch {
        stages = [];
      }
    }

    return {
      total,
      new: newCount,
      contacted,
      qualified,
      converted,
      lost,
      stages,
    };
  }

  async convertLead(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: ConvertLeadDto,
  ) {
    const numCustomerId = Number(customerId);
    const numLeadId = Number(leadId);
    const numUserId = Number(userId);

    const lead = await this.prisma.lead.findFirst({
      where: { id: numLeadId, customerId: numCustomerId, deletedAt: null },
    });

    if (!lead) {
      throw new Error(`Lead with ID ${leadId} not found`);
    }

    if (
      lead.status === LeadStatus.CONVERTED ||
      lead.status === LeadStatus.WON
    ) {
      return {
        alreadyConverted: true,
        message: "Lead is already converted",
        lead,
      };
    }

    const companyName = (
      dto.companyName ||
      lead.companyName ||
      lead.title ||
      "Client Company"
    ).trim();

    // 1. Find or create Company
    let company = await this.prisma.company.findFirst({
      where: {
        customerId: numCustomerId,
        name: { equals: companyName, mode: "insensitive" },
        deletedAt: null,
      },
    });

    if (!company) {
      company = await this.prisma.company.create({
        data: {
          customerId: numCustomerId,
          name: companyName,
          domain: lead.website
            ? lead.website.replace(/^https?:\/\//, "")
            : undefined,
          phone: lead.phone,
          email: lead.email,
          address: lead.address,
          city: lead.city,
          country: lead.country,
        },
      });
    }

    // 2. Find or create Contact
    let contact = await this.prisma.contact.findFirst({
      where: {
        customerId: numCustomerId,
        OR: [
          lead.email ? { email: lead.email } : undefined,
          lead.phone ? { phone: lead.phone } : undefined,
        ].filter(Boolean) as any,
        deletedAt: null,
      },
    });

    if (!contact) {
      contact = await this.prisma.contact.create({
        data: {
          customerId: numCustomerId,
          companyId: company.id,
          firstName: lead.firstName || "Primary",
          lastName: lead.lastName || "Contact",
          email: lead.email,
          phone: lead.phone,
          type: "CUSTOMER",
          notes: `Converted from Lead #${lead.id} (${lead.title})`,
        },
      });
    }

    // 3. Create Deal in Default Pipeline
    let pipeline: any = await this.prisma.pipeline.findFirst({
      where: { customerId: numCustomerId, deletedAt: null },
      include: { stages: { orderBy: { order: "asc" } } },
    });

    if (!pipeline) {
      pipeline = await this.prisma.pipeline.create({
        data: {
          customerId: numCustomerId,
          name: "Sales Pipeline",
          stages: {
            create: [
              { name: "New", order: 1, probability: 10 },
              { name: "Contacted", order: 2, probability: 20 },
              { name: "Qualified", order: 3, probability: 30 },
              { name: "Proposal", order: 4, probability: 50 },
              { name: "Negotiation", order: 5, probability: 70 },
              { name: "Final Call", order: 6, probability: 85 },
              { name: "Won", order: 7, probability: 100 },
              { name: "Lost", order: 8, probability: 0 },
            ],
          },
        },
        include: { stages: { orderBy: { order: "asc" } } },
      });
    }

    const defaultStageId = pipeline.stages[0]?.id;
    const dealTitle = (
      dto.dealTitle || `${companyName} - Enterprise Deal`
    ).trim();
    const dealValue =
      dto.dealValue !== undefined ? Number(dto.dealValue) : lead.value || 0;

    let deal: any = null;
    if (defaultStageId) {
      deal = await this.prisma.deal.create({
        data: {
          customerId: numCustomerId,
          pipelineId: pipeline.id,
          stageId: defaultStageId,
          companyId: company.id,
          contactId: contact.id,
          title: dealTitle,
          amount: dealValue,
          probability: 75,
          leadId: numLeadId,
        },
      });
    }

    // 4. Update Lead to CONVERTED
    const updatedLead = await this.prisma.lead.update({
      where: { id: numLeadId },
      data: {
        status: LeadStatus.CONVERTED,
        convertedAt: new Date(),
        convertedToCompanyId: company.id,
        convertedToContactId: contact.id,
        convertedToDealId: deal ? deal.id : undefined,
      },
    });

    // 5. Log status history & timeline
    await this.prisma.leadStatusHistory.create({
      data: {
        leadId: numLeadId,
        fromStatus: lead.status,
        toStatus: LeadStatus.CONVERTED,
        changedById: numUserId,
        notes:
          dto.notes ||
          `Lead successfully converted to Customer/Company "${company.name}" (Deal: "${dealTitle}" - ₹${dealValue.toLocaleString("en-IN")})`,
      },
    });

    await this.logTimeline(
      numLeadId,
      "LEAD_CONVERTED",
      `Lead converted to Customer Account "${company.name}" & Deal "${dealTitle}"`,
      {
        companyId: company.id,
        companyName: company.name,
        contactId: contact.id,
        dealId: deal?.id,
        dealValue,
        notes: dto.notes,
      },
    );

    return {
      success: true,
      message: "Lead converted successfully.",
      lead: updatedLead,
      company,
      contact,
      deal,
    };
  }

  private async latestAssignedVisitLeadIds(
    customerId: number,
    employeeId: number,
  ) {
    if (typeof this.prisma.$queryRaw === "function") {
      try {
        const rows = await this.prisma.$queryRaw<Array<{ leadId: number }>>`
          SELECT latest."leadId" AS "leadId"
          FROM (
            SELECT DISTINCT ON ("leadId") "leadId", "employeeId", status
            FROM "Visit"
            WHERE "customerId" = ${customerId} AND "leadId" IS NOT NULL
            ORDER BY "leadId", "createdAt" DESC, "id" DESC
          ) AS latest
          WHERE latest."employeeId" = ${employeeId}
            AND latest.status::text IN ('SCHEDULED', 'IN_PROGRESS')
        `;
        return rows
          .map((row) => Number(row.leadId))
          .filter((id) => Number.isInteger(id) && id > 0);
      } catch (error: any) {
        this.logger.warn(
          `Visitor lead lookup used the Prisma fallback: ${error?.message || error}`,
        );
      }
    }
    const visits = await this.prisma.visit.findMany({
      where: { customerId, leadId: { not: null } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      distinct: ["leadId"],
      select: { leadId: true, employeeId: true, status: true },
    });
    return visits
      .filter(
        (visit) =>
          visit.employeeId === employeeId &&
          ["SCHEDULED", "IN_PROGRESS"].includes(visit.status),
      )
      .map((visit) => visit.leadId)
      .filter((id): id is number => id != null);
  }

  async findAll(
    customerId: number | string | undefined,
    options: {
      page?: number;
      limit?: number;
      search?: string;
      status?: string;
      stageId?: string | number;
      stageKey?: string;
      assignedToId?: string | number;
      employeeIds?: string;
      departmentId?: string;
      createdFrom?: string;
      priority?: string;
      source?: string;
      category?: string;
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
    const numCustomerId = Number(customerId ?? user?.customerId);
    const isSuperAdmin = isUserSuperAdmin(user);
    const isAdmin = isUserAdmin(user);

    const page = Math.max(Number(options.page) || 1, 1);
    const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 100);
    const skip = (page - 1) * limit;

    const where: any = {
      deletedAt: null,
      customer: { deletedAt: null, isActive: true },
    };

    if (!isSuperAdmin) {
      if (!isNaN(numCustomerId) && numCustomerId > 0) {
        where.customerId = numCustomerId;
      } else {
        where.customerId = 0;
      }
    } else if (!isNaN(numCustomerId) && numCustomerId > 0) {
      where.customerId = numCustomerId;
    }

    const andConditions: any[] = [];

    // CSV imports are owner-only for employees, regardless of legacy access
    // paths such as record creator or visit history.
    if (user && !isAdmin) {
      let csvEmployeeId = user.employee?.id ?? user.employeeId;
      if (!csvEmployeeId && user.id && this.prisma) {
        const employee = await this.prisma.employee.findFirst({
          where: { userId: Number(user.id), customerId: numCustomerId },
          select: { id: true },
        });
        csvEmployeeId = employee?.id;
      }
      andConditions.push({
        OR: [
          { sourceRecordId: null },
          { sourceRecordId: { not: { startsWith: "csv-import:" } } },
          {
            AND: [
              { sourceRecordId: { startsWith: "csv-import:" } },
              {
                OR: [
                  ...(csvEmployeeId
                    ? [{ employeeId: Number(csvEmployeeId) }]
                    : []),
                  ...(user.id ? [{ assignedToId: Number(user.id) }] : []),
                ],
              },
            ],
          },
        ],
      });
    }

    // Employee RBAC Isolation: Non-admin employees only see leads strictly assigned to them via employeeId
    const isVisitor = await this.isVisitorUser(user);

    if (isVisitor) {
      const visitor = await this.findAuthenticatedVisitor(numCustomerId, user);
      // Lead ownership and historical assignments do not grant Visitor access.
      // Choose the newest visit before filtering its assignee/status.
      const leadIds = visitor
        ? await this.latestAssignedVisitLeadIds(numCustomerId, visitor.id)
        : [];
      andConditions.push({ id: { in: leadIds.length ? leadIds : [-1] } });
    } else if (user && !isAdmin) {
      // Employee RBAC Isolation: Non-admin employees see leads assigned to them via employeeId/assignedToId,
      // or where a visit was scheduled by this employee.
      let empId = user.employee?.id ?? user.employeeId;
      if (!empId && user.id && this.prisma) {
        const emp = await this.prisma.employee.findFirst({
          where: { userId: user.id },
        });
        if (emp) empId = emp.id;
      }
      this.logger.log(
        `[LEAD_VISIBILITY_DEBUG] findAll authenticatedUserId=${user.id} employeeId=${empId ?? "none"} ` +
          `companyId=${numCustomerId} isVisitor=false filter=employee_scope`,
      );
      if (empId) {
        andConditions.push({
          OR: [
            { employeeId: Number(empId) },
            { assignedToId: Number(empId) },
            ...(user.id
              ? [{ assignedToId: user.id }, { createdById: user.id }]
              : []),
            { visits: { some: { scheduledById: Number(empId) } } },
            ...(user.id
              ? [{ visits: { some: { scheduledById: user.id } } }]
              : []),
          ],
        });
      } else if (user.id) {
        andConditions.push({
          OR: [
            { assignedToId: user.id },
            { visits: { some: { scheduledById: user.id } } },
          ],
        });
      } else {
        // Employee user but no employee record — return nothing
        andConditions.push({ id: -1 });
      }
    }

    const ALL_LEAD_STATUSES: string[] = Object.values(LeadStatus);
    const pipelineFilters: any[] = [];

    const hasStageKeyFilter =
      options.stageKey !== undefined && options.stageKey !== null;
    const requestedStageKeys = String(options.stageKey || "")
      .split(",")
      .map((key) => key.trim().toUpperCase())
      .filter((key) => /^[A-Z0-9_]+$/.test(key));
    if (hasStageKeyFilter) {
      // Resolve by the lead's actual stage key so Super Admin can query
      // customer-scoped stages across workspaces without needing one stage ID.
      if (!requestedStageKeys.length) {
        pipelineFilters.push({ id: -1 });
      } else {
        const stageScope =
          !isSuperAdmin ||
          (Number.isInteger(numCustomerId) && numCustomerId > 0)
            ? { OR: [{ customerId: numCustomerId }, { customerId: null }] }
            : {};
        const matchingStages = await this.prisma.leadStage.findMany({
          where: {
            key: { in: requestedStageKeys },
            deletedAt: null,
            ...stageScope,
          },
          select: { id: true },
        });
        const matchingStageIds = matchingStages.map((stage: any) =>
          Number(stage.id),
        );
        pipelineFilters.push(
          matchingStageIds.length
            ? { stageId: { in: matchingStageIds } }
            : { id: -1 },
        );
      }
    } else {
      const stageId =
        options.stageId && options.stageId !== "ALL"
          ? Number(options.stageId)
          : null;
      const status =
        options.status && options.status.toUpperCase() !== "ALL"
          ? String(options.status).trim()
          : null;
      let stage: any = null;
      if (stageId && Number.isInteger(stageId)) {
        stage = await this.prisma.leadStage.findFirst({
          where: {
            id: stageId,
            deletedAt: null,
            OR: [{ customerId: numCustomerId }, { customerId: null }],
          },
        });
        if (!stage) pipelineFilters.push({ id: -1 });
      } else if (status) {
        const canonical =
          normalizeLeadStatus(status) === "VISIT"
            ? "VISIT_SCHEDULED"
            : normalizeLeadStatus(status);
        stage = await this.prisma.leadStage.findFirst({
          where: {
            deletedAt: null,
            AND: [
              {
                OR: [
                  { key: status },
                  { key: canonical },
                  ...(canonical === "VISIT_SCHEDULED"
                    ? [
                        {
                          key: {
                            in: [
                              "VISIT_SCHEDULED",
                              "VISIT_SCHEDULE",
                              "SCHEDULE_VISIT",
                              "VISIT",
                            ],
                          },
                        },
                        {
                          name: {
                            in: [
                              "Visit Scheduled",
                              "Visit Schedule",
                              "Schedule Visit",
                            ],
                            mode: "insensitive" as const,
                          },
                        },
                      ]
                    : []),
                ],
              },
              { OR: [{ customerId: numCustomerId }, { customerId: null }] },
            ],
          },
          orderBy: { customerId: "desc" },
        });
      }
      if (stage) {
        const canonical = normalizeLeadStatus(stage.key);
        // Explicit stage is authoritative. Legacy status is a fallback only
        // for records with no stageId, never an alternative to another stage.
        pipelineFilters.push({
          OR: [
            { stageId: stage.id },
            ...(ALL_LEAD_STATUSES.includes(canonical)
              ? [{ stageId: null, status: canonical }]
              : []),
          ],
        });
      } else if (!stageId && status) {
        const canonical =
          normalizeLeadStatus(status) === "VISIT"
            ? "VISIT_SCHEDULED"
            : normalizeLeadStatus(status);
        if (ALL_LEAD_STATUSES.includes(canonical))
          pipelineFilters.push({ stageId: null, status: canonical });
        else pipelineFilters.push({ id: -1 });
      }
    }
    const normDateFilter = String(options.dateFilter || "")
      .trim()
      .toLowerCase();
    const isTodayFilter = normDateFilter === "today";
    let historicalRange: { start: Date; end: Date } | null = null;
    if (isTodayFilter) {
      const r = getBusinessDayRange(getBusinessDate(new Date()));
      historicalRange = { start: r.start, end: r.end };
    } else if (normDateFilter === "yesterday") {
      const todayStr = getBusinessDate(new Date());
      const [yy, mm, dd] = todayStr.split("-").map(Number);
      const yest = new Date(Date.UTC(yy, mm - 1, dd - 1));
      const r = getBusinessDayRange(yest.toISOString().slice(0, 10));
      historicalRange = { start: r.start, end: r.end };
    } else if (normDateFilter === "last_week") {
      const todayStr = getBusinessDate(new Date());
      const [yy, mm, dd] = todayStr.split("-").map(Number);
      const startD = new Date(Date.UTC(yy, mm - 1, dd - 7));
      historicalRange = {
        start: getBusinessDayRange(startD.toISOString().slice(0, 10)).start,
        end: getBusinessDayRange(todayStr).end,
      };
    } else if (normDateFilter === "last_month") {
      const todayStr = getBusinessDate(new Date());
      const [yy, mm, dd] = todayStr.split("-").map(Number);
      const startD = new Date(Date.UTC(yy, mm - 1, dd - 30));
      historicalRange = {
        start: getBusinessDayRange(startD.toISOString().slice(0, 10)).start,
        end: getBusinessDayRange(todayStr).end,
      };
    } else if (normDateFilter === "custom" && (options.from || options.to)) {
      const fromStr = options.from
        ? String(options.from).slice(0, 10)
        : getBusinessDate(new Date());
      const toStr = options.to ? String(options.to).slice(0, 10) : fromStr;
      historicalRange = {
        start: getBusinessDayRange(fromStr).start,
        end: getBusinessDayRange(toStr).end,
      };
    }

    if (pipelineFilters.length && (!historicalRange || isTodayFilter)) {
      andConditions.push(...pipelineFilters);
    }

    // Employee IDs and user IDs are different namespaces. Resolve the selected
    // employee records within the workspace before matching legacy user assignments.
    if (options.employeeIds || options.departmentId) {
      const tokens = String(options.employeeIds || "")
        .split(",")
        .filter(Boolean);
      const unassigned = tokens.includes("unassigned");
      const ids = tokens.filter((token) => token !== "unassigned").map(Number);
      if (
        ids.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
        (options.departmentId &&
          (!/^\d+$/.test(options.departmentId) ||
            Number(options.departmentId) <= 0))
      ) {
        throw new BadRequestException("Invalid employee or department filter");
      }
      const employees = await this.prisma.employee.findMany({
        where: {
          customerId: numCustomerId,
          ...(ids.length ? { id: { in: ids } } : {}),
          ...(options.departmentId
            ? { departmentId: Number(options.departmentId) }
            : {}),
        },
        select: { id: true, userId: true },
      });
      const selected = ids.length || options.departmentId ? employees : [];
      const employeeIds = selected.map((employee) => employee.id);
      const userIds = selected.map(
        (employee) => employee.userId || employee.id,
      );
      const matches: any[] = [];
      if (employeeIds.length)
        matches.push(
          { employeeId: { in: employeeIds } },
          { AND: [{ employeeId: null }, { assignedToId: { in: userIds } }] },
        );
      if (unassigned && !options.departmentId)
        matches.push({ employeeId: null, assignedToId: null });
      andConditions.push(matches.length ? { OR: matches } : { id: -1 });
    }

    if (
      options.assignedToId &&
      options.assignedToId !== "ALL" &&
      !isNaN(Number(options.assignedToId))
    ) {
      const assignedId = Number(options.assignedToId);
      andConditions.push({
        OR: [{ assignedToId: assignedId }, { employeeId: assignedId }],
      });
    }

    if (
      options.createdFrom &&
      options.createdFrom.trim() &&
      options.createdFrom.toUpperCase() !== "ALL"
    ) {
      where.createdFrom = options.createdFrom.trim().toUpperCase();
    }

    if (options.priority && options.priority.toUpperCase() !== "ALL") {
      where.priority = options.priority.trim().toUpperCase();
    }

    if (
      options.category &&
      options.category.trim() &&
      options.category.toUpperCase() !== "ALL"
    ) {
      where.category = { equals: options.category.trim(), mode: "insensitive" };
    }

    if (options.source && options.source.toUpperCase() !== "ALL") {
      where.source =
        options.source === "Google Maps"
          ? {
              in: [
                "Google Maps",
                "GOOGLE_PLACES",
                "GOOGLE_DISCOVERY",
                "Google Places",
                "Google Discovery",
              ],
            }
          : options.source.trim();
    }

    if (options.leadId) {
      const id = Number(options.leadId);
      andConditions.push({ id: Number.isInteger(id) && id > 0 ? id : -1 });
    }
    if (options.captureJobId) {
      const captures = await this.prisma.dataCapturePlace.findMany({
        where: {
          customerId: Number(customerId),
          jobId: options.captureJobId,
          deletedAt: null,
          status: "LEAD_CREATED",
          isImported: true,
        },
        select: { importedLeadId: true },
      });
      andConditions.push({
        id: {
          in: captures
            .map((capture) => capture.importedLeadId)
            .filter((id): id is number => id != null),
        },
      });
    }

    if (historicalRange) {
      const { start, end } = historicalRange;
      andConditions.push({
        OR: [
          { createdAt: { gte: start, lte: end } },
          { statusHistory: { some: { createdAt: { gte: start, lte: end } } } },
          { timeline: { some: { createdAt: { gte: start, lte: end } } } },
          { notes: { some: { createdAt: { gte: start, lte: end } } } },
          { visits: { some: { createdAt: { gte: start, lte: end } } } },
        ],
      });
    } else {
      const createdAt: { gte?: Date; lte?: Date } = {};
      if (options.from) {
        const from = new Date(options.from);
        if (!isNaN(from.getTime())) createdAt.gte = from;
      }
      if (options.to) {
        const to = new Date(options.to);
        if (!isNaN(to.getTime())) createdAt.lte = to;
      }
      if (createdAt.gte || createdAt.lte) where.createdAt = createdAt;
    }

    if (options.followUps) {
      // Follow-up calendars are live operational views; archived/inactive customers
      // remain in the database for history but must not contribute calendar entries.
      andConditions.push({
        OR: [
          { nextFollowUpDate: { not: null } },
          { timeline: { some: { action: "FOLLOW_UP_CALL" } } },
        ],
      });
    }

    let authEmployeeId: number | null =
      user?.employee?.id ?? user?.employeeId ?? null;
    if (!authEmployeeId && user?.id && this.prisma?.employee?.findFirst) {
      const emp = await this.prisma.employee.findFirst({
        where: {
          userId: Number(user.id),
          ...(numCustomerId > 0 ? { customerId: numCustomerId } : {}),
        },
        select: { id: true },
      });
      authEmployeeId = emp?.id ?? null;
    }

    if (options.favouritesOnly) {
      andConditions.push({
        favourites: {
          some: {
            customerId: numCustomerId > 0 ? numCustomerId : 0,
            employeeId: authEmployeeId ? Number(authEmployeeId) : -1,
          },
        },
      });
    }

    if (options.search && options.search.trim()) {
      const s = options.search.trim();
      andConditions.push({
        OR: [
          { title: { contains: s, mode: "insensitive" } },
          { firstName: { contains: s, mode: "insensitive" } },
          { lastName: { contains: s, mode: "insensitive" } },
          { email: { contains: s, mode: "insensitive" } },
          { phone: { contains: s, mode: "insensitive" } },
          { companyName: { contains: s, mode: "insensitive" } },
          { city: { contains: s, mode: "insensitive" } },
        ],
      });
    }

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    let data: any[] = [];
    let total = 0;
    const startedAt = Date.now();
    let stageCounts:
      | Array<{ status: string | null; stageId: number | null; count: number }>
      | undefined;
    // Per-stage chip counts computed with the SAME predicate the list uses
    // (keyed by stage ID, plus ALL), so a chip count always equals the rows
    // that stage filter returns.
    let stageCountMap: Record<string, number> | undefined;

    const countWhere: any = {
      ...where,
      AND: andConditions.filter(
        (condition) => !pipelineFilters.includes(condition),
      ),
    };
    if (!countWhere.AND.length) delete countWhere.AND;

    const leadInclude = {
      stage: true,
      assignedTo: {
        select: { id: true, firstName: true, lastName: true, email: true },
      },
      createdBy: { select: { id: true, firstName: true, lastName: true } },
      employee: { select: { id: true, firstName: true, lastName: true } },
      convertedByEmployee: {
        select: { id: true, firstName: true, lastName: true },
      },
      images: {
        select: { url: true, isPrimary: true },
        orderBy: [
          { isPrimary: "desc" as const },
          { createdAt: "desc" as const },
        ],
        take: 4,
      },
      visitPhotos: {
        select: { url: true },
        orderBy: { createdAt: "desc" as const },
        take: 1,
      },
      visits: {
        orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
        take: 1,
        include: {
          employee: { select: { id: true, firstName: true, lastName: true } },
        },
      },
    };
    // id is a tie-breaker so offset pagination never repeats or skips leads
    // that share the same createdAt.
    const leadOrderBy = [
      { createdAt: "desc" as const },
      { id: "desc" as const },
    ];
    const tenantStageWhere = {
      deletedAt: null,
      OR: [{ customerId: numCustomerId }, { customerId: null }],
    };
    const isHistoricalRange = Boolean(historicalRange && !isTodayFilter);
    const filterStageId =
      options.stageId && options.stageId !== "ALL"
        ? Number(options.stageId)
        : null;
    const filterStatus =
      options.status && options.status.toUpperCase() !== "ALL"
        ? normalizeLeadStatus(options.status)
        : null;
    const hasPipelineFilter = Boolean(
      filterStageId || filterStatus || hasStageKeyFilter,
    );

    try {
      if (isHistoricalRange && (hasPipelineFilter || options.includeCounts)) {
        // Historical stage is resolved per lead, so filter and count on a
        // lightweight projection, then load full records for one page only.
        const [rows, allStages] = await Promise.all([
          this.prisma.lead.findMany({
            where,
            select: { id: true, stageId: true, status: true },
            orderBy: leadOrderBy,
          }),
          this.prisma.leadStage.findMany({ where: tenantStageWhere }),
        ]);
        const resolved = await this.resolveHistoricalStages(
          rows,
          historicalRange!.end,
          allStages,
        );
        const matches = hasPipelineFilter
          ? resolved.filter((row) => {
              if (hasStageKeyFilter)
                return requestedStageKeys.includes(
                  String(row.stage?.key || "").toUpperCase(),
                );
              if (filterStageId) return Number(row.stageId) === filterStageId;
              return (
                String(row.stage?.key || row.status || "").toUpperCase() ===
                filterStatus
              );
            })
          : resolved;
        total = matches.length;
        if (options.includeCounts) {
          stageCounts = this.groupStageRows(rows);
          stageCountMap = { ALL: resolved.length };
          for (const stage of allStages) stageCountMap[String(stage.id)] = 0;
          for (const row of resolved) {
            if (row.stageId != null)
              stageCountMap[String(row.stageId)] =
                (stageCountMap[String(row.stageId)] || 0) + 1;
          }
        }
        const pageRows = matches.slice(skip, skip + limit);
        if (pageRows.length) {
          const full = await this.prisma.lead.findMany({
            where: {
              id: { in: pageRows.map((row) => row.id) },
              deletedAt: null,
              ...(where.customerId !== undefined
                ? { customerId: where.customerId }
                : {}),
            },
            include: leadInclude,
          });
          const byId = new Map<number, any>(
            full.map((lead: any) => [Number(lead.id), lead]),
          );
          data = pageRows
            .map((row) => {
              const lead = byId.get(Number(row.id));
              return lead
                ? {
                    ...lead,
                    stageId: row.stageId,
                    status: row.status,
                    stage: row.stage,
                  }
                : null;
            })
            .filter(Boolean);
        }
      } else {
        const wantsCounts = Boolean(
          options.includeCounts &&
          typeof this.prisma.lead.groupBy === "function",
        );
        // List, total and per-stage counts run concurrently instead of serially.
        const [rows, count, grouped] = await Promise.all([
          this.prisma.lead.findMany({
            where,
            skip,
            take: limit,
            orderBy: leadOrderBy,
            include: leadInclude,
          }),
          this.prisma.lead.count({ where }),
          wantsCounts
            ? this.prisma.lead.groupBy({
                by: ["status", "stageId"],
                where: countWhere,
                _count: { _all: true },
              })
            : Promise.resolve(null),
        ]);
        data = rows;
        total = count;
        if (grouped) {
          stageCounts = (grouped as any[]).map((row) => ({
            status: row.status,
            stageId: row.stageId,
            count: row._count._all,
          }));
          // Stage keys are only needed to place legacy leads that have no stageId.
          const countStages = stageCounts.some((row) => row.stageId == null)
            ? await this.prisma.leadStage.findMany({
                where: tenantStageWhere,
                select: { id: true, key: true },
              })
            : [];
          stageCountMap = this.buildStageCountMap(
            stageCounts,
            countStages,
            ALL_LEAD_STATUSES,
          );
        }
        if (isHistoricalRange && data.length > 0) {
          // "All" in a past range: show each lead's stage as it was at range end.
          const allStages = await this.prisma.leadStage.findMany({
            where: tenantStageWhere,
          });
          const resolved = await this.resolveHistoricalStages(
            data,
            historicalRange!.end,
            allStages,
          );
          const byId = new Map<number, any>(
            resolved.map((row) => [Number(row.id), row]),
          );
          data = data.map((lead) => {
            const row = byId.get(Number(lead.id));
            return row
              ? {
                  ...lead,
                  stageId: row.stageId,
                  status: row.status,
                  stage: row.stage,
                }
              : lead;
          });
        }
      }
    } catch (queryErr: any) {
      this.logger.warn(
        `findAll query failed: ${queryErr?.message || queryErr}`,
      );
      throw queryErr;
    }

    // Safe diagnostic log (Section 9)
    this.logger.log(
      `[LEADS_FIND_ALL_DIAGNOSTIC] requestedEmployee=${user?.employee?.id ?? user?.employee?.employeeCode ?? user?.id ?? "N/A"} companyId=${numCustomerId} role=${user?.role ?? "N/A"} isAdmin=${isAdmin} totalResults=${total} page=${page} limit=${limit} historical=${isHistoricalRange} ms=${Date.now() - startedAt}`,
    );

    if (Array.isArray(data) && data.length > 0) {
      await this.resolveMissingLeadBusinessNames(data);
      await this.hydrateLeadContactLinksFromCaptures(data);
      await this.attachPlacePhotos(data, false);
      await this.resolveMissingLeadVisitedAndWonEmployees(data);
      if (options.followUps) await this.attachFollowUpContext(data);

      if (authEmployeeId && this.prisma?.employeeLeadFavourite?.findMany) {
        const leadIds = data
          .map((l: any) => Number(l.id))
          .filter((id: number) => id > 0);
        const favRows = leadIds.length
          ? await this.prisma.employeeLeadFavourite.findMany({
              where: {
                customerId: numCustomerId > 0 ? numCustomerId : undefined,
                employeeId: Number(authEmployeeId),
                leadId: { in: leadIds },
              },
              select: { leadId: true },
            })
          : [];
        const favSet = new Set(favRows.map((r: any) => Number(r.leadId)));
        for (const lead of data) {
          lead.isFavourite = favSet.has(Number(lead.id));
        }
      } else {
        for (const lead of data) {
          lead.isFavourite = false;
        }
      }
    }

    let favouriteCount: number | undefined;
    if (
      options.includeCounts &&
      authEmployeeId &&
      this.prisma?.employeeLeadFavourite?.count
    ) {
      const favCountWhere: any = { ...countWhere };
      delete favCountWhere.AND;
      const baseAnd = Array.isArray(countWhere.AND)
        ? countWhere.AND.filter((c: any) => !c?.favourites)
        : [];
      if (baseAnd.length) favCountWhere.AND = baseAnd;
      favouriteCount = await this.prisma.lead.count({
        where: {
          ...favCountWhere,
          favourites: {
            some: {
              customerId: numCustomerId > 0 ? numCustomerId : 0,
              employeeId: Number(authEmployeeId),
            },
          },
        },
      });
    }

    return {
      data: Array.isArray(data)
        ? data.map((l) => ({
            ...this.enrichLeadRecord(l),
            isFavourite: Boolean(l.isFavourite),
          }))
        : [],
      meta: {
        total: Number(total) || 0,
        page,
        limit,
        totalPages: Math.max(Math.ceil((Number(total) || 0) / limit), 1),
        ...(favouriteCount !== undefined ? { favouriteCount } : {}),
        ...(stageCounts
          ? {
              counts: stageCounts,
              stageCounts: stageCountMap,
              durationMs: Date.now() - startedAt,
            }
          : { durationMs: Date.now() - startedAt }),
      },
    };
  }

  private groupStageRows(
    rows: Array<{ status: string | null; stageId: number | null }>,
  ) {
    const grouped = new Map<
      string,
      { status: string | null; stageId: number | null; count: number }
    >();
    for (const row of rows) {
      const key = `${row.status ?? ""}|${row.stageId ?? ""}`;
      const current = grouped.get(key);
      if (current) current.count += 1;
      else
        grouped.set(key, {
          status: row.status ?? null,
          stageId: row.stageId ?? null,
          count: 1,
        });
    }
    return [...grouped.values()];
  }

  /**
   * Chip counts keyed by stage ID. Mirrors the list predicate exactly:
   * a lead belongs to stage S when stageId = S.id, or when stageId is null
   * and its legacy status equals S's canonical key.
   */
  buildStageCountMap(
    rows: Array<{
      status: string | null;
      stageId: number | null;
      count: number;
    }>,
    stages: Array<{ id: number; key: string }>,
    allStatuses: string[],
  ): Record<string, number> {
    const map: Record<string, number> = { ALL: 0 };
    for (const stage of stages) map[String(stage.id)] = 0;
    const unstagedByStatus = new Map<string, number>();
    for (const row of rows) {
      map.ALL += row.count;
      if (row.stageId != null)
        map[String(row.stageId)] = (map[String(row.stageId)] || 0) + row.count;
      else if (row.status)
        unstagedByStatus.set(
          String(row.status),
          (unstagedByStatus.get(String(row.status)) || 0) + row.count,
        );
    }
    for (const stage of stages) {
      const canonical = normalizeLeadStatus(stage.key);
      if (allStatuses.includes(canonical))
        map[String(stage.id)] += unstagedByStatus.get(canonical) || 0;
    }
    return map;
  }

  /** Each lead's stage as of `end`, from its status history (batched, no N+1). */
  private async resolveHistoricalStages(
    rows: Array<{
      id: number;
      stageId: number | null;
      status: string | null;
      stage?: any;
    }>,
    end: Date,
    allStages: any[],
  ): Promise<
    Array<{
      id: number;
      stageId: number | null;
      status: string | null;
      stage: any;
    }>
  > {
    const stageById = new Map<number, any>(allStages.map((s) => [s.id, s]));
    const stageByKey = new Map<string, any>(
      allStages.map((s) => [String(s.key || "").toUpperCase(), s]),
    );
    const histByLead = new Map<number, any[]>();
    if (rows.length && this.prisma?.leadStatusHistory) {
      const ids = rows.map((row) => row.id);
      for (let i = 0; i < ids.length; i += 5000) {
        const chunk = await this.prisma.leadStatusHistory.findMany({
          where: { leadId: { in: ids.slice(i, i + 5000) } },
          select: {
            leadId: true,
            createdAt: true,
            fromStageId: true,
            toStageId: true,
            fromStatus: true,
            toStatus: true,
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
        for (const h of chunk) {
          if (!histByLead.has(h.leadId)) histByLead.set(h.leadId, []);
          histByLead.get(h.leadId)!.push(h);
        }
      }
    }
    return rows.map((lead) => {
      const list = histByLead.get(lead.id) || [];
      let histStageId: number | null | undefined = lead.stageId;
      let histStatus: string | null = lead.status;
      const beforeOrAtEnd = list.filter((h) => h.createdAt <= end);
      if (beforeOrAtEnd.length > 0) {
        const last = beforeOrAtEnd[beforeOrAtEnd.length - 1];
        histStageId = last.toStageId ?? lead.stageId;
        histStatus = last.toStatus ?? lead.status;
      } else if (list.length > 0) {
        // Only transitions AFTER end: its stage at end was the first transition's origin.
        const firstAfter = list[0];
        histStageId =
          firstAfter.fromStageId ??
          (firstAfter.fromStatus
            ? stageByKey.get(String(firstAfter.fromStatus).toUpperCase())?.id
            : undefined) ??
          lead.stageId;
        histStatus = firstAfter.fromStatus ?? lead.status;
      }
      const resolvedStage =
        (histStageId ? stageById.get(histStageId) : null) ||
        stageByKey.get(String(histStatus || "").toUpperCase()) ||
        lead.stage ||
        null;
      return {
        id: lead.id,
        stageId: resolvedStage?.id ?? histStageId ?? null,
        status: histStatus,
        stage: resolvedStage,
      };
    });
  }

  private photoProxyPath(resource: string): string {
    return `/api/v1/data-capture/photo?ref=${encodeURIComponent(resource)}`;
  }

  private isRealPhotoResource(name: string): boolean {
    return Boolean(googlePhotoResource(name));
  }

  private photoAttributions(item: any): string[] {
    const list = Array.isArray(item?.authorAttributions)
      ? item.authorAttributions
      : [];
    const names: string[] = [];
    for (const author of list) {
      const name = String(author?.displayName || author || "").trim();
      if (name && !names.includes(name)) names.push(name);
    }
    return names;
  }

  private photoList(photosField: any): any[] {
    if (!photosField) return [];
    if (Array.isArray(photosField)) return photosField;
    if (typeof photosField === "string") {
      try {
        return this.photoList(JSON.parse(photosField));
      } catch {
        return [photosField];
      }
    }
    if (typeof photosField !== "object") return [];
    if (
      Array.isArray(photosField.googlePhotos) ||
      Array.isArray(photosField.photos)
    ) {
      return [
        ...this.photoList(photosField.photos),
        ...this.photoList(photosField.googlePhotos),
      ];
    }
    return [photosField];
  }

  private photoProxyUrls(
    photosField: any,
  ): Array<{ url: string; attributions: string[] }> {
    const list = this.photoList(photosField);
    const photos: Array<{ url: string; attributions: string[] }> = [];
    const add = (value: string, attributions: string[] = []) => {
      const raw = value.trim();
      if (!raw || isPlaceholderPhoto(raw)) return;
      const resource = googlePhotoResource(raw);
      let url = "";
      if (resource) url = this.photoProxyPath(resource);
      else if (raw.startsWith("/api/v1/data-capture/photo")) {
        let decoded = raw;
        try {
          decoded = decodeURIComponent(raw);
        } catch {
          decoded = raw;
        }
        if (!isPlaceholderPhoto(decoded)) url = raw;
      } else if (/^https?:\/\/lh3\.googleusercontent\.com\//i.test(raw))
        url = this.photoProxyPath(raw);
      else if (
        /^https?:\/\//i.test(raw) &&
        !raw.includes("places.googleapis.com")
      )
        url = raw;
      else if (raw.startsWith("/uploads/")) url = raw;
      if (url && !photos.some((photo) => photo.url === url))
        photos.push({ url, attributions });
    };
    for (const item of list) {
      if (typeof item === "string") {
        add(item);
        continue;
      }
      const name = String(
        item?.name || item?.photoReference || item?.photo_reference || "",
      );
      const attributions = this.photoAttributions(item);
      if (this.isRealPhotoResource(name)) add(name, attributions);
      else
        add(
          String(
            item?.url ||
              item?.secure_url ||
              item?.photoUrl ||
              item?.imageUrl ||
              "",
          ),
          attributions,
        );
    }
    return photos;
  }

  private usablePhotoUrl(value: unknown): string {
    const url = String(value || "").trim();
    if (!url || isPlaceholderPhoto(url)) return "";
    if (/^https?:\/\//i.test(url) || url.startsWith("/")) return url;
    return "";
  }

  private leadPhotoEntries(
    lead: any,
  ): Array<{ url: string; source: string; attributions: string[] }> {
    const uploaded = (
      Array.isArray(lead?.images)
        ? [...lead.images].sort(
            (a, b) =>
              Number(Boolean(b?.isPrimary)) - Number(Boolean(a?.isPrimary)),
          )
        : []
    )
      .map((image) => this.usablePhotoUrl(image?.url))
      .filter((url) => url)
      .map((url) => ({
        url,
        source: String(url).includes("/data-capture/photo")
          ? "GOOGLE_PLACES"
          : "UPLOAD",
        attributions: [] as string[],
      }));
    const google = (Array.isArray(lead?.placePhotos) ? lead.placePhotos : [])
      .map((photo) => ({
        url: this.usablePhotoUrl(photo?.url),
        attributions: Array.isArray(photo?.attributions)
          ? photo.attributions
          : [],
      }))
      .filter(
        (photo) =>
          photo.url && !uploaded.some((image) => image.url === photo.url),
      )
      .map((photo) => ({
        url: photo.url,
        source: "GOOGLE_PLACES",
        attributions: photo.attributions,
      }));
    const seen = new Set([...uploaded, ...google].map((photo) => photo.url));
    const visits = (Array.isArray(lead?.visitPhotos) ? lead.visitPhotos : [])
      .map((photo) => this.usablePhotoUrl(photo?.url))
      .filter((url) => url && !seen.has(url))
      .map((url) => ({ url, source: "VISIT", attributions: [] as string[] }));
    return [...uploaded, ...google, ...visits];
  }

  private placePhotoJob: Promise<void> | null = null;

  private async attachPlacePhotos(leads: any[], hydrateLive = true) {
    if (
      !leads.length ||
      typeof this.prisma.dataCapturePlace?.findMany !== "function"
    )
      return;
    const ids = leads
      .map((lead) => Number(lead.id))
      .filter((id) => Number.isInteger(id) && id > 0);
    const placeIds = [
      ...new Set(
        leads
          .map((lead) => lead.googlePlaceId)
          .filter((id) => id && !String(id).startsWith("custom_")),
      ),
    ];
    const sourceIds = [
      ...new Set(
        leads
          .map((lead) => Number(lead.sourceRecordId))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    ];
    const or = [
      ...(ids.length ? [{ importedLeadId: { in: ids } }] : []),
      ...(placeIds.length ? [{ googlePlaceId: { in: placeIds } }] : []),
      ...(sourceIds.length ? [{ id: { in: sourceIds } }] : []),
    ];
    if (!or.length) return;
    const customerIds = [
      ...new Set(
        leads
          .map((lead) => Number(lead.customerId))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    ];
    let places: Array<{
      id?: number | null;
      customerId?: number | null;
      importedLeadId?: number | null;
      googlePlaceId?: string | null;
      photos?: unknown;
      rawData?: any;
      createdAt?: Date;
    }> = [];
    try {
      places = await this.prisma.dataCapturePlace.findMany({
        where: {
          deletedAt: null,
          ...(customerIds.length ? { customerId: { in: customerIds } } : {}),
          OR: or,
        },
        select: {
          id: true,
          customerId: true,
          importedLeadId: true,
          googlePlaceId: true,
          photos: true,
          rawData: true,
          createdAt: true,
        },
      });
    } catch (error: any) {
      this.logger.warn(`Lead photo lookup skipped: ${error?.message || error}`);
    }
    for (const lead of leads) {
      const sameCustomer = (place: { customerId?: number | null }) =>
        !lead.customerId ||
        Number(place.customerId) === Number(lead.customerId);
      const owned = places.filter(
        (place) =>
          sameCustomer(place) &&
          Number(place.importedLeadId) === Number(lead.id),
      );
      const samePlace = places.filter(
        (place) =>
          sameCustomer(place) &&
          place.googlePlaceId &&
          place.googlePlaceId === lead.googlePlaceId,
      );
      const sourcePlace = places.filter(
        (place) =>
          sameCustomer(place) &&
          Number(place.id) === Number(lead.sourceRecordId),
      );
      const ranked = [
        ...owned,
        ...samePlace.filter((place) => !owned.includes(place)),
        ...sourcePlace.filter(
          (place) => !owned.includes(place) && !samePlace.includes(place),
        ),
      ];
      const photos = ranked.flatMap((place) =>
        [
          place.photos,
          place.rawData?.photos,
          place.rawData?.googlePhotos,
          place.rawData?.images,
        ].flatMap((field) => this.photoProxyUrls(field)),
      );
      const linked = owned.length
        ? owned
        : sourcePlace.length
          ? sourcePlace
          : samePlace;
      const captureTimes = linked
        .map((place) =>
          new Date(
            place.rawData?.capturedAt ?? place.createdAt ?? NaN,
          ).getTime(),
        )
        .filter(Number.isFinite);
      if (captureTimes.length)
        lead.capturedAt = new Date(Math.max(...captureTimes)).toISOString();
      lead.placePhotos = [
        ...new Map(photos.map((photo) => [photo.url, photo])).values(),
      ];
    }
    if (!hydrateLive) {
      if (!this.placePhotoJob) {
        this.placePhotoJob = this.hydrateMissingPlacePhotos(leads)
          .catch(() => {
            this.logger.warn("[LEAD_IMAGE] photoFetchStatus=failed");
          })
          .finally(() => {
            this.placePhotoJob = null;
          });
      }
      return;
    }
    await this.hydrateMissingPlacePhotos(leads);
    for (const lead of leads) {
      if (
        lead.googlePlaceId &&
        !(Array.isArray(lead.placePhotos) && lead.placePhotos.length) &&
        !(Array.isArray(lead.images) && lead.images.some((image) => image?.url))
      ) {
        this.logger.warn(
          `[LEAD_IMAGE] leadId=${lead.id} placeId=${lead.googlePlaceId} photoAvailable=false`,
        );
        this.logger.warn(
          `[LEAD_IMAGE] id=${lead.id} name=${lead.companyName || lead.title || ""} source=none url=missing`,
        );
      }
    }
  }

  private async hydrateMissingPlacePhotos(leads: any[]) {
    if (!this.integrationSettings) {
      this.logger.warn(
        "[LEAD_IMAGE] photoFetchStatus=skipped reason=maps_not_configured",
      );
      return;
    }
    const now = Date.now();
    const missing = leads
      .filter((lead) => {
        const placeId = String(lead.googlePlaceId || "");
        if (!placeId || placeId.startsWith("custom_")) return false;
        if (Array.isArray(lead.placePhotos) && lead.placePhotos.length)
          return false;
        if (
          Array.isArray(lead.images) &&
          lead.images.some((image) => image?.url)
        )
          return false;
        const checkedAt = this.placePhotoLookup.get(placeId) || 0;
        return now - checkedAt > 6 * 60 * 60 * 1000;
      })
      .slice(0, 6);
    if (!missing.length) return;
    let apiKey = "";
    try {
      const config = await this.integrationSettings.getGoogleMapsConfig();
      if (!config?.isEnabled || !config.apiKey) {
        this.logger.warn(
          "[LEAD_IMAGE] photoFetchStatus=skipped reason=maps_not_configured",
        );
        return;
      }
      apiKey = config.apiKey;
    } catch {
      this.logger.warn(
        "[LEAD_IMAGE] photoFetchStatus=skipped reason=maps_not_configured",
      );
      return;
    }
    await this.fetchPlacePhotos(missing, apiKey, now);
  }

  private async fetchPlacePhotos(leads: any[], apiKey: string, now: number) {
    for (const lead of leads) {
      const placeId = String(lead.googlePlaceId)
        .trim()
        .replace(/^places\//, "");
      try {
        const response = await this.photoLookups.get(
          `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`,
          {
            headers: { "X-Goog-Api-Key": apiKey, "X-Goog-FieldMask": "photos" },
            timeout: 8000,
            validateStatus: () => true,
          },
        );
        if (response.status === 429) {
          this.logger.warn(
            `[LEAD_IMAGE] leadId=${lead.id} placeId=${placeId} photoFetchStatus=quota`,
          );
          break;
        }
        if (response.status >= 400) {
          this.placePhotoLookup.set(placeId, now);
          this.logger.warn(
            `[LEAD_IMAGE] leadId=${lead.id} placeId=${placeId} photoFetchStatus=failed status=${response.status}`,
          );
          continue;
        }
        const photos = this.photoProxyUrls(response.data?.photos).slice(0, 8);
        this.placePhotoLookup.set(placeId, now);
        this.logger.log(
          `[LEAD_IMAGE] leadId=${lead.id} placeId=${placeId} photoAvailable=${photos.length > 0}`,
        );
        this.logger.log(
          `[LEAD_IMAGE] photoFetchStatus=${photos.length ? "success" : "empty"}`,
        );
        if (!photos.length) continue;
        this.logger.log("[LEAD_IMAGE] imageSource=google_places");
        lead.placePhotos = photos;
        await this.persistPlacePhotos(lead, photos);
      } catch {
        this.logger.warn(
          `[LEAD_IMAGE] leadId=${lead.id} placeId=${placeId} photoFetchStatus=failed`,
        );
      }
    }
  }

  private async persistPlacePhotos(
    lead: any,
    photos: Array<{ url: string; attributions: string[] }>,
  ) {
    const placeId = String(lead.googlePlaceId || "");
    const customerId = Number(lead.customerId);
    try {
      if (
        placeId &&
        typeof this.prisma.dataCapturePlace?.updateMany === "function"
      ) {
        await this.prisma.dataCapturePlace.updateMany({
          where: {
            deletedAt: null,
            googlePlaceId: placeId,
            ...(Number.isInteger(customerId) && customerId > 0
              ? { customerId }
              : {}),
          },
          data: { photos },
        });
      }
    } catch {
      this.logger.warn(
        `[LEAD_IMAGE] leadId=${lead.id} photoFetchStatus=save_failed`,
      );
    }
    if (
      typeof this.prisma.leadImage?.findMany !== "function" ||
      typeof this.prisma.leadImage?.create !== "function"
    )
      return;
    try {
      const existing = await this.prisma.leadImage.findMany({
        where: { leadId: Number(lead.id) },
        select: { url: true },
      });
      const saved = new Set(
        (existing || []).map((row: { url?: string }) => row.url),
      );
      for (const photo of photos) {
        if (!photo.url || saved.has(photo.url)) continue;
        await this.prisma.leadImage.create({
          data: {
            leadId: Number(lead.id),
            url: photo.url,
            isPrimary: saved.size === 0,
            caption: photo.attributions[0] || "Google Maps",
          },
        });
        saved.add(photo.url);
      }
    } catch {
      this.logger.warn(
        `[LEAD_IMAGE] leadId=${lead.id} photoFetchStatus=save_failed`,
      );
    }
  }

  private async attachFollowUpContext(leads: any[]) {
    const ids = leads.map((lead) => lead.id).filter((id) => Number(id) > 0);
    if (!ids.length) return;
    const [events, rescheduleEvents, deals] = await Promise.all([
      this.prisma.leadActivityTimeline.findMany({
        where: { leadId: { in: ids }, action: "FOLLOW_UP_CALL" },
        orderBy: { createdAt: "desc" },
      }),
      this.prisma.leadActivityTimeline.findMany({
        where: { leadId: { in: ids }, action: "FOLLOW_UP_RESCHEDULED" },
        orderBy: { createdAt: "desc" },
      }),
      this.prisma.deal.findMany({
        where: {
          deletedAt: null,
          OR: [
            { leadId: { in: ids } },
            {
              id: {
                in: leads
                  .map((lead) => lead.convertedToDealId)
                  .filter((id) => Number(id) > 0),
              },
            },
          ],
        },
        include: { stage: true },
        orderBy: { updatedAt: "desc" },
      }),
    ]);
    const historyMap = new Map<number, any[]>();
    for (const event of events) {
      const metadata =
        event?.metadata &&
        typeof event.metadata === "object" &&
        !Array.isArray(event.metadata)
          ? event.metadata
          : {};
      const list = historyMap.get(event.leadId) || [];
      if (list.length < 8) {
        list.push({
          id: event.id,
          outcome: metadata.outcome || null,
          notes: metadata.notes || event.description,
          createdAt: event.createdAt,
          followUpDate: metadata.nextFollowUpDate || null,
          followUpTime: metadata.nextFollowUpTime || null,
        });
      }
      historyMap.set(event.leadId, list);
    }
    const dealByLead = new Map<number, any>();
    const dealById = new Map<number, any>();
    for (const deal of deals) {
      if (deal.leadId && !dealByLead.has(deal.leadId))
        dealByLead.set(deal.leadId, deal);
      dealById.set(deal.id, deal);
    }
    const rescheduleMap = new Map<number, any[]>();
    for (const ev of rescheduleEvents || []) {
      const md =
        ev?.metadata &&
        typeof ev.metadata === "object" &&
        !Array.isArray(ev.metadata)
          ? (ev.metadata as Record<string, any>)
          : {};
      const list = rescheduleMap.get(ev.leadId) || [];
      if (list.length < 5) {
        list.push({
          timelineId: ev.id,
          createdAt: ev.createdAt,
          previousDate: md.previousDate || null,
          previousTime: md.previousTime || null,
          nextFollowUpDate: md.nextFollowUpDate || null,
          nextFollowUpTime: md.nextFollowUpTime || null,
          reason: md.reason || null,
          emailNotification: md.emailNotification || null,
          whatsappNotification: md.whatsappNotification || null,
        });
      }
      rescheduleMap.set(ev.leadId, list);
    }
    for (const lead of leads) {
      const history = historyMap.get(lead.id) || [];
      const person = `${lead.firstName || ""} ${lead.lastName || ""}`.trim();
      lead.followUpHistory = history;
      lead.latestFollowUp = history[0] || null;
      lead.rescheduleNotifications = rescheduleMap.get(lead.id) || [];
      lead.upcomingFollowUp = lead.nextFollowUpDate
        ? {
            followUpDate: lead.nextFollowUpDate,
            followUpTime: lead.nextFollowUpTime || null,
          }
        : null;
      const deal =
        dealByLead.get(lead.id) || dealById.get(lead.convertedToDealId) || null;
      lead.deal = deal
        ? {
            id: deal.id,
            title: deal.title,
            stage: deal.stage?.name || null,
            amount: deal.amount,
          }
        : null;
      lead.lead = {
        id: lead.id,
        name: person || lead.title || lead.companyName || `Lead #${lead.id}`,
        mobileNumber: lead.phone || null,
        email: lead.email || null,
        companyName: lead.companyName || null,
        status: lead.stage?.name || lead.status || null,
      };
    }
  }

  private async applyResolvedBusinessName(lead: any, matchingPlace: any) {
    const isFake = (value: any) =>
      !value ||
      typeof value !== "string" ||
      [
        "business lead",
        "direct lead",
        "new lead",
        "unnamed business",
        "unknown business",
        "placeholder lead",
        "test lead",
        "placeholder customer",
        "test customer",
        ".",
      ].includes(value.trim().toLowerCase());
    const resolvedName = String(matchingPlace.businessName).trim();
    const titleWasFake = isFake(lead.title);
    const hadPhone = Boolean(lead.phone);
    const hadWebsite = Boolean(lead.website);
    const hadEmail = Boolean(lead.email);
    const hadAddress = Boolean(lead.address);
    const originalCompanyName = lead.companyName;
    const originalSource = lead.source;
    const originalCreatedFrom = lead.createdFrom;
    lead.companyName = resolvedName;
    lead.businessName = resolvedName;
    lead.name = resolvedName;
    if (titleWasFake) lead.title = resolvedName;
    if (!hadPhone && matchingPlace.phone) lead.phone = matchingPlace.phone;
    if (!hadWebsite && matchingPlace.website)
      lead.website = matchingPlace.website;
    if (!hadEmail && matchingPlace.email) lead.email = matchingPlace.email;
    if (!hadAddress && matchingPlace.address)
      lead.address = matchingPlace.address;
    if (matchingPlace.source && matchingPlace.source !== "GOOGLE_DISCOVERY")
      lead.source = matchingPlace.source;
    else if (
      matchingPlace.googlePlaceId &&
      (lead.source === "GOOGLE_DISCOVERY" || !lead.source)
    )
      lead.source = "GOOGLE_PLACES";
    if (!lead.createdFrom) lead.createdFrom = "MOBILE_APP";
    const data = {
      companyName: resolvedName,
      ...(titleWasFake ? { title: resolvedName } : {}),
      ...(!hadPhone && matchingPlace.phone
        ? { phone: matchingPlace.phone }
        : {}),
      ...(!hadWebsite && matchingPlace.website
        ? { website: matchingPlace.website }
        : {}),
      ...(!hadEmail && matchingPlace.email
        ? { email: matchingPlace.email }
        : {}),
      ...(!hadAddress && matchingPlace.address
        ? { address: matchingPlace.address }
        : {}),
      ...(lead.source ? { source: lead.source } : {}),
      ...(lead.createdFrom ? { createdFrom: lead.createdFrom } : {}),
    };
    const changed =
      originalCompanyName !== resolvedName ||
      titleWasFake ||
      (!hadPhone && matchingPlace.phone) ||
      (!hadWebsite && matchingPlace.website) ||
      (!hadEmail && matchingPlace.email) ||
      (!hadAddress && matchingPlace.address) ||
      originalSource !== lead.source ||
      originalCreatedFrom !== lead.createdFrom;
    if (!changed) return;
    try {
      const saved = await this.prisma.lead.update({
        where: {
          id: lead.id,
          customerId: lead.customerId,
          updatedAt: lead.updatedAt,
        },
        data,
        select: { updatedAt: true },
      });
      if (saved?.updatedAt) lead.updatedAt = saved.updatedAt;
    } catch (error: any) {
      this.logger.warn(
        `[LEAD_NAME_RESOLUTION_DB_ERROR] Failed to persist Lead ${lead.id}: ${error?.message || error}`,
      );
    }
  }

  public async resolveMissingLeadBusinessNames(leads: any[]): Promise<void> {
    const isFake = (s: any) =>
      !s ||
      typeof s !== "string" ||
      [
        "business lead",
        "direct lead",
        "new lead",
        "unnamed business",
        "unknown business",
        "placeholder lead",
        "test lead",
        "placeholder customer",
        "test customer",
        ".",
      ].includes(s.trim().toLowerCase());

    const candidateLeads = leads.filter((l) => {
      const hasValidCompany = !isFake(l.companyName);
      const hasValidBiz = !isFake(l.businessName);
      return !hasValidCompany || !hasValidBiz || isFake(l.title);
    });

    // [LEAD_NAME_RESOLUTION_DEBUG] Log processing summary
    if (candidateLeads.length > 0) {
      this.logger.log(
        `[LEAD_NAME_RESOLUTION_DEBUG] Processing ${candidateLeads.length}/${leads.length} leads that need business name resolution. Sample:`,
      );
      for (let i = 0; i < Math.min(3, candidateLeads.length); i++) {
        const l = candidateLeads[i];
        this.logger.log(
          `  Lead ${l.id}: companyName="${l.companyName}" businessName="${l.businessName}" title="${l.title}" googlePlaceId="${l.googlePlaceId}" sourceRecordId="${l.sourceRecordId}"`,
        );
      }
    }

    if (candidateLeads.length === 0) return;

    const resolvedLeadIds = new Set<number>();
    if (typeof this.prisma.dataCapturePlace?.findMany === "function") {
      try {
        const customerIds = [
          ...new Set(
            candidateLeads
              .map((lead) => Number(lead.customerId))
              .filter((id) => id > 0),
          ),
        ];
        const places = await this.prisma.dataCapturePlace.findMany({
          where: {
            customerId: { in: customerIds },
            importedLeadId: { in: candidateLeads.map((lead) => lead.id) },
            deletedAt: null,
          },
          select: {
            importedLeadId: true,
            businessName: true,
            phone: true,
            email: true,
            website: true,
            address: true,
            googlePlaceId: true,
            source: true,
          },
        });
        const leadsById = new Map(
          candidateLeads.map((lead) => [lead.id, lead]),
        );
        for (const place of places) {
          const lead = leadsById.get(place.importedLeadId);
          if (
            !lead ||
            resolvedLeadIds.has(lead.id) ||
            !place.businessName ||
            isFake(place.businessName)
          )
            continue;
          await this.applyResolvedBusinessName(lead, place);
          resolvedLeadIds.add(lead.id);
        }
      } catch (error: any) {
        this.logger.warn(
          `Batched lead name lookup failed: ${error?.message || error}`,
        );
      }
    }

    for (const lead of candidateLeads) {
      if (resolvedLeadIds.has(lead.id)) continue;
      if (lead.source === "Google Maps") continue;
      try {
        let matchingPlace: any = null;
        let matchMethod = "";

        // 1. By importedLeadId in DataCapturePlace
        matchingPlace = await this.prisma.dataCapturePlace.findFirst({
          where: {
            customerId: lead.customerId,
            importedLeadId: lead.id,
            deletedAt: null,
          },
          select: {
            businessName: true,
            phone: true,
            email: true,
            website: true,
            address: true,
            googlePlaceId: true,
          },
        });
        if (matchingPlace) matchMethod = "importedLeadId";

        // 2. By googlePlaceId
        if (
          !matchingPlace &&
          lead.googlePlaceId &&
          !lead.googlePlaceId.startsWith("custom_")
        ) {
          matchingPlace = await this.prisma.dataCapturePlace.findFirst({
            where: {
              customerId: lead.customerId,
              googlePlaceId: lead.googlePlaceId,
              deletedAt: null,
            },
            select: {
              businessName: true,
              phone: true,
              email: true,
              website: true,
              address: true,
              googlePlaceId: true,
            },
          });
          if (matchingPlace) matchMethod = "googlePlaceId";
        }

        // 3. By sourceRecordId
        if (
          !matchingPlace &&
          lead.sourceRecordId &&
          !lead.sourceRecordId.startsWith("custom_")
        ) {
          const numSrc = Number(lead.sourceRecordId);
          matchingPlace = await this.prisma.dataCapturePlace.findFirst({
            where: {
              customerId: lead.customerId,
              deletedAt: null,
              OR: [
                ...(!isNaN(numSrc) && numSrc > 0 ? [{ id: numSrc }] : []),
                { sourceRecordId: lead.sourceRecordId },
                { googlePlaceId: lead.sourceRecordId },
              ],
            },
            select: {
              businessName: true,
              phone: true,
              email: true,
              website: true,
              address: true,
              googlePlaceId: true,
            },
          });
          if (matchingPlace) matchMethod = "sourceRecordId";
        }

        // 4. By captureRequestId job ID
        if (!matchingPlace && lead.captureRequestId) {
          const jobIdMatch = lead.captureRequestId.match(/^(job-[a-zA-Z0-9]+)/);
          if (jobIdMatch) {
            const parsedJobId = jobIdMatch[1];
            matchingPlace = await this.prisma.dataCapturePlace.findFirst({
              where: {
                customerId: lead.customerId,
                jobId: parsedJobId,
                deletedAt: null,
              },
              select: {
                businessName: true,
                phone: true,
                email: true,
                website: true,
                address: true,
                googlePlaceId: true,
              },
            });
            if (matchingPlace) matchMethod = "captureRequestId";
          }
        }

        // [LEAD_NAME_RESOLUTION_MATCH_DEBUG] Log match results
        if (matchingPlace) {
          this.logger.log(
            `[LEAD_NAME_RESOLUTION_MATCH] Lead ${lead.id} matched via ${matchMethod}: place.businessName="${matchingPlace.businessName}"`,
          );
        } else {
          this.logger.warn(
            `[LEAD_NAME_RESOLUTION_NO_MATCH] Lead ${lead.id} (googlePlaceId="${lead.googlePlaceId}" sourceRecordId="${lead.sourceRecordId}") had no matching DataCapturePlace`,
          );
        }

        if (
          matchingPlace &&
          matchingPlace.businessName &&
          !isFake(matchingPlace.businessName)
        ) {
          await this.applyResolvedBusinessName(lead, matchingPlace);
        } else if (matchingPlace && !matchingPlace.businessName) {
          this.logger.warn(
            `[LEAD_NAME_RESOLUTION_EMPTY_PLACE] Lead ${lead.id} matched DataCapturePlace but it has empty businessName`,
          );
        }
      } catch (err: any) {
        this.logger.warn(
          `Failed to resolve DataCapturePlace for lead #${lead.id}: ${err?.message || err}`,
        );
      }
    }
  }

  public async resolveMissingLeadVisitedAndWonEmployees(leads: any[]) {
    if (!Array.isArray(leads) || leads.length === 0) return;

    // 1. Resolve missing convertedByEmployee for Won leads from status history
    const wonLeadsWithoutEmp = leads.filter(
      (l) =>
        (l.status === "WON" ||
          l.stage?.key === "WON" ||
          l.stage?.name?.toLowerCase() === "won") &&
        !l.convertedByEmployeeId &&
        !l.convertedByEmployee,
    );
    if (wonLeadsWithoutEmp.length > 0) {
      try {
        const leadIds = wonLeadsWithoutEmp.map((l) => l.id);
        const wonHistories = await this.prisma.leadStatusHistory.findMany({
          where: {
            leadId: { in: leadIds },
            toStatus: "WON",
            changedById: { not: null },
          },
          orderBy: { createdAt: "desc" },
        });

        if (wonHistories.length > 0) {
          const userIds = Array.from(
            new Set(wonHistories.map((h) => h.changedById!).filter(Boolean)),
          );
          const employees = await this.prisma.employee.findMany({
            where: { userId: { in: userIds } },
            select: { id: true, firstName: true, lastName: true, userId: true },
          });

          const empByUser = new Map<number, any>();
          for (const emp of employees) {
            if (emp.userId) empByUser.set(emp.userId, emp);
          }

          const wonHistoryByLead = new Map<number, any>();
          for (const h of wonHistories) {
            if (!wonHistoryByLead.has(h.leadId)) {
              wonHistoryByLead.set(h.leadId, h);
            }
          }

          for (const lead of wonLeadsWithoutEmp) {
            const h = wonHistoryByLead.get(lead.id);
            if (h && h.changedById) {
              const emp = empByUser.get(h.changedById);
              if (emp) {
                lead.convertedByEmployeeId = emp.id;
                lead.convertedByEmployee = emp;
              }
            }
          }
        }
      } catch (err: any) {
        this.logger.warn(
          `[resolveMissingLeadVisitedAndWonEmployees] Won history error: ${err?.message || err}`,
        );
      }
    }

    // 2. Resolve missing employee for Visit Done leads from completed visits
    const visitedLeadsWithoutEmp = leads.filter(
      (l) =>
        (l.status === "VISIT_DONE" ||
          l.stage?.key === "VISIT_DONE" ||
          l.stage?.name?.toLowerCase() === "visit done") &&
        !l.employeeId &&
        !l.employee,
    );
    if (visitedLeadsWithoutEmp.length > 0) {
      try {
        const leadIds = visitedLeadsWithoutEmp.map((l) => l.id);
        const completedVisits = await this.prisma.visit.findMany({
          where: {
            leadId: { in: leadIds },
            status: VisitStatus.COMPLETED,
          },
          include: {
            employee: { select: { id: true, firstName: true, lastName: true } },
          },
          orderBy: { completedAt: "desc" },
        });

        const visitByLead = new Map<number, any>();
        for (const v of completedVisits) {
          if (!visitByLead.has(v.leadId!)) {
            visitByLead.set(v.leadId!, v);
          }
        }

        for (const lead of visitedLeadsWithoutEmp) {
          const v = visitByLead.get(lead.id);
          if (v && v.employee) {
            lead.employeeId = v.employee.id;
            lead.employee = v.employee;
          }
        }
      } catch (err: any) {
        this.logger.warn(
          `[resolveMissingLeadVisitedAndWonEmployees] Visit error: ${err?.message || err}`,
        );
      }
    }
  }

  private async attachPlanProposals(lead: any): Promise<void> {
    if (!lead?.id) return;
    try {
      const where: { leadId: number; customerId?: number } = {
        leadId: Number(lead.id),
      };
      if (lead.customerId != null) where.customerId = Number(lead.customerId);
      lead.planProposals = await this.prisma.leadPlanProposal.findMany({
        where,
        orderBy: { version: "desc" },
        take: 20,
      });
    } catch (err: any) {
      this.logger.warn(
        `[PLAN_PROPOSAL] Skipping planProposals include: ${err?.message || err}`,
      );
      lead.planProposals = [];
    }
  }

  public enrichLeadRecord(lead: any): any {
    if (!lead) return lead;
    const isFake = (s: any) =>
      !s ||
      typeof s !== "string" ||
      [
        "business lead",
        "direct lead",
        "new lead",
        "unnamed business",
        "unknown business",
        "placeholder lead",
        "test lead",
        "placeholder customer",
        "test customer",
        ".",
      ].includes(s.trim().toLowerCase());

    const cleanCompany = !isFake(lead.companyName)
      ? lead.companyName.trim()
      : null;
    const cleanBiz = !isFake(lead.businessName)
      ? lead.businessName.trim()
      : null;
    const cleanTitle = !isFake(lead.title) ? lead.title.trim() : null;

    const resolvedBiz = cleanCompany || cleanBiz || cleanTitle || null;

    // [LEAD_ENRICH_DEBUG] Log field resolution for diagnosis
    if (!resolvedBiz || resolvedBiz.length === 0) {
      this.logger.warn(
        `[LEAD_ENRICH_DEBUG] Lead ${lead.id} has no resolved business name after enrichment. Raw: companyName="${lead.companyName}" title="${lead.title}" isFakeTitle=${isFake(lead.title)}`,
      );
    }

    let upcomingCommission: number | null = null;
    if (Array.isArray(lead.commissions) && lead.commissions.length > 0) {
      const eligible = lead.commissions.filter(
        (c: any) => c.status === "PENDING" || c.status === "APPROVED",
      );
      if (eligible.length > 0) {
        upcomingCommission = eligible.reduce(
          (sum: number, c: any) => sum + Number(c.commissionAmount || 0),
          0,
        );
      }
    }

    const isFakeContact = (s: any) =>
      !s ||
      typeof s !== "string" ||
      [
        "business",
        "lead",
        "owner",
        "unknown",
        "direct",
        "prospect",
        "customer",
        ".",
      ].includes(s.trim().toLowerCase());

    const resolvedFirstName = isFakeContact(lead.firstName)
      ? ""
      : lead.firstName;
    const resolvedLastName = isFakeContact(lead.lastName) ? "" : lead.lastName;

    // Map social media / profiles strictly separating website (Part 11, 12, 18)
    const mappedSocial: any = this.socialMediaRecord(lead.socialMedia);
    if (Array.isArray(lead.socialProfiles) && lead.socialProfiles.length > 0) {
      for (const sp of lead.socialProfiles) {
        const plat = String(sp.platform || "").toLowerCase();
        if (plat.includes("instagram")) mappedSocial.instagram = sp.url;
        else if (plat.includes("facebook")) mappedSocial.facebook = sp.url;
        else if (plat.includes("youtube")) mappedSocial.youtube = sp.url;
        else if (plat.includes("linkedin")) mappedSocial.linkedin = sp.url;
        else if (plat.includes("twitter") || plat === "x")
          mappedSocial.twitter = sp.url;
        else if (plat.includes("tiktok")) mappedSocial.tiktok = sp.url;
        else if (plat.includes("pinterest")) mappedSocial.pinterest = sp.url;
        else if (plat.includes("whatsapp")) mappedSocial.whatsapp = sp.url;
        else if (plat === "other") mappedSocial.other = sp.url;
        else if (plat.includes("website") && !safeHttpUrl(lead.website)) {
          lead.website = safeHttpUrl(sp.url) || null;
        }
      }
    }
    if (!safeHttpUrl(lead.website)) {
      lead.website =
        safeHttpUrl(
          mappedSocial.website || mappedSocial.web || mappedSocial.site,
        ) || null;
    }
    Object.keys(mappedSocial).forEach((key) => {
      if (key === "website") return;
      const normalized = normalizeSocialLink(key, mappedSocial[key]);
      if (!normalized) delete mappedSocial[key];
      else mappedSocial[key] = normalized;
    });
    delete mappedSocial.website;
    delete mappedSocial.web;
    delete mappedSocial.site;
    const finalSocialMedia =
      Object.keys(mappedSocial).length > 0 ? mappedSocial : null;

    const latestVisit = Array.isArray(lead.visits) ? lead.visits[0] : null;
    return {
      ...lead,
      visitStatus: latestVisit?.status ?? null,
      visitScheduledAt: latestVisit?.date ?? null,
      assignedFieldSalesExecutiveId: latestVisit?.employeeId ?? null,
      assignedVisitorId: latestVisit?.employeeId ?? null,
      firstName: resolvedFirstName,
      lastName: resolvedLastName,
      companyName: resolvedBiz,
      businessName: resolvedBiz,
      title: !isFake(lead.title)
        ? lead.title.trim()
        : resolvedBiz || lead.title || "",
      name: resolvedBiz,
      imageUrl: this.leadPhotoEntries(lead)[0]?.url || null,
      images: this.leadPhotoEntries(lead).map((photo, index) => ({
        ...photo,
        isPrimary: index === 0,
      })),
      socialMedia: finalSocialMedia,
      upcomingCommission: upcomingCommission ?? lead.upcomingCommission ?? null,
      // Normalized ownership fields for easy frontend consumption
      assignedToName: lead.assignedTo
        ? `${lead.assignedTo.firstName || ""} ${lead.assignedTo.lastName || ""}`.trim() ||
          null
        : null,
      createdByName: lead.createdBy
        ? `${lead.createdBy.firstName || ""} ${lead.createdBy.lastName || ""}`.trim() ||
          null
        : null,
      employeeName: lead.employee
        ? `${lead.employee.firstName || ""} ${lead.employee.lastName || ""}`.trim() ||
          null
        : null,
      convertedByEmployeeName: lead.convertedByEmployee
        ? `${lead.convertedByEmployee.firstName || ""} ${lead.convertedByEmployee.lastName || ""}`.trim() ||
          null
        : null,
      wonByEmployeeId:
        lead.status === "WON" ||
        lead.stage?.key === "WON" ||
        lead.stage?.name?.toLowerCase() === "won" ||
        lead.convertedByEmployeeId
          ? lead.convertedByEmployeeId || null
          : null,
      wonBy:
        lead.status === "WON" ||
        lead.stage?.key === "WON" ||
        lead.stage?.name?.toLowerCase() === "won" ||
        lead.convertedByEmployee
          ? lead.convertedByEmployee
            ? {
                id: lead.convertedByEmployee.id,
                name:
                  `${lead.convertedByEmployee.firstName || ""} ${lead.convertedByEmployee.lastName || ""}`.trim() ||
                  null,
                firstName: lead.convertedByEmployee.firstName,
                lastName: lead.convertedByEmployee.lastName,
              }
            : null
          : null,
      wonByName:
        lead.status === "WON" ||
        lead.stage?.key === "WON" ||
        lead.stage?.name?.toLowerCase() === "won" ||
        lead.convertedByEmployee
          ? lead.convertedByEmployee
            ? `${lead.convertedByEmployee.firstName || ""} ${lead.convertedByEmployee.lastName || ""}`.trim() ||
              null
            : null
          : null,
      wonAt:
        lead.status === "WON" ||
        lead.stage?.key === "WON" ||
        lead.stage?.name?.toLowerCase() === "won"
          ? lead.convertedAt || null
          : null,
      visitedByEmployeeId:
        Array.isArray(lead.visits) &&
        lead.visits.some((v: any) => v.status === "COMPLETED")
          ? (Array.isArray(lead.visits) &&
              lead.visits.find(
                (v: any) => v.status === "COMPLETED" && v.completedById,
              )?.completedById) ||
            (Array.isArray(lead.visits) &&
              lead.visits.find(
                (v: any) => v.status === "COMPLETED" && v.employeeId,
              )?.employeeId) ||
            null
          : null,
      visitedBy:
        Array.isArray(lead.visits) &&
        lead.visits.some((v: any) => v.status === "COMPLETED")
          ? Array.isArray(lead.visits) &&
            lead.visits.find(
              (v: any) => v.status === "COMPLETED" && v.completedBy,
            )
            ? {
                id:
                  lead.visits.find(
                    (v: any) => v.status === "COMPLETED" && v.completedById,
                  )?.completedById || null,
                name: lead.visits.find(
                  (v: any) => v.status === "COMPLETED" && v.completedBy,
                ).completedBy,
              }
            : Array.isArray(lead.visits) &&
                lead.visits.find(
                  (v: any) => v.status === "COMPLETED" && v.employee,
                )
              ? {
                  id: lead.visits.find(
                    (v: any) => v.status === "COMPLETED" && v.employee,
                  ).employee.id,
                  name:
                    `${lead.visits.find((v: any) => v.status === "COMPLETED" && v.employee).employee.firstName || ""} ${lead.visits.find((v: any) => v.status === "COMPLETED" && v.employee).employee.lastName || ""}`.trim() ||
                    null,
                  firstName: lead.visits.find(
                    (v: any) => v.status === "COMPLETED" && v.employee,
                  ).employee.firstName,
                  lastName: lead.visits.find(
                    (v: any) => v.status === "COMPLETED" && v.employee,
                  ).employee.lastName,
                }
              : null
          : null,
      visitedByName:
        Array.isArray(lead.visits) &&
        lead.visits.some((v: any) => v.status === "COMPLETED")
          ? (Array.isArray(lead.visits) &&
              lead.visits.find(
                (v: any) => v.status === "COMPLETED" && v.completedBy,
              )?.completedBy) ||
            (Array.isArray(lead.visits) &&
            lead.visits.find((v: any) => v.status === "COMPLETED" && v.employee)
              ? `${lead.visits.find((v: any) => v.status === "COMPLETED" && v.employee).employee.firstName || ""} ${lead.visits.find((v: any) => v.status === "COMPLETED" && v.employee).employee.lastName || ""}`.trim() ||
                null
              : null)
          : null,
      visits: Array.isArray(lead.visits)
        ? lead.visits.map((v: any) => {
            const empName = v.employee
              ? `${v.employee.firstName || ""} ${v.employee.lastName || ""}`.trim()
              : v.assignedEmployee || null;
            const compName =
              v.completedBy ||
              (v.status === "COMPLETED" || lead.status === "VISIT_DONE"
                ? empName
                : null);
            return {
              ...v,
              assignedEmployee: empName,
              completedBy: compName,
              scheduledBy: v.scheduledBy || null,
            };
          })
        : lead.visits,
    };
  }

  private socialMediaRecord(value: any): Record<string, any> {
    let parsed = value;
    if (typeof parsed === "string") {
      const text = parsed.trim();
      if (!text.startsWith("{") && !text.startsWith("[")) return {};
      try {
        parsed = JSON.parse(text);
      } catch {
        return {};
      }
    }
    if (Array.isArray(parsed)) {
      const result: Record<string, any> = {};
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const platform = String(item.platform || item.name || item.type || "")
          .trim()
          .toLowerCase();
        const url = item.url || item.handle || item.link;
        if (platform && url != null && String(url).trim())
          result[platform] = url;
      }
      return result;
    }
    if (parsed && typeof parsed === "object") {
      return Object.fromEntries(
        Object.entries(parsed).map(([key, entry]) => [
          key.trim().toLowerCase(),
          entry,
        ]),
      );
    }
    return {};
  }

  /**
   * Older imports may have kept website/social links on the tenant-owned
   * DataCapturePlace row while the Lead scalar fields were empty. Hydrate only
   * the API response, using the same tenant plus an exact importedLeadId,
   * googlePlaceId, or sourceRecordId match. Existing Lead values win.
   */
  private async hydrateLeadContactLinksFromCaptures(
    leads: any[],
  ): Promise<void> {
    const validLeads = (Array.isArray(leads) ? leads : []).filter(
      (lead) => Number(lead?.id) > 0 && Number(lead?.customerId) > 0,
    );
    if (
      !validLeads.length ||
      typeof this.prisma.dataCapturePlace?.findMany !== "function"
    )
      return;

    const leadIds = [...new Set(validLeads.map((lead) => Number(lead.id)))];
    const customerIds = [
      ...new Set(validLeads.map((lead) => Number(lead.customerId))),
    ];
    const googlePlaceIds = [
      ...new Set(
        validLeads
          .map((lead) => String(lead.googlePlaceId || "").trim())
          .filter(Boolean),
      ),
    ];
    const sourceRecordIds = [
      ...new Set(
        validLeads
          .map((lead) => String(lead.sourceRecordId || "").trim())
          .filter(Boolean),
      ),
    ];
    const identityFilters: any[] = [
      { importedLeadId: { in: leadIds } },
      ...(googlePlaceIds.length
        ? [{ googlePlaceId: { in: googlePlaceIds } }]
        : []),
      ...(sourceRecordIds.length
        ? [{ sourceRecordId: { in: sourceRecordIds } }]
        : []),
    ];

    try {
      const captures = await this.prisma.dataCapturePlace.findMany({
        where: {
          customerId: { in: customerIds },
          deletedAt: null,
          OR: identityFilters,
        },
        select: {
          id: true,
          customerId: true,
          importedLeadId: true,
          googlePlaceId: true,
          sourceRecordId: true,
          phone: true,
          email: true,
          website: true,
          socialMedia: true,
          rawData: true,
          updatedAt: true,
        },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      });
      if (!Array.isArray(captures) || !captures.length) return;

      for (const lead of validLeads) {
        const tenantId = Number(lead.customerId);
        const leadId = Number(lead.id);
        const matching = captures
          .filter((capture: any) => {
            if (Number(capture.customerId) !== tenantId) return false;
            return (
              Number(capture.importedLeadId) === leadId ||
              (lead.googlePlaceId &&
                capture.googlePlaceId === lead.googlePlaceId) ||
              (lead.sourceRecordId &&
                capture.sourceRecordId === lead.sourceRecordId)
            );
          })
          .sort((a: any, b: any) => {
            const score = (capture: any) =>
              (Number(capture.importedLeadId) === leadId ? 4 : 0) +
              (lead.googlePlaceId &&
              capture.googlePlaceId === lead.googlePlaceId
                ? 2
                : 0) +
              (lead.sourceRecordId &&
              capture.sourceRecordId === lead.sourceRecordId
                ? 1
                : 0);
            return score(b) - score(a);
          });
        if (!matching.length) continue;

        let capturePhone: string | null = null;
        let captureEmail: string | null = null;
        let captureWebsite: string | null = null;
        const captureSocial: Record<string, any> = {};
        for (const capture of matching) {
          const rawData =
            capture.rawData &&
            typeof capture.rawData === "object" &&
            !Array.isArray(capture.rawData)
              ? capture.rawData
              : {};
          const social = {
            ...this.socialMediaRecord(rawData.socialMedia),
            ...this.socialMediaRecord(capture.socialMedia),
          };
          for (const [key, value] of Object.entries(social)) {
            if (captureSocial[key] == null) captureSocial[key] = value;
          }
          if (!capturePhone && capture.phone) {
            capturePhone =
              ContactExtractor.normalizePhoneNumber(capture.phone) ||
              capture.phone;
          }
          if (!captureEmail && capture.email) {
            captureEmail =
              ContactExtractor.normalizeEmail(capture.email) || capture.email;
          }
          if (!captureWebsite) {
            captureWebsite =
              safeHttpUrl(
                capture.website ||
                  rawData.website ||
                  social.website ||
                  social.web ||
                  social.site,
              ) || null;
          }
        }

        if ((!lead.phone || !lead.phone.trim()) && capturePhone)
          lead.phone = capturePhone;
        if ((!lead.email || !lead.email.trim()) && captureEmail)
          lead.email = captureEmail;
        if (!safeHttpUrl(lead.website) && captureWebsite)
          lead.website = captureWebsite;
        const existingSocial = this.socialMediaRecord(lead.socialMedia);
        const mergedSocial = { ...captureSocial, ...existingSocial };
        if (Object.keys(mergedSocial).length) lead.socialMedia = mergedSocial;
      }
    } catch (error: any) {
      this.logger.warn(
        `[LEAD_CAPTURE_LINK_HYDRATION] Unable to hydrate missing lead links: ${error?.message || error}`,
      );
    }
  }

  async findOne(customerId: number | string | undefined, id: number | string) {
    const numCustomerId = Number(customerId);
    const numId = Number(id);

    if (isNaN(numId) || numId <= 0) {
      return null;
    }

    const where: any = { id: numId, deletedAt: null };
    if (!isNaN(numCustomerId) && numCustomerId > 0) {
      where.customerId = numCustomerId;
    }

    try {
      const result = await this.prisma.lead.findFirst({
        where,
        include: {
          customer: true,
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
          createdBy: { select: { id: true, firstName: true, lastName: true } },
          employee: { select: { id: true, firstName: true, lastName: true } },
          convertedByEmployee: {
            select: { id: true, firstName: true, lastName: true },
          },
          notes: {
            include: {
              user: { select: { id: true, firstName: true, lastName: true } },
            },
            orderBy: { createdAt: "desc" },
          },
          timeline: { orderBy: { createdAt: "desc" } },
          statusHistory: { orderBy: { createdAt: "desc" } },
          reminders: { orderBy: { remindAt: "asc" } },
          visits: {
            include: {
              employee: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  employeeCode: true,
                },
              },
            },
            orderBy: { createdAt: "desc" },
          },
          quotations: {
            include: { items: true },
            orderBy: { createdAt: "desc" },
          },
          planProposals: { orderBy: { version: "desc" }, take: 20 },
          socialProfiles: true,
          images: {
            select: { url: true, isPrimary: true },
            orderBy: [{ isPrimary: "desc" }, { createdAt: "desc" }],
          },
          visitPhotos: {
            select: { url: true },
            orderBy: { createdAt: "desc" },
            take: 4,
          },
          convertedCustomer: {
            select: {
              id: true,
              name: true,
              companyName: true,
              email: true,
              phone: true,
              isActive: true,
            },
          },
          commissions: {
            select: {
              id: true,
              commissionAmount: true,
              status: true,
              commissionType: true,
              paidAt: true,
              createdAt: true,
            },
          },
        },
      });
      if (result) {
        await this.resolveMissingLeadBusinessNames([result]);
        await this.hydrateLeadContactLinksFromCaptures([result]);
        await this.attachPlacePhotos([result]);
        await this.resolveMissingLeadVisitedAndWonEmployees([result]);
        await this.attachPlanProposals(result);
      }
      return this.enrichLeadRecord(result);
    } catch (err: any) {
      this.logger.warn(
        `findOne with full include failed: ${err?.message || err}. Attempting fallback...`,
      );
      const fallbackResult = await this.prisma.lead.findFirst({
        where,
        include: {
          customer: true,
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
          createdBy: { select: { id: true, firstName: true, lastName: true } },
          employee: { select: { id: true, firstName: true, lastName: true } },
          convertedByEmployee: {
            select: { id: true, firstName: true, lastName: true },
          },
          notes: {
            include: {
              user: { select: { id: true, firstName: true, lastName: true } },
            },
            orderBy: { createdAt: "desc" },
          },
          timeline: { orderBy: { createdAt: "desc" } },
          statusHistory: { orderBy: { createdAt: "desc" } },
          reminders: { orderBy: { remindAt: "asc" } },
          visits: {
            include: {
              employee: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  employeeCode: true,
                },
              },
            },
            orderBy: { createdAt: "desc" },
          },
          quotations: {
            include: { items: true },
            orderBy: { createdAt: "desc" },
          },
          convertedCustomer: {
            select: {
              id: true,
              name: true,
              companyName: true,
              email: true,
              phone: true,
              isActive: true,
            },
          },
          commissions: {
            select: {
              id: true,
              commissionAmount: true,
              status: true,
              commissionType: true,
              paidAt: true,
              createdAt: true,
            },
          },
          socialProfiles: true,
          images: {
            select: { url: true, isPrimary: true },
            orderBy: [{ isPrimary: "desc" }, { createdAt: "desc" }],
          },
          visitPhotos: {
            select: { url: true },
            orderBy: { createdAt: "desc" },
            take: 4,
          },
        },
      });
      if (fallbackResult) {
        await this.resolveMissingLeadBusinessNames([fallbackResult]);
        await this.attachPlacePhotos([fallbackResult]);
        await this.resolveMissingLeadVisitedAndWonEmployees([fallbackResult]);
        await this.attachPlanProposals(fallbackResult);
      }
      return this.enrichLeadRecord(fallbackResult);
    }
  }

  async update(
    customerId: number | string,
    id: number | string,
    dto: UpdateLeadDto & { employeeId?: number | null },
    transition?: {
      userId: number;
      previousStatus: LeadStatus;
      previousStageId: number | null;
      expectedUpdatedAt?: Date;
      outbox?: { previousStage: string; newStage: string };
    },
  ) {
    const numCustomerId = Number(customerId);
    const numId = Number(id);
    const {
      notes,
      location,
      first_name,
      last_name,
      name,
      mobile,
      mobileNumber,
      phoneNumber,
      contactNumber,
      emailAddress,
      postalCode,
      zipCode,
      pinCode,
      pin_code,
      ...leadData
    } = dto as any;
    const updateData: any = {
      ...leadData,
      assignedToId:
        dto.assignedToId !== undefined
          ? dto.assignedToId
            ? Number(dto.assignedToId)
            : null
          : undefined,
      ...(dto.employeeId !== undefined ? { employeeId: dto.employeeId } : {}),
    };
    // createdFrom is strictly immutable after creation
    delete updateData.createdFrom;

    if (leadData.city !== undefined || location !== undefined) {
      const c = (leadData.city || location || "").trim();
      updateData.city = c ? c : null;
    }
    if (
      leadData.pincode !== undefined ||
      postalCode !== undefined ||
      zipCode !== undefined ||
      pinCode !== undefined ||
      pin_code !== undefined
    ) {
      const pinRaw =
        leadData.pincode ?? postalCode ?? zipCode ?? pinCode ?? pin_code;
      const p = pinRaw ? String(pinRaw).trim() : "";
      updateData.pincode =
        p && p !== "N/A" && p !== "null" && p !== "undefined" ? p : null;
    }
    if (updateData.workNotes === undefined && notes !== undefined) {
      const n = notes ? String(notes).trim() : "";
      updateData.workNotes =
        n && n !== "N/A" && n !== "null" && n !== "undefined" ? n : null;
    }
    if (leadData.firstName !== undefined) {
      const fn = leadData.firstName ? String(leadData.firstName).trim() : "";
      if (fn) {
        updateData.firstName = fn;
      } else {
        delete updateData.firstName;
      }
    }
    if (leadData.lastName !== undefined) {
      const ln = leadData.lastName ? String(leadData.lastName).trim() : "";
      if (ln) {
        updateData.lastName = ln;
      } else {
        delete updateData.lastName;
      }
    }
    if (leadData.phone !== undefined) {
      const ph = leadData.phone ? String(leadData.phone).trim() : "";
      if (ph && ph !== "N/A" && ph !== "null" && ph !== "undefined") {
        updateData.phone = ph;
      } else {
        delete updateData.phone;
      }
    }
    if (leadData.email !== undefined) {
      const em = leadData.email
        ? String(leadData.email).trim().toLowerCase()
        : "";
      if (em && em !== "null" && em !== "undefined") {
        updateData.email = em;
      } else {
        delete updateData.email;
      }
    }

    if (
      leadData.socialMedia !== undefined ||
      leadData.instagram !== undefined ||
      leadData.facebook !== undefined ||
      leadData.linkedin !== undefined ||
      leadData.youtube !== undefined ||
      leadData.twitter !== undefined ||
      leadData.x !== undefined ||
      leadData.tiktok !== undefined ||
      leadData.pinterest !== undefined
    ) {
      const existing = await this.prisma.lead.findUnique({
        where: { id: numId },
        select: { socialMedia: true },
      });
      const current = (existing?.socialMedia as Record<string, any>) || {};
      let incoming =
        typeof leadData.socialMedia === "object" &&
        leadData.socialMedia !== null
          ? leadData.socialMedia
          : {};
      if (
        typeof leadData.socialMedia === "string" &&
        leadData.socialMedia.trim().startsWith("{")
      ) {
        try {
          incoming = JSON.parse(leadData.socialMedia);
        } catch (_) {}
      }
      const merged: Record<string, any> = {
        ...current,
        ...incoming,
        ...(leadData.instagram !== undefined
          ? {
              instagram: leadData.instagram
                ? String(leadData.instagram).trim()
                : "",
            }
          : {}),
        ...(leadData.facebook !== undefined
          ? {
              facebook: leadData.facebook
                ? String(leadData.facebook).trim()
                : "",
            }
          : {}),
        ...(leadData.linkedin !== undefined
          ? {
              linkedin: leadData.linkedin
                ? String(leadData.linkedin).trim()
                : "",
            }
          : {}),
        ...(leadData.youtube !== undefined
          ? { youtube: leadData.youtube ? String(leadData.youtube).trim() : "" }
          : {}),
        ...(leadData.twitter !== undefined
          ? { twitter: leadData.twitter ? String(leadData.twitter).trim() : "" }
          : {}),
        ...(leadData.x !== undefined
          ? { twitter: leadData.x ? String(leadData.x).trim() : "" }
          : {}),
        ...(leadData.tiktok !== undefined
          ? { tiktok: leadData.tiktok ? String(leadData.tiktok).trim() : "" }
          : {}),
        ...(leadData.pinterest !== undefined
          ? {
              pinterest: leadData.pinterest
                ? String(leadData.pinterest).trim()
                : "",
            }
          : {}),
        ...(leadData.whatsapp !== undefined && safeHttpUrl(leadData.whatsapp)
          ? { whatsapp: String(leadData.whatsapp).trim() }
          : {}),
        ...(leadData.other !== undefined
          ? { other: leadData.other ? String(leadData.other).trim() : "" }
          : {}),
        ...(leadData.website !== undefined
          ? { website: leadData.website ? String(leadData.website).trim() : "" }
          : {}),
      };
      if (
        typeof leadData.socialMedia === "string" &&
        leadData.socialMedia.trim().length > 0 &&
        !leadData.socialMedia.trim().startsWith("{")
      ) {
        const trimmed = leadData.socialMedia.trim();
        if (trimmed.includes("instagram.com")) merged.instagram = trimmed;
        else if (trimmed.includes("facebook.com")) merged.facebook = trimmed;
        else if (trimmed.includes("linkedin.com")) merged.linkedin = trimmed;
        else if (trimmed.includes("youtube.com")) merged.youtube = trimmed;
        else if (trimmed.includes("twitter.com") || trimmed.includes("x.com"))
          merged.twitter = trimmed;
        else if (trimmed.includes("tiktok.com")) merged.tiktok = trimmed;
        else if (trimmed.includes("pinterest.com")) merged.pinterest = trimmed;
        else if (trimmed.includes("wa.me") || trimmed.includes("whatsapp.com"))
          merged.whatsapp = trimmed;
        else merged.website = trimmed;
      }
      Object.keys(merged).forEach((k) => {
        if (k === "website") {
          if (!merged[k] || merged[k] === "N/A" || merged[k] === "null")
            delete merged[k];
          return;
        }
        const safe = safeHttpUrl(merged[k]);
        if (!safe) delete merged[k];
        else merged[k] = safe;
      });
      updateData.socialMedia = Object.keys(merged).length > 0 ? merged : null;

      // Sync updated social profiles to lead_social_profiles
      if (this.prisma.leadSocialProfile) {
        const spPlatforms = socialProfileRows(merged);
        if (merged.website && safeHttpUrl(merged.website))
          spPlatforms.push({
            platform: "WEBSITE",
            url: safeHttpUrl(merged.website),
          });
        const keep = spPlatforms.map((profile) => profile.platform);
        await this.prisma.leadSocialProfile
          .deleteMany({
            where: {
              leadId: numId,
              ...(keep.length ? { platform: { notIn: keep } } : {}),
            },
          })
          .catch(() => undefined);

        for (const sp of spPlatforms) {
          try {
            await this.prisma.leadSocialProfile.upsert({
              where: {
                leadId_platform: {
                  leadId: numId,
                  platform: sp.platform,
                },
              },
              create: {
                leadId: numId,
                platform: sp.platform,
                url: sp.url,
                source: "USER_PROVIDED",
                verificationStatus: "UNVERIFIED",
                lastCheckedAt: null,
              },
              update: {
                url: sp.url,
                source: "USER_PROVIDED",
                verificationStatus: "UNVERIFIED",
                lastCheckedAt: null,
              },
            });
          } catch (_) {}
        }
      }
    }

    if (leadData.latitude !== undefined) {
      updateData.latitude =
        leadData.latitude !== null && !isNaN(Number(leadData.latitude))
          ? Number(leadData.latitude)
          : null;
    }
    if (leadData.longitude !== undefined) {
      updateData.longitude =
        leadData.longitude !== null && !isNaN(Number(leadData.longitude))
          ? Number(leadData.longitude)
          : null;
    }
    if (leadData.country !== undefined) {
      const c = leadData.country ? String(leadData.country).trim() : "";
      updateData.country = c && c !== "N/A" && c !== "null" ? c : null;
    }
    if (leadData.address !== undefined) {
      const a = leadData.address ? String(leadData.address).trim() : "";
      updateData.address = a && a !== "N/A" && a !== "null" ? a : null;
    }
    if (leadData.website !== undefined) {
      const w = leadData.website ? String(leadData.website).trim() : "";
      updateData.website = w && w !== "N/A" && w !== "null" ? w : null;
    }

    const write = async (db: any) => {
      const result = await db.lead.updateMany({
        where: {
          id: numId,
          customerId: numCustomerId,
          deletedAt: null,
          ...(transition
            ? {
                status: transition.previousStatus,
                stageId: transition.previousStageId,
                updatedAt: transition.expectedUpdatedAt,
              }
            : {}),
        },
        data: updateData,
      });
      if (!transition) return result;
      if (result.count !== 1)
        throw new BadRequestException(
          "Lead changed while saving. Refresh before trying again.",
        );
      const history = await db.leadStatusHistory.create({
        data: {
          leadId: numId,
          fromStatus: transition.previousStatus,
          toStatus: updateData.status ?? transition.previousStatus,
          fromStageId: transition.previousStageId,
          toStageId: updateData.stageId ?? transition.previousStageId,
          changedById: transition.userId,
        },
      });
      if (transition.outbox)
        await createStageOutbox(db, {
          customerId: numCustomerId,
          leadId: numId,
          userId: transition.userId || null,
          transitionId: history.id,
          previousStageId: transition.previousStageId,
          newStageId: updateData.stageId ?? transition.previousStageId,
          ...transition.outbox,
        });
      return { ...result, transitionId: history.id };
    };
    if (!transition) return write(this.prisma);
    return typeof this.prisma.$transaction === "function"
      ? this.prisma.$transaction(write)
      : write(this.prisma);
  }

  async updateStatus(
    customerId: number | string,
    id: number | string,
    fromStatus: LeadStatus | null,
    toStatus: LeadStatus,
    userId: number | string,
    notes?: string,
    stageId?: number,
    fromStageIdParam?: number | null,
    stageName?: string,
    inlineTransaction = false,
    expectedUpdatedAt?: Date,
    outbox?: { previousStage: string; newStage: string },
  ) {
    const numId = Number(id);
    const numCustomerId = Number(customerId);
    const numUserId = Number(userId);
    const updateWhere: any = { id: numId };
    if (!isNaN(numCustomerId) && numCustomerId > 0) {
      updateWhere.customerId = numCustomerId;
    }
    if (expectedUpdatedAt) {
      // Compare the version authorized by the service, preventing simultaneous
      // requests from recording/sending the same transition twice.
      updateWhere.updatedAt = expectedUpdatedAt;
      updateWhere.status = fromStatus;
      updateWhere.stageId = fromStageIdParam ?? null;
    }

    let resolvedStageId = stageId ? Number(stageId) : undefined;
    if (!resolvedStageId && toStatus === LeadStatus.VISIT_SCHEDULED) {
      const stage = await this.resolveVisitScheduledLeadStage(numCustomerId);
      resolvedStageId = stage?.id;
    } else if (!resolvedStageId && toStatus === LeadStatus.VISIT_DONE) {
      const stage = await this.resolveVisitDoneLeadStage(numCustomerId);
      resolvedStageId = stage?.id;
    } else if (!resolvedStageId && this.prisma.leadStage) {
      const matchStage = await this.prisma.leadStage.findFirst({
        where: {
          deletedAt: null,
          AND: [
            {
              OR: [
                ...(toStatus === LeadStatus.VISIT_SCHEDULED ||
                (toStatus as string) === "VISIT_SCHEDULED"
                  ? [
                      {
                        key: {
                          in: [
                            "VISIT_SCHEDULED",
                            "VISIT_SCHEDULE",
                            "SCHEDULE_VISIT",
                            "VISIT",
                          ],
                        },
                      },
                      {
                        name: {
                          in: [
                            "Visit Scheduled",
                            "Visit Schedule",
                            "Schedule Visit",
                          ],
                          mode: "insensitive" as const,
                        },
                      },
                    ]
                  : [{ key: toStatus }]),
              ],
            },
            {
              OR: [
                ...(!isNaN(numCustomerId) && numCustomerId > 0
                  ? [{ customerId: numCustomerId }]
                  : []),
                { customerId: null },
              ],
            },
          ],
        },
        orderBy: { customerId: "desc" },
      });
      if (matchStage) resolvedStageId = matchStage.id;
    }

    // Resolve fromStageId from param or from the current lead before update
    let fromStageId: number | null =
      fromStageIdParam !== undefined ? fromStageIdParam : null;
    if (fromStageId === null && fromStatus && this.prisma.leadStage) {
      const currentLead = await (this.prisma.lead.findUnique
        ? this.prisma.lead.findUnique({
            where: { id: numId },
            select: { stageId: true },
          })
        : this.prisma.lead.findFirst({ where: { id: numId } }));
      if (currentLead?.stageId) {
        fromStageId = currentLead.stageId;
      } else {
        const fromStage = await this.prisma.leadStage.findFirst({
          where: {
            key: fromStatus,
            deletedAt: null,
            OR: [
              ...(!isNaN(numCustomerId) && numCustomerId > 0
                ? [{ customerId: numCustomerId }]
                : []),
              { customerId: null },
            ],
          },
          orderBy: { customerId: "desc" },
        });
        if (fromStage) fromStageId = fromStage.id;
      }
    }

    const updateData: any = { status: toStatus };
    if (resolvedStageId) {
      updateData.stageId = resolvedStageId;
    }

    const sameStage = (fromStageId ?? null) === (resolvedStageId ?? null);
    const sameStatus = fromStatus === toStatus;
    if (sameStage && sameStatus) {
      this.logger.log(
        `[LEAD_STAGE] unchanged leadId=${numId} stageId=${resolvedStageId ?? "none"}`,
      );
      return;
    }

    let transitionId: number | undefined;
    const writeTransition = async (db: any) => {
      if (toStatus === LeadStatus.VISIT_DONE) {
        await new LeadRepository(db).requireCompletedAssignedVisit(
          numCustomerId,
          numId,
        );
      }
      const updated = await db.lead.updateMany({
        where: updateWhere,
        data: updateData,
      });
      if (updated && typeof updated.count === "number" && updated.count === 0) {
        throw new BadRequestException(
          "Lead changed while saving. Refresh the lead before trying again.",
        );
      }
      const history = await db.leadStatusHistory.create({
        data: {
          leadId: numId,
          fromStatus,
          toStatus,
          fromStageId: fromStageId ?? null,
          toStageId: resolvedStageId ?? null,
          changedById: numUserId,
          notes:
            notes ||
            `Stage transitioned from ${fromStatus || "N/A"} to ${stageName || toStatus}`,
        } as any,
      });
      transitionId = history?.id;
      if (outbox)
        await createStageOutbox(db, {
          customerId: numCustomerId,
          leadId: numId,
          userId: numUserId || null,
          transitionId: history.id,
          previousStageId: fromStageId,
          newStageId: resolvedStageId ?? null,
          ...outbox,
        });
      await db.leadActivityTimeline.create({
        data: {
          leadId: numId,
          action: "STATUS_CHANGED",
          description: `Stage updated to ${stageName || toStatus}${notes ? ` (${notes})` : ""}`,
          metadata: {
            fromStatus,
            toStatus,
            fromStageId,
            toStageId: resolvedStageId,
          },
        },
      });
    };
    if (inlineTransaction) {
      await writeTransition(this.prisma);
    } else if (typeof this.prisma.$transaction === "function") {
      await this.prisma.$transaction((tx: any) => writeTransition(tx));
    } else {
      await writeTransition(this.prisma);
    }

    if (this.telecallerTargetsService) {
      const actorEmp = numUserId
        ? await this.prisma.employee.findFirst({
            where: { userId: numUserId, customerId: numCustomerId },
            select: { id: true },
          })
        : null;
      const actorEmpId =
        actorEmp?.id ||
        (
          await this.prisma.lead.findUnique({
            where: { id: numId },
            select: { employeeId: true },
          })
        )?.employeeId;

      if (
        toStatus === LeadStatus.PROPOSAL_SENT ||
        String(toStatus) === "PROPOSAL_SENT"
      ) {
        this.telecallerTargetsService
          .recordActivityEvent({
            customerId: numCustomerId,
            employeeId: actorEmpId,
            metricKey: "PROPOSALS_SENT",
            eventType: "PROPOSAL_SENT",
            entityType: "Lead",
            entityId: numId,
            idempotencyKey: `proposal_sent:${numId}`,
          })
          .catch(() => {});
      } else if (toStatus === LeadStatus.WON || String(toStatus) === "WON") {
        this.telecallerTargetsService
          .recordActivityEvent({
            customerId: numCustomerId,
            employeeId: actorEmpId,
            metricKey: "LEADS_WON",
            eventType: "LEAD_WON",
            entityType: "Lead",
            entityId: numId,
            idempotencyKey: `lead_won:${numId}`,
          })
          .catch(() => {});
      }
    }

    const isVisitScheduled =
      toStatus === LeadStatus.VISIT_SCHEDULED ||
      (toStatus as string) === "VISIT_SCHEDULED" ||
      (toStatus as string) === "VISIT" ||
      (stageName && stageName.toLowerCase().includes("visit schedule"));

    if (isVisitScheduled) {
      try {
        const leadObj = await this.prisma.lead.findUnique({
          where: { id: numId },
          select: {
            id: true,
            customerId: true,
            employeeId: true,
            assignedToId: true,
            companyName: true,
            firstName: true,
            lastName: true,
            address: true,
            city: true,
            category: true,
            title: true,
            nextFollowUpDate: true,
            nextFollowUpTime: true,
            workNotes: true,
          },
        });

        const emp = numUserId
          ? await this.prisma.employee.findFirst({
              where: { userId: numUserId },
            })
          : null;

        const targetEmpId =
          leadObj?.employeeId ||
          (leadObj?.assignedToId ? Number(leadObj.assignedToId) : null) ||
          emp?.id;

        const actingEmpName = emp
          ? `${emp.firstName || ""} ${emp.lastName || ""}`.trim()
          : "CRM Admin";

        const existingVisit = await this.prisma.visit.findFirst({
          where: { leadId: numId },
          orderBy: { createdAt: "desc" },
        });

        if (existingVisit) {
          if (existingVisit.status !== VisitStatus.SCHEDULED) {
            await this.prisma.visit.update({
              where: { id: existingVisit.id },
              data: {
                status: VisitStatus.SCHEDULED,
                date: leadObj?.nextFollowUpDate || new Date(),
                time:
                  leadObj?.nextFollowUpTime || existingVisit.time || "11:00 AM",
                employeeId: targetEmpId || existingVisit.employeeId,
                scheduledById: emp?.id || existingVisit.scheduledById,
                scheduledBy: actingEmpName || existingVisit.scheduledBy,
              },
            });
          }
        } else if (targetEmpId) {
          await this.prisma.visit.create({
            data: {
              customerId: numCustomerId || leadObj?.customerId || 1,
              leadId: numId,
              employeeId: targetEmpId,
              customerName:
                leadObj?.companyName ||
                `${leadObj?.firstName || ""} ${leadObj?.lastName || ""}`.trim() ||
                leadObj?.title ||
                "Client",
              purpose:
                leadObj?.category || leadObj?.title || "Client Meeting & Demo",
              date: leadObj?.nextFollowUpDate || new Date(),
              time: leadObj?.nextFollowUpTime || "11:00 AM",
              location: leadObj?.address || leadObj?.city || "Client Site",
              status: VisitStatus.SCHEDULED,
              notes: notes || leadObj?.workNotes || "Visit scheduled from CRM",
              scheduledById: emp?.id || null,
              scheduledBy: actingEmpName,
            },
          });
        }
      } catch (err: any) {
        this.logger.warn(
          `[updateStatus] Failed to sync visit scheduling: ${err.message}`,
        );
      }
    }

    if (toStatus === LeadStatus.WON || (toStatus as string) === "WON") {
      try {
        const emp = numUserId
          ? await this.prisma.employee.findFirst({
              where: { userId: numUserId },
              select: { id: true },
            })
          : null;
        if (emp?.id) {
          await this.prisma.lead
            .update({
              where: { id: numId },
              data: {
                convertedByEmployeeId: emp.id,
                convertedAt: new Date(),
              },
            })
            .catch(() => {});
        }
      } catch (err: any) {
        this.logger.warn(
          `[updateStatus] Failed to sync won conversion employee: ${err.message}`,
        );
      }
    }
    return transitionId;
  }

  /**
   * Soft-deletes a lead and, in the same transaction, marks the Data Capture record linked through
   * DataCapturePlace.importedLeadId as LEAD_DELETED (captured data is preserved).
   */
  async softDelete(customerId: number | string, id: number | string, actor?: LeadDeletionActor) {
    const numCustomerId = Number(customerId);
    const numId = Number(id);
    const where: any = { id: numId };
    if (!isNaN(numCustomerId) && numCustomerId > 0) {
      where.customerId = numCustomerId;
    }
    return this.runWithCaptureSync(async (db) => {
      const deletedAt = new Date();
      const matching = await db.lead?.findMany?.({ where: { ...where, deletedAt: null }, select: { id: true } });
      const result = await db.lead.updateMany({ where, data: { deletedAt } });
      await markCapturesLeadDeleted(db, (matching || []).map((l: any) => l.id), actor, deletedAt);
      return result;
    });
  }

  async bulkSoftDelete(ids: number[], customerId?: number | string, actor?: LeadDeletionActor) {
    if (!ids || ids.length === 0) return { count: 0 };
    const numCustomerId = Number(customerId);
    const where: any = {
      id: { in: ids },
      deletedAt: null,
    };
    if (!isNaN(numCustomerId) && numCustomerId > 0) {
      where.customerId = numCustomerId;
    }
    return this.runWithCaptureSync(async (db) => {
      const deletedAt = new Date();
      const matching = await db.lead?.findMany?.({ where, select: { id: true } });
      const result = await db.lead.updateMany({ where, data: { deletedAt } });
      await markCapturesLeadDeleted(db, (matching || []).map((l: any) => l.id), actor, deletedAt);
      return result;
    });
  }

  private runWithCaptureSync<T>(work: (db: any) => Promise<T>): Promise<T> {
    return typeof (this.prisma as any).$transaction === "function"
      ? (this.prisma as any).$transaction((tx: any) => work(tx))
      : work(this.prisma);
  }

  async addNote(
    leadId: number | string,
    userId: number | string,
    content: string,
  ) {
    const numLeadId = Number(leadId);
    const numUserId = Number(userId);
    return this.prisma.leadNote.create({
      data: { leadId: numLeadId, userId: numUserId, content },
      include: {
        user: { select: { id: true, firstName: true, lastName: true } },
      },
    });
  }

  async findNotes(leadId: number | string) {
    const numLeadId = Number(leadId);
    return this.prisma.leadNote.findMany({
      where: { leadId: numLeadId },
      include: {
        user: { select: { id: true, firstName: true, lastName: true } },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  async logTimeline(
    leadId: number | string,
    action: string,
    description: string,
    metadata?: any,
  ) {
    const numLeadId = Number(leadId);
    return this.prisma.leadActivityTimeline.create({
      data: { leadId: numLeadId, action, description, metadata },
    });
  }

  async logFollowUp(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: LogFollowUpDto,
  ) {
    const numCustomerId = Number(customerId);
    const numLeadId = Number(leadId);
    const numUserId = Number(userId);
    const lead = await this.prisma.lead.findUnique({
      where: { id: numLeadId },
    });
    if (!lead || Number(lead.customerId) !== numCustomerId) return null;

    const ALLOWED_TYPES = [
      "CALL",
      "WHATSAPP",
      "VISIT",
      "EMAIL",
      "MEETING",
      "OTHER",
    ];
    const type = dto.type ? String(dto.type).trim().toUpperCase() : undefined;
    if (type && !ALLOWED_TYPES.includes(type)) {
      throw new BadRequestException(
        `Invalid follow-up type "${dto.type}". Allowed: ${ALLOWED_TYPES.join(", ")}`,
      );
    }

    // Validate the selected outcome/next stage exists for this tenant (or is a global stage).
    // The selection is recorded on the follow-up only — it never moves the lead.
    let selectedNextStage: { id: number; name: string } | null = null;
    const nextStageId = Number(dto.nextStageId);
    if (Number.isInteger(nextStageId) && nextStageId > 0) {
      selectedNextStage = await this.prisma.leadStage.findFirst({
        where: {
          id: nextStageId,
          deletedAt: null,
          OR: [{ customerId: numCustomerId }, { customerId: null }],
        },
        select: { id: true, name: true },
      });
      if (!selectedNextStage) {
        throw new BadRequestException(
          "Selected stage is not valid for this lead.",
        );
      }
    }

    const nextDate = dto.nextFollowUpDate
      ? new Date(dto.nextFollowUpDate)
      : null;
    if (dto.nextFollowUpDate && isNaN(nextDate!.getTime())) {
      throw new BadRequestException("Invalid nextFollowUpDate.");
    }
    const scheduleOnly = dto.schedule === true;

    const followUpStage = scheduleOnly
      ? null
      : await this.prisma.leadStage.findFirst({
          where: {
            OR: [
              { customerId: numCustomerId, key: "FOLLOW_UP", deletedAt: null },
              { customerId: null, key: "FOLLOW_UP", deletedAt: null },
              {
                customerId: numCustomerId,
                name: { contains: "follow", mode: "insensitive" },
                deletedAt: null,
              },
              {
                customerId: null,
                name: { contains: "follow", mode: "insensitive" },
                deletedAt: null,
              },
            ],
          },
          orderBy: { customerId: "desc" },
        });

    if (scheduleOnly) {
      // Schedule-only: set the next follow-up slot without moving status/stage.
      await this.prisma.lead.update({
        where: { id: numLeadId },
        data: {
          nextFollowUpDate: nextDate,
          nextFollowUpTime: dto.nextFollowUpTime,
        },
      });
    } else {
      await this.prisma.lead.update({
        where: { id: numLeadId },
        data: {
          status: LeadStatus.FOLLOW_UP,
          ...(followUpStage ? { stageId: followUpStage.id } : {}),
          nextFollowUpDate: nextDate,
          nextFollowUpTime: dto.nextFollowUpTime,
        },
      });

      const movedStage = Boolean(
        followUpStage && followUpStage.id !== lead.stageId,
      );
      if (lead.status !== LeadStatus.FOLLOW_UP || movedStage) {
        await this.prisma.leadStatusHistory.create({
          data: {
            leadId: numLeadId,
            fromStatus: lead.status,
            toStatus: LeadStatus.FOLLOW_UP,
            fromStageId: lead.stageId ?? null,
            toStageId: followUpStage?.id ?? lead.stageId ?? null,
            changedById: numUserId,
            notes: `Follow-up call logged: ${dto.outcome}`,
          },
        });
      }
    }

    const timelineRow = await this.logTimeline(
      numLeadId,
      scheduleOnly ? "FOLLOW_UP_SCHEDULED" : "FOLLOW_UP_CALL",
      scheduleOnly
        ? `Follow-up scheduled${type ? ` (${type})` : ""}${selectedNextStage ? ` → ${selectedNextStage.name}` : ""}${dto.notes ? ` - ${dto.notes}` : ""}`
        : `Follow-up Call: Outcome: "${dto.outcome}"${dto.notes ? ` - ${dto.notes}` : ""}`,
      {
        outcome: dto.outcome,
        notes: dto.notes,
        type: type || null,
        schedule: scheduleOnly,
        nextStageId: selectedNextStage?.id ?? null,
        nextStageName: selectedNextStage?.name ?? null,
        nextFollowUpDate: dto.nextFollowUpDate,
        nextFollowUpTime: dto.nextFollowUpTime,
      },
    );

    if (!scheduleOnly && this.telecallerTargetsService) {
      const actorEmp = await this.prisma.employee.findFirst({
        where: { userId: numUserId, customerId: numCustomerId },
        select: { id: true },
      });
      const empId = actorEmp?.id || lead.employeeId;
      const eventUnique = timelineRow?.id || `${numLeadId}:${Date.now()}`;
      this.telecallerTargetsService
        .recordActivityEvent({
          customerId: numCustomerId,
          employeeId: empId,
          metricKey: "FOLLOW_UPS_COMPLETED",
          eventType: "FOLLOW_UP_COMPLETED",
          entityType: "LeadActivityTimeline",
          entityId: eventUnique,
          idempotencyKey: `followup:${eventUnique}`,
        })
        .catch(() => {});
      if (type === "CALL") {
        this.telecallerTargetsService
          .recordActivityEvent({
            customerId: numCustomerId,
            employeeId: empId,
            metricKey: "OUTGOING_CALLS",
            eventType: "CRM_CALL_LOGGED",
            entityType: "LeadActivityTimeline",
            entityId: eventUnique,
            idempotencyKey: `followup_call:${eventUnique}`,
            callStatus: "OUTGOING",
          })
          .catch(() => {});
      }
    }

    return this.findOne(numCustomerId, numLeadId);
  }

  async rescheduleFollowUp(
    customerId: number | string,
    leadId: number | string,
    userId: number,
    employeeId: number | null,
    dto: RescheduleFollowUpDto,
  ) {
    const tenantId = Number(customerId);
    const numericLeadId = Number(leadId);
    if (!dto.nextFollowUpDate && !dto.nextFollowUpTime) {
      throw new BadRequestException(
        "Change the follow-up date or time before saving.",
      );
    }
    const scheduledAt = new Date(dto.scheduledAt);
    if (
      !dto.scheduledAt ||
      Number.isNaN(scheduledAt.getTime()) ||
      scheduledAt.getTime() <= Date.now()
    ) {
      throw new BadRequestException(
        "The resulting follow-up date and time must be in the future.",
      );
    }
    if (
      dto.nextFollowUpDate &&
      !/^\d{4}-\d{2}-\d{2}$/.test(dto.nextFollowUpDate)
    ) {
      throw new BadRequestException(
        "Follow-up date must use YYYY-MM-DD format.",
      );
    }
    if (dto.nextFollowUpDate) {
      const [year, month, day] = dto.nextFollowUpDate.split("-").map(Number);
      const parsed = new Date(Date.UTC(year, month - 1, day));
      if (
        parsed.getUTCFullYear() !== year ||
        parsed.getUTCMonth() !== month - 1 ||
        parsed.getUTCDate() !== day
      ) {
        throw new BadRequestException("Follow-up date is invalid.");
      }
    }
    if (
      dto.nextFollowUpTime &&
      !/^(?:(?:0?[1-9]|1[0-2]):[0-5]\d\s?(?:AM|PM)|(?:[01]?\d|2[0-3]):[0-5]\d)$/i.test(
        dto.nextFollowUpTime.trim(),
      )
    ) {
      throw new BadRequestException("Follow-up time is invalid.");
    }
    if (dto.reason && dto.reason.trim().length > 500) {
      throw new BadRequestException(
        "Rescheduling reason cannot exceed 500 characters.",
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const current = await tx.lead.findFirst({
        where: { id: numericLeadId, customerId: tenantId, deletedAt: null },
        select: { id: true, nextFollowUpDate: true, nextFollowUpTime: true },
      });
      if (!current) return null;
      if (!current.nextFollowUpDate)
        throw new BadRequestException(
          "This lead has no scheduled follow-up to reschedule.",
        );

      const date =
        dto.nextFollowUpDate ??
        current.nextFollowUpDate.toISOString().slice(0, 10);
      const time = dto.nextFollowUpTime?.trim() ?? current.nextFollowUpTime;
      const updated = await tx.lead.update({
        where: { id: numericLeadId },
        data: {
          nextFollowUpDate: new Date(`${date}T00:00:00.000Z`),
          ...(dto.nextFollowUpTime ? { nextFollowUpTime: time } : {}),
        },
      });
      const timeline = await tx.leadActivityTimeline.create({
        data: {
          leadId: numericLeadId,
          action: "FOLLOW_UP_RESCHEDULED",
          description: `Follow-up rescheduled to ${date}${time ? ` at ${time}` : ""}${dto.reason?.trim() ? ` — ${dto.reason.trim()}` : ""}`,
          metadata: {
            rescheduledByUserId: userId,
            rescheduledByEmployeeId: employeeId,
            rescheduledAt: new Date().toISOString(),
            scheduledAtUtc: scheduledAt.toISOString(),
            previousDate:
              current.nextFollowUpDate?.toISOString().slice(0, 10) ?? null,
            previousTime: current.nextFollowUpTime,
            nextFollowUpDate: date,
            nextFollowUpTime: time,
            reason: dto.reason?.trim() || null,
          },
        },
      });
      const leadRecord = await this.findOne(tenantId, updated.id);
      if (leadRecord && typeof leadRecord === "object") {
        (leadRecord as any).rescheduleTimelineId = timeline?.id ?? null;
        (leadRecord as any).rescheduleEvent = timeline ?? null;
      }
      return leadRecord;
    });
  }

  async resolveVisitScheduledLeadStage(customerId: number) {
    const orderBy = [{ sortOrder: "asc" as const }, { id: "asc" as const }];
    const candidate = visitScheduledStageCandidateWhere();
    const tenantId = Number(customerId);
    if (Number.isInteger(tenantId) && tenantId > 0) {
      const tenantStage = await this.prisma.leadStage.findFirst({
        where: { ...candidate, customerId: tenantId },
        orderBy,
      });
      if (tenantStage) return tenantStage;
    }

    return this.prisma.leadStage.findFirst({
      where: { ...candidate, customerId: null },
      orderBy,
    });
  }

  /**
   * Moves a lead onto the configured Visit Scheduled stage after a visit is saved.
   * Uses stageId as source of truth (legacy status alone must not skip the transition).
   */
  async transitionLeadToVisitScheduledAfterVisit(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    notes: string,
    options?: { inlineTransaction?: boolean },
  ): Promise<"MOVED" | "SKIPPED" | "NO_STAGE"> {
    const numLeadId = Number(leadId);
    const effectiveCustomerId = Number(customerId);
    const lead = await this.prisma.lead.findUnique({
      where: { id: numLeadId },
      include: { stage: true },
    });
    if (!lead) return "SKIPPED";

    const visitScheduledStage =
      await this.resolveVisitScheduledLeadStage(effectiveCustomerId);
    if (!visitScheduledStage) {
      this.logger.error(
        `[VISIT_STAGE_SYNC] No active Visit Scheduled lead stage for customerId=${effectiveCustomerId}. Configure Admin → Master → Stage Management.`,
      );
      return "NO_STAGE";
    }

    if (isLeadAlreadyOnVisitScheduledStage(lead, visitScheduledStage)) {
      return "SKIPPED";
    }

    if (
      !shouldMoveLeadToVisitScheduledOnExplicitSchedule(
        lead,
        visitScheduledStage,
      )
    ) {
      this.logger.log(
        `[VISIT_STAGE_SYNC] Lead #${numLeadId} not moved to Visit Scheduled (already scheduled, terminal stage, or stage missing). Current: "${lead.stage?.name || lead.status}".`,
      );
      return "SKIPPED";
    }

    await this.updateStatus(
      effectiveCustomerId,
      numLeadId,
      lead.status as LeadStatus,
      LeadStatus.VISIT_SCHEDULED,
      userId,
      notes,
      visitScheduledStage.id,
      lead.stageId,
      visitScheduledStage.name,
      Boolean(options?.inlineTransaction),
    );
    return "MOVED";
  }

  /** Only the latest assignment can authorize Visit Done; old completed visits cannot. */
  async requireCompletedAssignedVisit(
    customerId: number | string,
    leadId: number | string,
  ) {
    const visit = await this.prisma.visit.findFirst({
      where: { customerId: Number(customerId), leadId: Number(leadId) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    if (
      !visit ||
      visit.customerId !== Number(customerId) ||
      visit.leadId !== Number(leadId) ||
      visit.status !== VisitStatus.COMPLETED ||
      !visit.employeeId ||
      visit.completedById !== visit.employeeId ||
      !visit.completedAt ||
      !Number.isFinite(+new Date(visit.completedAt))
    ) {
      throw new ForbiddenException(
        "Visit Done requires the latest assigned visit to be completed by its assigned Field Sales Executive through the visit-completion workflow.",
      );
    }
    return visit;
  }

  async resolveVisitDoneLeadStage(customerId: number) {
    const orderBy = [{ sortOrder: "asc" as const }, { id: "asc" as const }];
    const candidate = visitDoneStageCandidateWhere();
    const tenantId = Number(customerId);
    if (Number.isInteger(tenantId) && tenantId > 0) {
      const tenantStage = await this.prisma.leadStage.findFirst({
        where: { ...candidate, customerId: tenantId },
        orderBy,
      });
      if (tenantStage) return tenantStage;
    }

    const sharedStage = await this.prisma.leadStage.findFirst({
      where: { ...candidate, customerId: null },
      orderBy,
    });
    if (sharedStage) return sharedStage;

    // Visit Done is a required destination for a completed field visit. A
    // workspace with a custom pipeline may not have inherited the default
    // stage seed, so restore its configured stage or create the system stage.
    if (!Number.isInteger(tenantId) || tenantId <= 0) return null;
    const configuredTenantStage = await this.prisma.leadStage.findFirst({
      where: {
        customerId: tenantId,
        OR: (candidate as any).OR,
      },
      orderBy,
    });
    if (configuredTenantStage) {
      return this.prisma.leadStage.update({
        where: { id: configuredTenantStage.id },
        data: { isActive: true, deletedAt: null },
      });
    }
    if (typeof this.prisma.leadStage.upsert !== "function") return null;

    const scheduledStage = await this.resolveVisitScheduledLeadStage(tenantId);
    const sortOrder = (scheduledStage?.sortOrder ?? 6) + 1;
    if (typeof this.prisma.leadStage.updateMany === "function") {
      await this.prisma.leadStage.updateMany({
        where: {
          customerId: tenantId,
          deletedAt: null,
          sortOrder: { gte: sortOrder },
        },
        data: { sortOrder: { increment: 1 } },
      });
    }
    const created = await this.prisma.leadStage.upsert({
      where: { customerId_key: { customerId: tenantId, key: "VISIT_DONE" } },
      update: { isActive: true, deletedAt: null },
      create: {
        customerId: tenantId,
        name: "Visit Done",
        key: "VISIT_DONE",
        sortOrder,
        color: "#0891B2",
        bgColor: "#E0F7FA",
        borderColor: "#B2EBF2",
        isActive: true,
        isSystem: true,
        emailEnabled: true,
        whatsappEnabled: true,
      },
    });
    this.logger.log(
      `[VISIT_DONE_SYNC] Created required Visit Done stage for customerId=${tenantId}`,
    );
    return created;
  }

  /**
   * Moves a lead onto the configured Visit Done stage after a field visit is completed.
   */
  async transitionLeadToVisitDoneAfterVisit(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    notes: string,
    options?: { inlineTransaction?: boolean },
  ): Promise<"MOVED" | "SKIPPED" | "NO_STAGE"> {
    const numLeadId = Number(leadId);
    const effectiveCustomerId = Number(customerId);
    const lead = await this.prisma.lead.findUnique({
      where: { id: numLeadId },
      include: { stage: true },
    });
    if (!lead || lead.customerId !== effectiveCustomerId || lead.deletedAt) {
      throw new BadRequestException(
        "Visit lead does not belong to this workspace.",
      );
    }

    const visitDoneStage =
      await this.resolveVisitDoneLeadStage(effectiveCustomerId);
    if (!visitDoneStage) {
      this.logger.error(
        `[VISIT_DONE_SYNC] No active Visit Done lead stage for customerId=${effectiveCustomerId}. Configure Admin → Master → Stage Management.`,
      );
      return "NO_STAGE";
    }

    if (isLeadOnVisitDoneStage(lead, visitDoneStage)) {
      return "SKIPPED";
    }

    await this.updateStatus(
      effectiveCustomerId,
      numLeadId,
      lead.status as LeadStatus,
      LeadStatus.VISIT_DONE,
      userId,
      notes,
      visitDoneStage.id,
      lead.stageId,
      visitDoneStage.name,
      Boolean(options?.inlineTransaction),
    );
    return "MOVED";
  }

  async manageVisit(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: ManageVisitDto,
    inTransaction = false,
  ) {
    if (
      (dto.action === "SCHEDULE" || dto.action === "COMPLETE") &&
      !inTransaction
    ) {
      return this.prisma.$transaction(async (tx) =>
        new LeadRepository(tx as PrismaService).manageVisit(
          customerId,
          leadId,
          userId,
          dto,
          true,
        ),
      );
    }
    const numCustomerId = Number(customerId);
    const numLeadId = Number(leadId);
    const numUserId = Number(userId);
    const lead = await this.prisma.lead.findUnique({
      where: { id: numLeadId },
    });
    if (!lead) return null;

    const effectiveCustomerId =
      !isNaN(numCustomerId) && numCustomerId > 0
        ? numCustomerId
        : lead.customerId || 1;

    // Find employee linked to user, or fallback
    const employee = await this.prisma.employee.findFirst({
      where: { customerId: effectiveCustomerId, userId: numUserId },
    });

    if (dto.action === "SCHEDULE") {
      const visitDate = dto.date ? new Date(dto.date) : new Date();
      const targetEmpId = Number(dto.employeeId);

      const actingEmpName = employee
        ? `${employee.firstName || ""} ${employee.lastName || ""}`.trim()
        : null;

      // Check if an existing SCHEDULED visit exists for this lead to avoid duplicates
      const existingScheduledVisit = await this.prisma.visit.findFirst({
        where: {
          leadId: numLeadId,
          customerId: effectiveCustomerId,
          status: { in: ["SCHEDULED", "IN_PROGRESS"] },
        },
        orderBy: { createdAt: "desc" },
      });

      const savedVisit = existingScheduledVisit
        ? await this.prisma.visit.update({
            where: { id: existingScheduledVisit.id },
            data: {
              employeeId: targetEmpId,
              customerName:
                lead.companyName || `${lead.firstName} ${lead.lastName}`,
              purpose: dto.purpose || "Client Meeting & Demo",
              date: visitDate,
              time: dto.time || "11:00 AM",
              location: dto.location || lead.address || "Client Site",
              notes: dto.notes,
              scheduledById: employee?.id || (numUserId > 0 ? numUserId : null),
              scheduledBy: actingEmpName || existingScheduledVisit.scheduledBy,
            },
          })
        : await this.prisma.visit.create({
            data: {
              customerId: effectiveCustomerId,
              leadId: numLeadId,
              employeeId: targetEmpId,
              customerName:
                lead.companyName || `${lead.firstName} ${lead.lastName}`,
              purpose: dto.purpose || "Client Meeting & Demo",
              date: visitDate,
              time: dto.time || "11:00 AM",
              location: dto.location || lead.address || "Client Site",
              status: "SCHEDULED",
              notes: dto.notes,
              scheduledById: employee?.id || (numUserId > 0 ? numUserId : null),
              scheduledBy: actingEmpName || "CRM Employee",
            },
          });

      const leadAssignedEmpId = targetEmpId;
      if (leadAssignedEmpId) {
        await this.prisma.lead.update({
          where: { id: numLeadId },
          data: { employeeId: leadAssignedEmpId },
        });
      }

      await this.logTimeline(
        numLeadId,
        "VISIT_SCHEDULED",
        `Field Visit Scheduled for ${dto.date || "today"} at ${dto.time || "11:00 AM"} - ${dto.purpose || "Client Demo"}`,
        {
          visitId: savedVisit.id,
          location: dto.location,
          employeeId: targetEmpId,
          scheduledBy: savedVisit.scheduledBy,
        },
      );

      const stageSync = await this.transitionLeadToVisitScheduledAfterVisit(
        effectiveCustomerId,
        numLeadId,
        numUserId,
        `Field visit scheduled for ${dto.date || "today"} at ${dto.time || "11:00 AM"}`,
        { inlineTransaction: inTransaction },
      );
      if (stageSync === "NO_STAGE") {
        throw new BadRequestException(
          "Visit could not be scheduled because this workspace has no active Visit Schedule pipeline stage.",
        );
      }
    } else if (dto.action === "START") {
      const visit = await this.prisma.visit.findFirst({
        where: {
          leadId: numLeadId,
          customerId: effectiveCustomerId,
          status: { in: ["SCHEDULED", "IN_PROGRESS"] },
        },
        orderBy: { createdAt: "desc" },
      });

      if (visit) {
        await this.prisma.visit.update({
          where: { id: visit.id },
          data: {
            status: "IN_PROGRESS",
            startedAt: new Date(),
            latitude: dto.latitude,
            longitude: dto.longitude,
          },
        });
      }

      await this.logTimeline(
        numLeadId,
        "VISIT_STARTED",
        `Field Visit Started. GPS Coordinates: (${dto.latitude?.toFixed(4) || "N/A"}, ${dto.longitude?.toFixed(4) || "N/A"})`,
        { latitude: dto.latitude, longitude: dto.longitude },
      );
    } else if (dto.action === "COMPLETE") {
      const visit = await this.prisma.visit.findFirst({
        where: { leadId: numLeadId, customerId: effectiveCustomerId },
        orderBy: { createdAt: "desc" },
      });

      const actingEmpName = employee
        ? `${employee.firstName || ""} ${employee.lastName || ""}`.trim()
        : null;

      if (
        !visit ||
        !employee ||
        visit.employeeId !== employee.id ||
        !["SCHEDULED", "IN_PROGRESS"].includes(visit.status)
      ) {
        throw new ForbiddenException(
          "Only the assigned Field Sales Executive can complete the latest active visit.",
        );
      }
      if (visit) {
        await this.prisma.visit.update({
          where: { id: visit.id },
          data: {
            status: "COMPLETED",
            completedAt: new Date(),
            notes: dto.notes || dto.summary || visit.notes,
            outcome: dto.customerResponse || dto.summary || visit.outcome,
            completedById: employee?.id || null,
            completedBy: actingEmpName || "Field Sales Executive",
          },
        });
      }

      const completedStageSync = await this.transitionLeadToVisitDoneAfterVisit(
        effectiveCustomerId,
        numLeadId,
        numUserId,
        `Visit completed: ${dto.summary || "Successful discussion"}`,
        { inlineTransaction: inTransaction },
      );

      if (completedStageSync === "NO_STAGE")
        throw new BadRequestException(
          "Configure an active Visit Done stage before completing this visit.",
        );
      await this.logTimeline(
        numLeadId,
        "VISIT_COMPLETED",
        `Field Visit Completed. Summary: ${dto.summary || "Demo completed"} | Customer Response: ${dto.customerResponse || "Positive"}`,
        {
          summary: dto.summary,
          customerResponse: dto.customerResponse,
          notes: dto.notes,
        },
      );
    }

    return this.findOne(effectiveCustomerId, numLeadId);
  }

  async createProposal(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: CreateProposalDto,
  ) {
    const numCustomerId = Number(customerId);
    const numLeadId = Number(leadId);
    const numUserId = Number(userId);
    const lead = await this.prisma.lead.findUnique({
      where: { id: numLeadId },
    });
    if (!lead) return null;

    const effectiveCustomerId =
      !isNaN(numCustomerId) && numCustomerId > 0
        ? numCustomerId
        : lead.customerId || 1;

    const propNo = dto.proposalNo || `PROP-${Date.now().toString().slice(-6)}`;
    const validUntil = dto.validUntil
      ? new Date(dto.validUntil)
      : new Date(Date.now() + 30 * 86400000);

    const quotation = await this.prisma.quotation.create({
      data: {
        customerId: effectiveCustomerId,
        leadId: numLeadId,
        quotationNo: propNo,
        status: "SENT",
        subTotal: dto.subTotal,
        taxAmount: dto.taxAmount,
        discount: dto.discount || 0,
        totalAmount: dto.totalAmount,
        validUntil,
        notes: dto.notes,
      },
    });

    // Update lead value
    await this.prisma.lead.update({
      where: { id: numLeadId },
      data: {
        value: dto.totalAmount,
        status: LeadStatus.PROPOSAL,
      },
    });

    await this.prisma.leadStatusHistory.create({
      data: {
        leadId: numLeadId,
        fromStatus: lead.status,
        toStatus: LeadStatus.PROPOSAL,
        changedById: numUserId,
        notes: `Commercial proposal ${propNo} for ₹${dto.totalAmount.toLocaleString("en-IN")} sent.`,
      },
    });

    await this.logTimeline(
      numLeadId,
      "PROPOSAL_SENT",
      `Proposal #${propNo} Sent. Total: ₹${dto.totalAmount.toLocaleString("en-IN")} (Tax: ₹${dto.taxAmount.toLocaleString("en-IN")})`,
      {
        proposalNo: propNo,
        totalAmount: dto.totalAmount,
        quotationId: quotation.id,
      },
    );

    return this.findOne(numCustomerId, numLeadId);
  }

  async recordFinalCall(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: FinalCallDto,
  ) {
    const numCustomerId = Number(customerId);
    const numLeadId = Number(leadId);
    const numUserId = Number(userId);
    const lead = await this.prisma.lead.findUnique({
      where: { id: numLeadId },
    });
    if (!lead) return null;

    const isAccepted = dto.customerResponse.toLowerCase().includes("accept");
    const targetStatus = isAccepted
      ? LeadStatus.PAYMENT
      : LeadStatus.FINAL_CALL;

    const finalCallStage = await this.prisma.leadStage.findFirst({
      where: {
        OR: [
          { customerId: numCustomerId, key: "FINAL_CALL", deletedAt: null },
          { customerId: null, key: "FINAL_CALL", deletedAt: null },
          {
            customerId: numCustomerId,
            name: { contains: "final", mode: "insensitive" },
            deletedAt: null,
          },
          {
            customerId: null,
            name: { contains: "final", mode: "insensitive" },
            deletedAt: null,
          },
        ],
      },
      orderBy: { customerId: "desc" },
    });

    await this.prisma.lead.update({
      where: { id: numLeadId },
      data: {
        status: targetStatus,
        ...(targetStatus === LeadStatus.FINAL_CALL && finalCallStage
          ? { stageId: finalCallStage.id }
          : {}),
        nextFollowUpDate: dto.expectedClosingDate
          ? new Date(dto.expectedClosingDate)
          : undefined,
      },
    });

    await this.prisma.leadStatusHistory.create({
      data: {
        leadId: numLeadId,
        fromStatus: lead.status,
        toStatus: targetStatus,
        fromStageId: lead.stageId ?? null,
        toStageId:
          targetStatus === LeadStatus.FINAL_CALL && finalCallStage
            ? finalCallStage.id
            : (lead.stageId ?? null),
        changedById: numUserId,
        notes: `Final negotiation call: ${dto.customerResponse}`,
      },
    });

    await this.logTimeline(
      numLeadId,
      "FINAL_CALL",
      `Final Call Logged. Response: "${dto.customerResponse}"${dto.negotiationNotes ? ` | Notes: ${dto.negotiationNotes}` : ""}`,
      {
        customerResponse: dto.customerResponse,
        negotiationNotes: dto.negotiationNotes,
        expectedClosingDate: dto.expectedClosingDate,
        proposalAmount: dto.proposalAmount,
      },
    );

    return this.findOne(numCustomerId, numLeadId);
  }

  async recordPayment(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: RecordPaymentDto,
  ) {
    const numCustomerId = Number(customerId);
    const numLeadId = Number(leadId);
    const numUserId = Number(userId);
    const lead = await this.prisma.lead.findUnique({
      where: { id: numLeadId },
    });
    if (!lead) return null;

    await this.prisma.lead.update({
      where: { id: numLeadId },
      data: {
        paidAmount: dto.paidAmount,
        paymentStatus: dto.status,
        paymentMethod: dto.paymentMethod,
        paymentRef: dto.transactionRef,
        status: LeadStatus.PAYMENT,
      },
    });

    await this.prisma.leadStatusHistory.create({
      data: {
        leadId: numLeadId,
        fromStatus: lead.status,
        toStatus: LeadStatus.PAYMENT,
        changedById: numUserId,
        notes: `Payment recorded: ₹${dto.paidAmount.toLocaleString("en-IN")} (${dto.paymentMethod}, Ref: ${dto.transactionRef || "N/A"}) - Status: ${dto.status}`,
      },
    });

    await this.logTimeline(
      numLeadId,
      "PAYMENT_RECEIVED",
      `Payment Received: ₹${dto.paidAmount.toLocaleString("en-IN")} of ₹${dto.totalAmount.toLocaleString("en-IN")} via ${dto.paymentMethod}. Status: ${dto.status}`,
      {
        paidAmount: dto.paidAmount,
        totalAmount: dto.totalAmount,
        paymentMethod: dto.paymentMethod,
        transactionRef: dto.transactionRef,
        status: dto.status,
      },
    );

    return this.findOne(numCustomerId, numLeadId);
  }

  async startWork(
    customerId: number | string,
    leadId: number | string,
    userId: number | string,
    dto: StartWorkDto,
  ) {
    const numCustomerId = Number(customerId);
    const numLeadId = Number(leadId);
    const numUserId = Number(userId);
    const lead = await this.prisma.lead.findUnique({
      where: { id: numLeadId },
    });
    if (!lead) return null;

    const startDate = dto.workStartDate
      ? new Date(dto.workStartDate)
      : new Date();

    await this.prisma.lead.update({
      where: { id: numLeadId },
      data: {
        status: LeadStatus.WORK_STARTED,
        workStartDate: startDate,
        assignedTeam: dto.assignedTeam,
        workNotes: dto.notes,
      },
    });

    await this.prisma.leadStatusHistory.create({
      data: {
        leadId: numLeadId,
        fromStatus: lead.status,
        toStatus: LeadStatus.WORK_STARTED,
        changedById: numUserId,
        notes: `Work officially started. Assigned Team: ${dto.assignedTeam || "Default Team"}`,
      },
    });

    await this.logTimeline(
      numLeadId,
      "WORK_STARTED",
      `Work Started on ${dto.workStartDate}. Assigned Team: "${dto.assignedTeam || "Execution Team"}"${dto.notes ? ` - ${dto.notes}` : ""}`,
      {
        workStartDate: dto.workStartDate,
        assignedTeam: dto.assignedTeam,
        notes: dto.notes,
      },
    );

    return this.findOne(numCustomerId, numLeadId);
  }

  private async getOrCreateFallbackEmployee(
    customerId: number,
    userId: number,
  ): Promise<number> {
    const existing = await this.prisma.employee.findFirst({
      where: { customerId, status: "ACTIVE" },
    });
    if (existing) return existing.id;

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    const fallback = await this.prisma.employee.create({
      data: {
        customerId,
        userId: user?.id,
        employeeCode: `EMP-${String(customerId).padStart(3, "0")}-${String(userId).padStart(3, "0")}`,
        firstName: user?.firstName || "Customer",
        lastName: user?.lastName || "Staff",
        email: user?.email || `employee_${customerId}_${userId}@customer.local`,
      },
    });
    return fallback.id;
  }

  async findStages(
    customerId?: number | string,
    includeInactive = true,
    user?: any,
  ) {
    const numCustomerId = Number(customerId ?? user?.customerId);
    const hasCustomer = !isNaN(numCustomerId) && numCustomerId > 0;
    const isSuperAdmin = isUserSuperAdmin(user);
    const isAdmin = isUserAdmin(user);

    let targetCustomerId: number | null = null;
    if (hasCustomer && typeof this.prisma.leadStage?.count === "function") {
      const liveCount = await this.prisma.leadStage.count({
        where: { customerId: numCustomerId, deletedAt: null },
      });
      const retiredCount =
        liveCount > 0
          ? 0
          : await this.prisma.leadStage.count({
              where: { customerId: numCustomerId, deletedAt: { not: null } },
            });
      if (liveCount > 0 || retiredCount > 0) {
        targetCustomerId = numCustomerId;
      }
    }

    const where: any = {
      deletedAt: null,
      ...(includeInactive ? {} : { isActive: true }),
      ...(targetCustomerId == null
        ? { customerId: null }
        : { OR: [{ customerId: targetCustomerId }, { customerId: null }] }),
    };

    const leadWhere: any = {
      deletedAt: null,
      ...(hasCustomer ? { customerId: numCustomerId } : {}),
    };

    // Employee RBAC Isolation: When user is an employee, scope lead count strictly to assigned leads (employeeId only)
    if (user && !isAdmin) {
      const empId = user.employee?.id ?? user.employeeId;
      if (empId) {
        leadWhere.employeeId = Number(empId);
      } else {
        // Employee user but no employee record — show 0 leads per stage
        leadWhere.id = -1;
      }
    }

    const stageQuery = {
      where,
      orderBy: [{ sortOrder: "asc" as const }, { id: "asc" as const }],
    };
    let rows;
    try {
      rows = await this.prisma.leadStage.findMany({
        ...stageQuery,
        include: {
          emailTemplate: {
            select: {
              id: true,
              customerId: true,
              name: true,
              key: true,
              subject: true,
              isActive: true,
              deletedAt: true,
            },
          },
          whatsappTemplate: {
            select: {
              id: true,
              customerId: true,
              name: true,
              templateName: true,
              language: true,
              status: true,
              body: true,
              metaTemplateId: true,
              isLocalActive: true,
              rejectionReason: true,
            },
          },
          _count: {
            select: {
              leads: {
                where: leadWhere,
              },
            },
          },
        },
      });
    } catch (stageErr: any) {
      this.logger.warn(
        `findStages detail query failed: ${stageErr?.message || stageErr}`,
      );
      rows = await this.prisma.leadStage.findMany(stageQuery);
    }
    if (targetCustomerId == null) return rows;
    const retired = await this.prisma.leadStage.findMany({
      where: { customerId: targetCustomerId, deletedAt: { not: null } },
      select: { key: true },
    });
    const retiredKeys = new Set(
      retired.map((row) => String(row.key).replace(/__deleted_\d+$/, "")),
    );
    const ownedKeys = new Set(
      rows
        .filter((row) => row.customerId === targetCustomerId)
        .map((row) => row.key),
    );
    return rows.filter((row) => {
      if (row.customerId === targetCustomerId) return true;
      return !ownedKeys.has(row.key) && !retiredKeys.has(row.key);
    });
  }

  async findStageById(id: number | string) {
    return this.prisma.leadStage.findFirst({
      where: { id: Number(id), deletedAt: null },
      include: {
        emailTemplate: {
          select: {
            id: true,
            customerId: true,
            name: true,
            key: true,
            subject: true,
            isActive: true,
            deletedAt: true,
          },
        },
        whatsappTemplate: {
          select: {
            id: true,
            customerId: true,
            name: true,
            templateName: true,
            language: true,
            status: true,
            body: true,
            metaTemplateId: true,
            isLocalActive: true,
            rejectionReason: true,
          },
        },
        _count: {
          select: {
            leads: { where: { deletedAt: null } },
          },
        },
      },
    });
  }

  async createStage(customerId: number | string | undefined, data: any) {
    const numCustomerId =
      customerId && !isNaN(Number(customerId)) && Number(customerId) > 0
        ? Number(customerId)
        : null;
    const key = data.name
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, "_");
    const live = await this.prisma.leadStage.findFirst({
      where: { customerId: numCustomerId, key, deletedAt: null },
    });
    if (live) {
      throw new BadRequestException(
        "A lead stage with this name already exists for this workspace.",
      );
    }
    const retired = await this.prisma.leadStage.findFirst({
      where: { customerId: numCustomerId, key, deletedAt: { not: null } },
    });
    if (retired) {
      await this.prisma.leadStage.update({
        where: { id: retired.id },
        data: { key: `${key}__deleted_${retired.id}` },
      });
    }
    return this.prisma.leadStage.create({
      data: {
        name: data.name.trim(),
        key,
        color: data.color || "#0284C7",
        bgColor: data.bgColor || "#E0F2FE",
        borderColor: data.borderColor || "#BAE6FD",
        sortOrder: data.sortOrder !== undefined ? Number(data.sortOrder) : 0,
        isActive: data.isActive !== undefined ? Boolean(data.isActive) : true,
        customerId: numCustomerId,
        emailEnabled:
          data.emailEnabled !== undefined ? Boolean(data.emailEnabled) : true,
        emailTemplateId:
          data.emailTemplateId !== undefined
            ? data.emailTemplateId
              ? Number(data.emailTemplateId)
              : null
            : null,
        whatsappEnabled:
          data.whatsappEnabled !== undefined
            ? Boolean(data.whatsappEnabled)
            : true,
        whatsappTemplateId:
          data.whatsappTemplateId !== undefined
            ? data.whatsappTemplateId
              ? Number(data.whatsappTemplateId)
              : null
            : null,
        emailVariableMapping: data.emailVariableMapping ?? undefined,
        whatsappVariableMapping: data.whatsappVariableMapping ?? undefined,
      },
      include: {
        emailTemplate: { select: { id: true, name: true, key: true } },
        whatsappTemplate: {
          select: {
            id: true,
            name: true,
            templateName: true,
            language: true,
            status: true,
            metaTemplateId: true,
            isLocalActive: true,
          },
        },
      },
    });
  }

  async updateStage(id: number | string, data: any) {
    const updateData: any = {};
    if (data.name !== undefined) {
      updateData.name = data.name.trim();
      updateData.key = data.name
        .trim()
        .toUpperCase()
        .replace(/[\s-]+/g, "_");
    }
    if (data.color !== undefined) updateData.color = data.color;
    if (data.bgColor !== undefined) updateData.bgColor = data.bgColor;
    if (data.borderColor !== undefined)
      updateData.borderColor = data.borderColor;
    if (data.sortOrder !== undefined)
      updateData.sortOrder = Number(data.sortOrder);
    if (data.isActive !== undefined)
      updateData.isActive = Boolean(data.isActive);
    if (data.emailEnabled !== undefined)
      updateData.emailEnabled = Boolean(data.emailEnabled);
    if (data.emailTemplateId !== undefined) {
      updateData.emailTemplateId = data.emailTemplateId
        ? Number(data.emailTemplateId)
        : null;
    }
    if (data.whatsappEnabled !== undefined)
      updateData.whatsappEnabled = Boolean(data.whatsappEnabled);
    if (data.whatsappTemplateId !== undefined) {
      updateData.whatsappTemplateId = data.whatsappTemplateId
        ? Number(data.whatsappTemplateId)
        : null;
    }
    if (data.emailVariableMapping !== undefined) {
      updateData.emailVariableMapping = data.emailVariableMapping;
    }
    if (data.whatsappVariableMapping !== undefined) {
      updateData.whatsappVariableMapping = data.whatsappVariableMapping;
    }

    return this.prisma.leadStage.update({
      where: { id: Number(id) },
      data: updateData,
      include: {
        emailTemplate: { select: { id: true, name: true, key: true } },
        whatsappTemplate: {
          select: {
            id: true,
            name: true,
            templateName: true,
            language: true,
            status: true,
            metaTemplateId: true,
            isLocalActive: true,
          },
        },
      },
    });
  }

  async deleteStage(id: number | string) {
    return this.prisma.leadStage.update({
      where: { id: Number(id) },
      data: { deletedAt: new Date() },
    });
  }

  async retireSharedStage(
    customerId: number,
    stage: {
      key: string;
      name: string;
      color?: string;
      bgColor?: string;
      borderColor?: string;
      sortOrder?: number;
    },
  ) {
    const existing = await this.prisma.leadStage.findFirst({
      where: { customerId, key: stage.key },
    });
    if (existing?.deletedAt) return existing;
    if (existing) {
      return this.prisma.leadStage.update({
        where: { id: existing.id },
        data: { deletedAt: new Date(), isActive: false },
      });
    }
    return this.prisma.leadStage.create({
      data: {
        customerId,
        name: stage.name,
        key: stage.key,
        color: stage.color || "#0284C7",
        bgColor: stage.bgColor || "#E0F2FE",
        borderColor: stage.borderColor || "#BAE6FD",
        sortOrder: stage.sortOrder ?? 0,
        isActive: false,
        deletedAt: new Date(),
      },
    });
  }

  async countLeadsForStage(
    stageId: number | string,
    statusKey?: string,
    customerId?: number | string,
  ) {
    const numStageId = Number(stageId);
    const tenantId = Number(customerId);
    const validStatus =
      statusKey && (Object.values(LeadStatus) as string[]).includes(statusKey);
    const where: any = {
      deletedAt: null,
      ...(Number.isInteger(tenantId) && tenantId > 0
        ? { customerId: tenantId }
        : {}),
      OR: [
        { stageId: numStageId },
        ...(validStatus
          ? [{ stageId: null, status: statusKey as LeadStatus }]
          : []),
      ],
    };
    return this.prisma.lead.count({ where });
  }

  async unassignedStatusCounts(customerId?: number | string) {
    const tenantId = Number(customerId);
    if (
      !Number.isInteger(tenantId) ||
      tenantId <= 0 ||
      typeof this.prisma.lead?.groupBy !== "function"
    )
      return {} as Record<string, number>;
    const rows = await this.prisma.lead.groupBy({
      by: ["status"],
      where: { customerId: tenantId, deletedAt: null, stageId: null },
      _count: { _all: true },
    });
    return Object.fromEntries(
      rows.map((row: { status: string; _count: { _all: number } }) => [
        row.status,
        row._count._all,
      ]),
    );
  }

  async reassignAndDeleteStage(
    customerId: number | string,
    sourceId: number | string,
    targetId: number | string,
  ) {
    const tenantId = Number(customerId);
    const source = await this.findStageById(sourceId);
    const target = await this.findStageById(targetId);
    if (!source || !target) throw new Error("Stage not found");
    if (Number(source.id) === Number(target.id))
      throw new Error("Choose a different lead stage.");
    if (source.customerId != null && Number(source.customerId) !== tenantId)
      throw new Error("This stage belongs to another workspace.");
    if (target.customerId != null && Number(target.customerId) !== tenantId)
      throw new Error(
        "A lead stage cannot be reassigned to a deal stage or another workspace.",
      );
    const validTarget = (Object.values(LeadStatus) as string[]).includes(
      target.key,
    );
    const validSource = (Object.values(LeadStatus) as string[]).includes(
      source.key,
    );
    const where: any = {
      deletedAt: null,
      customerId: tenantId,
      OR: [
        { stageId: Number(source.id) },
        ...(validSource
          ? [{ stageId: null, status: source.key as LeadStatus }]
          : []),
      ],
    };
    const move = this.prisma.lead.updateMany({
      where,
      data: {
        stageId: Number(target.id),
        ...(validTarget ? { status: target.key as LeadStatus } : {}),
      },
    });
    const remove = this.prisma.leadStage.update({
      where: { id: Number(source.id) },
      data: { deletedAt: new Date() },
    });
    if (typeof this.prisma.$transaction === "function")
      return this.prisma.$transaction([move, remove]);
    await move;
    return remove;
  }

  /**
   * Reorder stages — bulk update sortOrder in a single transaction.
   * Validates that every stage ID belongs to the given customer before updating.
   */
  async reorderStages(
    customerId: number | string | undefined,
    stages: { id: number; sortOrder: number }[],
  ) {
    const numCustomerId =
      customerId && !isNaN(Number(customerId)) && Number(customerId) > 0
        ? Number(customerId)
        : null;

    // Validate ownership: all stage IDs must belong to this customer
    if (numCustomerId) {
      const stageIds = stages.map((s) => Number(s.id));
      const owned = await this.prisma.leadStage.findMany({
        where: {
          id: { in: stageIds },
          deletedAt: null,
          OR: [{ customerId: numCustomerId }, { customerId: null }],
        },
        select: { id: true },
      });
      const ownedIds = new Set(owned.map((s) => s.id));
      const invalid = stageIds.filter((id) => !ownedIds.has(id));
      if (invalid.length > 0) {
        throw new Error(
          `Stage IDs [${invalid.join(", ")}] do not belong to this workspace.`,
        );
      }
    }

    // Validate no duplicate sortOrder values
    const orders = stages.map((s) => s.sortOrder);
    if (new Set(orders).size !== orders.length) {
      throw new Error("Duplicate sortOrder values are not allowed.");
    }

    // Bulk update in transaction
    return this.prisma.$transaction(
      stages.map((s) =>
        this.prisma.leadStage.update({
          where: { id: Number(s.id) },
          data: { sortOrder: Number(s.sortOrder) },
        }),
      ),
    );
  }

  /**
   * The lead pipeline needs a New stage even when the workspace already has other lead stages.
   * A deal stage named New is a different record and is not shown on the lead pipeline.
   * An inactive lead stage stays inactive. A previously deleted New stage is not recreated.
   */
  async ensureNewLeadStage(customerId: number | null) {
    if (
      !customerId ||
      typeof this.prisma.leadStage?.findFirst !== "function" ||
      typeof this.prisma.leadStage?.create !== "function"
    )
      return;
    const live = await this.prisma.leadStage.findFirst({
      where: {
        deletedAt: null,
        key: "NEW",
        OR: [{ customerId }, { customerId: null }],
      },
    });
    if (live) return;
    const retired = await this.prisma.leadStage.findFirst({
      where: { customerId, key: "NEW", deletedAt: { not: null } },
    });
    if (retired) return;
    await this.prisma.leadStage.create({
      data: {
        customerId,
        name: "New",
        key: "NEW",
        sortOrder: 1,
        color: "#0284C7",
        bgColor: "#E0F2FE",
        borderColor: "#BAE6FD",
        isActive: true,
        isSystem: true,
      },
    });
  }

  /**
   * Seed the default lead stages for a customer if they don't already have any.
   * Idempotent — safe to call multiple times.
   */
  async ensureDefaultStagesForCustomer(customerId: number | null) {
    const DEFAULT_STAGES = [
      {
        key: "NEW",
        name: "New",
        sortOrder: 1,
        color: "#0284C7",
        bgColor: "#E0F2FE",
        borderColor: "#BAE6FD",
      },
      {
        key: "CONTACTED",
        name: "Contacted",
        sortOrder: 2,
        color: "#D97706",
        bgColor: "#FEF3C7",
        borderColor: "#FDE68A",
      },
      {
        key: "CALL_BACK",
        name: "Call Back",
        sortOrder: 3,
        color: "#8B5CF6",
        bgColor: "#F3E8FF",
        borderColor: "#E9D5FF",
      },
      {
        key: "DETAILS_SENT",
        name: "Details Sent",
        sortOrder: 4,
        color: "#4F46E5",
        bgColor: "#EEF2FF",
        borderColor: "#E0E7FF",
      },
      {
        key: "FOLLOW_UP",
        name: "Follow-Up",
        sortOrder: 5,
        color: "#06B6D4",
        bgColor: "#CFFAFE",
        borderColor: "#A5F3FC",
      },
      {
        key: "VISIT_SCHEDULED",
        name: "Visit Scheduled",
        sortOrder: 6,
        color: "#EA580C",
        bgColor: "#FFEDD5",
        borderColor: "#FED7AA",
      },
      {
        key: "VISIT_DONE",
        name: "Visit Done",
        sortOrder: 7,
        color: "#0891B2",
        bgColor: "#E0F7FA",
        borderColor: "#B2EBF2",
      },
      {
        key: "PROPOSAL_SENT",
        name: "Proposal Sent",
        sortOrder: 8,
        color: "#7C3AED",
        bgColor: "#EDE9FE",
        borderColor: "#DDD6FE",
      },
      {
        key: "NEGOTIATION",
        name: "Negotiation",
        sortOrder: 9,
        color: "#B45309",
        bgColor: "#FFFBEB",
        borderColor: "#FDE68A",
      },
      {
        key: "FINAL_CALL",
        name: "Final Call",
        sortOrder: 10,
        color: "#C2410C",
        bgColor: "#FFF7ED",
        borderColor: "#FED7AA",
      },
      {
        key: "HOT_LEAD",
        name: "Hot Lead",
        sortOrder: 10,
        color: "#EA580C",
        bgColor: "#FFF7ED",
        borderColor: "#FED7AA",
      },
      {
        key: "WON",
        name: "Won",
        sortOrder: 11,
        color: "#15803D",
        bgColor: "#DCFCE7",
        borderColor: "#BBF7D0",
      },
      {
        key: "LOST",
        name: "Lost",
        sortOrder: 12,
        color: "#DC2626",
        bgColor: "#FFF1F2",
        borderColor: "#FECDD3",
      },
    ];

    const existingCount =
      typeof this.prisma.leadStage?.count === "function"
        ? await this.prisma.leadStage.count({
            where: { customerId },
          })
        : 0;

    if (existingCount > 0) return; // Keep the stages already configured for this workspace.
    if (typeof this.prisma.leadStage?.upsert !== "function") return;

    for (const stage of DEFAULT_STAGES) {
      await this.prisma.leadStage.upsert({
        where: {
          customerId_key: { customerId: customerId as any, key: stage.key },
        },
        update: {}, // Don't overwrite existing
        create: {
          customerId,
          name: stage.name,
          key: stage.key,
          sortOrder: stage.sortOrder,
          color: stage.color,
          bgColor: stage.bgColor,
          borderColor: stage.borderColor,
          isActive: true,
          isSystem: true,
          emailEnabled: true,
          // Template mappings are explicit foreign-key choices in Stage Management.
          // Do not infer them from stage/template names or attach another tenant's template.
          emailTemplateId: null,
          whatsappEnabled: true,
          whatsappTemplateId: null,
        },
      });
    }
  }

  async addImage(
    leadId: number,
    data: { url: string; key?: string; caption?: string; isPrimary?: boolean },
  ) {
    const existingCount =
      typeof this.prisma.leadImage?.count === "function"
        ? await this.prisma.leadImage.count({ where: { leadId } })
        : 0;
    const shouldBePrimary = data.isPrimary ?? existingCount === 0;

    if (
      shouldBePrimary &&
      existingCount > 0 &&
      typeof this.prisma.leadImage?.updateMany === "function"
    ) {
      await this.prisma.leadImage.updateMany({
        where: { leadId, isPrimary: true },
        data: { isPrimary: false },
      });
    }

    return this.prisma.leadImage.create({
      data: {
        leadId,
        url: data.url,
        key: data.key,
        caption: data.caption,
        isPrimary: shouldBePrimary,
      },
    });
  }

  async findImageById(leadId: number, imageId: number) {
    return this.prisma.leadImage.findFirst({
      where: { id: imageId, leadId },
    });
  }

  async findImagesByLeadId(leadId: number) {
    return this.prisma.leadImage.findMany({
      where: { leadId },
      orderBy: [{ isPrimary: "desc" }, { createdAt: "desc" }],
    });
  }

  async setPrimaryImage(leadId: number, imageId: number) {
    if (typeof this.prisma.leadImage?.updateMany === "function") {
      await this.prisma.leadImage.updateMany({
        where: { leadId },
        data: { isPrimary: false },
      });
    }
    return this.prisma.leadImage.update({
      where: { id: imageId },
      data: { isPrimary: true },
    });
  }

  async deleteImage(leadId: number, imageId: number) {
    const imgToDelete = await this.prisma.leadImage.findFirst({
      where: { id: imageId, leadId },
    });
    const result = await this.prisma.leadImage.deleteMany({
      where: { id: imageId, leadId },
    });

    // If the deleted image was primary, set the next most recent image as primary
    if (imgToDelete?.isPrimary) {
      const nextPrimary = await this.prisma.leadImage.findFirst({
        where: { leadId },
        orderBy: { createdAt: "desc" },
      });
      if (nextPrimary) {
        await this.prisma.leadImage.update({
          where: { id: nextPrimary.id },
          data: { isPrimary: true },
        });
      }
    }

    return result;
  }

  public async findAuthenticatedVisitor(
    customerId: number | string,
    user: any,
  ) {
    if (!user?.id || !Number(customerId)) return null;
    return this.prisma.employee.findFirst({
      where: {
        customerId: Number(customerId),
        userId: Number(user.id),
        status: "ACTIVE",
        mobileLoginEnabled: true,
      },
      include: { designation: true },
    });
  }

  public isTelecallerOrBpoStaff(user: any): boolean {
    if (!user) return false;
    if (this.isVisitorEmployee(user)) return false;
    const cat = String(user.crmCategory || user.employee?.crmCategory || "")
      .trim()
      .toUpperCase();
    if (cat === "BPO") return true;
    const rawRole = String(user.role || user.roleType || "")
      .trim()
      .toUpperCase();
    if (rawRole.includes("BPO")) return true;
    const tele =
      rawRole.includes("TELECALL") ||
      rawRole.includes("TELE_CALL") ||
      rawRole.includes("TELESALES") ||
      rawRole.includes("TELE_SALES");
    if (tele) return true;
    const desig = (
      user.employee?.designation?.name ||
      user.designation?.name ||
      user.employee?.designationName ||
      ""
    )
      .toString()
      .trim()
      .toUpperCase();
    if (
      desig.includes("BPO") ||
      desig.includes("TELECALL") ||
      desig.includes("TELESALES")
    )
      return true;
    return false;
  }

  public isVisitorEmployee(user: any): boolean {
    if (!user) return false;
    const rawDesig = user.employee?.designation || user.designation;
    const desigName = (
      (typeof rawDesig === "object" ? rawDesig?.name : rawDesig) ||
      user.employee?.designationName ||
      user.designationName ||
      ""
    )
      .toString()
      .trim()
      .toUpperCase();
    const desigCode = (
      (typeof rawDesig === "object" ? rawDesig?.code : null) ||
      user.employee?.designation?.code ||
      user.employee?.designationCode ||
      user.designationCode ||
      ""
    )
      .toString()
      .trim()
      .toUpperCase();
    const allRoles = [
      ...(Array.isArray(user.roles) ? user.roles : []),
      ...(user.userRoles?.map((ur: any) => ur.role?.name || ur.role?.type) ||
        []),
      user.role,
      user.roleType,
    ]
      .filter(Boolean)
      .map((r: any) => String(r).trim().toUpperCase());

    return (
      desigName.includes("FIELD_SALES_EXECUTIVE") ||
      desigName.includes("FIELD SALES") ||
      desigCode.includes("FIELD_SALES") ||
      desigName.includes("VISITOR") ||
      desigCode.includes("VISITOR") ||
      desigName.includes("FIELD VISIT") ||
      desigName === "VISIT" ||
      desigCode === "VISIT" ||
      allRoles.some(
        (r: string) =>
          r.includes("FIELD_SALES_EXECUTIVE") ||
          r.includes("FIELD SALES") ||
          r.includes("VISITOR") ||
          r === "VISIT",
      )
    );
  }

  public async isVisitorUser(user: any): Promise<boolean> {
    if (!user) return false;
    if (this.isVisitorEmployee(user)) return true;

    const empId = user.employee?.id ?? user.employeeId;
    if (empId && this.prisma) {
      try {
        const emp = await this.prisma.employee.findUnique({
          where: { id: Number(empId) },
          include: { designation: true },
        });
        if (emp?.designation) {
          const dName = (emp.designation.name || "").trim().toUpperCase();
          const dCode = (emp.designation.code || "").trim().toUpperCase();
          if (
            dName.includes("FIELD_SALES_EXECUTIVE") ||
            dName.includes("FIELD SALES") ||
            dCode.includes("FIELD_SALES") ||
            dName.includes("VISITOR") ||
            dCode.includes("VISITOR") ||
            dName.includes("FIELD VISIT") ||
            dName === "VISIT" ||
            dCode === "VISIT"
          ) {
            return true;
          }
        }
      } catch (_) {}
    }

    if (!user.employee && user.id && this.prisma) {
      try {
        const emp = await this.prisma.employee.findFirst({
          where: { userId: user.id },
          include: { designation: true },
        });
        if (emp?.designation) {
          const dName = (emp.designation.name || "").trim().toUpperCase();
          const dCode = (emp.designation.code || "").trim().toUpperCase();
          if (
            dName.includes("FIELD_SALES_EXECUTIVE") ||
            dName.includes("FIELD SALES") ||
            dCode.includes("FIELD_SALES") ||
            dName.includes("VISITOR") ||
            dCode.includes("VISITOR") ||
            dName.includes("FIELD VISIT") ||
            dName === "VISIT" ||
            dCode === "VISIT"
          ) {
            return true;
          }
        }
      } catch (_) {}
    }

    return false;
  }
}
