import axios from 'axios';
import { GstinApiHttpError, GstinApiService } from './gstinapi.service';
import { encryptSecret } from '../../common/utils/crypto.util';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('GstinApiService', () => {
  let service: GstinApiService;
  let prismaMock: any;

  const superAdmin = { id: 1, role: 'SUPER_ADMIN', name: 'Super Admin', email: 'admin@quickboom.com' };
  const posUser = { id: 2, role: 'STAFF', name: 'POS Cashier', email: 'pos@quickboom.com' };

  const sandboxRecord = () => ({
    id: 10,
    provider: 'GSTINAPI',
    environment: 'SANDBOX',
    isEnabled: true,
    credentials: {
      sandbox: {
        apiKey: encryptSecret('gstinapi_test_secret_123456'),
      },
    },
    config: {
      cacheTtlHours: 24,
      totalLookups: 0,
    },
    updatedAt: new Date(),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    prismaMock = {
      integrationSetting: {
        findFirst: jest.fn().mockResolvedValue(sandboxRecord()),
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({}),
      },
      customerGstProfile: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 99 }),
        update: jest.fn().mockResolvedValue({ id: 99 }),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    service = new GstinApiService(prismaMock);
    jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);
  });

  it('masks API key in getConfig and never exposes plaintext secret', async () => {
    const res = await service.getConfig(superAdmin);
    expect(res.success).toBe(true);
    expect(res.data.hasApiKey).toBe(true);
    expect(res.data.apiKeyMasked).not.toContain('gstinapi_test_secret_123456');
    expect(JSON.stringify(res)).not.toContain('gstinapi_test_secret_123456');
  });

  it('blocks malformed GSTIN locally without calling GSTINAPI or spending a credit', async () => {
    await expect(
      service.verifyGstinForPos({ gstin: 'INVALID123' }, posUser),
    ).rejects.toThrow(GstinApiHttpError);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it('verifies sandbox test GSTIN 00AAAAA0000A1ZT, caches result, and supports forceRefresh', async () => {
    mockedAxios.get.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: {
        gstin: '00AAAAA0000A1ZT',
        legal_name: 'SANDBOX TEST ENTERPRISES PVT LTD',
        trade_name: 'SANDBOX TEST',
        status: 'Active',
        taxpayer_type: 'Regular',
        registration_date: '01/07/2017',
        state_code: '00',
        address: '100 Sandbox Street, Test City',
        pincode: '110001',
        einvoice_status: 'Yes',
        credits_remaining: 99,
        response_ms: 42,
      },
    } as any);

    const first = await service.verifyGstinForPos(
      { gstin: '00aaaaa0000a1zt', customerId: 122, saveProfile: true },
      posUser,
    );
    expect(first.success).toBe(true);
    expect(first.data.officialVerified).toBe(true);
    expect(first.data.uiState).toBe('VERIFIED');
    expect(first.data.fromCache).toBe(false);
    expect(first.data.creditsRemaining).toBe(99);
    expect(prismaMock.customerGstProfile.create).toHaveBeenCalledTimes(1);

    // Second call uses cache (no extra axios call)
    const second = await service.verifyGstinForPos({ gstin: '00AAAAA0000A1ZT' }, posUser);
    expect(second.data.fromCache).toBe(true);
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);

    // Force refresh bypasses cache
    mockedAxios.get.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: {
        gstin: '00AAAAA0000A1ZT',
        legal_name: 'SANDBOX TEST ENTERPRISES PVT LTD',
        status: 'Active',
        credits_remaining: 98,
      },
    } as any);
    const refreshed = await service.verifyGstinForPos(
      { gstin: '00AAAAA0000A1ZT', forceRefresh: true },
      posUser,
    );
    expect(refreshed.data.fromCache).toBe(false);
    expect(refreshed.data.creditsRemaining).toBe(98);
    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
  });

  it('does not treat Cancelled GSTIN as officialVerified', async () => {
    mockedAxios.get.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: {
        gstin: '00AAAAA0000A1ZT',
        legal_name: 'OLD COMPANY',
        status: 'Cancelled',
        cancellation_date: '01/01/2025',
      },
    } as any);

    const res = await service.verifyGstinForPos(
      { gstin: '00AAAAA0000A1ZT', customerId: 122, saveProfile: true },
      posUser,
    );
    expect(res.success).toBe(false);
    expect(res.data.officialVerified).toBe(false);
    expect(res.data.uiState).toBe('CANCELLED');
    expect(prismaMock.customerGstProfile.create).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'API_KEY_INVALID'],
    [402, 'INSUFFICIENT_CREDITS'],
    [404, 'NOT_REGISTERED'],
  ])('maps HTTP %i to %s without retrying', async (httpStatus, expectedState) => {
    mockedAxios.get.mockResolvedValueOnce({
      status: httpStatus,
      headers: {},
      data: { message: `Error ${httpStatus}` },
    } as any);

    try {
      await service.verifyGstinForPos({ gstin: '00AAAAA0000A1ZT' }, posUser);
      fail('Expected GstinApiHttpError');
    } catch (err: any) {
      expect(err).toBeInstanceOf(GstinApiHttpError);
      expect(err.uiState).toBe(expectedState);
    }
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
  });

  it('retries 429 and 503 up to 3 attempts with exponential backoff', async () => {
    mockedAxios.get
      .mockResolvedValueOnce({ status: 429, headers: {}, data: {} } as any)
      .mockResolvedValueOnce({ status: 503, headers: {}, data: {} } as any)
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: { gstin: '00AAAAA0000A1ZT', status: 'Active', credits_remaining: 97 },
      } as any);

    const res = await service.verifyGstinForPos({ gstin: '00AAAAA0000A1ZT' }, posUser);
    expect(res.success).toBe(true);
    expect(mockedAxios.get).toHaveBeenCalledTimes(3);
  });

  it('preserves existing key when saving blank apiKey, validates HTTPS/timeout, and does not auto-mark CONNECTED', async () => {
    let stored = sandboxRecord();
    prismaMock.integrationSetting.findFirst.mockImplementation(async () => stored);
    prismaMock.integrationSetting.update.mockImplementation(async ({ data }: any) => {
      stored = { ...stored, ...data };
      return stored;
    });

    const saved = await service.saveConfig(
      { baseUrl: 'https://www.gstinapi.in', timeoutMs: 20000, apiKey: '', isEnabled: true },
      superAdmin,
    );
    expect(saved.data.hasApiKey).toBe(true);
    expect(saved.data.timeoutMs).toBe(20000);
    expect(saved.data.connectionStatus).toBe('CONFIGURED');
    expect(prismaMock.integrationSetting.update).toHaveBeenCalled();

    await expect(
      service.saveConfig({ baseUrl: 'http://insecure.gstinapi.in', timeoutMs: 15000 }, superAdmin),
    ).rejects.toThrow('HTTPS');

    await expect(
      service.saveConfig({ baseUrl: 'https://www.gstinapi.in', timeoutMs: 500 }, superAdmin),
    ).rejects.toThrow('Request Timeout');
  });

  it('blocks POS verification when integration is disabled', async () => {
    prismaMock.integrationSetting.findFirst.mockResolvedValueOnce({
      ...sandboxRecord(),
      isEnabled: false,
    });
    await expect(
      service.verifyGstinForPos({ gstin: '00AAAAA0000A1ZT' }, posUser),
    ).rejects.toThrow(GstinApiHttpError);
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });
});
