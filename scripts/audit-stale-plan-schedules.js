/**
 * Audit (and optionally correct) stale / duplicate plan schedule Work rows for one customer.
 *
 * Finds:
 *   1. Unstarted work (SCHEDULED / ASSIGNED) that belongs to a deleted, CANCELED or EXPIRED
 *      subscription: these still show on employee calendars.
 *   2. Duplicate PLAN-GENERATED work inside ONE subscription: same normalized title, not cancelled
 *      (the exact key of the Work_subscriptionId_generationKey_active_key unique index).
 *      The most progressed row is kept (lowest id on ties); only unstarted extras are cancelled.
 *      Groups with more than one started row are reported for manual review and left untouched.
 *      Manually created work is never treated as a duplicate.
 *
 * Nothing is deleted. Corrections set Work.status = CANCELLED and pending WorkTask steps to
 * CANCELLED, in one transaction, with an audit log row. Completed work, payments and
 * subscriptions are never modified.
 *
 * Usage (dry run is the default):
 *   node scripts/audit-stale-plan-schedules.js --customer "Jai Ambe Kidswear"
 *   node scripts/audit-stale-plan-schedules.js --customer-id 42 --date 2026-12-05
 *   node scripts/audit-stale-plan-schedules.js --customer-id 42 --apply
 *   node scripts/audit-stale-plan-schedules.js --all            # every customer (summary)
 *   node scripts/audit-stale-plan-schedules.js --all --apply    # required before the unique-index migration
 */

const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

const UNSTARTED = ['SCHEDULED', 'ASSIGNED'];
// Workflow step WorkService.generatePlanSchedules attaches to every plan-generated activity.
const GENERATED_MARKER_TASK = '1. Asset & Content Preparation';
const INACTIVE_SUB = ['CANCELED', 'EXPIRED'];
const PROGRESS_RANK = {
  COMPLETED: 9, APPROVED: 8, CUSTOMER_REVIEW: 7, SUBMITTED: 6, UNDER_REVIEW: 6,
  REVISION_REQUESTED: 5, PROCESSING: 4, IN_PROGRESS: 4, BLOCKED: 3, ASSIGNED: 1, SCHEDULED: 0,
};

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const APPLY = process.argv.includes('--apply');
const ALL = process.argv.includes('--all');
const ymd = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '-');

async function resolveCustomer() {
  const id = Number(arg('--customer-id'));
  if (id > 0) return prisma.customer.findUnique({ where: { id }, select: { id: true, name: true, companyName: true } });
  const q = arg('--customer');
  if (!q) throw new Error('Pass --customer "<name>" or --customer-id <id>');
  const matches = await prisma.customer.findMany({
    where: { OR: [{ name: { contains: q, mode: 'insensitive' } }, { companyName: { contains: q, mode: 'insensitive' } }] },
    select: { id: true, name: true, companyName: true },
  });
  if (matches.length !== 1) {
    console.log('Customer matches:', matches);
    throw new Error(`Expected exactly one customer for "${q}", found ${matches.length}. Use --customer-id.`);
  }
  return matches[0];
}

async function auditCustomer(customer, verbose) {
  const log = verbose ? console.log : () => {};
  const table = verbose ? console.table : () => {};
  log(`\nCustomer: #${customer.id} ${customer.companyName || customer.name}`);

  const subs = await prisma.customerSubscription.findMany({
    where: { customerId: customer.id },
    include: { plan: { select: { name: true } } },
    orderBy: { createdAt: 'asc' },
  });
  log('\nSubscriptions:');
  table(subs.map((s) => ({
    id: s.id, plan: s.plan?.name, status: s.status, deletedAt: ymd(s.deletedAt),
    createdAt: s.createdAt.toISOString(), start: ymd(s.startDate), end: ymd(s.endDate),
  })));
  const inactiveSubIds = new Set(subs.filter((s) => s.deletedAt || INACTIVE_SUB.includes(s.status)).map((s) => s.id));

  const works = await prisma.work.findMany({
    where: { customerId: customer.id },
    select: {
      id: true, subscriptionId: true, title: true, scheduledDate: true, scheduledTime: true, status: true, assignedToId: true, createdAt: true,
      tasks: { where: { title: GENERATED_MARKER_TASK }, select: { id: true }, take: 1 },
    },
    orderBy: { id: 'asc' },
  });
  for (const w of works) w.generated = w.tasks.length > 0;

  const focusDate = arg('--date');
  if (focusDate && verbose) {
    console.log(`\nWork scheduled on ${focusDate}:`);
    console.table(works.filter((w) => ymd(w.scheduledDate) === focusDate).map((w) => ({
      id: w.id, subscriptionId: w.subscriptionId, subInactive: inactiveSubIds.has(w.subscriptionId),
      title: w.title, generated: w.generated, time: w.scheduledTime, status: w.status, assignedToId: w.assignedToId, createdAt: w.createdAt.toISOString(),
    })));
  }

  // 1. Stale unstarted work of inactive subscriptions
  const stale = works.filter((w) => w.subscriptionId && inactiveSubIds.has(w.subscriptionId) && UNSTARTED.includes(w.status));

  // 2. Duplicate plan-generated activities within one subscription (excluding rows already marked stale)
  const staleIds = new Set(stale.map((w) => w.id));
  const groups = new Map();
  for (const w of works) {
    if (w.status === 'CANCELLED' || staleIds.has(w.id) || !w.subscriptionId || !w.generated) continue;
    const key = `${w.subscriptionId}|${w.title.trim().toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(w);
  }
  const duplicates = [];
  const manualReview = [];
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    const started = rows.filter((r) => !UNSTARTED.includes(r.status));
    if (started.length > 1) { manualReview.push(rows); continue; }
    const keep = [...rows].sort((a, b) => (PROGRESS_RANK[b.status] ?? 2) - (PROGRESS_RANK[a.status] ?? 2) || a.id - b.id)[0];
    for (const r of rows) if (r.id !== keep.id) duplicates.push({ ...r, keptId: keep.id });
  }

  log(`\nStale unstarted work of inactive subscriptions: ${stale.length}`);
  if (stale.length) table(stale.map((w) => ({ id: w.id, subscriptionId: w.subscriptionId, title: w.title, date: ymd(w.scheduledDate), status: w.status })));
  log(`\nDuplicate plan activities inside one subscription: ${duplicates.length}`);
  if (duplicates.length) table(duplicates.map((w) => ({ id: w.id, keptId: w.keptId, subscriptionId: w.subscriptionId, title: w.title, date: ymd(w.scheduledDate), status: w.status })));
  if (manualReview.length) {
    console.log(`\nCustomer #${customer.id}: duplicate groups with several STARTED rows (left untouched, review manually): ${manualReview.length}`);
    for (const g of manualReview) console.table(g.map((w) => ({ id: w.id, subscriptionId: w.subscriptionId, title: w.title, status: w.status })));
  }

  const toCancel = [...stale.map((w) => w.id), ...duplicates.map((w) => w.id)];
  const result = { customerId: customer.id, name: customer.companyName || customer.name, stale: stale.length, duplicates: duplicates.length, manualReview: manualReview.length, cancelled: 0 };
  if (!APPLY || toCancel.length === 0) return result;

  await prisma.$transaction(async (tx) => {
    const res = await tx.work.updateMany({ where: { id: { in: toCancel }, status: { in: UNSTARTED } }, data: { status: 'CANCELLED' } });
    await tx.workTask.updateMany({ where: { workId: { in: toCancel }, status: 'PENDING' }, data: { status: 'CANCELLED' } });
    await tx.auditLog.create({
      data: {
        action: 'CANCEL_STALE_PLAN_SCHEDULES',
        module: 'WORKS',
        customerId: customer.id,
        details: {
          staleWorkIds: stale.map((w) => w.id),
          duplicateWorkIds: duplicates.map((w) => ({ id: w.id, keptId: w.keptId })),
          cancelledCount: res.count,
          timestamp: new Date().toISOString(),
        },
      },
    });
    result.cancelled = res.count;
  });
  return result;
}

async function main() {
  let results;
  if (ALL) {
    const customers = await prisma.customer.findMany({
      where: { works: { some: { status: { not: 'CANCELLED' } } } },
      select: { id: true, name: true, companyName: true },
      orderBy: { id: 'asc' },
    });
    results = [];
    for (const c of customers) results.push(await auditCustomer(c, false));
    const affected = results.filter((r) => r.stale || r.duplicates || r.manualReview);
    console.log(`\nCustomers scanned: ${results.length}, with issues: ${affected.length}`);
    if (affected.length) console.table(affected);
  } else {
    const customer = await resolveCustomer();
    if (!customer) throw new Error('Customer not found');
    results = [await auditCustomer(customer, true)];
  }
  const would = results.reduce((n, r) => n + r.stale + r.duplicates, 0);
  const review = results.reduce((n, r) => n + r.manualReview, 0);
  if (APPLY) console.log(`\nAPPLIED: ${results.reduce((n, r) => n + r.cancelled, 0)} work row(s) set to CANCELLED.`);
  else console.log(`\nDRY RUN: ${would} work row(s) would be set to CANCELLED. Re-run with --apply to correct.`);
  if (review) console.log(`${review} duplicate group(s) need manual review; the unique-index migration will refuse to run until they are resolved.`);
}

main()
  .catch((e) => { console.error(e.message || e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
