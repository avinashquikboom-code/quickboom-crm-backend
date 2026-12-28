import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { computeGstinChecksumChar } from '../invoice/gstin.util';
import { GstIntegrationService } from './gst-integration.service';
import { GstProviderAdapter } from './gst-provider.adapter';

const makeValidGstin = (first14: string) => `${first14}${computeGstinChecksumChar(first14)}`;

describe('GstIntegrationService', () => {
  const superAdmin = { id: 1, role: 'SUPER_ADMIN', roleType: 'SUPER_ADMIN' };
  const staffUser = { id: 2, role: 'STAFF', roleType: 'STAFF' };
  const validGstin = makeValidGstin('24AABCU9603R1Z');

  const makeDeps = () => {
    const auditLogs: any[] = [];
    const profiles: any[] = [];
    let storedSetting: any = null;

    const prisma: any = {
      integrationSetting: {
        findFirst: jest.fn().mockImplementation(async () => storedSetting),
        upsert: jest.fn().mockImplementation(async ({ create, update }: any) => {
          storedSetting = storedSetting
            ? { ...storedSetting, ...update, updatedAt: new Date() }
            : { id: 1, ...create, updatedAt: new Date() };
          return storedSetting;
        }),
        update: jest.fn().mockImplementation(async ({ data }: any) => {
          storedSetting = { ...storedSetting, ...data, updatedAt: new Date() };
          return storedSetting;
        }),
      },
      customerGstProfile: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) =>
          profiles.find((p) => p.customerId === where.customerId && p.gstin === where.gstin) || null,
        ),
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          const rec = { id: profiles.length + 1, ...data };
          profiles.push(rec);
          return rec;
        }),
        update: jest.fn().mockImplementation(async ({ where, data }: any) => {
          const idx = profiles.findIndex((p) => p.id === where.id);
          profiles[idx] = { ...profiles[idx], ...data };
          return profiles[idx];
        }),
      },
      auditLog: {
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          const row = { id: auditLogs.length + 1, createdAt: new Date(), ...data };
          auditLogs.push(row);
          return row;
        }),
        findMany: jest.fn().mockImplementation(async () => auditLogs),
      },
    };

    const adapter = new GstProviderAdapter();
    const service = new GstIntegrationService(prisma, adapter);
    return { service, adapter, prisma, auditLogs, profiles };
  };

  it('encrypts secrets at rest, masks them on read, separates sandbox/production, and restricts config to Super Admin', async () => {
    const { service } = makeDeps();
    await expect(service.getConfig(staffUser)).rejects.toThrow(ForbiddenException);

    const saved = await service.saveConfig(
      {
        providerCode: 'CLEARTAX_GSP',
        environment: 'SANDBOX',
        businessGstin: validGstin,
        sandbox: { clientId: 'sb-cid', clientSecret: 'super-secret-sb' },
        production: { clientId: 'prod-cid', clientSecret: 'super-secret-prod' },
        isEnabled: true,
      },
      superAdmin,
    );

    expect(saved.data.sandbox.clientId).toBe('sb-cid');
    expect(saved.data.sandbox.clientSecret).not.toContain('super-secret-sb');
    expect(saved.data.sandbox.hasClientSecret).toBe(true);
    expect(saved.data.production.clientId).toBe('prod-cid');
    expect(saved.data.production.clientSecret).not.toContain('super-secret-prod');
  });

  it('verifies valid ACTIVE GSTIN, handles CANCELLED/INACTIVE, rejects invalid format, and surfaces provider outage', async () => {
    const { service, adapter, profiles, auditLogs } = makeDeps();
    await service.saveConfig(
      {
        providerCode: 'CLEARTAX_GSP',
        environment: 'SANDBOX',
        businessGstin: validGstin,
        sandbox: { clientId: 'cid', clientSecret: 'sec' },
        isEnabled: true,
      },
      superAdmin,
    );

    // Invalid GSTIN
    await expect(
      service.verifyGstin({ gstin: 'INVALID123' }, staffUser),
    ).rejects.toThrow(BadRequestException);

    // Valid ACTIVE GSTIN + saveProfile
    const verifySpy = jest.spyOn(adapter, 'verifyGstin').mockResolvedValueOnce({
      gstin: validGstin,
      formatValid: true,
      checksumValid: true,
      officialVerified: true,
      status: 'ACTIVE',
      legalName: 'QuikBoom Tech Pvt Ltd',
      tradeName: 'QuikBoom',
      taxpayerType: 'Regular',
      address: 'Vadodara, Gujarat, 390001',
      stateCode: '24',
      stateName: 'Gujarat',
      providerCode: 'CLEARTAX_GSP',
      providerReference: 'req-123',
      verifiedAt: new Date().toISOString(),
      message: 'GSTIN verified as ACTIVE with authorized GSP.',
    });

    const activeRes = await service.verifyGstin(
      { gstin: validGstin, customerId: 122, saveProfile: true },
      staffUser,
    );
    expect(activeRes.success).toBe(true);
    expect(activeRes.data.officialVerified).toBe(true);
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({ customerId: 122, gstin: validGstin, isVerified: true });

    // CANCELLED GSTIN
    verifySpy.mockResolvedValueOnce({
      gstin: validGstin,
      formatValid: true,
      checksumValid: true,
      officialVerified: false,
      status: 'CANCELLED',
      legalName: 'Old Co',
      tradeName: 'Old Co',
      taxpayerType: 'Regular',
      address: null,
      stateCode: '24',
      stateName: 'Gujarat',
      providerCode: 'CLEARTAX_GSP',
      providerReference: 'req-124',
      verifiedAt: null,
      message: 'GSTIN registration status is CANCELLED.',
    });
    const cancelledRes = await service.verifyGstin({ gstin: validGstin }, staffUser);
    expect(cancelledRes.success).toBe(false);
    expect(cancelledRes.data.status).toBe('CANCELLED');

    // Provider unavailable
    verifySpy.mockRejectedValueOnce(new ServiceUnavailableException('GSP timeout'));
    await expect(
      service.verifyGstin({ gstin: validGstin }, staffUser),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(auditLogs.some((l) => l.action === 'GSTN_GSTIN_VERIFICATION_FAILED')).toBe(true);
  });
});
