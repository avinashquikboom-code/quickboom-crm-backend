/**
 * PERMANENTLY delete ONE customer (and all of its data) using the same CustomerService.remove()
 * the admin panel uses. Dry run is the default and writes nothing.
 *
 *   # 1. dry run: shows the match and what would be deleted
 *   DATABASE_URL=... npm run customer:purge -- --name "Sibex Fitness"
 *   DATABASE_URL=... npm run customer:purge -- --id 123
 *
 *   # 2. real delete: needs the exact customer name and a reason
 *   DATABASE_URL=... npm run customer:purge -- --id 123 --apply \
 *       --confirm-name "Sibex Fitness" --reason "Deleted customer still on employee calendar"
 *
 * Safety: refuses unless exactly ONE customer matches; --apply needs --confirm-name equal to the
 * customer's name (case-insensitive) and a --reason; system/admin customers are refused.
 * Does not boot AppModule (no schema writes, no cron jobs): plain PrismaClient only.
 * Permanent: invoices, payments and payroll of that customer are removed too. Back up first.
 */
import { PrismaClient } from '@prisma/client';
import { CustomerService, SYSTEM_CUSTOMER_EXCLUSIONS } from '../src/modules/customer/customer.service';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const idArg = arg('id');
  const nameArg = arg('name')?.trim();
  if (!idArg && !nameArg) throw new Error('Give --id <customerId> or --name "<customer name>".');

  const prisma = new PrismaClient();
  try {
    const where: any = idArg
      ? { id: Number(idArg) }
      : { OR: [{ name: { contains: nameArg, mode: 'insensitive' } }, { companyName: { contains: nameArg, mode: 'insensitive' } }] };
    const matches = await prisma.customer.findMany({
      where,
      select: { id: true, name: true, companyName: true, email: true, phone: true, leadId: true, isActive: true, deletedAt: true },
      orderBy: { id: 'asc' },
    });
    console.log(`Matches (${matches.length}):`);
    console.table(matches);
    if (matches.length !== 1) {
      throw new Error(matches.length === 0 ? 'No customer matched.' : 'More than one match: re-run with --id <exact id>. Nothing was changed.');
    }
    const target = matches[0];
    const isSystem = await prisma.customer.count({ where: { id: target.id, OR: SYSTEM_CUSTOMER_EXCLUSIONS } });
    if (isSystem) throw new Error('Refusing: this is a system/admin customer.');

    const n = target.id;
    const counts = {
      works: await prisma.work.count({ where: { customerId: n } }),
      subscriptions: await prisma.customerSubscription.count({ where: { customerId: n } }),
      monthlySchedules: await prisma.monthlySchedule.count({ where: { customerId: n } }),
      tasks: await prisma.task.count({ where: { customerId: n } }),
      invoices: await prisma.invoice.count({ where: { customerId: n } }),
      payments: await prisma.paymentHistory.count({ where: { customerId: n } }),
      leads: await prisma.lead.count({ where: { customerId: n } }),
      employees: await prisma.employee.count({ where: { customerId: n } }),
      users: await prisma.user.count({ where: { customerId: n } }),
    };
    console.log(`Would permanently delete customer #${n} "${target.name}" and its data:`);
    console.table(counts);

    if (!apply) {
      console.log('Dry run only. Nothing was changed. Add --apply --confirm-name "<name>" --reason "<why>" to delete.');
      return;
    }
    const reason = arg('reason')?.trim();
    const confirmName = arg('confirm-name')?.trim();
    if (!reason) throw new Error('--reason is required with --apply.');
    if (!confirmName || confirmName.toLowerCase() !== String(target.name).trim().toLowerCase()) {
      throw new Error(`--confirm-name must equal the customer name exactly ("${target.name}"). Nothing was changed.`);
    }

    const service = new CustomerService(prisma as any, {} as any, {} as any);
    const result: any = await service.remove(n, { id: null, role: 'SUPER_ADMIN', name: 'Purge script' }, reason);
    const gone = !(await prisma.customer.findUnique({ where: { id: n } }));
    console.log(JSON.stringify({ deleted: gone, customerId: n, status: result?.deletionStatus }, null, 1));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error('Purge failed:', error?.message || error);
  process.exitCode = 1;
});
