import { BadRequestException, Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { S3Service } from '../s3/s3.service';

export type TemplateMediaKind = 'IMAGE' | 'VIDEO' | 'DOCUMENT';

/**
 * WhatsApp Cloud API media limits (unchanged across Graph v17–v21):
 * image JPG/PNG ≤ 5 MB; video MP4/3GPP with H.264 video + AAC audio ≤ 16 MB;
 * document PDF ≤ 100 MB (capped at 25 MB here, matching existing private PDF storage).
 */
export const TEMPLATE_MEDIA_LIMITS: Record<TemplateMediaKind, { maxBytes: number; label: string }> = {
  IMAGE: { maxBytes: 5 * 1024 * 1024, label: '5 MB' },
  VIDEO: { maxBytes: 16 * 1024 * 1024, label: '16 MB' },
  DOCUMENT: { maxBytes: 25 * 1024 * 1024, label: '25 MB' },
};

const MP4_BRANDS = ['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'M4A ', 'dash', 'mmp4'];

@Injectable()
export class MetaTemplateMediaService {
  constructor(private readonly s3: S3Service) {}

  async uploadImage(file: Express.Multer.File, customerId?: number | string) {
    const data = file?.buffer;
    if (!data?.length) throw new BadRequestException('Choose an image file.');
    if (data.length > 5 * 1024 * 1024) throw new BadRequestException('Image must be 5 MB or smaller.');
    const png = data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && data.subarray(12, 16).toString('ascii') === 'IHDR';
    const jpeg = data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff && data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9;
    const actual = png ? 'image/png' : jpeg ? 'image/jpeg' : '';
    const reported = String(file.mimetype || '').toLowerCase().replace('image/jpg', 'image/jpeg');
    if (!actual || reported !== actual) throw new BadRequestException('Upload a valid JPG or PNG image with a matching content type.');
    const tenant = Number(customerId);
    if (!Number.isSafeInteger(tenant) || tenant <= 0) throw new BadRequestException('A workspace is required to upload an image.');
    const result = await this.s3.uploadBuffer(data, actual, actual === 'image/png' ? 'header.png' : 'header.jpg', `meta-templates/${tenant}`);
    const reference = `s3key:${result.imageKey}`;
    const previewUrl = await this.previewImage(reference, tenant);
    return { reference, previewUrl, url: previewUrl, fileName: file.originalname, size: data.length, mimeType: actual };
  }

  static readonly DOCUMENT_MAX_BYTES = TEMPLATE_MEDIA_LIMITS.DOCUMENT.maxBytes;

  private isPdf(data: Buffer) {
    return data.length >= 5 && data.subarray(0, 5).toString('ascii') === '%PDF-';
  }

  async uploadDocument(file: Express.Multer.File, customerId?: number | string) {
    const data = file?.buffer;
    if (!data?.length) throw new BadRequestException('Choose a PDF file.');
    if (data.length > MetaTemplateMediaService.DOCUMENT_MAX_BYTES) throw new BadRequestException('PDF must be 25 MB or smaller.');
    if (String(file.mimetype || '').toLowerCase() !== 'application/pdf' || !this.isPdf(data)) throw new BadRequestException('Upload a valid PDF document.');
    const tenant = Number(customerId);
    if (!Number.isSafeInteger(tenant) || tenant <= 0) throw new BadRequestException('A workspace is required to upload a document.');
    const result = await this.s3.uploadPrivatePdfFile(file, `meta-templates/${tenant}`);
    const reference = result.fileUrl;
    const previewUrl = await this.previewImage(reference, tenant);
    return { reference, previewUrl, url: previewUrl, fileName: result.fileName, size: data.length, mimeType: 'application/pdf' };
  }

  async readDocument(reference: string, customerId?: number | string) {
    const key = this.keyForWorkspace(reference, customerId);
    const data = await this.s3.readPrivateObject(key);
    if (!data.length || data.length > MetaTemplateMediaService.DOCUMENT_MAX_BYTES) throw new BadRequestException('Stored document is empty or exceeds 25 MB. Upload it again.');
    if (!this.isPdf(data)) throw new BadRequestException('Stored document is not a valid PDF. Upload it again.');
    return { data, mimeType: 'application/pdf', fileName: 'document.pdf' };
  }

  /**
   * Checks the ISO-BMFF container (MP4 or 3GPP) and that its tracks use the
   * codecs WhatsApp accepts: H.264 video and, when audio is present, AAC.
   */
  private inspectVideo(data: Buffer): { mimeType: 'video/mp4' | 'video/3gpp'; extension: 'mp4' | '3gp' } {
    if (data.length < 12 || data.subarray(4, 8).toString('ascii') !== 'ftyp') throw new BadRequestException('Upload a valid MP4 or 3GP video.');
    const size = Math.min(data.readUInt32BE(0), data.length);
    const brands = [data.subarray(8, 12).toString('ascii')];
    for (let offset = 16; offset + 4 <= size; offset += 4) brands.push(data.subarray(offset, offset + 4).toString('ascii'));
    const is3gp = brands.some((brand) => /^3g[p2]/.test(brand));
    const isMp4 = brands.some((brand) => MP4_BRANDS.includes(brand));
    if (!is3gp && !isMp4) throw new BadRequestException('Upload a valid MP4 or 3GP video.');
    const has = (fourcc: string) => data.includes(Buffer.from(fourcc, 'ascii'));
    if (!has('moov')) throw new BadRequestException('The video is incomplete or not playable. Export it again as MP4 (H.264 + AAC).');
    if (!has('avc1') && !has('avc3')) throw new BadRequestException('WhatsApp only accepts H.264 video. Re-encode the video as MP4 with H.264 video and AAC audio.');
    if (has('soun') && !has('mp4a')) throw new BadRequestException('WhatsApp only accepts AAC audio. Re-encode the video as MP4 with H.264 video and AAC audio.');
    return is3gp && !isMp4 ? { mimeType: 'video/3gpp', extension: '3gp' } : { mimeType: 'video/mp4', extension: 'mp4' };
  }

  async uploadVideo(file: Express.Multer.File, customerId?: number | string) {
    const data = file?.buffer;
    if (!data?.length) throw new BadRequestException('Choose a video file.');
    if (data.length > TEMPLATE_MEDIA_LIMITS.VIDEO.maxBytes) throw new BadRequestException(`Video must be ${TEMPLATE_MEDIA_LIMITS.VIDEO.label} or smaller.`);
    const reported = String(file.mimetype || '').toLowerCase();
    if (!['video/mp4', 'video/3gpp'].includes(reported)) throw new BadRequestException('Upload an MP4 or 3GP video.');
    const video = this.inspectVideo(data);
    const tenant = Number(customerId);
    if (!Number.isSafeInteger(tenant) || tenant <= 0) throw new BadRequestException('A workspace is required to upload a video.');
    const key = `meta-templates/${tenant}/${Date.now()}-${randomBytes(8).toString('hex')}-header.${video.extension}`;
    await this.s3.uploadPrivatePdf(data, key, video.mimeType);
    const reference = `s3key:${key}`;
    const previewUrl = await this.previewImage(reference, tenant);
    return { reference, previewUrl, url: previewUrl, fileName: file.originalname, size: data.length, mimeType: video.mimeType };
  }

  async readVideo(reference: string, customerId?: number | string) {
    const key = this.keyForWorkspace(reference, customerId);
    const data = await this.s3.readPrivateObject(key);
    if (!data.length || data.length > TEMPLATE_MEDIA_LIMITS.VIDEO.maxBytes) throw new BadRequestException(`Stored video is empty or exceeds ${TEMPLATE_MEDIA_LIMITS.VIDEO.label}. Upload it again.`);
    const video = this.inspectVideo(data);
    return { data, mimeType: video.mimeType, fileName: `header.${video.extension}` };
  }

  /** Reads stored header media for the given header type, re-validating its bytes. */
  async readMedia(kind: TemplateMediaKind, reference: string, customerId?: number | string): Promise<{ data: Buffer; mimeType: string; fileName: string }> {
    if (kind === 'VIDEO') return this.readVideo(reference, customerId);
    if (kind === 'DOCUMENT') return this.readDocument(reference, customerId);
    return this.readImage(reference, customerId);
  }

  private keyForWorkspace(reference: string, customerId?: number | string) {
    const tenant = Number(customerId);
    if (!Number.isSafeInteger(tenant) || tenant <= 0) throw new BadRequestException('A workspace is required.');
    const input = String(reference || '').trim();
    let key = input.startsWith('s3key:') ? input.slice(6) : '';
    if (!key && /^https:\/\//i.test(input)) {
      try {
        const path = decodeURIComponent(new URL(input).pathname);
        const prefix = `/meta-templates/${tenant}/`;
        const index = path.indexOf(prefix);
        if (index >= 0) key = path.slice(index + 1);
      } catch { throw new BadRequestException('Invalid media reference.'); }
    }
    const prefix = `meta-templates/${tenant}/`;
    if (!key.startsWith(prefix) || !/^[a-zA-Z0-9._-]+$/.test(key.slice(prefix.length))) throw new BadRequestException('Media is not available in this workspace.');
    return key;
  }

  async readImage(reference: string, customerId?: number | string) {
    const key = this.keyForWorkspace(reference, customerId);
    const data = await this.s3.readPrivateObject(key);
    if (!data.length || data.length > 5 * 1024 * 1024) throw new BadRequestException('Stored image is empty or exceeds 5 MB. Upload it again.');
    const png = data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && data.subarray(12, 16).toString('ascii') === 'IHDR';
    const jpeg = data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff && data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9;
    if (!png && !jpeg) throw new BadRequestException('Stored image is invalid. Upload a JPG or PNG again.');
    return { data, mimeType: png ? 'image/png' : 'image/jpeg', fileName: png ? 'header.png' : 'header.jpg' };
  }

  async previewImage(reference: string, customerId?: number | string) {
    const key = this.keyForWorkspace(reference, customerId);
    const url = await this.s3.getPresignedUrl(key, 3600);
    if (!url || !/^https:\/\//i.test(url)) throw new BadRequestException('Could not generate an image preview URL.');
    return url;
  }
}
