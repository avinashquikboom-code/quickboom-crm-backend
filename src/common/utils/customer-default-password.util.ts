import * as bcrypt from 'bcrypt';

/**
 * Resolves the configured backend temporary default password for newly
 * provisioned customer accounts (e.g. Lead Won conversion).
 *
 * CUSTOMER_DEFAULT_PASSWORD takes precedence over CUSTOMER_DEFAULT_TEMP_PASSWORD
 * when both are set. Never logs or returns the secret value to API callers.
 */
export function resolveCustomerDefaultTempPassword(): string {
  const raw =
    process.env.CUSTOMER_DEFAULT_PASSWORD?.trim() ||
    process.env.CUSTOMER_DEFAULT_TEMP_PASSWORD?.trim() ||
    '';
  return raw.length >= 6 ? raw : '123456';
}

/** Single bcrypt cost/algorithm for customer passwords (Admin set/reset, Lead Won, repair). */
export const CUSTOMER_PASSWORD_BCRYPT_ROUNDS = 10;

export function hashCustomerPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, CUSTOMER_PASSWORD_BCRYPT_ROUNDS);
}
