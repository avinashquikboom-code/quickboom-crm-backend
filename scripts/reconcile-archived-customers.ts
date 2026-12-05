import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { CustomerService } from '../src/modules/customer/customer.service';
import { PrismaService } from '../src/prisma/prisma.service';

async function main() {
  const apply = process.argv.includes('--apply');
  const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
  try {
    const prisma = app.get(PrismaService);
    const customerService = app.get(CustomerService);
    const archived = await prisma.customer.findMany({
      where: { deletedAt: { not: null } },
      select: { id: true },
      orderBy: { id: 'asc' },
    });

    console.log(`Archived customers found: ${archived.length}`);
    if (!apply) {
      console.log(`Customer IDs: ${archived.map(({ id }) => id).join(', ') || 'none'}`);
      console.log('Dry run only. Re-run with --apply to reconcile their pending operational records.');
      return;
    }

    let reconciled = 0;
    const actor = { role: 'SUPER_ADMIN', name: 'Archived Customer Data Reconciliation' };
    for (const { id } of archived) {
      const result = await customerService.remove(
        id,
        actor,
        'Reconcile pending operational records for previously archived customer',
      );
      console.log(JSON.stringify({
        customerId: id,
        subscriptionIds: result.affectedSubscriptionIds,
        scheduleIds: result.cancelledScheduleIds,
        workIds: result.cancelledWorkIds,
        taskIds: result.cancelledTaskIds,
        reminderIds: result.cancelledReminderIds,
        visitIds: result.cancelledVisitIds,
        bookingIds: result.cancelledBookingIds,
        queuedDeliveryIds: result.cancelledQueuedDeliveryIds,
      }));
      reconciled += 1;
    }
    console.log(`Archived customers reconciled: ${reconciled}`);
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  console.error('Archived customer reconciliation failed:', error?.message || error);
  process.exitCode = 1;
});
