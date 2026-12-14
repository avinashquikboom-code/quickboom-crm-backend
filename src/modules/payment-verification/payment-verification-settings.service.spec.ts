import * as crypto from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { PaymentVerificationSettingsService } from './payment-verification-settings.service';

/** In-memory stand-in for the one singleton row + the bits of Prisma the service uses. */
function createPrismaMock() {
  let row: Record<string, any> | null = null;
  const auditCreate = jest.fn(async () => ({}));
  const prisma = {
    paymentVerificationSetting: {
      findUnique: jest.fn(async () => (row ? { ...row } : null)),
      upsert: jest.fn(async ({ create, update }: any) => {
        row = row
          ? { ...row, ...update, updatedAt: new Date('2026-12-14T10:00:00Z') }
          : { id: 1, restrictInvalidPayments: false, appStoreEnvironment: 'PRODUCTION', updatedAt: new Date('2026-12-14T10:00:00Z'), ...create };
        return { ...row };
      }),
    },
    user: { findUnique: jest.fn(async () => ({ email: 'superadmin@example.com' })) },
    auditLog: { create: auditCreate },
  };
  return { prisma, auditCreate, getRow: () => row };
}

const { privateKey: ecKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const P8 = ecKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const { privateKey: rsaKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const RSA_PEM = rsaKey.export({ type: 'pkcs8', format: 'pem' }).toString();

describe('PaymentVerificationSettingsService', () => {
  let mock: ReturnType<typeof createPrismaMock>;
  let service: PaymentVerificationSettingsService;

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = 'test-encryption-key-for-payment-verification';
    mock = createPrismaMock();
    service = new PaymentVerificationSettingsService(mock.prisma as any);
  });

  it('defaults the switch to OFF and reports nothing configured', async () => {
    const view = await service.getPublicView();
    expect(view.restrictInvalidPayments).toBe(false);
    expect(view.appStore.privateKeyConfigured).toBe(false);

    const policy = await service.getVerificationPolicy();
    expect(policy.restrictInvalidPayments).toBe(false);
    expect(policy.appStore).toBeNull();
  });

  it('stores the .p8 key encrypted and never returns it', async () => {
    const view = await service.update({ appStore: { privateKeyPem: P8, keyId: 'ABC123DEFG' } }, 7);

    expect(view.appStore.privateKeyConfigured).toBe(true);
    expect(view.appStore.keyId).toBe('ABC123DEFG');
    expect(JSON.stringify(view)).not.toContain('PRIVATE KEY');
    expect(mock.getRow()!.appStorePrivateKeyEncrypted).toBeTruthy();
    expect(mock.getRow()!.appStorePrivateKeyEncrypted).not.toContain('PRIVATE KEY');
  });

  it('rejects a non-EC key and a non-PKCS#8 file', async () => {
    await expect(service.update({ appStore: { privateKeyPem: RSA_PEM } }, 1)).rejects.toThrow(BadRequestException);
    await expect(service.update({ appStore: { privateKeyPem: 'not a key' } }, 1)).rejects.toThrow(BadRequestException);
  });

  it('refuses to turn restriction ON until the App Store credentials are complete', async () => {
    await expect(service.update({ restrictInvalidPayments: true }, 7)).rejects.toThrow(BadRequestException);
    await expect(
      service.update({ restrictInvalidPayments: true, appStore: { issuerId: '57246542-96fe-1a63-e053-0824d011072a', keyId: 'ABC123DEFG' } }, 7),
    ).rejects.toThrow(BadRequestException);
  });

  it('turns restriction ON once credentials are present, and the policy carries decrypted credentials for the verifier only', async () => {
    await service.update(
      {
        appStore: {
          bundleId: 'com.qbsuite.qbCustomer',
          environment: 'SANDBOX',
          issuerId: '57246542-96fe-1a63-e053-0824d011072a',
          keyId: 'ABC123DEFG',
          privateKeyPem: P8,
        },
      },
      7,
    );
    const view = await service.update({ restrictInvalidPayments: true }, 7);
    expect(view.restrictInvalidPayments).toBe(true);

    const policy = await service.getVerificationPolicy();
    expect(policy.restrictInvalidPayments).toBe(true);
    expect(policy.environment).toBe('SANDBOX');
    expect(policy.appStore?.privateKeyPem).toContain('PRIVATE KEY');
  });

  it('clears the stored key when an empty string is sent', async () => {
    await service.update({ appStore: { privateKeyPem: P8 } }, 7);
    const view = await service.update({ appStore: { privateKeyPem: '' } }, 7);
    expect(view.appStore.privateKeyConfigured).toBe(false);
  });

  it('writes an audit entry that lists field names only, never secret values', async () => {
    await service.update({ appStore: { privateKeyPem: P8 }, restrictInvalidPayments: false }, 7);
    expect(mock.auditCreate).toHaveBeenCalledTimes(1);
    const { data } = (mock.auditCreate.mock.calls[0] as any[])[0];
    expect(data.details.changedFields).toEqual(expect.arrayContaining(['appStore.privateKey']));
    expect(JSON.stringify(data)).not.toContain('PRIVATE KEY');
  });
});
