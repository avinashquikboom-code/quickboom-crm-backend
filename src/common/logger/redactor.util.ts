const SENSITIVE_KEYS = [
  'password',
  'passwordhash',
  'newpassword',
  'oldpassword',
  'confirmpassword',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'otp',
  'secret',
  'authorization',
  'apikey',
  'api_key',
  'paymentsecret',
  'razorpay_signature',
  'signature',
  'cardnumber',
  'cvv',
  'pin',
  'privatekey',
  'client_secret',
  'webhook_secret',
  'cookie',
];

export function redactString(input: string): string {
  if (!input) return input;
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1***REDACTED***')
    .replace(/(X-Amz-Signature=|X-Amz-Credential=|Signature=)[^&\s]+/gi, '$1***REDACTED***')
    .replace(/(postgresql:\/\/[^:]+:)[^@]+(@)/gi, '$1***REDACTED***$2');
}

export function redactSensitiveData(obj: any, depth = 0): any {
  if (obj === null || obj === undefined) return obj;
  if (depth > 8) return '[MaxDepth]';
  if (typeof obj === 'string') return redactString(obj);
  if (typeof obj !== 'object') return obj;
  if (Buffer.isBuffer(obj)) return `[Buffer ${obj.length} bytes]`;
  if (Array.isArray(obj)) return obj.slice(0, 50).map((item) => redactSensitiveData(item, depth + 1));

  const copy: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    const lowerKey = key.toLowerCase();
    if (SENSITIVE_KEYS.some((s) => lowerKey.includes(s))) {
      copy[key] = '***REDACTED***';
    } else if (typeof value === 'object' && value !== null) {
      copy[key] = redactSensitiveData(value, depth + 1);
    } else if (typeof value === 'string') {
      copy[key] = redactString(value);
    } else {
      copy[key] = value;
    }
  }
  return copy;
}

export function maskIdentifier(value?: string | null): string {
  if (!value) return 'unknown';
  const trimmed = String(value).trim();
  if (trimmed.includes('@')) {
    const [local, domain] = trimmed.split('@');
    const prefix = local.slice(0, 2);
    return `${prefix}***@${domain || '***'}`;
  }
  if (trimmed.length <= 4) return '****';
  return `${trimmed.slice(0, 2)}****${trimmed.slice(-4)}`;
}
