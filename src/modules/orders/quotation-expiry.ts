/**
 * Lazy quotation expiry: issued quotes past validUntil become `expired` and the
 * order gets a trading hold (same path as decline) so admin can reissue.
 */
import { OrderModel } from '../../models/order.model.js';
import { QuotationModel } from '../../models/workflow.model.js';
import { notifyUser } from '../notifications/notifications.service.js';

export async function expireStaleQuotations(opts?: { orderId?: string }): Promise<number> {
  const filter: Record<string, unknown> = {
    status: 'issued',
    validUntil: { $lte: new Date() },
  };
  if (opts?.orderId) filter.orderId = opts.orderId;
  const stale = await QuotationModel.find(filter).select('_id orderId number').lean();
  if (!stale.length) return 0;

  let expired = 0;
  for (const q of stale) {
    const res = await QuotationModel.updateOne(
      { _id: q._id, status: 'issued' },
      { $set: { status: 'expired' } },
    );
    if (res.modifiedCount !== 1) continue;
    expired += 1;
    const now = new Date();
    const order = await OrderModel.findOneAndUpdate(
      {
        _id: q.orderId,
        'workflow.stepKey': 'quoteOk',
        $or: [{ hold: { $exists: false } }, { hold: null }, { 'hold.type': { $exists: false } }],
      },
      {
        $set: {
          hold: {
            type: 'expired',
            owner: 'trading',
            reason: `Quotation ${q.number} expired`,
            openedAt: now,
            openedBy: { kind: 'system', id: 'quotation-expiry' },
          },
        },
        $push: {
          timeline: {
            stepKey: 'quoteOk',
            label: 'Quotation expired',
            actor: { kind: 'system', id: 'quotation-expiry' },
            note: q.number,
            at: now,
          },
        },
        $inc: { version: 1 },
      },
      { new: true },
    ).lean();
    if (order?.userId) {
      void notifyUser(order.userId, {
        event: 'quotation.expired',
        title: `Quotation expired · ${order.reference}`,
        body: 'The quotation validity window ended. Mineral Bridge can issue a revised quotation.',
        target: { type: 'order', id: order._id },
      });
    }
  }
  return expired;
}

/** Expire stale quotes for one order (if any) and return whether the named quote is past due. */
export async function ensureQuotationNotExpired(orderId: string, quotationNumber: string): Promise<boolean> {
  await expireStaleQuotations({ orderId });
  const q = await QuotationModel.findOne({ orderId, number: quotationNumber }).lean();
  if (!q) return false;
  if (q.status === 'expired') return true;
  if (q.status === 'issued' && q.validUntil.getTime() <= Date.now()) {
    await expireStaleQuotations({ orderId });
    return true;
  }
  return false;
}
