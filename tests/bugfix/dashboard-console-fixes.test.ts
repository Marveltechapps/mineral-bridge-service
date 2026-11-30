/**
 * Dashboard console fixes: auction settlement retry and buy workflow,
 * lot quantity and subcategory mapping, subcategory visibility, support edit/delete,
 * and winner/order references that sit outside the current console page.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuctionModel } from '../../src/models/auction.model.js';
import { CategoryModel, MineralTypeModel, SubcategoryModel } from '../../src/models/catalog.model.js';
import { OrderModel } from '../../src/models/order.model.js';
import { SupportTicketModel } from '../../src/models/support.model.js';
import { UserModel } from '../../src/modules/users/user.model.js';
import { auctionsService } from '../../src/modules/auctions/auctions.service.js';
import { buildAdminConsole, createConsoleLot } from '../../src/modules/admin/v2/admin-console.service.js';
import { updateMineral } from '../../src/modules/admin/v2/admin-catalogue.service.js';
import { deleteTicket, updateTicket } from '../../src/modules/admin/v2/admin-desk.service.js';
import { catalogService } from '../../src/modules/catalog/catalog.service.js';
import { ordersService } from '../../src/modules/orders/orders.service.js';
import { clearDb, startDb, stopDb } from '../helpers/harness.js';

const staff = { id: 'staff-1', name: 'Adaeze Okafor', publicId: 'staff-1' };

async function auctionDoc(over: Record<string, unknown> = {}) {
  const n = Math.floor(Math.random() * 1e9);
  return AuctionModel.create({
    reference: `MB-A-${n}`,
    name: 'Gold lot',
    quantityGrams: 1000,
    currency: 'USD',
    startingBid: { amountMinor: 10000, currency: 'USD', scale: 2 },
    minimumIncrement: { amountMinor: 500, currency: 'USD', scale: 2 },
    opensAt: new Date(Date.now() - 86_400_000),
    closesAt: new Date(Date.now() - 3_600_000),
    originalClosesAt: new Date(Date.now() - 3_600_000),
    status: 'ended',
    bidCount: 1,
    version: 1,
    ...over,
  });
}

beforeAll(async () => {
  await startDb();
}, 120_000);

afterAll(async () => {
  await stopDb();
});

beforeEach(async () => {
  await clearDb();
});

describe('auction winner settlement', () => {
  it('creates a buy.v2 payment-step order and retries when the outcome was saved first', async () => {
    const winner = await UserModel.create({ phone: '+234801110001', profile: { fullName: 'Winning Buyer' }, kycStatus: 'verified' });
    const auction = await auctionDoc({
      outcome: { result: 'sold', winnerId: String(winner._id), winningMinor: 25000, finalizedAt: new Date() },
      highest: { bidId: 'bid-1', bidderId: String(winner._id), amountMinor: 25000, placedAt: new Date() },
    });

    const settled = await auctionsService.attachSettlement(auction.toObject());
    expect(settled.outcome?.settlementOrderId).toBeTruthy();
    const order = await OrderModel.findById(settled.outcome?.settlementOrderId).lean();
    expect(order?.workflow?.definition).toBe('buy.v2');
    expect(order?.workflow?.stepKey).toBe('paid');
    expect(order?.priceConfirmed).toBe(true);
    expect(order?.source?.kind).toBe('auction');

    const again = await auctionsService.attachSettlement(settled);
    expect(again.outcome?.settlementOrderId).toBe(settled.outcome?.settlementOrderId);
    expect(await OrderModel.countDocuments({ settlementKey: `auction:${auction._id}` })).toBe(1);
  });

  it('moves an older settlement order onto the payment step without creating a second order', async () => {
    const winner = await UserModel.create({ phone: '+234801110002', kycStatus: 'verified' });
    const created = await ordersService.createAuctionSettlementOrder({
      auctionId: 'auc-old',
      name: 'Older lot',
      grams: 500,
      winnerId: String(winner._id),
      amountMinor: 10000,
      currency: 'USD',
    });
    await OrderModel.updateOne({ _id: created._id }, { $unset: { workflow: 1 } });
    const repaired = await ordersService.ensureAuctionSettlementWorkflow(created._id);
    expect(repaired.workflow?.stepKey).toBe('paid');
    const second = await ordersService.createAuctionSettlementOrder({
      auctionId: 'auc-old',
      name: 'Older lot',
      grams: 500,
      winnerId: String(winner._id),
      amountMinor: 10000,
      currency: 'USD',
    });
    expect(second._id).toBe(created._id);
    expect(second.workflow?.stepKey).toBe('paid');
  });

  it('rejects edits once an auction has bids', async () => {
    const auction = await auctionDoc({ status: 'scheduled', bidCount: 2, outcome: undefined, highest: undefined });
    await expect(auctionsService.updateOpen(auction.reference, { startingBidMinor: 20000 })).rejects.toThrow(/already has bids/);
  });

  it('saves an edit on a scheduled auction with no bids', async () => {
    const auction = await auctionDoc({ status: 'scheduled', bidCount: 0, outcome: undefined, highest: undefined, closesAt: new Date(Date.now() + 86_400_000), originalClosesAt: new Date(Date.now() + 86_400_000) });
    const updated = await auctionsService.updateOpen(auction._id, { quantityGrams: 2500, startingBidMinor: 15000, stepMinor: 250 });
    expect(updated.quantityGrams).toBe(2500);
    expect(updated.startingBid.amountMinor).toBe(15000);
    expect(updated.minimumIncrement.amountMinor).toBe(250);
  });
});

describe('catalogue lots and visibility', () => {
  it('rejects a zero quantity and an unknown subcategory, and files a lot under the mineral category', async () => {
    await CategoryModel.create({ slug: 'precious', name: 'Precious' });
    await SubcategoryModel.create({ slug: 'precious-gold', name: 'Gold', categorySlug: 'precious', active: true });
    await MineralTypeModel.create({ slug: 'precious-gold', name: 'Gold', categorySlug: 'precious', subcategorySlug: 'precious-gold', active: true });
    await expect(createConsoleLot({ name: 'Empty lot', mineral: 'precious-gold', unit: 'kg', avail: 0, origin: 'Ghana' })).rejects.toThrow(/greater than 0/);
    await expect(createConsoleLot({ name: 'Loose lot', mineral: 'not-a-type', unit: 'kg', avail: 2, origin: 'Ghana' })).rejects.toThrow(/subcategory/);
    const created = await createConsoleLot({ name: 'Gold dore', mineral: 'precious-gold', unit: 'kg', avail: 2, origin: 'Ghana' });
    const { ProductModel } = await import('../../src/models/catalog.model.js');
    const lot = await ProductModel.findOne({ reference: created.reference }).lean();
    expect(lot?.categorySlug).toBe('precious');
    expect(lot?.subcategorySlug).toBe('precious-gold');
    expect(lot?.typeSlug).toBe('precious-gold');
    expect(lot?.availableGrams).toBe(2000);
  });

  it('hides the customer subcategory when its only mineral is turned off', async () => {
    await CategoryModel.create({ slug: 'industrial', name: 'Industrial', active: true });
    await SubcategoryModel.create({ slug: 'industrial-silica', name: 'Silica', categorySlug: 'industrial', active: true });
    await MineralTypeModel.create({ slug: 'industrial-silica', name: 'Silica', categorySlug: 'industrial', subcategorySlug: 'industrial-silica', active: true });
    await updateMineral('industrial-silica', { active: false }, staff);
    const sub = await SubcategoryModel.findOne({ slug: 'industrial-silica' }).lean();
    expect(sub?.active).toBe(false);
    const tree = await catalogService.hierarchy();
    const category = tree.find((row) => row.slug === 'industrial');
    expect(category?.subcategories ?? []).toHaveLength(0);
    await updateMineral('industrial-silica', { active: true }, staff);
    const shown = await catalogService.hierarchy();
    expect(shown.find((row) => row.slug === 'industrial')?.subcategories).toHaveLength(1);
  });
});

describe('support tickets and paged references', () => {
  it('updates and deletes a ticket, including one with no messages', async () => {
    const user = await UserModel.create({ phone: '+234801110003', profile: { fullName: 'Ticket Customer' }, kycStatus: 'verified' });
    const ticket = await SupportTicketModel.create({
      reference: 'T-900',
      userId: String(user._id),
      topic: 'General',
      subject: 'General',
      body: 'Opened without a message',
      status: 'open',
      messages: [],
    });
    await updateTicket(ticket.reference, { topic: 'Order', relatedRef: 'MB-1' }, staff);
    const saved = await SupportTicketModel.findById(ticket._id).lean();
    expect(saved?.topic).toBe('Order');
    expect(saved?.relatedTo?.id).toBe('MB-1');
    expect(saved?.messages).toEqual([]);
    await deleteTicket(ticket.reference, staff, 'Duplicate');
    expect(await SupportTicketModel.findById(ticket._id).lean()).toBeNull();
  });

  it('resolves a winner and settlement order that are not on the first console page', async () => {
    const winner = await UserModel.create({
      phone: '+234801110004',
      customerNo: 'C-WIN',
      profile: { fullName: 'Off Page Winner' },
      kycStatus: 'verified',
      createdAt: new Date(Date.now() - 86_400_000),
    });
    await UserModel.create({ phone: '+234801110005', customerNo: 'C-NEW', profile: { fullName: 'Newest Customer' }, kycStatus: 'verified' });
    const settlement = await ordersService.createAuctionSettlementOrder({
      auctionId: 'auc-page',
      name: 'Paged lot',
      grams: 100,
      winnerId: String(winner._id),
      amountMinor: 5000,
      currency: 'USD',
    });
    const money = { amountMinor: 1, currency: 'USD', scale: 2 };
    await OrderModel.create({
      reference: 'MB-NEWER',
      userId: String(winner._id),
      side: 'buy',
      source: { kind: 'product' },
      status: 'pending_review',
      totalGrams: 1,
      subtotal: money,
      platformFee: money,
      surcharge: money,
      total: money,
    });
    await auctionDoc({
      outcome: { result: 'sold', winnerId: String(winner._id), winningMinor: 5000, settlementOrderId: settlement._id, finalizedAt: new Date() },
    });
    const page = await buildAdminConsole({ page: 1, pageSize: 1 });
    const auction = page.auctions[0];
    expect(auction?.winner).toBe('C-WIN');
    expect(auction?.winnerName).toBe('Off Page Winner');
    expect(auction?.orderId).toBe(settlement.reference);
    expect(page.joinedCustomers.some((row) => row.id === 'C-WIN')).toBe(true);
    expect(page.joinedOrders.some((row) => row.id === settlement.reference)).toBe(true);
    const threadUser = page.joinedCustomers.find((row) => row.id === 'C-WIN');
    expect(threadUser?.name).toBe('Off Page Winner');
  });
});
