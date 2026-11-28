import 'reflect-metadata';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { SelfProfileService } from './self-profile.service';
import { UpdateSelfProfileDto } from './dto/self-profile.dto';

function setup(employee: { id: number } | null = { id: 7 }) {
  const tx = {
    user: {
      update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 42, email: 'a@b.co', avatar: null, phone: null, ...data })),
    },
    employee: {
      findUnique: jest.fn().mockResolvedValue(employee),
      update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 7, dob: null, gender: null, address: null, city: null, emergencyContact: null, ...data })),
    },
  };
  const prisma: any = { $transaction: jest.fn((fn) => fn(tx)) };
  return { tx, service: new SelfProfileService(prisma, {} as any) };
}

describe('SelfProfileService.update', () => {
  it('writes name and phone to both User and the linked Employee row', async () => {
    const { tx, service } = setup();
    const res = await service.update(42, { firstName: 'Asha', lastName: 'Rao', phone: ' 9876543210 ' });
    expect(tx.user.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 42 }, data: { firstName: 'Asha', lastName: 'Rao', phone: '9876543210' } }));
    expect(tx.employee.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 42 } }));
    expect(tx.employee.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 7 },
      data: expect.objectContaining({ firstName: 'Asha', lastName: 'Rao', phone: '9876543210' }),
    }));
    expect(res).toMatchObject({ success: true, name: 'Asha Rao', phone: '9876543210', employeeId: 7 });
  });

  it('saves personal fields, clears empty strings and leaves omitted fields untouched', async () => {
    const { tx, service } = setup();
    const res = await service.update(42, { firstName: 'A', lastName: 'B', dob: '1995-04-12', address: '', emergencyContact: 'Mom 9999999999' });
    const data = tx.employee.update.mock.calls[0][0].data;
    expect(data.dob.toISOString()).toBe('1995-04-12T00:00:00.000Z');
    expect(data.address).toBeNull();
    expect(data.emergencyContact).toBe('Mom 9999999999');
    expect(data.city).toBeUndefined();
    expect('phone' in data).toBe(false);
    expect(res).toMatchObject({ dob: '1995-04-12', address: '', emergencyContact: 'Mom 9999999999' });
  });

  it('rejects a future date of birth', async () => {
    const { service } = setup();
    await expect(service.update(42, { firstName: 'A', lastName: 'B', dob: '2999-01-01' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('still updates a non-employee user (admin panel self profile)', async () => {
    const { tx, service } = setup(null);
    await expect(service.update(42, { firstName: 'A', lastName: 'B' })).resolves.toMatchObject({ success: true });
    expect(tx.employee.update).not.toHaveBeenCalled();
  });

  it('maps a duplicate phone to 409', async () => {
    const { tx, service } = setup();
    tx.user.update.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    await expect(service.update(42, { firstName: 'A', lastName: 'B', phone: '9876543210' })).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('UpdateSelfProfileDto allowlist', () => {
  const check = (body: object) => validate(plainToInstance(UpdateSelfProfileDto, body), { whitelist: true, forbidNonWhitelisted: true });

  it('accepts permitted personal fields', async () => {
    expect(await check({ firstName: 'A', lastName: 'B', phone: '+91 98765 43210', dob: '1990-01-31', gender: 'Female', address: 'x', city: 'Pune', emergencyContact: 'y' })).toHaveLength(0);
  });

  it('accepts a single-word name (empty lastName) but not an empty firstName', async () => {
    expect(await check({ firstName: 'Asha', lastName: '' })).toHaveLength(0);
    expect((await check({ firstName: ' ', lastName: 'Rao' })).some((e) => e.property === 'firstName')).toBe(true);
  });

  it('accepts an empty dob to clear it', async () => {
    expect(await check({ firstName: 'A', lastName: 'B', dob: '' })).toHaveLength(0);
  });

  it.each(['email', 'employeeCode', 'departmentId', 'designationId', 'shiftId', 'salary', 'roles', 'permissions', 'status'])(
    'rejects restricted field %s', async (field) => {
      const errors = await check({ firstName: 'A', lastName: 'B', [field]: 'x' });
      expect(errors.some((e) => e.property === field)).toBe(true);
    },
  );
});
