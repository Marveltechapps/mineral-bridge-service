import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearDb, createUser, startDb, stopDb } from '../helpers/harness.js';
import { AuctionModel, BidModel, NotificationModel, OrderModel } from '../../src/models/index.js';
import { toMobileAuctionDetail } from '../../src/modules/auctions/auctions.dto.js';
import { auctionsService } from '../../src/modules/auctions/auctions.service.js';

const HOUR = 3_600_000;

beforeAll(startDb);
afterAll(stopDb);
beforeEach(clearDb);

async function liveAuction(over: Record<string, unknown> = {}) {
  const t = Date.now();
  return auctionsService.create({
    name: 'Gold dore 1kg',
    quantityGrams: 1000,
    startingBidMinor: 100_000,
    minimumIncrementMinor: 1_000,
    opensAt: new Date(t - HOUR),
    closesAt: new Date(t + HOUR),
    ...over,
  });
}

function bid(auctionId: string, userId: string, amountMinor: number, key: string) {
  return auctionsService.placeBid({
    auctionId,
    userId,
    client: 'web',
    amountMinor,
    currency: 'USD',
    idempotencyKey: key,
  });
}

async function noteCount(auctionId: string, event?: string) {
  return NotificationModel.countDocuments({ 'target.id': auctionId, ...(event ? { event } : {}) });
}

async function waitNotes(auctionId: string, min: number) {
  for (let i = 0; i < 30; i++) {
    const n = await noteCount(auctionId);
    if (n >= min) return n;
    await new Promise((r) => setTimeout(r, 25));
  }
  return noteCount(auctionId);
}

describe('auction close and winner statement', () => {
  it('early admin close awards the highest bid and keeps one winner', async () => {
    const a = await liveAuction();
    const low = await createUser();
    const mid = await createUser();
    const high = await createUser();
    await bid(a._id, low, 100_000, 'close-low');
    await bid(a._id, mid, 120_000, 'close-mid');
    await bid(a._id, high, 150_000, 'close-high');

    const closed = await auctionsService.transition(a._id, 'ended', { staffId: 'staff-1', name: 'Desk' });
    expect(closed.status).toBe('ended');
    expect(closed.closesAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(closed.outcome?.result).toBe('sold');
    expect(closed.outcome?.winnerId).toBe(high);
    expect(closed.outcome?.winningMinor).toBe(150_000);
    expect(closed.outcome?.settlementOrderId).toBeTruthy();
    expect(closed.outcome?.settlementOrderRef).toMatch(/^MB-/);
    expect(closed.outcome?.notifiedAt).toBeTruthy();

    const again = await auctionsService.transition(a._id, 'ended', { staffId: 'staff-1', name: 'Desk' });
    expect(again.outcome?.winnerId).toBe(high);
    expect(again.outcome?.winningMinor).toBe(150_000);
    expect(await OrderModel.countDocuments({ settlementKey: `auction:${a._id}` })).toBe(1);

    await waitNotes(a._id, 3);
    expect(await noteCount(a._id, 'auction.won')).toBe(1);
    expect(await noteCount(a._id, 'auction.result')).toBe(2);
    const wonNote = await NotificationModel.findOne({ 'target.id': a._id, event: 'auction.won' }).lean();
    expect(wonNote?.userId).toBe(high);
    expect(wonNote?.data).not.toHaveProperty('winnerName');

    const wonRows = await auctionsService.myBids(high, 'won', 0, 10);
    const lostRows = await auctionsService.myBids(mid, 'lost', 0, 10);
    expect(wonRows.rows[0]?.status).toBe('won');
    expect(lostRows.rows[0]?.status).toBe('lost');

    const stored = await auctionsService.get(a._id);
    const viewer = (userId: string, amount: number) => ({
      userId,
      best: new Map([[stored._id, amount]]),
      autoBids: new Map<string, number>(),
      reminders: new Set<string>(),
    });
    const winnerView = toMobileAuctionDetail(stored, viewer(high, 150_000));
    const loserView = toMobileAuctionDetail(stored, viewer(mid, 120_000));
    expect(winnerView.outcome?.youWon).toBe(true);
    expect(winnerView.outcome?.winnerId).toBe(high);
    expect(winnerView.outcome?.winningBid?.amount).toBe(150_000);
    expect(winnerView.outcome?.orderRef).toBe(closed.outcome?.settlementOrderRef);
    expect(loserView.outcome?.youWon).toBe(false);
    expect(loserView.outcome?.winnerId).toBeNull();
    expect(loserView.outcome?.orderRef).toBeNull();
    expect(loserView.outcome?.winningBid?.amount).toBe(150_000);

    await expect(bid(a._id, low, 160_000, 'after-close')).rejects.toMatchObject({ code: 'auction/closed' });
  });

  it('finalises an auction that was marked ended before an outcome was written', async () => {
    const a = await liveAuction();
    const u = await createUser();
    await bid(a._id, u, 110_000, 'stuck-bid');
    await AuctionModel.updateOne(
      { _id: a._id },
      { $set: { status: 'ended', closesAt: new Date(Date.now() + HOUR) }, $unset: { outcome: 1 } },
    );
    const done = await auctionsService.finalize(a._id);
    expect(done?.status).toBe('ended');
    expect(done?.outcome?.result).toBe('sold');
    expect(done?.outcome?.winnerId).toBe(u);
    expect(done?.outcome?.winningMinor).toBe(110_000);
  });

  it('closes with no bids and does not invent a winner', async () => {
    const a = await liveAuction();
    const done = await auctionsService.transition(a._id, 'ended', { staffId: 'staff-1', name: 'Desk' });
    expect(done.outcome?.result).toBe('no_bids');
    expect(done.outcome?.winnerId).toBeUndefined();
    expect(await OrderModel.countDocuments({ settlementKey: `auction:${a._id}` })).toBe(0);
    await new Promise((r) => setTimeout(r, 80));
    expect(await noteCount(a._id)).toBe(0);
  });

  it('does not award a winner when the reserve is not met', async () => {
    const a = await liveAuction({ reserveMinor: 500_000 });
    const u = await createUser();
    await bid(a._id, u, 100_000, 'reserve-bid');
    const done = await auctionsService.transition(a._id, 'ended', { staffId: 'staff-1', name: 'Desk' });
    expect(done.outcome?.result).toBe('reserve_not_met');
    expect(done.outcome?.winnerId).toBeUndefined();
    expect(await OrderModel.countDocuments({ settlementKey: `auction:${a._id}` })).toBe(0);
    await waitNotes(a._id, 1);
    expect(await noteCount(a._id, 'auction.won')).toBe(0);
    expect(await noteCount(a._id, 'auction.result')).toBe(1);
    const mine = await auctionsService.myBids(u, undefined, 0, 10);
    expect(mine.rows[0]?.status).toBe('reserve_not_met');
  });

  it('breaks an equal-amount tie by the earlier bid', async () => {
    const a = await liveAuction();
    const first = await createUser();
    const second = await createUser();
    const earlier = new Date(Date.now() - 5_000);
    const later = new Date(Date.now() - 1_000);
    await BidModel.create({ auctionId: a._id, bidderId: first, amountMinor: 200_000, currency: 'USD', kind: 'manual', seq: 1, placedAt: earlier });
    await BidModel.create({ auctionId: a._id, bidderId: second, amountMinor: 200_000, currency: 'USD', kind: 'manual', seq: 2, placedAt: later });
    await AuctionModel.updateOne(
      { _id: a._id },
      { $set: { bidCount: 2, highest: { bidId: 'later', bidderId: second, amountMinor: 200_000, placedAt: later } } },
    );
    const done = await auctionsService.finalize(a._id, { force: true, actor: { staffId: 'staff-1', name: 'Desk' } });
    expect(done?.outcome?.result).toBe('sold');
    expect(done?.outcome?.winnerId).toBe(first);
    expect(done?.outcome?.winningMinor).toBe(200_000);
  });
});
