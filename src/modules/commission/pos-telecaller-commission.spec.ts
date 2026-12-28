import { Prisma } from '@prisma/client';
import { CommissionService } from './commission.service';
import { CommissionRulesService } from './commission-rules.service';

describe('POS Proposal Telecaller Attribution & Commission', () => {
  let service: CommissionService;
  let db: any;
  let ledger: any[];

  const makeRole = () => ({ id: 11, name: 'Telecaller' });

  beforeEach(() => {
    ledger = [];
    const rules = new CommissionRulesService({} as any);
    jest.spyOn(rules, 'resolveRole').mockResolvedValue(makeRole() as any);
    jest.spyOn(rules, 'applicable').mockResolvedValue({
      id: 70,
      name: 'Telecaller Standard',
      slabs: [{ id: 1, minAmount: 0, maxAmount: null, ratePercent: 10 }],
    } as any);
    jest.spyOn(rules, 'select').mockImplementation(async (_t, _r, amount) => {
      const amt = new Prisma.Decimal(amount).mul(10).div(100).toDecimalPlaces(2).toNumber();
      return {
        configuration: { id: 70, name: 'Telecaller Standard' },
        slab: { id: 1, name: 'Base Slab', ratePercent: 10 },
        total: amt,
      } as any;
    });

    db = {
      $transaction: jest.fn(async (fn: any) => fn(db)),
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
      paymentHistory: {
        findFirst: jest.fn(async ({ where }: any) => ({
          id: where.id,
          customerId: where.customerId,
          amount: where.id === 2 ? 5000 : 10000,
          status: 'SUCCESS',
          createdAt: new Date('2026-12-28T10:00:00Z'),
          metadata: { posProposalId: 55 },
        })),
      },
      posProposal: {
        findFirst: jest.fn().mockResolvedValue({ id: 55, assignedEmployeeId: 42 }),
      },
      invoice: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      customer: {
        findUnique: jest.fn().mockResolvedValue({
          id: 122,
          assignedEmployeeId: 9,
          createdByEmployeeId: 8,
          originLead: { id: 30, customerId: 1, convertedByEmployeeId: 7 },
        }),
      },
      employee: {
        findUnique: jest.fn(async ({ where }: any) => ({
          id: where.id,
          customerId: 1,
          firstName: where.id === 42 ? 'Priya' : 'Other',
          lastName: 'Telecaller',
          status: 'ACTIVE',
          commissionConfig: null,
          designation: { id: 2, name: 'Telecaller', commissionEnabled: true, commissionType: 'PERCENTAGE', commissionRate: 10 },
        })),
      },
      commission: {
        findUnique: jest.fn(async ({ where }: any) => ledger.find((r) => r.purchaseId === where.purchaseId) || null),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: ledger.length + 1, ...data };
          ledger.push(row);
          return row;
        }),
        findMany: jest.fn(async ({ where }: any) =>
          ledger.filter((r) => r.purchaseId === where.purchaseId && r.customerId === where.customerId),
        ),
        update: jest.fn(async ({ where, data }: any) => {
          const found = ledger.find((r) => r.id === where.id);
          if (found) Object.assign(found, data);
          return found;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          for (const r of ledger) {
            if (r.id === where.id) {
              Object.assign(r, data);
              count++;
            }
          }
          return { count };
        }),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };

    service = new CommissionService(db, rules);
  });

  it('awards commission to the selected telecaller (not lead converter/cashier) and deduplicates retries', async () => {
    const first = await service.calculateAndAwardCommission({
      customerId: 122,
      purchaseId: 1,
      purchaseAmount: 10000,
      planId: 3,
      orderId: 'order_1',
    });

    expect(first.employeeId).toBe(42);
    expect(first.posProposalId).toBe(55);
    expect(first.commissionAmount).toBe(1000);
    expect(first.calculationSnapshot.attributionSource).toBe('POS_TELECALLER');

    // Webhook retry with same purchaseId must return existing without duplicating
    const retry = await service.calculateAndAwardCommission({
      customerId: 122,
      purchaseId: 1,
      purchaseAmount: 10000,
      planId: 3,
      orderId: 'order_1',
    });
    expect(retry.id).toBe(first.id);
    expect(ledger).toHaveLength(1);
  });

  it('handles multiple installments and reverses on refund without altering snapshot', async () => {
    const inst1 = await service.calculateAndAwardCommission({
      customerId: 122,
      purchaseId: 1,
      purchaseAmount: 10000,
    });
    const inst2 = await service.calculateAndAwardCommission({
      customerId: 122,
      purchaseId: 2,
      purchaseAmount: 5000,
    });

    expect(inst1.commissionAmount).toBe(1000);
    expect(inst2.commissionAmount).toBe(500);
    expect(ledger).toHaveLength(2);

    const beforeSnap = JSON.stringify(inst2.calculationSnapshot);
    await service.handleRefundOrCancellation(2, 1);
    expect(inst2.status).toBe('CANCELLED');
    expect(JSON.stringify(inst2.calculationSnapshot)).toBe(beforeSnap);
  });

  it('falls back to lead converter when proposal has no telecaller attribution', async () => {
    db.posProposal.findFirst.mockResolvedValueOnce({ id: 55, assignedEmployeeId: null });
    const row = await service.calculateAndAwardCommission({
      customerId: 122,
      purchaseId: 1,
      purchaseAmount: 10000,
    });
    expect(row.employeeId).toBe(7);
    expect(row.calculationSnapshot.attributionSource).toBe('LEAD_CONVERSION');
  });
});
