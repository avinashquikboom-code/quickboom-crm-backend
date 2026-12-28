import { PosBillingService } from './pos-billing.service';

describe('PosBillingService - plan content saved on generated proposals', () => {
  it('copies each plan\'s own features and leaves custom rows without any', async () => {
    const plans: Record<number, any> = {
      1: { id: 1, name: 'Alpha', features: ['A1', 'A2'], storageLimit: BigInt(5368709120) },
      2: { id: 2, name: 'Beta', features: ['B1'] },
    };
    let saved: any;
    const prisma: any = {
      generalSetting: { findUnique: jest.fn().mockResolvedValue(null) },
      plan: { findFirst: jest.fn().mockImplementation(async ({ where }: any) => plans[where.id]) },
      customer: { findFirst: jest.fn().mockResolvedValue({ id: 10, name: 'Acme' }) },
      customerGstProfile: { findFirst: jest.fn().mockResolvedValue(null) },
      contact: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      employee: { findFirst: jest.fn().mockResolvedValue({ id: 3, firstName: 'Asha' }) },
      posProposal: {
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          saved = data.items.create;
          return { id: 1, ...data };
        }),
      },
      $transaction: jest.fn().mockImplementation(async (fn: any) => fn(prisma)),
    };

    await new PosBillingService(prisma).generateProposalOnly(
      {
        customerId: 10,
        assignedEmployeeId: 3,
        items: [
          { planId: 1, name: 'Alpha', qty: 1, price: 100 },
          { planId: 2, name: 'Beta', qty: 1, price: 100 },
          { name: 'Custom work', qty: 1, price: 100 },
        ],
      },
      { id: 1, role: 'ADMIN', roleType: 'ADMIN', customerId: 1 },
    );

    expect(saved.map((i: any) => i.planSnapshot.features)).toEqual([['A1', 'A2'], ['B1'], undefined]);
    expect(saved[0].planSnapshot.storageLimit).toBe(5368709120);
  });
});
