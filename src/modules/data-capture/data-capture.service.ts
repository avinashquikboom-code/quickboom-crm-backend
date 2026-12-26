import { LEAD_DELETED_STATUS, actorFromUser } from './lead-deletion-sync.util';
import { S3Service } from '../s3/s3.service';
import { Injectable, Logger, BadRequestException, ForbiddenException, NotFoundException, UnauthorizedException, HttpException, HttpStatus, Inject, Optional, forwardRef, OnModuleInit } from '@nestjs/common';
import PDFDocument = require('pdfkit');
import { drawPdfHeaderLogo } from '../../common/utils/report-branding.util';
import { RecordCreatedFrom } from '@prisma/client';
import { Response } from 'express';
import { isUserAdmin, isUserSuperAdmin } from '../../common/utils/role.util';
import { resolveCreatedFrom } from '../../common/utils/platform.util';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'crypto';
import axios from 'axios';
import { googlePhotoResource, isPlaceholderPhoto } from './google-photo';
import { PhotoLookupCache } from './photo-lookup-cache';
import { PrismaService } from '../../prisma/prisma.service';
import { LeadService } from '../lead/lead.service';
import { createLeadCreatedOutbox } from '../lead/lead-stage-outbox';
import {
  ExtractPlacesDto,
  ImportToLeadsDto,
  CreateDataCaptureDto,
  UpdateDataCaptureDto,
  DataCaptureQueryDto,
  RejectDataCaptureDto,
  BulkActionDto,
  CreateLeadFromPlaceDto,
  CaptureSessionQueryDto,
  ManageEmployeeQuotaDto,
  BulkManageQuotaDto,
} from './dto/data-capture.dto';
import { IntegrationSettingsService } from '../integration-settings/integration-settings.service';
import { GoogleMapsUsageService } from '../google-maps-usage/google-maps-usage.service';
import { NotificationService } from '../notification/notification.service';
import { ContactExtractor } from '../../common/utils/contact-extractor.util';
import { CSV_IMPORT_MAX_BYTES, CSV_LEAD_FIELDS, CsvLeadField, mapCsvRow, parseCsvBuffer, validateCsvLeadRow } from './csv-import.util';
import {
  CapturedPlace,
  ExtractionJob,
  ExtractionUsageSummary,
  DuplicateMatch,
  GooglePlacePhoto,
  SocialMediaHandles,
} from './interfaces/captured-place.interface';

@Injectable()
export class DataCaptureService implements OnModuleInit {
  private readonly logger = new Logger(DataCaptureService.name);
  private readonly photoLookups = new PhotoLookupCache();

  // Field mask explicitly selecting only required fields (NO WILDCARD)
  private readonly googleFieldMask = [
    'places.id',
    'places.displayName',
    'places.formattedAddress',
    'places.location',
    'places.primaryType',
    'places.primaryTypeDisplayName',
    'places.types',
    'places.businessStatus',
    'places.googleMapsUri',
    'places.internationalPhoneNumber',
    'places.nationalPhoneNumber',
    'places.websiteUri',
    'places.rating',
    'places.userRatingCount',
    'places.photos',
    'places.attributions',
    'places.addressComponents',
    'places.regularOpeningHours',
    'nextPageToken',
  ].join(',');

  /**
  /**
   * Category photos helper - strictly returns empty array to prevent injecting dummy/stock photos (PART 24).
   */
  getCategoryPhotos(_category: string, _businessName: string, _count = 2): GooglePlacePhoto[] {
    return [];
  }

  /**
   * Resolve Google Places photo references to structured GooglePlacePhoto objects and displayable URLs.
   * Safe proxy URL is generated to avoid leaking API keys or hitting browser CORS restrictions.
   */
  private resolveGooglePhotos(
    rawPlace: any,
    apiKey: string,
    maxPhotos = 10,
  ): GooglePlacePhoto[] {
    if (!rawPlace?.photos || !Array.isArray(rawPlace.photos) || rawPlace.photos.length === 0) {
      return [];
    }
    const googlePhotos: GooglePlacePhoto[] = [];
    for (const photo of rawPlace.photos.slice(0, maxPhotos)) {
      if (!photo) continue;
      // Pre-resolved full URL string
      if (typeof photo === 'string' && photo.trim().startsWith('http')) {
        googlePhotos.push({
          name: `places/${rawPlace?.id || 'photo'}/photos/${googlePhotos.length + 1}`,
          url: photo.trim(),
        });
        continue;
      }
      // Pre-resolved object with URL
      if (photo.url && typeof photo.url === 'string' && photo.url.trim().startsWith('http')) {
        googlePhotos.push({
          name: photo.name ? String(photo.name) : `places/${rawPlace?.id || 'photo'}/photos/${googlePhotos.length + 1}`,
          url: photo.url.trim(),
          width: typeof photo.width === 'number' ? photo.width : (typeof photo.widthPx === 'number' ? photo.widthPx : undefined),
          height: typeof photo.height === 'number' ? photo.height : (typeof photo.heightPx === 'number' ? photo.heightPx : undefined),
        });
        continue;
      }

      const ref = photo?.name || photo?.photoReference || photo?.photo_reference;
      if (!ref) continue;
      try {
        const photoName = String(ref).startsWith('places/') ? ref : `places/${rawPlace.id}/photos/${ref}`;
        // Safe proxy URL hiding API credentials and resolving via server
        const url = `/api/v1/data-capture/photo?ref=${encodeURIComponent(photoName)}`;
        const width = photo.widthPx || photo.width || undefined;
        const height = photo.heightPx || photo.height || undefined;
        googlePhotos.push({
          name: photoName,
          url,
          width: typeof width === 'number' ? width : undefined,
          height: typeof height === 'number' ? height : undefined,
        });
      } catch (_) {}
    }
    return googlePhotos;
  }

  /**
   * Authoritative resolution of Employee and User identity from employee code, ID, or user ID.
   */
  public async resolveTargetEmployee(
    identifier: any,
    customerId: number,
  ): Promise<{ id: number; userId: number | null; employeeCode: string } | null> {
    if (!identifier) return null;
    const strVal = String(identifier).trim();
    if (!strVal || strVal === 'N/A' || strVal === 'null') return null;
    const numVal = Number(strVal);

    try {
      const emp = await this.prisma.employee.findFirst({
        where: {
          ...(customerId > 0 ? { customerId } : {}),
          status: 'ACTIVE',
          OR: [
            { employeeCode: { equals: strVal, mode: 'insensitive' } },
            ...(!isNaN(numVal) && numVal > 0 ? [{ id: numVal }, { userId: numVal }] : []),
          ],
        },
        select: { id: true, userId: true, employeeCode: true },
      });
      if (emp) return emp;

      return await this.prisma.employee.findFirst({
        where: {
          ...(customerId > 0 ? { customerId } : {}),
          OR: [
            { employeeCode: { equals: strVal, mode: 'insensitive' } },
            ...(!isNaN(numVal) && numVal > 0 ? [{ id: numVal }, { userId: numVal }] : []),
          ],
        },
        select: { id: true, userId: true, employeeCode: true },
      });
    } catch (_) {
      return null;
    }
  }

  private assertCsvImportAdmin(user: any, customerId: number) {
    if (!isUserAdmin(user)) {
      throw new ForbiddenException('Only an authorized admin can import and assign CSV leads.');
    }
    if (!isUserSuperAdmin(user) && Number(user.customerId) !== customerId) {
      throw new ForbiddenException('The importing user does not belong to this tenant.');
    }
  }

  private validateCsvMapping(headers: string[], mapping: Record<string, string>) {
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) throw new BadRequestException('Column mapping is required.');
    const normalized: Record<string, string> = {};
    for (const field of CSV_LEAD_FIELDS) {
      const header = mapping[field];
      if (header == null || header === '') continue;
      if (typeof header !== 'string' || !headers.includes(header)) throw new BadRequestException(`Invalid CSV column mapping for ${field}.`);
      normalized[field] = header;
    }
    if (!normalized.businessName && !normalized.title) throw new BadRequestException('Map a CSV column to Lead Name or Company Name.');
    return normalized;
  }

  async previewCsvFile(customerId: string | number, user: any, file: Express.Multer.File) {
    const tenantId = this.requireTenant(customerId);
    this.assertCsvImportAdmin(user, tenantId);
    const parsed = parseCsvBuffer(file?.buffer);
    return {
      fileName: String(file.originalname || 'import.csv').split(/[\\/]/).pop()?.slice(0, 180) || 'import.csv',
      headers: parsed.headers,
      totalRows: parsed.rows.length,
      previewRows: parsed.rows.slice(0, 20).map((row) => ({ rowNumber: row.rowNumber, values: row.values, error: row.error })),
    };
  }

  private async inspectCsvImport(buffer: Buffer, mappingInput: Record<string, string>, customerId: number) {
    if (!Buffer.isBuffer(buffer) || buffer.length > CSV_IMPORT_MAX_BYTES) throw new BadRequestException('CSV files must be 5 MB or smaller.');
    const { headers, rows } = parseCsvBuffer(buffer);
    const mapping = this.validateCsvMapping(headers, mappingInput);
    const seen = new Set<string>();
    const outcomes = [] as Array<{ rowNumber: number; fields: Partial<Record<CsvLeadField, string>>; valid: boolean; duplicate: boolean; errors: string[]; identity: string }>;
    for (const row of rows) {
      const fields = mapCsvRow(headers, row.values, mapping);
      const errors = row.error ? [row.error] : validateCsvLeadRow(fields);
      if (!row.values.some((value) => value.trim())) errors.push('Row is empty.');
      const phoneDigits = String(fields.phone || '').replace(/\D/g, '');
      const email = String(fields.email || '').trim().toLowerCase();
      const identity = phoneDigits.length >= 8 ? `phone:${phoneDigits.slice(-10)}` : email ? `email:${email}` : `name:${String(fields.businessName || fields.title || '').trim().toLowerCase()}|address:${String(fields.address || '').trim().toLowerCase()}`;
      let duplicate = false;
      if (!errors.length) {
        if (seen.has(identity)) duplicate = true;
        else seen.add(identity);
        const sourceRecordId = `csv-import:${createHash('sha256').update(identity).digest('hex')}`;
        if (!duplicate) {
          const leadWhere: any[] = [{ sourceRecordId }];
          if (email) leadWhere.push({ email: { equals: email, mode: 'insensitive' } });
          if (phoneDigits.length >= 8) leadWhere.push({ phone: { contains: phoneDigits.slice(-10) } });
          duplicate = Boolean(await this.prisma.lead.findFirst({
            where: { customerId, deletedAt: null, OR: leadWhere },
            select: { id: true },
          }));
        }
      }
      outcomes.push({ rowNumber: row.rowNumber, fields, valid: !errors.length && !duplicate, duplicate, errors: duplicate ? ['Duplicate lead; skipped.'] : errors, identity });
    }
    return { headers, rows: outcomes, mapping };
  }

  async previewCsvLeadImport(customerId: string | number, user: any, file: Express.Multer.File, mapping: Record<string, string>) {
    const tenantId = this.requireTenant(customerId);
    this.assertCsvImportAdmin(user, tenantId);
    const inspected = await this.inspectCsvImport(file?.buffer, mapping, tenantId);
    const invalidRows = inspected.rows.filter((row) => !row.valid && !row.duplicate).length;
    const duplicateRows = inspected.rows.filter((row) => row.duplicate).length;
    const validRows = inspected.rows.filter((row) => row.valid).length;
    return {
      fileName: String(file.originalname || 'import.csv').split(/[\\/]/).pop()?.slice(0, 180) || 'import.csv',
      headers: inspected.headers,
      previewRows: inspected.rows.slice(0, 20).map((row) => ({ rowNumber: row.rowNumber, values: row.fields })),
      rowErrors: inspected.rows.filter((row) => row.errors.length).map((row) => ({ rowNumber: row.rowNumber, duplicate: row.duplicate, errors: row.errors })),
      totalRows: inspected.rows.length,
      validRows,
      invalidRows,
      duplicateRows,
      readyToImport: validRows,
    };
  }

  async importCsvLeads(customerId: string | number, user: any, file: Express.Multer.File, mapping: Record<string, string>, employeeId: number | string, req?: any) {
    const tenantId = this.requireTenant(customerId);
    this.assertCsvImportAdmin(user, tenantId);
    const selectedEmployeeId = Number(employeeId);
    if (!Number.isInteger(selectedEmployeeId) || selectedEmployeeId <= 0) throw new BadRequestException('Select an active employee for assignment.');
    const employee = await this.prisma.employee.findFirst({
      where: {
        id: selectedEmployeeId,
        customerId: tenantId,
        status: 'ACTIVE',
        userId: { not: null },
        user: { is: { isActive: true, deletedAt: null } },
      },
      select: { id: true, userId: true, employeeCode: true },
    });
    if (!employee?.userId) throw new BadRequestException('Selected employee is not active or eligible for lead assignment.');
    const inspected = await this.inspectCsvImport(file?.buffer, mapping, tenantId);
    const batchId = randomUUID();
    const fileName = String(file.originalname || 'import.csv').split(/[\\/]/).pop()?.slice(0, 180) || 'import.csv';
    const accepted = inspected.rows.filter((row) => row.valid);
    const storedRows: Array<{ captureId: number; rowNumber: number }> = [];
    for (const row of accepted) {
      const fields = row.fields;
      const sourceRecordId = `csv-import:${createHash('sha256').update(row.identity).digest('hex')}`;
      const place = await this.prisma.dataCapturePlace.create({
        data: {
          customerId: tenantId,
          businessName: fields.businessName || fields.title!,
          phone: fields.phone || null,
          email: fields.email || null,
          website: fields.website || null,
          address: fields.address || null,
          category: fields.category || null,
          source: fields.source || 'CSV_IMPORT',
          sourceRecordId,
          status: 'CAPTURED',
          rawData: {
            city: fields.city || null,
            state: fields.state || null,
            country: fields.country || null,
            csvLeadTitle: fields.title || null,
            import: { type: 'CSV', batchId, fileName, rowNumber: row.rowNumber },
          },
          createdFrom: resolveCreatedFrom(req, user, RecordCreatedFrom.ADMIN_PANEL),
        },
        select: { id: true },
      });
      storedRows.push({ captureId: place.id, rowNumber: row.rowNumber });
    }

    const rowResults = inspected.rows.filter((row) => !row.valid).map((row) => ({ rowNumber: row.rowNumber, status: row.duplicate ? 'DUPLICATE' : 'INVALID', errors: row.errors }));
    let imported = 0;
    let importDuplicates = 0;
    let failed = 0;
    if (storedRows.length) {
      const result = await this.importToLeads(tenantId, user, {
        assignedToId: employee.employeeCode,
        places: storedRows.map(({ captureId, rowNumber }) => {
          const row = accepted.find((candidate) => candidate.rowNumber === rowNumber);
          return { id: captureId, independentFields: { title: row?.fields.title, companyName: row?.fields.businessName } };
        }),
      }, req);
      imported = result.imported;
      importDuplicates = result.skippedDuplicates;
      failed = result.failed;
      const byCapture = new Map(storedRows.map((entry) => [entry.captureId, entry.rowNumber]));
      (result.records || []).forEach((record: any) => {
        if (record.failed) rowResults.push({ rowNumber: byCapture.get(Number(record.captureId)) || 0, status: 'FAILED', errors: [record.error || 'Import failed.'] });
        else if (record.duplicate) rowResults.push({ rowNumber: byCapture.get(Number(record.captureId)) || 0, status: 'DUPLICATE', errors: ['Duplicate lead; skipped.'] });
      });
    }
    return {
      batchId,
      fileName,
      assignedEmployee: { id: employee.id, userId: employee.userId, employeeCode: employee.employeeCode },
      totalRows: inspected.rows.length,
      validRows: accepted.length,
      imported,
      duplicateRows: inspected.rows.filter((row) => row.duplicate).length + importDuplicates,
      invalidRows: inspected.rows.filter((row) => !row.valid && !row.duplicate).length,
      failed,
      rowResults,
      message: `${imported} lead(s) imported and assigned. ${importDuplicates + inspected.rows.filter((row) => row.duplicate).length} duplicate(s) skipped; ${failed + inspected.rows.filter((row) => !row.valid && !row.duplicate).length} row(s) failed validation or import.`,
    };
  }

  /**
   * Helper to normalize raw or stored photos into structured GooglePlacePhoto objects and URL array.
   */
  private mergeStoredPhotos(...fields: unknown[]): { googlePhotos: GooglePlacePhoto[]; photos: string[] } {
    const byUrl = new Map<string, GooglePlacePhoto>();
    for (const field of fields) {
      for (const photo of this.normalizeStoredPhotos(field).googlePhotos) {
        if (!byUrl.has(photo.url)) byUrl.set(photo.url, photo);
      }
    }
    return { googlePhotos: [...byUrl.values()], photos: [...byUrl.keys()] };
  }

  private normalizeStoredPhotos(photosField: any): { googlePhotos: GooglePlacePhoto[]; photos: string[] } {
    if (!photosField) {
      return { googlePhotos: [], photos: [] };
    }
    let list: any[] = [];
    if (Array.isArray(photosField)) {
      list = photosField;
    } else if (typeof photosField === 'string') {
      try {
        const parsed = JSON.parse(photosField);
        if (Array.isArray(parsed)) list = parsed;
        else if (typeof parsed === 'string') list = [parsed];
        else if (parsed && typeof parsed === 'object') {
          if (Array.isArray(parsed.googlePhotos)) list = parsed.googlePhotos;
          else if (Array.isArray(parsed.photos)) list = parsed.photos;
          else list = [parsed];
        }
      } catch {
        list = [photosField];
      }
    } else if (typeof photosField === 'object') {
      if (Array.isArray(photosField.googlePhotos)) {
        list = photosField.googlePhotos;
      } else if (Array.isArray(photosField.photos)) {
        list = photosField.photos;
      } else {
        list = [photosField];
      }
    }

    const googlePhotos: GooglePlacePhoto[] = [];
    const photos: string[] = [];

    for (const item of list) {
      if (!item) continue;
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed.length > 0) {
          let decoded = trimmed;
          try { decoded = decodeURIComponent(trimmed); } catch { decoded = trimmed; }
          const resource = googlePhotoResource(decoded) || googlePhotoResource(trimmed);
          const resourceMatch = resource ? [resource] : decoded.match(/(places\/[^/?&]+\/photos\/[^/?&]+)/);
          if (trimmed.includes('places.googleapis.com') || resourceMatch) {
            const name = resource || (resourceMatch ? resourceMatch[1] : `places/photo/${googlePhotos.length + 1}`);
            const safeUrl = `/api/v1/data-capture/photo?ref=${encodeURIComponent(name)}`;
            photos.push(safeUrl);
            googlePhotos.push({ name, url: safeUrl });
          } else {
            photos.push(trimmed);
            const match = trimmed.match(/(places\/[^/?&]+\/photos\/[^?&/]+)/);
            const name = match ? match[1] : `places/photo/${googlePhotos.length + 1}`;
            googlePhotos.push({
              name,
              url: trimmed,
            });
          }
        }
      } else if (typeof item === 'object') {
        const sourceUrl = item.url || item.secure_url || item.photoUrl || item.imageUrl;
        let url = typeof sourceUrl === 'string' ? sourceUrl.trim() : '';
        let name = item.name || item.photoReference || item.photo_reference
          ? String(item.name || item.photoReference || item.photo_reference).trim()
          : undefined;
        if (url.includes('places.googleapis.com')) {
          const match = url.match(/(places\/[^/?&]+\/photos\/[^/?&]+)/);
          name = match ? match[1] : (name || `places/photo/${googlePhotos.length + 1}`);
          url = `/api/v1/data-capture/photo?ref=${encodeURIComponent(name)}`;
        } else if (!url && name) {
          const resourceName = name.match(/(places\/[^/?&]+\/photos\/[^/?&]+)/)?.[1];
          if (resourceName) {
            name = resourceName;
            url = `/api/v1/data-capture/photo?ref=${encodeURIComponent(name)}`;
          }
        }
        if (url) {
          photos.push(url);
          googlePhotos.push({
            name: name || `places/photo/${googlePhotos.length + 1}`,
            url,
            width: typeof item.width === 'number' ? item.width : undefined,
            height: typeof item.height === 'number' ? item.height : undefined,
          });
        }
      }
    }

    return { googlePhotos, photos };
  }

  /**
   * Safely proxies and resolves Google Places photos or CDN images without exposing server API keys
   */
  async proxyPhoto(
    photoRef: string | undefined,
    maxHeight: number | undefined,
    maxWidth: number | undefined,
    res: Response,
    onUnavailable?: () => Promise<void>,
  ): Promise<void> {
    const rawRef = (photoRef || '').trim();
    if (!rawRef) {
      res.status(400).send('Photo reference or URL is required');
      return;
    }
    if (isPlaceholderPhoto(rawRef)) {
      res.status(404).json({ success: false, message: 'Photo unavailable' });
      return;
    }

    if (
      (rawRef.startsWith('https://lh3.googleusercontent.com') || rawRef.startsWith('http://lh3.googleusercontent.com')) &&
      !isPlaceholderPhoto(rawRef)
    ) {
      res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800');
      res.redirect(302, rawRef);
      return;
    }

    const targetPhotoName = googlePhotoResource(rawRef);
    const h = maxHeight && !isNaN(Number(maxHeight)) ? Math.min(Math.max(Number(maxHeight), 50), 1600) : 400;
    const w = maxWidth && !isNaN(Number(maxWidth)) ? Math.min(Math.max(Number(maxWidth), 50), 1600) : 400;

    const mapsConfig = await this.integrationSettingsService.getGoogleMapsConfig();
    const apiKey = mapsConfig?.apiKey;
    const usableKey = Boolean(apiKey && apiKey !== 'YOUR_GOOGLE_MAPS_API_KEY_HERE' && apiKey !== 'AIzaSyFakeKey');

    if (usableKey && targetPhotoName) {
      try {
        const lookup = await this.photoLookups.get(
          `https://places.googleapis.com/v1/${targetPhotoName}/media`,
          { timeout: 12000, headers: { 'X-Goog-Api-Key': apiKey }, params: { maxHeightPx: h, maxWidthPx: w, skipHttpRedirect: true }, validateStatus: () => true },
        );
        if (lookup.status === 429) {
          res.setHeader('Retry-After', lookup.headers?.['retry-after'] || '60');
          res.setHeader('Cache-Control', 'no-store');
          res.status(429).json({ success: false, message: 'Photo service temporarily rate limited' });
          return;
        }
        const photoUri = lookup.data?.photoUri;
        if (lookup.status < 300 && typeof photoUri === 'string' && photoUri.startsWith('https://')) {
          this.logger.log(`[LEAD_IMAGE] photo resource resolved status=${lookup.status}`);
          res.setHeader('Cache-Control', 'private, max-age=300');
          res.redirect(302, photoUri);
          return;
        }
        this.logger.warn(`[LEAD_IMAGE] photo lookup status=${lookup.status} hasUri=${Boolean(photoUri)}`);
      } catch (err: any) {
        this.logger.warn(`[Google Places Photo Proxy] Live resolution failed: ${err.message}`);
      }
      try {
        const image = await axios.get(
          `https://places.googleapis.com/v1/${targetPhotoName}/media`,
          { timeout: 15000, responseType: 'stream', headers: { 'X-Goog-Api-Key': apiKey }, params: { maxHeightPx: h, maxWidthPx: w }, maxRedirects: 5, validateStatus: () => true },
        );
        const type = String(image.headers['content-type'] || '');
        if (image.status < 300 && type.startsWith('image/')) {
          res.setHeader('Content-Type', type);
          res.setHeader('Cache-Control', 'private, max-age=300');
          image.data.pipe(res);
          return;
        }
        image.data?.resume?.();
        this.logger.warn(`[LEAD_IMAGE] photo bytes status=${image.status} type=${type || 'none'}`);
      } catch (err: any) {
        this.logger.warn(`[Google Places Photo Proxy] Image stream failed: ${err.message}`);
      }
    }

    if ((rawRef.startsWith('http://') || rawRef.startsWith('https://')) && !isPlaceholderPhoto(rawRef) && !rawRef.includes('places.googleapis.com') && !rawRef.includes('AIzaSy')) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.redirect(302, rawRef);
      return;
    }

    if (onUnavailable) return onUnavailable();
    res.status(404).json({ success: false, message: 'Photo unavailable' });
  }

  /**
   * Safely proxies photo by place ID and index
   */
  async proxyPlacePhoto(
    placeIdOrGoogleId: string,
    photoIndex: number | undefined,
    res: Response,
    refresh = false,
  ): Promise<void> {
    const rawId = String(placeIdOrGoogleId || '').trim();
    const numId = Number(rawId);
    let place = Number.isInteger(numId) && numId > 0
      ? await this.prisma.dataCapturePlace.findFirst({
          where: { id: numId, deletedAt: null },
          select: { id: true, googlePlaceId: true, businessName: true, category: true, photos: true, rawData: true },
        })
      : null;

    if (!place && rawId) {
      place = await this.prisma.dataCapturePlace.findFirst({
        where: { googlePlaceId: rawId, deletedAt: null },
        select: { id: true, googlePlaceId: true, businessName: true, category: true, photos: true, rawData: true },
      });
    }

        const placeId = String(place?.googlePlaceId || rawId).trim().replace(/^places\//, '');
    if (!placeId || placeId.startsWith('custom_') || placeId === 'N/A') {
      res.status(404).send('Place not found');
      return;
    }

    let storedPhotos = place && !refresh
      ? [place.photos, (place.rawData as any)?.photos, (place.rawData as any)?.googlePhotos]
          .map((value) => this.normalizeStoredPhotos(value).googlePhotos)
          .find((photos) => photos.length > 0) ?? []
      : [];

    // Imported leads may retain their Google Place ID while the capture record
    // has no photo (or has already been removed). Resolve the real Places photo
    // resource on demand using the existing server-side Maps credentials.
    const usedStoredPhotos = storedPhotos.length > 0;
    if (!usedStoredPhotos) {
      try {
        const config = await this.integrationSettingsService.getGoogleMapsConfig();
        const apiKey = config?.apiKey?.trim();
        if (
          !config?.isEnabled ||
          !apiKey ||
          apiKey === 'YOUR_GOOGLE_MAPS_API_KEY_HERE' ||
          apiKey === 'AIzaSyFakeKey'
        ) {
          this.logger.warn(`[LEAD_IMAGE] placeId=${placeId} photoFetchStatus=skipped reason=maps_not_configured`);
          res.status(404).json({ success: false, message: 'Google Maps photo integration is not configured' });
          return;
        }
        const response = await this.photoLookups.get(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
          headers: { 'X-Goog-Api-Key': apiKey, 'X-Goog-FieldMask': 'photos' },
          timeout: 12000,
          validateStatus: () => true,
        });
        if (response.status === 429) {
          res.setHeader('Retry-After', response.headers?.['retry-after'] || '60');
          res.setHeader('Cache-Control', 'no-store');
        }
        if (response.status >= 400) {
          this.logger.warn(`[LEAD_IMAGE] placeId=${placeId} photoFetchStatus=failed status=${response.status}`);
          res.status(response.status === 429 ? 429 : 404).json({ success: false, message: 'Google Places photo lookup failed' });
          return;
        }
        storedPhotos = this.resolveGooglePhotos({ id: placeId, photos: response.data?.photos }, apiKey);
        this.logger.log(`[LEAD_IMAGE] placeId=${placeId} photoFetchStatus=${storedPhotos.length ? 'success' : 'empty'}`);
        if (place && storedPhotos.length) {
          try {
            await this.prisma.dataCapturePlace.update({
              where: { id: place.id },
              data: { photos: [
                ...this.normalizeStoredPhotos(place.photos).photos.filter((url) => !googlePhotoResource(url)),
                ...storedPhotos.map((photo) => photo.name || photo.url),
              ] },
            });
          } catch (error: any) {
            this.logger.warn(`[LEAD_IMAGE] placeId=${placeId} photoCacheStatus=failed reason=${error?.message || 'unknown'}`);
          }
        }
      } catch (error: any) {
        this.logger.warn(`[LEAD_IMAGE] placeId=${placeId} photoFetchStatus=failed reason=${error?.message || 'unknown'}`);
        res.status(502).json({ success: false, message: 'Google Places photo lookup failed' });
        return;
      }
    }

    const idx = photoIndex !== undefined && Number.isInteger(Number(photoIndex)) ? Number(photoIndex) : 0;
    const selected = storedPhotos[idx] || storedPhotos[0];
    if (selected?.name) {
      return this.proxyPhoto(
        selected.name, 800, 800, res,
        usedStoredPhotos ? () => this.proxyPlacePhoto(rawId, photoIndex, res, true) : undefined,
      );
    }
    if (selected?.url) {
      return this.proxyPhoto(selected.url, 800, 800, res);
    }

    this.logger.warn(`[LEAD_IMAGE] placeId=${placeId} photoAvailable=false`);
    res.status(404).send('No photo available for this place');
  }

  /**
   * Backwards-compatible string URLs resolver
   */
  private resolveGooglePhotoUrls(rawPlace: any, apiKey: string, maxPhotos = 5): string[] {
    return this.resolveGooglePhotos(rawPlace, apiKey, maxPhotos).map((p) => p.url);
  }

  /**
   * Helper to normalize a social media URL or handle
   */
  private normalizeSocialUrl(platform: string, rawVal: any): string | undefined {
    if (!rawVal || typeof rawVal !== 'string') return undefined;
    let val = rawVal.trim();
    if (!val || val === 'N/A' || val === 'null' || val === 'undefined') return undefined;
    const key = platform.toLowerCase();
    const handle = val.replace(/^@/, '');
    const handleProfiles: Record<string, { pattern: RegExp; prefix: string }> = {
      instagram: { pattern: /^[a-z0-9._]{2,30}$/i, prefix: 'https://www.instagram.com/' },
      facebook: { pattern: /^[a-z0-9.]{5,50}$/i, prefix: 'https://www.facebook.com/' },
      youtube: { pattern: /^[a-z0-9_-]{3,30}$/i, prefix: 'https://www.youtube.com/@' },
      twitter: { pattern: /^[a-z0-9_]{1,15}$/i, prefix: 'https://x.com/' },
      x: { pattern: /^[a-z0-9_]{1,15}$/i, prefix: 'https://x.com/' },
      tiktok: { pattern: /^[a-z0-9._-]{2,24}$/i, prefix: 'https://www.tiktok.com/@' },
      pinterest: { pattern: /^[a-z0-9._-]{3,30}$/i, prefix: 'https://www.pinterest.com/' },
    };
    if (!/^https?:\/\//i.test(val) && !val.includes('.')) {
      const profile = handleProfiles[key];
      if (profile && profile.pattern.test(handle)) val = `${profile.prefix}${encodeURIComponent(handle)}`;
      else if (key === 'whatsapp' && /^\+?[0-9]{8,15}$/.test(handle)) val = `https://wa.me/${handle.replace(/\D/g, '')}`;
      else return undefined;
    }
    if (!/^https?:\/\//i.test(val)) {
      if (!/^[a-z0-9.-]+\.[a-z]{2,}(?:[/:?#].*)?$/i.test(val)) return undefined;
      val = `https://${val}`;
    }

    let parsed: URL;
    try { parsed = new URL(val); } catch { return undefined; }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
    const hostname = parsed.hostname.toLowerCase();
    const allowedHosts: Record<string, string[]> = {
      instagram: ['instagram.com'], facebook: ['facebook.com', 'fb.com'],
      linkedin: ['linkedin.com'], youtube: ['youtube.com', 'youtu.be'],
      twitter: ['x.com', 'twitter.com'], x: ['x.com', 'twitter.com'],
      tiktok: ['tiktok.com'], pinterest: ['pinterest.com'],
      whatsapp: ['wa.me', 'whatsapp.com'], other: [],
    };
    const hosts = allowedHosts[key];
    if (!hosts || (hosts.length > 0 && !hosts.some((host) => hostname === host || hostname.endsWith(`.${host}`)))) {
      return undefined;
    }
    return parsed.toString();
  }

  /**
   * Extract and normalize discovered social media handles from a place record or its rawData.
   * Strictly separates business website from social platforms (Part 18).
   */
  private extractSocialMediaFromPlace(place: any): SocialMediaHandles | undefined {
    if (!place) return undefined;
    const raw = place.rawData;
    const socialSources = [
      place.socialMedia,
      raw && typeof raw === 'object'
        ? raw.socialMedia || raw.social_media || raw.social || raw.socialLinks || raw.socialProfiles
        : undefined,
    ];
    const result: SocialMediaHandles = {};
    const seenUrls = new Set<string>();
    const profileUrl = (value: any) =>
      value && typeof value === 'object'
        ? value.url || value.profileUrl || value.link || value.handle
        : value;
    const addProfile = (platform: string, rawUrl: any) => {
      const normalized = this.normalizeSocialUrl(platform, rawUrl);
      if (!normalized || seenUrls.has(normalized.toLowerCase())) return;
      seenUrls.add(normalized.toLowerCase());
      const key = platform.toLowerCase() === 'x' ? 'twitter' : platform.toLowerCase();
      if (['instagram', 'facebook', 'youtube', 'linkedin', 'twitter', 'tiktok', 'pinterest', 'whatsapp', 'other'].includes(key)) {
        if (!(result as any)[key]) (result as any)[key] = normalized;
      }
    };

    for (let sm of socialSources) {
      if (typeof sm === 'string') {
        try { sm = JSON.parse(sm); } catch { continue; }
      }
      if (!sm) continue;
      if (Array.isArray(sm)) {
        for (const item of sm) {
          if (!item) continue;
          const plat = String(item.platform || item.name || '').toLowerCase();
          const url = String(item.url || item.handle || '').trim();
          if (plat && url && plat !== 'website') {
            const normalizedPlatform = ['instagram', 'facebook', 'youtube', 'linkedin', 'twitter', 'x', 'tiktok', 'pinterest', 'whatsapp'].find((key) => plat.includes(key)) || 'other';
            addProfile(normalizedPlatform, url);
          }
        }
      } else if (typeof sm === 'object') {
        const byPlatform = new Map(Object.entries(sm).map(([key, value]) => [key.toLowerCase(), value]));
        for (const platform of ['instagram', 'facebook', 'linkedin', 'twitter', 'youtube', 'tiktok', 'pinterest', 'whatsapp', 'other']) {
          const value = byPlatform.get(platform);
          if (value) addProfile(platform, profileUrl(value));
        }
        const x = byPlatform.get('x');
        if (x && !result.twitter) addProfile('twitter', profileUrl(x));
        const profiles = byPlatform.get('profiles') || byPlatform.get('links') || byPlatform.get('items');
        if (Array.isArray(profiles)) {
          for (const profile of profiles) {
            const platform = String(profile?.platform || '').toLowerCase();
            const url = String(profile?.url || profile?.profileUrl || profile?.link || profile?.handle || '').trim();
            if (!platform || !url) continue;
            const normalizedPlatform = ['instagram', 'facebook', 'youtube', 'linkedin', 'twitter', 'x', 'tiktok', 'pinterest', 'whatsapp'].find((key) => platform.includes(key)) || 'other';
            addProfile(normalizedPlatform, url);
          }
        }
      }
    }

    for (const platform of ['facebook', 'instagram', 'linkedin', 'twitter', 'youtube', 'tiktok', 'pinterest', 'whatsapp']) {
      if ((place as any)[platform] && !(result as any)[platform]) addProfile(platform, (place as any)[platform]);
    }

    return Object.keys(result).length > 0 ? result : undefined;
  }

  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly integrationSettingsService: IntegrationSettingsService,
    @Optional()
    @Inject(forwardRef(() => LeadService))
    private readonly leadService?: LeadService,
    @Optional() private readonly s3Service?: S3Service,
    @Optional() private readonly mapsUsage?: GoogleMapsUsageService,
    @Optional() private readonly notificationService?: NotificationService,
  ) {}

  private googleMapsCall<T>(customerId: number | string | undefined, apiName: string, run: () => Promise<T>) {
    if (!this.mapsUsage) return run();
    return this.mapsUsage.execute(Number(customerId), apiName, run);
  }

  async onModuleInit() {
    try {
      await this.repairBadLeadRecords();
    } catch (err: any) {
      this.logger.warn(`Initial repair of bad lead records skipped: ${err?.message || err}`);
    }
    try {
      await this.backfillHistoricalPlacePhotos();
    } catch (err: any) {
      this.logger.warn(`Initial backfill of place photos skipped: ${err?.message || err}`);
    }
  }

  /**
   * Safely repairs existing CRM Leads created with generic "Business Lead" fallbacks
   * by cross-referencing their captureRequestId, googlePlaceId, or sourceRecordId
   * against the original DataCapturePlace records.
   */
  async repairBadLeadRecords(customerId?: number): Promise<{ repairedCount: number }> {
    try {
      const where: any = {
        deletedAt: null,
        source: { not: 'Google Maps' },
        OR: [
          { title: 'Business Lead' },
          { companyName: 'Business Lead' },
          { title: 'Direct Lead' },
          { companyName: 'Direct Lead' },
          { title: 'Unnamed Business' },
          { companyName: 'Unnamed Business' },
          { AND: [{ firstName: 'Business' }, { lastName: 'Lead' }] },
        ],
      };
      if (customerId && !isNaN(customerId) && customerId > 0) {
        where.customerId = customerId;
      }

      const badLeads = await this.prisma.lead.findMany({ where, take: 50 });
      let repairedCount = 0;

      for (const lead of badLeads) {
        let matchingPlace: any = null;
        // 1. Match by googlePlaceId
        if (lead.googlePlaceId && !lead.googlePlaceId.startsWith('custom_')) {
          matchingPlace = await this.prisma.dataCapturePlace.findFirst({
            where: { customerId: lead.customerId, googlePlaceId: lead.googlePlaceId, deletedAt: null },
          });
        }
        // 2. Match by sourceRecordId
        if (!matchingPlace && lead.sourceRecordId && !lead.sourceRecordId.startsWith('custom_')) {
          const numSourceId = Number(lead.sourceRecordId);
          matchingPlace = await this.prisma.dataCapturePlace.findFirst({
            where: {
              customerId: lead.customerId,
              deletedAt: null,
              OR: [
                ...(!isNaN(numSourceId) && numSourceId > 0 ? [{ id: numSourceId }] : []),
                { googlePlaceId: lead.sourceRecordId },
                { sourceRecordId: lead.sourceRecordId },
              ],
            },
          });
        }
        // 3. Match by parsing jobId from captureRequestId (e.g. job-60abe77e_custom_0 -> job-60abe77e)
        if (!matchingPlace && lead.captureRequestId) {
          const jobIdMatch = lead.captureRequestId.match(/^(job-[a-zA-Z0-9]+)/);
          if (jobIdMatch) {
            const parsedJobId = jobIdMatch[1];
            const idxMatch = lead.captureRequestId.match(/_custom_(\d+)/);
            const targetIdx = idxMatch ? parseInt(idxMatch[1], 10) : 0;
            const jobPlaces = await this.prisma.dataCapturePlace.findMany({
              where: { customerId: lead.customerId, jobId: parsedJobId, deletedAt: null },
              orderBy: { id: 'asc' },
            });
            if (jobPlaces.length > 0) {
              matchingPlace = jobPlaces[targetIdx] || jobPlaces[0];
            }
          }
        }

        if (matchingPlace && matchingPlace.businessName && matchingPlace.businessName !== 'Business Lead' && matchingPlace.businessName !== 'Direct Lead' && matchingPlace.businessName !== 'Unnamed Business') {
          const repairedName = matchingPlace.businessName.trim();
          const parsedAddr = this.parseAddressComponents(matchingPlace.address);
          await this.prisma.lead.update({
            where: { id: lead.id },
            data: {
              title: repairedName,
              companyName: repairedName,
              firstName: (lead.firstName === 'Business' && lead.lastName === 'Lead') || lead.firstName === 'Business' ? '' : lead.firstName,
              lastName: (lead.firstName === 'Business' && lead.lastName === 'Lead') || lead.lastName === 'Lead' ? '' : lead.lastName,
              googlePlaceId: (lead.googlePlaceId && !lead.googlePlaceId.startsWith('custom_')) ? lead.googlePlaceId : (matchingPlace.googlePlaceId || undefined),
              sourceRecordId: lead.sourceRecordId || String(matchingPlace.id),
              phone: lead.phone || matchingPlace.phone || undefined,
              email: lead.email || matchingPlace.email || undefined,
              website: lead.website || matchingPlace.website || undefined,
              address: lead.address || matchingPlace.address || undefined,
              city: lead.city || parsedAddr.city || undefined,
              state: lead.state || parsedAddr.state || undefined,
              pincode: lead.pincode || parsedAddr.pincode || undefined,
              category: (lead.category === 'General' || !lead.category) && matchingPlace.category ? matchingPlace.category : lead.category,
              rating: lead.rating ?? matchingPlace.rating,
              reviewCount: lead.reviewCount ?? matchingPlace.reviewCount,
              latitude: lead.latitude ?? matchingPlace.latitude,
              longitude: lead.longitude ?? matchingPlace.longitude,
              socialMedia: lead.socialMedia || matchingPlace.socialMedia || undefined,
            },
          });

          // Update matchingPlace as imported
          await this.prisma.dataCapturePlace.update({
            where: { id: matchingPlace.id },
            data: { isImported: true, importedLeadId: lead.id, status: 'LEAD_CREATED', sourceRecordId: String(matchingPlace.id) },
          }).catch(() => {});
          repairedCount++;
        }
      }

      if (repairedCount > 0) {
        this.logger.log(`[DATA CAPTURE REPAIR] Successfully repaired ${repairedCount} leads with real business data.`);
      }

      return { repairedCount };
    } catch (err: any) {
      this.logger.warn(`repairBadLeadRecords failed: ${err?.message || err}`);
      return { repairedCount: 0 };
    }
  }

  async suggestLocations(input: string) {
    const query = String(input || '').trim();
    if (query.length < 2) return { suggestions: [] };
    const mapsConfig = await this.integrationSettingsService.getGoogleMapsConfig();
    if (!mapsConfig.isEnabled || !mapsConfig.apiKey) {
      throw new BadRequestException('Google Maps is not enabled. Configure it in Settings → Integrations.');
    }
    try {
      const response = await this.googleMapsCall(undefined, 'Places API', () => axios.post(
        'https://places.googleapis.com/v1/places:autocomplete',
        { input: query },
        { headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': mapsConfig.apiKey }, timeout: 8000 },
      ));
      const suggestions = (response.data?.suggestions || [])
        .map((item: any) => ({
          placeId: item.placePrediction?.placeId,
          label: item.placePrediction?.text?.text,
        }))
        .filter((item: { placeId?: string; label?: string }) => item.placeId && item.label);
      return { suggestions };
    } catch (err: any) {
      throw new BadRequestException(err.response?.data?.error?.message || 'Location suggestions are unavailable.');
    }
  }

  async resolveLocation(placeId: string) {
    const id = String(placeId || '').trim();
    if (!id) throw new BadRequestException('Select a location suggestion.');
    const mapsConfig = await this.integrationSettingsService.getGoogleMapsConfig();
    if (!mapsConfig.isEnabled || !mapsConfig.apiKey) {
      throw new BadRequestException('Google Maps is not enabled. Configure it in Settings → Integrations.');
    }
    try {
      const response = await axios.get(`https://places.googleapis.com/v1/places/${encodeURIComponent(id)}`, {
        headers: { 'X-Goog-Api-Key': mapsConfig.apiKey, 'X-Goog-FieldMask': 'id,formattedAddress,location' },
        timeout: 8000,
      });
      return {
        placeId: response.data?.id || id,
        address: response.data?.formattedAddress || '',
        latitude: response.data?.location?.latitude ?? null,
        longitude: response.data?.location?.longitude ?? null,
      };
    } catch (err: any) {
      throw new BadRequestException(err.response?.data?.error?.message || 'The selected location could not be resolved.');
    }
  }

  /**
   * Search and extract verified business prospects via Google Places API (New) - Text Search
   */
  async extractPlaces(
    customerId: string | number | undefined,
    userOrUserId: any,
    dto: ExtractPlacesDto,
    req?: any,
  ): Promise<{
    jobId: string;
    keyword: string;
    location: string;
    requested: number;
    captured: number;
    googleApiRequests: number;
    places: CapturedPlace[];
    records: any[];
    message: string;
  }> {
    const user = typeof userOrUserId === 'object' && userOrUserId !== null ? userOrUserId : undefined;
    const directUserId = typeof userOrUserId === 'number' || typeof userOrUserId === 'string' ? userOrUserId : user?.id;

    const effectiveCustomerId = this.requireTenant(customerId || user?.customerId);
    const effectiveUserId = Number(directUserId);
    if (!Number.isInteger(effectiveUserId) || effectiveUserId <= 0) {
      throw new UnauthorizedException('An authenticated user is required.');
    }

    if (user?.customerId && Number(user.customerId) !== effectiveCustomerId && !isUserSuperAdmin(user)) throw new ForbiddenException('Tenant mismatch.');

    // 1.1 Idempotent retry guard: if requestId was already processed, return existing job without deducting quota again
    const reqId = dto.requestId ? String(dto.requestId).trim() : '';
    if (reqId && this.prisma.dataCaptureJob?.findFirst) {
      const existingJob = await this.prisma.dataCaptureJob.findFirst({
        where: { customerId: effectiveCustomerId, requestId: reqId },
        include: { places: true },
      });
      if (existingJob) {
        return {
          jobId: existingJob.jobId,
          keyword: existingJob.keyword,
          location: existingJob.location,
          requested: existingJob.requestedResults,
          captured: existingJob.capturedResults,
          googleApiRequests: existingJob.googleApiRequests,
          places: (existingJob.places || []).map((p: any) => ({
            id: p.id,
            googlePlaceId: p.googlePlaceId || undefined,
            businessName: p.businessName,
            category: p.category || undefined,
            address: p.address || undefined,
            phone: p.phone || undefined,
            website: p.website || undefined,
            rating: p.rating ?? undefined,
            reviewCount: p.reviewCount ?? undefined,
            latitude: p.latitude ?? undefined,
            longitude: p.longitude ?? undefined,
            googleMapsUrl: p.googleMapsUrl || undefined,
            businessStatus: p.businessStatus || 'OPERATIONAL',
            provider: p.source || 'GOOGLE_PLACES',
            source: p.source || 'GOOGLE_PLACES',
            status: p.status || 'CAPTURED',
            isImported: p.isImported,
            importedLeadId: p.importedLeadId ?? undefined,
            leadDeletedAt: p.leadDeletedAt || undefined,
            capturedAt: p.createdAt,
            updatedAt: p.updatedAt,
            customerId: String(p.customerId),
            capturedBy: String(existingJob.userId),
            extractionJobId: existingJob.jobId,
          })),
          records: existingJob.places || [],
          message: `Retrieved existing extraction (${existingJob.capturedResults} places).`,
        };
      }
    }

    // 2. Resolve and Normalize Extraction Input (keyword, location, query, category, city)
    const categoryList = Array.isArray(dto.categories)
      ? dto.categories.map((item) => String(item).trim()).filter(Boolean)
      : [];
    if (
      categoryList.some((item) => item.toLowerCase() === 'custom business') ||
      String(dto.category || '').trim().toLowerCase() === 'custom business' ||
      String(dto.keyword || '').trim().toLowerCase() === 'custom business'
    ) {
      throw new BadRequestException(
        'Custom Business entries must be added manually instead of searching Google Places.',
      );
    }
    let keyword = (categoryList.join(', ') || dto.keyword || dto.category || dto.search || '').trim();
    let location = (dto.location || dto.city || '').trim();

    const rawQuery = (dto.query || '').trim();
    if (rawQuery) {
      if (!keyword && !location) {
        const inMatch = rawQuery.match(/^(.+?)\s+in\s+(.+)$/i);
        if (inMatch) {
          keyword = inMatch[1].trim();
          location = inMatch[2].trim();
        } else {
          keyword = rawQuery;
        }
      } else if (!keyword) {
        keyword = rawQuery;
      } else if (!location && rawQuery.toLowerCase().includes(' in ')) {
        const parts = rawQuery.split(/\s+in\s+/i);
        if (parts.length > 1) {
          location = parts.slice(1).join(' in ').trim();
        }
      }
    }

    if (location && dto.state && !location.toLowerCase().includes(dto.state.toLowerCase())) {
      location = `${location}, ${dto.state.trim()}`;
    }
    if (location && dto.country && !location.toLowerCase().includes(dto.country.toLowerCase())) {
      location = `${location}, ${dto.country.trim()}`;
    }

    if (dto.strict) {
      if (!categoryList.length && !keyword) {
        throw new BadRequestException('Select at least one business category or enter a custom keyword.');
      }
      if (!location) {
        throw new BadRequestException('Select a location from the suggestions.');
      }
    }
    if (!keyword && !location) {
      throw new BadRequestException(
        'Search keyword (or business category) and location are required for place extraction.',
      );
    }
    if (!keyword) {
      keyword = 'Businesses';
    }
    if (!location && !dto.strict) {
      location = 'Vadodara';
    }

    // 3. Verify Available Quota & Attendance Punch-In State
    const requestedResults = Math.min(Math.max(dto.maxResults || dto.limit || 20, 1), 60);
    const usage: any = await this.getUsageSummary(
      effectiveCustomerId,
      user || { id: effectiveUserId },
    );
    if (usage.canCapture === false) {
      throw new BadRequestException(
        usage.attendanceMessage || 'Please punch in first before using Data Capture.',
      );
    }
    if (usage.quotaRemaining <= 0) {
      throw new BadRequestException(
        `Data Capture Quota Exhausted: Your assigned quota (${usage.quotaLimit}) has been fully used. Available quota: 0. Please contact your administrator to increase or reset your quota.`,
      );
    }
    const maxAllowed = Math.min(requestedResults, usage.quotaRemaining);

    // 4. Extract Places via Google Places API (New) or realistic fallback
    const mapsConfig = await this.integrationSettingsService.getGoogleMapsConfig();
    const apiKey = mapsConfig.apiKey;
    const searchQueries = categoryList.length
      ? categoryList.map((category) => `${category} in ${location}`)
      : [`${keyword} in ${location}`];
    const textQuery = searchQueries[0];
    const jobId = `job-${randomUUID().slice(0, 8)}`;

    const tStart = Date.now();
    let tGoogleTotal = 0;
    let tProcessTotal = 0;
    let allPlaces: CapturedPlace[] = [];
    let googleApiRequests = 0;
    let nextPageToken: string | undefined = undefined;

    if (mapsConfig.isEnabled && apiKey && apiKey !== 'YOUR_GOOGLE_MAPS_API_KEY_HERE') {
      try {
        const seenPlaceIds = new Set<string>();
        for (const activeQuery of searchQueries) {
          if (allPlaces.length >= maxAllowed) break;
          nextPageToken = undefined;
          let fetchMore = true;

        while (fetchMore && allPlaces.length < maxAllowed) {
          const pageSize = Math.min(maxAllowed - allPlaces.length, 20);
          googleApiRequests++;

          const requestBody: any = {
            textQuery: activeQuery,
            pageSize,
          };
          if (dto.latitude != null && dto.longitude != null && !Number.isNaN(Number(dto.latitude)) && !Number.isNaN(Number(dto.longitude))) {
            requestBody.locationBias = {
              circle: {
                center: { latitude: Number(dto.latitude), longitude: Number(dto.longitude) },
                radius: 15000,
              },
            };
          }
          if (nextPageToken) {
            requestBody.pageToken = nextPageToken;
          }

          this.logger.log(
            `[Google Places API] Request #${googleApiRequests} for "${activeQuery}" (pageSize: ${pageSize})`,
          );

          const tGStart = Date.now();
          const response = await this.googleMapsCall(effectiveCustomerId, 'Places API', () => axios.post(
            'https://places.googleapis.com/v1/places:searchText',
            requestBody,
            {
              headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': apiKey,
                'X-Goog-FieldMask': this.googleFieldMask,
              },
              timeout: 10000,
            },
          ));
          const tGDuration = Date.now() - tGStart;
          tGoogleTotal += tGDuration;
          this.logger.log(
            `[DATA_CAPTURE_TIMING] Google Places Request #${googleApiRequests} completed in ${tGDuration}ms`,
          );

          const tPStart = Date.now();
          const rawPlaces: any[] = response.data?.places || [];
          nextPageToken = response.data?.nextPageToken;

          for (const p of rawPlaces) {
            if (!p.id || !p.displayName?.text || seenPlaceIds.has(p.id)) continue;
            seenPlaceIds.add(p.id);

            const normalizedPhone = ContactExtractor.normalizePhoneNumber(
              p.internationalPhoneNumber || p.nationalPhoneNumber,
            );
            const normalizedWebsite = this.providerWebsiteUrl(p.websiteUri);
            const normalizedName = ContactExtractor.normalizeCompanyName(p.displayName.text);

            const resolvedGooglePhotos = apiKey ? this.resolveGooglePhotos(p, apiKey) : [];
            const resolvedPhotoUrls = resolvedGooglePhotos.map((gp) => gp.url);
            const location = this.addressParts(p.addressComponents);

            const placeRecord: CapturedPlace = {
              provider: 'GOOGLE_PLACES',
              googlePlaceId: p.id,
              businessName: normalizedName,
              category: this.googlePlaceCategory(p),
              businessTypes: Array.isArray(p.types) ? p.types : [],
              address: p.formattedAddress || 'N/A',
              phone: normalizedPhone || undefined,
              email: undefined,
              website: normalizedWebsite || undefined,
              rating: p.rating || undefined,
              reviewCount: p.userRatingCount || undefined,
              latitude: p.location?.latitude,
              longitude: p.location?.longitude,
              googleMapsUrl: p.googleMapsUri || `https://www.google.com/maps/place/?q=place_id:${p.id}`,
              businessStatus: p.businessStatus || 'OPERATIONAL',
              source: 'GOOGLE_PLACES',
              status: 'CAPTURED',
              capturedAt: new Date(),
              customerId: String(effectiveCustomerId),
              capturedBy: String(effectiveUserId),
              extractionJobId: jobId,
              rawData: {
                city: location.city,
                state: location.state,
                country: location.country,
                pincode: location.pincode,
                businessTypes: Array.isArray(p.types) ? p.types : [],
                primaryType: p.primaryType || null,
                primaryTypeDisplayName: p.primaryTypeDisplayName?.text || null,
                openingHours: p.regularOpeningHours?.weekdayDescriptions || null,
                attributions: p.attributions || [],
              },
              googlePhotos: resolvedGooglePhotos,
              photos: resolvedPhotoUrls.length > 0 ? resolvedPhotoUrls : undefined,
            };

            allPlaces.push(placeRecord);
            if (allPlaces.length >= maxAllowed) {
              fetchMore = false;
              break;
            }
          }
          tProcessTotal += (Date.now() - tPStart);

          if (!nextPageToken || rawPlaces.length === 0) {
            fetchMore = false;
          }
        }
        }
      } catch (err: any) {
        this.logger.warn(
          `[Google Places API] Live search failed for "${textQuery}" status=${err.response?.status || 'none'} code=${err.code || 'none'}`,
        );

        if (allPlaces.length > 0) {
          this.logger.log(`[Google Places API] Returning ${allPlaces.length} places captured before error`);
        } else if (err.code === 'ECONNABORTED' || err.message?.toLowerCase().includes('timeout')) {
          throw new HttpException(
            'Google Places search timed out. Please try again with fewer results or a more specific location.',
            HttpStatus.GATEWAY_TIMEOUT,
          );
        } else if (err.response?.status === 429) {
          throw new HttpException(
            'Google Places API quota limit reached. Please try again later.',
            HttpStatus.TOO_MANY_REQUESTS,
          );
        } else if (
          err.response?.status === 403 ||
          err.response?.data?.error?.status === 'PERMISSION_DENIED' ||
          /caller does not have permission|api key not authorized/i.test(String(err.response?.data?.error?.message || ''))
        ) {
          throw new HttpException(
            'Google Places is not authorized for the configured API key. Ask an administrator to verify Places API (New) is enabled, billing is active, and the key restrictions allow requests from this API server. Then run Admin Settings → Integrations → Google Maps → Test Connection.',
            HttpStatus.SERVICE_UNAVAILABLE,
          );
        } else if (err.response?.status === 400) {
          throw new BadRequestException(
            `Google Places search error: ${err.response?.data?.error?.message || err.message}`,
          );
        } else {
          throw new BadRequestException('Google Places search failed. Check the integration and try again.');
        }
      }
    } else {
      throw new BadRequestException('Google Maps is not enabled. Configure Settings → Integrations first.');
    }

    // 5. Duplicate Detection Before Insertion
    // A record in DataCapturePlace that has NOT been imported to Leads is NOT a duplicate Lead.
    // Only check CRM Leads for already-imported/linked Google source records.
    const tDbStart = Date.now();
    const existingPlaceIds = new Set<string>();
    const candidatePlaceIds = allPlaces
      .map((p) => p.googlePlaceId)
      .filter((id): id is string => Boolean(id));

    if (candidatePlaceIds.length > 0) {
      const existingLeads = await this.prisma.lead.findMany({
        where: {
          customerId: effectiveCustomerId,
          deletedAt: null,
          OR: [
            { googlePlaceId: { in: candidatePlaceIds } },
            { sourceRecordId: { in: candidatePlaceIds } },
          ],
        },
        select: { googlePlaceId: true, sourceRecordId: true },
      });
      for (const el of existingLeads) {
        if (el.googlePlaceId) existingPlaceIds.add(el.googlePlaceId);
        if (el.sourceRecordId) existingPlaceIds.add(el.sourceRecordId);
      }
    }

    const resolvedCreatedFrom = resolveCreatedFrom(req, user || userOrUserId, dto.createdFrom);

    // Never create an anonymous Google record: the Place ID and business name
    // are the minimum identity required for a useful, retry-safe capture.
    const placesToCreate = allPlaces.map((place) => {
      const businessName = String(place.businessName || '').trim();
      const googlePlaceId = String(place.googlePlaceId || '').trim();
      if (!businessName || !googlePlaceId) {
        throw new BadRequestException(
          'Google Places did not return a business name and Place ID for one or more results. No records were saved; please retry the search.',
        );
      }
      return {
        customerId: effectiveCustomerId,
        googlePlaceId,
        sourceRecordId: googlePlaceId,
        businessName,
        category: place.category || null,
        address: place.address && place.address !== 'N/A' ? place.address : null,
        phone: place.phone || null,
        website: place.website || null,
        rating: place.rating ?? null,
        reviewCount: place.reviewCount ?? null,
        latitude: place.latitude ?? null,
        longitude: place.longitude ?? null,
        googleMapsUrl: place.googleMapsUrl || null,
        businessStatus: place.businessStatus || 'OPERATIONAL',
        source: 'GOOGLE_PLACES',
        createdFrom: resolvedCreatedFrom,
        status: existingPlaceIds.has(googlePlaceId) ? 'DUPLICATE' : 'CAPTURED',
        photos: place.photos?.length ? place.photos as any : undefined,
        socialMedia: undefined,
        rawData: {
          ...(place.rawData || {}),
          businessTypes: Array.isArray(place.businessTypes) ? place.businessTypes : place.rawData?.businessTypes || [],
          ...(place.googlePhotos?.length ? { googlePhotos: place.googlePhotos } : {}),
          socialMediaEnrichmentStatus: place.website ? 'PENDING' : 'NOT_FOUND',
        },
      };
    });

    // 6. Persist Job, Places, and Atomic Employee Quota Deduction in PostgreSQL
    let resolvedEmployeeId: number | undefined = user?.employee?.id ? Number(user.employee.id) : undefined;
    if (!resolvedEmployeeId && effectiveUserId && this.prisma.employee?.findFirst) {
      const emp = await this.prisma.employee.findFirst({
        where: {
          userId: effectiveUserId,
          customerId: effectiveCustomerId,
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      if (emp) resolvedEmployeeId = emp.id;
    }

    const persistJob = async (rawTx: any) => {
      const tx = rawTx?.dataCaptureJob ? rawTx : this.prisma;
      const job = await tx.dataCaptureJob.create({
        data: {
          jobId,
          ...(reqId ? { requestId: reqId } : {}),
          customerId: effectiveCustomerId,
          userId: effectiveUserId,
          createdFrom: resolvedCreatedFrom,
          keyword,
          location: dto.searchLocation || '',
          requestedResults: maxAllowed,
          capturedResults: placesToCreate.length,
          googleApiRequests,
          places: {
            create: placesToCreate,
          },
        },
        include: {
          places: true,
        },
      });

      if (resolvedEmployeeId && placesToCreate.length > 0 && tx.dataCaptureEmployeeQuota) {
        const quotaRow = await this.ensureEmployeeQuotaRow(tx, effectiveCustomerId, resolvedEmployeeId);
        const updatedQuota = await tx.dataCaptureEmployeeQuota.update({
          where: { id: quotaRow.id },
          data: { usedQuota: { increment: placesToCreate.length } },
        });
        if (tx.dataCaptureQuotaHistory) {
          await tx.dataCaptureQuotaHistory.create({
            data: {
              customerId: effectiveCustomerId,
              employeeId: resolvedEmployeeId,
              quotaId: quotaRow.id,
              action: 'CAPTURE_DEDUCTION',
              previousQuota: quotaRow.assignedQuota,
              newQuota: updatedQuota.assignedQuota,
              previousUsed: quotaRow.usedQuota,
              newUsed: updatedQuota.usedQuota,
              delta: placesToCreate.length,
              reason: `Captured ${placesToCreate.length} places (${keyword} in ${dto.searchLocation || location})`,
              idempotencyKey: `capture:${effectiveCustomerId}:${jobId}`,
              actorId: effectiveUserId,
            },
          });
        }
      }

      return job;
    };

    const createdJob =
      typeof this.prisma.$transaction === 'function'
        ? await this.prisma.$transaction(persistJob)
        : await persistJob(this.prisma);

    // 6.1 Record Employee Search Event (authoritative employee-specific count)
    try {
      let employeeId: number | undefined = user?.employee?.id ? Number(user.employee.id) : undefined;
      if (!employeeId && effectiveUserId) {
        const emp = await this.prisma.employee.findFirst({
          where: {
            userId: effectiveUserId,
            customerId: effectiveCustomerId,
            status: 'ACTIVE',
          },
          select: { id: true },
        });
        if (emp) {
          employeeId = emp.id;
        }
      }

      if (employeeId && effectiveCustomerId) {
        // Idempotency check: if client passed requestId and already recorded, don't double count
        const clientRequestId = dto.requestId ? String(dto.requestId).trim() : null;
        let isDuplicateRequest = false;
        if (clientRequestId) {
          const existingSearch = await this.prisma.dataCaptureSearch.findFirst({
            where: {
              customerId: effectiveCustomerId,
              employeeId,
              requestId: clientRequestId,
            },
            select: { id: true },
          });
          if (existingSearch) {
            isDuplicateRequest = true;
          }
        }

        if (!isDuplicateRequest) {
          const searchQuery = `${keyword} in ${dto.searchLocation || ''}`;
          await this.prisma.dataCaptureSearch.create({
            data: {
              customerId: effectiveCustomerId,
              employeeId,
              userId: effectiveUserId,
              searchQuery,
              location: dto.searchLocation || '',
              requestId: clientRequestId,
              searchedAt: new Date(),
            },
          });
          this.logger.log(
            `[DATA_CAPTURE_SEARCH] Recorded search for employeeId=${employeeId} customerId=${effectiveCustomerId} query="${searchQuery}" requestId=${clientRequestId || 'none'}`,
          );
        }
      }
    } catch (searchErr: any) {
      this.logger.warn(`Failed to record DataCaptureSearch event: ${searchErr?.message}`);
    }

    const mappedPlaces: CapturedPlace[] = createdJob.places.map((p) => ({
      ...allPlaces.find((live) => live.googlePlaceId === p.googlePlaceId)!,
      id: p.id,
      status: p.status || 'CAPTURED',
      createdFrom: resolvedCreatedFrom,
      capturedAt: this.captureTimestamp(p),
          sourceRecordId: p.sourceRecordId || undefined,
          isImported: Boolean(p.isImported),
          importedLeadId: p.importedLeadId || undefined,
          leadDeletedAt: p.leadDeletedAt || undefined,
      rawData: {
        socialMediaEnrichmentStatus: (p.rawData as any)?.socialMediaEnrichmentStatus || 'NOT_AVAILABLE',
        city: allPlaces.find((live) => live.googlePlaceId === p.googlePlaceId)?.rawData?.city || null,
        state: allPlaces.find((live) => live.googlePlaceId === p.googlePlaceId)?.rawData?.state || null,
        country: allPlaces.find((live) => live.googlePlaceId === p.googlePlaceId)?.rawData?.country || null,
        pincode: allPlaces.find((live) => live.googlePlaceId === p.googlePlaceId)?.rawData?.pincode || null,
        attributions: allPlaces.find((live) => live.googlePlaceId === p.googlePlaceId)?.rawData?.attributions || [],
      },
    }));

    this.enrichPlacesWithWebsiteContactsInBackground(mappedPlaces);

    const tDbDuration = Date.now() - tDbStart;
    const tTotal = Date.now() - tStart;
    this.logger.log(
      `[DATA_CAPTURE_TIMING] Job ${jobId} summary: Total: ${(tTotal / 1000).toFixed(2)}s | ` +
      `Google Places API: ${(tGoogleTotal / 1000).toFixed(2)}s (${googleApiRequests} reqs) | ` +
      `Processing: ${(tProcessTotal / 1000).toFixed(2)}s | ` +
      `DB Operations: ${(tDbDuration / 1000).toFixed(2)}s | Places: ${mappedPlaces.length}`,
    );

    return {
      jobId,
      keyword,
      location,
      requested: maxAllowed,
      captured: mappedPlaces.length,
      googleApiRequests,
      places: mappedPlaces,
      records: mappedPlaces,
      message: `Extracted ${mappedPlaces.length} business prospects from Google Places API for "${textQuery}".`,
    };
  }

  /**
   * Asynchronously enrich places with email / social media extracted from their websites
   * without blocking the synchronous Google Places search response.
   */
  private enrichPlacesWithWebsiteContactsInBackground(places: any[]) {
    if (process.env.NODE_ENV === 'test') return;
    setImmediate(async () => {
      for (const p of places) {
        if (!p.id) continue;
        try {
          if (!p.website) {
            await this.updateSocialEnrichmentState(p, 'NOT_FOUND');
            continue;
          }
          await this.updateSocialEnrichmentState(p, 'PROCESSING');
          const webContact = await ContactExtractor.extractContactFromWebsite(p.website);
          const saved = await this.prisma.dataCapturePlace.findFirst({
            where: { id: p.id, customerId: Number(p.customerId), deletedAt: null },
            select: { email: true, socialMedia: true, rawData: true },
          });
          if (!saved) continue;
          const existingSocial = (saved.socialMedia as any) || {};
          const urls = { ...(webContact.socialMedia || {}), ...existingSocial };
        const profiles = Object.entries(urls).filter(([key]) => key !== 'profiles').map(([platform, url]) => ({
            platform: platform.toUpperCase(),
            url: String(url),
            verificationStatus: 'VERIFIED',
            discoverySource: 'OFFICIAL_WEBSITE',
          }));
          const socialMedia = { ...urls, profiles };
          const rawData = saved.rawData && typeof saved.rawData === 'object' && !Array.isArray(saved.rawData)
            ? saved.rawData as Record<string, any> : {};
          await this.prisma.dataCapturePlace.updateMany({
            where: { id: p.id, customerId: Number(p.customerId), deletedAt: null },
            data: {
              ...(webContact.email && !saved.email ? { email: webContact.email } : {}),
              ...(Object.keys(socialMedia).length ? { socialMedia } : {}),
              rawData: { ...rawData, socialMediaEnrichmentStatus: webContact.enrichmentStatus },
            },
          });
        } catch (err: any) {
          try {
            const saved = await this.prisma.dataCapturePlace.findFirst({
              where: { id: p.id, customerId: Number(p.customerId), deletedAt: null },
              select: { rawData: true },
            });
            const rawData = saved?.rawData && typeof saved.rawData === 'object' && !Array.isArray(saved.rawData)
              ? saved.rawData as Record<string, any> : {};
            await this.prisma.dataCapturePlace.updateMany({
              where: { id: p.id, customerId: Number(p.customerId), deletedAt: null },
              data: { rawData: { ...rawData, socialMediaEnrichmentStatus: 'FAILED' } },
            });
          } catch { /* Capture creation remains independent of enrichment state writes. */ }
          this.logger.debug?.(`[Background Enrichment] Failed for place ${p.id} (${p.website}): ${err?.message}`);
        }
      }
    });
  }

  private async updateSocialEnrichmentState(place: any, status: string) {
    const saved = await this.prisma.dataCapturePlace.findFirst({
      where: { id: place.id, customerId: Number(place.customerId), deletedAt: null },
      select: { rawData: true },
    });
    const rawData = saved?.rawData && typeof saved.rawData === 'object' && !Array.isArray(saved.rawData)
      ? saved.rawData as Record<string, any> : {};
    await this.prisma.dataCapturePlace.updateMany({
      where: { id: place.id, customerId: Number(place.customerId), deletedAt: null },
      data: { rawData: { ...rawData, socialMediaEnrichmentStatus: status } },
    });
  }

  private capturePhotoUrls(place: { photos?: unknown; rawData?: any }): string[] {
    const { photos } = this.mergeStoredPhotos(
      place.photos, place.rawData?.photos, place.rawData?.googlePhotos, place.rawData?.images,
    );
    return photos.filter((url) =>
      !isPlaceholderPhoto(url) &&
      (/^https?:\/\//i.test(url) || /^\/(?:uploads\/|api\/v1\/data-capture\/photo\?)/.test(url)),
    );
  }

  private async ensureGooglePlacePhotos(place: any) {
    const placeId = String(place?.googlePlaceId || '').trim().replace(/^places\//, '');
    if (!place?.id || !placeId || /^(custom_|manual_)/i.test(placeId) || placeId === 'N/A') return place;
    if (this.capturePhotoUrls(place).length) return place;
    let apiKey = '';
    try {
      const config = await this.integrationSettingsService.getGoogleMapsConfig();
      if (!config?.isEnabled || !config.apiKey) {
        this.logger.warn('[LEAD_IMAGE] photoFetchStatus=skipped reason=maps_not_configured');
        return place;
      }
      apiKey = config.apiKey;
    } catch {
      this.logger.warn('[LEAD_IMAGE] photoFetchStatus=skipped reason=maps_not_configured');
      return place;
    }
    try {
      const response = await axios.get(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
        headers: { 'X-Goog-Api-Key': apiKey, 'X-Goog-FieldMask': 'photos' },
        timeout: 12000,
        validateStatus: () => true,
      });
      if (response.status === 429) {
        this.logger.warn(`[LEAD_IMAGE] placeId=${placeId} photoFetchStatus=quota`);
        return place;
      }
      if (response.status >= 400) {
        this.logger.warn(`[LEAD_IMAGE] placeId=${placeId} photoFetchStatus=failed status=${response.status}`);
        return place;
      }
      const photos = this.resolveGooglePhotos({ id: placeId, photos: response.data?.photos }, apiKey).map((photo) => photo.url);
      this.logger.log(`[LEAD_IMAGE] placeId=${placeId} photoAvailable=${photos.length > 0}`);
      this.logger.log(`[LEAD_IMAGE] photoFetchStatus=${photos.length ? 'success' : 'empty'}`);
      if (!photos.length) return place;
      this.logger.log('[LEAD_IMAGE] imageSource=google_places');
      const merged = this.mergeStoredPhotos(place.photos, photos).googlePhotos;
      await this.prisma.dataCapturePlace.update({ where: { id: place.id }, data: { photos: merged.map((photo) => ({ ...photo })) } });
      place.photos = merged;
    } catch {
      this.logger.warn(`[LEAD_IMAGE] placeId=${placeId} photoFetchStatus=failed`);
    }
    return place;
  }

  async syncCapturePhotosToLead(leadId: number, place: { photos?: unknown; rawData?: any }) {
    if (!leadId || !place) return;
    await this.prisma.$transaction(async (tx) => {
      await this.copyCapturePhotosToLead(tx, leadId, place);
    });
  }

  private async copyCapturePhotosToLead(tx: any, leadId: number, place: { photos?: unknown; rawData?: any }) {
    if (!leadId || typeof tx.leadImage?.create !== 'function') return;
    const urls = this.capturePhotoUrls(place);
    if (!urls.length) return;
    const existing = typeof tx.leadImage.findMany === 'function'
      ? await tx.leadImage.findMany({ where: { leadId }, select: { url: true } })
      : [];
    const saved = new Set((existing || []).map((row: { url?: string }) => row.url));
    for (const url of urls) {
      if (saved.has(url)) continue;
      await tx.leadImage.create({
        data: { leadId, url, isPrimary: saved.size === 0, caption: url.startsWith('/api/v1/data-capture/photo?') ? 'Google Maps' : 'Data Capture' },
      });
      saved.add(url);
    }
  }

  private addressParts(components: any[] = []) {
    const pick = (...types: string[]) => {
      const match = components.find((component) => types.some((type) => (component?.types || []).includes(type)));
      return match?.longText || match?.shortText || null;
    };
    return {
      city: pick('locality', 'postal_town', 'administrative_area_level_3', 'administrative_area_level_2'),
      state: pick('administrative_area_level_1'),
      country: pick('country'),
      pincode: pick('postal_code'),
    };
  }

  private isGoogleReference(place: any): boolean {
    const normalizedPlaceId = this.normalizedGooglePlaceId(place?.googlePlaceId);
    const source = String(place?.source || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
    // Legacy Google Places records without a valid ID must remain protected as
    // provider records. Synthetic MANUAL_* IDs are not Google Place IDs.
    const sourceIsGooglePlaces = source.includes('GOOGLE');
    return Boolean(normalizedPlaceId) || sourceIsGooglePlaces;
  }

  private normalizedGooglePlaceId(value: any): string | null {
    const placeId = String(value || '').trim().replace(/^places\//, '');
    if (!placeId || /^(?:custom_|manual_)/i.test(placeId) || ['N/A', 'NULL', 'UNDEFINED', 'UNKNOWN'].includes(placeId.toUpperCase())) {
      return null;
    }
    return placeId;
  }

  private hasUserProvidedField(place: any, field: string): boolean {
    return this.userProvidedFieldNames(place).includes(field);
  }

  private userProvidedFieldNames(place: any): string[] {
    const raw = place?.rawData;
    const allowedFields = new Set([
      'businessName', 'category', 'address', 'phone', 'email', 'website', 'socialMedia',
    ]);
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.userProvidedFields)) return [];
    const fields = (raw.userProvidedFields as unknown[])
      .map((value: unknown) => String(value))
      .filter((value: string) => allowedFields.has(value));
    return Array.from(new Set<string>(fields));
  }

  /**
   * Fill contact fields only when the same-tenant Lead field is empty. Callers
   * must pass fields that are already validated and authorized for CRM use.
   */
  private async backfillEmptyLeadContactFields(
    tx: any,
    customerId: number,
    leadId: number,
    contactInput: { phone?: unknown; email?: unknown; website?: unknown },
  ): Promise<number> {
    if (!tx?.lead?.updateMany || !Number.isSafeInteger(customerId) || customerId <= 0 ||
        !Number.isSafeInteger(leadId) || leadId <= 0) return 0;

    const validated = this.validateIndependentLeadFields({
      businessName: 'Contact details',
      phone: contactInput.phone,
      email: contactInput.email,
      website: contactInput.website,
    });
    const values: Record<string, string | undefined> = {
      phone: validated.phone
        ? (ContactExtractor.normalizePhoneNumber(validated.phone) || validated.phone)
        : undefined,
      email: validated.email ? (ContactExtractor.normalizeEmail(validated.email) || undefined) : undefined,
      website: validated.website,
    };

    let affected = 0;
    for (const field of ['phone', 'email', 'website']) {
      const value = values[field];
      if (!value) continue;
      const result = await tx.lead.updateMany({
        where: {
          id: leadId,
          customerId,
          deletedAt: null,
          OR: [{ [field]: null }, { [field]: '' }],
        },
        data: { [field]: value },
      });
      affected += Number(result?.count || 0);
    }
    return affected;
  }

  /**
   * Comprehensive backfill for existing CRM Leads when re-importing or updating
   * from Data Capture. Never overwrites non-empty existing data in CRM, but fills
   * missing phone, email, website, address, coordinates, rating, reviews,
   * category, social profiles, and description.
   */
  private async backfillEmptyLeadFields(
    tx: any,
    customerId: number,
    leadId: number,
    fields: {
      phone?: string | null;
      email?: string | null;
      website?: string | null;
      address?: string | null;
      city?: string | null;
      state?: string | null;
      country?: string | null;
      pincode?: string | null;
      category?: string | null;
      googlePlaceId?: string | null;
      rating?: number | null;
      reviewCount?: number | null;
      latitude?: number | null;
      longitude?: number | null;
      socialMedia?: any;
      customerRequirements?: string | null;
    },
  ): Promise<number> {
    if (!tx?.lead || !Number.isSafeInteger(customerId) || customerId <= 0 || !Number.isSafeInteger(leadId) || leadId <= 0) {
      return 0;
    }

    let affected = 0;

    // 1. Text fields with empty-or-null checks
    const textFields: Array<[string, string | null | undefined]> = [
      ['phone', fields.phone],
      ['email', fields.email],
      ['website', fields.website],
      ['address', fields.address],
      ['city', fields.city],
      ['state', fields.state],
      ['country', fields.country],
      ['pincode', fields.pincode],
      ['category', fields.category],
      ['googlePlaceId', fields.googlePlaceId],
      ['customerRequirements', fields.customerRequirements],
    ];

    for (const [col, val] of textFields) {
      if (val && typeof val === 'string' && val.trim().length > 0) {
        try {
          const res = await tx.lead.updateMany({
            where: {
              id: leadId,
              customerId,
              deletedAt: null,
              OR: [{ [col]: null }, { [col]: '' }],
            },
            data: { [col]: val.trim() },
          });
          affected += Number(res?.count || 0);
        } catch (_) {}
      }
    }

    // 2. Numeric fields (rating, reviewCount, latitude, longitude)
    const numericFields: Array<[string, number | null | undefined]> = [
      ['rating', fields.rating],
      ['reviewCount', fields.reviewCount],
      ['latitude', fields.latitude],
      ['longitude', fields.longitude],
    ];

    for (const [col, val] of numericFields) {
      if (val !== undefined && val !== null && !isNaN(val)) {
        try {
          const res = await tx.lead.updateMany({
            where: {
              id: leadId,
              customerId,
              deletedAt: null,
              [col]: null,
            },
            data: { [col]: val },
          });
          affected += Number(res?.count || 0);
        } catch (_) {}
      }
    }

    // 3. Social Media handles backfill
    if (fields.socialMedia && typeof fields.socialMedia === 'object' && Object.keys(fields.socialMedia).length > 0) {
      try {
        const leadRow = await tx.lead.findFirst({
          where: { id: leadId, customerId, deletedAt: null },
          select: { socialMedia: true },
        });
        const existingSm = (leadRow?.socialMedia && typeof leadRow.socialMedia === 'object') ? leadRow.socialMedia : {};
        const mergedSm = { ...fields.socialMedia, ...existingSm }; // non-empty existing takes precedence
        if (JSON.stringify(mergedSm) !== JSON.stringify(existingSm)) {
          await tx.lead.update({
            where: { id: leadId },
            data: { socialMedia: mergedSm },
          });
          affected++;
        }
      } catch (_) {}

      // 4. Create missing LeadSocialProfile rows if supported
      if (tx.leadSocialProfile && typeof tx.leadSocialProfile.findFirst === 'function' && typeof tx.leadSocialProfile.create === 'function') {
        const profiles = this.extractSocialProfileList(fields.socialMedia);
        for (const sp of profiles) {
          try {
            const exists = await tx.leadSocialProfile.findFirst({
              where: { leadId, platform: sp.platform },
            });
            if (!exists) {
              await tx.leadSocialProfile.create({
                data: {
                  leadId,
                  platform: sp.platform,
                  url: sp.url,
                  source: 'CAPTURE_SOURCE',
                  verificationStatus: 'UNVERIFIED',
                  lastCheckedAt: null,
                },
              });
              affected++;
            }
          } catch (_) {}
        }
      }
    }

    return affected;
  }

  /**
   * Validate a business website without removing query parameters or otherwise
   * changing its destination. Provider previews can catch this validation and
   * omit unusable URLs; persisted user/source-provided values fail clearly.
   */
  private normalizeWebsiteUrl(value: unknown): string | undefined {
    if (value == null || value === '') return undefined;
    if (typeof value !== 'string' || value.length > 2048) {
      throw new BadRequestException('Website must be a valid http or https URL.');
    }
    const raw = value.trim();
    if (!raw || ['N/A', 'NA', 'NONE', 'NULL', 'UNDEFINED'].includes(raw.toUpperCase())) return undefined;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw)) {
      throw new BadRequestException('Website must be a valid http or https URL.');
    }
    const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    try {
      const parsed = new URL(candidate);
      if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || !parsed.hostname.includes('.') || parsed.username || parsed.password) {
        throw new Error('Invalid website URL');
      }
      return parsed.toString();
    } catch {
      throw new BadRequestException('Website must be a valid http or https URL.');
    }
  }

  private providerWebsiteUrl(value: unknown): string | undefined {
    try { return this.normalizeWebsiteUrl(value); } catch { return undefined; }
  }

  private googlePlaceCategory(place: any, fallback?: string): string | undefined {
    const display = String(place?.primaryTypeDisplayName?.text || '').trim();
    if (display) return display;
    const primary = String(place?.primaryType || '').trim();
    if (primary) return primary.split('_').filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join(' ');
    const types = Array.isArray(place?.types) ? place.types : [];
    const generic = new Set(['establishment', 'point_of_interest', 'premise', 'geocode', 'food', 'store', 'health', 'service']);
    const candidate = types.map((type: any) => String(type || '').trim()).find((type: string) => type && !generic.has(type.toLowerCase()));
    if (candidate) return candidate.split('_').filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join(' ');
    return String(fallback || '').trim() || undefined;
  }

  private hasValidCoordinates(location: any): boolean {
    const lat = Number(location?.latitude);
    const lng = Number(location?.longitude);
    return location?.latitude !== null && location?.latitude !== undefined && location?.longitude !== null && location?.longitude !== undefined && Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
  }

  private async refreshReferencePlaces(records: any[]) {
    const stale = records.filter((place) => {
      if (!this.normalizedGooglePlaceId(place.googlePlaceId)) return false;
      const raw = place.rawData && typeof place.rawData === 'object' ? place.rawData : {};
      return !String(place.category || '').trim() || !String(place.address || '').trim() || !this.hasValidCoordinates({ latitude: place.latitude, longitude: place.longitude }) || !String(place.googleMapsUrl || '').trim() || !Array.isArray(raw.businessTypes) || raw.businessTypes.length === 0 || !place.businessName || raw.googleReferenceOnly;
    });
    if (!stale.length) return records;
    const config = await this.integrationSettingsService.getGoogleMapsConfig().catch(() => null);
    if (!config?.isEnabled || !config.apiKey) {
      this.logger.warn('[Google Places API] Stored places have no business name and Google Maps is not configured.');
      return records;
    }
    await Promise.all(stale.slice(0, 20).map(async (place) => {
      try {
        const placeId = this.normalizedGooglePlaceId(place.googlePlaceId);
        if (!placeId) return;
        const response = await this.googleMapsCall( place.customerId, 'Places API', () => axios.get(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
          headers: {
            'X-Goog-Api-Key': config.apiKey,
            'X-Goog-FieldMask': 'id,displayName,formattedAddress,addressComponents,location,primaryType,primaryTypeDisplayName,types,businessStatus,googleMapsUri,internationalPhoneNumber,nationalPhoneNumber,websiteUri,rating,userRatingCount,photos,regularOpeningHours,attributions',
          },
          timeout: 10000,
        }));
        const live = response.data;
        const name = ContactExtractor.normalizeCompanyName(live.displayName?.text || '');
        if (!name) this.logger.warn(`[Google Places API] Place details returned no business name for capture ${place.id}`);
        const location = this.addressParts(live.addressComponents || []);
        const photos = this.resolveGooglePhotos(live, config.apiKey).map((photo) => photo.url);
        const liveCategory = this.googlePlaceCategory(live);
        const liveTypes = Array.isArray(live.types) ? live.types.filter((type: any) => typeof type === 'string') : [];
        const mapsUrl = typeof live.googleMapsUri === 'string' && /^https:\/\/(?:www\.)?google\.com\/maps\//i.test(live.googleMapsUri)
          ? live.googleMapsUri
          : this.hasValidCoordinates(live.location)
            ? `https://www.google.com/maps/search/?api=1&query=${live.location.latitude},${live.location.longitude}`
            : live.formattedAddress ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(live.formattedAddress)}` : undefined;
        const mergedRaw = {
          ...(place.rawData && typeof place.rawData === 'object' ? place.rawData : {}),
          ...location,
          ...(live.primaryType ? { primaryType: live.primaryType } : {}),
          ...(live.primaryTypeDisplayName?.text ? { primaryTypeDisplayName: live.primaryTypeDisplayName.text } : {}),
          ...(liveTypes.length ? { businessTypes: liveTypes } : {}),
          ...(Array.isArray(live.attributions) ? { attributions: live.attributions } : {}),
        };
        const updateData: any = {};
        if (name && !String(place.businessName || '').trim() && !this.hasUserProvidedField(place, 'businessName')) updateData.businessName = name;
        if (liveCategory && !String(place.category || '').trim() && !this.hasUserProvidedField(place, 'category')) updateData.category = liveCategory;
        if (live.formattedAddress && !String(place.address || '').trim() && !this.hasUserProvidedField(place, 'address')) updateData.address = live.formattedAddress;
        if (live.internationalPhoneNumber || live.nationalPhoneNumber) updateData.phone = place.phone || ContactExtractor.normalizePhoneNumber(live.internationalPhoneNumber || live.nationalPhoneNumber) || undefined;
        if (live.websiteUri && !place.website) updateData.website = this.providerWebsiteUrl(live.websiteUri);
        if (this.hasValidCoordinates(live.location)) {
          if (place.latitude == null) updateData.latitude = live.location.latitude;
          if (place.longitude == null) updateData.longitude = live.location.longitude;
        }
        if (mapsUrl && !String(place.googleMapsUrl || '').trim()) updateData.googleMapsUrl = mapsUrl;
        if (live.businessStatus && !place.businessStatus) updateData.businessStatus = live.businessStatus;
        if (liveTypes.length || Object.keys(mergedRaw).length) updateData.rawData = mergedRaw;
        if (updateData.photos === undefined && photos.length && !(Array.isArray(place.photos) && place.photos.length)) updateData.photos = photos;
        if (Object.keys(updateData).length && this.prisma.dataCapturePlace?.update) {
          await this.prisma.dataCapturePlace.update({ where: { id: place.id }, data: updateData });
          Object.assign(place, updateData);
        }
        const data = {
          preview: {
            businessName: name || undefined,
            category: place.category || liveCategory,
            businessTypes: liveTypes.length ? liveTypes : mergedRaw.businessTypes || [],
            address: place.address || live.formattedAddress || undefined,
            phone: ContactExtractor.normalizePhoneNumber(live.internationalPhoneNumber || live.nationalPhoneNumber) || undefined,
            website: this.providerWebsiteUrl(live.websiteUri),
            rating: live.rating ?? undefined,
            reviewCount: live.userRatingCount ?? undefined,
            latitude: place.latitude ?? live.location?.latitude ?? undefined,
            longitude: place.longitude ?? live.location?.longitude ?? undefined,
            googleMapsUrl: place.googleMapsUrl || mapsUrl,
            businessStatus: live.businessStatus || undefined,
            googlePhotos: photos.length ? this.mergeStoredPhotos([], undefined, undefined, photos).googlePhotos : [],
            rawData: mergedRaw,
          },
        };
        // Keep a refreshed preview for this response as well as the safe
        // missing-field updates persisted above.
        (place as any).__googlePreview = data.preview;
      } catch (error: any) {
        this.logger.warn(`[Google Places API] Place details failed for capture ${place.id} status=${error.response?.status || 'none'} code=${error.code || 'none'}`);
      }
    }));
    return records;
  }

  async backfillGooglePlaceDetails(customerId: string | number | undefined, user?: any, limit = 100, dryRun = false) {
    const tenantId = this.requireTenant(customerId || user?.customerId);
    if (!user || !isUserAdmin(user)) throw new ForbiddenException('Only tenant administrators can enrich existing Google Places records.');
    const boundedLimit = Math.min(500, Math.max(1, Number(limit) || 100));
    const records = await this.prisma.dataCapturePlace.findMany({
      // Include inconsistent legacy source labels when a Place ID exists, and
      // Google source rows without IDs so they can be reported as unavailable.
      where: {
        customerId: tenantId,
        deletedAt: null,
        OR: [
          { googlePlaceId: { not: null } },
          { source: { contains: 'GOOGLE', mode: 'insensitive' } },
        ],
      },
      orderBy: { id: 'asc' },
      take: boundedLimit,
    });
    const needsEnrichment = records.filter((place: any) => {
      const raw = place.rawData && typeof place.rawData === 'object' ? place.rawData : {};
      return !String(place.category || '').trim() || !String(place.address || '').trim() || !this.hasValidCoordinates({ latitude: place.latitude, longitude: place.longitude }) || !String(place.googleMapsUrl || '').trim() || !Array.isArray(raw.businessTypes) || raw.businessTypes.length === 0;
    });
    if (dryRun) return { dryRun: true, scanned: records.length, eligible: needsEnrichment.length, updated: 0, unavailable: [] };
    const config = await this.integrationSettingsService.getGoogleMapsConfig().catch(() => null);
    if (!config?.isEnabled || !config.apiKey) throw new BadRequestException('Google Maps integration is disabled or API credentials are unavailable.');
    const unavailable: Array<{ id: number; googlePlaceId: string; reason: string }> = [];
    let updated = 0;
    for (const place of needsEnrichment) {
      const placeId = this.normalizedGooglePlaceId(place.googlePlaceId);
      if (!placeId) {
        unavailable.push({ id: place.id, googlePlaceId: String(place.googlePlaceId || ''), reason: 'Missing or invalid Google Place ID.' });
        continue;
      }
      try {
        const response = await this.googleMapsCall(tenantId, 'Places API', () => axios.get(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
          headers: { 'X-Goog-Api-Key': config.apiKey, 'X-Goog-FieldMask': 'id,displayName,formattedAddress,location,primaryType,primaryTypeDisplayName,types,googleMapsUri' },
          timeout: 10000,
        }));
        const live = response.data || {};
        const category = this.googlePlaceCategory(live);
        const types = Array.isArray(live.types) ? live.types.filter((type: any) => typeof type === 'string') : [];
        const mapsUrl = typeof live.googleMapsUri === 'string' && /^https:\/\/(?:www\.)?google\.com\/maps\//i.test(live.googleMapsUri)
          ? live.googleMapsUri
          : this.hasValidCoordinates(live.location)
            ? `https://www.google.com/maps/search/?api=1&query=${live.location.latitude},${live.location.longitude}`
            : live.formattedAddress ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(live.formattedAddress)}` : undefined;
        const raw = place.rawData && typeof place.rawData === 'object' ? place.rawData as Record<string, any> : {};
        const data: any = {};
        if (category && !String(place.category || '').trim() && !this.hasUserProvidedField(place, 'category')) data.category = category;
        if (live.formattedAddress && !String(place.address || '').trim() && !this.hasUserProvidedField(place, 'address')) data.address = live.formattedAddress;
        if (this.hasValidCoordinates(live.location)) {
          if (place.latitude == null) data.latitude = live.location.latitude;
          if (place.longitude == null) data.longitude = live.location.longitude;
        }
        if (mapsUrl && !String(place.googleMapsUrl || '').trim()) data.googleMapsUrl = mapsUrl;
        const rawData: Record<string, any> = { ...raw };
        if (live.primaryType) rawData.primaryType = live.primaryType;
        if (live.primaryTypeDisplayName?.text) rawData.primaryTypeDisplayName = live.primaryTypeDisplayName.text;
        if (types.length) rawData.businessTypes = types;
        if (Object.keys(rawData).length && JSON.stringify(rawData) !== JSON.stringify(raw)) data.rawData = rawData;
        if (live.displayName?.text && !String(place.businessName || '').trim()) data.businessName = ContactExtractor.normalizeCompanyName(live.displayName.text);
        if (Object.keys(data).length) {
          await this.prisma.dataCapturePlace.update({ where: { id: place.id }, data });
          updated++;
        } else if (!category && !mapsUrl && !live.formattedAddress && !this.hasValidCoordinates(live.location)) {
          unavailable.push({ id: place.id, googlePlaceId: placeId, reason: 'Google Places returned no category or location details.' });
        }
      } catch (error: any) {
        const reason = `Google Places details unavailable (HTTP ${error.response?.status || 'unknown'}).`;
        this.logger.warn(`[DATA_CAPTURE_ENRICH] captureId=${place.id} placeId=${placeId} ${reason}`);
        unavailable.push({ id: place.id, googlePlaceId: placeId, reason });
      }
    }
    return { dryRun: false, scanned: records.length, eligible: needsEnrichment.length, updated, unavailable };
  }

  /**
   * List captured places with pagination, search, status, and source filters
   */
  async listPlaces(
    customerId: string | number | undefined,
    query: DataCaptureQueryDto,
    user?: any,
  ) {
    try {
      const isSuperAdmin = isUserSuperAdmin(user);
      // SUPER_ADMIN may optionally pass an explicit target customerId via query param / header
      // (CustomerGuard resolves that into request.customerId; stays undefined for platform-wide view)
      // Only an authenticated platform administrator may intentionally list
      // across tenants; tenant users must resolve a concrete tenant scope.
      const numCustomerId = isSuperAdmin && customerId == null
        ? Number.NaN
        : this.requireTenant(customerId || user?.customerId);
      const hasExplicitCustomer = !isNaN(numCustomerId) && numCustomerId > 0;

      const page = Math.max(Number(query.page) || 1, 1);
      const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
      const skip = (page - 1) * limit;

      // Build tenant-scoped where clause with isolated AND conditions:
      // - SUPER_ADMIN, no explicit customerId => see ALL records (no customer filter)
      // - SUPER_ADMIN, explicit customerId   => scoped to that customer
      // - Normal user                        => strictly scoped to their customerId
      const andConditions: any[] = [{ deletedAt: null }];

      const captureOwnerUserId = user && !isUserAdmin(user)
        ? Number(user.id || user.userId)
        : null;
      if (user && !isUserAdmin(user) && (!Number.isInteger(captureOwnerUserId) || captureOwnerUserId <= 0)) {
        throw new UnauthorizedException('Authenticated user is required to list Data Capture records.');
      }
      if (captureOwnerUserId) {
        andConditions.push({ job: { is: { userId: captureOwnerUserId } } });
      }

      if (isSuperAdmin) {
        if (hasExplicitCustomer) {
          andConditions.push({ customerId: numCustomerId });
        }
        // else: SUPER_ADMIN — no customerId filter, full platform view
      } else {
        const effectiveCustomerId = hasExplicitCustomer ? numCustomerId : Number(user?.customerId);
        if (isNaN(effectiveCustomerId) || effectiveCustomerId <= 0) {
          throw new UnauthorizedException('User is not associated with any customer account');
        }
        andConditions.push({ customerId: effectiveCustomerId });
      }

      if (query.search && query.search.trim()) {
        const search = query.search.trim();
        andConditions.push({
          OR: [
            { businessName: { contains: search, mode: 'insensitive' } },
            { phone: { contains: search, mode: 'insensitive' } },
            { email: { contains: search, mode: 'insensitive' } },
            { address: { contains: search, mode: 'insensitive' } },
            { category: { contains: search, mode: 'insensitive' } },
            { googlePlaceId: { contains: search, mode: 'insensitive' } },
            { website: { contains: search, mode: 'insensitive' } },
          ],
        });
      }

      const status = query.status?.trim();
      if (status && status.toUpperCase() !== 'ALL') {
        const upperStatus = status.toUpperCase();
        if (upperStatus === 'LEAD_CREATED') {
          andConditions.push({
            OR: [
              { status: 'LEAD_CREATED' },
              { isImported: true },
            ],
          });
        } else {
          andConditions.push({ status: upperStatus });
        }
      }

      const source = query.source?.trim();
      if (source && source.toUpperCase() !== 'ALL') {
        andConditions.push({ source: source.toUpperCase() });
      }

      const category = query.category?.trim();
      if (category && category.toUpperCase() !== 'ALL') {
        andConditions.push({ category: { contains: category, mode: 'insensitive' } });
      }

      if (query.jobId && query.jobId.trim() && query.jobId.toUpperCase() !== 'ALL') {
        andConditions.push({ jobId: query.jobId.trim() });
      }

      const createdFrom = query.createdFrom?.trim();
      if (createdFrom && createdFrom.toUpperCase() !== 'ALL') {
        andConditions.push({ createdFrom: createdFrom.toUpperCase() });
      }

      const where = andConditions.length > 0 ? { AND: andConditions } : {};

      const sortField = query.sortBy || 'createdAt';
      const sortOrder = (query.sortOrder || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';

      const [total, stored] = await Promise.all([
        this.prisma.dataCapturePlace.count({ where }),
        this.prisma.dataCapturePlace.findMany({
          where,
          skip,
          take: limit,
          orderBy: { [sortField]: sortOrder },
          include: {
            job: {
              select: {
                jobId: true,
                keyword: true,
                location: true,
                createdAt: true,
              },
            },
          },
        }),
      ]);

      const records = await this.refreshReferencePlaces(stored);
      const data: CapturedPlace[] = records.map((p) => {
        const preview = (p as any).__googlePreview || {};
        const { googlePhotos: normGP, photos: normPhotoUrls } = this.mergeStoredPhotos(
          p.photos, (p.rawData as any)?.photos, (p.rawData as any)?.googlePhotos,
        );

        this.logger.debug(
          `[DATA_CAPTURE_IMAGE_DEBUG]\n` +
          `recordId: ${p.id}\n` +
          `googlePlaceId: ${p.googlePlaceId || 'N/A'}\n` +
          `photoCount: ${normGP.length}\n` +
          `hasPhotoReference: ${normGP.some((gp) => Boolean(gp.name))}\n` +
          `hasPhotoUrl: ${normGP.some((gp) => Boolean(gp.url)) || normPhotoUrls.length > 0}`
        );

        return {
          id: p.id,
          provider: p.source || 'GOOGLE_PLACES',
          googlePlaceId: p.googlePlaceId || undefined,
          businessName: this.isGoogleReference(p) && !this.hasUserProvidedField(p, 'businessName')
            ? (p.businessName?.trim() || preview.businessName || '')
            : p.businessName,
          category: p.category || preview.category || this.googlePlaceCategory({
            primaryType: (p.rawData as any)?.primaryType,
            primaryTypeDisplayName: { text: (p.rawData as any)?.primaryTypeDisplayName },
            types: (p.rawData as any)?.businessTypes,
          }),
          address: this.isGoogleReference(p) && !this.hasUserProvidedField(p, 'address') ? preview.address : (p.address || undefined),
          phone: p.phone || preview.phone || undefined,
          email: p.email || preview.email || undefined,
          website: p.website || preview.website || undefined,
          rating: this.isGoogleReference(p) ? preview.rating : (p.rating || undefined),
          reviewCount: this.isGoogleReference(p) ? preview.reviewCount : (p.reviewCount || undefined),
          latitude: p.latitude ?? preview.latitude ?? undefined,
          longitude: p.longitude ?? preview.longitude ?? undefined,
          googleMapsUrl: this.isGoogleReference(p) ? preview.googleMapsUrl : (p.googleMapsUrl || undefined),
          businessStatus: p.businessStatus || 'OPERATIONAL',
          source: p.source || 'GOOGLE_PLACES',
          createdFrom: p.createdFrom || undefined,
          status: p.status || 'CAPTURED',
          notes: p.notes || undefined,
          rawData: this.isGoogleReference(p)
            ? { ...(p.rawData && typeof p.rawData === 'object' ? p.rawData as object : {}), ...(preview.rawData && typeof preview.rawData === 'object' ? preview.rawData : {}), userProvidedFields: this.userProvidedFieldNames(p) }
            : (p.rawData || undefined),
          isImported: p.isImported,
          importedLeadId: p.importedLeadId || undefined,
          leadDeletedAt: p.leadDeletedAt || undefined,
          capturedAt: this.captureTimestamp(p),
          updatedAt: p.updatedAt,
          customerId: String(p.customerId),
          extractionJobId: p.jobId || undefined,
          googlePhotos: normGP.length > 0 ? normGP : (preview.googlePhotos || []),
          photos: normPhotoUrls.length > 0 ? normPhotoUrls : undefined,
          socialMedia: this.extractSocialMediaFromPlace(p) || undefined,
        };
      });

      const totalPages = Math.ceil(total / limit) || 1;

      return {
        statusCode: 200,
        success: true,
        data,
        pagination: {
          page,
          limit,
          total,
          totalPages,
        },
        total,
        totalPages,
      };
    } catch (error: any) {
      this.logger.error(
        `[DATA_CAPTURE_ERROR] listPlaces failed: params=${JSON.stringify(query)} customerId=${customerId} code=${error.code || 'UNKNOWN'} error=${error.message}`,
      );
      throw error;
    }
  }

  /**
   * Get single captured place details with duplicate detection
   */
  async getPlaceById(customerId: string | number | undefined, id: number | string, user?: any): Promise<CapturedPlace> {
    const numCustomerId = this.requireTenant(customerId);
    const numId = Number(id);

    if (isNaN(numId)) {
      throw new BadRequestException('Invalid Data Capture ID format.');
    }

    const where: any = {
      id: numId,
      deletedAt: null,
    };
    if (!isNaN(numCustomerId) && numCustomerId > 0) {
      where.customerId = numCustomerId;
    }
    if (user && !isUserAdmin(user)) {
      const ownerUserId = Number(user.id || user.userId);
      if (!Number.isInteger(ownerUserId) || ownerUserId <= 0) {
        throw new UnauthorizedException('Authenticated user is required to view Data Capture records.');
      }
      where.job = { is: { userId: ownerUserId } };
    }

    const place = await this.prisma.dataCapturePlace.findFirst({
      where,
      include: {
        job: true,
      },
    });

    if (!place) {
      throw new NotFoundException(`Data Capture record with ID ${numId} not found.`);
    }

    const enrichmentRawData = place.rawData && typeof place.rawData === 'object'
      ? place.rawData as Record<string, any>
      : {};
    const enrichmentStatus = String(enrichmentRawData.socialMediaEnrichmentStatus || '').toUpperCase();
    const hasSocialProfiles = Boolean(this.extractSocialMediaFromPlace(place));
    if (place.website && !hasSocialProfiles &&
        (!enrichmentStatus || ['FAILED', 'NOT_AVAILABLE'].includes(enrichmentStatus))) {
      // Older saved captures may have failed under the previous 500 KB page
      // limit. Retry on detail open with the current bounded extractor, and
      // expose PROCESSING immediately so the mobile detail view refreshes.
      place.rawData = { ...enrichmentRawData, socialMediaEnrichmentStatus: 'PROCESSING' };
      this.enrichPlacesWithWebsiteContactsInBackground([place]);
    }

    // Saved non-Google records remain usable without Google. Google Place
    // details are fetched only as transient preview content for this response.
    if (this.isGoogleReference(place) && !place.businessName?.trim()) {
      const [refreshed] = await this.refreshReferencePlaces([place]);
      if (refreshed) Object.assign(place, { __googlePreview: (refreshed as any).__googlePreview });
    }
    const preview = (place as any).__googlePreview || {};

    // Run duplicate detection against CRM entities (Lead, Company, Contact)
    const duplicateMatches = await this.findDuplicateMatches(numCustomerId || place.customerId, place);

    const { googlePhotos: placeGP, photos: placePhotoUrls } = this.mergeStoredPhotos(
      place.photos, (place.rawData as any)?.photos, (place.rawData as any)?.googlePhotos,
    );

    this.logger.debug(
      `[DATA_CAPTURE_IMAGE_DEBUG]\n` +
      `recordId: ${place.id}\n` +
      `googlePlaceId: ${place.googlePlaceId || 'N/A'}\n` +
      `photoCount: ${placeGP.length}\n` +
      `hasPhotoReference: ${placeGP.some((gp) => Boolean(gp.name))}\n` +
      `hasPhotoUrl: ${placeGP.some((gp) => Boolean(gp.url)) || placePhotoUrls.length > 0}`
    );

    const mergedRawData = this.isGoogleReference(place)
      ? {
          ...(place.rawData && typeof place.rawData === 'object' ? (place.rawData as Record<string, any>) : {}),
          ...(preview.rawData && typeof preview.rawData === 'object' ? (preview.rawData as Record<string, any>) : {}),
          userProvidedFields: this.userProvidedFieldNames(place),
        }
      : ((place.rawData && typeof place.rawData === 'object' ? place.rawData : undefined) as Record<string, any> | undefined);

    const parsedAddressParts = Array.isArray(mergedRawData?.addressComponents)
      ? this.addressParts(mergedRawData.addressComponents)
      : { city: undefined, state: undefined, country: undefined, pincode: undefined };

    const descriptionText =
      (typeof mergedRawData?.description === 'string' && mergedRawData.description.trim()) ||
      (typeof mergedRawData?.editorialSummary === 'string' && mergedRawData.editorialSummary.trim()) ||
      (typeof mergedRawData?.editorialSummary?.text === 'string' && mergedRawData.editorialSummary.text.trim()) ||
      undefined;

    const primaryPhone = place.phone || preview.phone || undefined;
    const altPhoneCandidate =
      (typeof mergedRawData?.alternatePhone === 'string' && mergedRawData.alternatePhone.trim()) ||
      (typeof mergedRawData?.internationalPhoneNumber === 'string' && mergedRawData.internationalPhoneNumber.trim()) ||
      (typeof mergedRawData?.nationalPhoneNumber === 'string' && mergedRawData.nationalPhoneNumber.trim()) ||
      undefined;
    const alternatePhone =
      altPhoneCandidate && altPhoneCandidate !== primaryPhone ? altPhoneCandidate : undefined;

    const logoUrl =
      (typeof mergedRawData?.logoUrl === 'string' && mergedRawData.logoUrl.trim()) ||
      (typeof mergedRawData?.businessLogo === 'string' && mergedRawData.businessLogo.trim()) ||
      (typeof mergedRawData?.logo === 'string' && mergedRawData.logo.trim()) ||
      undefined;

    const linkedCustomer = place.importedLeadId && typeof (this.prisma as any).customer?.findFirst === 'function'
      ? await this.prisma.customer.findFirst({ where: { leadId: place.importedLeadId }, select: { id: true } }).catch(() => null)
      : null;

    return {
      id: place.id,
      provider: place.source || 'GOOGLE_PLACES',
      googlePlaceId: place.googlePlaceId || undefined,
      businessName: this.isGoogleReference(place) && !this.hasUserProvidedField(place, 'businessName')
        ? (place.businessName?.trim() || preview.businessName || '')
        : place.businessName,
      category: this.isGoogleReference(place) && !this.hasUserProvidedField(place, 'category') ? preview.category : (place.category || undefined),
      description: descriptionText,
      address: this.isGoogleReference(place) && !this.hasUserProvidedField(place, 'address') ? preview.address : (place.address || undefined),
      city: (typeof mergedRawData?.city === 'string' && mergedRawData.city.trim()) || parsedAddressParts.city || undefined,
      state: (typeof mergedRawData?.state === 'string' && mergedRawData.state.trim()) || parsedAddressParts.state || undefined,
      country: (typeof mergedRawData?.country === 'string' && mergedRawData.country.trim()) || parsedAddressParts.country || undefined,
      postalCode:
        (typeof mergedRawData?.postalCode === 'string' && mergedRawData.postalCode.trim()) ||
        (typeof mergedRawData?.pincode === 'string' && mergedRawData.pincode.trim()) ||
        parsedAddressParts.pincode ||
        undefined,
      phone: primaryPhone,
      alternatePhone,
      email: place.email || preview.email || undefined,
      website: place.website || preview.website || undefined,
      logoUrl,
      rating: this.isGoogleReference(place) ? preview.rating : (place.rating || undefined),
      reviewCount: this.isGoogleReference(place) ? preview.reviewCount : (place.reviewCount || undefined),
      latitude: place.latitude ?? preview.latitude ?? undefined,
      longitude: place.longitude ?? preview.longitude ?? undefined,
      googleMapsUrl: this.isGoogleReference(place) ? preview.googleMapsUrl : (place.googleMapsUrl || undefined),
      businessStatus: place.businessStatus || 'OPERATIONAL',
      source: place.source || 'GOOGLE_PLACES',
      createdFrom: place.createdFrom || undefined,
      status: place.status || 'CAPTURED',
      notes: place.notes || undefined,
      rawData: mergedRawData,
      isImported: place.isImported,
      importedLeadId: place.importedLeadId || undefined,
      leadDeletedAt: place.leadDeletedAt || undefined,
      linkedCustomerId: linkedCustomer?.id || undefined,
      capturedAt: this.captureTimestamp(place),
      updatedAt: place.updatedAt,
      customerId: String(place.customerId),
      extractionJobId: place.jobId || undefined,
      duplicateMatches,
      googlePhotos: placeGP.length > 0 ? placeGP : (preview.googlePhotos || []),
      photos: placePhotoUrls.length > 0 ? placePhotoUrls : undefined,
      socialMedia: this.extractSocialMediaFromPlace(place) || undefined,
    };
  }

  /**
   * Create a manual Data Capture prospect record
   */
  private captureTimestamp(place: { rawData?: unknown; createdAt: Date }): Date {
    const rawData = place.rawData as { capturedAt?: unknown } | null;
    const value = typeof rawData?.capturedAt === 'string' ? Date.parse(rawData.capturedAt) : NaN;
    return Number.isFinite(value) ? new Date(value) : place.createdAt;
  }

  /**
   * Validates a Custom Business Entry and returns the extended fields stored in
   * rawData. Rejects invalid contact data and exact duplicates in the tenant.
   */
  private async prepareCustomBusinessEntry(
    tenantId: number,
    dto: CreateDataCaptureDto,
    phone: string | undefined,
    email: string | undefined,
  ): Promise<Record<string, any>> {
    const raw: Record<string, any> = dto.rawData && typeof dto.rawData === 'object' ? dto.rawData : {};
    const text = (value: unknown, max = 500) => {
      if (value == null || value === '') return undefined;
      if (typeof value !== 'string' || value.length > max) throw new BadRequestException('Invalid custom business field.');
      return value.trim() || undefined;
    };
    if (!dto.category?.trim()) throw new BadRequestException('Category is required.');
    const fields = this.validateIndependentLeadFields({
      businessName: dto.businessName,
      category: dto.category,
      phone,
      email,
      address: dto.address,
      city: raw.city,
      state: raw.state,
      country: raw.country,
      pincode: raw.postalCode ?? raw.pincode,
    });
    if (dto.website?.trim() && !this.normalizeWebsiteUrl(dto.website)) throw new BadRequestException('Invalid website URL.');
    const alternatePhone = text(raw.alternatePhone, 40);
    if (alternatePhone) {
      const digits = alternatePhone.replace(/\D/g, '');
      if (!/^\+?[\d\s().-]{8,25}$/.test(alternatePhone) || digits.length < 8 || digits.length > 15) {
        throw new BadRequestException('Invalid alternate phone.');
      }
    }
    if (dto.latitude != null && (!Number.isFinite(dto.latitude) || dto.latitude < -90 || dto.latitude > 90)) {
      throw new BadRequestException('Latitude must be between -90 and 90.');
    }
    if (dto.longitude != null && (!Number.isFinite(dto.longitude) || dto.longitude < -180 || dto.longitude > 180)) {
      throw new BadRequestException('Longitude must be between -180 and 180.');
    }
    const imageUrl = (value: unknown, label: string) => {
      const url = text(value, 2048);
      if (url && !/^https?:\/\/\S+$/i.test(url) && !/^\/uploads\/\S+$/.test(url)) throw new BadRequestException(`Invalid ${label} URL.`);
      return url;
    };
    const logoUrl = imageUrl(raw.logoUrl, 'logo');
    const profileImageUrl = imageUrl(raw.profileImageUrl, 'profile image');
    const photoList = Array.isArray(dto.photos) ? dto.photos : [];
    if (photoList.length > 20) throw new BadRequestException('At most 20 photos are allowed.');
    photoList.forEach((photo: unknown) => imageUrl(typeof photo === 'string' ? photo : (photo as any)?.url, 'photo'));

    // Duplicate protection within this tenant's Data Capture records.
    const phoneDigits = (fields.phone || '').replace(/\D/g, '');
    const or: any[] = [{ businessName: { equals: fields.businessName, mode: 'insensitive' } }];
    if (phoneDigits.length >= 10) {
      // Stored phones keep their formatting; compare on the last 10 digits.
      const phoneRows: Array<{ id: number }> = typeof (this.prisma as any).$queryRaw === 'function'
        ? await this.prisma.$queryRaw`
            SELECT id FROM "DataCapturePlace" WHERE "customerId" = ${tenantId} AND "deletedAt" IS NULL
              AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ${phoneDigits.slice(-10)} LIMIT 5`
        : [];
      if (phoneRows.length) or.push({ id: { in: phoneRows.map((row) => Number(row.id)) } });
    }
    if (fields.email) or.push({ email: { equals: fields.email, mode: 'insensitive' } });
    const candidates = await this.prisma.dataCapturePlace.findMany({
      where: { customerId: tenantId, deletedAt: null, OR: or },
      select: { id: true, businessName: true, phone: true, email: true, rawData: true },
      take: 25,
    });
    const sameCity = (row: any) => {
      const rowCity = String((row.rawData as any)?.city || '').trim().toLowerCase();
      return !fields.city || !rowCity || rowCity === fields.city.toLowerCase();
    };
    const duplicate = candidates.find((row: any) =>
      (phoneDigits.length >= 10 && String(row.phone || '').replace(/\D/g, '').slice(-10) === phoneDigits.slice(-10)) ||
      (fields.email && String(row.email || '').toLowerCase() === fields.email.toLowerCase()) ||
      (String(row.businessName || '').trim().toLowerCase() === fields.businessName.toLowerCase() && sameCity(row)),
    );
    if (duplicate) {
      throw new HttpException(
        `A business matching these details already exists in Data Capture (record #${duplicate.id}, "${duplicate.businessName}").`,
        HttpStatus.CONFLICT,
      );
    }

    const contactPerson = text(raw.contactPerson, 200);
    const description = text(raw.description, 5000);
    const entry: Record<string, any> = {
      customEntry: true,
      city: fields.city,
      state: fields.state,
      country: fields.country,
      postalCode: fields.pincode,
      pincode: fields.pincode,
      alternatePhone,
      contactPerson,
      description,
      logoUrl,
      profileImageUrl,
    };
    for (const key of Object.keys(entry)) if (entry[key] === undefined) delete entry[key];
    return entry;
  }

  async uploadCapturePhoto(customerId: string, file?: Express.Multer.File) {
    const tenantId = this.requireTenant(customerId);
    if (!file || !['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      throw new BadRequestException('Choose a JPG, PNG, or WebP image.');
    }
    if (!this.s3Service) throw new BadRequestException('Image storage is not configured.');
    const { imageUrl } = await this.s3Service.uploadFile(file, `data-capture/${tenantId}`);
    return { url: imageUrl };
  }

  async createPlace(
    customerId: string | number | undefined,
    userId: string | number,
    dto: CreateDataCaptureDto,
    req?: any,
  ): Promise<CapturedPlace> {
    let numCustomerId = Number(customerId);
    if (isNaN(numCustomerId) || numCustomerId <= 0) {
      const defaultCustomer = await this.prisma.customer.findFirst({ where: { isActive: true } });
      numCustomerId = defaultCustomer?.id || 1;
    }

    const resolvedCreatedFrom = resolveCreatedFrom(req, { id: userId, customerId: numCustomerId }, (dto as any)?.createdFrom);

    const resolvedPhone = dto.phone?.trim()
      || dto.mobile?.trim()
      || dto.mobileNumber?.trim()
      || dto.phoneNumber?.trim()
      || dto.contactNumber?.trim()
      || undefined;

    const resolvedEmail = dto.email?.trim() || dto.emailAddress?.trim() || undefined;

    // Custom Business Entry (Admin Panel): validated, duplicate-checked, never a Google record.
    const isCustomEntry = String(dto.source || '').trim().toUpperCase() === 'CUSTOM';
    const customRawData = isCustomEntry
      ? await this.prepareCustomBusinessEntry(numCustomerId, dto, resolvedPhone, resolvedEmail)
      : {};

    const suppliedCaptureTime = dto.rawData?.capturedAt;
    const captureTime = typeof suppliedCaptureTime === 'string' ? new Date(suppliedCaptureTime) : null;
    const capturedAt = captureTime && Number.isFinite(captureTime.getTime()) && captureTime.getTime() <= Date.now()
      ? captureTime.toISOString()
      : new Date().toISOString();

    const { googlePhotos: placeGP, photos: placePhotoUrls } = this.mergeStoredPhotos(
      dto.photos, dto.googlePhotos, dto.rawData?.photos, dto.rawData?.googlePhotos,
    );

    const suppliedRawData = dto.rawData && typeof dto.rawData === 'object' ? { ...dto.rawData } : {};
    // Provenance is created only by the editable update workflow. Never accept
    // a client-provided marker that would make provider data importable.
    delete (suppliedRawData as any).userProvidedFields;
    const mergedRawData = {
      ...suppliedRawData,
      capturedAt,
      ...(placePhotoUrls.length ? { photos: placePhotoUrls } : {}),
      ...(dto.firstName ? { firstName: dto.firstName.trim() } : {}),
      ...(dto.first_name ? { first_name: dto.first_name.trim() } : {}),
      ...(dto.lastName ? { lastName: dto.lastName.trim() } : {}),
      ...(dto.last_name ? { last_name: dto.last_name.trim() } : {}),
      ...(dto.name ? { name: dto.name.trim() } : {}),
      ...(resolvedPhone ? { phone: resolvedPhone, mobile: resolvedPhone } : {}),
      ...(resolvedEmail ? { email: resolvedEmail } : {}),
      ...customRawData,
    };

    const place = await this.prisma.dataCapturePlace.create({
      data: {
        customerId: numCustomerId,
        businessName: dto.businessName.trim(),
        category: dto.category?.trim(),
        address: dto.address?.trim(),
        phone: resolvedPhone,
        email: resolvedEmail,
        website: this.normalizeWebsiteUrl(dto.website),
        googlePlaceId: isCustomEntry ? undefined : (dto.googlePlaceId?.trim() || undefined),
        rating: dto.rating,
        reviewCount: dto.reviewCount,
        latitude: dto.latitude,
        longitude: dto.longitude,
        googleMapsUrl: dto.googleMapsUrl,
        businessStatus: dto.businessStatus || 'OPERATIONAL',
        source: isCustomEntry ? 'CUSTOM' : (dto.source || 'MANUAL'),
        createdFrom: resolvedCreatedFrom,
        status: dto.status || 'CAPTURED',
        notes: dto.notes,
        rawData: Object.keys(mergedRawData).length > 0 ? mergedRawData : dto.rawData,
        photos: (placeGP.length > 0 ? placeGP : (placePhotoUrls.length > 0 ? placePhotoUrls : undefined)) as any,
        socialMedia: (dto.socialMedia !== undefined ? this.validateUserSocialProfiles(dto.socialMedia) : undefined) as any,
      },
    });

    const duplicateMatches = await this.findDuplicateMatches(numCustomerId, place);

    return {
      id: place.id,
      provider: place.source || 'MANUAL',
      googlePlaceId: place.googlePlaceId || undefined,
      businessName: place.businessName,
      category: place.category || undefined,
      address: place.address || undefined,
      phone: place.phone || undefined,
      email: place.email || undefined,
      website: place.website || undefined,
      rating: place.rating || undefined,
      reviewCount: place.reviewCount || undefined,
      latitude: place.latitude ?? undefined,
      longitude: place.longitude ?? undefined,
      googleMapsUrl: place.googleMapsUrl || undefined,
      businessStatus: place.businessStatus || 'OPERATIONAL',
      source: place.source || 'MANUAL',
      createdFrom: place.createdFrom || undefined,
      status: place.status || 'CAPTURED',
      notes: place.notes || undefined,
      rawData: place.rawData || undefined,
      isImported: place.isImported,
      importedLeadId: place.importedLeadId || undefined,
      leadDeletedAt: place.leadDeletedAt || undefined,
      capturedAt: this.captureTimestamp(place),
      updatedAt: place.updatedAt,
      customerId: String(place.customerId),
      duplicateMatches,
      googlePhotos: placeGP.length > 0 ? placeGP : [],
      photos: placePhotoUrls.length > 0 ? placePhotoUrls : undefined,
      socialMedia: this.extractSocialMediaFromPlace(place),
    };
  }

  /**
   * Update a Data Capture record
   */
  async updatePlace(
    customerId: string | number | undefined,
    id: number | string,
    dto: UpdateDataCaptureDto,
  ): Promise<CapturedPlace> {
    const numCustomerId = Number(customerId);
    const numId = Number(id);

    const where: any = { id: numId, deletedAt: null };
    if (!isNaN(numCustomerId) && numCustomerId > 0) {
      where.customerId = numCustomerId;
    }

    const existing = await this.prisma.dataCapturePlace.findFirst({
      where,
    });

    if (!existing) {
      throw new NotFoundException(`Data Capture record with ID ${numId} not found.`);
    }

    let updatedPhotosField: any = undefined;
    let mergedPhotoUrls: string[] = [];
    if (dto.photos !== undefined || dto.googlePhotos !== undefined) {
      const { googlePhotos: inGP, photos: inUrls } = this.mergeStoredPhotos(
        existing.photos,
        (existing.rawData as any)?.photos,
        dto.photos,
        dto.googlePhotos,
      );
      mergedPhotoUrls = inUrls;
      updatedPhotosField = inGP.length > 0 ? inGP : (inUrls.length > 0 ? inUrls : null);
    }

    const existingRaw = existing.rawData && typeof existing.rawData === 'object' ? { ...(existing.rawData as object) } : {};
    const userEditableFields = ['businessName', 'category', 'address', 'phone', 'email', 'website', 'socialMedia'];
    const explicitlyUpdatedFields = userEditableFields.filter((field) => (dto as any)[field] !== undefined);
    const priorUserProvidedFields = Array.isArray((existingRaw as any).userProvidedFields)
      ? (existingRaw as any).userProvidedFields.map((value: unknown) => String(value))
      : [];
    const userProvidedFields = [...new Set([...priorUserProvidedFields, ...explicitlyUpdatedFields])];
    let rawDataPatch: any = undefined;
    if (dto.rawData !== undefined || updatedPhotosField !== undefined || explicitlyUpdatedFields.length > 0) {
      const preservedCaptureAt = (existingRaw as { capturedAt?: string }).capturedAt
        || this.captureTimestamp(existing)?.toISOString()
        || new Date().toISOString();
      const incomingRawData = dto.rawData && typeof dto.rawData === 'object' ? { ...(dto.rawData as any) } : {};
      // Provenance is derived from explicit editable fields in this request;
      // never trust a client-supplied rawData.userProvidedFields marker.
      delete incomingRawData.userProvidedFields;
      rawDataPatch = {
        ...existingRaw,
        ...incomingRawData,
        ...(userProvidedFields.length ? { userProvidedFields } : {}),
        capturedAt: typeof (dto.rawData as any)?.capturedAt === 'string'
          ? (dto.rawData as any).capturedAt
          : preservedCaptureAt,
        ...(mergedPhotoUrls.length ? { photos: mergedPhotoUrls } : {}),
      };
    }

    const nonEmptyStr = (val: unknown) =>
      typeof val === 'string' && val.trim() ? val.trim() : undefined;

    const mergedSocialMedia =
      dto.socialMedia !== undefined
        ? this.validateUserSocialProfiles({
            ...(existing.socialMedia && typeof existing.socialMedia === 'object' && !Array.isArray(existing.socialMedia)
              ? (existing.socialMedia as Record<string, any>)
              : {}),
            ...(dto.socialMedia && typeof dto.socialMedia === 'object'
              ? Object.fromEntries(
                  Object.entries(dto.socialMedia).filter(
                    ([, v]) => v !== null && v !== undefined && String(v).trim() !== '',
                  ),
                )
              : {}),
          })
        : undefined;

    const updated = await this.prisma.dataCapturePlace.update({
      where: { id: numId },
      data: {
        businessName: nonEmptyStr(dto.businessName),
        category: nonEmptyStr(dto.category),
        address: nonEmptyStr(dto.address),
        phone: nonEmptyStr(dto.phone),
        email: nonEmptyStr(dto.email),
        website: nonEmptyStr(dto.website) ? this.normalizeWebsiteUrl(dto.website) : undefined,
        googlePlaceId: nonEmptyStr(dto.googlePlaceId),
        rating: dto.rating !== undefined && dto.rating !== null ? dto.rating : undefined,
        reviewCount: dto.reviewCount !== undefined && dto.reviewCount !== null ? dto.reviewCount : undefined,
        latitude: dto.latitude !== undefined && dto.latitude !== null ? dto.latitude : undefined,
        longitude: dto.longitude !== undefined && dto.longitude !== null ? dto.longitude : undefined,
        googleMapsUrl: nonEmptyStr(dto.googleMapsUrl),
        businessStatus: nonEmptyStr(dto.businessStatus),
        source: nonEmptyStr(dto.source),
        status: nonEmptyStr(dto.status)?.toUpperCase(),
        notes: dto.notes !== undefined ? dto.notes : undefined,
        isImported: dto.isImported !== undefined ? dto.isImported : undefined,
        rawData: rawDataPatch,
        photos: updatedPhotosField as any,
        socialMedia: mergedSocialMedia as any,
      },
    });

    if (updated.importedLeadId) {
      const authorizedContactFields = {
        phone: updated.phone || undefined,
        email: updated.email || undefined,
        website: updated.website || undefined,
      };
      if (Object.values(authorizedContactFields).some((value) => typeof value === 'string' && value.trim())) {
        try {
          await this.prisma.$transaction(async (tx: any) => {
            const filled = await this.backfillEmptyLeadContactFields(
              tx,
              numCustomerId,
              Number(updated.importedLeadId),
              authorizedContactFields,
            );
            if (filled > 0) {
              this.logger.log(`[DATA_CAPTURE_BACKFILL] captureId=${updated.id} leadId=${updated.importedLeadId} filledFields=${filled}`);
            }
          });
        } catch (error: any) {
          // Keep the capture edit saved if a linked Lead cannot be backfilled;
          // retrying the record import performs the same guarded fill safely.
          this.logger.warn(`[DATA_CAPTURE_BACKFILL] captureId=${updated.id} leadId=${updated.importedLeadId} failed: ${error?.message || error}`);
        }
      }
      try {
        await this.syncCapturePhotosToLead(updated.importedLeadId, updated);
      } catch (err: any) {
        this.logger.warn(`[LEAD_IMAGE] sync after capture update failed for lead ${updated.importedLeadId}: ${err?.message || err}`);
      }
    }

    const duplicateMatches = await this.findDuplicateMatches(numCustomerId || updated.customerId, updated);
    const { googlePhotos: updatedGP, photos: updatedPhotoUrls } = this.normalizeStoredPhotos(updated.photos);

    return {
      id: updated.id,
      provider: updated.source || 'GOOGLE_PLACES',
      googlePlaceId: updated.googlePlaceId || undefined,
      businessName: updated.businessName,
      category: updated.category || undefined,
      address: updated.address || undefined,
      phone: updated.phone || undefined,
      email: updated.email || undefined,
      website: updated.website || undefined,
      rating: updated.rating || undefined,
      reviewCount: updated.reviewCount || undefined,
      latitude: updated.latitude ?? undefined,
      longitude: updated.longitude ?? undefined,
      googleMapsUrl: updated.googleMapsUrl || undefined,
      businessStatus: updated.businessStatus || 'OPERATIONAL',
      source: updated.source || 'GOOGLE_PLACES',
      createdFrom: updated.createdFrom || undefined,
      status: updated.status || 'CAPTURED',
      notes: updated.notes || undefined,
      rawData: updated.rawData || undefined,
      isImported: updated.isImported,
      importedLeadId: updated.importedLeadId || undefined,
      leadDeletedAt: updated.leadDeletedAt || undefined,
      capturedAt: this.captureTimestamp(updated),
      updatedAt: updated.updatedAt,
      customerId: String(updated.customerId),
      extractionJobId: updated.jobId || undefined,
      duplicateMatches,
      googlePhotos: updatedGP.length > 0 ? updatedGP : [],
      photos: updatedPhotoUrls.length > 0 ? updatedPhotoUrls : undefined,
      socialMedia: this.extractSocialMediaFromPlace(updated),
    };
  }

  /**
   * Delete / Soft Delete a Data Capture record
   */
  async deletePlace(customerId: string | number | undefined, id: number | string) {
    return this.deleteCapturedRecords(customerId, [Number(id)]);
  }

  async deleteCapturedRecords(customerId: string | number | undefined, ids: number[]) {
    const tenantId = this.requireTenant(customerId);
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      throw new BadRequestException('Select 1–100 valid captured-record IDs.');
    }
    const selected = [...new Set(ids)];
    const records = [];
    for (const id of selected) {
      try {
        const result = await this.prisma.$transaction(async (tx) => {
          // Coordinate with import transactions so an imported record cannot be removed mid-import.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(72341, ${tenantId}::integer)`;
          const record = await tx.dataCapturePlace.findFirst({ where: { id, customerId: tenantId, deletedAt: null } });
          if (!record) return { id, status: 'failed', message: 'Capture record not found or unavailable.' };
          const deleted = await tx.dataCapturePlace.updateMany({
            where: { id, customerId: tenantId, deletedAt: null },
            data: { deletedAt: new Date() },
          });
          return deleted.count === 1
            ? {
                id,
                status: 'deleted',
                message: record.isImported || record.importedLeadId
                  ? 'Captured record removed from Data Capture (linked CRM Lead retained).'
                  : 'Captured record deleted.',
              }
            : { id, status: 'skipped', message: 'Record changed; refresh and retry.' };
        });
        records.push(result);
      } catch { records.push({ id, status: 'failed', message: 'Unable to delete this captured record. Please retry.' }); }
    }
    const deleted = records.filter((record) => record.status === 'deleted').length;
    const failed = records.filter((record) => record.status === 'failed').length;
    const skipped = records.filter((record) => record.status === 'skipped').length;
    return { success: failed === 0, totalSelected: selected.length, deleted, failed, skipped, affectedCount: deleted, records,
      message: `Deleted ${deleted}; skipped ${skipped}; failed ${failed}. CRM Leads were not changed.` };
  }

  /**
   * Validate a Data Capture record
   */
  async validatePlace(customerId: string | number | undefined, id: number | string): Promise<CapturedPlace> {
    return this.updatePlace(customerId, id, { status: 'VALIDATED' });
  }

  /**
   * Reject a Data Capture record
   */
  async rejectPlace(
    customerId: string | number | undefined,
    id: number | string,
    dto?: RejectDataCaptureDto,
  ): Promise<CapturedPlace> {
    const numCustomerId = Number(customerId);
    const numId = Number(id);

    const where: any = { id: numId, deletedAt: null };
    if (!isNaN(numCustomerId) && numCustomerId > 0) {
      where.customerId = numCustomerId;
    }

    const existing = await this.prisma.dataCapturePlace.findFirst({
      where,
    });

    if (!existing) {
      throw new NotFoundException(`Data Capture record with ID ${numId} not found.`);
    }

    const noteAppend = dto?.reason ? `\n[REJECTION REASON]: ${dto.reason}` : '';
    const newNotes = existing.notes ? `${existing.notes}${noteAppend}` : dto?.reason || '';

    return this.updatePlace(customerId, id, {
      status: 'REJECTED',
      notes: newNotes,
    });
  }

  /**
   * Check for duplicate matches for a specific place or prospect parameters
   */
  async checkDuplicates(customerId: string | number | undefined, id: number | string): Promise<{ duplicateMatches: DuplicateMatch[] }> {
    const numCustomerId = Number(customerId);
    const numId = Number(id);

    const where: any = { id: numId, deletedAt: null };
    if (!isNaN(numCustomerId) && numCustomerId > 0) {
      where.customerId = numCustomerId;
    }

    const place = await this.prisma.dataCapturePlace.findFirst({
      where,
    });

    if (!place) {
      throw new NotFoundException(`Data Capture record with ID ${numId} not found.`);
    }

    const duplicateMatches = await this.findDuplicateMatches(numCustomerId || place.customerId, place);
    return { duplicateMatches };
  }

  /**
   * Convert a single Data Capture prospect into a CRM Lead
   */
  private extractContactFromPlace(place: any): { firstName: string; lastName: string; phone?: string; email?: string } {
    const rawData = (place.rawData && typeof place.rawData === 'object' ? place.rawData : {}) as any;
    const nested = rawData.lead_data || rawData.google_lead || rawData.data || rawData.lead || {};

    let firstName = '';
    let lastName = '';
    let phone: string | undefined;
    let email: string | undefined;

    // Check user_column_data if Google Lead Ads / form format
    const colArray =
      rawData.user_column_data ||
      rawData.column_data ||
      rawData.form_data ||
      rawData.fields ||
      nested.user_column_data ||
      nested.column_data ||
      nested.form_data ||
      nested.fields;

    if (Array.isArray(colArray)) {
      for (const col of colArray) {
        if (!col || typeof col !== 'object') continue;
        const id = String(col.column_id || col.column_name || col.field_id || col.key || col.id || col.name || '').toUpperCase().trim();
        const val = col.string_value ?? col.value ?? col.val ?? '';
        const trimmedVal = typeof val === 'string' ? val.trim() : String(val || '').trim();
        if (!trimmedVal) continue;

        if (id === 'FIRST_NAME' || id === 'FIRSTNAME' || id === 'GIVEN_NAME') {
          if (!firstName) firstName = trimmedVal;
        } else if (id === 'LAST_NAME' || id === 'LASTNAME' || id === 'FAMILY_NAME') {
          if (!lastName) lastName = trimmedVal;
        } else if (id === 'FULL_NAME' || id === 'NAME' || id === 'CONTACT_NAME') {
          if (!firstName && !lastName) {
            const parts = trimmedVal.split(/\s+/);
            firstName = parts[0];
            lastName = parts.slice(1).join(' ') || parts[0];
          }
        } else if (id === 'EMAIL' || id === 'USER_EMAIL' || id === 'WORK_EMAIL' || id === 'EMAIL_ADDRESS') {
          if (!email) email = ContactExtractor.normalizeEmail(trimmedVal) || undefined;
        } else if (
          id === 'PHONE_NUMBER' ||
          id === 'PHONE' ||
          id === 'MOBILE' ||
          id === 'MOBILE_NUMBER' ||
          id === 'USER_PHONE' ||
          id === 'WORK_PHONE'
        ) {
          if (!phone) phone = ContactExtractor.normalizePhoneNumber(trimmedVal) || undefined;
        }
      }
    }

    if (!firstName) {
      firstName = (place.firstName || rawData.firstName || rawData.first_name || rawData.contactPerson?.firstName || rawData.contactPerson?.first_name || nested.firstName || nested.first_name || '').trim();
    }
    if (!lastName) {
      lastName = (place.lastName || rawData.lastName || rawData.last_name || rawData.contactPerson?.lastName || rawData.contactPerson?.last_name || nested.lastName || nested.last_name || '').trim();
    }

    if (!firstName && !lastName) {
      const name = place.contactName || rawData.contactName || rawData.contact_name || rawData.contactPerson || rawData.contact_person || rawData.name || rawData.fullName || rawData.full_name || nested.name || nested.full_name;
      if (name && typeof name === 'string' && !name.startsWith('places/') && name.trim() !== 'Business Lead') {
        const parts = name.trim().split(/\s+/);
        firstName = parts[0];
        lastName = parts.slice(1).join(' ') || parts[0];
      }
    }

    // Do NOT split businessName into contact person. If no contact person, use clean empty strings.
    const isGenericContact = (s: string) => {
      const lower = s.trim().toLowerCase();
      return (
        !lower ||
        lower === 'business' ||
        lower === 'lead' ||
        lower === 'owner' ||
        lower === 'unknown' ||
        lower === 'prospect' ||
        lower === 'direct' ||
        lower === 'customer' ||
        lower.startsWith('places/')
      );
    };

    if (isGenericContact(firstName)) firstName = '';
    if (isGenericContact(lastName)) lastName = '';

    if (!phone) {
      const rawCandidatePhone =
        place.phone ||
        place.internationalPhoneNumber ||
        place.nationalPhoneNumber ||
        rawData.phone ||
        rawData.mobile ||
        rawData.mobileNumber ||
        rawData.phoneNumber ||
        rawData.phone_number ||
        rawData.user_phone ||
        rawData.user_phone_number ||
        rawData.contactNumber ||
        nested.phone ||
        nested.mobile ||
        undefined;
      phone = ContactExtractor.normalizePhoneNumber(rawCandidatePhone) || undefined;
    }

    if (!email) {
      const rawCandidateEmail =
        place.email ||
        rawData.email ||
        rawData.user_email ||
        rawData.emailAddress ||
        rawData.email_address ||
        nested.email ||
        undefined;
      email = ContactExtractor.normalizeEmail(rawCandidateEmail) || undefined;
    }

    return { firstName, lastName, phone, email };
  }

  private parseAddressComponents(address?: string | null): { city: string | null; state: string | null; pincode: string | null } {
    if (!address || address === 'N/A' || !address.trim()) {
      return { city: null, state: null, pincode: null };
    }
    const clean = address.trim();
    const pinMatch = clean.match(/\b\d{6}\b/) || clean.match(/\b\d{5}(-\d{4})?\b/);
    const pincode = pinMatch ? pinMatch[0] : null;

    const parts = clean.split(',').map((p) => p.trim()).filter(Boolean);
    let city: string | null = null;
    let state: string | null = null;

    if (parts.length >= 3) {
      const secondLast = parts[parts.length - 2];
      const lastPart = parts[parts.length - 1];
      city = secondLast.replace(/\b\d{6}\b/, '').trim() || null;
      state = lastPart.replace(/\b\d{6}\b/, '').trim() || null;
    } else if (parts.length === 2) {
      city = parts[0].trim() || null;
      state = parts[1].replace(/\b\d{6}\b/, '').trim() || null;
    } else if (parts.length === 1 && !pincode) {
      city = parts[0].trim() || null;
    }
    return { city, state, pincode };
  }

  private normalizePhotosArray(raw: any): string[] {
    const urls: string[] = [];
    if (!raw) return urls;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === 'string' && (item.startsWith('http') || item.startsWith('/api/'))) {
          urls.push(item);
        } else if (item && typeof item === 'object') {
          const u = item.url || item.photoUri || item.uri;
          if (typeof u === 'string' && (u.startsWith('http') || u.startsWith('/api/'))) {
            urls.push(u);
          } else if (item.name && typeof item.name === 'string') {
            urls.push(`/api/v1/data-capture/photo?ref=${encodeURIComponent(item.name)}`);
          }
        }
      }
    } else if (typeof raw === 'string' && (raw.startsWith('http') || raw.startsWith('/api/'))) {
      urls.push(raw);
    }
    return urls;
  }

  private extractSocialProfileList(socialMedia: any): Array<{ platform: string; url: string }> {
    const list: Array<{ platform: string; url: string }> = [];
    if (!socialMedia || typeof socialMedia !== 'object') return list;
    const mapping: Record<string, string> = {
      instagram: 'INSTAGRAM',
      facebook: 'FACEBOOK',
      youtube: 'YOUTUBE',
      linkedin: 'LINKEDIN',
      twitter: 'TWITTER',
      x: 'TWITTER',
      tiktok: 'TIKTOK',
      pinterest: 'PINTEREST',
      whatsapp: 'WHATSAPP',
      other: 'OTHER',
    };
    for (const [key, platform] of Object.entries(mapping)) {
      const val = (socialMedia as any)[key];
      if (typeof val === 'string' && val.trim().startsWith('http')) {
        list.push({ platform, url: val.trim() });
      }
    }
    return list;
  }

  async createLeadFromPlace(
    customerId: string | number,
    userId: any,
    id: number | string,
    captureRequestId?: string,
    dto?: CreateLeadFromPlaceDto,
    req?: any,
  ): Promise<{
    success: boolean;
    statusCode?: number;
    leadId?: number;
    lead: any;
    data: any;
    place: CapturedPlace;
    message: string;
    isDuplicate: boolean;
  }> {
    const tenantId = this.requireTenant(customerId);
    const result = await this.importToLeads(tenantId, userId, {
      ...dto, captureRequestId,
      places: [{ id, independentFields: dto?.independentFields }],
    }, req);
    const record = result.records?.[0];
    if (!record || record.failed) throw new BadRequestException(record?.error || 'Import failed.');
    const place = await this.prisma.dataCapturePlace.findFirst({ where: { id: Number(id), customerId: tenantId, deletedAt: null } });
    return {
      success: true, leadId: record.leadId, lead: result.lead,
      data: { lead: result.lead, place }, place: place as any,
      isDuplicate: Boolean(record.duplicate), message: result.message,
    };
  }

  async handleBulkAction(
    customerId: string | number,
    userId: string | number,
    dto: BulkActionDto,
  ): Promise<{ success: boolean; affectedCount: number; message: string }> {
    const numCustomerId = Number(customerId);
    const numUserId = Number(userId) || 1;

    if (!dto.ids || dto.ids.length === 0) {
      throw new BadRequestException('No records selected for bulk action.');
    }

    let affectedCount = 0;

    switch (dto.action) {
      case 'validate': {
        const res = await this.prisma.dataCapturePlace.updateMany({
          where: { id: { in: dto.ids }, customerId: numCustomerId, deletedAt: null },
          data: { status: 'VALIDATED' },
        });
        affectedCount = res.count;
        break;
      }
      case 'reject': {
        const res = await this.prisma.dataCapturePlace.updateMany({
          where: { id: { in: dto.ids }, customerId: numCustomerId, deletedAt: null },
          data: { status: 'REJECTED' },
        });
        affectedCount = res.count;
        break;
      }
      case 'mark_duplicate': {
        const res = await this.prisma.dataCapturePlace.updateMany({
          where: { id: { in: dto.ids }, customerId: numCustomerId, deletedAt: null },
          data: { status: 'DUPLICATE' },
        });
        affectedCount = res.count;
        break;
      }
      case 'delete': return this.deleteCapturedRecords(customerId, dto.ids);
      case 'import_leads': {
        const result = await this.importToLeads(numCustomerId, userId, { places: dto.ids.map((id) => ({ id })) });
        return { ...result, affectedCount: result.imported };
      }
      default:
        throw new BadRequestException(`Unknown bulk action "${dto.action}".`);
    }

    return {
      success: true,
      affectedCount,
      message: `Bulk action "${dto.action}" completed successfully on ${affectedCount} records.`,
    };
  }

  /**
   * Import captured prospects into CRM Leads (Batch & Single)
   */
  private validateIndependentLeadFields(input: any) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('CRM fields must be an object.');
    const fields: Record<string, string> = {};
    for (const key of ['businessName', 'title', 'companyName', 'phone', 'email', 'website', 'address', 'city', 'state', 'country', 'pincode', 'category']) {
      const value = input[key];
      if (value == null || value === '') continue;
      if (typeof value !== 'string' || value.length > (key === 'address' ? 2000 : 500)) throw new BadRequestException(`Invalid ${key}.`);
      const normalized = value.trim();
      if (!normalized || ['N/A', 'NOT AVAILABLE', 'UNKNOWN'].includes(normalized.toUpperCase())) continue;
      fields[key] = normalized;
    }
    if (!fields.businessName && !fields.title && !fields.companyName) throw new BadRequestException('Business name is missing. Place details could not be retrieved.');
    fields.businessName = fields.businessName || fields.companyName || fields.title;
    if (fields.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) {
      const normalized = ContactExtractor.normalizeEmail(fields.email);
      if (normalized) {
        fields.email = normalized;
      } else {
        throw new BadRequestException('Invalid email.');
      }
    }
    if (fields.phone && (!/^\+?[\d\s().-]{8,25}$/.test(fields.phone) || fields.phone.replace(/\D/g, '').length < 8 || fields.phone.replace(/\D/g, '').length > 15)) {
      const normalized = ContactExtractor.normalizePhoneNumber(fields.phone);
      if (normalized) {
        fields.phone = normalized;
      } else {
        throw new BadRequestException('Invalid phone.');
      }
    }
    if (fields.website) {
      fields.website = this.normalizeWebsiteUrl(fields.website) || '';
      if (!fields.website) delete fields.website;
    }
    return fields;
  }

  private validateUserSocialProfiles(input: any): Record<string, string> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
    const profiles: Record<string, string> = {};
    const seen = new Set<string>();
    for (const platform of ['instagram', 'facebook', 'linkedin', 'youtube', 'twitter', 'x', 'tiktok', 'pinterest', 'whatsapp', 'other']) {
      const value = input[platform];
      if (value == null || value === '') continue;
      if (typeof value !== 'string' || value.length > 2048) throw new BadRequestException(`Invalid ${platform} profile URL.`);
      const normalized = this.normalizeSocialUrl(platform, value);
      if (!normalized) throw new BadRequestException(`Invalid ${platform} profile URL.`);
      const profileKey = platform === 'x' ? 'twitter' : platform;
      if (seen.has(normalized.toLowerCase())) continue;
      seen.add(normalized.toLowerCase());
      profiles[profileKey] = normalized;
    }
    return profiles;
  }

  async importToLeads(
    customerId: string | number,
    userId: any,
    dto: ImportToLeadsDto,
    req?: any,
  ): Promise<{
    success: boolean;
    totalRequested: number;
    imported: number;
    skippedDuplicates: number;
    failed: number;
    duplicateNames: string[];
    records?: any[];
    data?: any;
    leadId?: number;
    lead?: any;
    leads?: any[];
    capture?: { id: string; status: string };
    message: string;
  }> {
    const effectiveUser = typeof userId === 'object' && userId !== null ? userId : null;
    const numUserId = Number(effectiveUser?.id || userId);
    const numCustomerId = this.requireTenant(customerId || effectiveUser?.customerId);
    if (!Number.isInteger(numUserId) || numUserId <= 0) throw new UnauthorizedException('An authenticated user is required.');
    const actor = this.prisma.user?.findFirst
      ? await this.prisma.user.findFirst({ where: { id: numUserId, deletedAt: null } })
      : null;
    if (this.prisma.user?.findFirst && (!actor || (actor.customerId !== numCustomerId && !isUserSuperAdmin(effectiveUser)))) {
      throw new ForbiddenException('The importing user does not belong to this tenant.');
    }
    const validCreatedById = numUserId;
    const isActorAdmin = isUserAdmin(effectiveUser) || isUserAdmin(actor);
    const actorRoles = actor as any;
    const hasExplicitRole = Boolean(effectiveUser?.role || effectiveUser?.roles || actorRoles?.role || actorRoles?.roles);
    const captureOwnerWhere = effectiveUser && !isActorAdmin && hasExplicitRole
      ? {
          OR: [
            { job: { is: { userId: numUserId } } },
            { jobId: null },
          ],
        }
      : {};
    const employee = this.prisma.employee?.findFirst
      ? await this.prisma.employee.findFirst({
          where: { userId: numUserId, customerId: numCustomerId, status: 'ACTIVE' },
          select: { id: true, userId: true },
        })
      : null;
    let employeeId = employee?.id || null;
    let assignedToUserId = employee?.userId || null;
    if (dto.assignedToId || dto.employeeId) {
      const assignee = await this.resolveTargetEmployee(dto.assignedToId || dto.employeeId, numCustomerId);
      if (!assignee) throw new BadRequestException('Invalid assigned employee for this tenant.');
      employeeId = assignee.id;
      assignedToUserId = assignee.userId;
    }
    if (dto.jobId && this.prisma.dataCaptureJob?.findFirst && !await this.prisma.dataCaptureJob.findFirst({
      where: {
        jobId: dto.jobId,
        customerId: numCustomerId,
        ...(effectiveUser && !isUserAdmin(effectiveUser) ? { userId: numUserId } : {}),
      },
    })) {
      throw new NotFoundException('Capture session not found.');
    }

    // Gather candidate descriptors from DTO (Section 3)
    let rawCandidates: any[] = [];
    if (dto.places && Array.isArray(dto.places) && dto.places.length > 0) {
      // Some clients send the selected IDs in `places` instead of `placeIds`.
      // Normalize those values into lookup descriptors; never trust their data
      // as a Lead payload. Every candidate is still resolved from this tenant's
      // DataCapturePlace row below.
      const fallbackDescriptor = (rawId: any) => {
        if (rawId == null || String(rawId).trim() === '') return null;
        const identifier = String(rawId).trim();
        return /^\d+$/.test(identifier)
          ? { id: identifier }
          : { googlePlaceId: identifier, sourceRecordId: identifier };
      };
      rawCandidates = dto.places.map((candidate: any, index: number) => {
        const fallback = fallbackDescriptor(dto.placeIds?.[index]);
        if (typeof candidate === 'number' || typeof candidate === 'string') {
          return fallbackDescriptor(candidate) || fallback || candidate;
        }
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          // Support clients that wrap a capture row in `record`, `place`, or
          // `dataCapturePlace`, as well as flat descriptors. If that wrapper
          // omitted its ID, pair it with the same-index placeIds entry.
          const nested = candidate.record || candidate.place || candidate.dataCapturePlace;
          const descriptor = nested && typeof nested === 'object' && !Array.isArray(nested)
            ? { ...nested, independentFields: candidate.independentFields ?? nested.independentFields }
            : candidate;
          const hasIdentifier = [
            descriptor.id, descriptor.dataCaptureId, descriptor.dataCapturePlaceId,
            descriptor.captureId, descriptor.capturePlaceId, descriptor.placeId,
            descriptor.googlePlaceId, descriptor.sourceRecordId,
          ].some((value) => value != null && String(value).trim() !== '');
          return hasIdentifier || !fallback
            ? descriptor
            : { ...fallback, independentFields: descriptor.independentFields };
        }
        return fallback || candidate;
      });
    } else if (dto.placeIds && Array.isArray(dto.placeIds) && dto.placeIds.length > 0) {
      rawCandidates = dto.placeIds.map((id) => ({ ...dto, id, googlePlaceId: id, sourceRecordId: id }));
    } else if (dto.dataCaptureId || dto.dataCapturePlaceId || dto.placeId || dto.id) {
      const singleId = dto.dataCaptureId || dto.dataCapturePlaceId || dto.placeId || dto.id;
      rawCandidates = [{ ...dto, id: singleId, sourceRecordId: dto.sourceRecordId || singleId }];
    } else if (dto.googlePlaceId) {
      rawCandidates = [{ ...dto, googlePlaceId: dto.googlePlaceId, sourceRecordId: dto.sourceRecordId || dto.googlePlaceId }];
    } else if (dto.jobId) {
      const jobPlaces = await this.prisma.dataCapturePlace.findMany({
        where: { jobId: dto.jobId, customerId: numCustomerId, deletedAt: null, ...captureOwnerWhere },
        orderBy: { id: 'asc' },
      });
      rawCandidates = jobPlaces;
    } else if (dto.companyName || dto.businessName) {
      rawCandidates = [dto];
    }

    if (rawCandidates.length > 100) throw new BadRequestException('Select at most 100 records per import.');
    if (rawCandidates.length === 0) {
      throw new BadRequestException('No valid prospects selected for import.');
    }

    let importedCount = 0;
    let skippedDuplicates = 0;
    const duplicateNames: string[] = [];
    const createdLeads: any[] = [];
    const perRecordResults: any[] = [];
    let firstDuplicateLead: any = null;

    for (let idx = 0; idx < rawCandidates.length; idx++) {
      const candidate = rawCandidates[idx];
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        perRecordResults.push({
          imported: false,
          duplicate: false,
          failed: true,
          error: 'Selected item must be a Data Capture record ID or a record descriptor.',
        });
        continue;
      }

      // 1. Authoritative resolution of DataCapturePlace from database (Sections 2, 3, 4, 14)
      let dbPlace: any = null;
      const candidateNumId = Number(candidate.id || candidate.dataCaptureId || candidate.dataCapturePlaceId || candidate.captureId || candidate.capturePlaceId || candidate.placeId || candidate.sourceRecordId);
      const candGoogleId =
        (candidate.googlePlaceId || candidate.google_place_id || candidate.place_id || candidate.placeId) &&
        String(candidate.googlePlaceId || candidate.google_place_id || candidate.place_id || candidate.placeId).trim().length > 0 &&
        String(candidate.googlePlaceId || candidate.google_place_id || candidate.place_id || candidate.placeId).trim() !== 'N/A' &&
        !String(candidate.googlePlaceId || candidate.google_place_id || candidate.place_id || candidate.placeId).startsWith('custom_')
          ? String(candidate.googlePlaceId || candidate.google_place_id || candidate.place_id || candidate.placeId).trim()
          : null;
      const candSourceId =
        candidate.sourceRecordId &&
        String(candidate.sourceRecordId).trim().length > 0 &&
        String(candidate.sourceRecordId).trim() !== 'N/A' &&
        !String(candidate.sourceRecordId).startsWith('custom_')
          ? String(candidate.sourceRecordId).trim()
          : null;

      // Priority A: Match by primary key id
      if (Number.isSafeInteger(candidateNumId) && candidateNumId > 0) {
        dbPlace = await this.prisma.dataCapturePlace.findFirst({
          where: { id: candidateNumId, customerId: numCustomerId, deletedAt: null, ...captureOwnerWhere },
        });
      }

      // Priority B: Match by googlePlaceId
      if (!dbPlace && candGoogleId) {
        dbPlace = await this.prisma.dataCapturePlace.findFirst({
          where: { googlePlaceId: candGoogleId, customerId: numCustomerId, deletedAt: null, ...(dto.jobId ? { jobId: dto.jobId } : {}), ...captureOwnerWhere },
        });
      }

      // Priority C: Match by sourceRecordId
      if (!dbPlace && candSourceId) {
        const numCandidateSrc = Number(candSourceId);
        dbPlace = await this.prisma.dataCapturePlace.findFirst({
          where: {
            customerId: numCustomerId,
            deletedAt: null,
            ...captureOwnerWhere,
            OR: [
              ...(Number.isSafeInteger(numCandidateSrc) && numCandidateSrc > 0 ? [{ id: numCandidateSrc }] : []),
              { sourceRecordId: candSourceId },
              { googlePlaceId: candSourceId },
            ],
          },
        });
      }

      const activeJobId = dbPlace?.jobId;
      if (!dbPlace || (dto.jobId && dbPlace.jobId !== dto.jobId)) {
        perRecordResults.push({
          captureId: Number.isSafeInteger(candidateNumId) && candidateNumId > 0 ? candidateNumId : undefined,
          googlePlaceId: candGoogleId, sourceRecordId: candSourceId,
          imported: false, duplicate: false, failed: true, error: 'Captured record not found in this tenant/session.' });
        continue;
      }
      if (dbPlace.status === LEAD_DELETED_STATUS) {
        if (!dto.reimport) {
          perRecordResults.push({ captureId: dbPlace.id, googlePlaceId: dbPlace.googlePlaceId, sourceRecordId: String(dbPlace.id),
            imported: false, duplicate: false, failed: true, leadDeleted: true,
            error: 'The CRM lead created from this record was deleted. Use "Import Again" to create a new lead.' });
          continue;
        }
        if (!isActorAdmin) throw new ForbiddenException('Only an Admin can import a deleted-lead record again.');
      } else if (dto.reimport) {
        perRecordResults.push({ captureId: dbPlace.id, googlePlaceId: dbPlace.googlePlaceId, sourceRecordId: String(dbPlace.id),
          imported: false, duplicate: false, failed: true,
          error: 'Import Again is only available for records whose CRM lead was deleted.' });
        continue;
      }
      const googlePlaceReference = this.isGoogleReference(dbPlace);
      const isValidCapturedName = (value: any) => typeof value === 'string' &&
        value.trim().length > 0 &&
        !['N/A', 'NOT AVAILABLE', 'UNKNOWN', 'BUSINESS LEAD'].includes(value.trim().toUpperCase());
      let googlePreviewName: string | undefined;
      if (googlePlaceReference && !isValidCapturedName(dbPlace.businessName)) {
        const savedPlaceId = this.normalizedGooglePlaceId(dbPlace.googlePlaceId);
        if (savedPlaceId) {
          try {
            const [refreshed] = await this.refreshReferencePlaces([dbPlace]);
            googlePreviewName = (refreshed as any)?.__googlePreview?.businessName;
          } catch (lookupError: any) {
            this.logger.warn(`[Data Capture import] Google name lookup unavailable for captureId=${dbPlace.id}: ${lookupError?.message || lookupError}`);
          }
        }
      }
      const googleReference = googlePlaceReference;

      // 2. Authoritative field mapping from candidate and dbPlace. All captured
      // contact details (phone, email, website, address, category) are preserved
      // and mapped to the CRM Lead, with candidate overrides taking precedence.
      let fields: any;
      let userSocialMedia: Record<string, string> = {};
      try {
        const location = dbPlace.rawData && typeof dbPlace.rawData === 'object' ? dbPlace.rawData : {};
        const storedFields = {
          businessName: isValidCapturedName(dbPlace.businessName)
            ? dbPlace.businessName
            : (isValidCapturedName(googlePreviewName) ? googlePreviewName : undefined),
          phone:
            dbPlace.phone ||
            (location as any).phone ||
            (location as any).mobile ||
            (location as any).contactPhone ||
            (location as any).phoneNumber ||
            undefined,
          email:
            dbPlace.email ||
            (location as any).email ||
            (location as any).contactEmail ||
            (location as any).contact_email ||
            undefined,
          website: dbPlace.website || undefined,
          address: dbPlace.address || undefined,
          category: dbPlace.category || undefined,
          city: location.city || undefined,
          state: location.state || undefined,
          country: location.country || undefined,
          pincode: location.pincode || undefined,
        };
        const candidateDirectFields: Record<string, any> = {};
        for (const k of ['businessName', 'title', 'companyName', 'phone', 'email', 'website', 'address', 'city', 'state', 'country', 'pincode', 'category']) {
          if (typeof candidate[k] === 'string' && candidate[k].trim().length > 0) {
            candidateDirectFields[k] = candidate[k].trim();
          }
        }
        const suppliedFields = {
          ...(candidate.independentFields &&
          typeof candidate.independentFields === 'object' &&
          !Array.isArray(candidate.independentFields)
            ? candidate.independentFields
            : {}),
          ...candidateDirectFields,
        };
        if (!isValidCapturedName(storedFields.businessName) && !isValidCapturedName(suppliedFields.businessName)) {
          const savedPlaceId = this.normalizedGooglePlaceId(dbPlace.googlePlaceId);
          throw new BadRequestException(savedPlaceId
            ? 'Business name is missing: Google Places details could not be retrieved for the saved Place ID.'
            : 'Business name is missing: the saved record has no valid Google Place ID for lookup.');
        }
        fields = this.validateIndependentLeadFields({ ...storedFields, ...suppliedFields });
        userSocialMedia = this.validateUserSocialProfiles(suppliedFields.socialMedia);
      } catch (error: any) {
        await this.prisma.dataCapturePlace.update({ where: { id: dbPlace.id }, data: { status: 'IMPORT_FAILED' } });
        perRecordResults.push({ captureId: dbPlace.id, googlePlaceId: dbPlace.googlePlaceId, sourceRecordId: String(dbPlace.id),
          imported: false, duplicate: false, failed: true, error: error.message });
        continue;
      }
      const businessName = fields.businessName;
      const googlePlaceId = this.normalizedGooglePlaceId(dbPlace.googlePlaceId);
      const sourceRecordId = dbPlace.sourceRecordId || googlePlaceId || String(dbPlace.id);
      const placeCaptureRequestId = dto.captureRequestId || candidate.captureRequestId || `${activeJobId || 'job'}_${googlePlaceId || dbPlace.id}`;

      const resolvedPhone = fields.phone;
      const normalizedPhone = resolvedPhone ? (ContactExtractor.normalizePhoneNumber(resolvedPhone) || resolvedPhone) : null;
      const phoneDigits = resolvedPhone ? String(resolvedPhone).replace(/\D/g, '') : '';

      const resolvedEmail = fields.email;
      const normalizedEmail = resolvedEmail ? (ContactExtractor.normalizeEmail(resolvedEmail) || resolvedEmail.trim().toLowerCase()) : null;

      const normalizedWebsite = fields.website || null;

      const resolvedAddress = fields.address || dbPlace.address || null;
      const resolvedCategory = fields.category || dbPlace.category || null;
      const resolvedRating = candidate.rating !== undefined && candidate.rating !== null
        ? Number(candidate.rating)
        : (dbPlace.rating ?? (googlePreviewName ? (googlePreviewName as any)?.__googlePreview?.rating : null) ?? null);
      const resolvedReviewCount = candidate.reviewCount !== undefined && candidate.reviewCount !== null
        ? Number(candidate.reviewCount)
        : (dbPlace.reviewCount ?? (googlePreviewName ? (googlePreviewName as any)?.__googlePreview?.reviewCount : null) ?? null);
      const resolvedLatitude = candidate.latitude !== undefined && candidate.latitude !== null
        ? Number(candidate.latitude)
        : (dbPlace.latitude ?? (googlePreviewName ? (googlePreviewName as any)?.__googlePreview?.latitude : null) ?? null);
      const resolvedLongitude = candidate.longitude !== undefined && candidate.longitude !== null
        ? Number(candidate.longitude)
        : (dbPlace.longitude ?? (googlePreviewName ? (googlePreviewName as any)?.__googlePreview?.longitude : null) ?? null);

      const parsedAddr = this.parseAddressComponents(resolvedAddress);
      const captureLocation = dbPlace.rawData && typeof dbPlace.rawData === 'object' ? dbPlace.rawData : {};
      const parsedAddress = {
        city: fields.city || (captureLocation as any).city || parsedAddr.city || null,
        state: fields.state || (captureLocation as any).state || parsedAddr.state || null,
        pincode: fields.pincode || (captureLocation as any).pincode || parsedAddr.pincode || null,
      };
      const resolvedCountry = fields.country || (captureLocation as any).country || (parsedAddress.state || parsedAddress.city ? 'India' : null);
      const baseDescription = fields.description || dbPlace.notes || (dbPlace.rawData as any)?.description || (dbPlace.rawData as any)?.notes || null;
      // Lead has no alternate-phone column: keep a custom entry's alternate number visible on the lead.
      const capturedAltPhone = typeof (dbPlace.rawData as any)?.alternatePhone === 'string' ? (dbPlace.rawData as any).alternatePhone.trim() : '';
      const resolvedDescription = capturedAltPhone && !String(baseDescription || '').includes(capturedAltPhone)
        ? [baseDescription, `Alternate phone: ${capturedAltPhone}`].filter(Boolean).join('\n')
        : baseDescription;
      const contact = this.extractContactFromPlace(dbPlace);
      const genuineFirstName = contact.firstName;
      const genuineLastName = contact.lastName;
      const storedSocialMedia = this.extractSocialMediaFromPlace(dbPlace) || {};
      const placeSocialMedia = Object.keys(userSocialMedia).length || Object.keys(storedSocialMedia).length
        ? { ...storedSocialMedia, ...userSocialMedia }
        : null;

      // 3. Duplicate Detection against CRM Leads (Section 13)
      const leadOrConditions: any[] = [];
      if (googlePlaceId) {
        leadOrConditions.push({ googlePlaceId });
        leadOrConditions.push({ sourceRecordId: googlePlaceId });
      }
      leadOrConditions.push({ sourceRecordId });
      if (normalizedPhone && phoneDigits.length >= 10) {
        leadOrConditions.push({ phone: normalizedPhone });
        leadOrConditions.push({ phone: { contains: phoneDigits.slice(-10) } });
      }
      if (normalizedEmail) {
        leadOrConditions.push({ email: { equals: normalizedEmail, mode: 'insensitive' } });
      }
      if (businessName && isValidCapturedName(businessName)) {
        leadOrConditions.push({ companyName: { equals: businessName.trim(), mode: 'insensitive' } });
      }

      let matchedLead: any = null;
      let duplicateMatchReason: string | null = null;

      const candEmployeeId = employeeId;
      const candAssignedToUserId = assignedToUserId;

      // 4. Transactional Lead Creation & State Update (Sections 12, 14, 15)
      const runTransaction = (cb: any, opts?: any) =>
        typeof this.prisma.$transaction === 'function'
          ? this.prisma.$transaction(cb, opts)
          : cb(this.prisma);

      let createdViaDirectTx = false;
      let leadResult: any;
      try {
      leadResult = await runTransaction(
        async (tx: any) => {
          // Serialize imports for this tenant across processes; recheck only after the lock.
          if (typeof tx.$executeRaw === 'function') {
            try {
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(72341, ${numCustomerId}::integer)`;
            } catch (_) {}
          }
          const currentPlace = await tx.dataCapturePlace.findFirst({ where: { id: dbPlace.id, customerId: numCustomerId, deletedAt: null, ...captureOwnerWhere } });
          if (!currentPlace) throw new BadRequestException('Capture record was deleted before import.');
          // Re-check under the lock: only a LEAD_DELETED record may be re-imported, and only explicitly.
          if (currentPlace.status === LEAD_DELETED_STATUS && !dto.reimport) {
            throw new BadRequestException('The CRM lead for this record was deleted. Use "Import Again" to create a new lead.');
          }
          if (dto.reimport && currentPlace.status !== LEAD_DELETED_STATUS) {
            throw new BadRequestException('Import Again is only available for records whose CRM lead was deleted.');
          }
          if (currentPlace.importedLeadId) {
            matchedLead = await tx.lead.findFirst({
              where: { id: currentPlace.importedLeadId, customerId: numCustomerId, deletedAt: null },
              select: {
                id: true,
                title: true,
                companyName: true,
                phone: true,
                email: true,
                website: true,
                googlePlaceId: true,
                sourceRecordId: true,
                assignedToId: true,
                employeeId: true,
              },
            });
            if (matchedLead) duplicateMatchReason = `Existing Data Capture Lead link (${currentPlace.importedLeadId})`;
          }
      if (leadOrConditions.length > 0) {
        const candidateLeads = matchedLead ? [] : await tx.lead.findMany({
          where: {
            customerId: numCustomerId,
            deletedAt: null,
            OR: leadOrConditions,
          },
          select: {
            id: true,
            title: true,
            companyName: true,
            phone: true,
            email: true,
            website: true,
            googlePlaceId: true,
            sourceRecordId: true,
            assignedToId: true,
            employeeId: true,
          },
        });

        if (phoneDigits.length >= 10 && typeof tx.$queryRaw === 'function') {
          try {
            const phoneMatches = await tx.$queryRaw`
              SELECT id, title, "companyName", phone, email, "googlePlaceId", "sourceRecordId", "assignedToId", "employeeId"
              FROM "Lead" WHERE "customerId" = ${numCustomerId} AND "deletedAt" IS NULL
                AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ${phoneDigits.slice(-10)}`;
            candidateLeads.push(...phoneMatches);
          } catch (_) {}
        }
        candidateLeads.sort((a: any, b: any) => Number(b.googlePlaceId === googlePlaceId) - Number(a.googlePlaceId === googlePlaceId));
        for (const cl of candidateLeads) {
          if (googlePlaceId && (cl.googlePlaceId === googlePlaceId || cl.sourceRecordId === googlePlaceId)) {
            matchedLead = cl;
            duplicateMatchReason = `Google Place ID match (${googlePlaceId})`;
            break;
          }
          if (cl.sourceRecordId === sourceRecordId) {
            matchedLead = cl;
            duplicateMatchReason = `Data Capture source record ID match (${sourceRecordId})`;
            break;
          }
          if (phoneDigits.length >= 10 && cl.phone && cl.phone.replace(/\D/g, '').slice(-10) === phoneDigits.slice(-10)) {
            matchedLead = cl;
            duplicateMatchReason = `Phone match (${cl.phone})`;
            break;
          }
          if (normalizedEmail && cl.email && cl.email.toLowerCase() === normalizedEmail.toLowerCase()) {
            matchedLead = cl;
            duplicateMatchReason = `Email match (${cl.email})`;
            break;
          }
          if (
            businessName &&
            isValidCapturedName(businessName) &&
            cl.companyName &&
            cl.companyName.trim().toLowerCase() === businessName.trim().toLowerCase() &&
            (!resolvedAddress || !cl.address || cl.address.trim().toLowerCase() === resolvedAddress.trim().toLowerCase())
          ) {
            matchedLead = cl;
            duplicateMatchReason = `Business name match (${cl.companyName})`;
            break;
          }
        }
      }


          if (matchedLead) {
            await this.backfillEmptyLeadFields(tx, numCustomerId, Number(matchedLead.id), {
              phone: normalizedPhone,
              email: normalizedEmail,
              website: normalizedWebsite,
              address: resolvedAddress,
              city: parsedAddress.city,
              state: parsedAddress.state,
              country: resolvedCountry,
              pincode: parsedAddress.pincode,
              category: resolvedCategory,
              googlePlaceId,
              rating: resolvedRating,
              reviewCount: resolvedReviewCount,
              latitude: resolvedLatitude,
              longitude: resolvedLongitude,
              socialMedia: placeSocialMedia,
              customerRequirements: resolvedDescription,
            });
            const currentPlace = await tx.dataCapturePlace.findFirst({ where: { id: dbPlace.id, customerId: numCustomerId } });
            await tx.dataCapturePlace.update({ where: { id: dbPlace.id }, data: {
              isImported: true, importedLeadId: matchedLead.id,
              status: currentPlace?.importedLeadId === matchedLead.id && currentPlace?.status === 'LEAD_CREATED' ? 'LEAD_CREATED' : 'DUPLICATE',
            } });
            await this.copyCapturePhotosToLead(tx, matchedLead.id, dbPlace);
            const refreshedLead = await tx.lead.findFirst({
              where: { id: matchedLead.id, customerId: numCustomerId, deletedAt: null },
            });
            return { ...(refreshedLead || matchedLead), alreadyExists: true };
          }
          // Resolve initial stage: 'NEW'
          let newStage = await tx.leadStage.findFirst({
            where: { customerId: numCustomerId, key: 'NEW', deletedAt: null, isActive: true },
            orderBy: { sortOrder: 'asc' },
          });
          if (!newStage) {
            newStage = await tx.leadStage.findFirst({
              where: { customerId: null, key: 'NEW', deletedAt: null, isActive: true },
              orderBy: { sortOrder: 'asc' },
            });
          }
          // Create Lead with exact Data Capture fields (Section 5, 6, 7, 8, 9, 10)
          const leadCreatedFrom =
            (dto as any)?.createdFrom ||
            dbPlace.createdFrom ||
            resolveCreatedFrom(req, effectiveUser || { id: validCreatedById, customerId: numCustomerId }, (dto as any)?.createdFrom) ||
            RecordCreatedFrom.MOBILE_APP;

          const resolvedSource = googleReference ? 'Google Maps' : (dbPlace.source || 'MANUAL');

          let created: any = null;
          if (tx.lead && typeof tx.lead.create === 'function') {
            try {
              created = await tx.lead.create({
                data: {
                  customerId: numCustomerId,
                  title: fields.title || businessName,
                  companyName: fields.companyName || businessName,
                  firstName: genuineFirstName,
                  lastName: genuineLastName,
                  phone: normalizedPhone || null,
                  email: normalizedEmail || null,
                  website: normalizedWebsite || null,
                  address: resolvedAddress,
                  city: parsedAddress.city,
                  state: parsedAddress.state,
                  pincode: parsedAddress.pincode,
                  country: resolvedCountry,
                  category: resolvedCategory,
                  source: resolvedSource,
                  createdFrom: leadCreatedFrom,
                  status: 'NEW',
                  stageId: newStage?.id || null,
                  priority: 'MEDIUM',
                  value: 0,
                  createdById: validCreatedById,
                  employeeId: candEmployeeId || employeeId || null,
                  assignedToId: candAssignedToUserId || assignedToUserId || null,
                  googlePlaceId,
                  latitude: resolvedLatitude,
                  longitude: resolvedLongitude,
                  rating: resolvedRating,
                  reviewCount: resolvedReviewCount,
                  captureRequestId: placeCaptureRequestId,
                  sourceRecordId,
                  socialMedia: placeSocialMedia || null,
                  customerRequirements: resolvedDescription || null,
                },
              });
              createdViaDirectTx = true;
            } catch (createErr: any) {
              this.logger.error(`[IMPORT ERROR] tx.lead.create failed for "${businessName}": ${createErr?.message || createErr}`);
              throw createErr;
            }
          }

          if (!created && this.leadService && typeof this.leadService.createLead === 'function') {
            const leadPayload = {
              companyName: businessName,
              title: businessName,
              phone: normalizedPhone || undefined,
              email: normalizedEmail || undefined,
              captureRequestId: placeCaptureRequestId,
              sourceRecordId,
              googlePlaceId: googlePlaceId || undefined,
              assignedToId: assignedToUserId || validCreatedById || undefined,
              createdFrom: leadCreatedFrom,
            };
            created = req
              ? await this.leadService.createLead(numCustomerId, validCreatedById, leadPayload, req)
              : await this.leadService.createLead(numCustomerId, validCreatedById, leadPayload);
          }

          if (!created) {
            throw new BadRequestException(`Failed to create Lead for "${businessName}"`);
          }

          // Attach Social Profiles to LeadSocialProfile (Section 10)
      const spProfiles = this.extractSocialProfileList(placeSocialMedia);
          if (tx.leadSocialProfile && typeof tx.leadSocialProfile.create === 'function') {
            for (const sp of spProfiles) {
              await tx.leadSocialProfile.create({
                data: {
                  leadId: created.id,
                  platform: sp.platform,
                  url: sp.url,
                  source: Object.keys(userSocialMedia).length || this.hasUserProvidedField(dbPlace, 'socialMedia')
                    ? 'USER_PROVIDED'
                    : 'CAPTURE_SOURCE',
                  verificationStatus: (Array.isArray((placeSocialMedia as any)?.profiles) ? (placeSocialMedia as any).profiles : []).find((profile: any) =>
                    String(profile.platform).toLowerCase() === sp.platform.toLowerCase()
                  )?.verificationStatus || 'UNVERIFIED',
                  lastCheckedAt: null,
                },
              });
            }
          }

          // Mark DataCapturePlace as imported with importedLeadId (Section 12)
          if (tx.dataCapturePlace && typeof tx.dataCapturePlace.update === 'function') {
            await tx.dataCapturePlace.update({
              where: { id: dbPlace.id },
              data: {
                isImported: true,
                importedLeadId: created.id,
                status: 'LEAD_CREATED',
                // Keep import/deletion history when a deleted-lead record is imported again.
                ...(currentPlace.status === LEAD_DELETED_STATUS && currentPlace.importedLeadId
                  ? {
                      previousLeadIds: [
                        ...(Array.isArray(currentPlace.previousLeadIds) ? currentPlace.previousLeadIds : []),
                        { leadId: currentPlace.importedLeadId, deletedAt: currentPlace.leadDeletedAt, deletedById: currentPlace.leadDeletedById, reimportedAt: new Date(), reimportedById: numUserId },
                      ],
                    }
                  : {}),
                captureRequestId: placeCaptureRequestId,
                sourceRecordId,
              },
            });
          }

          // Create lead activity timeline and metadata note
          if (tx.leadActivityTimeline && typeof tx.leadActivityTimeline.create === 'function') {
            await tx.leadActivityTimeline.create({
              data: {
                leadId: created.id,
                action: 'PROSPECT_IMPORTED_FROM_DATA_CAPTURE',
                description: `Imported prospect "${businessName}" into CRM Leads`,
                metadata: {
                  dataCapturePlaceId: dbPlace.id,
                  googlePlaceId,
                  jobId: activeJobId,
                  source: candidate.source || dbPlace.source || (googlePlaceId ? 'GOOGLE_PLACES' : 'GOOGLE_DISCOVERY'),
                  captureRequestId: placeCaptureRequestId,
                },
              },
            });
          }

          await this.copyCapturePhotosToLead(tx, created.id, dbPlace);
          if (createdViaDirectTx) {
            try {
              await createLeadCreatedOutbox(tx, {
                customerId: numCustomerId,
                leadId: Number(created.id),
                userId: validCreatedById,
                stageId: newStage?.id ?? null,
                stageName: newStage?.name || 'New',
                leadName: businessName,
                email: normalizedEmail,
                phone: normalizedPhone,
              });
            } catch (_) {}
          }
          return created;
        },
        { timeout: 15000, maxWait: 15000 },
      );
      } catch (importErr: any) {
        try {
          if (dbPlace?.id) {
            await this.prisma.dataCapturePlace.update({
              where: { id: dbPlace.id },
              data: { status: 'IMPORT_FAILED' },
            });
          }
        } catch (_) {}
        perRecordResults.push({
          captureId: dbPlace.id,
          sourceRecordId,
          googlePlaceId: googlePlaceId || undefined,
          businessName,
          imported: false,
          duplicate: false,
          failed: true,
          error: importErr?.message || 'Import failed',
        });
        continue;
      }

      if (leadResult.alreadyExists) {
        skippedDuplicates++;
        duplicateNames.push(businessName);
        createdLeads.push(leadResult);
        perRecordResults.push({ captureId: dbPlace.id, sourceRecordId, googlePlaceId, businessName,
          imported: false, duplicate: true, existingLeadId: leadResult.id, leadId: leadResult.id,
          duplicateMatchReason });
        continue;
      }
      this.logger.log(`Data Capture imported lead ${leadResult.id} for tenant ${numCustomerId}`);

      // Query complete lead with images and relations
      const freshLead = (this.leadService && typeof this.leadService.getLeadById === 'function')
        ? await this.leadService.getLeadById(numCustomerId, leadResult.id).catch(() => leadResult)
        : leadResult;

      perRecordResults.push({
        captureId: dbPlace.id,
        sourceRecordId,
        googlePlaceId: googlePlaceId || undefined,
        businessName,
        imported: true,
        leadId: leadResult.id,
        duplicate: false,
        duplicateMatchReason: null,
      });

      createdLeads.push(freshLead || leadResult);
      importedCount++;

      this.logger.log(`[LEAD_AUTOMATION] Queued lead-created delivery for leadId=${leadResult.id} tenantId=${numCustomerId}`);

      // Trigger Lead Assignment push notification if assigned to an employee and created directly via tx
      if (
        createdViaDirectTx &&
        this.leadService &&
        freshLead &&
        (candEmployeeId || employeeId || candAssignedToUserId || (assignedToUserId && assignedToUserId !== validCreatedById))
      ) {
        const assignedEmpId = candEmployeeId || employeeId || null;
        const assignedUsrId =
          candAssignedToUserId || (assignedToUserId !== validCreatedById ? assignedToUserId : null);
        const displayName =
          freshLead.companyName ||
          freshLead.title ||
          [freshLead.firstName, freshLead.lastName].filter(Boolean).join(' ').trim() ||
          `Lead #${freshLead.id}`;

        await (this.leadService as any)
          .sendLeadAssignedNotification?.({
            customerId: numCustomerId,
            employeeId: assignedEmpId,
            userId: assignedUsrId,
            leadId: freshLead.id,
            leadName: displayName,
          })
          ?.catch?.((err: any) => {
            this.logger.warn(
              `Failed to dispatch LEAD_ASSIGNED push for data-capture lead #${freshLead.id}: ${err?.message}`,
            );
          });
      }
    }

    const primaryLead = createdLeads[0] || firstDuplicateLead || null;
    const failedCount = perRecordResults.filter((record) => record.failed).length;
    if (importedCount === 0 && skippedDuplicates === 0 && failedCount > 0) {
      const failureReasons = perRecordResults
        .filter((record) => record.failed && record.error)
        .slice(0, 3)
        .map((record, index) => `Record ${record.captureId ? `ID ${record.captureId}` : index + 1}: ${String(record.error).slice(0, 240)}`);
      throw new BadRequestException({
        success: false,
        error: 'DATA_CAPTURE_IMPORT_FAILED',
        message: [
          'No selected Data Capture records could be imported.',
          ...failureReasons,
          failedCount > failureReasons.length ? `${failedCount - failureReasons.length} more record(s) failed.` : '',
        ].filter(Boolean).join(' '),
        data: {
          totalRequested: rawCandidates.length,
          imported: 0,
          skippedDuplicates: 0,
          failed: failedCount,
          records: perRecordResults,
        },
      });
    }

    return {
      success: true,
      totalRequested: rawCandidates.length,
      imported: importedCount,
      failed: failedCount,
      skippedDuplicates,
      duplicateNames,
      records: perRecordResults,
      data: {
        leadId: primaryLead?.id,
        lead: primaryLead,
        leads: createdLeads,
        totalRequested: rawCandidates.length,
        imported: importedCount,
        skippedDuplicates,
        failed: failedCount,
        duplicateNames,
        records: perRecordResults,
      },
      leadId: primaryLead?.id,
      lead: primaryLead,
      leads: createdLeads,
      capture: {
        id: dto.jobId || 'captured',
        status: importedCount > 0 ? 'IMPORTED' : (skippedDuplicates > 0 ? 'DUPLICATE' : 'FAILED'),
      },
      message: `Successfully imported ${importedCount} leads into CRM (${skippedDuplicates} duplicates skipped).`,
    };
  }

  /**
   * Get extraction history for customer from PostgreSQL
   */
  async getCustomerJobs(
    customerId?: string | number,
    user?: any,
    query: { page?: string; limit?: string; search?: string; from?: string; to?: string } = {},
  ): Promise<{ data: ExtractionJob[]; pagination: { page: number; limit: number; total: number; totalPages: number } }> {
    const numCustomerId = Number(customerId);
    const where: any = {};
    if (!isNaN(numCustomerId) && numCustomerId > 0) {
      where.customerId = numCustomerId;
    }
    if (user && !isUserAdmin(user)) {
      const ownerUserId = Number(user.id || user.userId);
      if (!Number.isInteger(ownerUserId) || ownerUserId <= 0) {
        throw new UnauthorizedException('Authenticated user is required to view capture history.');
      }
      where.userId = ownerUserId;
    }

    const search = String(query.search || '').trim();
    if (search) {
      where.OR = [
        { keyword: { contains: search, mode: 'insensitive' } },
        { location: { contains: search, mode: 'insensitive' } },
      ];
    }
    const from = new Date(query.from || '');
    const to = new Date(query.to || '');
    const createdAt = {
      ...(isNaN(from.getTime()) ? {} : { gte: from }),
      ...(isNaN(to.getTime()) ? {} : { lte: to }),
    };
    if (Object.keys(createdAt).length) where.createdAt = createdAt;

    // Always paged: loading every job with every captured place ran the API out of memory.
    const page = Math.max(1, Math.floor(Number(query.page)) || 1);
    const limit = Math.min(50, Math.max(1, Math.floor(Number(query.limit)) || 20));

    const total = await this.prisma.dataCaptureJob.count({ where });
    const jobs = await this.prisma.dataCaptureJob.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      include: {
        places: {
          where: { deletedAt: null },
        },
      },
    });

    const data = jobs.map((j) => ({
      jobId: j.jobId,
      customerId: String(j.customerId),
      userId: String(j.userId),
      keyword: j.keyword,
      location: j.location,
      requestedResults: j.requestedResults,
      capturedResults: j.capturedResults,
      googleApiRequests: j.googleApiRequests,
      createdAt: j.createdAt,
      places: j.places.map((p) => {
        const { googlePhotos: normGP, photos: normPhotoUrls } = this.normalizeStoredPhotos((p as any).photos);
        return {
          id: p.id,
          provider: p.source || 'GOOGLE_PLACES',
          googlePlaceId: p.googlePlaceId || undefined,
          businessName: p.businessName,
          category: p.category || undefined,
          address: p.address || undefined,
          phone: p.phone || undefined,
          email: p.email || undefined,
          website: p.website || undefined,
          rating: p.rating || undefined,
          reviewCount: p.reviewCount || undefined,
          latitude: p.latitude ?? undefined,
          longitude: p.longitude ?? undefined,
          googleMapsUrl: p.googleMapsUrl || undefined,
          businessStatus: p.businessStatus || 'OPERATIONAL',
          source: p.source || 'GOOGLE_PLACES',
          status: p.status || 'CAPTURED',
          isImported: p.isImported,
          importedLeadId: p.importedLeadId || undefined,
          leadDeletedAt: p.leadDeletedAt || undefined,
          capturedAt: this.captureTimestamp(p),
          updatedAt: p.updatedAt,
          customerId: String(p.customerId),
          capturedBy: String(j.userId),
          extractionJobId: j.jobId,
          googlePhotos: normGP.length > 0 ? normGP : [],
          photos: normPhotoUrls.length > 0 ? normPhotoUrls : undefined,
          socialMedia: this.extractSocialMediaFromPlace(p),
        };
      }),
    }));

    return { data, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
  }

  /**
   * Get single extraction job details
   */
  async getJobById(customerId: string | number | undefined, jobId: string, user?: any): Promise<ExtractionJob> {
    const numCustomerId = Number(customerId);
    const where: any = { jobId: jobId.trim() };
    if (!isNaN(numCustomerId) && numCustomerId > 0) {
      where.customerId = numCustomerId;
    }
    if (user && !isUserAdmin(user)) {
      const ownerUserId = Number(user.id || user.userId);
      if (!Number.isInteger(ownerUserId) || ownerUserId <= 0) {
        throw new UnauthorizedException('Authenticated user is required to view capture history.');
      }
      where.userId = ownerUserId;
    }

    const job = await this.prisma.dataCaptureJob.findFirst({
      where,
      include: {
        places: {
          where: { deletedAt: null },
        },
      },
    });

    if (!job) {
      throw new NotFoundException(`Extraction job "${jobId}" not found.`);
    }

    return {
      jobId: job.jobId,
      customerId: String(job.customerId),
      userId: String(job.userId),
      keyword: job.keyword,
      location: job.location,
      requestedResults: job.requestedResults,
      capturedResults: job.capturedResults,
      googleApiRequests: job.googleApiRequests,
      createdAt: job.createdAt,
      places: job.places.map((p) => {
        const { googlePhotos: normGP, photos: normPhotoUrls } = this.normalizeStoredPhotos((p as any).photos);
        return {
          id: p.id,
          provider: p.source || 'GOOGLE_PLACES',
          googlePlaceId: p.googlePlaceId || undefined,
          businessName: p.businessName,
          category: p.category || undefined,
          address: p.address || undefined,
          phone: p.phone || undefined,
          email: p.email || undefined,
          website: p.website || undefined,
          rating: p.rating || undefined,
          reviewCount: p.reviewCount || undefined,
          latitude: p.latitude ?? undefined,
          longitude: p.longitude ?? undefined,
          googleMapsUrl: p.googleMapsUrl || undefined,
          businessStatus: p.businessStatus || 'OPERATIONAL',
          source: p.source || 'GOOGLE_PLACES',
          status: p.status || 'CAPTURED',
          isImported: p.isImported,
          importedLeadId: p.importedLeadId || undefined,
          leadDeletedAt: p.leadDeletedAt || undefined,
          capturedAt: this.captureTimestamp(p),
          updatedAt: p.updatedAt,
          customerId: String(p.customerId),
          capturedBy: String(job.userId),
          extractionJobId: job.jobId,
          googlePhotos: normGP.length > 0 ? normGP : [],
          photos: normPhotoUrls.length > 0 ? normPhotoUrls : undefined,
          socialMedia: this.extractSocialMediaFromPlace(p),
        };
      }),
    };
  }

  /**
   * Get customer extraction usage summary from PostgreSQL
   */
  getCaptureConfig() {
    return {
      customBusinessCategory: 'Custom Business',
      quickCities: [
        'Vadodara',
        'Mumbai',
        'Pune',
        'Navi Mumbai',
        'Ahmedabad',
        'Surat',
        'Bengaluru',
        'Delhi NCR',
        'Hyderabad',
        'Chennai',
        'Indore',
        'Jaipur',
      ],
      resultLimits: [1, 10, 20, 50, 60],
      defaultLimit: 20,
    };
  }

  async getUsageSummary(customerId?: string | number, user?: any): Promise<ExtractionUsageSummary> {
    const numCustomerId = Number(customerId);
    const customerWhere: any = {};
    if (!isNaN(numCustomerId) && numCustomerId > 0) {
      customerWhere.customerId = numCustomerId;
    }

    // Resolve employee for employee-specific search count
    let employeeId: number | undefined = user?.employee?.id ? Number(user.employee.id) : undefined;
    const directUserId = user?.id || user?.userId;
    if (!employeeId && directUserId && this.prisma.employee?.findFirst) {
      const emp = await this.prisma.employee.findFirst({
        where: {
          userId: Number(directUserId),
          ...(customerWhere.customerId ? { customerId: customerWhere.customerId } : {}),
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      if (emp) {
        employeeId = emp.id;
      }
    }

    const [totalExtractions, aggregatePlaces, aggregateRequests, validatedCount, convertedCount, searchesCount] = await Promise.all([
      this.prisma.dataCaptureJob.count({ where: customerWhere }),
      this.prisma.dataCapturePlace.count({ where: { ...customerWhere, deletedAt: null } }),
      this.prisma.dataCaptureJob.aggregate({
        where: customerWhere,
        _sum: { googleApiRequests: true },
      }),
      this.prisma.dataCapturePlace.count({
        where: { ...customerWhere, status: 'VALIDATED', deletedAt: null },
      }),
      this.prisma.dataCapturePlace.count({
        where: { ...customerWhere, isImported: true, deletedAt: null },
      }),
      employeeId && this.prisma.dataCaptureSearch?.count
        ? this.prisma.dataCaptureSearch.count({
            where: {
              ...(customerWhere.customerId ? { customerId: customerWhere.customerId } : {}),
              employeeId,
            },
          })
        : (directUserId && this.prisma.dataCaptureSearch?.count
            ? this.prisma.dataCaptureSearch.count({
                where: {
                  ...(customerWhere.customerId ? { customerId: customerWhere.customerId } : {}),
                  userId: Number(directUserId),
                },
              })
            : 0),
    ]);

    const totalGoogleApiCalls = aggregateRequests._sum?.googleApiRequests || 0;
    let totalLeadsCaptured = aggregatePlaces || 0;
    let quotaLimit = 1000;
    let lastResetAt: Date | null = null;

    if (customerWhere.customerId && this.prisma.googleMapsQuota?.findUnique) {
      const gmQuota = await this.prisma.googleMapsQuota
        .findUnique({ where: { customerId: customerWhere.customerId }, select: { monthlyLimit: true } })
        .catch(() => null);
      if (gmQuota?.monthlyLimit) quotaLimit = gmQuota.monthlyLimit;
    }

    if (employeeId && customerWhere.customerId && this.prisma.dataCaptureEmployeeQuota) {
      const empQuota = await this.ensureEmployeeQuotaRow(
        this.prisma,
        customerWhere.customerId,
        employeeId,
        quotaLimit,
      );
      quotaLimit = empQuota.assignedQuota;
      totalLeadsCaptured = empQuota.usedQuota;
      lastResetAt = empQuota.lastResetAt ?? null;
    }

    const quotaRemaining = Math.max(quotaLimit - totalLeadsCaptured, 0);
    const attendanceGate =
      employeeId && this.prisma.attendance?.findFirst
        ? await this.checkEmployeeAttendanceForCapture(employeeId)
        : { canCapture: true, isPunchedIn: true, isPunchedOut: false, attendanceMessage: null };

    return {
      customerId: customerId ? String(customerId) : 'ALL',
      employeeId: employeeId ?? null,
      totalExtractions,
      totalLeadsCaptured,
      usedQuota: totalLeadsCaptured,
      assignedQuota: quotaLimit,
      totalGoogleApiCalls,
      quotaLimit,
      quotaRemaining,
      utilizationPct: quotaLimit > 0 ? Math.round((totalLeadsCaptured / quotaLimit) * 1000) / 10 : 0,
      lastResetAt,
      canCapture: attendanceGate.canCapture,
      isPunchedIn: attendanceGate.isPunchedIn,
      isPunchedOut: attendanceGate.isPunchedOut,
      attendanceMessage: attendanceGate.attendanceMessage,
      validatedCount,
      convertedCount,
      searches: searchesCount || 0,
      totalSearches: searchesCount || 0,
    } as any;
  }

  private async checkEmployeeAttendanceForCapture(employeeId: number): Promise<{
    canCapture: boolean;
    isPunchedIn: boolean;
    isPunchedOut: boolean;
    attendanceMessage: string | null;
  }> {
    const istYmd = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const start = new Date(`${istYmd}T00:00:00.000+05:30`);
    const end = new Date(`${istYmd}T23:59:59.999+05:30`);
    const att = await this.prisma.attendance.findFirst({
      where: { employeeId, date: { gte: start, lte: end } },
      orderBy: { id: 'desc' },
      select: { id: true, punchIn: true, punchOut: true },
    });

    if (!att || !att.punchIn) {
      return {
        canCapture: false,
        isPunchedIn: false,
        isPunchedOut: false,
        attendanceMessage: 'Please punch in first before using Data Capture.',
      };
    }
    if (att.punchOut != null) {
      return {
        canCapture: false,
        isPunchedIn: true,
        isPunchedOut: true,
        attendanceMessage: 'You have punched out for today. Data Capture is disabled after punch out.',
      };
    }
    return {
      canCapture: true,
      isPunchedIn: true,
      isPunchedOut: false,
      attendanceMessage: null,
    };
  }

  private async resolveTenantDefaultQuota(db: any, customerId: number): Promise<number> {
    if (db.googleMapsQuota?.findUnique) {
      const gmq = await db.googleMapsQuota
        .findUnique({ where: { customerId }, select: { monthlyLimit: true } })
        .catch(() => null);
      if (gmq?.monthlyLimit && gmq.monthlyLimit > 0) return gmq.monthlyLimit;
    }
    if (db.customer?.findUnique) {
      const cust = await db.customer
        .findUnique({ where: { id: customerId }, select: { leadLimit: true } })
        .catch(() => null);
      if (cust?.leadLimit && cust.leadLimit > 0) return cust.leadLimit;
    }
    return 1000;
  }

  private async ensureEmployeeQuotaRow(
    db: any,
    customerId: number,
    employeeId: number,
    defaultQuota?: number,
  ) {
    const existing = await db.dataCaptureEmployeeQuota.findUnique({
      where: { employeeId },
    });
    if (existing) return existing;
    const initialQuota = defaultQuota ?? (await this.resolveTenantDefaultQuota(db, customerId));
    return db.dataCaptureEmployeeQuota.create({
      data: {
        customerId,
        employeeId,
        assignedQuota: initialQuota,
        usedQuota: 0,
      },
    });
  }

  /**
   * Usage & Quota is scoped to Sales telecallers: department name/code contains "sales"
   * and designation name/code contains telecall/telesales/telesell (same signals as
   * isAuthorizedSalesTelecaller in common/crm/crm-employee-category.ts).
   */
  private salesTelecallerWhere() {
    const contains = (value: string) => ({ contains: value, mode: 'insensitive' as const });
    return {
      department: { is: { OR: [{ name: contains('sales') }, { code: contains('sales') }] } },
      designation: {
        is: {
          OR: ['telecall', 'telesales', 'telesell'].flatMap((value) => [{ name: contains(value) }, { code: contains(value) }]),
        },
      },
    };
  }

  async listEmployeeQuotas(
    customerId: string | number | undefined,
    user: any,
    filters?: { departmentId?: number; search?: string },
  ) {
    const effectiveCustomerId = this.requireTenant(customerId || user?.customerId);
    const defaultQuota = await this.resolveTenantDefaultQuota(this.prisma, effectiveCustomerId);

    const employees = await this.prisma.employee.findMany({
      where: {
        customerId: effectiveCustomerId,
        status: 'ACTIVE',
        ...this.salesTelecallerWhere(),
        ...(filters?.departmentId ? { departmentId: filters.departmentId } : {}),
      },
      select: {
        id: true,
        employeeCode: true,
        firstName: true,
        lastName: true,
        departmentId: true,
        department: { select: { id: true, name: true } },
        dataCaptureEmployeeQuota: true,
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });

    const rows = [];
    for (const emp of employees) {
      const quota =
        emp.dataCaptureEmployeeQuota ||
        (await this.ensureEmployeeQuotaRow(this.prisma, effectiveCustomerId, emp.id, defaultQuota));
      const fullName = `${emp.firstName || ''} ${emp.lastName || ''}`.trim();
      if (filters?.search) {
        const q = filters.search.trim().toLowerCase();
        if (
          !fullName.toLowerCase().includes(q) &&
          !String(emp.employeeCode || '').toLowerCase().includes(q) &&
          !String(emp.department?.name || '').toLowerCase().includes(q)
        ) {
          continue;
        }
      }
      const assignedQuota = Number(quota.assignedQuota ?? defaultQuota);
      const usedQuota = Number(quota.usedQuota ?? 0);
      const remainingQuota = Math.max(assignedQuota - usedQuota, 0);
      const utilizationPct =
        assignedQuota > 0 ? Math.round((usedQuota / assignedQuota) * 1000) / 10 : 0;

      rows.push({
        id: quota.id,
        employeeId: emp.id,
        employeeCode: emp.employeeCode,
        employeeName: fullName,
        departmentId: emp.departmentId,
        departmentName: emp.department?.name || '-',
        assignedQuota,
        usedQuota,
        remainingQuota,
        utilizationPct,
        lastResetAt: quota.lastResetAt,
        updatedAt: quota.updatedAt,
      });
    }

    return { success: true, data: rows };
  }

  private async notifyEmployeeQuotaChange(
    customerId: number,
    employeeId: number,
    action: string,
    additionalQuota: number,
    totalQuota: number,
    remainingQuota: number,
  ) {
    if (!this.notificationService) return;
    const emp = await this.prisma.employee.findUnique({
      where: { id: employeeId },
      select: { userId: true },
    });
    if (!emp?.userId) return;

    let title = '✅ Data Capture Quota Updated';
    let body = `Your Data Capture quota has been updated to ${totalQuota}.`;
    if (action === 'INCREASE' || action === 'BULK_INCREASE') {
      title = '📈 Data Capture Quota Increased';
      body = `Your Data Capture quota has been increased by ${additionalQuota}. Your updated limit is ${totalQuota}.`;
    } else if (
      action === 'RESET' ||
      action === 'RESET_AND_ASSIGN' ||
      action === 'BULK_RESET'
    ) {
      title = '🔄 Data Capture Quota Reset';
      body = `Your Data Capture quota has been reset by Admin. You now have ${remainingQuota} available captures.`;
    }

    await this.notificationService
      .sendPushNotification({
        userId: emp.userId,
        customerId,
        title,
        body,
        type: 'DATA_CAPTURE_QUOTA',
        data: {
          type: 'DATA_CAPTURE_QUOTA',
          route: '/data-capture',
          action,
          totalQuota: String(totalQuota),
          remainingQuota: String(remainingQuota),
        },
      })
      .catch((err) => this.logger.warn(`Data capture quota push failed for emp=${employeeId}: ${err?.message}`));
  }

  async manageEmployeeQuota(
    customerId: string | number | undefined,
    user: any,
    employeeId: number,
    dto: ManageEmployeeQuotaDto,
    actionOverride?: string,
  ) {
    const effectiveCustomerId = this.requireTenant(customerId || user?.customerId);
    const emp = await this.prisma.employee.findFirst({
      where: { id: employeeId, customerId: effectiveCustomerId },
      select: { id: true, firstName: true, lastName: true },
    });
    if (!emp) throw new NotFoundException(`Employee #${employeeId} not found`);

    const actorId = user?.id ? Number(user.id) : null;
    const actorName =
      `${user?.firstName || ''} ${user?.lastName || ''}`.trim() || user?.email || 'Admin';

    const result = await this.prisma.$transaction(async (tx: any) => {
      const current = await this.ensureEmployeeQuotaRow(tx, effectiveCustomerId, employeeId);
      const previousQuota = current.assignedQuota;
      const previousUsed = current.usedQuota;

      let newQuota = previousQuota;
      let newUsed = previousUsed;
      let delta = 0;
      let lastResetAt = current.lastResetAt;

      if (dto.action === 'INCREASE') {
        const inc = Number(dto.amount || 0);
        if (!(inc > 0)) throw new BadRequestException('Increase amount must be greater than 0.');
        newQuota = previousQuota + inc;
        delta = inc;
      } else if (dto.action === 'EDIT') {
        const nextLimit = Number(dto.assignedQuota);
        if (!Number.isFinite(nextLimit) || nextLimit < 0) {
          throw new BadRequestException('assignedQuota must be 0 or greater.');
        }
        newQuota = nextLimit;
        delta = newQuota - previousQuota;
      } else if (dto.action === 'RESET') {
        newUsed = 0;
        lastResetAt = new Date();
        delta = -previousUsed;
      } else if (dto.action === 'RESET_AND_ASSIGN') {
        const nextLimit = Number(dto.assignedQuota);
        if (!Number.isFinite(nextLimit) || nextLimit < 0) {
          throw new BadRequestException('assignedQuota must be 0 or greater.');
        }
        newQuota = nextLimit;
        newUsed = 0;
        lastResetAt = new Date();
        delta = newQuota - previousQuota;
      }

      const updated = await tx.dataCaptureEmployeeQuota.update({
        where: { id: current.id },
        data: {
          assignedQuota: newQuota,
          usedQuota: newUsed,
          lastResetAt,
          updatedById: actorId,
        },
      });

      const historyAction = actionOverride || dto.action;
      await tx.dataCaptureQuotaHistory.create({
        data: {
          customerId: effectiveCustomerId,
          employeeId,
          quotaId: updated.id,
          action: historyAction,
          previousQuota,
          newQuota,
          previousUsed,
          newUsed,
          delta,
          reason: dto.reason?.trim() || `${historyAction} by ${actorName}`,
          actorId,
          actorName,
        },
      });

      return { updated, historyAction, additionalQuota: dto.action === 'INCREASE' ? Number(dto.amount || 0) : 0 };
    });

    const remainingQuota = Math.max(result.updated.assignedQuota - result.updated.usedQuota, 0);
    this.notifyEmployeeQuotaChange(
      effectiveCustomerId,
      employeeId,
      result.historyAction,
      result.additionalQuota,
      result.updated.assignedQuota,
      remainingQuota,
    ).catch(() => {});

    return {
      success: true,
      data: {
        ...result.updated,
        remainingQuota,
      },
    };
  }

  async bulkManageEmployeeQuotas(
    customerId: string | number | undefined,
    user: any,
    dto: BulkManageQuotaDto,
  ) {
    const effectiveCustomerId = this.requireTenant(customerId || user?.customerId);
    const where: any = { customerId: effectiveCustomerId, status: 'ACTIVE', ...this.salesTelecallerWhere() };
    if (dto.scope === 'SELECTED') {
      if (!dto.employeeIds?.length) {
        throw new BadRequestException('Select at least one employee.');
      }
      where.id = { in: dto.employeeIds.map(Number) };
    } else if (dto.scope === 'DEPARTMENT') {
      if (!dto.departmentId) {
        throw new BadRequestException('departmentId is required for department-wise action.');
      }
      where.departmentId = Number(dto.departmentId);
    }

    const targets = await this.prisma.employee.findMany({
      where,
      select: { id: true },
    });
    if (!targets.length) {
      throw new BadRequestException('No eligible active employees matched the selected scope.');
    }

    const actionOverride =
      dto.action === 'INCREASE'
        ? 'BULK_INCREASE'
        : dto.action === 'EDIT'
          ? 'BULK_EDIT'
          : dto.action === 'RESET'
            ? 'BULK_RESET'
            : 'RESET_AND_ASSIGN';

    let processed = 0;
    for (const emp of targets) {
      await this.manageEmployeeQuota(
        effectiveCustomerId,
        user,
        emp.id,
        {
          action: dto.action,
          amount: dto.amount,
          assignedQuota: dto.assignedQuota,
          reason: dto.reason,
        },
        actionOverride,
      );
      processed++;
    }

    return {
      success: true,
      data: {
        processedCount: processed,
        action: actionOverride,
      },
    };
  }

  async getQuotaHistory(
    customerId: string | number | undefined,
    user: any,
    employeeId?: number,
  ) {
    const effectiveCustomerId = this.requireTenant(customerId || user?.customerId);
    const rows = await this.prisma.dataCaptureQuotaHistory.findMany({
      where: {
        customerId: effectiveCustomerId,
        ...(employeeId ? { employeeId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    const empIds = Array.from(new Set(rows.map((r) => r.employeeId)));
    const employees = empIds.length
      ? await this.prisma.employee.findMany({
          where: { id: { in: empIds } },
          select: { id: true, firstName: true, lastName: true, employeeCode: true },
        })
      : [];
    const empMap = new Map(
      employees.map((e) => [
        e.id,
        {
          employeeName: `${e.firstName} ${e.lastName}`.trim(),
          employeeCode: e.employeeCode,
        },
      ]),
    );

    return {
      success: true,
      data: rows.map((r) => ({
        ...r,
        employeeName: empMap.get(r.employeeId)?.employeeName || `Emp #${r.employeeId}`,
        employeeCode: empMap.get(r.employeeId)?.employeeCode || '',
      })),
    };
  }

  /**
   * Internal helper to scan database for duplicates
   */
  private async findDuplicateMatches(
    customerId: number | undefined,
    place: {
      id?: number;
      googlePlaceId?: string | null;
      businessName: string;
      phone?: string | null;
      email?: string | null;
      website?: string | null;
    },
  ): Promise<DuplicateMatch[]> {
    const matches: DuplicateMatch[] = [];
    if (!customerId || isNaN(customerId)) {
      return matches;
    }

    // Check Leads
    const leadConditions: any[] = [];
    if (place.googlePlaceId) leadConditions.push({ googlePlaceId: place.googlePlaceId });
    if (place.phone && place.phone !== 'N/A') leadConditions.push({ phone: place.phone });
    if (place.email) leadConditions.push({ email: place.email });
    if (place.businessName) leadConditions.push({ title: { equals: place.businessName, mode: 'insensitive' } });

    if (leadConditions.length > 0) {
      const duplicateLeads = await this.prisma.lead.findMany({
        where: { customerId, deletedAt: null, OR: leadConditions },
        take: 3,
      });

      for (const dl of duplicateLeads) {
        let field: 'googlePlaceId' | 'phone' | 'email' | 'website' | 'businessName' = 'businessName';
        let val = dl.title;
        if (place.googlePlaceId && dl.googlePlaceId === place.googlePlaceId) {
          field = 'googlePlaceId';
          val = dl.googlePlaceId;
        } else if (place.phone && dl.phone === place.phone) {
          field = 'phone';
          val = dl.phone;
        } else if (place.email && dl.email === place.email) {
          field = 'email';
          val = dl.email;
        }
        matches.push({
          type: 'LEAD',
          id: dl.id,
          title: `Lead: ${dl.title}`,
          matchField: field,
          matchValue: val,
          status: dl.status,
        });
      }
    }

    // Check Companies
    const companyConditions: any[] = [];
    if (place.googlePlaceId) companyConditions.push({ googlePlaceId: place.googlePlaceId });
    if (place.phone && place.phone !== 'N/A') companyConditions.push({ phone: place.phone });
    if (place.email) companyConditions.push({ email: place.email });
    if (place.businessName) companyConditions.push({ name: { equals: place.businessName, mode: 'insensitive' } });

    if (companyConditions.length > 0) {
      const duplicateCompanies = await this.prisma.company.findMany({
        where: { customerId, deletedAt: null, OR: companyConditions },
        take: 3,
      });

      for (const dc of duplicateCompanies) {
        matches.push({
          type: 'COMPANY',
          id: dc.id,
          title: `Company: ${dc.name}`,
          matchField: 'businessName',
          matchValue: dc.name,
          status: dc.status || undefined,
        });
      }
    }

    return matches;
  }

  /**
   * Generates realistic Google Places objects when running in local sandbox without an active API key
   */
  /**
   * Backfill historical places with realistic verified photos if missing or corrupted by previous test keys
   */
  async backfillHistoricalPlacePhotos(): Promise<void> {
    // Intentionally no-op to prevent injecting dummy/placeholder photos into production places
    return;
  }

  private requireTenant(customerId?: string | number) {
    const id = Number(customerId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new ForbiddenException('A tenant is required to view capture history.');
    }
    return id;
  }

  /**
   * Repairs Data Capture records still marked imported although their CRM lead was deleted.
   * Strictly by link: DataCapturePlace.importedLeadId -> Lead.id in the same tenant, where the
   * lead is soft-deleted or no longer exists. Never matches by name/phone/email.
   * Dry run by default; pass dryRun=false to apply. Admin only.
   */
  async reconcileDeletedLeadStatuses(customerId: string | number, user: any, options: { dryRun?: boolean } = {}) {
    if (!isUserAdmin(user)) throw new ForbiddenException('Only an Admin can reconcile Data Capture statuses.');
    const tenantId = this.requireTenant(customerId || user?.customerId);
    const dryRun = options.dryRun !== false;
    const places = await this.prisma.dataCapturePlace.findMany({
      where: {
        customerId: tenantId,
        deletedAt: null,
        importedLeadId: { not: null },
        NOT: { status: LEAD_DELETED_STATUS },
      },
      select: { id: true, importedLeadId: true, status: true, businessName: true },
    });
    const leadIds = Array.from(new Set(places.map((p: any) => Number(p.importedLeadId))));
    const leads = leadIds.length
      ? await this.prisma.lead.findMany({ where: { id: { in: leadIds }, customerId: tenantId }, select: { id: true, deletedAt: true } })
      : [];
    const leadById = new Map<number, any>(leads.map((l: any) => [l.id, l]));
    const candidates = places.filter((p: any) => {
      const lead = leadById.get(Number(p.importedLeadId));
      // Hard-deleted (row gone) or soft-deleted lead. A lead living in another tenant is not touched.
      if (lead) return Boolean(lead.deletedAt);
      return true;
    });
    const result = candidates.map((p: any) => ({
      captureId: p.id, businessName: p.businessName, leadId: p.importedLeadId, previousStatus: p.status,
      leadState: leadById.get(Number(p.importedLeadId)) ? 'SOFT_DELETED' : 'MISSING',
    }));
    if (dryRun || !candidates.length) {
      return { dryRun: true, scanned: places.length, wouldUpdate: result.length, records: result };
    }
    const actor = actorFromUser(user);
    await this.prisma.$transaction(async (tx: any) => {
      for (const p of candidates) {
        const lead = leadById.get(Number(p.importedLeadId));
        await tx.dataCapturePlace.update({
          where: { id: p.id },
          data: {
            status: LEAD_DELETED_STATUS,
            isImported: false,
            leadDeletedAt: lead?.deletedAt || new Date(),
            leadDeletedById: actor.id,
          },
        });
        await tx.auditLog?.create?.({
          data: {
            customerId: tenantId, userId: actor.id || undefined, userName: actor.name || 'Admin', userRole: actor.role || 'ADMIN',
            source: 'ADMIN_PANEL', action: 'LEAD_DELETED_SYNC', module: 'DATA_CAPTURE', entityType: 'DataCapturePlace', entityId: String(p.id),
            description: `Data Capture record #${p.id} marked LEAD_DELETED by reconciliation (CRM lead #${p.importedLeadId} is deleted).`,
            details: { leadId: p.importedLeadId, previousStatus: p.status, trigger: 'RECONCILE' },
          },
        });
      }
    });
    return { dryRun: false, scanned: places.length, updated: result.length, records: result };
  }

  private placeOutcome(place: { isImported?: boolean; status?: string | null }) {
    const status = String(place.status || '').toUpperCase();
    if (status === 'DUPLICATE') return 'duplicate';
    if (place.isImported) return 'imported';
    if (status === 'IMPORT_FAILED' || status === 'FAILED') return 'failed';
    return 'pending';
  }

  private sessionStatus(counts: { captured: number; imported: number; pending: number; failed: number }) {
    if (counts.captured === 0 || (counts.failed > 0 && counts.imported === 0 && counts.pending === 0)) return 'Failed';
    if (counts.pending === 0 && counts.failed === 0) return 'Completed';
    return 'Partial';
  }

  private async loadSessionRows(customerId: number, user?: any) {
    const ownerUserId = user && !isUserAdmin(user) ? Number(user.id || user.userId) : null;
    if (user && !isUserAdmin(user) && (!Number.isInteger(ownerUserId) || ownerUserId <= 0)) {
      throw new UnauthorizedException('Authenticated user is required to view capture history.');
    }
    const jobs = await this.prisma.dataCaptureJob.findMany({
      where: { customerId, ...(ownerUserId ? { userId: ownerUserId } : {}) },
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
        places: {
          where: { deletedAt: null },
          select: {
            id: true,
            source: true,
            category: true,
            status: true,
            isImported: true,
            importedLeadId: true,
            googlePlaceId: true,
            businessName: true,
            address: true,
            phone: true,
            createdAt: true,
          },
        },
      },
    });

    return jobs.map((job) => {
      const counts = { captured: job.places.length, imported: 0, pending: 0, failed: 0, duplicate: 0 };
      const categories = new Set<string>();
      const sources = new Set<string>();
      job.places.forEach((place) => {
        const outcome = this.placeOutcome(place);
        counts[outcome] += 1;
        if (place.category) categories.add(place.category);
        sources.add(place.source || 'GOOGLE_PLACES');
      });
      if (sources.size === 0) sources.add('GOOGLE_PLACES');
      const capturedBy = [job.user?.firstName, job.user?.lastName].filter(Boolean).join(' ').trim() || job.user?.email || `User ${job.userId}`;
      return {
        id: job.jobId,
        captureName: job.keyword,
        source: Array.from(sources).join(', '),
        category: Array.from(categories).join(', ') || '—',
        location: job.location,
        requestedCount: job.requestedResults,
        totalRecords: counts.captured,
        selected: counts.imported + counts.duplicate + counts.failed,
        imported: counts.imported,
        pending: counts.pending,
        failed: counts.failed,
        duplicate: counts.duplicate,
        status: this.sessionStatus(counts),
        capturedBy,
        capturedById: job.userId,
        captureDate: job.createdAt,
        places: job.places,
      };
    });
  }

  private filterSessions(rows: any[], query: CaptureSessionQueryDto) {
    const search = (query.search || '').trim().toLowerCase();
    const source = (query.source || '').trim().toLowerCase();
    const category = (query.category || '').trim().toLowerCase();
    const location = (query.location || '').trim().toLowerCase();
    const capturedBy = (query.capturedBy || '').trim().toLowerCase();
    const status = (query.status || '').trim().toLowerCase();
    const from = query.dateFrom ? new Date(query.dateFrom) : null;
    const to = query.dateTo ? new Date(query.dateTo) : null;
    if (to && !Number.isNaN(to.getTime())) to.setHours(23, 59, 59, 999);
    return rows.filter((row) => {
      if (search && !`${row.id} ${row.captureName}`.toLowerCase().includes(search)) return false;
      if (source && source !== 'all' && !String(row.source).toLowerCase().includes(source)) return false;
      if (category && category !== 'all' && !String(row.category).toLowerCase().includes(category)) return false;
      if (location && !String(row.location || '').toLowerCase().includes(location)) return false;
      if (capturedBy && capturedBy !== 'all' && String(row.capturedById) !== capturedBy && !String(row.capturedBy).toLowerCase().includes(capturedBy)) return false;
      if (status && status !== 'all' && String(row.status).toLowerCase() !== status) return false;
      const when = new Date(row.captureDate);
      if (from && !Number.isNaN(from.getTime()) && when < from) return false;
      if (to && !Number.isNaN(to.getTime()) && when > to) return false;
      return true;
    });
  }

  private summarizeSessions(rows: any[]) {
    return rows.reduce((summary, row) => {
      summary.sessions += 1;
      summary.captured += row.totalRecords || 0;
      summary.imported += row.imported || 0;
      summary.pending += row.pending || 0;
      summary.failed += row.failed || 0;
      summary.duplicates += row.duplicate || 0;
      return summary;
    }, { sessions: 0, captured: 0, imported: 0, pending: 0, failed: 0, duplicates: 0 });
  }

  async listCaptureSessions(customerId: string | number | undefined, query: CaptureSessionQueryDto, user?: any) {
    const tenantId = this.requireTenant(customerId);
    const rows = await this.loadSessionRows(tenantId, user);
    const filtered = this.filterSessions(rows, query);
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const start = (page - 1) * limit;
    const sources = Array.from(new Set(rows.flatMap((row) => String(row.source).split(', ')))).filter(Boolean);
    const categories = Array.from(new Set(rows.flatMap((row) => String(row.category).split(', ')).filter((value) => value && value !== '—')));
    const users = Array.from(new Map(rows.map((row) => [String(row.capturedById), row.capturedBy])).entries()).map(([id, name]) => ({ id, name }));
    return {
      data: filtered.slice(start, start + limit).map(({ places, ...row }) => row),
      summary: this.summarizeSessions(filtered),
      meta: { sources, categories, users },
      pagination: { page, limit, total: filtered.length, totalPages: Math.max(1, Math.ceil(filtered.length / limit)) },
    };
  }

  async getCaptureSession(customerId: string | number | undefined, jobId: string, user?: any) {
    const tenantId = this.requireTenant(customerId);
    const rows = await this.loadSessionRows(tenantId, user);
    const row = rows.find((item) => item.id === jobId);
    if (!row) throw new NotFoundException('Capture session not found.');
    return {
      data: {
        ...row,
        records: row.places.map((place) => ({
          id: place.id,
          businessName: place.businessName,
          category: place.category,
          address: place.address,
          phone: place.phone,
          googlePlaceId: place.googlePlaceId,
          status: place.status,
          outcome: this.placeOutcome(place),
          importedLeadId: place.importedLeadId,
          capturedAt: this.captureTimestamp(place),
        })),
        places: undefined,
      },
    };
  }

  async retryFailedCapture(customerId: string | number | undefined, user: any, jobId: string, req?: any) {
    const tenantId = this.requireTenant(customerId);
    const failed = await this.prisma.dataCapturePlace.findMany({
      where: { customerId: tenantId, jobId, deletedAt: null, isImported: false, status: { in: ['IMPORT_FAILED', 'FAILED'] } },
      select: { id: true, googlePlaceId: true },
    });
    if (!failed.length) {
      throw new BadRequestException('No failed records from this session are still available to retry. Pending records are not imported automatically.');
    }
    return this.importToLeads(tenantId, user, {
      jobId,
      places: failed.map((place) => ({ id: place.id, googlePlaceId: place.googlePlaceId || undefined })),
    }, req);
  }

  async exportCaptureSessions(customerId: string | number | undefined, query: CaptureSessionQueryDto, format: 'csv' | 'pdf', user?: any) {
    const listed = await this.listCaptureSessions(customerId, { ...query, page: 1, limit: 1000 }, user);
    const rows = listed.data || [];
    const customer = await this.prisma.customer.findFirst({ where: { id: this.requireTenant(customerId) }, select: { name: true, companyName: true } });
    const company = customer?.companyName || customer?.name || 'QB Suite';
    if (format === 'csv') {
      const header = ['Capture ID', 'Capture Name', 'Source', 'Category', 'Location', 'Total', 'Imported', 'Pending', 'Failed', 'Duplicates', 'Captured By', 'Capture Date', 'Status'];
      const lines = rows.map((row) => [row.id, row.captureName, row.source, row.category, row.location, row.totalRecords, row.imported, row.pending, row.failed, row.duplicate, row.capturedBy, row.captureDate, row.status]
        .map((value) => `"${String(value ?? '').replace(/"/g, '""')}"`).join(','));
      return { filename: 'capture-history.csv', contentType: 'text/csv', body: [header.join(','), ...lines].join('\n') };
    }
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ margin: 36, size: 'A4', layout: 'landscape', bufferPages: true });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      const generated = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
      const { textStartX } = drawPdfHeaderLogo(doc, { x: 36, y: 34, maxWidth: 40, maxHeight: 40 });
      doc.fontSize(16).fillColor('#163A2E').text('QB Suite', textStartX, 36);
      doc.fontSize(10).fillColor('#172B24').text(company, textStartX, 56);
      doc.x = 36;
      doc.y = 84;
      doc.moveDown(0.3);
      doc.fontSize(14).text('Capture History');
      doc.fontSize(9).fillColor('#718078').text(`Period: ${query.dateFrom || 'All'} to ${query.dateTo || 'All'}`);
      doc.text(`Generated: ${generated}`);
      doc.text(`Sessions ${listed.summary.sessions} · Captured ${listed.summary.captured} · Imported ${listed.summary.imported} · Pending ${listed.summary.pending} · Failed ${listed.summary.failed} · Duplicates ${listed.summary.duplicates}`);
      doc.moveDown(0.6);
      if (!rows.length) {
        doc.fillColor('#172B24').fontSize(11).text('No capture sessions match these filters.');
      } else {
        doc.fontSize(8).fillColor('#172B24');
        rows.forEach((row, index) => {
          if (doc.y > doc.page.height - 60) doc.addPage();
          doc.text(`${index + 1}. ${row.id} | ${row.captureName} | ${row.source} | ${row.location || '—'} | Total ${row.totalRecords} | Imported ${row.imported} | Pending ${row.pending} | Failed ${row.failed} | Duplicates ${row.duplicate} | ${row.status} | ${row.capturedBy}`, { width: doc.page.width - 72 });
          doc.moveDown(0.25);
        });
      }
      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i += 1) {
        doc.switchToPage(i);
        doc.fontSize(8).fillColor('#718078').text(`${company} · Page ${i + 1} of ${range.count} · ${generated}`, 36, doc.page.height - 28, { align: 'center', width: doc.page.width - 72 });
      }
      doc.end();
    });
    return { filename: 'capture-history.pdf', contentType: 'application/pdf', body: buffer };
  }

  /**
   * Backfill business images on previously imported CRM leads that have no
   * LeadImage rows, copying the photos already stored on the same-tenant Data
   * Capture record. Matching: importedLeadId, then googlePlaceId, then
   * sourceRecordId; a googlePlaceId/sourceRecordId that matches more than one
   * lead is reported as ambiguous and skipped (never matched by name). Leads
   * that already have any image are never touched. No Google API calls.
   */
  async backfillImportedLeadImages(
    customerId: string | number,
    dryRun: boolean = true,
  ): Promise<{
    success: boolean;
    dryRun: boolean;
    scannedCaptureCount: number;
    updatedLeadCount: number;
    updated: Array<{ leadId: number; captureId: number; matchedBy: string; imageCount: number }>;
    skipped: Array<{ captureId: number; leadId?: number; reason: string }>;
  }> {
    const numCustomerId = this.requireTenant(customerId);
    const places = await this.prisma.dataCapturePlace.findMany({
      where: {
        customerId: numCustomerId,
        deletedAt: null,
        OR: [{ isImported: true }, { importedLeadId: { not: null } }],
      },
      select: { id: true, importedLeadId: true, googlePlaceId: true, sourceRecordId: true, photos: true, rawData: true },
      orderBy: { id: 'asc' },
    });

    const updated: Array<{ leadId: number; captureId: number; matchedBy: string; imageCount: number }> = [];
    const skipped: Array<{ captureId: number; leadId?: number; reason: string }> = [];
    const handledLeadIds = new Set<number>();
    const leadScope = { customerId: numCustomerId, deletedAt: null };

    for (const place of places) {
      const urls = this.capturePhotoUrls(place);
      if (!urls.length) {
        skipped.push({ captureId: place.id, reason: 'no_photos_on_capture' });
        continue;
      }

      let leadId: number | null = null;
      let matchedBy = '';
      if (place.importedLeadId) {
        const lead = await this.prisma.lead.findFirst({ where: { id: place.importedLeadId, ...leadScope }, select: { id: true } });
        if (lead) { leadId = lead.id; matchedBy = 'importedLeadId'; }
      }
      let ambiguous = false;
      for (const field of ['googlePlaceId', 'sourceRecordId'] as const) {
        if (leadId || ambiguous || !place[field]) continue;
        const matches = await this.prisma.lead.findMany({ where: { [field]: place[field], ...leadScope }, select: { id: true }, take: 2 });
        if (matches.length > 1) ambiguous = true;
        else if (matches.length === 1) { leadId = matches[0].id; matchedBy = field; }
      }
      if (!leadId) {
        skipped.push({ captureId: place.id, reason: ambiguous ? 'ambiguous_match' : 'lead_not_found' });
        continue;
      }
      if (handledLeadIds.has(leadId)) {
        skipped.push({ captureId: place.id, leadId, reason: 'lead_already_processed' });
        continue;
      }
      handledLeadIds.add(leadId);

      const existingCount = await this.prisma.leadImage.count({ where: { leadId } });
      if (existingCount > 0) {
        skipped.push({ captureId: place.id, leadId, reason: 'lead_already_has_images' });
        continue;
      }
      if (!dryRun) await this.syncCapturePhotosToLead(leadId, place);
      updated.push({ leadId, captureId: place.id, matchedBy, imageCount: urls.length });
    }

    this.logger.log(
      `[DATA_CAPTURE_IMAGE_BACKFILL] customerId=${numCustomerId} dryRun=${dryRun} scanned=${places.length} updated=${updated.length} skipped=${skipped.length}`,
    );
    return { success: true, dryRun, scannedCaptureCount: places.length, updatedLeadCount: updated.length, updated, skipped };
  }

  /**
   * Backfill missing contact fields (phone, email, website) on previously imported CRM leads
   * from same-tenant Data Capture records.
   */
  async backfillImportedLeads(
    customerId: string | number,
    dryRun: boolean = true,
  ): Promise<{
    success: boolean;
    dryRun: boolean;
    scannedCaptureCount: number;
    matchedLeadCount: number;
    updatedLeadCount: number;
    details: Array<{
      leadId: number;
      companyName: string;
      captureId: number;
      updatedFields: Record<string, string>;
    }>;
  }> {
    const numCustomerId = this.requireTenant(customerId);
    const capturedPlaces = await this.prisma.dataCapturePlace.findMany({
      where: {
        customerId: numCustomerId,
        deletedAt: null,
        OR: [
          { isImported: true },
          { importedLeadId: { not: null } },
        ],
      },
      select: {
        id: true,
        customerId: true,
        businessName: true,
        phone: true,
        email: true,
        website: true,
        importedLeadId: true,
        googlePlaceId: true,
        sourceRecordId: true,
      },
      orderBy: { id: 'asc' },
    });

    const scannedCaptureCount = capturedPlaces.length;
    let matchedLeadCount = 0;
    let updatedLeadCount = 0;
    const details: Array<{
      leadId: number;
      companyName: string;
      captureId: number;
      updatedFields: Record<string, string>;
    }> = [];

    for (const place of capturedPlaces) {
      if (!place.phone && !place.email && !place.website) continue;

      let lead: any = null;
      if (place.importedLeadId) {
        lead = await this.prisma.lead.findFirst({
          where: { id: place.importedLeadId, customerId: numCustomerId, deletedAt: null },
        });
      }
      if (!lead && place.googlePlaceId) {
        lead = await this.prisma.lead.findFirst({
          where: { googlePlaceId: place.googlePlaceId, customerId: numCustomerId, deletedAt: null },
        });
      }
      if (!lead && place.sourceRecordId) {
        lead = await this.prisma.lead.findFirst({
          where: { sourceRecordId: place.sourceRecordId, customerId: numCustomerId, deletedAt: null },
        });
      }

      if (!lead) continue;
      matchedLeadCount++;

      const fieldsToUpdate: Record<string, string> = {};
      if ((!lead.phone || !lead.phone.trim()) && place.phone && place.phone.trim()) {
        const normPhone = ContactExtractor.normalizePhoneNumber(place.phone) || place.phone.trim();
        if (normPhone) fieldsToUpdate.phone = normPhone;
      }
      if ((!lead.email || !lead.email.trim()) && place.email && place.email.trim()) {
        const normEmail = ContactExtractor.normalizeEmail(place.email) || place.email.trim().toLowerCase();
        if (normEmail) fieldsToUpdate.email = normEmail;
      }
      if ((!lead.website || !lead.website.trim()) && place.website && place.website.trim()) {
        const normWeb = this.normalizeWebsiteUrl(place.website) || place.website.trim();
        if (normWeb) fieldsToUpdate.website = normWeb;
      }

      if (Object.keys(fieldsToUpdate).length === 0) continue;

      if (!dryRun) {
        await this.prisma.lead.updateMany({
          where: {
            id: lead.id,
            customerId: numCustomerId,
            deletedAt: null,
          },
          data: fieldsToUpdate,
        });
      }

      updatedLeadCount++;
      details.push({
        leadId: lead.id,
        companyName: lead.companyName || lead.title || place.businessName,
        captureId: place.id,
        updatedFields: fieldsToUpdate,
      });
    }

    this.logger.log(
      `[DATA_CAPTURE_BACKFILL] customerId=${numCustomerId} dryRun=${dryRun} scanned=${scannedCaptureCount} matched=${matchedLeadCount} updated=${updatedLeadCount}`,
    );

    return {
      success: true,
      dryRun,
      scannedCaptureCount,
      matchedLeadCount,
      updatedLeadCount,
      details,
    };
  }
}
