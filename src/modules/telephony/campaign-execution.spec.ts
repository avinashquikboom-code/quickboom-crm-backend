import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { CallCampaignStatus } from '@prisma/client';
import { CampaignExecutionService } from './campaign-execution.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AsteriskAriClient } from './asterisk-ari.client';
import { TelephonyGateway } from './telephony.gateway';

describe('CampaignExecutionService (Auto IVR & Auto Dialer)', () => {
  let service: CampaignExecutionService;
  let campaigns: any[];
  let recipients: any[];
  let jobs: any[];
  let suppressions: any[];
  let nextId: number;

  const superAdmin = { id: 1, role: 'SUPER_ADMIN', firstName: 'Root', lastName: 'Admin' };

  beforeEach(async () => {
    campaigns = [];
    recipients = [];
    jobs = [];
    suppressions = [{ normalizedPhone: '9999900000', reason: 'OPT_OUT' }];
    nextId = 1;

    const prismaMock: any = {
      callCampaign: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: nextId++, createdAt: new Date(), updatedAt: new Date(), ...data };
          campaigns.push(row);
          return row;
        }),
        findFirst: jest.fn(async ({ where }: any) => campaigns.find((c) => c.id === where.id) || null),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = campaigns.findIndex((c) => c.id === where.id);
          campaigns[idx] = { ...campaigns[idx], ...data };
          return campaigns[idx];
        }),
      },
      callCampaignRecipient: {
        findMany: jest.fn(async ({ where }: any) => recipients.filter((r) => r.campaignId === where.campaignId)),
        createMany: jest.fn(async ({ data }: any) => {
          data.forEach((d: any) => recipients.push({ id: nextId++, ...d }));
          return { count: data.length };
        }),
        count: jest.fn(async ({ where }: any) =>
          recipients.filter((r) => r.campaignId === where.campaignId && (!where.status || r.status === where.status)).length,
        ),
        updateMany: jest.fn(async () => ({ count: 0 })),
      },
      campaignImportJob: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: nextId++, ...data };
          jobs.push(row);
          return row;
        }),
        findFirst: jest.fn(async ({ where }: any) => jobs.find((j) => j.id === where.id) || null),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = jobs.findIndex((j) => j.id === where.id);
          jobs[idx] = { ...jobs[idx], ...data };
          return jobs[idx];
        }),
      },
      campaignSuppressionEntry: {
        findMany: jest.fn(async () => suppressions),
      },
      campaignExecutionLog: { create: jest.fn(async () => ({})) },
      sipTrunk: { findFirst: jest.fn(async () => ({ id: 1, isActive: true })) },
      employeeExtension: { count: jest.fn(async () => 0) },
      lead: {
        findMany: jest.fn(async () => [
          { id: 11, firstName: 'Aarav', lastName: 'Patel', companyName: 'Aarav Co', phone: '+91 9876543210', email: 'a@example.com' },
        ]),
      },
      customer: { findMany: jest.fn(async () => []) },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CampaignExecutionService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: AsteriskAriClient, useValue: { originateCall: jest.fn() } },
        { provide: TelephonyGateway, useValue: { emitCallUpdate: jest.fn() } },
      ],
    }).compile();

    service = module.get(CampaignExecutionService);
  });

  it('rejects PREDICTIVE dialing strategy and enforces employee availability for AUTO_DIALER', async () => {
    await expect(
      service.createCampaign(superAdmin, {
        name: 'Bad Dialer',
        campaignType: 'AUTO_DIALER',
        dialingStrategy: 'PREDICTIVE',
      }),
    ).rejects.toThrow(BadRequestException);

    const dialer = await service.createCampaign(superAdmin, {
      name: 'Sales Dialer',
      campaignType: 'AUTO_DIALER',
      dialingStrategy: 'PROGRESSIVE',
      consentVerified: true,
      dltVoiceApproved: true,
    });

    // No ONLINE employees -> must block start
    await expect(service.startOrControlCampaign(superAdmin, dialer.id, 'start')).rejects.toThrow(/ONLINE employee/);
  });

  it('parses CSV import, detects duplicates/invalid/DNC numbers, and confirms valid contacts', async () => {
    const camp = await service.createCampaign(superAdmin, {
      name: 'IVR Welcome',
      campaignType: 'AUTO_IVR',
      consentVerified: true,
      dltVoiceApproved: true,
    });

    const csv = [
      'Name,Phone,Email,Company',
      'Riya Shah,9876543211,riya@example.com,Riya Store',
      'Duplicate Riya,+91 9876543211,riya2@example.com,Riya Store',
      'Bad Phone,12345,bad@example.com,Bad Co',
      'Suppressed DNC,9999900000,dnc@example.com,DNC Co',
    ].join('\n');

    const job = await service.previewImport(superAdmin, camp.id, {
      originalname: 'contacts.csv',
      buffer: Buffer.from(csv, 'utf8'),
    } as any);

    expect(job.totalRows).toBe(4);
    expect(job.validRows).toBe(1);
    expect(job.duplicateRows).toBe(1);
    expect(job.rejectedRows).toBe(2); // 1 invalid + 1 suppressed DNC

    const confirmed = await service.confirmImport(superAdmin, camp.id, job.id, { consentConfirmed: true });
    expect(confirmed.importedCount).toBe(1);
    expect(recipients).toHaveLength(1);
    expect(recipients[0].normalizedPhone).toBe('9876543211');

    // Start, Pause, Resume, Stop lifecycle
    const started = await service.startOrControlCampaign(superAdmin, camp.id, 'start');
    expect(started.status).toBe(CallCampaignStatus.RUNNING);
    const paused = await service.startOrControlCampaign(superAdmin, camp.id, 'pause');
    expect(paused.status).toBe(CallCampaignStatus.PAUSED);
    const stopped = await service.startOrControlCampaign(superAdmin, camp.id, 'stop');
    expect(stopped.status).toBe(CallCampaignStatus.STOPPED);
  });

  it('adds CRM leads without duplicating existing numbers', async () => {
    const camp = await service.createCampaign(superAdmin, { name: 'CRM Sync' });
    const res1 = await service.addCrmContacts(superAdmin, camp.id, { leadIds: [11], consentConfirmed: true });
    expect(res1.addedCount).toBe(1);

    const res2 = await service.addCrmContacts(superAdmin, camp.id, { leadIds: [11], consentConfirmed: true });
    expect(res2.addedCount).toBe(0);
    expect(res2.skippedDuplicate).toBe(1);
  });
});
