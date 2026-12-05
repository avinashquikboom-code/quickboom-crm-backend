/**
 * READ-ONLY audit: why WON leads are (or are not) visible in Admin Panel → CRM → Customers.
 *
 * Nothing is written. For every non-deleted lead in a WON stage it reports one reason:
 *   LISTED_AS_CUSTOMER   linked customer is live and its origin lead is WON
 *   LISTED_AS_LEAD_ROW   no customer record yet; shown as an unconverted lead row
 *   NO_CUSTOMER          no customer record (should be a lead row; if absent from the API, the lead query failed)
 *   CUSTOMER_ARCHIVED    linked customer is deleted/archived (intentionally hidden)
 *   CUSTOMER_SYSTEM      linked customer matches the system/admin exclusion list
 *   CUSTOMER_NOT_WON     linked customer exists but the list's WON check rejects it
 * It also reports possible duplicates (same phone or email on several live customers) for manual
 * review, and the real Customers API result (wonOnly, as the admin page calls it).
 *
 * Deliberately does NOT boot AppModule: that would run PrismaService.onModuleInit (schema/role
 * writes) and start cron schedulers against the target database. Only a plain PrismaClient and
 * CustomerService.findAll (read-only, Prisma-only) are used.
 *
 * Usage:  DATABASE_URL=... npm run customer:audit-won
 */
import { PrismaClient } from '@prisma/client';
import {
  CustomerService,
  SYSTEM_CUSTOMER_EXCLUSIONS,
  customerOriginIsWon,
  leadStageIsWon,
} from '../src/modules/customer/customer.service';

async function main() {
  const prisma = new PrismaClient();
  try {
    const customerService = new CustomerService(prisma as any, {} as any, {} as any);
    (customerService as any).logger = { log() {}, debug() {}, warn: console.warn, error: console.error };

    const candidates = await prisma.lead.findMany({
      where: {
        deletedAt: null,
        OR: [
          { status: { in: ['WON', 'CONVERTED'] as any } },
          { stage: { key: { in: ['WON', 'CONVERTED'] } } },
          { stage: { name: { contains: 'won', mode: 'insensitive' } } },
        ],
      },
      select: {
        id: true,
        customerId: true,
        status: true,
        stage: { select: { id: true, key: true, name: true } },
        convertedCustomer: { select: { id: true, deletedAt: true, isActive: true } },
      },
      orderBy: { id: 'asc' },
    });
    const wonLeads = candidates.filter((lead) => leadStageIsWon(lead));
    const notWonByListRule = candidates.filter((lead) => !leadStageIsWon(lead));

    const liveCustomerIds = wonLeads
      .map((lead) => lead.convertedCustomer)
      .filter((c) => c && !c.deletedAt)
      .map((c) => c!.id);
    const systemIds = new Set(
      (
        await prisma.customer.findMany({
          where: { id: { in: liveCustomerIds }, OR: SYSTEM_CUSTOMER_EXCLUSIONS },
          select: { id: true },
        })
      ).map((c) => c.id),
    );
    const originRows = await prisma.customer.findMany({
      where: { id: { in: liveCustomerIds } },
      select: {
        id: true,
        originLead: { select: { id: true, status: true, deletedAt: true, stage: { select: { key: true, name: true } } } },
        leads: { where: { deletedAt: null }, select: { id: true, status: true, deletedAt: true, stage: { select: { key: true, name: true } } } },
      },
    });
    const originWon = new Map(originRows.map((c) => [c.id, customerOriginIsWon(c)]));

    const rows = wonLeads.map((lead) => {
      const c = lead.convertedCustomer;
      let reason: string;
      if (!c) reason = 'NO_CUSTOMER';
      else if (c.deletedAt) reason = 'CUSTOMER_ARCHIVED';
      else if (systemIds.has(c.id)) reason = 'CUSTOMER_SYSTEM';
      else if (!originWon.get(c.id)) reason = 'CUSTOMER_NOT_WON';
      else reason = 'LISTED_AS_CUSTOMER';
      return { leadId: lead.id, tenantId: lead.customerId, stage: lead.stage?.key || lead.stage?.name || lead.status, customerId: c?.id ?? null, reason };
    });

    const byReason = rows.reduce<Record<string, number>>((acc, row) => {
      acc[row.reason] = (acc[row.reason] || 0) + 1;
      return acc;
    }, {});

    const dupPhones = await prisma.$queryRaw<Array<{ phone: string; ids: number[] }>>`
      SELECT phone, array_agg(id ORDER BY id) AS ids FROM customers
      WHERE "deletedAt" IS NULL AND phone IS NOT NULL AND phone <> ''
      GROUP BY phone HAVING COUNT(*) > 1`;
    const dupEmails = await prisma.$queryRaw<Array<{ email: string; ids: number[] }>>`
      SELECT lower(email) AS email, array_agg(id ORDER BY id) AS ids FROM customers
      WHERE "deletedAt" IS NULL AND email IS NOT NULL AND email <> ''
      GROUP BY lower(email) HAVING COUNT(*) > 1`;

    // Same call the admin Customers page makes (wonOnly, all statuses), paged through every page.
    const api: any = await customerService.findAll({ page: 1, limit: 100, wonOnly: true } as any, undefined);
    const apiRows: any[] = [...(api?.data || [])];
    for (let page = 2; page <= Number(api?.pagination?.totalPages || 1); page += 1) {
      const next: any = await customerService.findAll({ page, limit: 100, wonOnly: true } as any, undefined);
      apiRows.push(...(next?.data || []));
    }
    const apiLeadIds = new Set(apiRows.map((row) => String(row.leadId || '')).filter(Boolean));
    for (const row of rows) (row as any).inApiResponse = apiLeadIds.has(String(row.leadId));

    console.log(JSON.stringify({
      totalWonLeads: wonLeads.length,
      candidatesRejectedByWonRule: notWonByListRule.map((l) => ({ leadId: l.id, status: l.status, stage: l.stage })),
      liveCustomerRecords: await prisma.customer.count({ where: { deletedAt: null, NOT: SYSTEM_CUSTOMER_EXCLUSIONS } }),
      archivedCustomerRecords: await prisma.customer.count({ where: { deletedAt: { not: null } } }),
      wonLeadsByReason: byReason,
      wonLeadsMissingFromApi: rows.filter((row) => !(row as any).inApiResponse),
      possibleDuplicates: { phone: dupPhones, email: dupEmails },
      customersApi: { counts: api?.meta?.counts, total: api?.pagination?.total, returned: apiRows.length },
      wonLeads: rows,
    }, (_k, v) => (typeof v === 'bigint' ? Number(v) : v), 1));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error('WON customer audit failed:', error?.message || error);
  process.exitCode = 1;
});
