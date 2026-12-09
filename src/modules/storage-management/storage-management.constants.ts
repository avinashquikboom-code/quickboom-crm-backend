import { BadRequestException } from '@nestjs/common';
import { StorageFileCategory } from '@prisma/client';

export const STORAGE_QUOTA_BYTES = 1073741824; // Exactly 1 GB (1,073,741,824 bytes)
export const MAX_SINGLE_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB per file

export const BLOCKED_EXTENSIONS = new Set([
  'exe', 'bat', 'cmd', 'sh', 'msi', 'dll', 'js', 'mjs', 'cjs', 'vbs', 'vbe',
  'ps1', 'psm1', 'php', 'phtml', 'py', 'rb', 'pl', 'jar', 'apk', 'app', 'scr',
  'com', 'pif', 'hta', 'cpl', 'reg', 'inf', 'wsf', 'wsh', 'html', 'htm',
]);

export interface FileTypeSpec {
  category: StorageFileCategory;
  mimes: string[];
}

export const ALLOWED_FILE_SPECS: Record<string, FileTypeSpec> = {
  pdf: { category: StorageFileCategory.PDF, mimes: ['application/pdf'] },
  doc: { category: StorageFileCategory.WORD, mimes: ['application/msword'] },
  docx: {
    category: StorageFileCategory.WORD,
    mimes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  },
  txt: { category: StorageFileCategory.TEXT, mimes: ['text/plain'] },
  rtf: { category: StorageFileCategory.TEXT, mimes: ['application/rtf', 'text/rtf'] },
  xls: { category: StorageFileCategory.EXCEL, mimes: ['application/vnd.ms-excel'] },
  xlsx: {
    category: StorageFileCategory.EXCEL,
    mimes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  },
  csv: { category: StorageFileCategory.EXCEL, mimes: ['text/csv', 'application/csv', 'text/plain'] },
  ppt: { category: StorageFileCategory.POWERPOINT, mimes: ['application/vnd.ms-powerpoint'] },
  pptx: {
    category: StorageFileCategory.POWERPOINT,
    mimes: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  },
  jpg: { category: StorageFileCategory.IMAGE, mimes: ['image/jpeg'] },
  jpeg: { category: StorageFileCategory.IMAGE, mimes: ['image/jpeg'] },
  png: { category: StorageFileCategory.IMAGE, mimes: ['image/png'] },
  webp: { category: StorageFileCategory.IMAGE, mimes: ['image/webp'] },
  gif: { category: StorageFileCategory.IMAGE, mimes: ['image/gif'] },
  svg: { category: StorageFileCategory.IMAGE, mimes: ['image/svg+xml', 'image/svg'] },
  zip: {
    category: StorageFileCategory.ARCHIVE,
    mimes: ['application/zip', 'application/x-zip-compressed', 'multipart/x-zip'],
  },
  rar: {
    category: StorageFileCategory.ARCHIVE,
    mimes: ['application/vnd.rar', 'application/x-rar-compressed', 'application/x-rar'],
  },
  '7z': { category: StorageFileCategory.ARCHIVE, mimes: ['application/x-7z-compressed'] },
  mp3: { category: StorageFileCategory.AUDIO, mimes: ['audio/mpeg', 'audio/mp3'] },
  wav: { category: StorageFileCategory.AUDIO, mimes: ['audio/wav', 'audio/x-wav'] },
  ogg: { category: StorageFileCategory.AUDIO, mimes: ['audio/ogg'] },
  mp4: { category: StorageFileCategory.VIDEO, mimes: ['video/mp4'] },
  webm: { category: StorageFileCategory.VIDEO, mimes: ['video/webm'] },
  mov: { category: StorageFileCategory.VIDEO, mimes: ['video/quicktime'] },
};

export function getExtraAllowedExtensions(): Set<string> {
  const raw = process.env.STORAGE_EXTRA_ALLOWED_EXTENSIONS || '';
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase().replace(/^\./, ''))
      .filter((s) => s && !BLOCKED_EXTENSIONS.has(s)),
  );
}

export function sanitizeFilename(name: string): string {
  const base = String(name || 'file')
    .replace(/[/\\]/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim();
  return base.slice(0, 200) || 'file';
}

export function sanitizeSvgBuffer(buffer: Buffer): Buffer {
  let svg = buffer.toString('utf8');
  if (!/<svg[\s>]/i.test(svg)) {
    throw new BadRequestException('Invalid SVG file content.');
  }
  // Remove dangerous elements & event handlers
  svg = svg
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?>[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<(iframe|object|embed|applet)[\s\S]*?>([\s\S]*?<\/\1>)?/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|xlink:href)\s*=\s*("\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, '');
  return Buffer.from(svg, 'utf8');
}

function hasExecutableSignature(buf: Buffer): boolean {
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return true; // MZ (Windows PE/EXE/DLL)
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true; // ELF
  if (buf.length >= 4 && buf[0] === 0xca && buf[1] === 0xfe && buf[2] === 0xba && buf[3] === 0xbe) return true; // Mach-O / Java class
  return false;
}

export function validateAndInspectUpload(
  buffer: Buffer,
  originalName: string,
  declaredMime: string,
): {
  safeName: string;
  extension: string;
  mimeType: string;
  detectedMimeType: string;
  category: StorageFileCategory;
  processedBuffer: Buffer;
} {
  if (!buffer || buffer.length === 0) {
    throw new BadRequestException('Uploaded file is empty.');
  }
  if (hasExecutableSignature(buffer)) {
    throw new BadRequestException('Executable or binary program files are not permitted.');
  }

  const safeName = sanitizeFilename(originalName);
  const lastDot = safeName.lastIndexOf('.');
  const extension = lastDot > 0 ? safeName.slice(lastDot + 1).toLowerCase() : '';

  if (!extension || BLOCKED_EXTENSIONS.has(extension)) {
    throw new BadRequestException(`File type ".${extension || 'unknown'}" is not allowed for security reasons.`);
  }

  const spec = ALLOWED_FILE_SPECS[extension];
  const extraAllowed = getExtraAllowedExtensions();
  if (!spec && !extraAllowed.has(extension)) {
    throw new BadRequestException(`Unsupported file extension ".${extension}".`);
  }

  const normalizedMime = String(declaredMime || 'application/octet-stream').toLowerCase().split(';')[0].trim();
  let detectedMime = normalizedMime;
  let processedBuffer = buffer;

  // Magic-byte verification for common formats
  if (extension === 'pdf') {
    if (!buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      throw new BadRequestException('File content does not match PDF format.');
    }
    detectedMime = 'application/pdf';
  } else if (extension === 'png') {
    if (buffer.length < 8 || buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
      throw new BadRequestException('File content does not match PNG format.');
    }
    detectedMime = 'image/png';
  } else if (extension === 'jpg' || extension === 'jpeg') {
    if (buffer.length < 3 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) {
      throw new BadRequestException('File content does not match JPEG format.');
    }
    detectedMime = 'image/jpeg';
  } else if (extension === 'gif') {
    const sig = buffer.subarray(0, 6).toString('ascii');
    if (sig !== 'GIF87a' && sig !== 'GIF89a') {
      throw new BadRequestException('File content does not match GIF format.');
    }
    detectedMime = 'image/gif';
  } else if (extension === 'webp') {
    if (buffer.length < 12 || buffer.subarray(0, 4).toString('ascii') !== 'RIFF' || buffer.subarray(8, 12).toString('ascii') !== 'WEBP') {
      throw new BadRequestException('File content does not match WEBP format.');
    }
    detectedMime = 'image/webp';
  } else if (extension === 'svg') {
    processedBuffer = sanitizeSvgBuffer(buffer);
    detectedMime = 'image/svg+xml';
  } else if (['zip', 'docx', 'xlsx', 'pptx'].includes(extension)) {
    if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
      throw new BadRequestException(`File content does not match .${extension.toUpperCase()} archive structure.`);
    }
    detectedMime = spec?.mimes[0] || normalizedMime;
  } else if (extension === 'rar') {
    if (buffer.length < 4 || buffer.subarray(0, 4).toString('ascii') !== 'Rar!') {
      throw new BadRequestException('File content does not match RAR format.');
    }
    detectedMime = 'application/vnd.rar';
  } else if (extension === '7z') {
    if (buffer.length < 6 || buffer[0] !== 0x37 || buffer[1] !== 0x7a || buffer[2] !== 0xbc || buffer[3] !== 0xaf) {
      throw new BadRequestException('File content does not match 7Z format.');
    }
    detectedMime = 'application/x-7z-compressed';
  } else if (['txt', 'csv', 'rtf'].includes(extension)) {
    // Reject binary files disguised as text (check first 1024 bytes for null bytes)
    const sample = buffer.subarray(0, Math.min(1024, buffer.length));
    if (sample.includes(0x00)) {
      throw new BadRequestException(`File content is binary and does not match .${extension.toUpperCase()} text format.`);
    }
    detectedMime = spec?.mimes[0] || 'text/plain';
  }

  return {
    safeName,
    extension,
    mimeType: spec?.mimes[0] || normalizedMime,
    detectedMimeType: detectedMime,
    category: spec?.category || StorageFileCategory.OTHER,
    processedBuffer,
  };
}
