import { BadRequestException } from '@nestjs/common';

export const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
export const STATE_CODE_REGEX = /^[0-9]{2}$/;
export const SANDBOX_TEST_GSTIN = '00AAAAA0000A1ZT';

export const INDIAN_STATE_CODES: Record<string, string> = {
  '01': 'Jammu & Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '25': 'Daman & Diu',
  '26': 'Dadra & Nagar Haveli',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman & Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
  '97': 'Other Territory',
  '99': 'Centre Jurisdiction',
};

const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function computeGstinChecksumChar(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const code = GSTIN_CHARS.indexOf(first14[i]);
    if (code < 0) return '';
    const factor = i % 2 === 0 ? 1 : 2;
    const prod = code * factor;
    const hash = Math.floor(prod / 36) + (prod % 36);
    sum += hash;
  }
  const rem = sum % 36;
  const checkIndex = (36 - rem) % 36;
  return GSTIN_CHARS[checkIndex];
}

export interface GstinValidationResult {
  normalized: string;
  isValidFormat: boolean;
  checksumValid: boolean;
  stateCode: string;
  stateName: string | null;
  verificationStatus: 'FORMAT_VALIDATED';
  officialVerificationStatus: 'OFFICIAL_VERIFICATION_PENDING';
}

export function validateAndParseGstin(
  raw: string,
  options?: { allowSandboxTestGstin?: boolean },
): GstinValidationResult {
  const normalized = String(raw || '').trim().toUpperCase();
  if (options?.allowSandboxTestGstin && normalized === SANDBOX_TEST_GSTIN) {
    return {
      normalized,
      isValidFormat: true,
      checksumValid: true,
      stateCode: '00',
      stateName: 'Sandbox Test State',
      verificationStatus: 'FORMAT_VALIDATED',
      officialVerificationStatus: 'OFFICIAL_VERIFICATION_PENDING',
    };
  }
  if (!GSTIN_REGEX.test(normalized)) {
    throw new BadRequestException(
      `Invalid GSTIN format "${normalized}". Expected 15-character Indian GSTIN (e.g., 24AHXPS1640L1ZR).`,
    );
  }
  const stateCode = normalized.slice(0, 2);
  const stateName = INDIAN_STATE_CODES[stateCode] || null;
  if (!stateName) {
    throw new BadRequestException(`Invalid Indian GST state code "${stateCode}" in GSTIN.`);
  }
  const expectedCheck = computeGstinChecksumChar(normalized.slice(0, 14));
  const checksumValid = expectedCheck === normalized[14];
  if (!checksumValid) {
    throw new BadRequestException(
      `Invalid GSTIN checksum for "${normalized}". Please verify the 15-character GSTIN.`,
    );
  }

  return {
    normalized,
    isValidFormat: true,
    checksumValid,
    stateCode,
    stateName,
    verificationStatus: 'FORMAT_VALIDATED',
    officialVerificationStatus: 'OFFICIAL_VERIFICATION_PENDING',
  };
}
