import * as crypto from 'crypto';
import { ServiceUnavailableException, BadRequestException } from '@nestjs/common';
import {
  APPLE_TRANSACTION_ID_NOT_FOUND,
  AppStoreApiCredentials,
  AppStoreFetch,
  createAppStoreApiToken,
  fetchAppStoreTransactionInfo,
} from './app-store-server-api';

const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const CREDS: AppStoreApiCredentials = {
  issuerId: '57246542-96fe-1a63-e053-0824d011072a',
  keyId: 'ABC123DEFG',
  bundleId: 'com.qbsuite.qbCustomer',
  privateKeyPem: PEM,
};

function response(status: number, body: unknown) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

describe('createAppStoreApiToken', () => {
  it('builds an ES256 JWT with the App Store Connect claims and a verifiable signature', () => {
    const token = createAppStoreApiToken(CREDS, 1_700_000_000);
    const [h, p, s] = token.split('.');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));

    expect(header).toEqual({ alg: 'ES256', kid: CREDS.keyId, typ: 'JWT' });
    expect(payload).toEqual({
      iss: CREDS.issuerId,
      iat: 1_700_000_000,
      exp: 1_700_000_000 + 20 * 60,
      aud: 'appstoreconnect-v1',
      bid: CREDS.bundleId,
    });

    const publicKey = crypto.createPublicKey(privateKey);
    const valid = crypto.verify(
      'sha256',
      Buffer.from(`${h}.${p}`),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(s, 'base64url'),
    );
    expect(valid).toBe(true);
  });
});

describe('fetchAppStoreTransactionInfo', () => {
  const noSleep = async () => undefined;

  it('calls the environment host with a bearer token and returns signedTransactionInfo', async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    const fetchImpl: AppStoreFetch = async (url, init) => {
      calls.push({ url, auth: init.headers.Authorization });
      return response(200, { signedTransactionInfo: 'a.b.c' });
    };

    const jws = await fetchAppStoreTransactionInfo({
      transactionId: '2000000123456789',
      environment: 'SANDBOX',
      credentials: CREDS,
      fetchImpl,
      sleep: noSleep,
    });

    expect(jws).toBe('a.b.c');
    expect(calls[0].url).toBe('https://api.storekit-sandbox.itunes.apple.com/inApps/v1/transactions/2000000123456789');
    expect(calls[0].auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it('retries the "transaction not found" response that Apple returns right after a purchase', async () => {
    let attempts = 0;
    const fetchImpl: AppStoreFetch = async () => {
      attempts += 1;
      if (attempts < 3) return response(404, { errorCode: APPLE_TRANSACTION_ID_NOT_FOUND });
      return response(200, { signedTransactionInfo: 'x.y.z' });
    };

    const jws = await fetchAppStoreTransactionInfo({
      transactionId: 'tx',
      environment: 'PRODUCTION',
      credentials: CREDS,
      fetchImpl,
      sleep: noSleep,
    });

    expect(jws).toBe('x.y.z');
    expect(attempts).toBe(3);
  });

  it('rejects with a clear message when the store credentials are refused', async () => {
    const fetchImpl: AppStoreFetch = async () => response(401, { errorCode: 4010000 });

    await expect(
      fetchAppStoreTransactionInfo({ transactionId: 'tx', environment: 'PRODUCTION', credentials: CREDS, fetchImpl, sleep: noSleep }),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('rejects a transaction Apple does not know about, without leaking Apple details', async () => {
    const fetchImpl: AppStoreFetch = async () => response(404, { errorCode: APPLE_TRANSACTION_ID_NOT_FOUND });

    await expect(
      fetchAppStoreTransactionInfo({
        transactionId: 'tx',
        environment: 'PRODUCTION',
        credentials: CREDS,
        fetchImpl,
        sleep: noSleep,
        retryDelaysMs: [],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('treats a network failure as a temporary outage', async () => {
    const fetchImpl: AppStoreFetch = async () => {
      throw new Error('ECONNRESET');
    };

    await expect(
      fetchAppStoreTransactionInfo({
        transactionId: 'tx',
        environment: 'PRODUCTION',
        credentials: CREDS,
        fetchImpl,
        sleep: noSleep,
        retryDelaysMs: [],
      }),
    ).rejects.toThrow(ServiceUnavailableException);
  });
});
