import { S3Service } from './s3.service';

describe('getPresignedUrl for API-served images', () => {
  it('returns the API URL instead of signing the path as an S3 key', async () => {
    const settings = { getAwsS3Config: jest.fn() };
    const service = new S3Service(settings as any);
    const path = '/api/v1/data-capture/photo?ref=places%2Fabc%2Fphotos%2Fxyz';
    const url = await service.getPresignedUrl(path);
    expect(url).toMatch(/^https?:\/\//);
    expect(url!.endsWith(path)).toBe(true);
    expect(settings.getAwsS3Config).not.toHaveBeenCalled();
  });
});
