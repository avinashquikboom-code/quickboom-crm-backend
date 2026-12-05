/** Ordered, idempotent stages of the deletion workflow. */
export const DELETION_STAGES = ['REVOKE_ACCESS', 'PERMANENT_DELETE', 'VERIFY'] as const;
export type DeletionStage = (typeof DELETION_STAGES)[number];

/** A request in one of these states counts as "open": it blocks a new request. */
export const OPEN_STATUSES = ['PENDING', 'APPROVED', 'PROCESSING', 'FAILED'] as const;

/** A PROCESSING row whose lock is older than this is considered crashed and re-claimed. */
export const STALE_LOCK_MS = 15 * 60 * 1000;

export const CONFIRMATION_TEXT =
  'I understand that my account deletion request will be reviewed by the administrator. If approved, my account and associated services will be permanently deleted according to the applicable data-retention policy.';

/** What the approval dialog / API documents as permanently deleted, cancelled, anonymized or retained. */
export const RETENTION_POLICY = {
  permanentlyDeleted: [
    'Login accounts of the customer workspace (users, roles, refresh tokens, sessions, device tokens)',
    'Monthly schedules, works, work tasks, tasks (with reviews, proofs, history) and visits',
    'Notifications (including FCM device tokens)',
    'WhatsApp conversation links to the customer',
  ],
  cancelled: [
    'Active / trial / pending subscriptions (status CANCELED, auto-renew off)',
    'Unfinished schedules, works, tasks, visits and open lead reminders (before deletion)',
  ],
  anonymized: [
    'Customer profile (name, company, email, phone, address, logo, domain, notes) when financial records exist',
  ],
  retained: [
    'Payments, invoices, installments, commissions (legal / accounting retention)',
    'Audit logs and this deletion request with its approval trail',
  ],
};
