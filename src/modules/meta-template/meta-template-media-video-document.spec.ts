import { MetaTemplateMediaService } from './meta-template-media.service';

/** Builds a minimal ISO-BMFF buffer: ftyp box with the given brands, then the given fourcc markers. */
function isoBmff(brands: string[], markers: string[]) {
  const ftypBody = Buffer.concat([Buffer.from(brands[0], 'ascii'), Buffer.alloc(4), ...brands.slice(1).map((brand) => Buffer.from(brand, 'ascii'))]);
  const ftyp = Buffer.alloc(8 + ftypBody.length);
  ftyp.writeUInt32BE(ftyp.length, 0); ftyp.write('ftyp', 4, 'ascii'); ftypBody.copy(ftyp, 8);
  return Buffer.concat([ftyp, ...markers.map((marker) => Buffer.from(`....${marker}....`, 'ascii'))]);
}

describe('template header video and document uploads', () => {
  const s3 = { uploadBuffer: jest.fn(), uploadPrivatePdf: jest.fn(), uploadPrivatePdfFile: jest.fn(), getPresignedUrl: jest.fn(), readPrivateObject: jest.fn() };
  const service = new MetaTemplateMediaService(s3 as any);
  const mp4 = isoBmff(['isom', 'isom', 'avc1', 'mp41'], ['moov', 'avc1', 'soun', 'mp4a']);
  const pdf = Buffer.from('%PDF-1.7\n...%%EOF');

  beforeEach(() => {
    Object.values(s3).forEach((fn) => fn.mockReset());
    s3.getPresignedUrl.mockResolvedValue('https://cdn.example.com/signed');
    s3.uploadPrivatePdf.mockImplementation(async (_data: Buffer, key: string) => ({ key }));
  });

  it('stores an H.264/AAC MP4 privately under the workspace prefix', async () => {
    const result = await service.uploadVideo({ buffer: mp4, mimetype: 'video/mp4', originalname: 'promo.mp4' } as any, 12);
    expect(result.reference).toMatch(/^s3key:meta-templates\/12\/\d+-[0-9a-f]{16}-header\.mp4$/);
    expect(result.mimeType).toBe('video/mp4');
    expect(s3.uploadPrivatePdf).toHaveBeenCalledWith(mp4, result.reference.slice(6), 'video/mp4');
  });

  it('recognises 3GP containers', async () => {
    const video = isoBmff(['3gp5', '3gp5', '3gp4'], ['moov', 'avc1']);
    const result = await service.uploadVideo({ buffer: video, mimetype: 'video/3gpp', originalname: 'clip.3gp' } as any, 12);
    expect(result.mimeType).toBe('video/3gpp');
    expect(result.reference).toMatch(/header\.3gp$/);
  });

  it('rejects unsupported codecs, disguised files and oversized videos before storing', async () => {
    const hevc = isoBmff(['isom', 'isom'], ['moov', 'hvc1']);
    const opus = isoBmff(['isom', 'isom'], ['moov', 'avc1', 'soun', 'Opus']);
    await expect(service.uploadVideo({ buffer: hevc, mimetype: 'video/mp4' } as any, 12)).rejects.toThrow(/H\.264/);
    await expect(service.uploadVideo({ buffer: opus, mimetype: 'video/mp4' } as any, 12)).rejects.toThrow(/AAC/);
    await expect(service.uploadVideo({ buffer: Buffer.from('not a video at all'), mimetype: 'video/mp4' } as any, 12)).rejects.toThrow(/valid MP4 or 3GP/);
    await expect(service.uploadVideo({ buffer: mp4, mimetype: 'video/quicktime' } as any, 12)).rejects.toThrow(/MP4 or 3GP/);
    await expect(service.uploadVideo({ buffer: Buffer.alloc(16 * 1024 * 1024 + 1), mimetype: 'video/mp4' } as any, 12)).rejects.toThrow(/16 MB/);
    await expect(service.uploadVideo({ buffer: mp4, mimetype: 'video/mp4' } as any)).rejects.toThrow(/workspace/);
    expect(s3.uploadPrivatePdf).not.toHaveBeenCalled();
  });

  it('accepts only real PDFs for document headers', async () => {
    s3.uploadPrivatePdfFile.mockResolvedValue({ fileUrl: 's3key:meta-templates/12/1-abc-report.pdf', fileName: 'report.pdf' });
    const result = await service.uploadDocument({ buffer: pdf, mimetype: 'application/pdf', originalname: 'report.pdf' } as any, 12);
    expect(result.reference).toBe('s3key:meta-templates/12/1-abc-report.pdf');
    await expect(service.uploadDocument({ buffer: Buffer.from('<html>'), mimetype: 'application/pdf' } as any, 12)).rejects.toThrow(/valid PDF/);
    await expect(service.uploadDocument({ buffer: pdf, mimetype: 'text/plain' } as any, 12)).rejects.toThrow(/valid PDF/);
  });

  it('readMedia re-validates stored bytes per header type and stays inside the workspace', async () => {
    s3.readPrivateObject.mockResolvedValueOnce(mp4).mockResolvedValueOnce(pdf).mockResolvedValueOnce(pdf);
    await expect(service.readMedia('VIDEO', 's3key:meta-templates/12/1-a-header.mp4', 12)).resolves.toMatchObject({ mimeType: 'video/mp4', fileName: 'header.mp4' });
    await expect(service.readMedia('DOCUMENT', 's3key:meta-templates/12/1-a-r.pdf', 12)).resolves.toMatchObject({ mimeType: 'application/pdf' });
    await expect(service.readMedia('VIDEO', 's3key:meta-templates/12/1-a-r.pdf', 12)).rejects.toThrow(/valid MP4 or 3GP/);
    await expect(service.readMedia('VIDEO', 's3key:meta-templates/13/1-a-header.mp4', 12)).rejects.toThrow(/workspace/);
  });
});
