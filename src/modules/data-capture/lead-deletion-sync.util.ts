export const LEAD_DELETED_STATUS = 'LEAD_DELETED';

export interface LeadDeletionActor {
  id?: number | null;
  name?: string | null;
  role?: string | null;
}

/**
 * Marks Data Capture records whose CRM lead was deleted as LEAD_DELETED.
 *
 * The link is DataCapturePlace.importedLeadId === Lead.id, restricted to the lead's own tenant.
 * Never matches by name/phone/email. Captured business data is untouched; the importedLeadId is
 * kept as history. Call BEFORE a hard delete so the lead's tenant can still be read.
 * Accepts a Prisma client or transaction client. Returns affected capture ids.
 */
export async function markCapturesLeadDeleted(
  db: any,
  leadIds: Array<number | null | undefined>,
  actor?: LeadDeletionActor,
  deletedAt: Date = new Date(),
  source = 'LEAD_DELETE',
): Promise<number[]> {
  const ids = Array.from(new Set(leadIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)));
  if (!ids.length || !db?.dataCapturePlace?.findMany || !db?.lead?.findMany) return [];

  const leads: Array<{ id: number; customerId: number }> = await db.lead.findMany({
    where: { id: { in: ids } },
    select: { id: true, customerId: true },
  });
  const affected: number[] = [];
  for (const lead of leads) {
    const places: Array<{ id: number; status: string | null }> = await db.dataCapturePlace.findMany({
      where: {
        importedLeadId: lead.id,
        customerId: lead.customerId,
        deletedAt: null,
        NOT: { status: LEAD_DELETED_STATUS },
      },
      select: { id: true, status: true },
    });
    for (const place of places) {
      await db.dataCapturePlace.update({
        where: { id: place.id },
        data: {
          status: LEAD_DELETED_STATUS,
          isImported: false,
          leadDeletedAt: deletedAt,
          leadDeletedById: actor?.id ? Number(actor.id) : null,
        },
      });
      affected.push(place.id);
      await db.auditLog?.create?.({
        data: {
          customerId: lead.customerId,
          userId: actor?.id ? Number(actor.id) : undefined,
          userName: actor?.name || 'System',
          userRole: actor?.role || 'SYSTEM',
          source: 'ADMIN_PANEL',
          action: 'LEAD_DELETED_SYNC',
          module: 'DATA_CAPTURE',
          entityType: 'DataCapturePlace',
          entityId: String(place.id),
          description: `Data Capture record #${place.id} marked LEAD_DELETED because CRM lead #${lead.id} was deleted.`,
          details: { leadId: lead.id, previousStatus: place.status, trigger: source },
        },
      });
    }
  }
  return affected;
}

export function actorFromUser(user: any): LeadDeletionActor {
  return {
    id: user?.id ? Number(user.id) : null,
    name: [user?.firstName, user?.lastName].filter(Boolean).join(' ') || user?.name || user?.email || null,
    role: user?.role ? String(user.role) : null,
  };
}
