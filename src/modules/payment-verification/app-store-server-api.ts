import * as crypto from 'crypto';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';

/**
 * Minimal client for the App Store Server API (Get Transaction Info).
 * Authenticates with an ES256 JWT signed by the App Store Connect .p8 key.
 * https://developer.apple.com/documentation/appstoreserverapi
 */

export const APP_STORE_SERVER_HOSTS = {
  PRODUCTION: 'https://api.storekit.itunes.apple.com',
  SANDBOX: 'https://api.storekit-sandbox.itunes.apple.com',
} as const;

export type AppStoreEnvironment = keyof typeof APP_STORE_SERVER_HOSTS;

export interface AppStoreApiCredentials {
  issuerId: string;
  keyId: string;
  bundleId: string;
  privateKeyPem: string;
}

/** Apple error code for "transaction id not found" (common right after a purchase). */
export const APPLE_TRANSACTION_ID_NOT_FOUND = 4040010;

const TOKEN_TTL_SECONDS = 20 * 60; // Apple allows at most 60 minutes.
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_DELAYS_MS = [1500, 3000];

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function createAppStoreApiToken(
  credentials: AppStoreApiCredentials,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const header = { alg: 'ES256', kid: credentials.keyId, typ: 'JWT' };
  const payload = {
    iss: credentials.issuerId,
    iat: nowSeconds,
    exp: nowSeconds + TOKEN_TTL_SECONDS,
    aud: 'appstoreconnect-v1',
    bid: credentials.bundleId,
  };
  const signingInput = `${base64UrlJson(header)}.${base64UrlJson(payload)}`;
  // dsaEncoding 'ieee-p1363' gives the raw r||s signature that JWT ES256 requires.
  const signature = crypto.sign('sha256', Buffer.from(signingInput), {
    key: credentials.privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${signature.toString('base64url')}`;
}

export interface AppStoreHttpResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type AppStoreFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal?: AbortSignal },
) => Promise<AppStoreHttpResponse>;

export interface FetchAppStoreTransactionOptions {
  transactionId: string;
  environment: AppStoreEnvironment;
  credentials: AppStoreApiCredentials;
  fetchImpl?: AppStoreFetch;
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Returns the `signedTransactionInfo` JWS Apple has on record for the transaction.
 * Throws HTTP-mapped exceptions with messages that are safe to show to the app user.
 */
export async function fetchAppStoreTransactionInfo(options: FetchAppStoreTransactionOptions): Promise<string> {
  const fetchImpl: AppStoreFetch = options.fetchImpl ?? (globalThis.fetch as unknown as AppStoreFetch);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const url = `${APP_STORE_SERVER_HOSTS[options.environment]}/inApps/v1/transactions/${encodeURIComponent(options.transactionId)}`;

  for (let attempt = 0; ; attempt++) {
    const canRetry = attempt < delays.length;
    let response: AppStoreHttpResponse;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${createAppStoreApiToken(options.credentials)}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      if (canRetry) {
        await sleep(delays[attempt]);
        continue;
      }
      throw new ServiceUnavailableException('Could not reach the App Store Server API. Please try again.');
    }

    const raw = await response.text();

    if (response.ok) {
      let body: { signedTransactionInfo?: string } = {};
      try {
        body = JSON.parse(raw);
      } catch {
        body = {};
      }
      if (!body.signedTransactionInfo) {
        throw new ServiceUnavailableException('App Store Server API returned no transaction data.');
      }
      return body.signedTransactionInfo;
    }

    let appleErrorCode: number | undefined;
    try {
      appleErrorCode = JSON.parse(raw)?.errorCode;
    } catch {
      appleErrorCode = undefined;
    }

    if (response.status === 404 && appleErrorCode === APPLE_TRANSACTION_ID_NOT_FOUND && canRetry) {
      // Apple can take a few seconds to index a brand-new purchase.
      await sleep(delays[attempt]);
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      throw new ServiceUnavailableException(
        'App Store credentials were rejected. Check the Issuer ID, Key ID and .p8 key in Payment Verification settings.',
      );
    }
    if (response.status === 404) {
      throw new BadRequestException('Apple could not find this transaction. The purchase was not verified.');
    }
    if (response.status === 400) {
      throw new BadRequestException('Apple rejected the transaction ID. The purchase was not verified.');
    }
    if ((response.status === 429 || response.status >= 500) && canRetry) {
      await sleep(delays[attempt]);
      continue;
    }
    throw new ServiceUnavailableException(`App Store Server API error (HTTP ${response.status}). Please try again.`);
  }
}
