import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DataCaptureService } from './data-capture.service';
import { PrismaService } from '../../prisma/prisma.service';
import { IntegrationSettingsService } from '../integration-settings/integration-settings.service';
import { LeadService } from '../lead/lead.service';
import { LeadRepository } from '../lead/lead.repository';

describe('Data Capture <-> CRM lead deletion sync (LEAD_DELETED)', () => {
  let service: DataCaptureService;
  let repo: LeadRepository;
  let leads: any[];
  let captures: any[];
  let audits: any[];
  let prisma: any;
  const admin = { id: 1, customerId: 1, role: 'ADMIN' };

  const matchLead = (lead: any, where: any) => {
    if (where.customerId != null && lead.customerId !== where.customerId) return false;
    if (where.deletedAt === null && lead.deletedAt) return false;
    if (where.id?.in && !where.id.in.includes(lead.id)) return false;
    if (typeof where.id === 'number' && lead.id !== where.id) return false;
    if (where.OR) {
      return where.OR.some((c: any) =>
        (c.googlePlaceId && lead.googlePlaceId === c.googlePlaceId) ||
        (c.sourceRecordId && (lead.sourceRecordId === c.sourceRecordId || lead.googlePlaceId === c.sourceRecordId)) ||
        (c.phone && typeof c.phone === 'string' && lead.phone === c.phone) ||
        (c.email?.equals && lead.email?.toLowerCase() === c.email.equals.toLowerCase()));
    }
    return true;
  };

  const place = (id: number, extra: any = {}) => ({
    id, customerId: 1, googlePlaceId: `gp_${id}`, sourceRecordId: `gp_${id}`, businessName: `Biz ${id}`,
    phone: `+91 98200 1${id}000`, email: `info@biz${id}.in`, website: `https://biz${id}.in`, address: '1 Main St, Vadodara',
    category: 'Store', source: 'GOOGLE_DISCOVERY', status: 'CAPTURED', isImported: false, importedLeadId: null, deletedAt: null, ...extra,
  });
  const candidate = (c: any) => ({ id: c.id, googlePlaceId: c.googlePlaceId, sourceRecordId: c.sourceRecordId, businessName: c.businessName,
    phone: c.phone, email: c.email, website: c.website, address: c.address, category: 'Store', source: 'GOOGLE_DISCOVERY',
    independentFields: { businessName: c.businessName, phone: c.phone, email: c.email, website: c.website, address: c.address, category: 'Store' } });

  beforeEach(async () => {
    leads = []; audits = [];
    captures = [place(1), place(2), place(3)];
    prisma = {
      user: { findFirst: jest.fn().mockResolvedValue({ id: 1, customerId: 1, deletedAt: null }) },
      employee: { findFirst: jest.fn().mockResolvedValue(null) },
      customer: { findFirst: jest.fn().mockResolvedValue({ id: 1, isActive: true }) },
      dataCaptureJob: { findFirst: jest.fn().mockResolvedValue(null) },
      dataCapturePlace: {
        findMany: jest.fn(async ({ where }: any) => captures.filter((c) =>
          (where.importedLeadId === undefined || (typeof where.importedLeadId === 'number' ? c.importedLeadId === where.importedLeadId : c.importedLeadId != null)) &&
          (where.customerId == null || c.customerId === where.customerId) &&
          (where.deletedAt === undefined || (where.deletedAt === null ? !c.deletedAt : true)) &&
          (!where.NOT || c.status !== where.NOT.status))),
        findFirst: jest.fn(async ({ where }: any) => captures.find((c) =>
          (where.id == null || c.id === Number(where.id)) && (where.customerId == null || c.customerId === where.customerId) && !c.deletedAt) || null),
        update: jest.fn(async ({ where, data }: any) => Object.assign(captures.find((c) => c.id === where.id), data)),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      lead: {
        findMany: jest.fn(async ({ where }: any) => leads.filter((l) => matchLead(l, where)).map((l) => ({ ...l }))),
        findFirst: jest.fn(async ({ where }: any) => leads.find((l) => matchLead(l, where)) || null),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const rows = leads.filter((l) => matchLead(l, where)); rows.forEach((r) => Object.assign(r, data)); return { count: rows.length };
        }),
        create: jest.fn(async ({ data }: any) => { const l = { id: 100 + leads.length + 1, deletedAt: null, ...data }; leads.push(l); return l; }),
      },
      leadStage: { findFirst: jest.fn().mockResolvedValue({ id: 1, key: 'NEW', customerId: 1, isActive: true }) },
      leadNote: { create: jest.fn().mockResolvedValue({}) },
      leadActivityTimeline: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn(async ({ data }: any) => { audits.push(data); return data; }) },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    prisma.$transaction = jest.fn((cb: any) => (typeof cb === 'function' ? cb(prisma) : Promise.all(cb)));
    const module = await Test.createTestingModule({
      providers: [
        DataCaptureService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: IntegrationSettingsService, useValue: { getGoogleMapsConfig: jest.fn().mockResolvedValue({ isEnabled: false, apiKey: null }) } },
        { provide: LeadService, useValue: {} },
      ],
    }).compile();
    service = module.get(DataCaptureService);
    repo = new LeadRepository(prisma);
  });

  const importOne = async (c: any, extra: any = {}) =>
    service.importToLeads(1, admin, { places: [candidate(c)], ...extra } as any);

  it('deleting a lead created from Data Capture marks only its record LEAD_DELETED and keeps captured data', async () => {
    await importOne(captures[0]);
    await importOne(captures[1]);
    const lead1 = captures[0].importedLeadId;
    expect(captures[0]).toMatchObject({ status: 'LEAD_CREATED', isImported: true });

    await repo.softDelete(1, lead1, { id: 1, name: 'Admin', role: 'ADMIN' });

    expect(captures[0]).toMatchObject({ status: 'LEAD_DELETED', isImported: false, importedLeadId: lead1, businessName: 'Biz 1', phone: '+91 98200 11000' });
    expect(captures[0].leadDeletedAt).toBeInstanceOf(Date);
    expect(captures[0].leadDeletedById).toBe(1);
    expect(captures[1].status).toBe('LEAD_CREATED'); // other import untouched
    expect(captures[2].status).toBe('CAPTURED');
    expect(audits.find((a) => a.action === 'LEAD_DELETED_SYNC')).toMatchObject({ entityId: '1', module: 'DATA_CAPTURE' });
  });

  it('deleting an unrelated lead (same phone/email, no FK link) changes no capture', async () => {
    await importOne(captures[0]);
    leads.push({ id: 900, customerId: 1, deletedAt: null, phone: captures[0].phone, email: captures[0].email });
    await repo.softDelete(1, 900);
    expect(captures[0].status).toBe('LEAD_CREATED');
    expect(audits).toHaveLength(0);
  });

  it('bulk delete syncs every linked capture', async () => {
    await importOne(captures[0]); await importOne(captures[1]);
    await repo.bulkSoftDelete([captures[0].importedLeadId, captures[1].importedLeadId], 1);
    expect(captures.map((c) => c.status)).toEqual(['LEAD_DELETED', 'LEAD_DELETED', 'CAPTURED']);
  });

  it('a LEAD_DELETED record cannot be imported silently or re-imported by a non-admin', async () => {
    await importOne(captures[0]);
    await repo.softDelete(1, captures[0].importedLeadId);
    await expect(importOne(captures[0])).rejects.toBeInstanceOf(BadRequestException);
    expect(leads.filter((l) => !l.deletedAt)).toHaveLength(0);
    await expect(service.importToLeads(1, { id: 1, customerId: 1, role: 'EMPLOYEE' }, { places: [candidate(captures[0])], reimport: true } as any))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('Import Again creates one new linked lead, keeps history, and a second attempt is rejected', async () => {
    await importOne(captures[0]);
    const oldLead = captures[0].importedLeadId;
    await repo.softDelete(1, oldLead);

    const res: any = await importOne(captures[0], { reimport: true });
    expect(res.imported).toBe(1);
    const active = leads.filter((l) => !l.deletedAt);
    expect(active).toHaveLength(1);
    expect(captures[0]).toMatchObject({ status: 'LEAD_CREATED', isImported: true, importedLeadId: active[0].id });
    expect(captures[0].importedLeadId).not.toBe(oldLead);
    expect(captures[0].previousLeadIds).toEqual([expect.objectContaining({ leadId: oldLead })]);
    expect(captures[0].leadDeletedAt).toBeInstanceOf(Date); // deletion history preserved

    // accidental second Import Again: record is no longer LEAD_DELETED -> no extra lead
    await expect(importOne(captures[0], { reimport: true })).rejects.toBeTruthy();
    expect(leads.filter((l) => !l.deletedAt)).toHaveLength(1);
  });

  describe('reconcileDeletedLeadStatuses', () => {
    beforeEach(() => {
      leads.push(
        { id: 11, customerId: 1, deletedAt: new Date('2026-01-01') },   // soft-deleted
        { id: 12, customerId: 1, deletedAt: null },                      // alive
      );
      captures = [
        place(1, { status: 'LEAD_CREATED', isImported: true, importedLeadId: 11 }),
        place(2, { status: 'LEAD_CREATED', isImported: true, importedLeadId: 12 }),
        place(3, { status: 'LEAD_CREATED', isImported: true, importedLeadId: 999 }), // lead row gone
        place(4, { status: 'CAPTURED' }),
        place(5, { status: 'LEAD_CREATED', isImported: true, importedLeadId: 12, businessName: 'Same name/phone as deleted' }),
      ];
    });

    it('dry run reports only genuinely deleted/missing links and changes nothing', async () => {
      const res: any = await service.reconcileDeletedLeadStatuses(1, admin);
      expect(res.dryRun).toBe(true);
      expect(res.records.map((r: any) => r.captureId).sort()).toEqual([1, 3]);
      expect(captures.every((c) => c.status !== 'LEAD_DELETED')).toBe(true);
    });

    it('apply marks exactly those records, with audit rows; others unchanged', async () => {
      const res: any = await service.reconcileDeletedLeadStatuses(1, admin, { dryRun: false });
      expect(res.updated).toBe(2);
      expect(captures.map((c) => c.status)).toEqual(['LEAD_DELETED', 'LEAD_CREATED', 'LEAD_DELETED', 'CAPTURED', 'LEAD_CREATED']);
      expect(captures[0].leadDeletedAt).toEqual(new Date('2026-01-01'));
      expect(audits.filter((a) => a.action === 'LEAD_DELETED_SYNC')).toHaveLength(2);
    });

    it('is Admin only', async () => {
      await expect(service.reconcileDeletedLeadStatuses(1, { id: 5, role: 'EMPLOYEE' })).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
