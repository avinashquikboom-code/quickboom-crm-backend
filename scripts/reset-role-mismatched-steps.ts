import { TaskStatus } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorkPermissionService } from '../src/modules/work/work-permission.service';
import {
  OPEN_WORK_STATUSES,
  applyRoleStepFixes,
  planRoleStepFixes,
} from '../src/modules/work/role-step-cleanup';

/**
 * Moves pipeline steps that were given to someone whose role does not do them (old allocation), on work that
 * has not started yet. See src/modules/work/role-step-cleanup.ts for the rules.
 *
 *   Dry run (default, changes nothing):
 *     npm run work:reset-role-steps -- [--customer=<customerId>]
 *   Apply (writes), only after a database backup:
 *     DB_BACKUP_CONFIRMED=yes npm run work:reset-role-steps -- --apply [--customer=<customerId>]
 *
 * Save the output of an --apply run: each "fix" line holds the step's previous assignee (`from`), which is
 * what you need to revert a step: UPDATE "WorkTask" SET "assignedToId" = <from> WHERE id = <stepId>;
 */
async function main() {
  const apply = process.argv.includes('--apply');
  const customerArg = process.argv.find((arg) => arg.startsWith('--customer='));
  const customerId = customerArg ? Number(customerArg.split('=')[1]) : undefined;
  if (customerArg && (!customerId || Number.isNaN(customerId))) {
    throw new Error(`Invalid --customer value: ${customerArg}`);
  }
  if (apply && process.env.DB_BACKUP_CONFIRMED !== 'yes') {
    throw new Error('Refusing to write. Take a database backup first, then run again with DB_BACKUP_CONFIRMED=yes.');
  }

  const prisma = new PrismaService();
  await prisma.$connect();
  try {
    const permissions = new WorkPermissionService(prisma);

    const rows = await prisma.workTask.findMany({
      where: {
        status: TaskStatus.PENDING,
        assignedToId: { not: null },
        work: {
          status: { in: OPEN_WORK_STATUSES },
          ...(customerId ? { customerId } : {}),
        },
      },
      select: {
        id: true,
        title: true,
        status: true,
        assignedToId: true,
        work: {
          select: { id: true, status: true, customerId: true, assignedToId: true, editorId: true },
        },
      },
      orderBy: { id: 'asc' },
    });

    const { fixes, skipped } = await planRoleStepFixes(rows, async (employeeId, forCustomerId) => {
      try {
        return await permissions.getAllowedActivityTypesForEmployee(employeeId, forCustomerId);
      } catch {
        return null;
      }
    });

    console.log(
      JSON.stringify({
        mode: apply ? 'apply' : 'dry-run',
        scope: customerId ? `customer ${customerId}` : 'all customers',
        stepsChecked: rows.length,
        fixes: fixes.length,
        skipped: skipped.length,
      }),
    );
    for (const fix of fixes) console.log(JSON.stringify({ fix }));
    for (const skip of skipped) console.log(JSON.stringify({ skipped: skip }));

    if (!apply) {
      console.log('Dry run only. Nothing was changed.');
      return;
    }

    const result = await applyRoleStepFixes(prisma, fixes);
    console.log(JSON.stringify({ applied: result }));
    if (result.conflicts > 0) {
      console.log(`${result.conflicts} step(s) changed since the plan was made and were left as they are.`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error('Role step reset failed:', error?.message || error);
  process.exitCode = 1;
});
