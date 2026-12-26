import axios from 'axios';
import type { Response } from 'express';
import { Test, TestingModule } from '@nestjs/testing';
import { DataCaptureService } from './data-capture.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import { IntegrationSettingsService } from '../integration-settings/integration-settings.service';
import { BadRequestException } from '@nestjs/common';

describe('DataCaptureService', () => {
  let service: DataCaptureService;
  let prisma: any;

  const mockPrisma = {
    dataCapturePlace: {
      count: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    dataCaptureJob: {
      count: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      aggregate: jest.fn(),
      create: jest.fn(),
    },
    lead: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    company: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    contact: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    customer: {
      findFirst: jest.fn().mockResolvedValue({ id: 1, name: 'QuikBoom Enterprise', isActive: true }),
    },
    $transaction: jest.fn(async (fn: any) => fn({
      leadImage: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
    })),
  };

  const mockConfigService = {
    get: jest.fn(),
  };

  const mockIntegrationSettingsService = {
    getGoogleMapsConfig: jest.fn().mockResolvedValue({ isEnabled: false, apiKey: null }),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DataCaptureService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: IntegrationSettingsService, useValue: mockIntegrationSettingsService },
      ],
    }).compile();

    service = module.get<DataCaptureService>(DataCaptureService);
    prisma = module.get<PrismaService>(PrismaService);
  });

  describe('getCustomerJobs ownership scope', () => {
    it('pages in the database with a default and a maximum page size', async () => {
      mockPrisma.dataCaptureJob.count.mockResolvedValue(120);
      mockPrisma.dataCaptureJob.findMany.mockResolvedValue([]);
      const admin = { id: 1, role: 'SUPER_ADMIN' };

      const first = await service.getCustomerJobs(7, admin);
      expect(mockPrisma.dataCaptureJob.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ skip: 0, take: 20 }));
      expect(first.pagination).toEqual({ page: 1, limit: 20, total: 120, totalPages: 6 });

      await service.getCustomerJobs(7, admin, { page: '3', limit: '5000' });
      expect(mockPrisma.dataCaptureJob.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ skip: 100, take: 50 }));
    });

    it('lists only the authenticated employee jobs within the requested tenant', async () => {
      mockPrisma.dataCaptureJob.findMany.mockResolvedValueOnce([]);

      await service.getCustomerJobs(7, { id: 42, customerId: 7, role: 'EMPLOYEE' });

      expect(mockPrisma.dataCaptureJob.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { customerId: 7, userId: 42 },
        orderBy: { createdAt: 'desc' },
      }));
    });

    it('rejects employee history lookup without an authenticated user id', async () => {
      await expect(service.getCustomerJobs(7, { role: 'EMPLOYEE' })).rejects.toThrow(
        'Authenticated user is required to view capture history.',
      );
      expect(mockPrisma.dataCaptureJob.findMany).not.toHaveBeenCalled();
    });
  });

  it('refreshes an expired stored Places photo and serves the new photo', async () => {
    const oldName = 'places/ChIJtest/photos/expired';
    const newName = 'places/ChIJtest/photos/current';
    mockPrisma.dataCapturePlace.findFirst.mockResolvedValueOnce({
      id: 1, googlePlaceId: 'ChIJtest', photos: [oldName],
    }).mockResolvedValueOnce({
      id: 1, googlePlaceId: 'ChIJtest', photos: [oldName],
    });
    mockIntegrationSettingsService.getGoogleMapsConfig.mockImplementationOnce(async () =>
      ({ isEnabled: true, apiKey: 'test-key' }),
    ).mockImplementationOnce(async () =>
      ({ isEnabled: true, apiKey: 'test-key' }),
    ).mockImplementationOnce(async () =>
      ({ isEnabled: true, apiKey: 'test-key' }),
    );
    const get = jest.spyOn(axios, 'get')
      .mockResolvedValueOnce({ status: 404, data: {} })
      .mockResolvedValueOnce({ status: 404, headers: {}, data: {} })
      .mockResolvedValueOnce({ status: 200, data: { photos: [{ name: newName }] } })
      .mockResolvedValueOnce({ status: 200, data: { photoUri: 'https://lh3.googleusercontent.com/real' } });
    const res = { setHeader: jest.fn(), redirect: jest.fn() };
    try {
      await service.proxyPlacePhoto('ChIJtest', 0, res as unknown as Response);
      expect(res.redirect).toHaveBeenCalledWith(302, 'https://lh3.googleusercontent.com/real');
      expect(mockPrisma.dataCapturePlace.update).toHaveBeenCalledWith({
        where: { id: 1 }, data: { photos: [newName] },
      });
    } finally {
      get.mockRestore();
    }
  });

  it('does not issue a stream fallback or fresh lookup during a media quota cooldown', async () => {
    mockIntegrationSettingsService.getGoogleMapsConfig.mockResolvedValueOnce({ isEnabled: true, apiKey: 'test-key' })
      .mockResolvedValueOnce({ isEnabled: true, apiKey: 'test-key' });
    const get = jest.spyOn(axios, 'get').mockResolvedValue({ status: 429, headers: { 'retry-after': '90' }, data: {} });
    const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
    try {
      await service.proxyPhoto('places/one/photos/first', 400, 400, res as unknown as Response);
      await service.proxyPhoto('places/two/photos/second', 400, 400, res as unknown as Response);
      expect(get).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(429);
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '90');
    } finally { get.mockRestore(); }
  });

  it('syncs new capture photos onto an imported lead after update', async () => {
    const leadId = 91;
    const url = 'https://cdn.example.test/uploads/new-photo.webp';
    const record = {
      id: 55,
      customerId: 1,
      businessName: 'Storefront',
      importedLeadId: leadId,
      photos: [],
      rawData: { capturedAt: '2026-11-12T10:00:00.000Z' },
    };
    mockPrisma.dataCapturePlace.findFirst.mockResolvedValueOnce(record);
    mockPrisma.dataCapturePlace.update.mockImplementationOnce(async ({ data }) => ({
      ...record,
      photos: data.photos,
      rawData: data.rawData,
    }));
    await service.updatePlace(1, 55, { photos: [url] });

    expect(mockPrisma.$transaction).toHaveBeenCalled();
  });

  it('backfills only explicitly edited contact fields to the linked same-tenant Lead', async () => {
    const record = {
      id: 56,
      customerId: 1,
      businessName: 'Storefront',
      googlePlaceId: 'ChIJtest',
      source: 'GOOGLE_PLACES',
      importedLeadId: 92,
      phone: null,
      email: null,
      website: null,
      rawData: {},
    };
    const leadUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    mockPrisma.dataCapturePlace.findFirst.mockResolvedValueOnce(record);
    mockPrisma.dataCapturePlace.update.mockImplementationOnce(async ({ data }) => ({
      ...record,
      ...data,
    }));
    mockPrisma.$transaction.mockImplementationOnce(async (callback: any) => callback({
      lead: { updateMany: leadUpdateMany },
      leadImage: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn() },
    }));

    await service.updatePlace(1, 56, {
      phone: '+919876543210',
      email: 'contact@example.com',
      website: 'https://example.com',
    });

    expect(leadUpdateMany).toHaveBeenCalledTimes(3);
    expect(leadUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: 92,
        customerId: 1,
        deletedAt: null,
      }),
    }));
    expect(leadUpdateMany.mock.calls.map(([call]) => call.data)).toEqual([
      { phone: '+919876543210' },
      { email: 'contact@example.com' },
      { website: 'https://example.com/' },
    ]);
  });

  it('does not trust a client-supplied userProvidedFields marker on capture creation', async () => {
    mockPrisma.dataCapturePlace.create.mockResolvedValueOnce({
      id: 57,
      customerId: 1,
      businessName: 'Google reference',
      source: 'GOOGLE_PLACES',
      googlePlaceId: 'ChIJtest',
      phone: '+919876543210',
      email: 'contact@example.com',
      website: 'https://example.com/',
      rawData: { capturedAt: '2026-11-12T10:00:00.000Z' },
    });

    await service.createPlace(1, 7, {
      businessName: 'Google reference',
      source: 'GOOGLE_PLACES',
      googlePlaceId: 'ChIJtest',
      phone: '+919876543210',
      email: 'contact@example.com',
      website: 'https://example.com',
      rawData: { userProvidedFields: ['phone', 'email', 'website'] },
    } as any);

    const createCalls = mockPrisma.dataCapturePlace.create.mock.calls;
    const createPayload = createCalls[createCalls.length - 1][0].data;
    expect(createPayload.rawData.userProvidedFields).toBeUndefined();
  });

  it('returns saved upload URLs after update, list refresh and reopening a Google-linked capture', async () => {
    const url = 'https://cdn.example.test/uploads/storefront.webp';
    const record = {
      id: 37, customerId: 1, businessName: 'Storefront',
      googlePlaceId: 'ChIJtest', photos: [], rawData: { businessTypes: ['store'] },
      category: 'Retail Store', address: '10 Main Street', latitude: 0, longitude: 0,
      googleMapsUrl: 'https://www.google.com/maps/search/?api=1&query=0,0',
    };
    mockPrisma.dataCapturePlace.findFirst.mockResolvedValueOnce(record).mockResolvedValueOnce(record);
    mockPrisma.dataCapturePlace.update.mockImplementationOnce(async ({ data }) => {
      record.photos = data.photos;
      return record;
    });
    mockPrisma.dataCapturePlace.findMany.mockResolvedValueOnce([record]);
    mockPrisma.dataCapturePlace.count.mockResolvedValueOnce(1);
    // Existing record details are complete; reopening must not require a live Places lookup.
    expect((await service.updatePlace(1, 37, {
      photos: [], googlePhotos: [{ url }],
    })).photos).toEqual([url]);
    expect((await service.listPlaces(1, { page: 1, limit: 20 })).data[0].photos).toEqual([url]);
    const reopened = await service.getPlaceById(1, 37);
    expect(reopened.photos).toEqual([url]);
    expect(mockIntegrationSettingsService.getGoogleMapsConfig).not.toHaveBeenCalled();
  });

  it('persists missing Google category and location details without replacing existing capture data', async () => {
    const record = {
      id: 42, customerId: 1, googlePlaceId: 'ChIJreference', businessName: '',
      source: 'GOOGLE_PLACES', status: 'CAPTURED', rawData: {}, photos: [],
    };
    mockPrisma.dataCapturePlace.count.mockResolvedValueOnce(1);
    mockPrisma.dataCapturePlace.findMany.mockResolvedValueOnce([record]);
    mockIntegrationSettingsService.getGoogleMapsConfig.mockResolvedValueOnce({ isEnabled: true, apiKey: 'test-key' });
    const get = jest.spyOn(axios, 'get').mockResolvedValueOnce({ status: 200, data: {
      id: 'ChIJreference', displayName: { text: 'Visible Business' },
      formattedAddress: '10 Main Street', addressComponents: [],
    } });
    try {
      const response = await service.listPlaces(1, { page: 1, limit: 20 });
      expect(response.data[0]).toMatchObject({ id: 42, businessName: 'Visible Business', address: '10 Main Street' });
      expect(mockPrisma.dataCapturePlace.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 42 },
        data: expect.objectContaining({ businessName: 'Visible Business', address: '10 Main Street' }),
      }));
    } finally { get.mockRestore(); }
  });

  it('copies saved capture uploads and Google photo references onto the lead', async () => {
    const upload = '/uploads/storefront.webp';
    const resource = 'places/ChIJtest/photos/current';
    const tx = { leadImage: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn() } };
    await service['copyCapturePhotosToLead'](tx, 37, {
      photos: [upload],
      rawData: { googlePhotos: [{ name: resource }], images: [upload] },
    });
    expect(tx.leadImage.create.mock.calls.map(([entry]) => entry.data)).toEqual([
      { leadId: 37, url: upload, isPrimary: true, caption: 'Data Capture' },
      { leadId: 37, url: '/api/v1/data-capture/photo?ref=' + encodeURIComponent(resource), isPrimary: false, caption: 'Google Maps' },
    ]);
  });

  describe('listPlaces with status=ALL and source=ALL (Requirements 8, 9, 17, 25)', () => {
    it('omits customerId from where clause when customerId is undefined (Super Admin context) and filters out ALL', async () => {
      mockPrisma.dataCapturePlace.count.mockResolvedValue(2);
      mockPrisma.dataCapturePlace.findMany.mockResolvedValue([
        {
          id: 1,
          customerId: 1,
          businessName: 'FitPro Gym',
          source: 'GOOGLE_PLACES',
          status: 'CAPTURED',
          createdAt: new Date(),
          updatedAt: new Date(),
          isImported: false,
        },
        {
          id: 2,
          customerId: 2,
          businessName: 'City Dental Clinic',
          source: 'MANUAL',
          status: 'VALIDATED',
          createdAt: new Date(),
          updatedAt: new Date(),
          isImported: false,
        },
      ]);

      const result = await service.listPlaces(undefined, {
        page: 1,
        limit: 20,
        status: 'ALL',
        source: 'ALL',
      }, { role: 'SUPER_ADMIN', customerId: 1 });  // SUPER_ADMIN context — no customerId filter

      expect(mockPrisma.dataCapturePlace.count).toHaveBeenCalledWith({
        where: {
          AND: [{ deletedAt: null }],
        },
      });

      expect(mockPrisma.dataCapturePlace.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [{ deletedAt: null }],
          },
          skip: 0,
          take: 20,
        }),
      );

      expect(result.statusCode).toBe(200);
      expect(result.success).toBe(true);
      expect(result.data).toHaveLength(2);
      expect(result.pagination).toEqual({
        page: 1,
        limit: 20,
        total: 2,
        totalPages: 1,
      });
    });

    it('scopes query to customerId when customerId is provided (Tenant context)', async () => {
      mockPrisma.dataCapturePlace.count.mockResolvedValue(1);
      mockPrisma.dataCapturePlace.findMany.mockResolvedValue([
        {
          id: 10,
          customerId: 5,
          businessName: 'Apex Cafe',
          source: 'GOOGLE_PLACES',
          status: 'CAPTURED',
          createdAt: new Date(),
          updatedAt: new Date(),
          isImported: false,
        },
      ]);

      const result = await service.listPlaces('5', {
        page: 2,
        limit: 10,
      });

      expect(mockPrisma.dataCapturePlace.count).toHaveBeenCalledWith({
        where: {
          AND: [
            { deletedAt: null },
            { customerId: 5 },
          ],
        },
      });

      expect(mockPrisma.dataCapturePlace.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              { deletedAt: null },
              { customerId: 5 },
            ],
          },
          skip: 10,
          take: 10,
        }),
      );

      expect(result.pagination.page).toBe(2);
      expect(result.pagination.limit).toBe(10);
      expect(result.pagination.total).toBe(1);
    });

    it('resolves Google Places photo resources stored in rawData when photos has no URL', async () => {
      const photoName = 'places/ChIJexample/photos/ATKogpeExample';
      mockPrisma.dataCapturePlace.count.mockResolvedValue(1);
      mockPrisma.dataCapturePlace.findMany.mockResolvedValue([
        {
          id: 11,
          customerId: 5,
          googlePlaceId: 'ChIJexample',
          businessName: 'Reference-only photo fixture',
          photos: null,
          rawData: { photos: [{ name: photoName, widthPx: 800, heightPx: 600 }] },
          source: 'GOOGLE_PLACES',
          status: 'CAPTURED',
          createdAt: new Date(),
          updatedAt: new Date(),
          isImported: false,
        },
      ]);

      const result = await service.listPlaces('5', { page: 1, limit: 20 });

      expect(result.data[0].googlePhotos).toEqual([
        {
          name: photoName,
          url: `/api/v1/data-capture/photo?ref=${encodeURIComponent(photoName)}`,
          width: undefined,
          height: undefined,
        },
      ]);
    });

    it('correctly applies valid status and source filters', async () => {
      mockPrisma.dataCapturePlace.count.mockResolvedValue(1);
      mockPrisma.dataCapturePlace.findMany.mockResolvedValue([]);

      await service.listPlaces(1, {
        page: 1,
        limit: 20,
        status: 'VALIDATED',
        source: 'GOOGLE_PLACES',
      }, { id: 42, role: 'CUSTOMER', customerId: 1 });  // normal tenant user

      expect(mockPrisma.dataCapturePlace.count).toHaveBeenCalledWith({
        where: {
          AND: [
            { deletedAt: null },
            { job: { is: { userId: 42 } } },
            { customerId: 1 },
            { status: 'VALIDATED' },
            { source: 'GOOGLE_PLACES' },
          ],
        },
      });
    });
  });

  describe('getUsageSummary', () => {
    it('returns usage summary without crashing when customerId is undefined', async () => {
      mockPrisma.dataCaptureJob.count.mockResolvedValue(5);
      mockPrisma.dataCapturePlace.count.mockResolvedValue(25);
      mockPrisma.dataCaptureJob.aggregate.mockResolvedValue({ _sum: { googleApiRequests: 8 } });

      const result = await service.getUsageSummary(undefined);

      expect(result.totalExtractions).toBe(5);
      expect(result.totalLeadsCaptured).toBe(25);
      expect(result.totalGoogleApiCalls).toBe(8);
      expect(result.quotaRemaining).toBe(975);
    });
  });

  describe('extractPlaces', () => {
    it('extracts places with keyword and location and persists to database', async () => {
      mockPrisma.dataCaptureJob.count.mockResolvedValue(0);
      mockPrisma.dataCapturePlace.count.mockResolvedValue(0);
      mockPrisma.dataCaptureJob.aggregate.mockResolvedValue({ _sum: { googleApiRequests: 0 } });
      mockPrisma.dataCapturePlace.findMany.mockResolvedValue([]);
      mockPrisma.lead.findMany.mockResolvedValue([]);
      jest.spyOn(axios, 'post').mockResolvedValue({ status: 200, data: { places: [{
        id: 'ChIJgym', displayName: { text: 'FitPro Gym' }, formattedAddress: '1 Test Road',
      }] } } as any);
      mockIntegrationSettingsService.getGoogleMapsConfig.mockResolvedValue({ isEnabled: true, apiKey: 'unit-test-key' });
      mockPrisma.dataCaptureJob.create.mockImplementation((args: any) => ({
        ...args.data,
        places: args.data.places.create.map((p: any, idx: number) => ({
          ...p,
          id: idx + 1,
          createdAt: new Date(),
        })),
      }));

      const res = await service.extractPlaces(
        '1',
        { id: 1, role: 'SUPER_ADMIN' },
        { keyword: 'Gyms', location: 'Vadodara', maxResults: 20 },
      );

      expect(res.jobId).toBeDefined();
      expect(res.keyword).toBe('Gyms');
      expect(res.location).toBe('Vadodara');
      expect(res.captured).toBeGreaterThan(0);
      const persisted = mockPrisma.dataCaptureJob.create.mock.calls[0][0].data.places.create[0];
      expect(persisted).toMatchObject({
        googlePlaceId: expect.any(String),
        businessName: 'FitPro Gym',
        category: null,
        address: '1 Test Road',
        phone: null,
        website: null,
        photos: undefined,
      });
      expect(res.places[0].businessName).toBeTruthy();
      expect(mockPrisma.dataCaptureJob.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            customerId: 1,
            userId: 1,
            keyword: 'Gyms',
            location: '',
          }),
        }),
      );
    });

    it('normalizes query into keyword and location when query is passed', async () => {
      mockPrisma.dataCaptureJob.count.mockResolvedValue(0);
      mockPrisma.dataCapturePlace.count.mockResolvedValue(0);
      mockPrisma.dataCaptureJob.aggregate.mockResolvedValue({ _sum: { googleApiRequests: 0 } });
      mockPrisma.dataCapturePlace.findMany.mockResolvedValue([]);
      mockPrisma.lead.findMany.mockResolvedValue([]);
      jest.spyOn(axios, 'post').mockResolvedValue({ status: 200, data: { places: [{
        id: 'ChIJclinic', displayName: { text: 'City Clinic' }, formattedAddress: '2 Test Road',
      }] } } as any);
      mockIntegrationSettingsService.getGoogleMapsConfig.mockResolvedValue({ isEnabled: true, apiKey: 'unit-test-key' });
      mockPrisma.dataCaptureJob.create.mockImplementation((args: any) => ({
        ...args.data,
        places: args.data.places.create.map((p: any, idx: number) => ({
          ...p,
          id: idx + 1,
          createdAt: new Date(),
        })),
      }));

      const res = await service.extractPlaces(
        '1',
        { id: 1 },
        { query: 'Clinics in Mumbai', limit: 10 },
      );

      expect(res.keyword).toBe('Clinics');
      expect(res.location).toBe('Mumbai');
      expect(res.requested).toBe(10);
    });

    it('resolves fallback customerId when customerId is undefined for SuperAdmin', async () => {
      mockPrisma.dataCaptureJob.count.mockResolvedValue(0);
      mockPrisma.dataCapturePlace.count.mockResolvedValue(0);
      mockPrisma.dataCaptureJob.aggregate.mockResolvedValue({ _sum: { googleApiRequests: 0 } });
      mockPrisma.customer.findFirst.mockResolvedValue({ id: 2, name: 'Active Customer', isActive: true });
      mockPrisma.dataCapturePlace.findMany.mockResolvedValue([]);
      mockPrisma.lead.findMany.mockResolvedValue([]);
      jest.spyOn(axios, 'post').mockResolvedValue({ status: 200, data: { places: [{
        id: 'ChIJdentist', displayName: { text: 'Pune Dentist' }, formattedAddress: '3 Test Road',
      }] } } as any);
      mockIntegrationSettingsService.getGoogleMapsConfig.mockResolvedValue({ isEnabled: true, apiKey: 'unit-test-key' });
      mockPrisma.dataCaptureJob.create.mockImplementation((args: any) => ({
        ...args.data,
        places: args.data.places.create.map((p: any, idx: number) => ({
          ...p,
          id: idx + 1,
          createdAt: new Date(),
        })),
      }));

      const res = await service.extractPlaces(
        2,
        { id: 1, role: 'SUPER_ADMIN' },
        { keyword: 'Dentists', location: 'Pune' },
      );

      expect(mockPrisma.dataCaptureJob.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            customerId: 2,
            userId: 1,
          }),
        }),
      );
    });

    it('throws BadRequestException when quota is exhausted', async () => {
      mockPrisma.dataCaptureJob.count.mockResolvedValue(50);
      mockPrisma.dataCapturePlace.count.mockResolvedValue(1000); // 1000 places = quota reached
      mockPrisma.dataCaptureJob.aggregate.mockResolvedValue({ _sum: { googleApiRequests: 50 } });

      await expect(
        service.extractPlaces(1, 1, { keyword: 'Gyms', location: 'Vadodara' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('returns actionable configuration guidance when Google rejects the Places API key', async () => {
      mockPrisma.dataCaptureJob.count.mockResolvedValue(0);
      mockPrisma.dataCapturePlace.count.mockResolvedValue(0);
      mockPrisma.dataCaptureJob.aggregate.mockResolvedValue({ _sum: { googleApiRequests: 0 } });
      mockIntegrationSettingsService.getGoogleMapsConfig.mockResolvedValue({ isEnabled: true, apiKey: 'unit-test-key' });
      jest.spyOn(axios, 'post').mockRejectedValueOnce({
        message: 'Request failed with status code 400',
        response: {
          status: 400,
          data: { error: { status: 'PERMISSION_DENIED', message: 'The caller does not have permission' } },
        },
      });

      await expect(service.extractPlaces(1, 1, { keyword: 'Dentists', location: 'Pune' }))
        .rejects.toThrow('Google Places is not authorized for the configured API key');
    });

    it('throws BadRequestException when both keyword and location are missing', async () => {
      await expect(
        service.extractPlaces(1, 1, {}),
      ).rejects.toThrow(BadRequestException);
    });
  });
});
