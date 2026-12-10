import { BadRequestException } from '@nestjs/common';

export type AttachmentCategory =
  | 'IMAGE'
  | 'VIDEO'
  | 'AUDIO'
  | 'PDF'
  | 'DOCUMENT'
  | 'ARCHIVE'
  | 'CODE';

export const DEFAULT_MAX_CHAT_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MB

const BLOCKED_EXECUTABLE_OR_SECRET_EXTS = new Set([
  'apk',
  'exe',
  'dll',
  'dmg',
  'msi',
  'bat',
  'cmd',
  'vbs',
  'ps1',
  'deb',
  'rpm',
  'appimage',
  'jar',
  'scr',
  'com',
  'pif',
  'pem',
  'key',
  'p12',
  'pfx',
  'crt',
  'cer',
  'der',
  'jks',
  'keystore',
]);

export const ALLOWED_CHAT_EXTENSIONS: Record<string, AttachmentCategory> = {
  // Documents
  pdf: 'PDF',
  doc: 'DOCUMENT',
  docx: 'DOCUMENT',
  xls: 'DOCUMENT',
  xlsx: 'DOCUMENT',
  ppt: 'DOCUMENT',
  pptx: 'DOCUMENT',
  txt: 'DOCUMENT',
  csv: 'DOCUMENT',
  rtf: 'DOCUMENT',
  // Images
  jpg: 'IMAGE',
  jpeg: 'IMAGE',
  png: 'IMAGE',
  webp: 'IMAGE',
  gif: 'IMAGE',
  svg: 'IMAGE',
  // Videos
  mp4: 'VIDEO',
  mov: 'VIDEO',
  webm: 'VIDEO',
  avi: 'VIDEO',
  // Audio
  mp3: 'AUDIO',
  wav: 'AUDIO',
  aac: 'AUDIO',
  m4a: 'AUDIO',
  ogg: 'AUDIO',
  // Archives
  zip: 'ARCHIVE',
  rar: 'ARCHIVE',
  '7z': 'ARCHIVE',
  tar: 'ARCHIVE',
  gz: 'ARCHIVE',
  // Development files
  json: 'CODE',
  xml: 'CODE',
  yaml: 'CODE',
  yml: 'CODE',
  md: 'CODE',
  log: 'CODE',
  sql: 'CODE',
  dart: 'CODE',
  java: 'CODE',
  kotlin: 'CODE',
  kt: 'CODE',
  swift: 'CODE',
  js: 'CODE',
  ts: 'CODE',
  jsx: 'CODE',
  tsx: 'CODE',
  html: 'CODE',
  css: 'CODE',
  scss: 'CODE',
  py: 'CODE',
  go: 'CODE',
  rs: 'CODE',
  php: 'CODE',
  c: 'CODE',
  cpp: 'CODE',
  h: 'CODE',
  hpp: 'CODE',
  sh: 'CODE',
};

export function extractSafeExtension(fileName: string): string {
  const lower = fileName.toLowerCase().trim();
  if (lower.endsWith('.env.example') || lower === 'env.example' || lower.endsWith('example.env')) {
    return 'env.example';
  }
  const idx = lower.lastIndexOf('.');
  if (idx < 0 || idx === lower.length - 1) return '';
  return lower.slice(idx + 1);
}

export function isSecretEnvFile(fileName: string): boolean {
  const base = (fileName.split(/[/\\]/).pop() || '').toLowerCase().trim();
  if (base === '.env.example' || base === 'env.example' || base.endsWith('.env.example')) {
    return false;
  }
  return base === '.env' || base.startsWith('.env.');
}

export function sanitizeSvgBuffer(buffer: Buffer): Buffer {
  let svg = buffer.toString('utf8');
  svg = svg
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?>[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, 'blocked:');
  return Buffer.from(svg, 'utf8');
}

function matchesMagicBytes(ext: string, buf: Buffer): boolean {
  if (buf.length < 4) return true; // tiny text/code files
  const hex4 = buf.subarray(0, 4).toString('hex').toLowerCase();

  switch (ext) {
    case 'png':
      return hex4 === '89504e47';
    case 'jpg':
    case 'jpeg':
      return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case 'gif':
      return buf.subarray(0, 3).toString('ascii') === 'GIF';
    case 'webp':
      return buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.length >= 12 && buf.subarray(8, 12).toString('ascii') === 'WEBP';
    case 'pdf':
      return buf.subarray(0, 4).toString('ascii') === '%PDF';
    case 'zip':
    case 'docx':
    case 'xlsx':
    case 'pptx':
      return hex4 === '504b0304' || hex4 === '504b0506' || hex4 === '504b0708';
    case 'rar':
      return buf.subarray(0, 4).toString('ascii') === 'Rar!';
    case '7z':
      return hex4 === '377abcaf';
    case 'gz':
      return buf[0] === 0x1f && buf[1] === 0x8b;
    case 'wav':
      return buf.subarray(0, 4).toString('ascii') === 'RIFF';
    case 'ogg':
      return buf.subarray(0, 4).toString('ascii') === 'OggS';
    default:
      return true;
  }
}

export function validateChatAttachment(
  file: Express.Multer.File,
  maxBytes = DEFAULT_MAX_CHAT_ATTACHMENT_BYTES,
): {
  originalFileName: string;
  storedFileName: string;
  extension: string;
  mimeType: string;
  attachmentType: AttachmentCategory;
  buffer: Buffer;
} {
  if (!file) throw new BadRequestException('File is required.');
  if (file.size <= 0) throw new BadRequestException('Empty files are not allowed.');
  if (file.size > maxBytes) {
    const mb = Math.round(maxBytes / (1024 * 1024));
    throw new BadRequestException(`Attachment size exceeds ${mb} MB limit.`);
  }

  const baseName = (file.originalname || 'file').split(/[/\\]/).pop() || 'file';
  if (isSecretEnvFile(baseName)) {
    throw new BadRequestException(
      'Secret-bearing .env files cannot be shared in chat. Share .env.example instead.',
    );
  }

  const ext = extractSafeExtension(baseName);
  if (!ext || BLOCKED_EXECUTABLE_OR_SECRET_EXTS.has(ext)) {
    throw new BadRequestException(
      `File type ".${ext || 'unknown'}" is prohibited for security reasons.`,
    );
  }

  const category =
    ext === 'env.example' ? 'CODE' : ALLOWED_CHAT_EXTENSIONS[ext];
  if (!category) {
    throw new BadRequestException(
      `Unsupported file extension ".${ext}".`,
    );
  }

  const mime = String(file.mimetype || 'application/octet-stream').toLowerCase();
  if (
    mime.includes('x-msdownload') ||
    mime.includes('x-dosexec') ||
    mime.includes('vnd.android.package-archive') ||
    mime.includes('x-apple-diskimage')
  ) {
    throw new BadRequestException('Executable MIME types are prohibited.');
  }

  if (!matchesMagicBytes(ext, file.buffer)) {
    throw new BadRequestException(
      `File signature does not match ".${ext}" extension.`,
    );
  }

  const cleaned = baseName.replace(/[^\w.\-() ]+/g, '_').trim().slice(0, 180) || 'file';
  const storedFileName = `${Date.now()}-${cleaned.replace(/\s+/g, '_')}`;
  const safeBuffer = ext === 'svg' ? sanitizeSvgBuffer(file.buffer) : file.buffer;

  return {
    originalFileName: cleaned,
    storedFileName,
    extension: ext,
    mimeType: mime,
    attachmentType: category,
    buffer: safeBuffer,
  };
}
