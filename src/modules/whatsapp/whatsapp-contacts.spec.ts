import { ConflictException } from '@nestjs/common';
import { WhatsappContactsService } from './whatsapp-contacts.service';
import { WhatsappInboxService } from './whatsapp-inbox.service';

describe('WhatsappContactsService & Inbox Contact Linking', () => {
  function createMockPrisma() {
    let contactSeq = 1;
    let convSeq = 1;
    const contacts: any[] = [];
    const leads: any[] = [];
    const customers: any[] = [];
    const conversations: any[] = [];

    const matchesWhere = (row: any, where: any = {}) => {
      if (!where) return true;
      if (where.id !== undefined) {
        if (typeof where.id === 'object' && where.id.not !== undefined) {
          if (row.id === where.id.not) return false;
        } else if (row.id !== where.id) {
          return false;
        }
      }
      if (where.customerId !== undefined && row.customerId !== where.customerId) return false;
      if (where.deletedAt === null && row.deletedAt != null) return false;
      if (where.OR && Array.isArray(where.OR)) {
        const ok = where.OR.some((cond: any) => {
          if (cond.normalizedPhone && row.normalizedPhone === cond.normalizedPhone) return true;
          if (cond.phone && typeof cond.phone === 'string' && row.phone === cond.phone) return true;
          if (cond.mobile && typeof cond.mobile === 'string' && row.mobile === cond.mobile) return true;
          if (cond.phone?.endsWith && String(row.phone || '').endsWith(cond.phone.endsWith)) return true;
          if (cond.mobile?.endsWith && String(row.mobile || '').endsWith(cond.mobile.endsWith)) return true;
          if (cond.originLead && row.originLead?.customerId === cond.originLead.customerId) return true;
          if (cond.leads?.some && Array.isArray(row.leads) && row.leads.some((l: any) => l.customerId === cond.leads.some.customerId)) return true;
          if ('employeeId' in cond && 'createdById' in cond) {
            return row.employeeId === cond.employeeId && row.createdById === cond.createdById;
          }
          if ('employeeId' in cond && row.employeeId === cond.employeeId) return true;
          if ('createdById' in cond && row.createdById === cond.createdById) return true;
          return false;
        });
        if (!ok) return false;
      }
      return true;
    };

    const prisma: any = {
      contact: {
        findMany: jest.fn(async ({ where }: any = {}) =>
          contacts.filter((c) => matchesWhere(c, where)),
        ),
        findFirst: jest.fn(async ({ where }: any = {}) =>
          contacts.find((c) => matchesWhere(c, where)) || null,
        ),
        create: jest.fn(async ({ data }: any) => {
          const rec = {
            id: contactSeq++,
            deletedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data,
          };
          contacts.push(rec);
          return rec;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = contacts.findIndex((c) => c.id === where.id);
          if (idx === -1) throw new Error('Contact not found');
          contacts[idx] = { ...contacts[idx], ...data, updatedAt: new Date() };
          return contacts[idx];
        }),
      },
      lead: {
        findMany: jest.fn(async ({ where }: any = {}) =>
          leads.filter((l) => matchesWhere(l, where)),
        ),
        findFirst: jest.fn(async ({ where }: any = {}) =>
          leads.find((l) => matchesWhere(l, where)) || null,
        ),
      },
      customer: {
        findMany: jest.fn(async ({ where }: any = {}) =>
          customers.filter((c) => matchesWhere(c, where)),
        ),
        findFirst: jest.fn(async ({ where }: any = {}) =>
          customers.find((c) => matchesWhere(c, where)) || null,
        ),
      },
      whatsAppConversation: {
        findMany: jest.fn(async ({ where }: any = {}) =>
          conversations.filter((c) => matchesWhere(c, where)),
        ),
        findFirst: jest.fn(async ({ where }: any = {}) =>
          conversations.find((c) => matchesWhere(c, where)) || null,
        ),
        findUnique: jest.fn(async ({ where }: any = {}) => {
          if (where?.customerId_phone) {
            return (
              conversations.find(
                (c) =>
                  c.customerId === where.customerId_phone.customerId &&
                  c.phone === where.customerId_phone.phone,
              ) || null
            );
          }
          return null;
        }),
        create: jest.fn(async ({ data }: any) => {
          const rec = {
            id: convSeq++,
            createdAt: new Date(),
            updatedAt: new Date(),
            lastCustomerMessageAt: null,
            lastMessageAt: null,
            messages: [],
            notes: [],
            ...data,
          };
          conversations.push(rec);
          return rec;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = conversations.findIndex((c) => c.id === where.id);
          if (idx === -1) throw new Error('Conversation not found');
          conversations[idx] = { ...conversations[idx], ...data, updatedAt: new Date() };
          return conversations[idx];
        }),
      },
      employee: {
        findFirst: jest.fn(async () => null),
      },
      __store: { contacts, leads, customers, conversations },
    };

    return prisma;
  }

  it('normalizes phone, prevents duplicate creation, and updates existing contact when confirmed', async () => {
    const prisma = createMockPrisma();
    const service = new WhatsappContactsService(prisma);

    const created = await service.createContact(10, { userId: 1 }, {
      name: 'Rohan Sharma',
      mobile: '9876543210',
      countryCode: '+91',
      email: 'rohan@example.com',
      companyName: 'Sharma Traders',
      whatsappOptIn: true,
      tags: ['vip'],
    });

    expect(created.normalizedPhone).toBe('919876543210');
    expect(created.phone).toBe('+919876543210');

    await expect(
      service.createContact(10, { userId: 1 }, {
        name: 'Rohan Duplicate',
        mobile: '+91 98765-43210',
      }),
    ).rejects.toThrow(ConflictException);

    const updated = await service.createContact(10, { userId: 1 }, {
      name: 'Rohan Updated',
      mobile: '9876543210',
      companyName: 'Sharma Enterprises',
      updateExisting: true,
    });

    expect(updated.id).toBe(created.id);
    expect(updated.firstName).toBe('Rohan');
    expect(updated.lastName).toBe('Updated');
    expect(updated.companyName).toBe('Sharma Enterprises');
    expect(prisma.__store.contacts).toHaveLength(1);
  });

  it('previews and commits 100-row CSV import with duplicate skip/update and invalid row detection', async () => {
    const prisma = createMockPrisma();
    const service = new WhatsappContactsService(prisma);

    await service.createContact(10, { userId: 1 }, {
      name: 'Existing User',
      mobile: '9800000001',
    });

    const lines = ['Name,Mobile Number,Country Code,Email,Company Name,Tags,WhatsApp Opt-in Status'];
    for (let i = 1; i <= 98; i++) {
      const phone = `981000${String(i).padStart(4, '0')}`;
      lines.push(`User ${i},${phone},+91,user${i}@test.com,Company ${i},lead;bulk,true`);
    }
    lines.push('Existing Dup,9800000001,+91,dup@test.com,Dup Co,vip,true');
    lines.push('Bad Phone,123,+91,bad@test.com,Bad Co,,true');

    const preview = await service.previewCsvImport(10, Buffer.from(lines.join('\n'), 'utf8'));
    expect(preview.totalRows).toBe(100);
    expect(preview.validCount).toBe(98);
    expect(preview.duplicateCount).toBe(1);
    expect(preview.invalidCount).toBe(1);

    const commitSkip = await service.commitCsvImport(10, { userId: 1 }, {
      rows: preview.rows,
      duplicateMode: 'SKIP',
    });
    expect(commitSkip.imported).toBe(98);
    expect(commitSkip.skipped).toBe(1);
    expect(commitSkip.failed).toBe(1);
    expect(commitSkip.invalidRows).toHaveLength(1);
    expect(prisma.__store.contacts).toHaveLength(99);
  });

  it('unifies CRM leads and Won customers with unmasked mobile numbers, supports search, and enforces tenant isolation', async () => {
    const prisma = createMockPrisma();
    const service = new WhatsappContactsService(prisma);

    prisma.__store.leads.push(
      {
        id: 101,
        customerId: 10,
        firstName: 'Asha',
        lastName: 'Patel',
        phone: '+919822223333',
        email: 'asha@acme.com',
        companyName: 'Acme Pvt Ltd',
        source: 'DATA_CAPTURE',
        stage: { id: 1, name: 'Hot', key: 'HOT', color: '#ef4444' },
        assignedTo: { id: 5, firstName: 'Neha', lastName: 'K' },
        employee: null,
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        id: 102,
        customerId: 99, // different tenant
        firstName: 'Other',
        lastName: 'Tenant',
        phone: '+919999999999',
        email: 'other@tenant.com',
        companyName: 'Other Co',
        source: 'MANUAL',
        stage: null,
        assignedTo: null,
        employee: null,
        updatedAt: new Date(),
        deletedAt: null,
      },
    );

    prisma.__store.customers.push(
      {
        id: 501,
        name: 'Vikram Mehta',
        phone: '+919811112222',
        email: 'vikram@won.com',
        companyName: 'Mehta Retail',
        planType: 'PRO',
        status: 'ACTIVE',
        originLead: {
          id: 201,
          customerId: 10,
          status: 'WON',
          source: 'WEBSITE',
          deletedAt: null,
          stage: { id: 12, key: 'WON', name: 'Won' },
        },
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        id: 502,
        name: 'Non Won Customer',
        phone: '+919833334444',
        email: 'nonwon@test.com',
        companyName: 'Non Won Co',
        planType: 'PRO',
        status: 'ACTIVE',
        originLead: {
          id: 202,
          customerId: 10,
          status: 'FOLLOW_UP',
          source: 'WEBSITE',
          deletedAt: null,
          stage: { id: 5, key: 'FOLLOW_UP', name: 'Follow Up' },
        },
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        id: 503,
        name: 'Other Tenant Won',
        phone: '+919855556666',
        email: 'otherwon@test.com',
        companyName: 'Other Won Co',
        planType: 'PRO',
        status: 'ACTIVE',
        originLead: {
          id: 203,
          customerId: 99,
          status: 'WON',
          source: 'WEBSITE',
          deletedAt: null,
          stage: { id: 12, key: 'WON', name: 'Won' },
        },
        updatedAt: new Date(),
        deletedAt: null,
      },
    );

    const allDir = await service.listDirectory(10, { tab: 'ALL' });
    expect(allDir.data.some((i: any) => i.phone === '+919822223333' && i.name === 'Acme Pvt Ltd')).toBe(true);
    expect(allDir.data.some((i: any) => i.phone === '+919811112222' && i.name === 'Mehta Retail')).toBe(true);
    // Non-Won customer and other-tenant records must NOT appear
    expect(allDir.data.some((i: any) => i.phone === '+919833334444')).toBe(false);
    expect(allDir.data.some((i: any) => i.phone === '+919855556666')).toBe(false);
    expect(allDir.data.some((i: any) => i.phone === '+919999999999')).toBe(false);

    const wonDir = await service.listDirectory(10, { tab: 'WON_CUSTOMERS' });
    expect(wonDir.data).toHaveLength(1);
    expect(wonDir.data[0].phone).toBe('+919811112222');
    expect(wonDir.data[0].leadId).toBe(201);

    const searchDir = await service.listDirectory(10, { tab: 'ALL', search: '9822223333' });
    expect(searchDir.data).toHaveLength(1);
    expect(searchDir.data[0].leadId).toBe(101);
  });

  it('initializes an OPEN WhatsApp conversation from a saved contact without fake messages', async () => {
    const prisma = createMockPrisma();
    const contactsService = new WhatsappContactsService(prisma);
    const inboxService = new WhatsappInboxService(prisma, { get: () => '' } as any);

    const contact = await contactsService.createContact(10, { userId: 1 }, {
      name: 'Priya Nair',
      mobile: '9845001122',
    });

    const conv = await inboxService.startConversation(10, { userId: 1, role: 'ADMIN' }, {
      contactId: contact.id,
      phoneNumberId: '100200300',
    });

    expect(conv.status).toBe('OPEN');
    expect(conv.linkedContactId).toBe(contact.id);
    expect(conv.phone).toBe('919845001122');
    expect(conv.phoneNumberId).toBe('100200300');
    expect(conv.messages).toEqual([]);
  });

  it('updates contact with duplicate phone protection and soft-deletes without removing CRM/conversation records', async () => {
    const prisma = createMockPrisma();
    prisma.whatsAppConversation.updateMany = jest.fn(async ({ where, data }: any) => {
      for (const c of prisma.__store.conversations) {
        if (c.customerId === where.customerId && c.linkedContactId === where.linkedContactId) {
          Object.assign(c, data);
        }
      }
      return { count: 1 };
    });

    const service = new WhatsappContactsService(prisma);
    const c1 = await service.createContact(10, { userId: 1 }, {
      name: 'First Contact',
      mobile: '9870000001',
      whatsappOptIn: false,
    });
    const c2 = await service.createContact(10, { userId: 1 }, {
      name: 'Second Contact',
      mobile: '9870000002',
    });

    // Editing c2 to c1's phone must throw ConflictException
    await expect(
      service.updateContact(10, c2.id, { mobile: '9870000001' }),
    ).rejects.toThrow(ConflictException);

    // Valid edit updates fields cleanly
    const updated = await service.updateContact(10, c1.id, {
      name: 'First Edited',
      companyName: 'Edited Co',
      whatsappOptIn: true,
      tags: ['priority'],
    });
    expect(updated.firstName).toBe('First');
    expect(updated.lastName).toBe('Edited');
    expect(updated.whatsappOptIn).toBe(true);
    expect(updated.tags).toEqual(['priority']);

    // Link a conversation to c1, then soft-delete c1: conversation remains, linkedContactId unlinked
    prisma.__store.conversations.push({
      id: 77,
      customerId: 10,
      phone: '919870000001',
      linkedContactId: c1.id,
      status: 'OPEN',
    });
    const delRes = await service.deleteContact(10, c1.id);
    expect(delRes.success).toBe(true);
    expect(prisma.__store.contacts.find((c: any) => c.id === c1.id).deletedAt).toBeTruthy();
    expect(prisma.__store.conversations[0].linkedContactId).toBeNull();
    expect(prisma.__store.conversations[0].status).toBe('OPEN');
  });

  it('scopes listDirectory to employee-owned/imported leads and Won customers while keeping Admin full access', async () => {
    const prisma = createMockPrisma();
    const service = new WhatsappContactsService(prisma);

    // Telecaller A (userId: 11, employeeId: 101) leads across stages
    prisma.__store.leads.push(
      {
        id: 301,
        customerId: 10,
        employeeId: 101,
        createdById: 11,
        firstName: 'New',
        lastName: 'Lead',
        phone: '+919800000001',
        status: 'NEW',
        stage: { id: 1, name: 'New', key: 'NEW', color: '#3b82f6' },
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        id: 302,
        customerId: 10,
        employeeId: null,
        createdById: 11, // imported by Telecaller A, unassigned
        firstName: 'Lost',
        lastName: 'Imported',
        phone: '+919800000002',
        status: 'LOST',
        stage: { id: 6, name: 'Lost', key: 'LOST', color: '#ef4444' },
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        id: 303,
        customerId: 10,
        employeeId: 202, // Telecaller B
        createdById: 22,
        firstName: 'Other',
        lastName: 'Lead',
        phone: '+919800000003',
        status: 'HOT',
        stage: { id: 2, name: 'Hot', key: 'HOT', color: '#f97316' },
        updatedAt: new Date(),
        deletedAt: null,
      },
    );

    // Won customers: one for Telecaller A, one for Telecaller B
    prisma.__store.customers.push(
      {
        id: 601,
        name: 'Won Customer A',
        phone: '+919800000004',
        companyName: 'Won A Co',
        assignedEmployeeId: 101,
        originLead: {
          id: 401,
          customerId: 10,
          employeeId: 101,
          createdById: 11,
          status: 'WON',
          deletedAt: null,
          stage: { id: 12, key: 'WON', name: 'Won' },
        },
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        id: 602,
        name: 'Won Customer B',
        phone: '+919800000005',
        companyName: 'Won B Co',
        assignedEmployeeId: 202,
        originLead: {
          id: 402,
          customerId: 10,
          employeeId: 202,
          createdById: 22,
          status: 'WON',
          deletedAt: null,
          stage: { id: 12, key: 'WON', name: 'Won' },
        },
        updatedAt: new Date(),
        deletedAt: null,
      },
    );

    const telecallerA = { id: 11, userId: 11, employeeId: 101, role: 'TELECALLER' };
    const dirA = await service.listDirectory(10, { tab: 'ALL' }, telecallerA);
    const phonesA = dirA.data.map((i: any) => i.phone);
    expect(phonesA).toContain('+919800000001'); // Telecaller A New lead
    expect(phonesA).toContain('+919800000002'); // Telecaller A imported Lost lead
    expect(phonesA).toContain('+919800000004'); // Telecaller A Won customer
    expect(phonesA).not.toContain('+919800000003'); // Telecaller B lead hidden
    expect(phonesA).not.toContain('+919800000005'); // Telecaller B Won customer hidden

    const adminUser = { id: 1, userId: 1, role: 'ADMIN' };
    const dirAdmin = await service.listDirectory(10, { tab: 'ALL' }, adminUser);
    expect(dirAdmin.data.map((i: any) => i.phone)).toEqual(
      expect.arrayContaining(['+919800000001', '+919800000002', '+919800000003', '+919800000004', '+919800000005']),
    );
  });
});
