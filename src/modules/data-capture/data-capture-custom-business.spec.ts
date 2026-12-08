import { DataCaptureService } from './data-capture.service';

/**
 * Custom Business Entry: created from the Admin Panel without a Google Place ID,
 * imported through the existing Data Capture -> CRM lead pipeline.
 */
describe('Data Capture custom business entry', () => {
  let service: DataCaptureService;
  let prisma: any;
  let captures: any[];
  let leads: any[];
  let images: any[];

  const matches = (row: any, where: any): boolean =>
    Object.entries(where || {}).every(([key, value]: [string, any]) => {
      if (key === 'deletedAt') return row.deletedAt == null;
      if (key === 'OR') return value.some((clause: any) => matches(row, clause));
      if (key === 'job') return true;
      if (value && typeof value === 'object' && 'equals' in value) {
        return String(row[key] || '').toLowerCase() === String(value.equals).toLowerCase();
      }
      if (value && typeof value === 'object' && 'in' in value) return value.in.includes(row[key]);
      return row[key] === value;
    });

  beforeEach(() => {
    captures = [];
    leads = [];
    images = [];
    prisma = {
      user: { findFirst: jest.fn(async () => ({ id: 10, customerId: 2, role: 'ADMIN' })) },
      employee: { findFirst: jest.fn(async () => ({ id: 5, userId: 10 })) },
      dataCaptureJob: { findFirst: jest.fn(async () => null) },
      dataCapturePlace: {
        create: jest.fn(async ({ data }) => {
          const row = { id: captures.length + 501, deletedAt: null, isImported: false, importedLeadId: null, createdAt: new Date(), updatedAt: new Date(), ...data };
          captures.push(row);
          return row;
        }),
        findFirst: jest.fn(async ({ where }) => captures.find((r) => matches(r, where)) || null),
        findMany: jest.fn(async ({ where }) => captures.filter((r) => matches(r, where))),
        update: jest.fn(async ({ where, data }) => Object.assign(captures.find((r) => r.id === where.id), data)),
      },
      lead: {
        findFirst: jest.fn(async ({ where }) => leads.find((r) => matches(r, where)) || null),
        findMany: jest.fn(async ({ where }) => leads.filter((r) => matches(r, where))),
        create: jest.fn(async ({ data }) => {
          const row = { id: leads.length + 901, deletedAt: null, ...data };
          leads.push(row);
          return row;
        }),
        updateMany: jest.fn(async () => ({ count: 0 })),
      },
      leadImage: {
        findMany: jest.fn(async ({ where }) => images.filter((i) => i.leadId === where.leadId)),
        create: jest.fn(async ({ data }) => { images.push(data); return data; }),
      },
      leadSocialProfile: { create: jest.fn(async ({ data }) => data) },
      leadStage: { findFirst: jest.fn(async () => ({ id: 20, key: 'NEW', name: 'New' })) },
      leadActivityTimeline: { create: jest.fn() },
      customer: { findFirst: jest.fn(async () => null) },
      company: { findMany: jest.fn(async () => []) },
      contact: { findMany: jest.fn(async () => []) },
      $executeRaw: jest.fn(async () => 1),
      $queryRaw: jest.fn(async (sql: TemplateStringsArray, ...args: any[]) => {
        if (!sql.join('?').includes('"DataCapturePlace"')) return [];
        const [tenant, last10] = args;
        return captures.filter((r) => r.customerId === tenant && String(r.phone || '').replace(/\D/g, '').slice(-10) === last10);
      }),
    };
    prisma.$transaction = jest.fn((cb: any) => cb(prisma));
    service = new DataCaptureService({} as any, prisma, {} as any);
  });

  const customDto = (extra: any = {}): any => ({
    businessName: 'Sunrise Bakery',
    category: 'Bakery',
    address: '12 MG Road',
    phone: '+91 98765 43210',
    email: 'hello@sunrise.example',
    website: 'sunrise.example',
    latitude: 18.52,
    longitude: 73.85,
    source: 'CUSTOM',
    googlePlaceId: 'ChIJ_should_be_ignored',
    notes: 'Family bakery, wants Instagram content',
    socialMedia: { instagram: 'https://instagram.com/sunrisebakery' },
    photos: ['https://cdn.example/logo.png', 'https://cdn.example/shop.jpg'],
    rawData: {
      contactPerson: 'Asha Patil',
      alternatePhone: '+91 91234 56789',
      city: 'Pune',
      state: 'Maharashtra',
      country: 'India',
      postalCode: '411001',
      description: 'Family bakery, wants Instagram content',
      logoUrl: 'https://cdn.example/logo.png',
      userProvidedFields: ['businessName'],
    },
    ...extra,
  });

  it('stores a CUSTOM record with extended fields and no Google Place ID', async () => {
    const place = await service.createPlace(2, 10, customDto());
    const row = captures[0];
    expect(place.source).toBe('CUSTOM');
    expect(row.googlePlaceId).toBeUndefined();
    expect(row.rawData).toMatchObject({
      customEntry: true, city: 'Pune', state: 'Maharashtra', country: 'India', postalCode: '411001',
      pincode: '411001', alternatePhone: '+91 91234 56789', contactPerson: 'Asha Patil',
      logoUrl: 'https://cdn.example/logo.png',
    });
    expect(row.rawData.userProvidedFields).toBeUndefined();
  });

  it.each([
    [{ email: 'not-an-email' }, 'Invalid email'],
    [{ phone: 'abc' }, 'Invalid phone'],
    [{ website: 'not a url' }, 'Website must be a valid'],
    [{ category: '' }, 'Category is required'],
    [{ latitude: 120 }, 'Latitude'],
    [{ rawData: { alternatePhone: '12' } }, 'Invalid alternate phone'],
    [{ rawData: { logoUrl: 'javascript:alert(1)' } }, 'Invalid logo URL'],
  ])('rejects invalid input %j', async (extra, message) => {
    await expect(service.createPlace(2, 10, customDto(extra))).rejects.toThrow(message);
    expect(captures).toHaveLength(0);
  });

  it('blocks duplicates by phone, email or name+city within the tenant', async () => {
    await service.createPlace(2, 10, customDto());
    await expect(service.createPlace(2, 10, customDto({ businessName: 'Other', email: undefined }))).rejects.toThrow('already exists');
    await expect(service.createPlace(2, 10, customDto({ phone: '+91 90000 00001' }))).rejects.toThrow('already exists');
    // Same name in a different city is a different business.
    await service.createPlace(2, 10, customDto({ phone: '+91 90000 00002', email: 'b@x.example', rawData: { city: 'Mumbai' } }));
    // Other tenants are not consulted.
    await service.createPlace(3, 10, customDto());
    expect(captures).toHaveLength(3);
  });

  it('imports through the CRM lead pipeline with all fields, images and source CUSTOM, without duplicates', async () => {
    const place = await service.createPlace(2, 10, customDto());
    const result = await service.importToLeads(2, { id: 10, customerId: 2, role: 'ADMIN' }, { places: [{ id: place.id }] } as any);
    expect(result.imported).toBe(1);
    const lead = leads[0];
    expect(lead).toMatchObject({
      customerId: 2, companyName: 'Sunrise Bakery', category: 'Bakery', source: 'CUSTOM', status: 'NEW', stageId: 20,
      firstName: 'Asha', lastName: 'Patil', city: 'Pune', state: 'Maharashtra', country: 'India', pincode: '411001',
      email: 'hello@sunrise.example', googlePlaceId: null, sourceRecordId: String(place.id), employeeId: 5,
    });
    expect(lead.customerRequirements).toContain('Alternate phone: +91 91234 56789');
    expect(lead.socialMedia.instagram).toBe('https://instagram.com/sunrisebakery');
    expect(images.map((i) => [i.url, i.isPrimary])).toEqual([
      ['https://cdn.example/logo.png', true], ['https://cdn.example/shop.jpg', false],
    ]);
    expect(captures[0]).toMatchObject({ isImported: true, importedLeadId: lead.id, status: 'LEAD_CREATED' });

    await service.importToLeads(2, { id: 10, customerId: 2, role: 'ADMIN' }, { places: [{ id: place.id }] } as any);
    expect(leads).toHaveLength(1);
  });

  it('details expose the linked lead and converted customer IDs', async () => {
    const place = await service.createPlace(2, 10, customDto());
    captures[0].importedLeadId = 901;
    prisma.customer.findFirst.mockResolvedValue({ id: 77 });
    const detail = await service.getPlaceById(2, place.id, { id: 10, role: 'ADMIN' });
    expect(detail).toMatchObject({ source: 'CUSTOM', importedLeadId: 901, linkedCustomerId: 77, city: 'Pune', postalCode: '411001', alternatePhone: '+91 91234 56789' });
    expect(prisma.customer.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { leadId: 901 } }));
  });
});
