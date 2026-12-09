import * as crypto from 'crypto';

function getKey(): Buffer {
  const secret =
    process.env.TELEPHONY_ENCRYPTION_KEY ||
    process.env.STORAGE_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    'qb-telephony-dev-key';
  return crypto.scryptSync(secret, 'qb-telephony-salt', 32);
}

export function encryptTelephonySecret(plain: string): string {
  const key = getKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

export function decryptTelephonySecret(payload?: string | null): string | null {
  if (!payload) return null;
  const parts = payload.split(':');
  if (parts.length !== 3) return null;
  const [ivHex, tagHex, encHex] = parts;
  const key = getKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([
    decipher.update(Buffer.from(encHex, 'hex')),
    decipher.final(),
  ]).toString('utf8');
}

export function maskSecret(value?: string | null): string | null {
  if (!value) return null;
  return '••••••••••••';
}

export function normalizePhoneDigits(raw?: string | null): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length >= 10) {
    return digits.slice(-10);
  }
  return digits;
}

export function formatE164India(raw?: string | null): string {
  const d10 = normalizePhoneDigits(raw);
  if (d10.length === 10) return `+91${d10}`;
  return String(raw || '').trim();
}
