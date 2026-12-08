import { DataCaptureService } from './data-capture.service';

const photo = (n: number) => ({ url: `/api/v1/data-capture/photo?ref=places/p${n}/photos/x` });

function setup(places: any[], leads: any[], images: Record<number, number> = {}) {
  const created: any[] = [];
  const leadImage = {
    count: jest.fn(async ({ where }) => images[where.leadId] || 0),
    findMany: jest.fn(async () => []),
    create: jest.fn(async ({ data }) => { created.push(data); return data; }),
  };
  const match = (lead: any, where: any) => Object.entries(where).every(([k, v]) => lead[k] === v);
  const prisma: any = {
    dataCapturePlace: { findMany: jest.fn(async () => places) },
    lead: {
      findFirst: jest.fn(async ({ where }) => leads.find((l) => match(l, where)) || null),
      findMany: jest.fn(async ({ where, take }) => leads.filter((l) => match(l, where)).slice(0, take)),
    },
    leadImage,
    $transaction: jest.fn(async (fn: any) => fn({ leadImage })),
  };
  const service = new DataCaptureService({} as any, prisma, {} as any);
  return { service, created };
}

const lead = (id: number, extra: any = {}) => ({ id, customerId: 7, deletedAt: null, ...extra });

describe('backfillImportedLeadImages', () => {
  it('dry run reports without writing', async () => {
    const { service, created } = setup([{ id: 1, importedLeadId: 10, photos: [photo(1)] }], [lead(10)]);
    const r = await service.backfillImportedLeadImages(7, true);
    expect(r.updated).toEqual([{ leadId: 10, captureId: 1, matchedBy: 'importedLeadId', imageCount: 1 }]);
    expect(created).toHaveLength(0);
  });

  it('copies photos with the first as primary when applied', async () => {
    const { service, created } = setup([{ id: 1, importedLeadId: 10, photos: [photo(1), photo(2)] }], [lead(10)]);
    await service.backfillImportedLeadImages(7, false);
    expect(created.map((c) => [c.leadId, c.isPrimary])).toEqual([[10, true], [10, false]]);
  });

  it('never touches leads that already have images', async () => {
    const { service, created } = setup([{ id: 1, importedLeadId: 10, photos: [photo(1)] }], [lead(10)], { 10: 1 });
    const r = await service.backfillImportedLeadImages(7, false);
    expect(r.skipped[0].reason).toBe('lead_already_has_images');
    expect(created).toHaveLength(0);
  });

  it('skips ambiguous googlePlaceId matches and falls back to unique ids', async () => {
    const { service, created } = setup(
      [
        { id: 1, googlePlaceId: 'g1', photos: [photo(1)] },
        { id: 2, sourceRecordId: 's2', photos: [photo(2)] },
        { id: 3, importedLeadId: 99, photos: [] },
      ],
      [lead(10, { googlePlaceId: 'g1' }), lead(11, { googlePlaceId: 'g1' }), lead(12, { sourceRecordId: 's2' })],
    );
    const r = await service.backfillImportedLeadImages(7, false);
    expect(r.skipped).toEqual([
      { captureId: 1, reason: 'ambiguous_match' },
      { captureId: 3, reason: 'no_photos_on_capture' },
    ]);
    expect(r.updated).toEqual([{ leadId: 12, captureId: 2, matchedBy: 'sourceRecordId', imageCount: 1 }]);
    expect(created).toHaveLength(1);
  });
});
