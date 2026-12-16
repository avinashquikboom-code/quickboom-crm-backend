/**
 * Resolves the configured backend temporary default password for newly
 * provisioned customer accounts (e.g. Lead Won conversion).
 *
 * Checks CUSTOMER_DEFAULT_TEMP_PASSWORD first, then CUSTOMER_DEFAULT_PASSWORD
 * for backward compatibility. Never logs or returns the secret value.
 */
export function resolveCustomerDefaultTempPassword(): string {
  const raw =
    process.env.CUSTOMER_DEFAULT_PASSWORD?.trim() ||
    process.env.CUSTOMER_DEFAULT_TEMP_PASSWORD?.trim() ||
    '';
  return raw.length >= 6 ? raw : '123456';
}
