import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { CallLifecycleStatus } from '@prisma/client';
import { TelephonyService } from './telephony.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AsteriskAriClient } from './asterisk-ari.client';
import { TelephonyGateway } from './telephony.gateway';
import {
  decryptTelephonySecret,
  encryptTelephonySecret,
  normalizePhoneDigits,
} from './telephony.crypto';

describe('TelephonyService (Asterisk IVR & SIP)', () => {
  let service: TelephonyService;
  let trunks: any[];
  let calls: any[];
  let events: any[];
  let campaigns: any[];
  let nextId: number;

  const superAdmin = { id: 1, role: 'SUPER_ADMIN', firstName: 'Root', lastName: 'Admin' };

  beforeEach(async () => {
    trunks = [];
    calls = [];
    events = [];
    campaigns = [];
    nextId = 1;

    const prismaMock: any = {
      sipTrunk: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: nextId++, ...data };
          trunks.push(row);
          return row;
        }),
        findMany: jest.fn(async () => trunks),
        findFirst: jest.fn(async () => trunks.find((t) => t.isActive) || null),
      },
      callRecord: {
        findFirst: jest.fn(async ({ where }: any) =>
          calls.find((c) => where?.OR?.some((o: any) => o.callUuid === c.callUuid)) || null,
        ),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: nextId++, ...data };
          calls.push(row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = calls.findIndex((c) => c.id === where.id);
          calls[idx] = { ...calls[idx], ...data };
          return calls[idx];
        }),
      },
      callEvent: {
        findUnique: jest.fn(async ({ where }: any) => events.find((e) => e.eventKey === where.eventKey) || null),
        create: jest.fn(async ({ data }: any) => {
          events.push(data);
          return data;
        }),
      },
      customer: {
        findFirst: jest.fn(async () => ({ id: 44, name: 'Matched Customer', assignedEmployeeId: 9 })),
      },
      lead: {
        findFirst: jest.fn(async () => null),
      },
      callCampaign: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: nextId++, ...data };
          campaigns.push(row);
          return row;
        }),
        findUnique: jest.fn(async ({ where }: any) => campaigns.find((c) => c.id === where.id) || null),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = campaigns.findIndex((c) => c.id === where.id);
          campaigns[idx] = { ...campaigns[idx], ...data };
          return campaigns[idx];
        }),
      },
      callAuditLog: { create: jest.fn(async () => ({})) },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TelephonyService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: AsteriskAriClient, useValue: { ping: jest.fn(async () => ({ reachable: false, error: 'Not deployed' })), originateCall: jest.fn() } },
        { provide: TelephonyGateway, useValue: { emitCallUpdate: jest.fn(), emitIncomingCall: jest.fn() } },
      ],
    }).compile();

    service = module.get(TelephonyService);
  });

  it('encrypts SIP trunk passwords and never exposes them in API responses', async () => {
    const saved = await service.saveSipTrunk(superAdmin, {
      providerName: 'Tata Tele SIP',
      sipServer: 'sip.example.in',
      businessNumber: '+912240001234',
      sipUsername: 'trunk_user',
      sipPassword: 'SuperSecretSipPassword',
    });

    expect((saved as any).sipPasswordEncrypted).toBeUndefined();
    expect(saved.hasPassword).toBe(true);
    expect(saved.sipPasswordMasked).toBe('••••••••••••');
    expect(decryptTelephonySecret(trunks[0].sipPasswordEncrypted)).toBe('SuperSecretSipPassword');
    expect(normalizePhoneDigits('+91 98765-43210')).toBe('9876543210');
  });

  it('rejects broken or incomplete IVR flows before publishing', () => {
    expect(() => service.validateIvrGraph([], [])).toThrow(BadRequestException);
    expect(() =>
      service.validateIvrGraph(
        [{ id: 'n1', type: 'KEYPAD_INPUT', label: 'Main Menu' }],
        [],
      ),
    ).toThrow(BadRequestException);
  });

  it('processes ARI events idempotently and matches CRM customer without creating duplicates', async () => {
    const res1 = await service.handleAriEvent('evt-1', {
      callUuid: 'call-abc',
      channelId: 'chan-1',
      fromNumber: '+919876543210',
      toNumber: '+912240001234',
      status: CallLifecycleStatus.RINGING,
    });
    expect(res1.processed).toBe(true);
    expect(res1.call?.customerId).toBe(44);
    expect(res1.call?.callerName).toBe('Matched Customer');

    const dup = await service.handleAriEvent('evt-1', {
      callUuid: 'call-abc',
      status: CallLifecycleStatus.ANSWERED,
    });
    expect(dup.deduplicated).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('blocks automated outbound campaigns without TRAI consent & DLT voice approval', async () => {
    const camp = await service.createCampaign(superAdmin, {
      name: 'Renewal Reminder',
      consentVerified: false,
      dltVoiceApproved: false,
    });
    await expect(service.updateCampaignStatus(superAdmin, camp.id, 'start')).rejects.toThrow(BadRequestException);
    await expect(service.listSipTrunks({ id: 99, role: 'EMPLOYEE' })).rejects.toThrow(ForbiddenException);
  });
});
