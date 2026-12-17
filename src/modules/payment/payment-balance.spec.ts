import * as crypto from 'crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PaymentService } from './payment.service';

const SECRET = 'test_secret';
const sign = (o: string, p: string) => crypto.createHmac('sha256', SECRET).update(`${o}|${p}`).digest('hex');

const posSub = (over: any = {}) => ({
  id: 10, customerId: 5, status: 'PENDING', plan: { name: 'Growth' }, installments: [], payments: [],
  invoices: [{ id: 77, source: 'POS', status: 'PARTIALLY_PAID', totalAmount: 1000, payments: [{ status: 'CONFIRMED', amount: 400 }] }],
  ...over,
});

function build(sub: any, order: any, existingPayment: any = null) {
  const invoicePayment = {
    findFirst: jest.fn(async () => existingPayment),
    update: jest.fn(async () => ({})),
  };
  const prisma: any = {
    customerSubscription: { findFirst: jest.fn(async ({ where }: any) => (sub && where.customerId === sub.customerId && where.id === sub.id ? sub : null)) },
    invoicePayment,
    customer: { findUnique: jest.fn(async () => ({ name: 'Acme' })) },
    $transaction: jest.fn(async (fn: any) => fn({ invoicePayment, $executeRaw: jest.fn() })),
  };
  const invoiceService: any = {
    recordPayment: jest.fn(async () => ({ payment: { id: 900 }, paidAmount: 1000, balanceAmount: 0, invoiceStatus: 'PAID' })),
  };
  const settings: any = { getRazorpayConfig: jest.fn(async () => ({ isConfigured: true, isEnabled: true, keyId: 'rzp_test', keySecret: SECRET })) };
  const service = new PaymentService(prisma, {} as any, {} as any, settings, undefined, undefined, undefined, undefined, invoiceService);
  const created = jest.fn(async (p: any) => ({ id: 'order_1', ...p }));
  jest.spyOn(service as any, 'getRazorpayClient').mockResolvedValue({
    instance: { orders: { create: created, fetch: jest.fn(async () => order) } },
    config: { keyId: 'rzp_test' },
  });
  return { service, prisma, invoiceService, created, invoicePayment };
}

const dto = { subscriptionId: 10, razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_1', razorpay_signature: sign('order_1', 'pay_1') };
const goodOrder = { id: 'order_1', amount: 60000, amount_paid: 60000, notes: { kind: 'BALANCE', customerId: '5', subscriptionId: '10' } };

describe('customer balance payment', () => {
  it('order amount is the server-computed balance (client cannot choose it)', async () => {
    const { service, created } = build(posSub(), goodOrder);
    const res: any = await service.createBalanceOrder({ customerId: 5 }, { subscriptionId: 10, amount: 1 } as any, 5);
    expect(created).toHaveBeenCalledWith(expect.objectContaining({ amount: 60000, notes: expect.objectContaining({ customerId: '5', kind: 'BALANCE' }) }));
    expect(res.totalAmountRupees).toBe(600);
  });

  it("another customer's subscription is indistinguishable from missing", async () => {
    const { service } = build(posSub(), goodOrder);
    await expect(service.createBalanceOrder({ customerId: 6 }, { subscriptionId: 10 }, 6)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('fully paid / cancelled plans cannot create a balance order', async () => {
    const paid = posSub({ invoices: [{ id: 77, source: 'POS', status: 'PAID', totalAmount: 1000, payments: [{ status: 'CONFIRMED', amount: 1000 }] }] });
    await expect(build(paid, goodOrder).service.createBalanceOrder({}, { subscriptionId: 10 }, 5)).rejects.toBeInstanceOf(BadRequestException);
    await expect(build(posSub({ status: 'CANCELED' }), goodOrder).service.createBalanceOrder({}, { subscriptionId: 10 }, 5)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a bad signature without touching the invoice', async () => {
    const { service, invoiceService } = build(posSub(), goodOrder);
    await expect(service.verifyBalancePayment({}, { ...dto, razorpay_signature: 'forged' }, 5)).rejects.toThrow(/signature/i);
    expect(invoiceService.recordPayment).not.toHaveBeenCalled();
  });

  it('rejects an order whose amount or owner does not match the server balance', async () => {
    for (const bad of [
      { ...goodOrder, amount: 100 },
      { ...goodOrder, notes: { ...goodOrder.notes, customerId: '9' } },
      { ...goodOrder, notes: { ...goodOrder.notes, kind: 'OTHER' } },
      { ...goodOrder, amount_paid: 0 },
    ]) {
      const { service, invoiceService } = build(posSub(), bad);
      await expect(service.verifyBalancePayment({}, dto, 5)).rejects.toBeInstanceOf(BadRequestException);
      expect(invoiceService.recordPayment).not.toHaveBeenCalled();
    }
  });

  it('settles the POS invoice once and records the gateway ids', async () => {
    const { service, invoiceService, invoicePayment } = build(posSub(), goodOrder);
    const res: any = await service.verifyBalancePayment({ id: 1 }, dto, 5);
    expect(invoiceService.recordPayment).toHaveBeenCalledWith(5, 77, expect.objectContaining({ amount: 600, paymentMethod: 'RAZORPAY', paymentMode: 'ONLINE' }), { id: 1 });
    expect(invoicePayment.update).toHaveBeenCalledWith({ where: { id: 900 }, data: { gatewayPaymentId: 'pay_1', gatewayOrderId: 'order_1' } });
    expect(res).toMatchObject({ success: true, invoiceStatus: 'PAID' });
  });

  it('replaying the same gateway payment does not settle again', async () => {
    const { service, invoiceService } = build(posSub(), goodOrder, { id: 900, invoiceId: 77 });
    const res: any = await service.verifyBalancePayment({}, dto, 5);
    expect(res.alreadyProcessed).toBe(true);
    expect(invoiceService.recordPayment).not.toHaveBeenCalled();
  });

  it('replay after the balance is already cleared answers idempotently instead of failing', async () => {
    const cleared = posSub({ invoices: [{ id: 77, source: 'POS', status: 'PAID', totalAmount: 1000, payments: [{ status: 'CONFIRMED', amount: 1000 }] }] });
    const { service, invoiceService } = build(cleared, goodOrder, { id: 900, invoiceId: 77 });
    const res: any = await service.verifyBalancePayment({}, dto, 5);
    expect(res.alreadyProcessed).toBe(true);
    expect(invoiceService.recordPayment).not.toHaveBeenCalled();
  });

  describe('Razorpay webhook settles balance orders (app closed before verify)', () => {
    const hook = (event: string, notes: any = goodOrder.notes, paymentId = 'pay_1') =>
      JSON.stringify({ event, payload: { payment: { entity: { id: paymentId, order_id: 'order_1', amount: 60000, notes } } } });
    const send = async (b: ReturnType<typeof build>, event: string, notes?: any) => {
      (b.service as any).integrationSettingsService.getRazorpayConfig = jest.fn(async () => ({ webhookSecret: 'wh' }));
      const raw = hook(event, notes);
      const sig = crypto.createHmac('sha256', 'wh').update(raw).digest('hex');
      return b.service.handleWebhook(raw, sig);
    };

    it('records the balance on payment.captured with the same checks as client verify', async () => {
      const b = build(posSub(), goodOrder);
      await send(b, 'payment.captured');
      expect(b.invoiceService.recordPayment).toHaveBeenCalledTimes(1);
      expect(b.invoiceService.recordPayment).toHaveBeenCalledWith(5, 77, expect.objectContaining({ amount: 600, gatewayPaymentId: 'pay_1' }), null);
      expect(b.invoicePayment.update).toHaveBeenCalledWith({ where: { id: 900 }, data: { gatewayPaymentId: 'pay_1', gatewayOrderId: 'order_1' } });
    });

    it('duplicate webhook (captured + order.paid, or a retry) does not record twice', async () => {
      const b = build(posSub(), goodOrder, { id: 900, invoiceId: 77 }); // already recorded for pay_1
      await send(b, 'payment.captured');
      await send(b, 'order.paid');
      expect(b.invoiceService.recordPayment).not.toHaveBeenCalled();
    });

    it('never settles when the order does not match (amount not fully paid / wrong owner) and still answers ok', async () => {
      for (const bad of [{ ...goodOrder, amount_paid: 0 }, { ...goodOrder, amount: 100 }, { ...goodOrder, notes: { ...goodOrder.notes, customerId: '9' } }]) {
        const b = build(posSub(), bad);
        await expect(send(b, 'payment.captured')).resolves.toEqual({ status: 'ok' });
        expect(b.invoiceService.recordPayment).not.toHaveBeenCalled();
      }
    });

    it('a failed payment event does nothing', async () => {
      const b = build(posSub(), goodOrder);
      await expect(send(b, 'payment.failed')).resolves.toEqual({ status: 'ok' });
      expect(b.invoiceService.recordPayment).not.toHaveBeenCalled();
    });

    it('a rejected settlement (e.g. gateway error) is swallowed so Razorpay does not retry-storm', async () => {
      const b = build(posSub(), goodOrder);
      b.invoiceService.recordPayment.mockRejectedValueOnce(new Error('db down'));
      await expect(send(b, 'payment.captured')).resolves.toEqual({ status: 'ok' });
    });
  });
});
