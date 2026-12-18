import { ForbiddenException } from '@nestjs/common';
import { assertCustomerLeadWon, CUSTOMER_LEAD_NOT_WON_MESSAGE } from '../../common/utils/customer-account-state.util';

describe('Customer App Login – WON Lead Gate', () => {
  const makePrisma = (lead: any) => ({
    customer: {
      findUnique: jest.fn(async () => ({ leadId: lead?.id ?? 100 })),
    },
    lead: {
      findFirst: jest.fn(async () => lead),
    },
  });

  const customerUser = {
    id: 1,
    customerId: 10,
    employee: null,
    customer: { id: 10, leadId: 100, isActive: true, deletedAt: null },
    userRoles: [],
  };

  it.each([
    ['NEW', { id: 100, status: 'NEW', stage: { key: 'NEW', name: 'New' } }],
    ['QUALIFIED', { id: 100, status: 'QUALIFIED', stage: { key: 'QUALIFIED', name: 'Qualified' } }],
    ['PROPOSAL_SENT', { id: 100, status: 'PROPOSAL_SENT', stage: { key: 'PROPOSAL_SENT', name: 'Proposal Sent' } }],
    ['NEGOTIATION', { id: 100, status: 'NEGOTIATION', stage: { key: 'NEGOTIATION', name: 'Negotiation' } }],
    ['LOST', { id: 100, status: 'LOST', stage: { key: 'LOST', name: 'Lost' } }],
    ['DELETED/MISSING', null],
  ])('denies login/access when lead stage is %s', async (_label, lead) => {
    const prisma = makePrisma(lead);
    await expect(assertCustomerLeadWon(prisma, customerUser)).rejects.toThrow(ForbiddenException);
    await assertCustomerLeadWon(prisma, customerUser).catch((err) => {
      expect(err.getResponse()).toMatchObject({
        statusCode: 403,
        code: 'LEAD_NOT_WON',
        message: CUSTOMER_LEAD_NOT_WON_MESSAGE,
      });
    });
  });

  it('allows login/access when lead stage is WON (including via stage.key or status=WON)', async () => {
    await expect(
      assertCustomerLeadWon(makePrisma({ id: 100, status: 'WON', stage: { key: 'WON', name: 'Won' } }), customerUser),
    ).resolves.toBeUndefined();

    await expect(
      assertCustomerLeadWon(makePrisma({ id: 100, status: 'ACTIVE', stage: { key: 'CLOSED_WON', name: 'Closed Won' } }), customerUser),
    ).resolves.toBeUndefined();
  });

  it('skips lead check for employee and platform admin accounts', async () => {
    const prisma = makePrisma({ id: 100, status: 'LOST', stage: { key: 'LOST', name: 'Lost' } });
    await expect(
      assertCustomerLeadWon(prisma, { ...customerUser, employee: { id: 5, customerId: 10 } }),
    ).resolves.toBeUndefined();
    await expect(
      assertCustomerLeadWon(prisma, { ...customerUser, userRoles: [{ role: { type: 'SUPER_ADMIN', name: 'Super Admin' } }] }),
    ).resolves.toBeUndefined();
  });
});
