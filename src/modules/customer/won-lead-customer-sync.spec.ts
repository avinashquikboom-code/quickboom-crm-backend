import { Logger } from '@nestjs/common';
import { LeadService } from '../lead/lead.service';
import { CustomerService, leadStageIsWon } from './customer.service';

const p2002 = (field: string) => Object.assign(new Error(`Unique constraint failed on ${field}`), { code: 'P2002', meta: { target: [field] } });

function leadServiceWith(prisma: any): LeadService {
  const service = Object.create(LeadService.prototype) as any;
  service.prisma = prisma;
  service.logger = new Logger('test');
  service.assignProposedPlanToConvertedCustomer = jest.fn().mockResolvedValue(null);
  return service;
}

const wonLead = {
  id: 651,
  customerId: 1,
  status: 'WON',
  stage: { key: 'CLOSED_WON', name: 'Closed Won' },
  companyName: 'Acme Bakery',
  firstName: 'Riya',
  email: 'not-an-email',
  phone: null,
  website: 'https://acmebakery.in',
  employeeId: null,
};

describe('CLOSED_WON lead -> customer conversion', () => {
  it('recognises CLOSED_WON / "Closed Won" stages as won', () => {
    expect(leadStageIsWon({ stage: { key: 'CLOSED_WON', name: 'Closed Won' } })).toBe(true);
    expect(leadStageIsWon({ stage: { key: 'CUSTOM_7', name: 'Closed - Won' } })).toBe(true);
    expect(leadStageIsWon({ stage: { key: 'PROPOSAL_SENT', name: 'Proposal Sent' }, status: 'WON' })).toBe(false);
    const service = leadServiceWith({});
    expect((service as any).isStrictWonStage('WON', 'Closed Won', 'CLOSED_WON')).toBe(true);
  });

  it('a concurrent conversion that loses the leadId race links the existing customer instead of failing', async () => {
    const existing = { id: 88, name: 'Acme Bakery', leadId: 651, deletedAt: null, email: null };
    const prisma: any = {
      customer: {
        findFirst: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(existing),
        create: jest.fn().mockRejectedValue(p2002('leadId')),
      },
      user: { findFirst: jest.fn() },
      employee: { findFirst: jest.fn().mockResolvedValue(null) },
      lead: { update: jest.fn() },
    };
    const result = await leadServiceWith(prisma).handleLeadWonCustomerConversion(1, wonLead, 5, 'Proposal Sent', 'Closed Won');
    expect(result.customerId).toBe(88);
    expect(result.isNew).toBe(false);
    expect(prisma.customer.create).toHaveBeenCalledTimes(1);
  });

  it('a website domain already used by another customer does not block conversion', async () => {
    const prisma: any = {
      customer: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn()
          .mockRejectedValueOnce(p2002('domain'))
          .mockResolvedValueOnce({ id: 90, name: 'Acme Bakery', leadId: 651 }),
      },
      user: { findFirst: jest.fn() },
      employee: { findFirst: jest.fn().mockResolvedValue(null) },
      lead: { update: jest.fn() },
    };
    const result = await leadServiceWith(prisma).handleLeadWonCustomerConversion(1, wonLead, 5, 'Proposal Sent', 'Closed Won');
    expect(result.customerId).toBe(90);
    expect(result.isNew).toBe(true);
    expect(prisma.customer.create.mock.calls[1][0].data.domain).toBeUndefined();
    expect(prisma.customer.create.mock.calls[1][0].data.leadId).toBe(651);
  });
});

describe('customer status derives from verified subscriptions', () => {
  const service = Object.create(CustomerService.prototype) as CustomerService;
  const future = new Date(Date.now() + 30 * 86400000);
  it.each([
    ['no subscription', [], 'INACTIVE'],
    ['pending (payment not verified)', [{ id: 1, status: 'PENDING', startDate: new Date(), endDate: future, payments: [] }], 'INACTIVE'],
    ['verified active', [{ id: 1, status: 'ACTIVE', startDate: new Date(Date.now() - 86400000), endDate: future, payments: [] }], 'ACTIVE'],
  ])('%s -> %s', (_label, subscriptions, expected) => {
    expect(service.computeCustomerStatus({ id: 5, isActive: true, subscriptions })).toBe(expected);
  });
});

describe('won-lead reconciliation backfill', () => {
  function customerServiceWith(prisma: any) {
    const service = Object.create(CustomerService.prototype) as any;
    service.prisma = prisma;
    service.logger = new Logger('test');
    return service as CustomerService;
  }
  const lead = (id: number, extra: any = {}) => ({
    id, customerId: 1, deletedAt: null, status: 'WON', stage: { key: 'CLOSED_WON', name: 'Closed Won' },
    companyName: `Lead ${id}`, email: null, phone: null, website: null, convertedCustomer: null, employeeId: 4, employee: { firstName: 'Sam', department: null }, ...extra,
  });

  it('dry run lists what it would do and writes nothing', async () => {
    const prisma: any = {
      lead: { findMany: jest.fn().mockResolvedValue([lead(1), lead(2, { convertedCustomer: { id: 70, deletedAt: null } })]) },
      customer: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), create: jest.fn(), update: jest.fn() },
    };
    const report: any = await customerServiceWith(prisma).backfillWonLeads(undefined, { dryRun: true });
    expect(report.reconciled).toEqual([{ leadId: 1, customerId: null, action: 'WOULD_CREATE' }]);
    expect(report.existingCustomers).toBe(1);
    expect(prisma.customer.create).not.toHaveBeenCalled();
    expect(prisma.customer.update).not.toHaveBeenCalled();
  });

  it('one failing record is reported and does not abort the run; linking never overwrites an assignment', async () => {
    const prisma: any = {
      lead: { findMany: jest.fn().mockResolvedValue([
        lead(1),
        lead(2, { email: 'owner@two.in' }),
        lead(3),
      ]) },
      customer: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([{ id: 55, email: 'owner@two.in', phone: '9', assignedEmployeeId: 9, assignedTeamId: 2 }]),
        create: jest.fn()
          .mockRejectedValueOnce(new Error('connection reset'))
          .mockResolvedValueOnce({ id: 61 }),
        update: jest.fn(),
      },
    };
    const report: any = await customerServiceWith(prisma).backfillWonLeads(undefined, { dryRun: false });
    expect(report.failed).toEqual([{ leadId: 1, reason: 'connection reset' }]);
    expect(report.reconciled).toEqual([
      { leadId: 2, customerId: 55, action: 'LINKED' },
      { leadId: 3, customerId: 61, action: 'CREATED' },
    ]);
    const linkData = prisma.customer.update.mock.calls[0][0].data;
    expect(linkData.leadId).toBe(2);
    expect(linkData.assignedEmployeeId).toBeUndefined();
    expect(linkData.assignedTeamId).toBeUndefined();
  });
});
